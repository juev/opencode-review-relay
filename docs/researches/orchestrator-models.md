# Orchestrator comparison

Keep the current model selection. In a controlled replay on 2026-12-17,
`gpt-6.3-astra` completed all three tasks with the new plan. `gpt-6-luna`
completed one with those same proposals. The experiment exposed two ways
assignments can fail before delivery. It does not establish a price advantage
for either model.

## Outcomes

| Arm | Plan and orchestrator skills | Orchestrator | Zero fallback | Independent helpers | Shared tests |
|---|---|---|---|---|---|
| A | `a627e83` | Astra | Pass | Pass | Incomplete review |
| B | Updated | Astra | Pass | Pass | Pass |
| C | Updated | Luna | Incomplete review | Write scope mismatch | Pass |

All nine dispatches grouped independent helpers together and ordered the two
changes to the shared test file correctly in their respective scenarios.
Three trials stopped:

- A asked the final reviewer to confirm separate test changes in each stage.
  The combined patch and passing test results did not show that history.
- C asked the final reviewer to check the RFC without giving it the zero
  fallback criteria. The reviewer returned `INCOMPLETE`.
- C placed the first `Write:` after prose in each helper assignment.
  Replaying both prompts through `reserve` and `guardWrite` allowed only the
  test files and blocked `lower.js` and `upper.js`. The driver stopped before
  dispatch rather than silently repairing either prompt.

## Measured usage

These are sums over three attempts per arm, including partial trials. Seconds
sum CLI calls, not elapsed time for parallel execution. Each arm includes one
planning call per task. B and C both include the same recorded plans.

| Arm | Calls after Plan | Uncached input | Cache read | Output | Reasoning | Seconds |
|---|---:|---:|---:|---:|---:|---:|
| A | 18 | 26,579 | 304,640 | 3,883 | 0 | 138.9 |
| B | 19 | 33,896 | 322,944 | 6,355 | 20 | 196.5 |
| C | 12 | 35,954 | 206,080 | 5,257 | 9 | 151.1 |

| Arm | Orchestrator input | Worker input | Reviewer input |
|---|---:|---:|---:|
| A | 9,223 | 2,864 | 11,965 |
| B | 16,705 | 3,207 | 11,161 |
| C | 24,805 | 1,910 | 6,416 |

The role columns count uncached input. One Luna dispatch alone used 16,529
uncached tokens with no cache read. OpenCode returned empty price lists for
both models. Neither token counts nor the reported zero cost establish the
billable cost. Early stops also make the time totals unsuitable for ranking.

## Method and limits

Use the first proposal for each [planning fixture](planning-reproducibility.md)
and skill version. Run A/B/C, B/C/A and C/A/B respectively. All calls use
OpenCode 2.5.1 session `generate`, OpenAI models at low effort and Astra for
planning, writing and reviewing. The comparison uses the updated patch order
in all arms. It tests the skills with a driver, not autonomous `/rfc` runs.

1. Ask the orchestrator for step IDs, dispatch groups, worker and reviewer
   assignments, checks and an integration assignment. The driver uses JSON
   for test responses only. It checks paths and dependencies before writes.
2. Apply each worker's file contents in a temporary Git repository. Run the
   Node test suite, request a fresh verdict with the patch and test evidence,
   and commit an approved step. Serialize the groups for measurement.
3. Check all changed paths, run the suite again and make independent assertions
   about zero, casing, input validation, mutation and return values. Request a
   combined review. After approval, require the orchestrator to select
   `finish` with a message and `localOnly: true`.

The driver stops at the first blocker. It does not model additional research,
repair rounds or recovery after `INCOMPLETE`. Pilot calls with empty text
responses were discarded. A second pilot omitted test output, which led to
requests for missing evidence. The measured replay reused its dispatches and
available worker responses, counted each once, and supplied actual test
output to fresh reviewers. It accepted a check specified inside a worker's
assignment when the test-only `check` field was absent.

## Follow-up

After the comparison, the skill was tightened to put the write list first,
include relevant check results and restate combined criteria for the final
reviewer. A dispatch-only repeat with Luna produced standalone write lines
for all four assignments it returned. It supplied the missing zero criteria.
For shared tests it returned only S1, although its integration prompt mentioned
S2. The driver expected the entire schedule, whereas a live orchestrator could
defer S2 until S1 finishes. This repeat does not establish that Luna can
complete the native workflow. The table above describes the earlier skill.
