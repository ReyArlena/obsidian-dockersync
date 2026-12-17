// How requests leave the device. The plugin uses Obsidian's `requestUrl`,
// which is not bound by the browser's cross-origin rules. Tests use `fetch`.
// Either way the answer comes back whatever its status: only a request that
// got no answer at all fails.

export interface HttpRequest {
	method: string;
	url: string;
	headers: Record<string, string>;
	body?: string | ArrayBuffer;
}

export interface HttpResponse {
	status: number;
	body: ArrayBuffer;
}

export type Http = (request: HttpRequest) => Promise<HttpResponse>;
