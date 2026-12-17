# Repeating the same RFC request

The new planning skill produced the same step order, dependency graph and
per-step file sets in all five trials of each task. All 15 proposals had
different wording. The template costs more to generate: across these tasks,
Plan wrote 12,210 output tokens instead of 5,302.

## What repeated

| Task | Steps and write scopes with the template | Matches |
|---|---|---:|
| Zero fallback | S1: `count.js`, `count.test.js` | 5/5 |
| Independent helpers | S1: `lower.js`, `lower.test.js`; S2: `upper.js`, `upper.test.js`; neither depends on the other | 5/5 |
| Shared tests | S1: `rules.js`, `flow.test.js`; S2 depends on S1 and writes `save.js`, `flow.test.js` | 5/5 |

All 15 templated proposals had the required sections in order, consecutive
IDs, references to existing entries and dependencies only on earlier steps.
Every acceptance ID appeared in step assignments or integration verification.
All proposals included `node --test` and local delivery. These are structural
checks; a reference alone does not establish that a test proves a criterion.

The plans consistently chose `??`, native string casing and validation before
mutation, respectively. They grouped conditions differently. The shared-test
plans had four to six acceptance criteria. The baseline also identified the
two stages of that task, but varied the headings and sometimes combined
scope and decisions. No baseline proposal followed the full new layout.

## Cost of the extra detail

Medians per proposal, with CLI round trips included in elapsed time:

| Task | Baseline output tokens | Template output tokens | Baseline seconds | Template seconds |
|---|---:|---:|---:|---:|
| Zero fallback | 286 | 538 | 9.0 | 13.8 |
| Independent helpers | 312 | 723 | 9.3 | 16.9 |
| Shared tests | 457 | 1,209 | 13.1 | 28.6 |

Across 15 calls per version, baseline input was 2,563 uncached and 227,032
cached tokens. The template used 2,859 uncached and 233,336 cached tokens.
Repeated prompts shared a warm cache. These totals exclude exploration and
interview turns and do not predict production cache hits.

## Method

The 2026-12-17 trial used OpenCode 2.5.1 session `generate` with
`openai/gpt-6.3-astra` at low effort. To repeat it, alternate the `relay-grill-me` body at
`a627e83` with the updated skill, five pairs per task. Supply the entire
fixture on each call with no prior proposals. Ask for the visible English
proposal immediately before the approval question, assuming inspection is
complete and no decisions remain. This isolates proposal writing from the
native interview, tools and approval flow.

Use CommonJS, a clean `main` branch, no worktree requirement, existing files
only, `node --test` and local delivery. Each fixture starts with passing
assertions using `node:assert/strict`.

1. `count` returns `x || 1`, tested with `3`. Preserve zero and keep the
   default for null and undefined. Add regression tests.
2. `upper` and `lower` return their arguments. Each has a separate empty
   string test. Fix both independently using native methods and cover mixed
   case and empty strings.
3. `rules.js` exports `version = 1`. `save` returns `rows.push(value)`;
   `flow.test.js` checks a successful save. First export `isValid` for
   primitive strings that are nonempty after trimming. Then make `save`
   throw `TypeError` before mutation on invalid input and preserve the
   original valid string. Add cases to the shared test in each stage.

The prompts specify independence or order in the two multi-step tasks.
These results show how well the template preserves those constraints on
small examples. They do not establish deterministic decomposition of an
unfamiliar repository.
