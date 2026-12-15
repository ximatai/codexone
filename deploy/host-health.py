#!/usr/bin/env python3
"""Read-only health check for a standard Linux Compose installation."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import sys

RELEASE = Path(__file__).resolve().parent
ctl = runpy.run_path(str(RELEASE / 'codexone-ctl.py'))
COMPONENTS = ('compose.yaml', 'compose-install.py', 'codexone-ctl.py', 'backup-retention.py')
UNITS = tuple('codexone-backups.' + kind for kind in ('path', 'timer', 'service'))
ERRORS = (ctl['Refused'], OSError, ValueError, KeyError, TypeError)


def components(root):
    owner = root.lstat().st_uid
    for name in COMPONENTS:
        try:
            installed = ctl['private_file'](root / name, owner, 65536)
            matches = hashlib.sha256(installed).digest() == hashlib.sha256(
                (RELEASE / name).read_bytes()).digest()
        except ERRORS:
            matches = False
        yield name, 'ok' if matches else 'missing_or_changed'


def image(root, expected):
    call = ctl['call']
    endpoint = os.environ.get('DOCKER_HOST')
    if not endpoint or os.environ.get('DOCKER_CONTEXT'):
        endpoint = call('docker', 'context', 'inspect', '--format', '{{.Endpoints.docker.Host}}')
    if not endpoint.startswith('unix:///'):
        return 'local_docker_required'
    with ctl['installation'](root) as inst:
        wanted = call('docker', 'image', 'inspect', '--format', '{{.Id}}', expected)
        pinned = call('docker', 'image', 'inspect', '--format', '{{.Id}}', inst.pin)
        cid = inst.container()
        state, started = inst.verify_container(cid, inst.pin)
        running = call('docker', 'inspect', '--format', '{{.Image}}', cid)
        inst.unchanged()
        if inst.container() != cid or inst.verify_container(cid, inst.pin) != (state, started):
            return 'container_changed'
        if not re.fullmatch(r'sha256:[0-9a-f]{64}', wanted) or not wanted == pinned == running:
            return 'image_mismatch'
        return 'ok' if state == 'running' else 'gateway_stopped'


def unit(name):
    properties = ('LoadState', 'ActiveState', 'SubState', 'UnitFileState', 'FragmentPath',
                  'DropInPaths', 'NeedDaemonReload')
    # systemd 219 exits nonzero when asked for properties absent on the unit.
    if name.endswith('.service'):
        properties += ('Result', 'ExecMainCode', 'ExecMainStatus', 'ExecMainExitTimestamp')
    raw = ctl['call']('systemctl', '--system', '--no-pager', 'show', '--all',
                      *('--property=' + prop for prop in properties), name, timeout=10)
    return dict(line.split('=', 1) for line in raw.splitlines())


def rotation(root):
    units = {name: unit(name) for name in UNITS}
    triggers = [units[name] for name in UNITS[:2]]
    if all(trigger.get('ActiveState') == 'inactive'
           and trigger.get('UnitFileState', '') in ('disabled', '', 'masked')
           and trigger.get('LoadState') in ('loaded', 'not-found', 'masked')
           for trigger in triggers):
        return {'state': 'disabled'}
    if not re.fullmatch(r'/[A-Za-z0-9/._-]+', str(root)):
        return {'state': 'unsupported_install_path'}
    for name, data in units.items():
        if data.get('LoadState') != 'loaded' or data.get('DropInPaths') or data.get('NeedDaemonReload') != 'no':
            return {'state': 'unit_missing_or_changed'}
        expected = (RELEASE / name).read_bytes().replace(b'@INSTALL_DIR@', os.fsencode(root))
        with Path(data['FragmentPath']).open('rb') as fragment:
            if fragment.read(len(expected) + 1) != expected:
                return {'state': 'unit_missing_or_changed'}
    if any(trigger.get('ActiveState') != 'active' or trigger.get('UnitFileState') != 'enabled'
           or trigger.get('SubState') not in ('waiting', 'running') for trigger in triggers):
        return {'state': 'schedule_unhealthy'}
    service = units[UNITS[-1]]
    timestamp = service.get('ExecMainExitTimestamp', '')
    result = {'lastExit': timestamp if timestamp and timestamp != 'n/a' else None}
    if service.get('Result') != 'success' or service.get('ActiveState') == 'failed':
        result['state'] = 'last_run_failed'
    elif service.get('ActiveState') in ('activating', 'active', 'deactivating'):
        result['state'] = 'running'
    elif not result['lastExit']:
        result['state'] = 'awaiting_first_run'
    elif service.get('ExecMainCode') == '1' and service.get('ExecMainStatus') == '0':
        result['state'] = 'ok'
    else:
        result['state'] = 'last_run_failed'
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--install-dir', required=True, type=Path)
    parser.add_argument('--image', required=True, help='Verified immutable image reference or image ID')
    args = parser.parse_args()
    if not ctl['PIN'].fullmatch(args.image):
        parser.error('provide a verified immutable image reference or image ID')
    if not sys.platform.startswith('linux'):
        print(json.dumps({'state': 'local_linux_required'}))
        return 1
    try:
        root = args.install_dir.resolve(strict=True)
        files = dict(components(root))
    except ERRORS:
        print(json.dumps({'state': 'installation_unavailable'}))
        return 1
    try:
        image_state = image(root, args.image) if all(v == 'ok' for v in files.values()) else 'skipped'
    except ERRORS:
        image_state = 'image_or_installation_unavailable'
    try:
        rotation_state = rotation(root)
    except ERRORS:
        rotation_state = {'state': 'systemd_unavailable'}
    print(json.dumps({'components': files, 'image': image_state, 'rotation': rotation_state}, sort_keys=True))
    return int(image_state != 'ok' or rotation_state['state'] not in ('ok', 'disabled'))


if __name__ == '__main__':
    sys.exit(main())
