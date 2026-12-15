# Relay workflow

Relay runs the approved steps directly. Each step has two parallel reviews:
requirements and code. A separate reviewer checks the combined result.

## Plan and roles

When a session starts in Plan, Relay binds the first user message and takes
the Git snapshot before the first model response. An explicit switch to Plan
starts a new snapshot and supersedes any earlier plan. Relay never treats the
checkout at exit as evidence of its state at entry.
Both paths require a verified session creation, an unchanged source and
explicit approval.

`/relay-run` in an idle Plan session approves the final answer.
The terminal sends the session ID, answer ID, plan hash and answer text hash
to the server. An unfinished answer or a newer user turn prevents approval.
The server checks the transcript, snapshot, instructions, original directory and configured checks before switching to Build. On refusal, the command returns the reason to the terminal and leaves Plan and its permissions intact.

After switching, Relay gates the idle parent and rechecks the plan, rules and source before dispatch. Concurrent requests for the same session cannot start a second run.

A manual switch discards the Plan snapshot without interrupting Build.
Chat text and model output cannot invoke the command. The command uses
OpenCode RPC, so clients and plugins with server access are trusted callers.

### Recovery before approval

Relay writes a versioned entry to plugin storage. Only a successful Plan turn
with verified session creation and captured instructions can complete it.
The record binds the session, directory, Git identity, tree, Plan entry,
message and rule sources. It stores paths, identifiers and hashes rather than
the conversation, file contents or permissions. Records above 64 KiB or
older than 24 hours cannot restore a plan.

After a reload, the Build switch must be the next durable event for that
session. Relay consumes the record, opens the checkout again and checks the
branch, HEAD, Git directory and clean tree. The plan must still match its
message and the applicable instruction files must reproduce the captured
rules exactly. Relay never restores an approval or resumes an interrupted worker.

Relay matches the instructions in the request that produced the plan.
Later notices about Build’s tools or agent do not change that request.
A project rule update or a newly discovered instruction file invalidates the plan.

If a check fails after the switch, Relay restores the previous permissions and returns the same idle Build session to Plan. It leaves a busy or moved session alone. If OpenCode rejects permission restoration, Relay reports the failure and retries when the user re-enters Plan.

Missing checkpoints, intervening events and compaction can require a fresh Plan session. Relay never opens a form, starts another Plan session or forwards the task on refusal.

### Roles

The plan hash covers the task, dependencies, acceptance criteria and optional
step context. Context contains short research notes, such as symbols, contract
references or invariants. It cannot supply shell commands. Each step sees its
own notes and the notes from its direct dependencies. Final review sees the plan.

Workers and fixers inherit the agent’s rules for `shell`, `bash`, `execute`,
`webfetch` and `websearch`. Relay adds no allow rules. Reviewers cannot use
these tools or edit files. Relay uses the session role, even for custom agents
and repairs that reuse the worker session. All roles keep the restrictions on
`cd`, `external_directory`, `subagent`, `question` and `artifact_publish`.
Native file path checks do not isolate shell processes. A role’s own commands
do not count as configured checks.

OpenCode can report an idle session while its shell is still running. Relay
waits for the role to process its own background results and finish with no
jobs left before reading the answer or snapshotting the stage. Each continuation
shares the original `sessionTimeoutMs` deadline. A timeout stops the run.

Each reviewer works in a fresh read-only session on the same tree.
Relay sends the full Git diff and all changed paths in one prompt per reviewer.
Step reviews compare against the start of the wave. Integration review compares
against the starting commit. Relay ignores `maxDiffBytes` in older configurations.
All reviewers must finish before a repair or cleanup. A malformed response,
an incomplete diff or a changed tree prevents approval. Blocker, critical and
high findings require repair. Medium and low findings go into the report; omit
nits. Accept legacy `blocking` and `minor` labels. Keep step observations tied
to the step tree, separate from the final verdict.

The first step repair goes back to the author in the same
stage. Further repairs and final integration fixes use fresh sessions.
Each step and the final integration review have independent `maxFixRounds`
limits. The report counts completed repairs across all stages. If the provider
rejects the prompt, Relay keeps the draft and stops without requesting a repair.
Preparation may populate ignored dependencies. Generation runs before the
review snapshot; checks must leave that snapshot unchanged.

## Final checks

The operator supplies a non-empty `checks` list or selects `"auto"`. An
explicit list bypasses discovery. In automatic mode, Relay selects the
[documented commands](../../README.md#checks-and-logs) from the Plan baseline
and binds them to the run. Repairs reuse that list. Commands run
against the candidate, so changes to recipes or npm scripts affect what runs.

Discovery reads regular files at the Git root. It reads at most 1 MiB each
from `Makefile` and `package.json`. It recognizes literal single-target
Make rules without evaluating includes, variables or conditions. A `.PHONY`
declaration alone does not count. Use explicit checks for dynamic rules.
If discovery fails or cannot select a test, Relay restores
Build permissions and starts no worker. All final checks must pass before
staging.

## Delivery

On a failed step, merge conflict or final review failure, Relay keeps available
draft snapshots in the private Git store. It waits for parallel steps to settle
and retains their separate results. The failure report identifies the draft
and its baseline. Drafts never authorize staging or resuming Build.

Relay stages the reviewed result without
moving the branch. A pre-existing `SQUASH_MSG` blocks staging. On refusal,
Relay reports the private recovery store. Only successful staging can
resume the original idle Build session.
The parent owns project-specific commit, push, MR and end-to-end testing.

## Verification

Exercise independent steps followed by a dependent step, conflicting paths,
a failed check, a blocking review followed by a clean re-review, and an
advisory-only review. Compare HEAD, index and raw file contents before and
after staging. Refuse stale sources and collisions with ignored files.
Run the integration driver against OpenCode 2.5.1 to check `/relay-run` before
and after a reload, duplicate rejection, refusals without forms, session identity,
permissions, role prompts and the absence of transcripts in parent messages.
