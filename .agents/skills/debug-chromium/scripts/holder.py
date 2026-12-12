#!/usr/bin/env python3
import base64
import hmac
import json
import os
import re
import secrets
import select
import signal
import socket
import struct
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

from live import STATE, alive, load_state, read_endpoint, session_id
from worker_trace import (MARK_SLACK_SECONDS, MAX_RATE, base_tab, media_clock, continuous, settled, caption_key,
                          summarize as summarize_worker, trace_line)

IDLE_SECONDS = int(os.environ.get("DEBUG_CHROMIUM_IDLE", "3600"))
ALLOW_SECONDS = 60
POLL_SECONDS = 1.0
HEARTBEAT_SECONDS = 30
VALUE_CHARS = 20000
PREVIEW_CHARS = 500
TRACE_MILESTONE = 60
CAPTION_HINTS = ("/api/timedtext", ".vtt", "/subtitles/")
SKIP_AD = ".ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button"
SUBLINE_NAME = "Subline"
TRACE_ATTRIBUTE = "data-subline-trace"
TRACE_REFRESH_ATTRIBUTE = "data-subline-trace-refresh"
TRACE_WORKER_ATTRIBUTE = "data-subline-trace-worker"
TRACE_PREFIX = "[subline] "
WORKER_WAIT_SECONDS = 20
WORKER_QUIET_SECONDS = 30
WORKER_EVENTS = 50000
STALL_SECONDS = 20
MEDIA_SEEKS = 3
FOCUS_SECONDS = 5
TAB_IDLE_SECONDS = 900
LOADING_TEXTS = ("翻译中", "Translating")
ACTIVATE_CHROME = 'tell application "Google Chrome" to activate'

MUTE_MEDIA = """(() => {
  const prototype = HTMLMediaElement.prototype;
  const muted = Object.getOwnPropertyDescriptor(prototype, 'muted');
  const defaultMuted = Object.getOwnPropertyDescriptor(prototype, 'defaultMuted');
  const mute = (media) => {
    if (!defaultMuted.get.call(media)) defaultMuted.set.call(media, true);
    if (!muted.get.call(media)) muted.set.call(media, true);
  };
  for (const [name, descriptor] of [['muted', muted], ['defaultMuted', defaultMuted]]) {
    Object.defineProperty(prototype, name, {
      ...descriptor,
      get() { mute(this); return descriptor.get.call(this); },
      set() { mute(this); },
    });
  }
  const muteTree = (node) => {
    if (node instanceof HTMLMediaElement) mute(node);
    node.querySelectorAll?.('audio,video').forEach(mute);
  };
  for (const type of ['play', 'volumechange']) {
    document.addEventListener(type, (event) => {
      if (event.target instanceof HTMLMediaElement) mute(event.target);
    }, true);
  }
  new MutationObserver((records) => {
    for (const record of records) for (const node of record.addedNodes) muteTree(node);
  }).observe(document, { childList: true, subtree: true });
  muteTree(document);
})();"""


class Verdict:

    def __bool__(self):
        return False


FAIL = Verdict()

ALLOW_SCRIPT = """
tell application "System Events"
  tell process "Google Chrome"
    set frontmost to true
    repeat with w in windows
      set prompt to false
      set allowButton to missing value
      try
        repeat with e in entire contents of w
          try
            if name of e is "Allow remote debugging?" then set prompt to true
            if role of e is "AXButton" and name of e is "Allow" then set allowButton to e
          end try
        end repeat
      end try
      if prompt and allowButton is not missing value then
        click allowButton
        return "clicked"
      end if
    end repeat
  end tell
end tell
return "none"
"""

OVERLAY = r"""
(() => {
  const host = document.querySelector('[data-subline-overlay]');
  const root = host && host.shadowRoot;
  const read = (node) => node ? {
    hidden: node.hidden,
    visible: node.checkVisibility({checkOpacity: true, checkVisibilityCSS: true}) &&
      [...node.getClientRects()].some(r => r.width > 0 && r.height > 0 &&
        r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth),
    text: (node.textContent || '').trim().slice(0, 180),
    error: node.classList.contains('error')
  } : null;
  const video = document.querySelector('video');
  return {
    mounted: Boolean(host),
    original: root && read(root.querySelector('.original')),
    translation: root && read(root.querySelector('.translation')),
    time: video ? Math.round(video.currentTime * 10) / 10 : null
  };
})()
"""

MEDIA_CLOCK = """if (!video.__sublineDebugClock) {
  const clock = video.__sublineDebugClock = {events: [], dropped: false};
  clock.record = (kind) => {
    if (clock.events.length >= 4096) { clock.dropped = true; return; }
    clock.events.push({at: Date.now(), rate: video.playbackRate,
      visible: document.visibilityState, time: video.currentTime, kind});
  };
  video.addEventListener('ratechange', () => clock.record('ratechange'));
  document.addEventListener('visibilitychange', () => clock.record('visibilitychange'));
}
video.__sublineDebugClock.record('sample');
const clockEvents = video.__sublineDebugClock.events.splice(0);
const clockDropped = video.__sublineDebugClock.dropped;
video.__sublineDebugClock.dropped = false;
"""


def set_rate(rate):
    return ("if (video.playbackRate !== %s) { const player = document.querySelector('#movie_player'); "
            "if (player && typeof player.setPlaybackRate === 'function') player.setPlaybackRate(%s); "
            "if (video.playbackRate !== %s) video.playbackRate = %s; }") % ((rate,) * 4)


PLAY_MEDIA = """if (video.paused && !video.ended) {
  const player = document.querySelector('#movie_player');
  const playing = player && typeof player.playVideo === 'function' ? player.playVideo() : video.play();
  if (playing && playing.catch) playing.catch(() => {});
}"""


NATIVE_TRACKS = "[...video.textTracks].filter(t => t.kind === 'subtitles' || t.kind === 'captions')"
CAPTION_LANGUAGES = ('en', 'zh-CN', 'zh-TW', 'ja', 'ko')
CAPTION_LANGUAGE = """(code => {
  if (!code) return null;
  const locale = new Intl.Locale(code.replaceAll('_', '-')).maximize();
  return locale.language === 'zh' ? (locale.script === 'Hant' ? 'zh-TW' : 'zh-CN') : locale.language;
})"""
PAGE_REPORT = """({url: location.origin + location.pathname, title: document.title,
  ready: document.readyState, player: Boolean(document.querySelector('#movie_player'))})"""
AD_SHOWING = "Boolean(document.querySelector('#movie_player.ad-showing'))"
YOUTUBE_REFUSAL = """(() => {
  const status = document.querySelector('#movie_player')?.getPlayerResponse?.()?.playabilityStatus;
  return status && status.status !== 'OK' ? [status.status, status.reason].filter(Boolean).join(': ') : null;
})()"""


def video_report():
    return "const ad = " + AD_SHOWING + """;
      return {time: Math.round(video.currentTime * 100) / 100, paused: video.paused,
        ended: video.ended, ad, rate: video.playbackRate, ready: video.readyState,
        network: video.networkState,
        error: video.error && {code: video.error.code, message: video.error.message},
        visible: document.visibilityState};"""


def media_error(value):
    error = value.get('error')
    return f"Media error {error['code']}: {error['message']}" if error else None


def log(message):
    print(time.strftime("%H:%M:%S"), message, file=sys.stderr, flush=True)


def public_url(url):
    parts = urlsplit(url)
    if not parts.scheme or not parts.netloc:
        return url[:120]
    return f"{parts.scheme}://{parts.netloc}{parts.path[:160]}"


class ChromeClosed(Exception):
    pass


class CdpError(RuntimeError):
    pass


class TabGone(Exception):
    pass


class ClientGone(OSError):
    pass


class Chrome:

    def __init__(self, sock, rest):
        self.sock = sock
        self.buf = bytearray(rest)
        self.partial = b""
        self.next_id = 1
        self.waiting = set()
        self.responses = {}
        self.listener = None
        self.service = None

    def call(self, method, params=None, session=None, timeout=20, abort=None):
        message_id = self.next_id
        self.next_id += 1
        payload = {"id": message_id, "method": method}
        if params:
            payload["params"] = params
        if session:
            payload["sessionId"] = session
        self.waiting.add(message_id)
        try:
            self.send(json.dumps(payload).encode())
            deadline = time.monotonic() + timeout
            while message_id not in self.responses:
                if abort and abort():
                    raise CdpError(f"{method}: abandoned")
                left = deadline - time.monotonic()
                if left <= 0:
                    raise CdpError(f"{method}: no reply in {timeout} s")
                self.pump(min(left, 1.0))
        finally:
            self.waiting.discard(message_id)
        response = self.responses.pop(message_id)
        if "error" in response:
            raise CdpError(f"{method}: {response['error'].get('message', response['error'])}")
        return response.get("result", {})

    def idle(self, seconds):
        end = time.monotonic() + seconds
        while True:
            left = end - time.monotonic()
            if left <= 0:
                return
            self.pump(left)

    def send(self, data, opcode=0x1):
        mask = os.urandom(4)
        length = len(data)
        header = bytearray([0x80 | opcode])
        if length < 126:
            header.append(0x80 | length)
        elif length < 1 << 16:
            header.append(0x80 | 126)
            header += struct.pack(">H", length)
        else:
            header.append(0x80 | 127)
            header += struct.pack(">Q", length)
        masked = bytes(byte ^ mask[index % 4] for index, byte in enumerate(data))
        try:
            self.sock.sendall(bytes(header) + mask + masked)
        except OSError as error:
            raise ChromeClosed(f"Chrome socket: {error}") from error

    def pump(self, timeout):
        if self.service:
            self.service()
        ready, _, _ = select.select([self.sock], [], [], min(max(timeout, 0), 0.2))
        if not ready:
            return
        try:
            chunk = self.sock.recv(1 << 20)
        except OSError as error:
            raise ChromeClosed(f"Chrome socket: {error}") from error
        if not chunk:
            raise ChromeClosed("Chrome closed the DevTools socket")
        self.buf += chunk
        while True:
            frame = self.next_frame()
            if frame is None:
                return
            fin, opcode, payload = frame
            if opcode == 0x8:
                raise ChromeClosed("Chrome closed the DevTools socket")
            if opcode == 0x9:
                self.send(payload, 0xA)
                continue
            if opcode == 0xA:
                continue
            self.partial = payload if opcode in (0x1, 0x2) else self.partial + payload
            if fin:
                message, self.partial = json.loads(self.partial), b""
                self.dispatch(message)

    def next_frame(self):
        data = self.buf
        if len(data) < 2:
            return None
        length = data[1] & 0x7F
        index = 2
        if length == 126:
            if len(data) < 4:
                return None
            length = struct.unpack(">H", data[2:4])[0]
            index = 4
        elif length == 127:
            if len(data) < 10:
                return None
            length = struct.unpack(">Q", data[2:10])[0]
            index = 10
        mask = None
        if data[1] & 0x80:
            mask = bytes(data[index : index + 4])
            index += 4
        if len(data) < index + length:
            return None
        payload = bytes(data[index : index + length])
        if mask:
            payload = bytes(byte ^ mask[i % 4] for i, byte in enumerate(payload))
        fin, opcode = data[0] & 0x80, data[0] & 0x0F
        del data[: index + length]
        return fin, opcode, payload

    def dispatch(self, message):
        if "id" in message:
            if message["id"] in self.waiting:
                self.responses[message["id"]] = message
        elif self.listener:
            self.listener(message)

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


def click_allow():
    try:
        result = subprocess.run(
            ["osascript", "-e", ALLOW_SCRIPT], capture_output=True, text=True, timeout=20, check=False
        )
    except subprocess.TimeoutExpired:
        return "osascript timed out"
    except OSError as error:
        return str(error)[:200]
    if result.returncode:
        return result.stderr.strip()[:200] or f"osascript exited {result.returncode}"
    if result.stdout.strip() == "clicked":
        log("Clicked Allow.")
    return None


def handshake(port, path):
    key = base64.b64encode(os.urandom(16)).decode()
    request = (
        f"GET {path} HTTP/1.1\r\n"
        f"Host: 127.0.0.1:{port}\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n"
    )
    try:
        sock = socket.create_connection(("127.0.0.1", port), 8)
    except OSError as error:
        raise SystemExit(f"Cannot reach Chrome on port {port} ({error}). Is Chrome running?")
    sock.sendall(request.encode())
    if os.environ.get("DEBUG_CHROMIUM_EXISTING_BROWSER") == "1":
        log('Waiting for Chrome authorization.')
    buf = b""
    deadline = time.monotonic() + ALLOW_SECONDS
    next_click = time.monotonic() + 2
    warned = False
    while b"\r\n\r\n" not in buf:
        now = time.monotonic()
        if now > deadline:
            raise SystemExit(
                f"Chrome did not accept the connection within {ALLOW_SECONDS} s. "
                'Click Allow on "Allow remote debugging?", then start again.'
            )
        ready, _, _ = select.select([sock], [], [], 0)
        if not ready and now >= next_click and os.environ.get("DEBUG_CHROMIUM_EXISTING_BROWSER") == "1":
            problem = click_allow()
            ready, _, _ = select.select([sock], [], [], 0)
            if problem and not warned and not ready:
                warned = True
                log(f"Could not click Allow automatically ({problem}). Click it by hand.")
            next_click = time.monotonic() + 5
        ready, _, _ = select.select([sock], [], [], 1)
        if not ready:
            continue
        chunk = sock.recv(4096)
        if not chunk:
            raise SystemExit("Chrome closed the connection before accepting it.")
        buf += chunk
    head, _, rest = buf.partition(b"\r\n\r\n")
    status = head.split(b"\r\n", 1)[0].decode("latin1", "replace")
    if " 101 " not in status:
        raise SystemExit(f"Chrome refused the connection: {status}")
    sock.settimeout(None)
    return Chrome(sock, rest)


NUMBER = (int, float)
STEP_FIELDS = {
    "media": ({}, {"selector": str, "time": NUMBER, "rate": NUMBER, "play": bool, "pause": bool,
                   "keep_playing": bool, "skip_ads": bool, "captions": (bool, str)}),
    "wait": ({}, {"seconds": NUMBER, "time": NUMBER, "selector": str}),
    "click": ({"selector": str}, {}),
    "overlay": ({}, {"wait": bool}),
    "requests": ({}, {"match": list}),
    "evaluate": ({"expression": str}, {"save": str}),
    "trace": ({"seconds": NUMBER}, {"selector": str, "save": str, "since": str}),
    "screenshot": ({"path": str}, {}),
    "focus": ({}, {}),
}


def validate_step(step, where):
    action = step.get("action") if isinstance(step, dict) else None
    if not isinstance(action, str) or action not in STEP_FIELDS:
        return [f"{where}: unknown action {action!r}"]
    problems = []
    required, optional = STEP_FIELDS[action]
    for field, kind in {**required, **optional}.items():
        if field not in step:
            continue
        value = step[field]
        if (
            not isinstance(value, kind)
            or kind is NUMBER and isinstance(value, bool)
            or isinstance(value, list) and not all(isinstance(item, str) and item for item in value)
        ):
            problems.append(f"{where}: {field} has the wrong type")
    missing = set(required) - set(step)
    if isinstance(step.get('captions'), str) and step['captions'] not in CAPTION_LANGUAGES:
        problems.append(f"{where}: captions language must be one of {', '.join(CAPTION_LANGUAGES)}")
    extra = set(step) - set(required) - set(optional) - {"action"}
    if missing:
        problems.append(f"{where}: {action} needs {sorted(missing)}")
    if extra:
        problems.append(f"{where}: {action} does not take {sorted(extra)}")
    if problems:
        return problems
    for field in ("path", "save"):
        if isinstance(step.get(field), str) and not Path(step[field]).is_absolute():
            problems.append(f"{where}: {field} must be an absolute path")
    if action == "media":
        if step.get("play") and step.get("pause"):
            problems.append(f"{where}: media cannot both play and pause")
        if "rate" in step and not 0.25 <= step["rate"] <= 4:
            problems.append(f"{where}: rate must be 0.25-4")
        if step.get("time", 0) < 0:
            problems.append(f"{where}: time must not be negative")
    if action == "wait":
        if ("seconds" in step) == ("time" in step):
            problems.append(f"{where}: wait needs exactly one of seconds and time")
        elif "seconds" in step and not 0 < step["seconds"] <= 600:
            problems.append(f"{where}: wait seconds must be above 0 and at most 600")
    if action == "requests" and "match" in step and not step["match"]:
        problems.append(f"{where}: match must not be empty")
    if action == "trace" and not 1 <= step["seconds"] <= 600:
        problems.append(f"{where}: trace seconds must be 1-600")
    if action == "trace" and step.get("since", "open") not in ("open", "seek"):
        problems.append(f"{where}: since must be open or seek")
    return problems


def validate(checks):
    if not isinstance(checks, list) or not checks:
        return ["checks must be a non-empty list"]
    problems = []
    for number, check in enumerate(checks):
        where = f"check {number}"
        if not isinstance(check, dict):
            problems.append(f"{where} is not an object")
            continue
        where = f"check {check.get('name', number)!r}"
        extra = set(check) - {"name", "url", "budget", "steps", "on_fail", "fail_screenshot"}
        if extra:
            problems.append(f"{where}: unknown fields {sorted(extra)}")
        if not isinstance(check.get("name"), str) or not check["name"]:
            problems.append(f"{where}: name must be a non-empty string")
        if not str(check.get("url", "")).startswith(("https://", "http://")):
            problems.append(f"{where}: url must start with http:// or https://")
        budget = check.get("budget")
        if not isinstance(budget, (int, float)) or isinstance(budget, bool) or not 1 <= budget <= 600:
            problems.append(f"{where}: budget must be 1-600 seconds")
        if "on_fail" in check and (not isinstance(check["on_fail"], str) or not check["on_fail"]):
            problems.append(f"{where}: on_fail must be a non-empty JavaScript expression")
        if "fail_screenshot" in check and not (
            isinstance(check["fail_screenshot"], str) and Path(check["fail_screenshot"]).is_absolute()
        ):
            problems.append(f"{where}: fail_screenshot must be an absolute path")
        steps = check.get("steps")
        if not isinstance(steps, list) or not steps:
            problems.append(f"{where}: steps must be a non-empty list")
            continue
        for index, step in enumerate(steps):
            found = validate_step(step, f"{where} step {index}")
            problems += found
            if (
                not found
                and step["action"] == "trace"
                and isinstance(budget, (int, float))
                and step["seconds"] >= budget
            ):
                problems.append(f"{where} step {index}: trace seconds must be below the budget")
    return problems


def activate_chrome():
    try:
        result = subprocess.run(
            ["osascript", "-e", ACTIVATE_CHROME], capture_output=True, text=True, timeout=10, check=False
        )
    except subprocess.TimeoutExpired:
        return "osascript timed out"
    except OSError as error:
        return str(error)[:200]
    if result.returncode:
        return result.stderr.strip()[:200] or f"osascript exited {result.returncode}"
    return None


class Tab:

    def __init__(self, chrome, target_id, session, deadline, progress):
        self.chrome = chrome
        self.target_id = target_id
        self.session = session
        self.deadline = deadline
        self.progress = progress
        self.requests = []
        self.seen = set()
        self.watch = None
        self.keep_playing = False
        self.skip_ads = False
        self.rate = None
        self.original_rate = None
        self.id = None
        self.url = None
        self.used = time.monotonic()
        self.expect_motion = False
        self.media_events = []
        self.clock_dropped = False
        self.clock_started = None
        self.stall_since = None
        self.stall_time = None
        self.buffering = False
        self.fail_reason = None
        self.last_error = None
        self.gone = None
        self.video_time = None
        self.label = None
        self.step_started = None
        self.milestone = None
        self.run_id = None
        self.tag = None
        self.extension = None
        self.workers = set()
        self.attached = set()
        self.worker_targets = []
        self.worker_events = []
        self.saw_view = False
        self.seek_mark = None

    def on_event(self, event):
        method = event.get("method")
        params = event.get("params", {})
        session = event.get("sessionId")
        if method == "Target.detachedFromTarget":
            if params.get("sessionId") == self.session:
                self.lost("closed")
            if params.get("sessionId") in self.workers:
                self.workers.discard(params["sessionId"])
                self.attached.discard(params.get("targetId"))
        elif method == "Target.targetCreated":
            if params.get("targetInfo", {}).get("type") == "service_worker":
                self.worker_targets.append(params["targetInfo"])
        elif session in self.workers:
            if method == "Runtime.consoleAPICalled":
                self.worker_event(params)
        elif session != self.session:
            return
        elif method == "Network.requestWillBeSent":
            url = public_url(params["request"]["url"])
            if url not in self.seen and len(self.requests) < 5000:
                self.seen.add(url)
                self.requests.append(url)
        elif method == "Inspector.targetCrashed":
            self.lost("crashed")
        elif method == "Inspector.detached":
            reason = params.get("reason", "")
            self.lost("closed" if reason == "target_closed" else f"detached ({reason})")

    def worker_event(self, params):
        args = params.get("args") or []
        text = args[0].get("value") if args else None
        if not isinstance(text, str) or not text.startswith(TRACE_PREFIX):
            return
        if len(self.worker_events) >= WORKER_EVENTS:
            return
        try:
            event = json.loads(text[len(TRACE_PREFIX):])
        except ValueError:
            return
        if isinstance(event, dict):
            self.worker_events.append((params.get("timestamp") or time.time() * 1000, event))
            self.saw_view = self.saw_view or (event.get("e") == "view" and event.get("run") == self.run_id)

    def watch_worker(self):
        self.run_id = secrets.token_hex(8)
        root = "document.documentElement"
        self.tag = (f"(() => {{ if ({root}.getAttribute({json.dumps(TRACE_ATTRIBUTE)}) !== {json.dumps(self.run_id)}) "
                    f"{root}.setAttribute({json.dumps(TRACE_ATTRIBUTE)}, {json.dumps(self.run_id)}); "
                    f"return {root}.getAttribute({json.dumps(TRACE_WORKER_ATTRIBUTE)}); }})()")
        self.chrome.call("Target.setDiscoverTargets", {"discover": True})

    def pump_worker(self):
        try:
            answer = self.evaluate(self.tag)
        except CdpError:
            answer = None
        if not self.extension and isinstance(answer, str) and re.fullmatch(r"[a-p]{32}", answer):
            self.extension = f"chrome-extension://{answer}"
        if not self.extension:
            return
        script = f"{self.extension}/background.js"
        pending, self.worker_targets = self.worker_targets, []
        for info in pending:
            if info.get("url") != script or info.get("targetId") in self.attached:
                continue
            try:
                session = self.chrome.call(
                    "Target.attachToTarget", {"targetId": info["targetId"], "flatten": True}
                )["sessionId"]
                self.workers.add(session)
                self.attached.add(info["targetId"])
                self.chrome.call("Runtime.enable", session=session)
            except (CdpError, KeyError):
                continue

    def await_worker(self):
        limit = time.monotonic() + WORKER_WAIT_SECONDS
        while not self.workers and time.monotonic() < min(limit, self.deadline):
            self.check_gone()
            self.pump_worker()
            self.chrome.idle(0.1)
        self.pump_worker()

    def stop_worker(self, keep_discovery=False):
        for session in list(self.workers):
            try:
                self.chrome.call("Target.detachFromTarget", {"sessionId": session}, timeout=5)
            except CdpError:
                pass
        self.workers.clear()
        if self.run_id and not keep_discovery:
            try:
                self.chrome.call("Target.setDiscoverTargets", {"discover": False}, timeout=5)
            except CdpError:
                pass

    def lost(self, how):
        if not self.gone:
            at = f" at video {self.video_time} s" if self.video_time is not None else ""
            self.gone = f"tab {how}{at}"

    def check_gone(self):
        if self.gone:
            raise TabGone(self.gone)

    def remember(self, value):
        if isinstance(value, dict) and isinstance(value.get("time"), (int, float)):
            self.video_time = value["time"]
        return value

    def note_stall(self, value):
        self.buffering = False
        if not isinstance(value, dict) or "ready" not in value:
            self.stall_since = None
            return None
        problem = media_error(value)
        if problem:
            self.fail_reason = problem
            return FAIL
        if value.get("ended") or value.get("ad"):
            self.stall_since = None
            return None
        ready = value.get("ready")
        if not isinstance(ready, (int, float)) or ready < 3:
            self.stall_since = None
            self.buffering = True
            return None
        now = time.monotonic()
        mark = value.get("time")
        if self.stall_time != mark or self.stall_since is None:
            self.stall_time = mark
            self.stall_since = now
            return None
        if now - self.stall_since >= STALL_SECONDS:
            state = "paused" if value.get("paused") else f"readyState {ready}"
            self.fail_reason = f"video time stuck at {mark} s, {state}"
            return FAIL
        return None

    def attach_clock(self, stats):
        if self.clock_started is not None:
            media_clock(stats, self.media_events, self.clock_started, time.time() * 1000, self.rate)
        if self.clock_dropped:
            stats['clockTruncated'] = True

    def trace_events(self):
        tabs = {event.get('tab') for _, event in self.worker_events
                if event.get('e') == 'view' and event.get('run') == self.run_id and event.get('tab') is not None}
        ids = {event.get('id') for _, event in self.worker_events
               if event.get('e') == 'batch' and base_tab(event.get('tab')) in tabs}
        return [(stamp, event) for stamp, event in self.worker_events
                if (event.get('e') == 'view' and event.get('run') == self.run_id)
                or (event.get('e') != 'view' and event.get('id') in ids)]

    def call(self, method, params=None, timeout=20):
        self.check_gone()
        try:
            return self.chrome.call(
                method, params, session=self.session, timeout=timeout, abort=lambda: self.gone
            )
        except CdpError:
            self.check_gone()
            raise

    def evaluate(self, expression, timeout=8):
        result = self.call(
            "Runtime.evaluate",
            {"expression": expression, "returnByValue": True, "awaitPromise": True},
            timeout=timeout,
        )
        if "exceptionDetails" in result:
            details = result["exceptionDetails"]
            text = details.get("exception", {}).get("description") or details.get("text")
            raise CdpError(str(text)[:300])
        return result.get("result", {}).get("value")

    def sample(self, expression):
        try:
            value = self.evaluate(expression, timeout=max(0.001, min(8, self.deadline - time.monotonic())))
        except CdpError as error:
            self.last_error = str(error)
            return None
        self.last_error = None
        return value

    def trusted_skip(self):
        value = self.sample(
            "(() => { const node = document.querySelector("
            + json.dumps(SKIP_AD)
            + "); if (!node) return null; const rect = node.getBoundingClientRect();"
            " if (rect.width < 2 || rect.height < 2) return null;"
            " return {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2}; })()"
        )
        if not isinstance(value, dict):
            return
        point = {"x": value["x"], "y": value["y"]}
        try:
            self.call("Input.dispatchMouseEvent", {"type": "mouseMoved", **point})
            for kind in ("mousePressed", "mouseReleased"):
                self.call("Input.dispatchMouseEvent", {
                    "type": kind, **point, "button": "left", "clickCount": 1,
                })
        except CdpError:
            return

    def until(self, probe, passed):
        beat = time.monotonic() + HEARTBEAT_SECONDS
        while True:
            self.check_gone()
            if time.monotonic() >= self.deadline:
                return False, None
            if self.run_id:
                self.pump_worker()
            observed = None
            if self.watch:
                observed = self.remember(self.sample(self.watch))
                if isinstance(observed, dict):
                    self.media_events.extend(observed.pop('clockEvents', []))
                    self.clock_dropped |= observed.pop('clockDropped', False)
                    if observed.get("ad") and self.skip_ads:
                        self.trusted_skip()
            value = probe()
            if time.monotonic() >= self.deadline:
                return False, value
            if isinstance(value, dict) and "ready" in value:
                observed = self.remember(value)
            if self.expect_motion and self.note_stall(observed) is FAIL:
                return FAIL, observed
            verdict = passed(value)
            if verdict is FAIL:
                return FAIL, value
            if verdict:
                return True, value
            now = time.monotonic()
            left = self.deadline - now
            if left <= 0:
                return False, value
            if self.label and now >= beat:
                waited = round(now - self.step_started)
                event = {**self.label, "state": "wait", "waited": waited, "video": self.video_time}
                if self.buffering:
                    event["buffering"] = True
                self.progress(event)
                beat = now + HEARTBEAT_SECONDS
            self.chrome.idle(min(POLL_SECONDS, left))

    def loaded(self):
        ok, _ = self.until(
            lambda: self.sample("location.href"), lambda href: bool(href) and href != "about:blank"
        )
        return ok

    def run(self, step, label):
        self.label = label
        self.milestone = None
        self.fail_reason = None
        self.progress({**label, "state": "start"})
        started = self.step_started = time.monotonic()
        try:
            result = getattr(self, "do_" + step["action"].replace("-", "_"))(step)
        except (CdpError, TabGone) as error:
            result = {"ok": False, "error": str(error)}
            if self.milestone:
                result["last"] = self.milestone
        result = {"action": step["action"], **result, "seconds": round(time.monotonic() - started, 1)}
        if not result["ok"] and "error" not in result and "reason" not in result:
            result["reason"] = "budget spent"
            if self.last_error:
                result["page_error"] = self.last_error
        event = {**label, "state": "end", "ok": result["ok"], "seconds": result["seconds"]}
        if step["action"] == "trace" and isinstance(result.get("stats"), dict):
            detail = trace_line(result["stats"])
            fail = result.get("value") if isinstance(result.get("value"), dict) else None
            if fail and fail.get("fail"):
                detail = f"{detail}, {fail['fail']}"
            event["detail"] = detail
        self.progress(event)
        return result

    def video_probe(self, selector, before=""):
        return f"""(() => {{
          {before}
          const video = document.querySelector({json.dumps(selector)});
          if (!video) return null;
          {video_report()}
        }})()"""

    def watch_probe(self, selector):
        before = (f"const skip = document.querySelector({json.dumps(SKIP_AD)}); if (skip) skip.click();"
                  if self.skip_ads else "")
        probe = self.video_probe(selector, before)
        keep = []
        if self.rate is not None:
            keep.append(set_rate(self.rate))
        if self.keep_playing:
            keep.append(PLAY_MEDIA)
        probe = probe.replace("if (!video) return null;", "if (!video) return null;\n" + MEDIA_CLOCK + " ".join(keep))
        return probe.replace("return {time:", "return {clockEvents, clockDropped, time:")

    def restore(self):
        self.rate = None
        if self.original_rate is None:
            return
        try:
            self.evaluate(
                f"(() => {{ for (const video of document.querySelectorAll('video')) {{ {set_rate(self.original_rate)} }} "
                "return true; })()",
                timeout=5,
            )
        except (CdpError, TabGone):
            pass

    def do_media(self, step):
        selector = step.get("selector", "video")
        target, rate = step.get("time"), step.get("rate")
        play, pause = step.get("play", False), step.get("pause", False)
        captions = step.get("captions", False)
        self.keep_playing = step.get("keep_playing", self.keep_playing and not pause)
        self.skip_ads = step.get("skip_ads", self.skip_ads)
        if captions and (play or self.keep_playing):
            started = self.do_media({key: value for key, value in step.items()
                                     if key not in ("captions", "time")} | {"play": True})
            if not started["ok"]:
                return started
        if rate is not None and self.original_rate is None:
            current = self.sample(f"document.querySelector({json.dumps(selector)})?.playbackRate")
            if isinstance(current, (int, float)) and not isinstance(current, bool):
                self.original_rate = current
        if rate is not None:
            self.rate = rate
        actions = []
        if rate is not None:
            actions.append(set_rate(rate))
        if play:
            actions.append(PLAY_MEDIA)
        if pause:
            actions.append("if (!video.paused) video.pause();")
        if captions:
            actions.append(f"""
              if (video.readyState < 3 || {AD_SHOWING}) return {{page, ...(() => {{ {video_report()} }})()}};
              const requested = {json.dumps(captions if isinstance(captions, str) else None)};
              const language = {CAPTION_LANGUAGE};
              const player = document.querySelector('#movie_player');
              if (player?.getOption) {{
                const cc = player.querySelector('.ytp-subtitles-button');
                const tracks = player.getOption('captions', 'tracklist');
                if (Array.isArray(tracks) && tracks.length) {{
                  const selected = player.getOption('captions', 'track');
                  const wanted = requested ? tracks.find(t => language(t.languageCode) === requested) : selected || tracks[0];
                  if (!wanted) return {{page, ...(() => {{ {video_report()} }})(),
                    captionError: 'Caption language ' + requested + ' unavailable; available: ' + tracks.map(t => t.languageCode).join(', ')}};
                  if (!selected || language(selected.languageCode) !== language(wanted.languageCode))
                    player.setOption('captions', 'track', wanted);
                }}
                const selected = player.getOption('captions', 'track');
                captionLanguage = language(selected?.languageCode);
                captionsOn = Boolean(selected && cc?.getAttribute('aria-pressed') === 'true');
              }} else {{
                const tracks = {NATIVE_TRACKS};
                const wanted = requested ? tracks.find(t => language(t.language) === requested) : tracks.find(t => t.mode === 'showing') || tracks[0];
                if (requested && tracks.length && !wanted) return {{page, ...(() => {{ {video_report()} }})(),
                  captionError: 'Caption language ' + requested + ' unavailable; available: ' + tracks.map(t => t.language).join(', ')}};
                if (wanted) {{
                  for (const track of tracks) if (track !== wanted && track.mode === 'showing') track.mode = 'disabled';
                  if (wanted.mode !== 'showing') wanted.mode = 'showing';
                  captionLanguage = language(wanted.language);
                  captionsOn = wanted.mode === 'showing';
                }}
              }}
            """)

        refresh = (f"document.documentElement.setAttribute({json.dumps(TRACE_REFRESH_ATTRIBUTE)}, "
                   f"{json.dumps(secrets.token_hex(8))});" if captions and self.run_id else "")

        def media_probe(seek):
            jump = (f"if (!{AD_SHOWING} && Math.abs(video.currentTime - {target}) > 1.5) "
                    "{ const player = document.querySelector('#movie_player'); "
                    f"if (player && typeof player.seekTo === 'function') player.seekTo({target}, true); "
                    f"else video.currentTime = {target}; seeked = true; }}" if seek else "")
            return f"""(() => {{
          const refused = {YOUTUBE_REFUSAL};
          const page = {PAGE_REPORT};
          if (refused) return {{refused, page}};
          const video = document.querySelector({json.dumps(selector)});
          if (!video) return {{page}};
          if (video.error || video.readyState < 1) return {{page, ...(() => {{ {video_report()} }})()}};
          let captionLanguage = null, captionsOn = {NATIVE_TRACKS}.some(t => t.mode === 'showing');
          {" ".join(actions)}
          let seeked = false;
          {jump}
          {refresh}
          return {{...(() => {{ {video_report()} }})(), page, seeked,
            captions: captionsOn, captionLanguage}};
        }})()"""

        probe, seek_probe = media_probe(False), media_probe(True)
        seeking = {"due": target is not None, "count": 0, "at": None}
        last_sample = None
        source = None
        began = time.time() * 1000

        def sample():
            nonlocal last_sample
            due = seeking["due"]
            if captions and self.sample(f"""(() => {{
              const video = document.querySelector({json.dumps(selector)});
              const cc = document.querySelector('#movie_player .ytp-subtitles-button');
              const rect = cc?.getBoundingClientRect();
              return Boolean(video && video.readyState >= 3 && !{AD_SHOWING} &&
                cc?.getAttribute('aria-pressed') === 'false' && rect.width && rect.height);
            }})()"""):
                self.do_click({"selector": "#movie_player .ytp-subtitles-button"})
            stamp = time.time() * 1000
            value = self.sample(seek_probe if due else probe)
            if isinstance(value, dict):
                last_sample = value
            if due and isinstance(value, dict) and 'seeked' in value and value.get("ad") is False:
                seeking["due"] = False
                seeking["at"] = time.monotonic()
                seeking["count"] += value["seeked"]
                self.seek_mark = (stamp, value["time"])
            return value
        if play or self.keep_playing:
            self.stall_since = None
            self.expect_motion = True
        if pause:
            self.stall_since = None
            self.expect_motion = False
        self.watch = (
            self.watch_probe(selector) if self.expect_motion or self.skip_ads or self.rate is not None else None
        )
        origin = [None]

        def passed(value):
            nonlocal source
            if not isinstance(value, dict):
                return False
            if value.get("refused"):
                self.fail_reason = (f"YouTube refused playback: {value['refused']}; no retry or flag gets past "
                                    "this network check, so measure X or switch networks")
                return FAIL
            problem = media_error(value) or value.get('captionError')
            if problem:
                self.fail_reason = problem
                return FAIL
            if value.get('ready', 0) < 1 or 'seeked' not in value:
                return False
            if value.get("ad"):
                return False
            if target is not None:
                played = (time.monotonic() - seeking["at"]) * max(value["rate"], rate or 0)
                if not target - 1.5 <= value["time"] <= target + 1.5 + played:
                    if seeking["count"] >= MEDIA_SEEKS:
                        self.fail_reason = f"video left {target} s after {seeking['count']} seeks, now at {value['time']} s"
                        return FAIL
                    seeking["due"] = True
                    return False
                if value["ready"] < 3:
                    return False
            if rate is not None and value["rate"] != rate:
                return False
            if pause and not value["paused"]:
                return False
            if captions and not value["captions"]:
                return False
            if captions and self.run_id:
                source = next((event for stamp, event in reversed(self.worker_events)
                               if stamp >= began and event.get('run') == self.run_id
                               and event.get('e') == 'view' and caption_key(event)
                               and event.get('language') == value['captionLanguage']), None)
                if source and source.get('language') == source.get('targetLanguage'):
                    self.fail_reason = f"Source and target language are both {source['language']}; no translation task"
                    return FAIL
                if not source:
                    return False
            if play and not value["ended"]:
                if value["paused"]:
                    return False
                if origin[0] is None:
                    origin[0] = value["time"]
                    return False
                return value["time"] != origin[0]
            return True

        ok, value = self.until(sample, passed)
        value = value or last_sample
        if isinstance(value, dict):
            value.pop("seeked", None)
        result = {"ok": ok is True, "video": value if value and 'ready' in value else None}
        if value:
            result['page'] = value.pop('page', None)
        if captions and self.run_id:
            result['captionSource'] = {'ready': source is not None,
                                       'language': source and source.get('language')}
            if source is None:
                result['captionSource']['reason'] = 'No parsed source caption for the selected language; check captions and the loaded trace build'
        if target is not None:
            result["seeks"] = seeking["count"]
        if self.fail_reason:
            result.update(reason="fail", value={"fail": self.fail_reason})
        return result

    def do_wait(self, step):
        selector = step.get("selector", "video")
        probe = self.video_probe(selector)
        if "seconds" in step:
            end = time.monotonic() + step["seconds"]
            ok, _ = self.until(lambda: time.monotonic() >= end, bool)
            return {"ok": ok is True, "video": self.sample(probe)}
        target = step["time"]
        ok, value = self.until(
            lambda: self.sample(probe),
            lambda value: isinstance(value, dict) and (value["time"] >= target or value["ended"]),
        )
        result = {"ok": ok is True, "video": value}
        if self.fail_reason:
            result.update(reason="fail", value={"fail": self.fail_reason})
        return result

    def do_click(self, step):
        expression = f"""(() => {{
          const node = document.querySelector({json.dumps(step["selector"])});
          if (!node) return null;
          node.scrollIntoView({{block: 'center', inline: 'center'}});
          const rect = node.getBoundingClientRect();
          if (!rect.width || !rect.height) return null;
          return {{tag: node.tagName.toLowerCase(), text: (node.textContent || '').trim().slice(0, 60),
                   x: rect.x + rect.width / 2, y: rect.y + rect.height / 2}};
        }})()"""
        ok, value = self.until(lambda: self.sample(expression), lambda value: value is not None)
        if not ok:
            return {"ok": False, "clicked": None}
        point = {"x": value["x"], "y": value["y"]}
        self.call("Input.dispatchMouseEvent", {"type": "mouseMoved", **point})
        for event in ("mousePressed", "mouseReleased"):
            self.call("Input.dispatchMouseEvent", {
                "type": event, **point, "button": "left", "clickCount": 1,
            })
        return {"ok": True, "clicked": {key: value[key] for key in ("tag", "text")}}

    def do_overlay(self, step):
        if not step.get("wait"):
            value = self.remember(self.sample(OVERLAY))
            return {"ok": value is not None, "overlay": value}

        def shown(line):
            return bool(line and line["visible"] and not line["hidden"] and line["text"])

        def passed(value):
            if not value or not shown(value.get("original")) or not shown(value.get("translation")):
                return False
            translation = value["translation"]
            return translation["text"] not in LOADING_TEXTS and not translation["error"]

        ok, value = self.until(lambda: self.remember(self.sample(OVERLAY)), passed)
        return {"ok": ok is True, "overlay": value}

    def do_requests(self, step):
        hints = [hint.lower() for hint in step.get("match", [])]
        if not hints:
            return {"ok": True, "count": len(self.requests), "urls": self.requests[:200]}

        def matches():
            return [url for url in self.requests if any(hint in url.lower() for hint in hints)]

        ok, value = self.until(matches, bool)
        return {"ok": ok is True, "count": len(self.requests), "urls": (value or [])[:50]}

    def do_focus(self, _step):
        if os.environ.get("DEBUG_CHROMIUM_EXISTING_BROWSER") != "1":
            return {"ok": False, "error": "focus requires an explicitly selected existing browser"}
        try:
            self.chrome.call("Target.activateTarget", {"targetId": self.target_id})
        except CdpError as error:
            return {"ok": False, "error": str(error)}
        problem = activate_chrome()
        limit = min(self.deadline, time.monotonic() + FOCUS_SECONDS)
        visibility = self.sample("document.visibilityState")
        while visibility != "visible" and time.monotonic() < limit:
            self.chrome.idle(0.3)
            visibility = self.sample("document.visibilityState")
        result = {"ok": visibility == "visible", "visibility": visibility}
        if problem:
            result["note"] = problem
        return result

    def do_evaluate(self, step):
        def passed(value):
            if isinstance(value, dict) and "fail" in value:
                return FAIL
            return value not in (None, False, 0, "")

        verdict, value = self.until(lambda: self.sample(step["expression"]), passed)
        result = {"ok": verdict is True}
        if verdict is FAIL:
            result["reason"] = "fail"
        if step.get("save"):
            result["saved"] = save_json(step["save"], value)
            result["value"] = clip(value, PREVIEW_CHARS)
        else:
            result["value"] = clip(value)
        return result

    def do_trace(self, step):
        self.expect_motion = True
        started = time.time() * 1000
        self.clock_started = started
        self.clock_dropped = False
        self.media_events = []
        count_from = step.get("since")
        if count_from == "seek" and self.seek_mark is None:
            return {"ok": False, "reason": "fail", "value": {"fail": "since seek needs an earlier media step with time"}}
        selector = json.dumps(step.get("selector", "video"))
        probe = f"""(() => {{
          const video = document.querySelector({selector});
          if (!video) return null;
          {video_report()}
        }})()"""
        progress = {"played": 0.0, "mark": None, "before": None, "last": None, "last_at": None,
                    "playing_since": None, "milestone": TRACE_MILESTONE, "ad": False}

        def summary():
            before = progress["before"] or 0.0
            full = summarize_worker(self.worker_events, self.run_id, started, progress["played"] - before,
                                    since=progress["mark"], before=before)
            if count_from:
                full["stats"]["since"] = count_from
            full['stats']['requested'] = step['seconds']
            if progress["ad"]:
                full['stats']['ad'] = True
            return full

        def passed(value):
            if not isinstance(value, dict):
                return False
            self.remember(value)
            progress["ad"] = progress["ad"] or value["ad"]
            moving = not value["paused"] and not value["ad"]
            if moving and count_from and progress["before"] is None:
                now = time.time() * 1000
                mark = self.seek_mark if count_from == "seek" else settled(self.worker_events, self.run_id, now)
                if mark:
                    offset = value["time"] - mark[1]
                    reach = (now - mark[0]) / 1000 * MAX_RATE + MARK_SLACK_SECONDS
                    if count_from == "seek" and not -MARK_SLACK_SECONDS <= offset <= reach:
                        self.fail_reason = f"video at {value['time']} s, out of reach of {mark[1]} s since the seek"
                        return FAIL
                    progress["mark"] = mark
                    progress["before"] = progress["played"] = max(0.0, offset)
            last, now = progress["last"], time.monotonic()
            if moving and last is not None and continuous(value["time"] - last, now - progress["last_at"]):
                progress["played"] += value["time"] - last
            elif moving and last is not None and count_from == 'seek' and (
                    value['time'] < last - MARK_SLACK_SECONDS or
                    value['time'] - last > (now - progress['last_at']) * MAX_RATE + MARK_SLACK_SECONDS):
                self.fail_reason = f"video jumped from {last} s to {value['time']} s during the landing trace"
                return FAIL
            progress["last"] = value["time"] if moving else None
            progress["last_at"] = now
            if moving and progress["playing_since"] is None:
                progress["playing_since"] = time.monotonic()
            if progress["played"] >= progress["milestone"]:
                progress["milestone"] += TRACE_MILESTONE
                stats = summary()["stats"]
                self.attach_clock(stats)
                self.milestone = stats
            since = progress["playing_since"]
            if not self.saw_view and since is not None and time.monotonic() - since > WORKER_QUIET_SECONDS:
                return FAIL
            return progress["played"] >= step["seconds"] or value["ended"]

        try:
            verdict, _ = self.until(lambda: self.sample(probe), passed)
        except (TabGone, ChromeClosed, ClientGone):
            stats = summary()["stats"]
            self.attach_clock(stats)
            self.milestone = stats
            if step.get('save'):
                save_json(step['save'], {**summary(), 'stats': stats, 'events': self.trace_events(),
                                        'media': self.media_events, 'interrupted': True})
            raise
        full = summary()
        self.attach_clock(full["stats"])
        if self.fail_reason or (verdict is True and not self.saw_view):
            verdict = FAIL
        result = {"ok": verdict is True}
        full['stats']['complete'] = verdict is True and progress['played'] >= step['seconds']
        if verdict is FAIL:
            if self.fail_reason:
                why = self.fail_reason
            elif not self.extension:
                why = ("no answer from Subline in this tab; it is off for this site, or Chrome runs a build "
                       "from before tracing, so run live reload")
            elif not self.attached:
                why = "Subline's service worker never appeared"
            else:
                why = "no trace events from Subline; run live reload so Chrome runs this build"
            result.update(reason="fail", value={"fail": why})
        result["stats"] = full["stats"]
        if len(self.worker_events) >= WORKER_EVENTS:
            result["stats"]["truncated"] = True
        result["longest"] = sorted(full["episodes"], key=lambda e: -e["seconds"])[:5]
        measured = [s for s in full["sentences"] if s["lag"] is not None]
        result["slowest"] = sorted(measured, key=lambda s: -s["lag"])[:5]
        if step.get("save"):
            views = [[stamp, e] for stamp, e in self.worker_events if e.get("e") == "view" and e.get("run") == self.run_id]
            result["saved"] = save_json(step["save"], {**full, "views": views,
                                                     "events": self.trace_events(), "media": self.media_events})
        return result

    def screenshot(self, path):
        path = Path(path)
        jpeg = path.suffix.lower() in (".jpg", ".jpeg")
        params = {"format": "jpeg", "quality": 88} if jpeg else {"format": "png"}
        data = self.call("Page.captureScreenshot", params, timeout=30)["data"]
        return write_file(path, base64.b64decode(data))

    def do_screenshot(self, step):
        return {"ok": True, "path": self.screenshot(step["path"])}


class Holder:
    def __init__(self, chrome, chrome_port, endpoint_path=None):
        self.chrome = chrome
        self.chrome_port = chrome_port
        self.endpoint_path = endpoint_path
        self.existing_browser = os.environ.get("DEBUG_CHROMIUM_EXISTING_BROWSER") == "1"
        self.token = secrets.token_hex(16)
        self.owner = session_id()
        if not self.owner:
            raise ValueError("Start a session through live.py start")
        self.server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.server.bind(("127.0.0.1", 0))
        self.server.listen(8)
        self.port = self.server.getsockname()[1]
        self.started = time.time()
        self.tabs = {}
        self.opened = 0
        self.watchers = []
        self.temporary = []
        self.active_client = None
        self.active = None
        chrome.listener = self.dispatch
        chrome.service = self.service_clients

    def service_clients(self):
        if self.active_client is None:
            return
        ready, _, _ = select.select([self.active_client, self.server], [], [], 0)
        if self.active_client in ready:
            if not self.active_client.recv(1, socket.MSG_PEEK):
                self.active_client = None
                raise ClientGone('client disconnected; cancelled its active command')
        if self.server in ready:
            client, _ = self.server.accept()
            with client:
                try:
                    self.handle(client, busy=True)
                except OSError:
                    pass

    def status(self):
        tabs = [{'tab': tab.id, 'url': tab.url, 'idle': round(time.monotonic() - tab.used),
                 'video': tab.video_time} for tab in self.tabs.values()]
        return {'done': True, 'ok': True, 'pid': os.getpid(), 'chrome_port': self.chrome_port,
                'endpoint_path': self.endpoint_path,
                'existing_browser': self.existing_browser,
                'started': self.started, 'idle_minutes': IDLE_SECONDS // 60, 'tabs': tabs,
                'state': 'running' if self.active else 'ready', 'active': self.active}

    def dispatch(self, event):
        for tab in list(self.tabs.values()):
            tab.on_event(event)
        for watcher in list(self.watchers):
            watcher(event)

    def publish(self):
        targets = [tab.target_id for tab in self.tabs.values()] + self.temporary
        write_state({"pid": os.getpid(), "port": self.port, "token": self.token,
                     "owner": self.owner, "chrome_port": self.chrome_port,
                     "endpoint_path": self.endpoint_path, "existing_browser": self.existing_browser,
                     "tabs": targets})

    def open_tab(self, url, trace, deadline, progress):
        target_id = self.chrome.call("Target.createTarget", {"url": "about:blank"})["targetId"]
        try:
            session = self.chrome.call(
                "Target.attachToTarget", {"targetId": target_id, "flatten": True}
            )["sessionId"]
        except CdpError:
            self.close_target(target_id)
            raise
        tab = Tab(self.chrome, target_id, session, deadline, progress)
        self.opened += 1
        tab.id, tab.url = f"t{self.opened}", url
        self.tabs[tab.id] = tab
        self.publish()
        try:
            self.chrome.call("Network.enable", session=session)
            self.chrome.call("Inspector.enable", session=session)
            self.chrome.call("Page.enable", session=session)
            self.chrome.call("Page.addScriptToEvaluateOnNewDocument", {"source": MUTE_MEDIA}, session=session)
            if trace:
                tab.watch_worker()
            navigated = self.chrome.call("Page.navigate", {"url": url}, session=session)
            if navigated.get("errorText"):
                raise CdpError(f"navigation failed: {navigated['errorText']}")
            if not tab.loaded():
                raise CdpError("page did not commit within the budget")
            if tab.run_id:
                tab.await_worker()
        except (CdpError, TabGone):
            self.close_tab(tab)
            raise
        return tab

    def close_target(self, target_id):
        try:
            self.chrome.call("Target.closeTarget", {"targetId": target_id}, timeout=10)
        except CdpError:
            pass

    def close_tab(self, tab):
        if not tab.gone:
            tab.restore()
        self.tabs.pop(tab.id, None)
        tab.stop_worker(keep_discovery=any(other.run_id for other in self.tabs.values()))
        self.close_target(tab.target_id)
        self.publish()

    def close_idle_tabs(self):
        for tab in list(self.tabs.values()):
            if time.monotonic() - tab.used > TAB_IDLE_SECONDS:
                log(f"Closing tab {tab.id} after {TAB_IDLE_SECONDS} s without a request.")
                self.close_tab(tab)

    def serve(self):
        idle_until = time.monotonic() + IDLE_SECONDS
        while True:
            left = idle_until - time.monotonic()
            if left <= 0:
                log(f"No request for {IDLE_SECONDS} s. Closing.")
                return
            ready, _, _ = select.select([self.server, self.chrome.sock], [], [], min(left, 30))
            if self.chrome.sock in ready:
                self.chrome.pump(0)
            self.close_idle_tabs()
            if self.server in ready:
                client, _ = self.server.accept()
                with client:
                    try:
                        self.handle(client)
                    except OSError as error:
                        log(f"Client went away: {error}")
                idle_until = time.monotonic() + IDLE_SECONDS

    def handle(self, client, busy=False):
        client.settimeout(0.2 if busy else 10)
        try:
            with client.makefile("rb") as stream:
                request = json.loads(stream.readline(1 << 22))
        except ValueError:
            return
        token = str(request.get("token", "")) if isinstance(request, dict) else ""
        if not hmac.compare_digest(token.encode(), self.token.encode()):
            reply(client, {"done": True, "ok": False, "error": "bad token"})
            return
        client.settimeout(None)
        method = request.get("method")
        params = request.get("params") or {}
        if method != "Session.status" and request.get("owner") != self.owner:
            reply(client, {"done": True, "ok": False, "error": "Holder belongs to another session"})
            return
        if method == "Session.status":
            reply(client, self.status())
        elif busy:
            reply(client, {'done': True, 'ok': False, 'error': 'Holder is busy', 'active': self.active})
        elif method in ('Session.run', 'Session.open', 'Session.do', 'Session.close', 'Session.reload'):
            self.active_client = client
            self.active = {'method': method, 'tab': params.get('tab'), 'started': time.time()}
            try:
                if method == 'Session.run':
                    self.run(client, params.get('checks'))
                elif method == 'Session.reload':
                    self.reload(client, params.get('extension'))
                else:
                    getattr(self, method.split('.')[1])(client, params)
            finally:
                self.active_client = None
                self.active = None
        else:
            reply(client, {"done": True, "ok": False, "error": f"unknown method {method!r}"})

    def reload(self, client, extension):
        if not isinstance(extension, str) or not re.fullmatch(r"[a-p]{32}", extension):
            reply(client, {"done": True, "ok": False, "error": "extension must be a 32-letter extension id"})
            return
        origin = f"chrome-extension://{extension}"
        workers = []

        def watch(event):
            info = event.get("params", {}).get("targetInfo", {})
            if event.get("method") == "Target.targetCreated" and info.get("url") == f"{origin}/background.js":
                workers.append(info.get("targetId"))

        def evaluate(session, expression):
            result = self.chrome.call("Runtime.evaluate", {"expression": expression, "returnByValue": True},
                                      session=session, timeout=5)
            return result.get("result", {}).get("value")

        def popup():
            target = self.chrome.call("Target.createTarget", {"url": f"{origin}/popup.html"})["targetId"]
            self.temporary.append(target)
            self.publish()
            session = self.chrome.call("Target.attachToTarget", {"targetId": target, "flatten": True})["sessionId"]
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                try:
                    name = evaluate(session, "chrome.runtime.getManifest().name")
                    if isinstance(name, str):
                        return session, name
                except CdpError:
                    pass
                self.chrome.idle(0.3)
            return session, None

        log(f"Reloading {origin}.")
        self.watchers.append(watch)
        try:
            self.chrome.call("Target.setDiscoverTargets", {"discover": True})
            session, name = popup()
            if not isinstance(name, str) or not name.startswith(SUBLINE_NAME):
                raise CdpError(f"{origin} is not Subline, or Chrome did not load it from that folder")
            before = set(workers)
            try:
                evaluate(session, "chrome.runtime.reload()")
            except CdpError:
                pass
            deadline = time.monotonic() + 15
            while not set(workers) - before and time.monotonic() < deadline:
                self.chrome.idle(0.3)
            if not set(workers) - before and popup()[1] != name:
                raise CdpError("Subline did not come back after reloading; turn it on at chrome://extensions")
            log(f"Reloaded {name}.")
            reply(client, {"done": True, "ok": True, "name": name})
        except CdpError as error:
            log(f"Reload failed: {error}")
            reply(client, {"done": True, "ok": False, "error": str(error)})
        finally:
            self.watchers.remove(watch)
            if not any(tab.run_id for tab in self.tabs.values()):
                try:
                    self.chrome.call("Target.setDiscoverTargets", {"discover": False}, timeout=5)
                except CdpError:
                    pass
            for target in self.temporary:
                self.close_target(target)
            self.temporary.clear()
            self.publish()

    def run(self, client, checks):
        problems = validate(checks)
        if problems:
            reply(client, {"done": True, "ok": False, "error": "; ".join(problems)})
            return
        passed = 0
        for check in checks:
            log(f"Check {check['name']}: {check['url']}")
            report = self.check(check, lambda event: reply(client, {"progress": event}))
            passed += report["ok"]
            log(f"Check {check['name']}: {'ok' if report['ok'] else 'failed'} in {report['seconds']} s")
            reply(client, report)
        reply(client, {"done": True, "ok": passed == len(checks), "passed": passed, "total": len(checks)})

    def open(self, client, params):
        url, timeout = params.get("url"), params.get("timeout", 60)
        if not isinstance(url, str) or not url.startswith(("https://", "http://")):
            reply(client, {"done": True, "ok": False, "error": "url must start with http:// or https://"})
            return
        if not isinstance(timeout, (int, float)) or isinstance(timeout, bool) or not 1 <= timeout <= 600:
            reply(client, {"done": True, "ok": False, "error": "timeout must be 1-600 seconds"})
            return
        try:
            tab = self.open_tab(url, bool(params.get("trace")), time.monotonic() + timeout, lambda _event: None)
        except (CdpError, TabGone) as error:
            reply(client, {"done": True, "ok": False, "error": str(error)})
            return
        tab.used = time.monotonic()
        reply(client, {"done": True, "ok": True, "tab": tab.id, "url": url, "trace": bool(tab.run_id),
                       "title": str(tab.sample("document.title") or "")[:120]})

    def do(self, client, params):
        tab = self.tabs.get(params.get("tab"))
        if tab is None:
            reply(client, {"done": True, "ok": False, "error": f"no open tab {params.get('tab')!r}"})
            return
        step, timeout = params.get("step"), params.get("timeout", 60)
        problems = validate_step(step, "step")
        if not isinstance(timeout, (int, float)) or isinstance(timeout, bool) or not 1 <= timeout <= 900:
            problems.append("timeout must be 1-900 seconds")
        if not problems and step["action"] == "trace" and not tab.run_id:
            problems.append("trace needs a tab opened with --trace")
        if problems:
            reply(client, {"done": True, "ok": False, "error": "; ".join(problems)})
            return
        tab.deadline = time.monotonic() + timeout
        def progress(event):
            if self.active:
                self.active['step'] = event
            reply(client, {"progress": event})
        tab.progress = progress
        try:
            result = tab.run(step, {"check": tab.id, "step": 1, "of": 1, "action": step["action"]})
        finally:
            tab.progress = lambda _event: None
            tab.used = time.monotonic()
        message = {"done": True, "ok": result["ok"], "tab": tab.id, "result": result}
        if tab.gone:
            message["closed"] = tab.gone
            self.close_tab(tab)
        reply(client, message)

    def close(self, client, params):
        tab = self.tabs.get(params.get("tab"))
        if tab is None:
            reply(client, {"done": True, "ok": False, "error": f"no open tab {params.get('tab')!r}"})
            return
        self.close_tab(tab)
        reply(client, {"done": True, "ok": True, "tab": tab.id})

    def check(self, check, progress):
        started = time.monotonic()
        report = {"name": check["name"], "ok": False, "url": check["url"], "steps": []}
        tab = None
        try:
            try:
                trace = any(step.get("action") == "trace" for step in check["steps"])
                tab = self.open_tab(check["url"], trace, started + check["budget"], progress)
                steps = check["steps"]
                for index, step in enumerate(steps, 1):
                    label = {"check": check["name"], "step": index, "of": len(steps), "action": step["action"]}
                    result = tab.run(step, label)
                    report["steps"].append(result)
                    if not result["ok"]:
                        break
                else:
                    report["ok"] = True
            except CdpError as error:
                report["error"] = str(error)
            except TabGone:
                pass
            if tab:
                self.wrap_up(check, tab, report)
        finally:
            if tab and tab.id in self.tabs:
                self.close_tab(tab)
        if tab:
            if tab.gone and not report["ok"]:
                report["error"] = tab.gone
            report["captions"] = [url for url in tab.requests if any(h in url.lower() for h in CAPTION_HINTS)][:8]
        report["seconds"] = round(time.monotonic() - started, 1)
        return report

    def wrap_up(self, check, tab, report):
        try:
            if not report["ok"] and check.get("on_fail"):
                try:
                    report["on_fail"] = clip(tab.evaluate(check["on_fail"]))
                except CdpError as error:
                    report["on_fail_error"] = str(error)
            if not report["ok"] and check.get("fail_screenshot"):
                try:
                    report["fail_screenshot"] = tab.screenshot(check["fail_screenshot"])
                except CdpError as error:
                    report["fail_screenshot_error"] = str(error)
            report["title"] = str(tab.sample("document.title") or "")[:120]
        except TabGone:
            pass


def clip(value, limit=VALUE_CHARS):
    text = json.dumps(value, ensure_ascii=False)
    return value if len(text) <= limit else text[:limit] + "…"


def write_file(path, data):
    path = Path(path)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    except OSError as error:
        raise CdpError(f"cannot write {path}: {error}") from error
    return str(path)


def save_json(path, value):
    return write_file(path, (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode())


def reply(client, message):
    client.sendall((json.dumps(message, ensure_ascii=False) + "\n").encode())


def write_state(data):
    STATE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = STATE.with_name(STATE.name + ".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "w") as file:
        json.dump(data, file)
    os.replace(temporary, STATE)


def remove_state():
    state = load_state()
    if state and state.get("pid") == os.getpid():
        STATE.unlink()


def main():
    previous = load_state()
    if previous and alive(previous):
        raise SystemExit(f"A holder is already running (pid {previous['pid']}).")
    port, path = read_endpoint()
    chrome = handshake(port, path)
    holder = Holder(chrome, port, path)
    for number in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(number, lambda *_: sys.exit(0))
    try:
        if previous and previous.get("owner") == holder.owner:
            leftovers = previous.get("tabs") or ([previous["tab"]] if previous.get("tab") else [])
            for target in leftovers:
                try:
                    chrome.call("Target.closeTarget", {"targetId": target}, timeout=5)
                    log("Closed a tab a stopped holder left open.")
                except CdpError:
                    pass
        holder.publish()
        log(f"Ready. Chrome port {port}, holder port {holder.port}.")
        holder.serve()
    except ChromeClosed as error:
        log(f"{error}. Exiting.")
        holder.tabs.clear()
    finally:
        holder.active_client = None
        for tab in list(holder.tabs.values()):
            try:
                holder.close_tab(tab)
            except ChromeClosed:
                break
        remove_state()
        holder.server.close()
        chrome.close()
        log("Holder stopped.")


if __name__ == "__main__":
    main()
