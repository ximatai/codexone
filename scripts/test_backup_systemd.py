#!/usr/bin/env python3
"""Exercise the shipped retention units on an isolated Linux release runner."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import secrets
import sys
import tempfile
import time

from test_compose_upgrade import control, isolated
from verify_installation import REPO, run


@contextmanager
def units(root):
    # Keep the completed oneshot loaded so a successful exit can be distinguished
    # from a trigger that never fired. Only shorten the timer's initial delay.
    name = 'codexone-test-' + secrets.token_hex(12)
    created = []
    try:
        for kind in ('service', 'timer', 'path'):
            template = (REPO / 'deploy' / ('codexone-backups.' + kind)).read_text()
            text = template.replace('@INSTALL_DIR@', str(root)).replace('codexone-backups.service', name + '.service')
            if kind == 'timer':
                text = text.replace('OnBootSec=5min', 'OnActiveSec=1s\nAccuracySec=1s')
            if kind == 'service':
                text += 'RemainAfterExit=yes\n'
            target = Path('/run/systemd/system') / (name + '.' + kind)
            with target.open('x') as file:
                created.append(target)
                file.write(text)
        run(['systemctl', 'daemon-reload'])
        yield name
    finally:
        if created:
            run(['systemctl', 'stop', *[unit.name for unit in reversed(created)]], ok=False)
            for unit in created:
                unit.unlink()
            run(['systemctl', 'daemon-reload'])


def await_success(name, trigger):
    for _ in range(60):
        state = run(['systemctl', 'is-active', name + '.service'], ok=False).stdout.strip()
        if state == b'active':
            run(['systemctl', 'stop', name + '.' + trigger, name + '.service'])
            return
        if state == b'failed':
            break
        time.sleep(.5)
    raise AssertionError('Retention service did not complete after ' + trigger)


def verify(image):
    with tempfile.TemporaryDirectory(prefix='codexone-retention-', dir='/tmp') as temporary:
        root = Path(temporary) / 'install'
        with isolated(root, image, ready=True) as container:
            # Only the container's secrets remain owned by the runtime UID.
            for path in [root, *root.iterdir()]:
                if path != root / 'secrets':
                    os.chown(path, 0, 0)
            output = control(root, 'backup')
            bundle, = re.findall(r'/var/backups/codexone/upgrade-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{10}', output)
            manifest = dict(line.split('=', 1) for line in (root / '.env').read_text().splitlines())
            tool = [sys.executable, str(root / 'backup-retention.py'), 'list']
            key, kind = run(tool).stdout.splitlines()[0].split()[:2]
            assert kind == b'manual'
            original = container()
            with units(root) as name:
                run(['systemctl', 'start', name + '.path'])
                # Reproduce the atomic rollback record publication on a real verified snapshot.
                with tempfile.NamedTemporaryFile(dir=root, delete=False) as file:
                    file.write(json.dumps(dict(project=manifest['COMPOSE_PROJECT_NAME'],
                                               current=image, backup=bundle)).encode())
                os.replace(file.name, root / '.codexone-rollback.json')
                await_success(name, 'path')
                record = root / '.codexone-retention.json'
                assert json.loads(record.read_bytes())['upgrades'] == [key.decode()]
                run(['systemctl', 'start', name + '.timer'])
                await_success(name, 'timer')
                assert run(tool).stdout.splitlines()[0].split()[:2] == [key, b'rollback']
                assert container() == original
    print('PASS: offline backup, Docker volume identity, systemd path and timer, protected rollback')


if __name__ == '__main__':
    if not __debug__ or os.geteuid() != 0 or len(sys.argv) != 2 or not re.fullmatch('sha256:[a-f0-9]{64}', sys.argv[1]):
        raise SystemExit('Requires an isolated Linux release runner, root and an immutable local image ID')
    verify(sys.argv[1])
