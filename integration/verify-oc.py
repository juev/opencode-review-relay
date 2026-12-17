"""Drive the installed OpenCode server with deterministic local model responses."""
import json
import os
import pathlib
import runpy
import tempfile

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
BRANCH = 'macos/chat-corrections'


def fixture_plan():
    plan = """# RFC: Correct both outputs

## Summary
Correct fixture.txt and other.txt.
## Problem
One output is wrong and the other is missing.
## Scope
### Included
- Both outputs
### Excluded
- Personal files
## Decisions
- D1. Use plain text for both files.
## Invariants
- I1. Preserve the trailing newline.
## Acceptance criteria
- AC1. fixture.txt contains correct.
- AC2. other.txt contains correct.
## Execution plan"""
    for i, (path, action) in enumerate([('fixture.txt', 'Replace'), ('other.txt', 'Create')], 1):
        plan += f"""
### S{i}. {action} {path}

**Depends on:** none
**Decisions:** D1
**Invariants:** I1
**Acceptance:** AC{i}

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
- Check both files have identical contents.
## Delivery
{delivery}"""
    return f'Relay worktree: `{BRANCH}` from `main`\n\n{plan}' if mode == 'worktree' else plan


def execution_root():
    if mode != 'worktree':
        return root
    directory = run('git', 'for-each-ref', '--format=%(worktreepath)', f'refs/heads/{BRANCH}').stdout.strip()
    assert directory, f'No worktree for {BRANCH}'
    return pathlib.Path(directory)


def tool(name, args, index=0):
    return {'index': index, 'id': f'call_{name}_{len(httpd.requests)}_{index}', 'type': 'function',
            'function': {'name': name, 'arguments': json.dumps(args)}}


def child(role, step, prompt, index=0):
    return tool('subagent', {'agent': 'relay-' + role, 'description': step + ': fixture', 'prompt': prompt}, index)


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
        expected = next(role['variant'] for role in roles.values() if role['model'] == model)
        assert req.get('reasoning_effort') == expected, (model, req.get('reasoning_effort'), expected)
    if 'Ordinary Build' in str(req['messages'][-1]) or 'Ordinary planning' in history:
        assert 'You are the orchestrator.' not in system and 'relay_git' not in tools
        assert 'Stay in Plan. Read' not in system and model == 'plan-test'
        if 'Ordinary Build' in str(req['messages'][-1]):
            assert {'question', 'subagent'} <= tools, tools
        ordinary.append(model)
        return 'Independent turn'
    assert 'PROJECT_RELAY_RULE' in history
    if 'Yes, proceed' in history:
        assert model == 'plan-test'
        if n:
            assert 'Stopped.' in str(replies[-1])
            assert 'Relay finished.' not in history
            assert not tools, tools
            return 'STOPPED_WITH_CAUSE'
        if 'You are the orchestrator.' in system:
            assert 'relay_git' in tools and 'Up to 5 repairs' in system
            return {'tool_calls': [tool('relay_git', {'action': 'stop'})]}
        return 'RFC approved.'
    if model in ('plan-test', 'orchestrator-test') and n == 15:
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
        if 'call_question' in history:
            return 'Decision received'
        assert 'Stay in Plan. Read' in system and 'relay_git' not in tools
        if mode == 'local-only':
            assert 'Только локально.' in history
        if mode == 'worktree':
            assert 'Use a linked worktree' in history
        return {'content': fixture_plan(),
                'tool_calls': [tool('question', {'questions': [{
                    'header': 'RFC approval', 'question': 'Implement this RFC?',
                    'options': [{'label': label, 'description': label} for label in ('Implement', 'Discuss', 'Cancel')]
                }]})]}
    if model in ('worker-test', 'fix-test'):
        assert 'subagent' not in tools and 'relay_git' not in tools
        if 'call_write' in history:
            return 'WRITER_DONE'
        file = 'other.txt' if 'Write: other.txt' in history else 'fixture.txt'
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

    assert model == 'orchestrator-test' and 'You are the orchestrator.' in system and 'relay_git' in tools, (model, tools)
    handoff = 'The user approved this RFC. Orchestrate its implementation now.\n\n' + fixture_plan()
    assert sum(handoff in m['content'] for m in req['messages'] if m['role'] == 'user') == 1
    if replies and 'error' in str(replies[-1]).lower():
        raise AssertionError(str(replies[-1])[:500])
    if n == 0 and mode == 'worktree':
        assert run('git', '-C', execution_root(), 'rev-parse', 'HEAD').stdout == base
    if n == 1:
        assert f'Root: {execution_root()}' in str(replies[-1]), replies[-1]
        return {'tool_calls': [child('worker', 'S1', 'Write: fixture.txt'), child('worker', 'S2', 'Write: other.txt', 1)]}
    if n == 2 or (n == 3 and history.count('WRITER_DONE') < 2):
        return 'Waiting for writers'
    completed = sum(str(m['content']).count('<background-result kind="subagent"')
                    for m in req['messages'] if m['role'] == 'user')
    if completed < {5: 3, 6: 4, 8: 5, 11: 6, 14: 7}.get(n, 0):
        return 'Waiting for child'
    if n == 5:
        assert 'REQUEST CHANGES S2 fixture.txt' in history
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


def guarded(req):
    try:
        return respond(req)
    except Exception as error:
        errors.append((req['model'], repr(error), str(req['messages'][-1])[:450]))
        return 'Fixture failed'


for mode in ('in-place', 'worktree', 'local-only', 'default'):
    errors, reviews, ordinary = [], [], []
    with tempfile.TemporaryDirectory() as raw, probe['server'](guarded) as httpd:
        config = plugin['package'] if mode == 'default' else plugin
        root, env, run = probe['fixture'](pathlib.Path(raw), httpd, MODELS, config)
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
        with probe['opencode'](root, env) as url:
            driver = run('node', ROOT/'drive-opencode.mjs', url, root, mode, check=False, timeout=85)
        if driver.returncode or errors:
            print(mode, errors[:3], driver.stderr[:4000], (root.parent/'opencode.log').read_text()[-1000:])
        assert not errors and driver.returncode == 0
        assert run('git', 'branch', '--show-current').stdout == 'main\n'
        if mode == 'default':
            assert len(ordinary) == 2
            assert run('git', 'status', '--porcelain').stdout == ''
            assert run('git', 'rev-parse', 'HEAD').stdout == base
            print('Default configuration, free-text approval, tool-free stop report and Build handoff passed')
            continue
        assert len(ordinary) == 4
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
        if mode == 'worktree':
            assert run('git', 'rev-parse', 'HEAD').stdout == base
            assert (root/'fixture.txt').read_text() == 'original\n' and not (root/'other.txt').exists()
            assert run('git', '-C', target, 'branch', '--show-current').stdout.strip() == BRANCH
            assert run('git', '-C', target, 'status', '--porcelain').stdout == ''
        assert run('git', '-C', target, 'rev-parse', 'HEAD^').stdout == base
        assert run('git', '-C', target, 'show', '-s', '--format=%s').stdout.strip() == 'Correct both outputs'
        assert all((target/name).read_text() == 'correct\n' for name in ['fixture.txt', 'other.txt'])
        print(f'{mode}: native RFC approval, two workers, repair, review, squash and Build handoff passed')
