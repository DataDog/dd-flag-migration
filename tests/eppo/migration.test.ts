/**
 * Unit tests for Eppo → Datadog migration functions:
 * mapVariationType, mapOperator, buildVariants, buildTargetingRules,
 * buildAllocations, getEnvsToEnable,
 * buildDefaultVariantKeyPerEnv, and team tags.
 */
import { describe, expect, it } from '@jest/globals';
import type { DatadogEnvironment } from '../../src/datadog/types.js';
import {
	buildAllocations,
	buildDefaultVariantKeyPerEnv,
	buildEppoFlagTags,
	buildTargetingRules,
	buildVariants,
	getEnvsToDisable,
	getEnvsToEnable,
	indexEppoTeamsByFlagId,
	mapOperator,
	mapVariationType,
	matchDatadogTeamHandle,
	toCreateFlagVariants,
} from '../../src/eppo/helpers/migration.js';
import { ddDev, ddProd, makeAllocation, makeFlag } from './helpers.js';

// ─── mapVariationType ─────────────────────────────────────────────────────────

describe('mapVariationType', () => {
	it('maps BOOLEAN to BOOLEAN', () => {
		expect(mapVariationType('BOOLEAN')).toBe('BOOLEAN');
	});

	it('maps boolean (lowercase) to BOOLEAN', () => {
		expect(mapVariationType('boolean')).toBe('BOOLEAN');
	});

	it('maps INTEGER to INTEGER', () => {
		expect(mapVariationType('INTEGER')).toBe('INTEGER');
	});

	it('maps NUMERIC to NUMERIC', () => {
		expect(mapVariationType('NUMERIC')).toBe('NUMERIC');
	});

	it('maps JSON to JSON', () => {
		expect(mapVariationType('JSON')).toBe('JSON');
	});

	it('maps STRING to STRING', () => {
		expect(mapVariationType('STRING')).toBe('STRING');
	});

	it('maps unknown types to STRING', () => {
		expect(mapVariationType('UNKNOWN')).toBe('STRING');
		expect(mapVariationType('custom')).toBe('STRING');
	});
});

// ─── mapOperator ──────────────────────────────────────────────────────────────

describe('mapOperator', () => {
	it('maps ONE_OF to ONE_OF', () => {
		expect(mapOperator('ONE_OF')).toBe('ONE_OF');
	});

	it('maps NOT_ONE_OF to NOT_ONE_OF', () => {
		expect(mapOperator('NOT_ONE_OF')).toBe('NOT_ONE_OF');
	});

	it('maps MATCHES to MATCHES', () => {
		expect(mapOperator('MATCHES')).toBe('MATCHES');
	});

	it('maps LT to LT when no values provided', () => {
		expect(mapOperator('LT')).toBe('LT');
	});

	it('maps LTE to LTE when no values provided', () => {
		expect(mapOperator('LTE')).toBe('LTE');
	});

	it('maps GT to GT when no values provided', () => {
		expect(mapOperator('GT')).toBe('GT');
	});

	it('maps GTE to GTE when no values provided', () => {
		expect(mapOperator('GTE')).toBe('GTE');
	});

	it('maps IS_NULL to IS_NULL', () => {
		expect(mapOperator('IS_NULL')).toBe('IS_NULL');
	});

	it('passes through unknown operators uppercased', () => {
		expect(mapOperator('customOp')).toBe('CUSTOMOP');
	});

	it('handles lowercase known operators', () => {
		expect(mapOperator('one_of')).toBe('ONE_OF');
		expect(mapOperator('matches')).toBe('MATCHES');
	});

	// semver detection
	it('maps LT to SEMVER_LT when all values are valid semver', () => {
		expect(mapOperator('LT', ['2.3.0'])).toBe('SEMVER_LT');
	});

	it('maps LTE to SEMVER_LTE when all values are valid semver', () => {
		expect(mapOperator('LTE', ['1.0.0'])).toBe('SEMVER_LTE');
	});

	it('maps GT to SEMVER_GT when all values are valid semver', () => {
		expect(mapOperator('GT', ['0.9.1'])).toBe('SEMVER_GT');
	});

	it('maps GTE to SEMVER_GTE when all values are valid semver', () => {
		expect(mapOperator('GTE', ['2.10.0'])).toBe('SEMVER_GTE');
	});

	it('maps GTE to SEMVER_GTE for semver with pre-release tag', () => {
		expect(mapOperator('GTE', ['1.0.0-beta.1'])).toBe('SEMVER_GTE');
	});

	it('keeps LT as LT when values are numeric strings', () => {
		expect(mapOperator('LT', ['18'])).toBe('LT');
	});

	it('keeps GTE as GTE when values are numeric strings', () => {
		expect(mapOperator('GTE', ['100'])).toBe('GTE');
	});

	it('keeps LT as LT when values array is empty', () => {
		expect(mapOperator('LT', [])).toBe('LT');
	});

	it('keeps GTE as GTE when any value is not valid semver (mixed)', () => {
		expect(mapOperator('GTE', ['2.3.0', 'not-semver'])).toBe('GTE');
	});

	it('keeps GT as GT when value is a plain version string without patch', () => {
		expect(mapOperator('GT', ['2.3'])).toBe('GT');
	});
});

// ─── buildVariants ───────────────────────────────────────────────────────────

describe('buildVariants', () => {
	it('uses slugified names as keys when names are unique', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [
				{ id: 100, name: 'Control', variant_key: 'control' },
				{ id: 200, name: 'Treatment A', variant_key: 'treatment-a' },
			],
		});

		expect(buildVariants(flag)).toEqual([
			{
				key: 'control',
				name: 'Control',
				value: 'control',
				sourceId: '100',
			},
			{
				key: 'treatment-a',
				name: 'Treatment A',
				value: 'treatment-a',
				sourceId: '200',
			},
		]);
	});

	it('adds numeric suffixes to duplicate slugified names', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [
				{ id: 100, name: 'Same Name', variant_key: 'control' },
				{ id: 200, name: 'Same Name', variant_key: 'treatment' },
			],
		});

		expect(buildVariants(flag).map((v) => v.key)).toEqual([
			'same-name',
			'same-name-1',
		]);
	});

	it('keeps generated keys unique when numeric suffixes collide with another name', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [
				{ id: 100, name: 'Same Name 1', variant_key: 'first' },
				{ id: 1000, name: 'Same Name', variant_key: 'second' },
				{ id: 200, name: 'Same Name', variant_key: 'third' },
			],
		});

		expect(buildVariants(flag).map((v) => v.key)).toEqual([
			'same-name-1',
			'same-name',
			'same-name-2',
		]);
	});

	it.each([
		['JSON', '[]', '{"value":[]}', true],
		['JSON', ' [[1],null] ', '{"value":[[1],null]}', true],
		['JSON', '{"value":[[1],null]}', '{"value":[[1],null]}', false],
		['JSON', '{"nested":{"array":[1]}}', '{"nested":{"array":[1]}}', false],
		['JSON', 'null', 'null', false],
		['JSON', '[1,]', '[1,]', false],
		['STRING', '[1]', '[1]', false],
	])('serializes %s input %s for flag creation', (type, raw, value, hint) => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variation_type: type,
			variations: [{ id: 100, name: 'Test Variant', variant_key: raw }],
		});

		expect(toCreateFlagVariants(buildVariants(flag))).toEqual([
			{
				key: 'test-variant',
				name: 'Test Variant',
				value,
				migration_metadata: {
					provider: 'eppo',
					source_id: '100',
					source_key: 'test-variant',
					...(hint ? { is_top_level_array: true } : {}),
				},
			},
		]);
	});

	it('keeps wrapping without a hint when target or source lineage is unresolved', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variation_type: 'JSON',
			variations: [{ id: 100, name: 'Array', variant_key: '[1]' }],
		});
		for (const variants of [
			buildVariants(flag, false),
			buildVariants({ ...flag, id: Number.NaN }),
		]) {
			expect(variants[0]?.value).toBe('{"value":[1]}');
			expect(variants[0]).not.toHaveProperty('isEppoTopLevelArray');
		}
	});
});

// ─── buildTargetingRules ──────────────────────────────────────────────────────

describe('buildTargetingRules', () => {
	it('returns empty array for allocation with no targeting rules', () => {
		const alloc = makeAllocation({ id: 1, targeting_rules: [] });
		expect(buildTargetingRules(alloc)).toEqual([]);
	});

	it('converts a simple ONE_OF condition', () => {
		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [
				{
					conditions: [
						{ operator: 'ONE_OF', attribute: 'country', values: ['US', 'CA'] },
					],
				},
			],
		});
		const result = buildTargetingRules(alloc);
		expect(result).toEqual([
			{
				conditions: [
					{ operator: 'ONE_OF', attribute: 'country', value: ['US', 'CA'] },
				],
			},
		]);
	});

	it('converts multiple conditions in a single rule', () => {
		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [
				{
					conditions: [
						{ operator: 'ONE_OF', attribute: 'country', values: ['US'] },
						{ operator: 'GTE', attribute: 'age', values: ['18'] },
					],
				},
			],
		});
		const result = buildTargetingRules(alloc);
		expect(result).toHaveLength(1);
		expect(result[0].conditions).toHaveLength(2);
		expect(result[0].conditions[0].operator).toBe('ONE_OF');
		expect(result[0].conditions[1].operator).toBe('GTE');
	});

	it('converts multiple targeting rules', () => {
		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [
				{
					conditions: [
						{ operator: 'ONE_OF', attribute: 'country', values: ['US'] },
					],
				},
				{
					conditions: [
						{
							operator: 'MATCHES',
							attribute: 'email',
							values: ['.*@test.com'],
						},
					],
				},
			],
		});
		const result = buildTargetingRules(alloc);
		expect(result).toHaveLength(2);
	});

	it('filters out rules with no conditions', () => {
		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [
				{ conditions: [] },
				{
					conditions: [
						{ operator: 'ONE_OF', attribute: 'plan', values: ['pro'] },
					],
				},
			],
		});
		const result = buildTargetingRules(alloc);
		expect(result).toHaveLength(1);
		expect(result[0].conditions[0].attribute).toBe('plan');
	});

	it('handles undefined targeting_rules', () => {
		const alloc = makeAllocation({ id: 1 });
		alloc.targeting_rules = undefined as never;
		expect(buildTargetingRules(alloc)).toEqual([]);
	});

	it('maps condition values to the value field', () => {
		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [
				{
					conditions: [
						{
							operator: 'NOT_ONE_OF',
							attribute: 'group',
							values: ['beta', 'alpha'],
						},
					],
				},
			],
		});
		const result = buildTargetingRules(alloc);
		expect(result[0].conditions[0].value).toEqual(['beta', 'alpha']);
	});

	it('maps GTE with semver values to SEMVER_GTE', () => {
		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [
				{
					conditions: [
						{
							operator: 'GTE',
							attribute: 'app.version',
							values: ['2.3.0'],
						},
					],
				},
			],
		});
		const result = buildTargetingRules(alloc);
		expect(result[0].conditions[0].operator).toBe('SEMVER_GTE');
		expect(result[0].conditions[0].value).toEqual(['2.3.0']);
	});

	it('keeps GTE as GTE for numeric (non-semver) values', () => {
		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [
				{
					conditions: [{ operator: 'GTE', attribute: 'age', values: ['18'] }],
				},
			],
		});
		const result = buildTargetingRules(alloc);
		expect(result[0].conditions[0].operator).toBe('GTE');
	});

	it('falls back to numeric operator when only some values are valid semver', () => {
		const alloc = makeAllocation({
			id: 1,
			targeting_rules: [
				{
					conditions: [
						{
							operator: 'LT',
							attribute: 'app.version',
							values: ['2.3.0', 'not-a-semver'],
						},
					],
				},
			],
		});
		const result = buildTargetingRules(alloc);
		expect(result[0].conditions[0].operator).toBe('LT');
	});
});

// ─── buildAllocations ─────────────────────────────────────────────────────────

describe('buildAllocations', () => {
	it('returns empty array when flag has no variations', () => {
		const flag = makeFlag({ id: 1, key: 'test', variations: [] });
		const mapping = new Map<number, DatadogEnvironment>([[10, ddDev]]);
		expect(buildAllocations(flag, mapping)).toEqual([]);
	});

	it('builds allocations from Eppo allocations with variant weights', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test-flag',
			variations: [
				{ id: 100, name: 'On', variant_key: 'on' },
				{ id: 200, name: 'Off', variant_key: 'off' },
			],
			environments: [
				{ id: 10, name: 'Production', active: true, is_production: true },
			],
			allocations: [
				makeAllocation({
					id: 1,
					key: 'alloc-prod',
					name: 'Production Allocation',
					environment_id: 10,
					variation_weight: [
						{ variation_id: 100, weight: 70 },
						{ variation_id: 200, weight: 30 },
					],
				}),
			],
		});

		const mapping = new Map<number, DatadogEnvironment>([[10, ddProd]]);
		const allocations = buildAllocations(flag, mapping);

		expect(allocations).toHaveLength(1);
		expect(allocations[0].environment_id).toBe('dd-prod');
		expect(allocations[0].name).toBe('Production Allocation');
		expect(allocations[0].key).toBe('alloc-prod');
		expect(allocations[0].type).toBe('FEATURE_GATE');
		expect(allocations[0].variant_weights).toEqual([
			{ variant_key: 'on', value: 70 },
			{ variant_key: 'off', value: 30 },
		]);
	});

	it('uses stable unique variant keys for duplicate Eppo variation names', () => {
		const flag = makeFlag({
			id: 1,
			key: 'duplicate-names',
			variations: [
				{ id: 100, name: 'Same', variant_key: 'control' },
				{ id: 200, name: 'Same', variant_key: 'treatment' },
			],
			environments: [
				{ id: 10, name: 'Production', active: true, is_production: true },
			],
			allocations: [
				makeAllocation({
					id: 1,
					environment_id: 10,
					variation_weight: [
						{ variation_id: 100, weight: 40 },
						{ variation_id: 200, weight: 60 },
					],
				}),
			],
		});

		const mapping = new Map<number, DatadogEnvironment>([[10, ddProd]]);
		const allocations = buildAllocations(flag, mapping);

		expect(allocations[0].variant_weights).toEqual([
			{ variant_key: 'same', value: 40 },
			{ variant_key: 'same-1', value: 60 },
		]);
	});

	it("sends Eppo's raw variant weights", () => {
		const flag = makeFlag({
			id: 1,
			key: 'test-flag',
			variations: [
				{ id: 100, name: 'On', variant_key: 'on' },
				{ id: 200, name: 'Off', variant_key: 'off' },
			],
			environments: [
				{ id: 10, name: 'Production', active: true, is_production: true },
			],
			allocations: [
				makeAllocation({
					id: 1,
					environment_id: 10,
					variation_weight: [
						{ variation_id: 100, weight: 3 },
						{ variation_id: 200, weight: 7 },
					],
				}),
			],
		});

		const mapping = new Map<number, DatadogEnvironment>([[10, ddProd]]);
		const allocations = buildAllocations(flag, mapping);

		expect(allocations[0].variant_weights).toEqual([
			{ variant_key: 'on', value: 3 },
			{ variant_key: 'off', value: 7 },
		]);
	});

	it('returns no allocations for active env with no Eppo allocations (serves default)', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test-flag',
			variations: [
				{ id: 100, name: 'On', variant_key: 'on' },
				{ id: 200, name: 'Off', variant_key: 'off' },
			],
			environments: [
				{ id: 10, name: 'Development', active: true, is_production: false },
			],
			allocations: [],
		});

		const mapping = new Map<number, DatadogEnvironment>([[10, ddDev]]);
		const allocations = buildAllocations(flag, mapping);

		expect(allocations).toHaveLength(0);
	});

	it('returns no allocations for inactive env with no Eppo allocations', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test-flag',
			variations: [
				{ id: 100, name: 'On', variant_key: 'on' },
				{ id: 200, name: 'Off', variant_key: 'off' },
			],
			environments: [
				{ id: 10, name: 'Development', active: false, is_production: false },
			],
			allocations: [],
		});

		const mapping = new Map<number, DatadogEnvironment>([[10, ddDev]]);
		const allocations = buildAllocations(flag, mapping);

		expect(allocations).toHaveLength(0);
	});

	it('includes targeting rules on allocations', () => {
		const flag = makeFlag({
			id: 1,
			key: 'targeted-flag',
			variations: [
				{ id: 100, name: 'On', variant_key: 'on' },
				{ id: 200, name: 'Off', variant_key: 'off' },
			],
			environments: [
				{ id: 10, name: 'Production', active: true, is_production: true },
			],
			allocations: [
				makeAllocation({
					id: 1,
					environment_id: 10,
					variation_weight: [
						{ variation_id: 100, weight: 100 },
						{ variation_id: 200, weight: 0 },
					],
					targeting_rules: [
						{
							conditions: [
								{ operator: 'ONE_OF', attribute: 'country', values: ['US'] },
							],
						},
					],
				}),
			],
		});

		const mapping = new Map<number, DatadogEnvironment>([[10, ddProd]]);
		const allocations = buildAllocations(flag, mapping);

		expect(allocations[0].targeting_rules).toEqual([
			{
				conditions: [
					{ operator: 'ONE_OF', attribute: 'country', value: ['US'] },
				],
			},
		]);
	});

	it('omits targeting_rules when allocation has none', () => {
		const flag = makeFlag({
			id: 1,
			key: 'no-rules-flag',
			variations: [
				{ id: 100, name: 'On', variant_key: 'on' },
				{ id: 200, name: 'Off', variant_key: 'off' },
			],
			environments: [
				{ id: 10, name: 'Production', active: true, is_production: true },
			],
			allocations: [
				makeAllocation({
					id: 1,
					environment_id: 10,
					variation_weight: [
						{ variation_id: 100, weight: 100 },
						{ variation_id: 200, weight: 0 },
					],
					targeting_rules: [],
				}),
			],
		});

		const mapping = new Map<number, DatadogEnvironment>([[10, ddProd]]);
		const allocations = buildAllocations(flag, mapping);

		expect(allocations[0].targeting_rules).toBeUndefined();
	});

	it('builds allocations for multiple environments', () => {
		const flag = makeFlag({
			id: 1,
			key: 'multi-env',
			variations: [
				{ id: 100, name: 'On', variant_key: 'on' },
				{ id: 200, name: 'Off', variant_key: 'off' },
			],
			environments: [
				{ id: 10, name: 'Development', active: true, is_production: false },
				{ id: 20, name: 'Production', active: true, is_production: true },
			],
			allocations: [
				makeAllocation({
					id: 1,
					environment_id: 10,
					variation_weight: [
						{ variation_id: 100, weight: 100 },
						{ variation_id: 200, weight: 0 },
					],
				}),
				makeAllocation({
					id: 2,
					environment_id: 20,
					variation_weight: [
						{ variation_id: 100, weight: 50 },
						{ variation_id: 200, weight: 50 },
					],
				}),
			],
		});

		const mapping = new Map<number, DatadogEnvironment>([
			[10, ddDev],
			[20, ddProd],
		]);
		const allocations = buildAllocations(flag, mapping);

		expect(allocations).toHaveLength(2);
		expect(allocations[0].environment_id).toBe('dd-dev');
		expect(allocations[1].environment_id).toBe('dd-prod');
	});

	it('builds allocations in every Datadog environment mapped from one Eppo environment', () => {
		const flag = makeFlag({
			id: 1,
			key: 'one-to-many',
			variations: [
				{ id: 100, name: 'On', variant_key: 'on' },
				{ id: 200, name: 'Off', variant_key: 'off' },
			],
			environments: [
				{ id: 10, name: 'Production', active: true, is_production: true },
			],
			allocations: [
				makeAllocation({
					id: 1,
					environment_id: 10,
					variation_weight: [{ variation_id: 100, weight: 100 }],
				}),
			],
		});

		const allocations = buildAllocations(
			flag,
			new Map([[10, [ddDev, ddProd]]]),
		);

		expect(allocations.map((allocation) => allocation.environment_id)).toEqual([
			'dd-dev',
			'dd-prod',
		]);
	});

	it('skips allocations with zero total weight', () => {
		const flag = makeFlag({
			id: 1,
			key: 'zero-weight',
			variations: [
				{ id: 100, name: 'On', variant_key: 'on' },
				{ id: 200, name: 'Off', variant_key: 'off' },
			],
			environments: [
				{ id: 10, name: 'Production', active: true, is_production: true },
			],
			allocations: [
				makeAllocation({
					id: 1,
					environment_id: 10,
					variation_weight: [
						{ variation_id: 100, weight: 0 },
						{ variation_id: 200, weight: 0 },
					],
				}),
			],
		});

		const mapping = new Map<number, DatadogEnvironment>([[10, ddProd]]);
		const allocations = buildAllocations(flag, mapping);

		// Should still produce allocation, just with 0 values
		expect(allocations).toHaveLength(1);
		expect(allocations[0].variant_weights).toEqual([
			{ variant_key: 'on', value: 0 },
			{ variant_key: 'off', value: 0 },
		]);
	});

	it('skips allocations with unknown variation_ids', () => {
		const flag = makeFlag({
			id: 1,
			key: 'unknown-var',
			variations: [{ id: 100, name: 'On', variant_key: 'on' }],
			environments: [
				{ id: 10, name: 'Production', active: true, is_production: true },
			],
			allocations: [
				makeAllocation({
					id: 1,
					environment_id: 10,
					variation_weight: [{ variation_id: 999, weight: 100 }],
				}),
			],
		});

		const mapping = new Map<number, DatadogEnvironment>([[10, ddProd]]);
		const allocations = buildAllocations(flag, mapping);

		// Filtered out unknown variation_id 999, empty variant_weights → skipped
		expect(allocations).toHaveLength(0);
	});

	it('generates allocation key from flag key and env name when eppo key is missing', () => {
		const flag = makeFlag({
			id: 1,
			key: 'my-flag',
			variations: [
				{ id: 100, name: 'On', variant_key: 'on' },
				{ id: 200, name: 'Off', variant_key: 'off' },
			],
			environments: [
				{ id: 10, name: 'Production', active: true, is_production: true },
			],
			allocations: [
				makeAllocation({
					id: 42,
					key: '',
					environment_id: 10,
					variation_weight: [
						{ variation_id: 100, weight: 100 },
						{ variation_id: 200, weight: 0 },
					],
				}),
			],
		});

		const mapping = new Map<number, DatadogEnvironment>([[10, ddProd]]);
		const allocations = buildAllocations(flag, mapping);

		expect(allocations[0].key).toBe('my-flag-production-42');
	});

	it('uses eppo allocation name, falls back to env name', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [
				{ id: 100, name: 'On', variant_key: 'on' },
				{ id: 200, name: 'Off', variant_key: 'off' },
			],
			environments: [
				{ id: 10, name: 'Production', active: true, is_production: true },
			],
			allocations: [
				makeAllocation({
					id: 1,
					name: '',
					environment_id: 10,
					variation_weight: [
						{ variation_id: 100, weight: 100 },
						{ variation_id: 200, weight: 0 },
					],
				}),
			],
		});

		const mapping = new Map<number, DatadogEnvironment>([[10, ddProd]]);
		const allocations = buildAllocations(flag, mapping);

		expect(allocations[0].name).toBe('Production');
	});

	it('skips allocations with percent_exposure of 0 (Eppo passthrough)', () => {
		// A 0% serve / 100% passthrough allocation must be dropped entirely.
		// Without this guard, Datadog receives a catch-all allocation at 100% enabled.
		const flag = makeFlag({
			id: 1,
			key: 'test-flag',
			variations: [
				{ id: 100, name: 'enabled', variant_key: 'enabled' },
				{ id: 200, name: 'disabled', variant_key: 'disabled' },
			],
			environments: [
				{ id: 10, name: 'Production', active: true, is_production: true },
			],
			allocations: [
				makeAllocation({
					id: 1,
					key: 'alloc-passthrough',
					name: 'prod rollout',
					environment_id: 10,
					percent_exposure: 0,
					variation_weight: [{ variation_id: 100, weight: 100 }],
					targeting_rules: [],
				}),
			],
		});

		const mapping = new Map<number, DatadogEnvironment>([[10, ddProd]]);
		const allocations = buildAllocations(flag, mapping);

		expect(allocations).toHaveLength(0);
	});

	it('handles multiple allocations per environment', () => {
		const flag = makeFlag({
			id: 1,
			key: 'multi-alloc',
			variations: [
				{ id: 100, name: 'On', variant_key: 'on' },
				{ id: 200, name: 'Off', variant_key: 'off' },
			],
			environments: [
				{ id: 10, name: 'Production', active: true, is_production: true },
			],
			allocations: [
				makeAllocation({
					id: 1,
					key: 'alloc-targeted',
					name: 'Targeted',
					environment_id: 10,
					variation_weight: [
						{ variation_id: 100, weight: 100 },
						{ variation_id: 200, weight: 0 },
					],
					targeting_rules: [
						{
							conditions: [
								{ operator: 'ONE_OF', attribute: 'plan', values: ['pro'] },
							],
						},
					],
				}),
				makeAllocation({
					id: 2,
					key: 'alloc-default',
					name: 'Default',
					environment_id: 10,
					variation_weight: [
						{ variation_id: 100, weight: 0 },
						{ variation_id: 200, weight: 100 },
					],
				}),
			],
		});

		const mapping = new Map<number, DatadogEnvironment>([[10, ddProd]]);
		const allocations = buildAllocations(flag, mapping);

		expect(allocations).toHaveLength(2);
		expect(allocations[0].key).toBe('alloc-targeted');
		expect(allocations[0].targeting_rules).toBeDefined();
		expect(allocations[1].key).toBe('alloc-default');
		expect(allocations[1].targeting_rules).toBeUndefined();
	});
});

// ─── getEnvsToEnable ──────────────────────────────────────────────────────────

describe('getEnvsToEnable', () => {
	it('returns environments where flag is active', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			environments: [
				{ id: 10, name: 'Development', active: true, is_production: false },
				{ id: 20, name: 'Production', active: false, is_production: true },
			],
		});

		const mapping = new Map<number, DatadogEnvironment>([
			[10, ddDev],
			[20, ddProd],
		]);
		const result = getEnvsToEnable(flag, mapping);

		expect(result).toHaveLength(1);
		expect(result[0].id).toBe('dd-dev');
	});

	it('returns every Datadog environment mapped from an active Eppo environment', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			environments: [
				{ id: 10, name: 'Production', active: true, is_production: true },
			],
		});

		expect(
			getEnvsToEnable(flag, new Map([[10, [ddDev, ddProd]]])).map(
				(env) => env.id,
			),
		).toEqual(['dd-dev', 'dd-prod']);
	});

	it('returns empty when flag is inactive everywhere', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			environments: [
				{ id: 10, name: 'Development', active: false, is_production: false },
				{ id: 20, name: 'Production', active: false, is_production: true },
			],
		});

		const mapping = new Map<number, DatadogEnvironment>([
			[10, ddDev],
			[20, ddProd],
		]);
		expect(getEnvsToEnable(flag, mapping)).toEqual([]);
	});

	it('only returns mapped environments', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			environments: [
				{ id: 10, name: 'Development', active: true, is_production: false },
				{ id: 20, name: 'Staging', active: true, is_production: false },
			],
		});

		// Only dev is mapped
		const mapping = new Map<number, DatadogEnvironment>([[10, ddDev]]);
		const result = getEnvsToEnable(flag, mapping);

		expect(result).toHaveLength(1);
		expect(result[0].id).toBe('dd-dev');
	});

	it('returns all mapped active environments', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			environments: [
				{ id: 10, name: 'Development', active: true, is_production: false },
				{ id: 20, name: 'Production', active: true, is_production: true },
			],
		});

		const mapping = new Map<number, DatadogEnvironment>([
			[10, ddDev],
			[20, ddProd],
		]);
		const result = getEnvsToEnable(flag, mapping);

		expect(result).toHaveLength(2);
	});

	it('handles flag with no environments', () => {
		const flag = makeFlag({ id: 1, key: 'test', environments: [] });
		const mapping = new Map<number, DatadogEnvironment>([[10, ddDev]]);
		expect(getEnvsToEnable(flag, mapping)).toEqual([]);
	});
});

// ─── getEnvsToDisable ─────────────────────────────────────────────────────────

describe('getEnvsToDisable', () => {
	it('returns every Datadog environment mapped from an inactive Eppo environment', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			environments: [
				{ id: 10, name: 'Development', active: true, is_production: false },
				{ id: 20, name: 'Production', active: false, is_production: true },
			],
		});

		const result = getEnvsToDisable(
			flag,
			new Map<number, DatadogEnvironment | DatadogEnvironment[]>([
				[10, ddDev],
				[20, [ddDev, ddProd]],
			]),
		);

		expect(result.map((env) => env.id)).toEqual(['dd-dev', 'dd-prod']);
	});

	it('treats a missing mapped environment as inactive', () => {
		const flag = makeFlag({ id: 1, key: 'test', environments: [] });

		expect(getEnvsToDisable(flag, new Map([[10, ddDev]]))).toEqual([ddDev]);
	});
});

// ─── buildDefaultVariantKeyPerEnv ────────────────────────────────────────────

describe('buildDefaultVariantKeyPerEnv', () => {
	it('returns a map with the variant key for a single pure-default allocation', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [
				{ id: 100, name: 'true', variant_key: 'true' },
				{ id: 200, name: 'false', variant_key: 'false' },
			],
			allocations: [
				makeAllocation({
					id: 1,
					environment_id: 10,
					is_default: true,
					variation_weight: [{ variation_id: 200, weight: 1 }],
				}),
			],
		});
		const mapping = new Map([[10, ddProd]]);
		expect(buildDefaultVariantKeyPerEnv(flag, mapping)).toEqual(
			new Map([['dd-prod', 'false']]),
		);
	});

	it('uses stable unique variant keys for duplicate-name defaults', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [
				{ id: 100, name: 'Same', variant_key: 'control' },
				{ id: 200, name: 'Same', variant_key: 'treatment' },
			],
			allocations: [
				makeAllocation({
					id: 1,
					environment_id: 10,
					is_default: true,
					variation_weight: [{ variation_id: 200, weight: 1 }],
				}),
			],
		});
		const mapping = new Map([[10, ddProd]]);

		expect(buildDefaultVariantKeyPerEnv(flag, mapping)).toEqual(
			new Map([['dd-prod', 'same-1']]),
		);
	});

	it('sets the default variant in every Datadog environment mapped from one Eppo environment', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [{ id: 100, name: 'on', variant_key: 'on' }],
			allocations: [
				makeAllocation({
					id: 1,
					environment_id: 10,
					is_default: true,
					variation_weight: [{ variation_id: 100, weight: 1 }],
				}),
			],
		});

		expect(
			buildDefaultVariantKeyPerEnv(flag, new Map([[10, [ddDev, ddProd]]])),
		).toEqual(
			new Map([
				['dd-dev', 'on'],
				['dd-prod', 'on'],
			]),
		);
	});

	it('returns an empty map when no mapped env has a default allocation', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [{ id: 100, name: 'on', variant_key: 'on' }],
			allocations: [],
		});
		const mapping = new Map([[10, ddProd]]);
		expect(buildDefaultVariantKeyPerEnv(flag, mapping).size).toBe(0);
	});

	it('returns an empty map when the default allocation is not a pure default (is_default=false)', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [{ id: 100, name: 'on', variant_key: 'on' }],
			allocations: [
				makeAllocation({
					id: 1,
					environment_id: 10,
					is_default: false,
					variation_weight: [{ variation_id: 100, weight: 1 }],
				}),
			],
		});
		const mapping = new Map([[10, ddProd]]);
		expect(buildDefaultVariantKeyPerEnv(flag, mapping).size).toBe(0);
	});

	it('returns per-env keys when environments disagree on the default variant', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [
				{ id: 100, name: 'on', variant_key: 'on' },
				{ id: 200, name: 'off', variant_key: 'off' },
			],
			allocations: [
				makeAllocation({
					id: 1,
					environment_id: 10,
					is_default: true,
					variation_weight: [{ variation_id: 100, weight: 1 }],
				}),
				makeAllocation({
					id: 2,
					environment_id: 20,
					is_default: true,
					variation_weight: [{ variation_id: 200, weight: 1 }],
				}),
			],
		});
		const mapping = new Map<number, DatadogEnvironment>([
			[10, ddProd],
			[20, ddDev],
		]);
		expect(buildDefaultVariantKeyPerEnv(flag, mapping)).toEqual(
			new Map([
				['dd-prod', 'on'],
				['dd-dev', 'off'],
			]),
		);
	});

	it('returns entries for all envs when they agree on the same default variant', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [
				{ id: 100, name: 'on', variant_key: 'on' },
				{ id: 200, name: 'off', variant_key: 'off' },
			],
			allocations: [
				makeAllocation({
					id: 1,
					environment_id: 10,
					is_default: true,
					variation_weight: [{ variation_id: 200, weight: 1 }],
				}),
				makeAllocation({
					id: 2,
					environment_id: 20,
					is_default: true,
					variation_weight: [{ variation_id: 200, weight: 1 }],
				}),
			],
		});
		const mapping = new Map<number, DatadogEnvironment>([
			[10, ddProd],
			[20, ddDev],
		]);
		expect(buildDefaultVariantKeyPerEnv(flag, mapping)).toEqual(
			new Map([
				['dd-prod', 'off'],
				['dd-dev', 'off'],
			]),
		);
	});

	it('maps a split default to its first variation (the split stays as a catch-all)', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [
				{ id: 100, name: 'on', variant_key: 'on' },
				{ id: 200, name: 'off', variant_key: 'off' },
			],
			allocations: [
				makeAllocation({
					id: 1,
					environment_id: 10,
					is_default: true,
					variation_weight: [
						{ variation_id: 100, weight: 1 },
						{ variation_id: 200, weight: 1 },
					],
				}),
			],
		});
		const mapping = new Map([[10, ddProd]]);
		expect(buildDefaultVariantKeyPerEnv(flag, mapping)).toEqual(
			new Map([['dd-prod', 'on']]),
		);
	});

	it('maps single and split defaults per environment', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [
				{ id: 100, name: 'on', variant_key: 'on' },
				{ id: 200, name: 'off', variant_key: 'off' },
			],
			allocations: [
				makeAllocation({
					id: 1,
					environment_id: 10,
					is_default: true,
					variation_weight: [{ variation_id: 100, weight: 1 }],
				}),
				makeAllocation({
					id: 2,
					environment_id: 20,
					is_default: true,
					variation_weight: [
						{ variation_id: 100, weight: 1 },
						{ variation_id: 200, weight: 1 },
					],
				}),
			],
		});
		const mapping = new Map<number, DatadogEnvironment>([
			[10, ddProd],
			[20, ddDev],
		]);
		// ddDev (env 20) has a split default: it keeps its catch-all targeting
		// filter, and its default is the split's first variation.
		expect(buildDefaultVariantKeyPerEnv(flag, mapping)).toEqual(
			new Map([
				['dd-prod', 'on'],
				['dd-dev', 'on'],
			]),
		);
	});

	it('returns empty map when default allocation has audiences (not a pure default)', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [{ id: 100, name: 'on', variant_key: 'on' }],
			allocations: [
				{
					...makeAllocation({
						id: 1,
						environment_id: 10,
						is_default: true,
						variation_weight: [{ variation_id: 100, weight: 1 }],
					}),
					audiences: [{ audience_id: 99, type: 'IS_IN' }],
				},
			],
		});
		const mapping = new Map([[10, ddProd]]);
		expect(buildDefaultVariantKeyPerEnv(flag, mapping).size).toBe(0);
	});

	it('returns empty map when default allocation has targeting rules (not a pure default)', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [{ id: 100, name: 'on', variant_key: 'on' }],
			allocations: [
				makeAllocation({
					id: 1,
					environment_id: 10,
					is_default: true,
					variation_weight: [{ variation_id: 100, weight: 1 }],
					targeting_rules: [
						{
							conditions: [
								{ operator: 'ONE_OF', attribute: 'country', values: ['US'] },
							],
						},
					],
				}),
			],
		});
		const mapping = new Map([[10, ddProd]]);
		expect(buildDefaultVariantKeyPerEnv(flag, mapping).size).toBe(0);
	});
});

// ─── buildAllocations — defaultVariantKeyPerEnv ───────────────────────────────

describe('buildAllocations with defaultVariantKeyPerEnv', () => {
	it('skips pure-default allocations for envs in the map', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [
				{ id: 100, name: 'true', variant_key: 'true' },
				{ id: 200, name: 'false', variant_key: 'false' },
			],
			environments: [
				{ id: 10, name: 'Production', active: true, is_production: true },
			],
			allocations: [
				makeAllocation({
					id: 1,
					key: 'alloc-audience',
					name: 'iOS',
					environment_id: 10,
					is_default: false,
					variation_weight: [{ variation_id: 100, weight: 1 }],
					audiences: [{ audience_id: 99, type: 'IS_IN' }],
				}),
				makeAllocation({
					id: 2,
					key: 'alloc-default',
					name: 'Default',
					environment_id: 10,
					is_default: true,
					variation_weight: [{ variation_id: 200, weight: 1 }],
				}),
			],
		});

		const mapping = new Map([[10, ddProd]]);
		const allocations = buildAllocations(
			flag,
			mapping,
			undefined,
			undefined,
			new Map([['dd-prod', 'false']]),
		);

		expect(allocations).toHaveLength(1);
		expect(allocations[0].key).toBe('alloc-audience');
	});

	it('retains pure-default allocations when env is not in the map', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [
				{ id: 100, name: 'true', variant_key: 'true' },
				{ id: 200, name: 'false', variant_key: 'false' },
			],
			environments: [
				{ id: 10, name: 'Production', active: true, is_production: true },
			],
			allocations: [
				makeAllocation({
					id: 1,
					key: 'alloc-audience',
					name: 'iOS',
					environment_id: 10,
					is_default: false,
					variation_weight: [{ variation_id: 100, weight: 1 }],
				}),
				makeAllocation({
					id: 2,
					key: 'alloc-default',
					name: 'Default',
					environment_id: 10,
					is_default: true,
					variation_weight: [{ variation_id: 200, weight: 1 }],
				}),
			],
		});

		const mapping = new Map([[10, ddProd]]);
		const allocations = buildAllocations(flag, mapping);

		expect(allocations).toHaveLength(2);
	});

	it('retains is_default=true allocation that has audiences (not a pure default)', () => {
		const flag = makeFlag({
			id: 1,
			key: 'test',
			variations: [{ id: 100, name: 'on', variant_key: 'on' }],
			environments: [
				{ id: 10, name: 'Production', active: true, is_production: true },
			],
			allocations: [
				{
					...makeAllocation({
						id: 1,
						key: 'alloc-with-audience',
						environment_id: 10,
						is_default: true,
						variation_weight: [{ variation_id: 100, weight: 1 }],
					}),
					audiences: [{ audience_id: 42, type: 'IS_IN' }],
				},
			],
		});

		const mapping = new Map([[10, ddProd]]);
		const allocations = buildAllocations(
			flag,
			mapping,
			undefined,
			undefined,
			new Map([['dd-prod', 'on']]),
		);

		expect(allocations).toHaveLength(1);
		expect(allocations[0].key).toBe('alloc-with-audience');
	});
});

// ─── Team Tags ────────────────────────────────────────────────────────────────

describe('indexEppoTeamsByFlagId', () => {
	it('indexes active team names by flag ID, including flags in several teams', () => {
		const index = indexEppoTeamsByFlagId([
			{ id: 1, name: 'Team A', feature_flags: [10, 11], archived_at: null },
			{ id: 2, name: 'Team B', feature_flags: ['11'] },
			{
				id: 3,
				name: 'Archived Team',
				feature_flags: [10],
				archived_at: '2026-01-01T00:00:00Z',
			},
		]);

		expect(index.get('10')).toEqual(['Team A']);
		expect(index.get('11')).toEqual(['Team A', 'Team B']);
	});

	it('ignores teams without flags or names', () => {
		const index = indexEppoTeamsByFlagId([
			{ id: 1, name: 'Team A' },
			{ id: 2, name: '', feature_flags: [10] },
		]);

		expect(index.size).toBe(0);
	});
});

describe('matchDatadogTeamHandle', () => {
	const ddTeams = [
		{ id: 'dd-1', handle: 'team-a', name: 'Alpha Squad' },
		{ id: 'dd-2', handle: 'beta', name: 'Team B' },
		{ id: 'dd-3', handle: 'default', name: 'Default' },
	];

	it('matches a Datadog handle exactly', () => {
		expect(matchDatadogTeamHandle('beta', ddTeams)).toBe('beta');
	});

	it('matches a Datadog handle by the slugified Eppo name', () => {
		expect(matchDatadogTeamHandle('Team A', ddTeams)).toBe('team-a');
	});

	it('matches a Datadog team name ignoring case', () => {
		expect(matchDatadogTeamHandle('team b', ddTeams)).toBe('beta');
	});

	it('does not match a name with no letters or digits to the default slug', () => {
		expect(matchDatadogTeamHandle('***', ddTeams)).toBeUndefined();
	});

	it('returns undefined when nothing matches', () => {
		expect(matchDatadogTeamHandle('Team C', ddTeams)).toBeUndefined();
	});
});

describe('buildEppoFlagTags', () => {
	it('adds deduplicated team tags to the Eppo tags', () => {
		expect(
			buildEppoFlagTags(['tag-a', 'team:team-a'], ['team-a', 'beta']),
		).toEqual(['tag-a', 'team:team-a', 'team:beta']);
	});

	it('returns the Eppo tags when no team matches', () => {
		expect(buildEppoFlagTags(['tag-a'])).toEqual(['tag-a']);
	});
});
