import contextlib, http.server, json, os, pathlib, subprocess, threading

ROOT = pathlib.Path(__file__).resolve().parent
CLI = pathlib.Path(os.environ['OPENCODE_RUNTIME']).resolve() / 'node_modules/.bin/opencode'

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_): pass
    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        self.server.requests.append((self.path, req))
        answer = self.server.respond(req)
        if answer is None:  # The fixture held this request until the client cancelled it.
            return
        delta = answer if isinstance(answer, dict) else {'content': answer}
        def frame(delta, finish=None):
            return {'id':'chatcmpl-fixture','object':'chat.completion.chunk','created':1,'model':req['model'],'choices':[{'index':0,'delta':delta,'finish_reason':finish}]}
        finish = 'tool_calls' if 'tool_calls' in delta else 'stop'
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for f in [frame({'role':'assistant', **delta}), frame({}, finish)]:
            self.wfile.write(('data: '+json.dumps(f)+'\n\n').encode())
        self.wfile.write(b'data: [DONE]\n\n')

@contextlib.contextmanager
def server(respond):
    httpd = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    httpd.requests = []
    httpd.respond = respond
    thread = threading.Thread(target=httpd.serve_forever,daemon=True)
    thread.start()
    try: yield httpd
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join()

def fixture(path, httpd, roles, plugin=None):
    path = path.resolve()
    root = path/'project'
    root.mkdir()
    env = {k: os.environ[k] for k in ('PATH','LANG','TMPDIR','OPENCODE_RUNTIME') if k in os.environ}
    env.update(HOME=str(path/'home'), XDG_CONFIG_HOME=str(path/'config'), XDG_CACHE_HOME=str(path/'cache'), XDG_DATA_HOME=str(path/'data'), XDG_STATE_HOME=str(path/'state'), OPENCODE_DISABLE_AUTOUPDATE='true', GIT_CONFIG_NOSYSTEM='1', GIT_OPTIONAL_LOCKS='0')
    pathlib.Path(env['HOME']).mkdir()
    conf = {'model':next(iter(roles)), 'providers':{}}
    for ref in roles:
        provider, model = ref.split('/',1)
        conf['providers'].setdefault(provider, {'package':'@opencode/ai/providers/openai-compatible', 'settings':{'baseURL':f'http://127.0.0.1:{httpd.server_port}/v1/{provider}','apiKey':'fixture-key'},'models':{}})['models'][model] = {
            'capabilities': {'toolCall': True},
            'variants': [{'id': v, 'settings': {'reasoningEffort': v}} for v in ('low', 'medium', 'high')],
        }
    if plugin: conf['plugins'] = [plugin]
    (root/'opencode.json').write_text(json.dumps(conf))
    (root/'fixture.txt').write_text('original\n')
    (root/'AGENTS.md').write_text('PROJECT_RELAY_RULE\n')
    def run(*cmd, **opts):
        return subprocess.run(list(map(str,cmd)), cwd=root, env=env, text=True, capture_output=True, timeout=opts.pop('timeout',35), check=opts.pop('check',True), **opts)
    run('git','init','-b','main')
    run('git','config','user.name','Fixture')
    run('git','config','user.email','fixture@example.invalid')
    run('git','add','.')
    run('git','commit','-m','Fixture')
    return root, env, run

@contextlib.contextmanager
def opencode(root, env):
    import base64, socket, time, urllib.error, urllib.request
    with socket.socket() as probe:
        probe.bind(('127.0.0.1',0))
        port = probe.getsockname()[1]
    url = f'http://127.0.0.1:{port}'
    env['OPENCODE_PASSWORD'] = __import__('secrets').token_urlsafe(24)
    auth = base64.b64encode(f"opencode:{env['OPENCODE_PASSWORD']}".encode()).decode()
    # The web UI can answer before OpenCode has installed its API routes.
    ready = urllib.request.Request(url + '/api/info', headers={'Authorization': 'Basic ' + auth})
    with (root.parent/'opencode.log').open('w+') as log, subprocess.Popen(
        [CLI,'serve','--port',str(port),'--hostname','127.0.0.1'], cwd=root, env=env,
        stdout=log, stderr=log,
    ) as proc:
        try:
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    log.seek(0)
                    raise RuntimeError(log.read())
                try:
                    urllib.request.urlopen(ready, timeout=.2).close()
                    break
                except urllib.error.HTTPError as error:
                    error.close()
                    if error.code != 503:
                        log.seek(0)
                        raise RuntimeError(f'OpenCode readiness failed: HTTP {error.code}\n{log.read()[-4000:]}') from error
                except OSError:
                    pass
                time.sleep(.05)
            else:
                log.seek(0)
                raise RuntimeError(f'OpenCode API readiness timed out\n{log.read()[-4000:]}')
            yield url
        finally:
            proc.terminate()
            try: proc.wait(timeout=4)
            except subprocess.TimeoutExpired: proc.kill(); proc.wait()
