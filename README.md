# pi-bash-handoff

Run short shell commands inline. If one takes more than **10 seconds**, Pi returns a job ID and keeps the same process running. When it finishes, Pi gets the exit code and the end of the output. No polling.

For Pi **1.12.0+** on macOS and Linux. Uses Node and Pi's own modules. No production dependencies, build step or external scheduler.

## Install

```sh
pi install npm:pi-bash-handoff
```

Or try it for one session:

```sh
pi -e npm:pi-bash-handoff
```

Press **Alt+B** to move foreground commands into the background sooner. The footer shows how many are running. Use **`/bg`** to list them and **`/bg kill <id>`** to stop one. If bash is disabled or another extension already owns it, this extension leaves it alone. **Load sandbox or remote-shell extensions first** if they register bash inside `session_start`. Pi chooses the first registration in extension order.

## From codemode

```js
const job = await tools.bash({ command: "npm test", name: "suite", background: true, timeout: 900 });
return job; // Continue other work or end the turn. Pi will notify you.
```

```js
const server = await tools.bash({
  command: "npm run dev", background: true, is_daemon: true, wake_on: "(?i)listening|ready"
});
return server;
```

```js
const { jobs } = await tools.bg({ action: "list" });
const server = jobs.find(j => j.status === "running" && j.is_daemon);
if (server) return await tools.bg({ action: "kill", id: server.id });
```

| `bash` option | Meaning |
| --- | --- |
| `command` | Shell command. Uses Pi's `shellPath`, `shellCommandPrefix` and session environment. |
| `wait_ms` | How long to wait inline. `0` starts in the background. |
| `background` | `true` overrides `wait_ms` with `0`. |
| `timeout` | Hard deadline in seconds from launch, even after promotion. Timeout reports exit code 124. No default. |
| `wake_on` | JS regex on complete output lines. Accepts leading `(?i)`. A match also promotes a still-foreground command. First alert immediately, then distinct new matches grouped once per second. Up to eight lines per alert (first seven and latest), ten alerts per job. Pending matches join the completion report; kill cancels them. A regex timeout disables the watch and sends a warning, without killing the job. |
| `is_daemon` | Exclude from completion batches, default silence alerts and headless exit waits. Pair with `background: true` for servers. |
| `notify_after_s` | One alert after this many seconds of silence following promotion or last output. `0` disables it. |
| `cwd`, `name` | Working directory relative to Pi's cwd or absolute; short label. |

Both tools return objects in codemode, including in `only` mode. Enable codemode with `--tools +codemode` if needed. If using an explicit tool allowlist, include `bash` and `bg`.

- **`bash`:** `{status, output, truncated, wall_time_seconds}`, plus `exit_code` when `exited` or `task_id` and `log_path` when `running`. Nonzero exits remain structured results. Size-limited results include `full_output_path` when available. If a command removes its log before Pi reads it, or a pipe stays open beyond the drain limit, `truncated: true` and `full_output_error` warn of missing output. Pi shows a 2,000-line/50 KiB tail; completed codemode results keep up to 1 MiB before cutting the middle.
- **`bg`:** `{jobs: [...] }`. List returns running background jobs and the ten most recent finishes; kill returns the stopped job. Rows contain `id`, `status`, `command`, `is_daemon`, `log_path`, `elapsed_s`, `last_progress_ago_s` and, when available, `name` and `exit_code`. Read or grep the log directly.
- **Notifications:** finite jobs started in one turn report together in a hidden `<bash-notification>` XML message (`display: false` in the TUI, so no chat bubble clutters the conversation). The first finish waits at most 60 seconds for stragglers. Each report includes a 2 KiB tail; silence alerts include a 1 KiB tail. An explicit kill doesn't wake Pi.
- **Display:** `pi-minimal-tools` can summarize a promoted `tail -f` as “Read 1 file”. That label describes the command, not the job state. Expand with Ctrl+O or check `/bg`.

## Settings

Defaults in Pi's `settings.json`; no configuration required:

```json
{
  "bashHandoff": {
    "waitMs": 10000,
    "promoteKey": "alt+b",
    "stallSecs": 300,
    "exitWaitMins": 30
  }
}
```

Use `"off"` to disable the shortcut. In `-p` and `--mode json` Pi waits for finite jobs at settle, up to `exitWaitMins` per wait (`0` means unlimited). On expiry Pi stops the remaining finite jobs, prints their IDs to stderr and sends the model their status together with held results. A single SIGTERM, SIGHUP or Ctrl+C interrupts even an unlimited wait. TUI and RPC stay responsive and can wake from idle.

## Lifetime and limits

- Each invocation has a fresh shell, closed stdin and one private append-only temp log with merged stdout/stderr. Simple foreground results discard the log. Esc returns the partial output. Background jobs and oversized previews keep their logs in the OS temp directory. Logs aren't rotated. Don't run unbounded noisy writers.
- Use `background` instead of shell `&`. On shell exit, cancellation, session switch or quit, Pi terminates the owned process group (TERM, then KILL after 50 ms). A child that deliberately creates another session or process group escapes that boundary. Killing Pi itself with SIGKILL can leave jobs running.
- After natural shell exit, Pi reads until EOF, **100 ms of silence**, or **500 ms total**, whichever comes first. Each chunk resets the silence timer, never the hard cap or `timeout`. For slower filters, use a pipeline the shell waits for instead of process substitution.
- `/reload` preserves live jobs, recent history and pending notifications. Reload when idle to pick up changes to the execution code.
- Pi rejects a repeat of an already-backgrounded command in the same directory. Identical foreground calls can run together. Don't background sleep-only commands; literal sleeps that would reach promotion are rejected up front. For interactive programs or persistent CDP connections use a real terminal, not this tool.

## Verify

```sh
npm ci
npm run check
npm test
PI_TEST_BIN="$(command -v pi)" npm run test:e2e
```

Tests expect `../pi-minimal-tools` or `PI_MINIMAL_TOOLS` pointing to its checkout. They run real shells and real Pi with an isolated agent directory and a scripted local model. JSON uses this checkout; print uses a freshly unpacked npm tarball without `node_modules`. RPC exercises foreground cancellation and wakeups during and after reload. Print tests also send real signals during an unlimited wait and check both child PIDs are gone. No login or model traffic required.

[Design decisions and tradeoffs](DECISIONS.md) · [Pi integration](index.ts) · [Process lifecycle](shell.ts) · [Tests](test/)
