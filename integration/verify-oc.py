import pathlib, tempfile, json, runpy, re
probe = runpy.run_path(str(pathlib.Path(__file__).with_name('probe-runtime.py')))
ROOT, server, fixture, opencode = (probe[key] for key in ('ROOT','server','fixture','opencode'))
PLUGIN = ROOT.parent
ROLES = ['planning/astra-test','routing/sol-route','building/flash-test','fixing/flash-fix','reviewing/sol-review']
TASK = 'Make fixture.txt contain correct newline-terminated output.'
plan = {'steps':[{'id':'S1','title':'Change fixture output','scope':'fixture.txt only','acceptance':['fixture.txt contains correct followed by LF']} ]}

def brief(finding_ids=None):
    body = {
        'action':'proceed',
        'objective':'Repair exact output' if finding_ids else 'Implement exact output',
        'approach':['Replace the file contents with the correct value.'],
        'guardrails':['Change fixture.txt only.'],
        'verification':['Read fixture.txt and confirm the value.'],
    }
    if finding_ids is not None:
        body['findingIds'] = finding_ids
    return json.dumps(body)

def scenario(mode='advisory'):
    assert mode in ('advisory','repair','check')
    stats = {'review':0, 'writes':set(), 'routes':[], 'problems':[]}
    def respond(req):
        try:
            model = req['model']; history = json.dumps(req['messages'])
            if ('title' in history.lower() and len(history) < 2400 and 'fixture.txt contains correct followed by LF' not in history and model not in ('sol-route',) and 'review relay' not in history.lower() and 'plan-first code relay' not in history): return 'Fixture title'
            stats['routes'].append(model)
            if model == 'astra-test' and 'plan-first code relay' in history:
                return json.dumps(plan)
            if model == 'sol-route':
                assert not req.get('tools') and not any(s in history for s in ('WORKER_EXTENDED_TRACE', 'FIXER_EXTENDED_TRACE', 'RAW_TEST_COMMAND_OUTPUT', 'diff --git'))
                if 'open blockers' in history.lower():
                    assert mode == 'repair'
                    return brief(['F1'])
                return brief()
            if model in ('flash-test','flash-fix'):
                tool = next((x for x in req.get('tools',[]) if x.get('function',{}).get('name') == 'write'), None)
                if tool and model not in stats['writes']:
                    assert ('Repair exact output' if model == 'flash-fix' else 'Implement exact output') in history
                    assert 'fixture.txt contains correct followed by LF' in history
                    assert re.search(r'Current working tree ID \(exact\): [a-f0-9]{40,64}', history)
                    stats['writes'].add(model)
                    content = 'correct\n' if mode == 'advisory' or model == 'flash-fix' else 'defective\n'
                    return {'tool_calls':[{'index':0,'id':'call_fixture_'+model,'type':'function','function':{'name':'write','arguments':json.dumps({'path':'fixture.txt','content':content})}}]}
                return 'WORKER_EXTENDED_TRACE' if model=='flash-test' else 'FIXER_EXTENDED_TRACE'
            if model == 'sol-review':
                assert not any(x.get('function',{}).get('name') in ('write','edit','bash','shell','subagent') for x in req.get('tools',[])), [x.get('function',{}).get('name') for x in req.get('tools',[])]
                assert not any(s in history for s in ('WORKER_EXTENDED_TRACE', 'FIXER_EXTENDED_TRACE', 'RAW_TEST_COMMAND_OUTPUT'))
                assert 'diff --git a/fixture.txt b/fixture.txt' in history
                stats['review'] += 1
                if mode == 'repair':
                    if stats['review'] == 1:
                        assert '+defective' in history
                        return json.dumps({'verdict':'changes_requested','findings':[{'severity':'blocking','file':'fixture.txt','summary':'Output is defective','instruction':'Replace defective with correct'}]})
                    assert '+correct' in history
                    return json.dumps({'verdict':'approve','findings':[{'severity':'nit','file':'fixture.txt','summary':'Optional cleanup could follow'}]})
                if mode == 'check':
                    assert '+defective' in history
                    return json.dumps({'verdict':'approve','findings':[]})
                assert '+correct' in history
                return json.dumps({'verdict':'approve','findings':[{'severity':s,'file':'fixture.txt','summary':'Optional '+s} for s in ('minor','nit')]})
            return 'Unexpected fixture prompt'
        except Exception as e:
            stats['problems'].append(repr(e))
            return 'Fixture assertion failed'
    with tempfile.TemporaryDirectory() as raw, server(respond) as httpd:
        roles = dict(zip(('planner','orchestrator','worker','fixer','reviewer'),(dict(zip(('provider','model'),s.split('/'))) for s in ROLES)))
        cmd = "printf 'RAW_TEST_COMMAND_OUTPUT\\n'; " + ('false' if mode == 'check' else 'test -s fixture.txt')
        opts = {'roles':roles,'checks':[{'name':'output','command':cmd}],'maxFixRounds':0 if mode == 'check' else 2,'sessionTimeoutMs':60000}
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
        assert 'relay: approved' in transcript if mode != 'check' else 'fix_exhausted' in transcript and 'relay: approved' not in transcript
        if mode != 'check':
            assert 'Advisory findings' in transcript
        if mode == 'advisory':
            assert 'Optional minor' in transcript and 'Optional nit' in transcript
        assert data['fixture'] == ('defective\n' if mode == 'check' else 'correct\n')
        kids = data['sessions']
        expected_providers = {'planning','building','reviewing'} if mode != 'repair' else {'planning','building','fixing','reviewing'}
        expected_count = 5 if mode == 'repair' else 3
        expected_reviews = 2 if mode == 'repair' else 1
        assert {c['model']['providerID'] for c in kids} == expected_providers
        assert len({c['id'] for c in kids})==len(kids)==expected_count
        assert len([c for c in kids if c['model']['providerID']=='reviewing']) == expected_reviews
        assert 'sol-route' in stats['routes']
        print('PASS', {'advisory':'advisory success','repair':'blocking repair','check':'mandatory-check gate'}[mode])

if __name__ == '__main__':
    scenario('advisory')
    scenario('repair')
    scenario('check')
