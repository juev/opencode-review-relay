# Developing OpenCode Review Relay

Keep the [README](README.md) and [workflow specification](docs/specs/relay-workflow.md)
in sync with changes to the native RFC workflow introduced in 0.10.0.
The Git rules below describe what Relay does during an approved run. They do
not authorize agents working on this repository to commit or rewrite history.

Use native OpenCode features for sessions, permissions, and navigation. Keep
agent decisions in skills and use JavaScript for OpenCode integration and
runtime limits. Bundle the three Relay skills in the npm package so users
need no local skill installation.

## Planning and approval

- `/rfc` is the only entry point. Switch the current session to the built-in
  Plan agent and attach `relay-grill-me`. Leave ordinary Plan and Build
  sessions alone.
- Plan follows the project's instructions, investigates the code, and asks
  one unresolved question at a time. Use the `relay-grill-me` Markdown layout.
  Plan defines the steps, dependencies, write scopes and checks. Validate
  references, conflicting writes and acceptance coverage before approval.
  Do not generate a hidden JSON plan.
  If the user requests a new branch or worktree, or the project requires one,
  verify the visible worktree header against the agreed branch and base before
  each approval. Omit the header for work in place.
- Ask for approval once, using OpenCode's `question` tool. Offer to implement,
  continue the discussion, or cancel. Accept an explicit free-text approval
  of the final plan. An interview answer, a request for changes, or a manual
  agent switch must never start execution.
- On approval, switch the same session to Build. Complete any approved
  worktree move before handing the plan to the orchestrator exactly once.
  Use Build's model unless `roles.orchestrator` overrides it. On failure,
  stop the turn and report the cause without requesting another approval
  or delegating to other agents.

## Execution and review

- Automatically resume an approved Build on plugin reload only through a
  live transfer in the same server process. After interruption or restart,
  require `/rfc resume` in the execution checkout. The command itself is
  confirmation. Report status and command errors directly in chat.
  Verify the checkout and step history, preserve limits and repeat pending
  reviews. Never infer approval from Git, history or a checkpoint alone.
  Delete the checkpoint after finish or explicit `/rfc cancel`.
- Revise an approved RFC in its original parent session and checkout.
  Quiesce execution before switching back to Plan. Preserve the Git baseline,
  completed steps, pending assignments and repair history. Only approval of
  the visible revised proposal authorizes Build to use it.
- `relay-orchestrator` checks the approved steps against the checkout, keeps
  their IDs and dependencies, and sends self-contained assignments to native
  OpenCode subagents. Pause if the design or scope must change. Use OpenCode's
  subagent picker for monitoring, navigation and interruption. Do not duplicate it
  with a custom TUI, `/relay`, `/relay-run`, or Relay keybindings.
- Workers and fixers share the current checkout. Run steps in parallel only
  when they are independent and their writes cannot overlap. Account for
  shared files and generated output. When in doubt, run them sequentially.
- The orchestrator checks each step against the approved plan and runs the
  checks required by the project. Follow project instructions rather than
  inferring mandatory commands from files at the repository root.
- Use an independent, read-only reviewer with `relay-code-review` after each
  step and for the combined result. Keep the full untrusted diff after the
  assignment and before tool history on every request. List all proven
  S1 (Blocker) and S2 (Critical) defects introduced by the work in one pass.
  Cite `file:line`, the scenario and expected and actual behavior. Put other
  proven defects under `Non-blocking`. They never trigger repairs.
- The orchestrator interprets the Markdown verdict. For `REQUEST CHANGES`,
  send all blockers together to the fixer. Verify each reported scenario
  and a related case, then request a fresh review.
  For `INCOMPLETE`, obtain the missing evidence before proceeding. `APPROVE`
  does not replace checking the plan's acceptance criteria.
- Default `maxFixRounds` to 5 per step and separately for integration review.
  If blockers remain after the last round, pause and preserve the work.
  Explain what failed, what was tried, why it did not resolve the problem,
  and which issues remain open.

## Git and delivery

Allow existing local edits. Do not require a clean checkout or pin a Git
revision during planning. Use the current checkout unless the approved
proposal calls for a new worktree. Only the plugin creates it via OpenCode.
Identify existing changes in the execution checkout before dispatch so
reviews and commits cover only the work for this run.

Use `relay_git` for Git writes. Before dispatch the orchestrator can create
the agreed branch or worktree. Only the orchestrator can fetch or commit.
Workers and fixers may stage or unstage their assigned paths through
`relay_git` for checks that use the index. After a step passes
its checks and review, commit it separately so regressions can be traced
to that step. Wait for parallel workers to finish, then commit each step
in sequence. Preserve unrelated edits and staged changes, including those
in files a worker touched.

Keep the step commits until all steps, project checks, and integration
review pass. Only then automatically squash this run's commits into one.
If the run's changes or commits cannot be isolated, stop and explain the
conflict. After a successful `finish`, return control to Build for delivery
under the project's rules and the user's instructions. Keep local-only
results local. Never start delivery on cancellation or failure.

## Releases

Keep releases on `0.x`. Bump the minor version for breaking changes.
