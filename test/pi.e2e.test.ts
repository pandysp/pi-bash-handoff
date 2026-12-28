import { createInterface } from "node:readline";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const root = process.cwd();
const minimal = process.env.PI_MINIMAL_TOOLS ?? resolve(root, "../pi-minimal-tools");
const bin = process.env.PI_TEST_BIN ?? "pi";
function fixture(mode: string, code: string) {
	const cwd = mkdtempSync(join(tmpdir(), "async-pi-"));
	const cleanup = () => rmSync(cwd, { force: true, recursive: true });
	writeFileSync(join(cwd, "settings.json"), JSON.stringify({
		defaultTools: ["+codemode"], codemode: { mode: "only" }, shellCommandPrefix: "export PREFIX=ok",
		asyncBash: { waitMs: 300 },
	}));
	const path = mode === "print" ? join(cwd, "package") : root;
	const extensions = mode === "rpc" ? [path, minimal] : [minimal, path];
	const args = ["--no-session", "-na", "-nc", "-ns", ...extensions.flatMap(e => ["-e", e]),
		"-e", join(root, "test/provider.ts"), "--model", "fixture/local"];
	const env = { ...process.env, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: "1", TMPDIR: cwd, TEST_SCRIPT: code };
	return { cwd, args, cleanup, options: { cwd, env, timeout: 20000 } };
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
			expect(last).toContain("[SYSTEM NOTIFICATION - NOT USER INPUT]");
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

test.concurrent("real RPC: after reload a completion wakes idle Pi and the new runtime stops the same daemon", async () => {
	const code = `
		const job = (await tools.bg({action:"list"})).jobs.find(j => j.is_daemon);
		if (job) return (await tools.bg({action:"kill", id:job.id})).jobs[0];
		await tools.bash({command:"until test -e released; do sleep 0.05; done; echo AFTER_RELOAD", background:true, timeout:15});
		return await tools.bash({command:"echo $$; exec sleep 60", is_daemon:true, wait_ms:300});
	`;
	const { args, cwd, options, cleanup } = fixture("rpc", code);
	const pi = spawn(bin, [...args, "--mode", "rpc"], options);
	const closed = new Promise<number | null>(resolve => pi.on("close", resolve));
	let stderr = "";
	pi.stderr.on("data", data => stderr += data);
	const prompt = (message: string) => pi.stdin.write(JSON.stringify({ type: "prompt", message }) + "\n");
	const results = [];
	const wakes = [];
	try {
		prompt("start");
		for await (const line of createInterface({ input: pi.stdout })) {
			const e = JSON.parse(line);
			if (e.type === "response") {
				expect(e.success, line).toBe(true);
				if (e.data?.disposition === "handled") writeFileSync(join(cwd, "released"), "");
			}
			if (e.type === "message_end" && e.message.customType === "async-bash") wakes.push(e.message.content);
			if (e.type === "tool_execution_end" && e.toolName === "codemode") {
				expect(e.isError, line).toBeFalsy();
				results.push(JSON.parse(e.result.content.at(-1).text));
			}
			if (e.type === "agent_settled") {
				if (results.length === 2) break;
				expect(results).toHaveLength(1);
				prompt("/test-reload");
			}
		}
		pi.stdin.end();
		expect(await closed, stderr).toBe(0);
		expect(stderr).toBe("");
		expect(wakes).toEqual([expect.stringContaining("AFTER_RELOAD")]);
		const [start, stop] = results;
		expect(start.status).toBe("running");
		expect(stop).toMatchObject({ status: "killed", id: start.task_id, log_path: start.log_path });
		expect(() => process.kill(Number(start.output), 0)).toThrow(/ESRCH/);
	} finally {
		pi.stdin.end();
		await closed;
		cleanup();
	}
}, 23_000);
