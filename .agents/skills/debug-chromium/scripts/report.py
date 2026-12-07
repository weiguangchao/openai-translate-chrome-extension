#!/usr/bin/env python3
"""Print the playback results table for a measure.py output folder, offline.

Each build/platform row uses one timing-valid attempt per planned case. Waits are medians of
per-run viewer seconds; playing loading sums rate-converted seconds before dividing; Provider p90
is nearest-rank over every pooled successful round trip. Unavailable values never become zero.
"""
import argparse
import json
import statistics
import sys
from pathlib import Path
from urllib.parse import urlsplit

from verify import assess
from worker_trace import nearest_rank

UNAVAILABLE = '不可用'
HEADER = ['平台', '有效组数', '打开等待中位数 s', '跳转等待中位数 s', '播放 loading', 'Provider p90 s', '成功样本']


def platform(url):
    host = urlsplit(url).hostname or ''
    if host == 'youtu.be' or host == 'youtube.com' or host.endswith('.youtube.com'):
        return 'YouTube'
    if host in ('x.com', 'twitter.com') or host.endswith(('.x.com', '.twitter.com')):
        return 'X'
    return host or url


def round_trips(folder):
    saved = folder / 'playing.json'
    if not saved.exists():
        return None
    batches = json.loads(saved.read_text()).get('batches', [])
    return [b['roundTrip'] for b in batches if b.get('result') == 'ok' and isinstance(b.get('roundTrip'), (int, float))]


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
            trips_missing = False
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
                trips = round_trips(used['folder'])
                if trips is None:
                    trips_missing = True
                    notes.append(f"{build} {case['name']}: playing.json missing, Provider durations unavailable")
                else:
                    durations.extend(trips)
            planned = len(cases)
            share = f'{100 * loading / (loading + ready):.2f}%' if chosen and loading + ready > 0 else UNAVAILABLE
            p90 = nearest_rank(durations, 0.9)
            rows.append([place, *([build] if len(builds) > 1 else []), f'{len(chosen)}/{planned}',
                         median_cell(opening, planned), median_cell(landing, planned), share,
                         seconds(p90) if p90 is not None else UNAVAILABLE,
                         str(len(durations)) + (' (部分缺失)' if trips_missing else '')])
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
