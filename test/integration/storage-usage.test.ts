/**
 * The run's storage operations (`actor-driver.md`'s "Run usage estimate") over the real HTTP server:
 * what is counted for a run and what is left out, where the figures show, and that they outlast the run.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import axios, { type AxiosResponse } from 'axios';

import {
	restartTrackingDriver,
	startTestServer,
	type RestartTrackingDriver,
	type TestServerHandle,
} from './helpers/test-server.js';
import { createConsoleServer } from '../../src/console/server.js';
import { resetStorageUsageForTests, storageOperationsSettled } from '../../src/services/storage-usage.js';
import { getRegistries } from '../../src/storage/registries.js';
import { generateId } from '../../src/storage/ids.js';
import { recordTaggedBuild, updateActor } from '../../src/services/actors.js';
import type { BuildRecord } from '../../src/storage/entities.js';

const NO_OPERATIONS = {
	DATASET_READS: 0,
	DATASET_WRITES: 0,
	KEY_VALUE_STORE_READS: 0,
	KEY_VALUE_STORE_WRITES: 0,
	KEY_VALUE_STORE_LISTS: 0,
	REQUEST_QUEUE_READS: 0,
	REQUEST_QUEUE_WRITES: 0,
};

interface StartedRun {
	id: string;
	defaultDatasetId: string;
	defaultKeyValueStoreId: string;
	defaultRequestQueueId: string;
}

interface RunUsageFields {
	usage: Record<string, number>;
	usageUsd: Record<string, number>;
	usageTotalUsd: number;
}

describe('storage operations of a run', () => {
	let server: TestServerHandle;
	let driver: RestartTrackingDriver;
	let consoleServer: Server;
	let consoleBaseUrl: string;

	beforeEach(async () => {
		driver = restartTrackingDriver();
		server = await startTestServer(driver);
		consoleServer = await new Promise((resolve) => {
			const listening = createConsoleServer({ driver }).listen(0, () => resolve(listening));
		});
		consoleBaseUrl = `http://127.0.0.1:${(consoleServer.address() as AddressInfo).port}`;
	});

	afterEach(async () => {
		// Finished, not just resolved: a run still wrapping up would outlive the storage it writes to.
		for (const started of driver.startCalls) started.resolve({ exitCode: 0, timedOut: false });
		for (const runId of new Set(driver.startCalls.map((started) => started.ctx.runId))) {
			await server.client.run(runId).waitForFinish({ waitSecs: 5 });
		}
		await new Promise<void>((resolve) => {
			consoleServer.close(() => resolve());
			consoleServer.closeAllConnections();
		});
		await server.close();
	});

	async function startRun(input?: unknown): Promise<StartedRun> {
		const created = await server.client.actors().create({ name: `storage-usage-${generateId().toLowerCase()}` });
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

	async function finishRun(runId: string): Promise<void> {
		const started = driver.startCalls.findLast((call) => call.ctx.runId === runId)!;
		started.resolve({ exitCode: 0, timedOut: false });
		await server.client.run(runId).waitForFinish({ waitSecs: 5 });
	}

	/** A call as a run's container makes it: to the API under its `apify-api` name. */
	function fromContainer(method: string, path: string, body?: unknown): Promise<AxiosResponse> {
		return call(method, path, body, { host: 'apify-api:3333' });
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
			headers: { ...headers, 'content-type': 'application/json', authorization: `Bearer ${server.token}` },
			validateStatus: () => true,
		});
	}

	/** The run object as the API gives it, once every call made so far has been counted. */
	async function usageOf(runId: string): Promise<RunUsageFields> {
		await storageOperationsSettled();
		return (await server.client.run(runId).get()) as unknown as RunUsageFields;
	}

	function storageOperationsIn(usage: Record<string, number>): Record<string, number> {
		return Object.fromEntries(Object.entries(usage).filter(([service]) => service !== 'ACTOR_COMPUTE_UNITS'));
	}

	async function operationsOf(runId: string): Promise<Record<string, number>> {
		return storageOperationsIn((await usageOf(runId)).usage);
	}

	it('counts what the container does to the run’s storages, on the run object and on its console page', async () => {
		const run = await startRun({ startUrl: 'https://example.com' });
		const dataset = `/datasets/${run.defaultDatasetId}`;
		const store = `/key-value-stores/${run.defaultKeyValueStoreId}`;
		const queue = `/request-queues/${run.defaultRequestQueueId}`;

		// Key-value store: 2 reads, 2 writes by the run (one more for the input the runtime stored), 1 list.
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

		// Request queue: 1 + 2 + 1 writes to add (the duplicate included), 3 reads for the head, 1 for a
		// request, 2 writes to lock two, 1 to mark one handled.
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
		expect((await fromContainer('POST', `${queue}/head/lock?limit=2&lockSecs=60`)).data.data.items).toHaveLength(2);
		const handled = await fromContainer('PUT', `${queue}/requests/${requestId}`, {
			url: 'https://example.com/1',
			uniqueKey: '1',
			handledAt: new Date().toISOString(),
		});
		expect(handled.status).toBe(200);

		const { usage, usageUsd, usageTotalUsd } = await usageOf(run.id);
		expect(storageOperationsIn(usage)).toEqual({
			DATASET_READS: 3,
			DATASET_WRITES: 3,
			KEY_VALUE_STORE_READS: 2,
			KEY_VALUE_STORE_WRITES: 3,
			KEY_VALUE_STORE_LISTS: 1,
			REQUEST_QUEUE_READS: 4,
			REQUEST_QUEUE_WRITES: 7,
		});
		expect(storageOperationsIn(usageUsd)).toEqual({
			DATASET_READS: 0.0000012,
			DATASET_WRITES: 0.000015,
			KEY_VALUE_STORE_READS: 0.00001,
			KEY_VALUE_STORE_WRITES: 0.00015,
			KEY_VALUE_STORE_LISTS: 0.00005,
			REQUEST_QUEUE_READS: 0.000016,
			REQUEST_QUEUE_WRITES: 0.00007,
		});
		// The storage operations come to $0.0003122, six decimals of which join the compute units.
		expect(usageTotalUsd).toBeCloseTo(usageUsd.ACTOR_COMPUTE_UNITS! + 0.000312, 6);

		const page = (await axios.get(`${consoleBaseUrl}/runs/${run.id}`)).data as string;
		expect(page).toContain('<h3>Storage details</h3>');
		for (const row of [
			'<td>Dataset reads</td><td>3</td><td>$0.0004</td><td>$0.0000012</td>',
			'<td>Dataset writes</td><td>3</td><td>$0.005</td><td>$0.000015</td>',
			'<td>Key-value store reads</td><td>2</td><td>$0.005</td><td>$0.00001</td>',
			'<td>Key-value store writes</td><td>3</td><td>$0.05</td><td>$0.00015</td>',
			'<td>Key-value store lists</td><td>1</td><td>$0.05</td><td>$0.00005</td>',
			'<td>Request queue reads</td><td>4</td><td>$0.004</td><td>$0.000016</td>',
			'<td>Request queue writes</td><td>7</td><td>$0.01</td><td>$0.00007</td>',
			// The exact sum; the overview's storage line is the same, to six decimals.
			'<td>Total</td><td></td><td></td><td>$0.0003122</td>',
		]) {
			expect(page).toContain(row);
		}
		expect(page).toContain('<dt>storage cost</dt><dd>$0.000312</dd>');
		expect(page).toContain('<dt>pay-per-event cost</dt><dd>(not a pay-per-event run)</dd>');
		expect(page).not.toContain('Pay-per-event details');
		expect(page).toContain('Only an estimate, at the prices of the lowest paid subscription tier (BRONZE)');
		expect(page).toContain('An estimate, not a bill');
	});

	it('counts the calls made through the run-scoped storage aliases', async () => {
		const run = await startRun();

		await fromContainer('PUT', `/actor-runs/${run.id}/key-value-store/records/STATE`, { page: 1 });
		await fromContainer('GET', `/actor-runs/${run.id}/key-value-store/records/STATE`);
		await fromContainer('POST', `/actor-runs/${run.id}/dataset/items`, { n: 1 });
		await fromContainer('GET', `/actor-runs/${run.id}/request-queue/head`);

		expect(await operationsOf(run.id)).toEqual({
			...NO_OPERATIONS,
			KEY_VALUE_STORE_READS: 1,
			// No input was given, so the runtime stored none.
			KEY_VALUE_STORE_WRITES: 1,
			DATASET_WRITES: 1,
		});
	});

	it('leaves out calls from outside the container, failed calls, and storages that are not the run’s', async () => {
		const run = await startRun();
		const store = `/key-value-stores/${run.defaultKeyValueStoreId}`;
		const named = await server.client.keyValueStores().getOrCreate('shared-state');

		// The developer looking at the run's storages from the host.
		await server.client.keyValueStore(run.defaultKeyValueStoreId).setRecord({ key: 'FROM-HOST', value: { a: 1 } });
		expect((await call('GET', `${store}/records/FROM-HOST`, undefined, {})).status).toBe(200);
		await server.client.dataset(run.defaultDatasetId).pushItems([{ n: 1 }]);
		await server.client.dataset(run.defaultDatasetId).listItems();
		// A miss, a metadata read, and a `HEAD` cost nothing on the platform either.
		expect((await fromContainer('GET', `${store}/records/MISSING`)).status).toBe(404);
		expect((await fromContainer('GET', store)).status).toBe(200);
		expect((await fromContainer('HEAD', `${store}/records/FROM-HOST`)).status).toBe(200);
		// A named storage belongs to no run.
		expect((await fromContainer('PUT', `/key-value-stores/${named.id}/records/X`, { a: 1 })).status).toBe(201);

		expect(await operationsOf(run.id)).toEqual(NO_OPERATIONS);
	});

	it('keeps the counts on the run once it has ended, and adds nothing to a finished run', async () => {
		const run = await startRun({ a: 1 });
		const store = `/key-value-stores/${run.defaultKeyValueStoreId}`;
		await fromContainer('PUT', `${store}/records/OUTPUT`, { a: 1 });
		await fromContainer('POST', `/datasets/${run.defaultDatasetId}/items`, [{ n: 1 }, { n: 2 }]);
		await finishRun(run.id);

		// Written with the run's other final figures, before anyone can see it finished.
		expect((await getRegistries().runs.get(run.id))?.storageOperations).toEqual({
			KEY_VALUE_STORE_WRITES: 1,
			DATASET_WRITES: 2,
		});
		// What a restart leaves of the counts is what is on the record.
		resetStorageUsageForTests();
		const counted = { ...NO_OPERATIONS, KEY_VALUE_STORE_WRITES: 2, DATASET_WRITES: 2 };
		expect(await operationsOf(run.id)).toEqual(counted);

		// Only another run's container can still reach these storages, and that is not this run's usage.
		expect((await fromContainer('GET', `${store}/records/OUTPUT`)).status).toBe(200);
		expect((await fromContainer('GET', `/datasets/${run.defaultDatasetId}/items`)).data).toHaveLength(2);
		expect(await operationsOf(run.id)).toEqual(counted);
	});

	it('goes on counting from where it was when the run is resurrected', async () => {
		const run = await startRun();
		const store = `/key-value-stores/${run.defaultKeyValueStoreId}`;
		await fromContainer('PUT', `${store}/records/STATE`, { step: 1 });
		await finishRun(run.id);
		// As after a restart: the first life is known from the record alone.
		resetStorageUsageForTests();

		await server.client.run(run.id).resurrect();
		await driver.waitForStartCalls(driver.startCalls.length + 1);
		expect(await operationsOf(run.id)).toEqual({ ...NO_OPERATIONS, KEY_VALUE_STORE_WRITES: 1 });

		await fromContainer('GET', `${store}/records/STATE`);
		await fromContainer('PUT', `${store}/records/STATE`, { step: 2 });
		expect(await operationsOf(run.id)).toEqual({
			...NO_OPERATIONS,
			KEY_VALUE_STORE_READS: 1,
			KEY_VALUE_STORE_WRITES: 2,
		});
	});

	it('shows no storage operations, rather than zeros, for a run that ended before they were counted', async () => {
		const run = await startRun({ a: 1 });
		await finishRun(run.id);
		// A run as an earlier runtime left it.
		await getRegistries().runs.update(run.id, (current) => ({ ...current!, storageOperations: undefined }));

		const { usage, usageUsd } = await usageOf(run.id);
		expect(Object.keys(usage)).toEqual(['ACTOR_COMPUTE_UNITS']);
		expect(Object.keys(usageUsd)).toEqual(['ACTOR_COMPUTE_UNITS']);

		const page = (await axios.get(`${consoleBaseUrl}/runs/${run.id}`)).data as string;
		expect(page).toContain('<h3>Storage details</h3>');
		expect(page).toContain('Not counted for this run');
		expect(page).toContain('<dt>storage cost</dt><dd>(not counted)</dd>');
		expect(page).not.toContain('Dataset reads');
	});
});
