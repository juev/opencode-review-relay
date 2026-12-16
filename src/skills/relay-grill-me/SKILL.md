---
name: relay-grill-me
description: Interview the user and obtain a decision on the final Markdown proposal in a Relay RFC.
---

Stay in Plan. Read the applicable instructions, implementation, callers and tests.
Resolve factual questions yourself. Ask one question at a time about decisions
that change behavior, scope, cost or compatibility. Recommend an option and
explain its main trade-off. Keep decisions in the conversation. Skip the
interview when there are no open decisions.

Present the full proposal as visible Markdown text immediately before calling
`question` in the same response. Include the goal, scope, decisions, proposed
changes, acceptance criteria and verification. Do not write a file or JSON.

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
