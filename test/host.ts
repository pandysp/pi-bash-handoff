import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, onTestFinished, vi } from "vitest";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import extension from "../index";
import type { Static } from "typebox";
import type { bashOutput, Input, Row } from "../schema";

export const minimal = process.env.PI_MINIMAL_TOOLS ?? resolve("../pi-minimal-tools");
afterEach(() => { vi.unstubAllEnvs(); });

// Only Pi's registration and delivery boundary is substituted. Execution goes
// through the exported extension, Pi's real shell adapter and real processes.
export function host(settings = {}, source = "builtin:bash", id = randomUUID(), active = true) {
	const cwd = mkdtempSync(join(tmpdir(), "async-host-"));
	vi.stubEnv("TMPDIR", cwd);
	vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
	const handlers = new Map<string, Function>();
	const tools = new Map<string, ToolDefinition>();
	const wake = vi.fn();
	const notify = vi.fn(), status = vi.fn();
	let key: Function | undefined;
	let bg: Function;
	const ctx = {
		mode: "tui", hasUI: true, cwd, hasPendingMessages: () => false,
		sessionManager: { getSessionId: () => id, getSessionFile: () => undefined },
		ui: {
			notify, setStatus: status,
			onTerminalInput(f: Function) { key = f; return () => { key = undefined; }; },
		},
	} as unknown as ExtensionToolContext;
	extension({
		getSettings: () => settings,
		registerTool: (t: ToolDefinition) => tools.set(t.name, t),
		registerCommand: (_: string, c: { handler: Function }) => bg = c.handler,
		getAllTools: () => [{ name: "bash", sourceInfo: { path: source } }],
		getActiveTools: () => active ? ["bash"] : [],
		sendMessage: wake,
		on: (name: string, handler: Function) => handlers.set(name, handler),
	} as unknown as ExtensionAPI);
	const event = (name: string, event = {}) => handlers.get(name)!(event, ctx);
	const call = async (tool: string, args: object, signal?: AbortSignal, update?: () => void) =>
		tools.get(tool)!.execute(randomUUID(), args, signal, update, ctx);
	const control = async (action: string, id?: string) =>
		((await call("bg", { action, id })).structuredContent as { jobs: Row[] }).jobs;
	const bash = async (input: Input, signal?: AbortSignal) =>
		(await call("bash", input, signal)).structuredContent as Static<typeof bashOutput>;
	const h = {
		cwd, id, tools, event, wake, notify, status, call, ctx,
		messages: () => wake.mock.calls.map(([m]) => m.content as string),
		key: (data: string) => key?.(data),
		command: (args: string) => bg(args, ctx),
		start: (reason = "startup") => event("session_start", { reason }),
		shutdown: (reason = "quit") => event("session_shutdown", { reason }),
		list: () => control("list"),
		kill: (id?: string) => control("kill", id),
		bash,
		async running(input: Input, signal?: AbortSignal) {
			const result = await bash(input, signal);
			const { task_id, log_path, status } = result;
			if (status !== "running" || !task_id || !log_path) throw new Error(JSON.stringify(result));
			return { ...result, task_id, log_path };
		},
	};
	onTestFinished(async () => {
		await h.shutdown();
		rmSync(cwd, { recursive: true, force: true });
	});
	return h;
}
