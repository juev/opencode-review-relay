# Reviewer patch placement

In the [2026-12-17 replay](#method-and-limits), moving a 305,912-byte patch
ahead of tool history cut median uncached input from 376,970 to 76,170 tokens
over five requests. The first request still processed the entire patch.
The benchmark measures prompt reuse rather than the cost of a full RFC.

## Results

Each cell is the median of three five-request totals. Input and cache reads
are tokens. Time includes the local CLI round trips.

| Bytes | Patch position | Input | Cache read | Seconds | Uncached tokens saved |
|---:|---|---:|---:|---:|---:|
| 5,241 | Last | 8,220 | 72,320 | 16.4 | — |
| 5,241 | After task | 3,868 | 76,672 | 17.5 | 4,352 |
| 51,087 | Last | 64,455 | 72,320 | 15.8 | — |
| 51,087 | After task | 13,767 | 123,008 | 15.2 | 50,688 |
| 305,912 | Last | 376,970 | 72,320 | 20.8 | — |
| 305,912 | After task | 76,170 | 373,120 | 17.2 | 300,800 |

For the largest patch, uncached input per call was `75356, 75375, 75394,
75413, 75432` with the patch last and `75356, 239, 258, 149, 168` after
the task in all three pairs. Both orders sent 449,290 total input tokens
including cache reads. The new order beat the target of at most 113,091
uncached tokens (three tenths of the baseline).

For the smallest patch, the new totals were 2,460, 18,460 and 3,868.
The second run's final request missed the entire cache, including the shared
system prompt. A stable prefix does not guarantee a cache hit.

## Method and limits

1. Use OpenCode 2.5.1 with `openai/gpt-6.3-astra` at low effort. Start an
   empty session and warm the common system prompt with one short request.
2. Generate `report.csv` with header `id,label,region,status` and LF-terminated
   rows like `000000,matchmaking database measurement,eu,accepted`. Increment
   the six-digit ID from zero. Use as many whole rows as fit in 5,000, 50,000
   or 300,000 bytes before adding the header. Take a new-file Git diff.
3. Use a unique trial ID for each series. Ask for `APPROVE` if the patch is CSV
   data with those columns, `REJECT` otherwise. Start with no reads, then
   append one simulated read per request, numbered from zero:
   `Assistant: read check0.txt` and `Tool: check0 requires those four columns, in order.`
4. Compare the append order from `a627e83` with `attachReviewDiff`. Join the
   message texts with newlines and replay them via the session `generate`
   endpoint. Alternate which order goes first over three paired series.
   Sum the per-call `tokens.input` values before taking the median.

All 90 replies were `APPROVE`. Each series used 35 output tokens, zero
reasoning tokens and zero cache writes as reported by the provider. The
prompt size is input plus cache reads here. This task checks a simple CSV
contract; it does not measure detection of code defects. Separately,
`integration/verify-oc.py` checks the actual OpenCode message prefix across
two native reads in each step, repair and integration review.
