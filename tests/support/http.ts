import { Http } from "../../src/transport/http";

export const fetchHttp: Http = async (request) => {
	const response = await fetch(request.url, {
		method: request.method,
		headers: request.headers,
		body: request.body,
	});
	return { status: response.status, body: await response.arrayBuffer() };
};
