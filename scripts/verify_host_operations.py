#!/usr/bin/env python3
"""Verify host diagnostics without systemd or Docker, optionally run the actual gateway drill."""
import argparse
from contextlib import nullcontext
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

DEPLOY = Path(__file__).resolve().parents[1] / 'deploy'
HEALTH = runpy.run_path(str(DEPLOY / 'host-health.py'))
DRILL = runpy.run_path(str(DEPLOY / 'restore-drill.py'))


class HostDiagnostics(unittest.TestCase):
    def test_files_match_release_and_changed_component_is_named(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in HEALTH['COMPONENTS']:
                shutil.copyfile(DEPLOY / name, root / name)
                (root / name).chmod(0o600)
            self.assertEqual(set(dict(HEALTH['components'](root)).values()), {'ok'})
            (root / 'backup-retention.py').write_text('# synthetic old revision')
            self.assertEqual(dict(HEALTH['components'](root))['backup-retention.py'], 'missing_or_changed')

    def test_image_pin_matches_running_image_and_expected_artifact(self):
        image = 'sha256:' + '1' * 64
        different = 'sha256:' + '2' * 64
        inst = SimpleNamespace(pin=image, container=lambda: 'synthetic',
                               verify_container=lambda *_: ('running', 'start'), unchanged=lambda: None)
        for actual, expected, result in ((image, image, 'ok'), (different, image, 'image_mismatch'),
                                         (image, different, 'image_mismatch')):
            with self.subTest(result=result), patch.dict(os.environ, {'DOCKER_HOST': 'unix:///test'}, clear=True), patch.dict(
                HEALTH['ctl'], dict(call=lambda *args: args[-1] if args[1] == 'image' else actual,
                                    installation=lambda _: nullcontext(inst))):
                self.assertEqual(HEALTH['image'](Path('/synthetic'), expected), result)

    def test_only_service_queries_request_process_exit_properties(self):
        with patch.dict(HEALTH['ctl'], {'call': lambda *args, **kw: '\n'.join(
                arg[11:] + '=value' for arg in args if arg.startswith('--property='))}):
            for name in HEALTH['UNITS']:
                with self.subTest(unit=name):
                    properties = HEALTH['unit'](name)
                    self.assertIn('ActiveState', properties)
                    for field in ('ExecMainCode', 'ExecMainStatus', 'ExecMainExitTimestamp'):
                        self.assertEqual(field in properties, name.endswith('.service'))

    def test_rotation_distinguishes_failures_disabled_first_run_and_unit_drift(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            units = {}
            for name in HEALTH['UNITS']:
                unit_file = root / name
                unit_file.write_bytes((DEPLOY / name).read_bytes().replace(b'@INSTALL_DIR@', os.fsencode(root)))
                units[name] = dict(LoadState='loaded', ActiveState='active', UnitFileState='enabled',
                                   SubState='waiting', DropInPaths='', NeedDaemonReload='no', FragmentPath=str(unit_file))
            service = units[HEALTH['UNITS'][-1]]
            service.update(ActiveState='inactive', Result='success', ExecMainCode='1', ExecMainStatus='0')
            with patch.dict(HEALTH['rotation'].__globals__, {'unit': units.__getitem__}):
                self.assertEqual(HEALTH['rotation'](root)['state'], 'awaiting_first_run')
                service.update(ExecMainExitTimestamp='synthetic timestamp')
                self.assertEqual(HEALTH['rotation'](root), {'state': 'ok', 'lastExit': 'synthetic timestamp'})
                service.update(Result='timeout', ActiveState='failed')
                self.assertEqual(HEALTH['rotation'](root)['state'], 'last_run_failed')
                service.update(DropInPaths='/synthetic-override')
                self.assertEqual(HEALTH['rotation'](root)['state'], 'unit_missing_or_changed')
                for name in HEALTH['UNITS'][:2]:
                    units[name].update(ActiveState='inactive', UnitFileState='disabled')
                self.assertEqual(HEALTH['rotation'](root)['state'], 'disabled')


class DrillDiagnostics(unittest.TestCase):
    def test_cleanup_and_latest_result_after_success_and_failure(self):
        for fail in (False, True):
            with self.subTest(fail=fail), tempfile.TemporaryDirectory() as directory:
                state = Path(directory)
                workspaces = []

                def synthetic(_binary, root, report):
                    self.assertNotEqual(root, state)
                    workspaces.append(root)
                    (root / 'disposable').write_text('synthetic')
                    if fail:
                        report['stage'] = 'wrong_key'
                        raise DRILL['DrillFailure']()

                fd = os.open(state, os.O_RDONLY)
                try:
                    self.assertEqual(DRILL['status'](state, fd)['state'], 'never_run')
                    with patch.dict(DRILL['run'].__globals__, {'recover': synthetic}):
                        report = DRILL['run'](Path('/unused'), state, fd)
                    self.assertEqual(report['state'], 'failed' if fail else 'ok')
                    self.assertEqual(report['stage'], 'wrong_key' if fail else 'cleanup')
                    self.assertNotIn(str(workspaces[0]), json.dumps(report))
                    self.assertFalse(workspaces[0].exists())
                    os.close(fd)
                    fd = os.open(state, os.O_RDONLY)
                    self.assertEqual(DRILL['status'](state, fd), report)
                    DRILL['save'](state, fd, dict(format=1, state='running', stage='initialize', startedUnixSeconds=1))
                    self.assertEqual(DRILL['status'](state, fd)['state'], 'interrupted')
                finally:
                    os.close(fd)

    def test_refusal_does_not_accept_a_binary_killed_by_a_signal(self):
        with patch('subprocess.run', return_value=SimpleNamespace(returncode=-9)):
            with self.assertRaises(DRILL['DrillFailure']):
                DRILL['cli']('/unused', Path('/tmp/unused'), '--verify-backup', expect_refusal=True)


def actual_drill(binary):
    # The release shard starts as root. Drop privileges in this verifier
    # before creating the private state directory, as required by the drill.
    if os.geteuid() == 0:
        os.setgroups([])
        os.setgid(10001)
        os.setuid(10001)
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        command = [sys.executable, str(DEPLOY / 'restore-drill.py'), '--state-dir', str(root)]
        run = subprocess.run(command + ['run', '--binary', str(binary)], capture_output=True, timeout=900)
        report = json.loads(run.stdout)
        if run.returncode != 0 or report['state'] != 'ok':
            raise SystemExit('Real recovery drill failed: ' + json.dumps(report, sort_keys=True))
        path = root / 'latest.json'
        before = (path.stat().st_mtime_ns, hashlib.sha256(path.read_bytes()).digest())
        observed = subprocess.check_output(command + ['status'], timeout=15)
        assert json.loads(observed) == report
        assert before == (path.stat().st_mtime_ns, hashlib.sha256(path.read_bytes()).digest())
        print('PASS: real gateway recovery drill and read-only latest result')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--binary', type=Path)
    args, remaining = parser.parse_known_args()
    results = unittest.main(argv=[sys.argv[0], *remaining], exit=False).result
    if not results.wasSuccessful():
        sys.exit(1)
    if args.binary is not None:
        actual_drill(args.binary)
