# pi-async-bash

Run short shell commands inline. If one takes more than **10 seconds**, Pi returns a job ID and keeps the same process running. When it finishes, Pi gets the exit code and the end of the output. No polling.

For Pi **1.12.0+** on macOS and Linux. Uses Node and Pi's own modules. No production dependencies, build step or external scheduler.

## Try it for one session

```sh
pi -e /Users/spannagel/dev/personal/pi-async-bash
```

Press **Alt+B** to move foreground commands into the background sooner. The footer shows how many are running. Use **`/bg`** to list them and **`/bg kill <id>`** to stop one. If another extension owns bash, or bash isn't active, the extension leaves it alone.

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
| `wake_on` | JS regex on complete output lines. Accepts leading `(?i)`. A match also promotes a still-foreground command. At most one match notification per second and ten per job. |
| `is_daemon` | Exclude from completion batches, default silence alerts and headless exit waits. Pair with `background: true` for servers. |
| `notify_after_s` | One alert after this many seconds of silence following promotion or last output. `0` disables it. |
| `cwd`, `name` | Working directory relative to Pi's cwd or absolute; short label. |

Both tools return objects in codemode, including in `only` mode. Enable codemode with `--tools +codemode` if needed. If using an explicit tool allowlist, include `bash` and `bg`.

- **`bash`:** `{status, output, truncated, wall_time_seconds}`, plus `exit_code` when `exited` or `task_id` and `log_path` when `running`. Nonzero exits remain structured results. Truncated results include `full_output_path`. Pi shows a 2,000-line/50 KiB tail; completed codemode results keep up to 1 MiB before cutting the middle.
- **`bg`:** `{jobs: [...] }`. List returns running background jobs and the ten most recent finishes; kill returns the stopped job. Rows contain `id`, `status`, `command`, `is_daemon`, `log_path`, `elapsed_s`, `last_progress_ago_s` and, when available, `name` and `exit_code`. Read or grep the log directly.
- **Notifications:** finite jobs started in one turn report together. The first finish waits at most 60 seconds for stragglers. Each report includes a 2 KiB tail; silence alerts include a 1 KiB tail. An explicit kill doesn't wake Pi.

## Settings

Defaults in Pi's `settings.json`; no configuration required:

```json
{
  "asyncBash": {
    "waitMs": 10000,
    "promoteKey": "alt+b",
    "stallSecs": 300,
    "exitWaitMins": 30
  }
}
```

Use `"off"` to disable the shortcut. In `-p` and `--mode json` Pi waits for finite jobs at settle, up to `exitWaitMins` per wait (`0` means unlimited). TUI and RPC stay responsive and can wake from idle.

## Lifetime and limits

- Each invocation has a fresh shell, closed stdin and one private append-only temp log with merged stdout/stderr. Simple foreground results discard the log; background and truncated logs remain in the OS temp directory. Logs aren't rotated. Don't run unbounded noisy writers.
- Use `background` instead of shell `&`. On shell exit, cancellation, session switch or quit, Pi terminates the owned process group (TERM, then KILL after 50 ms). A child that deliberately creates another session or process group escapes that boundary. Inherited output pipes don't hold the result open indefinitely. `/reload` hands jobs to the new extension runtime.
- Identical live command/cwd pairs and background sleep-only commands are rejected. For interactive programs or persistent CDP connections use a real terminal, not this tool.

## Verify

```sh
npm ci
npm run check
npm test
PI_TEST_BIN="$(command -v pi)" npm run test:e2e
```

Tests expect `../pi-minimal-tools` or `PI_MINIMAL_TOOLS` pointing to its checkout. They run real shells and real Pi with an isolated agent directory and a scripted local model. JSON uses this checkout; print uses a freshly unpacked npm tarball without `node_modules`. RPC exercises reload and idle wakeup. No login or model traffic required.

[Design decisions and tradeoffs](DECISIONS.md) · [Pi integration](index.ts) · [Process lifecycle](shell.ts) · [Tests](test/)
