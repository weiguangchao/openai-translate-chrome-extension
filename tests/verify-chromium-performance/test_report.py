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
            failed_trip=None, phase_overrides=None, phase_files=None):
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
        batches = [{'result': 'ok', 'roundTrip': trip} for trip in trips]
        if failed_trip is not None:
            batches.append({'result': 'error', 'roundTrip': failed_trip})
        batches.append({'result': 'aborted', 'roundTrip': None})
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
        _, row = self.rows(report.report(self.root))
        self.assertIn('| YouTube | 2/2 | 2.50 (2/2) |', row)

    def test_missing_case_keeps_planned_denominator_and_missing_waits_are_unavailable(self):
        cases = [case('x1', 'https://x.com/a/status/1', 1), case('x2', 'https://x.com/a/status/1', 2)]
        output = Output(self.root, cases)
        output.run(cases[0], trips=[1.0], ready=None)
        text = report.report(self.root)
        _, row = self.rows(text)
        self.assertTrue(row.startswith('| X | 1/2 | - | - |'), row)
        self.assertIn('部分用例未运行；等待无就绪译文', row)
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
        self.assertIn('| - | 0 |', row)
        self.assertIn('Provider p90 无成功样本', row)

    def test_invalid_attempts_are_excluded_and_named(self):
        cases = [case('y1', 'https://www.youtube.com/watch?v=a', 1)]
        output = Output(self.root, cases)
        output.run(cases[0], attempt=1, trips=[50.0], invalid=True)
        output.run(cases[0], attempt=2, trips=[1.0])
        text = report.report(self.root)
        _, row = self.rows(text)
        self.assertIn('| 1.00 | 1 |', row)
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

    def test_openai_shares_pool_and_deduplicate_across_all_three_phases(self):
        cases = [case('y1', 'https://www.youtube.com/watch?v=a', 1), case('y2', 'https://www.youtube.com/watch?v=b', 2)]
        output = Output(self.root, cases)
        output.run(cases[0], phase_files={
            'opening': {
                'batches': [
                    {'id': 1, 'queued': 100, 'provider': 'microsoft', 'sent': True, 'result': 'ok', 'roundTrip': 0.5},
                    {'id': 2, 'queued': 200, 'provider': 'openai', 'sent': False, 'result': None, 'roundTrip': None},
                    {'id': 3, 'queued': 300, 'provider': 'microsoft', 'sent': False, 'result': 'aborted', 'roundTrip': None},
                ],
                'sentences': [
                    {'cue': 1, 'lag': 0.2, 'provider': 'microsoft', 'text': 'One'},
                ],
            },
            'landing': {
                'batches': [
                    {'id': 2, 'queued': 200, 'provider': 'openai', 'sent': True, 'result': 'timeout', 'roundTrip': 10.0},
                    {'id': 4, 'queued': 400, 'provider': 'openai', 'sent': True, 'result': None, 'roundTrip': None},
                ],
                'sentences': [
                    {'cue': 9, 'start': 340.0, 'lag': 0.0, 'provider': 'microsoft', 'text': 'Before boundary',
                     'first': 340.0, 'last': 342.0, 'firstStamp': 47000, 'lastStamp': 49000},
                    {'cue': 10, 'start': 343.0, 'lag': None, 'text': 'Boundary upgrades',
                     'first': 343.0, 'last': 344.9, 'firstStamp': 50000, 'lastStamp': 51900},
                ],
            },
            'playing': {
                'batches': [
                    {'id': 4, 'queued': 400, 'provider': 'openai', 'sent': True, 'result': 'ok', 'roundTrip': 2.0},
                ],
                'sentences': [
                    {'cue': 10, 'start': 343.0, 'lag': 1.1, 'provider': 'openai', 'text': 'Boundary upgrades',
                     'first': 345.1, 'last': 347.0, 'firstStamp': 52100, 'lastStamp': 54000},
                    {'cue': 12, 'start': 348.0, 'lag': None, 'text': 'Missed caption',
                     'first': 348.0, 'last': 350.0, 'firstStamp': 55000, 'lastStamp': 57000},
                ],
            },
        })
        output.run(cases[1], phase_files={
            'opening': {
                'batches': [{'id': 1, 'queued': 10, 'provider': 'openai', 'sent': True, 'result': 'ok', 'roundTrip': 1.0}],
                'sentences': [{'lag': 0.0, 'provider': 'openai', 'text': 'Live', 'first': 10.0, 'last': 12.0, 'firstStamp': 1000, 'lastStamp': 3000}],
            },
            'landing': {
                'batches': [],
                'sentences': [{'lag': None, 'text': 'Border', 'first': 343.0, 'last': 344.9, 'firstStamp': 50000, 'lastStamp': 51900}],
            },
            'playing': {
                'batches': [{'id': 2, 'queued': 20, 'provider': 'openai', 'sent': True, 'result': 'ok', 'roundTrip': 3.0}],
                'sentences': [
                    {'lag': 0.5, 'provider': 'openai', 'text': 'Border', 'first': 345.1, 'last': 347.0, 'firstStamp': 52100, 'lastStamp': 54000},
                    {'lag': 0.0, 'provider': 'openai', 'text': 'Border', 'first': 400.0, 'last': 402.0, 'firstStamp': 107000, 'lastStamp': 109000},
                ],
            },
        })
        _, row = self.rows(report.report(self.root))
        # Requests: y1 has 2 openai / 3 sent (ids 1, 2, 4; id 3 unsent); y2 has 2 openai / 2 sent -> 4/5 = 80.00%
        # Captions: y1 has 1 openai / 4 unique (cues 1, 9, 10, 12); y2 has 3 openai / 3 unique -> 4/7 = 57.14%
        self.assertTrue(row.endswith('| 80.00% (4/5) | 57.14% (4/7) | - |'), row)

    def test_reused_cue_indices_and_boundary_cue_shift_on_x(self):
        cases = [case('x1', 'https://x.com/a/status/1', 1)]
        output = Output(self.root, cases)
        output.run(cases[0], phase_files={
            'opening': {
                'batches': [{'id': 1, 'queued': 10, 'provider': 'openai', 'sent': True, 'result': 'ok', 'roundTrip': 1.0}],
                'sentences': [
                    {'cue': 10, 'start': 60.0, 'lag': 0.1, 'provider': 'openai', 'text': 'Opening cue 10',
                     'first': 60.0, 'last': 62.0, 'firstStamp': 1000, 'lastStamp': 3000},
                    {'cue': 10, 'start': 65.0, 'lag': 0.1, 'provider': 'openai', 'text': 'Opening reused cue 10',
                     'first': 65.0, 'last': 67.0, 'firstStamp': 6000, 'lastStamp': 8000},
                ],
            },
            'landing': {
                'batches': [{'id': 2, 'queued': 20, 'provider': 'microsoft', 'sent': True, 'result': 'ok', 'roundTrip': 0.4}],
                'sentences': [
                    {'cue': 10, 'start': 300.0, 'lag': 0.2, 'provider': 'microsoft', 'text': 'Landing cue 10',
                     'first': 300.0, 'last': 302.0, 'firstStamp': 20000, 'lastStamp': 22000},
                    # Straddles landing -> playing and shifts cue index 11 -> 10 across the boundary.
                    {'cue': 11, 'start': 343.0, 'lag': None, 'text': 'Shifted across boundary',
                     'first': 343.0, 'last': 344.9, 'firstStamp': 63000, 'lastStamp': 64900},
                ],
            },
            'playing': {
                'batches': [{'id': 3, 'queued': 30, 'provider': 'openai', 'sent': True, 'result': 'ok', 'roundTrip': 1.5}],
                'sentences': [
                    {'cue': 10, 'start': 343.0, 'lag': 0.4, 'provider': 'openai', 'text': 'Shifted across boundary',
                     'first': 345.1, 'last': 347.0, 'firstStamp': 65100, 'lastStamp': 67000},
                    {'cue': 10, 'start': 350.0, 'lag': 0.1, 'provider': 'openai', 'text': 'Playing reused cue 10',
                     'first': 350.0, 'last': 352.0, 'firstStamp': 70000, 'lastStamp': 72000},
                    {'cue': 11, 'start': 354.0, 'lag': None, 'text': 'Truly missed',
                     'first': 354.0, 'last': 356.0, 'firstStamp': 74000, 'lastStamp': 76000},
                ],
            },
        })
        _, row = self.rows(report.report(self.root))
        # Requests: 2 openai / 3 sent = 66.67%
        # Captions: 6 unique (2 opening + 1 landing + 1 boundary shifted/merged + 1 playing reused + 1 missed), 4 openai = 66.67%
        self.assertTrue(row.endswith('| 66.67% (2/3) | 66.67% (4/6) | - |'), row)

    def test_pure_microsoft_run_shows_zero_percent_and_old_artifacts_stay_unavailable(self):
        cases = [case('y1', 'https://www.youtube.com/watch?v=a', 1)]
        output = Output(self.root, cases, builds=('old', 'ms'))
        output.run(cases[0], build='old', phase_files={
            'opening': {'batches': [{'id': 1, 'wait': 0.1, 'result': 'ok', 'roundTrip': 0.5}], 'sentences': [{'lag': 0.0, 'text': 'Hi'}]},
            'landing': {'batches': [], 'sentences': []},
            'playing': {'batches': [{'id': 2, 'wait': 0.1, 'result': 'ok', 'roundTrip': 0.8}], 'sentences': []},
        })
        output.run(cases[0], build='ms', phase_files={
            'opening': {'batches': [{'id': 1, 'queued': 10, 'provider': 'microsoft', 'sent': True, 'result': 'ok', 'roundTrip': 0.4}],
                        'sentences': [{'cue': 1, 'lag': 0.0, 'provider': 'microsoft', 'text': 'Hi'}]},
            'landing': {'batches': [], 'sentences': []},
            'playing': {'batches': [{'id': 2, 'queued': 20, 'provider': 'microsoft', 'sent': True, 'result': 'ok', 'roundTrip': 0.6}],
                        'sentences': [{'cue': 2, 'lag': 0.0, 'provider': 'microsoft', 'text': 'Bye'}]},
        })
        text = report.report(self.root)
        _, old_row, ms_row = self.rows(text)
        self.assertTrue(old_row.endswith('| - | - | OpenAI 占比缺少 provider 字段 |'), old_row)
        self.assertTrue(ms_row.endswith('| 0.00% (0/2) | 0.00% (0/2) | - |'), ms_row)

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
        # empty build: valid run with 0 loading/ready, missing playing.json, and empty batches/sentences on x1.
        output.run(cases[0], build='empty', loading=0.0, phase_overrides={'playing': {'states': {'loading': 0.0, 'ready': 0.0}}},
                   phase_files={'opening': {'batches': [], 'sentences': []}, 'landing': {'batches': [], 'sentences': []}})
        output.run(cases[2], build='empty', trips=[],
                   phase_files={'opening': {'batches': [], 'sentences': []},
                                'landing': {'batches': [], 'sentences': []},
                                'playing': {'batches': [], 'sentences': []}})
        header, *rows = self.rows(report.report(self.root))
        self.assertTrue(header.endswith('| 备注 |'), header)
        by_key = {tuple(row.split(' | ')[0:2]): row for row in rows}
        self.assertEqual(
            by_key[('| YouTube', 'unrun')],
            '| YouTube | unrun | 0/2 | - | - | - | - | 0 | - | - | 未运行 |',
        )
        self.assertEqual(
            by_key[('| YouTube', 'ad')],
            '| YouTube | ad | 0/2 | - | - | - | - | 0 | - | - | 播放广告 |',
        )
        self.assertEqual(
            by_key[('| X', 'ad')],
            '| X | ad | 0/1 | - | - | - | - | 0 | - | - | 未运行 |',
        )
        self.assertEqual(
            by_key[('| YouTube', 'mixed')],
            '| YouTube | mixed | 0/2 | - | - | - | - | 0 | - | - | 无有效样本 |',
        )
        self.assertIn(
            '| - | - | 0 (部分缺失) | - | - | 部分用例未运行；播放 loading 无字幕状态；Provider p90 缺少 trace；OpenAI 占比缺少 trace |',
            by_key[('| YouTube', 'empty')],
        )
        self.assertIn(
            '| - | 0 | - | - | Provider p90 无成功样本；OpenAI 请求占比无已发请求；OpenAI 字幕占比无字幕记录 |',
            by_key[('| X', 'empty')],
        )


if __name__ == '__main__':
    unittest.main()
