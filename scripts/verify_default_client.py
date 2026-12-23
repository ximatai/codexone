#!/usr/bin/env python3
"""Actual fixed-version client + actual trial serializer; isolated, synthetic, loopback only."""
import argparse
from contextlib import closing, contextmanager, nullcontext
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler
import hashlib
import json
import os
import re
import select
from queue import Empty, Queue
from pathlib import Path
import shutil
import socket
from socketserver import BaseRequestHandler, ThreadingTCPServer
import sqlite3
import subprocess
import tempfile
import threading
import time
from client_ws_edge import observe_edge
from trial_provider import Handler, Server, TEXT, response_events
from verify_protocol import LoopbackHTTPServer, TOKEN, start, stop

MODEL='gpt-6.1-sol'
LITE_KEY='ws_request_header_x_openai_internal_codex_responses_lite'
COMPACT_LIMIT = 2000
HISTORY_USAGE = (1499, 1)
HISTORY_DEVELOPER = 'Synthetic pre-turn compaction developer instruction.'
HISTORY_PROMPT = 'Synthetic history turn. Use the available synthetic tool once, then reply.'
PENDING_MARKER = 'Synthetic pending turn.'
PENDING_PROMPT = PENDING_MARKER + ' ' + 'alpha beta gamma delta ' * 300 + 'Reply with text.'
EXEC_FLAGS = ['--effort', 'high', '--reasoning-summary', 'detailed',
              '--verbosity', 'low', '--service-tier', 'flex']


def client_version(codex):
    with tempfile.TemporaryDirectory(prefix='codexone-version-') as home:
        env = dict(PATH=os.defpath, HOME=home, CODEX_HOME=home, OTEL_SDK_DISABLED='true')
        return subprocess.check_output([codex, '--version'],
                                       env=env, text=True, timeout=10).strip().split()[-1]


def declarations(document):
    values=list(document.get('tools',[]))
    for item in document.get('input',[]):
        if item.get('type')=='additional_tools':
            assert item.get('role')=='developer' and 'id' not in item
            values+=item['tools']
    result=[]
    for tool in values:
        if tool['type']=='namespace':
            result.extend((tool['name'],child) for child in tool['tools'])
        else:result.append((None,tool))
    return result


class TrialServer(Server):
    server_bind = LoopbackHTTPServer.server_bind


class ObservedTrial(Handler):
    def events(self,document):
        assert document['model'] in self.server.models
        assert self.server.sequence<24, 'Unexpected repeated client execution'
        items=document.get('input',[])
        available=declarations(document)
        if 'tools' in document or any(i.get('type')=='additional_tools' for i in items):
            self.available=available
        elif document.get('previous_response_id')==getattr(self,'previous',None):
            available=getattr(self,'available',[])
        self.current_available=available
        lite=any(i.get('type')=='additional_tools' for i in items)
        if self.command=='POST' and lite:
            assert self.headers.get('x-openai-internal-codex-responses-lite')=='true'
        if self.command=='GET' and lite:
            assert document.get('client_metadata',{}).get(LITE_KEY)=='true'
        with self.server.guard:
            self.server.observed.append(dict(lite=lite,topTools='tools' in document,
                wire=self.command,effort=(document.get('reasoning') or {}).get('effort'),
                summary=(document.get('reasoning') or {}).get('summary'),
                verbosity=(document.get('text') or {}).get('verbosity'),
                serviceTier=document.get('service_tier'),
                warmup=document.get('generate') is False,
                compaction=any(i.get('type')=='compaction_trigger' for i in items),
                result=any(i.get('type')=='function_call_output' for i in items),
                context=any(i.get('type')=='compaction' for i in items),
                previous=document.get('previous_response_id')))
        events=super().events(document)
        self.previous=events[-1]['response']['id']
        return events


def fallback_prompt(index):
    return f'synthetic-fallback-turn-{index}: reply with text only.'


def fallback_reply(index):
    return f'{TEXT} Synthetic reply {index}.'


def fallback_usage(index):
    return index + 2, index + 5


class FallbackTrial(ObservedTrial):
    def events(self, document):
        events = super().events(document)
        index = len(self.server.fallback_history)
        markers = {fallback_prompt(i) for i in range(3)} | {fallback_reply(i) for i in range(3)}
        history = []
        for item in document['input']:
            content = item.get('content')
            if not isinstance(content, list):
                continue
            for part in content:
                if part.get('text') in markers:
                    history.append((item.get('role'), part['text']))
        self.server.fallback_history.append(history)
        response = events[-1]['response']
        response['output'][0]['content'][0]['text'] = fallback_reply(index)
        input_tokens, output_tokens = fallback_usage(index)
        response['usage'].update(input_tokens=input_tokens, output_tokens=output_tokens,
                                 total_tokens=input_tokens + output_tokens)
        return response_events(response)


class ScriptedTrial(ObservedTrial):
    def events(self,document):
        events=super().events(document)
        response=events[-1]['response']
        if document.get('generate') is False:return events
        for item in document.get('input',[]):
            if item.get('type')=='function_call_output' and item.get('call_id')=='call_default_client':
                output=item.get('output','')
                if self.server.tool_name=='sleep':
                    assert re.fullmatch(r'Wall time: [0-9.]+ seconds\nSleep completed\.',output), 'Synthetic sleep did not succeed'
                else:
                    assert 'Process exited with code 0\n' in output and output.rsplit('\nOutput:\n',1)[-1]=='synthetic-tool-success', 'Synthetic command did not succeed'
                self.server.tool_success_seen=True
        if self.server.observed[-1]['compaction']:
            assert self.server.tool_success_seen, 'Compaction cannot substitute for successful tool execution'
            self.server.compactions+=1
            return events
        if not self.server.tool_sent:
            available=self.current_available
            selected=next(((ns,t) for ns,t in available if ns=='clock' and t['name']=='sleep'),None)
            if selected:
                ns,tool=selected;arguments={'duration_ms':1}
            else:
                selected=next(((ns,t) for ns,t in available if t['type']=='function' and t['name']=='exec_command'),None)
                assert selected is not None, 'Fixed client no longer exposes the verified synthetic tool'
                ns,tool=selected;arguments={'cmd':'printf synthetic-tool-success','shell':'/bin/sh','login':False,'max_output_tokens':64}
            item=dict(type='function_call',id='fc_default_client',call_id='call_default_client',name=tool['name'],arguments=json.dumps(arguments))
            if ns:item['namespace']=ns
            response={**response,'output':[item]}
            self.server.tool_sent=True
            self.server.tool_name=tool['name']
        else:
            assert self.server.tool_success_seen, 'Successful tool result was not consumed'
            assert self.server.observed[-1]['result'] or self.server.observed[-1]['context'] or document.get('previous_response_id'), 'Tool/context continuation missing'
        # Uses the exact trial fixture terminal and event serializer, not verify_client.Provider.
        return response_events(response)


class PreTurnCompactTrial(ScriptedTrial):
    def events(self, document):
        events = super().events(document)
        response = events[-1]['response']
        if self.server.observed[-1]['result'] and not self.server.compactions:
            input_tokens, output_tokens = HISTORY_USAGE
            response['usage'].update(input_tokens=input_tokens, output_tokens=output_tokens,
                                     total_tokens=input_tokens + output_tokens)
            events = response_events(response)
        self.server.history.append((document, response))
        return events


def message_text(item):
    return ''.join(part.get('text', '') for part in item.get('content', []))


def verify_pre_turn_history(history):
    requests = [(document, response) for document, response in history
                if document.get('generate') is not False]
    assert len(requests) == 4, 'Expected tool call, tool result, pre-turn compression, and generation'
    (first, tool_response), (tool_result, first_reply), (compact, summary), (generation, _) = requests
    assert [json.dumps(document).count(PENDING_MARKER) for document, _ in history] == (
        [0] * (len(history) - 1) + [1]
    ), 'Pending prompt should appear exactly once in the post-compaction generation'
    call = tool_response['output'][0]
    assert call['type'] == 'function_call'
    tool_output = next(item for item in tool_result['input']
                       if item.get('call_id') == call['call_id'] and item['type'] == 'function_call_output')
    # A native create can carry only the compact trigger and refer to the
    # completed generation. Reconstruct what that reference means upstream.
    by_id = {response['id']: (document, response) for document, response in history}
    compacted_input = list(compact['input'])
    reference = compact.get('previous_response_id')
    if reference is not None:
        assert reference == first_reply['id'], 'Compaction referenced an earlier execution'
    seen = set()
    while reference is not None:
        assert reference in by_id and reference not in seen, 'Invalid compaction reference chain'
        seen.add(reference)
        previous, response = by_id[reference]
        compacted_input[:0] = previous['input'] + response['output']
        reference = previous.get('previous_response_id')

    ordered = []
    for item in compacted_input:
        if item.get('role') == 'developer' and HISTORY_DEVELOPER in message_text(item):
            ordered.append('developer')
        elif item.get('role') == 'user' and message_text(item) == HISTORY_PROMPT:
            ordered.append('user')
        elif item['type'] == 'function_call' and item.get('call_id') == call['call_id']:
            assert item['name'] == call['name'] and item['arguments'] == call['arguments']
            ordered.append('tool call')
        elif item['type'] == 'function_call_output' and item.get('call_id') == call['call_id']:
            assert item['output'] == tool_output['output']
            ordered.append('tool result')
        elif item.get('role') == 'assistant' and message_text(item) == TEXT:
            ordered.append('assistant')
        elif item['type'] == 'compaction_trigger':
            ordered.append('trigger')
    assert ordered == ['developer', 'user', 'tool call', 'tool result', 'assistant', 'trigger'], ordered
    assert first_reply['usage']['total_tokens'] == sum(HISTORY_USAGE) < COMPACT_LIMIT
    assert any(item.get('role') == 'user' and message_text(item) == HISTORY_PROMPT
               for item in first['input'])
    assert summary['output'][0]['type'] == 'compaction'
    assert generation.get('previous_response_id') is None, 'Generation reused a pre-compaction reference'
    items = generation['input']
    contexts = [i for i, item in enumerate(items) if item['type'] == 'compaction']
    pending = [i for i, item in enumerate(items) if item.get('role') == 'user'
               and message_text(item) == PENDING_PROMPT]
    assert len(contexts) == len(pending) == 1 and contexts[0] < pending[0]
    assert items[contexts[0]]['encrypted_content'] == summary['output'][0]['encrypted_content']
    assert not any(item.get('call_id') == call['call_id'] for item in items), 'Old tool trace was replayed'
    assert all(item['type'] != 'compaction_trigger' for item in items)
    assert any(item.get('role') == 'developer' and HISTORY_DEVELOPER in message_text(item)
               for item in items[:pending[0]]), 'Developer instructions were missing after compaction'


@contextmanager
def observe_http_reuse(gateway_port, prefix):
    """Byte-transparent loopback relay, scoped to the two synthetic tool requests."""
    trace = []
    request_line = f'POST {prefix}/responses HTTP/1.1\r\n'.encode()

    class Edge(BaseRequestHandler):
        def handle(self):
            self.request.settimeout(10)
            with closing(socket.create_connection(('127.0.0.1', gateway_port), timeout=10)) as gateway:
                client_bytes = bytearray()
                gateway_bytes = bytearray()
                while True:
                    ready, _, _ = select.select([self.request, gateway], [], [], 10)
                    assert ready, 'HTTP fixture relay timed out'
                    for source in ready:
                        chunk = source.recv(64 * 1024)
                        if not chunk:
                            trace.append((client_bytes.count(request_line),
                                          gateway_bytes.count(b'\r\n0\r\n\r\n'),
                                          gateway_bytes.count(b'data: [DONE]')))
                            return
                        from_client = source is self.request
                        observed = client_bytes if from_client else gateway_bytes
                        assert len(observed) + len(chunk) <= 2 * 1024 * 1024, 'HTTP fixture exceeded its limit'
                        observed.extend(chunk)
                        target = gateway if from_client else self.request
                        target.sendall(chunk)

    with ThreadingTCPServer(('127.0.0.1', 0), Edge) as edge:
        worker = threading.Thread(target=edge.serve_forever)
        worker.start()
        try:
            yield edge.server_address[1], trace
        finally:
            edge.shutdown()
            worker.join(5)


@contextmanager
def fallback_edge(port, prefix, enabled):
    if not enabled:
        yield port, None
        return
    wire = []
    class Edge(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            assert self.path == prefix + '/responses'
            assert self.headers.get('Upgrade', '').lower() == 'websocket'
            wire.append('WS 426')
            self.send_response(426)
            self.send_header('Content-Length', '0')
            self.end_headers()

        def do_POST(self):
            assert self.path == prefix + '/responses'
            length = int(self.headers['Content-Length'])
            assert 0 < length <= 2 * 1024 * 1024
            headers = {k: v for k, v in self.headers.items()
                       if k.lower() not in {'host', 'connection', 'accept-encoding'}}
            with closing(HTTPConnection('127.0.0.1', port, timeout=10)) as target:
                target.request('POST', self.path, self.rfile.read(length), headers)
                response = target.getresponse()
                data = response.read(2 * 1024 * 1024 + 1)
                assert len(data) <= 2 * 1024 * 1024
                wire.append(f'HTTP {response.status}')
                self.send_response(response.status)
                self.send_header('Content-Type', response.getheader('Content-Type'))
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

    with LoopbackHTTPServer(('127.0.0.1', 0), Edge) as edge:
        worker = threading.Thread(target=edge.serve_forever)
        worker.start()
        try:
            yield edge.server_port, wire
        finally:
            edge.shutdown()
            worker.join(5)


@contextmanager
def app_server(codex, work, env, *, start_thread=True, model_provider=None):
    with subprocess.Popen([codex, 'app-server', '--listen', 'stdio://'], cwd=work, env=env,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, text=True) as client:
        events = Queue()
        def receive():
            try:
                for line in client.stdout:
                    item = json.loads(line)
                    if not isinstance(item, dict):
                        raise ValueError('App-server notification is not an object')
                    events.put(item)
            except (OSError, ValueError) as error:
                events.put(error)
            finally:
                events.put(None)
        reader = threading.Thread(target=receive, daemon=True)
        reader.start()
        def send(method, params, request_id=None):
            message = dict(method=method, params=params)
            if request_id is not None:
                message['id'] = request_id
            client.stdin.write(json.dumps(message) + '\n')
            client.stdin.flush()

        replies = {}
        def until(predicate):
            deadline = time.monotonic() + 30
            while (remaining := deadline - time.monotonic()) > 0:
                try:
                    item = events.get(timeout=remaining)
                except Empty:
                    break
                if isinstance(item, Exception):
                    raise AssertionError('Cannot read App-server output') from item
                assert item is not None, 'App-server disconnected'
                if item.get('method') == 'item/completed':
                    params = item['params']
                    message = params['item']
                    if message['type'] == 'agentMessage':
                        replies.setdefault((params['threadId'], params['turnId']), []).append(message['text'])
                if predicate(item):
                    return item
            raise AssertionError('App-server did not send the expected message within 30 seconds')

        def request(method, params, request_id):
            send(method, params, request_id)
            item = until(lambda item: item.get('id') == request_id)
            assert 'result' in item, (method, item.get('error', {}).get('code'))
            return item['result']

        try:
            request('initialize', dict(clientInfo=dict(name='synthetic-test', version='1')), 1)
            send('initialized', {})
            thread = None
            if start_thread:
                params = dict(ephemeral=True, sandbox='read-only', approvalPolicy='never')
                if model_provider is not None:
                    params['modelProvider'] = model_provider
                thread = request('thread/start', params, 2)['thread']['id']
            yield thread, request, until, replies
        finally:
            client.terminate()
            try:
                client.wait(timeout=5)
            except subprocess.TimeoutExpired:
                client.kill()
                client.wait(timeout=5)
            reader.join(5)


def verify_spend(binary, codex, *, status_thread=False):
    """Exercise the account/rateLimits/read RPC used by CLI status, without opening a turn."""
    from verify_admin import document, request, running_admin
    from verify_keys import ADMIN, LIMITS

    with running_admin(binary) as f:
        def admin(method, path, body, status=200):
            return document(request(f.ports['admin'], method, path, body,
                                    headers={'Authorization': 'Bearer ' + ADMIN}), status)

        created = admin('POST', '/api/keys', dict(principal='synthetic', models=None, limits=LIMITS), 201)
        key = created['key']
        f.secrets.append(created['secret'])
        home, work = f.root / 'client', f.root / 'work'
        home.mkdir(mode=0o700)
        work.mkdir()
        origin = f"http://127.0.0.1:{f.ports['data']}"
        default_provider = 'without-usage' if status_thread else 'codexone'
        provider = f'''name = "openai"
base_url = "{origin}/backend-api/codex"
wire_api = "responses"
supports_websockets = false
env_key = "CODEXONE_API_KEY"
requires_openai_auth = false
'''
        unmetered = f'[model_providers.without-usage]\n{provider}' if status_thread else ''
        (home / 'config.toml').write_text(f'''model_provider = "{default_provider}"
model = "{MODEL}"
[model_providers.codexone]
{provider}usage_url = "{origin}/v1/usage/me"
http_headers = {{ "x-openai-actor-authorization" = "codexone" }}
{unmetered}[analytics]
enabled = false
[feedback]
enabled = false
''')
        env = dict(PATH=os.defpath, HOME=str(home), CODEX_HOME=str(home), OTEL_SDK_DISABLED='true',
                   CODEXONE_API_KEY=created['secret'])
        for cents, expected in [(125, '1.25'), (None, 'unlimited')]:
            key = admin('PUT', '/api/keys/' + key['id'] + '/cli-usage',
                        dict(revision=key['revision'], enabled=True, monthlyBudgetCents=cents))['key']
            with app_server(codex, work, env, start_thread=status_thread,
                            model_provider='codexone' if status_thread else None) as (thread, rpc, _, _):
                params = {'threadId': thread} if status_thread else {}
                limits = rpc('account/rateLimits/read', params, 3)['rateLimits']
                limit = limits['individualLimit']
                assert limit['unit'] == 'usd' and limit['used'] == '0.00'
                assert limit['limit'] == expected and limit['remainingPercent'] == 100
                assert limits['spendControlReached'] is False
        assert f.provider.calls == 0
        with closing(sqlite3.connect(f.root / 'state/core.sqlite')) as db:
            assert db.execute('SELECT COUNT(*) FROM attempts').fetchone() == (0,)
        source = 'active thread provider' if status_thread else 'default provider'
        print(f'PASS: CLI usage RPC from {source}, with and without a budget, no upstream calls or attempts')


def start_turn(request, thread, prompt, request_id):
    return request('turn/start', dict(threadId=thread, input=[dict(
        type='text', text=prompt)]), request_id)['turn']['id']


def finished_turn(until, thread, turn):
    event = until(lambda item: item.get('method') == 'turn/completed'
                  and item['params']['turn']['id'] == turn)
    assert event['params']['threadId'] == thread
    return event['params']['turn']['status']


def run_same_thread(codex, work, env):
    with app_server(codex, work, env) as (thread, request, until, replies):
        for index in range(3):
            turn = start_turn(request, thread, fallback_prompt(index), index+3)
            assert finished_turn(until, thread, turn) == 'completed', 'Synthetic turn failed'
            assert replies.pop((thread, turn), []) == [fallback_reply(index)], 'Unexpected assistant reply'


def run_pre_turn_compact(codex, work, env, server):
    with app_server(codex, work, env) as (thread, request, until, replies):
        turn = start_turn(request, thread, HISTORY_PROMPT, 3)
        assert finished_turn(until, thread, turn) == 'completed', 'History turn failed'
        assert replies.pop((thread, turn), []) == [TEXT]
        assert server.tool_success_seen and server.compactions == 0, 'History turn already compacted'
        turn = start_turn(request, thread, PENDING_PROMPT, 4)
        assert finished_turn(until, thread, turn) == 'completed', 'Pending turn failed'
        assert replies.pop((thread, turn), []) == [TEXT]
    verify_pre_turn_history(server.history)


def run(args,codex,transport,catalog,scenario,prefix):
    model = 'gpt-6.3-astra' if args.effort else MODEL
    profile = dict(baseInstructions='Synthetic isolated connectivity and tool test. Follow only the synthetic user request.')
    if args.effort:
        profile.update(reasoningEfforts=['low','max','ultra','persistent'], defaultReasoningEffort='low')
    server=TrialServer(('127.0.0.1',0),[model])
    if transport == 'session-fallback':
        server.RequestHandlerClass = FallbackTrial
        server.fallback_history = []
    elif scenario == 'pre-turn-compact':
        server.RequestHandlerClass = PreTurnCompactTrial
        server.history = []
    elif scenario in ('tools', 'compact'):
        server.RequestHandlerClass = ScriptedTrial
    else:
        server.RequestHandlerClass = ObservedTrial
    server.observed=[];server.tool_sent=False;server.compactions=0;server.tool_name=None;server.tool_success_seen=False
    thread=threading.Thread(target=server.serve_forever);thread.start()
    try:
        with tempfile.TemporaryDirectory(prefix='codexone-default-client-') as tmp:
            root=Path(tmp);home=root/'client';home.mkdir(mode=0o700);work=root/'work';work.mkdir()
            config=root/'identity.json'
            config.write_text(json.dumps(dict(principal='synthetic-principal',keyID='synthetic-key',keySHA256=hashlib.sha256(TOKEN.encode()).hexdigest(),namespace='synthetic-default',identity='fixture',reservedMicros=1,
                models=[dict(id=model,inputMicrosPerMillion=1000000,outputMicrosPerMillion=1000000,catalog=profile)],
                upstreamTransport='http' if transport in ('http','fallback','session-fallback') else 'websocket',upstreamBaseURL=f'http://127.0.0.1:{server.server_port}/v1')))
            config.chmod(0o600)
            process,ports=start(str(args.binary.resolve()),config,root)
            try:
                if transport == 'native':
                    observation = observe_edge(ports['data'], prefix=prefix)
                elif args.check_http_reuse:
                    observation = observe_http_reuse(ports['data'], prefix)
                else:
                    observation = nullcontext((ports['data'], None))
                with observation as (port, trace), fallback_edge(port, prefix, transport=='session-fallback') as (client_port, wire):
                    creates = trace if transport == 'native' else None
                    settings='[features]\napi_key_model_discovery = true\n' if catalog else ''
                    if args.effort:
                        settings = f'model_reasoning_effort = "{args.effort}"\n' + settings
                    catalog_url=f'model_catalog_url = "http://127.0.0.1:{client_port}{prefix}/models"\n' if catalog else ''
                    compaction = ''
                    capabilities = ''
                    if scenario in ('compact', 'pre-turn-compact'):
                        limit = COMPACT_LIMIT if scenario == 'pre-turn-compact' else 1
                        compaction = f'model_auto_compact_token_limit = {limit}\n'
                        capabilities = '\n[model_providers.synthetic.capabilities]\nremote_compaction = "v2"\n'
                    if scenario == 'pre-turn-compact':
                        compaction += f'developer_instructions = "{HISTORY_DEVELOPER}"\n'
                    (home/'config.toml').write_text(f'''model_provider = "synthetic"
model = "{model}"
web_search = "disabled"
{compaction}{settings}
[model_providers.synthetic]
name = "openai"
base_url = "http://127.0.0.1:{client_port}{prefix}"
{catalog_url}wire_api = "responses"
env_key = "SYNTHETIC_CLIENT_KEY"
requires_openai_auth = false
supports_websockets = {'true' if transport in ('native','fallback','session-fallback') else 'false'}
stream_max_retries = 0
request_max_retries = 0
{capabilities}
[analytics]
enabled = false
[feedback]
enabled = false
''')
                    env={'PATH':os.defpath,'HOME':str(home),'CODEX_HOME':str(home),'SYNTHETIC_CLIENT_KEY':TOKEN,'OTEL_SDK_DISABLED':'true'}
                    if wire is not None:
                        run_same_thread(codex, work, env)
                        assert wire[:-3] in (['WS 426'], ['WS 426', 'WS 426']), wire
                        assert wire[-3:] == ['HTTP 200'] * 3, wire
                        turns = 3
                    elif scenario == 'pre-turn-compact':
                        run_pre_turn_compact(codex, work, env, server)
                        turns = 2
                    else:
                        turns=3 if scenario=='text' else 1
                        thread_id=None
                        for index in range(turns):
                            prompt='Return the synthetic connectivity sentence. Do not use tools.' if scenario in ('text', 'exec-flags') else 'Use clock.sleep once for 1 millisecond if available, otherwise exec_command once to print synthetic-tool-success, then return the synthetic connectivity sentence.'
                            command=[codex,'exec','--skip-git-repo-check','--json','--sandbox','read-only']
                            if scenario == 'exec-flags':
                                command += EXEC_FLAGS
                            if thread_id:command+=['resume',thread_id]
                            first = len(creates) if creates is not None else 0
                            result=subprocess.run(command+[prompt],cwd=work,env=env,capture_output=True,timeout=45)
                            events=[]
                            for line in result.stdout.splitlines():
                                try:events.append(json.loads(line))
                                except ValueError:pass
                            kinds=[e.get('type') for e in events]
                            errors=[e for e in events if e.get('type') in ('error','turn.failed')]
                            assert result.returncode==0 and not errors and 'turn.completed' in kinds, {'transport':transport,'catalog':catalog,'scenario':scenario,'turn':index,'exit':result.returncode,'events':kinds,'upstreamCalls':server.sequence}
                            assert TEXT.encode() in result.stdout, 'Actual trial response was not consumed'
                            if creates is not None:
                                # Startup prewarm is best effort. Each exec may send
                                # one generate=false before its actual requests.
                                frames = creates[first:]
                                expected = [False] * {'text': 1, 'tools': 2, 'compact': 3, 'exec-flags': 1}[scenario]
                                assert frames in (expected, [True]+expected), ('Unexpected native create sequence', frames)
                            if not thread_id:thread_id=next(e['thread_id'] for e in events if e.get('type')=='thread.started')
                    observed=list(server.observed)
                    generated=[r for r in observed if not r['warmup'] and not r['compaction']]
                    expected_generations = {'text': 3, 'pre-turn-compact': 3, 'exec-flags': 1}.get(scenario, 2)
                    assert len(generated) == expected_generations, ('Repeated or skipped generation', observed)
                    assert all(r['wire']==('POST' if transport in ('http','fallback','session-fallback') else 'GET') for r in observed), 'Unexpected transport fallback'
                    expected = creates if creates is not None else [False] * len(observed)
                    assert [r['warmup'] for r in observed] == expected, 'Gateway dropped, repeated or reordered a create'
                    if wire is not None:
                        history = []
                        for index, observed_history in enumerate(server.fallback_history):
                            history.append(('user', fallback_prompt(index)))
                            assert observed_history == history, 'HTTP continuation changed ordered conversation history'
                            history.append(('assistant', fallback_reply(index)))
                    if not catalog and args.require_lite:assert any(r['lite'] for r in observed), 'Default Lite path was not exercised'
                    if catalog:assert any(r['topTools'] for r in observed), 'Explicit catalog path was not exercised'
                    if args.effort:
                        expected_effort = {'persistent': 'disabled', 'ultra': 'max'}[args.effort]
                        assert all(r['effort']==expected_effort for r in generated), 'Unexpected wire effort for synthetic catalog'
                    if scenario in ('tools', 'compact', 'pre-turn-compact'):
                        assert server.tool_sent and server.tool_success_seen, 'Client did not return a successful synthetic tool result'
                    if scenario in ('compact', 'pre-turn-compact'):
                        assert server.compactions == 1 and any(r['context'] for r in generated), 'Compaction/follow-up not consumed'
                    if scenario == 'exec-flags':
                        # The inline explicit profile advertises support_verbosity=false.
                        expected_flags = dict(effort='high', summary='detailed',
                                              verbosity=None if catalog else 'low', serviceTier='flex')
                        assert {name: generated[0][name] for name in expected_flags} == expected_flags, generated[0]
                if args.check_http_reuse:
                    responses = [counts for counts in trace if counts[0]]
                    assert responses == [(2, 2, 2)], (
                        'Expected two tool requests, two chunked terminators and two DONE markers on one socket',
                        responses)
                    print('PASS: both tool requests used one HTTP/1.1 connection and both SSE bodies carried complete framing')
            finally:stop(process)
            with closing(sqlite3.connect(root/'state/core.sqlite')) as db:
                rows=db.execute('SELECT state,usage_json,admission_json,identity,namespace FROM attempts ORDER BY rowid').fetchall()
                if scenario == 'pre-turn-compact':
                    owners = {row[3:] for row in rows}
                    assert len(owners) == 1
                    identity, namespace = next(iter(owners))
                    assert identity == 'fixture' and namespace.startswith('synthetic-default:')
                    compactions = db.execute(
                        """SELECT b.identity,b.namespace,a.identity,a.namespace,a.state
                           FROM bindings b JOIN attempts a ON b.attempt=a.id
                           WHERE b.object_type='context_compaction'""").fetchall()
                    assert compactions == [(identity, namespace, identity, namespace, 'settled')], (
                        'Compaction binding and its attempt used different settlement owners')
            assert len(rows)==server.sequence and all(r[0]=='settled' for r in rows), 'Attempt accounting differs from actual upstream calls'
            # Plain exec identifies itself. App Server clients can supply their own originator.
            if scenario == 'text' and transport in ('http', 'bridge', 'native'):
                version = args.expected_version
                expected_client = dict(kind='exec', transport='websocket' if transport == 'native' else transport)
                if len(version) <= 32 and re.fullmatch(r'[0-9]+(?:\.[0-9]+)+', version):
                    expected_client['version'] = version
                assert all(json.loads(row[2]).get('client') == expected_client for row in rows), (
                    'Client identity, version or ingress transport differs from the fixed exec client')
            usage = [(item['inputTokens'], item['outputTokens']) for item in (json.loads(row[1]) for row in rows)]
            expected = ([fallback_usage(i) for i in range(3)] if wire is not None else
                        [(0, 0) if item['warmup'] else (1, 1) for item in observed])
            if scenario == 'pre-turn-compact':
                expected = [(response['usage']['input_tokens'], response['usage']['output_tokens'])
                            for _, response in server.history]
            assert usage == expected, 'Usage evidence differs by attempt'
            print(json.dumps(dict(transport=transport,effort=args.effort,catalog='explicit' if catalog else 'default',scenario=scenario,prefix=prefix,userTurns=turns,generations=len(generated),warmups=sum(r['warmup'] for r in observed),compactions=server.compactions,liteRequests=sum(r['lite'] for r in observed),upstreamCalls=server.sequence,settled=len(rows),tool=server.tool_name,edge=wire)),flush=True)
    finally:
        server.interrupt();server.server_close();thread.join(5)
    assert not thread.is_alive() and not server.sockets


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--binary',type=Path,required=True)
    parser.add_argument('--codex',required=True);parser.add_argument('--expected-version',required=True)
    parser.add_argument('--effort',choices=['persistent','ultra'],help='Check aliases with the explicit synthetic Astra catalog and text scenario')
    parser.add_argument('--require-lite',action='store_true')
    parser.add_argument('--check-http-reuse', action='store_true',
                        help='Check HTTP/1.1 SSE termination and connection reuse within the tool turn')
    parser.add_argument('--transport',choices=['http','bridge','native','fallback','session-fallback'])
    parser.add_argument('--scenario',choices=['text','tools','compact','pre-turn-compact','exec-flags','spend','status'])
    parser.add_argument('--catalog',choices=['default','explicit'])
    args=parser.parse_args();codex=shutil.which(args.codex)
    assert codex, 'An explicit fixed-version client is required; never silently skip'
    codex=str(Path(codex).resolve())
    version=client_version(codex)
    assert version==args.expected_version, 'Client version differs from the acceptance version'
    print(json.dumps(dict(clientVersion=version,syntheticOnly=True)),flush=True)
    if args.check_http_reuse:
        assert args.transport in ('http', 'bridge') and args.scenario == 'tools' and args.catalog == 'default'
    if args.scenario in ('spend', 'status'):
        assert not (args.transport or args.catalog or args.effort or args.require_lite), 'Choose only the RPC scenario'
        return verify_spend(str(args.binary.resolve()), codex, status_thread=args.scenario == 'status')
    if args.effort:
        assert args.catalog == 'explicit' and args.scenario == 'text' and args.transport in ('http','native')
    if args.scenario in ('pre-turn-compact', 'exec-flags'):
        assert args.transport in (None, 'http', 'bridge', 'native'), 'Use HTTP, bridge or native WS'
    if args.transport == 'session-fallback':
        assert args.scenario == 'text' and args.catalog == 'default', 'Use --scenario text --catalog default for same-thread fallback'
    for transport in ([args.transport] if args.transport else ['http','bridge','native']):
        for catalog in ([args.catalog=='explicit'] if args.catalog else [False,True]):
            for scenario in ([args.scenario] if args.scenario else ['text','tools','compact']):
                run(args,codex,transport,catalog,scenario,'/v1' if catalog else '/backend-api/codex')


if __name__=='__main__':main()
