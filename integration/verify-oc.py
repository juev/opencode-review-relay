import pathlib, tempfile, json, runpy, sys
probe = runpy.run_path(str(pathlib.Path(__file__).with_name('probe-runtime.py')))
ROOT, server, fixture, opencode = (probe[key] for key in ('ROOT','server','fixture','opencode'))
PLUGIN = ROOT.parent
ROLES = ['planning/astra-test','routing/sol-route','building/flash-test','fixing/flash-fix','reviewing/sol-review']
TASK = 'Make fixture.txt contain correct newline-terminated output.'
plan = {'steps':[{'id':'S1','title':'Change fixture output','scope':'fixture.txt only','acceptance':['fixture.txt contains correct followed by LF']} ]}

def scenario(block=False):
    stats = {'review':0, 'writes':set(), 'routes':[], 'problems':[]}
    def respond(req):
        try:
            model = req['model']; messages = req['messages']; history = json.dumps(messages)
            if ('title' in history.lower() and len(history) < 2400 and 'fixture.txt contains correct followed by LF' not in history and model not in ('sol-route',) and 'review relay' not in history.lower() and 'plan-first code relay' not in history): return 'Fixture title'
            stats['routes'].append(model)
            if model == 'astra-test' and 'plan-first code relay' in history:
                return json.dumps(plan)
            if model == 'sol-route':
                assert not any(s in history for s in ('WORKER_EXTENDED_TRACE', 'FIXER_EXTENDED_TRACE', 'RAW_TEST_COMMAND_OUTPUT', 'diff --git'))
                if 'open blockers' in history.lower():
                    return json.dumps({'action':'fix','findingIds':['F1'] if not block else ['C1']})
                return json.dumps({'action':'run-step','stepId':'S1'})
            if model in ('flash-test','flash-fix'):
                tool = next((x for x in req.get('tools',[]) if x.get('function',{}).get('name') == 'write'), None)
                if tool and model not in stats['writes']:
                    stats['writes'].add(model)
                    return {'tool_calls':[{'index':0,'id':'call_fixture_'+model,'type':'function','function':{'name':'write','arguments':json.dumps({'path':'fixture.txt','content':'defective\n' if model=='flash-test' else 'correct\n'})}}]}
                return 'WORKER_EXTENDED_TRACE' if model=='flash-test' else 'FIXER_EXTENDED_TRACE'
            if model == 'sol-review':
                assert not any(x.get('function',{}).get('name') in ('write','edit','bash','shell','subagent') for x in req.get('tools',[])), [x.get('function',{}).get('name') for x in req.get('tools',[])]
                assert not any(s in history for s in ('WORKER_EXTENDED_TRACE', 'FIXER_EXTENDED_TRACE', 'RAW_TEST_COMMAND_OUTPUT'))
                assert 'diff --git a/fixture.txt b/fixture.txt' in history
                stats['review'] += 1
                assert '+defective' in history if stats['review']==1 else '+correct' in history
                if stats['review'] == 1 and not block:
                    return json.dumps({'verdict':'changes_requested','findings':[{'severity':'minor','file':'fixture.txt','summary':'Output is defective','instruction':'Replace defective with correct'}]})
                return json.dumps({'verdict':'approve','findings':[]})
            return 'Unexpected fixture prompt'
        except Exception as e:
            stats['problems'].append(repr(e))
            return 'Fixture assertion failed'
    with tempfile.TemporaryDirectory() as raw, server(respond) as httpd:
        roles = dict(zip(('planner','orchestrator','worker','fixer','reviewer'),(dict(zip(('provider','model'),s.split('/'))) for s in ROLES)))
        cmd = "printf 'RAW_TEST_COMMAND_OUTPUT\\n'; " + ('false' if block else 'test -s fixture.txt')
        opts = {'roles':roles,'checks':[{'name':'output','command':cmd}],'maxFixRounds':0 if block else 2,'sessionTimeoutMs':60000}
        root, env, run = fixture(pathlib.Path(raw),httpd,ROLES,{'package':str(PLUGIN),'options':opts})
        with opencode(root,env) as url:
            result = run('node', ROOT/'drive-opencode.mjs',url,root,'relay-plan:'+TASK,'relay-run:invalid-hash','relay-run:approved-plan',check=False,timeout=75)
        print(result.stderr[:3000]); print((root.parent/'opencode.log').read_text()[-3500:]); print('Stats:',stats)
        assert result.returncode == 0, result.returncode
        data=json.loads(result.stdout)
        assert not stats['problems'], stats['problems']
        transcript = json.dumps(data['messages'])
        assert 'plan ready' in transcript and 'approval did not match' in transcript
        assert not any(s in transcript for s in ('WORKER_EXTENDED_TRACE','FIXER_EXTENDED_TRACE','RAW_TEST_COMMAND_OUTPUT','diff --git'))
        assert 'relay: approved' in transcript if not block else 'fix_exhausted' in transcript and 'relay: approved' not in transcript
        assert data['fixture'] == ('defective\n' if block else 'correct\n')
        kids = data['sessions']
        assert {c['model']['providerID'] for c in kids} == ({'planning','building','reviewing'} if block else {'planning','building','fixing','reviewing'})
        assert len({c['id'] for c in kids})==len(kids)==(3 if block else 5)
        assert len([c for c in kids if c['model']['providerID']=='reviewing']) == (1 if block else 2)
        assert 'sol-route' in stats['routes']
        print('PASS', 'mandatory-check gate' if block else 'fresh-session fix/re-review')

if __name__ == '__main__':
    scenario()
    scenario(block=True)
