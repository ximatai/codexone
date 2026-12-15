#!/usr/bin/env python3
"""Host-side retention for a private Linux Compose installation (Python 3.6+)."""
import argparse
from contextlib import ExitStack, contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import stat
import sys
from typing import NamedTuple

ctl = runpy.run_path(str(Path(__file__).with_name('codexone-ctl.py')))
require = ctl['require']
STATE = '.codexone-retention.json'
VOLUME = '/var/backups/codexone'
FILES = {'manifest.json', 'snapshot.sqlite', 'snapshot.sqlite.lock'}
LIMIT = 1024
KEEP = 3
MAX_DB_BYTES = 1024 ** 3
# Match Rust OwnedEntry::from_directory_entry and is_uuid, including SQLite hex() output.
ONLINE = re.compile(r'online-[0-9]+-[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}(?:\.partial)?')
OPEN_FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
OPEN_DIR = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY


class Bundle(NamedTuple):
    path: Path
    digest: str
    created: int
    size: int
    checksum: str
    inode: int


def verified_file(info, owner):
    return (stat.S_ISREG(info.st_mode) and info.st_nlink == 1
            and not info.st_mode & 0o077 and info.st_uid == owner)


@contextmanager
def open_bundle_file(folder, name, owner):
    fd = os.open(name, OPEN_FILE, dir_fd=folder)
    with os.fdopen(fd, 'rb') as file:
        require(verified_file(os.fstat(file.fileno()), owner), '备份文件异常。')
        yield file


def read_bundle(path):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and not info.st_mode & 0o077, '备份目录异常。')
    require(info.st_uid == path.parent.stat().st_uid, '备份目录所有者异常。')
    folder = os.open(str(path), OPEN_DIR)
    try:
        require(os.path.samestat(info, os.fstat(folder)), '备份目录发生变化。')
        require({f.name for f in path.iterdir()} == FILES, '备份不完整或有额外文件。')
        manifest = os.stat('manifest.json', dir_fd=folder, follow_symlinks=False)
        snapshot = os.stat('snapshot.sqlite', dir_fd=folder, follow_symlinks=False)
        lock = os.stat('snapshot.sqlite.lock', dir_fd=folder, follow_symlinks=False)
        require(all(verified_file(info_, info.st_uid) for info_ in (manifest, snapshot, lock)),
                '备份文件异常。')
        with open_bundle_file(folder, 'manifest.json', info.st_uid) as file:
            raw = file.read(8193)
        require(len(raw) <= 8192, '备份清单过大。')
    finally:
        os.close(folder)
    doc = json.loads(raw)
    size = snapshot.st_size
    require(doc['format'] == 1 and type(doc['createdUnixSeconds']) is int
            and 0 < doc['createdUnixSeconds'] < 253402300800
            and doc['databaseBytes'] == size and 0 < size <= MAX_DB_BYTES
            and re.fullmatch('[a-fA-F0-9]{64}', doc['databaseSHA256'])
            and lock.st_size == 0, '备份清单异常。')
    return Bundle(path, hashlib.sha256(raw).hexdigest(), doc['createdUnixSeconds'],
                  size, doc['databaseSHA256'].lower(), info.st_ino)


@contextmanager
def verified(bundle):
    # Use the same lock as the offline verifier and restore command.
    folder = os.open(str(bundle.path), OPEN_DIR)
    try:
        info = os.fstat(folder)
        require(info.st_ino == bundle.inode, '备份目录发生变化。')
        with open_bundle_file(folder, 'snapshot.sqlite.lock', info.st_uid) as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            require(read_bundle(bundle.path) == bundle and os.path.samestat(
                os.fstat(lock.fileno()), (bundle.path / 'snapshot.sqlite.lock').lstat()),
                '备份或锁发生变化。')
            sha = hashlib.sha256()
            with open_bundle_file(folder, 'snapshot.sqlite', info.st_uid) as db:
                remaining = bundle.size
                while remaining:
                    chunk = db.read(min(remaining, 1024 * 1024))
                    require(chunk, '备份大小发生变化。')
                    sha.update(chunk)
                    remaining -= len(chunk)
                require(not db.read(1), '备份大小发生变化。')
            require(sha.hexdigest() == bundle.checksum, '备份摘要不符，不执行清理。')
            yield
    finally:
        os.close(folder)


def remove(bundle):
    # A crash leaves a recognizable quarantine. Never traverse or recursively delete it.
    require(read_bundle(bundle.path) == bundle, '备份发生变化。')
    path = bundle.path.parent / ('.retiring-' + secrets.token_hex(16))
    parent = os.open(str(bundle.path.parent), OPEN_DIR)
    try:
        bundle.path.rename(path)
        os.fsync(parent)
        require(read_bundle(path) == bundle._replace(path=path), '隔离后备份发生变化。')
        fd = os.open(path.name, OPEN_DIR, dir_fd=parent)
        try:
            require(os.fstat(fd).st_ino == bundle.inode, '目录已被替换。')
            for name in ('snapshot.sqlite', 'manifest.json', 'snapshot.sqlite.lock'):
                os.unlink(name, dir_fd=fd)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.rmdir(path.name, dir_fd=parent)
        os.fsync(parent)
    finally:
        os.close(parent)


def rollback(inst):
    require(not os.path.lexists(str(inst.root / ctl['PENDING'])), '存在未完成切换。')
    path = inst.root / ctl['LAST']
    if not os.path.lexists(str(path)):
        return None
    record = json.loads(ctl['private_file'](path, inst.owner.st_uid))
    name = record['backup']
    require(record['project'] == inst.project and record['current'] == inst.pin
            and re.fullmatch(VOLUME + '/upgrade-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{10}', name),
            '回退记录与安装不符。')
    return Path(name).name


def inventory(root):
    entries = {}
    for i, path in enumerate(root.iterdir()):
        require(i < LIMIT, '备份目录条目过多。')
        if ONLINE.fullmatch(path.name):
            continue
        require(not path.name.startswith('.retiring-'), '存在未完成的清理，请核对隔离目录。')
        if path.is_symlink() or not (path / 'manifest.json').is_file():
            continue
        item = read_bundle(path)
        require(item.digest not in entries, '备份清单重复。')
        entries[item.digest] = item
    return entries


def manage(inst, root, action, ids):
    current = rollback(inst)
    items = inventory(root)
    protected = next((key for key, b in items.items() if b.path.name == current), None)
    require(not current or protected, '当前回退备份缺失。')
    saved = inst.root / STATE
    upgrades, locks = set(), set()
    if os.path.lexists(str(saved)):
        data = json.loads(ctl['private_file'](saved, inst.owner.st_uid, 256 * 1024))
        require(data['project'] == inst.project and data['format'] == 1
                and isinstance(data['upgrades'], list) and isinstance(data['locks'], list),
                '备份登记表异常。')
        upgrades, locks = set(data['upgrades']), set(data['locks'])
        require(not upgrades.intersection(locks) and (upgrades | locks) <= items.keys(),
                '已登记备份缺失或变化，请先检查。')
    original = (upgrades.copy(), locks.copy())
    if protected:
        require(protected not in locks, '回退副本被锁定，请核对。')
        upgrades.add(protected)
    require(set(ids) <= items.keys(), '指定备份不存在。')
    if action == 'register':
        require(ids and locks.isdisjoint(ids) and protected, '请先核对回退记录和锁定状态。')
        upgrades.update(ids)
    if action in ('lock', 'unlock', 'delete'):
        require(len(ids) == 1 and ids[0] not in upgrades, '请指定一个手工备份。')
        if action == 'lock':
            locks.add(ids[0])
        elif action == 'unlock':
            locks.discard(ids[0])
        else:
            require(ids[0] not in locks, '手工备份已锁定。')
    ordered = sorted(upgrades, key=lambda k: (items[k].created, items[k].path.name), reverse=True)
    expired = [k for k in ordered[KEEP:] if k != protected]
    if action == 'list':
        for k, b in sorted(items.items(), key=lambda kv: kv[1].created):
            kind = ('rollback' if k == protected else 'expired' if k in expired else
                    'upgrade' if k in upgrades else 'locked' if k in locks else 'manual')
            print(k, kind, b.created, b.size)
        print('estimated-reclaim-bytes', sum(items[k].size for k in expired))
        return
    remove_ids = expired if action == 'prune' else ids if action == 'delete' else []
    require(not upgrades or protected, '缺少当前回退记录。')

    def save():
        state = dict(format=1, project=inst.project, upgrades=sorted(upgrades), locks=sorted(locks))
        inst.save(STATE, json.dumps(state, sort_keys=True).encode() + b'\n')

    with ExitStack() as held:
        checks = set(remove_ids)
        if action == 'prune' and expired:
            checks.update(upgrades)
        if action == 'register':
            checks.update(ids)
        if protected and (protected not in original[0] or remove_ids):
            checks.add(protected)
        for k in sorted(checks):
            held.enter_context(verified(items[k]))
        inst.unchanged()
        require(rollback(inst) == current, '回退记录已变化。')
        if original != (upgrades, locks):
            save()
        for k in remove_ids:
            require(k != protected and k not in locks and rollback(inst) == current,
                    '备份保护状态变化。')
            remove(items[k])
            if k in upgrades:
                upgrades.remove(k)
                save()
    print('removed', len(remove_ids), 'bytes', sum(items[k].size for k in remove_ids),
          'upgrades', len(upgrades), 'locks', len(locks))


def mounted_volume(inst, cid):
    name = inst.volumes[VOLUME]
    mounts = json.loads(ctl['call']('docker', 'inspect', '--format', '{{json .Mounts}}', cid))
    mount, = [m for m in mounts if m['Destination'] == VOLUME]
    volume, = json.loads(ctl['call']('docker', 'volume', 'inspect', name))
    root = Path(mount['Source'])
    labels = volume.get('Labels') or {}
    require(mount['Type'] == 'volume' and mount['Name'] == volume['Name'] == name
            and mount['Driver'] == volume['Driver'] == 'local' and volume['Scope'] == 'local'
            and not volume['Options'] and volume['Mountpoint'] == str(root)
            and labels.get('com.docker.compose.project') == inst.project
            and labels.get('com.docker.compose.volume') == 'backups'
            and root.is_absolute() and root.resolve() == root
            and root.is_dir() and not root.stat().st_mode & 0o077, '请核对本机备份卷。')
    return root


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('action', choices=['list', 'register', 'lock', 'unlock', 'delete', 'prune'])
    parser.add_argument('ids', nargs='*', help='full manifest SHA-256 from list')
    parser.add_argument('--confirm-delete', metavar='SHA256', help='repeat the full SHA-256 to delete')
    args = parser.parse_args()
    if args.action == 'delete':
        if len(args.ids) != 1 or args.ids[0] != args.confirm_delete:
            parser.error('Repeat the full manifest SHA-256 with --confirm-delete')
    elif args.confirm_delete is not None:
        parser.error('--confirm-delete applies only to delete')
    if any(not re.fullmatch('[a-f0-9]{64}', item) for item in args.ids):
        parser.error('Use the full manifest SHA-256 from list')
    if args.action in ('prune', 'list') and args.ids:
        parser.error('This action takes no IDs')
    os.umask(0o077)
    endpoint = os.environ.get('DOCKER_HOST')
    if not endpoint or os.environ.get('DOCKER_CONTEXT'):
        endpoint = ctl['call']('docker', 'context', 'inspect', '--format', '{{.Endpoints.docker.Host}}')
    require(sys.platform.startswith('linux') and endpoint.startswith('unix:///'),
            '仅支持本机 Linux Docker Engine。')
    with ctl['installation'](Path(__file__).resolve().parent) as inst:
        cid = inst.container()
        status, _ = inst.verify_container(cid, inst.pin)
        require(status == 'running', '网关未运行。')
        root = mounted_volume(inst, cid)
        manage(inst, root, args.action, args.ids)


if __name__ == '__main__':
    try:
        main()
    except ctl['Refused'] as exc:
        sys.exit(str(exc))
    except (OSError, TypeError, KeyError, ValueError, AttributeError):
        sys.exit('未完成，请核对本机备份卷、权限、锁与登记表。')
