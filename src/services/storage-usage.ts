/**
 * A run's storage operations - dataset, key-value store and request queue reads and writes - estimated
 * from the storage API calls its container makes (`actor-driver.md`'s "Run usage estimate"). This file is
 * the whole estimate: which call is how many operations, what an operation costs, and the counts per run.
 * `api/storage-usage-interceptor.ts` feeds it; `run-usage.ts` reads it.
 *
 * Both the counting rules and the prices are the platform's own (`apify-core`), each rule naming the
 * code it mirrors. The platform counts per caller - calls made with the run's own token - where this
 * counts per storage: a call from an Actor container goes to the run that owns the storage it touches.
 * A run's calls to a named storage, or to another run's storage, are therefore not counted.
 */
import type { RunRecord } from '../storage/entities.js';
import { getRegistries } from '../storage/registries.js';
import type { Registry } from '../storage/registry.js';
import { isTerminalJobStatus } from './job-status.js';

/** Named as the platform's chargeable services, so the figures sit in a run's `usage` as they do there. */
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
 * less per operation.
 */
export const STORAGE_OPERATION_PRICING: Record<StorageOperation, { label: string; usdPer1000: number }> = {
	DATASET_READS: { label: 'Dataset reads', usdPer1000: 0.0004 },
	DATASET_WRITES: { label: 'Dataset writes', usdPer1000: 0.005 },
	KEY_VALUE_STORE_READS: { label: 'Key-value store reads', usdPer1000: 0.005 },
	KEY_VALUE_STORE_WRITES: { label: 'Key-value store writes', usdPer1000: 0.05 },
	KEY_VALUE_STORE_LISTS: { label: 'Key-value store lists', usdPer1000: 0.05 },
	REQUEST_QUEUE_READS: { label: 'Request queue reads', usdPer1000: 0.004 },
	REQUEST_QUEUE_WRITES: { label: 'Request queue writes', usdPer1000: 0.01 },
};

/** Finer than the runtime's usual six decimals: a single dataset read is $0.0000004. */
export const STORAGE_USD_DECIMALS = 9;

export function storageOperationUsd(operation: StorageOperation, count: number): number {
	const usd = (count * STORAGE_OPERATION_PRICING[operation].usdPer1000) / 1000;
	return Number(usd.toFixed(STORAGE_USD_DECIMALS));
}

/** What the estimate needs of a finished request and its response to count it. */
export interface StorageCallExchange {
	query: Record<string, unknown>;
	/** The request body, parsed as JSON. */
	requestJson(): unknown;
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

function pushedItemCount({ requestJson }: StorageCallExchange): number {
	const body = requestJson();
	return Array.isArray(body) ? body.length : 1;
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
 * nothing: storage metadata, `HEAD` requests, deleting a request (counted there, never charged).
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

/** The counts of the runs that are live; a run's are written to its record when it ends, and dropped. */
const liveCounts = new Map<string, StorageOperationCounts>();

/** Bounds the two caches below; the oldest entry goes first, since a `Map` iterates in insertion order. */
const MAX_CACHED = 1000;

function cache<V>(map: Map<string, V>, key: string, value: V): void {
	if (!map.has(key) && map.size >= MAX_CACHED) map.delete(map.keys().next().value!);
	map.set(key, value);
}

/** Storage id to the run it is a default storage of, `null` for a storage that is not one. Never stale:
 * a storage's run is set at creation and ids are not reused. */
const runByStorage = new Map<string, string | null>();

/** The runs whose counts this process has already written to their record. */
const writtenRuns = new Map<string, true>();

/** Every change to the counts goes through here, one after another: a count never lands in the middle of
 * the write that ends its run. */
let pending: Promise<void> = Promise.resolve();

function enqueue(action: () => Promise<void>): Promise<void> {
	pending = pending
		.then(action)
		.catch((error: unknown) => console.error('Storage usage estimate failed to update:', error));
	return pending;
}

async function runOfStorage(storageId: string): Promise<string | null> {
	// A run's default storages are unnamed, so a `username~name` reference never leads to one.
	if (storageId.includes('~')) return null;
	const cached = runByStorage.get(storageId);
	if (cached !== undefined) return cached;
	const runId = (await getRegistries().storages.get(storageId))?.actRunId ?? null;
	cache(runByStorage, storageId, runId);
	return runId;
}

async function liveCountsOf(runId: string): Promise<StorageOperationCounts | undefined> {
	const counts = liveCounts.get(runId);
	if (counts) return counts;
	const run = await getRegistries().runs.get(runId);
	// A finished run's storage is only ever touched from another run's container, and on the platform
	// that is the other run's usage.
	if (!run || isTerminalJobStatus(run.status)) return undefined;
	// What a resurrected run had counted before it last ended.
	const seeded = { ...run.storageOperations };
	liveCounts.set(runId, seeded);
	return seeded;
}

/** Counts an answered call. Returns at once; the count lands a moment later, as it does on the platform. */
export function recordStorageCall(call: CountedStorageCall, count: number): void {
	if (count <= 0) return;
	void enqueue(async () => {
		const runId = call.runId ?? (await runOfStorage(call.storageId!));
		const counts = runId ? await liveCountsOf(runId) : undefined;
		if (counts) counts[call.operation] = (counts[call.operation] ?? 0) + count;
	});
}

/**
 * Called when a run ends: the counts are in memory until then. Writes them even when there are none, so
 * that a run nothing was counted for can be told from one that was never watched.
 */
export function persistStorageOperations(runs: Registry<RunRecord>, runId: string): Promise<void> {
	return enqueue(async () => {
		const counts = liveCounts.get(runId);
		// A run's end reaches here more than once; nothing is new after the first time.
		if (!counts && writtenRuns.has(runId)) return;
		const run = await runs.get(runId);
		// Nothing to write for a run deleted meanwhile, or one an earlier process already wrote.
		if (run && (counts || !run.storageOperations)) {
			await runs.update(runId, (current) =>
				current ? { ...current, storageOperations: counts ?? current.storageOperations ?? {} } : current,
			);
		}
		liveCounts.delete(runId);
		cache(writtenRuns, runId, true);
	});
}

/**
 * The run's storage operations so far. `undefined` for a run that ended before the runtime counted any -
 * zeros there would read as "free" rather than "unknown".
 */
export function storageOperationsOf(
	run: Pick<RunRecord, 'id' | 'status' | 'stats' | 'storageOperations'>,
): Record<StorageOperation, number> | undefined {
	// A run that is live was started by this process, so every call it made was seen.
	const counted =
		liveCounts.get(run.id) ?? run.storageOperations ?? (isTerminalJobStatus(run.status) ? undefined : {});
	if (!counted) return undefined;
	const counts = {} as Record<StorageOperation, number>;
	for (const operation of STORAGE_OPERATIONS) counts[operation] = counted[operation] ?? 0;
	// Storing a run's input is a write of the platform's own, made before the run exists to make any
	// call, and put on the run by hand (`actor_jobs.server.ts`'s "usage counting hack").
	if (run.stats?.inputBodyLen) counts.KEY_VALUE_STORE_WRITES += 1;
	return counts;
}

/** Resolves once every call recorded so far has been counted. */
export function storageOperationsSettled(): Promise<void> {
	return pending;
}

/** Test-only. Never call this from runtime code. */
export function resetStorageUsageForTests(): void {
	liveCounts.clear();
	runByStorage.clear();
	writtenRuns.clear();
	pending = Promise.resolve();
}
