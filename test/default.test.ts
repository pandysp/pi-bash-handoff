import { expect, test } from "vitest";
import { host } from "./host";

test("unconfigured bash yields after ten seconds, not at the hard deadline", async () => {
	const h = host();
	h.start();
	const r = await h.running({ command: "echo working; exec sleep 30", timeout: 20 });
	expect(r.output).toBe("working\n");
	expect(r.wall_time_seconds).toBeGreaterThanOrEqual(9.95);
	expect(r.wall_time_seconds).toBeLessThan(12);
	console.log(`default promotion: ${r.wall_time_seconds}s`);
	await h.kill(r.task_id);
	expect(h.messages()).toEqual([]);
}, 15_000);
