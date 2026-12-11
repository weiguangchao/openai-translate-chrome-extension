#!/usr/bin/env python3
"""Print the playback results table for a measure.py output folder, offline.

Each build/platform row uses one timing-valid attempt per planned case. Waits are medians of
per-run viewer seconds; playing loading sums rate-converted seconds before dividing; Provider p90
is nearest-rank over every pooled successful round trip; OpenAI request and caption shares pool
deduplicated counts across opening, landing, and playing before dividing. Unavailable values never
become zero.
"""
import argparse
import json
import statistics
import sys
from pathlib import Path
from urllib.parse import urlsplit

from verify import PHASES, assess
from worker_trace import continuous, nearest_rank

UNAVAILABLE = '不可用'
PROVIDERS = ('openai', 'microsoft')
HEADER = [
    '平台', '有效组数', '打开等待中位数 s', '跳转等待中位数 s', '播放 loading',
    'Provider p90 s', '成功样本', 'OpenAI 请求占比', 'OpenAI 字幕占比',
]


def platform(url):
    host = urlsplit(url).hostname or ''
    if host == 'youtu.be' or host == 'youtube.com' or host.endswith('.youtube.com'):
        return 'YouTube'
    if host in ('x.com', 'twitter.com') or host.endswith(('.x.com', '.twitter.com')):
        return 'X'
    return host or url


def load_phases(folder):
    loaded, missing = {}, []
    for phase in PHASES:
        saved = folder / f'{phase}.json'
        if not saved.exists():
            missing.append(phase)
        else:
            loaded[phase] = json.loads(saved.read_text())
    return loaded, missing


def round_trips(phases):
    playing = phases.get('playing')
    if playing is None:
        return None
    batches = playing.get('batches', [])
    return [b['roundTrip'] for b in batches if b.get('result') == 'ok' and isinstance(b.get('roundTrip'), (int, float))]


def batch_key(batch):
    if 'id' in batch and 'queued' in batch:
        return (batch['id'], batch['queued'])
    if 'id' in batch:
        return ('id', batch['id'])
    return None


def was_sent(batch):
    if 'sent' in batch:
        return bool(batch['sent'])
    return batch.get('wait') is not None


def openai_requests(phases):
    seen, ordered = {}, []
    for phase in PHASES:
        for batch in phases[phase].get('batches', []):
            key = batch_key(batch)
            if key is None:
                ordered.append(dict(batch))
            elif key in seen:
                merged = seen[key]
                for field, value in batch.items():
                    if value is not None and not (field == 'sent' and value is False and merged.get('sent')):
                        merged[field] = value
            else:
                merged = dict(batch)
                seen[key] = merged
                ordered.append(merged)
    sent = [batch for batch in ordered if was_sent(batch)]
    if any(batch.get('provider') not in PROVIDERS for batch in sent):
        return None
    return sum(batch['provider'] == 'openai' for batch in sent), len(sent)


def sentence_ready(sentence):
    return sentence.get('lag') is not None


def boundary_continues(previous, current):
    if previous.get('cue') is not None or current.get('cue') is not None:
        return False
    if not previous.get('text') or previous.get('text') != current.get('text'):
        return False
    prev_last, curr_first = previous.get('last'), current.get('first')
    prev_stamp, curr_stamp = previous.get('lastStamp'), current.get('firstStamp')
    if all(isinstance(v, (int, float)) for v in (prev_last, curr_first, prev_stamp, curr_stamp)):
        return continuous(curr_first - prev_last, (curr_stamp - prev_stamp) / 1000)
    return False


def openai_captions(phases):
    if not all('sentences' in phases[phase] for phase in PHASES):
        return None
    merged, seen_cues = [], {}
    for phase in PHASES:
        for index, sentence in enumerate(phases[phase]['sentences']):
            cue = sentence.get('cue')
            if cue is not None and cue in seen_cues:
                existing = merged[seen_cues[cue]]
                if not sentence_ready(existing) and sentence_ready(sentence):
                    existing['lag'] = sentence.get('lag')
                    if 'provider' in sentence:
                        existing['provider'] = sentence['provider']
                continue
            if (
                phase == 'playing'
                and index == 0
                and merged
                and merged[-1].get('_phase') == 'landing'
                and boundary_continues(merged[-1], sentence)
            ):
                existing = merged[-1]
                if not sentence_ready(existing) and sentence_ready(sentence):
                    existing['lag'] = sentence.get('lag')
                    if 'provider' in sentence:
                        existing['provider'] = sentence['provider']
                continue
            entry = dict(sentence)
            entry['_phase'] = phase
            if cue is not None:
                seen_cues[cue] = len(merged)
            merged.append(entry)
    if any(sentence_ready(s) and s.get('provider') not in PROVIDERS for s in merged):
        return None
    return sum(sentence_ready(s) and s.get('provider') == 'openai' for s in merged), len(merged)


def load_runs(output):
    runs = []
    for path in sorted((output / 'runs').glob('*/*/*/run.json'), key=lambda p: (p.parts[-4], p.parts[-3], int(p.parent.name))):
        run = json.loads(path.read_text())
        runs.append({'run': run, 'folder': path.parent, 'attempt': int(path.parent.name),
                     'assessment': assess(run, run.get('thresholds'))})
    return runs


def seconds(value):
    return f'{value:.2f}'


def median_cell(values, planned):
    available = [v for v in values if v is not None]
    if not available:
        return f'{UNAVAILABLE} (0/{planned})'
    return f'{seconds(statistics.median(available))} ({len(available)}/{planned})'


def ratio_cell(numerator, denominator, missing):
    if denominator <= 0:
        return UNAVAILABLE
    return f'{100 * numerator / denominator:.2f}% ({numerator}/{denominator})' + (' (部分缺失)' if missing else '')


def report(output):
    manifest = json.loads((output / 'manifest.json').read_text())
    plan, builds = manifest['identity']['plan'], [b['name'] for b in manifest['identity']['builds']]
    attempts = load_runs(output)
    rows, notes = [], []
    platforms = list(dict.fromkeys(platform(case['url']) for case in plan['cases']))
    for build in builds:
        for place in platforms:
            cases = [case for case in plan['cases'] if platform(case['url']) == place]
            chosen, opening, landing, durations = [], [], [], []
            loading = ready = 0.0
            openai_req = total_req = openai_cap = total_cap = 0
            trips_missing = req_missing = cap_missing = False
            for case in cases:
                tried = [a for a in attempts if a['run']['case']['name'] == case['name'] and a['run']['build']['name'] == build]
                valid = [a for a in tried if a['assessment']['dataValid']]
                for skipped in tried:
                    if valid and skipped is valid[0]:
                        continue
                    issues = skipped['assessment']['issues']
                    why = '; '.join(f'{k}: {", ".join(v)}' for k, v in issues.items()) or 'an earlier valid attempt was used'
                    notes.append(f"{build} {case['name']} attempt {skipped['attempt']} excluded: {why}")
                if not valid:
                    notes.append(f"{build} {case['name']}: no timing-valid attempt ({len(tried)} tried)")
                    continue
                used = valid[0]
                chosen.append(used)
                values = used['assessment']['metrics']
                opening.append(values['waitAfterOpening'])
                landing.append(values['waitAfterSeeking'])
                rate = used['run']['case']['rate']
                states = used['run']['traces']['playing']['stats'].get('states', {})
                loading += states.get('loading', 0) / rate
                ready += states.get('ready', 0) / rate
                phases, missing_phases = load_phases(used['folder'])
                trips = round_trips(phases)
                if trips is None:
                    trips_missing = True
                    notes.append(f"{build} {case['name']}: playing.json missing, Provider durations unavailable")
                else:
                    durations.extend(trips)
                if missing_phases:
                    req_missing = cap_missing = True
                    missing_files = ', '.join(f'{phase}.json' for phase in missing_phases)
                    notes.append(f"{build} {case['name']}: {missing_files} missing, OpenAI shares unavailable")
                else:
                    req_counts = openai_requests(phases)
                    if req_counts is None:
                        req_missing = True
                        notes.append(f"{build} {case['name']}: batch provider metadata missing, OpenAI request share unavailable")
                    else:
                        openai_req += req_counts[0]
                        total_req += req_counts[1]
                    cap_counts = openai_captions(phases)
                    if cap_counts is None:
                        cap_missing = True
                        notes.append(f"{build} {case['name']}: caption provider metadata missing, OpenAI caption share unavailable")
                    else:
                        openai_cap += cap_counts[0]
                        total_cap += cap_counts[1]
            planned = len(cases)
            share = f'{100 * loading / (loading + ready):.2f}%' if chosen and loading + ready > 0 else UNAVAILABLE
            p90 = nearest_rank(durations, 0.9)
            rows.append([place, *([build] if len(builds) > 1 else []), f'{len(chosen)}/{planned}',
                         median_cell(opening, planned), median_cell(landing, planned), share,
                         seconds(p90) if p90 is not None else UNAVAILABLE,
                         str(len(durations)) + (' (部分缺失)' if trips_missing else ''),
                         ratio_cell(openai_req, total_req, req_missing),
                         ratio_cell(openai_cap, total_cap, cap_missing)])
    header = HEADER[:1] + (['构建'] if len(builds) > 1 else []) + HEADER[1:]
    rates = sorted({case['rate'] for case in plan['cases']})
    lines = ['| ' + ' | '.join(header) + ' |', '| ' + ' | '.join('---' for _ in header) + ' |']
    lines += ['| ' + ' | '.join(row) + ' |' for row in rows]
    lines += ['', f"Rates: {', '.join(f'{r:g}x' for r in rates)}; one attempt per case and build."]
    lines += [f'- {note}' for note in notes]
    return '\n'.join(lines)


def write(output):
    table = report(output)
    (output / 'report.md').write_text(table + '\n')
    return table


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('output', type=Path, help='measure.py --output folder')
    args = parser.parse_args()
    print(report(args.output))
    return 0


if __name__ == '__main__':
    sys.exit(main())
