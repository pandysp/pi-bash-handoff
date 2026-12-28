import { Script, createContext } from "node:vm";

// Limit regex work per chunk as well as messages. A pathological pattern mustn't
// wedge Pi's event loop, including the very timer that would kill the command.
export function watcher(source: string, match: (line: string) => void) {
	const pattern = new RegExp(source.replace(/^\(\?i\)/, ""), source.startsWith("(?i)") ? "i" : "");
	const context = createContext({ pattern, lines: [] as string[] });
	const find = new Script("lines.find(line => pattern.test(line))");
	let partial = "", next = 0, count = 0;
	return (chunk: string) => {
		if (count >= 10) return;
		context.lines = (partial + chunk).split(/\r\n?|\n/);
		partial = context.lines.pop()!.slice(-65536);
		if (!context.lines.length || Date.now() < next) return;
		const line = find.runInContext(context, { timeout: 25 });
		if (line === undefined) return;
		next = Date.now() + 1000;
		count++;
		match(line);
	};
}
