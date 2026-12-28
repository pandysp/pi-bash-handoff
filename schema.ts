import { type Static, Type } from "typebox";

const choice = <const T extends string[]>(...values: T) => Type.Unsafe<T[number]>({ type: "string", enum: values });
const maxMs = 2_147_483_647;
// Numeric schema bounds disable Anthropic strict tool sampling in Pi.
export function checkTimer(key: string, value: number, scale = 1) {
	if (!Number.isFinite(value) || value < 0 || value * scale > maxMs || (key === "timeout" && !value))
		throw new Error(`Invalid ${key}: ${value}`);
}
export const bashInput = Type.Object({
	command: Type.String({ minLength: 1 }),
	timeout: Type.Optional(Type.Number({ description: "Hard kill deadline in seconds, even after promotion" })),
	wait_ms: Type.Optional(Type.Integer({ description: "Return a running task after this many ms; 0 starts in background" })),
	background: Type.Optional(Type.Boolean({ description: "Equivalent to wait_ms: 0" })),
	wake_on: Type.Optional(Type.String({ minLength: 1, description: "Also notify on a matching output line (JS regex, accepts leading (?i))" })),
	is_daemon: Type.Optional(Type.Boolean({ description: "Server or watcher: don't wait for it before batch delivery or Pi exit" })),
	notify_after_s: Type.Optional(Type.Number({ description: "Notify once after this many quiet seconds; 0 disables" })),
	cwd: Type.Optional(Type.String()),
	name: Type.Optional(Type.String({ maxLength: 80 })),
});
export type Input = Static<typeof bashInput>;

export const bashOutput = Type.Object({
	status: choice("exited", "running"),
	output: Type.String(), truncated: Type.Boolean(), full_output_path: Type.Optional(Type.String()),
	full_output_error: Type.Optional(Type.String()),
	exit_code: Type.Optional(Type.Number()), wall_time_seconds: Type.Number(),
	task_id: Type.Optional(Type.String()), log_path: Type.Optional(Type.String()),
});
export const control = Type.Object({
	action: choice("list", "kill"), id: Type.Optional(Type.String()),
});
const job = Type.Object({
	id: Type.String(), status: choice("running", "exited", "killed"),
	exit_code: Type.Optional(Type.Number()), elapsed_s: Type.Number(), last_progress_ago_s: Type.Number(),
	log_path: Type.String(), command: Type.String(), is_daemon: Type.Boolean(), name: Type.Optional(Type.String()),
});
export const listing = Type.Object({ jobs: Type.Array(job) });
export type Row = Static<typeof job>;

const defaults = { waitMs: 10000, promoteKey: "alt+b", stallSecs: 300, exitWaitMins: 30 };
export function settings(raw: Partial<typeof defaults> = {}) {
	const config = { ...defaults, ...raw };
	for (const [key, scale] of [["waitMs", 1], ["stallSecs", 1000], ["exitWaitMins", 60000]] as const) {
		checkTimer(`bashHandoff.${key}`, config[key], scale);
	}
	if (typeof config.promoteKey !== "string" || !config.promoteKey.trim()) throw new Error("Invalid bashHandoff.promoteKey");
	return config;
}
