import { access, open, rm } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { DEFAULT_MAX_BYTES, truncateTail } from "@earendil-works/pi-coding-agent";

export function excerpt(text: string, bytes: number) {
	const buf = Buffer.from(text.slice(-bytes));
	let start = Math.max(0, buf.length - bytes);
	while ((buf[start] & 0xc0) === 0x80) start++;
	return buf.toString("utf8", start);
}

function missingLog(error: NodeJS.ErrnoException) {
	if (error.code !== "ENOENT") throw error;
	return `Full output unavailable: ${error.message}`;
}

// Only the live preview stays in RAM. The file is the source of truth for larger results.
export class Output {
	private decoder = new StringDecoder("utf8");
	private tail = "";
	private bytes = 0;
	private decoded = 0;
	private newlines = 0;

	append(chunk: Buffer) {
		this.bytes += chunk.length;
		return this.record(this.decoder.write(chunk));
	}

	private record(part: string) {
		this.decoded += Buffer.byteLength(part);
		for (let i = part.indexOf("\n"); i !== -1; i = part.indexOf("\n", i + 1)) this.newlines++;
		this.tail = (this.tail + part).slice(-DEFAULT_MAX_BYTES - 1);
		return part;
	}

	snippet(bytes: number) { return excerpt(this.tail, bytes); }

	preview() {
		const totalLines = this.newlines + Number(!!this.tail && !this.tail.endsWith("\n"));
		return { ...truncateTail(this.tail), totalLines, totalBytes: this.decoded };
	}

	async aborted(path: string, message: string): Promise<never> {
		this.record(this.decoder.end());
		const { content, truncated } = this.preview();
		const log = truncated ? await access(path).then(() => `Full output: ${path}`, missingLog) : await rm(path, { force: true });
		throw new Error([content, log && `[Truncated. ${log}]`, message].filter(Boolean).join("\n\n"));
	}

	async reply(log_path: string, id: string, wall_time_seconds: number, code?: number, timeout?: number, warning?: string) {
		if (code !== undefined) this.record(this.decoder.end());
		const truncation = this.preview();
		const data = await this.result(log_path, truncation, code).catch(error => ({
			output: truncation.content, truncated: true, full_output_error: missingLog(error),
		}));
		const missing = "full_output_error" in data ? data.full_output_error : undefined;
		const file = missing ? { fullOutputError: missing } : { fullOutputPath: log_path };
		const details = truncation.truncated ? { truncation, ...file } : undefined;
		let text = truncation.content || "(no output)";
		if (code === undefined) {
			text = `Running as ${id}. You'll be notified on exit. Don't poll or restart.\nlog_path: ${log_path}\n${text}`;
		} else {
			if (!details) await rm(log_path, { force: true });
			else if (!missing) text += `\n\n[Truncated. Full output: ${log_path}]`;
			if (timeout) text += `\n\nCommand timed out after ${timeout} seconds`;
			if (code) text += `\n\nCommand exited with code ${code}`;
		}
		const state: Record<string, string | number> = code === undefined ? { status: "running", task_id: id, log_path } : { status: "exited", exit_code: code };
		if (missing) warning = [missing, warning].filter(Boolean).join("; ");
		if (warning) {
			text += `\n\n[${warning}]`;
			state.full_output_error = warning;
			data.truncated = true;
		}
		return { content: [{ type: "text" as const, text }], details, structuredContent: { ...data, ...state, wall_time_seconds }, isError: !!code };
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
