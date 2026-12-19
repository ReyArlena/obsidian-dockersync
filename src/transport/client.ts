// The server's API, as described in the server's docs/PROTOCOL.md.

import { Bytes, fromUtf8, toHex } from "../crypto/bytes";
import { Envelope } from "../crypto/envelope";
import { ChangesPage, PushChange, PushResult, Remote, RemoteRecord } from "../core/types";
import { Http, HttpResponse } from "./http";

/** The version of the protocol this plugin speaks. */
export const PROTOCOL_VERSION = 1;
const MAX_BATCH = 500;
/**
 * Files larger than this go up in parts of this size, so no request is too
 * large for a proxy in front of the server (Cloudflare allows 100 MB), and
 * a dropped connection costs one part, not the whole file.
 */
const PART_BYTES = 16 * 1024 * 1024;
const PART_TRIES = 3;

/** The server answered, with an error. */
export class ApiError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		/** In how many seconds it is worth trying again, when the server says so. */
		readonly retryAfter: number | null = null,
	) {
		super(message);
		this.name = "ApiError";
	}

	/** The token is not valid any more: the device has to sign in again. */
	get signedOut(): boolean {
		return this.code === "unauthorized";
	}
}

/** The server could not be reached, or what answered is not a Docker Sync server. */
export class NetworkError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "NetworkError";
	}
}

export interface ServerInfo {
	name: string;
	version: string;
	protocol: { min: number; max: number };
}

export interface SignedIn {
	user: string;
	device_id: number;
	token: string;
}

export interface Account {
	user: string;
	device_id: number;
	used_bytes: number;
	quota_bytes: number | null;
	max_file_bytes: number;
	history_days_max: number;
	/** Public address of shared notes. Null when the server has sharing switched off. */
	share_url?: string | null;
}

export interface DeviceInfo {
	id: number;
	name: string;
	created_at: number;
	last_seen_at: number | null;
	revoked: boolean;
}

export interface VaultInfo {
	id: string;
	label: string;
	seq: number;
	history_days: number;
	created_at: number;
}

/** A note published as a public page. */
export interface ShareInfo {
	id: string;
	/** Id of the note. */
	file: string;
	link: string;
	/** Version of the note the page was made from. 0 while nothing is published. */
	version: number;
	digest: string;
	created_at: number;
	updated_at: number;
	url: string;
	/** Names of the embedded files the share has. Only when one share is asked for. */
	assets?: string[];
}

export interface SharePage {
	version: number;
	title: string;
	html: string;
	assets: string[];
	digest: string;
}

/** Turns what a person types as the server address into the base of the API. */
export function apiBase(address: string): string {
	let url = address.trim();
	if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
	url = url.replace(/\/+$/, "");
	return url.endsWith("/api/v1") ? url : `${url}/api/v1`;
}

export class ServerClient {
	readonly base: string;

	constructor(
		private readonly http: Http,
		address: string,
		private token: string | null = null,
	) {
		this.base = apiBase(address);
	}

	setToken(token: string | null): void {
		this.token = token;
	}

	async request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<HttpResponse> {
		const all: Record<string, string> = { ...headers };
		if (this.token) all["Authorization"] = `Bearer ${this.token}`;
		let payload: string | ArrayBuffer | undefined;
		if (body instanceof Uint8Array) {
			all["Content-Type"] = "application/octet-stream";
			payload = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
		} else if (body !== undefined) {
			all["Content-Type"] = "application/json";
			payload = JSON.stringify(body);
		}

		let response: HttpResponse;
		try {
			response = await this.http({ method, url: this.base + path, headers: all, body: payload });
		} catch (error) {
			throw new NetworkError(`Could not reach the server: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (response.status >= 200 && response.status < 300) return response;
		throw errorFrom(response);
	}

	private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
		const response = await this.request(method, path, body);
		try {
			return JSON.parse(fromUtf8(new Uint8Array(response.body))) as T;
		} catch {
			throw new NetworkError("The server sent an answer that could not be read.");
		}
	}

	/** Checks that the address leads to a server this plugin can talk to. */
	async info(): Promise<ServerInfo> {
		let info: ServerInfo;
		try {
			info = await this.json<ServerInfo>("GET", "/info");
		} catch (error) {
			if (error instanceof ApiError) throw new NetworkError("There is no Docker Sync server at this address.");
			throw error;
		}
		if (info?.name !== "dockersync" || typeof info.protocol?.min !== "number") {
			throw new NetworkError("There is no Docker Sync server at this address.");
		}
		if (info.protocol.min > PROTOCOL_VERSION) {
			throw new NetworkError(`The server (${info.version}) is too new for this plugin. Update the plugin.`);
		}
		if (info.protocol.max < PROTOCOL_VERSION) {
			throw new NetworkError(`The server (${info.version}) is too old for this plugin. Update the server.`);
		}
		return info;
	}

	/** Signs this device in with the account key and keeps the token it gets. */
	/**
	 * Signs this device in. If another device of the user is signed in with the same name the server
	 * refuses with `device_name_taken`, so the person can choose another: the name is how devices are
	 * told apart. `allowSameName` signs in with it anyway.
	 */
	async signIn(user: string, accountKey: string, deviceName: string, allowSameName = false): Promise<SignedIn> {
		const signed = await this.json<SignedIn>("POST", "/devices", {
			user,
			account_key: accountKey,
			device_name: deviceName,
			...(allowSameName ? { allow_same_name: true } : {}),
		});
		this.token = signed.token;
		return signed;
	}

	me(): Promise<Account> {
		return this.json("GET", "/me");
	}

	devices(): Promise<{ devices: DeviceInfo[]; current: number }> {
		return this.json("GET", "/devices");
	}

	async signOutDevice(id: number): Promise<void> {
		await this.request("DELETE", `/devices/${id}`);
	}

	async vaults(): Promise<VaultInfo[]> {
		return (await this.json<{ vaults: VaultInfo[] }>("GET", "/vaults")).vaults;
	}

	createVault(id: string, label: string, envelope: Envelope): Promise<VaultInfo> {
		return this.json("POST", "/vaults", { id, label, envelope });
	}

	vaultInfo(id: string): Promise<VaultInfo> {
		return this.json("GET", `/vaults/${id}`);
	}

	updateVault(id: string, changes: { label?: string; history_days?: number }): Promise<VaultInfo> {
		return this.json("PATCH", `/vaults/${id}`, changes);
	}

	async deleteVault(id: string): Promise<void> {
		await this.request("DELETE", `/vaults/${id}`);
	}

	async envelope(id: string): Promise<Envelope> {
		return (await this.json<{ envelope: Envelope }>("GET", `/vaults/${id}/key`)).envelope;
	}

	async setEnvelope(id: string, envelope: Envelope): Promise<void> {
		await this.request("PUT", `/vaults/${id}/key`, { envelope });
	}

	vault(id: string, partBytes = PART_BYTES): VaultRemote {
		return new VaultRemote(this, id, partBytes);
	}

	/** Address of the live connection of a vault. */
	liveUrl(id: string): string {
		return `${this.base.replace(/^http/i, "ws")}/vaults/${id}/live`;
	}

	get currentToken(): string | null {
		return this.token;
	}

	// Used by VaultRemote.
	call<T>(method: string, path: string, body?: unknown): Promise<T> {
		return this.json(method, path, body);
	}
}

function errorFrom(response: HttpResponse): Error {
	try {
		const parsed = JSON.parse(fromUtf8(new Uint8Array(response.body))) as { error?: { code?: string; message?: string; retry_after?: unknown } };
		if (parsed.error?.code) {
			const wait = parsed.error.retry_after;
			return new ApiError(response.status, parsed.error.code, parsed.error.message ?? parsed.error.code, typeof wait === "number" ? wait : null);
		}
	} catch {
		// Not from the server itself: a proxy in between, or something else at this address.
	}
	if (response.status === 413) {
		return new ApiError(413, "too_large", "The file is larger than the server or a proxy in front of it allows.");
	}
	return new ApiError(response.status, "http", `The server answered with status ${response.status}.`);
}

/** One vault on the server. */
export class VaultRemote implements Remote {
	private readonly path: string;

	constructor(
		private readonly client: ServerClient,
		readonly id: string,
		private readonly partBytes = PART_BYTES,
	) {
		this.path = `/vaults/${id}`;
	}

	changes(since: number): Promise<ChangesPage> {
		return this.client.call("GET", `${this.path}/changes?since=${since}`);
	}

	async push(changes: PushChange[]): Promise<PushResult[]> {
		const results: PushResult[] = [];
		for (let start = 0; start < changes.length; start += MAX_BATCH) {
			const part = changes.slice(start, start + MAX_BATCH);
			const answer = await this.client.call<{ results: PushResult[] }>("POST", `${this.path}/batch`, { changes: part });
			results.push(...answer.results);
		}
		return results;
	}

	async upload(blob: Bytes): Promise<string> {
		const hash = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", blob)));
		if (blob.length > this.partBytes) return this.uploadInParts(blob, hash);
		const response = await this.client.request("POST", `${this.path}/blobs`, blob, { "X-Blob-Hash": hash });
		const answer = JSON.parse(fromUtf8(new Uint8Array(response.body))) as { hash: string };
		if (answer.hash !== hash) throw new NetworkError("The server stored something else than was sent.");
		return hash;
	}

	private async uploadInParts(blob: Bytes, hash: string): Promise<string> {
		const { id } = await this.client.call<{ id: string }>("POST", `${this.path}/uploads`, {});
		const count = Math.ceil(blob.length / this.partBytes);
		try {
			for (let index = 0; index < count; index++) {
				const part = blob.subarray(index * this.partBytes, (index + 1) * this.partBytes);
				for (let attempt = 1; ; attempt++) {
					try {
						await this.client.request("PUT", `${this.path}/uploads/${id}/${index}`, part);
						break;
					} catch (error) {
						// A dropped connection is worth another go. A refusal by the server is not.
						if (!(error instanceof NetworkError) || attempt >= PART_TRIES) throw error;
					}
				}
			}
			const answer = await this.client.call<{ hash: string }>("POST", `${this.path}/uploads/${id}`, { parts: count, hash });
			if (answer.hash !== hash) throw new NetworkError("The server stored something else than was sent.");
			return hash;
		} catch (error) {
			// Leave nothing half sent behind. The server would remove it in a day anyway.
			await this.client.request("DELETE", `${this.path}/uploads/${id}`).catch(() => undefined);
			throw error;
		}
	}

	async download(hash: string): Promise<Bytes> {
		const response = await this.client.request("GET", `${this.path}/blobs/${hash}`);
		const data = new Uint8Array(response.body);
		const actual = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
		if (actual !== hash) throw new NetworkError("A download arrived damaged.");
		return data;
	}

	async versions(fileId: string): Promise<RemoteRecord[]> {
		const answer = await this.client.call<{ versions: RemoteRecord[] }>("GET", `${this.path}/files/${fileId}/versions`);
		return answer.versions;
	}

	/** Deleted files that can still be restored, most recent first. */
	async deleted(): Promise<RemoteRecord[]> {
		return (await this.client.call<{ files: RemoteRecord[] }>("GET", `${this.path}/deleted`)).files;
	}

	// Sharing

	async shares(): Promise<ShareInfo[]> {
		return (await this.client.call<{ shares: ShareInfo[] }>("GET", `${this.path}/shares`)).shares;
	}

	share(fileId: string): Promise<ShareInfo> {
		return this.client.call("GET", `${this.path}/shares/${fileId}`);
	}

	/** Starts sharing a note. Returns the share it has if it is shared already. */
	createShare(fileId: string, link: string): Promise<ShareInfo> {
		return this.client.call("POST", `${this.path}/shares`, { file: fileId, link });
	}

	async uploadShareAsset(fileId: string, name: string, data: Bytes): Promise<void> {
		await this.client.request("PUT", `${this.path}/shares/${fileId}/assets/${name}`, data);
	}

	publishShare(fileId: string, page: SharePage): Promise<ShareInfo> {
		return this.client.call("PUT", `${this.path}/shares/${fileId}`, page);
	}

	async deleteShare(fileId: string): Promise<void> {
		await this.client.request("DELETE", `${this.path}/shares/${fileId}`);
	}
}
