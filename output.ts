import { open, unlink } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { DEFAULT_MAX_BYTES, truncateTail } from "@earendil-works/pi-coding-agent";

export function excerpt(text: string, bytes: number) {
	const buf = Buffer.from(text.slice(-bytes));
	let start = Math.max(0, buf.length - bytes);
	while ((buf[start] & 0xc0) === 0x80) start++;
	return buf.toString("utf8", start);
}

// Only the live preview stays in RAM. The file is the source of truth for larger results.
export class Output {
	private decoder = new StringDecoder("utf8");
	private tail = "";
	private bytes = 0;

	append(chunk: Buffer) {
		this.bytes += chunk.length;
		const part = this.decoder.write(chunk);
		this.tail = (this.tail + part).slice(-DEFAULT_MAX_BYTES - 1);
		return part;
	}

	snippet(bytes: number) { return excerpt(this.tail, bytes); }

	preview() {
		return truncateTail(this.tail);
	}

	async reply(log_path: string, id: string, wall_time_seconds: number, code?: number, timeout?: number) {
		if (code !== undefined) this.tail += this.decoder.end();
		const truncation = this.preview();
		const data = await this.result(log_path, truncation, code);
		const details = truncation.truncated ? { truncation, fullOutputPath: log_path } : undefined;
		let text = truncation.content || "(no output)";
		if (code === undefined) {
			text = `Running as ${id}. You'll be notified on exit. Don't poll or restart.\nlog_path: ${log_path}\n${text}`;
		} else {
			if (details) text += `\n\n[Truncated. Full output: ${log_path}]`;
			else await unlink(log_path);
			if (timeout) text += `\n\nCommand timed out after ${timeout} seconds`;
			if (code) text += `\n\nCommand exited with code ${code}`;
		}
		const state: Record<string, string | number> = code === undefined ? { status: "running", task_id: id, log_path } : { status: "exited", exit_code: code };
		return { content: [{ type: "text" as const, text }], details, structuredContent: { ...state, ...data, wall_time_seconds }, isError: !!code };
	}

	private async result(path: string, preview: ReturnType<typeof truncateTail>, code?: number) {
		const full = { output: preview.content, truncated: preview.truncated };
		if (!preview.truncated) return full;
		if (code === undefined) return { ...full, full_output_path: path };

		const file = await open(path, "r");
		try {
			const end = this.bytes;
			const limit = 1024 * 1024;
			const read = async (position: number, length: number) => {
				const buffer = Buffer.alloc(length);
				const { bytesRead } = await file.read(buffer, 0, length, position);
				if (bytesRead !== length) throw new Error(`Short read: ${path}`);
				return buffer;
			};
			if (end <= limit) return { output: (await read(0, end)).toString(), truncated: false };
			const head = new StringDecoder().write(await read(0, limit / 2));
			const tail = (await read(end - limit / 2, limit / 2)).toString().replace(/^�+/, "");
			return { output: head + "\n… omitted …\n" + tail, truncated: true, full_output_path: path };
		} finally {
			await file.close();
		}
	}
}
