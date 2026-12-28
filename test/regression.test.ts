import { readFileSync } from "node:fs";
import { normalizeContext } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { expect, test, vi } from "vitest";
import { host } from "./host";

function start() {
	const h = host();
	h.start();
	return h;
}

test("natural exit gives process substitutions time to drain stdout and filtered stderr", async () => {
	const h = start();
	const r = await h.bash({ command: "(echo err1 >&2; echo out1) 2> >(sed 's/^/E: /')" });
	expect(r.output.trim().split("\n").sort()).toEqual(["E: err1", "out1"]);
	expect(r.truncated).toBe(false);
	expect((await h.bash({ command: `echo hello > >(awk '{print "got " $0}')` })).output).toContain("got hello");
});

test("an active inherited pipe cannot defeat the 500 ms cap or silently lose output", async () => {
	const h = start();
	const ready = `${h.cwd}/noisy.ready`;
	const command = `rm -f '${ready}'; { while [ ! -f '${ready}' ]; do sleep 0.01; done; } > >('${process.execPath}' -e 'require("node:fs").writeFileSync(process.argv[1],""); console.log(process.pid); setInterval(() => console.log("tick"), 5)' '${ready}')`;
	const noisy = await h.bash({ command, wait_ms: 2000 });
	expect(noisy).toMatchObject({ status: "exited", truncated: true, full_output_error: expect.stringContaining("500ms") });
	expect(noisy.output).toContain("tick");
	expect(noisy.wall_time_seconds).toBeGreaterThanOrEqual(0.49);
	expect(noisy.wall_time_seconds).toBeLessThan(1.5);
	const timed = await h.bash({ command: `echo start > >(sh -c 'echo $$; while :; do echo tick; sleep 0.01; done')`, timeout: 0.1 });
	expect(timed.exit_code).toBe(124);
	expect(timed.wall_time_seconds).toBeLessThan(0.45);
	for (const r of [noisy, timed]) expect(() => process.kill(Number(r.output.split("\n")[0]), 0)).toThrow(/ESRCH/);
	console.log(`active inherited pipe: ${noisy.wall_time_seconds}s, with 100ms timeout: ${timed.wall_time_seconds}s`);
});

test("post-exit filter output 65 ms apart re-arms the 100 ms idle timer", async () => {
	const h = start();
	const ready = `${h.cwd}/rearm.ready`;
	const command = `rm -f '${ready}'; { while [ ! -f '${ready}' ]; do sleep 0.01; done; } > >('${process.execPath}' -e '
		require("node:fs").writeFileSync(process.argv[1],"");
		let i = 0;
		const write = () => { console.log(Math.round(performance.now())); if (++i < 5) setTimeout(write, 65); };
		write();
	' '${ready}')`;
	const r = await h.bash({ command });
	const arrivals = r.output.trim().split("\n").map(Number);
	expect(arrivals).toHaveLength(5);
	const gaps = arrivals.slice(1).map((t, i) => t - arrivals[i]);
	expect(Math.min(...gaps)).toBeGreaterThan(50);
	expect(r.truncated).toBe(false);
	expect(r.wall_time_seconds).toBeGreaterThan(0.25);
	console.log(`finite active filter: ${r.wall_time_seconds}s; all 5 lines, gaps [${gaps}]ms`);
});

test("idle post-exit filter cutoff is visible to both the tool caller and the agent", async () => {
	const h = start();
	const command = "echo start > >(echo first; sleep 2; echo late)";
	const r = await h.call("bash", { command });
	expect(r.structuredContent).toMatchObject({ truncated: true, full_output_error: expect.stringContaining("100ms") });
	expect(r.content[0]).toMatchObject({ text: expect.stringContaining("output may be incomplete") });
	await h.running({ command, background: true });
	await vi.waitFor(() => expect(h.messages()[0]).toContain("output may be incomplete"));
});

test.each([true, false])("Esc returns partial output and an accurate log reference (removed: %s)", async removed => {
	const h = start();
	const abort = new AbortController();
	const update = vi.fn();
	const command = (removed ? "rm -f ./pi-bash-handoff-*.log; " : "") + "seq 1 20000; echo IMPORTANT; sleep 15";
	const run = h.call("bash", { command }, abort.signal, update);
	await vi.waitFor(() => expect(JSON.stringify(update.mock.calls.at(-1))).toContain("IMPORTANT"));
	abort.abort();
	const error = await run.then(() => "", e => String(e.message));
	expect(error).toContain("IMPORTANT");
	expect(error).toContain("Command aborted");
	const path = error.match(/Full output: (.*\.log)/)?.[1];
	if (removed) {
		expect(path).toBeUndefined();
		expect(error).toContain("ENOENT");
	} else {
		expect(path).toBeTruthy();
		expect(readFileSync(path!, "utf8")).toContain("1\n2\n3\n");
	}
	expect(h.messages()).toEqual([]);
});

test("parallel foreground commands can be identical", async () => {
	const h = start();
	const input = { command: "sleep 0.05; echo hi" };
	const calls = await Promise.all([h.bash(input), h.bash(input)]);
	expect(calls.map(r => r.output)).toEqual(["hi\n", "hi\n"]);
});

test("regex timeout disables the watcher once without killing the job", async () => {
	const h = start();
	const job = await h.running({
		command: "printf '%0200d!\\n' 0; sleep 0.2; printf '%0200d!\\n' 0; echo STILL_HERE; exec sleep 15",
		background: true, wake_on: "^(0+)+$",
	});
	await vi.waitFor(() => expect(h.messages()[0]).toContain("wake_on disabled"));
	await vi.waitFor(() => expect(readFileSync(job.log_path, "utf8")).toContain("STILL_HERE"));
	expect((await h.list())[0].status).toBe("running");
	await h.kill(job.task_id);
	expect(h.messages()).toHaveLength(1);
});

test("renderer totals cover the entire log, including a final unterminated UTF-8 line", async () => {
	const h = start();
	const r = await h.call("bash", { command: "seq 1 100000; printf 'ä'" });
	expect(r.details).toMatchObject({ truncation: { totalLines: 100001, totalBytes: 588897, outputLines: 2000 } });
});

test("trailing live update includes a short burst before a pause", async () => {
	const h = start();
	const update = vi.fn();
	const command = `'${process.execPath}' -e '
		console.log("one");
		setTimeout(() => console.log("two"), 20);
		setTimeout(() => console.log("three"), 40);
		setTimeout(() => {}, 600);
	'`;
	const pending = h.call("bash", { command }, undefined, update);
	await vi.waitFor(() => expect(update.mock.calls.at(-1)?.[0].content[0].text).toBe("one\ntwo\nthree\n"));
	await pending;
});

test("a command removing its private scratch log doesn't turn success into ENOENT", async () => {
	const h = start();
	const r = await h.bash({ command: 'rm -f ./pi-bash-handoff-*.log; echo fine' });
	expect(r).toMatchObject({ output: "fine\n", exit_code: 0 });
});

test("a sleep that would promote is rejected before the foreground wait", async () => {
	const h = start();
	const before = performance.now();
	await expect(h.bash({ command: "sleep 10", wait_ms: 900 })).rejects.toThrow(/exceeds wait_ms=900/);
	await expect(h.bash({ command: "sleep 15" })).rejects.toThrow(/exceeds wait_ms=10000/);
	expect(performance.now() - before).toBeLessThan(450);
	expect((await h.bash({ command: "sleep 0.02" })).exit_code).toBe(0);
	expect((await h.bash({ command: "sleep 10", wait_ms: 500, timeout: 0.1 })).exit_code).toBe(124);
});

test("bash guidance warns about shell backgrounding and matches actual nohup cleanup", async () => {
	const h = start();
	const bash = h.tools.get("bash")!;
	const r = await h.bash({ command: "nohup sleep 5 >/dev/null 2>&1 & echo $!" });
	expect(() => process.kill(Number(r.output), 0)).toThrow(/ESRCH/);
	expect([bash.description, ...bash.promptGuidelines ?? []].join(" ")).toMatch(/nohup/);
});

test("Anthropic adapter keeps bash strict; timer constraints still apply at execution", async () => {
	const h = start();
	const ctx = normalizeContext({ messages: [], tools: [h.tools.get("bash")!] });
	let payload;
	// Stop at the actual provider payload; no client or network access.
	await stream({
		id: "fixture", provider: "anthropic", api: "anthropic-messages", name: "fixture", baseUrl: "https://fixture.invalid",
		maxTokens: 1000, contextWindow: 10000, input: ["text"], reasoning: false,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, compat: { supportsStrictTools: true },
	}, ctx, { client: {} as never, onPayload(p) { payload = p; throw new Error("captured"); } }).result();
	expect(payload).toMatchObject({ tools: [{ name: "bash", strict: true }] });
	for (const params of [{ timeout: 0 }, { notify_after_s: -1 }, { wait_ms: -2 }, { timeout: 3e6 }])
		await expect(h.bash({ command: "true", ...params })).rejects.toThrow(/Invalid/);
});

test("Esc includes even the first line of a short foreground command", async () => {
	const h = start();
	const abort = new AbortController();
	const update = vi.fn();
	const run = h.call("bash", { command: "echo IMPORTANT; sleep 15" }, abort.signal, update);
	await vi.waitFor(() => expect(update).toHaveBeenCalled());
	abort.abort();
	await expect(run).rejects.toThrow(/IMPORTANT[\s\S]*Command aborted/);
});

test("idle reload drops the old runtime, not the finished job history", async () => {
	const h = host();
	const before = process.listeners("exit");
	h.start();
	const owned = process.listeners("exit").filter(fn => !before.includes(fn));
	expect(owned).toHaveLength(1);
	const job = await h.running({ command: "echo COMPLETE", background: true });
	await vi.waitFor(() => expect(h.messages()).toHaveLength(1));
	await h.shutdown("reload");
	const next = host({}, "builtin:bash", h.id);
	next.start("reload");
	expect(process.listeners("exit")).not.toContain(owned[0]);
	expect((await next.list())[0]).toMatchObject({ id: job.task_id, status: "exited" });
	expect(next.messages()).toEqual([]);
});

test("headless signal handlers are scoped to the session and its wait", async () => {
	const h = host();
	Object.assign(h.ctx, { mode: "json", hasUI: false });
	const counts = () => (["SIGINT", "SIGTERM", "SIGHUP"] as const).map(s => process.listenerCount(s));
	const [interrupt, term, hup] = counts();
	h.start();
	expect(counts()).toEqual([interrupt + 1, term, hup]);
	const job = await h.running({ command: "echo wait; exec sleep 15", background: true });
	const wait = h.event("agent_before_settle", { outcome: "completed" });
	expect(counts()).toEqual([interrupt + 1, term + 1, hup + 1]);
	await h.kill(job.task_id);
	await wait;
	expect(counts()).toEqual([interrupt + 1, term, hup]);
	await h.shutdown();
	expect(counts()).toEqual([interrupt, term, hup]);
});

test("reload with no live jobs delivers an unsealed batch’s held report exactly once", async () => {
	const h = start();
	h.event("turn_start");
	const job = await h.running({ command: "echo HELD", background: true });
	await vi.waitFor(() => expect(h.list()).resolves.toMatchObject([{ status: "exited" }]));
	expect(h.messages()).toEqual([]);
	await h.shutdown("reload");
	const next = host({}, "builtin:bash", h.id);
	next.start("reload");
	expect(next.messages()).toEqual([expect.stringContaining(job.task_id)]);
	expect((await next.list())[0].id).toBe(job.task_id);
	expect(h.messages()).toEqual([]);
});

test("missing oversized log returns the tail and warns instead of advertising a nonexistent file", async () => {
	const h = start();
	const r = await h.call("bash", { command: "rm -f ./pi-bash-handoff-*.log; seq 1 20000; echo LAST; exit 7" });
	expect(r.structuredContent).toMatchObject({
		exit_code: 7, output: expect.stringContaining("LAST"), truncated: true, full_output_error: expect.stringContaining("ENOENT"),
	});
	expect(r.structuredContent).not.toHaveProperty("full_output_path");
	expect(r.details).not.toHaveProperty("fullOutputPath");
	expect(r.content[0]).toMatchObject({ text: expect.stringContaining("ENOENT") });
});

test("distinct wake_on matches in a burst survive reload and wake once more even during silence", async () => {
	const h = start();
	const job = await h.running({
		command: "echo ready; sleep 0.1; printf 'ready\\nERROR crashed\\nERROR crashed\\nERROR second\\n'; exec sleep 15",
		background: true, wake_on: "ready|ERROR",
	});
	await vi.waitFor(() => expect(h.messages()[0]).toContain("ready"));
	await vi.waitFor(() => expect(readFileSync(job.log_path, "utf8")).toContain("ERROR second"));
	await h.shutdown("reload");
	const next = host({}, "builtin:bash", h.id);
	next.start("reload");
	await vi.waitFor(() => expect(next.messages()[0]).toContain("ERROR crashed\nERROR second"), { timeout: 2000 });
	expect(next.messages()[0].match(/ERROR crashed/g)).toHaveLength(1);
	expect(next.messages()[0]).not.toContain("ready");
	expect(next.messages()).toHaveLength(1);
	expect(h.messages()).toHaveLength(1);
	await next.kill(job.task_id);
});

test("a short job folds unsent wake_on matches into completion even if they fell off the tail", async () => {
	const h = start();
	await h.running({
		command: "echo ready; sleep 0.1; echo ERROR; printf '%06000d' 1; echo END",
		background: true, wake_on: "ready|ERROR",
	});
	await vi.waitFor(() => expect(h.messages()[1]).toContain("exited with code 0"));
	expect(h.messages()[1]).toContain("ERROR");
	expect(h.messages()[1]).toContain("END");
	expect(h.messages()).toHaveLength(2);
});

test("kill cancels pending wake_on batches without a late turn", async () => {
	const h = start();
	const job = await h.running({
		command: "echo ready; sleep 0.1; echo ERROR; exec sleep 15", background: true, wake_on: "ready|ERROR",
	});
	await vi.waitFor(() => expect(readFileSync(job.log_path, "utf8")).toContain("ERROR"));
	await h.kill(job.task_id);
	await new Promise(resolve => setTimeout(resolve, 1100));
	expect(h.messages()).toEqual([expect.stringContaining("ready")]);
});
