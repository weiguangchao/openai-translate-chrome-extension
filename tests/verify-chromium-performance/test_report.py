"""The results table follows the reporting rules without a browser."""
import json
from pathlib import Path
import tempfile
import unittest

import support  # noqa: F401
import report


def stats(phase, rate, first=10.0, ready=12.0, loading=10.0, done=90.0):
    value = {'complete': True, 'played': 45 if phase != 'playing' else 180, 'counted': 180, 'playbackRate': rate,
             'from': 60.0, 'firstCaptionAt': first, 'firstReadyAt': ready,
             'states': {'loading': loading, 'ready': done}}
    if phase != 'playing':
        value['since'] = 'open' if phase == 'opening' else 'seek'
        value['counted'] = 45
    return value


class Output:
    def __init__(self, root, cases, builds=('current',)):
        self.root = root
        plan = {'durations': {'opening': 45, 'landing': 45, 'playing': 180}, 'thresholds': {}, 'cases': cases}
        (root / 'manifest.json').write_text(json.dumps(
            {'identity': {'plan': plan, 'builds': [{'name': b} for b in builds]}}))

    def run(self, case, build='current', attempt=1, trips=(), invalid=False, ready=12.0, loading=10.0,
            failed_trip=None, phase_overrides=None, include_playing_file=True, phase_files=None):
        folder = self.root / 'runs' / case['name'] / build / str(attempt)
        folder.mkdir(parents=True)
        rate = case['rate']
        traces = {}
        for phase in ('opening', 'landing', 'playing'):
            value = stats(phase, rate, ready=ready, loading=loading)
            if phase == 'landing':
                value['from'] = 300.0
            value.update((phase_overrides or {}).get(phase, {}))
            traces[phase] = {'ok': True, 'stats': value}
        if invalid:
            traces['playing']['stats']['rateMismatch'] = True
        run = {'case': case, 'build': {'name': build}, 'durations': {'opening': 45, 'landing': 45, 'playing': 180},
               'thresholds': {}, 'traces': traces, 'seek': {'seeks': 1}, 'seekTarget': 300.0, 'reloadVerified': True}
        (folder / 'run.json').write_text(json.dumps(run))
        if phase_files is not None:
            for phase, content in phase_files.items():
                (folder / f'{phase}.json').write_text(json.dumps(content))
            return folder
        if not include_playing_file:
            return folder
        batches = [{'result': 'ok', 'roundTrip': trip} for trip in trips]
        if failed_trip is not None:
            batches.append({'result': 'error', 'roundTrip': failed_trip})
        batches.append({'result': 'aborted', 'roundTrip': None})
        (folder / 'opening.json').write_text(json.dumps({'batches': []}))
        (folder / 'landing.json').write_text(json.dumps({'batches': []}))
        (folder / 'playing.json').write_text(json.dumps({'batches': batches}))
        return folder


def case(name, url, rate):
    return {'name': name, 'url': url, 'rate': rate, 'start': 60, 'seek': [300]}


class Table(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def rows(self, text):
        return [line for line in text.splitlines() if line.startswith('| ') and '---' not in line]

    def test_header_waits_in_viewer_seconds_and_full_denominator(self):
        cases = [case('y1', 'https://www.youtube.com/watch?v=a', 1), case('y2', 'https://www.youtube.com/watch?v=b', 2)]
        output = Output(self.root, cases)
        output.run(cases[0], trips=[1.0])
        output.run(cases[1], trips=[2.0], ready=16.0)
        header, row = self.rows(report.report(self.root))
        self.assertEqual(header, '| 平台 | 有效组数 | 打开等待中位数 s | 跳转等待中位数 s | 播放 loading | Provider p90 s | 成功样本 | Invalid 率 | 备注 |')
        self.assertIn('| YouTube | 2/2 | 2.50 (2/2) |', row)
        self.assertTrue(row.endswith('| - |'), row)

    def test_missing_case_keeps_planned_denominator_and_missing_waits_are_unavailable(self):
        cases = [case('x1', 'https://x.com/a/status/1', 1), case('x2', 'https://x.com/a/status/1', 2)]
        output = Output(self.root, cases)
        output.run(cases[0], trips=[1.0], ready=None)
        text = report.report(self.root)
        _, row = self.rows(text)
        self.assertTrue(row.startswith('| X | 1/2 | - | - |'), row)
        self.assertTrue(row.endswith('| 部分用例未运行；等待无就绪译文 |'), row)
        self.assertIn('x2: no timing-valid attempt (0 tried)', text)

    def test_loading_share_sums_rate_converted_seconds_instead_of_averaging_percentages(self):
        cases = [case('y1', 'https://www.youtube.com/watch?v=a', 1), case('y2', 'https://www.youtube.com/watch?v=b', 2)]
        output = Output(self.root, cases)
        output.run(cases[0], loading=10.0)
        output.run(cases[1], loading=90.0)
        _, row = self.rows(report.report(self.root))
        self.assertIn('| 28.95% |', row)

    def test_provider_p90_pools_successful_round_trips_across_runs(self):
        cases = [case('y1', 'https://www.youtube.com/watch?v=a', 1), case('y2', 'https://www.youtube.com/watch?v=b', 2)]
        output = Output(self.root, cases)
        output.run(cases[0], trips=[1.0, 2.0, 3.0, 4.0, 5.0], failed_trip=99.0)
        output.run(cases[1], trips=[6.0, 7.0, 8.0, 9.0, 10.0])
        _, row = self.rows(report.report(self.root))
        self.assertIn('| 9.00 | 10 |', row)

    def test_no_successes_is_unavailable_not_zero(self):
        cases = [case('y1', 'https://www.youtube.com/watch?v=a', 1)]
        Output(self.root, cases).run(cases[0], trips=[], failed_trip=3.0)
        _, row = self.rows(report.report(self.root))
        self.assertIn('| - | 0 | - | Provider p90 无成功样本；Invalid 率无已完成回复 |', row)

    def test_invalid_attempts_are_excluded_and_named(self):
        cases = [case('y1', 'https://www.youtube.com/watch?v=a', 1)]
        output = Output(self.root, cases)
        output.run(cases[0], attempt=1, trips=[50.0], invalid=True)
        output.run(cases[0], attempt=2, trips=[1.0])
        text = report.report(self.root)
        _, row = self.rows(text)
        self.assertIn('| 1.00 | 1 | 0.00% (0/1) | - |', row)
        self.assertIn('y1 attempt 1 excluded: playing: rateMismatch', text)

    def test_write_saves_the_table_next_to_the_results(self):
        cases = [case('y1', 'https://www.youtube.com/watch?v=a', 1)]
        Output(self.root, cases).run(cases[0], trips=[1.0])
        table = report.write(self.root)
        self.assertEqual((self.root / 'report.md').read_text(), table + '\n')
        self.assertIn('| YouTube | 1/1 |', table)

    def test_builds_and_platforms_get_separate_rows(self):
        cases = [case('y1', 'https://www.youtube.com/watch?v=a', 1), case('x1', 'https://x.com/a/status/1', 1)]
        output = Output(self.root, cases, builds=('base', 'next'))
        for build in ('base', 'next'):
            for item in cases:
                output.run(item, build=build, trips=[1.0])
        header, *rows = self.rows(report.report(self.root))
        self.assertTrue(header.startswith('| 平台 | 构建 | 有效组数 |'))
        self.assertEqual([row.split(' | ')[:2] for row in rows],
                         [['| YouTube', 'base'], ['| X', 'base'], ['| YouTube', 'next'], ['| X', 'next']])

    def test_unavailable_reasons_appear_in_remarks_column_without_repeating_across_cells(self):
        cases = [
            case('y1', 'https://www.youtube.com/watch?v=a', 1),
            case('y2', 'https://www.youtube.com/watch?v=b', 2),
            case('x1', 'https://x.com/a/status/1', 1),
        ]
        output = Output(self.root, cases, builds=('unrun', 'ad', 'mixed', 'empty'))
        # ad build: y1 failed due to an ad, y2 unrun -> single invalid cause is 播放广告; x1 unrun -> 未运行.
        output.run(cases[0], build='ad', phase_overrides={'playing': {'ad': True}})
        # mixed build: y1 failed due to an ad, y2 failed due to rateMismatch -> 无有效样本.
        output.run(cases[0], build='mixed', phase_overrides={'playing': {'ad': True}})
        output.run(cases[1], build='mixed', invalid=True)
        # empty build: valid run with 0 loading/ready and missing playing.json on y1; empty trips on x1.
        output.run(cases[0], build='empty', loading=0.0,
                   phase_overrides={'playing': {'states': {'loading': 0.0, 'ready': 0.0}}},
                   include_playing_file=False)
        output.run(cases[2], build='empty', trips=[])
        header, *rows = self.rows(report.report(self.root))
        self.assertTrue(header.endswith('| 备注 |'), header)
        by_key = {tuple(row.split(' | ')[0:2]): row for row in rows}
        self.assertEqual(
            by_key[('| YouTube', 'unrun')],
            '| YouTube | unrun | 0/2 | - | - | - | - | 0 | - | 未运行 |',
        )
        self.assertEqual(
            by_key[('| YouTube', 'ad')],
            '| YouTube | ad | 0/2 | - | - | - | - | 0 | - | 播放广告 |',
        )
        self.assertEqual(
            by_key[('| X', 'ad')],
            '| X | ad | 0/1 | - | - | - | - | 0 | - | 未运行 |',
        )
        self.assertEqual(
            by_key[('| YouTube', 'mixed')],
            '| YouTube | mixed | 0/2 | - | - | - | - | 0 | - | 无有效样本 |',
        )
        self.assertIn(
            '| - | - | 0 (部分缺失) | - | 部分用例未运行；播放 loading 无字幕状态；Provider p90 缺少 trace；Invalid 率缺少 trace |',
            by_key[('| YouTube', 'empty')],
        )
        self.assertIn(
            '| - | 0 | - | Provider p90 无成功样本；Invalid 率无已完成回复 |',
            by_key[('| X', 'empty')],
        )

    def test_invalid_rate_pools_and_deduplicates_completed_replies_across_phases(self):
        cases = [case('y1', 'https://www.youtube.com/watch?v=a', 1), case('y2', 'https://www.youtube.com/watch?v=b', 2)]
        output = Output(self.root, cases)
        output.run(cases[0], phase_files={
            'opening': {
                'batches': [
                    {'id': 1, 'queued': 100, 'sent': True, 'result': 'ok', 'roundTrip': 1.0},
                    {'id': 2, 'queued': 200, 'sent': True, 'result': 'invalid', 'roundTrip': 1.2},
                    {'id': 3, 'queued': 300, 'sent': False, 'result': 'aborted', 'roundTrip': None},
                ],
            },
            'landing': {
                'batches': [
                    {'id': 4, 'queued': 400, 'sent': True, 'result': None, 'roundTrip': None},
                    {'id': 5, 'queued': 500, 'sent': True, 'result': 'timeout', 'roundTrip': 10.0},
                ],
            },
            'playing': {
                'batches': [
                    {'id': 4, 'queued': 400, 'sent': True, 'result': 'invalid', 'roundTrip': 2.0},
                    {'id': 6, 'queued': 600, 'sent': True, 'result': None, 'roundTrip': None},
                ],
            },
        })
        output.run(cases[1], phase_files={
            'opening': {'batches': [{'id': 1, 'queued': 10, 'sent': True, 'result': 'ok', 'roundTrip': 1.0}]},
            'landing': {'batches': [{'id': 2, 'queued': 20, 'sent': True, 'result': 'aborted', 'roundTrip': None}]},
            'playing': {'batches': [{'id': 3, 'queued': 30, 'sent': True, 'result': 'ok', 'roundTrip': 1.5}]},
        })
        _, row = self.rows(report.report(self.root))
        # y1 completed: id1(ok), id2(invalid), id4(deduped -> invalid) => 2/3
        # y2 completed: id1(ok), id3(ok) => 0/2; pooled => 2/5 = 40.00%
        self.assertIn('| 1 | 40.00% (2/5) | - |', row)


if __name__ == '__main__':
    unittest.main()
