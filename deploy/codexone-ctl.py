#!/usr/bin/env python3
"""Check and switch a private CodexOne Compose installation without restoring its data."""

import argparse
from contextlib import contextmanager
import fcntl
from http.client import HTTPException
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
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

REPO = 'ximatai/codexone'
REPO_ID = '1439502307'
IMAGE = 'ghcr.io/' + REPO
DIGEST = re.compile(r'sha256:[0-9a-f]{64}')
REVISION = re.compile(r'[0-9a-f]{40}')
PIN = re.compile(r'(?:' + re.escape(IMAGE) + r'@)?' + DIGEST.pattern)
VERSION = re.compile(r'([01])\.([0-9]{2})\.([1-9][0-9]{0,8})(?:-rc\.([1-9][0-9]{0,8}))?')
PENDING = '.codexone-pending.json'
LAST = '.codexone-rollback.json'
AUTO_ATTEMPT = '.codexone-auto-upgrade-attempt.json'

# Keep a signal handler as PID 1 for these one-off commands. The offline
# operation is a child and can receive SIGTERM even with the default handler.
BACKUP_ENTRYPOINT = (
    '/usr/local/bin/codexone "$@" & child=$!; '
    """trap 'kill -TERM "$child" 2>/dev/null; wait "$child"; exit 143' TERM; """
    'wait "$child"'
)


class Refused(Exception):
    """Only constant, operator-safe messages may reach the terminal."""


class TimedOut(Refused):
    """The Docker client stopped waiting; the daemon may still be acting."""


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
        raise TimedOut('命令超时，结果未确认。请先核对容器及维护任务状态。') from None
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


def public_file(url, limit):
    request = Request(url, headers={'User-Agent': 'CodexOne maintenance'})
    try:
        with urlopen(request, timeout=15) as response:
            final = urlsplit(response.geturl())
            require(final.scheme == 'https' and final.hostname in (
                'github.com', 'api.github.com', 'raw.githubusercontent.com',
                'objects.githubusercontent.com', 'release-assets.githubusercontent.com'),
                '发布文件重定向到非预期地址。')
            data = response.read(limit + 1)
    except (OSError, HTTPException):
        raise Refused('无法读取 GitHub 发布文件，请检查宿主网络或 GitHub API 限额。') from None
    require(len(data) <= limit, '公开发布文件超过允许的大小。')
    return data.decode()


class Release(NamedTuple):
    pin: str
    version: str
    revision: str

    @classmethod
    def latest(cls, current):
        release = json.loads(public_file(f'https://api.github.com/repos/{REPO}/releases/latest', 256 * 1024))
        tag = release['tag_name']
        require(isinstance(tag, str) and tag.startswith('v') and VERSION.fullmatch(tag[1:]) and '-rc.' not in tag
                and release['draft'] is False and release['prerelease'] is False,
                '无法确认最新正式版。')
        version = tag[1:]
        if version_key(version) <= version_key(current.version):
            print('当前已是最新正式版或更高版本。')
            return None

        candidate = cls.official(version)
        changelog = public_file(f'https://raw.githubusercontent.com/{REPO}/{candidate.revision}/CHANGELOG.md', 1024 * 1024)
        # Only the attested commit's section for this exact version can authorize an edge.
        sections = re.split(r'^## ', changelog, flags=re.MULTILINE)[1:]
        candidates = [section for section in sections
                      if re.match(re.escape(version) + r'(?=$|[ （(\[])', section)]
        require(len(candidates) == 1, '无法确认目标版本的升级说明。')
        notes = candidates[0].split('\n### ')
        upgrade_notes = [note for note in notes[1:] if note.startswith('升级注意\n')]
        if len(upgrade_notes) != 1 or re.findall(
                r'^<!-- auto-upgrade-from: ([^\r\n]+) -->$', upgrade_notes[0], re.M) != [current.version]:
            print(f'最新正式版 {version} 未声明从当前版本自动升级。请阅读升级说明并使用显式镜像流程。')
            return None
        return candidate

    @classmethod
    def official(cls, version):
        require(VERSION.fullmatch(version) and '-rc.' not in version, '请先用显式镜像流程切换到正式版。')
        tag = 'v' + version
        base = f'https://github.com/{REPO}/releases/download/{tag}'
        digest = public_file(base + '/image-digest.txt', 128).strip()
        revision = public_file(base + '/source-revision.txt', 64).strip()
        require(DIGEST.fullmatch(digest) and REVISION.fullmatch(revision), '发布摘要或源码版本无效。')
        pin = f'{IMAGE}@{digest}'
        try:
            gh_version = re.match(r'gh version (\d+)\.(\d+)\.(\d+)(?= |$)', call('gh', '--version'))
            require(gh_version and tuple(map(int, gh_version.groups())) >= (2, 102, 0),
                    '此操作需要 GitHub CLI 2.102.0 或更新版本。')
        except OSError:
            raise Refused('请先安装 GitHub CLI 2.102.0 或更新版本。') from None
        try:
            envelope = json.loads(public_file(
                f'https://api.github.com/repos/{REPO}/attestations/{digest}', 2 * 1024 * 1024))
            bundles = [entry['bundle'] for entry in envelope['attestations']]
            require(bundles, '正式镜像没有公开来源证明。')
            # The API supplies the bundle, not trust roots. Refresh the standard
            # trust roots through GitHub CLI and verify signed certificate identity.
            trusted_root = call('gh', 'attestation', 'trusted-root', timeout=90)
            with tempfile.TemporaryDirectory(prefix='codexone-attestation-') as directory:
                root_file = Path(directory) / 'trusted-root.jsonl'
                bundle_file = Path(directory) / 'bundles.jsonl'
                root_file.write_text(trusted_root + '\n', encoding='utf-8')
                bundle_file.write_text(''.join(json.dumps(bundle) + '\n' for bundle in bundles),
                                       encoding='utf-8')
                verified = json.loads(call(
                    'gh', 'attestation', 'verify', 'oci://' + pin, '--repo', REPO,
                    '--bundle', str(bundle_file), '--custom-trusted-root', str(root_file),
                    '--cert-identity', f'https://github.com/{REPO}/.github/workflows/release.yml@refs/tags/{tag}',
                    '--source-ref', 'refs/tags/' + tag, '--source-digest', revision,
                    '--deny-self-hosted-runners', '--format', 'json', timeout=120))
            require(any(entry['verificationResult']['signature']['certificate'].get(
                'sourceRepositoryIdentifier') == REPO_ID for entry in verified),
                '签名证书中的仓库 ID 与正式仓库不一致。')
        except (OSError, Refused, KeyError, TypeError, ValueError):
            raise Refused('镜像来源证明未通过，请检查宿主 gh、网络和发行来源。') from None
        return cls(pin, version, revision)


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
                and REVISION.fullmatch(data.get('revision', ''))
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

    def transport_file(self):
        path = self.root / 'secrets' / 'pool.json'
        uid, gid = (int(value) for value in self.gateway_user.split(':', 1))
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                and not info.st_mode & 0o077 and info.st_uid == uid
                and info.st_size <= 65536,
                '账号池配置权限、所有者或大小异常。')
        raw = path.read_bytes()
        require(len(raw) <= 65536, '账号池配置超过允许的大小。')
        try:
            data = json.loads(raw.decode())
        except (UnicodeDecodeError, ValueError):
            raise Refused('账号池配置不是有效 JSON。') from None
        require(isinstance(data, dict), '账号池配置格式无效。')
        return path, uid, gid, raw, data

    def write_transport_file(self, path, uid, gid, raw):
        with tempfile.NamedTemporaryFile(dir=str(path.parent), delete=False) as output:
            temporary = Path(output.name)
            try:
                if os.geteuid() == 0:
                    os.fchown(output.fileno(), uid, gid)
                os.fchmod(output.fileno(), 0o600)
                output.write(raw)
                output.flush()
                os.fsync(output.fileno())
                os.replace(temporary, path)
                directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(directory)
                finally:
                    os.close(directory)
            finally:
                try:
                    temporary.unlink()
                except FileNotFoundError:
                    pass

    def change_transport(self, args, current, cid, started):
        path, uid, gid, original, config = self.transport_file()
        previous = config.get('upstreamTransport', 'http')
        require(previous in ('http', 'websocket'), '账号池传输配置无效。')
        if previous == args.upstream_transport:
            print('上游传输已经是', previous)
            return
        if not self.stop(cid, current, started, args):
            return
        try:
            bundle = self.snapshot()
            backup = path.with_name(path.name + '.before-transport-' + time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())
                                    + '-' + secrets.token_hex(5))
            self.write_transport_file(backup, uid, gid, original)
            config['upstreamTransport'] = args.upstream_transport
            updated = (json.dumps(config, ensure_ascii=False, indent=2) + '\n').encode()
            require(len(updated) <= 65536, '更新后的账号池配置超过允许的大小。')
            self.write_transport_file(path, uid, gid, updated)
            self.start(current, args.timeout)
        except Refused:
            try:
                self.write_transport_file(path, uid, gid, original)
                self.start(current, args.timeout)
            except Refused:
                raise Refused('传输切换失败且原网关未能自动恢复，请保留现场核对。') from None
            raise Refused('传输切换失败，已恢复原配置和网关。') from None
        print('上游传输切换完成', previous, '->', args.upstream_transport, '备份', bundle)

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

    @staticmethod
    def idle_control(cid, flag):
        try:
            return json.loads(call('docker', 'exec', cid, '/usr/local/bin/codexone', flag, timeout=8))
        except ValueError:
            raise Refused('无法解析网关空闲维护应答。') from None

    def idle_revision(self, cid):
        revision = self.idle_control(cid, '--idle-status')
        require(revision is None or (type(revision) is int and 0 <= revision < 2**64),
                '无法确认网关空闲状态。')
        return revision

    def clear_auto_attempt(self):
        try:
            (self.root / AUTO_ATTEMPT).unlink()
            os.fsync(self.fd)
        except FileNotFoundError:
            pass

    def auto_phase(self, current, target, owner, phase):
        self.save(AUTO_ATTEMPT, json.dumps(dict(previous=current.pin, target=target.pin,
                                               owner=owner, phase=phase)).encode() + b'\n')

    def claim_idle(self, cid, build, started, target, owner):
        revision = self.idle_revision(cid)
        for _ in range(4):
            if revision is None:
                break
            time.sleep(15)
            self.same_instance(cid, build, started)
            if self.idle_revision(cid) != revision:
                revision = None
        if revision is None:
            print('观察期间网关有活动或暂停，本轮跳过。')
            return False
        self.auto_phase(build, target, owner, 'claim-idle')
        self.same_instance(cid, build, started)
        acquired = self.idle_control(cid, f'--drain-if-idle={owner}:{revision}')
        require(type(acquired) is bool, '空闲暂停结果未知。网关会在租约到期后恢复准入。')
        if not acquired:
            self.clear_auto_attempt()
            print('空闲判定后网关状态已变化，本轮跳过。')
        return acquired

    def stop(self, cid, build, started, args, idle_target=None, owner=None):
        # Pulling and checking a target can take minutes. Do not adopt a new
        # process's start time after having checked the old one.
        self.same_instance(cid, build, started)
        help_text = call('docker', 'exec', cid, '/usr/local/bin/codexone', '--help')
        if '--drain-status' in help_text:
            if idle_target:
                if '--idle-status' not in help_text:
                    print('当前网关尚不支持原子空闲暂停。请先手动升级。')
                    return False
                try:
                    if not self.claim_idle(cid, build, started, idle_target, owner):
                        return False
                except Refused:
                    self.same_instance(cid, build, started)
                    self.idle_control(cid, f'--release-idle-drain={owner}')
                    raise
                began = time.monotonic()
            else:
                before = self.control(cid, '--drain-status')
                require(not before['adminPaused'] and not before['hostPaused'],
                        '已有暂停标记。请先与维护发起方核对，工具不会解除已有暂停。')
                status = self.control(cid, '--drain')
                require(status['hostPaused'], '宿主机暂停未确认，请检查排空状态。')
            try:
                if idle_target:
                    status = self.control(cid, '--drain-status')
                deadline = time.monotonic() + args.timeout
                while True:
                    require(status['hostPaused'] and not status['adminPaused'], '暂停状态发生变化。')
                    if status['pending'] == 0:
                        break
                    require(time.monotonic() < deadline, '排空超时，未停止网关。')
                    time.sleep(1)
                    status = self.control(cid, '--drain-status')
                self.same_instance(cid, build, started)
                if idle_target:
                    self.auto_phase(build, idle_target, owner, 'stop')
                    require(self.idle_control(cid, f'--check-idle-drain={owner}') is True
                            and time.monotonic() - began < 30, '空闲暂停已失效，本次不会停止网关。')
            except Refused:
                self.same_instance(cid, build, started)
                if idle_target:
                    self.idle_control(cid, f'--release-idle-drain={owner}')
                else:
                    self.control(cid, '--resume')
                raise
        else:
            if idle_target:
                print('当前网关尚不支持原子空闲暂停。请先手动升级。')
                return False
            require(args.traffic_stopped, '旧版无排空接口，请先停入口流量并确认在途请求结束，再传 --traffic-stopped。')
            self.same_instance(cid, build, started)
        # Docker CLI 26 uses --time and newer versions use --timeout. Both accept
        # -t -1 to wait for graceful exit without escalating SIGTERM to SIGKILL.
        try:
            call('docker', 'stop', '-t', '-1', cid, timeout=min(args.timeout + 60, 180) if idle_target else args.timeout + 60)
        except Refused:
            raise Refused('无法确认 docker stop 的结果，请先核对容器状态和已有暂停。') from None
        result = call('docker', 'inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', cid)
        require(result == 'exited 0', '网关未正常退出，停止操作并保留原库。')
        return True

    def verify_data_volume_idle(self):
        data = self.volumes['/var/lib/codexone']
        require(not call('docker', 'ps', '--quiet', '--filter', 'volume=' + data),
                '数据卷仍有运行容器，保留现场等待人工核对。')

    def stop_timed_out_backup(self, name, payload):
        cid = call('docker', 'ps', '--all', '--quiet', '--filter', f'name=^/{name}$')
        require(re.fullmatch(r'[0-9a-f]{12,64}', cid), '无法确认超时的备份容器，保留现场等待人工核对。')
        labels = json.loads(call('docker', 'inspect', '--format', '{{json .Config.Labels}}', cid))
        require(labels.get('com.docker.compose.project') == self.project
                and labels.get('com.docker.compose.service') == 'gateway'
                and labels.get('com.docker.compose.oneoff', '').lower() == 'true'
                and json.loads(call('docker', 'inspect', '--format', '{{json .Config.Cmd}}', cid)) == payload,
                '备份容器与安装或本次命令不匹配。')
        status, _ = self.verify_container(cid, self.pin)
        require(status in ('running', 'exited'), '备份容器状态不明，保留现场等待人工核对。')
        if status == 'running':
            call('docker', 'stop', '-t', '-1', cid, timeout=120)
        self.verify_data_volume_idle()

    def snapshot(self, owner=None):
        bundle = '/var/backups/codexone/upgrade-' + time.strftime('%Y%m%dT%H%M%SZ', time.gmtime()) + '-' + secrets.token_hex(5)
        for command in ('--backup', '--verify-backup'):
            self.unchanged()
            args = ['run', '-T', '--no-deps']
            payload = [command, bundle]
            if owner:
                name = f'{self.project}-{command[2:]}-{owner}'
                args.extend(('--name', name, '--entrypoint=/bin/sh'))
                payload = ['-c', BACKUP_ENTRYPOINT, 'codexone-backup', *payload]
            try:
                self.compose(*args, 'gateway', *payload, timeout=1800)
            except TimedOut:
                if not owner:
                    raise
                self.stop_timed_out_backup(name, payload)
                raise Failed('已确认超时备份容器停止。') from None
        print('离线备份及校验完成', bundle)
        return bundle

    def verify_current_release(self, current):
        official = Release.official(current.version)
        require(current.revision == official.revision, '当前镜像源码与正式发行不一致。')
        if current.pin != official.pin:
            call('docker', 'pull', '--platform', 'linux/amd64', official.pin, timeout=600)
            configured = call('docker', 'image', 'inspect', '--format', '{{.Id}}', current.pin)
            published = call('docker', 'image', 'inspect', '--format', '{{.Id}}', official.pin)
            require(DIGEST.fullmatch(configured) and configured == published,
                    '当前镜像与正式发行不一致，请使用显式镜像流程。')

    def target(self, current, args):
        if args.action == 'backup' or (args.action == 'check' and not args.image):
            return None
        if args.action == 'rollback':
            previous = json.loads(private_file(self.root / LAST, self.owner.st_uid))
            require(previous['project'] == self.project and previous['current'] == self.pin,
                    '回退记录与当前安装或镜像不一致。')
            target = Build.inspect(previous['previous'])
        elif args.action in ('check-latest', 'upgrade-latest', 'auto-upgrade'):
            if args.action == 'check-latest':
                self.verify_current_release(current)
            release = Release.latest(current)
            if release is None:
                return None
            if args.action != 'check-latest':
                self.verify_current_release(current)
            target = Build.inspect(release.pin, pull=True)
            require(target.version == release.version and target.revision == release.revision,
                    '镜像版本或源码与已验证发布不一致。')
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
            if state == 'restarting' and actual == new.pin:
                # Disable the retry loop first. A process that starts concurrently
                # must go through ordinary drain; the restarting state has no live process.
                call('docker', 'update', '--restart=no', cid)
                state, started = self.verify_container(cid, actual)
                if state == 'restarting':
                    call('docker', 'stop', '-t', '-1', cid, timeout=120)
                    state, _ = self.verify_container(cid, actual)
                    require(state == 'exited', '未确认崩溃候选已停止。')
            if state == 'running':
                require(actual == new.pin, '原容器仍在运行，请核对。')
                self.stop(cid, new, started, args)
            else:
                require(state in ('created', 'exited'), '目标容器状态不确定，停止回退。')
        self.verify_data_volume_idle()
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
        self.verify_data_volume_idle()
        # SQLite may need to initialize WAL shared memory even for a read-only
        # connection. Keep the database itself read-only for the probe.
        exists = call(*tool, '--mount', volume, *sqlite, '-readonly', path,
                      "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name IN ('turn_state_handoff','session_affinity_handoff'));")
        require(exists in ('0', '1'), '无法确认续接交接记录状态。')
        if exists == '1':
            call(*tool, '--mount', volume, *sqlite, path, 'BEGIN IMMEDIATE; DROP TABLE IF EXISTS turn_state_handoff; '
                 'DROP TABLE IF EXISTS session_affinity_handoff; COMMIT;')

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
            self.verify_data_volume_idle()
            result = call('docker', 'run', '--rm', '--pull=never', '--network=none', '--read-only',
                          '--cap-drop=ALL', '--security-opt=no-new-privileges', '--platform=linux/amd64',
                          '--user', self.gateway_user, '--mount', 'type=volume,src=' + self.volumes['/var/lib/codexone']
                          + ',dst=/var/lib/codexone', '--entrypoint=/usr/bin/sqlite3', current.pin, *command)
        require(result == '0', '目标不支持多账号范围，请将所有模型（含停用项）改为自动或单选。')

    def execute(self, args):
        automatic = args.action == 'auto-upgrade'
        latest = args.action in ('check-latest', 'upgrade-latest', 'auto-upgrade')
        if os.path.lexists(self.root / PENDING):
            require(args.action in ('check', 'check-latest'), '存在未完成的镜像切换，请先核对 .codexone-pending.json。')
            print('检测到上次未完成的切换。')
        if automatic and os.path.lexists(self.root / AUTO_ATTEMPT):
            raise Refused('上次自动升级需要人工核对，请检查 .codexone-auto-upgrade-attempt.json。')
        current = Build.inspect(self.pin)
        cid = self.container()
        if automatic:
            help_text = call('docker', 'exec', cid, '/usr/local/bin/codexone', '--help')
            if '--idle-status' not in help_text:
                print('当前网关尚不支持原子空闲暂停。请先手动升级。')
                return
            if self.idle_revision(cid) is None:
                print('网关有在途请求或已有暂停，本轮跳过。')
                return
        try:
            started = self.ready(cid, current)
        except Failed:
            raise Refused('当前网关未就绪，请先核对健康检查、账号及已有暂停状态。') from None
        print('当前网关就绪', current.version, current.revision, 'schema', current.schema)
        if args.action == 'transport':
            self.change_transport(args, current, cid, started)
            return
        target = self.target(current, args)
        self.compatible_routes(target, current, cid)
        if args.action in ('check', 'check-latest') or (latest and target is None):
            if target:
                self.same_instance(cid, current, started)
            return
        owner = secrets.token_hex(16) if automatic else None
        if not self.stop(cid, current, started, args, idle_target=target if automatic else None, owner=owner):
            return
        try:
            self.compatible_routes(target, current)
        except Refused:
            self.start(current, args.timeout)
            raise Refused('无法确认模型范围兼容，原镜像已重新就绪。') from None
        if automatic:
            self.auto_phase(current, target, owner, 'backup')
        try:
            bundle = self.snapshot(owner)
            if args.action == 'rollback':
                self.clear_turn_state_handoff(current)
        except Failed:
            if automatic:
                self.verify_data_volume_idle()
            self.start(current, args.timeout)
            raise Refused('维护准备、备份或校验失败，原镜像已重新就绪。') from None
        if target is None:
            self.start(current, args.timeout)
            print('原镜像已重新就绪。')
            return
        record = json.dumps(dict(project=self.project, previous=current.pin, current=target.pin,
                                 backup=bundle), sort_keys=True).encode() + b'\n'
        self.save(PENDING, record)
        if automatic:
            self.auto_phase(current, target, owner, 'start-target')
        self.select(target.pin)
        try:
            self.start(target, args.timeout)
        except Failed:
            self.recover(current, target, args)
            raise Refused('目标启动或验收失败，已切回原镜像并确认就绪。') from None
        self.save(LAST, record)
        self.finish()
        if automatic or args.action == 'upgrade-latest':
            self.clear_auto_attempt()
        print('镜像切换完成，两端健康检查通过。', target.version)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('action', choices=['check', 'check-latest', 'backup', 'upgrade', 'upgrade-latest',
                                           'auto-upgrade', 'rollback', 'transport'])
    parser.add_argument('--image', help='Verified immutable release digest or local image ID')
    parser.add_argument('--timeout', default=120, type=int, help='Drain and startup budgets in seconds')
    parser.add_argument('--traffic-stopped', action='store_true',
                        help='Legacy gateway only. Confirm ingress is isolated and all requests have finished.')
    parser.add_argument('--upstream-transport', choices=['http', 'websocket'],
                        help='Target upstream transport for the transport action.')
    args = parser.parse_args()
    if (not 1 <= args.timeout <= 3600 or (args.action == 'upgrade' and not args.image)
            or (args.image and args.action not in ('check', 'upgrade'))
            or (args.action == 'transport' and not args.upstream_transport)
            or (args.upstream_transport and args.action != 'transport')
            or (args.traffic_stopped and args.action not in ('upgrade', 'backup', 'rollback'))):
        parser.error('Specify --image for upgrade, --upstream-transport for transport, or a preflight check.')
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
