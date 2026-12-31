# Reading the performance counters

[Back to the README](../README.md) · [Panel reference](operation.md#claude-performance)

## One observed workload

These are aggregate observations from two Linux sessions using the implementation in v0.2.0, not controlled benchmark results. The sample includes tool calls, idle time between requests and agents within the same session. There were 117 completed generations, no failures or aborts, and no warm-to-cold retries. No extra inference was requested to collect the measurements.

| Metric | Observation |
| --- | ---: |
| Completed turns reusing a process | 105 / 117 (89.7%) |
| Completed turns with tool results reusing a process | 94 / 95 (98.9%) |
| Local CLI time, warm (105 measurements) | 17.7 ms mean |
| Local CLI time, cold (12 measurements) | 375.4 ms mean |
| Authentication, separate from CLI time | 80.6 ms mean |
| Cache reads as a share of reported input | 94.0% |
| First token, warm / cold | 12.55 s / 9.75 s mean |

**Local time is not end-to-end latency.** CLI time starts at the attempt to use or launch a process and ends when the relay receives the HTTP body. It excludes the separate login check, rewrite and upstream inference. First-token time starts at the beginning of the request and includes those stages up to the first nonempty text, thinking or tool argument delta. Warm first-token time was higher in this sample. The groups had different workloads and sizes; there is no matched comparison of equivalent prompts.

## Measure your own sessions

1. Open **Claude Performance** and note the counters before a normal work session. They persist across restarts. A new session starts with a new set of counters.
2. Compare completed turns, warm reuse and CLI launches. The latter includes failed attempts but excludes authentication subprocesses. Some cold starts are expected: idle processes expire after five minutes and at most two are retained per worker.
3. For multiple sessions, sum numerators and denominators before dividing. Weight stage means by their sample counts. Cache share is `reads / (reads + writes + uncached input)`; a cached prompt prefix is independent of CLI reuse.
4. Inspect large batches of tool results. The 32,000-character threshold is a diagnostic only, not a cap. Cache writes on those turns can include other context and expired prefixes. Favor targeted reads and searches when possible.

Measurements depend on machine, CLI version, conversation history, model, reasoning level and network conditions. They do not predict subscription quota or cost.
