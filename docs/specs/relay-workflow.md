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

## Orchestration

Build uses `relay-orchestrator`. It decides how to split the work, when to
parallelize, what to test, whether each verdict warrants a repair and when
to finish. `roles.orchestrator` can override the model for the run. The
plugin restores the previous model when it ends.

Workers, fixers and reviewers are native subagents. A role can select a
base profile with `roles.<role>.agent` to inherit its system prompt and
permissions. The default base is Build. Omitted models use the base profile's
model or OpenCode's inheritance. An omitted fixer inherits the worker profile.
Relay restricts the child roles from further delegation. Reviewers have no
native edit, shell, Code Mode or web tools.

Start each child with a fresh session. Prefix its description with `S1:`,
`S2:`, etc., or `Final:` for integration. A writer's prompt lists each file
as `Write: path` relative to the Git root. Relay reserves slots at dispatch,
rejects overlapping assignments and waits for background work to settle.
The orchestrator must also account for dependencies, shared generated output
and commands whose effects the native file hooks cannot see.

## Review and Git

Only the active Build orchestrator can call `relay_git`. It uses these actions:

1. `start` records the execution baseline and the paths already changed.
   No Git snapshot or revision check runs during planning.
2. `review` takes an explicit list of changed files for one step. The next
   `relay-reviewer` receives the patch and uses `relay-code-review`. It
   reports proven S1/S2 failures with file and line evidence, the triggering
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
6. On failure, `stop` leaves the work in place. Report the reason, attempted
   repairs and remaining issues. The default budget allows five repairs for
   each step and five for integration. Reusing an existing step ID for more
   work counts as a repair.

Relay never runs a configured list of shell checks. The model chooses checks
from project instructions and evaluates results. The runtime verifies that
a reviewer ran, not the meaning of its verdict. These are agent responsibilities,
not independent guarantees of correctness.
