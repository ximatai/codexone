#!/usr/bin/env python3
"""Bounded RFC6455 socket fixtures. No external account, client settings, or dependencies."""
import base64
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import sqlite3
import struct
import tempfile
import threading
import time
from uuid import UUID
import argparse
from verify_protocol import GatewayLogs, TOKEN, connect, start, stop, latest, dump_gateway_failure
from verify_protocol import TERMINAL_CASES, terminal_events, fetch_stream_terminal, verify_stream_terminals


BURST_COUNT = 96
TIMING = 'responsesapi.websocket_timing'
# Shape from the pinned upstream v0.170.0 client_websockets.rs integration test.
TIMING_METRICS = dict(type=TIMING, timing_metrics=dict(
    responses_duration_excl_engine_and_client_tool_time_ms=12,
    engine_service_total_ms=45, engine_iapi_ttft_total_ms=31,
    engine_service_ttft_total_ms=34, engine_iapi_tbt_across_engine_calls_ms=22,
    engine_service_tbt_across_engine_calls_ms=26))
# Independent synthetic extension. These member names only have protocol meaning at the root.
TIMING_EXTENSION = dict(type=TIMING, scope='logical_turn', critical_path=dict(
    scope='response', coverage='complete', engine_wall_ms=43, inference_residual_total_ms=None),
    transport_extension=[dict(response={'headers': ['synthetic'], 'usage': 2},
                              output=['synthetic telemetry'], safety_buffering=False)])
TOOL = dict(type='function', name='synthetic_lookup', parameters={'type': 'object'})
TOOLS = [TOOL, dict(type='namespace', name='synthetic_namespace', description='Synthetic namespace', tools=[TOOL])]
TOOL_OUTPUT = [
    dict(type='function_call', id='fc_top', call_id='call_top', name=TOOL['name'], arguments='{}'),
    dict(type='function_call', id='fc_namespaced', call_id='call_namespaced', name=TOOL['name'],
         namespace='synthetic_namespace', arguments='{}'),
]
def exact(sock, size):
    data = bytearray()
    while len(data) < size:
        part = sock.recv(size - len(data))
        if not part:
            raise EOFError()
        data.extend(part)
    return bytes(data)


def apply_mask(data, key):
    # Whole-message XOR: per-byte masking takes seconds at the gateway's body limits.
    mask = (key * (len(data) // 4 + 1))[:len(data)]
    return (int.from_bytes(data, 'little') ^ int.from_bytes(mask, 'little')).to_bytes(len(data), 'little')


def send(sock, value, *, masked=False, opcode=1, fin=True, rsv1=False, maximum_bytes=524288):
    data = json.dumps(value).encode() if not isinstance(value, bytes) else value
    assert len(data) <= maximum_bytes
    header = bytes([(128 if fin else 0) | (64 if rsv1 else 0) | opcode])
    flag = 128 if masked else 0
    if len(data) < 126:
        header += bytes([flag | len(data)])
    elif len(data) < 65536:
        header += bytes([flag | 126]) + struct.pack('!H', len(data))
    else:
        header += bytes([flag | 127]) + struct.pack('!Q', len(data))
    if masked:
        key = os.urandom(4)
        header += key
        data = apply_mask(data, key)
    sock.sendall(header + data)


def receive(sock, *, masked=False):
    first, second = exact(sock, 2)
    assert bool(second & 128) == masked
    length = second & 127
    if length == 126:
        length = struct.unpack('!H', exact(sock, 2))[0]
    elif length == 127:
        length = struct.unpack('!Q', exact(sock, 8))[0]
    assert length <= (34603008 if masked else 8388608)
    key = exact(sock, 4) if masked else None
    data = exact(sock, length)
    if key:
        data = apply_mask(data, key)
    return first & 15, data


class WebSocketHandshakeRejected(AssertionError):
    def __init__(self, header):
        super().__init__(header[:100])
        self.status = int(header.split(b' ', 2)[1])


def dial(port, path='/v1/responses', authorized=True, extension_offer=False, token=TOKEN, headers=None, timeout=5,
         *, expected_max_message_bytes=None, response_headers=None):
    sock = socket.create_connection(('127.0.0.1', port), timeout=timeout)
    try:
        key = base64.b64encode(os.urandom(16)).decode()
        auth = 'Authorization: Bearer ' + token + '\r\n' if authorized else ''
        auth += ''.join(f'{name}: {value}\r\n' for name, value in (headers or {}).items())
        extensions = 'Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n' if extension_offer else ''
        sock.sendall((f'GET {path} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {key}\r\n' + auth + extensions + '\r\n').encode())
        header = bytearray()
        while not header.endswith(b'\r\n\r\n'):
            header.extend(exact(sock, 1))
            assert len(header) < 16384
        if b' 101 ' not in header:
            raise WebSocketHandshakeRejected(bytes(header))
        expected = base64.b64encode(hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest())
        assert expected.lower() in header.lower()
        assert b'sec-websocket-extensions:' not in header.lower()
        if expected_max_message_bytes is not None:
            prefix = b'x-codex-websocket-max-message-bytes:'
            limits = [line[len(prefix):].strip() for line in header.lower().split(b'\r\n')
                      if line.startswith(prefix)]
            assert limits == [str(expected_max_message_bytes).encode()], limits
        if response_headers is not None:
            for line in header.decode('ascii').splitlines()[1:]:
                if line:
                    name, value = line.split(':', 1)
                    response_headers[name.lower()] = value.strip()
        return sock
    except BaseException:
        sock.close()
        raise


class Provider(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *_args):
        pass

    def do_GET(self):
        assert self.path == '/v1/responses'
        assert self.headers.get('Authorization') is None
        assert self.headers.get('X-Synthetic-Secret') is None
        key = self.headers['Sec-WebSocket-Key']
        accept = base64.b64encode(hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
        self.send_response(101)
        self.send_header('Upgrade', 'websocket')
        self.send_header('Connection', 'Upgrade')
        self.send_header('Sec-WebSocket-Accept', accept)
        self.end_headers()
        with self.server.guard:
            self.server.connections += 1
            connection = self.server.connections
        pending = None
        try:
            while True:
                opcode, data = receive(self.connection, masked=True)
                if opcode == 8:
                    return
                assert opcode == 1
                create = json.loads(data)
                assert create['type'] == 'response.create' and 'stream' not in create
                with self.server.guard:
                    self.server.calls += 1
                    index = self.server.calls
                    self.server.last_create = (connection, create)
                if create['input'] == 'stall':
                    self.server.stalled.set()
                    self.connection.settimeout(15)
                    if self.connection.recv(1) == b'':
                        self.server.cancelled.set()
                    return
                if create['input'] == 'close-gated':
                    self.server.close_ready.set()
                    assert self.server.close_release.wait(4)
                    send(self.connection, b'\x03\xe8', opcode=8)
                    return
                if create['input'] == 'abrupt':
                    return
                previous = create.get('previous_response_id')
                if previous:
                    assert previous.startswith(f'resp_{connection}_'), 'Connection context was switched'
                response = {'id': f'resp_{connection}_{index}', 'status': 'completed', 'output': [],
                            'usage': {'input_tokens': 5, 'output_tokens': 3, 'input_tokens_details': {'cached_tokens': 0}}}
                if create['input'] in ('idle-close', 'terminal-eof'):
                    response['output'] = [dict(
                        type='message', id=f'msg_{index}', role='assistant', status='completed',
                        content=[dict(type='output_text', text=f'Synthetic reply {index}', annotations=[])])]
                if create['input'] == 'tool-namespaces':
                    assert create['tools'] == TOOLS
                    response['output'] = TOOL_OUTPUT
                warmup = create.get('generate') is False
                timed_warmup = warmup and getattr(self.server, 'warmup_timing', False)
                if warmup:
                    response['output'] = None
                    response['usage'] = None
                lane = {'stream_id': create['stream_id']} if 'stream_id' in create else {}
                if create['input'] == 'invalid-upstream-lane':
                    lane = {'stream_id': 'invalid lane'}
                if isinstance(create['input'], str) and create['input'] in TERMINAL_CASES:
                    for event in terminal_events(create['input'], response['id']):
                        send(self.connection, {**event, **lane})
                    continue
                if timed_warmup:
                    send(self.connection, {**TIMING_METRICS, **lane})
                send(self.connection, {'type': 'response.created', 'response': {**response, 'status': 'in_progress', 'usage': None}, **lane})
                if timed_warmup:
                    send(self.connection, {**TIMING_EXTENSION, **lane})
                    send(self.connection, {'type': TIMING, 'duration_ms': 1.25, **lane})
                if create['input'] == 'barrier-failure':
                    # Keep this fixture free of terminal evidence regardless of CPU scheduling.
                    # The failed binding must close the upstream before any ID can be exposed.
                    self.connection.settimeout(5)
                    assert receive(self.connection, masked=True)[0] == 8
                    return
                if create['input'] in ('multi-slow', 'mixed-known'):
                    pending = (lane, response)
                    continue
                if create['input'] == 'mixed-unknown':
                    assert pending is not None
                    for item_index in range(3):
                        item = {'id': f'msg_{connection}_{index}_{item_index}', 'type': 'message', 'role': 'assistant',
                                'content': [{'type': 'output_text', 'text': 'synthetic queue', 'annotations': []}]}
                        send(self.connection, {'type': 'response.output_item.added', 'item': item, **pending[0]})
                    send(self.connection, {'type': 'response.completed', 'response': pending[1], **pending[0]})
                    return
                if create['input'] == 'consumer-burst':
                    for sequence in range(BURST_COUNT):
                        send(self.connection, dict(type='response.output_text.delta',
                            response_id=response['id'], sequence_number=sequence,
                            item_id='msg_synthetic', output_index=0, content_index=0,
                            delta='x' * 4096))
                        if sequence == 7:
                            self.server.burst_started.set()
                time.sleep(0.02)
                send(self.connection, {'type': 'response.completed', 'response': response, **lane})
                if create['input'] == 'multi-fast' and pending:
                    time.sleep(0.1)
                    send(self.connection, {'type': 'response.completed', 'response': pending[1], **pending[0]})
                    pending = None
                if create['input'] == 'duplicate-terminal':
                    send(self.connection, {'type': 'response.completed', 'response': response})
                if create['input'] == 'trailing-event':
                    send(self.connection, {'type': 'response.output_text.delta', 'delta': 'OLD_TURN_TRAILING_SYNTHETIC'})
                if create['input'] == 'idle-close':
                    time.sleep(.05)
                    send(self.connection, b'\x03\xe8', opcode=8)
                    return
                if create['input'] == 'terminal-eof':
                    return
        except (EOFError, ConnectionResetError, BrokenPipeError, TimeoutError):
            self.server.cancelled.set()
        finally:
            self.close_connection = True


def turn(sock, value):
    send(sock, {'type': 'response.create', **value}, masked=True)
    events = []
    while True:
        opcode, data = receive(sock)
        assert opcode == 1
        event = json.loads(data)
        events.append(event)
        if event['type'] in ('response.completed', 'response.failed', 'response.incomplete', 'error'):
            return events
        assert len(events) < 20


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', type=Path, required=True)
    args = parser.parse_args()
    provider = ThreadingHTTPServer(('127.0.0.1', 0), Provider)
    provider.daemon_threads = True
    provider.guard = threading.Lock()
    provider.calls = provider.connections = 0
    provider.last_create = None
    provider.close_ready = threading.Event()
    provider.close_release = threading.Event()
    provider.stalled = threading.Event()
    provider.cancelled = threading.Event()
    provider.burst_started = threading.Event()
    thread = threading.Thread(target=provider.serve_forever, daemon=True)
    thread.start()
    try:
        with tempfile.TemporaryDirectory(prefix='codexone-ws-') as temporary:
            directory = Path(temporary)
            config = directory / 'identity.json'
            config.write_text(json.dumps({'principal': 'synthetic-principal', 'keyID': 'synthetic-key',
                'keySHA256': hashlib.sha256(TOKEN.encode()).hexdigest(), 'namespace': 'synthetic-provider',
                'identity': 'synthetic-account', 'reservedMicros': 10, 'executionTimeoutSeconds': 2,
                'models': [{'id': 'synthetic-text', 'inputMicrosPerMillion': 1000000, 'outputMicrosPerMillion': 1000000}],
                'upstreamBaseURL': f'http://127.0.0.1:{provider.server_port}/v1', 'upstreamTransport': 'websocket'}))
            config.chmod(0o600)
            process, ports = start(str(args.binary.resolve()), config, directory)
            logs = GatewayLogs(process)
            output = b''
            db = directory / 'state/core.sqlite'
            try:
                with dial(ports['data'], extension_offer=True, expected_max_message_bytes=12 * 1024 * 1024) as downstream:
                    send(downstream, {'type': 'response.create', 'model': 'synthetic-text', 'input': 'forbidden compression'}, masked=True, rsv1=True)
                    try:
                        assert receive(downstream)[0] == 8
                    except (EOFError, ConnectionResetError):
                        pass
                assert provider.connections == 0
                with sqlite3.connect(db) as connection:
                    assert connection.execute('SELECT COUNT(*) FROM attempts').fetchone()[0] == 0
                print('PASS: extension offer is declined without negotiation; unnegotiated RSV frames close before dispatch')
                private_close_upgrade = {}
                with dial(ports['data'], response_headers=private_close_upgrade) as downstream:
                    private_close = struct.pack('!H', 4321) + b'synthetic-private-close'
                    send(downstream, private_close, masked=True, opcode=8)
                    assert receive(downstream) == (8, private_close)
                # A local handshake must not open a provider socket.
                handshake = {}
                with dial(ports['data'], extension_offer=True, response_headers=handshake) as downstream:
                    time.sleep(0.05)
                    assert provider.connections == 0
                    send(downstream, b'synthetic-ping', masked=True, opcode=9)
                    assert receive(downstream) == (10, b'synthetic-ping')
                    request = json.dumps({'type': 'response.create', 'model': 'synthetic-text', 'input': 'first', 'store': False}).encode()
                    send(downstream, request[:20], masked=True, fin=False)
                    send(downstream, request[20:], masked=True, opcode=0)
                    first = json.loads(receive(downstream)[1])
                    completed = json.loads(receive(downstream)[1])
                    assert first['type'] == 'response.created' and completed['type'] == 'response.completed'
                    assert latest(db, 'settled')['inputTokens'] == 5
                    events = turn(downstream, {'model': 'synthetic-text', 'input': 'next', 'previous_response_id': completed['response']['id']})
                    assert events[-1]['type'] == 'response.completed' and provider.connections == 1
                    # Queue two turns while the first is still in progress; the default lane is FIFO.
                    for prompt in ('queued-first', 'queued-second'):
                        send(downstream, {'type': 'response.create', 'model': 'synthetic-text', 'input': prompt}, masked=True)
                    ids = []
                    for _ in range(4):
                        event = json.loads(receive(downstream)[1])
                        if event['type'] == 'response.completed':
                            ids.append(int(event['response']['id'].rsplit('_', 1)[1]))
                    assert len(ids) == 2 and ids[1] == ids[0] + 1
                with dial(ports['data']) as downstream:
                    send(downstream, {'type': 'response.create', 'stream_id': 'lane_a', 'model': 'synthetic-text', 'input': 'multi-slow'}, masked=True)
                    first = json.loads(receive(downstream)[1])
                    assert first['stream_id'] == 'lane_a' and first['type'] == 'response.created'
                    send(downstream, {'type': 'response.create', 'stream_id': 'lane_a', 'model': 'synthetic-text', 'input': 'queued-next'}, masked=True)
                    send(downstream, {'type': 'response.create', 'stream_id': 'lane_b', 'model': 'synthetic-text', 'input': 'multi-fast'}, masked=True)
                    completed = []
                    for _ in range(5):
                        event = json.loads(receive(downstream)[1])
                        assert event['type'] != 'error', event
                        if event['type'] == 'response.completed':
                            completed.append((event['stream_id'], event['response']['id']))
                    assert [lane for lane, _ in completed] == ['lane_b', 'lane_a', 'lane_a']
                    assert len(set(response for _, response in completed)) == 3
                print('PASS: a blocked lane permits another lane to complete; same-lane queued turns stay FIFO with response ownership')
                for _ in range(3):
                    with sqlite3.connect(db) as connection:
                        mark = connection.execute('SELECT coalesce(max(rowid),0) FROM attempts').fetchone()[0]
                    with dial(ports['data']) as downstream:
                        send(downstream, {'type': 'response.create', 'stream_id': 'known', 'model': 'synthetic-text', 'input': 'mixed-known'}, masked=True)
                        assert json.loads(receive(downstream)[1])['type'] == 'response.created'
                        send(downstream, {'type': 'response.create', 'stream_id': 'unknown', 'model': 'synthetic-text', 'input': 'mixed-unknown'}, masked=True)
                        try:
                            for _ in range(12):
                                opcode, _data = receive(downstream)
                                if opcode == 8:
                                    break
                        except (EOFError, ConnectionResetError):
                            pass
                    deadline = time.monotonic() + 5
                    while time.monotonic() < deadline:
                        with sqlite3.connect(db) as connection:
                            rows = connection.execute('SELECT state,usage_json FROM attempts WHERE rowid>?', (mark,)).fetchall()
                        if len(rows) == 2 and all(state != 'intent' for state, _ in rows):
                            break
                        time.sleep(0.02)
                    assert sorted(state for state, _ in rows) == ['settled', 'unknown'], rows
                    for state, usage in rows:
                        if state == 'settled':
                            assert json.loads(usage)['inputTokens'] == 5
                        else:
                            assert usage is None
                invalid_lane_upgrade = {}
                with dial(ports['data'], response_headers=invalid_lane_upgrade) as downstream:
                    events = turn(downstream, {'model': 'synthetic-text', 'input': 'invalid-upstream-lane'})
                    assert events[-1]['error']['code'] == 'invalid_upstream_lane'
                    assert events[-1]['error']['type'] == 'server_error'
                    assert receive(downstream) == (8, b'\x03\xe8')
                print('PASS: one lane EOF cannot erase another queued terminal; malformed provider lane is a server error')
                for timed in (False, True):
                    provider.warmup_timing = timed
                    with dial(ports['data']) as downstream:
                        events = turn(downstream, {'model': 'synthetic-text', 'input': 'warmup', 'generate': False})
                        types = [event['type'] for event in events]
                        if timed:
                            assert types == [TIMING, 'response.created', TIMING, TIMING, 'response.completed'], types
                            assert events[0] == TIMING_METRICS
                            assert events[2] == TIMING_EXTENSION
                            assert events[3] == {'type': TIMING, 'duration_ms': 1.25}
                        else:
                            assert types == ['response.created', 'response.completed'], types
                        assert all(event['response']['output'] is None
                                   for event in events if event['type'] != TIMING)
                        assert latest(db, 'unknown') is None
                        with sqlite3.connect(db) as connection:
                            warmup = connection.execute("""
                                SELECT json_extract(admission_json,'$.mode'),state,
                                       json_extract(outcome_json,'$.kind'),usage_json
                                FROM attempts ORDER BY rowid DESC LIMIT 1
                            """).fetchone()
                        assert warmup == ('warmup', 'unknown', 'succeeded', None), warmup
                        previous = events[-1]['response']['id']
                        events = turn(downstream, {'model': 'synthetic-text', 'input': 'post-warmup', 'previous_response_id': previous})
                        assert events[-1]['type'] == 'response.completed'
                        assert latest(db, 'settled')['inputTokens'] == 5
                print('PASS: WS generate:false preserves null output and its own persisted mode; absent usage stays unknown; same-socket continuation works')
                print('PASS: known warmup timing is delivered in order before and after response.created')
                print('PASS: warmup preserves nested timing_metrics and opaque telemetry fields in their original envelope')
                for streaming in (False, True):
                    status, body = connect(ports['data'], 'POST', '/v1/responses', {'model': 'synthetic-text', 'input': 'bridge', 'stream': streaming})
                    assert status == 200 and b'completed' in body
                    assert latest(db, 'settled')['estimatedMicros'] == 8
                print('PASS: native handshake is local; masking/fragmentation/ping; same-socket continuation; HTTP JSON/SSE to WS bridges')
                connections = provider.connections
                with dial(ports['data']) as downstream:
                    verify_stream_terminals(db, provider, lambda prompt: turn(
                        downstream, {'model': 'synthetic-text', 'input': prompt}))
                    assert turn(downstream, {'model': 'synthetic-text', 'input': 'continue'})[-1]['type'] == 'response.completed'
                    assert latest(db, 'settled')['outputTokens'] == 3
                assert provider.connections == connections + 1
                verify_stream_terminals(db, provider, lambda prompt: fetch_stream_terminal(ports['data'], prompt))
                for prompt in ('terminal-after-output', 'terminal-interrupted'):
                    before = provider.calls
                    status, body = connect(ports['data'], 'POST', '/v1/responses',
                                           {'model': 'synthetic-text', 'input': prompt})
                    document = json.loads(body)
                    assert status == 200 and provider.calls == before + 1
                    assert document == terminal_events(prompt, document['id'])[-1]['response']
                    assert latest(db, 'settled')['outputTokens'] == 3
                print('PASS: native WS and HTTP bridges retain failed/incomplete terminals and settle once')
                before = provider.calls
                with sqlite3.connect(db) as connection:
                    mark = connection.execute('SELECT max(rowid) FROM attempts').fetchone()[0]
                with dial(ports['data']) as downstream:
                    send(downstream, dict(type='response.create', model='synthetic-text',
                                         input='consumer-burst'), masked=True)
                    assert provider.burst_started.wait(4), 'Fixture did not start the burst'
                    # Resume draining even if normal backpressure stalls the provider.
                    time.sleep(0.05)
                    assert json.loads(receive(downstream)[1])['type'] == 'response.created'
                    for sequence in range(BURST_COUNT):
                        opcode, data = receive(downstream)
                        event = json.loads(data)
                        assert opcode == 1 and event['type'] == 'response.output_text.delta'
                        assert event['sequence_number'] == sequence and event['delta'] == 'x' * 4096
                    assert json.loads(receive(downstream)[1])['type'] == 'response.completed'
                    assert latest(db, 'settled')['inputTokens'] == 5
                assert provider.calls == before + 1
                with sqlite3.connect(db) as connection:
                    rows = connection.execute('SELECT state,usage_json FROM attempts WHERE rowid>?', (mark,)).fetchall()
                assert len(rows) == 1 and rows[0][0] == 'settled'
                assert json.loads(rows[0][1])['outputTokens'] == 3
                tool_request = dict(model='synthetic-text', input='tool-namespaces', tools=TOOLS)
                with dial(ports['data']) as downstream:
                    assert turn(downstream, tool_request)[-1]['response']['output'] == TOOL_OUTPUT
                for streaming in (False, True):
                    status, body = connect(ports['data'], 'POST', '/v1/responses',
                                           {**tool_request, 'stream': streaming})
                    assert status == 200
                    if streaming:
                        completed = [event['response'] for line in body.splitlines()
                                     if line.startswith(b'data: {')
                                     if (event := json.loads(line[6:]))['type'] == 'response.completed']
                        assert len(completed) == 1
                        result = completed[0]
                    else:
                        result = json.loads(body)
                    assert result['output'] == TOOL_OUTPUT
                print('PASS: paused consumer receives ordered provider burst and terminal; tool namespaces survive WS and HTTP bridges')
                for prompt in ('idle-close', 'terminal-eof'):
                    with sqlite3.connect(db) as connection:
                        before = connection.execute('SELECT COUNT(*) FROM attempts').fetchone()[0]
                        mark = connection.execute('SELECT max(rowid) FROM attempts').fetchone()[0]
                        rejected_before = connection.execute('SELECT COUNT(*) FROM request_diagnostics').fetchone()[0]
                        unknown_before = connection.execute('SELECT COUNT(*) FROM attempts WHERE state="unknown"').fetchone()[0]
                    count = provider.calls
                    with dial(ports['data']) as downstream:
                        terminal = turn(downstream, {'model': 'synthetic-text', 'input': prompt})[-1]
                        assert terminal['type'] == 'response.completed'
                        # A create sent after EOF but before consuming the close cannot dispatch.
                        time.sleep(.15)
                        send(downstream, {'type': 'response.create', 'model': 'synthetic-text', 'input': 'late'}, masked=True)
                        assert receive(downstream) == (8, b'\x03\xe8')
                    with sqlite3.connect(db) as connection:
                        assert connection.execute('SELECT COUNT(*) FROM attempts').fetchone()[0] == before + 1
                        assert connection.execute('SELECT COUNT(*) FROM attempts WHERE state="unknown"').fetchone()[0] == unknown_before
                        assert connection.execute('SELECT COUNT(*) FROM request_diagnostics').fetchone()[0] == rejected_before
                    assert provider.calls == count + 1
                    first_connection, first_create = provider.last_create
                    assert first_create['input'] == prompt
                    [reply] = terminal['response']['output']
                    assert reply['role'] == 'assistant'
                    [content] = reply['content']
                    assert content['type'] == 'output_text' and content['text']
                    history = [
                        {'role': 'user', 'content': prompt},
                        {'role': 'assistant', 'content': content['text']},
                        {'role': 'user', 'content': 'synthetic continuation'},
                    ]
                    with dial(ports['data']) as downstream:
                        assert turn(downstream, {'model': 'synthetic-text', 'input': history})[-1]['type'] == 'response.completed'
                        assert provider.calls == count + 2
                        reconnect_connection, reconnect_create = provider.last_create
                        assert reconnect_connection != first_connection
                        assert reconnect_create['input'] == history and 'previous_response_id' not in reconnect_create
                        latest(db, 'settled')
                    with sqlite3.connect(db) as connection:
                        rows = connection.execute(
                            'SELECT state,usage_json FROM attempts WHERE rowid>? ORDER BY rowid', (mark,)
                        ).fetchall()
                    assert [(state, json.loads(usage)['inputTokens'], json.loads(usage)['outputTokens'])
                            for state, usage in rows] == [('settled', 5, 3), ('settled', 5, 3)]
                for multi in (False, True):
                    provider.close_ready.clear(); provider.close_release.clear()
                    with sqlite3.connect(db) as connection:
                        mark = connection.execute('SELECT coalesce(max(rowid),0) FROM attempts').fetchone()[0]
                    count = provider.calls
                    with dial(ports['data']) as downstream:
                        if multi:
                            assert turn(downstream, {'stream_id': 'idle', 'model': 'synthetic-text', 'input': 'first'})[-1]['type'] == 'response.completed'
                        create = {'type': 'response.create', 'stream_id': 'busy', 'model': 'synthetic-text', 'input': 'close-gated'}
                        send(downstream, create, masked=True)
                        assert provider.close_ready.wait(3)
                        # This is owned by the same-lane queue, before upstream EOF.
                        send(downstream, {**create, 'input': 'queued'}, masked=True)
                        time.sleep(.05)
                        provider.close_release.set()
                        # Cross EOF/consumer cancellation while the connection owner is unwinding.
                        for _ in range(2):
                            send(downstream, {**create, 'input': 'closing-race'}, masked=True)
                        for _ in range(8):
                            opcode, data = receive(downstream)
                            if opcode == 8:
                                assert data == b'\x03\xe8'
                                break
                        else: raise AssertionError('No normal close after active EOF')
                        deadline = time.monotonic() + 5
                        while time.monotonic() < deadline:
                            with sqlite3.connect(db) as connection:
                                rows = connection.execute('SELECT state FROM attempts WHERE rowid>?', (mark,)).fetchall()
                            if sorted(row[0] for row in rows) == (['settled', 'unknown'] if multi else ['unknown']):
                                break
                            time.sleep(.02)
                        else: raise AssertionError(rows)
                    assert provider.calls == count + (2 if multi else 1)
                print('PASS: idle close frame/TCP EOF sends 1000; fresh connection works; queued/late creates never dispatch; active/multi-lane EOF keeps unknown without replay')
                with dial(ports['data'], '/backend-api/codex/responses',
                          expected_max_message_bytes=12 * 1024 * 1024) as downstream:
                    events = turn(downstream, {'model': 'synthetic-text', 'input': 'terminal-eof'})
                    assert events[-1]['type'] == 'response.completed'
                    assert latest(db, 'settled')['inputTokens'] == 5
                for prompt in ('duplicate-terminal', 'trailing-event'):
                    with sqlite3.connect(db) as connection:
                        before = connection.execute('SELECT count(*) FROM attempts WHERE state="settled"').fetchone()[0]
                    with dial(ports['data']) as downstream:
                        events = turn(downstream, {'model': 'synthetic-text', 'input': prompt})
                        assert events[-1]['type'] == 'response.completed'
                        time.sleep(0.1)
                        # Identified late events are delivered outside attempts; unidentified output stays dropped.
                        if prompt == 'duplicate-terminal':
                            assert json.loads(receive(downstream)[1])['type'] == 'response.completed'
                        events = turn(downstream, {'model': 'synthetic-text', 'input': 'new-turn'})
                        assert events[-1]['type'] == 'response.completed', events
                        assert 'OLD_TURN_TRAILING_SYNTHETIC' not in json.dumps(events)
                    latest(db, 'settled')
                    with sqlite3.connect(db) as connection:
                        after = connection.execute('SELECT count(*) FROM attempts WHERE state="settled"').fetchone()[0]
                    assert after == before + 2, 'An old terminal settled a different turn'
                with dial(ports['data']) as downstream:
                    count = provider.calls
                    events = turn(downstream, {'model': 'synthetic-text', 'input': 'unknown-ref', 'previous_response_id': 'unknown-synthetic-response'})
                    assert events[-1]['error']['code'] == 'unknown_or_ambiguous_object'
                    assert events[-1]['error']['type'] == 'invalid_request_error'
                    assert provider.calls == count
                print('PASS: duplicate terminals and trailing events cannot cross turns or settle a new attempt; rejection errors preserve classification')
                status, body = connect(ports['data'], 'POST', '/v1/responses', {'model': 'synthetic-text', 'input': 'abrupt', 'stream': True})
                assert status in (200, 502) and b'completed' not in body
                assert latest(db, 'unknown') is None
                count = provider.calls
                with dial(ports['data']) as downstream:
                    send(downstream, {'type': 'response.cancel'}, masked=True)
                    try:
                        receive(downstream)
                    except (EOFError, ConnectionResetError):
                        pass
                assert provider.calls == count
                print('PASS: terminal plus provider EOF keeps evidence; abrupt close stays unknown; unsupported controls do not dispatch')
                provider.cancelled.clear()
                with dial(ports['data']) as downstream:
                    send(downstream, {'type': 'response.create', 'model': 'synthetic-text', 'input': 'stall'}, masked=True)
                    assert provider.stalled.wait(3)
                assert provider.cancelled.wait(12)
                latest(db, 'unknown')
                # Include an accepted socket whose HTTP/upgrade head never completes at shutdown.
                pending = socket.create_connection(('127.0.0.1', ports['data']), timeout=5)
                pending.sendall(b'GET /v1/responses HTTP/1.1\r\n')
                process.terminate()
                assert process.wait(timeout=8) == 0
                try:
                    assert pending.recv(1) == b''
                except ConnectionResetError:
                    # A close with an unread partial HTTP head may surface as TCP RST.
                    pass
                finally:
                    pending.close()
                output = logs.read()
                assert TOKEN.encode() not in output and temporary.encode() not in output
                log_lines = output.decode().splitlines()
                private_close_id = private_close_upgrade['x-request-id']
                [private_close_log] = [line for line in log_lines if line.startswith(
                    f'Responses WebSocket session ended connection_id={private_close_id} ')]
                assert private_close_log.endswith(' socket_end=application_close close_write=None'), private_close_log
                assert b'synthetic-private-close' not in output
                invalid_lane_id = invalid_lane_upgrade['x-request-id']
                [close_log] = [line for line in log_lines if line.startswith(
                    f'Responses WebSocket session ended connection_id={invalid_lane_id} ')]
                assert close_log.endswith(' close_write=Some(Ok(()))'), close_log
                connection_id = handshake['x-request-id']
                assert UUID(connection_id).version == 4
                trace = [line for line in log_lines
                         if f'connection_id={connection_id} ' in line]
                stages = [line.split('stage=', 1)[1].split()[0] for line in trace if ' stage=' in line]
                assert stages == ['upgrade_accepted', 'upgrade_ready', 'first_create', 'first_admitted'], trace
                turn_ids = [line.split('request_id=', 1)[1] for line in trace if 'stage=first_' in line]
                assert len(set(turn_ids)) == 1, trace
                with sqlite3.connect(db) as connection:
                    assert connection.execute('SELECT COUNT(*) FROM attempts WHERE request_id=?',
                                              (turn_ids[0],)).fetchone() == (1,)
                assert any('session ended' in line for line in trace), trace
                print('PASS: silent downstream close cancels provider; shutdown owns pending negotiations and releases sockets')
                print('PASS: ingress log connects the 101 request ID to the first admitted turn in the ledger')
                stop(process)
                process, ports = start(str(args.binary.resolve()), config, directory)
                logs = GatewayLogs(process)
                output = b''
                with sqlite3.connect(db) as connection:
                    mark = connection.execute('SELECT coalesce(max(rowid),0) FROM attempts').fetchone()[0]
                    connection.execute("CREATE TRIGGER fail_binding BEFORE INSERT ON bindings BEGIN SELECT RAISE(ABORT,'synthetic fault'); END")
                count = provider.calls
                with dial(ports['data']) as downstream:
                    events = turn(downstream, {'model': 'synthetic-text', 'input': 'barrier-failure'})
                    assert events[-1]['type'] == 'error' and b'resp_' not in json.dumps(events).encode()
                # A core fault latches admission closed; StorageMonitor propagates it to the
                # ServiceGroup. A ready probe races listener teardown (I20, O09, E03/E05).
                assert process.wait(timeout=8) == 1
                output = logs.read()
                assert b'Service startup or shutdown failed.' in output
                assert TOKEN.encode() not in output and temporary.encode() not in output
                for port in ports.values():
                    with socket.socket() as probe:
                        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                        probe.bind(('127.0.0.1', port))
                with sqlite3.connect(db) as connection:
                    rows = connection.execute('SELECT id,state,usage_json FROM attempts WHERE rowid>?', (mark,)).fetchall()
                    # Shutdown can precede finalization; E05 permits durable intent until recovery.
                    assert len(rows) == 1 and rows[0][1] in ('intent', 'unknown') and rows[0][2] is None, rows
                    attempt = rows[0][0]
                    assert connection.execute('SELECT COUNT(*) FROM bindings WHERE attempt=?', (attempt,)).fetchone()[0] == 0
                    connection.execute('DROP TRIGGER fail_binding')
                assert provider.calls == count + 1
                stop(process)
                process, ports = start(str(args.binary.resolve()), config, directory)
                logs = GatewayLogs(process)
                output = b''
                assert connect(ports['data'], 'GET', '/health/ready')[0] == 200
                with sqlite3.connect(db) as connection:
                    assert connection.execute('SELECT state,usage_json FROM attempts WHERE id=?', (attempt,)).fetchone() == ('unknown', None)
                    assert connection.execute('SELECT COUNT(*) FROM attempts WHERE rowid>?', (mark,)).fetchone()[0] == 1
                assert provider.calls == count + 1, 'Restart replayed an unknown execution'
                print('PASS: binding failure hides IDs; core fault exits and releases listeners; restart preserves unknown without replay')
            except BaseException:
                dump_gateway_failure(process, output=output)
                raise
            finally:
                stop(process)
    finally:
        provider.shutdown()
        provider.server_close()
        thread.join(timeout=3)


if __name__ == '__main__':
    main()
