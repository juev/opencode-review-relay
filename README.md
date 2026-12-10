# opencode-review-relay

A plan-first review relay for [OpenCode](https://opencode.ai) 2.x. You get a
read-only planner, deterministic step dispatch, a tool-free orchestrator that
writes small guidance briefs, scoped worker steps, bounded fixes, and an
independent reviewer that judges the real cumulative Git diff. Nothing is
approved unless the plugin's own gate passes.

```
/relay-plan add a --json flag to the CLI
   ↳ read-only planner drafts steps; nothing is executed
/relay-run <plan-hash>
   ↳ approve that exact plan and start
```

Requires OpenCode **2.5.1** with `@opencode/plugin` **2.5.1**, Git, and a POSIX
shell for checks.

## What a run guarantees

- `/relay-plan` only reads. The planner session is created with a permission
  ruleset that denies every action except `read`, `glob` and `grep`.
- The candidate is bound to Git tree SHAs, not to model claims. A run starts
  only when the working tree is clean and identical to the recorded baseline.
- Steps run **sequentially** in one working tree, in plan order chosen by the
  plugin. Each step gets a fresh worker session; each repair gets a fresh fixer
  session; each review round gets a fresh reviewer session.
- The orchestrator model has no tools, no shell and no review tools. It authors
  a bounded structured brief for each worker and fixer. The plugin supplies the
  approved scope and acceptance criteria unchanged, and the brief cannot alter
  them.
- The reviewer receives the full cumulative `git diff` from the baseline and
  the acceptance criteria — never a worker transcript.
- `blocking` review findings trigger a fix. `minor` and `nit` findings are
  advisory: they are kept in the final report for the exact accepted candidate
  but do not block. Failed mandatory checks, a truncated diff and stale trees
  still block.
- `approved` is emitted only when **all** of these hold: every plan step is
  done, every operator-configured check passes, the reviewer approved without a
  blocking finding, the diff was not truncated, and the candidate tree differs
  from the baseline.
- The relay never commits, pushes, resets, checks out, cleans or stashes. It
  never writes your real Git index. It never discards changes.

## Install

After cloning the repository and running `npm ci` in the checkout, add this to `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-review-relay",
      "options": {
        "roles": {
          "planner": { "provider": "astra", "model": "astra-reasoner" },
          "orchestrator": { "provider": "sol", "model": "sol-1" },
          "worker": { "provider": "flash", "model": "flash-2" },
          "fixer": { "provider": "flash", "model": "flash-2-fix" },
          "reviewer": { "provider": "sol", "model": "sol-1" }
        },
        "checks": [{ "name": "unit", "command": "npm test" }]
      }
    }
  ]
}
```

Local checkout: use `"package": "/absolute/path/to/opencode-review-relay"` (a
directory, not a file). See `opencode.jsonc.example` for the full option set.

The provider/model names above are only examples. The plugin uses exactly the
pairs you configure; it has no built-in models. `fixer` is optional — see
[Fixer](#fixer).

## Roles

| Role | Purpose | Tools | Fresh session |
| --- | --- | --- | --- |
| planner | explore the repo and draft the step plan | read/glob/grep only | per `/relay-plan` |
| orchestrator | author a bounded guidance brief for each worker/fixer | none (stateless `generate.text`) | no session |
| worker | implement one scoped step | agent defaults | per step |
| fixer | resolve the selected blocking findings | agent defaults | per fix |
| reviewer | judge the cumulative diff against acceptance | read/glob/grep only | per review round |

Independence here means a **separate role and a fresh session with no shared
conversation** — not a different model. Any roles may use the same
provider/model; `roles.fixer` defaults to the worker's model when omitted.
The planner and reviewer do not have to differ from the orchestrator either.

## Workflow

1. `/relay-plan <task>` checks that the repository is clean at `HEAD`, runs the
   read-only planner, validates the plan format, and stores it as **pending**
   for the current session. The plan is printed as a short receipt.
2. `/relay-run <plan-hash>` in the same session re-checks the directory, the exact plan
   bytes and hash, the baseline commit and a clean working tree. Only then does
   it consume the pending plan (single use) and start.
3. For each step, the plugin picks the first pending step in plan order. The
   tool-free orchestrator writes a bounded brief (objective, approach,
   guardrails, verification) while the plugin supplies the approved scope and
   acceptance criteria unchanged. A fresh worker implements that step only. The
   plugin fingerprints the tree; no change is a failure.
4. Configured checks run. A fresh reviewer reads the cumulative diff and the
   acceptance criteria for the steps reached so far. The last review covers
   the entire approved plan and all configured checks must pass at that point.
5. If there are blocking findings or failing checks, the orchestrator may select
   a bounded subset of the open blocker IDs and write a repair brief. A fresh
   fixer resolves only those blockers, and a fresh reviewer reviews again. The
   total number of fixes is capped by `maxFixRounds`. Advisory (`minor`/`nit`)
   findings do not trigger a fix.
6. The gate runs only on the current candidate. A stale tree, failed check,
   truncated diff, inconsistent review or any blocking finding blocks approval.
   Advisory findings on the final candidate are recorded and shown in the final
   report.

Anything ambiguous, malformed or non-progressing fails the run with a stable
code instead of approving.

## Git fingerprinting

The plugin computes a tree SHA for the working tree with a **temporary index**
(`GIT_INDEX_FILE` in a throwaway directory):

1. seed the temp index from the baseline tree (`git read-tree <tree>`);
2. `git add -A` to stage tracked edits, deletions and untracked non-ignored
   files into that temp index;
3. `git write-tree` to get the candidate tree SHA;
4. `git diff-tree -r -p --no-renames` between baseline and candidate for the
   review diff.

Your `.git/index`, working tree, refs and stash are never written. The tests
assert that a staged change survives fingerprinting byte-for-byte.

### What is covered

- Tracked file edits, additions and deletions.
- Untracked files that Git does not ignore.

### What is not covered

- **Ignored files.** Anything matched by `.gitignore` is invisible to the
  fingerprint, the diff and the reviewer. A worker can write ignored build
  output, caches or logs without the relay noticing. If ignored files matter
  for your task, commit a fixture instead of relying on them.
- Binary changes are reported as `Binary files differ`; the reviewer sees that
  a file changed but not its content. Do not expect approval on binary-heavy
  work without additional checks.
- Changes made outside the repository top level, submodule contents, and files
  changed and reverted between two observations.

The relay always covers the **whole repository top level**, even if OpenCode was
started in a subdirectory.

## Trust boundaries

There is **no sandbox**. This is a review workflow, not a security boundary.

- Workers and fixers get your agent's normal permissions. They can read any file
  the agent can read (including secrets in the checkout), run commands, use the
  network and modify anything in the repository. Use a dedicated worktree or
  checkout for untrusted tasks.
- The planner and reviewer are narrowed with a deny-all ruleset that then allows
  `read`, `glob` and `grep`. This relies on OpenCode permission enforcement and
  on those tools being read-only; it is not an OS sandbox.
- The orchestrator never gets tools or a session, only `generate.text`. Its
  brief is guidance: the plugin still supplies the approved scope, acceptance
  criteria and exact tree ID to the worker, and the worker cannot change them.
  The brief author receives verified blocker IDs/summaries but no raw check logs,
  diff text or transcripts. A brief that tries to set protected fields or the
  gate fails closed.
- Checks are arbitrary operator-configured shell commands. Treat them as trusted
  code; they run with your environment. Use lightweight local checks only and
  run heavy verification in CI.
- Git clean/smudge filters and `textconv` drivers can execute programs. The relay
  disables `textconv` and external diffs for its own diff, but `git add` still
  honours repository attributes. Only run this in repositories you trust.
- Role sessions are separate entries titled `relay · …`, linked only by
  metadata. OpenCode 2.5.1 would automatically forward a native child session's
  complete final text to its parent. Set `keepSessions: false` to remove
  successful role sessions; this also removes the full planner transcript.
- The parent session receives only short synthetic status receipts. Command
  notifications can wake the interactive session; the configured orchestration
  model is a separate tool-free call and receives neither worker transcripts nor
  raw check logs.
- The pending plan lives in OpenCode plugin storage, keyed by the parent session.
  It contains the task, plan and baseline commit/tree — no file contents.

## Fixer

`roles.fixer` is optional. When omitted it uses the worker's provider/model, but
still runs in its own fresh fixer session with only the selected blockers in
context. Fixes are bounded by `maxFixRounds` (total per run) and scoped to the
blocker IDs the orchestrator selected in its repair brief. The fixer receives
the authoritative blocker evidence, including a scoped tail for a failing check,
while the orchestrator receives only blocker IDs and summaries.

## Review severity

The reviewer is told to reserve `blocking` for a defect, regression, missed
acceptance criterion, data-loss or corruption risk, security problem,
compatibility break, or other real correctness risk. `minor` and `nit` are
advisory. To fail closed, a missing severity defaults to `blocking`,
`approve` with a blocking finding is malformed, and `changes_requested`
without at least one blocking finding is malformed.

## Guidance briefs

The tool-free orchestrator returns a bounded JSON brief: `objective`,
`approach`, `guardrails` and `verification`, plus an optional `findingIds`
subset during a repair. Unknown fields are rejected, so the model cannot supply
its own `scope`, `acceptance`, `verdict` or gate bypass. The plugin always
passes the approved scope/acceptance and the exact current tree ID separately,
and the worker treats the brief as guidance rather than an enforcement or
completion signal. A brief may instead return `{"action":"stop","reason":"…"}`
when a human decision is genuinely required.

## Configuration

| Option | Default | Meaning |
| --- | --- | --- |
| `roles.planner` | required | `{ provider, model }` for the read-only planner |
| `roles.orchestrator` | required | tool-free model that writes structured briefs and may stop |
| `roles.worker` | required | model for step workers |
| `roles.reviewer` | required | model for reviewers (separate session, model may match the worker) |
| `roles.fixer` | worker model | optional fixer model; separate session, defaults to `roles.worker` |
| `checks` | required | non-empty `[{ name, command, timeoutMs? }]`; at least one is required to approve |
| `maxFixRounds` | `3` | total fix dispatches per run (`0`–`10`) |
| `maxDiffBytes` | `120000` | diff budget; exceeding it truncates and blocks approval |
| `maxSteps` | `12` | planner step cap (`1`–`30`) |
| `sessionTimeoutMs` | `1800000` | per-session idle wait before interrupt/fail |
| `keepSessions` | `true` | keep role sessions for inspection |

`checks` is deliberately non-empty: a relay that approves without running any
operator check would be a rubber stamp.

## Failure codes

| Code | Meaning |
| --- | --- |
| `invalid_config` | options missing or inconsistent |
| `not_a_git_repository` | the session directory is not inside a Git repository |
| `git_missing` / `git_failed` / `git_output_too_large` | Git could not be run or failed |
| `no_baseline_commit` | the repository has no `HEAD` commit |
| `malformed_plan` | planner output is not a valid step plan |
| `malformed_brief` | orchestrator brief is malformed, out of bounds, or changes a protected field |
| `dirty_repo` / `baseline_changed` / `plan_binding_failed` | the start preconditions no longer hold (reported as text) |
| `stale_baseline` | the tree changed between approval and run start |
| `stale_tree` | the tree changed outside a worker/fixer dispatch (or during checks/review) |
| `no_progress` | a worker or fixer produced no tree change |
| `malformed_review` | reviewer output is malformed or self-contradictory |
| `fix_exhausted` | the fix budget ran out |
| `gate_blocked` | final gate rejected the candidate |
| `session_timeout` / `session_error` / `incomplete_result` / `empty_result` | a role session failed |
| `diff_failed` / `fingerprint_failed` | Git plumbing failed |

## Failure recovery

A run is single-use: `/relay-run` consumes the pending plan before dispatch. If
it fails, inspect the message, fix the repository or configuration, then run
`/relay-plan` again. A stale or moved baseline always requires a new plan —
that is the point of binding the exact bytes you approved.

## Development

```sh
npm test          # node --test test/
runtime=$(mktemp -d)
npm install --prefix "$runtime" @opencode/cli@2.5.1 @opencode/client@2.5.1
OPENCODE_RUNTIME="$runtime" python3 integration/verify-oc.py
```

Tests use only the Node standard library (`node:test`, `node:assert`) plus real
temporary Git repositories and a simulated full loop. One test imports the real
`@opencode/plugin` when it is installed to confirm the exported definition is
accepted; the rest run without dependencies.
The integration test starts the actual OpenCode server with a temporary Git
repository and local scripted model endpoints. It checks exact role routing,
fresh sessions, invalid plan approval, context isolation, an advisory success,
a blocking review/fix/re-review cycle, and rejection when a mandatory check
fails despite reviewer approval. It does not call live model providers.

Layout:

- `src/core/` — host-neutral logic: plan, brief and review protocols, gate,
  relay state machine, Git fingerprinting, checks, prompts.
- `src/adapter/opencode.js` — the single OpenCode V2 adapter.
- `src/plugin.js` — commands and approval binding; `src/index.js` — `Plugin.define`.

There is no sandbox, auto-commit, parallel dispatch, GUI/TUI part, Pi adapter or
other feature beyond the relay described here.

## License

MIT. Original code; no third-party source was copied.
