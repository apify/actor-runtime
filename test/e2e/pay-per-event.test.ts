/**
 * Pay-per-event pricing and the run cost estimate through stock `apify-cli` only (`test.md`), against a
 * real Docker daemon: price the TypeScript sample Actor, run it, and read the charges and the estimate
 * back off the run object; then cap a run's spend and watch the runtime stop it (`actor-driver.md`'s
 * "Pay-per-event pricing" and "Run usage estimate" sections). The Python sample runs the same pricing
 * through the other SDK, which keeps itself within the cap instead of overshooting it.
 */
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
	buildRuntimeImage,
	isDockerAvailable,
	pullImage,
	startRuntimeContainer,
	stopRuntimeContainer,
	waitForHttpOk,
} from './helpers/docker.js';
import {
	apify,
	apifyEnv,
	createIsolatedApifyHome,
	loginApifyCli,
	removeIsolatedApifyHome,
	type ApiEnvelope,
	type CallResult,
	type PushResult,
	RUN_MEMORY_ARGS,
} from './helpers/apify-cli.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..');
const SAMPLE_ACTOR_DIR = join(REPO_ROOT, 'samples', 'actor_ts');
const PYTHON_SAMPLE_ACTOR_DIR = join(REPO_ROOT, 'samples', 'actor_py');
const CONTAINER_NAME = 'actor-runtime-e2e-pay-per-event';
const IMAGE_TAG = 'actor-runtime:e2e-pay-per-event';
/** `samples/actor_ts/Dockerfile`'s and `samples/actor_py/Dockerfile`'s base images. */
const SAMPLE_BASE_IMAGE = 'apify/actor-node:24';
const PYTHON_SAMPLE_BASE_IMAGE = 'apify/actor-python:3.13';

/** The events both samples charge - one per page, one when the crawl is over. */
const PAGE_EVENT = 'page-scraped';
const FINISHED_EVENT = 'crawl-finished';
const PAGE_PRICE_USD = 0.01;
const FINISHED_PRICE_USD = 0.01;
const START_PRICE_USD = 0.005;
const PRICING = [
	{
		pricingModel: 'PAY_PER_EVENT',
		pricingPerEvent: {
			actorChargeEvents: {
				[PAGE_EVENT]: { eventTitle: 'Page scraped', eventPriceUsd: PAGE_PRICE_USD },
				[FINISHED_EVENT]: { eventTitle: 'Crawl finished', eventPriceUsd: FINISHED_PRICE_USD },
				'apify-actor-start': {
					eventTitle: 'Actor start',
					eventPriceUsd: START_PRICE_USD,
					isOneTimeEvent: true,
				},
			},
		},
	},
];

interface RunObject {
	id: string;
	status: string;
	statusMessage?: string;
	options: { memoryMbytes: number; maxTotalChargeUsd?: number };
	stats: { computeUnits: number; runTimeSecs: number; memAvgBytes?: number };
	usage: { ACTOR_COMPUTE_UNITS: number } & Record<string, number>;
	usageUsd: { ACTOR_COMPUTE_UNITS: number } & Record<string, number>;
	usageTotalUsd: number;
	pricingInfo?: { pricingModel: string };
	chargedEventCounts?: Record<string, number>;
	eventUsage?: Record<string, { eventTitle: string; eventTotalUsd: number }>;
	chargingStoppedAt?: string;
}

/** What `usageTotalUsd` holds besides the events: compute units plus storage operations, in the runtime's
 * own rounding rather than a tolerance. */
function platformUsageUsd(run: RunObject): number {
	const { ACTOR_COMPUTE_UNITS: computeUnitsUsd, ...storageOperationsUsd } = run.usageUsd;
	const storageTotal = Object.values(storageOperationsUsd).reduce((sum, usd) => sum + usd, 0);
	return Number((computeUnitsUsd + Number(storageTotal.toFixed(6))).toFixed(6));
}

function getRun(runId: string, env: NodeJS.ProcessEnv): RunObject {
	return (JSON.parse(apify(['api', 'GET', `actor-runs/${runId}`], { cwd: REPO_ROOT, env })) as ApiEnvelope<RunObject>)
		.data;
}

function storedLog(runId: string, env: NodeJS.ProcessEnv): string {
	return apify(['api', 'GET', `actor-runs/${runId}/log`], { cwd: REPO_ROOT, env });
}

describe('pay-per-event pricing and the run cost estimate via apify-cli (requires Docker)', () => {
	let isolatedApifyHome: string;
	let actorId: string;

	beforeAll(
		async () => {
			if (!isDockerAvailable()) {
				throw new Error(
					'Docker daemon is not reachable - this e2e case requires one (see requirements/test.md)',
				);
			}
			pullImage(SAMPLE_BASE_IMAGE);
			pullImage(PYTHON_SAMPLE_BASE_IMAGE);
			buildRuntimeImage(REPO_ROOT, IMAGE_TAG);
			startRuntimeContainer(IMAGE_TAG, CONTAINER_NAME);
			await waitForHttpOk('http://localhost:3333/v2/users/me?token=x');

			isolatedApifyHome = createIsolatedApifyHome();
			loginApifyCli(REPO_ROOT, isolatedApifyHome);
		},
		10 * 60 * 1000,
	);

	afterAll(() => {
		stopRuntimeContainer(CONTAINER_NAME);
		if (isolatedApifyHome) removeIsolatedApifyHome(isolatedApifyHome);
	});

	it(
		'push, price the Actor through PUT /v2/actors/:id, call it: the run charges one event per page, the start event is pre-charged, and the run object prices everything',
		() => {
			const env = apifyEnv(isolatedApifyHome);

			const push = JSON.parse(apify(['push', '--json'], { cwd: SAMPLE_ACTOR_DIR, env })) as PushResult;
			expect(push.build.status).toBe('SUCCEEDED');
			actorId = push.actor.id;

			// A free run first: no pricing fields at all, but the compute-unit estimate is there.
			const freeCall = JSON.parse(
				apify(['call', ...RUN_MEMORY_ARGS, '--input', JSON.stringify({ maxPages: 2 }), '--json'], {
					cwd: SAMPLE_ACTOR_DIR,
					env,
				}),
			) as CallResult;
			expect(freeCall.run.status).toBe('SUCCEEDED');
			const freeRun = getRun(freeCall.run.id, env);
			expect(freeRun.pricingInfo).toBeUndefined();
			expect(freeRun.chargedEventCounts).toBeUndefined();
			expect(freeRun.stats.computeUnits).toBeGreaterThan(0);
			// Exactly the runtime's own rounding, not a tolerance: a product whose 7th decimal is a 5 is
			// moved by the full tolerance of `toBeCloseTo(..., 6)`, which then fails on the boundary.
			expect(freeRun.usageUsd.ACTOR_COMPUTE_UNITS).toBe(
				Number((freeRun.usage.ACTOR_COMPUTE_UNITS * 0.2).toFixed(6)),
			);
			// The storage operations of the run's own container: it reads its input, which the runtime stored.
			expect(freeRun.usage.KEY_VALUE_STORE_READS).toBeGreaterThanOrEqual(1);
			expect(freeRun.usage.KEY_VALUE_STORE_WRITES).toBeGreaterThanOrEqual(1);
			expect(freeRun.usageTotalUsd).toBe(platformUsageUsd(freeRun));
			// The container was sampled while it ran.
			expect(freeRun.stats.memAvgBytes).toBeGreaterThan(0);
			expect(storedLog(freeCall.run.id, env)).not.toContain('Pay-per-event pricing in effect');

			const priced = JSON.parse(
				apify(['api', 'PUT', `/v2/actors/${actorId}`, '--body', JSON.stringify({ pricingInfos: PRICING })], {
					cwd: REPO_ROOT,
					env,
				}),
			) as ApiEnvelope<{ pricingInfos: unknown[] }>;
			expect(priced.data.pricingInfos).toHaveLength(1);

			const call = JSON.parse(
				apify(['call', ...RUN_MEMORY_ARGS, '--input', JSON.stringify({ maxPages: 3 }), '--json'], {
					cwd: SAMPLE_ACTOR_DIR,
					env,
				}),
			) as CallResult;
			expect(call.run.status).toBe('SUCCEEDED');
			const run = getRun(call.run.id, env);
			expect(run.pricingInfo?.pricingModel).toBe('PAY_PER_EVENT');
			// The start event once; the SDK charged the page and crawl events over the endpoint.
			expect(run.chargedEventCounts).toEqual({
				[PAGE_EVENT]: 3,
				[FINISHED_EVENT]: 1,
				'apify-actor-start': 1,
			});
			expect(run.eventUsage?.[PAGE_EVENT]).toEqual({
				eventTitle: 'Page scraped',
				eventTotalUsd: 0.03,
			});
			expect(run.eventUsage?.[FINISHED_EVENT]).toEqual({
				eventTitle: 'Crawl finished',
				eventTotalUsd: 0.01,
			});
			expect(run.eventUsage?.['apify-actor-start']).toEqual({
				eventTitle: 'Actor start',
				eventTotalUsd: 0.005,
			});
			expect(run.usageTotalUsd).toBeCloseTo(0.045 + platformUsageUsd(run), 6);
			expect(run.options.maxTotalChargeUsd).toBeUndefined();

			const log = storedLog(call.run.id, env);
			expect(log).toContain('Pay-per-event pricing in effect, max total charge: none.');
			expect(log.match(/Charged 1 'page-scraped' event\(s\); limit reached: false\./g)).toHaveLength(3);
			expect(log).toContain("Charged 1 'crawl-finished' event(s).");
		},
		5 * 60 * 1000,
	);

	it(
		'a run started with maxTotalChargeUsd stops at the cap: the SDK reports the limit, the runtime aborts the run gracefully with the reason, and the cap is on the run object',
		() => {
			const env = apifyEnv(isolatedApifyHome);
			// An SDK with budget for the next event charges within the cap and stops on its own, so the
			// cap is set where the budget left after the $0.005 start event is below a page's $0.01: the
			// SDK then charges that page anyway, exactly as it does on the platform, and it is that
			// deliberate overshoot the runtime is here to catch. The crawl is asked for more pages so
			// that where it would otherwise stop does not decide the outcome.
			const started = JSON.parse(
				apify(
					[
						'api',
						'POST',
						`/v2/actors/${actorId}/runs?maxTotalChargeUsd=0.01&waitForFinish=120`,
						'--body',
						JSON.stringify({ maxPages: 10 }),
					],
					{ cwd: REPO_ROOT, env },
				),
			) as ApiEnvelope<RunObject>;
			const run = getRun(started.data.id, env);
			expect(run.options.maxTotalChargeUsd).toBe(0.01);
			// Asserted together so a failure reports the charges that led to the status, not just the status.
			expect({ status: run.status, charged: run.chargedEventCounts }).toEqual({
				status: 'ABORTED',
				// The final event is never charged: by then the budget is spent, and the SDK only overshoots
				// while still within it.
				charged: { [PAGE_EVENT]: 1, [FINISHED_EVENT]: 0, 'apify-actor-start': 1 },
			});
			expect(run.statusMessage).toMatch(/maximum total charge of \$0\.01 was reached/);
			expect(typeof run.chargingStoppedAt).toBe('string');

			const log = storedLog(run.id, env);
			expect(log).toContain('Pay-per-event pricing in effect, max total charge: $0.01.');
			expect(log).toContain("Charged 1 'page-scraped' event(s); limit reached: true.");
			expect(log).toContain('maximum total charge of $0.01 was reached');
		},
		5 * 60 * 1000,
	);

	it(
		'the Python sample charges the same events through the Python SDK, and a capped run of it overshoots by one event at the end, which the runtime aborts',
		() => {
			const env = apifyEnv(isolatedApifyHome);

			const push = JSON.parse(apify(['push', '--json'], { cwd: PYTHON_SAMPLE_ACTOR_DIR, env })) as PushResult;
			expect(push.build.status).toBe('SUCCEEDED');
			const pythonActorId = push.actor.id;

			const priced = JSON.parse(
				apify(
					['api', 'PUT', `/v2/actors/${pythonActorId}`, '--body', JSON.stringify({ pricingInfos: PRICING })],
					{ cwd: REPO_ROOT, env },
				),
			) as ApiEnvelope<{ pricingInfos: unknown[] }>;
			expect(priced.data.pricingInfos).toHaveLength(1);

			// $0.02 leaves room for exactly one page after the $0.005 start event, so the crawl stops on its
			// own. The $0.01 final event does not fit, and the SDK charges it as its one overshoot past the
			// budget, which the runtime aborts on.
			const started = JSON.parse(
				apify(
					[
						'api',
						'POST',
						`/v2/actors/${pythonActorId}/runs?maxTotalChargeUsd=0.02&waitForFinish=120`,
						'--body',
						JSON.stringify({ maxPages: 10 }),
					],
					{ cwd: REPO_ROOT, env },
				),
			) as ApiEnvelope<RunObject>;
			const run = getRun(started.data.id, env);
			expect({ status: run.status, charged: run.chargedEventCounts }).toEqual({
				status: 'ABORTED',
				charged: { [PAGE_EVENT]: 1, [FINISHED_EVENT]: 1, 'apify-actor-start': 1 },
			});
			expect(run.statusMessage).toMatch(/maximum total charge of \$0\.02 was reached/);
			expect(typeof run.chargingStoppedAt).toBe('string');
			expect(run.usageTotalUsd).toBeCloseTo(0.025 + platformUsageUsd(run), 6);

			const log = storedLog(run.id, env);
			expect(log).toContain('Pay-per-event pricing in effect, max total charge: $0.02.');
			expect(log).toContain("Charged 1 'page-scraped' event(s); limit reached: True.");
			expect(log).toContain("Charged 1 'crawl-finished' event(s).");
			expect(log).toContain('maximum total charge of $0.02 was reached');
		},
		10 * 60 * 1000,
	);
});
