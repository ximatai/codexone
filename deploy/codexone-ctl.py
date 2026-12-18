#!/usr/bin/env python3
"""Check and switch a private CodexOne Compose installation without restoring its data."""

import argparse
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
import tempfile
import time
from typing import NamedTuple

PIN = re.compile(r'(?:ghcr\.io/ximatai/codexone@)?sha256:[0-9a-f]{64}')
VERSION = re.compile(r'([01])\.([0-9]{2})\.([1-9][0-9]{0,8})(?:-rc\.([1-9][0-9]{0,8}))?')
PENDING = '.codexone-pending.json'
LAST = '.codexone-rollback.json'


class Refused(Exception):
    """Only constant, operator-safe messages may reach the terminal."""


class Failed(Refused):
    """The command returned; recovery may proceed after checking the container."""


def require(ok, message):
    if not ok:
        raise Refused(message)


def call(*args, timeout=45):
    # Docker/Compose diagnostics can include private environment values or mount paths.
    try:
        result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise Refused('命令超时，结果未确认。请先核对容器及维护任务状态。') from None
    if result.returncode:
        raise Failed('命令失败，请在本机核对 Docker 和安装配置。')
    return result.stdout.decode().strip()


def private_file(path, owner, limit=4096):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and not info.st_mode & 0o077
            and info.st_uid == owner and info.st_size <= limit, '安装文件类型、权限或大小异常。')
    return path.read_bytes()


@contextmanager
def installation(root):
    info = root.lstat()
    require(stat.S_ISDIR(info.st_mode) and not info.st_mode & 0o077
            and os.geteuid() in (0, info.st_uid), '请使用安装目录的所有者和私有目录。')
    # Lock the directory itself. Replacing .env must not release the exclusion.
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refused('此安装已有维护任务。') from None
        yield Installation(root, info, fd)
    finally:
        os.close(fd)


def version_key(value):
    match = VERSION.fullmatch(value)
    require(match, '无法识别镜像版本。')
    return tuple(int(part) for part in match.groups()[:3]) + (int(match.group(4) or 10**9),)


class Build(NamedTuple):
    pin: str
    version: str
    revision: str
    schema: int
    groups: bool

    @classmethod
    def read(cls, pin, raw):
        data = json.loads(raw)
        require(isinstance(data, dict) and isinstance(data.get('version'), str)
                and re.fullmatch(r'[0-9a-f]{40}', data.get('revision', ''))
                and type(data.get('schemaVersion')) is int, '发行元数据无效。')
        version_key(data['version'])
        return cls(pin, data['version'], data['revision'], data['schemaVersion'], data.get('modelGroups') is True)

    @classmethod
    def inspect(cls, pin, pull=False):
        require(PIN.fullmatch(pin), '请使用已核验的 GHCR digest 或本地不可变镜像 ID。')
        if pull and '@' in pin:
            call('docker', 'pull', '--platform', 'linux/amd64', pin, timeout=600)
        platform = call('docker', 'image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', pin)
        require(platform == 'linux/amd64', '仅支持 Linux amd64 镜像。')
        probe = ['docker', 'run', '--rm', '--pull=never', '--network=none', '--read-only',
                 '--cap-drop=ALL', '--security-opt=no-new-privileges', '--platform=linux/amd64']
        build = cls.read(pin, call(*probe, '--entrypoint=/usr/bin/cat', pin, '/opt/release.json'))
        require(call(*probe, pin, '--schema-version') == str(build.schema) and build.schema == 19,
                '镜像数据库结构与工具不兼容，请按对应版本的迁移说明处理。')
        return build


class Installation:
    def __init__(self, root, owner, fd):
        self.root, self.owner, self.fd = root, owner, fd
        self.env = private_file(root / '.env', owner.st_uid)
        pairs = [line.split('=', 1) for line in self.env.decode().splitlines()]
        fields = dict(pairs)
        require(len(fields) == len(pairs) and all(re.fullmatch(r'[A-Z][A-Z0-9_]*', k) for k in fields),
                '安装清单格式无效或有重复项。')
        self.project = fields['COMPOSE_PROJECT_NAME']
        self.pin = fields['CODEXONE_IMAGE']
        require(re.fullmatch(r'codexone-[0-9a-f]{24}', self.project) and PIN.fullmatch(self.pin),
                '安装标识或镜像引用无效。')
        for name in ('compose-install.py', 'compose.yaml'):
            private_file(root / name, owner.st_uid, 65536)
        config = json.loads(self.compose('config', '--format', 'json'))
        gateway = config['services']['gateway']
        require(config['name'] == self.project and gateway['image'] == self.pin
                and gateway.get('pull_policy') == 'never'
                and gateway['environment'].get('CODEXONE_LOCAL_CONTROL') == '/tmp/codexone-control',
                '请核对安装标识并使用与维护工具配套的 Compose 模板。')
        suffix = self.project[len('codexone-'):]
        self.gateway_user = gateway.get('user', '10001:10001')
        require(isinstance(self.gateway_user, str) and re.fullmatch(r'[0-9]+:[0-9]+', self.gateway_user),
                '无法确认数据卷访问身份。')
        self.volumes = {'/var/lib/codexone': 'codexone-data-' + suffix,
                        '/var/backups/codexone': 'codexone-backups-' + suffix}
        mounts = {v['target']: config['volumes'][v['source']]['name']
                  for v in gateway['volumes'] if v['type'] == 'volume'}
        require(mounts == self.volumes, '数据卷或备份卷与安装标识不匹配。')

    def compose(self, *args, timeout=45):
        return call(sys.executable, str(self.root / 'compose-install.py'), *args, timeout=timeout)

    def save(self, name, data):
        with tempfile.NamedTemporaryFile(dir=str(self.root), delete=False) as output:
            tmp = Path(output.name)
            try:
                if os.geteuid() == 0:
                    os.fchown(output.fileno(), self.owner.st_uid, self.owner.st_gid)
                output.write(data)
                output.flush()
                os.fsync(output.fileno())
                os.replace(tmp, self.root / name)
                os.fsync(self.fd)
            finally:
                try:
                    tmp.unlink()
                except FileNotFoundError:
                    pass

    def unchanged(self):
        require(private_file(self.root / '.env', self.owner.st_uid) == self.env,
                '维护期间安装清单发生变化。请在本机核对。')

    def select(self, pin):
        self.unchanged()
        updated, count = re.subn(rb'(?m)^CODEXONE_IMAGE=[^\r\n]+', b'CODEXONE_IMAGE=' + pin.encode(), self.env)
        require(count == 1 and len(updated) <= 4096, '镜像更新后清单无法通过校验。')
        self.save('.env', updated)
        self.env, self.pin = updated, pin

    def container(self):
        cid = self.compose('ps', '--all', '--quiet', 'gateway')
        require(re.fullmatch(r'[0-9a-f]{12,64}', cid), '未找到唯一的网关容器。')
        return cid

    def verify_container(self, cid, pin):
        fields = call('docker', 'inspect', '--format',
                      '{{.Config.Image}} {{.State.Status}} {{.State.StartedAt}} '
                      '{{range .Mounts}}{{if eq .Type "volume"}}{{.Destination}}={{.Name}} {{end}}{{end}}',
                      cid).split()
        require(len(fields) >= 3 and fields[0] == pin and
                dict(v.split('=', 1) for v in fields[3:]) == self.volumes,
                '运行镜像或挂载卷与清单不匹配。')
        return fields[1], fields[2]

    def same_instance(self, cid, build, started):
        self.unchanged()
        require(self.container() == cid and self.verify_container(cid, build.pin) == ('running', started),
                '维护过程中容器已被替换、停止或重启。请重新核对网关状态。')

    def ready(self, cid, build):
        state, started = self.verify_container(cid, build.pin)
        if state != 'running':
            raise Failed('网关没有运行。')
        meta = call('docker', 'exec', cid, 'cat', '/opt/release.json')
        require(Build.read(build.pin, meta) == build, '运行版本与预期不符。')
        for endpoint in ('18081/health/live', '18080/health/ready'):
            call('docker', 'exec', cid, 'curl', '--noproxy', '*', '-fsS', '--max-time', '2',
                 'http://127.0.0.1:' + endpoint, timeout=8)
        # Probes from different process lifetimes cannot jointly prove readiness.
        self.same_instance(cid, build, started)
        return started

    def start(self, build, seconds):
        self.unchanged()
        self.compose('run', '-T', '--no-deps', 'gateway', '--check-config')
        self.compose('up', '-d', '--no-deps', '--pull', 'never', '--force-recreate', 'gateway', timeout=120)
        cid = self.container()
        deadline = time.monotonic() + seconds
        while True:
            try:
                self.ready(cid, build)
                return
            except Failed:
                if time.monotonic() >= deadline:
                    raise Failed('网关未在期限内就绪。') from None
                time.sleep(1)

    @staticmethod
    def control(cid, flag):
        status = json.loads(call('docker', 'exec', cid, '/usr/local/bin/codexone', flag, timeout=8))
        require(isinstance(status, dict) and type(status.get('adminPaused')) is bool
                and type(status.get('hostPaused')) is bool
                and type(status.get('pending')) is int and status['pending'] >= 0,
                '无法确认排空状态。')
        return status

    def stop(self, cid, build, started, args):
        # Pulling and checking a target can take minutes. Do not adopt a new
        # process's start time after having checked the old one.
        self.same_instance(cid, build, started)
        help_text = call('docker', 'exec', cid, '/usr/local/bin/codexone', '--help')
        if '--drain-status' in help_text:
            before = self.control(cid, '--drain-status')
            require(not before['adminPaused'] and not before['hostPaused'],
                    '已有暂停标记。请先与维护发起方核对，工具不会解除已有暂停。')
            # Do not release a hold without a positive acknowledgement from this instance.
            status = self.control(cid, '--drain')
            require(status['hostPaused'], '宿主机暂停未确认，请检查排空状态。')
            try:
                deadline = time.monotonic() + args.timeout
                while True:
                    require(status['hostPaused'] and not status['adminPaused'], '暂停状态发生变化。')
                    if status['pending'] == 0:
                        break
                    require(time.monotonic() < deadline, '排空超时，未停止网关。')
                    time.sleep(1)
                    status = self.control(cid, '--drain-status')
                self.same_instance(cid, build, started)
            except Refused:
                self.same_instance(cid, build, started)
                self.control(cid, '--resume')
                raise
        else:
            require(args.traffic_stopped, '旧版无排空接口，请先停入口流量并确认在途请求结束，再传 --traffic-stopped。')
            self.same_instance(cid, build, started)
        # Docker CLI 26 uses --time and newer versions use --timeout. Both accept
        # -t -1 to wait for graceful exit without escalating SIGTERM to SIGKILL.
        try:
            call('docker', 'stop', '-t', '-1', cid, timeout=args.timeout + 60)
        except Refused:
            raise Refused('无法确认 docker stop 的结果，请先核对容器状态和已有暂停。') from None
        result = call('docker', 'inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', cid)
        require(result == 'exited 0', '网关未正常退出，停止操作并保留原库。')

    def snapshot(self):
        bundle = '/var/backups/codexone/upgrade-' + time.strftime('%Y%m%dT%H%M%SZ', time.gmtime()) + '-' + secrets.token_hex(5)
        for command in ('--backup', '--verify-backup'):
            self.unchanged()
            self.compose('run', '-T', '--no-deps', 'gateway', command, bundle, timeout=1800)
        print('离线备份及校验完成', bundle)
        return bundle

    def target(self, current, args):
        if args.action == 'backup' or (args.action == 'check' and not args.image):
            return None
        if args.action == 'rollback':
            previous = json.loads(private_file(self.root / LAST, self.owner.st_uid))
            require(previous['project'] == self.project and previous['current'] == self.pin,
                    '回退记录与当前安装或镜像不一致。')
            target = Build.inspect(previous['previous'])
        else:
            target = Build.inspect(args.image, pull=True)
        require(target.pin != current.pin and target.schema == current.schema,
                '请选择不同且兼容的发行镜像。')
        if args.action != 'rollback':
            require(version_key(target.version) > version_key(current.version), '请指定更高版本。回退请使用 rollback。')
        print('目标镜像已核对', target.version, target.revision, 'schema', target.schema)
        return target

    def finish(self):
        (self.root / PENDING).unlink()
        os.fsync(self.fd)

    def recover(self, old, new, args):
        # Never replace a running candidate without draining it. A stopped
        # previous container can still exist after a rejected configuration.
        cid = self.compose('ps', '--all', '--quiet', 'gateway')
        if cid:
            require(re.fullmatch(r'[0-9a-f]{12,64}', cid), '容器状态不确定，停止回退。')
            actual = call('docker', 'inspect', '--format', '{{.Config.Image}}', cid)
            require(actual in (old.pin, new.pin), '发现未预期的运行镜像，停止回退。')
            state, started = self.verify_container(cid, actual)
            if state == 'running':
                require(actual == new.pin, '原容器仍在运行，请核对。')
                self.stop(cid, new, started, args)
            else:
                require(state in ('created', 'exited'), '目标容器状态不确定，停止回退。')
        self.compatible_routes(old, old)
        self.clear_turn_state_handoff(old)
        self.select(old.pin)
        self.start(old, args.timeout)
        self.finish()

    def clear_turn_state_handoff(self, verified):
        # The stopped installation may be handed to an older gateway which
        # cannot consume snapshots. Do not let it leave one for a later upgrade.
        tool = ('docker', 'run', '--rm', '--pull=never', '--network=none', '--read-only',
                '--cap-drop=ALL', '--security-opt=no-new-privileges', '--platform=linux/amd64',
                '--user', self.gateway_user)
        volume = 'type=volume,src=' + self.volumes['/var/lib/codexone'] + ',dst=/var/lib/codexone'
        sqlite = ('--entrypoint=/usr/bin/sqlite3', verified.pin)
        path = '/var/lib/codexone/core.sqlite'
        exists = call(*tool, '--mount', volume + ',readonly', *sqlite, '-readonly', path,
                      "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='turn_state_handoff');")
        require(exists in ('0', '1'), '无法确认续接交接记录状态。')
        if exists == '1':
            call(*tool, '--mount', volume, *sqlite, path, 'DROP TABLE IF EXISTS turn_state_handoff;')

    def compatible_routes(self, target, current, cid=None):
        if target is None or target.groups:
            return
        sql = """SELECT EXISTS(SELECT 1 FROM model_directory d,
                 json_each(d.document,'$.accountForModel') j WHERE j.type='array')
                 OR EXISTS(SELECT 1 FROM model_directory_routes WHERE substr(account,1,1)='[');"""
        command = ('-readonly', '/var/lib/codexone/core.sqlite', sql)
        if cid:
            result = call('docker', 'exec', cid, '/usr/bin/sqlite3', *command)
        else:
            result = call('docker', 'run', '--rm', '--pull=never', '--network=none', '--read-only',
                          '--cap-drop=ALL', '--security-opt=no-new-privileges', '--platform=linux/amd64',
                          '--user', self.gateway_user, '--mount', 'type=volume,readonly,src=' + self.volumes['/var/lib/codexone']
                          + ',dst=/var/lib/codexone', '--entrypoint=/usr/bin/sqlite3', current.pin, *command)
        require(result == '0', '目标不支持多账号范围，请将所有模型（含停用项）改为自动或单选。')

    def execute(self, args):
        if os.path.lexists(self.root / PENDING):
            require(args.action == 'check', '存在未完成的镜像切换，请先核对 .codexone-pending.json。')
            print('检测到上次未完成的切换。')
        current = Build.inspect(self.pin)
        cid = self.container()
        try:
            started = self.ready(cid, current)
        except Failed:
            raise Refused('当前网关未就绪，请先核对健康检查、账号及已有暂停状态。') from None
        print('当前网关就绪', current.version, current.revision, 'schema', current.schema)
        target = self.target(current, args)
        self.compatible_routes(target, current, cid)
        if args.action == 'check':
            if target:
                self.same_instance(cid, current, started)
            return
        self.stop(cid, current, started, args)
        try:
            self.compatible_routes(target, current)
        except Refused:
            self.start(current, args.timeout)
            raise Refused('无法确认模型范围兼容，原镜像已重新就绪。') from None
        try:
            bundle = self.snapshot()
            if args.action == 'rollback':
                self.clear_turn_state_handoff(current)
        except Failed:
            self.start(current, args.timeout)
            raise Refused('维护准备、备份或校验失败，原镜像已重新就绪。') from None
        if target is None:
            self.start(current, args.timeout)
            print('原镜像已重新就绪。')
            return
        record = json.dumps(dict(project=self.project, previous=current.pin, current=target.pin,
                                 backup=bundle), sort_keys=True).encode() + b'\n'
        self.save(PENDING, record)
        self.select(target.pin)
        try:
            self.start(target, args.timeout)
        except Failed:
            self.recover(current, target, args)
            raise Refused('目标启动或验收失败，已切回原镜像并确认就绪。') from None
        self.save(LAST, record)
        self.finish()
        print('镜像切换完成，两端健康检查通过。', target.version)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('action', choices=['check', 'backup', 'upgrade', 'rollback'])
    parser.add_argument('--image', help='Verified immutable release digest or local image ID')
    parser.add_argument('--timeout', default=120, type=int, help='Drain and startup budgets in seconds')
    parser.add_argument('--traffic-stopped', action='store_true',
                        help='Legacy gateway only. Confirm ingress is isolated and all requests have finished.')
    args = parser.parse_args()
    if not 1 <= args.timeout <= 3600 or (args.action == 'upgrade' and not args.image) or (
            args.action in ('rollback', 'backup') and args.image):
        parser.error('Specify --image for upgrade only or a preflight check, and a timeout of 1..3600.')
    os.umask(0o077)
    try:
        with installation(Path(__file__).resolve().parent) as gateway:
            gateway.execute(args)
    except Refused as error:
        print(error, file=sys.stderr)
        return 1
    except (OSError, KeyError, TypeError, ValueError, KeyboardInterrupt):
        print('操作未确认完成。请核对安装清单、容器、暂停状态及切换记录，保留原卷。', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
