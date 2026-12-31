"""Trace statistics from Subline's worker events, without Chrome."""
import json
from pathlib import Path
import unittest

import support  # noqa: F401

import worker_trace as wt

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def playing(rate, wall_steps, start=100.0, state="ready", cue=1, cue_start=None, stamp=0.0, **extra):
    """Views at the given wall gaps (seconds) while the video plays at rate."""
    views, t = [], start
    for gap in [0.0, *wall_steps]:
        stamp += gap * 1000
        t += gap * rate
        view = {"t": round(t, 2), "state": state, "paused": False, "cue": cue,
                "start": start if cue_start is None else cue_start, **extra}
        views.append((stamp, view))
    return views


def as_events(views, run="r", tab="1:0"):
    return [(stamp, {"e": "view", "run": run, "tab": tab, "seeking": False, **view}) for stamp, view in views]


class Continuity(unittest.TestCase):
    """61030c9: Subline sends a view every 2 s of wall time when nothing changes.

    At 1.5x that is 3 s of video and at 2x 4 s, so a rule written in video time
    dropped normal playback and counted 18-50% of what played.
    """

    def test_two_second_heartbeats_count_at_every_rate(self):
        for rate in (1, 1.25, 1.5, 2, 4):
            with self.subTest(rate=rate):
                states, captions, ready, sentences, _, counted = wt.walk(playing(rate, [2.0] * 30))
                self.assertAlmostEqual(counted, 60 * rate, places=1)
                self.assertAlmostEqual(states["ready"], 60 * rate, places=1)
                self.assertEqual(len(sentences), 1, "one cue must stay one sentence")

    def test_a_wall_gap_over_three_seconds_is_not_playback(self):
        views = playing(1, [2.0, 3.5, 2.0])
        _, _, _, sentences, _, counted = wt.walk(views)
        self.assertAlmostEqual(counted, 4.0)
        self.assertEqual(len(sentences), 2)

    def test_a_jump_ahead_is_a_seek_not_playback(self):
        views = playing(1, [2.0]) + playing(1, [2.0], start=300, stamp=3000)
        _, _, _, sentences, _, counted = wt.walk(views)
        self.assertAlmostEqual(counted, 4.0)
        self.assertEqual(len(sentences), 2)

    def test_paused_time_is_not_counted(self):
        views = playing(1, [2.0, 2.0])
        views[1][1]["paused"] = True
        self.assertAlmostEqual(wt.walk(views)[-1], 2.0)

    def test_video_faster_than_four_times_wall_is_not_continuous(self):
        self.assertTrue(wt.continuous(8.5, 2.0))
        self.assertFalse(wt.continuous(8.6, 2.0))
        self.assertFalse(wt.continuous(-0.1, 1.0))
        self.assertFalse(wt.continuous(1.0, 3.01))


class Lag(unittest.TestCase):

    def sentence(self, views):
        sentences = wt.walk(views)[3]
        self.assertEqual(len(sentences), 1)
        return wt.lag_of(sentences[0])

    def test_ready_on_arrival_has_no_lag(self):
        self.assertEqual(self.sentence(playing(1, [1.0, 1.0])), 0.0)

    def test_lag_runs_from_the_cue_start(self):
        views = playing(1, [0.5, 1.0, 1.0], start=10.0, state="loading")
        views[-1][1]["state"] = "ready"
        self.assertAlmostEqual(self.sentence(views), 2.5)

    def test_a_cue_seen_late_counts_from_when_it_was_seen(self):
        views = playing(1, [1.0, 1.0], start=12.0, cue_start=10.0, state="loading")
        views[-1][1]["state"] = "ready"
        self.assertAlmostEqual(self.sentence(views), 2.0)

    def test_never_ready_is_missed(self):
        stats = wt.summarize(as_events(playing(1, [1.0, 1.0], state="loading")), "r", 0, 2.0)["stats"]
        self.assertEqual(stats["lag"]["missed"], 1)
        self.assertIsNone(stats["firstReadyAt"])


class Summary(unittest.TestCase):

    def test_only_this_run_after_the_start_and_not_seeking(self):
        mine = as_events(playing(1, [1.0] * 4))
        mine[0][1]["seeking"] = True
        other = as_events(playing(1, [1.0] * 4, start=500), run="other")
        early = as_events(playing(1, [1.0], start=50, stamp=-5000))
        stats = wt.summarize(early + mine + other, "r", 0, 3.0)["stats"]
        self.assertEqual(stats["views"], 4)
        self.assertEqual(stats["from"], 101.0)

    def test_first_caption_and_first_ready_give_the_wait_after_seeking(self):
        views = playing(2, [1.0, 1.0, 1.0], start=600, state="loading")
        views[0][1].pop("cue")
        views[0][1]["state"] = "empty"
        views[-1][1]["state"] = "ready"
        stats = wt.summarize(as_events(views), "r", 0, 6.0)["stats"]
        self.assertEqual(stats["firstCaptionAt"], 602.0)
        self.assertEqual(stats["firstReadyAt"], 606.0)
        self.assertEqual(stats["firstReadyWall"], 3.0)
        loading, ready = stats["states"]["loading"], stats["states"].get("ready", 0)
        self.assertEqual(loading / (loading + ready), 1.0)

    def test_since_counts_from_the_mark_without_the_old_position(self):
        """docs/reviews/2026-10-09-debug-chromium-high-rate.md: the landing trace began 1.7-4.3 s after the target."""
        stale = as_events(playing(1, [], start=12.0, stamp=100))
        landed = as_events(playing(2, [1.0] * 6, start=40.0, stamp=600, state="loading"))
        landed[-1][1]["state"] = "ready"
        stats = wt.summarize(stale + landed, "r", 3000, 7.0, since=(0, 40.0), before=5.0)["stats"]
        self.assertEqual((stats["from"], stats["firstCaptionAt"], stats["firstReadyAt"]), (40.0, 40.0, 52.0))
        self.assertEqual((stats["firstCaptionWall"], stats["firstReadyWall"]), (0.6, 6.6))
        self.assertEqual((stats["played"], stats["before"], stats["wall"]), (7.0, 5.0, 3.6),
                         "played and wall stay the step's own for the clock")
        self.assertNotIn("sparse", stats)
        self.assertTrue(wt.summarize(stale + landed, "r", 3000, 11.0, since=(0, 40.0), before=5.0)["stats"]["sparse"])
        self.assertEqual(wt.summarize(stale + landed, "r", 3000, 7.0)["stats"]["from"], 46.0)

    def test_settled_skips_a_resume_and_a_pre_roll_ad(self):
        resumed = as_events(playing(1, [1.0], start=0.0) + playing(1, [2.0, 2.0], start=1135.8, stamp=4000))
        self.assertEqual(wt.settled(resumed, "r", 9000), (4000, 1135.8))
        self.assertEqual(wt.settled(resumed, "r", 3000), (0, 0.0))
        after_ad = as_events(playing(1, [2.0] * 3, start=9.0) + playing(1, [2.0], start=0.0, stamp=7000))
        self.assertEqual(wt.settled(after_ad, "r", 9000), (7000, 0.0))
        self.assertIsNone(wt.settled(resumed, "other", 9000))

    def test_sparse_when_states_cover_under_80_percent(self):
        views = as_events(playing(1, [2.0] * 4))
        self.assertNotIn("sparse", wt.summarize(views, "r", 0, 9.0)["stats"])
        self.assertTrue(wt.summarize(views, "r", 0, 10.1)["stats"]["sparse"])

    def test_short_loading_is_a_flash_not_an_episode(self):
        views = playing(1, [0.2, 0.2, 2.0, 2.0, 2.0], state="ready")
        views[1][1]["state"] = "loading"
        views[3][1]["state"] = "loading"
        views[4][1]["state"] = "loading"
        stats = wt.summarize(as_events(views), "r", 0, 6.4)["stats"]
        self.assertEqual(stats["loading"]["episodes"], 1)
        self.assertEqual(stats["loading"]["flashes"], 1)
        self.assertEqual(stats["loading"]["longest"], 4.0)

    def test_batches_belong_to_the_sentence_inside_their_time_range(self):
        views = as_events(playing(1, [1.0, 1.0], start=20.0, state="loading"))
        views[-1][1]["state"] = "ready"
        batches = [
            (-500, {"e": "batch", "id": 1, "tab": "1:0", "size": 4, "start": 0, "end": 16}),
            (-400, {"e": "batch", "id": 2, "tab": "1:0", "size": 4, "start": 16, "end": 32}),
            (-300, {"e": "batch", "id": 3, "tab": "9:0", "size": 4, "start": 16, "end": 32}),
            (-200, {"e": "sent", "id": 2}),
            (1200, {"e": "first", "id": 2}),
            (1500, {"e": "done", "id": 2, "result": "ok"}),
        ]
        summary = wt.summarize(batches + views, "r", 0, 2.0)
        self.assertEqual(summary["stats"]["batches"]["count"], 2, "another tab's batch is not ours")
        batch = summary["sentences"][0]["batch"]
        self.assertEqual((batch["id"], batch["wait"], batch["first"], batch["roundTrip"]), (2, 0.2, 1.4, 1.7))

    def test_a_reused_batch_id_does_not_take_older_events(self):
        events = [
            (0, {"e": "batch", "id": 1, "tab": "1:0", "size": 4}),
            (10, {"e": "sent", "id": 1}),
            (20, {"e": "batch", "id": 1, "tab": "1:0", "size": 2}),
            (30, {"e": "done", "id": 1, "result": "ok"}),
        ]
        first, second = wt.collect_batches(events, "1:0")
        self.assertEqual((first["sent"], "done" in first), (10, False))
        self.assertEqual((second["done"], "sent" in second), (30, False))


class Batches(unittest.TestCase):

    def test_provider_percentiles_use_successes_completed_in_the_window(self):
        events = []
        requests = [
            (1, -5000, -1000, "ok"),
            (2, -2000, 1000, "ok"),
            (3, 0, 1000, "ok"),
            (4, 0, 2000, "ok"),
            (5, 0, 8000, "aborted"),
            (6, 0, 9000, "error"),
            (7, 0, 10000, "timeout"),
            (8, 0, 11000, "invalid"),
            (9, 0, None, None),
        ]
        for number, sent, done, result in requests:
            events.extend([
                (sent - 500, {"e": "batch", "id": number, "tab": "1:0", "size": 1}),
                (sent, {"e": "sent", "id": number}),
            ])
            if done is not None:
                events.append((done, {"e": "done", "id": number, "result": result}))
        events.extend(as_events(playing(2, [1.0] * 12)))
        summary = wt.summarize(sorted(events, key=lambda item: item[0]), "r", 0, 24.0)
        stats = summary["stats"]["batches"]
        self.assertEqual((stats["p50"], stats["p90"], stats["max"], stats["measured"]), (2.0, 3.0, 3.0, 3))
        self.assertEqual(stats["count"], 8)
        self.assertEqual(stats["results"], {"ok": 3, "aborted": 1, "error": 1, "timeout": 1,
                                          "invalid": 1, "pending": 1})
        self.assertEqual(summary["batches"][0]["roundTrip"], 3.0)
        self.assertEqual(summary["batches"][0]["wait"], 0.5)

    def test_since_mark_includes_completions_before_the_step(self):
        events = [
            (-1000, {"e": "batch", "id": 1, "tab": "1:0", "size": 1, "start": 100, "end": 110}),
            (-500, {"e": "sent", "id": 1}),
            (500, {"e": "done", "id": 1, "result": "ok"}),
            *as_events(playing(1, [1.0] * 3)),
        ]
        ordinary = wt.summarize(events, "r", 1000, 2.0)
        self.assertEqual(ordinary["stats"]["batches"]["count"], 0)
        self.assertEqual(ordinary["stats"]["batches"]["measured"], 0)
        self.assertIsNone(ordinary["stats"]["batches"]["p50"])
        self.assertIsNone(ordinary["stats"]["batches"]["p90"])
        self.assertEqual(ordinary["sentences"][0]["batch"]["id"], 1)
        since = wt.summarize(events, "r", 1000, 2.0, since=(0, 100), before=1.0)
        self.assertEqual(since["stats"]["batches"]["measured"], 1)
        self.assertEqual(since["stats"]["batches"]["p50"], 1.0)

    def test_batch_stats_leave_out_batches_finished_before_the_trace(self):
        """43d03e2b: the 180 s trace listed 36 requests, 15 of them from the landing trace.

        Requests completed before this trace must not enter its statistics.
        """
        view = {"e": "view", "run": "r", "tab": "1:0", "t": 50, "state": "ready", "paused": False,
                "seeking": False, "cue": 3, "start": 49}
        events = [
            (0, {"e": "batch", "id": 1, "tab": "1:0", "size": 4, "start": 0, "end": 16}),
            (100, {"e": "sent", "id": 1}),
            (900, {"e": "done", "id": 1, "result": "ok"}),
            (5000, {"e": "batch", "id": 2, "tab": "1:0", "size": 4, "start": 48, "end": 64}),
            (5100, {"e": "sent", "id": 2}),
            (5900, {"e": "done", "id": 2, "result": "ok"}),
            (6000, view),
            (7000, {**view, "t": 51}),
        ]
        self.assertEqual(wt.summarize(events, "r", 4000, 1.0)["stats"]["batches"]["count"], 1)

    def test_batches_keep_provider_sent_state_and_recovery_requests(self):
        events = [
            (0, {"e": "batch", "id": 1, "tab": "1:0", "provider": "openai", "size": 2}),
            (100, {"e": "sent", "id": 1}),
            (900, {"e": "done", "id": 1, "result": "ok"}),
            (200, {"e": "batch", "id": 2, "tab": "1:0#resume", "provider": "microsoft", "size": 1}),
            (300, {"e": "sent", "id": 2}),
            (500, {"e": "done", "id": 2, "result": "ok"}),
            (400, {"e": "batch", "id": 3, "tab": "1:0", "provider": "microsoft", "size": 1}),
            (450, {"e": "done", "id": 3, "result": "aborted"}),
            (460, {"e": "batch", "id": 4, "tab": "2:0#resume", "provider": "microsoft", "size": 1}),
            (470, {"e": "sent", "id": 4}),
            *as_events(playing(1, [1.0, 1.0])),
        ]
        summary = wt.summarize(events, "r", 0, 2.0)
        self.assertEqual(
            [(b["id"], b["provider"], b["sent"], b["queued"]) for b in summary["batches"]],
            [(1, "openai", True, 0), (2, "microsoft", True, 200), (3, "microsoft", False, 400)],
        )

    def test_sentences_keep_display_provider_and_cue_metadata(self):
        views = (
            playing(1, [1.0], start=10.0, state="loading", cue=1, stamp=0.0)
            + playing(1, [1.0], start=12.0, state="ready", cue=1, stamp=2000.0, provider="openai")
            + playing(1, [1.0], start=14.0, state="ready", cue=2, stamp=4000.0, provider="microsoft")
            + playing(1, [1.0], start=16.0, state="loading", cue=3, stamp=6000.0)
        )
        sentences = wt.summarize(as_events(views), "r", 0, 8.0)["sentences"]
        self.assertEqual(
            [(s.get("cue"), s.get("provider"), s["lag"] is not None) for s in sentences],
            [(1, "openai", True), (2, "microsoft", True), (3, None, False)],
        )

    def test_sentences_keep_full_displayed_source_translation_and_languages(self):
        long_source = "A" * 60
        views = (
            playing(1, [1.0], start=10.0, state="loading", cue=1, stamp=0.0,
                    text=long_source[:40], language="en", targetLanguage="zh-CN")
            + playing(1, [1.0], start=12.0, cue_start=10.0, state="ready", cue=1, stamp=2000.0,
                      text=long_source[:40], source=long_source, translation="完整译文",
                      provider="openai", language="en", targetLanguage="zh-CN")
            + playing(1, [1.0], start=14.0, state="loading", cue=2, stamp=4000.0, text="Pending")
        )
        sentences = wt.summarize(as_events(views), "r", 0, 6.0)["sentences"]
        self.assertEqual(sentences[0]["source"], long_source)
        self.assertEqual(sentences[0]["translation"], "完整译文")
        self.assertEqual(sentences[0]["language"], "en")
        self.assertEqual(sentences[0]["targetLanguage"], "zh-CN")
        self.assertNotIn("source", sentences[1])
        self.assertNotIn("translation", sentences[1])

    def test_sliding_cue_indices_group_by_sentence_not_reused_index(self):
        views = [
            # Live -> timeline handoff for the same sentence stays one sentence.
            (0.0, {"t": 348.0, "state": "ready", "paused": False, "text": "just paying for the model", "provider": "openai"}),
            (200.0, {"t": 348.2, "state": "ready", "paused": False, "cue": 9, "start": 347.5, "seg": 2, "text": "just paying for the model", "provider": "openai"}),
            # Next sentence starts at cue 11, then HLS slides window so the SAME sentence shifts to cue 10.
            (1000.0, {"t": 351.7, "state": "ready", "paused": False, "cue": 11, "start": 351.7, "seg": 2, "text": "And it seems like we are at the start", "provider": "openai"}),
            (2500.0, {"t": 353.2, "state": "ready", "paused": False, "cue": 10, "start": 351.7, "seg": 2, "text": "And it seems like we are at the start", "provider": "openai"}),
            # A brand-new sentence reuses cue 10 immediately after another window slide.
            (4000.0, {"t": 354.7, "state": "ready", "paused": False, "cue": 10, "start": 354.7, "seg": 2, "text": "We will get to what I mean there", "provider": "openai"}),
            # Two consecutive distinct cues with identical short text remain separate sentences.
            (6000.0, {"t": 356.7, "state": "ready", "paused": False, "cue": 11, "start": 356.7, "seg": 2, "text": "Yeah.", "provider": "openai"}),
            (8000.0, {"t": 358.7, "state": "ready", "paused": False, "cue": 12, "start": 358.7, "seg": 2, "text": "Yeah.", "provider": "microsoft"}),
        ]
        sentences = wt.summarize(as_events(views), "r", 0, 10.7)["sentences"]
        self.assertEqual(
            [(s["text"], s.get("cue"), s.get("start"), s.get("provider")) for s in sentences],
            [
                ("just paying for the model", 9, 347.5, "openai"),
                ("And it seems like we are at the start", 11, 351.7, "openai"),
                ("We will get to what I mean there", 10, 354.7, "openai"),
                ("Yeah.", 11, 356.7, "openai"),
                ("Yeah.", 12, 358.7, "microsoft"),
            ],
        )


class Clock(unittest.TestCase):
    """00834c8: a trace from a hidden or throttled tab must say so."""

    def stats(self, played, wall, visible=10, samples=10, rates=None):
        stats = {"played": played, "wall": wall}
        wt.clock(stats, rates or {2: samples}, visible, samples)
        return stats

    def test_steady_playback_is_not_throttled(self):
        stats = self.stats(played=40, wall=20)
        self.assertEqual((stats["playbackRate"], stats["visible"]), (2, 1.0))
        self.assertNotIn("clock", stats)

    def test_mostly_hidden_tab_is_throttled(self):
        self.assertEqual(self.stats(played=40, wall=20, visible=4)["clock"], "throttled")

    def test_played_far_from_rate_times_wall_is_throttled(self):
        self.assertEqual(self.stats(played=30, wall=20)["clock"], "throttled")
        self.assertNotIn("clock", self.stats(played=33, wall=20))

    def test_reports_the_rate_seen_most(self):
        self.assertEqual(self.stats(played=20, wall=20, rates={1: 2, 2: 8})["playbackRate"], 2)

    def test_end_line_shows_before_only_with_since(self):
        self.assertIn("played 7.0, before 5.0, counted", wt.trace_line({"played": 7.0, "before": 5.0}))
        self.assertNotIn("before", wt.trace_line({"played": 7.0}))

    def test_end_line_flags_throttled_and_sparse(self):
        line = wt.trace_line({"clock": "throttled", "sparse": True, "playbackRate": 2})
        self.assertTrue(line.endswith("rate 2, visible None, coverage None, missed None, lag.max None, "
                                      "throttled, sparse"))


class RecordedTraces(unittest.TestCase):
    """PR #30's recorded playback traces, recounted after 61030c9.

    Expected values come from docs/reviews/assets/debug-chromium-high-rate-summary.json.
    Subtitle text was replaced with placeholders; timing and states are as recorded.
    """

    @classmethod
    def setUpClass(cls):
        cls.traces = json.loads((FIXTURES / "traces/pr30.json").read_text())

    def test_recount_matches_the_review(self):
        for trace in self.traces:
            with self.subTest(run=trace["run"], trace=trace["trace"], rate=trace["rate"]):
                states, _, _, sentences, _, counted = wt.walk([tuple(view) for view in trace["views"]])
                self.assertEqual(round(counted, 1), trace["counted_after"])
                self.assertEqual(len(sentences), trace["sentences_after"])
                loading, ready = states.get("loading", 0), states.get("ready", 0)
                share = round(100 * loading / (loading + ready), 1) if loading + ready else 0.0
                self.assertEqual(share, trace["loading_after"])


if __name__ == "__main__":
    unittest.main()
