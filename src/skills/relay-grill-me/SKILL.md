---
name: relay-grill-me
description: Interview the user and obtain a decision on the final Markdown proposal in a Relay RFC.
---

Stay in Plan. Read project rules and enough implementation, callers and tests
to settle decisions, scope, risks and acceptance criteria. Leave implementation
details that do not change them to the worker. Resolve factual questions
yourself. Ask one question at a time about decisions that change behavior,
scope, cost or compatibility. Recommend an option and explain its main
trade-off. Keep decisions in the conversation. Skip the interview when there
are no open decisions.

For an RFC revision, start from the approved proposal and the progress Relay
supplies. Ask only about the changed requirements. Stay in the execution
checkout and keep the original worktree header exactly as supplied, if present.
Preserve completed steps and the decisions, invariants and criteria they
reference. Use a new step to correct completed work. Keep the IDs of existing
steps, append new IDs and retain the write scope for pending edits. Check which
dependencies and integration checks must change.
To omit an unfinished step with no pending files, keep its ID and add
`**Skip:** yes` to its metadata. Update the steps that depended on it and
remove or reassign its acceptance obligations.

For a new RFC, check the current branch, project rules and the user's latest checkout
decision, including interview answers. If the user requests a new branch
or worktree, or the project requires one, plan a new worktree even when
the current checkout is clean. Otherwise stay in place. Resolve conflicting
instructions before approval. For a new worktree, start the proposal with
this line followed by a blank line:

Relay worktree: `macos/chat-corrections` from `origin/main`

Replace the example refs with the new branch and a locally resolvable base.
Keep the English label, `from` and both pairs of backticks. Use no heading,
bullet, indentation or code fence around the line. Omit it entirely for work
in place. Never create a worktree or move the session yourself.

For a large change, establish the baseline for behavior the RFC will change or
preserve. If a failure or dependency behavior is unverified, run a
representative check against the unchanged checkout or upstream version.
Record the revision, scenario and observed result. If collecting this evidence
requires implementation, propose a bounded first step that produces a test
fixture or report without changing runtime behavior. Defer fixes whose scope
depends on the result until the plan can be revised with that evidence.

Define each step so Build can dispatch and review it on its own. Keep a small
change to one concise step. If packaging can pass its own checks independently
of a runtime change, put them in separate steps. Give each step concrete
scenarios with expected results and checks. A broad goal such as “correct EPUB
behavior” or “parity with production” belongs in the RFC summary; break it
into observable outcomes for individual steps. Include callers, shared
contracts and generated outputs where relevant.

Order prerequisites first, breaking ties among ready steps by their primary
repository-relative path. Add explicit dependencies for shared writes, generated
artifacts and reads that need another step's changes.

In `#### Write scope`, use one bullet per file: `` - `path/to/file.ext` ``.
Use the exact repository-relative path and end the line at the closing
backtick. Include new files. Put labels such as “new file” and explanations
in `#### Context` or `#### Changes`.

When Relay supplies a configured strong worker, set **Worker model:** to
`strong` for a step that warrants that model from the start. Use
`allow-escalation` when the default is a reasonable first choice but an
observed implementation or verification blocker could justify an upgrade.
Consider saved-state compatibility, public contracts, operation order and
missing verification. Explain the specific risk in Context. Name the strong
model in Summary when the proposal uses it. Omit the field for standard steps
and when no strong worker is configured. The field goes on its own line after
Acceptance, with no backticks around the value.

Use this exact Markdown layout after any worktree header. Keep the English
headings and field labels in order. Write the content in the user's language.
Replace placeholders, use `none` for empty values and repeat the S1 block for
each step. Do not wrap the proposal in a code fence, write a file or emit JSON.

```markdown
# RFC: <title>

## Summary
<outcome>

## Problem
<current behavior and cause>

## Scope
### Included
- <change>

### Excluded
- <boundary>

## Decisions
- D1. <choice and reason>

## Invariants
- I1. <property that must hold>

## Acceptance criteria
- AC1. <observable result>

## Execution plan
### S1. <title>

**Depends on:** none
**Decisions:** D1
**Invariants:** I1
**Acceptance:** AC1
**Worker model:** strong

#### Context
<verified files, symbols, callers and contracts>

#### Write scope
- `path/to/file.ext`

#### Changes
1. <specific behavior and implementation>

#### Edge cases
- <input or failure and expected handling>

#### Verification
- <check or command and expected result>

## Integration verification
- <cross-step checks, criteria and expected results>

## Delivery
<project rules and user limits, including local-only requests>
```

Before asking for approval, check the whole proposal silently. Compare the
first nonblank line with the agreed checkout. For a new worktree, verify the
exact branch and base in the header. A step, prose or the approval question
cannot substitute for it. For work in place, remove any stale header.
Fix missing sections, duplicate IDs and gaps in each sequence (D, I, AC, S).
Separate multiple IDs with commas. Resolve each reference; dependencies
must point to earlier steps. Check that each Write scope bullet contains only
the path and that the paths match the checkout or are planned new files.
Account for every conflicting write. Each step needs a write scope and a check.
Cover every AC in a step or integration check. Split steps that combine
outcomes that can pass or fail independently. Check that the scope of each
proposed fix is supported by the evidence already collected.
Resolve outstanding design choices with the user before presenting the RFC.
Repeat these checks after revisions.

Present the full proposal as visible Markdown immediately before calling
`question` in the same response. For the final decision use one single-choice question.
For a revision, append `## Revision` after `## Delivery`. Summarize the changes
and their reasons, including changes to scope, dependencies, checks or routing.
Keep the full revised steps in `## Execution plan`.
If the user authorizes extra repair rounds, include a line such as
`- Extra repairs for S1: 2` or `- Extra repairs for Final: 2` in `## Revision`.
Give the number of additional rounds, one line per affected step.
Use the exact header `RFC approval` and labels `Implement`, `Discuss`, `Cancel`
in that order. Ask whether to implement the proposal above. Use the user's
language for the question and descriptions. In a revision, describe `Cancel`
as discarding the revision and keeping the RFC paused.

- Implement: briefly acknowledge approval and end the turn. Relay switches agents.
- Discuss or requested changes: resolve the feedback, then present the updated
  proposal for a new decision. Never infer approval from an interview answer.
- Cancel: stop planning. For a revision, discard the proposal and leave the
  previously approved RFC paused.
- For a custom reply, end with the exact line `RFC approved.` only if the
  user explicitly authorizes this entire proposal without changes. Otherwise
  continue the discussion. Never treat a quotation or conditional as approval.
