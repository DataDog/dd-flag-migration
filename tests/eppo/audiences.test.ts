/**
 * Tests for Eppo audience migration:
 * - fingerprintConditions stability
 * - buildTargetingRules with audience fingerprint matching
 * - migrateAudiences with mocked API
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from '@jest/globals';
import AxiosMockAdapter from 'axios-mock-adapter';
import { ddClient } from '../../src/datadog/api.js';
import { eppoClient, fetchEppoAudiences } from '../../src/eppo/api.js';
import { migrateAudiences } from '../../src/eppo/audiences.js';
import { fingerprintConditions } from '../../src/eppo/helpers/migration.js';
import type { EppoAllocation, EppoAudience } from '../../src/eppo/types.js';

// ─── fingerprintConditions ────────────────────────────────────────────────────

describe('fingerprintConditions', () => {
	it('produces the same fingerprint regardless of condition order', () => {
		const a = fingerprintConditions([
			{ operator: 'ONE_OF', attribute: 'country', values: ['US', 'CA'] },
			{ operator: 'MATCHES', attribute: 'email', values: ['.*@acme\\.com'] },
		]);
		const b = fingerprintConditions([
			{ operator: 'MATCHES', attribute: 'email', values: ['.*@acme\\.com'] },
			{ operator: 'ONE_OF', attribute: 'country', values: ['US', 'CA'] },
		]);
		expect(a).toBe(b);
	});

	it('produces the same fingerprint regardless of values order', () => {
		const a = fingerprintConditions([
			{ operator: 'ONE_OF', attribute: 'country', values: ['US', 'CA'] },
		]);
		const b = fingerprintConditions([
			{ operator: 'ONE_OF', attribute: 'country', values: ['CA', 'US'] },
		]);
		expect(a).toBe(b);
	});

	it('produces different fingerprints for different conditions', () => {
		const a = fingerprintConditions([
			{ operator: 'ONE_OF', attribute: 'country', values: ['US'] },
		]);
		const b = fingerprintConditions([
			{ operator: 'ONE_OF', attribute: 'country', values: ['CA'] },
		]);
		expect(a).not.toBe(b);
	});

	it('is case-insensitive for operator', () => {
		const a = fingerprintConditions([
			{ operator: 'one_of', attribute: 'country', values: ['US'] },
		]);
		const b = fingerprintConditions([
			{ operator: 'ONE_OF', attribute: 'country', values: ['US'] },
		]);
		expect(a).toBe(b);
	});

	it('handles empty values array', () => {
		const fp = fingerprintConditions([
			{ operator: 'IS_NULL', attribute: 'email', values: [] },
		]);
		expect(typeof fp).toBe('string');
		expect(fp.length).toBeGreaterThan(0);
	});

	it('handles undefined values', () => {
		const fp = fingerprintConditions([
			{ operator: 'IS_NULL', attribute: 'email' },
		]);
		expect(typeof fp).toBe('string');
	});

	it('returns consistent fingerprint across identical calls', () => {
		const conditions = [{ operator: 'GTE', attribute: 'age', values: ['18'] }];
		expect(fingerprintConditions(conditions)).toBe(
			fingerprintConditions(conditions),
		);
	});
});

// ─── buildTargetingRules with fingerprintLookup ──────────────────────────────

import { buildTargetingRules } from '../../src/eppo/helpers/migration.js';
import { makeAllocation } from './helpers.js';

describe('buildTargetingRules with fingerprintLookup', () => {
	it('replaces matched conditions with saved_filter_id', () => {
		const conditions = [
			{ operator: 'ONE_OF', attribute: 'country', values: ['US', 'CA'] },
		];
		const fp = fingerprintConditions(conditions);
		const lookup = new Map([[fp, 'sf-123']]);

		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [{ conditions }],
		});

		const rules = buildTargetingRules(alloc, lookup);
		expect(rules).toHaveLength(1);
		expect(rules[0].conditions).toEqual([{ saved_filter_id: 'sf-123' }]);
	});

	it('deduplicates multiple rules that match the same saved filter', () => {
		const conditions = [
			{ operator: 'ONE_OF', attribute: 'country', values: ['US'] },
		];
		const fp = fingerprintConditions(conditions);
		const lookup = new Map([[fp, 'sf-abc']]);

		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [{ conditions }, { conditions }],
		});

		const rules = buildTargetingRules(alloc, lookup);
		expect(rules).toHaveLength(1);
		expect(rules[0].conditions).toEqual([{ saved_filter_id: 'sf-abc' }]);
	});

	it('keeps inline conditions when no fingerprint match is found', () => {
		const lookup = new Map<string, string>();

		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [
				{
					conditions: [
						{ operator: 'ONE_OF', attribute: 'country', values: ['US'] },
					],
				},
			],
		});

		const rules = buildTargetingRules(alloc, lookup);
		expect(rules).toHaveLength(1);
		expect(rules[0].conditions[0]).toMatchObject({
			operator: 'ONE_OF',
			attribute: 'country',
		});
		expect(rules[0].conditions[0]).not.toHaveProperty('saved_filter_id');
	});

	it('mixes audience and inline rules correctly', () => {
		const audienceConditions = [
			{ operator: 'ONE_OF', attribute: 'plan', values: ['premium'] },
		];
		const inlineConditions = [
			{ operator: 'GTE', attribute: 'age', values: ['18'] },
		];
		const fp = fingerprintConditions(audienceConditions);
		const lookup = new Map([[fp, 'sf-plan']]);

		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [
				{ conditions: audienceConditions },
				{ conditions: inlineConditions },
			],
		});

		const rules = buildTargetingRules(alloc, lookup);
		expect(rules).toHaveLength(2);
		expect(rules[0].conditions).toEqual([{ saved_filter_id: 'sf-plan' }]);
		expect(rules[1].conditions[0]).toMatchObject({
			operator: 'GTE',
			attribute: 'age',
		});
	});

	it('without fingerprintLookup behaves as before (inline conditions)', () => {
		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [
				{
					conditions: [
						{ operator: 'ONE_OF', attribute: 'country', values: ['US'] },
					],
				},
			],
		});

		const rules = buildTargetingRules(alloc);
		expect(rules).toHaveLength(1);
		expect(rules[0].conditions[0]).toMatchObject({
			operator: 'ONE_OF',
			attribute: 'country',
			value: ['US'],
		});
	});

	it('different audiences in same allocation each get their own saved_filter_id rule', () => {
		const conditionsA = [
			{ operator: 'ONE_OF', attribute: 'plan', values: ['premium'] },
		];
		const conditionsB = [
			{ operator: 'ONE_OF', attribute: 'country', values: ['US'] },
		];
		const fpA = fingerprintConditions(conditionsA);
		const fpB = fingerprintConditions(conditionsB);
		const lookup = new Map([
			[fpA, 'sf-premium'],
			[fpB, 'sf-us'],
		]);

		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [
				{ conditions: conditionsA },
				{ conditions: conditionsB },
			],
		});

		const rules = buildTargetingRules(alloc, lookup);
		expect(rules).toHaveLength(2);
		expect(rules[0].conditions).toEqual([{ saved_filter_id: 'sf-premium' }]);
		expect(rules[1].conditions).toEqual([{ saved_filter_id: 'sf-us' }]);
	});
});

// ─── fetchEppoAudiences ──────────────────────────────────────────────────────

describe('fetchEppoAudiences', () => {
	let mock: AxiosMockAdapter;

	beforeEach(() => {
		mock = new AxiosMockAdapter(eppoClient as never);
	});

	afterEach(() => {
		mock.restore();
	});

	it('returns active audiences', async () => {
		const audiences: EppoAudience[] = [
			{
				id: 1,
				name: 'US Users',
				description: 'Users in the US',
				targeting_rules: [
					{
						id: 10,
						conditions: [
							{ operator: 'ONE_OF', attribute: 'country', values: ['US'] },
						],
					},
				],
				is_archived: false,
			},
		];
		mock.onGet('https://eppo.cloud/api/v1/audiences').reply(200, audiences);

		const result = await fetchEppoAudiences('test-key');
		expect(result).toEqual(audiences);
	});

	it('requests status=active', async () => {
		mock.onGet('https://eppo.cloud/api/v1/audiences').reply((config) => {
			expect(config.params?.status).toBe('active');
			return [200, []];
		});

		await fetchEppoAudiences('test-key');
	});

	it('returns empty array for non-array response', async () => {
		mock
			.onGet('https://eppo.cloud/api/v1/audiences')
			.reply(200, { unexpected: true });

		const result = await fetchEppoAudiences('test-key');
		expect(result).toEqual([]);
	});

	it('pages through results when the API returns full pages', async () => {
		const makeAudience = (id: number): EppoAudience => ({
			id,
			name: `Audience ${id}`,
			description: '',
			targeting_rules: [
				{
					id: id * 10,
					conditions: [
						{ operator: 'ONE_OF', attribute: 'x', values: [String(id)] },
					],
				},
			],
			is_archived: false,
		});
		// Simulate 2 full pages (100 each) + 1 partial page to verify pagination stops.
		mock.onGet('https://eppo.cloud/api/v1/audiences').reply((config) => {
			const offset = Number(config.params?.offset ?? 0);
			if (offset === 0)
				return [200, Array.from({ length: 100 }, (_, i) => makeAudience(i))];
			if (offset === 100)
				return [
					200,
					Array.from({ length: 100 }, (_, i) => makeAudience(100 + i)),
				];
			if (offset === 200) return [200, [makeAudience(200)]];
			throw new Error(`unexpected offset ${offset}`);
		});

		const result = await fetchEppoAudiences('test-key');
		expect(result).toHaveLength(201);
		expect(result[0].id).toBe(0);
		expect(result[200].id).toBe(200);
	});

	it('sends offset and limit params', async () => {
		mock.onGet('https://eppo.cloud/api/v1/audiences').reply((config) => {
			expect(config.params?.offset).toBe(0);
			expect(config.params?.limit).toBe(100);
			return [200, []];
		});

		await fetchEppoAudiences('test-key');
	});
});

// ─── migrateAudiences ────────────────────────────────────────────────────────

describe('migrateAudiences', () => {
	let eppoMock: AxiosMockAdapter;
	let ddMock: AxiosMockAdapter;

	const audience: EppoAudience = {
		id: 42,
		name: 'US Users',
		description: 'Users in the US',
		targeting_rules: [
			{
				id: 10,
				conditions: [
					{ operator: 'ONE_OF', attribute: 'country', values: ['US'] },
				],
			},
		],
		is_archived: false,
	};

	beforeEach(() => {
		eppoMock = new AxiosMockAdapter(eppoClient as never);
		ddMock = new AxiosMockAdapter(ddClient as never);
	});

	afterEach(() => {
		eppoMock.restore();
		ddMock.restore();
	});

	it('dryRun=true does not POST saved filters and records the planned request', async () => {
		eppoMock
			.onGet('https://eppo.cloud/api/v1/audiences')
			.reply(200, [audience]);
		ddMock
			.onGet('https://api.datadoghq.com/api/v2/feature-flags/saved-filters')
			.reply(200, { data: [], meta: { total: 0 } });
		// If any POST sneaks through, fail loudly.
		const createSpy = jest.fn(() => [500, {}] as [number, unknown]);
		ddMock
			.onPost('https://api.datadoghq.com/api/v2/feature-flags/saved-filters')
			.reply(createSpy);

		const result = await migrateAudiences({
			eppoApiKey: 'eppo-key',
			ddApiKey: 'dd-key',
			ddAppKey: 'dd-app',
			ddSite: 'datadoghq.com',
			dryRun: true,
		});

		expect(createSpy).not.toHaveBeenCalled();
		expect(result.stats.created).toBe(1);
		expect(result.dryRunRequests).toHaveLength(1);
		expect(result.dryRunRequests[0].method).toBe('POST');
		expect(result.dryRunRequests[0].path).toBe(
			'/api/v2/feature-flags/saved-filters',
		);
		// Fingerprint lookup still populated so Phase 2 can show replacement.
		const fp = fingerprintConditions(audience.targeting_rules[0].conditions);
		expect(result.fingerprintLookup.get(fp)).toBe('dry-run-eppo-audience-42');
		expect(result.savedFilterLookup.get(42)).toBe('dry-run-eppo-audience-42');
	});

	it('non-dry-run actually creates the saved filter and uses its real ID', async () => {
		eppoMock
			.onGet('https://eppo.cloud/api/v1/audiences')
			.reply(200, [audience]);
		ddMock
			.onGet('https://api.datadoghq.com/api/v2/feature-flags/saved-filters')
			.reply(200, { data: [], meta: { total: 0 } });
		ddMock
			.onPost('https://api.datadoghq.com/api/v2/feature-flags/saved-filters')
			.reply(201, { data: { id: 'sf-real-123' } });

		const result = await migrateAudiences({
			eppoApiKey: 'eppo-key',
			ddApiKey: 'dd-key',
			ddAppKey: 'dd-app',
			ddSite: 'datadoghq.com',
		});

		expect(result.stats.created).toBe(1);
		expect(result.dryRunRequests).toEqual([]);
		expect(result.savedFilterLookup.get(42)).toBe('sf-real-123');
		const fp = fingerprintConditions(audience.targeting_rules[0].conditions);
		expect(result.fingerprintLookup.get(fp)).toBe('sf-real-123');
	});

	it('dryRun=true reuses already-migrated saved filters and records the planned PUT', async () => {
		eppoMock
			.onGet('https://eppo.cloud/api/v1/audiences')
			.reply(200, [audience]);
		ddMock
			.onGet('https://api.datadoghq.com/api/v2/feature-flags/saved-filters')
			.reply(200, {
				data: [
					{
						id: 'sf-existing',
						attributes: {
							name: audience.name,
							migration_metadata: {
								provider: 'eppo',
								audience_id: audience.id,
							},
						},
					},
				],
				meta: { total: 1 },
			});
		const createSpy = jest.fn(() => [500, {}] as [number, unknown]);
		ddMock
			.onPost('https://api.datadoghq.com/api/v2/feature-flags/saved-filters')
			.reply(createSpy);
		const updateSpy = jest.fn(() => [500, {}] as [number, unknown]);
		ddMock
			.onPut(
				'https://api.datadoghq.com/api/v2/feature-flags/saved-filters/sf-existing',
			)
			.reply(updateSpy);

		const result = await migrateAudiences({
			eppoApiKey: 'eppo-key',
			ddApiKey: 'dd-key',
			ddAppKey: 'dd-app',
			ddSite: 'datadoghq.com',
			dryRun: true,
		});

		expect(createSpy).not.toHaveBeenCalled();
		expect(updateSpy).not.toHaveBeenCalled();
		expect(result.stats.reused).toBe(1);
		expect(result.stats.created).toBe(0);
		expect(result.stats.updated).toBe(1);
		expect(result.dryRunRequests).toHaveLength(1);
		expect(result.dryRunRequests[0].method).toBe('PUT');
		expect(result.dryRunRequests[0].path).toBe(
			'/api/v2/feature-flags/saved-filters/sf-existing',
		);
		expect(result.savedFilterLookup.get(42)).toBe('sf-existing');
		// fingerprintLookup must be populated even on reuse so Phase 2 can link flags.
		const fp = fingerprintConditions(audience.targeting_rules[0].conditions);
		expect(result.fingerprintLookup.get(fp)).toBe('sf-existing');
	});

	it('non-dry-run PUT-replaces existing saved filter to propagate source edits', async () => {
		const renamedAudience: EppoAudience = {
			...audience,
			name: 'US Customers',
			targeting_rules: [
				{
					id: 10,
					conditions: [
						{
							operator: 'ONE_OF',
							attribute: 'country',
							values: ['US', 'CA'],
						},
					],
				},
			],
		};
		eppoMock
			.onGet('https://eppo.cloud/api/v1/audiences')
			.reply(200, [renamedAudience]);
		ddMock
			.onGet('https://api.datadoghq.com/api/v2/feature-flags/saved-filters')
			.reply(200, {
				data: [
					{
						id: 'sf-existing',
						attributes: {
							name: 'US Users',
							migration_metadata: {
								provider: 'eppo',
								audience_id: audience.id,
							},
						},
					},
				],
				meta: { total: 1 },
			});
		const createSpy = jest.fn(() => [500, {}] as [number, unknown]);
		ddMock
			.onPost('https://api.datadoghq.com/api/v2/feature-flags/saved-filters')
			.reply(createSpy);
		const updateSpy = jest.fn(() => [204, {}] as [number, unknown]);
		ddMock
			.onPut(
				'https://api.datadoghq.com/api/v2/feature-flags/saved-filters/sf-existing',
			)
			.reply(updateSpy);

		const result = await migrateAudiences({
			eppoApiKey: 'eppo-key',
			ddApiKey: 'dd-key',
			ddAppKey: 'dd-app',
			ddSite: 'datadoghq.com',
		});

		expect(createSpy).not.toHaveBeenCalled();
		expect(updateSpy).toHaveBeenCalledTimes(1);
		expect(result.stats.created).toBe(0);
		expect(result.stats.reused).toBe(1);
		expect(result.stats.updated).toBe(1);
		expect(result.savedFilterLookup.get(42)).toBe('sf-existing');

		const firstCall = updateSpy.mock.calls[0] as unknown as [{ data: string }];
		const body = JSON.parse(firstCall[0].data);
		expect(body.data.id).toBe('sf-existing');
		expect(body.data.attributes.name).toBe('US Customers');
		expect(body.data.attributes.targeting_rules[0].conditions[0].value).toEqual(
			['US', 'CA'],
		);
	});

	it('reports each audience as created, reused, skipped, or failed', async () => {
		const rules = (country: string) => [
			{
				id: 1,
				conditions: [
					{ operator: 'ONE_OF', attribute: 'country', values: [country] },
				],
			},
		];
		eppoMock.onGet('https://eppo.cloud/api/v1/audiences').reply(200, [
			{ ...audience, id: 1, name: 'New', targeting_rules: rules('US') },
			{ ...audience, id: 2, name: 'Existing', targeting_rules: rules('CA') },
			{ ...audience, id: 3, name: 'Empty', targeting_rules: [] },
			{ ...audience, id: 4, name: 'Broken', targeting_rules: rules('MX') },
			{ ...audience, id: 5, name: 'Taken', targeting_rules: rules('FR') },
		]);
		ddMock
			.onGet('https://api.datadoghq.com/api/v2/feature-flags/saved-filters')
			.reply(200, {
				data: [
					{
						id: 'sf-existing',
						attributes: {
							name: 'Existing',
							migration_metadata: { provider: 'eppo', audience_id: 2 },
						},
					},
					{ id: 'sf-unrelated', attributes: { name: 'Taken' } },
				],
				meta: { total: 2 },
			});
		ddMock
			.onPut(
				'https://api.datadoghq.com/api/v2/feature-flags/saved-filters/sf-existing',
			)
			.reply(204, {});
		ddMock
			.onPost('https://api.datadoghq.com/api/v2/feature-flags/saved-filters')
			.reply((config) => {
				const { name } = JSON.parse(config.data).data.attributes;
				if (name === 'Broken')
					return [400, { errors: [{ detail: 'invalid rule' }] }];
				return [201, { data: { id: `sf-${name}` } }];
			});

		const { results } = await migrateAudiences({
			eppoApiKey: 'eppo-key',
			ddApiKey: 'dd-key',
			ddAppKey: 'dd-app',
			ddSite: 'datadoghq.com',
		});

		expect(results).toEqual([
			{
				status: 'created',
				sourceId: '1',
				sourceName: 'New',
				datadogName: 'New',
				datadogId: 'sf-New',
			},
			{
				status: 'reused',
				sourceId: '2',
				sourceName: 'Existing',
				datadogName: 'Existing',
				datadogId: 'sf-existing',
				details: 'Existing saved filter updated to match the audience',
			},
			{
				status: 'skipped',
				sourceId: '3',
				sourceName: 'Empty',
				details: 'Audience has no targeting rules',
			},
			{
				status: 'failed',
				sourceId: '4',
				sourceName: 'Broken',
				datadogName: 'Broken',
				details: 'Failed to create saved filter: invalid rule',
			},
			{
				status: 'created',
				sourceId: '5',
				sourceName: 'Taken',
				datadogName: 'Taken (5)',
				datadogId: 'sf-Taken (5)',
				details:
					'Audience ID appended to the name to avoid a conflict with an existing saved filter',
			},
		]);
	});

	it('reports a failed update of an existing saved filter as failed', async () => {
		eppoMock
			.onGet('https://eppo.cloud/api/v1/audiences')
			.reply(200, [audience]);
		ddMock
			.onGet('https://api.datadoghq.com/api/v2/feature-flags/saved-filters')
			.reply(200, {
				data: [
					{
						id: 'sf-existing',
						attributes: {
							name: audience.name,
							migration_metadata: { provider: 'eppo', audience_id: 42 },
						},
					},
				],
				meta: { total: 1 },
			});
		ddMock
			.onPut(
				'https://api.datadoghq.com/api/v2/feature-flags/saved-filters/sf-existing',
			)
			.reply(500, { errors: [{ detail: 'boom' }] });

		const { results } = await migrateAudiences({
			eppoApiKey: 'eppo-key',
			ddApiKey: 'dd-key',
			ddAppKey: 'dd-app',
			ddSite: 'datadoghq.com',
		});

		expect(results).toEqual([
			{
				status: 'failed',
				sourceId: '42',
				sourceName: 'US Users',
				datadogName: 'US Users',
				datadogId: 'sf-existing',
				details: 'Failed to update existing saved filter: boom',
			},
		]);
	});
});

// ─── buildTargetingRules with savedFilterLookup (audience-id path) ────────────

describe('buildTargetingRules with savedFilterLookup', () => {
	it('replaces audience reference with saved_filter_id when audiences field is present', () => {
		const lookup = new Map([[42, 'sf-ios']]);
		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [],
			audiences: [{ audience_id: 42, type: 'IS_IN' }],
		});

		const rules = buildTargetingRules(alloc, undefined, lookup);
		expect(rules).toHaveLength(1);
		expect(rules[0].conditions).toEqual([{ saved_filter_id: 'sf-ios' }]);
	});

	it('deduplicates when the same audience appears more than once', () => {
		const lookup = new Map([[42, 'sf-ios']]);
		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [],
			audiences: [
				{ audience_id: 42, type: 'IS_IN' },
				{ audience_id: 42, type: 'IS_IN' },
			],
		});

		const rules = buildTargetingRules(alloc, undefined, lookup);
		expect(rules).toHaveLength(1);
	});

	it('produces one rule per distinct audience', () => {
		const lookup = new Map([
			[10, 'sf-ios'],
			[20, 'sf-android'],
		]);
		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [],
			audiences: [
				{ audience_id: 10, type: 'IS_IN' },
				{ audience_id: 20, type: 'IS_IN' },
			],
		});

		const rules = buildTargetingRules(alloc, undefined, lookup);
		expect(rules).toHaveLength(2);
		expect(rules[0].conditions).toEqual([{ saved_filter_id: 'sf-ios' }]);
		expect(rules[1].conditions).toEqual([{ saved_filter_id: 'sf-android' }]);
	});

	it('falls back gracefully when audience_id is not in savedFilterLookup', () => {
		const lookup = new Map<number, string>(); // empty
		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [],
			audiences: [{ audience_id: 99, type: 'IS_IN' }],
		});

		const rules = buildTargetingRules(alloc, undefined, lookup);
		expect(rules).toHaveLength(0);
	});

	it('combines audience rules and inline conditions', () => {
		const sfLookup = new Map([[42, 'sf-ios']]);
		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [
				{
					conditions: [{ operator: 'GTE', attribute: 'age', values: ['18'] }],
				},
			],
			audiences: [{ audience_id: 42, type: 'IS_IN' }],
		});

		const rules = buildTargetingRules(alloc, undefined, sfLookup);
		expect(rules).toHaveLength(2);
		expect(rules[0].conditions).toEqual([{ saved_filter_id: 'sf-ios' }]);
		expect(rules[1].conditions[0]).toMatchObject({
			operator: 'GTE',
			attribute: 'age',
		});
	});

	it('audience-id path takes precedence over fingerprint for same condition set', () => {
		const conditions = [
			{ operator: 'ONE_OF', attribute: 'country', values: ['US'] },
		];
		const fp = fingerprintConditions(conditions);
		const fpLookup = new Map([[fp, 'sf-from-fp']]);
		const sfLookup = new Map([[42, 'sf-from-id']]);

		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [{ conditions }],
			audiences: [{ audience_id: 42, type: 'IS_IN' }],
		});

		const rules = buildTargetingRules(alloc, fpLookup, sfLookup);
		// Audience-id path runs first (sf-from-id), then fingerprint path adds sf-from-fp
		// since it's a different ID and not yet in usedSavedFilterIds.
		expect(rules).toHaveLength(2);
		const ids = rules.map(
			(r) => (r.conditions[0] as { saved_filter_id: string }).saved_filter_id,
		);
		expect(ids).toContain('sf-from-id');
		expect(ids).toContain('sf-from-fp');
	});

	it('ignores audiences field when savedFilterLookup is not provided', () => {
		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [],
			audiences: [{ audience_id: 42, type: 'IS_IN' }],
		});

		const rules = buildTargetingRules(alloc); // no lookups
		expect(rules).toHaveLength(0);
	});
});

// ─── Audience references that cannot be migrated block the flag ───────────────

import {
	buildAllocations,
	findEppoAudienceBlockers,
	unreportedAudienceResults,
} from '../../src/eppo/helpers/migration.js';
import { ddProd, makeFlag } from './helpers.js';

describe('findEppoAudienceBlockers', () => {
	const mapping = new Map([[1, ddProd]]);
	const flagWith = (overrides: Partial<EppoAllocation>) =>
		makeFlag({
			id: 7,
			key: 'checkout',
			environments: [
				{ id: 1, name: 'Production', active: true, is_production: true },
			],
			allocations: [
				makeAllocation({
					id: 1,
					name: 'Holdout',
					environment_id: 1,
					variation_weight: [{ id: 50, variation_id: 1, weight: 100 }],
					...overrides,
				}),
			],
		});

	it('allows resolved IS_IN references', () => {
		const flag = flagWith({ audiences: [{ audience_id: 3, type: 'IS_IN' }] });
		expect(
			findEppoAudienceBlockers(flag, mapping, new Map([[3, 'sf-3']])),
		).toEqual([]);
	});

	it('blocks IS_NOT_IN references, which Datadog cannot negate', () => {
		const flag = flagWith({
			audiences: [{ audience_id: 3, type: 'IS_NOT_IN' }],
		});
		expect(
			findEppoAudienceBlockers(
				flag,
				mapping,
				new Map([[3, 'sf-3']]),
				new Map([[3, { name: 'Power users', reason: 'unused' }]]),
			),
		).toEqual([
			'Flag "checkout" (Production): targeting filter "Holdout" excludes subjects in audience "Power users", but Datadog saved filters cannot be negated. Migrate this flag manually.',
		]);
	});

	it('blocks references to audiences without a saved filter, with the reason', () => {
		const flag = flagWith({ audiences: [{ audience_id: 3, type: 'IS_IN' }] });
		expect(
			findEppoAudienceBlockers(
				flag,
				mapping,
				new Map(),
				new Map([
					[
						3,
						{
							name: 'Power users',
							reason: 'Failed to create saved filter: invalid rule',
						},
					],
				]),
			),
		).toEqual([
			'Flag "checkout" (Production): targeting filter "Holdout" uses audience "Power users", which could not be migrated as a saved filter: Failed to create saved filter: invalid rule.',
		]);
		expect(findEppoAudienceBlockers(flag, mapping, new Map())).toEqual([
			'Flag "checkout" (Production): targeting filter "Holdout" uses audience 3, which could not be migrated as a saved filter: it is not an active Eppo audience.',
		]);
	});

	it('blocks every reference when audience migration failed', () => {
		const flag = flagWith({ audiences: [{ audience_id: 3, type: 'IS_IN' }] });
		expect(
			findEppoAudienceBlockers(flag, mapping, undefined, new Map(), 'timeout'),
		).toEqual([
			'Flag "checkout" (Production): targeting filter "Holdout" uses audience 3, which could not be migrated as a saved filter: audience migration failed (timeout).',
		]);
	});

	it.each([
		{ enabled: false },
		{ percent_exposure: 0 },
	])('ignores targeting filters that serve nobody (%j)', (overrides) => {
		const flag = flagWith({
			...overrides,
			audiences: [{ audience_id: 3, type: 'IS_NOT_IN' }],
		});
		expect(findEppoAudienceBlockers(flag, mapping, new Map())).toEqual([]);
	});

	it('ignores unmapped environments', () => {
		const flag = flagWith({
			audiences: [{ audience_id: 3, type: 'IS_NOT_IN' }],
		});
		expect(findEppoAudienceBlockers(flag, new Map(), new Map())).toEqual([]);
	});

	it.each([
		['IS_IN', 'EPPO'],
		['IS_NOT_IN', 'EPPO'],
		['IS_IN', 'DATADOG'],
		['IS_NOT_IN', 'DATADOG'],
	] as const)('ignores targeting filters weighted only on deactivated variations (%s, %s bucketing)', (type, bucketingMode) => {
		const flag = flagWith({ audiences: [{ audience_id: 3, type }] });
		flag.variations = flag.variations?.map((variation) =>
			variation.id === 1 ? { ...variation, is_active: false } : variation,
		);
		expect(findEppoAudienceBlockers(flag, mapping, new Map())).toEqual([]);
		// buildAllocations drops the same targeting filter.
		expect(
			buildAllocations(
				flag,
				mapping,
				undefined,
				new Map(),
				undefined,
				bucketingMode,
			),
		).toEqual([]);
	});

	it('ignores targeting filters without weights', () => {
		const flag = flagWith({
			variation_weight: [],
			audiences: [{ audience_id: 3, type: 'IS_NOT_IN' }],
		});
		expect(findEppoAudienceBlockers(flag, mapping, new Map())).toEqual([]);
	});
});

describe('unreportedAudienceResults', () => {
	const mapping = new Map([[1, ddProd]]);
	const flag = makeFlag({
		id: 7,
		key: 'checkout',
		environments: [
			{ id: 1, name: 'Production', active: true, is_production: true },
		],
		allocations: [
			makeAllocation({
				id: 1,
				environment_id: 1,
				variation_weight: [{ id: 50, variation_id: 1, weight: 100 }],
				audiences: [
					{ audience_id: 3, type: 'IS_IN' },
					{ audience_id: 4, type: 'IS_NOT_IN' },
				],
			}),
			makeAllocation({
				id: 2,
				environment_id: 1,
				enabled: false,
				variation_weight: [{ id: 51, variation_id: 1, weight: 100 }],
				audiences: [{ audience_id: 5, type: 'IS_IN' }],
			}),
		],
	});

	it('reports referenced audiences missing from the active inventory', () => {
		expect(
			unreportedAudienceResults([flag, flag], mapping, [
				{ status: 'created', sourceId: '3', sourceName: 'Power users' },
			]),
		).toEqual([
			{
				status: 'skipped',
				sourceId: '4',
				sourceName: '4',
				details: 'Not found among active Eppo audiences',
			},
		]);
	});

	it('reports every referenced audience as failed when audience migration failed', () => {
		expect(unreportedAudienceResults([flag], mapping, [], 'timeout')).toEqual([
			{
				status: 'failed',
				sourceId: '3',
				sourceName: '3',
				details: 'Audience migration failed: timeout',
			},
			{
				status: 'failed',
				sourceId: '4',
				sourceName: '4',
				details: 'Audience migration failed: timeout',
			},
		]);
	});
});

describe('migrateAudiences — unusable saved filters', () => {
	let eppoMock: AxiosMockAdapter;
	let ddMock: AxiosMockAdapter;
	const audience: EppoAudience = {
		id: 42,
		name: 'US Users',
		description: '',
		targeting_rules: [
			{
				id: 10,
				conditions: [
					{ operator: 'ONE_OF', attribute: 'country', values: ['US'] },
				],
			},
		],
		is_archived: false,
	};

	beforeEach(() => {
		eppoMock = new AxiosMockAdapter(eppoClient as never);
		ddMock = new AxiosMockAdapter(ddClient as never);
	});

	afterEach(() => {
		eppoMock.restore();
		ddMock.restore();
	});

	it('stops using an existing saved filter whose update failed', async () => {
		eppoMock
			.onGet('https://eppo.cloud/api/v1/audiences')
			.reply(200, [audience]);
		ddMock
			.onGet('https://api.datadoghq.com/api/v2/feature-flags/saved-filters')
			.reply(200, {
				data: [
					{
						id: 'sf-existing',
						attributes: {
							name: audience.name,
							migration_metadata: { provider: 'eppo', audience_id: 42 },
						},
					},
				],
				meta: { total: 1 },
			});
		ddMock
			.onPut(
				'https://api.datadoghq.com/api/v2/feature-flags/saved-filters/sf-existing',
			)
			.reply(500, { errors: [{ detail: 'boom' }] });

		const result = await migrateAudiences({
			eppoApiKey: 'eppo-key',
			ddApiKey: 'dd-key',
			ddAppKey: 'dd-app',
			ddSite: 'datadoghq.com',
		});

		expect(result.savedFilterLookup.has(42)).toBe(false);
		expect([...result.fingerprintLookup.values()]).not.toContain('sf-existing');
		expect(result.unmigrated).toEqual(
			new Map([
				[
					42,
					{
						name: 'US Users',
						reason: 'Failed to update existing saved filter: boom',
					},
				],
			]),
		);
	});

	it('records skipped audiences as unmigrated', async () => {
		eppoMock
			.onGet('https://eppo.cloud/api/v1/audiences')
			.reply(200, [{ ...audience, targeting_rules: [] }]);
		ddMock
			.onGet('https://api.datadoghq.com/api/v2/feature-flags/saved-filters')
			.reply(200, { data: [], meta: { total: 0 } });

		const result = await migrateAudiences({
			eppoApiKey: 'eppo-key',
			ddApiKey: 'dd-key',
			ddAppKey: 'dd-app',
			ddSite: 'datadoghq.com',
		});

		expect(result.unmigrated.get(42)).toEqual({
			name: 'US Users',
			reason: 'Audience has no targeting rules',
		});
	});
});
