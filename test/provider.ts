// Deterministic model boundary. Pi itself builds the prompt, runs the tools,
// validates arguments and delivers new messages, including during settle.
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { createAssistantMessageEventStream, getCurrentTools, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function fixture(pi: ExtensionAPI) {
	let turn = 0;
	if (process.env.TEST_SETTLE) pi.on("agent_before_settle", () => { appendFileSync("settling", "1"); });
	if (process.env.TEST_RELEASE === "during") pi.on("session_shutdown", async event => {
		if (event.reason !== "reload") return;
		appendFileSync("released", "");
		const logs = readdirSync(".").filter(f => f.endsWith(".log"));
		for (let i = 0; i < 80; i++) {
			if (logs.some(f => readFileSync(f, "utf8").includes("[exited with code 0]"))) return;
			await delay(25);
		}
		throw new Error("Job did not finish during reload");
	});
	pi.registerCommand("test-reload", {
		description: "Exercise the same session reload as /reload",
		async handler(_, ctx) { await ctx.reload(); },
	});
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	pi.registerProvider("fixture", {
		baseUrl: "https://fixture.invalid", api: "fixture", apiKey: "local-only",
		models: [{ id: "local", name: "Local", contextWindow: 100000, maxTokens: 4096, input: ["text"], reasoning: false, cost }],
		streamSimple(model, ctx) {
			const stream = createAssistantMessageEventStream();
			const tools = getCurrentTools(ctx.messages).map(t => t.name);
			appendFileSync("requests.jsonl", JSON.stringify({ tools, messages: ctx.messages }) + "\n");
			const code = process.env.TEST_SCRIPT!;
			const content: AssistantMessage["content"] = turn++ === 0
				? [tools.includes("bash")
					? { type: "toolCall", id: "call_1", name: "bash", arguments: { command: code } }
					: { type: "toolCall", id: "call_1", name: "codemode", arguments: { code } }]
				: [{ type: "text", text: `reply-${turn}` }];
			const message: AssistantMessage = {
				role: "assistant", provider: model.provider, model: model.id, api: model.api, content,
				stopReason: turn === 1 ? "toolUse" : "stop", timestamp: Date.now(),
				usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
			};
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", message, reason: turn === 1 ? "toolUse" : "stop" });
			stream.end();
			return stream;
		},
	});
}
