import math
from itertools import dropwhile

GAP_SECONDS = 3
MAX_RATE = 4
MARK_SLACK_SECONDS = 1.5
SPARSE_SHARE = 0.8
CUE_SLACK_SECONDS = 0.5
FLASH_SECONDS = 0.3
TOGETHER_SECONDS = 0.3
SCHEDULE_FIELDS = ("videoTime", "playbackRate", "start", "end", "predictedMs", "slack", "inFlight", "blocked", "atRisk")


def r1(value):
    return None if value is None else round(value, 1)


def r2(value):
    return None if value is None else round(value, 2)


def nearest_rank(values, share):
    values = sorted(values)
    return values[max(0, math.ceil(share * len(values)) - 1)] if values else None


def base_tab(tab):
    return tab[:-7] if isinstance(tab, str) and tab.endswith("#resume") else tab


def collect_batches(events, tab):
    batches = []
    latest = {}
    for stamp, event in events:
        kind, number = event.get("e"), event.get("id")
        if kind == "batch":
            latest.pop(number, None)
            if tab is not None and base_tab(event.get("tab")) == tab:
                batch = {"id": number, "seg": event.get("seg"), "size": event.get("size"), "queued": stamp}
                if "provider" in event:
                    batch["provider"] = event["provider"]
                batch.update({key: event[key] for key in SCHEDULE_FIELDS if key in event})
                batches.append(batch)
                latest[number] = batch
        elif kind in ("sent", "first", "done") and number in latest:
            latest[number][kind] = stamp
            if kind == "done":
                latest[number]["result"] = event.get("result")
    return batches


def continuous(video_step, wall_step):
    return 0 <= wall_step <= GAP_SECONDS and 0 <= video_step <= wall_step * MAX_RATE + 0.5


def caption_key(view):
    if "cue" in view:
        return ("cue", view["cue"])
    return ("text", view["text"]) if view.get("text") else None


def same_caption(current, view):
    text = view.get("text", "")
    if current["text"] and text:
        if text != current["text"]:
            return False
        if current["hasStart"] and "start" in view:
            return abs(view["start"] - current["start"]) <= 0.05
        return True
    return caption_key(view) == current["key"]


def walk(window):
    states = {}
    caption_seconds = ready_seconds = counted = 0.0
    sentences, episodes = [], []
    current = episode = None
    for index, (stamp, view) in enumerate(window):
        following = window[index + 1] if index + 1 < len(window) else None
        step = following[1]["t"] - view["t"] if following else 0
        wall = (following[0] - stamp) / 1000 if following else 0
        lasting = step if following and continuous(step, wall) and not view.get("paused") else 0
        counted += lasting
        state = view.get("state")
        states[state] = states.get(state, 0) + lasting
        key = caption_key(view)
        if key:
            caption_seconds += lasting
            if state == "ready":
                ready_seconds += lasting
        jumped = current is not None and not continuous(
            view["t"] - current["last"], (stamp - current["lastStamp"]) / 1000
        )
        if key is None or current is None or not same_caption(current, view) or jumped:
            current = None
            if key is not None:
                current = {
                    "key": key,
                    "cue": view.get("cue"),
                    "first": view["t"],
                    "firstStamp": stamp,
                    "last": view["t"],
                    "lastStamp": stamp,
                    "start": view.get("start", view["t"]),
                    "hasStart": "start" in view,
                    "seg": view.get("seg"),
                    "text": view.get("text", ""),
                    "source": None,
                    "translation": None,
                    "language": view.get("language"),
                    "targetLanguage": view.get("targetLanguage"),
                    "ready": None,
                    "readyStamp": None,
                    "provider": None,
                    "readyOnArrival": state == "ready",
                }
                sentences.append(current)
        if current is not None:
            current["last"] = view["t"]
            current["lastStamp"] = stamp
            if "start" in view and not current["hasStart"]:
                current["start"] = view["start"]
                current["hasStart"] = True
                current["cue"] = view.get("cue")
                current["seg"] = view.get("seg")
            if current["language"] is None and view.get("language"):
                current["language"] = view["language"]
            if current["targetLanguage"] is None and view.get("targetLanguage"):
                current["targetLanguage"] = view["targetLanguage"]
            if state == "ready":
                if current["ready"] is None:
                    current["ready"], current["readyStamp"] = view["t"], stamp
                    current["provider"] = view.get("provider")
                if current["source"] is None and view.get("source"):
                    current["source"] = view["source"]
                if current["translation"] is None and view.get("translation"):
                    current["translation"] = view["translation"]
        if state == "loading":
            if episode is None:
                episode = {"at": view["t"], "seconds": 0.0, "then": "end", "seg": view.get("seg"),
                           "text": view.get("text", "")}
                episodes.append(episode)
            episode["seconds"] += lasting
        elif episode is not None:
            episode["then"] = state
            episode = None
    return states, caption_seconds, ready_seconds, sentences, episodes, counted


def lag_of(sentence):
    if sentence["ready"] is None:
        return None
    if sentence["readyOnArrival"]:
        return 0.0
    late_start = sentence["first"] - sentence["start"] > CUE_SLACK_SECONDS
    return max(0.0, sentence["ready"] - (sentence["first"] if late_start else sentence["start"]))


def clock(stats, rates, visible, samples):
    if not samples or not rates:
        return
    rate = max(rates, key=rates.get)
    share = round(visible / samples, 2)
    stats["playbackRate"] = rate
    stats["visible"] = share
    wall = stats.get("wall")
    played = stats.get("played") or 0
    off = share < 0.5
    if isinstance(wall, (int, float)) and wall >= 5 and rate:
        if abs(played / wall - rate) > 0.2 * abs(rate):
            off = True
    if off:
        stats["clock"] = "throttled"


def media_clock(stats, events, started, ended, expected=None):
    window = [event for event in events if started <= event['at'] <= ended]
    stats['wall'] = r1((ended - started) / 1000)
    if not window:
        stats['clockMissing'] = True
        return
    durations, visible, changes = {}, 0.0, []
    previous, at = window[0], started
    for event in window + [{**window[-1], 'at': ended}]:
        seconds = max(0.0, (event['at'] - at) / 1000)
        rate = previous['rate']
        durations[rate] = durations.get(rate, 0.0) + seconds
        if previous['visible'] == 'visible':
            visible += seconds
        if event['rate'] != rate:
            changes.append({'at': r2((event['at'] - started) / 1000),
                            'from': rate, 'to': event['rate']})
        previous, at = event, event['at']
    clock(stats, durations, visible, (ended - started) / 1000)
    stats['rates'] = {str(rate): r2(seconds) for rate, seconds in durations.items()}
    stats['rateChanges'] = changes
    stats['targetRate'] = expected
    stats['rateMismatch'] = expected is not None and any(event['rate'] != expected for event in window)
    if changes or stats['rateMismatch']:
        stats['clock'] = 'throttled'


def trace_line(stats):
    lag = stats.get("lag") or {}
    text = ", ".join([
        f"from {stats.get('from')}",
        f"played {stats.get('played')}",
        *([f"before {stats['before']}"] if "before" in stats else []),
        f"counted {stats.get('counted')}",
        f"wall {stats.get('wall')}",
        f"rate {stats.get('playbackRate')}",
        f"visible {stats.get('visible')}",
        f"coverage {stats.get('coverage')}",
        f"missed {lag.get('missed')}",
        f"lag.max {lag.get('max')}",
    ])
    if stats.get("clock") == "throttled":
        text += ", throttled"
    if stats.get("sparse"):
        text += ", sparse"
    return text


def batch_view(batch):
    def between(a, b):
        return r2((batch[b] - batch[a]) / 1000) if a in batch and b in batch else None

    view = {"id": batch["id"], "seg": batch["seg"], "size": batch["size"], "result": batch.get("result"),
            **{key: batch[key] for key in SCHEDULE_FIELDS if key in batch},
            "queued": batch["queued"], "sent": "sent" in batch,
            "wait": between("queued", "sent"), "first": between("sent", "first"),
            "roundTrip": between("sent", "done")}
    if "provider" in batch:
        view["provider"] = batch["provider"]
    return view


def settled(events, run, until):
    # The first view after the last jump up to until, such as a resume or the end of a pre-roll ad.
    views = [(stamp, event) for stamp, event in events
             if event.get("e") == "view" and event.get("run") == run and stamp <= until and not event.get("seeking")]
    start = None
    for (stamp, view), previous in zip(views, [None, *views]):
        if previous is None or not continuous(view["t"] - previous[1]["t"], (stamp - previous[0]) / 1000):
            start = (stamp, view["t"])
    return start


def reachable(stamp, view, mark):
    mark_stamp, mark_time = mark
    elapsed = max(0.0, (stamp - mark_stamp) / 1000)
    return mark_time - MARK_SLACK_SECONDS <= view["t"] <= mark_time + MARK_SLACK_SECONDS + elapsed * MAX_RATE


def summarize(events, run, started, played, since=None, before=0.0):
    views = [(stamp, event) for stamp, event in events if event.get("e") == "view" and event.get("run") == run]
    tab = views[0][1].get("tab") if views else None
    batches = collect_batches(events, tab)
    begin = since[0] if since else started
    window = [(stamp, view) for stamp, view in views if stamp >= begin and not view.get("seeking")]
    if since:
        # A view of the position before a seek can arrive after its stamp; drop such leading views.
        window = list(dropwhile(lambda item: not reachable(*item, since), window))
    states, caption_seconds, ready_seconds, sentences, everything, counted = walk(window)
    episodes = [e for e in everything if e["seconds"] >= FLASH_SECONDS]

    for sentence in sentences:
        sentence["lag"] = lag_of(sentence)
        ready_by = sentence["readyStamp"] or math.inf
        matching = [b for b in batches if b["queued"] <= ready_by and (
            b["start"] <= sentence["start"] < b["end"] if "start" in b and "end" in b
            else b["seg"] == sentence["seg"]
        )]
        sentence["batch"] = batch_view(matching[-1]) if matching else None
    lags = [s["lag"] for s in sentences if s["lag"] is not None]
    batches = [batch for batch in batches if batch.get("done", math.inf) >= begin]
    shown_batches = [batch_view(batch) for batch in batches]

    def timings(field):
        return [b[field] for b in shown_batches if b[field] is not None]

    round_trips = [b["roundTrip"] for b in shown_batches if b["result"] == "ok" and b["roundTrip"] is not None]
    first_items, waits = timings("first"), timings("wait")
    results = {}
    for batch in batches:
        result = batch.get("result", "pending")
        results[result] = results.get(result, 0) + 1
    opening = [
        {key: batch[key] for key in ("seg", "size", "result", "wait", "first", "roundTrip")}
        for batch in shown_batches[:3]
    ]
    together = sum(
        batch["first"] is not None and batch["roundTrip"] is not None
        and abs(batch["first"] - batch["roundTrip"]) <= TOGETHER_SECONDS
        for batch in shown_batches
    )
    first_caption = next(((stamp, view) for stamp, view in window if caption_key(view)), None)
    first_ready = next(((stamp, view) for stamp, view in window if view.get("state") == "ready"), None)

    stats = {
        "from": r1(window[0][1]["t"]) if window else None,
        "to": r1(window[-1][1]["t"]) if window else None,
        "played": r1(played),
        "wall": r1((window[-1][0] - started) / 1000) if window else None,
        "views": len(window),
        "counted": r1(counted),
        "states": {state: r1(seconds) for state, seconds in states.items()},
        "coverage": r1(100 * ready_seconds / caption_seconds) if caption_seconds else None,
        "firstCaptionAt": r1(first_caption[1]["t"]) if first_caption else None,
        "firstReadyAt": r1(first_ready[1]["t"]) if first_ready else None,
        "firstCaptionWall": r1((first_caption[0] - begin) / 1000) if first_caption else None,
        "firstReadyWall": r1((first_ready[0] - begin) / 1000) if first_ready else None,
        "loading": {
            "episodes": len(episodes),
            "seconds": r1(sum(e["seconds"] for e in episodes)),
            "longest": r1(max((e["seconds"] for e in episodes), default=0)),
            "flashes": len(everything) - len(episodes),
        },
        "lag": {
            "sentences": len(sentences),
            "measured": len(lags),
            "missed": len(sentences) - len(lags),
            "p50": r1(nearest_rank(lags, 0.5)),
            "p90": r1(nearest_rank(lags, 0.9)),
            "max": r1(max(lags, default=None)),
            "over1s": sum(lag > 1 for lag in lags),
        },
        "batches": {
            "count": len(batches),
            "results": results,
            "measured": len(round_trips),
            "p50": r2(nearest_rank(round_trips, 0.5)),
            "p90": r2(nearest_rank(round_trips, 0.9)),
            "max": r2(max(round_trips, default=None)),
            "firstItemP50": r2(nearest_rank(first_items, 0.5)),
            "waitMax": r2(max(waits, default=None)),
            "opening": opening,
            "together": together,
        },
    }
    if since:
        stats["before"] = r1(before)
    if played + before and counted < SPARSE_SHARE * (played + before):
        stats["sparse"] = True
    shown_sentences = [
        {
            "at": r1(s["ready"] if s["ready"] is not None else s["first"]),
            "lag": r1(s["lag"]),
            "seg": s["seg"],
            "text": s["text"],
            "batch": s["batch"],
            **({"cue": s["cue"]} if s["cue"] is not None else {}),
            **({"start": r2(s["start"])} if s["hasStart"] else {}),
            "first": r2(s["first"]),
            "last": r2(s["last"]),
            "firstStamp": s["firstStamp"],
            "lastStamp": s["lastStamp"],
            **({"provider": s["provider"]} if s["provider"] is not None else {}),
            **({"source": s["source"]} if s["source"] is not None else {}),
            **({"translation": s["translation"]} if s["translation"] is not None else {}),
            **({"language": s["language"]} if s["language"] is not None else {}),
            **({"targetLanguage": s["targetLanguage"]} if s["targetLanguage"] is not None else {}),
        }
        for s in sentences
    ]
    shown_episodes = [
        {"at": r1(e["at"]), "seconds": r1(e["seconds"]), "then": e["then"], "seg": e["seg"], "text": e["text"]}
        for e in episodes
    ]
    return {
        "stats": stats,
        "sentences": shown_sentences,
        "episodes": shown_episodes,
        "batches": shown_batches,
    }
