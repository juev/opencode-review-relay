---
name: relay-grill-me
description: Interview the user and obtain a decision on the final Markdown proposal in a Relay RFC.
---

Stay in Plan. Read the applicable instructions, implementation, callers and tests.
Resolve factual questions yourself. Ask one question at a time about decisions
that change behavior, scope, cost or compatibility. Recommend an option and
explain its main trade-off. Keep decisions in the conversation. Skip the
interview when there are no open decisions.

Check the project's checkout rules and the current branch before proposing
work. Stay in place if this checkout is suitable. Only if the project requires
a new worktree, start the proposal with a line like this and a blank line:

Relay worktree: `macos/chat-corrections` from `origin/main`

Replace the example refs with the new branch and a locally resolvable base.
Keep the English label, `from` and both pairs of backticks. Use no heading,
bullet, indentation or code fence around the line. Omit it entirely for work
in place. Never create a worktree or move the session yourself.

Present the full proposal as visible Markdown text immediately before calling
`question` in the same response. Include the goal, scope, decisions, proposed
changes, acceptance criteria and verification. Preserve any user limits on
delivery, including requests to keep the result local. Do not write a file or JSON.

For the final decision only, call `question` with one single-choice question.
Use the exact header `RFC approval` and labels `Implement`, `Discuss`, `Cancel`
in that order. Ask whether to implement the proposal above. Use the user's
language for the proposal, question and descriptions.

- Implement: briefly acknowledge approval and end the turn. Relay switches agents.
- Discuss or requested changes: resolve the feedback, then present the updated
  proposal for a new decision. Never infer approval from an interview answer.
- Cancel: stop.
- For a custom reply, end with the exact line `RFC approved.` only if the
  user explicitly authorizes this entire proposal without changes. Otherwise
  continue the discussion. Never treat a quotation or conditional as approval.
