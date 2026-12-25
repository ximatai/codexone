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
BACKUP_CID = 'd' * 64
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
        self.version = '1.26.65-rc.1'
        self.restart = False
        self.handoff = False
        self.save_handoff = True
        self.failed_handoff_image = None
        self.handoff_images = []
        self.handoff_on_start = []
        self.idle_reads = 0
        self.lease_owner = None
        self.backup_running = False
        self.backup_payload = None

    def manifests(self, pin):
        return json.dumps(dict(version='1.26.64' if pin == OLD else self.version,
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
                assert args[1:3] == ('-T', '--no-deps')
                service = args.index('gateway', 3)
                payload = args[service + 1:]
                operation = payload[-2] if payload[0] == '-c' else payload[0]
                self.steps.append(operation)
                assert self.state == 'exited'
                if operation in ('--backup', '--verify-backup'):
                    assert payload[-1].startswith('/var/backups/codexone/upgrade-')
                if operation == '--verify-backup' and self.fail in ('backup-timeout', 'unknown-backup'):
                    assert args[3] == '--name'
                    self.backup_running = self.fail == 'backup-timeout'
                    self.backup_payload = payload
                    raise ctl.TimedOut('synthetic timeout')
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
                self.state = 'restarting' if pin == NEW and self.fail == 'crash-loop' else 'running'
                self.active = pin
                self.lease_owner = None
                self.status['hostPaused'] = False
                return ''
            raise AssertionError(args)
        if argv[1] == 'pull':
            self.steps.append('pull')
            return ''
        if argv[1] == 'image':
            return argv[-1].split('@')[-1] if argv[-2] == '{{.Id}}' else 'linux/amd64'
        if argv[1] == 'ps':
            if argv[2] == '--all':
                return BACKUP_CID if self.backup_running else ''
            return BACKUP_CID if self.backup_running else (CID if self.state == 'running' else '')
        if argv[1] == 'update':
            assert argv[2:] == ('--restart=no', CID) and self.state == 'restarting'
            self.steps.append('disable-restarts')
            return CID
        if argv[1] == 'run' and 'turn_state_handoff' in argv[-1]:
            assert self.state == 'exited'
            assert argv[argv.index('--user') + 1] == '12001:12002'
            tool_image = argv[argv.index('--entrypoint=/usr/bin/sqlite3') + 1]
            self.handoff_images.append(tool_image)
            if tool_image == self.failed_handoff_image:
                raise ctl.Failed('synthetic broken SQLite helper')
            mount = argv[argv.index('--mount') + 1]
            if '-readonly' in argv:
                assert not mount.endswith(',readonly')
                return str(int(self.handoff))
            assert not mount.endswith(',readonly')
            assert argv[-1] == ('BEGIN IMMEDIATE; DROP TABLE IF EXISTS turn_state_handoff; '
                                'DROP TABLE IF EXISTS session_affinity_handoff; COMMIT;')
            self.steps.append('clear-turn-state-handoff')
            self.handoff = False
            return ''
        if '-readonly' in argv:
            assert 'accountForModel' in argv[-1] and 'model_directory_routes' in argv[-1]
            if argv[1] == 'run':
                assert argv[argv.index('--user') + 1] == '12001:12002'
                assert 'readonly' not in argv[argv.index('--mount') + 1]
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
            if argv[-1] == BACKUP_CID:
                assert self.backup_running
                if argv[-2] == '{{json .Config.Labels}}':
                    return json.dumps({'com.docker.compose.project': PROJECT, 'com.docker.compose.service': 'gateway',
                                       'com.docker.compose.oneoff': 'True'})
                if argv[-2] == '{{json .Config.Cmd}}':
                    return json.dumps(self.backup_payload)
                return (f'{OLD} running same /var/lib/codexone={VOLUMES["data"]} '
                        f'/var/backups/codexone={VOLUMES["backups"]}')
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
                return '' if self.legacy else '--drain-status --idle-status --drain-if-idle'
            flag, _, argument = operation.partition('=')
            self.steps.append(flag)
            if flag == '--idle-status':
                self.idle_reads += 1
                revision = 2 if self.fail == 'recent-work' and self.idle_reads > 2 else 1
                return json.dumps(None if any(self.status.values()) else revision)
            if flag == '--drain-if-idle':
                assert (self.root / ctl.AUTO_ATTEMPT).exists()
                acquired = self.fail != 'raced-idle-claim' and not any(self.status.values())
                self.status['hostPaused'] |= acquired
                if acquired:
                    self.lease_owner = argument.split(':')[0]
                if self.fail == 'lost-idle-ack':
                    raise ctl.TimedOut('synthetic lost acknowledgement')
                return json.dumps(acquired)
            if flag == '--check-idle-drain':
                return json.dumps(self.lease_owner == argument)
            if flag == '--release-idle-drain':
                if self.lease_owner != argument:
                    return 'false'
                self.lease_owner = None
                self.status['hostPaused'] = False
                return 'true'
            if operation == '--drain':
                self.status['hostPaused'] = True
            elif operation == '--resume':
                self.status['hostPaused'] = False
            elif operation == '--drain-status' and self.status['hostPaused'] and self.status['pending']:
                self.status['pending'] -= 1
            return json.dumps(self.status)
        if argv[1] == 'stop':
            if argv[-1] == BACKUP_CID:
                assert argv[2:4] == ('-t', '-1') and self.backup_running
                self.backup_running = False
                self.steps.append('stop-backup')
                return BACKUP_CID
            if self.state == 'restarting':
                assert argv[2:] == ('-t', '-1', CID)
                self.state = 'exited'
                self.steps.append('stop-crash-loop')
                return CID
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


class Releases(unittest.TestCase):
    def resolve(self, *, current='1.26.64', tag='v1.26.65', prerelease=False, marker='1.26.64',
                digest=NEW.split('@')[1], attestation_error=None, gh_version='2.106.0',
                repository_id=ctl.REPO_ID):
        public = [
            json.dumps(dict(tag_name=tag, draft=False, prerelease=prerelease)),
            digest + '\n',
            NEW[-40:] + '\n',
            json.dumps({'attestations': [{'bundle': {'synthetic': True}}]}),
            f'## 1.26.65（2026-12-18）\n\n### 升级注意\n\n<!-- auto-upgrade-from: {marker} -->\n',
        ]
        self.fetch = unittest.mock.Mock(side_effect=public)
        certificate = {'sourceRepositoryIdentifier': repository_id}
        signature = {'certificate': certificate}
        proof = json.dumps([{'verificationResult': {'signature': signature}}])
        self.verify = unittest.mock.Mock(side_effect=[f'gh version {gh_version}', '{}', attestation_error or proof])
        with patch.object(ctl, 'public_file', self.fetch), patch.object(ctl, 'call', self.verify):
            return ctl.Release.latest(ctl.Build(OLD, current, OLD[-40:], 19, True))

    def test_exact_release_workflow_tag_commit_and_approved_source(self):
        with redirect_stdout(io.StringIO()):
            self.assertEqual(self.resolve(), ctl.Release(NEW, '1.26.65', NEW[-40:]))
            args = self.verify.call_args[0]
            self.assertIn('oci://' + NEW, args)
            self.assertIn('--custom-trusted-root', args)
            self.assertIn('--bundle', args)
            self.assertEqual(self.verify.call_args_list[1][0], ('gh', 'attestation', 'trusted-root'))
            self.assertIn('refs/tags/v1.26.65', args)
            self.assertIn(NEW[-40:], args)
            self.assertIn('https://github.com/ximatai/codexone/.github/workflows/release.yml@refs/tags/v1.26.65', args)
            self.assertTrue(self.fetch.call_args[0][0].endswith(f'/{NEW[-40:]}/CHANGELOG.md'))
            self.assertIsNone(self.resolve(current='1.26.63'))
            self.assertIsNone(self.resolve(current='1.26.65'))
            self.verify.assert_not_called()

    def test_unverified_or_prerelease_cannot_resolve_to_a_target(self):
        for options in (dict(prerelease=True), dict(tag='v1.26.65-rc.1'), dict(digest='sha256:bad')):
            with self.subTest(options=options), self.assertRaises(ctl.Refused):
                self.resolve(**options)
            self.verify.assert_not_called()
        with self.assertRaisesRegex(ctl.Refused, '来源证明'):
            self.resolve(attestation_error=ctl.Failed('synthetic verification failure'))
        self.assertEqual(self.fetch.call_count, 4)
        with self.assertRaisesRegex(ctl.Refused, '来源证明'):
            self.resolve(repository_id='0')
        self.assertEqual(self.fetch.call_count, 4)
        with self.assertRaisesRegex(ctl.Refused, '2.102.0'):
            self.resolve(gh_version='2.101.0')
        self.verify.assert_called_once_with('gh', '--version')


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

    def latest(self, action):
        self.docker.version = '1.26.65'
        with patch.object(ctl.Release, 'latest', return_value=ctl.Release(NEW, '1.26.65', NEW[-40:])), \
             patch.object(ctl.Release, 'official', return_value=ctl.Release(OLD, '1.26.64', OLD[-40:])):
            self.apply(action=action, image=None)

    def test_auto_skips_busy_existing_pause_legacy_and_lost_idle_race(self):
        for reason in ('pending', 'adminPaused', 'hostPaused', 'legacy', 'raced-idle-claim', 'recent-work'):
            with self.subTest(reason=reason):
                self.docker = Docker(self.root)
                if reason in self.docker.status:
                    self.docker.status[reason] = 1 if reason == 'pending' else True
                else:
                    self.docker.legacy = reason == 'legacy'
                    self.docker.fail = reason
                self.latest('auto-upgrade')
                self.assertEqual(self.docker.active, OLD)
                self.assertNotIn('stop', self.docker.steps)
                self.assertNotIn('--resume', self.docker.steps)
                self.assertFalse((self.root / ctl.AUTO_ATTEMPT).exists())

    def test_latest_modes_share_maintenance_and_block_failed_automatic_retries(self):
        self.latest('check-latest')
        self.assertEqual(self.docker.steps, ['pull'])
        self.docker.fail = '--check-config'
        with self.assertRaisesRegex(ctl.Refused, '已切回原镜像'):
            self.latest('auto-upgrade')
        self.assertIn('--drain-if-idle', self.docker.steps)
        self.assertIn('--verify-backup', self.docker.steps)
        self.assertEqual(self.docker.active, OLD)
        self.assertTrue((self.root / ctl.AUTO_ATTEMPT).exists())
        self.docker.steps.clear()
        with self.assertRaisesRegex(ctl.Refused, '上次自动升级'):
            self.latest('auto-upgrade')
        self.assertEqual(self.docker.steps, [])
        self.docker.fail = None
        self.latest('upgrade-latest')
        self.assertIn('--drain', self.docker.steps)
        self.assertNotIn('--drain-if-idle', self.docker.steps)
        self.assertEqual(self.docker.active, NEW)
        self.assertFalse((self.root / ctl.AUTO_ATTEMPT).exists())

    def test_successful_idle_upgrade_clears_the_attempt(self):
        self.latest('auto-upgrade')
        self.assertEqual(self.docker.active, NEW)
        self.assertIn('--drain-if-idle', self.docker.steps)
        self.assertNotIn('--drain', self.docker.steps)
        self.assertFalse((self.root / ctl.AUTO_ATTEMPT).exists())
        self.assertFalse((self.root / ctl.PENDING).exists())

    def test_lost_idle_ack_releases_only_its_lease(self):
        self.docker.fail = 'lost-idle-ack'
        with self.assertRaises(ctl.TimedOut):
            self.latest('auto-upgrade')
        self.assertFalse(self.docker.status['hostPaused'])
        self.assertNotIn('stop', self.docker.steps)
        self.assertIn('--release-idle-drain', self.docker.steps)
        self.assertTrue((self.root / ctl.AUTO_ATTEMPT).exists())

    def test_backup_timeout_recovers_only_when_helper_is_identified(self):
        for condition in ('backup-timeout', 'unknown-backup'):
            with self.subTest(condition=condition):
                attempt = self.root / ctl.AUTO_ATTEMPT
                if attempt.exists():
                    attempt.unlink()
                self.docker = Docker(self.root)
                self.docker.fail = condition
                with self.assertRaisesRegex(ctl.Refused, '原镜像已重新就绪|无法确认超时的备份容器'):
                    self.latest('auto-upgrade')
                known = condition == 'backup-timeout'
                self.assertEqual(self.docker.state, 'running' if known else 'exited')
                self.assertEqual(self.docker.active, OLD)
                self.assertEqual('stop-backup' in self.docker.steps, known)
                self.assertEqual(json.loads((self.root / ctl.AUTO_ATTEMPT).read_text())['phase'], 'backup')
                self.assertFalse((self.root / ctl.PENDING).exists())

    def test_crash_loop_recovers_previous_container(self):
        self.docker.fail = 'crash-loop'
        with self.assertRaisesRegex(ctl.Refused, '已切回原镜像'):
            self.latest('auto-upgrade')
        self.assertEqual(self.docker.active, OLD)
        self.assertIn('disable-restarts', self.docker.steps)
        self.assertIn('stop-crash-loop', self.docker.steps)
        self.assertFalse((self.root / ctl.PENDING).exists())
        self.assertEqual(json.loads((self.root / ctl.AUTO_ATTEMPT).read_text())['phase'], 'start-target')

    def test_check_latest_verifies_current_official_image_even_without_update(self):
        with patch.object(ctl.Release, 'latest', return_value=None), \
             patch.object(ctl.Release, 'official', return_value=ctl.Release(OLD, '1.26.64', OLD[-40:])) as official:
            self.apply(action='check-latest', image=None)
            official.assert_called_once_with('1.26.64')
        with patch.object(ctl.Release, 'official', return_value=ctl.Release(NEW, '1.26.64', OLD[-40:])):
            with self.assertRaisesRegex(ctl.Refused, '当前镜像与正式发行不一致'):
                self.apply(action='check-latest', image=None)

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
