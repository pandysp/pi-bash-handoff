import { Script, createContext } from "node:vm";
import { excerpt } from "./output";

// Emit immediately, then group distinct new matches at most once per second.
// Keep both the work per chunk and the amount held between alerts bounded.
export function watcher(source: string, notify: (matches: string | undefined) => void) {
	const pattern = new RegExp(source.replace(/^\(\?i\)/, ""), source.startsWith("(?i)") ? "i" : "");
	const context = createContext({ pattern, lines: [] as string[] });
	const find = new Script("lines.filter(line => pattern.test(line))");
	let partial = "", remaining = 10;
	let timer: NodeJS.Timeout | undefined;
	let sent: string[] = [], pending: string[] = [];
	let overflow = false;
	const summary = () => {
		const lines = overflow ? [...pending.slice(0, 7), "[more matches in log]", pending[7]] : pending;
		return lines.map(line => excerpt(line, Math.floor(1024 / lines.length) - 1)).join("\n");
	};
	const flush = () => {
		timer = undefined;
		sent = [];
		if (!pending.length) return;
		const text = summary();
		sent = pending;
		pending = [];
		overflow = false;
		if (--remaining) timer = setTimeout(flush, 1000);
		notify(text);
	};
	const stop = () => {
		clearTimeout(timer);
		remaining = 0;
	};
	function feed(chunk: string) {
		if (!remaining) return;
		context.lines = (partial + chunk).split(/\r\n?|\n/);
		partial = context.lines.pop()!.slice(-65536);
		if (!context.lines.length) return;
		let matches: string[];
		try {
			matches = find.runInContext(context, { timeout: 25 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
			stop();
			return notify(undefined);
		}
		for (const line of matches) {
			if (sent.includes(line) || pending.includes(line)) continue;
			if (pending.length < 8) pending.push(line);
			else {
				overflow = true;
				pending[7] = line;
			}
		}
		if (!timer && pending.length) flush();
	}
	return { feed, stop, summary };
}
