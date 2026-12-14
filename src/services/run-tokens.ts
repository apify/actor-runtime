/**
 * The token a run's container is given as `APIFY_TOKEN` (`actor-driver.md`'s environment variables). As on the
 * platform it is the run's own: it acts as the user the run belongs to, and a request made with it is
 * known to come from that run, which is what the run's usage is counted by.
 *
 * Nothing is stored: the token is the run id and how many times the run was resurrected, signed with
 * the runtime's key. So it cannot be made up for another run, and a resurrection gives the run a new
 * one, as on the platform. Only when each life ended is kept, on the run.
 */
import { timingSafeEqual } from 'node:crypto';

import type { RunRecord, UserRecord } from '../storage/entities.js';
import { getRegistries } from '../storage/registries.js';
import { isTerminalJobStatus } from './job-status.js';
import { sign } from './token-vault.js';
import { getOrCreateUserForToken } from './users.js';

/** The platform's own prefix for a run's API token (`ACCESS_KEY_TYPE_TOKEN_PREFIXES`). */
const RUN_TOKEN_PREFIX = 'apify_actor_run_api_';

function signatureOf(runId: string, issue: number): string {
	return sign(`run-token:${runId}:${issue}`);
}

/** `issue` is the run's `stats.resurrectCount`: each life of a run has a token of its own. */
export function runTokenFor(runId: string, issue = 0): string {
	return `${RUN_TOKEN_PREFIX}${runId}_${issue}_${signatureOf(runId, issue)}`;
}

function issueOf(run: Pick<RunRecord, 'stats'>): number {
	return run.stats?.resurrectCount ?? 0;
}

function isRunToken(token: string): boolean {
	return token.startsWith(RUN_TOKEN_PREFIX);
}

/** The run and issue a token was made for, or `undefined` for one that is not validly signed. */
function parseRunToken(token: string): { runId: string; issue: number } | undefined {
	const [runId, issueText, signature, ...rest] = token.slice(RUN_TOKEN_PREFIX.length).split('_');
	if (!runId || !issueText || !signature || rest.length > 0 || !/^\d+$/.test(issueText)) return undefined;
	const issue = Number(issueText);
	const given = Buffer.from(signature);
	const expected = Buffer.from(signatureOf(runId, issue));
	return given.length === expected.length && timingSafeEqual(given, expected) ? { runId, issue } : undefined;
}

/** As on the platform, which sets a run's token to expire an hour after the run ends
 * (`actor_commons.ts`). */
const VALID_AFTER_FINISH_MS = 60 * 60 * 1000;

/** Live run to its user and current issue: saves a registry read on every call a run makes. An entry
 * goes when its run ends or is deleted, so a finished run is always read afresh and its expiry checked. */
const liveRuns = new Map<string, { userId: string; issue: number }>();
let stopWatchingRuns: (() => void) | undefined;

function watchRuns(): void {
	stopWatchingRuns ??= getRegistries().runs.onChange((previous, next) => {
		if (previous && (!next || isTerminalJobStatus(next.status))) liveRuns.delete(previous.id);
	});
}

function isWithinValidity(finishedAt: string | undefined): boolean {
	return finishedAt !== undefined && Date.now() - Date.parse(finishedAt) <= VALID_AFTER_FINISH_MS;
}

/** The user of the run a token was issued for, unless the token has expired. A resurrection does not
 * cut an earlier life's token short: it lasts its own hour, as on the platform. */
async function ownerOf(runId: string, issue: number): Promise<string | undefined> {
	const live = liveRuns.get(runId);
	if (live?.issue === issue) return live.userId;
	const run = await getRegistries().runs.get(runId);
	if (!run) return undefined;
	const current = issueOf(run);
	if (issue < current) return isWithinValidity(run.finishedAtBeforeResurrect?.[issue]) ? run.userId : undefined;
	if (issue > current) return undefined;
	if (!isTerminalJobStatus(run.status)) {
		watchRuns();
		liveRuns.set(runId, { userId: run.userId, issue });
		return run.userId;
	}
	return isWithinValidity(run.finishedAt) ? run.userId : undefined;
}

/** The users of runs that made a call, kept current by the registry: a run makes its calls in bursts,
 * and reading its user from disk for each one more than doubled what a call costs. */
const users = new Map<string, UserRecord>();
let stopWatchingUsers: (() => void) | undefined;

async function userOf(userId: string): Promise<UserRecord | null> {
	const known = users.get(userId);
	if (known) return known;
	stopWatchingUsers ??= getRegistries().users.onChange((previous, next) => {
		const id = (next ?? previous)?.id;
		if (!id || !users.has(id)) return;
		if (next) users.set(id, next);
		else users.delete(id);
	});
	const user = await getRegistries().users.get(userId);
	if (user) users.set(userId, user);
	return user;
}

export interface TokenHolder {
	user: UserRecord;
	/** Set when the token is a run's own. */
	runId?: string;
}

/**
 * Who a presented token belongs to. `null` for a run token that is forged, expired, or whose run is
 * gone. Any other token always has a user, created on first sight (`getOrCreateUserForToken`).
 */
export async function resolveToken(token: string): Promise<TokenHolder | null> {
	if (!isRunToken(token)) return { user: await getOrCreateUserForToken(token) };
	const parsed = parseRunToken(token);
	const userId = parsed ? await ownerOf(parsed.runId, parsed.issue) : undefined;
	const user = userId ? await userOf(userId) : null;
	return user ? { user, runId: parsed!.runId } : null;
}

/** Test-only. Never call this from runtime code. */
export function resetRunTokensForTests(): void {
	liveRuns.clear();
	stopWatchingRuns?.();
	stopWatchingRuns = undefined;
	users.clear();
	stopWatchingUsers?.();
	stopWatchingUsers = undefined;
}
