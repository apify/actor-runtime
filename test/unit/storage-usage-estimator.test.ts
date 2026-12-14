/** The storage usage estimator's counting rules and prices, without a server. */
import { describe, expect, it } from 'vitest';

import {
	formatStorageUsageEstimate,
	matchStorageCall,
	priceStorageOperations,
	type StorageCallExchange,
} from '../../src/api/storage-usage-estimator.js';

function exchange(overrides: Partial<StorageCallExchange> & { headers?: Record<string, string> } = {}) {
	const { headers = {}, ...rest } = overrides;
	return {
		query: {},
		requestBody: Buffer.alloc(0),
		responseBody: undefined,
		responseHeader: (name: string) => headers[name],
		...rest,
	};
}

function counted(method: string, path: string, overrides?: Parameters<typeof exchange>[0]) {
	const call = matchStorageCall(method, path);
	return call ? { operation: call.operation, count: call.count(exchange(overrides)) } : undefined;
}

const json = (value: unknown) => Buffer.from(JSON.stringify(value));

describe('storage usage estimator: counting rules', () => {
	it('counts a dataset write per pushed item', () => {
		expect(counted('POST', '/datasets/ds1/items', { requestBody: json([{ a: 1 }, { a: 2 }, { a: 3 }]) })).toEqual({
			operation: 'DATASET_WRITES',
			count: 3,
		});
		expect(counted('POST', '/datasets/ds1/items', { requestBody: json({ a: 1 }) })?.count).toBe(1);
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

	it('counts a key-value store read, write or list per call, and a delete as a write', () => {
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

describe('storage usage estimator: prices', () => {
	it('prices every operation at the Starter plan', () => {
		const thousandOfEach = priceStorageOperations({
			DATASET_READS: 1000,
			DATASET_WRITES: 1000,
			KEY_VALUE_STORE_READS: 1000,
			KEY_VALUE_STORE_WRITES: 1000,
			KEY_VALUE_STORE_LISTS: 1000,
			REQUEST_QUEUE_READS: 1000,
			REQUEST_QUEUE_WRITES: 1000,
		});
		expect(thousandOfEach.usageUsd).toEqual({
			DATASET_READS: 0.0004,
			DATASET_WRITES: 0.005,
			KEY_VALUE_STORE_READS: 0.005,
			KEY_VALUE_STORE_WRITES: 0.05,
			KEY_VALUE_STORE_LISTS: 0.05,
			REQUEST_QUEUE_READS: 0.004,
			REQUEST_QUEUE_WRITES: 0.01,
		});
		expect(thousandOfEach.usageTotalUsd).toBe(0.1244);
	});

	it('keeps a single operation exact, zeroes what was not counted, and always says it is an estimate', () => {
		const estimate = priceStorageOperations({
			KEY_VALUE_STORE_READS: 2,
			KEY_VALUE_STORE_WRITES: 2,
			DATASET_READS: 1,
		});
		expect(estimate.usage).toEqual({
			DATASET_READS: 1,
			DATASET_WRITES: 0,
			KEY_VALUE_STORE_READS: 2,
			KEY_VALUE_STORE_WRITES: 2,
			KEY_VALUE_STORE_LISTS: 0,
			REQUEST_QUEUE_READS: 0,
			REQUEST_QUEUE_WRITES: 0,
		});
		expect(estimate.usageUsd.DATASET_READS).toBe(0.0000004);
		expect(estimate.usageUsd.KEY_VALUE_STORE_WRITES).toBe(0.0001);
		expect(estimate.usageTotalUsd).toBe(0.0001104);
		expect(estimate.estimate).toBe(true);
		expect(estimate.notice).toMatch(/only an estimate/);
		expect(estimate.notice).toMatch(/lowest paid subscription tier/);
	});

	it('renders the platform usage table, labelled as an estimate', () => {
		const text = formatStorageUsageEstimate(
			priceStorageOperations({ KEY_VALUE_STORE_READS: 2, KEY_VALUE_STORE_WRITES: 2 }),
		);
		expect(text.split('\n')).toEqual([
			'Storage operations - ESTIMATE at the lowest paid subscription tier (Starter)',
			'',
			'Dataset reads           0  $0.000',
			'Dataset writes          0  $0.000',
			'Key-value store reads   2  $0.000',
			'Key-value store writes  2  $0.000',
			'Key-value store lists   0  $0.000',
			'Request queue reads     0  $0.000',
			'Request queue writes    0  $0.000',
			'Total                      $0.000',
			'',
			'This is only an estimate: storage operations are counted from the API calls the run made and priced ' +
				'for the lowest paid subscription tier (Starter). Nothing is billed.',
			'',
		]);
		expect(formatStorageUsageEstimate(priceStorageOperations({}, false))).toMatch(/counts are a lower bound/);
	});
});
