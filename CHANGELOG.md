# Changelog

## 0.1.0

- First release: runs short Pi shell commands inline, hands off commands still running after `wait_ms` (default 10 s) or `Alt+B` to the background without restarting them, coalesces completion wakeups with inline log tails, supports `wake_on` regex alerts, `is_daemon`, silence watchdogs, `/reload` handover, and structured `codemode` return objects.
