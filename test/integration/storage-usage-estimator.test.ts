/**
 * The storage usage estimator over the real HTTP server: what it counts for a run, what it leaves out,
 * and that switching it on changes no response.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import axios, { type AxiosResponse } from 'axios';

import {
	restartTrackingDriver,
	startTestServer,
	type RestartTrackingDriver,
	type TestServerHandle,
} from './helpers/test-server.js';
import {
	resetStorageUsageEstimatorForTests,
	setStorageUsageEstimatorEnabled,
	type StorageUsageEstimate,
} from '../../src/api/storage-usage-estimator.js';
import { getRegistries } from '../../src/storage/registries.js';
import { generateId } from '../../src/storage/ids.js';
import { recordTaggedBuild, updateActor } from '../../src/services/actors.js';
import type { BuildRecord } from '../../src/storage/entities.js';

const NO_USAGE = {
	DATASET_READS: 0,
	DATASET_WRITES: 0,
	KEY_VALUE_STORE_READS: 0,
	KEY_VALUE_STORE_WRITES: 0,
	KEY_VALUE_STORE_LISTS: 0,
	REQUEST_QUEUE_READS: 0,
	REQUEST_QUEUE_WRITES: 0,
};

interface LiveRun {
	id: string;
	defaultDatasetId: string;
	defaultKeyValueStoreId: string;
	defaultRequestQueueId: string;
}

describe('storage usage estimator', () => {
	let server: TestServerHandle;
	let driver: RestartTrackingDriver;

	beforeEach(async () => {
		resetStorageUsageEstimatorForTests();
		driver = restartTrackingDriver();
		server = await startTestServer(driver);
	});

	afterEach(async () => {
		// Finished, not just resolved: a run still wrapping up would outlive the storage it writes to.
		for (const started of driver.startCalls) {
			started.resolve({ exitCode: 0, timedOut: false });
			await server.client.run(started.ctx.runId).waitForFinish({ waitSecs: 5 });
		}
		await server.close();
		resetStorageUsageEstimatorForTests();
	});

	async function startRun(input?: unknown): Promise<LiveRun> {
		const created = await server.client.actors().create({ name: `estimated-${generateId().toLowerCase()}` });
		const actor = (await getRegistries().actors.get(created.id))!;
		const build: BuildRecord = {
			id: generateId(),
			userId: actor.userId,
			actorId: actor.id,
			versionNumber: '0.0',
			buildNumber: '0.0.1',
			tag: 'latest',
			status: 'SUCCEEDED',
			startedAt: new Date().toISOString(),
			finishedAt: new Date().toISOString(),
			imageId: 'fake-image:latest',
		};
		await getRegistries().builds.set(build.id, build);
		await updateActor(actor.id, (current) => recordTaggedBuild(current, 'latest', build.id, build.buildNumber));

		const run = await server.client.actor(actor.id).start(input);
		await driver.waitForStartCalls(driver.startCalls.length + 1);
		return run;
	}

	/** A call as a run's container makes it: to the API under its `apify-api` name. */
	function fromContainer(method: string, path: string, body?: unknown, contentType = 'application/json') {
		return call(method, path, body, { host: 'apify-api:3333', 'content-type': contentType });
	}

	function fromHost(method: string, path: string, body?: unknown) {
		return call(method, path, body, { 'content-type': 'application/json' });
	}

	function call(
		method: string,
		path: string,
		body: unknown,
		headers: Record<string, string>,
	): Promise<AxiosResponse> {
		return axios.request({
			method,
			url: `${server.baseUrl}/v2${path}`,
			data: body,
			headers: { ...headers, authorization: `Bearer ${server.token}` },
			validateStatus: () => true,
		});
	}

	async function estimateOf(runId: string): Promise<StorageUsageEstimate & { runId: string; enabled: boolean }> {
		const res = await fromHost('GET', `/actor-runtime/storage-usage/${runId}`);
		expect(res.status).toBe(200);
		return res.data.data;
	}

	it('counts the storage operations of a run from the calls its container makes', async () => {
		setStorageUsageEstimatorEnabled(true);
		const run = await startRun({ startUrl: 'https://example.com' });
		const dataset = `/datasets/${run.defaultDatasetId}`;
		const store = `/key-value-stores/${run.defaultKeyValueStoreId}`;
		const queue = `/request-queues/${run.defaultRequestQueueId}`;

		// Key-value store: 2 reads, 2 writes by the run (one more for the input the platform stored), 1 list.
		expect((await fromContainer('GET', `${store}/records/INPUT`)).data).toEqual({
			startUrl: 'https://example.com',
		});
		expect((await fromContainer('PUT', `${store}/records/OUTPUT`, { done: true })).status).toBe(201);
		expect((await fromContainer('GET', `${store}/records/OUTPUT`)).data).toEqual({ done: true });
		expect((await fromContainer('DELETE', `${store}/records/NEVER-THERE`)).status).toBe(204);
		expect((await fromContainer('GET', `${store}/keys`)).data.data.items).toHaveLength(2);

		// Dataset: 3 writes in one push, then 2 + 1 reads over two pages.
		expect((await fromContainer('POST', `${dataset}/items`, [{ n: 1 }, { n: 2 }, { n: 3 }])).status).toBe(201);
		expect((await fromContainer('GET', `${dataset}/items?limit=2`)).data).toHaveLength(2);
		expect((await fromContainer('GET', `${dataset}/items?offset=2`)).data).toHaveLength(1);

		// Request queue: 1 + 2 writes to add (the duplicate included), 3 reads for the head, 1 for a request,
		// 2 writes to lock two, 1 to mark one handled.
		const added = await fromContainer('POST', `${queue}/requests`, {
			url: 'https://example.com/1',
			uniqueKey: '1',
		});
		expect(added.status).toBe(201);
		const batch = await fromContainer('POST', `${queue}/requests/batch`, [
			{ url: 'https://example.com/1', uniqueKey: '1' },
			{ url: 'https://example.com/2', uniqueKey: '2' },
		]);
		expect(batch.data.data.processedRequests).toHaveLength(2);
		await fromContainer('POST', `${queue}/requests`, { url: 'https://example.com/3', uniqueKey: '3' });
		expect((await fromContainer('GET', `${queue}/head`)).data.data.items).toHaveLength(3);
		const requestId = added.data.data.requestId as string;
		expect((await fromContainer('GET', `${queue}/requests/${requestId}`)).data.data.uniqueKey).toBe('1');
		const locked = await fromContainer('POST', `${queue}/head/lock?limit=2&lockSecs=60`);
		expect(locked.data.data.items).toHaveLength(2);
		const handled = await fromContainer('PUT', `${queue}/requests/${requestId}`, {
			url: 'https://example.com/1',
			uniqueKey: '1',
			handledAt: new Date().toISOString(),
		});
		expect(handled.status).toBe(200);

		const estimate = await estimateOf(run.id);
		expect(estimate).toMatchObject({ runId: run.id, enabled: true, estimate: true, complete: true });
		expect(estimate.notice).toMatch(/only an estimate.*lowest paid subscription tier \(Starter\)/);
		expect(estimate.usage).toEqual({
			DATASET_READS: 3,
			DATASET_WRITES: 3,
			KEY_VALUE_STORE_READS: 2,
			KEY_VALUE_STORE_WRITES: 3,
			KEY_VALUE_STORE_LISTS: 1,
			REQUEST_QUEUE_READS: 4,
			REQUEST_QUEUE_WRITES: 7,
		});
		expect(estimate.usageUsd.KEY_VALUE_STORE_WRITES).toBe(0.00015);
		expect(estimate.usageUsd.REQUEST_QUEUE_WRITES).toBe(0.00007);
		expect(estimate.usageTotalUsd).toBe(0.0003122);

		const text = await fromHost('GET', `/actor-runtime/storage-usage/${run.id}?format=text`);
		expect(text.headers['content-type']).toMatch(/^text\/plain/);
		expect(text.data).toContain('ESTIMATE at the lowest paid subscription tier (Starter)');
		expect(text.data).toContain('Key-value store writes  3  $0.000');
		expect(text.data).toContain('Request queue writes    7  $0.000');
	});

	it('counts the calls made through the run-scoped storage aliases', async () => {
		setStorageUsageEstimatorEnabled(true);
		const run = await startRun();

		await fromContainer('PUT', `/actor-runs/${run.id}/key-value-store/records/STATE`, { page: 1 });
		await fromContainer('GET', `/actor-runs/${run.id}/key-value-store/records/STATE`);
		await fromContainer('POST', `/actor-runs/${run.id}/dataset/items`, { n: 1 });
		await fromContainer('GET', `/actor-runs/${run.id}/request-queue/head`);

		expect((await estimateOf(run.id)).usage).toEqual({
			...NO_USAGE,
			KEY_VALUE_STORE_READS: 1,
			// No input was given, so there is no write of the platform's own.
			KEY_VALUE_STORE_WRITES: 1,
			DATASET_WRITES: 1,
		});
	});

	it('leaves out calls from outside the container, failed calls, and storages that are not the run’s', async () => {
		setStorageUsageEstimatorEnabled(true);
		const run = await startRun();
		const store = `/key-value-stores/${run.defaultKeyValueStoreId}`;
		const named = await server.client.keyValueStores().getOrCreate('shared-state');

		// The developer looking at the run's storages from the host.
		await server.client.keyValueStore(run.defaultKeyValueStoreId).setRecord({ key: 'FROM-HOST', value: { a: 1 } });
		expect((await fromHost('GET', `${store}/records/FROM-HOST`)).status).toBe(200);
		await server.client.dataset(run.defaultDatasetId).pushItems([{ n: 1 }]);
		await server.client.dataset(run.defaultDatasetId).listItems();
		// A miss, a metadata read and a `HEAD` cost nothing on the platform either.
		expect((await fromContainer('GET', `${store}/records/MISSING`)).status).toBe(404);
		expect((await fromContainer('GET', store)).status).toBe(200);
		expect((await fromContainer('HEAD', `${store}/records/FROM-HOST`)).status).toBe(200);
		// A named storage belongs to no run.
		expect((await fromContainer('PUT', `/key-value-stores/${named.id}/records/X`, { a: 1 })).status).toBe(201);

		expect((await estimateOf(run.id)).usage).toEqual(NO_USAGE);
	});

	it('counts nothing while off, and then says the counts of a run already under way are a lower bound', async () => {
		const run = await startRun({ a: 1 });
		const store = `/key-value-stores/${run.defaultKeyValueStoreId}`;
		await fromContainer('PUT', `${store}/records/BEFORE`, { a: 1 });

		const off = await estimateOf(run.id);
		expect(off).toMatchObject({ enabled: false, complete: false });
		expect(off.usage).toEqual({ ...NO_USAGE, KEY_VALUE_STORE_WRITES: 1 });

		setStorageUsageEstimatorEnabled(true);
		await fromContainer('PUT', `${store}/records/AFTER`, { a: 1 });

		const on = await estimateOf(run.id);
		expect(on).toMatchObject({ enabled: true, complete: false });
		expect(on.usage).toEqual({ ...NO_USAGE, KEY_VALUE_STORE_WRITES: 2 });
		const text = await fromHost('GET', `/actor-runtime/storage-usage/${run.id}?format=text`);
		expect(text.data).toContain('counts are a lower bound');
	});

	it('answers a storage call the same whether it is on or off', async () => {
		const run = await startRun();
		const queue = `/request-queues/${run.defaultRequestQueueId}`;
		await fromContainer('POST', `${queue}/requests`, { url: 'https://example.com/1', uniqueKey: '1' });

		const answers: { status: number; data: unknown; total: unknown }[] = [];
		for (const enabled of [false, true]) {
			setStorageUsageEstimatorEnabled(enabled);
			const head = await fromContainer('GET', `${queue}/head`);
			const items = await fromContainer('GET', `/datasets/${run.defaultDatasetId}/items`);
			answers.push(
				{ status: head.status, data: head.data, total: undefined },
				{ status: items.status, data: items.data, total: items.headers['x-apify-pagination-total'] },
			);
		}
		expect(answers.slice(2)).toEqual(answers.slice(0, 2));
	});

	it('is not found for a run of another user', async () => {
		const run = await startRun();
		const res = await axios.get(`${server.baseUrl}/actor-runtime/storage-usage/${run.id}`, {
			headers: { authorization: 'Bearer someone-else' },
			validateStatus: () => true,
		});
		expect(res.status).toBe(404);
	});
});
