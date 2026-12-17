# Relay workflow

## Approval

`/rfc` starts in an idle parent session. Relay selects the built-in Plan
agent and supplies `relay-grill-me` for this conversation. The final
`question` has the header `RFC approval` and three choices: Implement,
Discuss and Cancel. It follows the visible Markdown proposal in the same
assistant message. Other questions are part of the interview.

Relay matches the native answer to the tool call and proposal. A custom
answer needs an explicit approval acknowledgment from Plan. A new user
message, another tool call or a manual agent switch invalidates the pending
approval. The handoff consumes the decision once the Plan execution succeeds.
Relay sends the proposal to Build in the same session.

## Proposal layout

Plan uses the [template in relay-grill-me](../../src/skills/relay-grill-me/SKILL.md).
The optional worktree header comes first. Keep English headings and labels
in the order below and write the content in the user's language. Use `none`
for empty fields. One step is enough for a small change.

1. `# RFC: <title>`, `Summary`, `Problem` and `Scope` describe the outcome,
   current behavior and boundaries (`Included` and `Excluded`).
2. `Decisions`, `Invariants` and `Acceptance criteria` number their entries
   independently from one: `D1`, `I1` and `AC1`.
3. `Execution plan` contains `S1`, `S2`, etc. Each step lists `Depends on`,
   `Decisions`, `Invariants` and `Acceptance` by ID. Its subsections are
   `Context`, `Write scope`, `Changes`, `Edge cases` and `Verification`.
   Include exact repository-relative paths, relevant callers and contracts,
   failure handling and the expected outcome of each check.
4. `Integration verification` covers the combined result. `Delivery` records
   project rules and user limits, including local-only requests.

Group each reviewable change with its tests. Order prerequisites first, then
break ties between ready steps by primary path. Shared writes, generated
outputs and reads that depend on pending changes require explicit ordering.
Before each approval request Plan checks the layout, consecutive IDs, valid
references, dependencies on earlier steps, path conflicts and coverage of each
criterion by a step or integration check. These are instructions to Plan.
Relay sends the visible Markdown as written; it does not parse the step list
or guarantee identical proposals on repeated runs.

## Checkout selection

Plan checks project instructions and the current checkout. If the project
requires a new worktree, the first nonblank line of the proposal must have
this form, followed by a blank line before the rest of the proposal:

```text
Relay worktree: `macos/chat-corrections` from `origin/main`
```

The first value names a new branch. The second names a starting ref that
resolves locally in the source checkout. Both require single backticks so
Markdown displays their literal names. Use ASCII letters, digits, `_`, `-`,
`.` and `/` in valid Git names. Relay rejects malformed or repeated headers.
Without a header, execution stays in the current checkout.

After approval, Relay resolves the base, asks OpenCode to create a worktree
and checks its Git root, shared Git directory, commit and branch. Relay moves
the same session and waits up to ten seconds for the move and the target
plugin. The target checks the project and directory before resuming Build.
Only that checkout records the baseline at `relay_git start`. Repeated move
events cannot launch the proposal again.

A failed transfer, unexpected move or `stop` ends the run. Relay reports the
cause and any known worktree path. The rest of the turn has no tools; the
next delivered user prompt restores ordinary tools. A reload or a manual
move cannot recover approval from history. OpenCode may still apply a queued
move after cancellation. Relay interrupts that turn and reports the target.
The first manual move to the same target can trigger the same guard if
OpenCode never delivered the cancelled move.

## Reload during Build

Only an approved Build can transfer to a replacement plugin. Plan, approval
and the worktree move still require the original instance. A server restart,
an old transcript or a stored checkpoint alone cannot authorize execution.

1. On unload, Relay blocks new dispatches and waits for any running
   `relay_git` action. A completed `finish`, cancellation or `stop` ends
   the run. Relay interrupts active children and waits for them to stop.
   An unconfirmed launch or outstanding background shell prevents recovery.
2. Relay writes a checkpoint to OpenCode plugin storage. It includes the
   approved Markdown, session and worktree, model selection, limits, repair
   counts, path owners and pending review ID. After `start` it also records
   the Git root, common directory, branch, original base, step IDs and SHAs,
   protected paths and file metadata for pending assignments.
3. One replacement at the same location can claim the checkpoint within
   30 seconds in the same process. It consumes the record and checks its
   digest, session and selected orchestrator model. The checkout stays
   reserved throughout the transfer. The stricter of the previous and
   current limits applies.
4. Build receives a continuation in the same session. Only `relay_git start`
   and `stop` are available until verification succeeds. `start` checks
   the saved checkout, branch, HEAD, full parent chain and outstanding edits.
   It keeps the original baseline. If the run had not reached `start`, the
   usual first-start checks apply. On a mismatch Relay stops without
   changing Git.
5. Build continues from the first unfinished step. It checks partial work
   before assigning more changes. It repeats checks and review for pending
   changes or integration. The old review cannot authorize `commit` or
   `finish`. A completed step keeps its commit until the final squash.

## Orchestration

Build uses `relay-orchestrator`. It checks the approved steps against the
execution checkout and keeps their IDs, dependencies, write scopes and checks.
A step becomes ready once each prerequisite has passed checks and review and
been committed. Build may serialize more work or adjust command syntax. If a
missing requirement or stale path prevents safe execution, or a change to the
design or scope is necessary, Build stops and explains the conflict.
`roles.orchestrator` can override the model for the run. When the run ends,
Relay restores the previous model and variant if the session still uses the
orchestrator's provider, model and variant. A manual change to any of these
keeps the user's selection.

Each role model specifies `provider` and `model`, with an optional `variant`
such as `high`. Relay trims these nonempty strings and passes the variant ID
to OpenCode. Supported variants depend on the provider and model. Omitting
`variant` leaves the choice to OpenCode.

Expand relevant decision, invariant and acceptance IDs into text for each
child. Include applicable rules and prerequisite results. Workers need the
step's context, changes, edge cases and checks. Reviewers need the scope,
expected behavior and relevant check results. Repeat the combined criteria
for the final reviewer. Fixers need the defect, evidence, allowed paths and checks.
Do not rely on children seeing the interview or send them unrelated steps.

Workers, fixers and reviewers are native subagents. A role can select a
base profile with `roles.<role>.agent` to inherit its system prompt and
permissions. The default base is Build. Omitted models use the base profile's
model or OpenCode's inheritance. An omitted fixer inherits the worker profile.
Relay restricts the child roles from further delegation. Reviewers have no
native edit, shell, Code Mode or web tools.

Start each child with a fresh session. Prefix its description with `S1:`,
`S2:`, etc., or `Final:` for integration. Begin a writer's prompt with one
`Write: path` line per file relative to the Git root. Relay recognizes only
lines starting with `Write:` in column one. It reserves slots at dispatch,
rejects overlapping assignments and waits for background work to settle.
The orchestrator must also account for dependencies, shared generated output
and commands whose effects the native file hooks cannot see.

## Review and Git

Only the active Build orchestrator can call `relay_git`. It uses these actions:

1. `start` records the execution baseline and the paths already changed.
   No Git snapshot or revision check runs during planning.
2. `review` takes an explicit list of changed files for one step. The next
   `relay-reviewer` receives the patch and uses `relay-code-review`. On each
   request Relay inserts the complete patch as untrusted user data after the
   first user message, before tool history. If no user message remains, the
   patch goes first. This keeps the patch in a stable prefix as history grows.
   Compaction can change that prefix. Cache hits depend on the provider.
   The reviewer reports proven S1/S2 failures with file and line evidence, the triggering
   scenario and its consequence. The orchestrator interprets `APPROVE`,
   `REQUEST CHANGES` or `INCOMPLETE`. Missing evidence requires another
   review. A review does not establish that the plan or project checks passed.
3. `commit` records the reviewed paths only. Relay checks for changes since
   review and preserves unrelated index entries. It serializes commits even
   when workers ran concurrently.
4. `review` without files prepares the combined diff against the execution
   baseline. A repair needs a step review and commit, then another full
   verification and integration review.
5. After successful verification, `finish` replaces multiple step commits
   with one commit with the same tree and original parent. The ref update
   requires the expected tip. A single commit needs no rewrite. Only a
   successful `finish` returns the SHA and delivery instructions to ordinary
   Build. The orchestrator sets `localOnly: true` on `finish` for a local-only
   request. Build then reports the result without pushing or publishing.
   Otherwise Build follows project rules and the user's instructions. RFC
   approval alone does not authorize publication.
6. On cancellation or a blocker, `stop` requires a nonblank `reason`.
   A missing or blank reason leaves the run active. A successful stop returns
   the reason and checkout path and leaves the work in place. Report both
   along with attempted repairs and remaining issues. Check the last allowed
   fix and request fresh review if checks pass. The default budget allows five repairs for
   each step and five for integration. Reusing an existing step ID for more
   work counts as a repair.

Relay never runs a configured list of shell checks. Build runs the approved
checks and those required by the project, then evaluates results. The runtime
verifies that a reviewer ran, not the meaning of its verdict. These are agent
responsibilities, not independent guarantees of correctness.
