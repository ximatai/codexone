#!/usr/bin/env python3
"""Exercise transport switching and recovery against a private synthetic install."""
import json
import os
from pathlib import Path
import runpy
import tempfile


ROOT = Path(__file__).resolve().parents[1]
CTL = runpy.run_path(str(ROOT / 'deploy' / 'codexone-ctl.py'))


class FakeInstallation:
    transport_file = CTL['Installation'].transport_file
    write_transport_file = CTL['Installation'].write_transport_file
    change_transport = CTL['Installation'].change_transport

    def __init__(self, root, fail_start=False):
        self.root = root
        self.gateway_user = f'{os.geteuid()}:{os.getegid()}'
        self.fail_start = fail_start
        self.starts = 0
        self.stops = 0
        self.snapshots = 0

    def stop(self, cid, current, started, args):
        self.stops += 1
        return True

    def snapshot(self):
        self.snapshots += 1
        return '/tmp/synthetic-transport-backup'

    def start(self, current, timeout):
        self.starts += 1
        if self.fail_start and self.starts == 1:
            raise CTL['Failed']('synthetic candidate failure')


class Args:
    upstream_transport = 'websocket'
    timeout = 15


def write_pool(root, transport='http'):
    path = root / 'secrets' / 'pool.json'
    path.parent.mkdir(exist_ok=True)
    path.write_text(json.dumps({'models': [], 'upstreamTransport': transport}) + '\n')
    path.chmod(0o600)


def run():
    with tempfile.TemporaryDirectory(prefix='codexone-transport-fixture-') as directory:
        root = Path(directory)
        write_pool(root)
        installation = FakeInstallation(root)
        installation.change_transport(Args(), object(), 'synthetic', 'started')
        data = json.loads((root / 'secrets' / 'pool.json').read_text())
        assert data['upstreamTransport'] == 'websocket'
        backups = list((root / 'secrets').glob('pool.json.before-transport-*'))
        assert len(backups) == 1
        assert json.loads(backups[0].read_text())['upstreamTransport'] == 'http'
        assert (installation.stops, installation.snapshots, installation.starts) == (1, 1, 1)

        write_pool(root)
        failed = FakeInstallation(root, fail_start=True)
        try:
            failed.change_transport(Args(), object(), 'synthetic', 'started')
        except CTL['Refused'] as error:
            assert '已恢复原配置和网关' in str(error)
        else:
            raise AssertionError('failed transport switch was accepted')
        restored = json.loads((root / 'secrets' / 'pool.json').read_text())
        assert restored['upstreamTransport'] == 'http'
        assert failed.starts == 2
    print('PASS synthetic transport switch success and recovery')


if __name__ == '__main__':
    run()
