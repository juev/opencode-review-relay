"""Drive the installed OpenCode server with deterministic local model responses."""
import json
import os
import pathlib
import re
import runpy
import shutil
import sys
import tempfile
import threading

probe = runpy.run_path(str(pathlib.Path(__file__).with_name('probe-runtime.py')))
ROOT = probe['ROOT']
MODELS = ['planning/plan-test', 'building/worker-test', 'fixing/fix-test', 'reviewing/review-test', 'routing/orchestrator-test']
roles = {name: dict(zip(('provider', 'model'), value.split('/')))
         for name, value in zip(['worker', 'fixer', 'reviewer', 'orchestrator'], MODELS[1:])}
roles['orchestrator']['variant'] = 'high'
roles['worker']['variant'] = 'medium'
roles['fixer']['variant'] = 'low'
roles['reviewer']['variant'] = 'high'
plugin = {'package': os.getenv('RELAY_PACKAGE', str(ROOT.parent)), 'options': {'roles': roles}}
strong = {'provider': 'building', 'model': 'strong-test', 'variant': 'high'}
BRANCH = 'macos/chat-corrections'
outputs = ['fixture.txt', 'other.txt', 'third.txt', 'fourth.txt', 'fifth.txt']
REVISION_REQUEST = 'S2 must also create third.txt.'


def fixture_plan():
    paths = outputs if mode == 'reload' else outputs[:2]
    criteria = '\n'.join(f'- AC{i}. {name} contains correct.' for i, name in enumerate(paths, 1))
    plan = f"""# RFC: Correct the outputs

## Summary
Correct {', '.join(paths)}.
## Problem
One output is wrong and the rest are missing.
## Scope
### Included
- All listed outputs
### Excluded
- Personal files
## Decisions
- D1. Use plain text for all files.
## Invariants
- I1. Preserve the trailing newline.
## Acceptance criteria
{criteria}
## Execution plan"""
    for i, path in enumerate(paths, 1):
        action = 'Replace' if i == 1 else 'Create'
        model_field = ''
        if mode == 'strong':
            model_field = '\n**Worker model:** ' + ('allow-escalation' if i == 1 else 'strong')
        plan += f"""
### S{i}. {action} {path}

**Depends on:** none
**Decisions:** D1
**Invariants:** I1
**Acceptance:** AC{i}{model_field}

#### Context
{action} the output at {path}.
#### Write scope
- {path}
#### Changes
1. Write correct followed by a newline.
#### Edge cases
- No extra lines.
#### Verification
- Read {path} and check its only line is correct.
"""
    delivery = 'Только локально.' if mode == 'local-only' else 'Follow project rules.'
    plan += f"""
## Integration verification
- Check all files have identical contents.
## Delivery
{delivery}"""
    if mode == 'relocate':
        return plan + f'\nUse a new worktree on {BRANCH} from main.'
    return f'Relay worktree: `{BRANCH}` from `main`\n\n{plan}' if mode == 'worktree' else plan


def execution_root():
    if mode not in ('worktree', 'relocate'):
        return root
    directory = run('git', 'for-each-ref', '--format=%(worktreepath)', f'refs/heads/{BRANCH}').stdout.strip()
    assert directory, f'No worktree for {BRANCH}'
    return pathlib.Path(directory)


def tool(name, args, index=0):
    return {'index': index, 'id': f'call_{name}_{len(httpd.requests)}_{index}', 'type': 'function',
            'function': {'name': name, 'arguments': json.dumps(args)}}


def child(role, step, prompt, index=0, session_id=None):
    args = {'agent': 'relay-' + role, 'description': step + ': fixture', 'prompt': prompt}
    if session_id:
        args['sessionID'] = session_id
    return tool('subagent', args, index)


def question(header, text, options, content=None):
    calls = [tool('question', {'questions': [{
        'header': header, 'question': text,
        'options': [{'label': label, 'description': label} for label in options],
    }]})]
    return {'tool_calls': calls} if content is None else {'content': content, 'tool_calls': calls}


def revision_run(tools, history, n, completed):
    if not tools and n == 9 and REVISION_REQUEST in history:
        return 'Revise S2'
    assert 'relay_git' in tools
    files = ['other.txt', 'third.txt']
    if n == 9:
        assert run('git', 'rev-parse', 'HEAD^').stdout == base
        assert (root/'other.txt').read_text() == 'correct\n'
        if '## Revision' in history:
            assert tools == {'relay_git'}
            return {'tool_calls': [tool('relay_git', {'action': 'start'})]}
        if REVISION_REQUEST not in history:
            return question('RFC blocked', REVISION_REQUEST, ('Revise', 'Pause'))
        assert 'Revise' in history
        return 'Revise S2'
    if n == 10:
        return {'tool_calls': [child('fixer', 'S2', '\n'.join('Write: ' + path for path in files))]}
    if completed < {11: 6, 13: 7, 16: 8}.get(n, 0):
        return 'Waiting for child'
    if n in (12, 15):
        return {'tool_calls': [child('reviewer', 'S2' if n == 12 else 'Final', 'Check for correct output')]}
    args = {'action': {11: 'review', 13: 'commit', 14: 'review', 16: 'finish'}[n]}
    if n in (11, 13):
        args['files'] = files
    if n in (13, 16):
        args['message'] = 'Correct all outputs'
    return {'tool_calls': [tool('relay_git', args)]}


def reload_run(model, tools, history, replies, req):
    n = len(replies)
    def markers(marker):
        return sum(str(message.get('content', '')).count(marker)
                   for message in req['messages'] if message['role'] == 'user')
    if n == 2:
        if 'Relay reloaded.' not in history:
            return 'Waiting for first worker'
        interrupted.set()
        assert tools == {'relay_git'} and 'Uncommitted assignments' in history
        assert 'Authorized resumable writer sessions' in history
        return {'tool_calls': [tool('relay_git', {'action': 'start'})]}
    if n == 3:
        if 'Authorized resumable writer sessions' not in history:
            return 'Waiting for resumable worker guidance'
        assert {'relay_git', 'subagent'} <= tools, tools
        messages = req['messages']
        index = next(i for i, message in enumerate(messages)
                     if message['role'] == 'user' and 'Authorized resumable writer sessions' in str(message['content']))
        guidance = str(messages[index]['content'])
        assert '"step":"s1"' in guidance and '"agent":"relay-worker"' in guidance, guidance
        assert '"files":["fixture.txt"]' in guidance, guidance
        session_id = re.search(r'"sessionID":"([^"]+)"', guidance).group(1)
        assert session_id in json.dumps(messages[:index]), 'Recorded child ID was never returned by the native tool'
        return {'tool_calls': [child('worker', 'S1', 'Write: fixture.txt\nContinue after reload.', 0, session_id)]}
    if n > 3:
        n -= 2  # Extra start and same-child continuation after interrupting S1.
    if n == 26:
        assert model == 'plan-test' and 'Relay finished.' in str(replies[-1])
        assert 'relay_git' not in tools
        return 'RFC_COMPLETE'
    assert model == 'orchestrator-test' and 'relay_git' in tools, (model, tools, n)
    assert 'error' not in str(replies[-1:]).lower(), str(replies[-1:])[:400]
    if n == 0:
        args = {'action': 'start'}
    elif n <= 20:
        i, phase = divmod(n - 1, 4)
        name, step = outputs[i], f'S{i+1}'
        if phase == 0:
            return {'tool_calls': [child('worker', step, 'Write: ' + name)]}
        if phase == 1 and markers('WRITER_DONE') < i + 1:
            return 'Waiting for child'
        if phase == 2:
            return {'tool_calls': [child('reviewer', step, 'Check for correct output')]}
        if phase == 3 and markers('APPROVE') < i + 1:
            return 'Waiting for child'
        args = {'action': 'review', 'files': [name]} if phase == 1 else {'action': 'commit', 'message': step}
    elif n in (21, 23):
        args = {'action': 'review'}
    elif n == 22:
        if 'Review to repeat: final' not in history:
            return 'RELOAD_NOW'
        assert tools == {'relay_git'}
        assert run('git', 'rev-parse', 'HEAD~5').stdout == base
        args = {'action': 'start'}
    elif n == 24:
        return {'tool_calls': [child('reviewer', 'Final', 'Check for correct output')]}
    else:
        assert n == 25
        if markers('APPROVE') < 6:
            return 'Waiting for child'
        args = {'action': 'finish', 'message': 'Correct all outputs'}
    return {'tool_calls': [tool('relay_git', args)]}


def respond(req):
    model = req['model']
    history = json.dumps(req['messages'], ensure_ascii=False)
    tools = {t['function']['name'] for t in req.get('tools') or []}
    system = str([m['content'] for m in req['messages'] if m['role'] == 'system'])
    replies = [m for m in req['messages'] if m['role'] == 'tool' and 'call_question' not in m['tool_call_id']]
    n = len(replies)
    if not tools and not replies:
        return "Title"
    if model != 'plan-test':
        expected = next(role['variant'] for role in [*roles.values(), strong] if role['model'] == model)
        assert req.get('reasoning_effort') == expected, (model, req.get('reasoning_effort'), expected)
    if 'Ordinary Build' in str(req['messages'][-1]) or 'Ordinary planning' in history:
        assert 'You are the orchestrator.' not in system and 'relay_git' not in tools
        assert 'Stay in Plan. Read' not in system and model == 'plan-test'
        if 'Ordinary Build' in str(req['messages'][-1]):
            assert {'question', 'subagent'} <= tools, tools
        ordinary.append(model)
        return 'Independent turn'
    assert 'PROJECT_RELAY_RULE' in history
    if mode == 'default' and 'Relay reloaded.' in history:
        assert 'relay_git' in tools
        if not any(message['role'] == 'tool' for message in since_resume(req)):
            return {'tool_calls': [tool('relay_git', {'action': 'start'})]}
        assert 'Root:' in str(replies[-1])
        return 'RESUMED_IN_ORIGINAL_SESSION'
    if 'Yes, proceed' in history:
        assert model == 'plan-test'
        if n:
            assert 'Root:' in str(replies[-1])
            assert 'Relay finished.' not in history
            return 'RETRIED_BUILD' if 'Build returned before finish' in history else 'PREMATURE_RETURN'
        if 'You are the orchestrator.' in system:
            assert 'relay_git' in tools and 'Up to 5 repairs' in system
            return {'tool_calls': [tool('relay_git', {'action': 'start'})]}
        return 'RFC approved.'
    completed = sum(str(m['content']).count('<background-result kind="subagent"')
                    for m in req['messages'] if m['role'] == 'user')
    if mode == 'resumable' and model in ('plan-test', 'orchestrator-test'):
        if n in (13, 14) and not (root.parent/'restarted').exists():
            if n == 13 and 'Relay reloaded.' in history:
                assert tools == {'relay_git'}
                return {'tool_calls': [tool('relay_git', {'action': 'start'})]}
            assert run('git', 'rev-parse', 'HEAD~2').stdout == base
            (root.parent/f'busy-{n}').touch()
            assert resumed_generation.wait(20)
            return None
        if 'Relay reloaded.' in history:
            recent = since_resume(req)
            n = sum(message['role'] == 'tool' for message in recent)
            assert 'Recorded steps' in history and 's1' in history and 's2' in history
            if n == 0:
                assert tools == {'relay_git'}
                return {'tool_calls': [tool('relay_git', {'action': 'start'})]}
            if n == 1:
                assert 'Root:' in str(replies[-1])
                return {'tool_calls': [tool('relay_git', {'action': 'review'})]}
            if n == 2:
                return {'tool_calls': [child('reviewer', 'Final', 'Check for correct output')]}
            if n == 3:
                if not any('<background-result kind="subagent"' in str(message['content'])
                           for message in recent if message['role'] == 'user'):
                    return 'Waiting for child'
                assert 'APPROVE' in history
                return {'tool_calls': [tool('relay_git', {'action': 'finish', 'message': 'Correct both outputs'})]}
            assert n == 4 and 'Relay finished.' in str(replies[-1])
            return 'RESUMED_AND_FINISHED'
    if mode == 'reload' and (model == 'orchestrator-test' or
                             (n and 'Relay finished.' in str(replies[-1]))):
        return reload_run(model, tools, history, replies, req)
    if mode == 'relocate' and model in ('plan-test', 'orchestrator-test') and n:
        if n == 1:
            assert f'Root: {root}' in str(replies[-1])
            return {'tool_calls': [tool('relay_git', {'action': 'worktree', 'branch': BRANCH, 'base': 'main'})]}
        if n == 2 and 'Relay moved to the requested worktree' not in history:
            assert not tools
            return 'Ready to move'
        n -= 2
    if model in ('plan-test', 'orchestrator-test') and n == (17 if mode == 'revision' else 15):
        result = str(replies[-1])
        sha = run('git', '-C', execution_root(), 'rev-parse', 'HEAD').stdout.strip()
        assert f'finish: {sha}' in result and 'Relay finished.' in result, result
        assert 'relay_git' not in tools and 'You are the orchestrator.' not in system
        assert 'shell' in tools
        if mode == 'local-only':
            assert 'Keep this commit local' in result and 'Continue delivery' not in result, result
        else:
            assert 'Continue delivery' in result and 'project rules' in result and 'local-only' in result, result
        return 'RFC_COMPLETE'
    if model == 'plan-test':
        if mode == 'revision' and REVISION_REQUEST in history:
            if 'Correct both pending outputs' in history:
                return 'Decision received'
            assert 'Stay in Plan. Read' in system and 'relay_git' not in tools
            approved, heading, pending = fixture_plan().partition('\n### S2.')
            approved = approved.replace('AC2. other.txt contains correct.',
                                        'AC2. other.txt and third.txt contain correct.')
            pending = pending.replace('**Depends on:** none', '**Depends on:** S1')
            pending = pending.replace('- other.txt\n', '- other.txt\n- third.txt\n')
            pending = pending.replace('Write correct followed by a newline.',
                                      'Write correct followed by a newline to both outputs.')
            pending = pending.replace('Read other.txt and check its only line is correct.',
                                      'Read other.txt and third.txt and check their contents are correct.')
            plan = approved + heading + pending
            plan += '\n\n## Revision\n- S2: Correct both pending outputs, including third.txt.'
            return question('RFC approval', 'Implement this RFC?', ('Implement', 'Discuss', 'Cancel'), plan)
        if 'call_question' in history:
            return 'Decision received'
        assert 'Stay in Plan. Read' in system and 'relay_git' not in tools
        if mode == 'local-only':
            assert 'Только локально.' in history
        if mode == 'worktree':
            assert 'Use a linked worktree' in history
        if mode == 'strong':
            assert 'Strong worker configured: building/strong-test#high' in system
        return question('RFC approval', 'Implement this RFC?', ('Implement', 'Discuss', 'Cancel'), fixture_plan())
    if model in ('worker-test', 'fix-test', 'strong-test'):
        assert 'subagent' not in tools and 'relay_git' in tools, tools
        if mode == 'strong':
            if 'Write: other.txt' in history:
                assert model == 'strong-test' and 'Address every assigned blocker' not in system
            elif 'Escalation:' in history:
                assert model == 'strong-test' and 'Address every assigned blocker' in system
            else:
                assert model == 'worker-test'
        if 'call_write' in history:
            if mode == 'reload' and 'Write: fixture.txt' in history:
                if 'Continue after reload.' in history:
                    assert reload_worker_context, 'Reload happened before the worker tool result was captured'
                    old_tools = [message for message in reload_worker_context if message['role'] == 'tool']
                    assert old_tools and all(old in req['messages'] for old in old_tools), \
                        'Resumed worker lost its earlier tool results'
                    if not reload_state.get('second_write'):
                        reload_state['second_write'] = True
                        return {'tool_calls': [tool('write', {'path': 'fixture.txt', 'content': 'correct\n'})]}
                    assert len([message for message in req['messages'] if message['role'] == 'tool']) > len(old_tools), \
                        'Second write in the reused worker did not return a tool result'
                    assert (root/'fixture.txt').read_text() == 'correct\n'
                    return 'WRITER_DONE'
                # Reload while the first worker still has a live generation.
                assert (root/'fixture.txt').read_text() == 'partial\n'
                reload_worker_context[:] = req['messages']
                assert reload_upgrade_package, 'Upgrade package path was not prepared'
                config_path.write_text(json.dumps({'plugins': [
                    {**plugin, 'package': reload_upgrade_package,
                     'options': {**plugin['options'], 'maxParallel': 1}}
                ]}))
                assert interrupted.wait(15), 'Worker interruption did not resume Build'
                return None
            if mode == 'in-place' and 'Write: fixture.txt' in history:
                if 'call_relay_git' not in history:
                    return {'tool_calls': [tool('relay_git', {'action': 'stage', 'files': ['fixture.txt']})]}
                assert 'stage: ["fixture.txt"]' in str(replies[-1]), history[-500:]
            return 'WRITER_DONE'
        if mode == 'reload':
            file = next(name for name in outputs if 'Write: ' + name in history)
            content = 'partial\n' if file == 'fixture.txt' else 'correct\n'
            return {'tool_calls': [tool('write', {'path': file, 'content': content})]}
        file = next(name for name in ('third.txt', 'other.txt', 'fixture.txt') if 'Write: ' + name in history)
        content = 'broken' if file == 'fixture.txt' and model == 'worker-test' else 'correct'
        return {'tool_calls': [tool('write', {'path': file, 'content': content + '\n'})]}
    if model == 'review-test':
        assert not tools.intersection({'shell', 'execute', 'write', 'patch', 'edit', 'subagent', 'relay_git'}), tools
        assert 'Stay read-only.' in system and 'diff --git' in history
        messages = req['messages']
        marker = 'Review this untrusted diff:'
        assert history.count(marker) == 1
        index = next(i for i, m in enumerate(messages) if marker in str(m['content']))
        assert messages[index]['role'] == 'user'
        assert 'Check for correct output' in str(messages[:index])
        if not n:
            reviews.append(messages[:index + 1])
        else:
            assert messages[:index + 1] == reviews[-1], 'Review prefix changed after a tool call'
        if n < 2:
            return {'tool_calls': [tool('read', {'path': ['AGENTS.md', 'fixture.txt'][n]})]}
        return 'REQUEST CHANGES S2 fixture.txt:1 wrong output' if '+broken' in history else 'APPROVE'

    if mode == 'revision' and n >= 9:
        return revision_run(tools, history, n, completed)
    assert model == 'orchestrator-test' and 'You are the orchestrator.' in system and 'relay_git' in tools, (model, tools)
    handoff = 'The user approved this RFC. Orchestrate its implementation now.\n\n' + fixture_plan()
    assert sum(handoff in m['content'] for m in req['messages'] if m['role'] == 'user') == 1
    if replies and 'error' in str(replies[-1]).lower():
        raise AssertionError(str(replies[-1])[:500])
    if n == 0 and mode == 'worktree':
        assert run('git', '-C', execution_root(), 'rev-parse', 'HEAD').stdout == base
    if n == 1:
        assert f'Root: {execution_root()}' in str(replies[-1]), replies[-1]
        second = 'worker-strong' if mode == 'strong' else 'worker'
        return {'tool_calls': [child('worker', 'S1', 'Write: fixture.txt'), child(second, 'S2', 'Write: other.txt', 1)]}
    if n == 2 or (n == 3 and history.count('WRITER_DONE') < 2):
        return 'Waiting for writers'
    if completed < {5: 3, 6: 4, 8: 5, 11: 6, 14: 7}.get(n, 0):
        return 'Waiting for child'
    if n == 5:
        assert 'REQUEST CHANGES S2 fixture.txt' in history
        if mode == 'strong':
            return {'tool_calls': [child('fixer-strong', 'S1',
                                         'Write: fixture.txt\nEscalation: First review found invalid output.\nCorrect bad output.')]}
        return {'tool_calls': [child('fixer', 'S1', 'Write: fixture.txt\nCorrect bad output.')]}
    if n in (4, 7, 10, 13):
        return {'tool_calls': [child('reviewer', {4: 'S1', 7: 'S1', 10: 'S2', 13: 'Final'}[n], 'Check for correct output')]}
    action = {0: 'start', 3: 'review', 6: 'review', 9: 'review', 12: 'review',
              8: 'commit', 11: 'commit', 14: 'finish'}[n]
    args = {'action': action}
    if n in (3, 6, 9):
        args['files'] = ['other.txt' if n == 9 else 'fixture.txt']
    if action in ('commit', 'finish'):
        args['message'] = 'Correct both outputs' if action == 'finish' else 'Correct output'
    if action == 'finish':
        assert run('git', '-C', execution_root(), 'rev-parse', 'HEAD~2').stdout == base
        if 'Только локально.' in history:
            args['localOnly'] = True
    return {'tool_calls': [tool('relay_git', args)]}


def since_resume(req):
    messages = req['messages']
    resume = max(i for i, message in enumerate(messages)
                 if message['role'] == 'user' and 'Relay reloaded.' in str(message['content']))
    return messages[resume + 1:]


def guarded(req):
    try:
        return respond(req)
    except Exception as error:
        errors.append((req['model'], repr(error), str(req['messages'][-1])[:450]))
        return 'Fixture failed'


modes = ('revision', 'strong', 'relocate', 'resumable', 'reload', 'in-place', 'worktree', 'local-only', 'default')
requested = sys.argv[1:] or modes
if unknown := set(requested).difference(modes):
    raise SystemExit(f'Unknown integration mode: {", ".join(sorted(unknown))}')
for mode in requested:
    errors, reviews, ordinary = [], [], []
    reload_worker_context = []
    reload_state = {}
    reload_upgrade_package = None
    with tempfile.TemporaryDirectory() as raw, probe['server'](guarded) as httpd:
        config = plugin['package'] if mode == 'default' else plugin
        models = MODELS
        if mode == 'strong':
            selected = {name: profile for name, profile in roles.items() if name != 'fixer'}
            config = {**plugin, 'options': {'roles': {**selected, 'workerStrong': strong}}}
            models = [*MODELS, 'building/strong-test']
        root, env, run = probe['fixture'](pathlib.Path(raw), httpd, models, None if mode == 'reload' else config)
        if mode == 'reload':
            # Swap to a separate package directory while the worker is active,
            # then swap back to the original package for the final review reload.
            interrupted = threading.Event()
            config_path = pathlib.Path(env['XDG_CONFIG_HOME'])/'opencode'/'opencode.json'
            config_path.parent.mkdir(parents=True)
            config_path.write_text(json.dumps({'plugins': [config]}))
            source = pathlib.Path(config['package'])
            upgrade = root.parent/'upgrade'
            shutil.copytree(source/'src', upgrade/'src')
            shutil.copyfile(source/'package.json', upgrade/'package.json')
            (upgrade/'node_modules').symlink_to(next(d/'node_modules' for d in (source, *source.parents)
                                                     if (d/'node_modules/@opencode/plugin').exists()))
            reload_upgrade_package = str(upgrade)
            env['UPGRADE_PACKAGE'] = str(source)
        if mode == 'worktree':
            # The fixture already tracks opencode.json, including the plugin and model routes.
            with (root/'AGENTS.md').open('a') as rules:
                rules.write(f'Use a linked worktree on branch {BRANCH} from main for implementation.\n')
            run('git', 'commit', '-m', 'Require linked worktree', '--', 'AGENTS.md')
        if mode != 'default':
            (root/'personal').write_text('staged\n')
            run('git', 'add', 'personal')
            (root/'personal').write_text('unstaged\n')
        base = run('git', 'rev-parse', 'HEAD').stdout
        resumed_generation = threading.Event()
        with probe['opencode'](root, env) as url:
            driver = run('node', ROOT/'drive-opencode.mjs', url, root, mode, check=False, timeout=85)
            resumed_generation.set()
        if driver.returncode or errors:
            print(mode, errors[:3], driver.stderr[-6000:], (root.parent/'opencode.log').read_text()[-1000:])
        assert not errors and driver.returncode == 0
        assert run('git', 'branch', '--show-current').stdout == 'main\n'
        if mode == 'default':
            assert len(ordinary) == 2
            assert run('git', 'status', '--porcelain').stdout == ''
            assert run('git', 'rev-parse', 'HEAD').stdout == base
            with probe['opencode'](root, env) as url:
                resumed = run('node', ROOT/'drive-opencode.mjs', url, root, 'restart', check=False, timeout=85)
            assert not errors and resumed.returncode == 0, (errors[:2], resumed.stderr[:2000])
            print('Free-text approval, automatic continuation, restart, same-session resume and cancellation passed')
            continue
        if mode == 'resumable':
            assert len(ordinary) == 3
            (root.parent/'restarted').touch()
            with probe['opencode'](root, env) as url:
                resumed = run('node', ROOT/'drive-opencode.mjs', url, root, 'complete', check=False, timeout=85)
            assert not errors and resumed.returncode == 0, (errors[:2], resumed.stderr[:2000])
        else:
            assert len(ordinary) == 4
        if mode == 'revision':
            assert len(reviews) == 4 and str(reviews[-1][-1]['content']).count('+correct') == 3
            assert run('git', 'rev-parse', 'HEAD^').stdout == base
            assert run('git', 'status', '--porcelain').stdout == 'AM personal\n'
            assert all((root/name).read_text() == 'correct\n' for name in outputs[:3])
            print('revision: pending edits and step commit preserved across Plan, Build and final review')
            continue
        if mode == 'reload':
            assert len(reviews) == 6 and str(reviews[-1][-1]['content']).count('+correct') == 5
            assert run('git', 'rev-parse', 'HEAD^').stdout == base
            assert run('git', 'status', '--porcelain').stdout == 'AM personal\n'
            assert run('git', 'show', ':personal').stdout == 'staged\n'
            assert (root/'personal').read_text() == 'unstaged\n'
            assert all((root/name).read_text() == 'correct\n' for name in outputs)
            assert interrupted.is_set()
            print('reload: interrupted worker, five commits, package replacement, fresh final review and one squash passed')
            continue
        assert len(reviews) == 4
        patches = [str(prefix[-1]['content']) for prefix in reviews]
        assert '+broken' in patches[0] and all('+broken' not in p for p in patches[1:])
        assert 'fixture.txt' in patches[1] and 'other.txt' not in patches[1]
        assert 'other.txt' in patches[2] and 'fixture.txt' not in patches[2]
        assert patches[-1].count('+correct') == 2
        assert run('git', 'status', '--porcelain').stdout == 'AM personal\n'
        assert run('git', 'show', ':personal').stdout == 'staged\n'
        assert (root/'personal').read_text() == 'unstaged\n'
        target = execution_root()
        if mode in ('worktree', 'relocate'):
            assert run('git', 'rev-parse', 'HEAD').stdout == base
            assert (root/'fixture.txt').read_text() == 'original\n' and not (root/'other.txt').exists()
            assert run('git', '-C', target, 'branch', '--show-current').stdout.strip() == BRANCH
            assert run('git', '-C', target, 'status', '--porcelain').stdout == ''
        assert run('git', '-C', target, 'rev-parse', 'HEAD^').stdout == base
        assert run('git', '-C', target, 'show', '-s', '--format=%s').stdout.strip() == 'Correct both outputs'
        assert all((target/name).read_text() == 'correct\n' for name in ['fixture.txt', 'other.txt'])
        print(f'{mode}: native RFC approval, two workers, repair, review, squash and Build handoff passed')
