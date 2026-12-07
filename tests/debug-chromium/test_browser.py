"""live.py and the holder against a real headless Chromium.

Each class launches its own Chromium with the Subline test double and its own
holder state, so nothing here reaches the user's Chrome or holder. Pages come
from tests/debug-chromium/fixtures/site and copy the site behaviour the history ran into.
"""
import contextlib
import io
import json
import os
import shutil
import socket
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from support import SESSION, Browser, BrowserCase, Site, copy_extension, step

import holder
import live as live_module


class Media(BrowserCase):

    def test_seeks_once_while_the_video_plays_on_at_2x(self):
        """61030c9: a seek written into every poll pulled a playing video back 66-89 times."""
        tab = self.open("seek-once", player="youtube")
        media = self.result(self.do(tab, action="media", time=30, rate=2, play=True))
        self.assertEqual(media["seeks"], 1)
        self.assertEqual((media["video"]["rate"], media["video"]["paused"]), (2, False))
        self.assertGreaterEqual(media["video"]["time"], 30)
        self.result(self.do(tab, action="wait", time=40))
        self.assertEqual([e["time"] for e in self.site.log("seek-once", "seeking")], [30])

    def test_seeks_again_when_the_site_moves_the_video(self):
        """4ce2031: YouTube jumps to a resume position after a seek; media follows it up."""
        tab = self.open("pull-once", pullback="once")
        media = self.result(self.do(tab, action="media", time=30, play=True))
        self.assertEqual(media["seeks"], 2)
        self.assertGreaterEqual(media["video"]["time"], 28.5)

    def test_gives_up_after_three_seeks(self):
        tab = self.open("pull-always", pullback="always")
        media = self.result(self.do(tab, action="media", time=30, play=True), ok=False)
        self.assertEqual(media["reason"], "fail")
        self.assertRegex(media["value"]["fail"], r"^video left 30 s after 3 seeks, now at ")
        self.assertEqual(media["seeks"], 3)
        self.assertLess(media["seconds"], 20)

    def test_waits_out_an_ad_before_seeking(self):
        """A seek during a YouTube pre-roll moved the ad, then the video started over at 0."""
        tab = self.open("ad-seek", ad=2)
        media = self.result(self.do(tab, action="media", time=30, play=True))
        self.assertEqual(media["seeks"], 1)
        self.assertGreaterEqual(media["video"]["time"], 28.5)

    def test_trace_reports_an_ad(self):
        tab = self.open("ad-trace", trace=True, ad=2)
        self.result(self.do(tab, action="evaluate", expression="document.querySelector('video').play().then(() => true)"))
        trace = self.result(self.do(tab, action="trace", seconds=2))
        self.assertIs(trace["stats"].get("ad"), True)

    def test_refused_playback_fails_with_youtubes_reason(self):
        """YouTube asked a flagged network to sign in, and media spent its budget with video null."""
        tab = self.open("refused", player="youtube", refuse="LOGIN_REQUIRED")
        media = self.result(self.do(tab, action="media", play=True), ok=False)
        self.assertTrue(media["value"]["fail"].startswith("YouTube refused playback: LOGIN_REQUIRED: Sign in; "))
        self.assertLess(media["seconds"], 10)

    def test_rate_holds_against_youtube_and_is_undone_on_close(self):
        """4ce2031: YouTube resets the element to its own rate every second."""
        tab = self.open("rate", player="youtube")
        self.result(self.do(tab, action="media", rate=1.5, play=True))
        self.result(self.do(tab, action="wait", seconds=3))
        self.assertEqual(self.result(self.do(tab, action="media"))["video"]["rate"], 1.5)
        self.assertEqual(self.call("close", tab).code, 0)
        restored = self.until(lambda: [e for e in self.site.log("rate", "ratechange") if e["rate"] == 1])
        self.assertTrue(restored, self.site.log("rate", "ratechange"))

    def test_keep_playing_resumes_until_pause(self):
        """4ce2031: keep_playing resumes a paused video during later steps; pause turns it off."""
        tab = self.open("keep")
        self.result(self.do(tab, action="media", play=True, keep_playing=True))
        self.result(self.do(tab, action="evaluate", expression="document.querySelector('video').pause() ?? true"))
        self.result(self.do(tab, action="wait", seconds=2))
        self.assertFalse(self.result(self.do(tab, action="media"))["video"]["paused"])
        self.assertTrue(self.result(self.do(tab, action="media", pause=True))["video"]["paused"])
        self.result(self.do(tab, action="wait", seconds=2))
        self.assertTrue(self.result(self.do(tab, action="media"))["video"]["paused"])

    def test_captions_turns_on_a_disabled_subtitle_track(self):
        """X starts a fresh profile with its subtitle track disabled, so Subline had nothing to show."""
        modes = "[...document.querySelector('video').textTracks].map(t => t.mode).join()"
        tab = self.open("captions", track=1)
        self.result(self.do(tab, action="media", play=True))
        self.assertEqual(self.result(self.do(tab, action="evaluate", expression=modes))["value"], "disabled")
        self.assertTrue(self.result(self.do(tab, action="media", captions=True))["video"]["captions"])
        self.assertEqual(self.result(self.do(tab, action="evaluate", expression=modes))["value"], "showing")

    def test_youtube_selects_the_requested_language_and_enables_cc(self):
        tab = self.open('caption-language', player='youtube', ccoff=1)
        for _ in range(2):
            media = self.result(self.do(tab, action='media', play=True, captions='en'))
            self.assertEqual(media['video']['captionLanguage'], 'en')
            self.assertTrue(media['video']['captions'])
        self.assertEqual(len(self.site.log('caption-language', 'caption-selection')), 1)

    def test_hidden_cc_keeps_timeout_diagnostics_and_can_be_enabled_later(self):
        tab = self.open('hidden-cc', player='youtube', ccoff=1, trustedcc=1)
        self.result(self.do(tab, action='evaluate', expression=
            "(document.querySelector('.ytp-subtitles-button').style.display = 'none') && true"))
        media = self.result(self.do(tab, timeout=6, action='media', play=True, captions='en'), ok=False)
        self.assertEqual(media['reason'], 'budget spent')
        self.assertIsNotNone(media['video'], media)
        self.assertFalse(media['video']['captions'])
        self.assertIn('network', media['video'])
        self.assertEqual(media['page']['url'], self.site.origin + '/watch')
        self.assertEqual(media['page']['title'], 'debug-chromium fixture')
        self.assertEqual(media['page']['ready'], 'complete')
        self.assertTrue(media['page']['player'])
        self.assertNotIn('page_error', media)
        self.result(self.do(tab, action='evaluate', expression="""(() => {
          setTimeout(() => { document.querySelector('.ytp-subtitles-button').style.display = ''; }, 1500);
          return true;
        })()"""))
        enabled = self.result(self.do(tab, timeout=6, action='media', play=True, captions='en'))
        self.assertTrue(enabled['video']['captions'])
        self.assertEqual(enabled['video']['captionLanguage'], 'en')

    def test_captions_are_selected_after_playback_starts_and_before_the_seek(self):
        tab = self.open('caption-startup', player='youtube', ccoff=1)
        self.result(self.do(tab, action='evaluate',
                            expression="document.querySelector('video').readyState >= 3"))
        media = self.result(self.do(tab, action='media', play=True, time=40, captions='en'))
        self.assertGreaterEqual(media['video']['time'], 40)
        [selection] = self.site.log('caption-startup', 'caption-selection')
        self.assertGreater(selection['time'], 0)
        self.assertLess(selection['time'], 40)

    def test_youtube_play_and_seek_use_the_player_api(self):
        tab = self.open('player-commands', player='youtube')
        media = self.result(self.do(tab, action='media', play=True, time=40))
        self.assertGreaterEqual(media['video']['time'], 40)
        self.assertTrue(self.site.log('player-commands', 'player-play'))
        self.assertEqual(len(self.site.log('player-commands', 'player-seek')), 1)

    def test_youtube_cc_uses_a_trusted_click_before_waiting_for_subtitles(self):
        tab = self.open('trusted-cc', player='youtube', ccoff=1, trustedcc=1)
        media = self.result(self.do(tab, timeout=6, action='media', play=True, captions='en'))
        self.assertTrue(media['video']['captions'])
        overlay = self.result(self.do(tab, timeout=6, action='overlay', wait=True))['overlay']
        self.assertTrue(overlay['original']['visible'])
        self.assertTrue(overlay['translation']['visible'])

    def test_a_missing_caption_language_fails_without_waiting_out_the_budget(self):
        tab = self.open('missing-language', player='youtube', languages='zh-CN')
        media = self.result(self.do(tab, action='media', play=True, captions='en'), ok=False)
        self.assertIn('en', media['value']['fail'])
        self.assertIn('zh-CN', media['value']['fail'])
        self.assertLess(media['seconds'], 10)

    def test_traced_media_waits_for_a_parsed_caption_in_the_selected_language(self):
        tab = self.open('caption-source', trace=True, player='youtube', ccoff=1)
        media = self.result(self.do(tab, timeout=10, action='media', play=True, captions='en'))
        self.assertEqual(media['captionSource'], {'ready': True, 'language': 'en'})

    def test_paused_caption_readiness_can_be_requested_repeatedly(self):
        tab = self.open('paused-caption-source', trace=True, player='youtube')
        self.result(self.do(tab, action='media', play=True, captions='en'))
        self.result(self.do(tab, action='media', pause=True, time=4))
        for _ in range(2):
            media = self.result(self.do(tab, timeout=5, action='media', captions='en'))
            self.assertTrue(media['video']['paused'])
            self.assertEqual(media['captionSource'], {'ready': True, 'language': 'en'})

    def test_traced_media_rejects_a_track_in_the_target_language(self):
        tab = self.open('same-language', trace=True, player='youtube', target='en')
        media = self.result(self.do(tab, timeout=10, action='media', play=True, captions='en'), ok=False)
        self.assertEqual(media['value']['fail'], 'Source and target language are both en; no translation task')

    def test_a_selected_track_without_parsed_captions_does_not_pass(self):
        tab = self.open('no-captions', trace=True, player='youtube', nocaptions=1)
        media = self.result(self.do(tab, timeout=3, action='media', play=True, captions='en'), ok=False)
        self.assertFalse(media['captionSource']['ready'])
        self.assertEqual(media['video']['captionLanguage'], 'en')

    def test_native_tracks_can_select_a_language(self):
        tab = self.open('native-language', track=1)
        media = self.result(self.do(tab, action='media', play=True, captions='en'))
        self.assertEqual(media['video']['captionLanguage'], 'en')

    def test_media_errors_fail_with_the_native_error_and_page_context(self):
        tab = self.open('media-error', mediaerror=1)
        media = self.result(self.do(tab, timeout=8, action='media', play=True), ok=False)
        self.assertIn('Media error 4', media['value']['fail'])
        self.assertEqual(media['video']['error']['code'], 4)
        self.assertIn('/watch', media['page']['url'])
        self.assertLess(media['seconds'], 10)

    def test_a_shell_page_keeps_diagnostics_when_the_budget_expires(self):
        tab = self.open('shell', shell=1)
        media = self.result(self.do(tab, timeout=3, action='media', play=True), ok=False)
        self.assertIsNone(media['video'])
        self.assertFalse(media['page']['player'])
        self.assertEqual(media['page']['ready'], 'complete')
        self.assertEqual(media['page']['title'], 'debug-chromium fixture')

    def test_normal_buffering_still_waits_for_playback(self):
        tab = self.open('buffering', buffering=1)
        media = self.result(self.do(tab, action='media', play=True))
        self.assertGreater(media['video']['time'], 0)

    def test_media_stays_muted(self):
        """1a99823: check tabs stay muted from navigation until they close, even if the page unmutes."""
        tab = self.open("muted", unmute=1)
        self.result(self.do(tab, action="media", play=True))
        self.result(self.do(tab, action="wait", seconds=1))
        events = self.site.log("muted")
        self.assertTrue([e for e in events if e["type"] == "unmute"], events)
        self.assertTrue(all(e["muted"] for e in events), events)

    def test_play_resumes_after_a_paused_trace_reports_a_stall(self):
        tab = self.open("long-pause", trace=True)
        self.result(self.do(tab, action="media", play=True))
        self.result(self.do(tab, action="wait", seconds=1))
        paused = self.result(self.do(tab, action="media", pause=True))["video"]["time"]
        trace = self.result(self.do(tab, action="trace", seconds=5), ok=False)
        self.assertIn("paused", trace["value"]["fail"])
        resumed = self.result(self.do(tab, action="media", play=True))["video"]
        self.assertFalse(resumed["paused"])
        self.assertGreater(resumed["time"], paused)

    def test_frozen_video_fails_with_the_reason(self):
        """00834c8: a playable video that never advanced used the whole budget."""
        tab = self.open("stuck", stuck=1)
        media = self.result(self.do(tab, timeout=60, action="media", play=True), ok=False)
        self.assertEqual(media["value"]["fail"], "video time stuck at 0 s, paused")
        self.assertLess(media["seconds"], 30)


class Steps(BrowserCase):

    def test_click_delivers_trusted_pointer_input(self):
        tab = self.open("trusted-click")
        self.result(self.do(tab, action="evaluate", expression="""(() => {
          const button = document.createElement('button');
          button.id = 'trusted-click';
          button.textContent = 'Continue';
          button.style.cssText = 'position:fixed;left:50px;top:50px;width:100px;height:50px;z-index:9999';
          button.addEventListener('click', event => button.dataset.trusted = String(event.isTrusted));
          document.body.append(button);
          return true;
        })()"""))
        self.result(self.do(tab, action="click", selector="#trusted-click"))
        value = self.result(self.do(tab, action="evaluate", expression=
            "document.querySelector('#trusted-click').dataset.trusted || false"))["value"]
        self.assertEqual(value, "true")

    def test_a_closed_tab_ends_the_step_at_once(self):
        """c3b792e: a closed tab used to retry until the budget ran out (414 s)."""
        tab = self.open("closed")
        self.result(self.do(tab, action="media", play=True))
        waiting = self.live.spawn("do", tab, step(action="wait", seconds=120), "--timeout", 150, session=SESSION)
        time.sleep(2)
        [target] = [t for t in self.browser.targets() if "page=closed" in t["url"]]
        self.browser.close_target(target["id"])
        out, err = waiting.communicate(timeout=20)
        self.assertEqual(waiting.returncode, 1, err)
        reply = json.loads(out)
        self.assertRegex(reply["closed"], r"^tab closed at video \d")
        self.assertLess(reply["result"]["seconds"], 10)
        self.assertEqual(self.call("status").json["tabs"], [])

    def test_an_evaluate_fail_ends_the_step_at_once(self):
        """c3b792e: a value with a fail key used to wait out the budget (377 s)."""
        tab = self.open("fail")
        failed = self.result(self.do(tab, action="evaluate", expression="({fail: 'nope'})"), ok=False)
        self.assertEqual((failed["reason"], failed["value"]), ("fail", {"fail": "nope"}))
        self.assertLess(failed["seconds"], 3)

    def test_a_falsy_value_retries_until_the_budget(self):
        tab = self.open("falsy")
        spent = self.result(self.do(tab, timeout=3, action="evaluate", expression="false"), ok=False)
        self.assertEqual(spent["reason"], "budget spent")

    def test_overlay_waits_for_the_translation(self):
        tab = self.open("overlay", delay=2000)
        self.result(self.do(tab, action="media", time=40, play=True))
        overlay = self.result(self.do(tab, action="overlay", wait=True))["overlay"]
        self.assertFalse(overlay["original"]["hidden"])
        self.assertRegex(overlay["translation"]["text"], r"^译文 \d+$")

    def test_trace_needs_a_traced_tab(self):
        tab = self.open("untraced")
        refused = self.do(tab, action="trace", seconds=5)
        self.assertEqual(refused.code, 1)
        self.assertIn("trace needs a tab opened with --trace", refused.json["error"])

    def test_screenshot_and_save_write_where_asked(self):
        tab = self.open("shot")
        folder = self.folder()
        shot = self.result(self.do(tab, action="screenshot", path=str(folder / "page.jpg")))
        self.assertEqual((shot["path"], (folder / "page.jpg").read_bytes()[:2]), (str(folder / "page.jpg"), b"\xff\xd8"))
        saved = self.result(self.do(tab, action="evaluate", expression="({title: document.title})",
                                    save=str(folder / "value.json")))
        self.assertEqual(json.loads((folder / "value.json").read_text()), {"title": "debug-chromium fixture"})
        self.assertEqual(saved["saved"], str(folder / "value.json"))


class Run(BrowserCase):

    def write_checks(self, checks, **files):
        folder = self.folder()
        for name, text in files.items():
            (folder / name).write_text(text)
        (folder / "checks.json").write_text(json.dumps(checks).replace("FOLDER", str(folder)))
        return folder / "checks.json"

    def test_reports_every_check_and_closes_their_tabs(self):
        """c1d5f06 and c3b792e: a failed check keeps its evidence and the next check still runs."""
        checks = self.write_checks([
            {"name": "broken", "url": self.site.url("run-broken"), "budget": 20,
             "steps": [{"action": "evaluate", "expression": "({fail: 'broken on purpose'})"}],
             "on_fail": "document.title", "fail_screenshot": "FOLDER/broken.png"},
            {"name": "smoke", "url": self.site.url("run-smoke", player="youtube"), "budget": 60,
             "steps": [{"action": "media", "time": 8, "rate": 2, "play": True, "keep_playing": True},
                       {"action": "trace", "seconds": 8},
                       {"action": "overlay", "wait": True},
                       {"action": "evaluate", "expression_file": "probe.js"}]},
        ], **{"probe.js": "document.querySelector('video') && document.title"})
        done = self.call("run", checks)
        self.assertEqual(done.code, 1, done)
        broken, smoke = done.reports
        self.assertEqual((broken["name"], broken["ok"], broken["on_fail"]), ("broken", False, "debug-chromium fixture"))
        self.assertEqual((checks.parent / "broken.png").read_bytes()[:4], b"\x89PNG")
        self.assertTrue(smoke["ok"], smoke)
        self.assertEqual([s["action"] for s in smoke["steps"]], ["media", "trace", "overlay", "evaluate"])
        self.assertEqual(smoke["steps"][-1]["value"], "debug-chromium fixture")
        self.assertIn("smoke 2/4 trace: ok in", done.err)
        self.assertEqual(done.out.strip().splitlines()[-1], "1/2 checks passed; failed: broken")
        self.assertEqual(self.call("status").json["tabs"], [])
        self.assertEqual(self.call("run", checks, "--only", "smoke").code, 0)

    def test_bad_checks_are_rejected_before_any_tab_opens(self):
        """c1d5f06: action [] used to crash the holder with TypeError: unhashable type: 'list'."""
        before = len(self.browser.targets())
        for action in ("seek", []):
            with self.subTest(action=action):
                checks = self.write_checks([{"name": "bad", "url": self.site.url("bad"), "budget": 10,
                                             "steps": [{"action": action, "time": 5}]}])
                done = self.call("run", checks)
                self.assertEqual(done.code, 2, done)
                self.assertIn(f"Holder rejected the checks: check 'bad' step 0: unknown action {action!r}", done.err)
        self.assertEqual(len(self.browser.targets()), before)
        self.assertTrue(self.call("status").json["ok"], "the holder keeps serving")


class Reload(BrowserCase):

    def test_reload_prints_the_build_it_reloaded(self):
        done = self.call("reload", "--path", self.extension)
        self.assertEqual(done.code, 0, done)
        build = live_module.fingerprint(self.extension)
        self.assertIn(f"Reloaded Subline test double from {self.extension}, build {build}.", done.out)

    def test_reload_from_runs_the_other_build_and_traces_it(self):
        """4ce2031: --from copies another build into the folder Chrome loaded."""
        other = copy_extension(version="2.0")
        self.addCleanup(shutil.rmtree, other, True)
        done = self.call("reload", "--path", self.extension, "--from", other)
        self.assertEqual(done.code, 0, done)
        self.assertEqual(live_module.fingerprint(self.extension), live_module.fingerprint(other))
        tab = self.open("reloaded", trace=True)
        build = self.do(tab, action="evaluate", expression="document.documentElement.dataset.fixtureBuild")
        self.assertEqual(self.result(build)["value"], "2.0")
        self.result(self.do(tab, action="media", play=True))
        self.assertGreater(self.result(self.do(tab, action="trace", seconds=4))["stats"]["views"], 0)

    def test_reload_refuses_a_folder_chrome_did_not_load(self):
        """21caa5fc: an agent reloaded a folder Chrome had not loaded and measured the old build."""
        stranger = copy_extension()
        self.addCleanup(shutil.rmtree, stranger, True)
        done = self.call("reload", "--path", stranger)
        self.assertEqual(done.code, 1, done)
        self.assertIn("is not Subline, or Chrome did not load it from that folder", done.err)


class Sessions(BrowserCase):
    """c1d5f06: one task's holder never serves, restarts or stops for another task."""

    def test_another_task_cannot_use_or_stop_the_holder(self):
        pid = self.live.state["pid"]
        start = self.call("start", session="other-task")
        self.assertEqual(start.code, 1, start)
        self.assertIn("Holder belongs to another session", start.err)
        anonymous = self.call("open", self.site.url("anonymous"), session=None)
        self.assertEqual(anonymous.code, 1)
        self.assertIn("A session id is required", anonymous.err)
        self.assertEqual(self.call("stop", session="other-task").code, 1)
        self.assertEqual(self.live.state["pid"], pid)
        status = self.call("status", session=None)
        self.assertEqual(status.code, 0, status)
        self.assertTrue(status.json["ok"])

    def test_the_owner_reuses_its_holder(self):
        pid = self.live.state["pid"]
        again = self.call("start")
        self.assertEqual(again.code, 0, again)
        self.assertIn(f"Holder already running (pid {pid})", again.out)


class Restart(BrowserCase):

    def test_restart_closes_tabs_a_killed_holder_left_open(self):
        opened = self.call("open", self.site.url("left-open"))
        self.assertEqual(opened.code, 0, opened)
        self.live.kill_holder()
        status = self.call("status", session=None)
        self.assertEqual(status.code, 1)
        self.assertEqual(status.json['state'], 'disconnected')
        restarted = self.call("start")
        self.assertEqual(restarted.code, 0, restarted)
        self.assertIn("Closed a tab a stopped holder left open.", restarted.err)
        self.assertFalse([t for t in self.browser.targets() if "page=left-open" in t["url"]])
        stopped = self.call("stop")
        self.assertEqual(stopped.out.strip(), "Stopped.")
        self.assertIsNone(self.live.state)
        self.assertIsNone(self.browser.process.poll(), "stop leaves Chrome running")


class Protocol(unittest.TestCase):
    """c3b792e and SKILL.md: what the holder may send Chrome.

    Enabling Runtime on a YouTube page stops YouTube serving captions, and the
    holder must not run custom code or enable Network in Subline's contexts.
    This drives a Holder in this process and records every CDP call.
    """

    @classmethod
    def setUpClass(cls):
        cls.extension = copy_extension()
        cls.site = Site()
        try:
            cls.browser = Browser(cls.extension)
        except BaseException:
            cls.site.close()
            raise

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.site.close()
        shutil.rmtree(cls.extension, ignore_errors=True)

    def test_page_runtime_and_extension_network_stay_off(self):
        folder = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, folder, True)
        port, path = self.browser.port_file.read_text().split()[:2]
        calls = []
        with patch.dict(os.environ, {"DEBUG_CHROMIUM_SESSION": "protocol"}), \
                patch.object(holder, "STATE", folder / "holder.json"), \
                contextlib.redirect_stderr(io.StringIO()):
            chrome = holder.handshake(int(port), path)
            self.addCleanup(chrome.close)
            original = chrome.call

            def record(method, params=None, session=None, **options):
                calls.append((method, session, (params or {}).get("expression")))
                return original(method, params, session=session, **options)

            chrome.call = record
            server = holder.Holder(chrome, int(port))
            self.addCleanup(server.server.close)
            tab = server.open_tab(self.site.url("protocol", player="youtube"), True,
                                  time.monotonic() + 60, lambda _event: None)
            steps = [
                {"action": "media", "time": 10, "rate": 2, "play": True, "keep_playing": True, "skip_ads": True},
                {"action": "overlay", "wait": True},
                {"action": "trace", "seconds": 4},
                {"action": "wait", "seconds": 1},
                {"action": "evaluate", "expression": "document.title"},
                {"action": "click", "selector": "video"},
                {"action": "requests", "match": ["clip.webm"]},
                {"action": "screenshot", "path": str(folder / "page.png")},
            ]
            for index, current in enumerate(steps, 1):
                tab.deadline = time.monotonic() + 30
                result = tab.run(current, {"check": "protocol", "step": index, "of": len(steps),
                                           "action": current["action"]})
                self.assertTrue(result["ok"], result)
            page, workers = tab.session, set(tab.workers)
            server.close_tab(tab)
            client, peer = socket.socketpair()
            self.addCleanup(client.close)
            self.addCleanup(peer.close)
            server.reload(client, live_module.extension_id(self.extension))
            self.assertTrue(json.loads(peer.recv(65536))["ok"])
        self.assertTrue(workers, "the trace attached to Subline's worker")
        enabled = [(method, session) for method, session, _ in calls if method.endswith(".enable")]
        self.assertNotIn(("Runtime.enable", page), enabled)
        self.assertEqual({s for m, s in enabled if m == "Runtime.enable"}, workers)
        self.assertEqual({s for m, s in enabled if m == "Network.enable"}, {page})
        self.assertFalse([c for c in calls if c[0] == "Runtime.evaluate" and c[1] in workers])
        page_or_worker = workers | {page}
        popup = {expression for method, session, expression in calls
                 if method == "Runtime.evaluate" and session not in page_or_worker}
        self.assertEqual(popup, {"chrome.runtime.getManifest().name", "chrome.runtime.reload()"})


if __name__ == "__main__":
    unittest.main()
