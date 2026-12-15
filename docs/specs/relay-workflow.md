# Relay workflow

Relay runs the approved steps directly. Each step has two parallel reviews:
requirements and code. A separate reviewer checks the combined result.

## Plan and roles

When a session starts in Plan, Relay binds the first user message and takes
the Git snapshot before the first model response. An explicit switch to Plan
starts a new snapshot and supersedes any earlier plan. Relay cannot reconstruct
a missing snapshot on exit. It reports the refusal and starts no worker.
Both paths require a verified session creation, an unchanged source and an
explicit **Run relay** reply to the current approval form.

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

Each reviewer works in a fresh read-only session on the same tree.
All reviewers must finish before a repair or cleanup. A malformed response,
an incomplete diff or a changed tree prevents approval. Blocker, critical and
high findings require repair. Medium and low findings go into the report; omit
nits. Accept legacy `blocking` and `minor` labels. Keep step observations tied
to the step tree, separate from the final verdict.

The first step repair goes back to the author in the same
stage. Further repairs and final integration fixes use fresh sessions.
The run shares one repair budget.
Preparation may populate ignored dependencies. Generation runs before the
review snapshot; checks must leave that snapshot unchanged.

## Final checks

The operator supplies a non-empty `checks` list or selects `"auto"`. An
explicit list bypasses discovery. In automatic mode, Relay selects the
[documented commands](../../README.md#checks-and-logs) from the Plan baseline
and binds them to the approval form. Repairs reuse that list. Commands run
against the candidate, so changes to recipes or npm scripts affect what runs.

Discovery reads regular files at the Git root. It reads at most 1 MiB each
from `Makefile` and `package.json`. It recognizes literal single-target
Make rules without evaluating includes, variables or conditions. A `.PHONY`
declaration alone does not count. Use explicit checks for dynamic rules.
If discovery fails or cannot select a test, Relay offers no form, restores
Build permissions and starts no worker. All final checks must pass before
staging.

## Delivery

The approval form explains that Relay stages the reviewed result without
moving the branch. A pre-existing `SQUASH_MSG` blocks staging. On refusal,
Relay reports the private recovery store. Only successful staging can
resume the original idle Build session.
The parent owns project-specific commit, push, MR and end-to-end testing.

## Verification

Exercise independent steps followed by a dependent step, conflicting paths,
a failed check, a blocking review followed by a clean re-review, and an
advisory-only review. Compare HEAD, index and raw file contents before and
after staging. Refuse stale sources and collisions with ignored files.
Run the integration driver against OpenCode 2.5.1 to check session identity,
permissions, role prompts and the absence of transcripts in parent messages.
