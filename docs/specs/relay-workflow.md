# Relay workflow

Relay runs the approved steps directly. Each step has two parallel reviews:
requirements and code. A separate reviewer checks the combined result.

## Plan and roles

The plan hash covers the task, dependencies, acceptance criteria and optional
step context. Context contains short research notes, such as symbols, contract
references or invariants. It cannot supply shell commands. Each step sees its
own notes and the notes from its direct dependencies. Final review sees the plan.

Each reviewer works in a fresh read-only session on the same tree.
All reviewers must finish before a repair or cleanup. A malformed response,
an incomplete diff or a changed tree prevents approval. Blocker, critical and
high findings require repair. Medium and low findings go into the report; omit
nits. Accept legacy `blocking` and `minor` labels. Keep step observations tied
to the step tree, separate from the final verdict.

The first step repair goes back to the author in the same
stage. Further repairs and final integration fixes use fresh sessions.
The run shares one repair budget. Only operator-defined commands may run.
Preparation may populate ignored dependencies. Generation runs before the
review snapshot; checks must leave that snapshot unchanged.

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
