import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { initTheme, ToolExecutionComponent, type ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { expect, test, vi } from "vitest";
import { host, minimal } from "./host";

const read = (file: string) => readFileSync(file, "utf8");
const until = (check: () => void) => vi.waitFor(check, { timeout: 3500, interval: 15 });
const started = (settings = {}) => {
	const h = host(settings);
	h.start();
	return h;
};

test("only wraps active stock bash, not foreign/sandboxed or disabled tools", () => {
	for (const h of [host({}, "sandbox/bash"), host({}, "builtin:bash", undefined, false)]) {
		h.start();
		expect(h.tools.size).toBe(0);
	}
	expect([...started().tools.keys()]).toEqual(["bash", "bg"]);
});

test("stock Pi metadata, configured shell + prefix, cwd, stdin EOF and noninteractive environment", async () => {
	const h = started({ shellPath: "/bin/sh", shellCommandPrefix: "export GREETING=hi" });
	const result = await h.bash({ cwd: "..", command: 'cat; echo "$0 $GREETING $PYTHONUNBUFFERED $NO_COLOR $TERM $PAGER $GIT_PAGER $GH_PAGER $PI_SESSION_ID"; pwd -P' });
	expect(result).toMatchObject({ status: "exited", exit_code: 0, truncated: false });
	expect(result.output).toContain(`/bin/sh hi 1 1 dumb cat cat cat ${h.id}`);
	expect(result.output).not.toContain(h.cwd.split("/").at(-1));
	expect(h.messages()).toEqual([]);
	const failure = await h.call("bash", { command: "echo bad >&2; exit 19" });
	expect(failure).toMatchObject({ isError: true, structuredContent: { output: "bad\n", exit_code: 19 } });
	expect(failure.content).toEqual([{ type: "text", text: "bad\n\n\nCommand exited with code 19" }]);
	await expect(h.bash({ command: "true", cwd: "nonexistent", background: true })).rejects.toThrow(/ENOENT/);
});

test("auto promotion preserves early output, log, exit status, bounded excerpt and the original result", async () => {
	const h = started({ bashHandoff: { waitMs: 180 } });
	const r = await h.running({ command: "echo EARLY; sleep 0.4; printf '%06000d' 1; echo END >&2; exit 8", name: "build" });
	expect(r).toMatchObject({ status: "running", output: "EARLY\n", truncated: false });
	expect(r.wall_time_seconds).toBeGreaterThanOrEqual(0.16);
	expect(r.log_path).toMatch(/\.log$/);
	expect(statSync(r.log_path).mode & 0o777).toBe(0o600);
	expect(read(r.log_path)).toBe("EARLY\n");
	await until(() => expect(h.messages()).toHaveLength(1));
	const [report] = h.messages();
	expect(report).toMatch(/^<bash-notification>\n[\s\S]*\n<\/bash-notification>$/);
	for (const part of [r.task_id, "build", "exited with code 8", "elapsed_s=", r.log_path, "END"]) expect(report).toContain(part);
	expect(Buffer.byteLength(report)).toBeLessThan(2600);
	expect(h.wake.mock.calls[0][0]).toMatchObject({ customType: "bash-handoff", display: false });
	expect(h.wake.mock.calls[0][1]).toEqual({ triggerTurn: true, deliverAs: "steer" });
	expect(read(r.log_path)).toBe("EARLY\n" + "1".padStart(6000, "0") + "END\n\n\n[exited with code 8]\n");
	expect(r.status).toBe("running");
	expect(await h.list()).toMatchObject([{ id: r.task_id, status: "exited", exit_code: 8 }]);
});

test("hard timeout wins even during TERM grace; an already promoted command keeps its deadline", async () => {
	const h = started();
	const command = "trap '' TERM; echo $$; exec sleep 30";
	const r = await h.bash({ command, timeout: 0.15, wait_ms: 170 });
	expect(r).toMatchObject({ status: "exited", exit_code: 124 });
	expect(r.wall_time_seconds).toBeLessThan(2);
	expect(() => process.kill(Number(r.output), 0)).toThrow(/ESRCH/);
	expect(h.messages()).toEqual([]);
	const bg = await h.running({ command, background: true, timeout: 0.2 });
	await until(() => expect(h.messages()[0]).toContain("timed out; exited with code 124"));
	expect(read(bg.log_path)).toMatch(/\[exited with code 124\]\n$/);
});

test("wake_on during foreground promotes the live job, interrupts once, leaves it running", async () => {
	const h = started();
	const r = await h.running({ command: "printf 'Re'; sleep 0.08; echo ADy; echo READY; sleep 30", wake_on: "(?i)^ready$" });
	expect(r.status).toBe("running");
	expect(h.messages()).toEqual([expect.stringMatching(/wake_on matched.*\n.*\nReADy/)]);
	expect(await h.list()).toMatchObject([{ status: "running" }]);
	await h.kill(r.task_id);
	expect(h.messages()).toHaveLength(1);
});

test("one-shot silence watchdog resets on output; daemons and explicit zero stay quiet", async () => {
	const h = started({ bashHandoff: { stallSecs: 0.25 } });
	const r = await h.running({ command: "printf '%04000d' 0; sleep 0.08; echo marker; sleep 30", background: true, notify_after_s: 0.65 });
	await h.bash({ command: "echo server; sleep 30", wait_ms: 0, is_daemon: true });
	await h.bash({ command: "echo quiet; sleep 30", wait_ms: 0, notify_after_s: 0 });
	await until(() => expect(h.messages()[0]).toContain("still running"));
	const [msg] = h.messages();
	expect(msg).toContain(`log_path: ${r.log_path}`);
	expect(msg).toContain("marker");
	expect(Buffer.byteLength(msg)).toBeLessThan(1500);
	expect(Number(msg.match(/last_progress_ago_s=([\d.]+)/)?.[1])).toBeGreaterThan(0.6);
	await delay(730);
	expect(h.messages()).toHaveLength(1);
});

test("non-daemons inherit stallSecs from settings and a cooperative process can clean up", async () => {
	const h = started({ bashHandoff: { stallSecs: 0.18 } });
	const r = await h.running({ command: "trap 'echo cleaned; exit 0' TERM; echo ready; sleep 30", background: true });
	await until(() => expect(h.messages()[0]).toContain("still running"));
	expect(h.messages()[0]).toContain("ready");
	const [stopped] = await h.kill(r.task_id);
	expect(stopped).toMatchObject({ status: "killed", exit_code: 0 });
	expect(read(r.log_path)).toContain("cleaned");
	expect(h.messages()).toHaveLength(1);
});

test("same turn coalesces even staggered launches; daemon doesn't hold batch", async () => {
	const h = started();
	h.event("turn_start");
	const early = await h.running({ command: "echo first", wait_ms: 0 });
	expect(early.status).toBe("running");
	await until(async () => expect((await h.list())[0].status).toBe("exited"));
	expect(h.messages()).toEqual([]);
	const late = await h.running({ command: "sleep 0.15; echo late; exit 11", background: true });
	const daemon = await h.running({ command: "echo daemon; sleep 30", background: true, is_daemon: true });
	h.event("turn_end");
	await until(() => expect(h.messages()).toHaveLength(1));
	expect(h.messages()[0]).toContain(early.task_id);
	expect(h.messages()[0]).toContain(late.task_id);
	expect(h.messages()[0]).not.toContain(daemon.task_id);
});

test("grandchild inherits stdout and ignores TERM; shell exit stays prompt and reaps it", async () => {
	const h = started();
	const r = await h.bash({ command: "trap '' TERM; sleep 30 & echo $!; exit 4" });
	expect(r.exit_code).toBe(4);
	console.log(`inherited fd: ${r.wall_time_seconds}s; pid ${r.output.trim()}`);
	expect(r.wall_time_seconds).toBeLessThan(0.2);
	await until(() => expect(() => process.kill(Number(r.output), 0)).toThrow(/ESRCH/));
});

test("100ms FD idle limit is independent of group termination", async () => {
	const h = started();
	// Give an independent session the same stdout; it must still be alive when
	// bash returns. The test owns this one process and always removes it.
	const command = `'${process.execPath}' -e 'const p=require("child_process").spawn("sleep",["30"],{detached:true,stdio:"inherit"}); console.log(p.pid); p.unref()'`;
	const r = await h.bash({ command, wait_ms: 1500 });
	const pid = Number(r.output);
	if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(JSON.stringify(r));
	try {
		expect(process.kill(pid, 0)).toBe(true);
		expect(r.status).toBe("exited");
		expect(r.wall_time_seconds).toBeGreaterThanOrEqual(0.098);
	} finally {
		process.kill(pid, "SIGKILL");
	}
	await until(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
});

const tree = "trap '' TERM; sleep 30 & echo $$ $!; wait";
for (const how of ["kill", "shutdown", ...(process.platform === "darwin" ? ["EPERM"] : [])]) {
	test(`${how}: SIGTERM-resistant parent and child both disappear from ps, no spurious wake`, async () => {
		const h = started();
		const r = await h.running({ command: tree, background: true });
		await until(() => expect(read(r.log_path)).toMatch(/^\d+ \d+\n/));
		const ids = read(r.log_path).trim().split(" ");
		const ps = () => spawnSync("/bin/ps", ["-o", "pid=,pgid=", "-p", ids.join(",")], { encoding: "utf8" }).stdout.trim();
		const before = ps();
		for (const id of ids) expect(before).toMatch(new RegExp(`${id}\\s+${ids[0]}`));
		const kill = process.kill.bind(process);
		const sent: number[] = [];
		const calls = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
			if (pid === -Number(ids[0])) sent.push(performance.now());
			if (how === "EPERM" && pid === -Number(ids[0])) throw Object.assign(new Error("protected"), { code: "EPERM" });
			return kill(pid, signal);
		});
		let ticks = 0;
		const heartbeat = setInterval(() => ticks++, 5);
		try {
			if (how === "shutdown") await h.shutdown();
			else expect(await h.kill(r.task_id)).toMatchObject([{ status: "killed" }]);
			for (const sig of ["SIGTERM", "SIGKILL"]) expect(calls).toHaveBeenCalledWith(-Number(ids[0]), sig);
			if (how === "EPERM") for (const id of ids) expect(calls).toHaveBeenCalledWith(Number(id), "SIGKILL");
		} finally {
			clearInterval(heartbeat);
			calls.mockRestore();
		}
		expect(sent[1] - sent[0]).toBeGreaterThanOrEqual(48);
		expect(ticks).toBeGreaterThan(0);
		await until(() => expect(ps()).toBe(""));
		console.log(`${how}: ps before [${before.replace(/\s+/g, " ")}], after []`);
		expect(h.messages()).toEqual([]);
	}, 10000);
}

test("guards, duplicate cwd normalization and restart after kill", async () => {
	const h = started();
	for (const command of ["sleep 30", "/bin/sleep 30 &", "sleep 1; sleep 2"]) {
		await expect(h.bash({ command, background: true })).rejects.toThrow(/Don't background sleep/);
	}
	await expect(h.bash({ command: "sleep 30", wait_ms: 40 })).rejects.toThrow(/exceeds wait_ms=40/);
	await expect(h.bash({ command: "true", wake_on: "[" })).rejects.toThrow(/regular expression/);
	await expect(h.kill()).rejects.toThrow(/missing id/);
	const job = { command: "echo go; sleep 30", background: true };
	const first = await h.running(job);
	await expect(h.bash({ ...job, cwd: "./" })).rejects.toThrow(first.task_id);
	await h.bash({ ...job, cwd: ".." });
	await h.kill(first.task_id);
	expect((await h.bash(job)).status).toBe("running");
});

test("shortcut consumes only when needed; /bg lists and kills; abort after promotion does not kill", async () => {
	const h = started();
	expect(h.key("\x1bb")).toBeUndefined();
	const controller = new AbortController();
	const promise = h.running({ command: "echo moving; sleep 30" }, controller.signal);
	await until(() => expect(h.status).toHaveBeenCalledWith("bash-handoff", "bg: 0 running · alt+b to background"));
	expect(h.key("\x1bb")).toEqual({ consume: true });
	const r = await promise;
	controller.abort();
	expect(r.status).toBe("running");
	expect(h.status).toHaveBeenLastCalledWith("bash-handoff", "bg: 1 running");
	await h.command("");
	expect(h.notify).toHaveBeenCalledWith(expect.stringContaining(r.task_id), "info");
	await h.command("kill " + r.task_id);
	expect(h.messages()).toEqual([]);
	expect(h.status).toHaveBeenLastCalledWith("bash-handoff", undefined);
});

test("promoteKey can change or be disabled; abort while foreground stops it", async () => {
	for (const promoteKey of ["off", "alt+x"]) {
		const h = started({ bashHandoff: { promoteKey } });
		const controller = new AbortController();
		const pending = h.bash({ command: "echo working; sleep 30" }, controller.signal);
		expect(h.key("\x1bb")).toBeUndefined();
		if (promoteKey === "off") {
			controller.abort();
			await expect(pending).rejects.toThrow(/aborted/);
		} else {
			expect(h.key("\x1bx")).toEqual({ consume: true });
			expect((await pending).status).toBe("running");
		}
	}
});

test("reload transfers the same live job and queues notifications in the gap", async () => {
	const h = started();
	const a = await h.running({ command: "echo between; sleep 0.12", background: true });
	const b = await h.running({ command: "echo alive; sleep 30", background: true });
	await h.shutdown("reload");
	await until(() => expect(read(a.log_path)).toContain("exited with code 0"));
	const next = host({}, "builtin:bash", h.id);
	next.start("reload");
	await until(() => expect(next.messages()[0]).toContain("between"));
	expect(h.messages()).toEqual([]);
	expect(await next.list()).toMatchObject([{ id: b.task_id, status: "running" }, { id: a.task_id, status: "exited" }]);
	await next.kill(b.task_id);
});

test("running jobs coexist with exactly ten recent completions", async () => {
	const h = started();
	const job = await h.running({ command: "echo idle; sleep 30", background: true });
	for (let i = 0; i < 12; i++) {
		await h.bash({ command: `echo ${i}`, wait_ms: 0 });
		await until(() => expect(h.messages()).toHaveLength(i + 1));
	}
	const rows = await h.list();
	expect(rows).toHaveLength(11);
	expect(rows[0].id).toBe(job.task_id);
	expect(rows.at(-1)?.command).toBe("echo 2");
});

test("foreground streams before promotion and keeps the full prefix in the same log", async () => {
	const h = started();
	const update = vi.fn();
	const result = await h.call("bash", {
		command: "printf START; head -c 100000 /dev/zero | tr '\\000' X; echo EARLY; sleep 0.6; echo FINISH",
		wait_ms: 300,
	}, undefined, update);
	expect(update).toHaveBeenCalled();
	const r = result.structuredContent as { log_path: string; full_output_path: string };
	expect(result.structuredContent).toMatchObject({ status: "running", truncated: true, full_output_path: r.log_path });
	await until(() => expect(h.messages()).toHaveLength(1));
	expect(read(r.log_path)).toBe("START" + "X".repeat(100000) + "EARLY\nFINISH\n\n\n[exited with code 0]\n");
	expect(h.messages()[0]).toContain("FINISH");
});

test("large output: one private full log, bounded structured head and tail, no trailer in output", async () => {
	const h = started();
	const r = await h.bash({ command: "printf HEAD; head -c 1200000 /dev/zero | tr '\\000' X; printf END" });
	expect(r.output.startsWith("HEAD")).toBe(true);
	expect(r.output.endsWith("END")).toBe(true);
	expect(r.truncated).toBe(true);
	expect(read(r.full_output_path!)).toBe("HEAD" + "X".repeat(1200000) + "END\n\n[exited with code 0]\n");
	const mid = await h.bash({ command: "head -c 70000 /dev/zero | tr '\\000' Y" });
	expect(mid.output).toBe("Y".repeat(70000));
	expect(mid.truncated).toBe(false);
});

test("pi-minimal-tools: grouped summary, collapsed preview and full expanded row", async () => {
	const h = started();
	initTheme("dark", false);
	const mod = await import(join(minimal, "index.ts"));
	let renderer!: ToolRendererResolver;
	const onStart: Function[] = [];
	mod.default({
		on(event: string, fn: Function) { if (event === "session_start") onStart.push(fn); },
		registerToolRenderer(fn: ToolRendererResolver) { renderer = fn; },
	});
	const bash = h.tools.get("bash")!;
	expect(bash.renderCall).toBeTypeOf("function");
	expect(bash.renderResult).toBeTypeOf("function");
	const args = { command: "printf 'a\\nb\\nc\\nd\\n'" };
	const row = new ToolExecutionComponent("bash", "test", args, undefined, renderer("bash", () => bash), { requestRender() {} } as unknown as TUI, h.cwd);
	row.setArgsComplete();
	row.markExecutionStarted();
	const result = await h.call("bash", args);
	row.updateResult({ ...result, isError: false }, false);
	const draw = () => stripVTControlCharacters(row.render(120).join("\n"));
	expect(draw()).toContain("+1 lines");
	row.setExpanded(true);
	expect(draw()).toMatch(/\n\s*d\s*\n/);
	expect(draw()).not.toContain("drawing the");
	row.setExpanded(false);
	const entries = [
		{ role: "assistant", content: ["first", "test"].map(id => ({ type: "toolCall", id, name: "bash", arguments: args })) },
		{ role: "toolResult", toolCallId: "first", ...await h.call("bash", { command: "exit 5" }) },
		{ role: "toolResult", toolCallId: "test", ...result },
		{ role: "assistant", content: [{ type: "text", text: "done" }] },
	].map(message => ({ type: "message", message }));
	for (const start of onStart) start({}, {
		mode: "tui", ui: { getToolsExpanded: () => false, onTerminalInput() {}, notify: h.notify },
		sessionManager: { getLeafId: () => "end", getBranch: () => entries },
	});
	expect(draw()).toContain("Ran 2 commands (1 failed)");
	expect(draw()).not.toContain("printf");
}, 15_000);

test("headless wait budget stops and reports an unfinished finite job before shutdown", async () => {
	const h = started({ bashHandoff: { exitWaitMins: 0.003 } });
	Object.assign(h.ctx, { mode: "print", hasUI: false });
	const r = await h.running({ command: "echo $$; exec sleep 30", background: true });
	const start = performance.now();
	await h.event("agent_before_settle", { outcome: "completed" });
	expect(performance.now() - start).toBeGreaterThan(150);
	expect((await h.list())[0].status).toBe("killed");
	const pid = Number(read(r.log_path).split("\n")[0]);
	expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
	expect(h.messages()).toEqual([expect.stringContaining("exitWaitMins")]);
	expect(h.messages()[0]).toContain(r.task_id);
});
