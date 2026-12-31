#!/usr/bin/env python3
"""Print the playback results table for a measure.py output folder, offline.

Each build/platform row uses one timing-valid attempt per planned case. Waits are medians of
per-run viewer seconds; playing loading sums rate-converted seconds before dividing; Provider p90
is nearest-rank over every pooled successful round trip; invalid rate pools deduplicated invalid
batches over completed (ok + invalid) replies across opening, landing, and playing before
dividing; translation accuracy reads 1-10 review scores from translation-quality.json (reviewed
from translation-samples.json). Unavailable values never become zero.
"""
import argparse
import json
import math
import statistics
import sys
from pathlib import Path
from urllib.parse import urlsplit

from verify import PHASES, assess
from worker_trace import continuous, nearest_rank

EMPTY = '-'
QUALITY_FILE = 'translation-quality.json'
SAMPLES_FILE = 'translation-samples.json'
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
    'Provider p90 s', '成功样本', 'Invalid 率', '翻译准确性', '备注',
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


def batch_key(batch):
    if 'id' in batch and 'queued' in batch:
        return (batch['id'], batch['queued'])
    if 'id' in batch:
        return ('id', batch['id'])
    return None


def was_sent(batch):
    if 'sent' in batch:
        return bool(batch['sent'])
    return batch.get('wait') is not None or batch.get('result') in ('ok', 'invalid')


def invalid_batches(phases):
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
    completed = [batch for batch in ordered if was_sent(batch) and batch.get('result') in ('ok', 'invalid')]
    return sum(batch.get('result') == 'invalid' for batch in completed), len(completed)


def round_trips(folder):
    saved = folder / 'playing.json'
    if not saved.exists():
        return None
    batches = json.loads(saved.read_text()).get('batches', [])
    return [b['roundTrip'] for b in batches if b.get('result') == 'ok' and isinstance(b.get('roundTrip'), (int, float))]


def sentence_ready(sentence):
    return sentence.get('lag') is not None


def boundary_continues(previous, current):
    prev_text, curr_text = previous.get('text', ''), current.get('text', '')
    if prev_text and curr_text:
        if prev_text != curr_text:
            return False
        prev_start, curr_start = previous.get('start'), current.get('start')
        if isinstance(prev_start, (int, float)) and isinstance(curr_start, (int, float)):
            if abs(curr_start - prev_start) > 0.05:
                return False
        prev_last, curr_first = previous.get('last'), current.get('first')
        prev_stamp, curr_stamp = previous.get('lastStamp'), current.get('firstStamp')
        if all(isinstance(v, (int, float)) for v in (prev_last, curr_first, prev_stamp, curr_stamp)):
            return continuous(curr_first - prev_last, (curr_stamp - prev_stamp) / 1000)
        return previous.get('cue') is not None and previous.get('cue') == current.get('cue')
    return previous.get('cue') is not None and previous.get('cue') == current.get('cue')


def merged_sentences(phases):
    if not all('sentences' in phases[phase] for phase in PHASES):
        return None
    merged = []
    for phase in PHASES:
        for index, sentence in enumerate(phases[phase]['sentences']):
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
                for field in ('source', 'translation', 'language', 'targetLanguage'):
                    if not existing.get(field) and sentence.get(field):
                        existing[field] = sentence[field]
                continue
            entry = dict(sentence)
            entry['_phase'] = phase
            merged.append(entry)
    return merged


def displayed_translations(phases):
    merged = merged_sentences(phases)
    if merged is None:
        return None
    items = []
    for sentence in merged:
        if not sentence_ready(sentence):
            continue
        source = sentence.get('source')
        translation = sentence.get('translation')
        if not isinstance(source, str) or not source.strip():
            continue
        if not isinstance(translation, str) or not translation.strip():
            continue
        entry = {
            'phase': sentence['_phase'],
            'at': sentence.get('at'),
            'source': source.strip(),
            'translation': translation.strip(),
        }
        for field in ('provider', 'language', 'targetLanguage'):
            if sentence.get(field):
                entry[field] = sentence[field]
        items.append(entry)
    return items


def valid_score(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and 1 <= value <= 10


def load_quality(output):
    path = output / QUALITY_FILE
    if not path.exists():
        return {}, None
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError) as error:
        return {}, f'{QUALITY_FILE} invalid: {error}'
    if not isinstance(data, dict) or not isinstance(data.get('builds'), dict):
        return {}, f'{QUALITY_FILE} invalid: expected object with builds mapping'
    return data['builds'], None


def quality_cell(entry):
    if not isinstance(entry, dict) or not valid_score(entry.get('score')):
        return EMPTY, 'invalid score (expected 1-10)', None
    score = f"{entry['score']:.1f}/10"
    samples = entry.get('samples')
    if isinstance(samples, int) and not isinstance(samples, bool) and samples > 0:
        score = f'{score} ({samples})'
    note = entry.get('note')
    note = note.strip() if isinstance(note, str) and note.strip() else None
    return score, None, note


def write_text(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(content)
    temporary.replace(path)


def write_json(path, value):
    write_text(path, json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def load_runs(output):
    runs = []
    for path in sorted((output / 'runs').glob('*/*/*/run.json'), key=lambda p: (p.parts[-4], p.parts[-3], int(p.parent.name))):
        run = json.loads(path.read_text())
        runs.append({'run': run, 'folder': path.parent, 'attempt': int(path.parent.name),
                     'assessment': assess(run, run.get('thresholds'))})
    return runs


def collect_samples(output):
    manifest = json.loads((output / 'manifest.json').read_text())
    plan, builds = manifest['identity']['plan'], [b['name'] for b in manifest['identity']['builds']]
    attempts = load_runs(output)
    platforms = list(dict.fromkeys(platform(case['url']) for case in plan['cases']))
    grouped = {}
    for build in builds:
        grouped[build] = {}
        for place in platforms:
            cases = [case for case in plan['cases'] if platform(case['url']) == place]
            seen = set()
            total_displayed = unique_samples = 0
            case_entries = []
            for case in cases:
                tried = [a for a in attempts if a['run']['case']['name'] == case['name'] and a['run']['build']['name'] == build]
                valid = [a for a in tried if a['assessment']['dataValid']]
                if not valid:
                    continue
                used = valid[0]
                phases, missing_phases = load_phases(used['folder'])
                if missing_phases:
                    continue
                displayed = displayed_translations(phases)
                if not displayed:
                    continue
                total_displayed += len(displayed)
                unique = []
                for item in displayed:
                    pair = (item['source'], item['translation'])
                    if pair in seen:
                        continue
                    seen.add(pair)
                    unique.append(item)
                unique_samples += len(unique)
                page = (used['run'].get('openingMedia') or {}).get('page') or {}
                entry = {
                    'case': case['name'],
                    'url': case['url'],
                    'rate': case['rate'],
                    'displayed': len(displayed),
                    'samples': unique,
                }
                if isinstance(page.get('title'), str) and page['title'].strip():
                    entry['title'] = page['title'].strip()
                case_entries.append(entry)
            grouped[build][place] = {
                'totalDisplayed': total_displayed,
                'uniqueSamples': unique_samples,
                'cases': case_entries,
            }
    return {'builds': grouped}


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


def ratio_cell(numerator, denominator, missing):
    if denominator <= 0:
        return EMPTY
    return f'{100 * numerator / denominator:.2f}% ({numerator}/{denominator})' + (' (部分缺失)' if missing else '')


def build_remarks(chosen, unrun_cases, failed_cases, missing_case_issues, tried_total,
                  opening, landing, loading, ready, p90, trips_missing,
                  completed_req, invalid_missing):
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
    if completed_req <= 0:
        remarks.append('Invalid 率缺少 trace' if invalid_missing else 'Invalid 率无已完成回复')
    return '；'.join(remarks) if remarks else EMPTY


def report(output):
    manifest = json.loads((output / 'manifest.json').read_text())
    plan, builds = manifest['identity']['plan'], [b['name'] for b in manifest['identity']['builds']]
    attempts = load_runs(output)
    quality_builds, quality_error = load_quality(output)
    rows, notes = [], []
    if quality_error:
        notes.append(quality_error)
    platforms = list(dict.fromkeys(platform(case['url']) for case in plan['cases']))
    for build in builds:
        for place in platforms:
            cases = [case for case in plan['cases'] if platform(case['url']) == place]
            chosen, opening, landing, durations = [], [], [], []
            loading = ready = 0.0
            invalid_req = completed_req = 0
            trips_missing = invalid_missing = False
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
                phases, missing_phases = load_phases(used['folder'])
                if missing_phases:
                    invalid_missing = True
                    missing_files = ', '.join(f'{phase}.json' for phase in missing_phases)
                    notes.append(f"{build} {case['name']}: {missing_files} missing, invalid rate unavailable")
                else:
                    inv_counts = invalid_batches(phases)
                    invalid_req += inv_counts[0]
                    completed_req += inv_counts[1]
            planned = len(cases)
            share = f'{100 * loading / (loading + ready):.2f}%' if chosen and loading + ready > 0 else EMPTY
            p90 = nearest_rank(durations, 0.9)
            build_quality = quality_builds.get(build)
            entry = build_quality.get(place) if isinstance(build_quality, dict) else None
            if not chosen or entry is None:
                accuracy = EMPTY
            else:
                accuracy, quality_issue, quality_note = quality_cell(entry)
                if quality_issue:
                    notes.append(f'{build} {place}: {QUALITY_FILE} {quality_issue}')
                elif quality_note:
                    label = f'{build} {place}' if len(builds) > 1 else place
                    notes.append(f'{label} 翻译准确性: {quality_note}')
            remark = build_remarks(
                chosen, unrun_cases, failed_cases, missing_case_issues, tried_total,
                opening, landing, loading, ready, p90, trips_missing,
                completed_req, invalid_missing,
            )
            rows.append([place, *([build] if len(builds) > 1 else []), f'{len(chosen)}/{planned}',
                         median_cell(opening, planned), median_cell(landing, planned), share,
                         seconds(p90) if p90 is not None else EMPTY,
                         str(len(durations)) + (' (部分缺失)' if trips_missing else ''),
                         ratio_cell(invalid_req, completed_req, invalid_missing),
                         accuracy,
                         remark])
    header = HEADER[:1] + (['构建'] if len(builds) > 1 else []) + HEADER[1:]
    rates = sorted({case['rate'] for case in plan['cases']})
    lines = ['| ' + ' | '.join(header) + ' |', '| ' + ' | '.join('---' for _ in header) + ' |']
    lines += ['| ' + ' | '.join(row) + ' |' for row in rows]
    lines += ['', f"Rates: {', '.join(f'{r:g}x' for r in rates)}; one attempt per case and build."]
    lines += [f'- {note}' for note in notes]
    return '\n'.join(lines)


def write_samples(output):
    samples = collect_samples(output)
    write_json(output / SAMPLES_FILE, samples)
    return samples


def record_quality(output, scores, build=None, notes=None):
    manifest = json.loads((output / 'manifest.json').read_text())
    plan, builds = manifest['identity']['plan'], [b['name'] for b in manifest['identity']['builds']]
    platforms = list(dict.fromkeys(platform(case['url']) for case in plan['cases']))
    if build is None:
        if len(builds) != 1:
            raise ValueError('multiple builds in manifest; specify --build')
        build = builds[0]
    elif build not in builds:
        raise ValueError(f'unknown build {build!r}; expected one of {", ".join(builds)}')
    if not scores:
        raise ValueError('at least one --score PLATFORM=SCORE is required')
    note_map = dict(notes or {})
    for place in note_map:
        if place not in scores:
            raise ValueError(f'note for {place!r} needs a matching --score')
    for place, value in scores.items():
        if place not in platforms:
            raise ValueError(f'unknown platform {place!r}; expected one of {", ".join(platforms)}')
        if not valid_score(value):
            raise ValueError(f'{place}: score must be between 1 and 10')
    existing, error = load_quality(output)
    if error:
        raise ValueError(error)
    updated = {name: dict(entries) for name, entries in existing.items() if isinstance(entries, dict)}
    build_entries = updated.setdefault(build, {})
    samples = collect_samples(output)['builds'].get(build, {})
    for place, value in scores.items():
        entry = {'score': value}
        count = (samples.get(place) or {}).get('uniqueSamples', 0)
        if count > 0:
            entry['samples'] = count
        text = note_map.get(place)
        if isinstance(text, str) and text.strip():
            entry['note'] = text.strip()
        build_entries[place] = entry
    write_json(output / QUALITY_FILE, {'builds': updated})
    return write(output)


def write(output):
    write_samples(output)
    table = report(output)
    write_text(output / 'report.md', table + '\n')
    return table


def parse_pair(text, flag):
    key, separator, value = text.partition('=')
    if not separator or not key.strip() or not value.strip():
        raise ValueError(f'{flag} must be PLATFORM=VALUE')
    return key.strip(), value.strip()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('output', type=Path, help='measure.py --output folder')
    parser.add_argument('--samples', action='store_true', help='print displayed source/translation samples as JSON')
    parser.add_argument('--write', action='store_true', help='rewrite report.md and translation-samples.json')
    parser.add_argument('--build', help='build name when recording --score values')
    parser.add_argument('--score', action='append', metavar='PLATFORM=SCORE', help='record a 1-10 translation accuracy score')
    parser.add_argument('--note', action='append', metavar='PLATFORM=TEXT', help='optional review note for a scored platform')
    args = parser.parse_args()
    try:
        if args.samples:
            print(json.dumps(collect_samples(args.output), ensure_ascii=False, indent=2))
            return 0
        if args.score or args.note:
            scores = {}
            for item in args.score or []:
                place, raw = parse_pair(item, '--score')
                try:
                    scores[place] = float(raw)
                except ValueError as error:
                    raise ValueError(f'{place}: score must be a number between 1 and 10') from error
            notes = dict(parse_pair(item, '--note') for item in args.note or [])
            print(record_quality(args.output, scores, build=args.build, notes=notes))
            return 0
        print(write(args.output) if args.write else report(args.output))
        return 0
    except ValueError as error:
        print(str(error), file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main())
