import fs from 'node:fs';
import path from 'node:path';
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
import type { DatadogOrgPair } from '../../src/datadog/orgs.js';
import { runDatadogMigration } from '../../src/datadog-migration/migrate.js';
import type { DatadogDryRunFile } from '../../src/datadog-migration/types.js';
import { buildDatadogMigrationRows } from '../../src/datadog-migration/xlsx.js';

const pair: DatadogOrgPair = {
	source: {
		role: 'source',
		apiKey: 'source-api',
		appKey: 'source-app',
		site: 'source.invalid',
	},
	target: {
		role: 'target',
		apiKey: 'target-api',
		appKey: 'target-app',
		site: 'target.invalid',
	},
};
const sourceBase = 'https://api.source.invalid/api/v2/feature-flags';
const targetBase = 'https://api.target.invalid/api/v2/feature-flags';

function resource(id: string, attributes: Record<string, unknown>) {
	return { id, attributes };
}

describe('Datadog migration workflow', () => {
	let mock: AxiosMockAdapter;
	let writes: string[];

	beforeEach(() => {
		mock = new AxiosMockAdapter(ddClient as never);
		writes = [];
		jest.spyOn(process.stdout, 'write').mockImplementation(((
			chunk: unknown,
		) => {
			writes.push(String(chunk));
			return true;
		}) as never);
		jest.spyOn(process.stderr, 'write').mockReturnValue(true as never);
		jest.spyOn(fs, 'existsSync').mockReturnValue(true);
		jest.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
	});

	afterEach(() => {
		mock.restore();
		jest.restoreAllMocks();
		process.exitCode = undefined;
	});

	function inventory(
		active: boolean,
		existing = true,
		jsonSchema?: string | null,
	) {
		for (const [base, org] of [
			[sourceBase, 'source'],
			[targetBase, 'target'],
		] as const) {
			mock.onGet(base).reply(200, {
				data:
					org === 'target' && !existing
						? []
						: [resource(`${org}-flag`, { key: 'config', name: 'Config' })],
				meta: { page: { total: org === 'target' && !existing ? 0 : 1 } },
			});
			mock.onGet(`${base}/environments`).reply(200, {
				data: [
					resource(`${org}-prod`, {
						name: 'Production',
						queries: ['prod'],
						is_production: true,
					}),
				],
			});
			mock.onGet(`${base}/${org}-flag`).reply(200, {
				data: resource(`${org}-flag`, {
					key: 'config',
					name: 'Config',
					value_type: 'JSON',
					json_schema: org === 'source' ? jsonSchema : '{"type":"string"}',
					variants: [
						{
							id: `${org}-variant`,
							key: 'config',
							name: 'Config',
							value: '{"enabled":true}',
						},
					],
					feature_flag_environments: [
						{
							environment_id: `${org}-prod`,
							status: active ? 'ENABLED' : 'DISABLED',
							default_variant_id: `${org}-variant`,
							allocations: [],
						},
					],
				}),
			});
		}
		mock.onPut(`${targetBase}/target-flag`).reply(200, {});
		mock
			.onPut(`${targetBase}/target-flag/environments/target-prod/allocations`)
			.reply(200, {});
		mock
			.onPost(`${targetBase}/target-flag/environments/target-prod/disable`)
			.reply(200, {});
	}

	async function run(dryRun = false): Promise<DatadogDryRunFile> {
		await runDatadogMigration(pair, dryRun, {
			tagMode: 'replace',
			nonInteractive: {
				envMap: [['Production', 'Production']],
				flagKeys: ['config'],
			},
		});
		const output = [...writes]
			.reverse()
			.find(
				(write) =>
					write.trimStart().startsWith('{') && write.includes('"summary"'),
			);
		if (!output) throw new Error('Missing migration report');
		return JSON.parse(output);
	}

	describe.each([true, false])('schema sync with active=%s', (active) => {
		it.each([
			{ dryRun: false, schema: '{"type":"object"}' },
			{ dryRun: true, schema: '{"type":"object"}' },
			{ dryRun: false, schema: null },
			{ dryRun: true, schema: null },
			{ dryRun: false, schema: undefined },
			{ dryRun: true, schema: undefined },
		])('replaces or removes the source schema: %j', async ({
			dryRun,
			schema,
		}) => {
			inventory(active, true, schema);
			mock
				.onPost(`${targetBase}/target-flag/environments/target-prod/enable`)
				.reply(200, {});
			const report = await run(dryRun);
			expect(report.failures).toEqual([]);
			expect(report.summary.synced).toBe(1);
			const attributes = { json_schema: schema ?? null };
			if (dryRun) {
				expect(report.requests).toContainEqual({
					method: 'PUT',
					path: '/api/v2/feature-flags/target-flag',
					body: { data: { type: 'feature-flags', attributes } },
				});
				expect(mock.history.put).toHaveLength(0);
				expect(mock.history.post).toHaveLength(0);
			} else {
				expect(
					mock.history.put
						.filter((request) => request.url === `${targetBase}/target-flag`)
						.map((request) => JSON.parse(request.data).data.attributes),
				).toContainEqual(attributes);
			}
		});
	});

	it.each([
		[false, 'migration'],
		[true, 'dry-run'],
	] as const)('saves the report (dryRun=%s) under a name Windows accepts', async (dryRun, prefix) => {
		inventory(true, true, '{"type":"object"}');
		mock
			.onPost(`${targetBase}/target-flag/environments/target-prod/enable`)
			.reply(200, {});
		await run(dryRun);

		const names = jest
			.mocked(fs.writeFileSync)
			.mock.calls.map(([file]) => path.basename(String(file)));
		expect(names).toEqual([
			expect.stringMatching(
				new RegExp(
					`^${prefix}-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z\\.json$`,
				),
			),
		]);
	});

	it.each([
		true,
		false,
	])('records pending enable approvals (existing=%s)', async (existing) => {
		inventory(true, existing);
		mock.onPost(targetBase).reply(201, {
			data: { id: 'target-flag', attributes: { key: 'config' } },
		});
		mock
			.onPost(`${targetBase}/target-flag/environments/target-prod/enable`)
			.reply(202, {});
		const report = await run();
		expect(report.failures).toEqual([]);
		expect(report.summary.enabled).toBe(0);
		expect(report.enableApprovalRequests).toEqual([
			{ key: 'config', env: 'Production' },
		]);
		expect(buildDatadogMigrationRows(report)[0].details).toContain(
			'Enable in Production is awaiting approval',
		);
	});

	it.each([
		false,
		true,
	])('records an empty saved filter report when no saved filters are referenced (dryRun=%s)', async (dryRun) => {
		inventory(false);
		const report = await run(dryRun);
		expect(report.savedFilters).toEqual([]);
	});

	describe('saved filter references in environments that will not be rewritten', () => {
		function multiEnvInventory(options: {
			productionStatus: 'ENABLED' | 'DISABLED';
			withStaging: boolean;
			existing: boolean;
			targetSavedFilterList?: number;
			productionTargeting?:
				| 'missing-saved-filter'
				| 'experiment'
				| 'experiment-with-missing-saved-filter';
			stagingTargeting?: 'experiment';
			sourceProductionAllocations?: unknown[];
			sourceValueType?: string;
			sourceVariants?: unknown[];
		}) {
			const { productionStatus, withStaging, existing } = options;
			for (const [base, org] of [
				[sourceBase, 'source'],
				[targetBase, 'target'],
			] as const) {
				mock.onGet(base).reply(200, {
					data:
						org === 'target' && !existing
							? []
							: [resource(`${org}-flag`, { key: 'config', name: 'Config' })],
					meta: { page: { total: org === 'target' && !existing ? 0 : 1 } },
				});
				mock.onGet(`${base}/environments`).reply(200, {
					data: [
						resource(`${org}-prod`, {
							name: 'Production',
							queries: ['prod'],
							is_production: true,
						}),
						resource(`${org}-staging`, {
							name: 'Staging',
							queries: ['staging'],
							is_production: false,
						}),
					],
				});
				const productionTargeting =
					options.productionTargeting ?? 'missing-saved-filter';
				const experimentTargeting =
					productionTargeting !== 'missing-saved-filter';
				const savedFilterTargeting = productionTargeting !== 'experiment';
				const sourceTargeting =
					org === 'source' && options.sourceProductionAllocations
						? options.sourceProductionAllocations
						: org === 'source'
							? [
									{
										key: 'internal',
										name: 'Internal',
										type: 'FEATURE_GATE',
										targeting_rules: savedFilterTargeting
											? [
													{
														conditions: [{ saved_filter_id: 'source-missing' }],
													},
												]
											: [],
										variant_weights: [{ variant_id: 'source-on', value: 100 }],
										...(experimentTargeting ? { experiment_id: 'exp-1' } : {}),
									},
								]
							: [];
				const stagingTargeting =
					org === 'source' && options.stagingTargeting === 'experiment'
						? [
								{
									key: 'beta',
									name: 'Beta',
									type: 'FEATURE_GATE',
									targeting_rules: [],
									variant_weights: [{ variant_id: 'source-on', value: 100 }],
									experiment_id: 'exp-2',
								},
							]
						: [];
				mock.onGet(`${base}/${org}-flag`).reply(200, {
					data: resource(`${org}-flag`, {
						key: 'config',
						name: 'Config',
						value_type:
							org === 'source'
								? (options.sourceValueType ?? 'BOOLEAN')
								: 'BOOLEAN',
						variants:
							org === 'source' && options.sourceVariants
								? options.sourceVariants
								: [
										{ id: `${org}-on`, key: 'on', name: 'On', value: 'true' },
										{
											id: `${org}-off`,
											key: 'off',
											name: 'Off',
											value: 'false',
										},
									],
						feature_flag_environments: [
							{
								environment_id: `${org}-prod`,
								status: productionStatus,
								default_variant_id: `${org}-off`,
								allocations: sourceTargeting,
							},
							{
								environment_id: `${org}-staging`,
								status: 'ENABLED',
								default_variant_id: `${org}-off`,
								allocations: stagingTargeting,
							},
						],
					}),
				});
			}
			mock.onGet(`${sourceBase}/saved-filters/source-missing`).reply(404);
			mock.onGet(`${sourceBase}/saved-filters`).reply(200, {
				data: [],
				meta: { total: 0 },
			});
			mock
				.onGet(`${targetBase}/saved-filters`)
				.reply(options.targetSavedFilterList ?? 200, {
					data: [],
					meta: { total: 0 },
				});
			mock.onPut(/\/target-flag(\/|$)/).reply(200, {});
			mock.onPost(/\/target-flag\/environments\//).reply(200, {});
			mock.onPost(targetBase).reply(201, {
				data: { id: 'target-flag', attributes: { key: 'config' } },
			});
			return withStaging
				? [
						['Production', 'Production'],
						['Staging', 'Staging'],
					]
				: [['Production', 'Production']];
		}

		async function runWith(
			envMap: string[][],
			dryRun: boolean,
		): Promise<DatadogDryRunFile> {
			await runDatadogMigration(pair, dryRun, {
				tagMode: 'replace',
				nonInteractive: {
					envMap: envMap as Array<[string, string]>,
					flagKeys: ['config'],
				},
			});
			const output = [...writes]
				.reverse()
				.find(
					(write) =>
						write.trimStart().startsWith('{') && write.includes('"summary"'),
				);
			if (!output) throw new Error('Missing migration report');
			return JSON.parse(output);
		}

		function writePaths(report: DatadogDryRunFile, dryRun: boolean): string[] {
			return dryRun
				? (report.requests ?? []).map((r) => `${r.method} ${r.path}`)
				: [...mock.history.post, ...mock.history.put].map(
						(r) =>
							`${r.method?.toUpperCase()} ${r.url?.replace('https://api.target.invalid', '')}`,
					);
		}

		it.each([
			[false, false],
			[false, true],
			[true, false],
			[true, true],
		])('syncs an existing flag and disables the inactive environment (dryRun=%s, active staging=%s)', async (dryRun, withStaging) => {
			const envMap = multiEnvInventory({
				productionStatus: 'DISABLED',
				withStaging,
				existing: true,
			});
			const report = await runWith(envMap, dryRun);
			expect(report.failures).toEqual([]);
			expect(report.summary).toMatchObject({ synced: 1, errored: 0 });
			expect(process.exitCode).toBeUndefined();
			const writes = writePaths(report, dryRun);
			expect(writes).toContain(
				'POST /api/v2/feature-flags/target-flag/environments/target-prod/disable',
			);
			expect(writes.some((w) => w.includes('target-prod/allocations'))).toBe(
				false,
			);
			expect(writes.some((w) => w.includes('target-staging/allocations'))).toBe(
				withStaging,
			);
			expect(report.savedFilters).toEqual([
				expect.objectContaining({ sourceId: 'source-missing' }),
			]);
		});

		it.each([
			{ productionStatus: 'ENABLED', existing: true },
			{ productionStatus: 'DISABLED', existing: false },
		] as const)('fails a flag whose written targeting uses the filter: %j', async ({
			productionStatus,
			existing,
		}) => {
			const envMap = multiEnvInventory({
				productionStatus,
				withStaging: false,
				existing,
			});
			const report = await runWith(envMap, false);
			expect(report.summary).toMatchObject({
				synced: 0,
				created: 0,
				errored: 1,
			});
			expect(report.failures).toEqual([
				{
					key: 'config',
					error: expect.stringContaining(
						'Saved filter source-missing could not be migrated',
					),
				},
			]);
			expect(process.exitCode).toBe(1);
		});

		it.each([
			false,
			true,
		])('syncs an existing flag whose inactive environment has unsupported targeting (dryRun=%s)', async (dryRun) => {
			const envMap = multiEnvInventory({
				productionStatus: 'DISABLED',
				withStaging: true,
				existing: true,
				productionTargeting: 'experiment',
			});
			const report = await runWith(envMap, dryRun);
			expect(report.failures).toEqual([]);
			expect(report.skippedFlags ?? []).toEqual([]);
			expect(report.summary).toMatchObject({ synced: 1, skipped: 0 });
			const writes = writePaths(report, dryRun);
			expect(writes).toContain(
				'POST /api/v2/feature-flags/target-flag/environments/target-prod/disable',
			);
			expect(writes.some((w) => w.includes('target-prod/allocations'))).toBe(
				false,
			);
		});

		it('skips a new flag whose inactive mapped environment has unsupported targeting', async () => {
			const envMap = multiEnvInventory({
				productionStatus: 'DISABLED',
				withStaging: true,
				existing: false,
				productionTargeting: 'experiment',
			});
			const report = await runWith(envMap, false);
			expect(report.summary).toMatchObject({ created: 0, skipped: 1 });
			expect(report.skippedFlags).toEqual([
				{
					key: 'config',
					reason: expect.stringContaining('is linked to an experiment'),
				},
			]);
		});

		it.each([
			false,
			true,
		])('fails a flag that also uses unsupported targeting when a saved filter blocks it (dryRun=%s)', async (dryRun) => {
			const envMap = multiEnvInventory({
				productionStatus: 'ENABLED',
				withStaging: false,
				existing: false,
				productionTargeting: 'experiment-with-missing-saved-filter',
			});
			const report = await runWith(envMap, dryRun);
			expect(report.summary).toMatchObject({
				created: 0,
				skipped: 0,
				errored: 1,
			});
			expect(report.success).toBe(false);
			expect(report.failures).toEqual([
				{
					key: 'config',
					error: expect.stringMatching(
						/^Saved filter source-missing could not be migrated.*; also skipped otherwise: Targeting filter "Internal" in Production is linked to an experiment$/,
					),
				},
			]);
			expect(process.exitCode).toBe(1);
			expect(
				writePaths(report, dryRun).filter((w) => !w.includes('/saved-filters')),
			).toEqual([]);
		});

		it.each([
			[
				'an unknown value type',
				{ sourceValueType: 'MYSTERY' },
				'Unknown value type',
			],
			['no variants', { sourceVariants: [] }, 'No variants'],
			[
				'an earlier targeting filter with an unknown variant',
				{
					sourceProductionAllocations: [
						{
							key: 'broken',
							name: 'Broken',
							type: 'FEATURE_GATE',
							targeting_rules: [],
							variant_weights: [{ variant_id: 'unknown', value: 100 }],
							experiment_id: 'exp-1',
						},
						{
							key: 'internal',
							name: 'Internal',
							type: 'FEATURE_GATE',
							targeting_rules: [
								{ conditions: [{ saved_filter_id: 'source-missing' }] },
							],
							variant_weights: [{ variant_id: 'source-on', value: 100 }],
						},
					],
				},
				'Targeting filter "Broken" in Production is linked to an experiment',
			],
		])('keeps skipping a flag with %s when a saved filter would block it', async (_label, overrides, reason) => {
			const envMap = multiEnvInventory({
				productionStatus: 'ENABLED',
				withStaging: false,
				existing: false,
				productionTargeting: 'experiment-with-missing-saved-filter',
				...overrides,
			});
			const report = (await runWith(envMap, true)) as DatadogDryRunFile & {
				skippedFlags?: Array<{ key: string; reason: string }>;
			};
			expect(report.summary).toMatchObject({ skipped: 1, errored: 0 });
			expect(report.failures).toEqual([]);
			expect(process.exitCode).toBeUndefined();
			expect(
				writePaths(report, true).filter((w) => !w.includes('/saved-filters')),
			).toEqual([]);
			expect(report.skippedFlags).toEqual([{ key: 'config', reason }]);
		});

		it('skips an existing flag whose blocked saved filter is only in an inactive environment', async () => {
			const envMap = multiEnvInventory({
				productionStatus: 'DISABLED',
				withStaging: true,
				existing: true,
				stagingTargeting: 'experiment',
			});
			const report = await runWith(envMap, false);
			expect(report.summary).toMatchObject({
				synced: 0,
				skipped: 1,
				errored: 0,
			});
			expect(report.failures).toEqual([]);
			expect(report.skippedFlags).toEqual([
				{
					key: 'config',
					reason:
						'Targeting filter "Beta" in Staging is linked to an experiment',
				},
			]);
			expect(process.exitCode).toBeUndefined();
		});

		it('records failed saved filter rows when the saved filter phase fails', async () => {
			const envMap = multiEnvInventory({
				productionStatus: 'ENABLED',
				withStaging: false,
				existing: false,
				targetSavedFilterList: 403,
			});
			const report = await runWith(envMap, true);
			expect(report.summary).toMatchObject({ created: 0, errored: 1 });
			expect(report.savedFilters).toEqual([
				expect.objectContaining({
					status: 'failed',
					sourceId: 'source-missing',
					sourceName: 'source-missing',
					details: expect.stringMatching(/^Saved filter migration failed: /),
				}),
			]);
		});
	});
});
