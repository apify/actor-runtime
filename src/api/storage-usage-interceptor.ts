/**
 * Watches the storage API calls of run containers for the run's usage estimate
 * (`services/storage-usage.ts`). It only watches: no request and no response is changed, and a failure
 * here is logged and never reaches the caller.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { standbyUrlAudienceOf } from '../services/standby-config.js';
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
	// The runtime's stand-in for the run token the platform goes by: only Actor containers use that alias.
	if (standbyUrlAudienceOf(req.headers.host) !== 'container') return;
	const call = matchStorageCall(req.method, req.path);
	if (!call) return;

	// The handlers answer through `res.json`, so the value is taken there instead of re-parsing the body.
	let responseBody: unknown;
	const json = res.json.bind(res);
	res.json = (body?: unknown) => {
		responseBody = body;
		return json(body);
	};

	res.once('finish', () => {
		// As on the platform, where a failed call throws before it reaches the counters.
		if (res.statusCode < 200 || res.statusCode > 299) return;
		safely('count a call', () => {
			const count = call.count({
				query: req.query,
				requestJson: () => jsonBody(req),
				responseBody,
				responseHeader: (name) => {
					const value = res.getHeader(name);
					return value === undefined ? undefined : String(value);
				},
			});
			recordStorageCall(call, count);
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
