/** The storage usage estimate's counting rules and prices, without a server. */
import { describe, expect, it } from 'vitest';

import {
	matchStorageCall,
	storageOperationsOf,
	storageOperationUsd,
	STORAGE_OPERATIONS,
	type StorageCallExchange,
} from '../../src/services/storage-usage.js';

type ExchangeOverrides = Partial<Omit<StorageCallExchange, 'requestJson' | 'responseHeader'>> & {
	headers?: Record<string, string>;
	request?: unknown;
};

function counted(method: string, path: string, overrides: ExchangeOverrides = {}) {
	const { headers = {}, request, ...rest } = overrides;
	const call = matchStorageCall(method, path);
	if (!call) return undefined;
	const count = call.count({
		query: {},
		requestJson: () => request,
		responseBody: undefined,
		responseHeader: (name) => headers[name],
		...rest,
	});
	return { operation: call.operation, count };
}

describe('storage usage: counting rules', () => {
	it('counts a dataset write per pushed item', () => {
		expect(counted('POST', '/datasets/ds1/items', { request: [{ a: 1 }, { a: 2 }, { a: 3 }] })).toEqual({
			operation: 'DATASET_WRITES',
			count: 3,
		});
		expect(counted('POST', '/datasets/ds1/items', { request: { a: 1 } })?.count).toBe(1);
	});

	it('counts a dataset read per stored item the page covers', () => {
		const headers = { 'x-apify-pagination-total': '10' };
		expect(counted('GET', '/datasets/ds1/items', { headers })).toEqual({ operation: 'DATASET_READS', count: 10 });
		expect(counted('GET', '/datasets/ds1/items', { headers, query: { limit: '4' } })?.count).toBe(4);
		expect(counted('GET', '/datasets/ds1/items', { headers, query: { offset: '8', limit: '4' } })?.count).toBe(2);
		expect(counted('GET', '/datasets/ds1/items', { headers, query: { offset: '50' } })?.count).toBe(0);
		// `limit=0` is no limit, as on the platform.
		expect(counted('GET', '/datasets/ds1/items', { headers, query: { limit: '0' } })?.count).toBe(10);
	});

	it('counts a key-value store read, write, or list per call, and a delete as a write', () => {
		expect(counted('GET', '/key-value-stores/kv1/records/INPUT')).toEqual({
			operation: 'KEY_VALUE_STORE_READS',
			count: 1,
		});
		for (const method of ['PUT', 'POST', 'DELETE']) {
			expect(counted(method, '/key-value-stores/kv1/records/OUTPUT')).toEqual({
				operation: 'KEY_VALUE_STORE_WRITES',
				count: 1,
			});
		}
		expect(counted('GET', '/key-value-stores/kv1/keys')).toEqual({ operation: 'KEY_VALUE_STORE_LISTS', count: 1 });
	});

	it('counts request queue operations per request touched', () => {
		const queue = '/request-queues/rq1';
		const items = { data: { items: [{}, {}, {}] } };
		expect(counted('POST', `${queue}/requests`)).toEqual({ operation: 'REQUEST_QUEUE_WRITES', count: 1 });
		expect(
			counted('POST', `${queue}/requests/batch`, {
				responseBody: { data: { processedRequests: [{}, {}], unprocessedRequests: [{}] } },
			}),
		).toEqual({ operation: 'REQUEST_QUEUE_WRITES', count: 2 });
		expect(counted('GET', `${queue}/requests`, { responseBody: items })).toEqual({
			operation: 'REQUEST_QUEUE_READS',
			count: 3,
		});
		expect(counted('GET', `${queue}/head`, { responseBody: items })).toEqual({
			operation: 'REQUEST_QUEUE_READS',
			count: 3,
		});
		expect(counted('POST', `${queue}/head/lock`, { responseBody: items })).toEqual({
			operation: 'REQUEST_QUEUE_WRITES',
			count: 3,
		});
		expect(counted('POST', `${queue}/requests/unlock`, { responseBody: { data: { unlockedCount: 5 } } })).toEqual({
			operation: 'REQUEST_QUEUE_WRITES',
			count: 5,
		});
		expect(counted('GET', `${queue}/requests/req1`)).toEqual({ operation: 'REQUEST_QUEUE_READS', count: 1 });
		expect(counted('PUT', `${queue}/requests/req1`)).toEqual({ operation: 'REQUEST_QUEUE_WRITES', count: 1 });
		expect(counted('PUT', `${queue}/requests/req1/lock`)).toEqual({ operation: 'REQUEST_QUEUE_WRITES', count: 1 });
		expect(counted('DELETE', `${queue}/requests/req1/lock`)).toEqual({
			operation: 'REQUEST_QUEUE_WRITES',
			count: 1,
		});
	});

	it('does not count what the platform does not charge', () => {
		for (const [method, path] of [
			['GET', '/datasets/ds1'],
			['PUT', '/datasets/ds1'],
			['DELETE', '/key-value-stores/kv1'],
			['GET', '/datasets'],
			['HEAD', '/datasets/ds1/items'],
			['HEAD', '/key-value-stores/kv1/records/INPUT'],
			['GET', '/datasets/ds1/statistics'],
			['DELETE', '/request-queues/rq1/requests/req1'],
			['DELETE', '/request-queues/rq1/requests/batch'],
			['GET', '/actor-runs/run1'],
			['POST', '/actor-runs/run1/charge'],
		] as const) {
			expect(matchStorageCall(method, path), `${method} ${path}`).toBeUndefined();
		}
	});

	it('names the storage, or the run for a default-storage alias', () => {
		expect(matchStorageCall('GET', '/key-value-stores/kv1/keys')).toMatchObject({ storageId: 'kv1' });
		expect(matchStorageCall('GET', '/key-value-stores/me~named/keys/')).toMatchObject({ storageId: 'me~named' });
		const viaRun = matchStorageCall('POST', '/actor-runs/run1/dataset/items');
		expect(viaRun).toMatchObject({ runId: 'run1', operation: 'DATASET_WRITES' });
		expect(viaRun?.storageId).toBeUndefined();
		expect(matchStorageCall('GET', '/actor-runs/run1/request-queue/head')).toMatchObject({
			runId: 'run1',
			operation: 'REQUEST_QUEUE_READS',
		});
	});
});

describe('storage usage: prices', () => {
	it('prices a thousand of each operation at the Starter plan', () => {
		expect(Object.fromEntries(STORAGE_OPERATIONS.map((op) => [op, storageOperationUsd(op, 1000)]))).toEqual({
			DATASET_READS: 0.0004,
			DATASET_WRITES: 0.005,
			KEY_VALUE_STORE_READS: 0.005,
			KEY_VALUE_STORE_WRITES: 0.05,
			KEY_VALUE_STORE_LISTS: 0.05,
			REQUEST_QUEUE_READS: 0.004,
			REQUEST_QUEUE_WRITES: 0.01,
		});
	});

	it('keeps the price of a single operation exact', () => {
		expect(storageOperationUsd('DATASET_READS', 1)).toBe(0.0000004);
		expect(storageOperationUsd('DATASET_READS', 3)).toBe(0.0000012);
		expect(storageOperationUsd('KEY_VALUE_STORE_WRITES', 2)).toBe(0.0001);
	});
});

describe('storage usage: a run that made no call', () => {
	const zeros = Object.fromEntries(STORAGE_OPERATIONS.map((op) => [op, 0]));

	it('has counted nothing while it is live, plus the write that stored its input', () => {
		expect(storageOperationsOf({ id: 'live-run', status: 'RUNNING' })).toEqual(zeros);
		expect(storageOperationsOf({ id: 'live-run', status: 'RUNNING', stats: { inputBodyLen: 2 } })).toEqual({
			...zeros,
			KEY_VALUE_STORE_WRITES: 1,
		});
	});

	it('reads what was written to its record once it has ended', () => {
		expect(
			storageOperationsOf({ id: 'ended-run', status: 'SUCCEEDED', storageOperations: { DATASET_WRITES: 7 } }),
		).toEqual({ ...zeros, DATASET_WRITES: 7 });
	});

	it('is unknown, not zero, when it ended with nothing written to its record', () => {
		expect(storageOperationsOf({ id: 'old-run', status: 'SUCCEEDED', stats: { inputBodyLen: 2 } })).toBeUndefined();
	});
});
