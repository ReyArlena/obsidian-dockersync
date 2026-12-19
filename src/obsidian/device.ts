// What belongs to this device and this copy of the vault: its sign-in and the
// vault key. None of it is in the plugin's data.json, so copying or syncing
// the vault folder by other means never carries a sign-in along.

import { App } from "obsidian";

import { fromBase64, randomBytes, toBase64, toHex } from "../crypto/bytes";

interface DeviceInfo {
	/** Names the local database and the secrets of this copy of the vault. */
	stateId: string;
	deviceName: string;
	deviceId: number | null;
	/** The symbolic links found in this copy of the vault. A folder ends in a slash. */
	links: string[];
}

const KEY = "dockersync-device";

export class DeviceStore {
	private info: DeviceInfo;

	constructor(
		private readonly app: App,
		defaultName: string,
	) {
		const saved = app.loadLocalStorage(KEY) as Partial<DeviceInfo> | null;
		this.info = {
			stateId: typeof saved?.stateId === "string" ? saved.stateId : toHex(randomBytes(8)),
			deviceName: typeof saved?.deviceName === "string" ? saved.deviceName : defaultName,
			deviceId: typeof saved?.deviceId === "number" ? saved.deviceId : null,
			links: Array.isArray(saved?.links) ? saved.links.filter((link): link is string => typeof link === "string") : [],
		};
		if (!saved?.stateId) this.save();
	}

	private save(): void {
		this.app.saveLocalStorage(KEY, this.info);
	}

	get databaseName(): string {
		return `dockersync-${this.info.stateId}`;
	}

	get deviceName(): string {
		return this.info.deviceName;
	}

	set deviceName(name: string) {
		this.info.deviceName = name;
		this.save();
	}

	get deviceId(): number | null {
		return this.info.deviceId;
	}

	set deviceId(id: number | null) {
		this.info.deviceId = id;
		this.save();
	}

	get links(): string[] {
		return this.info.links;
	}

	set links(links: string[]) {
		this.info.links = links;
		this.save();
	}

	private secret(name: string): string | null {
		const value = this.app.secretStorage.getSecret(`dockersync-${this.info.stateId}-${name}`);
		return value ? value : null;
	}

	private setSecret(name: string, value: string): void {
		this.app.secretStorage.setSecret(`dockersync-${this.info.stateId}-${name}`, value);
	}

	get token(): string | null {
		return this.secret("token");
	}

	set token(token: string | null) {
		this.setSecret("token", token ?? "");
	}

	get vaultKey(): Uint8Array<ArrayBuffer> | null {
		const value = this.secret("key");
		if (!value) return null;
		try {
			const key = fromBase64(value);
			return key.length === 32 ? key : null;
		} catch {
			return null;
		}
	}

	set vaultKey(key: Uint8Array | null) {
		this.setSecret("key", key ? toBase64(key) : "");
	}

	/** Forgets the sign-in and the key. */
	signOut(): void {
		this.token = null;
		this.vaultKey = null;
		this.deviceId = null;
	}
}
