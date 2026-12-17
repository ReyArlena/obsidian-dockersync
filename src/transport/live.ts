// The live connection: the server says when the vault changed, so the device
// can pull right away. It carries no data. When it is down, sync still works
// on its timer.

export type LiveState = "off" | "connecting" | "connected" | "waiting";

/** The timer functions to use: `window` in Obsidian. */
export interface Timers {
	setTimeout(handler: () => void, ms: number): number | object;
	clearTimeout(id: never): void;
	setInterval(handler: () => void, ms: number): number | object;
	clearInterval(id: never): void;
}

export interface LiveOptions {
	timers: Timers;
	url: () => string;
	token: () => string | null;
	/** The vault changed on the server, or the connection came (back) up. */
	onChange: (seq: number | null) => void;
	/** The list of shared notes changed, or may have while the connection was down. */
	onShares?: () => void;
	onState?: (state: LiveState) => void;
	/** The server refused the token. */
	onSignedOut?: () => void;
	/** For tests. Defaults to the platform's WebSocket. */
	socket?: (url: string) => WebSocket;
	/** Delay before the first reconnect in milliseconds. Doubles up to a minute. */
	retryDelay?: number;
}

const MAX_DELAY = 60_000;
const PING_EVERY = 45_000;

interface ServerMessage {
	type?: string;
	seq?: number | null;
	code?: string;
}

export class LiveConnection {
	private socket: WebSocket | null = null;
	private state: LiveState = "off";
	private wanted = false;
	private failures = 0;
	private retry: unknown = null;
	private ping: unknown = null;
	private answered = true;

	constructor(private readonly options: LiveOptions) {}

	get current(): LiveState {
		return this.state;
	}

	start(): void {
		if (this.wanted) return;
		this.wanted = true;
		this.connect();
	}

	stop(): void {
		this.wanted = false;
		this.clearTimers();
		this.closeSocket();
		this.setState("off");
	}

	/** Connects now instead of waiting, for example when the network came back. */
	reconnectNow(): void {
		if (!this.wanted || this.state === "connected" || this.state === "connecting") return;
		this.clearTimers();
		this.connect();
	}

	private setState(state: LiveState): void {
		if (this.state === state) return;
		this.state = state;
		this.options.onState?.(state);
	}

	private clearTimers(): void {
		if (this.retry !== null) this.options.timers.clearTimeout(this.retry as never);
		if (this.ping !== null) this.options.timers.clearInterval(this.ping as never);
		this.retry = null;
		this.ping = null;
	}

	private closeSocket(): void {
		const socket = this.socket;
		this.socket = null;
		if (!socket) return;
		socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
		try {
			socket.close();
		} catch {
			// Already closed.
		}
	}

	private connect(): void {
		const token = this.options.token();
		if (!token) {
			this.setState("off");
			return;
		}
		this.setState("connecting");
		let socket: WebSocket;
		try {
			const url = this.options.url();
			socket = this.options.socket ? this.options.socket(url) : new WebSocket(url);
		} catch {
			this.lost();
			return;
		}
		this.socket = socket;
		socket.onopen = () => socket.send(JSON.stringify({ type: "auth", token }));
		socket.onmessage = (event) => this.receive(event.data);
		socket.onclose = () => this.lost();
		socket.onerror = () => this.lost();
	}

	private receive(data: unknown): void {
		if (typeof data !== "string") return;
		let message: ServerMessage;
		try {
			message = JSON.parse(data) as ServerMessage;
		} catch {
			return;
		}
		switch (message.type) {
			case "ready":
				this.failures = 0;
				this.answered = true;
				this.setState("connected");
				this.startPing();
				// Changes may have been missed while the connection was down.
				this.options.onChange(message.seq ?? null);
				this.options.onShares?.();
				break;
			case "shares":
				this.options.onShares?.();
				break;
			case "change":
				this.options.onChange(message.seq ?? null);
				break;
			case "pong":
				this.answered = true;
				break;
			case "error":
				if (message.code === "unauthorized") {
					this.stop();
					this.options.onSignedOut?.();
				}
				break;
		}
	}

	/** Notices a connection that died without being closed, as phones do when they sleep. */
	private startPing(): void {
		if (this.ping !== null) this.options.timers.clearInterval(this.ping as never);
		this.ping = this.options.timers.setInterval(() => {
			if (!this.answered) {
				this.lost();
				return;
			}
			this.answered = false;
			try {
				this.socket?.send(JSON.stringify({ type: "ping" }));
			} catch {
				this.lost();
			}
		}, PING_EVERY);
	}

	private lost(): void {
		this.clearTimers();
		this.closeSocket();
		if (!this.wanted) return;
		this.setState("waiting");
		const first = this.options.retryDelay ?? 1000;
		const delay = Math.min(MAX_DELAY, first * 2 ** Math.min(this.failures, 10));
		this.failures++;
		// Spread out, so that all devices do not come back at the same moment.
		const spread = delay * (0.75 + Math.random() * 0.5);
		this.retry = this.options.timers.setTimeout(() => this.connect(), spread);
	}
}
