#!/usr/bin/env python3
"""Drive the private installer with a synthetic Docker boundary, without a daemon."""
from contextlib import redirect_stdout
import importlib.util
import io
import hashlib
import sqlite3
import runpy
import subprocess
import sys
import fcntl
import json
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

DEPLOY = Path(__file__).resolve().parents[1] / 'deploy'
spec = importlib.util.spec_from_file_location('upgrade', DEPLOY / 'codexone-ctl.py')
ctl = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ctl)
OLD = 'ghcr.io/ximatai/codexone@sha256:' + 'a' * 64
NEW = 'ghcr.io/ximatai/codexone@sha256:' + 'b' * 64
ID = 'a' * 24
CID = 'f' * 64
PROJECT = 'codexone-' + ID
VOLUMES = {'data': 'codexone-data-' + ID, 'backups': 'codexone-backups-' + ID}
ARGS = SimpleNamespace(action='upgrade', image=NEW, timeout=3, traffic_stopped=False)


class Docker:
    def __init__(self, root):
        self.root = root
        self.active = OLD
        self.state = 'running'
        self.status = dict(adminPaused=False, hostPaused=False, pending=0)
        self.legacy = False
        self.fail = None
        self.steps = []
        self.schema = 19
        self.restart = False
        self.handoff = False
        self.save_handoff = True
        self.failed_handoff_image = None
        self.handoff_images = []
        self.handoff_on_start = []

    def manifests(self, pin):
        return json.dumps(dict(version='1.26.64' if pin == OLD else '1.26.65-rc.1',
                               schemaVersion=19 if pin == OLD else self.schema,
                               modelGroups=pin == NEW, revision=pin[-40:]))

    def __call__(self, *argv, **options):
        assert isinstance(options.get('timeout', 30), int)
        env = dict(line.split('=', 1) for line in (self.root / '.env').read_text().splitlines())
        pin = env['CODEXONE_IMAGE']
        if argv[0] != 'docker':
            assert Path(argv[1]) == self.root / 'compose-install.py'
            args = argv[2:]
            if args[0] == 'config':
                return json.dumps(dict(name=PROJECT,
                    volumes={k: dict(name=v) for k, v in VOLUMES.items()},
                    services={'gateway': dict(image=pin, user='12001:12002', pull_policy='missing' if self.fail == 'auto-pull' else 'never',
                        environment={'CODEXONE_LOCAL_CONTROL': '/tmp/codexone-control'},
                        volumes=[dict(source='data', type='volume', target='/var/lib/codexone'),
                                 dict(source='backups', type='volume', target='/var/backups/codexone')])}))
            if args[0] == 'ps':
                return CID
            if args[0] == 'run':
                assert args[1:4] == ('-T', '--no-deps', 'gateway')
                operation = args[4]
                self.steps.append(operation)
                assert self.state == 'exited'
                if operation in ('--backup', '--verify-backup'):
                    assert args[5].startswith('/var/backups/codexone/upgrade-')
                if self.fail == 'interrupted' and operation == '--check-config' and pin == NEW:
                    raise ctl.Refused('synthetic timeout')
                if self.fail == operation and (operation != '--check-config' or pin == NEW):
                    raise ctl.Failed('synthetic')
                return ''
            if args[0] == 'up':
                assert self.state == 'exited' and args[-1] == 'gateway'
                self.steps.append('new' if pin == NEW else 'old')
                self.handoff_on_start.append(self.handoff)
                self.handoff = False
                self.state = 'running'
                self.active = pin
                self.status['hostPaused'] = False
                return ''
            raise AssertionError(args)
        if argv[1] == 'pull':
            self.steps.append('pull')
            return ''
        if argv[1] == 'image':
            return 'linux/amd64'
        if argv[1] == 'run' and 'turn_state_handoff' in argv[-1]:
            assert self.state == 'exited'
            assert argv[argv.index('--user') + 1] == '12001:12002'
            tool_image = argv[argv.index('--entrypoint=/usr/bin/sqlite3') + 1]
            self.handoff_images.append(tool_image)
            if tool_image == self.failed_handoff_image:
                raise ctl.Failed('synthetic broken SQLite helper')
            mount = argv[argv.index('--mount') + 1]
            if '-readonly' in argv:
                assert mount.endswith(',readonly')
                return str(int(self.handoff))
            assert not mount.endswith(',readonly')
            assert argv[-1] == 'DROP TABLE IF EXISTS turn_state_handoff;'
            self.steps.append('clear-turn-state-handoff')
            self.handoff = False
            return ''
        if '-readonly' in argv:
            assert 'accountForModel' in argv[-1] and 'model_directory_routes' in argv[-1]
            if argv[1] == 'run':
                assert argv[argv.index('--user') + 1] == '12001:12002'
            grouped = self.fail == 'groups' or (self.fail == 'late-groups' and argv[1] == 'run')
            doc = dict(active=[], retired=[dict(id='retired')],
                       accountForModel={'retired': ['a', 'b'] if grouped else 'a'})
            db = sqlite3.connect(':memory:')
            try:
                db.executescript('CREATE TABLE model_directory(document TEXT);'
                                 'CREATE TABLE model_directory_routes(account TEXT);')
                db.execute('INSERT INTO model_directory VALUES (?)', (json.dumps(doc),))
                return str(db.execute(argv[-1]).fetchone()[0])
            finally:
                db.close()
        if argv[1] == 'run':
            assert '--network=none' in argv and '--read-only' in argv
            return self.manifests(argv[-2]) if argv[-1] == '/opt/release.json' else '19'
        if argv[1] == 'inspect':
            assert argv[-1] == CID
            if argv[-2] == '{{.State.Status}} {{.State.ExitCode}}':
                return self.state + ' 0'
            if argv[-2] == '{{.Config.Image}}':
                return self.active
            changed = (self.restart and self.status['hostPaused'] or
                       self.fail == 'restart-during-pull' and 'pull' in self.steps or
                       self.fail == 'restart-during-ready' and 'new-health' in self.steps)
            stamp = 'changed' if changed else 'same'
            return (f'{self.active} {self.state} {stamp} /var/lib/codexone={VOLUMES["data"]} '
                    f'/var/backups/codexone={VOLUMES["backups"]}')
        if argv[1] == 'exec':
            assert argv[2] == CID
            if argv[3] == 'cat':
                return self.manifests(self.active)
            if argv[3] == 'curl':
                if self.active == NEW and self.fail == 'restart-during-ready':
                    self.steps.append('new-health')
                if self.active == NEW and self.fail == 'ready' and argv[-1].endswith('/ready'):
                    raise ctl.Failed('synthetic')
                return '{}'
            operation = argv[-1]
            if operation == '--help':
                return '' if self.legacy else '--drain-status'
            self.steps.append(operation)
            if operation == '--drain':
                self.status['hostPaused'] = True
            elif operation == '--resume':
                self.status['hostPaused'] = False
            elif operation == '--drain-status' and self.status['hostPaused'] and self.status['pending']:
                self.status['pending'] -= 1
            return json.dumps(self.status)
        if argv[1] == 'stop':
            # Docker CLI 26 and 29 share -t but disagree on the long option.
            assert argv[2:] == ('-t', '-1', CID)
            assert self.legacy or (self.status['hostPaused'] and not self.status['pending'])
            self.steps.append('stop')
            if self.fail == 'stop':
                raise ctl.Failed('stop was not acknowledged')
            self.state = 'exited'
            self.handoff = self.save_handoff
            return ''
        raise AssertionError(argv)


class Flow(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.root = Path(d.name)
        self.raw = (f'COMPOSE_PROJECT_NAME={PROJECT}\r\nCODEXONE_IMAGE={OLD}\r\n'
                    'CODEXONE_BUSINESS_DAY_OFFSET=UTC+8\r\nCODEXONE_TEST=synthetic-private\r\n').encode()
        for name in ('.env', 'compose-install.py', 'compose.yaml'):
            path = self.root / name
            path.write_bytes(self.raw if name == '.env' else b'fixture')
            path.chmod(0o600)
        self.docker = Docker(self.root)
        self.out = io.StringIO()

    def apply(self, **kwargs):
        args = SimpleNamespace(**{**vars(ARGS), **kwargs})
        with patch.object(ctl, 'call', self.docker), patch.object(ctl.time, 'sleep'), \
             patch.object(ctl.time, 'monotonic', side_effect=range(100)), \
             redirect_stdout(self.out), ctl.installation(self.root) as setup:
            setup.execute(args)

    def test_rollback_checks_groups_before_and_after_stop(self):
        self.apply()
        self.docker.steps.clear()
        self.docker.fail = 'groups'
        with self.assertRaisesRegex(ctl.Refused, '多账号'):
            self.apply(action='rollback', image=None)
        self.assertEqual(self.docker.steps, [])
        self.docker.fail = 'late-groups'
        with self.assertRaisesRegex(ctl.Refused, '原镜像已重新就绪'):
            self.apply(action='rollback', image=None)
        self.assertEqual(self.docker.active, NEW)

    def test_upgrade_and_rollback_reuse_the_database_and_preserve_the_manifest(self):
        self.docker.status['pending'] = 2
        self.apply()
        self.assertEqual(self.docker.steps, ['pull', '--drain-status', '--drain', '--drain-status',
                                             '--drain-status', 'stop', '--backup', '--verify-backup',
                                             '--check-config', 'new'])
        self.assertEqual((self.root / '.env').read_bytes(), self.raw.replace(OLD.encode(), NEW.encode()))
        self.assertEqual((self.root / '.env').stat().st_mode & 0o777, 0o600)
        self.apply(action='rollback', image=None)
        self.assertEqual(self.docker.active, OLD)
        self.assertEqual((self.root / '.env').read_bytes(), self.raw)
        self.assertEqual(self.docker.steps.count('--verify-backup'), 2)
        self.assertEqual(self.docker.steps.count('clear-turn-state-handoff'), 1)
        self.assertLess(max(i for i, step in enumerate(self.docker.steps) if step == '--verify-backup'),
                        self.docker.steps.index('clear-turn-state-handoff'))
        self.assertLess(self.docker.steps.index('clear-turn-state-handoff'), self.docker.steps.index('old'))
        self.assertNotIn('synthetic-private', self.out.getvalue() + (self.root / ctl.LAST).read_text())
        self.assertFalse((self.root / ctl.PENDING).exists())

    def test_no_switch_on_failed_backup_and_safe_recovery_on_failed_start(self):
        for operation in ('--backup', '--verify-backup', '--check-config', 'ready'):
            with self.subTest(operation=operation):
                self.docker = Docker(self.root)
                self.docker.fail = operation
                with self.assertRaisesRegex(ctl.Refused, '就绪'):
                    self.apply()
                self.assertEqual(self.docker.steps[-1], 'old')
                self.assertEqual(self.docker.steps.count('new'), int(operation == 'ready'))
                self.assertEqual(self.docker.steps.count('stop'), 1 + int(operation == 'ready'))
                self.assertEqual(self.docker.steps.count('clear-turn-state-handoff'),
                                 int(operation in ('--check-config', 'ready')))
                self.assertEqual((self.root / '.env').read_bytes(), self.raw)
                self.assertFalse((self.root / ctl.PENDING).exists())

    def test_automatic_recovery_uses_verified_image_and_skips_absent_handoff(self):
        for present in (False, True):
            with self.subTest(handoff_present=present):
                self.docker = Docker(self.root)
                self.docker.save_handoff = present
                self.docker.fail = '--check-config'
                self.docker.failed_handoff_image = NEW
                with self.assertRaisesRegex(ctl.Refused, '已切回原镜像并确认就绪'):
                    self.apply()
                self.assertEqual(self.docker.active, OLD)
                self.assertEqual(self.docker.state, 'running')
                self.assertEqual(self.docker.handoff_images, [OLD] * (1 + int(present)))
                self.assertEqual(self.docker.steps.count('clear-turn-state-handoff'), int(present))
                self.assertFalse((self.root / ctl.PENDING).exists())

    def test_failed_rollback_backup_preserves_handoff_for_current_image(self):
        self.apply()
        self.docker.steps.clear()
        self.docker.fail = '--verify-backup'
        with self.assertRaisesRegex(ctl.Refused, '原镜像已重新就绪'):
            self.apply(action='rollback', image=None)
        self.assertEqual(self.docker.active, NEW)
        self.assertEqual(self.docker.state, 'running')
        self.assertEqual(self.docker.handoff_images, [])
        self.assertTrue(self.docker.handoff_on_start[-1])

    def test_automatic_pulls_refused_before_touching_the_running_gateway(self):
        self.docker.fail = 'auto-pull'
        with self.assertRaisesRegex(ctl.Refused, 'Compose'):
            self.apply()
        self.assertEqual(self.docker.steps, [])
        self.assertEqual((self.root / '.env').read_bytes(), self.raw)

    def test_unconfirmed_stop_never_retries_or_proceeds_to_backup(self):
        self.docker.fail = 'stop'
        with self.assertRaisesRegex(ctl.Refused, 'docker stop'):
            self.apply()
        self.assertEqual(self.docker.steps, ['pull', '--drain-status', '--drain', 'stop'])
        self.assertTrue(self.docker.status['hostPaused'])
        self.assertEqual((self.root / '.env').read_bytes(), self.raw)
        self.assertFalse((self.root / ctl.PENDING).exists())
        self.assertFalse((self.root / ctl.LAST).exists())

    def test_do_not_stop_a_busy_paused_or_replaced_instance(self):
        for condition in ('pending', 'hostPaused', 'adminPaused', 'restart'):
            with self.subTest(condition=condition):
                self.docker = Docker(self.root)
                if condition == 'restart':
                    self.docker.restart = True
                else:
                    self.docker.status[condition] = 10 if condition == 'pending' else True
                with self.assertRaises(ctl.Refused):
                    self.apply()
                self.assertNotIn('stop', self.docker.steps)
                self.assertEqual('--resume' in self.docker.steps, condition == 'pending')

    def test_restart_while_pulling_target_invalidates_the_preflight(self):
        self.docker.fail = 'restart-during-pull'
        with self.assertRaises(ctl.Refused):
            self.apply()
        self.assertEqual(self.docker.steps, ['pull'])
        self.docker.steps.clear()
        with self.assertRaises(ctl.Refused):
            self.apply(action='check')
        self.assertEqual((self.root / '.env').read_bytes(), self.raw)

    def test_interrupted_check_keeps_pending_switch(self):
        self.assert_unconfirmed_switch('interrupted')

    def test_restart_between_health_checks_cannot_confirm_upgrade(self):
        self.assert_unconfirmed_switch('restart-during-ready')

    def assert_unconfirmed_switch(self, failure):
        previous = self.root / ctl.LAST
        previous.write_bytes(b'previous')
        self.docker.fail = failure
        with self.assertRaises(ctl.Refused):
            self.apply()
        pending = json.loads((self.root / ctl.PENDING).read_bytes())
        self.assertEqual((pending['previous'], pending['current']), (OLD, NEW))
        self.assertEqual(previous.read_bytes(), b'previous')
        self.assertNotIn('old', self.docker.steps)
        before = list(self.docker.steps)
        with self.assertRaisesRegex(ctl.Refused, '未完成'):
            self.apply()
        self.assertEqual(self.docker.steps, before)

    def test_old_release_needs_isolated_traffic(self):
        self.docker.legacy = True
        with self.assertRaisesRegex(ctl.Refused, 'traffic-stopped'):
            self.apply()
        self.assertNotIn('stop', self.docker.steps)
        self.apply(traffic_stopped=True)
        self.assertEqual(self.docker.active, NEW)

    def test_fail_closed_before_stopping(self):
        with self.assertRaises(ctl.Refused):
            self.apply(image='ghcr.io/ximatai/codexone:latest')
        self.docker.schema = 20
        with self.assertRaises(ctl.Refused):
            self.apply()
        self.assertNotIn('stop', self.docker.steps)
        self.docker.schema = 19
        with patch.object(ctl, 'call', self.docker):
            with ctl.installation(self.root), self.assertRaises(ctl.Refused):
                self.apply()
        (self.root / '.env').write_bytes(self.raw + b'CODEXONE_IMAGE=latest\n')
        with self.assertRaises(ctl.Refused):
            self.apply()

    def test_check_and_verified_backup(self):
        self.apply(action='check', image=None)
        self.assertEqual(self.docker.steps, [])
        self.apply(action='backup', image=None)
        self.assertEqual(self.docker.steps[-4:], ['--backup', '--verify-backup', '--check-config', 'old'])
        self.assertFalse((self.root / ctl.LAST).exists())


retention = runpy.run_path(str(DEPLOY / 'backup-retention.py'))


class Retention(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.volume = self.root / 'backups'
        self.volume.mkdir(mode=0o700)
        self.inst = SimpleNamespace(root=self.root, project=PROJECT, pin=OLD, owner=self.root.stat(),
                                    unchanged=lambda: None, save=self.save)
        self.bundles = [self.bundle('upgrade-20261201T000000Z-{:010x}'.format(i), i)
                        for i in range(1, 7)]
        self.last(4)
        self.manage('register', *(b.digest for b in self.bundles[:5]))

    def save(self, name, data):
        file = self.root / name
        file.write_bytes(data)
        file.chmod(0o600)

    def last(self, index):
        self.save(ctl.LAST, json.dumps(dict(project=PROJECT, current=OLD, previous=NEW,
            backup=retention['VOLUME'] + '/' + self.bundles[index].path.name)).encode())

    def bundle(self, name, at):
        folder = self.volume / name
        folder.mkdir(mode=0o700)
        data = ('synthetic-%d' % at).encode()
        manifest = json.dumps(dict(format=1, createdUnixSeconds=at, databaseBytes=len(data),
                                   databaseSHA256=hashlib.sha256(data).hexdigest())).encode()
        for filename, raw in [('manifest.json', manifest), ('snapshot.sqlite', data),
                              ('snapshot.sqlite.lock', b'')]:
            self.save(folder / filename, raw)
        return retention['read_bundle'](folder)

    def manage(self, op, *ids):
        with redirect_stdout(io.StringIO()):
            retention['manage'](self.inst, self.volume, op, list(ids))

    def test_inventory_excludes_only_gateway_online_names(self):
        uid = 'B4D1FBBD-F65C-4980-A8E5-CE8C5BF52883'
        online = [self.bundle('online-100-' + uid, 7),
                  self.bundle('online-101-' + uid.lower(), 8),
                  self.bundle('online-102-' + uid + '.partial', 9)]
        manual = self.bundle('online-103-' + 'a' * 36, 10)
        items = retention['inventory'](self.volume)
        self.assertEqual(set(items), {b.digest for b in self.bundles + [manual]})
        with self.assertRaises(retention['ctl']['Refused']):
            self.manage('delete', online[0].digest)
        self.manage('prune')
        self.assertTrue(all(b.path.exists() for b in online + [manual]))

    def test_prune_preserves_unregistered_even_with_upgrade_prefix(self):
        self.manage('prune')
        self.manage('prune')
        self.assertEqual([b.path.exists() for b in self.bundles], [False, False, True, True, True, True])
        self.last(5)
        self.manage('prune')
        self.assertFalse(self.bundles[2].path.exists())

    def test_rollback_is_additionally_protected_and_manual_lock_blocks_deletion(self):
        self.last(0)
        self.manage('prune')
        self.assertTrue(self.bundles[0].path.exists())
        manual = self.bundles[5]
        self.manage('lock', manual.digest)
        for op, key in [('delete', manual.digest), ('register', manual.digest),
                        ('delete', self.bundles[0].digest)]:
            with self.assertRaises(retention['ctl']['Refused']):
                self.manage(op, key)
        self.manage('unlock', manual.digest)
        self.manage('delete', manual.digest)
        self.assertFalse(manual.path.exists())

    def test_delete_requires_full_repeated_confirmation(self):
        result = subprocess.run([sys.executable, str(DEPLOY / 'backup-retention.py'), 'delete',
                                 self.bundles[5].digest], stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE)
        self.assertEqual(result.returncode, 2)
        self.assertIn(b'--confirm-delete', result.stderr)
        self.assertTrue(self.bundles[5].path.exists())

    def test_bad_evidence_stops_entire_batch(self):
        self.save(ctl.PENDING, b'{}')
        with self.assertRaises(retention['ctl']['Refused']):
            self.manage('prune')
        (self.root / ctl.PENDING).unlink()
        with (self.bundles[1].path / 'snapshot.sqlite.lock').open('rb') as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError):
                self.manage('prune')
        db = self.bundles[3].path / 'snapshot.sqlite'
        db.write_bytes(b'x' * db.stat().st_size)
        with self.assertRaises(retention['ctl']['Refused']):
            self.manage('prune')
        db.unlink()
        db.symlink_to(self.bundles[0].path / 'snapshot.sqlite')
        with self.assertRaises(retention['ctl']['Refused']):
            self.manage('prune')
        self.assertTrue(all(b.path.exists() for b in self.bundles))


if __name__ == '__main__':
    unittest.main()
