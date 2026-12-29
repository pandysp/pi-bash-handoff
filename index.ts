import { homedir } from "node:os";
import { resolve } from "node:path";
import { createBashToolDefinition, getShellConfig, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey, type KeyId } from "@earendil-works/pi-tui";
import { Jobs } from "./jobs";
import { bashInput, bashOutput, control, listing, settings, type Row } from "./schema";

function show(rows: Row[]) {
	return rows.map(j => `${j.id} ${j.status}${j.exit_code === undefined ? "" : " " + j.exit_code} · ${j.elapsed_s}s · ${j.name ?? j.command.replace(/\s+/g, " ").slice(0, 100)}\n${j.log_path}`).join("\n") || "No background jobs.";
}

function register(pi: ExtensionAPI, jobs: Jobs, config: ReturnType<typeof settings>, cwd: string) {
	const stock = createBashToolDefinition(cwd);
	pi.registerTool({
		...stock,
		parameters: bashInput, outputSchema: bashOutput,
		description: `Run a shell command. After ${config.waitMs}ms by default, return a running job without restarting it. Combined stdout/stderr; read log_path for details. Use background:true, not & or nohup: shell exit also stops descendants.`,
		promptGuidelines: [...(stock.promptGuidelines ?? []),
			"Use bash background:true for long work, is_daemon:true for servers. On status running, continue other work or end your turn. Pi sends the result; don't sleep, poll or rerun."],
		async execute(id, input, signal, update, ctx) {
			const { shellPath, shellCommandPrefix } = pi.getSettings();
			const shell = getShellConfig(shellPath?.replace(/^~(?=\/)/, homedir()));
			// Let Pi apply its prefix, PATH and session metadata, but never feed its
			// second output accumulator: our log already handles large outputs.
			let result: Awaited<ReturnType<Jobs["run"]>> | undefined;
			const adapter = createBashToolDefinition(ctx.cwd, {
				commandPrefix: shellCommandPrefix,
				operations: {
					async exec(command, cwd, { env }) {
						if (!env) throw new Error("Missing Pi bash environment");
						result = await jobs.run(input, config, shell, {
							command, cwd: resolve(cwd, input.cwd ?? "."), env,
						}, signal, update);
						return { exitCode: 0 };
					},
				},
			});
			await adapter.execute(id, input, signal, undefined, ctx);
			if (!result) throw new Error("Pi did not invoke the bash backend");
			return result;
		},
	});
	pi.registerTool({
		name: "bg", label: "Background", parameters: control, outputSchema: listing,
		description: "List running and last 10 completed background jobs, or kill one by id. Use read/grep on log_path.",
		promptSnippet: "List or stop background bash jobs",
		async execute(_, { action, id }) {
			const rows = action === "list" ? jobs.list() : [await jobs.kill(id)];
			return { content: [{ type: "text", text: show(rows) }], details: undefined, structuredContent: { jobs: rows } };
		},
	});
}

// Runtime objects stay alive; the old extension API becomes invalid on reload.
const handover = Symbol.for("pi-bash-handoff.handover.v1");
type Transfer = { jobs: Jobs; timer: NodeJS.Timeout };
const transfers = ((globalThis as typeof globalThis & { [handover]?: Map<string, Transfer> })[handover] ??= new Map<string, Transfer>());

export default function bashHandoff(pi: ExtensionAPI) {
	let jobs: Jobs | undefined;
	let removeKey: (() => void) | undefined;
	// Unlike TERM and HUP, Ctrl+C has no Pi print-mode disposal handler.
	const interrupt = async () => {
		try { await jobs?.shutdown(); }
		catch (error) { console.error("bash-handoff: interrupt cleanup failed", error); }
		process.exit(130);
	};
	let config: ReturnType<typeof settings>;

	pi.on("session_start", (event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		const previous = event.reason === "reload" ? transfers.get(id) : undefined;
		const bash = pi.getAllTools().find(t => t.name === "bash");
		if (process.platform === "win32" || bash?.sourceInfo.path !== "builtin:bash" || !pi.getActiveTools().includes("bash")) return;
		config = settings((pi.getSettings() as { bashHandoff?: Partial<typeof config> }).bashHandoff);
		if (previous) {
			clearTimeout(previous.timer);
			transfers.delete(id);
		}
		// Snapshot through the v1 handover API. Even the last job may have
		// finished during reload; carry its report, not a stale runtime.
		const old = previous?.jobs;
		const pending: string[] = [];
		let live = false;
		old?.attach(text => pending.push(text), (count, foreground) => { live = count > 0 || foreground; });
		const current = old && live ? old : new Jobs(old?.list());
		jobs = current;
		if (old) process.off("exit", old.force);
		process.once("exit", current.force);
		if (ctx.mode === "print" || ctx.mode === "json") process.once("SIGINT", interrupt);
		register(pi, current, config, ctx.cwd);
		const key = config.promoteKey;
		let canPromote = false;
		if (ctx.mode === "tui" && key !== "off") {
			removeKey = ctx.ui.onTerminalInput(data => {
				if (!canPromote || !matchesKey(data, key as KeyId)) return;
				current.promote();
				return { consume: true };
			});
		}
		const send = (text: string) => pi.sendMessage({ customType: "bash-handoff", content: text, display: false },
			{ triggerTurn: true, deliverAs: "steer" });
		current.attach(send, (count, foreground) => {
			canPromote = foreground && key !== "off";
			if (ctx.hasUI) ctx.ui.setStatus("bash-handoff", count || canPromote
				? `bg: ${count} running${canPromote ? " · " + key + " to background" : ""}` : undefined);
		});
		for (const text of pending) send(text);
	});

	pi.on("turn_start", () => jobs?.beginTurn());
	pi.on("turn_end", () => jobs?.endTurn());
	pi.on("agent_before_settle", async (event, ctx) => {
		if ((ctx.mode === "print" || ctx.mode === "json") && event.outcome === "completed" && !ctx.hasPendingMessages())
			await jobs?.settle(config.exitWaitMins, ctx.signal);
	});
	pi.registerCommand("bg", {
		description: "List jobs or /bg kill <id>",
		async handler(args, ctx) {
			if (!jobs) return ctx.ui.notify("Async bash needs Pi's built-in bash.", "warning");
			const [action, id, extra] = args.trim().split(/\s+/);
			if (!action || (action === "list" && !id)) return ctx.ui.notify(show(jobs.list()), "info");
			if (action !== "kill" || !id || extra) return ctx.ui.notify("Usage: /bg kill <id>", "warning");
			ctx.ui.notify(show([await jobs.kill(id)]), "info");
		},
	});
	pi.on("session_shutdown", async (event, ctx) => {
		removeKey?.();
		process.off("SIGINT", interrupt);
		const current = jobs;
		if (!current) return;
		jobs = undefined;
		current.send = current.status = undefined;
		if (event.reason === "reload") {
			current.endTurn();
			const id = ctx.sessionManager.getSessionId();
			const timer = setTimeout(async () => {
				transfers.delete(id);
				await current.shutdown();
				process.off("exit", current.force);
			}, 60_000).unref();
			transfers.set(id, { jobs: current, timer });
			return;
		}
		await current.shutdown();
		process.off("exit", current.force);
	});
}
