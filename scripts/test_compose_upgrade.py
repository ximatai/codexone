#!/usr/bin/env python3
"""Exercise a real, offline Compose switch on two locally available v19 images."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import time

from verify_installation import initialize, run


def docker(*args):
    return run(['docker', *args]).stdout.decode().strip()


@contextmanager
def isolated(root, image, *, ready):
    initialize(root, image)
    manifest = dict(line.split('=', 1) for line in (root / '.env').read_text().splitlines())
    project = manifest['COMPOSE_PROJECT_NAME']
    assert re.fullmatch('codexone-[0-9a-f]{24}', project)
    suffix = project.removeprefix('codexone-')
    volumes = {f'codexone-{role}-{suffix}' for role in ('data', 'backups')}
    assert not docker('volume', 'ls', '-q', '--filter', 'name=' + suffix)
    assert not docker('ps', '-aq', '--filter', 'label=com.docker.compose.project=' + project)

    template = root / 'compose.yaml'
    text = template.read_text().replace('network_mode: host', 'network_mode: none')
    if ready:
        # Ready without a subscription, an upstream listener or a routable interface.
        text = text.replace('CODEXONE_ACCOUNT_POOL_CONFIG:', 'CODEXONE_IDENTITY_CONFIG:')
        (root / 'secrets/pool.json').write_text(json.dumps(dict(
            managedKeys=True, namespace='synthetic', identity='i', reservedMicros=1,
            upstreamBaseURL='http://127.0.0.1:1/v1', models=[dict(
                id='synthetic-text', inputMicrosPerMillion=0, outputMicrosPerMillion=0,
                catalog=dict(baseInstructions='Synthetic fixture guidance'))])))
    template.write_text(text)
    compose = [sys.executable, str(root / 'compose-install.py')]
    config = json.loads(run([*compose, 'config', '--format', 'json']).stdout)
    assert config['name'] == project and set(config['services']) == {'gateway', 'init-data'}
    assert all(service['network_mode'] == 'none' and not service.get('ports')
               for service in config['services'].values())
    assert {v['name'] for v in config['volumes'].values()} == volumes

    def container():
        cid = run([*compose, 'ps', '--all', '--quiet', 'gateway']).stdout.decode().strip()
        assert re.fullmatch('[0-9a-f]{12,64}', cid)
        return cid

    try:
        run([*compose, 'up', '--pull', 'never', '-d'], timeout=120)
        cid = container()
        for _ in range(60):
            result = run(['docker', 'exec', cid, 'curl', '--silent', '--noproxy', '*',
                          '--max-time', '2', '-o', '/dev/null', '-w', '%{http_code}',
                          'http://127.0.0.1:18080/health/ready'], ok=False)
            if result.returncode == 0 and result.stdout == (b'200' if ready else b'503'):
                break
            time.sleep(1)
        else:
            raise AssertionError('Unexpected readiness on the isolated gateway')
        yield container
    finally:
        run([*compose, 'down', '--timeout', '60'], timeout=120)
        for volume in volumes.intersection(docker('volume', 'ls', '-q', '--filter', 'name=' + suffix).splitlines()):
            owner = docker('volume', 'inspect', '--format', '{{index .Labels "com.docker.compose.project"}}', volume)
            assert owner == project
            docker('volume', 'rm', volume)


def control(root, *args, refused=None):
    result = run([sys.executable, str(root / 'codexone-ctl.py'), *args], ok=False, timeout=240)
    for file in ('admin', 'master'):
        assert (root / 'secrets' / file).read_bytes() not in result.stdout + result.stderr
    if refused:
        assert result.returncode == 1 and refused.encode() in result.stderr, 'Unexpected maintenance result'
    else:
        assert result.returncode == 0, 'Unexpected failure during ' + args[0]
    assert not (root / '.codexone-pending.json').exists()
    return result.stdout.decode()


def api(root, cid, path, data=None):
    # Only curl's stdin contains the synthetic administrator token.
    settings = ['url = ' + json.dumps('http://127.0.0.1:18081/api/' + path),
                'header = ' + json.dumps('Authorization: Bearer ' + (root / 'secrets/admin').read_text())]
    if data is not None:
        settings.extend(['header = "Content-Type: application/json"', 'data = ' + json.dumps(json.dumps(data))])
    result = run(['docker', 'exec', '-i', cid, 'curl', '--silent', '--fail', '--max-time', '5',
                  '--noproxy', '*', '--config', '-'], data=('\n'.join(settings) + '\n').encode())
    return json.loads(result.stdout)


def fail_readiness(root, image):
    """Start the candidate on another loopback port, leaving its drain socket usable."""
    template = root / 'compose.yaml'
    text = template.read_text()
    project = dict(line.split('=', 1) for line in (root / '.env').read_text().splitlines())['COMPOSE_PROJECT_NAME']
    assert re.fullmatch('codexone-[0-9a-f]{24}', project)
    # The Compose expansion selects only this image. Preserve CLI arguments for
    # configuration checks and backups, and let the old gateway listen normally.
    script = ('if [ "${CODEXONE_IMAGE}" = "$$0" ]; then export CODEXONE_DATA_PORT=18082; fi; '
              'exec /usr/local/bin/codexone "$$@"')
    entry = json.dumps(['/bin/sh', '-ec', script, image])
    assert text.count('  gateway:\n') == 1
    template.write_text(text.replace('  gateway:\n', '  gateway:\n    entrypoint: ' + entry + '\n'))
    try:
        with ThreadPoolExecutor(max_workers=1) as worker:
            switch = worker.submit(control, root, 'upgrade', '--image', image, '--traffic-stopped',
                                   '--timeout', '15', refused='已切回原镜像并确认就绪')
            observed = False
            while not switch.done():
                cid = docker('ps', '-q', '--filter', 'label=com.docker.compose.project=' + project,
                             '--filter', 'label=com.docker.compose.service=gateway',
                             '--filter', 'label=com.docker.compose.oneoff=False')
                if cid and run(['docker', 'exec', cid, 'curl', '-fsS', '--noproxy', '*', '--max-time', '2',
                                'http://127.0.0.1:18082/health/ready'], ok=False).returncode == 0:
                    assert docker('inspect', '--format', '{{.Config.Image}}', cid) == image
                    observed = True
                    break
                time.sleep(.5)
            switch.result()
            assert observed, 'Did not observe the candidate running before recovery'
    finally:
        template.write_text(text)


def verify(previous, image):
    with tempfile.TemporaryDirectory(prefix='codexone-switch-') as directory:
        empty = Path(directory) / 'empty'
        with isolated(empty, image, ready=False) as container:
            original = container()
            control(empty, 'check', refused='当前网关未就绪')
            assert container() == original
            assert api(empty, original, 'runtime/maintenance')['schemaVersion'] == 19
            print('PASS unready preflight left the running container intact', flush=True)

        root = Path(directory) / 'compatible'
        with isolated(root, previous, ready=True) as container:
            original = container()
            env = (root / '.env').read_bytes()
            key = api(root, original, 'keys', dict(principal='synthetic-install', models=['synthetic-text'],
                                                   limits=dict(tokens=1000000, active=2)))['key']['id']

            def check(pin):
                assert (root / '.env').read_bytes() == env.replace(previous.encode(), pin.encode())
                assert [item['id'] for item in api(root, container(), 'keys')['keys']] == [key]
                record = json.loads((root / '.codexone-rollback.json').read_bytes())
                assert record['current'] == pin and record['previous'] == (previous if pin == image else image)
                assert record['backup'].startswith('/var/backups/codexone/upgrade-')
                docker('exec', container(), 'test', '-d', record['backup'])
                return record

            control(root, 'check', '--image', image)
            control(root, 'upgrade', '--image', image, refused='--traffic-stopped')
            assert container() == original and (root / '.env').read_bytes() == env
            print('PASS legacy gateway requires explicit traffic isolation', flush=True)
            control(root, 'upgrade', '--image', image, '--traffic-stopped')
            record = check(image)
            status = api(root, container(), 'runtime/maintenance')
            assert status['drain'] == dict(adminPaused=False, hostPaused=False, pending=0)
            assert status['version'] in control(root, 'check')
            print('PASS upgrade, checked backup, Key and runtime status', flush=True)
            active = container()

            def command(flag):
                return json.loads(docker('exec', active, '/usr/local/bin/codexone', flag))

            assert command('--drain')['hostPaused']
            control(root, 'backup', refused='当前网关未就绪')
            assert container() == active and command('--drain-status')['hostPaused']
            assert not command('--resume')['hostPaused']
            print('PASS existing host hold survived a refused backup', flush=True)
            control(root, 'backup')
            assert check(image) == record
            control(root, 'rollback')
            restored = check(previous)
            assert restored['backup'] != record['backup']
            print('PASS host drain, standalone backup and same-volume rollback', flush=True)
            fail_readiness(root, image)
            control(root, 'check')
            assert check(previous) == restored
            print('PASS failed candidate readiness recovered the old image, config, Key and rollback record', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--previous', required=True, help='Locally cached pre-drain GHCR digest or local image ID')
    parser.add_argument('--image', required=True, help='Newer local immutable image ID')
    args = parser.parse_args()
    if not __debug__:
        parser.error('Run with assertions enabled')
    context = docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}')
    assert context.startswith('unix://') and os.environ.get('DOCKER_HOST', context).startswith('unix://'), \
        'Use a local Docker Engine'
    assert re.fullmatch(r'(?:ghcr\.io/ximatai/codexone@)?sha256:[0-9a-f]{64}', args.previous)
    assert re.fullmatch('sha256:[0-9a-f]{64}', args.image)
    for pin in (args.previous, args.image):
        assert docker('image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', pin) == 'linux/amd64'
    verify(args.previous, args.image)


if __name__ == '__main__':
    main()
