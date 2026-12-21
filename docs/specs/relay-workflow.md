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

Plan reads enough code to define behavior, write scope, risks and acceptance
criteria. Workers investigate implementation details. Plan uses the
[template in relay-grill-me](../../src/skills/relay-grill-me/SKILL.md).
The optional worktree header comes first. Keep English headings and labels
in the order below and write the content in the user's language. Use `none`
for empty fields. One step is enough for a small change.

1. `# RFC: <title>`, `Summary`, `Problem` and `Scope` describe the outcome,
   current behavior and boundaries (`Included` and `Excluded`).
2. `Decisions`, `Invariants` and `Acceptance criteria` number their entries
   independently from one: `D1`, `I1` and `AC1`.
3. `Execution plan` contains `S1`, `S2`, etc. Each step lists `Depends on`,
    `Decisions`, `Invariants` and `Acceptance` by ID. An optional `Worker model`
    field follows `Acceptance`. Its subsections are
   `Context`, `Write scope`, `Changes`, `Edge cases` and `Verification`.
   Include exact repository-relative paths, relevant callers and contracts,
   failure handling and the expected outcome of each check.
4. `Integration verification` covers the combined result. `Delivery` records
   project rules and user limits, including local-only requests.

For a large change, Plan records how representative scenarios behave on the
unchanged checkout or upstream version. If collecting that evidence requires
implementation, Plan proposes a bounded first step that produces a fixture or
report. Fixes whose scope depends on the result wait for a revision with that
evidence.

Each step has an outcome reviewers can verify on its own. Separate packaging
from runtime behavior when each can pass its own checks. Turn broad goals
into scenarios with expected results and group each change with its tests.
Order prerequisites first, then break ties between ready steps by primary path.
Shared writes, generated outputs and reads that depend on pending changes
require explicit ordering.
Before each approval request Plan checks the layout, consecutive IDs, valid
references, dependencies on earlier steps, path conflicts and coverage of each
criterion by a step or integration check. These are instructions to Plan.
Relay sends the visible Markdown as written. It reads worker model choices
from step metadata; Plan is responsible for the other step fields.

## Checkout selection

Plan checks the current checkout, project instructions and the user's latest
decision. A user request for a new branch or worktree has the same effect as
a project requirement for one. Before each approval, Plan checks that the
first nonblank line names the agreed branch and base in this form, followed
by a blank line:

```text
Relay worktree: `macos/chat-corrections` from `origin/main`
```

The first value names a new branch. The second names a starting ref that
resolves locally in the source checkout. Both require single backticks so
Markdown displays their literal names. Use ASCII letters, digits, `_`, `-`,
`.` and `/` in valid Git names. Relay rejects malformed or repeated headers.
Without a header, Build starts in the current checkout.

After approval, Relay resolves the base, asks OpenCode to create a worktree
and checks its Git root, shared Git directory, commit and branch. Relay moves
the same session and waits up to ten seconds for the move and the target
plugin. The target checks the project and directory before resuming Build.
Only that checkout records the baseline at `relay_git start`. Repeated move
events cannot launch the proposal again.

A failed transfer ends the handoff. An unexpected move pauses Build. Relay reports the
cause and any known worktree path. The rest of the turn has no tools; the
next delivered user prompt restores ordinary tools. A reload or a manual
move cannot recover approval from history. OpenCode may still apply a queued
move after cancellation. Relay interrupts that turn and reports the target.
The first manual move to the same target can trigger the same guard if
OpenCode never delivered the cancelled move.

## Pause and recovery

Relay saves an approved Build in OpenCode plugin storage under
`runs/<projectID>/<checkout hash>`. Each checkout has one slot. A unique run
ID distinguishes successive RFCs. A temporary lock under
`~/.cache/opencode-review-relay` coordinates servers using the same home.
Only the process holding that lock can change a slot. After a crash another
process can reclaim the lock if the old PID no longer exists.

Relay records assignments before dispatch, pending edits after writer tools,
and Git progress before and after ref changes. The checkpoint includes the
original request and approved proposal. A pause has no expiration. A successful
`finish` or `/rfc cancel` removes the record, including the plan.

In the execution checkout, `/rfc status` shows the original session, plan edition
and recorded and pending work. `/rfc resume` authorizes continuation in the
original idle parent session. Relay verifies the checkpoint and rejects a
second owner. `/rfc cancel` in the original session interrupts an active run and
removes the checkpoint, preserving the worktree, edits and commits.
These commands require no form reply. Relay shows status and errors in chat.
A new task in an occupied checkout leaves the run intact; revise or resume it
from the original session. If the original session or execution checkout
is missing, Relay cannot continue the run there. Status still identifies
the recorded session when Relay can read the checkpoint.

An interrupted parent pauses. An early return without background work or a
transient provider failure schedules a continuation after 1, 2, then 4 seconds
or the provider's longer retry delay. After three retries without progress,
Relay pauses. Successful child completion or a step commit resets this count.
A failed child gets a fresh session. Retrying the same failed writer assignment
does not spend a repair round. Explicit resume resets technical retries only.
Writers stopped by a plugin reload can retain their child session under the
conditions below.

Before a step commit, Relay journals the parent, step, paths, patch digest and
unique reflog marker. Before squash it records the expected replacement SHA.
On resume it checks the actual result against the journal. A verified commit
counts once. A verified squash closes the RFC without another rewrite or
publication. An unchanged tip requires fresh verification. Ambiguous history
or edits outside the checkpoint prevent execution.

## Revising an approved RFC

Use `/rfc revise [request]` or choose **Revise** in an `RFC blocked` question.
Relay stops execution before switching the original session to Plan and keeps
the checkout reserved. Plan receives the approved proposal, recorded steps
and pending assignments. It shows the full proposal and a `Revision` section
describing the change immediately before the native approval question.

Retain step IDs, completed steps and their requirements. Use a new step to
correct completed work. Preserve ownership of pending files and include them
in the revised write scope. The checkout and Git baseline stay the same.
Plan rechecks dependencies, overlapping writes and acceptance coverage.
To omit an unfinished step that has no pending files, keep its ID and add
`**Skip:** yes` to its metadata. Update steps that depended on it and remove
or reassign its acceptance obligations. Build skips it in dispatch and
excludes its write scope from final repairs.

In a new or revised proposal, each `#### Write scope` item has the form
`` - `path/to/file.ext` ``. Put explanations in Context or Changes. When
validating a revision, Relay also accepts a plain parenthetical note after
the backticks and checks the path inside them against pending files.

Approving the revision records the new edition before Build continues. Build
verifies the existing checkout and repeats checks and review for affected work.
Declining the revision leaves the approved plan paused. Reload, interruption
and restart cannot turn a draft or an old answer into approval.
When Build reports a blocker that needs a plan change, `/rfc resume` remains
blocked until the revision is approved. A technical pause can resume the
current edition once the blocker is resolved.

Repair usage carries over by step and for final review. Extra attempts require
explicit approval in the revised proposal. In `## Revision`, write
`- Extra repairs for S1: 2` to add two rounds to S1, or use `Final` for
integration review. Include only newly requested rounds.

## Automatic reload during Build

Only an approved Build can transfer to a replacement plugin. Plan, approval
and the worktree move still require the original instance. A server restart,
an old transcript or a stored checkpoint alone cannot authorize execution.

1. On unload, Relay blocks new dispatches and waits for any running
   `relay_git` action. A completed `finish` or explicit cancellation ends
   the run. Relay interrupts active children and waits for them to stop.
   An unconfirmed launch or outstanding background shell prevents recovery.
2. Relay writes a checkpoint to OpenCode plugin storage. It includes the
   approved Markdown, session and worktree, model selection, limits, repair
   counts, path owners, pending review ID and worker model routing. It
   records eligible stopped worker and fixer sessions with their assignments.
   After `start` it also records the Git root, common directory, branch, original
   base, step IDs and SHAs, protected paths and file metadata for pending
   assignments.
3. One replacement at the same location can claim the checkpoint within
   five minutes in the same process. It consumes the live ticket and checks
   the record's digest, session and selected orchestrator model. The checkout
   stays reserved throughout the transfer. The stricter of the previous and
   current limits applies.
4. Build receives a continuation in the same session. Only `relay_git start`
   is available until verification succeeds. `start` checks
   the saved checkout, branch, HEAD, full parent chain and outstanding edits.
   It keeps the original baseline. If the run had not reached `start`, the
   usual first-start checks apply. On a mismatch Relay pauses without
   changing Git.
5. Build continues from the first unfinished step. It checks partial work
   before assigning more changes. A stopped worker or fixer can continue in
   its original child session. Relay checks that the session is idle and
   unchanged, belongs to the original parent in the same execution checkout,
   and matches the recorded plan edition, role, model, step and exact Write
   scope. If the assignment needs more work and the session cannot be reused,
   Build dispatches a fresh child. This also applies when an older checkpoint
   has no recorded child session.
   Continuing the same assignment does not use another repair round.
6. Build repeats checks and launches a fresh reviewer for pending changes
   or integration. Pre-reload verdicts and check results cannot authorize
   `commit` or `finish`. A completed step keeps its commit until the final
   squash.

## Worker model selection

`roles.workerStrong` specifies a second model with `provider`, `model` and
an optional `variant`. It uses the same base agent, instructions and
permissions as the standard worker. Relay launches fresh native subagents
with the configured model for the selected role.

Plan may include `**Worker model:** strong` or
`**Worker model:** allow-escalation` in the visible metadata of a step under
`## Execution plan`. With no field, the step uses the standard worker.
`strong` selects the stronger worker from the first assignment.
`allow-escalation` starts with the standard worker and permits one upgrade
after a concrete blocker in implementation or verification. Build explains
the evidence and includes an `Escalation:` line in the first upgraded
assignment. It keeps existing work and checks. A failed native launch or
provider failure is handled by the normal retry path.

With an explicit `roles.fixer`, step repairs use that model. Otherwise the
fixer inherits the selected worker model, so a pending repair can be the
first upgraded assignment. The integration fixer falls back to the standard
worker if no fixer is configured. Step and integration reviewers keep their
configured model.

Relay rejects model choices outside the approved step, launch-time model
overrides, and a second escalation. It records the reason and keeps the
choice through retries, reload and `/rfc resume`. Changing the configured
strong profile or switching between explicit and inherited fixer routing
pauses recovery until the approved configuration is restored. Escalation
does not reset limits or expand the approved write scope. Older Relay versions
cannot resume a checkpoint with an approved strong model choice.

## Orchestration

Build uses `relay-orchestrator`. It checks the approved steps against the
execution checkout and keeps their IDs, dependencies, write scopes and checks.
A step becomes ready once each prerequisite has passed checks and review and
been committed. Build may serialize more work or adjust command syntax. If a
missing requirement or stale path prevents safe execution, or a change to the
design or scope is necessary, Build explains the conflict and asks to pause.
`roles.orchestrator` can override the model for the run. When the run ends,
Relay restores the previous model and variant if the session still uses the
orchestrator's provider, model and variant. A manual change to any of these
keeps the user's selection.

Each role model specifies `provider` and `model`, with an optional `variant`
such as `high`. Relay trims these nonempty strings and passes the variant ID
to OpenCode. Supported variants depend on the provider and model. Omitting
`variant` leaves the choice to OpenCode.

Expand relevant decision, invariant and acceptance IDs into text for each
child. Include applicable project rules and prerequisite results. Workers need
the step's context, changes, edge cases, checks and reporting needs. Reviewers
need the scope, expected behavior and relevant check results. Repeat the
combined criteria for the final reviewer. After the Write lines, give writers
the goal, constraints and checks. State each requirement once. Omit unrelated
steps, transcripts and raw tool logs. Workers study implementation details
independently, read relevant ranges, run assigned checks, fix their own errors
within scope and rerun affected checks. Reuse results only for unchanged code;
limit check output to failures and summaries. Briefly report changed paths,
commands with cwd and results, gaps, risks and blockers.

Accept each step from its actual diff, worker report and criteria. The
orchestrator reads the checkout diff with read-only Git commands, including
untracked files; `relay_git review` prepares the patch for the reviewer rather
than returning it as a tool result. Reuse passing local check results when
they cover unchanged code and environment and project rules allow it. Repeat
checks when the report is incomplete or contradicts the diff, inputs or
environment changed, including concurrent sibling work, a material risk
remains or project rules require it. Project and pre-commit checks remain
mandatory before commit; integration checks run on the combined result and
publication checks remain mandatory in delivery. After each fix, including
the last allowed round, repeat affected checks and request a fresh review if
they pass.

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

Each writer may edit only the files in its assignment. If a repair needs
another file, the orchestrator checks it against the step's approved Write
scope. For `Final:`, it checks all approved steps. If any applicable scope
covers the file, the orchestrator adds it to the next fixer's assignment
without asking the user. The repair counts toward the same round limit.
Work outside the applicable scope still requires a pause.

## Review and Git

The active Build orchestrator uses `relay_git` for Git operations. Workers
and fixers can call only `stage` and `unstage` during their assignments.
Reviewers have no access.

1. `start` records the execution baseline and the paths already changed.
   No Git snapshot or revision check runs during planning.
   - `status` reports the Git root, branch, HEAD, paths with Git's two-column
     status codes and the paths staged by Relay. `fetch` updates remote
     branches from a configured `remote` (default `origin`).
   - If the agreed checkout is missing, `branch` creates and switches to a
     new branch in place. `worktree` creates a separate checkout through
     OpenCode and moves the session after the turn ends. Both take `branch`
     and a locally resolvable `base` (default `HEAD`). Choose once before
     the first assignment. Call `start` again after a move.
   - `stage` and `unstage` take exact `files` from one step. Writers can
     name only paths in their own assignment. Relay serializes index writes,
     records each staged entry and rejects external replacements on resume,
     review or another index write. `unstage` preserves the working files.
     After editing staged files, stage them again or unstage them. Either
     operation invalidates the previous review.
2. `review` takes an explicit list of changed files for one step. The next
   `relay-reviewer` receives the patch and uses `relay-code-review`. On each
   request Relay inserts the complete patch as untrusted user data after the
   first user message, before tool history. If no user message remains, the
   patch goes first. This keeps the patch in a stable prefix as history grows.
   Compaction can change that prefix. Cache hits depend on the provider.
   The reviewer checks the whole scope in one pass and numbers all confirmed
   S1/S2 blockers. Each includes the location, requirement, triggering scenario,
   expected and actual behavior and the execution path that proves the defect.
   Missing evidence means `INCOMPLETE` and requires another review. Otherwise,
   blockers mean `REQUEST CHANGES` and their absence means `APPROVE`.
   Other proven defects go under `Non-blocking` for the final report. They
   never change the verdict or consume a repair round.

   The orchestrator sends all blockers and failed checks together to the
   fixer, preserving numbers, evidence, scenarios and expected outcomes.
   The fixer stays within the approved scope and checks each reported case
   and a related case. The orchestrator checks the results against the list,
   reruns affected checks and requests a fresh review before commit or finish.
   Approval does not replace project or acceptance checks.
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
   Otherwise Build follows project rules, including required publication
   checks, and the user's instructions. RFC approval alone does not authorize
   publication.
For a blocker, Build asks a question with the header `RFC blocked`. Offer
`Revise` and `Pause` when the plan needs to change, or just `Pause` for a
technical blocker. Report the reason, checkout path, attempted repairs and
remaining issues. Check the last allowed
fix and request fresh review if checks pass. The default budget allows five
repairs per step and five for integration. Reusing an existing step ID for more
work counts as a repair unless retrying a failed assignment.

Relay never runs a configured list of shell checks. Build verifies or runs the
approved checks and those required by the project, then evaluates results. The
runtime verifies that a reviewer ran, not the meaning of its verdict. These are
agent responsibilities, not independent guarantees of correctness.
