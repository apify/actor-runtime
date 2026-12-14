/**
 * PROTOTYPE - a run's storage operations and what they would cost, estimated from the storage API calls
 * its container makes. An interceptor: it changes no request and no response, it only counts, and only
 * while switched on (`ACTOR_RUNTIME_STORAGE_USAGE_ESTIMATE=1`). Nothing else in the runtime reads it.
 *
 * Both the counting rules and the prices are the platform's own (`apify-core`), each rule naming the
 * code it mirrors. What a run is shown there is its `platformUsage`, which is counted per caller - calls
 * made with the run's own token - so the same line is drawn here: only calls from an Actor container.
 *
 * Known gaps: a call is attributed to the run that owns the storage it touches, so a run's calls to a
 * named storage or to another run's storage are not counted; timed storage and data transfer are not
 * estimated at all; the counts are in memory and do not survive a restart.
 */
import type { NextFunction, Request, RequestHandler, Response, Router } from 'express';

import { CONTAINER_API_ALIAS } from '../config.js';
import { getOwnedRun } from '../services/runs.js';
import type { RunRecord } from '../storage/entities.js';
import { getRegistries } from '../storage/registries.js';
import { requireUser } from './auth.js';
import { sendData } from './envelope.js';
import { recordNotFound } from './errors.js';
import { h, queryString } from './handler.js';

// ---------------------------------------------------------------------------------------------------
// The estimate itself: which API call is how many operations, and what an operation costs. Pure - no
// Express, no runtime state - so it can be lifted out as it is.
// ---------------------------------------------------------------------------------------------------

/** Named as the platform's chargeable services, so the figures line up with a run's `usage`. */
export const STORAGE_OPERATIONS = [
	'DATASET_READS',
	'DATASET_WRITES',
	'KEY_VALUE_STORE_READS',
	'KEY_VALUE_STORE_WRITES',
	'KEY_VALUE_STORE_LISTS',
	'REQUEST_QUEUE_READS',
	'REQUEST_QUEUE_WRITES',
] as const;

export type StorageOperation = (typeof STORAGE_OPERATIONS)[number];
export type StorageOperationCounts = Partial<Record<StorageOperation, number>>;

/**
 * USD per 1,000 operations on the Starter plan, the lowest paid subscription tier - `STARTER_PLAN` in
 * `apify-core`'s `finances/src/subscription_plans.ts`, and https://apify.com/pricing. Higher tiers pay
 * less per operation, so this is the upper bound among paid plans.
 */
const OPERATIONS: Record<StorageOperation, { label: string; usdPer1000: number }> = {
	DATASET_READS: { label: 'Dataset reads', usdPer1000: 0.0004 },
	DATASET_WRITES: { label: 'Dataset writes', usdPer1000: 0.005 },
	KEY_VALUE_STORE_READS: { label: 'Key-value store reads', usdPer1000: 0.005 },
	KEY_VALUE_STORE_WRITES: { label: 'Key-value store writes', usdPer1000: 0.05 },
	KEY_VALUE_STORE_LISTS: { label: 'Key-value store lists', usdPer1000: 0.05 },
	REQUEST_QUEUE_READS: { label: 'Request queue reads', usdPer1000: 0.004 },
	REQUEST_QUEUE_WRITES: { label: 'Request queue writes', usdPer1000: 0.01 },
};

export const STORAGE_USAGE_ESTIMATE_NOTICE =
	'This is only an estimate: storage operations are counted from the API calls the run made and priced ' +
	'for the lowest paid subscription tier (Starter). Nothing is billed.';

/** What the estimator needs of a finished request and its response to count it. */
export interface StorageCallExchange {
	query: Record<string, unknown>;
	/** The raw request body. */
	requestBody: Buffer;
	/** The JSON value the API answered with, `undefined` when the answer was not JSON. */
	responseBody: unknown;
	responseHeader(name: string): string | undefined;
}

type StorageKind = 'dataset' | 'keyValueStore' | 'requestQueue';

interface CountingRule {
	method: string;
	/** The path below the storage, e.g. `/items`. */
	path: RegExp;
	operation: StorageOperation;
	count(exchange: StorageCallExchange): number;
}

const one = (): number => 1;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The length of `data.<field>` in a `{ data: { ... } }` answer. */
function dataListLength(field: string): (exchange: StorageCallExchange) => number {
	return ({ responseBody }) => {
		const data = isRecord(responseBody) ? responseBody.data : undefined;
		const list = isRecord(data) ? data[field] : undefined;
		return Array.isArray(list) ? list.length : 0;
	};
}

function pushedItemCount({ requestBody }: StorageCallExchange): number {
	try {
		const body: unknown = JSON.parse(requestBody.toString('utf8'));
		return Array.isArray(body) ? body.length : 1;
	} catch {
		return 0;
	}
}

/** The stored items the requested page covers, whatever the answer then left out of them. */
function pagedItemCount({ query, responseHeader }: StorageCallExchange): number {
	const total = Number(responseHeader('x-apify-pagination-total'));
	if (!Number.isFinite(total)) return 0;
	const offset = Math.max(0, Number(query.offset) || 0);
	// No limit, or `0`, is the whole dataset from the offset on.
	const limit = Number(query.limit) > 0 ? Number(query.limit) : Infinity;
	return Math.max(0, Math.min(total - offset, limit));
}

/**
 * What each storage endpoint adds to a run's usage on the platform. An endpoint that is not here adds
 * nothing: storage metadata, `HEAD` requests, deleting a request (counted, never charged).
 */
const COUNTING_RULES: Record<StorageKind, CountingRule[]> = {
	dataset: [
		// One write per item (`dataset_handler.ts: insertBatch`); a batch the schema rejects stores none.
		{ method: 'POST', path: /^\/items$/, operation: 'DATASET_WRITES', count: pushedItemCount },
		// One read per stored item read, before `clean`, `skipEmpty` or `fields` drop any
		// (`dataset_items.ts: DatasetItemsStream._read`).
		{ method: 'GET', path: /^\/items$/, operation: 'DATASET_READS', count: pagedItemCount },
	],
	keyValueStore: [
		// Counted once the record was sent (`api_key_value_stores.ts: countRecordRead`); a miss is free.
		{ method: 'GET', path: /^\/records\/[^/]+$/, operation: 'KEY_VALUE_STORE_READS', count: one },
		{ method: 'PUT', path: /^\/records\/[^/]+$/, operation: 'KEY_VALUE_STORE_WRITES', count: one },
		{ method: 'POST', path: /^\/records\/[^/]+$/, operation: 'KEY_VALUE_STORE_WRITES', count: one },
		// A delete is a write on the run's usage, whether or not the key existed
		// (`key_value_store_handler.ts: deleteRecord`).
		{ method: 'DELETE', path: /^\/records\/[^/]+$/, operation: 'KEY_VALUE_STORE_WRITES', count: one },
		// One per call, however many keys come back (`api_key_value_stores.ts: listStoreKeys`).
		{ method: 'GET', path: /^\/keys$/, operation: 'KEY_VALUE_STORE_LISTS', count: one },
	],
	requestQueue: [
		// Counted before the queue finds the request is already there, so a duplicate costs the same
		// (`request_queue_service.ts: _addOrUpdateRequest`).
		{ method: 'POST', path: /^\/requests$/, operation: 'REQUEST_QUEUE_WRITES', count: one },
		{
			method: 'POST',
			path: /^\/requests\/batch$/,
			operation: 'REQUEST_QUEUE_WRITES',
			count: dataListLength('processedRequests'),
		},
		// One read per request returned (`request_queue_request_streams.ts`, `queue_head.ts`).
		{ method: 'GET', path: /^\/requests$/, operation: 'REQUEST_QUEUE_READS', count: dataListLength('items') },
		{ method: 'GET', path: /^\/head$/, operation: 'REQUEST_QUEUE_READS', count: dataListLength('items') },
		// One write per request locked; handing them out is not also a read
		// (`request_queue_service.ts: queueHeadLock`).
		{ method: 'POST', path: /^\/head\/lock$/, operation: 'REQUEST_QUEUE_WRITES', count: dataListLength('items') },
		{
			method: 'POST',
			path: /^\/requests\/unlock$/,
			operation: 'REQUEST_QUEUE_WRITES',
			count: ({ responseBody }) => {
				const data = isRecord(responseBody) ? responseBody.data : undefined;
				return isRecord(data) && typeof data.unlockedCount === 'number' ? data.unlockedCount : 0;
			},
		},
		// Prolonging a lock and releasing one are a write each. The platform skips the write when the
		// lock was no longer held, which the answer does not say - so that case is overcounted here.
		{ method: 'PUT', path: /^\/requests\/[^/]+\/lock$/, operation: 'REQUEST_QUEUE_WRITES', count: one },
		{ method: 'DELETE', path: /^\/requests\/[^/]+\/lock$/, operation: 'REQUEST_QUEUE_WRITES', count: one },
		{ method: 'GET', path: /^\/requests\/[^/]+$/, operation: 'REQUEST_QUEUE_READS', count: one },
		{ method: 'PUT', path: /^\/requests\/[^/]+$/, operation: 'REQUEST_QUEUE_WRITES', count: one },
	],
};

const STORAGE_KINDS: Record<string, StorageKind> = {
	datasets: 'dataset',
	dataset: 'dataset',
	'key-value-stores': 'keyValueStore',
	'key-value-store': 'keyValueStore',
	'request-queues': 'requestQueue',
	'request-queue': 'requestQueue',
};

const STORAGE_PATH =
	/^\/(?:(datasets|key-value-stores|request-queues)\/([^/]+)|actor-runs\/([^/]+)\/(dataset|key-value-store|request-queue))(\/.+?)\/?$/;

/** A storage API call the platform counts, and where it points. */
export interface CountedStorageCall {
	operation: StorageOperation;
	/** The storage as the path names it; absent when the path names a run's default storage instead. */
	storageId?: string;
	runId?: string;
	/** How many operations the call was, once it has been answered successfully. */
	count(exchange: StorageCallExchange): number;
}

/** `path` is the API path below `/v2`. `undefined` for a call the platform does not count. */
export function matchStorageCall(method: string, path: string): CountedStorageCall | undefined {
	const match = STORAGE_PATH.exec(path);
	if (!match) return undefined;
	const [, collection, storageId, runId, alias, operationPath] = match;
	const kind = STORAGE_KINDS[(collection ?? alias)!]!;
	const rule = COUNTING_RULES[kind].find((r) => r.method === method && r.path.test(operationPath!));
	if (!rule) return undefined;
	return {
		operation: rule.operation,
		count: rule.count,
		...(storageId !== undefined ? { storageId } : { runId }),
	};
}

export interface StorageUsageEstimate {
	/** Always `true`; in the payload so that the figures are never read as measured. */
	estimate: true;
	notice: string;
	/** `false` when the estimator was not on for the run's whole life: the counts are then a lower bound. */
	complete: boolean;
	usage: Record<StorageOperation, number>;
	usageUsd: Record<StorageOperation, number>;
	usageTotalUsd: number;
}

/** A single dataset read is $0.0000004, below what the runtime otherwise rounds USD to. */
function roundUsd(value: number): number {
	return Number(value.toFixed(9));
}

export function priceStorageOperations(counts: StorageOperationCounts, complete = true): StorageUsageEstimate {
	const usage = {} as Record<StorageOperation, number>;
	const usageUsd = {} as Record<StorageOperation, number>;
	let total = 0;
	for (const operation of STORAGE_OPERATIONS) {
		usage[operation] = counts[operation] ?? 0;
		usageUsd[operation] = roundUsd((usage[operation] * OPERATIONS[operation].usdPer1000) / 1000);
		total += usageUsd[operation];
	}
	return {
		estimate: true,
		notice: STORAGE_USAGE_ESTIMATE_NOTICE,
		complete,
		usage,
		usageUsd,
		usageTotalUsd: roundUsd(total),
	};
}

/** The table a run's usage shows on the platform, with the same three decimals. */
export function formatStorageUsageEstimate(estimate: StorageUsageEstimate): string {
	const rows = STORAGE_OPERATIONS.map((operation) => [
		OPERATIONS[operation].label,
		String(estimate.usage[operation]),
		`$${estimate.usageUsd[operation].toFixed(3)}`,
	]);
	rows.push(['Total', '', `$${estimate.usageTotalUsd.toFixed(3)}`]);
	const widths = [0, 1, 2].map((column) => Math.max(...rows.map((row) => row[column]!.length)));
	const lines = rows.map(([label, count, usd]) =>
		[label!.padEnd(widths[0]!), count!.padStart(widths[1]!), usd!.padStart(widths[2]!)].join('  '),
	);
	return [
		'Storage operations - ESTIMATE at the lowest paid subscription tier (Starter)',
		'',
		...lines,
		'',
		STORAGE_USAGE_ESTIMATE_NOTICE,
		...(estimate.complete
			? []
			: ['The estimator was not switched on for the whole run, so the counts are a lower bound.']),
		'',
	].join('\n');
}

// ---------------------------------------------------------------------------------------------------
// The runtime side: the on/off switch, the interceptor and the per-run counts.
// ---------------------------------------------------------------------------------------------------

function switchedOnByEnv(): boolean {
	return ['1', 'true'].includes(process.env.ACTOR_RUNTIME_STORAGE_USAGE_ESTIMATE?.trim().toLowerCase() ?? '');
}

/** When counting began; `undefined` while off. A run that started before it has calls nobody counted. */
let enabledSince: number | undefined = switchedOnByEnv() ? Date.now() : undefined;

export function isStorageUsageEstimatorEnabled(): boolean {
	return enabledSince !== undefined;
}

export function setStorageUsageEstimatorEnabled(enabled: boolean): void {
	if (enabled === isStorageUsageEstimatorEnabled()) return;
	enabledSince = enabled ? Date.now() : undefined;
}

/** Bounds both maps below; the oldest entry goes first, since a `Map` iterates in insertion order. */
const MAX_ENTRIES = 1000;

function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
	if (!map.has(key) && map.size >= MAX_ENTRIES) map.delete(map.keys().next().value!);
	map.set(key, value);
}

const countsByRun = new Map<string, StorageOperationCounts>();

/** Storage id to the run it is a default storage of, `null` for a storage that is not one. Never stale:
 * a storage's run is set at creation and ids are not reused. */
const runByStorage = new Map<string, string | null>();

/** Counts land after the response is out, as on the platform; a reader waits for the ones in flight. */
let recording: Promise<void> = Promise.resolve();

/** Test-only. Never call this from runtime code. */
export function resetStorageUsageEstimatorForTests(): void {
	enabledSince = switchedOnByEnv() ? Date.now() : undefined;
	countsByRun.clear();
	runByStorage.clear();
	recording = Promise.resolve();
}

async function runOfStorage(storageId: string): Promise<string | null> {
	// A run's default storages are unnamed, so a `username~name` reference never leads to one.
	if (storageId.includes('~')) return null;
	const cached = runByStorage.get(storageId);
	if (cached !== undefined) return cached;
	const runId = (await getRegistries().storages.get(storageId))?.actRunId ?? null;
	setBounded(runByStorage, storageId, runId);
	return runId;
}

async function record(call: CountedStorageCall, count: number): Promise<void> {
	const runId = call.runId ?? (await runOfStorage(call.storageId!));
	if (!runId) return;
	const counts = countsByRun.get(runId) ?? {};
	counts[call.operation] = (counts[call.operation] ?? 0) + count;
	setBounded(countsByRun, runId, counts);
}

/**
 * Every Actor container is given the API under the `apify-api` name and callers on the host use another,
 * so the `Host` header is what tells a run's own call from one made from outside - the runtime's
 * stand-in for the run token the platform goes by.
 */
function isFromActorContainer(req: Request): boolean {
	return req.hostname === CONTAINER_API_ALIAS;
}

/** An estimate is never worth a failed request, let alone a crashed process. */
function safely(what: string, action: () => void): void {
	try {
		action();
	} catch (error) {
		console.error(`Storage usage estimator failed to ${what}:`, error);
	}
}

function observe(req: Request, res: Response): void {
	if (!isFromActorContainer(req)) return;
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
				requestBody: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
				responseBody,
				responseHeader: (name) => {
					const value = res.getHeader(name);
					return value === undefined ? undefined : String(value);
				},
			});
			if (count <= 0) return;
			recording = recording
				.then(() => record(call, count))
				.catch((error: unknown) => console.error('Storage usage estimator failed to record a call:', error));
		});
	});
}

/** Mounted on the `/v2` router behind `auth()`. A no-op while the estimator is off. */
export function storageUsageEstimator(): RequestHandler {
	return (req: Request, res: Response, next: NextFunction) => {
		if (isStorageUsageEstimatorEnabled()) safely('observe a call', () => observe(req, res));
		next();
	};
}

export async function storageUsageEstimateFor(
	run: Pick<RunRecord, 'id' | 'startedAt' | 'stats'>,
): Promise<StorageUsageEstimate> {
	await recording;
	const counts = { ...countsByRun.get(run.id) };
	// Storing a run's input is a write of the platform's own, made before the run exists to make any
	// call, and put on the run by hand (`actor_jobs.server.ts`'s "usage counting hack").
	if (run.stats?.inputBodyLen) counts.KEY_VALUE_STORE_WRITES = (counts.KEY_VALUE_STORE_WRITES ?? 0) + 1;
	const complete = enabledSince !== undefined && enabledSince <= Date.parse(run.startedAt);
	return priceStorageOperations(counts, complete);
}

/** `GET /actor-runtime/storage-usage/:runId` - the run's estimate, as JSON or, with `?format=text`, as a table. */
export function mountStorageUsageEstimate(router: Router): void {
	router.get(
		'/storage-usage/:runId',
		h(async (req, res) => {
			const run = await getOwnedRun(requireUser(req).id, req.params.runId as string);
			if (!run) throw recordNotFound();
			const estimate = await storageUsageEstimateFor(run);
			if (queryString(req, 'format') === 'text') {
				res.type('text/plain').send(formatStorageUsageEstimate(estimate));
				return;
			}
			sendData(res, { runId: run.id, enabled: isStorageUsageEstimatorEnabled(), ...estimate });
		}),
	);
}
