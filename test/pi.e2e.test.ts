import { createInterface } from "node:readline";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test, vi } from "vitest";

const root = process.cwd();
const minimal = process.env.PI_MINIMAL_TOOLS ?? resolve(root, "../pi-minimal-tools");
const bin = process.env.PI_TEST_BIN ?? "pi";
function fixture(mode: string, code: string, exitWaitMins = 30) {
	const cwd = mkdtempSync(join(tmpdir(), "async-pi-"));
	const cleanup = () => rmSync(cwd, { force: true, recursive: true });
	writeFileSync(join(cwd, "settings.json"), JSON.stringify({
		...(mode === "abort" ? { defaultTools: ["bash"] } : { defaultTools: ["+codemode"], codemode: { mode: "only" } }),
		shellCommandPrefix: "export PREFIX=ok", bashHandoff: { waitMs: mode === "abort" ? 10000 : 300, exitWaitMins },
	}));
	const path = mode === "print" ? join(cwd, "package") : root;
	const extensions = mode === "rpc" ? [path, minimal] : [minimal, path];
	const provider = join(root, "test/provider.ts");
	// Signal probes precede our blocking settle hook. Reload probes follow detach.
	if (mode === "rpc") extensions.push(provider);
	else extensions.unshift(provider);
	const args = ["--no-session", "-na", "-nc", "-ns", ...extensions.flatMap(e => ["-e", e]), "--model", "fixture/local"];
	const env = { ...process.env, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: "1", TMPDIR: cwd, TEST_SCRIPT: code };
	return { cwd, args, cleanup, options: { cwd, env, timeout: 20000 } };
}

function rpc(mode: "rpc" | "abort", script: string, release = "") {
	const { args, cwd, options, cleanup } = fixture(mode, script);
	const pi = spawn(bin, [...args, "--mode", "rpc"], { ...options, env: { ...options.env, TEST_RELEASE: release } });
	const closed = new Promise<number | null>(resolve => pi.on("close", resolve));
	let stderr = "";
	pi.stderr.on("data", data => stderr += data);
	return {
		cwd, events: createInterface({ input: pi.stdout }),
		send: (type: string, message?: string) => pi.stdin.write(JSON.stringify({ type, message }) + "\n"),
		async close() {
			pi.stdin.end();
			const code = await closed;
			cleanup();
			expect(code, stderr).toBe(0);
			expect(stderr).toBe("");
		},
	};
}

const script = `
	const sync = await tools.bash({command: 'echo "$PREFIX"; exit 7'});
	const [daemon, first, second] = await Promise.all([
		tools.bash({command:"echo $$ > daemon.pid; exec sleep 60", is_daemon:true, background:true}),
		tools.bash({command:"echo EARLY; sleep 0.9; echo LATE"}),
		tools.bash({command:"sleep 1.2; echo SECOND; exit 42", background:true}),
	]);
	const stop = await tools.bash({command:"echo stop; exec sleep 60", wait_ms:0});
	const killed = await tools.bg({action:"kill", id:stop.task_id});
	const list = await tools.bg({action:"list"});
	return {sync, daemon, first, second, killed, list};
`;

for (const mode of ["json", "print"]) {
	test.concurrent(`real Pi ${mode}: codemode only + pi-minimal-tools, finite batch wakes once, daemon reaped`, async () => {
		const { args, cwd, options, cleanup } = fixture(mode, script);
		const read = (file: string) => readFileSync(join(cwd, file), "utf8");
		try {
			if (mode === "print") {
				const pack = await promisify(execFile)("npm", ["pack", "--silent", "--pack-destination", cwd]);
				await promisify(execFile)("tar", ["-xzf", pack.stdout.trim()], { cwd });
				expect(existsSync(join(cwd, "package/node_modules"))).toBe(false);
			}
			const flags = mode === "json" ? ["--mode", "json"] : ["-p"];
			const run = promisify(execFile)(bin, [...args, ...flags, "exercise bash"], { ...options, maxBuffer: 4_000_000 });
			run.child.stdin!.end();
			const { stdout, stderr } = await run;
			expect(stderr).toBe("");
			const requests = read("requests.jsonl").trim().split("\n").map(line => JSON.parse(line));
			expect(requests[0].tools).toEqual(["codemode"]);
			const response = requests[1].messages.find((m: { role: string }) => m.role === "toolResult");
			expect(response.isError, JSON.stringify(response)).toBeFalsy();
			const { sync, first, second, daemon, killed, list } = JSON.parse(response.content.at(-1).text);
			expect(sync).toMatchObject({ status: "exited", exit_code: 7, output: "ok\n" });
			expect(first).toMatchObject({ status: "running", output: "EARLY\n" });
			expect(second.status).toBe("running");
			expect(killed.jobs[0].status).toBe("killed");
			expect(list.jobs).toContainEqual(expect.objectContaining({ id: daemon.task_id, is_daemon: true, status: "running" }));
			expect(requests).toHaveLength(3);
			expect(requests[2].messages.slice(0, requests[1].messages.length)).toEqual(requests[1].messages);
			const last = JSON.stringify(requests[2].messages.at(-1));
			expect(last).toContain("<bash-notification>");
			expect(last).toContain("</bash-notification>");
			expect(last).toContain("LATE");
			expect(last).toContain("SECOND");
			expect(last).toContain("exited with code 42");
			expect(last).not.toContain(killed.jobs[0].id);
			expect(stdout).toContain("reply-3");
			expect(readFileSync(first.log_path, "utf8")).toBe("EARLY\nLATE\n\n\n[exited with code 0]\n");
			expect(() => process.kill(Number(read("daemon.pid")), 0)).toThrow(/ESRCH/);
			console.log(`Pi ${mode}: codemode only, sync=${sync.exit_code}, ${requests.length} requests, one wake (0 + 42), daemon gone`);
		} finally {
			cleanup();
		}
	}, 23_000);
}

test.concurrent.each(["during", "after"])("real RPC: completion %s reload wakes idle Pi; same daemon is reaped", async when => {
	const code = `
		const job = (await tools.bg({action:"list"})).jobs.find(j => j.is_daemon);
		if (job) return (await tools.bg({action:"kill", id:job.id})).jobs[0];
		await tools.bash({command:"until test -e released; do sleep 0.05; done; echo AFTER_RELOAD", background:true, timeout:15});
		return await tools.bash({command:"echo $$; exec sleep 60", is_daemon:true, wait_ms:300});
	`;
	const { cwd, events, send, close } = rpc("rpc", code, when);
	const results = [];
	const wakes = [];
	try {
		send("prompt", "start");
		for await (const line of events) {
			const e = JSON.parse(line);
			if (e.type === "response") {
				expect(e.success, line).toBe(true);
				if (when === "after" && e.data?.disposition === "handled") writeFileSync(join(cwd, "released"), "");
			}
			if (e.type === "message_end" && e.message.customType === "bash-handoff") {
				expect(e.message.display).toBe(false);
				wakes.push(e.message.content);
			}
			if (e.type === "tool_execution_end" && e.toolName === "codemode") {
				expect(e.isError, line).toBeFalsy();
				results.push(JSON.parse(e.result.content.at(-1).text));
			}
			if (e.type === "agent_settled") {
				if (results.length === 2) break;
				expect(results).toHaveLength(1);
				send("prompt", "/test-reload");
			}
		}
		expect(wakes).toEqual([expect.stringContaining("AFTER_RELOAD")]);
		const [start, stop] = results;
		expect(start.status).toBe("running");
		expect(stop).toMatchObject({ status: "killed", id: start.task_id, log_path: start.log_path });
		expect(() => process.kill(Number(start.output), 0)).toThrow(/ESRCH/);
	} finally {
		await close();
	}
}, 23_000);

for (const [signal, status] of [["SIGTERM", 143], ["SIGHUP", 129], ["SIGINT", 130]] as const) {
	test.concurrent(`one ${signal} interrupts real pi -p during unlimited settle and reaps the group`, async () => {
		const script = `return await tools.bash({command:"trap '' TERM; sleep 6 & echo $$ $! > pids; wait",background:true})`;
		const { args, cwd, options, cleanup } = fixture("signal", script, 0);
		const child = spawn(bin, [...args, "-p", "start"], {
			...options, env: { ...options.env, TEST_SETTLE: "1" }, stdio: "ignore",
		});
		const closed = new Promise<[number | null, NodeJS.Signals | null]>(resolve =>
			child.on("close", (code, sig) => resolve([code, sig])));
		try {
			await vi.waitFor(() => {
				expect(existsSync(join(cwd, "settling")) && existsSync(join(cwd, "pids"))).toBe(true);
			}, { timeout: 9000 });
			await delay(80);
			const ids = readFileSync(join(cwd, "pids"), "utf8").trim().split(" ").map(Number);
			const start = performance.now();
			expect(child.kill(signal)).toBe(true);
			const [code, sig] = await closed;
			const elapsed = Math.round(performance.now() - start);
			expect(ids).toHaveLength(2);
			for (const pid of ids) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
			console.log(`${signal} while settling: ${elapsed}ms, exit ${code ?? sig}, both PIDs gone`);
			expect(elapsed).toBeLessThan(2000);
			expect([code, sig]).toEqual([status, null]);
		} finally {
			if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
			await closed;
			cleanup();
		}
	}, 20000);
}

async function runPrint(script: string, exitWaitMins?: number) {
	const { args, cwd, options, cleanup } = fixture("headless", script, exitWaitMins);
	try {
		const run = promisify(execFile)(bin, [...args, "-p", "start"], options);
		run.child.stdin!.end();
		const { stderr, stdout } = await run;
		const requests = readFileSync(join(cwd, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
		const events = requests.slice(2).map(r => JSON.stringify(r.messages.at(-1)));
		const path = join(cwd, "pid");
		const pid = existsSync(path) ? Number(readFileSync(path, "utf8")) : undefined;
		return { stderr, stdout, events, pid };
	} finally {
		cleanup();
	}
}

test.concurrent("print wait expiry reports the stopped job and flushes its finished sibling", async () => {
	const code = `
		await tools.bash({background:true,command:"echo RESULT_A"});
		return await tools.bash({background:true,command:"echo $$ > pid; exec sleep 15"});
	`;
	const { stderr, stdout, events, pid } = await runPrint(code, 0.006);
	expect(pid).toBeGreaterThan(1);
	expect(() => process.kill(pid!, 0)).toThrow(/ESRCH/);
	expect(stderr).toContain("exitWaitMins");
	expect(stdout).toContain("reply-3");
	expect(events).toHaveLength(1);
	expect(events[0]).toContain("exited with code 0");
	expect(events[0]).toContain("RESULT_A");
	expect(events[0]).toContain("exitWaitMins");
}, 15000);

test.concurrent("real RPC abort retains partial output of a foreground bash call", async () => {
	const { cwd, events, send, close } = rpc("abort", "echo $$ > pid; echo IMPORTANT; exec sleep 15");
	try {
		send("prompt", "start");
		let partial, result;
		for await (const line of events) {
			const e = JSON.parse(line);
			if (e.type === "response") expect(e.success, line).toBe(true);
			if (e.type === "tool_execution_update" && line.includes("IMPORTANT")) {
				partial = true;
				send("abort");
			}
			if (e.type === "tool_execution_end") result = e;
			if (e.type === "agent_settled") break;
		}
		expect(partial).toBe(true);
		expect(result).toMatchObject({ toolName: "bash", isError: true });
		expect(result.result.content[0].text).toMatch(/IMPORTANT[\s\S]*Command aborted/);
		expect(() => process.kill(Number(readFileSync(join(cwd, "pid"), "utf8")), 0)).toThrow(/ESRCH/);
	} finally {
		await close();
	}
}, 23000);

test.concurrent("real Pi groups distinct wake_on hits across headless waits", async () => {
	const command = `'${process.execPath}' -e '
		setTimeout(() => console.log("ready"), 300);
		setTimeout(() => console.log("ERROR crashed\\nERROR second"), 500);
		setTimeout(() => console.log("done"), 1800);
	'`;
	const script = `return await tools.bash({command:${JSON.stringify(command)}, background:true, wake_on:"ready|ERROR"});`;
	const { stderr, stdout, events } = await runPrint(script);
	expect(stderr).toBe("");
	expect(events).toHaveLength(3);
	expect(events[0]).toContain("wake_on matched");
	expect(events[0]).toContain("ready");
	expect(events[1]).toContain("ERROR crashed\\nERROR second");
	expect(events[2]).toContain("exited with code 0");
	expect(stdout).toContain("reply-5");
}, 15000);
