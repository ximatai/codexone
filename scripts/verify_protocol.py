#!/usr/bin/env python3
"""Real HTTP/SSE sockets against a credential-free local upstream and a temporary ledger."""
import argparse
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import selectors
import socket
from socketserver import TCPServer
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from browser_env import browser_env

TOKEN = "synthetic-client-token-for-local-tests"
GATEWAY_OUTPUT_LIMIT = 65536
TERMINAL_CASES = {
    "terminal-quota": ("rate_limited", "quota_exhausted", 37, None, 0),
    "terminal-401": ("authentication_rejected", None, None, None, 0),
    "terminal-ordinary": ("upstream_rejected", None, None, None, None),
    "terminal-after-output": ("rate_limited", "quota_exhausted", None, None, 3),
    "terminal-interrupted": ("indeterminate", None, None, "interrupted", 3),
}


def terminal_events(prompt, response_id):
    response = dict(id=response_id, status="failed", output=[], usage=None)
    if prompt == "terminal-interrupted":
        response.update(status="incomplete", incomplete_details={"reason": "interrupted"})
    elif prompt == "terminal-ordinary":
        response["error"] = dict(code="synthetic_failure", message="Synthetic usage limit wording")
    else:
        response["error"] = dict(code="usage_limit_reached", resets_in_seconds=37)
        if prompt == "terminal-401":
            response["status_code"] = 401
    events = []
    if TERMINAL_CASES[prompt][-1]:
        events.append(dict(type="response.created", response=dict(id=response_id, status="in_progress")))
        events.append(dict(type="response.output_text.delta", response_id=response_id,
                           item_id="msg_synthetic", delta="Synthetic output"))
        response["usage"] = dict(input_tokens=5, output_tokens=3, total_tokens=8,
                                 input_tokens_details={"cached_tokens": 0})
    events.append(dict(type="response." + response["status"], response=response))
    return events


def sse_documents(body):
    return [json.loads(line.removeprefix(b"data: ")) for line in body.splitlines()
            if line.startswith(b"data: ") and line != b"data: [DONE]"]


def verify_stream_terminals(db_path, upstream, perform):
    for prompt, expected in TERMINAL_CASES.items():
        before = upstream.calls
        with sqlite3.connect(db_path) as db:
            mark = db.execute("SELECT COALESCE(max(rowid),0) FROM attempts").fetchone()[0]
        events = perform(prompt)
        assert upstream.calls == before + 1, prompt
        response = events[-1]["response"]
        # Compare the complete downstream event, including the nested provider error/reason.
        assert events == terminal_events(prompt, response["id"]), (prompt, events)
        failure, fault, cooldown, incomplete_reason, output_tokens = expected
        latest(db_path, "unknown" if output_tokens is None else "settled")
        with sqlite3.connect(db_path) as db:
            rows = db.execute("SELECT usage_json,outcome_json FROM attempts WHERE rowid>?", (mark,)).fetchall()
        assert len(rows) == 1, (prompt, rows)
        usage_json, outcome_json = rows[0]
        if output_tokens is None:
            assert usage_json is None, (prompt, usage_json)
        else:
            usage = json.loads(usage_json)
            assert usage["inputTokens"] == (5 if output_tokens else 0), (prompt, usage)
            assert usage["outputTokens"] == output_tokens, (prompt, usage)
        outcome = json.loads(outcome_json)
        assert outcome["kind"] == "failed", (prompt, outcome)
        assert (outcome.get("failure"), outcome.get("fault"), outcome.get("cooldownSeconds")) == (
            failure, fault, cooldown), (prompt, outcome)
        if incomplete_reason == "interrupted":
            assert outcome.get("upstreamIncompleteReason") == "unspecified", outcome
            assert outcome.get("upstreamInterrupted") is True, outcome
        else:
            assert outcome.get("upstreamIncompleteReason") == incomplete_reason, outcome
            assert "upstreamInterrupted" not in outcome, outcome
        if prompt == "terminal-after-output":
            assert outcome.get("suppressProviderHealth") is True, outcome


def fetch_stream_terminal(port, prompt):
    status, body = connect(port, "POST", "/v1/responses",
                           {"model": "synthetic-text", "input": prompt, "stream": True})
    assert status == 200, (status, body)
    return sse_documents(body)


class GatewayLogs:
    """Drain the owned child pipe continuously; retain bounded synthetic logs for assertions."""
    def __init__(self, process):
        self.output = bytearray()
        self.overflow = False
        self.lock = threading.Lock()
        self.fd = process.stdout.fileno()
        process.gateway_logs = self
        self.worker = threading.Thread(target=self.drain, daemon=True)
        self.worker.start()

    def drain(self):
        while True:
            try:
                chunk = os.read(self.fd, 8192)
            except OSError:
                return  # Failure cleanup may already have closed the exited child's pipe.
            if not chunk:
                return
            with self.lock:
                if len(self.output) + len(chunk) <= 131072:
                    self.output.extend(chunk)
                else:
                    self.overflow = True  # Keep draining so diagnostics cannot block the gateway.

    def snapshot(self):
        with self.lock:
            return bytes(self.output)

    def read(self):
        self.worker.join(3)
        assert not self.worker.is_alive(), 'Gateway log reader did not finish'
        assert not self.overflow, 'Gateway synthetic log capture exceeded 128 KiB'
        return self.snapshot()


def current_schema_version(binary):
    result = subprocess.run([str(Path(binary).resolve()), '--schema-version'],
        env={'PATH': os.defpath}, capture_output=True, timeout=5)
    assert result.returncode == 0 and re.fullmatch(rb'[1-9][0-9]*\n', result.stdout), 'Invalid schema version output'
    return int(result.stdout)


def dump_gateway_failure(process, *, output=b""):
    """Snapshot a synthetic gateway before cleanup, without waiting for pipe EOF."""
    status = process.poll()
    logs = getattr(process, "gateway_logs", None)
    if logs is not None and not output:
        output = logs.snapshot()
    captured = getattr(process, "gateway_startup_output", b"") + output
    # A continuous collector owns its pipe. Drain only when there is no collector.
    if logs is None and process.stdout is not None and not process.stdout.closed:
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            remaining = GATEWAY_OUTPUT_LIMIT
            while remaining and selector.select(timeout=0):
                chunk = os.read(process.stdout.fileno(), min(8192, remaining))
                if not chunk:
                    break
                captured += chunk
                remaining -= len(chunk)
    for marker in getattr(process, "gateway_redactions", (TOKEN,)):
        captured = captured.replace(marker.encode(), b"[redacted]")
    tail = captured[-GATEWAY_OUTPUT_LIMIT:].decode(errors="replace")
    print(f"Gateway failure: process.poll()={status!r}; stdout/stderr tail (bounded):\n{tail}", file=sys.stderr)


class LoopbackHTTPServer(ThreadingHTTPServer):
    def server_bind(self):
        # HTTPServer normally resolves its own name. This numeric loopback
        # fixture needs no reverse DNS, which can outlast browser setup.
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


class Upstream(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        assert 0 <= length <= 524288
        payload = json.loads(self.rfile.read(length))
        with self.server.guard:
            self.server.calls += 1
            index = self.server.calls
        assert self.path in ("/v1/responses", "/v1/responses/compact")
        assert self.headers.get("Authorization") is None
        # Incoming client credentials and arbitrary headers must never reach the provider.
        assert self.headers.get("X-Synthetic-Secret") is None
        if payload.get("input") == "prefix-header":
            assert self.headers.get("x-codex-future-header") == "synthetic-value"
            assert self.headers.get("x-openai-actor-authorization") is None
        prompt = payload.get("input")
        if self.path == "/v1/responses/compact":
            response = {"id": f"cmp_{index}", "object": "response.compaction", "created_at": 1,
                        "output": [{"role": "user", "content": "synthetic retained message"},
                                   {"type": "compaction", "id": f"cmp_item_{index}", "encrypted_content": f"synthetic-compact-cipher-{index}"}],
                        "usage": {"input_tokens": 5, "output_tokens": 3, "input_tokens_details": {"cached_tokens": 0}}}
            if isinstance(payload.get("input"), list) and payload["input"]:
                response["output"].insert(1, payload["input"][0])
            fault = payload.get("instructions", "")
            if fault.startswith("synthetic-invalid-"):
                result = {"type": "function_call_output", "call_id": payload["input"][0]["call_id"], "output": "synthetic"}
                if fault == "synthetic-invalid-created":
                    response["created_at"] = {"file_id": "private-synthetic-file"}
                elif fault == "synthetic-invalid-part":
                    response["output"].insert(0, {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "synthetic", "refusal": {"file_id": "private-synthetic-file"}}]})
                else:
                    result[fault.removeprefix("synthetic-invalid-")] = {"file_id": "private-synthetic-file"}
                    response["output"].insert(0, result)
            body = json.dumps(response).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        tool = prompt == "tool"
        item = ({"id": f"fc_{index}", "type": "function_call", "call_id": f"call_{index}",
                 "name": "local_tool", "arguments": "{}"} if tool else
                {"id": f"msg_{index}", "type": "message", "role": "assistant",
                 "content": [{"type": "output_text", "text": "synthetic output", "annotations": []}]})
        if prompt == "tool-namespace":
            item = {"id": f"fc_{index}", "type": "function_call", "call_id": f"call_{index}", "namespace": "synthetic_ns", "name": "local_tool", "arguments": "{}"}
        if prompt == "tool-custom":
            item = {"id": f"ctc_{index}", "type": "custom_tool_call", "call_id": f"call_{index}", "name": "local_custom", "input": "synthetic custom input"}
        if prompt == "refusal":
            item["content"] = [{"type": "refusal", "refusal": "synthetic refusal"}]
        if prompt == "bad-object":
            item["type"] = "unverified_private_object"
        response = {"id": f"resp_{index}", "object": "response", "status": "completed", "model": payload["model"],
                    "output": [item], "usage": {"input_tokens": 5, "output_tokens": 3,
                                                  "input_tokens_details": {"cached_tokens": 0}}}
        if payload.get("previous_response_id"):
            response["previous_response_id"] = payload["previous_response_id"]
        if prompt == "foreign-previous":
            response["previous_response_id"] = "private-synthetic-unbound-response"
        if prompt == "extended-usage":
            response["usage"]["metadata"] = {"file_id": "private-synthetic-file"}
        if prompt == "provider-error":
            response["status"] = "failed"
            response["error"] = {"code": "synthetic", "message": "private-synthetic-provider-error"}
        if prompt == "reasoning":
            response["output"].insert(0, {"id": f"rs_{index}", "type": "reasoning", "summary": [], "encrypted_content": f"synthetic-reasoning-cipher-{index}"})
        try:
            if payload.get("stream"):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Connection", "close")
                self.end_headers()
                if isinstance(prompt, str) and prompt in TERMINAL_CASES:
                    for event in terminal_events(prompt, response["id"]):
                        self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
                        self.wfile.flush()
                    return
                created = {"type": "response.created", "response": {**response, "status": "in_progress", "output": [], "usage": None}}
                self.wfile.write(("data: " + json.dumps(created) + "\n\n").encode())
                self.wfile.flush()
                if prompt == "sse-whitespace-heartbeat":
                    self.wfile.write(b"event: keepalive\r\ndata:  \t \r\n\r\n")
                    self.wfile.flush()
                if prompt == "dribble":
                    for _ in range(80):
                        self.wfile.write(b'data: {"type":"response.output_text.delta","delta":"x"}\n\n')
                        self.wfile.flush()
                        time.sleep(0.05)
                    return
                if prompt == "private-part":
                    part = {"type": "response.content_part.done", "item_id": f"msg_{index}",
                            "part": {"type": "output_text", "text": "synthetic", "annotations":
                                     [{"type": "file_citation", "file_id": "private-synthetic-file"}]}}
                    self.wfile.write(("data: " + json.dumps(part) + "\n\n").encode())
                    self.wfile.flush()
                    return
                if prompt in ("bad-tail", "large-tail"):
                    terminal = ("data: " + json.dumps({"type": "response.completed", "response": response}) + "\n\n").encode()
                    tail = b'data: {bad json}\n\n' if prompt == "bad-tail" else b'data: ' + b'x' * 262_150 + b'\n\n'
                    self.wfile.write(terminal + tail)
                    self.wfile.flush()
                    return
                if prompt == "stall":
                    self.server.stalled.set()
                    self.connection.settimeout(6)
                    if self.connection.recv(1) == b"":
                        self.server.cancelled.set()
                    return
                if prompt == "abrupt":
                    return
                events = [{"type": "response.output_item.added", "item": item},
                          {"type": "response.completed", "response": response}]
                for event in events:
                    self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
                    self.wfile.flush()
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
            else:
                body = json.dumps(response).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
        except ConnectionResetError:
            if prompt == "stall":
                self.server.cancelled.set()
        except (BrokenPipeError, TimeoutError):
            pass
        finally:
            if payload.get("stream"):
                self.close_connection = True


def connect(port, method, path, payload=None, *, authorization=True, timeout=8, client_headers=None):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    headers = {"Content-Type": "application/json", "X-Synthetic-Secret": "synthetic-header", **(client_headers or {})}
    if authorization:
        headers["Authorization"] = "Bearer " + TOKEN
    connection.request(method, path, body=json.dumps(payload) if payload is not None else None, headers=headers)
    response = connection.getresponse()
    body = response.read()
    status = response.status
    response.close()
    connection.close()
    return status, body


def start(binary, configuration, directory, *, admin_token_file=None, web_directory=None, admin_public_origin=None, account_master_key_file=None, account_pool_config=None, upstream_proxy=None, business_day_offset=None, admin_live=None, http_body_staging=False):
    environment = {"PATH": os.defpath, "CODEXONE_DATA_PORT": "0", "CODEXONE_ADMIN_PORT": "0",
                               "CODEXONE_DATA_DIRECTORY": str(directory / "state")}
    if http_body_staging:
        environment["CODEXONE_HTTP_BODY_STAGING"] = "on"
    if admin_live is not None:
        environment["CODEXONE_ADMIN_LIVE"] = "on" if admin_live else "off"
    if business_day_offset is not None:
        environment["CODEXONE_BUSINESS_DAY_OFFSET"] = business_day_offset
    if upstream_proxy is not None:
        environment["CODEXONE_UPSTREAM_HTTP_PROXY"] = upstream_proxy
    if account_pool_config is not None:
        environment["CODEXONE_ACCOUNT_POOL_CONFIG"] = str(account_pool_config)
    else:
        environment["CODEXONE_IDENTITY_CONFIG"] = str(configuration)
    if admin_token_file is not None:
        environment["CODEXONE_ADMIN_TOKEN_FILE"] = str(admin_token_file)
    if web_directory is not None:
        environment["CODEXONE_WEB_DIRECTORY"] = str(web_directory)
    if admin_public_origin is not None:
        environment["CODEXONE_ADMIN_PUBLIC_ORIGIN"] = admin_public_origin
    if account_master_key_file is not None:
        environment['CODEXONE_ACCOUNT_MASTER_KEY_FILE'] = str(account_master_key_file)
    process = subprocess.Popen([binary], env=environment, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    process.gateway_startup_output = b""
    process.gateway_redactions = (TOKEN, str(directory), str(binary), "synthetic-header", "synthetic output")
    try:
        ports = {}
        output = b""
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            deadline = time.monotonic() + 20
            while len(ports) < 2 and time.monotonic() < deadline:
                assert process.poll() is None, "Configured gateway exited"
                for key, _ in selector.select(timeout=0.2):
                    output += os.read(key.fd, 8192)
                    process.gateway_startup_output = output[-GATEWAY_OUTPUT_LIMIT:]
                    assert len(output) < 131072
                    for name, port in re.findall(rb"LISTENING (data|admin) 127\.0\.0\.1:(\d+)", output):
                        ports[name.decode()] = int(port)
            assert len(ports) == 2, "Configured gateway did not listen"
        return process, ports
    except BaseException:
        dump_gateway_failure(process)
        stop(process)
        raise


def stop(process, *, drain_stdout=None):
    try:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=3)
        if drain_stdout is not None:
            return drain_stdout()
    finally:
        if (logs := getattr(process, "gateway_logs", None)) is not None:
            logs.worker.join(3)
        process.stdout.close()


def latest(path, state):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        with sqlite3.connect(path) as db:
            row = db.execute("SELECT state,usage_json FROM attempts ORDER BY rowid DESC LIMIT 1").fetchone()
        if row and row[0] == state:
            return json.loads(row[1]) if row[1] else None
        time.sleep(0.02)
    raise AssertionError("Ledger did not reach expected state")


def web_smoke(port, state):
    root = Path(__file__).resolve().parents[1]
    subprocess.run(["node", str(root / "web/scripts/live-overview.mjs"), str(port), state,
                    str(root / "artifacts/single-identity-ui")],
                   env=browser_env(), check=True, timeout=30)


def verify_model_profiles(binary):
    for supplied in (False, True, "upstream", "legacy-invalid-template"):
        complete = bool(supplied) and supplied != "legacy-invalid-template"
        with tempfile.TemporaryDirectory(prefix="codexone-catalog-") as temporary:
            root = Path(temporary)
            model = {"id": "synthetic-text", "inputMicrosPerMillion": 0, "outputMicrosPerMillion": 0}
            if supplied is True:
                model["catalog"] = {"baseInstructions": "Explicit synthetic fixture guidance"}
            config = root / "identity.json"
            snapshot = root / "profiles.json"
            upstream = dict(slug="synthetic-text", base_instructions="Synthetic guidance",
                input_modalities=["text", "image"], prefer_websockets=True, priority=91,
                unknown={"nested": [True, None]}, shell_type="synthetic-shell")
            extra = {}
            if supplied == "legacy-invalid-template":
                upstream["model_messages"] = {"instructions_template": "   "}
            if supplied in ("upstream", "legacy-invalid-template"):
                snapshot.write_text(json.dumps(dict(version=1, source="synthetic", revision="v1",
                    capturedAtUnixSeconds=1, clientVersions=["0.163.0"],
                    models=[dict(id="synthetic-text", upstream=upstream)])))
                snapshot.chmod(0o600)
                extra["modelProfilesFile"] = str(snapshot)
            config.write_text(json.dumps({**extra, "principal": "p", "keyID": "k", "namespace": "synthetic", "identity": "i",
                "keySHA256": hashlib.sha256(TOKEN.encode()).hexdigest(), "reservedMicros": 0,
                "models": [model], "upstreamBaseURL": "http://127.0.0.1:9/v1"}))
            config.chmod(0o600)
            process, ports = start(binary, config, root)
            try:
                for prefix in ("/v1", "/backend-api/codex"):
                    assert connect(ports["data"], "GET", prefix + "/models?client_version=0.163.0", authorization=False)[0] == 401
                    for query in ("", "?client_version_extra=1", "?foo=client_version", "?client_version%00=1"):
                        status, body = connect(ports["data"], "GET", prefix + "/models" + query)
                        document = json.loads(body)
                        assert status == 200 and document["data"][0]["id"] == "synthetic-text"
                        assert ("models" in document) == complete
                    for query in ("?client_version=0.163.0", "?client_version", "?client_version=1&client_version=2",
                                  "?%63lient_version=1", "?client_version=%ZZ"):
                        status, body = connect(ports["data"], "GET", prefix + "/models" + query)
                        if complete:
                            assert status == 200 and json.loads(body)["models"][0]["base_instructions"]
                            if supplied == "upstream":
                                actual = json.loads(body)["models"][0]
                                assert len(actual.pop("model_etag")) == 64
                                assert actual.pop("codexone_profile")["source"] == "synthetic"
                                assert actual == {**upstream, "priority": 0, "input_modalities": ["text"], "prefer_websockets": False}
                        else:
                            assert status == 503 and b"model_catalog_unavailable" in body and b'"models"' not in body
                assert not sqlite3.connect(root / "state/core.sqlite").execute("SELECT 1 FROM attempts").fetchall()
            except BaseException:
                dump_gateway_failure(process)
                raise
            finally:
                stop(process)
    print("PASS: Codex catalog requires explicit complete profiles; parsed version queries select view, not authorization; OpenAI model list remains available")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--web-smoke", action="store_true")
    args = parser.parse_args()
    verify_model_profiles(str(args.binary.resolve()))
    upstream = LoopbackHTTPServer(("127.0.0.1", 0), Upstream)
    upstream.daemon_threads = True
    upstream.guard = threading.Lock()
    upstream.calls = 0
    upstream.stalled = threading.Event()
    upstream.cancelled = threading.Event()
    thread = threading.Thread(target=upstream.serve_forever, daemon=True)
    thread.start()
    try:
        with tempfile.TemporaryDirectory(prefix="codexone-protocol-") as temporary:
            directory = Path(temporary)
            configuration = directory / "identity.json"
            configuration.write_text(json.dumps({"principal": "synthetic-principal", "keyID": "synthetic-key",
                "keySHA256": hashlib.sha256(TOKEN.encode()).hexdigest(), "namespace": "synthetic-provider",
                "identity": "synthetic-account", "reservedMicros": 10, "executionTimeoutSeconds": 2,
                "models": [{"id": "synthetic-text", "inputMicrosPerMillion": 1000000, "outputMicrosPerMillion": 1000000,
                            "catalog": {"baseInstructions": "Explicit synthetic fixture guidance"}}],
                "upstreamBaseURL": f"http://127.0.0.1:{upstream.server_port}/v1"}))
            configuration.chmod(0o600)
            process, ports = start(str(args.binary.resolve()), configuration, directory)
            output = b""
            try:
                port = ports["data"]
                db_path = directory / "state/core.sqlite"
                assert connect(port, "GET", "/health/ready")[0] == 200
                for prefix in ("/v1", "/backend-api/codex"):
                    status, body = connect(port, "GET", prefix + "/models")
                    assert status == 200 and json.loads(body)["data"][0]["id"] == "synthetic-text"
                    catalog = json.loads(body)["models"]
                    assert len(catalog) == 1 and catalog[0]["slug"] == "synthetic-text"
                    assert catalog[0]["input_modalities"] == ["text"] and not catalog[0]["supports_search_tool"]
                    assert connect(port, "GET", prefix + "/models", authorization=False)[0] == 401
                    status, body = connect(port, "POST", prefix + "/responses", {"model": "synthetic-text", "input": "text"})
                    assert status == 200 and json.loads(body)["status"] == "completed"
                    assert latest(db_path, "settled")["inputTokens"] == 5
                if args.web_smoke:
                    web_smoke(ports["admin"], "ready")
                count = upstream.calls
                for payload in ({"model": "other", "input": "text"},
                                {"model": "synthetic-text", "input": "text", "background": True},
                                {"model": "synthetic-text", "input": "text", "conversation": "synthetic-unowned"},
                                {"model": "synthetic-text", "input": "text", "previous_response_id": "unknown"}):
                    assert connect(port, "POST", "/v1/responses", payload)[0] in (400, 403)
                assert upstream.calls == count
                assert connect(ports['data'], 'POST', '/v1/responses', {'model': 'synthetic-text', 'input': 'prefix-header'}, client_headers={'x-codex-future-header': 'synthetic-value', 'x-openai-actor-authorization': 'synthetic-gate'})[0] == 200
                print("PASS: actual JSON/model routes, aliases, authentication, fail-before-dispatch and durable settlement")
                status, body = connect(port, "POST", "/v1/responses", {"model": "synthetic-text", "input": "tool", "tools": [{"type": "function", "name": "local_tool", "parameters": {"type": "object", "properties": {}}}]})
                response = json.loads(body)
                assert status == 200
                call = response["output"][0]["call_id"]
                status, body = connect(port, "POST", "/v1/responses", {"model": "synthetic-text", "previous_response_id": response["id"],
                    "input": [{"type": "function_call_output", "call_id": call, "output": "synthetic result"}]})
                assert status == 200 and json.loads(body)["status"] == "completed"
                status, body = connect(port, "POST", "/v1/responses", {
                    "model": "synthetic-text", "input": "sse-whitespace-heartbeat", "stream": True,
                })
                assert status == 200
                assert [line for line in body.splitlines() if line.startswith(b"event:")] == [
                    b"event: response.created", b"event: response.output_item.added", b"event: response.completed",
                ]
                assert b"synthetic output" in body
                assert body.endswith(b"data: [DONE]\n\n")
                assert latest(db_path, "settled")["estimatedMicros"] == 8
                print("PASS: function result ownership, continuation, SSE whitespace heartbeat and terminal usage")
                verify_stream_terminals(db_path, upstream, lambda prompt: fetch_stream_terminal(port, prompt))
                print("PASS: HTTP SSE failed and interrupted terminals, original delivery, usage and single dispatch")
                for prompt in ("bad-tail", "large-tail"):
                    status, body = connect(port, "POST", "/v1/responses", {"model": "synthetic-text", "input": prompt, "stream": True})
                    assert status == 200 and b"response.completed" in body and b"[DONE]" in body
                    assert latest(db_path, "settled")["inputTokens"] == 5
                status, body = connect(port, "POST", "/v1/responses", {"model": "synthetic-text", "input": "private-part", "stream": True})
                # Provider parts are forwarded as-is; a stream without a terminal stays unknown.
                assert status == 200 and b"file_citation" in body and b"execution_indeterminate" in body
                assert latest(db_path, "unknown") is None
                began = time.monotonic()
                status, body = connect(port, "POST", "/v1/responses", {"model": "synthetic-text", "input": "dribble", "stream": True})
                assert status == 200 and b"execution_deadline_exceeded" in body and b"[DONE]" not in body
                assert 1 <= time.monotonic() - began < 4
                assert latest(db_path, "unknown") is None
                print("PASS: terminal evidence survives malformed/oversized coalesced tails; private parts blocked; progressing streams obey total deadline")
                status, body = connect(port, "POST", "/v1/responses", {"model": "synthetic-text", "input": "abrupt", "stream": True})
                assert status == 200 and b"execution_indeterminate" in body and b"[DONE]" not in body
                assert latest(db_path, "unknown") is None
                status, body = connect(port, "POST", "/v1/responses", {"model": "synthetic-text", "input": "bad-object"})
                assert status == 200 and json.loads(body)["output"][0]["type"] == "unverified_private_object"
                assert latest(db_path, "settled")["inputTokens"] == 5
                print("PASS: EOF remains unknown; unknown provider objects are forwarded with settled usage")
                status, body = connect(port, "POST", "/v1/responses", {"model": "synthetic-text", "input": "extended-usage"})
                assert status == 200
                assert json.loads(body)["usage"]["metadata"] == {"file_id": "private-synthetic-file"}
                assert latest(db_path, "settled")["inputTokens"] == 5
                before = upstream.calls
                status, refused = connect(port, "POST", "/v1/responses", {
                    "model":"synthetic-text", "input":[{"type":"item_reference", "id":"private-synthetic-file"}]})
                assert status == 400 and json.loads(refused)["error"]["code"] == "unknown_or_ambiguous_object"
                assert upstream.calls == before
                status, body = connect(port, "POST", "/v1/responses", {"model": "synthetic-text", "input": "provider-error"})
                failed = json.loads(body)
                assert status == 200 and failed["status"] == "failed" and failed["error"]["code"] == "synthetic"
                assert latest(db_path, "settled")["inputTokens"] == 5
                status, body = connect(port, "POST", "/v1/responses", {"model": "synthetic-text", "input": "foreign-previous"})
                assert status == 200 and latest(db_path, "settled")["inputTokens"] == 5
                print("PASS: usage extensions are preserved without granting private references; provider failures reach the client sanitized with settled counters")
                status, body = connect(port, "POST", "/v1/responses", {"model": "synthetic-text", "input": "refusal"})
                assert status == 200
                refused = json.loads(body)["output"]
                assert connect(port, "POST", "/v1/responses", {"model": "synthetic-text", "input": refused + [{"role": "user", "content": "continue"}]})[0] == 200
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=8)
                connection.request("POST", "/v1/responses", body=json.dumps({"model": "synthetic-text", "input": "stall", "stream": True}),
                                   headers={"Content-Type": "application/json", "Authorization": "Bearer " + TOKEN})
                response = connection.getresponse()
                assert response.status == 200
                assert response.readline().startswith(b"event:")
                assert upstream.stalled.wait(timeout=3)
                response.close()
                connection.close()
                assert upstream.cancelled.wait(timeout=5), "Upstream socket was not cancelled after downstream close"
                latest(db_path, "unknown")
                print("PASS: downstream close cancels silent upstream and finalizes unknown execution")
                process.terminate()
                exit_code = process.wait(timeout=8)
                output = process.stdout.read()
                assert exit_code == 0, {"exit": exit_code, "cancelled": b"CancellationError" in output,
                                        "already_closed": b"alreadyClosed" in output, "closed_io": b"ioOnClosedChannel" in output}
                for marker in (TOKEN, "synthetic-header", "synthetic output", str(directory)):
                    assert marker.encode() not in output
                for bound_port in ports.values():
                    with socket.socket() as probe:
                        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                        probe.bind(("127.0.0.1", bound_port))
                print("PASS: configured protocol shutdown awaits sockets and avoids payload/credential/path logging")
                stop(process)
                process, ports = start(str(args.binary.resolve()), configuration, directory)
                output = b""
                port = ports["data"]
                with sqlite3.connect(db_path) as db:
                    mark = db.execute("SELECT coalesce(max(rowid),0) FROM attempts").fetchone()[0]
                    db.execute("CREATE TRIGGER fail_binding BEFORE INSERT ON bindings BEGIN SELECT RAISE(ABORT,'synthetic fault'); END")
                count = upstream.calls
                status, body = connect(port, "POST", "/v1/responses", {"model": "synthetic-text", "input": "text"})
                assert status == 503 and b"resp_" not in body
                # Core failure shuts down the ServiceGroup (I20/O09). Do not race a ready
                # probe or SIGTERM against that failure, or mistake it for capacity pressure.
                assert process.wait(timeout=8) == 1
                output = process.stdout.read()
                assert b"Service startup or shutdown failed." in output
                for marker in (TOKEN, "synthetic-header", "synthetic output", str(directory)):
                    assert marker.encode() not in output
                for bound_port in ports.values():
                    with socket.socket() as probe:
                        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                        probe.bind(("127.0.0.1", bound_port))
                with sqlite3.connect(db_path) as db:
                    rows = db.execute("SELECT id,state,usage_json FROM attempts WHERE rowid>?", (mark,)).fetchall()
                    assert len(rows) == 1 and rows[0][1] == "settled", rows
                    assert json.loads(rows[0][2])["inputTokens"] == 5
                    assert db.execute("SELECT COUNT(*) FROM bindings WHERE attempt=?", (rows[0][0],)).fetchone()[0] == 0
                assert upstream.calls == count + 1
                print("PASS: binding failure hides IDs, preserves trusted usage and exits with both listeners released")
            except BaseException:
                dump_gateway_failure(process, output=output)
                raise
            finally:
                stop(process)
    finally:
        upstream.shutdown()
        upstream.server_close()
        thread.join(timeout=3)


if __name__ == "__main__":
    main()
