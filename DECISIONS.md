# Decisions · 2026-12-28

[Usage and settings](README.md) · [Acceptance tests](test/integration.test.ts) · [Headless Pi](test/pi.e2e.test.ts)

## Andy · approved architecture

- **“In-process child processes inside Pi”** over an external scheduler. No runtime installs or service lifecycle. Interactive REPLs and Helium CDP stay in agent-manager/tmux.
- **“2-tool surface”** over a separate task-output API. Extend stock `bash`, preserve Pi's renderers and structured codemode results, and use `bg` for list/kill. Logs work with existing read/grep tools. Do not bypass another extension's shell.
- **“MUST stay a real hard kill timeout”**. Unlike timeout-as-background designs, `timeout` always stops work. `wait_ms` (10 s by default), `background` and Alt+B change only when the caller regains control.
- **“Coalesced reactive wakeups”** over polling or rewriting old tool results. One completion batch per turn with a 60 s hold cap, system framing and inline tail. Readiness and silence alerts can arrive sooner. Explicit cancellations don't ask for another response.
- **“Single canonical append-only .log file per job”** over a second spill file. Closed stdin, noninteractive environment, process groups and an initial 50 ms pipe drain bound (revised after load testing below). Preserve jobs over reload, not over quit. Daemons never hold the batch or headless exit.
- **“Minimal UI”** over progress dashboards. One footer, one shortcut, one slash command. Guard against duplicate work and sleep-only background calls. Independent review precedes global installation.

## Agent · pi-bash-handoff implementation session

- [Pi adapter](index.ts): ask Pi's public bash operations hook for its prefixed command and environment instead of duplicating session-variable logic. Own the child because stock operations don't expose the process group. Keep Pi's renderers, not a second output accumulator.
- [Jobs](jobs.ts) and [batches](batch.ts): seal at `turn_end`, not the first exit, so sequential launches in one codemode script still coalesce. A promise releases headless settle on a wake, cancellation or wait limit. A session-keyed handover buffers events while Pi's old API is invalid; unclaimed jobs stop after one minute.
- [Process](shell.ts) and [output](output.ts): pipes with backpressure rather than a PTY. Stop remaining group members even on a normal shell exit. Use asynchronous macOS member lookup if group signalling is denied. Report 124 on hard timeout and 128 + signal for other signal exits. Keep a bounded preview and read larger completed results back from the single log.
- [Watcher](watch.ts): an immediate first alert and fixed one-second batches, not a trailing debounce that a noisy server could postpone forever. Keep at most 64 Ki characters of a partial line. Bound regex execution per chunk. A timeout disables the watcher with a warning, not the job: CPU contention can exhaust the same wall-clock limit as a pathological pattern.
- [Verification](test/pi.e2e.test.ts): replace only the model provider with deterministic tool calls. This tests the real CLI, tool registry, QuickJS sandbox, transcripts, settle and reload without relying on a model choosing the right command.

## Agent · 791a3394 · review of e69e839

- **Drain before teardown (M2, follow-up from session 25929b48, 2026-12-28).** Reviewer 243ce75b reported 19/20 Node filters hit the 50 ms cutoff under 2× CPU load; stock Pi kept all 20. Match Pi #5303: after natural shell exit, wait for EOF or 100 ms of silence, restarting the idle timer on each chunk. Quiet inherited pipes can now add 50 ms over the original bound. Unlike an unbounded idle reset, a separate 500 ms ceiling limits continuous writers to 450 ms extra. The 50 ms TERM-to-KILL grace is separate. Explicit stop and `timeout` still signal immediately, even while draining. Flag a forced cutoff in text, structured results and completion wakes.
- **Preserve bursts (N4).** Send readiness immediately, then collect distinct new lines during the next second. Bound each alert to 1 KiB and eight lines (first seven plus newest; mark overflow). Cap at ten match alerts. Include pending matches in normal completion instead of scheduling a late turn; explicit kill cancels delivery.
- **Missing log (N2).** If a command deletes its own log, report the captured tail and the real exit status, with an explicit error instead of a dead path when the full output was needed. Only ENOENT gets this treatment.
- **Release headless waits before disposal.** Pi 1.12 can clear the abort signal before settle, then wait for idle before shutdown. Release settle on TERM/HUP and let Pi own those exits. Handle Ctrl+C in print/JSON only. On budget expiry stop finite jobs through their normal batches so completed siblings still reach the model; print affected IDs to stderr too.
- **Transfer work, not stale code.** Use the existing handover callbacks to recover live state and any messages in the reload gap. With no live process, rebuild from finished rows. Don't reinterpret an already running job on upgrade.
- **Preserve stock behavior where possible.** Keep partial results on Esc, count the whole decoded stream for Pi's renderer, check timer ranges at execution so Anthropic strict sampling stays enabled, and only block repeat launches that `bg` can actually stop. Leave command classification to the renderer rather than overriding `pi-minimal-tools`.
- [Regressions](test/regression.test.ts) exercise real processes, plus an offline capture of Pi's Anthropic request. [CLI tests](test/pi.e2e.test.ts) use the real Pi binaries and a local scripted model.

## Andy · 2026-12-29 (v0.1.1 – v0.1.2)

- **Hide wakeup notifications from TUI (`display: false`)**: Andy: *"so we need to hide this from the user. I hardly see the need for a user to see even a one liner"*. Running jobs stay visible via the footer status line (`bg: N running`); completion wakeups remain LLM plumbing only.
- **Calm `<bash-notification>` XML envelope over ALL-CAPS `[SYSTEM NOTIFICATION]`**: Andy: *"I disagree. 99% of our workloads are frontier models inside pi"* / *"we ship this, yes"*. Aligns with Pi's native kebab-case XML convention (`<read-files>`, `<previous-summary>`, `<user-report>`).
