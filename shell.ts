import { promisify } from "node:util";
import { execFile, spawn } from "node:child_process";
import { createWriteStream, openSync, closeSync, unlinkSync } from "node:fs";
import { constants } from "node:os";
import { finished } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { BashSpawnContext, ShellConfig } from "@earendil-works/pi-coding-agent";

const environment = {
	PYTHONUNBUFFERED: "1", NO_COLOR: "1", TERM: "dumb", PAGER: "cat", GIT_PAGER: "cat", GH_PAGER: "cat",
};

// A protected member can make macOS reject a signal to the entire group.
async function signalGroup(pid: number, signal: NodeJS.Signals) {
	try {
		return process.kill(-pid, signal);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return false;
		if (code !== "EPERM" || process.platform !== "darwin") throw error;
	}
	const { stdout: rows } = await promisify(execFile)("/bin/ps", ["-axo", "pid=,pgid="]);
	let denied: unknown;
	for (const row of rows.trim().split("\n")) {
		const [member, group] = row.trim().split(/\s+/).map(Number);
		if (group !== pid) continue;
		try {
			process.kill(member, signal);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") denied = error;
		}
	}
	if (denied && signal === "SIGKILL") throw denied;
	return true;
}

const trailer = (code: number) => `\n\n[exited with code ${code}]\n`;

export function launch(shell: ShellConfig, ctx: BashSpawnContext, path: string, data: (chunk: Buffer) => void) {
	const fd = openSync(path, "ax", 0o600);
	const start = () => spawn(shell.shell, [...shell.args, ctx.command], {
		cwd: ctx.cwd, env: { ...ctx.env, ...environment }, detached: true, stdio: ["ignore", "pipe", "pipe"],
	});
	let child: ReturnType<typeof start>;
	try {
		child = start();
	} catch (error) {
		closeSync(fd);
		unlinkSync(path);
		throw error;
	}
	const log = createWriteStream(path, { fd });
	const pid = child.pid;
	let idle: NodeJS.Timeout | undefined, limit: NodeJS.Timeout | undefined;
	let warning: string | undefined;
	let stopping: Promise<void> | undefined;
	let failure: Error | undefined;
	const force = () => pid && signalGroup(pid, "SIGKILL");
	let override: number | undefined;
	const stop = (code?: number) => {
		if (stopping) return;
		override = code;
		stopping = (async () => {
			if (!pid || !await signalGroup(pid, "SIGTERM")) return;
			await delay(50);
			await force();
		})().catch(error => {
			failure ??= error;
			child.kill("SIGKILL");
		});
	};
	const fail = (error: Error) => {
		failure ??= error;
		stop();
	};
	const written = finished(log).catch(fail);
	for (const pipe of [child.stdout, child.stderr]) {
		pipe.on("error", fail).on("data", chunk => {
			if (failure) return;
			if (!stopping) idle?.refresh();
			try { data(chunk); } catch (error) { fail(error as Error); }
		}).pipe(log, { end: false });
	}
	child.once("error", fail);
	child.once("exit", () => {
		// Allow post-exit filters to drain, but don't wait on a quiet
		// inherited pipe or let a noisy descendant extend the wait forever.
		const cutoff = (ms: number, kind: string) => setTimeout(() => {
			warning = `Inherited pipe hit ${ms}ms ${kind} limit; output may be incomplete.`;
			child.stdout.destroy();
			child.stderr.destroy();
		}, ms);
		idle = cutoff(100, "idle");
		limit = cutoff(500, "drain");
	});
	const done = new Promise<number>((resolve) => {
		child.once("close", (code, signal) => {
			clearTimeout(idle);
			clearTimeout(limit);
			stop();
			resolve(code ?? (signal ? 128 + constants.signals[signal] : 1));
		});
	});
	return {
		stop, force,
		get warning() { return warning; },
		get active() { return !!pid && !idle && !stopping; },
		get stopping() { return !!stopping; },
		async finish() {
			const exit = await done;
			await stopping;
			const code = failure ? 1 : override ?? exit;
			log.end(trailer(code));
			await written;
			if (failure) throw failure;
			return code;
		},
	};
}
