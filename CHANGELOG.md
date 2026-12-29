# Changelog

## 0.1.2

- Replace the ALL-CAPS `[SYSTEM NOTIFICATION - NOT USER INPUT]` wakeup header with a clean `<bash-notification>...</bash-notification>` XML wrapper.

## 0.1.1

- Hide background wakeup notifications from the Pi TUI (`display: false`) so raw `[SYSTEM NOTIFICATION]` blocks do not render as chat bubbles; wakeups still trigger turns and persist in the session log.

## 0.1.0

- First release: runs short Pi shell commands inline, hands off commands still running after `wait_ms` (default 10 s) or `Alt+B` to the background without restarting them, coalesces completion wakeups with inline log tails, supports `wake_on` regex alerts, `is_daemon`, silence watchdogs, `/reload` handover, and structured `codemode` return objects.
