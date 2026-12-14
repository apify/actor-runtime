/**
 * Watches the storage API calls runs make for their usage estimate
 * (`services/storage-usage.ts`). It only watches: no request and no response is changed, and a failure
 * here is logged and never reaches the caller.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { matchStorageCall, recordStorageCall } from '../services/storage-usage.js';
import { jsonBody } from './handler.js';

/** An estimate is never worth a failed request, let alone a crashed process. */
function safely(what: string, action: () => void): void {
	try {
		action();
	} catch (error) {
		console.error(`Storage usage interceptor failed to ${what}:`, error);
	}
}

function observe(req: Request, res: Response): void {
	// As on the platform, a call counts on the run whose token it was made with.
	const runId = req.calledFromRunId;
	if (!runId) return;
	const call = matchStorageCall(req.method, req.path);
	if (!call) return;

	// The handlers answer through `res.json`, so the value is taken there instead of re-parsing the body.
	// A call relayed to the platform (`services/api-fallback.ts`) is answered with the platform's bytes
	// instead, which are parsed only if the count needs them.
	let answered: { json: unknown } | undefined;
	let sent: unknown;
	const json = res.json.bind(res);
	res.json = (body?: unknown) => {
		answered = { json: body };
		return json(body);
	};
	const send = res.send.bind(res);
	res.send = (body?: unknown) => {
		sent = body;
		return send(body);
	};
	const responseBody = (): unknown => {
		if (answered) return answered.json;
		if (!Buffer.isBuffer(sent) || !String(res.getHeader('content-type') ?? '').includes('json')) return undefined;
		return JSON.parse(sent.toString('utf8'));
	};

	res.once('finish', () => {
		// As on the platform, where a failed call throws before it reaches the counters.
		if (res.statusCode < 200 || res.statusCode > 299) return;
		safely('count a call', () => {
			const count = call.count({
				query: req.query,
				requestJson: () => jsonBody(req),
				get responseBody() {
					return responseBody();
				},
				responseHeader: (name) => {
					const value = res.getHeader(name);
					return value === undefined ? undefined : String(value);
				},
			});
			recordStorageCall(runId, call.operation, count);
		});
	});
}

/** Mounted on the `/v2` router behind `auth()`, ahead of the storage routes. */
export function storageUsageInterceptor(): RequestHandler {
	return (req: Request, res: Response, next: NextFunction) => {
		safely('observe a call', () => observe(req, res));
		next();
	};
}
