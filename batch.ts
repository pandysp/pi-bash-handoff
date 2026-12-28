// A turn can launch more jobs even after its first one has already exited.
export class Batch {
	private pending = 0;
	private reports: string[] = [];
	private timer?: NodeJS.Timeout;

	constructor(private send: (text: string) => void, private open = true) {}

	start() { this.pending++; }

	finish(report?: string) {
		this.pending--;
		if (report) {
			this.reports.push(report);
			this.timer ??= setTimeout(() => this.flush(), 60_000);
		}
		if (!this.pending && !this.open) this.flush();
	}

	seal() {
		this.open = false;
		if (!this.pending) this.flush();
	}

	private flush() {
		clearTimeout(this.timer);
		this.timer = undefined;
		if (this.reports.length) this.send(this.reports.splice(0).join("\n\n"));
	}
}
