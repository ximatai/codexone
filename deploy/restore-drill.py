#!/usr/bin/env python3
"""Exercise offline recovery on a disposable synthetic database."""
import argparse
from contextlib import closing
import fcntl
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time

STATE = 'latest.json'
STAGES = ('initialize', 'backup', 'verify', 'missing_key', 'wrong_key', 'corrupt_bundle',
          'restore', 'restored_database', 'cleanup')
# Public test vector. AES-256-GCM key a1 repeated 32 times, nonce 01 repeated
# 12 times, account context ("drill-account", "drill", 1). Never used for real data.
MASTER = 'a1' * 32
ENVELOPE = (
    'v1.52fe6094743bfd4f9be4321d98adc7e2.AQEBAQEBAQEBAQEB1RLBxZWMVuZ0BzGij7QZTLnPEXhfTch2E+'
    'p730GEzfKvJItopYHnjFvvUg5XRgSECzFRD6rTdkUAvD+zfxlp6rAXwCEW6IhAVA5vytcCz1fcxn5xIz3OICb'
    'SOfoTfAFps50tAcmHYt0oAqKfhcjtcIC5QC7e7B8='
)


class DrillFailure(Exception):
    pass


def check(condition):
    if not condition:
        raise DrillFailure()


def cli(binary, directory, *args, master=None, admin=None, expect_refusal=False):
    # Inherit no gateway, account, network proxy, or installation settings.
    env = {'PATH': os.defpath, 'CODEXONE_DATA_DIRECTORY': str(directory)}
    if master:
        env['CODEXONE_ACCOUNT_MASTER_KEY_FILE'] = str(master)
    if admin:
        env['CODEXONE_ADMIN_TOKEN_FILE'] = str(admin)
    result = subprocess.run([str(binary), *map(str, args)], cwd=str(directory.parent), env=env,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=60)
    if expect_refusal:
        check(result.returncode == 1)
        return None
    check(result.returncode == 0)
    return json.loads(result.stdout)


def recover(binary, root, report):
    admin = root / 'admin'
    admin.write_text(secrets.token_urlsafe(48))
    master = root / 'master'
    master.write_text(MASTER)
    wrong = root / 'wrong-master'
    wrong.write_text('b2' * 32)
    source = root / 'source'
    seed = root / 'key-import.json'
    entry = dict(id='drill-key', principal='drill-key', digest=secrets.token_hex(32),
                 policy={'models': None, 'limits': {'tokens': None, 'active': None}},
                 sourceActive=True, sourceExpiresAtUnixSeconds=None, policyEquivalent=True)
    seed.write_text(json.dumps(dict(version=1, capturedAtUnixSeconds=int(time.time()), entries=[entry])))
    imported = cli(binary, source, '--import-keys', seed, admin=admin)
    check(imported['importedKeys'] == 1)
    with closing(sqlite3.connect(str(source / 'core.sqlite'))) as db, db:
        # Offline import deliberately creates disabled keys. Enable only this
        # fixture row to exercise the restore invalidation path.
        key = db.execute("SELECT metadata_json FROM managed_keys WHERE id='drill-key'").fetchone()
        metadata = json.loads(key[0])
        metadata['enabled'] = True
        db.execute("UPDATE managed_keys SET metadata_json=? WHERE id='drill-key'", (json.dumps(metadata),))
        db.execute("""INSERT INTO accounts(id,namespace,revision,credential_version,mode,
                       authorization,sealed_credential,created_at_epoch)
                      VALUES ('drill-account','drill',1,1,'enabled','ready',?,1)""", (ENVELOPE,))

    report['stage'] = 'backup'
    bundle = root / 'bundle'
    manifest = cli(binary, source, '--backup', bundle, master=master, admin=admin)
    check(manifest['requiredKeyIDs'] == [ENVELOPE.split('.')[1]])

    report['stage'] = 'verify'
    target = root / 'target'
    check(cli(binary, target, '--verify-backup', bundle, master=master, admin=admin) == manifest)
    check(not target.exists())

    for stage, key in (('missing_key', None), ('wrong_key', wrong), ('corrupt_bundle', master)):
        report['stage'] = stage
        candidate = bundle
        if stage == 'corrupt_bundle':
            candidate = root / 'corrupt'
            shutil.copytree(bundle, candidate)
            # Keep file length intact so the check must detect changed contents.
            with (candidate / 'snapshot.sqlite').open('r+b') as db:
                first = db.read(1)
                check(len(first) == 1)
                db.seek(0)
                db.write(bytes([first[0] ^ 1]))
        cli(binary, target, '--verify-backup', candidate, master=key, admin=admin, expect_refusal=True)
        cli(binary, target, '--restore', candidate, master=key, admin=admin, expect_refusal=True)
        check(not target.exists())

    report['stage'] = 'restore'
    restored = cli(binary, target, '--restore', bundle, master=master, admin=admin)
    check(restored['state'] == 'restored_unreconciled' and restored['restore']['backupID'] == manifest['id'])

    report['stage'] = 'restored_database'
    opened = cli(binary, target, '--maintenance-status', master=master, admin=admin)
    check(opened['state'] == 'restored_unreconciled' and opened['restore'] == restored['restore'])
    with closing(sqlite3.connect((target / 'core.sqlite').as_uri() + '?mode=ro', uri=True)) as db:
        check(db.execute('PRAGMA quick_check').fetchall() == [('ok',)])
        check(db.execute('PRAGMA user_version').fetchone() == (manifest['schema'],))
        check(db.execute("SELECT authorization FROM accounts WHERE id='drill-account'").fetchone()
              == ('requires_auth',))
        key = db.execute("SELECT metadata_json FROM managed_keys WHERE id='drill-key'").fetchone()
        check(key is not None and json.loads(key[0])['enabled'] is False)
    check(hashlib.sha256((bundle / 'snapshot.sqlite').read_bytes()).hexdigest() == manifest['databaseSHA256'])


def save(directory, fd, report):
    with tempfile.NamedTemporaryFile(dir=str(directory), delete=False) as stream:
        temp = Path(stream.name)
        try:
            stream.write(json.dumps(report, sort_keys=True).encode() + b'\n')
            stream.flush()
            os.fsync(stream.fileno())
            os.replace(temp, directory / STATE)
            os.fsync(fd)
        finally:
            if temp.exists():
                temp.unlink()


def run(binary, directory, fd):
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return {'state': 'running'}
    report = dict(format=1, state='running', startedUnixSeconds=int(time.time()), stage='initialize')
    save(directory, fd, report)

    def interrupt(_signum, _frame):
        raise KeyboardInterrupt()

    previous = signal.signal(signal.SIGTERM, interrupt)
    try:
        with tempfile.TemporaryDirectory(prefix='codexone-synthetic-drill-', dir='/tmp') as temporary:
            recover(binary, Path(temporary).resolve(), report)
            report['stage'] = 'cleanup'
    except (DrillFailure, OSError, ValueError, TypeError, KeyError, sqlite3.Error,
            subprocess.SubprocessError, KeyboardInterrupt):
        report['state'] = 'failed'
    else:
        report['state'] = 'ok'
    finally:
        signal.signal(signal.SIGTERM, previous)
    report['finishedUnixSeconds'] = int(time.time())
    save(directory, fd, report)
    return report


def status(directory, fd):
    try:
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        running = False
    except BlockingIOError:
        running = True
    try:
        file = os.open(str(directory / STATE), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return {'state': 'running' if running else 'never_run'}
    with os.fdopen(file, 'rb') as stream:
        info = os.fstat(stream.fileno())
        check(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o077)
        raw = stream.read(2049)
    check(len(raw) <= 2048)
    report = json.loads(raw)
    check(report['format'] == 1 and report['stage'] in STAGES and report['state'] in ('ok', 'failed', 'running')
          and type(report['startedUnixSeconds']) is int)
    fields = ('format', 'state', 'stage', 'startedUnixSeconds')
    if report['state'] == 'running':
        if not running:
            report['state'] = 'interrupted'
    else:
        check(type(report['finishedUnixSeconds']) is int)
        fields += ('finishedUnixSeconds',)
    return {key: report[key] for key in fields}


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--state-dir', type=Path, required=True, help='Existing private directory for the latest result')
    actions = parser.add_subparsers(dest='action')
    run_parser = actions.add_parser('run', allow_abbrev=False)
    run_parser.add_argument('--binary', type=Path, required=True, help='Trusted local gateway executable')
    actions.add_parser('status', allow_abbrev=False)
    args = parser.parse_args()
    if not args.action:
        parser.error('select run or status')
    os.umask(0o077)
    directory = args.state_dir.absolute()
    try:
        fd = os.open(str(directory), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            check(info.st_uid == os.geteuid() and not info.st_mode & 0o077)
            if args.action == 'run':
                check(os.geteuid() != 0)
                report = run(args.binary.resolve(strict=True), directory, fd)
            else:
                report = status(directory, fd)
        finally:
            os.close(fd)
    except (OSError, ValueError, TypeError, KeyError, DrillFailure):
        report = {'state': 'unavailable'}
    print(json.dumps(report, sort_keys=True))
    return int(report['state'] != 'ok')


if __name__ == '__main__':
    sys.exit(main())
