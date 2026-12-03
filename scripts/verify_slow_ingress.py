#!/usr/bin/env python3
"""Real loopback HTTP: paced unbuffered-style ingress, timeout/end races and JSON errors."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import select
import socket
import sqlite3
import tempfile
import threading
import time

from verify_protocol import TOKEN, start, stop, dump_gateway_failure
from verify_json_order import wire, EVENT


DROP_INPUT = 'synthetic-drop-before-headers'


class Provider(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *_):
        pass

    def do_POST(self):
        self.close_connection = True
        document = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        with self.server.guard:
            self.server.calls += 1
        if document['input'] == DROP_INPUT:
            return
        body = wire(EVENT['response'])
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def request_head(length, chunked=False):
    framing = 'Transfer-Encoding: chunked' if chunked else f'Content-Length: {length}'
    return (f'POST /v1/responses HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {TOKEN}\r\n'
            f'Content-Type: application/json\r\n{framing}\r\nConnection: close\r\n\r\n').encode()


def read_reply(peer):
    response = http.client.HTTPResponse(peer)
    response.begin()
    assert response.getheader('Content-Type').startswith('application/json')
    document = json.loads(response.read())
    return response.status, document


def paced(port, chunked):
    body = wire(dict(model='synthetic-order', input='x' * (12 * 1024 * 1024), stream=False))
    with socket.create_connection(('127.0.0.1', port), timeout=20) as peer:
        peer.sendall(request_head(len(body), chunked))
        begin = time.monotonic()
        for offset in range(0, len(body), 128 * 1024):
            part = body[offset:offset + 128 * 1024]
            peer.sendall((f'{len(part):x}\r\n'.encode() + part + b'\r\n') if chunked else part)
            time.sleep(.12)
        if chunked:
            peer.sendall(b'0\r\n\r\n')
        status, document = read_reply(peer)
        assert status == 200 and document['status'] == 'completed', (status, document)
        assert time.monotonic() - begin > 10


def end_race(port, delay):
    body = wire(dict(model='synthetic-order', input='synthetic-race', stream=False))
    with socket.create_connection(('127.0.0.1', port), timeout=15) as peer:
        peer.sendall(request_head(len(body)) + body[:-1])
        time.sleep(delay)
        try:
            peer.sendall(body[-1:])
        except OSError:
            pass  # A complete 408 can already be queued before the close reaches the sender.
        status, document = read_reply(peer)
        assert status in (200, 408), (status, document)
        if status == 408:
            assert document['error']['code'] == 'request_body_timeout'
        return status


def stalled(port, length, timeout, *, chunked=False):
    with socket.create_connection(('127.0.0.1', port), timeout=timeout) as peer:
        peer.sendall(request_head(length, chunked) + (b'1\r\n{\r\n' if chunked else b'{'))
        begin = time.monotonic()
        status, document = read_reply(peer)
        assert status == 408 and document['error']['code'] == 'request_body_timeout'
        return time.monotonic() - begin


def progressing_until_timeout(port, length):
    with socket.create_connection(('127.0.0.1', port), timeout=5) as peer:
        peer.sendall(request_head(length) + b'{')
        begin = time.monotonic()
        while not select.select([peer], [], [], .2)[0]:
            assert time.monotonic() - begin < 5, 'Upload exceeded configured total deadline'
            peer.sendall(b' ')
        status, document = read_reply(peer)
        assert status == 408 and document['error']['code'] == 'request_body_timeout'
        assert 2.5 <= time.monotonic() - begin < 5


def configured_idle(binary, root, config, server):
    root.mkdir()
    settings = json.loads(config.read_text())
    settings['requestBodyIdleTimeoutSeconds'] = 1
    settings['requestBodyTotalTimeoutSeconds'] = 3
    config = root / 'identity.json'
    config.write_text(json.dumps(settings))
    config.chmod(0o600)
    process, ports = start(binary, config, root, http_body_staging=True)
    calls = server.calls
    try:
        # Small bodies stay in memory; known lengths above 8 MiB use staging.
        for length in (1024, 32 * 1024 * 1024):
            assert .9 <= stalled(ports['data'], length, timeout=5) < 5
        assert .9 <= stalled(ports['data'], 0, timeout=5, chunked=True) < 5
        with ThreadPoolExecutor(max_workers=2) as workers:
            list(workers.map(lambda length: progressing_until_timeout(ports['data'], length),
                             (1024, 32 * 1024 * 1024)))
        assert server.calls == calls
        with sqlite3.connect(root / 'state/core.sqlite') as db:
            assert db.execute('SELECT COUNT(*) FROM attempts').fetchone() == (0,)
        process.terminate()
        process.wait(10)
        logs = process.stdout.read()
        diagnostics = [line for line in logs.splitlines() if b'Request body read timed out ' in line]
        expected = {
            (b'idle', b'at_most_16_mib'),
            (b'idle', b'24_to_32_mib'),
            (b'idle', b'unknown'),
            (b'total', b'at_most_16_mib'),
            (b'total', b'24_to_32_mib'),
        }
        assert len(diagnostics) == len(expected), diagnostics
        for reason, declared in expected:
            fields = (b'timeout_reason=' + reason
                      + b' received_size_bucket=at_most_16_mib body_started=true'
                      + b' declared_size_bucket=' + declared)
            assert sum(fields in line for line in diagnostics) == 1, diagnostics
    except BaseException:
        dump_gateway_failure(process)
        raise
    finally:
        stop(process)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--binary', type=Path, required=True)
    args = parser.parse_args()
    server = ThreadingHTTPServer(('127.0.0.1', 0), Provider)
    server.daemon_threads = True
    server.calls, server.guard = 0, threading.Lock()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    with tempfile.TemporaryDirectory(prefix='codexone-slow-ingress-') as directory:
        root = Path(directory)
        config = root / 'identity.json'
        config.write_text(json.dumps(dict(principal='synthetic', keyID='synthetic-key',
            namespace='synthetic', identity='synthetic-account',
            keySHA256=hashlib.sha256(TOKEN.encode()).hexdigest(), reservedMicros=1,
            models=[dict(id='synthetic-order', inputMicrosPerMillion=0, outputMicrosPerMillion=0)],
            upstreamBaseURL=f'http://127.0.0.1:{server.server_port}/v1', upstreamTransport='http')))
        config.chmod(0o600)
        process = None
        logs = b''
        try:
            process, ports = start(str(args.binary.resolve()), config, root)
            process.gateway_redactions += ('synthetic-race', DROP_INPUT)
            port = ports['data']
            with ThreadPoolExecutor(max_workers=4) as workers:
                jobs = [workers.submit(paced, port, chunked) for chunked in (False, True)]
                for job in jobs:
                    job.result()
                assert server.calls == 2
                timeout = workers.submit(stalled, port, 32 * 1024 * 1024, 25)
                races = list(workers.map(lambda delay: end_race(port, delay), (11, 20.0, 20.2)))
                assert races[0] == 200, 'Default timeout did not allow an 11-second pause'
                assert 19.5 <= timeout.result() < 23
            expected = 2 + races.count(200)
            assert server.calls == expected
            # Partial-body cancellation must return the 32 MiB lease before a large healthy request.
            with socket.create_connection(('127.0.0.1', port), timeout=5) as peer:
                peer.sendall(request_head(32 * 1024 * 1024) + b'{')
            time.sleep(.2)
            body = wire(dict(model='synthetic-order', input='x' * (20 * 1024 * 1024), stream=False))
            with socket.create_connection(('127.0.0.1', port), timeout=20) as peer:
                peer.sendall(request_head(len(body)) + body)
                assert read_reply(peer)[0] == 200
            expected += 1
            # A provider disconnect before HTTP response headers preserves unknown.
            body = wire(dict(model='synthetic-order', input=DROP_INPUT, stream=False))
            with socket.create_connection(('127.0.0.1', port), timeout=10) as peer:
                peer.sendall(request_head(len(body)) + body)
                status, document = read_reply(peer)
                assert status == 502 and document['error']['code'] == 'execution_indeterminate'
                request_id = document['error']['request_id']
            expected += 1
            deadline = time.monotonic() + 5
            while True:
                with sqlite3.connect(root / 'state/core.sqlite') as db:
                    rows = db.execute('SELECT state,usage_json,outcome_json,request_id FROM attempts ORDER BY rowid').fetchall()
                if len(rows) == expected and all(row[0] != 'intent' for row in rows):
                    break
                assert time.monotonic() < deadline, rows
                time.sleep(.02)
            assert server.calls == expected == len(rows), (server.calls, expected, rows)
            assert all(row[0] == 'settled' for row in rows[:-1])
            state, usage, outcome, recorded_id = rows[-1]
            assert state == 'unknown' and usage is None
            assert json.loads(outcome)['failure'] == 'indeterminate' and recorded_id == request_id
            process.terminate(); process.wait(10)
            logs = process.stdout.read()
            causes = 0
            for line in logs.splitlines():
                fields = line.split()
                if b'request_id=' + request_id.encode() not in fields:
                    continue
                # Count the fixed per-backend cause on the request that failed.
                if b'Protocol request rejected' in line and b'code=execution_indeterminate' in fields:
                    causes += b'cause=remoteConnectionClosed' in fields
                elif b'Upstream failed before first event' in line and b'stage=http_request' in fields:
                    causes += b'cause=upstream_response_headers_incomplete' in fields
            assert causes == 1, 'Missing or repeated bounded disconnect cause for the 502 request'
            assert all(marker.encode() not in logs for marker in (TOKEN, 'synthetic-race', DROP_INPUT))
            print('PASS: paced uploads, 11s pause recovery, default 20s 408, timeout/end races, cancellation/budget release, unmapped cause, single dispatch and ledger')
            configured_idle(str(args.binary.resolve()), root / 'configured', config, server)
            print('PASS: configured idle/total timeouts, ordinary/staged/chunked size diagnostics, no dispatch or attempt')
        except BaseException:
            if process:
                dump_gateway_failure(process, output=logs)
            raise
        finally:
            if process:
                stop(process)
            server.shutdown(); server.server_close()


if __name__ == '__main__':
    main()
