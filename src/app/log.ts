function localTime(date: Date): string {
	const two = (value: number): string => String(value).padStart(2, "0");
	const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
	return `${day} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

/** The last things the plugin did, kept in memory for the log view. */
export class SyncLog {
	private entries: string[] = [];
	private listeners = new Set<() => void>();
	debug = false;

	constructor(private readonly limit = 500) {}

	add(message: string): void {
		this.entries.push(`${localTime(new Date())}  ${message}`);
		if (this.entries.length > this.limit) this.entries.splice(0, this.entries.length - this.limit);
		for (const listener of this.listeners) listener();
	}

	/** For details that are only useful when looking for a problem. */
	detail(message: string): void {
		if (this.debug) this.add(message);
	}

	lines(): readonly string[] {
		return this.entries;
	}

	clear(): void {
		this.entries = [];
		for (const listener of this.listeners) listener();
	}

	/** Calls `listener` after every change. Returns a function that stops it. */
	watch(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
}
