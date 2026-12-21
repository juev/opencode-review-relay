# opencode-review-relay

Use `/rfc` to discuss a change in OpenCode, approve a Markdown plan and have
Build coordinate native workers and independent reviewers. Relay works in
your current checkout by default. It commits reviewed steps and squashes them into one
local commit after the combined change passes review.

## Install

Use OpenCode **2.5.1**, Node.js **22.19+** and a Git checkout with an existing
commit. Add the package to `~/.config/opencode/opencode.jsonc` or the project's
`opencode.jsonc`:

```jsonc
{
  "plugins": ["opencode-review-relay"]
}
```

The package includes the planning, orchestration and review skills. To use
Terra at high effort for orchestration, set `roles` in the plugin's `options`:

```json
{
  "roles": {
    "orchestrator": { "provider": "openai", "model": "gpt-6.1-terra", "variant": "high" }
  }
}
```

Each role accepts an optional `variant` supported by its model. Keep the
variant separate from the model ID. Omit `orchestrator` to use Build's
model. See the [complete configuration example](opencode.jsonc.example).

Set `roles.workerStrong` to opt in to a second worker model for complex
steps. Give it a `provider`, `model` and optional `variant`, just like
`roles.worker`. Plan can mark a step `Worker model: strong` to use it from
the start, or `Worker model: allow-escalation` to let Build switch the step
once after an observed implementation or verification blocker. You see the
choice before approving the RFC. Steps without a marker use the standard worker.

An omitted `roles.fixer` inherits the worker model selected for the step.
An explicit fixer, the final fixer and all reviewers keep their normal routing.
Escalations survive `/rfc resume` and share the existing repair limit. See
[worker model selection](docs/specs/relay-workflow.md#worker-model-selection).

## Run an RFC

```text
/rfc Reject duplicate names when importing a project. Cover the failure case.
```

1. Plan investigates the project and asks about open decisions. The RFC
   starts with a summary and scope. Each implementation step lists its
   dependencies, files, expected behavior and checks.
2. Choose **Implement** to approve, **Discuss** to revise, or **Cancel** to
   stop. You can also type a reply. Plan interprets free text, so use the
   buttons for an unambiguous decision. Switching agents manually does not
   approve a proposal.
3. Build checks the approved steps against the checkout and delegates ready
   steps to native subagents. In the TUI, press **↓** to
   open the subagent picker, **Enter** to inspect a session, **Ctrl+D** to
   interrupt the selected child and **↑** in a child to return to its parent.
4. Workers run assigned checks and fix their own errors. The orchestrator
   checks the diff and worker report against the acceptance criteria. It
   reuses current local results unless gaps, risks or project rules call
   for another run. Independent review, integration checks and required
   checks before commit and publication still apply.
   After `finish`, Build continues delivery under your project rules and
   instructions. Ask for a local-only result to stop at the local commit.

Ordinary Plan and Build conversations do not start Relay.

The [RFC layout](docs/specs/relay-workflow.md#proposal-layout) is part of the
planning skill. Plan defines behavior, scope, risks and acceptance criteria.
For a large change, Plan checks existing behavior before proposing fixes that
depend on it. It separates changes that can be reviewed and verified independently.
Workers investigate implementation details.
You approve each visible edition of the plan. Build can run steps sequentially
if it discovers a conflict. During integration, Build can assign a fresh
fixer any file approved for a step without asking you again. If the work
needs a different design or exceeds the approved scope, Build explains the
blocker and offers to revise the plan in the same session.

The reviewer lists all confirmed S1/S2 blockers in one pass. The fixer gets
them together and checks each reported scenario and a related case. Other
proven defects appear under `Non-blocking` and do not trigger repairs.

Each reviewer gets the complete patch before its tool history. This lets a
provider reuse the patch across requests in that review when prompt caching
is available.

## Working in a new branch

You can plan on `master` and ask for a new branch or worktree during the
interview. Plan also uses a new worktree when the project requires one.
In either case, Plan starts the proposal with the new branch and its
starting ref, for example:

```text
Relay worktree: `macos/chat-corrections` from `origin/main`
```

Check both names before choosing **Implement**. The backticks keep underscores
visible. Relay creates the worktree through OpenCode and moves the same session
there before starting work. The original checkout keeps its local edits.
**Discuss** and **Cancel** create nothing.

If an approved plan names a new checkout but omits the header, the
orchestrator can still create it before the first assignment, including
after `/rfc resume`. It uses `relay_git worktree` for a separate directory
or `branch` to switch in place. `status` shows the current branch, HEAD
and local changes. `fetch` refreshes branches from a configured remote.

Relay must be available in the new checkout. If the move fails, Relay reports
the cause and the worktree path when available. Check that directory before
starting another RFC. A second approval in Build cannot resume a stopped run.

## Working with local changes

You can start with staged, unstaged or untracked files. Relay reserves those
paths for you. If an RFC needs one of them, resolve the overlap before running
that step. Avoid editing files assigned to active workers.

Some checks compare generated files against the Git index. The orchestrator,
worker or fixer can use `relay_git stage` for the step's assigned files,
then repeat the check. `unstage` keeps the edits and removes only Relay's
staging. Review includes staged changes. Pausing or cancelling leaves the
index in place.

Workers share the checkout, including dependencies and build outputs. Native
file edits follow the assigned paths. Shell commands run with the permissions
of the OpenCode server and can affect other files. There is no sandbox or
automatic rollback.

On failure, inspect `git status`, `git diff` and `git log`. Earlier step
commits and unfinished edits stay in place.

## Revise or pause an RFC

Choose **Revise** at a blocker or run `/rfc revise <what changed>` in the
original session. Plan shows what changed and presents the updated proposal.
Choose **Implement** to approve it or **Cancel** to keep the previous plan
paused. Step commits and unfinished edits stay with the RFC. For example, if
an import check finds another format that loses data, revise that step's
write scope and checks before continuing to its dependent steps.

Press Esc in the parent session to pause an approved Build. In the execution
checkout, use these commands:

| Command | Result |
| --- | --- |
| `/rfc status` | Show the original session, plan edition, recorded steps, pending files and repair counts. |
| `/rfc revise [request]` | Open Plan in the original session to amend the approved RFC. |
| `/rfc resume` | Verify the checkout and continue the saved plan in the original session. |
| `/rfc cancel` | Abandon the RFC from its original session. Keep all commits, edits and the worktree. |

Relay shows status and errors in chat. If `/rfc` finds an unfinished run,
return to its original session to revise or resume it.
Relay saves the original request, approved plan and progress in
OpenCode plugin storage until `finish` or `/rfc cancel`. Neither
leaves a history entry in plugin storage. After a server restart, use
`/rfc resume`. A saved plan alone cannot start execution.

If Build returns early or fails, Relay retries up to three times without
progress, after 1, 2 and 4 seconds. It pauses when retries or repair rounds
run out. Resuming or revising a plan does not reset repair counts. Use a
revision to approve more attempts for a specific step or for final review.

## Updating Relay during an RFC

If OpenCode reloads Relay during an approved Build, the parent session can
continue without another approval. Reload interrupts the active turn of each
child. After verifying the checkout, Build can resume an interrupted worker
or fixer in its original child session, with its conversation and tool
history, if Relay recorded that session and the assignment still matches.
If the session is unavailable or the checkpoint predates this feature, Build
uses a fresh child when the assignment needs more work.
Continuing the same assignment does not use another repair round.

Relay keeps the step commits. Build inspects unfinished work, repeats the
relevant checks and requests a fresh review before committing or squashing.

Finish runs started before 0.15.0 before upgrading. Automatic reload needs
the same server process and a replacement plugin within five minutes. After
that, use `/rfc resume`. Recovery starts in Build, after any worktree move.
If Git history or pending files changed unexpectedly, inspect the checkout
before retrying. Relay does not roll back your edits.

## Upgrading from 0.9.x

- Replace the Plan → `/relay-run` workflow with `/rfc`. The hidden JSON plan,
  `/relay` panel and Alt+R binding are gone. Workers share one checkout.
- Successful runs now create a commit. Previously Relay staged the result.
- `maxParallel` defaults to 2 (1–4). `maxFixRounds` defaults to 5 (0–10)
  per step and separately for integration. Set it to 0 to pause at the first
  required repair.
- Remove `checks`, `prepare`, `generate`, `stepChecks`, `checkLog`, `approval`,
  `maxSteps`, `sessionTimeoutMs`, `keepSessions` and `maxDiffBytes`. Relay
  logs ignored options. Put required checks in project instructions. The
  orchestrator follows those instructions and interprets Markdown reviews.

See the [workflow contract](docs/specs/relay-workflow.md) for role boundaries,
review evidence and Git behavior.

## Development

```sh
npm ci
npm test
runtime=$(mktemp -d)
npm install --prefix "$runtime" @opencode/cli@2.5.1 @opencode/client@2.5.1
OPENCODE_RUNTIME="$runtime" python3 integration/verify-oc.py
```

The integration test drives an isolated OpenCode server with scripted local
model responses. Python is only needed for that test.

## License

[MIT](LICENSE)
