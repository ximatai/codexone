"""Loopback-only observation of the fixed CLI's synthetic WebSocket tests."""
from contextlib import closing, contextmanager
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler
import json
import select
import socket
import threading

from verify_protocol import LoopbackHTTPServer
from verify_websocket import exact, receive, send


@contextmanager
def observe_edge(gateway_port, provider=None, *, prefix='/backend-api/codex'):
    """Count native creates, or inspect the synthetic continuity scenario."""
    trace = []

    class Edge(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, *_):
            pass

        def do_GET(self):
            self.close_connection = True
            if provider is None and self.path.partition('?')[0] == prefix + '/models':
                # Keep explicit discovery on the configured provider origin.
                headers = {k: v for k, v in self.headers.items()
                           if k.lower() not in {'host', 'connection', 'accept-encoding'}}
                with closing(HTTPConnection('127.0.0.1', gateway_port, timeout=10)) as gateway:
                    gateway.request('GET', self.path, headers=headers)
                    response = gateway.getresponse()
                    data = response.read(1024 * 1024 + 1)
                    assert response.status == 200 and len(data) <= 1024 * 1024
                    self.send_response(response.status)
                    self.send_header('Content-Type', response.getheader('Content-Type'))
                    if response.getheader('ETag'):
                        self.send_header('ETag', response.getheader('ETag'))
                    self.send_header('Content-Length', str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                return
            assert self.path == prefix + '/responses'
            self.connection.settimeout(10)
            with closing(socket.create_connection(('127.0.0.1', gateway_port), timeout=10)) as gateway:
                request = self.raw_requestline + b''.join(
                    f'{name}: {value}\r\n'.encode('ascii')
                    for name, value in self.headers.raw_items()
                ) + b'\r\n'
                gateway.sendall(request)
                header = bytearray()
                while not header.endswith(b'\r\n\r\n'):
                    assert len(header) < 8192
                    header.extend(exact(gateway, 1))
                assert header.startswith(b'HTTP/1.1 101 '), bytes(header).splitlines()[0]
                self.connection.sendall(header)
                self.relay(gateway)

        def relay(self, gateway):
            pending = None
            terminal = None
            while True:
                ready, _, _ = select.select([self.connection, gateway], [], [], 10)
                assert ready, 'WebSocket fixture relay timed out'
                for source in ready:
                    from_client = source is self.connection
                    target = gateway if from_client else self.connection
                    try:
                        opcode, payload = receive(source, masked=from_client)
                    except (EOFError, ConnectionResetError):
                        return
                    event = json.loads(payload) if opcode == 1 else {}
                    if provider is None:
                        if from_client and event.get('type') == 'response.create':
                            trace.append(event.get('generate') is False)
                    elif not from_client and event.get('type') == 'response.incomplete':
                        trace.append(event['response'])
                    elif from_client and event.get('type') == 'response.interrupt':
                        assert pending is None and terminal is None, 'Unexpected duplicate interrupt'
                        pending = (payload, event['response_id'])
                        trace.append('client_interrupt')
                        provider.release_terminal.set()
                        continue
                    elif not from_client and pending and event.get('type') == 'response.completed':
                        assert event['response']['id'] == pending[1]
                        terminal = pending[1]
                        trace.append('old_terminal')
                        send(gateway, pending[0], masked=True)
                        pending = None
                    elif not from_client and event.get('type') == 'response.interrupt.failed':
                        assert event['response_id'] == terminal
                        trace.append('late_failure')
                    send(target, payload, masked=from_client, opcode=opcode)
                    if opcode == 8:
                        return

    with LoopbackHTTPServer(('127.0.0.1', 0), Edge) as edge:
        worker = threading.Thread(target=edge.serve_forever)
        worker.start()
        try:
            yield edge.server_port, trace
        finally:
            edge.shutdown()
            worker.join(5)
