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

EMPTY = '-'
ISSUE_REASONS = {
    'an ad played during the trace': '播放广告',
    'no source caption showed': '无原文字幕',
    'collection did not complete': '采集未完成',
    'playback rate differs from the plan': '倍速不一致',
    'rateMismatch': '倍速不一致',
    'clock was throttled or the rate changed': '时钟异常',
    'clockTruncated': '时钟异常',
    'clockMissing': '时钟异常',
    'video ended before the requested duration': '视频提前结束',
    'states cover less than 80% of played time': '状态覆盖不足',
    'trace does not start at the planned position': '起始位置偏移',
    'build reload was not verified': '构建重载未确认',
    'landing must use exactly one seek': '跳转次数异常',
}
HEADER = [
    '平台', '有效组数', '打开等待中位数 s', '跳转等待中位数 s', '播放 loading',
    'Provider p90 s', '成功样本', '备注',
]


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


def single_issue_label(issue_messages):
    labels = {ISSUE_REASONS.get(message, '无有效样本') for message in issue_messages}
    return next(iter(labels)) if len(labels) == 1 else None


def row_unavailable_reason(tried_count, issue_messages):
    if tried_count == 0:
        return '未运行'
    return single_issue_label(issue_messages) or '无有效样本'


def median_cell(values, planned):
    available = [v for v in values if v is not None]
    if not available:
        return EMPTY
    return f'{seconds(statistics.median(available))} ({len(available)}/{planned})'


def build_remarks(chosen, unrun_cases, failed_cases, missing_case_issues, tried_total,
                  opening, landing, loading, ready, p90, trips_missing):
    if not chosen:
        return row_unavailable_reason(tried_total, missing_case_issues)
    remarks = []
    if failed_cases and unrun_cases:
        remarks.append('部分用例未运行或无效')
    elif failed_cases:
        label = single_issue_label(missing_case_issues)
        remarks.append(f'部分用例无效（{label}）' if label and label != '无有效样本' else '部分用例无效')
    elif unrun_cases:
        remarks.append('部分用例未运行')
    opening_missing = not any(v is not None for v in opening)
    landing_missing = not any(v is not None for v in landing)
    if opening_missing and landing_missing:
        remarks.append('等待无就绪译文')
    elif opening_missing:
        remarks.append('打开等待无就绪译文')
    elif landing_missing:
        remarks.append('跳转等待无就绪译文')
    if loading + ready <= 0:
        remarks.append('播放 loading 无字幕状态')
    if p90 is None:
        remarks.append('Provider p90 缺少 trace' if trips_missing else 'Provider p90 无成功样本')
    return '；'.join(remarks) if remarks else EMPTY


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
            tried_total = unrun_cases = failed_cases = 0
            missing_case_issues = []
            for case in cases:
                tried = [a for a in attempts if a['run']['case']['name'] == case['name'] and a['run']['build']['name'] == build]
                tried_total += len(tried)
                valid = [a for a in tried if a['assessment']['dataValid']]
                case_issues = []
                for skipped in tried:
                    if valid and skipped is valid[0]:
                        continue
                    issues = skipped['assessment']['issues']
                    for messages in issues.values():
                        case_issues.extend(messages)
                    why = '; '.join(f'{k}: {", ".join(v)}' for k, v in issues.items()) or 'an earlier valid attempt was used'
                    notes.append(f"{build} {case['name']} attempt {skipped['attempt']} excluded: {why}")
                if not valid:
                    if tried:
                        failed_cases += 1
                        missing_case_issues.extend(case_issues)
                    else:
                        unrun_cases += 1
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
            share = f'{100 * loading / (loading + ready):.2f}%' if chosen and loading + ready > 0 else EMPTY
            p90 = nearest_rank(durations, 0.9)
            remark = build_remarks(
                chosen, unrun_cases, failed_cases, missing_case_issues, tried_total,
                opening, landing, loading, ready, p90, trips_missing,
            )
            rows.append([place, *([build] if len(builds) > 1 else []), f'{len(chosen)}/{planned}',
                         median_cell(opening, planned), median_cell(landing, planned), share,
                         seconds(p90) if p90 is not None else EMPTY,
                         str(len(durations)) + (' (部分缺失)' if trips_missing else ''),
                         remark])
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
