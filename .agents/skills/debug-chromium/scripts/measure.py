#!/usr/bin/env python3
"""Run resumable playback measurements through live.py.

Start from a copy of .agents/skills/verify-chromium-performance/checks/playback-plan.json. Repeat
--build NAME=PATH to compare builds; the runner alternates their order per case. Each run reloads,
traces opening (since open), one seek landing (since seek) and continuous playing, then restores
the original build. verify.py rechecks one run.json offline. The results table is printed and saved as report.md
in the output folder; report.py OUTPUT recomputes it.
"""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import time
from urllib.parse import urlsplit

import live
import report
from holder import validate_step
from verify import PHASES, SCHEMA_VERSION, assess, number, trace_issues

HERE = Path(__file__).resolve().parent


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')
    temporary.replace(path)


def now():
    return datetime.now(timezone.utc).isoformat()


def load_plan(path):
    plan = json.loads(path.read_text())
    if not isinstance(plan, dict) or set(plan) - {'cases', 'durations', 'thresholds'}:
        raise ValueError('plan fields: cases, durations, optional thresholds')
    durations = plan.get('durations', dict(zip(PHASES, (45, 45, 180))))
    if set(durations) != set(PHASES) or any(not number(n) or not 1 <= n <= 600 for n in durations.values()):
        raise ValueError('opening/landing/playing durations must be 1-600 video seconds')
    cases = plan.get('cases')
    if not isinstance(cases, list) or not cases:
        raise ValueError('cases must be nonempty')
    names = set()
    for case in cases:
        if not isinstance(case, dict) or set(case) - {'name', 'url', 'rate', 'start', 'seek', 'media'}:
            raise ValueError('case fields: name, url, rate, seek; optional start, media')
        name = case.get('name', '')
        if not isinstance(name, str) or not re.fullmatch(r'[a-zA-Z0-9_-]+', name) or name in names:
            raise ValueError('case names must be unique/file-safe')
        names.add(name)
        if not isinstance(case.get('url'), str) or not case['url'].startswith(('http://', 'https://')):
            raise ValueError(f'{name}: url must be http or https')
        if not number(case.get('rate')) or not 0.25 <= case['rate'] <= 4:
            raise ValueError(f'{name}: rate must be 0.25-4')
        if max(durations.values()) / case['rate'] + 120 > 900:
            raise ValueError(f'{name}: trace exceeds 900 wall seconds')
        seeks = case.get('seek')
        if not isinstance(seeks, list) or not seeks or any(not number(n) or n < 0 for n in seeks):
            raise ValueError(f'{name}: seek needs candidate video positions')
        if 'start' in case and (not number(case['start']) or case['start'] < 0):
            raise ValueError(f'{name}: start needs a video position')
        media = case.get('media', {})
        if (not isinstance(media, dict) or set(media) - {'skip_ads', 'keep_playing', 'captions'}
                or validate_step({'action': 'media', **media}, name)):
            raise ValueError(f'{name}: media accepts boolean skip_ads/keep_playing and boolean or supported language captions')
        host = urlsplit(case['url']).hostname or ''
        if (host == 'youtu.be' or host == 'youtube.com' or host.endswith('.youtube.com')) and not isinstance(media.get('captions'), str):
            raise ValueError(f'{name}: YouTube measurements need an explicit media.captions language')
    thresholds = plan.get('thresholds', {})
    allowed = {'waitAfterOpening', 'waitAfterSeeking', 'loadingAfterSeeking', 'loadingWhilePlaying', 'providerP50', 'providerP90', 'invalidRate'}
    if not isinstance(thresholds, dict) or set(thresholds) - allowed or any(not number(n) or n < 0 for n in thresholds.values()):
        raise ValueError('thresholds need nonnegative metric maxima')
    return {**plan, 'durations': durations, 'thresholds': thresholds}


def tool_fingerprint():
    digest = hashlib.sha256()
    for path in sorted(HERE.glob('*.py')):
        digest.update(path.name.encode())
        digest.update(path.read_bytes())
    return digest.hexdigest()[:12]


def choose_seek(candidates, opening, duration, needed):
    stats = opening['stats']
    intervals = [(stats['from'], stats['to'])]
    requested = [event for _, event in opening.get('events', []) if event.get('e') == 'batch']
    intervals += [(batch['start'], batch['end']) for batch in requested + opening.get('batches', [])
                  if number(batch.get('start')) and number(batch.get('end'))]
    # Require the whole measured stretch to miss every range requested at opening.
    for target in candidates:
        if target + needed > duration:
            continue
        if all(target + needed < start - 10 or target > end + 10 for start, end in intervals):
            return target
    raise ValueError('no candidate avoids opening/prefetched captions; adjust seeks')


class CommandError(RuntimeError):
    pass


class Commands:
    def __init__(self, folder, session, browser):
        self.folder, self.session = folder, session
        self.browser = browser
        self.folder.mkdir(parents=True, exist_ok=True)
        self.index = len(list(folder.glob('*.stdout')))

    def call(self, *args, timeout=120, check=True):
        self.index += 1
        prefix = self.folder / f'{self.index:03d}-{args[0]}'
        started = time.monotonic()
        write_json(prefix.with_suffix('.json'), {'args': list(args), 'started': now()})
        with prefix.with_suffix('.stdout').open('w') as stdout, prefix.with_suffix('.stderr').open('w') as stderr:
            process = subprocess.Popen([sys.executable, str(HERE / 'live.py'), *map(str, args),
                                        '--session', self.session, *self.browser], stdout=stdout, stderr=stderr)
            try:
                process.wait(timeout=timeout)
            finally:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()
        output = prefix.with_suffix('.stdout').read_text()
        write_json(prefix.with_suffix('.json'), {'args': list(args), 'finished': now(),
                                               'seconds': time.monotonic() - started, 'exit': process.returncode})
        messages = [json.loads(line) for line in output.splitlines() if line.startswith('{')]
        if process.returncode and (check or not messages or 'result' not in messages[-1]):
            detail = prefix.with_suffix('.stderr').read_text()[-1500:]
            raise CommandError(f'{args[0]} failed; see {prefix}: {detail or output[-1500:]}')
        return messages[-1] if messages else output

    def step(self, tab, step, timeout=60, check=True):
        return self.call('do', tab, json.dumps(step), '--timeout', timeout, timeout=timeout + 40, check=check)['result']


@contextmanager
def output_lock(folder):
    folder.mkdir(parents=True, exist_ok=True)
    with (folder / '.lock').open('w') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('another runner owns this output')
        yield


def prepare(output, plan, builds, loaded, resume):
    definitions = [{'name': name, 'path': str(path), 'fingerprint': live.fingerprint(path)} for name, path in builds]
    identity = {'schemaVersion': SCHEMA_VERSION, 'toolFingerprint': tool_fingerprint(),
                'plan': plan, 'builds': definitions, 'loaded': str(loaded)}
    manifest = output / 'manifest.json'
    if manifest.exists():
        if not resume:
            raise ValueError('output exists; use --resume or new output')
        previous = json.loads(manifest.read_text())
        if previous['identity'] != identity:
            raise ValueError('plan/builds/loaded/tools changed; use new output')
        if live.fingerprint(output / 'original-build') != previous['originalFingerprint'] or any(
                live.fingerprint(output / 'builds' / build['name']) != build['fingerprint'] for build in definitions):
            raise ValueError('saved build changed; resume/restoration blocked')
        return previous
    if resume:
        raise ValueError('resume needs manifest.json')
    if any(output.iterdir()) and set(p.name for p in output.iterdir()) != {'.lock'}:
        raise ValueError('new output must be empty')
    name = live.extension_name(loaded)
    if not name or any(live.extension_name(path) != name for _, path in builds):
        raise ValueError('loaded/build manifest names must match')
    backup = output / 'original-build'
    shutil.copytree(loaded, backup)
    for build, path in builds:
        shutil.copytree(path, output / 'builds' / build)
    previous = {'identity': identity, 'created': now(), 'originalFingerprint': live.fingerprint(backup)}
    write_json(manifest, previous)
    write_json(output / 'summary.json', {'runs': []})
    return previous


def restore(commands, output, loaded, manifest):
    result = {'at': now(), 'fingerprint': manifest['originalFingerprint'], 'reloadVerified': False}
    try:
        state = live.load_state()
        if state:
            live.require_owner(state)
        managed = {build['fingerprint'] for build in manifest['identity']['builds']}
        managed.add(manifest['originalFingerprint'])
        if live.fingerprint(loaded) not in managed:
            raise ValueError('external loaded-file changes; recover from original-build')
        live.sync(output / 'original-build', loaded)
        commands.call('reload', '--path', str(loaded))
        result['reloadVerified'] = True
    except (CommandError, OSError, subprocess.TimeoutExpired, ValueError, live.SessionConflict) as error:
        result['error'] = str(error)
    result['filesRestored'] = live.fingerprint(loaded) == manifest['originalFingerprint']
    return result


def recover_runs(output):
    runs = []
    for path in sorted((output / 'runs').glob('*/*/*/run.json')):
        run = json.loads(path.read_text())
        runs.append({'case': run['case']['name'], 'build': run['build']['name'], 'attempt': int(path.parent.name),
                     'path': str(path.relative_to(output)), 'assessment': assess(run, run.get('thresholds'))})
    return runs


def collect(case, build, plan, folder, commands, loaded, source, focus):
    run = {'case': case, 'build': build, 'durations': plan['durations'], 'thresholds': plan['thresholds'],
           'started': now(), 'traces': {}, 'reloadVerified': False}
    path = folder / 'run.json'
    tab = None
    try:
        print(f"{case['name']} / {build['name']}: reload and open", flush=True)
        response = commands.call('reload', '--path', str(loaded), '--from', str(source))
        if f"build {build['fingerprint']}" not in response:
            raise CommandError('reload fingerprint mismatch')
        run['reloadVerified'] = True
        tab = commands.call('open', case['url'], '--trace', '--timeout', 90)['tab']
        if focus:
            commands.step(tab, {'action': 'focus'})
        media = {'action': 'media', 'rate': case['rate'], 'play': True, **case.get('media', {})}
        if 'start' in case:
            media['time'] = case['start']
        run['openingMedia'] = commands.step(tab, media, timeout=120)
        write_json(path, run)
        for phase in PHASES:
            if phase == 'landing':
                duration = commands.step(tab, {'action': 'evaluate', 'expression':
                    "(() => { const v = document.querySelector('video'); return v && Number.isFinite(v.duration) && v.duration; })()"})['value']
                opening = json.loads((folder / 'opening.json').read_text())
                target = choose_seek(case['seek'], opening, duration,
                                     plan['durations']['landing'] + plan['durations']['playing'])
                run['seekTarget'] = target
                run['seek'] = commands.step(tab, {'action': 'media', 'time': target, 'play': True}, timeout=120)
                if run['seek']['seeks'] != 1:
                    raise ValueError('landing used more than one seek')
            if focus:
                commands.step(tab, {'action': 'focus'})
            print(f"{case['name']} / {build['name']}: {phase}", flush=True)
            step = {'action': 'trace', 'seconds': plan['durations'][phase], 'save': str(folder / f'{phase}.json')}
            if phase != 'playing':
                step['since'] = 'open' if phase == 'opening' else 'seek'
            run['traces'][phase] = commands.step(tab, step, timeout=plan['durations'][phase] / case['rate'] + 120, check=False)
            write_json(path, run)
            issues = trace_issues(run['traces'][phase], step['seconds'], case['rate'], step.get('since'),
                                  run.get('seekTarget') if phase == 'landing' else
                                  case.get('start') if phase == 'opening' else None)
            if issues:
                raise ValueError(f"{phase}: {'; '.join(issues)}")
    except (CommandError, ValueError, OSError, subprocess.TimeoutExpired, KeyboardInterrupt) as error:
        run['error'] = str(error) or type(error).__name__
        if isinstance(error, KeyboardInterrupt):
            raise
    finally:
        if tab:
            try:
                commands.call('close', tab, timeout=40)
            except (CommandError, OSError, subprocess.TimeoutExpired) as error:
                run['cleanupError'] = str(error)
        run['finished'] = now()
        run['assessment'] = assess(run, plan['thresholds'])
        write_json(path, run)
    return run


def execute(args):
    plan = load_plan(args.plan)
    builds = []
    for value in args.build:
        name, separator, path = value.partition('=')
        if not separator or not re.fullmatch(r'[a-zA-Z0-9_-]+', name) or name in [b[0] for b in builds]:
            raise ValueError('--build must be a unique NAME=PATH')
        builds.append((name, Path(path).resolve()))
    loaded, output = args.loaded.resolve(), args.output.resolve()
    if any(output == path or output in path.parents or path in output.parents
           for path in [loaded] + [path for _, path in builds]):
        raise ValueError('output must not overlap loaded/build folders')
    state = live.load_state()
    if not state:
        raise ValueError('start a holder with live.py first')
    os.environ['DEBUG_CHROMIUM_SESSION'] = args.session
    live.require_owner(state)
    if not live.alive(state):
        raise ValueError('holder disconnected; reconnect with live.py/this session, then resume')
    status = next(live.request('Session.status'))
    if status.get('active'):
        raise ValueError('holder busy; resume after its command ends')
    with output_lock(output):
        manifest = prepare(output, plan, builds, loaded, args.resume)
        summary_path = output / 'summary.json'
        summary = json.loads(summary_path.read_text())
        summary['runs'] = recover_runs(output)
        browser = ['--launch-session', str(Path(args.launch_session).resolve())] if args.launch_session else [
            '--existing-browser', str(Path(args.existing_browser).resolve())]
        cleanup = Commands(output / 'cleanup', args.session, browser)
        if args.focus:
            print('Focus: Chrome activates before traces.', flush=True)
        reported = False
        try:
            for index, case in enumerate(plan['cases']):
                ordered = manifest['identity']['builds'][::1 if index % 2 == 0 else -1]
                for build in ordered:
                    previous = [r for r in summary['runs'] if r['case'] == case['name'] and r['build'] == build['name']]
                    if any(r['assessment']['dataValid'] for r in previous):
                        print(f"{case['name']} / {build['name']}: kept completed run", flush=True)
                        continue
                    attempts = output / 'runs' / case['name'] / build['name']
                    last = max((int(path.name) for path in attempts.glob('*') if path.name.isdigit()), default=0)
                    for attempt in range(last + 1, last + args.attempts + 1):
                        folder = output / 'runs' / case['name'] / build['name'] / str(attempt)
                        commands = Commands(folder / 'commands', args.session, browser)
                        try:
                            run = collect(case, build, plan, folder, commands, loaded,
                                          output / 'builds' / build['name'], args.focus)
                        finally:
                            if (folder / 'run.json').exists():
                                run = json.loads((folder / 'run.json').read_text())
                                summary['runs'].append({'case': case['name'], 'build': build['name'], 'attempt': attempt,
                                                       'path': str(folder.relative_to(output) / 'run.json'),
                                                       'assessment': run['assessment']})
                                write_json(summary_path, summary)
                        print(json.dumps({'case': case['name'], 'build': build['name'], 'error': run.get('error'),
                                          **run['assessment']}, ensure_ascii=False), flush=True)
                        if run['assessment']['dataValid']:
                            break
                        state = live.load_state()
                        if not state or not live.alive(state):
                            raise CommandError('holder disconnected; reconnect/resume this output')
                    else:
                        raise CommandError('invalid run; inspect evidence before resume')
        finally:
            summary['restoration'] = restore(cleanup, output, loaded, manifest)
            write_json(summary_path, summary)
            try:
                print(f"{report.write(output)}\nSaved to {output / 'report.md'}", flush=True)
                reported = True
            except Exception as error:
                print(f'report.md not written: {error}', file=sys.stderr, flush=True)
        restored = summary['restoration']['reloadVerified'] and summary['restoration']['filesRestored']
        return 0 if restored and reported else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('plan', type=Path)
    parser.add_argument('--build', action='append', required=True, metavar='NAME=PATH')
    parser.add_argument('--loaded', type=Path, required=True, help='loaded extension folder')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--session', required=True, help='this task\'s live.py session')
    browser = parser.add_mutually_exclusive_group(required=True)
    browser.add_argument('--launch-session', help='setup-headless-chromium session.json')
    browser.add_argument('--existing-browser', metavar='PORT_FILE', help='explicit existing browser endpoint')
    parser.add_argument('--resume', action='store_true')
    parser.add_argument('--focus', action='store_true', help='activate Chrome before traces')
    parser.add_argument('--attempts', type=int, choices=(1, 2, 3), default=1, help='attempts per unfinished case')
    args = parser.parse_args()
    if args.focus and args.launch_session:
        parser.error('--focus requires --existing-browser')
    def interrupt(_number, _frame):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, interrupt)
    try:
        args.command = 'run'
        live.configure_browser(args)
        return execute(args)
    except (ValueError, OSError, CommandError, live.SessionConflict) as error:
        print(str(error), file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print('Interrupted; completed runs saved. Reconnect if needed; --resume.', file=sys.stderr)
        return 130


if __name__ == '__main__':
    raise SystemExit(main())
