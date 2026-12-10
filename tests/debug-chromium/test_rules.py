"""Input rules, stall detection and session ownership, without Chrome."""
import contextlib
import io
import json
import os
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import support  # noqa: F401  (puts scripts/ on the path)

import holder
import live


def check(*steps, **fields):
    return {"name": "c", "url": "https://example.com", "budget": 30, "steps": list(steps), **fields}


class Validate(unittest.TestCase):
    """c1d5f06 and 4ce2031: bad checks fail before any tab opens, with the field named."""

    def problems(self, *steps, **fields):
        return holder.validate([check(*steps, **fields)])

    def assertRejected(self, text, *steps, **fields):
        problems = self.problems(*steps, **fields)
        self.assertTrue(any(text in problem for problem in problems), problems)

    def test_valid_checks_pass(self):
        self.assertEqual(self.problems(
            {"action": "media", "time": 30, "rate": 2, "play": True, "keep_playing": True, "skip_ads": True},
            {"action": "wait", "time": 40},
            {"action": "overlay", "wait": True},
            {"action": "trace", "seconds": 20, "save": "/tmp/trace.json", "since": "seek"},
            {"action": "evaluate", "expression": "1"},
            {"action": "requests", "match": [".vtt"]},
        ), [])

    def test_unknown_or_malformed_action(self):
        for action in ([], {}, None, 42, True, "seek", "play"):
            with self.subTest(action=action):
                self.assertRejected("unknown action", {"action": action})
        self.assertEqual(holder.validate([]), ["checks must be a non-empty list"])
        self.assertIn("check 0 is not an object", holder.validate(["media"]))

    def test_check_fields(self):
        self.assertRejected("name must be a non-empty string", {"action": "focus"}, name="")
        self.assertRejected("url must start with", {"action": "focus"}, url="file:///etc/hosts")
        self.assertRejected("budget must be 1-600", {"action": "focus"}, budget=True)
        self.assertRejected("budget must be 1-600", {"action": "focus"}, budget=601)
        self.assertRejected("unknown fields ['retries']", {"action": "focus"}, retries=2)
        self.assertRejected("fail_screenshot must be an absolute path", {"action": "focus"}, fail_screenshot="a.png")
        self.assertRejected("steps must be a non-empty list")

    def test_step_fields(self):
        self.assertEqual(self.problems({'action': 'media', 'captions': 'en'}), [])
        self.assertRejected('captions language must be one of', {'action': 'media', 'captions': 'fr'})
        self.assertRejected("rate must be 0.25-4", {"action": "media", "rate": 8})
        self.assertRejected("rate has the wrong type", {"action": "media", "rate": True})
        self.assertRejected("cannot both play and pause", {"action": "media", "play": True, "pause": True})
        self.assertRejected("time must not be negative", {"action": "media", "time": -1})
        self.assertRejected("exactly one of seconds and time", {"action": "wait"})
        self.assertRejected("exactly one of seconds and time", {"action": "wait", "seconds": 1, "time": 2})
        self.assertRejected("wait seconds must be above 0", {"action": "wait", "seconds": 0})
        self.assertRejected("does not take ['seconds']", {"action": "overlay", "seconds": 5})
        self.assertRejected("click needs ['selector']", {"action": "click"})
        self.assertRejected("match must not be empty", {"action": "requests", "match": []})
        self.assertRejected("match has the wrong type", {"action": "requests", "match": [""]})
        self.assertRejected("save must be an absolute path", {"action": "evaluate", "expression": "1", "save": "out.json"})
        self.assertRejected("trace seconds must be 1-600", {"action": "trace", "seconds": 0})
        self.assertRejected("since must be open or seek", {"action": "trace", "seconds": 5, "since": "play"})
        self.assertRejected("trace seconds must be below the budget", {"action": "trace", "seconds": 30})


class Stall(unittest.TestCase):
    """00834c8: a video that should move but stays put fails after 20 s; buffering waits."""

    def setUp(self):
        self.now = 1000.0
        clock = patch.object(holder.time, "monotonic", lambda: self.now)
        clock.start()
        self.addCleanup(clock.stop)
        self.tab = holder.Tab(None, "target", "session", 0, None)

    def feed(self, seconds, **video):
        value = {"time": 12.0, "paused": False, "ended": False, "ad": False, "rate": 1, "ready": 4,
                 "visible": "visible", **video}
        verdict = None
        for _ in range(int(seconds) + 1):
            verdict = self.tab.note_stall(value)
            if verdict is holder.FAIL:
                return verdict
            self.now += 1
        return verdict

    def test_frozen_playable_video_fails_after_20_seconds(self):
        self.assertIsNone(self.feed(19))
        self.assertIs(self.feed(1), holder.FAIL)
        self.assertEqual(self.tab.fail_reason, "video time stuck at 12.0 s, readyState 4")

    def test_reason_says_when_it_was_paused(self):
        self.assertIs(self.feed(25, paused=True), holder.FAIL)
        self.assertEqual(self.tab.fail_reason, "video time stuck at 12.0 s, paused")

    def test_buffering_ended_and_ads_never_stall(self):
        for video in ({"ready": 2}, {"ended": True}, {"ad": True}):
            with self.subTest(**video):
                self.tab.stall_since = None
                self.assertIsNone(self.feed(60, **video))

    def test_moving_video_resets_the_timer(self):
        self.assertIsNone(self.feed(15))
        self.assertIsNone(self.feed(15, time=12.5))

class Ownership(unittest.TestCase):
    """c1d5f06: one task's holder never serves, restarts or stops for another task."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state = Path(folder.name) / "holder.json"
        for module in (live, holder):
            replaced = patch.object(module, "STATE", self.state)
            replaced.start()
            self.addCleanup(replaced.stop)
        environment = patch.dict(os.environ, {"DEBUG_CHROMIUM_SESSION": "task-a"})
        environment.start()
        self.addCleanup(environment.stop)
        self.server = holder.Holder(Mock(), 9222)
        self.addCleanup(self.server.server.close)

    def ask(self, method, owner="task-a", token=None):
        client, peer = socket.socketpair()
        self.addCleanup(client.close)
        self.addCleanup(peer.close)
        message = {"token": token or self.server.token, "owner": owner, "method": method, "params": {}}
        peer.sendall((json.dumps(message) + "\n").encode())
        self.server.handle(client)
        peer.settimeout(1)
        with peer.makefile("rb") as stream:
            return json.loads(stream.readline())

    def test_other_or_missing_owner_is_refused(self):
        for name in ("run", "open", "do", "close", "reload"):
            setattr(self.server, name, Mock(side_effect=AssertionError(f"{name} ran for another task")))
        for owner in ("task-b", "", None):
            for method in ("Session.run", "Session.open", "Session.do", "Session.close", "Session.reload"):
                with self.subTest(owner=owner, method=method):
                    reply = self.ask(method, owner=owner)
                    self.assertEqual(reply["error"], "Holder belongs to another session")

    def test_anyone_can_ask_for_status_but_not_without_the_token(self):
        self.assertTrue(self.ask("Session.status", owner="task-b")["ok"])
        self.assertEqual(self.ask("Session.status", token="forged")["error"], "bad token")

    def test_start_and_stop_never_touch_another_tasks_holder(self):
        for owner in ("task-b", None):
            state = {"pid": 12345, "port": 1, "token": "t", "owner": owner}
            with self.subTest(owner=owner), \
                    patch.object(live, "load_state", return_value=state), \
                    patch.object(live, "alive", return_value=True), \
                    patch.object(live.subprocess, "Popen") as spawn, \
                    patch.object(live.os, "kill") as kill, \
                    contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaises(live.SessionConflict):
                    live.start(None)
                with self.assertRaises(live.SessionConflict):
                    live.stop(None)
                spawn.assert_not_called()
                kill.assert_not_called()

    def test_commands_need_a_session_id(self):
        os.environ.pop("DEBUG_CHROMIUM_SESSION")
        with self.assertRaisesRegex(live.SessionConflict, "A session id is required"):
            live.require_owner({"owner": "task-a"})


class BrowserSelection(unittest.TestCase):

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.server = socket.socket()
        self.server.bind(("127.0.0.1", 0))
        self.server.listen()
        self.server.settimeout(0.05)
        self.addCleanup(self.server.close)
        self.port = self.server.getsockname()[1]
        self.endpoint = self.root / "endpoint"
        self.endpoint.write_text(f"{self.port}\n/devtools/browser/owned\n")
        self.profile = self.root / "profile"
        self.profile.mkdir()
        self.record = {
            "state": "ready", "launcher_pid": os.getpid(), "browser_pid": os.getpid(),
            "profile": str(self.profile), "port": self.port,
            "endpoint_path": "/devtools/browser/owned",
            "flags": ["--headless=new", f"--user-data-dir={self.profile}"],
        }
        self.session = self.root / "session.json"
        self.env = {**os.environ, "HOME": str(self.root),
                    "DEBUG_CHROMIUM_STATE": str(self.root / "holder.json"),
                    "DEBUG_CHROMIUM_SESSION": "test-owner"}
        self.env.pop("DEBUG_CHROMIUM_PORT_FILE", None)
        personal = self.root / "Library/Application Support/Google/Chrome/DevToolsActivePort"
        personal.parent.mkdir(parents=True)
        personal.write_text(self.endpoint.read_text())

    def cli(self, *args):
        return subprocess.run([sys.executable, str(support.LIVE), *map(str, args)],
                              env=self.env, capture_output=True, text=True, timeout=5)

    def assert_no_connection(self):
        with self.assertRaises(socket.timeout):
            self.server.accept()

    def test_missing_selection_never_uses_personal_chrome(self):
        for command in ("start", "open"):
            args = [command] + (["https://example.com"] if command == "open" else [])
            result = self.cli(*args)
            self.assertEqual(result.returncode, 2, result.stderr)
            self.assertIn("--launch-session", result.stderr)
        result = subprocess.run([sys.executable, str(support.SCRIPTS / "holder.py")],
                                env=self.env, capture_output=True, text=True, timeout=5)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("explicit Chromium endpoint", result.stderr)
        self.assert_no_connection()

    def test_invalid_launch_sessions_fail_before_connecting(self):
        cases = [
            {"state": "stopped"},
            {"launcher_pid": 0},
            {"browser_pid": 0},
            {"port": self.port + 1},
            {"endpoint_path": "/devtools/browser/other"},
            {"profile": str(self.root / "absent")},
            {"flags": []},
            {"mode": "invalid"},
            {"mode": "headed", "flags": ["--headless=new", f"--user-data-dir={self.profile}"]},
            {"mode": "headless", "flags": [f"--user-data-dir={self.profile}"]},
        ]
        for changes in cases:
            with self.subTest(changes=changes):
                self.session.write_text(json.dumps({**self.record, **changes}))
                result = self.cli("start", "--launch-session", self.session)
                self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
                self.assert_no_connection()

    def test_headed_launch_session_is_accepted_by_configure_browser(self):
        headed = {
            **self.record,
            "mode": "headed",
            "flags": [f"--user-data-dir={self.profile}"],
        }
        self.session.write_text(json.dumps(headed))
        args = Mock(launch_session=str(self.session), existing_browser=None, command="open")
        with patch.dict(os.environ, {}, clear=False):
            live.configure_browser(args)
            self.assertEqual(live.EXPECTED_ENDPOINT, (self.port, "/devtools/browser/owned"))
            self.assertNotIn("DEBUG_CHROMIUM_EXISTING_BROWSER", os.environ)

    def test_wrong_holder_endpoint_cannot_receive_page_commands(self):
        self.session.write_text(json.dumps(self.record))
        for changes in ({"chrome_port": self.port + 1}, {"endpoint_path": "/devtools/browser/other"},
                        {"existing_browser": True}):
            state = {"pid": os.getpid(), "port": self.port, "owner": "test-owner",
                     "chrome_port": self.port, "endpoint_path": "/devtools/browser/owned",
                     "existing_browser": False, **changes}
            (self.root / "holder.json").write_text(json.dumps(state))
            result = self.cli("open", "https://example.com", "--launch-session", self.session)
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            self.assertIn("does not match", result.stderr)
            self.assert_no_connection()

    def test_headless_focus_never_activates_system_chrome(self):
        tab = holder.Tab(Mock(), "target", "session", 0, None)
        with patch.dict(os.environ, {"DEBUG_CHROMIUM_EXISTING_BROWSER": ""}), \
                patch.object(holder, "activate_chrome") as activate:
            self.assertFalse(tab.do_focus({})["ok"])
        activate.assert_not_called()
        tab.chrome.call.assert_not_called()

    def test_slow_headless_handshake_never_approves_system_chrome(self):
        sock = Mock()
        sock.recv.return_value = b"HTTP/1.1 101 Switching Protocols\r\n\r\n"
        with patch.dict(os.environ, {"DEBUG_CHROMIUM_EXISTING_BROWSER": ""}), \
                patch.object(holder.socket, "create_connection", return_value=sock), \
                patch.object(holder.time, "monotonic", side_effect=[0, 0, 3]), \
                patch.object(holder.select, "select", side_effect=[([], [], []), ([sock], [], []), ([sock], [], [])]), \
                patch.object(holder, "click_allow") as approve:
            holder.handshake(self.port, "/devtools/browser/owned").close()
        approve.assert_not_called()


class CheckFiles(unittest.TestCase):

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name).resolve()

    def write(self, name, data):
        path = self.folder / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(data if isinstance(data, str) else json.dumps(data))
        return path

    def test_expression_file_and_paths_resolve_beside_the_check_file(self):
        """c3b792e: expression_file reads JavaScript from beside the check file."""
        self.write("checks/probe.js", "document.title")
        path = self.write("checks/smoke.json", [check(
            {"action": "evaluate", "expression_file": "probe.js"},
            {"action": "screenshot", "path": "shot.png"},
        )])
        cwd = os.getcwd()
        os.chdir(self.folder)
        try:
            [loaded] = live.load_checks([str(path)], None)
        finally:
            os.chdir(cwd)
        self.assertEqual(loaded["steps"][0], {"action": "evaluate", "expression": "document.title"})
        self.assertEqual(loaded["steps"][1]["path"], str(self.folder / "shot.png"))

    def test_bad_files_and_names_exit_2(self):
        cases = [
            ([self.write("list.json", {"name": "x"})], None, "expected a JSON list"),
            ([self.write("bad.json", "[")], None, "bad.json"),
            ([self.write("ok.json", [check({"action": "focus"})])], ["nope"], "No check named nope"),
            ([self.write("expr.json", [check({"action": "evaluate", "expression": "1",
                                              "expression_file": "a.js"})])], None, "exactly one of"),
        ]
        for files, only, message in cases:
            with self.subTest(message=message):
                errors = io.StringIO()
                with contextlib.redirect_stderr(errors), self.assertRaises(SystemExit) as stop:
                    live.load_checks([str(path) for path in files], only)
                self.assertEqual(stop.exception.code, 2)
                self.assertIn(message, errors.getvalue())

    def test_smoke_checks_are_valid(self):
        checks = live.load_checks([str(support.SKILL / "checks/smoke.json")], None)
        self.assertEqual(holder.validate(checks), [])
        self.assertEqual([c["name"] for c in checks], ["youtube", "x"])


class ReloadFrom(unittest.TestCase):
    """4ce2031: reload --from replaces the loaded folder with another build of Subline."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()

    def build(self, name, files):
        folder = self.root / name
        for relative, text in files.items():
            (folder / relative).parent.mkdir(parents=True, exist_ok=True)
            (folder / relative).write_text(text)
        return folder

    def test_copies_the_build_and_removes_stale_files(self):
        manifest = json.dumps({"name": "Subline · 双语字幕"})
        loaded = self.build("dist", {"manifest.json": manifest, "old.js": "1", "chunks/old.js": "1"})
        source = self.build("other", {"manifest.json": manifest, "background.js": "2", "chunks/new.js": "2"})
        live.sync(source, loaded)
        self.assertEqual(sorted(str(p.relative_to(loaded)) for p in loaded.rglob("*")),
                         ["background.js", "chunks", "chunks/new.js", "manifest.json"])
        self.assertEqual(live.fingerprint(loaded), live.fingerprint(source))

    def test_refuses_a_folder_holding_another_extension(self):
        loaded = self.build("dist", {"manifest.json": json.dumps({"name": "Other"}), "keep.js": "1"})
        source = self.build("other", {"manifest.json": json.dumps({"name": "Subline"})})
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors), self.assertRaises(SystemExit) as stop:
            live.sync(source, loaded)
        self.assertEqual(stop.exception.code, 2)
        self.assertTrue((loaded / "keep.js").exists())

    def test_extension_id_is_chromes_id_for_an_unpacked_folder(self):
        extension = live.extension_id(Path("/Users/me/subline/dist"))
        self.assertRegex(extension, r"^[a-p]{32}$")
        self.assertNotEqual(extension, live.extension_id(Path("/Users/me/subline/dist2")))


class ReloadBusy(unittest.TestCase):

    def test_reload_does_not_replace_files_while_another_command_runs(self):
        with patch.object(live, 'load_state', return_value={'owner': 'owned'}), \
                patch.object(live, 'session_id', return_value='owned'), \
                patch.object(live, 'request', return_value=iter([{'active': {'method': 'Session.do'}}])), \
                patch.object(live, 'sync') as sync:
            self.assertEqual(live.reload(Mock(path='/tmp/loaded', source='/tmp/source')), 1)
        sync.assert_not_called()


class LoadedBuild(unittest.TestCase):

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.dist = self.root / "dist"
        self.dist.mkdir()
        (self.dist / "manifest.json").write_text(json.dumps({"name": "Subline"}))
        record = {"extension": str(self.dist), "fingerprint": live.fingerprint(self.dist), "launcher_pid": 4242,
                  "provider": {"kind": "openai", "origins": ["https://api.openai.com/*"]}}
        for name, value in (("STATE", self.root / "holder.json"), ("LAUNCH", record)):
            patcher = patch.object(live, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def status(self):
        output = io.StringIO()
        with patch.object(live, "load_state", return_value={"pid": 1}), \
                patch.object(live, "alive", return_value=True), \
                patch.object(live, "request", return_value=iter([{"ok": True}])), \
                contextlib.redirect_stdout(output):
            self.assertEqual(live.status(None), 0)
        return json.loads(output.getvalue())

    def test_status_reports_the_provider_and_a_build_changed_since_loading(self):
        reply = self.status()
        self.assertEqual(reply["provider"]["kind"], "openai")
        self.assertFalse(reply["build"]["stale"])
        (self.dist / "background.js").write_text("rebuilt")
        self.assertTrue(self.status()["build"]["stale"])

    def test_reload_records_the_build_it_loaded(self):
        (self.dist / "background.js").write_text("rebuilt")
        with patch.object(live, "load_state", return_value={"owner": "owned"}), \
                patch.object(live, "session_id", return_value="owned"), \
                patch.object(live, "request", side_effect=[iter([{}]), iter([{"ok": True}])]), \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(live.reload(Mock(path=str(self.dist), source=None)), 0)
        self.assertFalse(self.status()["build"]["stale"])

    def test_a_session_that_is_not_an_object_holds_no_launch_record(self):
        session = self.root / "session.json"
        session.write_text("[1]")
        with patch.dict(os.environ), patch.object(live, "LOG"), patch.object(live, "BROWSER_ARGS"):
            live.configure_browser(Mock(launch_session=str(session), command="status"))
        self.assertIsNone(live.LAUNCH)

    def test_bad_records_fall_back_and_unreadable_builds_count_as_stale(self):
        other = {"path": str(self.root), "fingerprint": "x", "launcher": 999}
        for record in ("{", json.dumps({"path": None, "fingerprint": "x"}), json.dumps(other)):
            (self.root / "loaded.json").write_text(record)
            self.assertEqual(self.status()["build"]["path"], str(self.dist))
        with patch.object(live, "fingerprint", side_effect=PermissionError):
            build = self.status()["build"]
        self.assertIsNone(build["disk"])
        self.assertTrue(build["stale"])
        (self.root / "loaded.json").unlink()
        with patch.object(live, "LAUNCH", {"extension": 5, "fingerprint": "x"}):
            self.assertEqual(self.status()["build"], {"path": 5, "fingerprint": "x", "disk": None, "stale": True})


class TraceIsolation(unittest.TestCase):

    def test_raw_trace_does_not_save_other_tabs(self):
        tab = holder.Tab(None, 'target', 'session', 0, None)
        tab.run_id = 'own'
        own = [(1, {'e': 'view', 'tab': 1, 'run': 'own'}),
               (2, {'e': 'batch', 'tab': 1, 'id': 10}), (3, {'e': 'done', 'id': 10})]
        other = [(1, {'e': 'view', 'tab': 2, 'run': 'other'}),
                 (2, {'e': 'batch', 'tab': 2, 'id': 20}), (3, {'e': 'done', 'id': 20})]
        tab.worker_events = own + other
        self.assertEqual(tab.trace_events(), own)


class MissingOsascript(unittest.TestCase):

    def test_a_missing_osascript_returns_the_error(self):
        missing = FileNotFoundError(2, "No such file or directory", "osascript")
        with patch.object(holder.subprocess, "run", side_effect=missing):
            self.assertEqual(holder.activate_chrome(), str(missing)[:200])
            self.assertEqual(holder.click_allow(), str(missing)[:200])


if __name__ == "__main__":
    unittest.main()
