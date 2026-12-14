/**
 * The token a run's container is given as `APIFY_TOKEN` (`actor-driver.md`'s "Run token"). As on the
 * platform it is the run's own: it acts as the user the run belongs to, and a request made with it is
 * known to come from that run, which is what the run's usage is counted by.
 *
 * Nothing is stored: the token is the run id signed with the runtime's key, so it cannot be made up for
 * another run. Unlike the platform's, it is therefore the same again after a resurrection.
 */
import { timingSafeEqual } from 'node:crypto';

import type { UserRecord } from '../storage/entities.js';
import { getRegistries } from '../storage/registries.js';
import { isTerminalJobStatus } from './job-status.js';
import { sign } from './token-vault.js';
import { getOrCreateUserForToken } from './users.js';

/** The platform's own prefix for a run's API token (`ACCESS_KEY_TYPE_TOKEN_PREFIXES`). */
const RUN_TOKEN_PREFIX = 'apify_actor_run_api_';

function signatureOf(runId: string): string {
	return sign(`run-token:${runId}`);
}

export function runTokenFor(runId: string): string {
	return `${RUN_TOKEN_PREFIX}${runId}_${signatureOf(runId)}`;
}

function isRunToken(token: string): boolean {
	return token.startsWith(RUN_TOKEN_PREFIX);
}

/** The run a token was made for, or `undefined` for a token that is not a validly signed run token. */
function runIdOfToken(token: string): string | undefined {
	const separator = token.lastIndexOf('_');
	const runId = token.slice(RUN_TOKEN_PREFIX.length, separator);
	const given = Buffer.from(token.slice(separator + 1));
	const expected = Buffer.from(signatureOf(runId));
	return given.length === expected.length && timingSafeEqual(given, expected) ? runId : undefined;
}

/** As on the platform, where a run's token is set to expire a day after the run ends. */
const VALID_AFTER_FINISH_MS = 24 * 60 * 60 * 1000;

/** Live run to the user it belongs to: saves a registry read on every call a run makes. An entry goes
 * when its run ends or is deleted, so a finished run is always read afresh and its expiry checked. */
const ownerByLiveRun = new Map<string, string>();
let stopWatchingRuns: (() => void) | undefined;

function watchRuns(): void {
	stopWatchingRuns ??= getRegistries().runs.onChange((previous, next) => {
		if (previous && (!next || isTerminalJobStatus(next.status))) ownerByLiveRun.delete(previous.id);
	});
}

async function ownerOfRun(runId: string): Promise<string | undefined> {
	const cached = ownerByLiveRun.get(runId);
	if (cached) return cached;
	const run = await getRegistries().runs.get(runId);
	if (!run) return undefined;
	if (!isTerminalJobStatus(run.status)) {
		watchRuns();
		ownerByLiveRun.set(runId, run.userId);
		return run.userId;
	}
	const finishedAt = run.finishedAt ? Date.parse(run.finishedAt) : 0;
	return Date.now() - finishedAt <= VALID_AFTER_FINISH_MS ? run.userId : undefined;
}

export interface TokenHolder {
	user: UserRecord;
	/** Set when the token is a run's own. */
	runId?: string;
}

/**
 * Who a presented token belongs to. `null` for a run token that is forged, expired, or whose run is gone; any
 * other token always has a user, created on first sight (`getOrCreateUserForToken`).
 */
export async function resolveToken(token: string): Promise<TokenHolder | null> {
	if (!isRunToken(token)) return { user: await getOrCreateUserForToken(token) };
	const runId = runIdOfToken(token);
	const userId = runId ? await ownerOfRun(runId) : undefined;
	const user = userId ? await getRegistries().users.get(userId) : null;
	return user ? { user, runId } : null;
}

/** Test-only. Never call this from runtime code. */
export function resetRunTokensForTests(): void {
	ownerByLiveRun.clear();
	stopWatchingRuns?.();
	stopWatchingRuns = undefined;
}
