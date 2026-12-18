# Worker and repair comparison

## First changes

DeepSeek V4.1 Flash and GPT-6.3 Astra ran at high reasoning effort on one
historical assignment. Both started from the same commit with only its
ancestors available. The assignment differed only in checkout path. An
earlier trial was discarded because a worker read the completed solution
from another branch.

| Worker | Lines added/removed | Test lines added | Model calls | First prompt | Peak context | Cumulative prompt tokens |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| DeepSeek | +1,290/−78 | 903 | 81 | 19,061 | 285,065 | 13.98M |
| Astra | +635/−93 | 424 | 53 | 16,820 | 96,272 | 3.69M |
| DeepSeek, focused reads | +1,170/−64 | 809 | 45 | 19,094 | 229,519 | 6.76M |

All three touched the same seven files. Most of the difference in additions
came from tests. The initial prompts differed by about 2.2k tokens, while
peak context differed by 189k. OpenCode attributed about 144k tokens to
visible reasoning in the DeepSeek session and 4k in the Astra session.
Providers expose reasoning differently. These figures measure context
composition, not how much each model reasoned.

All passed type checking and their own tests (DeepSeek 71/71, Astra 67/67,
DeepSeek with focused reads 67/67). On the same 37 checks they passed 21,
16 and 24 respectively, with four, four and five timeouts.
Several checks exercise the same failure, and one rejected
an extra read even though the required ordering held. Scores alone would
overstate the number of defects.

Fresh Astra high sessions reviewed the first patches without author labels.
All requested changes. We replayed nine behavioral scenarios across all
three versions, including two prompted by the last review.

| Worker | Confirmed S2 findings in blind review | Failed scenarios out of nine |
| --- | ---: | ---: |
| DeepSeek | 4 | 6 |
| Astra | 2 | 5 |
| DeepSeek, focused reads | 4 | 7 |

The counts overlap. A single cause can break several scenarios, and the
checks include unmet requirements even when the bug predates the patch.
The reviewer missed a core failure in Astra's patch: the implementation
ignored the actual input format, and its own tests used a different one.
The common checks exposed it. Focused reads improved the 37-check score
but did not reduce confirmed blockers.

## Historical run

All nine blocker reports reached the fixer. The first handoff also turned
one observation that the reviewer explicitly excluded from S2 into a repair
requirement. The last repair left a reported failure reachable at a nearby
boundary. The run stopped when a reliable fix needed a wider write scope.

DeepSeek wrote the initial change and all three repairs. Astra reviewed
them. After scope expansion, Astra coordinated the work, but DeepSeek
made the final repair and a separate DeepSeek session approved it. Replaying
that repair produced the exact completed source and tests. The improvement
therefore cannot be attributed to switching the worker to Astra.

| Version | Blockers in review | Blockers in next assignment | Own tests passed | Common checks passed |
| --- | ---: | ---: | ---: | ---: |
| First change | 4 | 4 | 76/76 | 22/37 |
| After one repair | 2 | 2 | 84/84 | 30/37 |
| After two repairs | 3 | 3 | 88/88 | 31/37 |
| After three repairs | 1 | Stopped | 93/93 | 35/37 |
| Completed change with wider scope | 0 | Approved | 93/93 | 37/37 |

The four original failure scenarios already passed after the first repair.
Later reviews found other paths. The common checks come from the completed
change. They include timeouts and assertions about that implementation, so
the number of missed checks does not count distinct defects.

## Review instructions

Two fresh Astra high sessions reviewed the same historical patch with the
same assignment. Both requested changes. Each found four confirmed failure
classes. Three overlapped. The revised prompt caught one class that the
historical reviewer found a round later, but missed one the original prompt
caught. It separated two observations under `Non-blocking`.

The revised review used 1.38M cumulative prompt tokens versus 1.22M for
the original, including reused context. Both took 18 model calls. This pair
shows a difference in coverage, not an increase in the number of confirmed
blockers.

## Repair instructions

Both models fixed all four reported blockers with either prompt. Each run
started from the same historical patch and received the same original repair
assignment. It included the extra observation, so this comparison isolates
the role instructions from changes to the handoff.

| Fixer (high) | Instructions | Own tests passed | Common checks passed | Peak context | Cumulative prompt tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| DeepSeek | Original | 85/85 | 30/37 | 197k | 8.28M |
| DeepSeek | Revised | 85/85 | 29/37 | 241k | 8.70M |
| Astra | Original | 92/92 | 29/37 | 108k | 3.64M |
| Astra | Revised | 97/97 | 30/37 | 94k | 4.11M |

One check required an exact error phrase. All four passed when it checked
for a reason and the same observable behavior instead. That accounts for
the entire drop for DeepSeek. Astra passed one additional neighboring
scenario and flagged a remaining risk beyond the allowed scope. Both
models used more cumulative input with the revised instructions.

## Context

The historical worker started at 17,792 tokens and ended at 282,591 after
50 model calls without compaction. OpenCode attributed roughly 149k tokens
to reasoning and 135k to shell interactions. These are estimates, not
additive provider counts.

In the live replay, role instructions, model and tool guidance, skills,
project rules and environment information preceded one assignment. The
worker received neither the parent transcript nor a second copy of the RFC.

OpenCode's per-call usage shows 33 extra tokens in DeepSeek's first prompt
with focused reads. Peak context fell from 285k to 230k and cumulative
input from 13.98M to 6.76M.
OpenCode's context index estimated 19k tokens for file reads, down from
78k, but shell interactions rose from 44k to 83k.
The model repeated one identical tool call in each run.

Cumulative input includes cache hits. Excluding cache reads, OpenCode
reported 120k input tokens for DeepSeek, 97k for Astra and 232k for DeepSeek
with focused reads. A smaller peak did not translate into less uncached
input. These single runs do not establish a cost reduction.

The trials used isolated OpenCode role sessions with Relay instructions
and diff injection. They tested the prompts, not end-to-end RFC dispatch
or write enforcement. The baseline workers resumed after a server restart.
With one assignment and a fixed reviewer, the results cannot distinguish
same-model bias from differences in the patches or reviewer variability.
