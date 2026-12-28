import { afterEach, expect, test, vi } from "vitest";
import { Batch } from "../batch";
import { excerpt } from "../output";
import { settings } from "../schema";
import { watcher } from "../watch";

afterEach(() => { vi.useRealTimers(); });

test("defaults and timer overflow are explicit", () => {
	expect(settings()).toEqual({ waitMs: 10000, stallSecs: 300, exitWaitMins: 30, promoteKey: "alt+b" });
	expect(() => settings({ stallSecs: 10 ** 9 })).toThrow(/stallSecs/);
	expect(() => settings({ waitMs: -1 })).toThrow(/waitMs/);
});

test("bounded excerpts retain a valid UTF-8 suffix", () => {
	for (let n = 1; n <= 40; n++) {
		const text = "🍎€ü".repeat(10) + "!";
		const part = excerpt(text, n);
		expect(Buffer.byteLength(part)).toBeLessThanOrEqual(n);
		expect(text.endsWith(part)).toBe(true);
		expect(part.endsWith("!")).toBe(true);
	}
});

test("a turn stays open for later launches and a straggler holds results for at most 60s", () => {
	vi.useFakeTimers();
	const send = vi.fn();
	const batch = new Batch(send);
	batch.start();
	batch.finish("one");
	batch.start();
	batch.start();
	batch.seal();
	vi.advanceTimersByTime(59000);
	batch.finish("two");
	expect(send).not.toHaveBeenCalled();
	vi.advanceTimersByTime(1000);
	expect(send.mock.calls).toEqual([["one\n\ntwo"]]);
	batch.finish("slow");
	expect(send.mock.calls).toEqual([["one\n\ntwo"], ["slow"]]);
});

test("regex sees split CRLF lines, throttles bursts and caps at 10", () => {
	vi.useFakeTimers();
	const send = vi.fn();
	const { feed } = watcher("(?i)^ready", send);
	for (let i = 0; i < 13; i++) {
		feed("ignored\nRea");
		feed("dy " + i + "\r\nREADY\n");
		feed("READY\n");
		vi.advanceTimersByTime(1000);
	}
	expect(send.mock.calls).toEqual(Array.from({ length: 10 }, (_, i) => [`Ready ${i}\nREADY`]));
});

test("runaway regex cannot hang the main event loop", () => {
	const events = vi.fn();
	const { feed } = watcher("^(a+)+$", events);
	feed("a".repeat(200) + "!\n");
	feed("aaa\n");
	expect(events.mock.calls).toEqual([[undefined]]);
});

test("wake_on keeps the first and newest hits, marks overflow and bounds UTF-8 bytes", () => {
	vi.useFakeTimers();
	const send = vi.fn();
	const watch = watcher(".*", send);
	watch.feed("ready\n");
	for (let i = 0; i < 12; i++) watch.feed("🍎".repeat(300) + i + " ERROR\n");
	watch.feed("ERROR crashed\n");
	vi.advanceTimersByTime(999);
	expect(send).toHaveBeenCalledOnce();
	vi.advanceTimersByTime(1);
	expect(send).toHaveBeenCalledTimes(2);
	const burst = send.mock.calls[1][0];
	expect(burst).toContain("0 ERROR");
	expect(burst).toContain("[more matches in log]");
	expect(burst).toContain("ERROR crashed");
	expect(Buffer.byteLength(burst)).toBeLessThanOrEqual(1024);
	watch.stop();
	expect(vi.getTimerCount()).toBe(0);
});
