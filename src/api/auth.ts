import type { NextFunction, Request, RequestHandler, Response } from 'express';

import type { UserRecord } from '../storage/entities.js';
import { resolveToken } from '../services/run-tokens.js';
import { sendError } from './envelope.js';

declare module 'express-serve-static-core' {
	interface Request {
		user?: UserRecord;
		/** The token this request presented, as distinct from `user.token`, the user's latest one. For a
		 * request made with a run's token it is the user's own, which is the one the platform knows. */
		token?: string;
		/** The run whose token the request was made with: its container made the call. */
		calledFromRunId?: string;
	}
}

function extractToken(req: Request): string | undefined {
	const header = req.header('authorization');
	if (header?.toLowerCase().startsWith('bearer ')) {
		const token = header.slice('bearer '.length).trim();
		if (token) return token;
	}
	const queryToken = req.query.token;
	if (typeof queryToken === 'string' && queryToken.length > 0) return queryToken;
	return undefined;
}

/**
 * Per-token multi-user auth: any non-empty bearer token or `?token=` authenticates as *that token's*
 * user, created ad-hoc on first sighting and resolved from cache/registry on every request after
 * (`getOrCreateUserForToken`, `services/users.ts`, which also owns the once-per-token real-platform
 * probe, `cli.md`'s User bootstrap). Different tokens resolve to different users; the same token always
 * resolves back to the same one, including across a restart.
 */
export function auth(): RequestHandler {
	return async (req: Request, res: Response, next: NextFunction) => {
		const token = extractToken(req);
		if (!token) {
			sendError(res, 401, 'user-not-authenticated', 'Authentication token is not provided');
			return;
		}
		// No try/catch: a `resolveToken()` rejection propagates as a rejected promise, which
		// Express 5 forwards to the generic error middleware in `server.ts` on its own. That middleware
		// already produces the same 500/`internal-error` envelope and (unlike a local catch) logs the real
		// error via `console.error` first.
		const holder = await resolveToken(token);
		if (!holder) {
			sendError(res, 401, 'user-or-token-not-found', 'User was not found or authentication token is not valid');
			return;
		}
		req.user = holder.user;
		req.token = holder.runId ? (holder.user.token ?? token) : token;
		req.calledFromRunId = holder.runId;
		next();
	};
}

/**
 * Non-null accessor for `req.user`, for every handler mounted behind `auth()`: past that middleware
 * the invariant "`user` is set" always holds, so this replaces a bare `req.user!` (an unchecked cast
 * repeated at every call site) with one place that actually asserts it. Throwing here is unreachable in
 * practice (surfaces as a 500 through `h`'s error middleware, not a user-facing error): a route that
 * calls this without `auth()` having run first is a wiring bug, not a request the caller can cause.
 */
export function requireUser(req: Request): UserRecord & { token: string } {
	const { user } = req;
	if (!user) {
		throw new Error('requireUser() called outside the authenticated router - auth() did not run first');
	}
	// `getOrCreateUserForToken` always hands back a user holding a token: the request just brought one.
	if (user.token === undefined) throw new Error(`User ${user.id} has no token after authenticating`);
	return { ...user, token: user.token };
}
