# Decisions · 2026-12-28

[Usage and settings](README.md) · [Acceptance tests](test/integration.test.ts) · [Headless Pi](test/pi.e2e.test.ts)

## Andy · approved architecture

- **“In-process child processes inside Pi”** over an external scheduler. No runtime installs or service lifecycle. Interactive REPLs and Helium CDP stay in agent-manager/tmux.
- **“2-tool surface”** over a separate task-output API. Extend stock `bash`, preserve Pi's renderers and structured codemode results, and use `bg` for list/kill. Logs work with existing read/grep tools. Do not bypass another extension's shell.
- **“MUST stay a real hard kill timeout”**. Unlike timeout-as-background designs, `timeout` always stops work. `wait_ms` (10 s by default), `background` and Alt+B change only when the caller regains control.
- **“Coalesced reactive wakeups”** over polling or rewriting old tool results. One completion batch per turn with a 60 s hold cap, system framing and inline tail. Readiness and silence alerts can arrive sooner. Explicit cancellations don't ask for another response.
- **“Single canonical append-only .log file per job”** over a second spill file. Closed stdin, noninteractive environment, process groups and a 50 ms pipe drain bound. Preserve jobs over reload, not over quit. Daemons never hold the batch or headless exit.
- **“Minimal UI”** over progress dashboards. One footer, one shortcut, one slash command. Guard against duplicate work and sleep-only background calls. Independent review precedes global installation.

## Agent · pi-async-bash implementation session

- [Pi adapter](index.ts): ask Pi's public bash operations hook for its prefixed command and environment instead of duplicating session-variable logic. Own the child because stock operations don't expose the process group. Keep Pi's renderers, not a second output accumulator.
- [Jobs](jobs.ts) and [batches](batch.ts): seal at `turn_end`, not the first exit, so sequential launches in one codemode script still coalesce. A promise releases headless settle on a wake, cancellation or wait limit. A session-keyed handover buffers events while Pi's old API is invalid; unclaimed jobs stop after one minute.
- [Process](shell.ts) and [output](output.ts): pipes with backpressure rather than a PTY. Stop remaining group members even on a normal shell exit. Use asynchronous macOS member lookup if group signalling is denied. Report 124 on hard timeout and 128 + signal for other signal exits. Keep a bounded preview and read larger completed results back from the single log.
- [Watcher](watch.ts): a leading-edge rate limit, not a trailing debounce that a noisy server could postpone forever. Keep at most 64 Ki characters of a partial line. Bound regex execution per chunk so a runaway pattern fails the job instead of freezing Pi.
- [Verification](test/pi.e2e.test.ts): replace only the model provider with deterministic tool calls. This tests the real CLI, tool registry, QuickJS sandbox, transcripts, settle and reload without relying on a model choosing the right command.
