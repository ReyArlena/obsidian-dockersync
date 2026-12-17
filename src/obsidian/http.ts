import { requestUrl } from "obsidian";

import { Http } from "../transport/http";

/** Requests through Obsidian, which works the same on desktop and on phones. */
export const obsidianHttp: Http = async (request) => {
	const { "Content-Type": contentType, ...headers } = request.headers;
	const response = await requestUrl({
		url: request.url,
		method: request.method,
		headers,
		contentType,
		body: request.body,
		throw: false,
	});
	return { status: response.status, body: response.arrayBuffer };
};
