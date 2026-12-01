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
import ExcelJS from 'exceljs';
import { ddClient } from '../src/datadog/api.js';
import { eppoClient } from '../src/eppo/api.js';
import { runEppoMigration } from '../src/eppo/migrate.js';
import type { EppoFlag } from '../src/eppo/types.js';
import { ldClient } from '../src/launchdarkly/api.js';
import { percentageRolloutWarning } from '../src/launchdarkly/helpers/migration.js';
import { runLaunchDarklyMigration } from '../src/launchdarkly/migrate.js';
import type { LDFlag } from '../src/launchdarkly/types.js';

const DD_SITE = 'test.invalid';
const DD_BASE = `https://api.${DD_SITE}`;
const EPPO_BASE = 'https://eppo.cloud';
const LD_BASE = 'https://app.launchdarkly.com';

function ddEnvironment(id: string, name: string, isProduction = false) {
	return {
		id,
		type: 'feature-flag-environments',
		attributes: {
			name,
			is_production: isProduction,
			queries: [name.toLowerCase()],
			require_feature_flag_approval: false,
		},
	};
}

function ddFlagDetail(variants: unknown[] = []) {
	return {
		data: {
			id: 'dd-flag-1',
			type: 'feature-flags',
			attributes: {
				variants,
				feature_flag_environments: [],
			},
		},
	};
}

function parseLastJsonOutput(writes: string[]): {
	success: boolean;
	summary: {
		created: number;
		synced: number;
		skipped: number;
		errored: number;
	};
	failures: Array<{ key: string; error: string }>;
	enableApprovalRequests?: Array<{ key: string; env: string }>;
	disableApprovalRequests?: Array<{ key: string; env: string }>;
	flagKeyMapping?: Array<{ sourceKey: string; datadogKey: string }>;
	requests?: Array<{
		method: string;
		path: string;
		body: { data?: { attributes?: Record<string, unknown> } };
	}>;
} {
	for (let i = writes.length - 1; i >= 0; i--) {
		const trimmed = writes[i].trimStart();
		if (trimmed.startsWith('{') && trimmed.includes('"summary"')) {
			return JSON.parse(writes[i]);
		}
	}
	throw new Error('No JSON output was written');
}

function flagUpdateAttributes(
	mock: AxiosMockAdapter,
	flagId: string,
): Array<Record<string, unknown>> {
	return mock.history.put
		.filter(
			(request) => request.url === `${DD_BASE}/api/v2/feature-flags/${flagId}`,
		)
		.map(
			(request) =>
				(
					JSON.parse(request.data as string) as {
						data: { attributes: Record<string, unknown> };
					}
				).data.attributes,
		);
}

function eppoFlag(): EppoFlag {
	return {
		id: 1,
		key: 'flag-with-bad-variant',
		name: 'Flag With Bad Variant',
		variation_type: 'BOOLEAN',
		tag_names: [],
		created_at: '2024-01-01T00:00:00Z',
		updated_at: '2024-01-01T00:00:00Z',
		variations: [
			{ id: 10, name: 'On', variant_key: 'on' },
			{ id: 20, name: 'Off', variant_key: 'off' },
		],
		environments: [
			{ id: 100, name: 'Production', active: false, is_production: true },
		],
		// Active environments need an Eppo default to migrate.
		allocations: [
			{
				id: 1000,
				key: 'default-allocation',
				name: 'Default',
				environment_id: 100,
				type: 'FEATURE_GATE',
				enabled: true,
				percent_exposure: 1,
				is_default: true,
				variation_weight: [{ id: 5000, variation_id: 20, weight: 100 }],
				targeting_rules: [],
			},
		],
	};
}

function ldFlag(): LDFlag {
	return {
		name: 'Flag With Bad Variant',
		kind: 'boolean',
		key: 'flag-with-bad-variant',
		variations: [
			{ _id: 'var-on', value: true, name: 'On' },
			{ _id: 'var-off', value: false, name: 'Off' },
		],
		defaults: { onVariation: 0, offVariation: 1 },
		environments: {
			production: {
				on: false,
				archived: false,
				targets: [],
				contextTargets: [],
				rules: [],
				fallthrough: { variation: 1 },
				offVariation: 1,
				prerequisites: [],
				_environmentName: 'Production',
			},
		},
		tags: [],
		archived: false,
		deprecated: false,
		temporary: false,
	};
}

describe('flag-level migration failures', () => {
	let ddMock: AxiosMockAdapter;
	let eppoMock: AxiosMockAdapter;
	let ldMock: AxiosMockAdapter;
	let stdoutWrites: string[];

	beforeEach(() => {
		ddMock = new AxiosMockAdapter(ddClient as never);
		eppoMock = new AxiosMockAdapter(eppoClient as never);
		ldMock = new AxiosMockAdapter(ldClient as never);
		stdoutWrites = [];
		process.exitCode = undefined;
		process.env.EPPO_API_KEY = 'eppo-api-key';
		process.env.LAUNCHDARKLY_API_KEY = 'ld-api-key';

		jest.spyOn(process.stdout, 'write').mockImplementation(((
			chunk: unknown,
		) => {
			stdoutWrites.push(String(chunk));
			return true;
		}) as never);
		jest.spyOn(process.stderr, 'write').mockReturnValue(true as never);
		jest.spyOn(fs, 'existsSync').mockReturnValue(true);
		jest.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
	});

	afterEach(() => {
		ddMock.restore();
		eppoMock.restore();
		ldMock.restore();
		jest.restoreAllMocks();
		process.exitCode = undefined;
		delete process.env.EPPO_API_KEY;
		delete process.env.LAUNCHDARKLY_API_KEY;
	});

	function mockDatadogForEppoExistingFlag(): void {
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags`).reply(200, {
			data: [
				{
					id: 'dd-flag-1',
					type: 'feature-flags',
					attributes: {
						key: 'flag-with-bad-variant',
						name: 'Flag With Bad Variant',
						migration_metadata: {
							provider: 'eppo',
							source_id: '1',
							source_key: 'flag-with-bad-variant',
						},
					},
				},
			],
			meta: { page: { total: 1 } },
		});
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags/environments`).reply(200, {
			data: [ddEnvironment('dd-prod', 'Production', true)],
		});
	}

	function mockEppoSourceData(): void {
		eppoMock
			.onGet(`${EPPO_BASE}/api/v1/feature-flags`)
			.reply(200, [eppoFlag()]);
		eppoMock.onGet(`${EPPO_BASE}/api/v1/audiences`).reply(200, []);
	}

	function mockLaunchDarklySource(flag: LDFlag): void {
		ldMock.onGet(`${LD_BASE}/api/v2/projects`).reply(200, {
			items: [{ key: 'proj', name: 'Project' }],
			totalCount: 1,
		});
		ldMock.onGet(`${LD_BASE}/api/v2/flags/proj/${flag.key}`).reply(200, flag);
		ldMock.onGet(`${LD_BASE}/api/v2/projects/proj`).reply(200, {
			environments: {
				items: [
					{
						key: 'production',
						name: 'Production',
						color: '417505',
						archived: false,
					},
				],
			},
		});
		ldMock.onGet(`${LD_BASE}/api/v2/roles`).reply(200, {
			items: [],
			totalCount: 0,
		});
		ldMock.onGet(`${LD_BASE}/api/v2/teams`).reply(200, {
			items: [],
			totalCount: 0,
		});
	}

	function mockLaunchDarklyNewFlag(flag: LDFlag): void {
		mockLaunchDarklySource(flag);
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags`).reply(200, {
			data: [],
			meta: { page: { total: 0 } },
		});
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags/environments`).reply(200, {
			data: [ddEnvironment('dd-prod', 'Production', true)],
		});
		ddMock.onPost(`${DD_BASE}/api/v2/feature-flags`).reply(200, {
			data: {
				id: 'created-flag',
				type: 'feature-flags',
				attributes: { key: flag.key },
			},
		});
	}

	async function createLaunchDarklyFlag(
		flag: LDFlag,
		distributionChannelMode: 'auto' | 'client' | 'server' | 'all',
	): Promise<Record<string, unknown>> {
		mockLaunchDarklyNewFlag(flag);
		await runLaunchDarklyMigration('dd-api-key', 'dd-app-key', DD_SITE, false, {
			nonInteractive: {
				projectKey: 'proj',
				envMap: [['production', 'Production']],
				flagKeys: [flag.key],
			},
			doExport: false,
			distributionChannelMode,
		});

		const createRequest = ddMock.history.post.find(
			(request) => request.url === `${DD_BASE}/api/v2/feature-flags`,
		);
		expect(createRequest).toBeDefined();
		const body = JSON.parse(createRequest?.data as string) as {
			data: { attributes: Record<string, unknown> };
		};
		return body.data.attributes;
	}

	it.each([
		['non-semver', undefined],
		['semver', 'semVerGreaterThan'],
	] as const)('omits the distribution channel for a new %s flag in Auto mode', async (_label, op) => {
		const flag = ldFlag();
		if (op !== undefined) {
			const environment = flag.environments?.production;
			if (!environment) throw new Error('Test flag is missing production');
			environment.rules = [
				{
					_id: 'semver-rule',
					variation: 0,
					clauses: [
						{
							_id: 'semver-clause',
							attribute: 'version',
							op,
							values: ['1.0.0'],
							contextKind: 'user',
							negate: false,
						},
					],
					trackEvents: false,
				},
			];
		}

		const attributes = await createLaunchDarklyFlag(flag, 'auto');
		expect(attributes.distribution_channel).toBeUndefined();
	});

	it.each([
		['client', 'CLIENT'],
		['server', 'SERVER'],
		['all', 'BOTH'],
	] as const)('sets %s explicitly for a new flag', async (mode, expected) => {
		const attributes = await createLaunchDarklyFlag(ldFlag(), mode);
		expect(attributes.distribution_channel).toBe(expected);
	});

	it.each([
		[false, 'migration'],
		[true, 'dry-run'],
	] as const)('saves the LaunchDarkly report (dryRun=%s) under a name Windows accepts', async (dryRun, prefix) => {
		const flag = ldFlag();
		mockLaunchDarklyNewFlag(flag);
		await runLaunchDarklyMigration(
			'dd-api-key',
			'dd-app-key',
			DD_SITE,
			dryRun,
			{
				nonInteractive: {
					projectKey: 'proj',
					envMap: [['production', 'Production']],
					flagKeys: [flag.key],
				},
				doExport: false,
			},
		);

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

	it('records a LaunchDarkly disable approval request without counting the environment as disabled', async () => {
		const flag = ldFlag();
		mockLaunchDarklySource(flag);
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags`).reply(200, {
			data: [
				{
					id: 'dd-flag-1',
					type: 'feature-flags',
					attributes: {
						key: flag.key,
						name: flag.name,
						migration_metadata: {
							project_key: 'proj',
							flag_key: flag.key,
						},
					},
				},
			],
			meta: { page: { total: 1 } },
		});
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags/environments`).reply(200, {
			data: [ddEnvironment('dd-prod', 'Production', true)],
		});
		ddMock.onPut(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`).reply(200, {});
		ddMock
			.onPost(
				`${DD_BASE}/api/v2/feature-flags/dd-flag-1/environments/dd-prod/disable`,
			)
			.reply(202, {});

		ddMock
			.onGet(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`)
			.reply(200, ddFlagDetail());

		await runLaunchDarklyMigration('dd-api-key', 'dd-app-key', DD_SITE, false, {
			nonInteractive: {
				projectKey: 'proj',
				envMap: [['production', 'Production']],
				flagKeys: [flag.key],
			},
			doExport: false,
		});

		const report = parseLastJsonOutput(stdoutWrites);
		expect(report.summary).toMatchObject({ synced: 1, disabled: 0 });
		expect(report.disableApprovalRequests).toEqual([
			{ key: flag.key, env: 'Production' },
		]);
	});

	it('does not update an existing channel in Auto mode', async () => {
		const flag = ldFlag();
		flag.name = flag.key;
		const datadogKey = `prefixed-${flag.key}`;
		mockLaunchDarklySource(flag);
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags`).reply(200, {
			data: [
				{
					id: 'dd-flag-1',
					type: 'feature-flags',
					attributes: {
						key: datadogKey,
						name: 'Old Datadog name',
						migration_metadata: {
							project_key: 'proj',
							flag_key: flag.key,
						},
					},
				},
			],
			meta: { page: { total: 1 } },
		});
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags/environments`).reply(200, {
			data: [ddEnvironment('dd-prod', 'Production', true)],
		});
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`).reply(
			200,
			ddFlagDetail([
				{ id: 'true-id', key: 'true', name: 'On', value: 'true' },
				{ id: 'false-id', key: 'false', name: 'Off', value: 'false' },
			]),
		);
		ddMock.onPut(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`).reply(200, {});

		await runLaunchDarklyMigration('dd-api-key', 'dd-app-key', DD_SITE, false, {
			nonInteractive: {
				projectKey: 'proj',
				envMap: [['production', 'Production']],
				flagKeys: [`${flag.key},${datadogKey}`],
			},
			doExport: false,
			distributionChannelMode: 'auto',
		});

		const updateAttributes = flagUpdateAttributes(ddMock, 'dd-flag-1');
		expect(updateAttributes).toHaveLength(2);
		expect(updateAttributes).toContainEqual({ name: datadogKey });
		expect(updateAttributes).not.toEqual(
			expect.arrayContaining([
				expect.objectContaining({ key: expect.anything() }),
			]),
		);
		expect(updateAttributes).not.toEqual(
			expect.arrayContaining([
				expect.objectContaining({ distribution_channel: expect.anything() }),
			]),
		);
	});

	it.each([
		{
			existing: false,
			active: true,
			exportReport: true,
			conflict: false,
			status: 'Would create',
		},
		{
			existing: true,
			active: true,
			exportReport: true,
			conflict: false,
			status: 'Would sync',
		},
		{
			existing: true,
			active: false,
			exportReport: true,
			conflict: false,
			status: 'Would sync',
		},
		{
			existing: true,
			active: true,
			exportReport: true,
			conflict: true,
			status: 'Failed',
		},
		{
			existing: false,
			active: true,
			exportReport: false,
			conflict: false,
			status: '',
		},
	])('exports dry-run Excel results only when requested: %j', async ({
		existing,
		active,
		exportReport,
		conflict,
		status,
	}) => {
		const flag = ldFlag();
		const environment = flag.environments?.production;
		if (!environment) throw new Error('Test flag is missing production');
		environment.on = active;
		mockLaunchDarklyNewFlag(flag);
		if (existing) {
			ddMock.onGet(`${DD_BASE}/api/v2/feature-flags`).reply(200, {
				data: [
					{
						id: 'dd-flag-1',
						type: 'feature-flags',
						attributes: {
							key: flag.key,
							...(conflict
								? {
										migration_metadata: {
											project_key: 'another-project',
											flag_key: flag.key,
										},
									}
								: {}),
						},
					},
				],
				meta: { page: { total: 1 } },
			});
		}
		let exportedWorkbook: ExcelJS.Workbook | undefined;
		const writeFile = jest
			.fn<ExcelJS.Xlsx['writeFile']>()
			.mockResolvedValue(undefined);
		jest
			.spyOn(ExcelJS.Workbook.prototype, 'xlsx', 'get')
			.mockImplementation(function (this: ExcelJS.Workbook) {
				exportedWorkbook = this;
				return { writeFile } as unknown as ExcelJS.Xlsx;
			});

		ddMock
			.onGet(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`)
			.reply(200, ddFlagDetail());

		await runLaunchDarklyMigration('dd-api-key', 'dd-app-key', DD_SITE, true, {
			nonInteractive: {
				projectKey: 'proj',
				envMap: [['production', 'Production']],
				flagKeys: [flag.key],
			},
			doExport: exportReport,
		});

		expect(ddMock.history.post).toHaveLength(0);
		expect(ddMock.history.put).toHaveLength(0);
		expect(ddMock.history.delete).toHaveLength(0);
		expect(parseLastJsonOutput(stdoutWrites).summary).toEqual({
			created: existing ? 0 : 1,
			synced: existing && !conflict ? 1 : 0,
			skipped: 0,
			errored: conflict ? 1 : 0,
			enabled: 0,
			disabled: 0,
		});
		if (!exportReport) {
			expect(writeFile).not.toHaveBeenCalled();
			return;
		}
		expect(writeFile).toHaveBeenCalledTimes(1);
		const filename = writeFile.mock.calls[0][0];
		expect(path.dirname(filename)).toBe(process.cwd());
		expect(path.basename(filename)).toMatch(
			/^migration-dry-run-export-.*\.xlsx$/,
		);
		const sheet = exportedWorkbook?.getWorksheet('Migration Results');
		if (!sheet) throw new Error('Missing migration sheet');
		const rows: unknown[][] = [];
		sheet.eachRow((row) => rows.push(row.values as unknown[]));
		expect(
			rows.some((row) =>
				row.some((cell) =>
					String(cell).includes('No changes were written to Datadog'),
				),
			),
		).toBe(true);
		const flagRow = rows.find((row) => row[2] === flag.key);
		expect(flagRow?.[8]).toBe(status);
		const savedFilterSheet = exportedWorkbook?.getWorksheet('Saved Filters');
		if (!savedFilterSheet) throw new Error('Missing saved filter sheet');
		const savedFilterRows: unknown[][] = [];
		savedFilterSheet.eachRow((row) =>
			savedFilterRows.push(row.values as unknown[]),
		);
		expect(savedFilterRows).toContainEqual([
			undefined,
			'No saved filters were referenced by this migration.',
		]);
	});

	it.each([
		false,
		true,
	])('reports LaunchDarkly prerequisite and percentage rollout warnings in the JSON output and Excel report (dryRun=%s)', async (dryRun) => {
		const flag = ldFlag();
		const environment = flag.environments?.production;
		if (!environment) throw new Error('Test flag is missing production');
		environment.prerequisites = [{ key: 'parent-flag', variation: 0 }];
		environment.fallthrough = {
			rollout: {
				variations: [
					{ variation: 0, weight: 50000 },
					{ variation: 1, weight: 50000 },
				],
			},
		};
		mockLaunchDarklyNewFlag(flag);
		let exportedWorkbook: ExcelJS.Workbook | undefined;
		const writeFile = jest
			.fn<ExcelJS.Xlsx['writeFile']>()
			.mockResolvedValue(undefined);
		jest
			.spyOn(ExcelJS.Workbook.prototype, 'xlsx', 'get')
			.mockImplementation(function (this: ExcelJS.Workbook) {
				exportedWorkbook = this;
				return { writeFile } as unknown as ExcelJS.Xlsx;
			});

		await runLaunchDarklyMigration(
			'dd-api-key',
			'dd-app-key',
			DD_SITE,
			dryRun,
			{
				nonInteractive: {
					projectKey: 'proj',
					envMap: [['production', 'Production']],
					flagKeys: [flag.key],
				},
				doExport: true,
			},
		);

		const warnings = [
			'Flag has prerequisites which are not enforced in Datadog',
			percentageRolloutWarning(['the default rule in production']),
		];
		const report = parseLastJsonOutput(stdoutWrites) as ReturnType<
			typeof parseLastJsonOutput
		> & { flagWarnings?: Array<{ key: string; warning: string }> };
		expect(report.summary).toMatchObject({ created: 1, errored: 0 });
		expect(report.flagWarnings).toEqual(
			warnings.map((warning) => ({ key: flag.key, warning })),
		);

		expect(writeFile).toHaveBeenCalledTimes(1);
		const sheet = exportedWorkbook?.getWorksheet('Migration Results');
		if (!sheet) throw new Error('Missing migration sheet');
		const rows: unknown[][] = [];
		sheet.eachRow((row) => rows.push(row.values as unknown[]));
		const flagRow = rows.find((row) => row[2] === flag.key);
		expect(flagRow?.[8]).toBe(dryRun ? 'Would create' : 'Created');
		expect(flagRow?.[9]).toBe(
			warnings.map((warning) => `Warning: ${warning}`).join('\n'),
		);
	});

	describe.each([
		'launchdarkly',
		'eppo',
	] as const)('%s collision-resolved name re-sync', (provider) => {
		it.each([
			{ active: true, dryRun: false },
			{ active: false, dryRun: false },
			{ active: true, dryRun: true },
			{ active: false, dryRun: true },
		])('preserves the name and continues syncing: %j', async ({
			active,
			dryRun,
		}) => {
			const ld = ldFlag();
			if (!ld.environments?.production) throw new Error('Missing environment');
			ld.environments.production.on = active;
			const eppo = eppoFlag();
			if (!eppo.environments?.[0]) throw new Error('Missing environment');
			eppo.environments[0].active = active;
			const name = `${ld.name} (2)`;
			if (provider === 'launchdarkly') mockLaunchDarklySource(ld);
			else {
				eppoMock.onGet(`${EPPO_BASE}/api/v1/feature-flags`).reply(200, [eppo]);
				eppoMock.onGet(`${EPPO_BASE}/api/v1/audiences`).reply(200, []);
			}
			ddMock.onGet(`${DD_BASE}/api/v2/feature-flags`).reply(200, {
				data: [
					{
						id: 'dd-flag-1',
						type: 'feature-flags',
						attributes: {
							key: ld.key,
							name,
							migration_metadata:
								provider === 'launchdarkly'
									? { project_key: 'proj', flag_key: ld.key }
									: { provider: 'eppo', source_id: '1', source_key: eppo.key },
						},
					},
				],
				meta: { page: { total: 1 } },
			});
			ddMock.onGet(`${DD_BASE}/api/v2/feature-flags/environments`).reply(200, {
				data: [ddEnvironment('dd-prod', 'Production', true)],
			});
			ddMock.onGet(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`).reply(
				200,
				ddFlagDetail(
					provider === 'launchdarkly'
						? [
								{ id: 'true-id', key: 'true', name: 'true', value: 'true' },
								{ id: 'false-id', key: 'false', name: 'false', value: 'false' },
							]
						: [
								{
									id: 'on-id',
									key: 'on',
									name: 'On',
									value: 'on',
									migration_metadata: { provider: 'eppo', source_id: '10' },
								},
								{
									id: 'off-id',
									key: 'off',
									name: 'Off',
									value: 'off',
									migration_metadata: { provider: 'eppo', source_id: '20' },
								},
							],
				),
			);
			ddMock
				.onPut(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`)
				.reply((request) =>
					JSON.parse(request.data).data.attributes.name === ld.name
						? [
								409,
								{
									errors: [
										{ detail: 'a feature flag with this name already exists' },
									],
								},
							]
						: [200, {}],
				);
			ddMock
				.onPut(
					`${DD_BASE}/api/v2/feature-flags/dd-flag-1/environments/dd-prod/allocations`,
				)
				.reply(200, {});
			ddMock
				.onPost(
					`${DD_BASE}/api/v2/feature-flags/dd-flag-1/environments/dd-prod/enable`,
				)
				.reply(200, {});
			ddMock
				.onPost(
					`${DD_BASE}/api/v2/feature-flags/dd-flag-1/environments/dd-prod/disable`,
				)
				.reply(200, {});
			if (provider === 'launchdarkly')
				await runLaunchDarklyMigration(
					'dd-api-key',
					'dd-app-key',
					DD_SITE,
					dryRun,
					{
						nonInteractive: {
							projectKey: 'proj',
							envMap: [['production', 'Production']],
							flagKeys: [ld.key],
						},
					},
				);
			else
				await runEppoMigration('dd-api-key', 'dd-app-key', DD_SITE, dryRun, {
					nonInteractive: {
						envMap: [['Production', 'Production']],
						flagKeys: [eppo.key],
					},
				});
			const report = parseLastJsonOutput(stdoutWrites);
			expect(report.failures).toEqual([]);
			expect(report.summary.synced).toBe(1);
			if (dryRun) {
				expect(report.requests).toContainEqual(
					expect.objectContaining({
						method: 'PUT',
						path: '/api/v2/feature-flags/dd-flag-1',
						body: { data: { type: 'feature-flags', attributes: { name } } },
					}),
				);
				expect(ddMock.history.put).toHaveLength(0);
				expect(ddMock.history.post).toHaveLength(0);
			} else {
				expect(flagUpdateAttributes(ddMock, 'dd-flag-1')).toContainEqual({
					name,
				});
				expect(flagUpdateAttributes(ddMock, 'dd-flag-1')).toContainEqual(
					expect.objectContaining({ tags: expect.any(Array) }),
				);
				// Eppo also syncs targeting in inactive mapped environments.
				expect(
					ddMock.history.put.filter((r) => r.url?.endsWith('/allocations')),
				).toHaveLength(active || provider === 'eppo' ? 1 : 0);
			}
		});
	});

	describe.each([
		'launchdarkly',
		'eppo',
	] as const)('%s schema sync and enable approvals', (provider) => {
		function prepare(active: boolean, existing = true) {
			const ld = ldFlag();
			ld.kind = 'multivariate';
			ld.variations[0].value = { enabled: true };
			ld.variations[1].value = { enabled: false };
			if (!ld.environments?.production) throw new Error('Missing environment');
			ld.environments.production.on = active;
			const eppo = eppoFlag();
			eppo.variation_type = 'JSON';
			if (!eppo.environments?.[0] || !eppo.variations)
				throw new Error('Missing Eppo configuration');
			eppo.environments[0].active = active;
			eppo.variations[0].variant_key = '{"enabled":true}';
			eppo.variations[1].variant_key = '{"enabled":false}';
			if (provider === 'launchdarkly') mockLaunchDarklySource(ld);
			else {
				eppoMock.onGet(`${EPPO_BASE}/api/v1/feature-flags`).reply(200, [eppo]);
				eppoMock.onGet(`${EPPO_BASE}/api/v1/audiences`).reply(200, []);
			}
			ddMock.onGet(`${DD_BASE}/api/v2/feature-flags`).reply(200, {
				data: existing
					? [
							{
								id: 'dd-flag-1',
								attributes: {
									key: ld.key,
									name: ld.name,
									migration_metadata:
										provider === 'launchdarkly'
											? { project_key: 'proj', flag_key: ld.key }
											: {
													provider: 'eppo',
													source_id: '1',
													source_key: eppo.key,
												},
								},
							},
						]
					: [],
				meta: { page: { total: existing ? 1 : 0 } },
			});
			ddMock.onGet(`${DD_BASE}/api/v2/feature-flags/environments`).reply(200, {
				data: [ddEnvironment('dd-prod', 'Production', true)],
			});
			ddMock.onGet(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`).reply(200, {
				data: {
					id: 'dd-flag-1',
					attributes: {
						json_schema: '{"type":"string"}',
						variants: [
							{ id: 'on-id', key: 'on', name: 'On', value: '{"enabled":true}' },
							{
								id: 'off-id',
								key: 'off',
								name: 'Off',
								value: '{"enabled":false}',
							},
						],
						feature_flag_environments: [],
					},
				},
			});
			ddMock
				.onPost(`${DD_BASE}/api/v2/feature-flags`)
				.reply(201, { data: { id: 'dd-flag-1', attributes: { key: ld.key } } });
			ddMock
				.onPut(new RegExp(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`))
				.reply(200, {});
			ddMock
				.onPost(
					`${DD_BASE}/api/v2/feature-flags/dd-flag-1/environments/dd-prod/disable`,
				)
				.reply(200, {});
			ddMock
				.onPost(
					`${DD_BASE}/api/v2/feature-flags/dd-flag-1/environments/dd-prod/enable`,
				)
				.reply(202, {});
		}

		async function run(dryRun: boolean) {
			if (provider === 'launchdarkly') {
				await runLaunchDarklyMigration(
					'dd-api-key',
					'dd-app-key',
					DD_SITE,
					dryRun,
					{
						tagMode: 'replace',
						nonInteractive: {
							projectKey: 'proj',
							envMap: [['production', 'Production']],
							flagKeys: [ldFlag().key],
						},
					},
				);
			} else {
				await runEppoMigration('dd-api-key', 'dd-app-key', DD_SITE, dryRun, {
					tagMode: 'replace',
					nonInteractive: {
						envMap: [['Production', 'Production']],
						flagKeys: [eppoFlag().key],
					},
				});
			}
			return parseLastJsonOutput(stdoutWrites);
		}

		it.each([
			{ active: true, dryRun: false },
			{ active: false, dryRun: false },
			{ active: true, dryRun: true },
			{ active: false, dryRun: true },
		])('clears the target schema when the source has none: %j', async ({
			active,
			dryRun,
		}) => {
			prepare(active);
			const report = await run(dryRun);
			expect(report.failures).toEqual([]);
			expect(report.summary.synced).toBe(1);
			if (dryRun) {
				expect(report.requests).toContainEqual({
					method: 'PUT',
					path: '/api/v2/feature-flags/dd-flag-1',
					body: {
						data: { type: 'feature-flags', attributes: { json_schema: null } },
					},
				});
				expect(ddMock.history.put).toHaveLength(0);
			} else {
				expect(flagUpdateAttributes(ddMock, 'dd-flag-1')).toContainEqual({
					json_schema: null,
				});
				const schemaIndex = ddMock.history.put.findIndex(
					(r) => JSON.parse(r.data).data.attributes?.json_schema === null,
				);
				const variantIndex = ddMock.history.put.findIndex((r) =>
					r.url?.includes('/variants/'),
				);
				expect(variantIndex).toBeGreaterThan(schemaIndex);
			}
		});

		it.each([
			true,
			false,
		])('records pending enables without counting them as enabled (existing=%s)', async (existing) => {
			prepare(true, existing);
			const report = await run(false);
			expect(report.failures).toEqual([]);
			expect(report.summary).toMatchObject({
				enabled: 0,
				[existing ? 'synced' : 'created']: 1,
			});
			expect(report.enableApprovalRequests).toEqual([
				{ key: ldFlag().key, env: 'Production' },
			]);
		});
	});

	it('includes a LaunchDarkly name update in a full-sync dry run', async () => {
		const flag = ldFlag();
		flag.name = 'Renamed LaunchDarkly flag';
		const environment = flag.environments?.production;
		if (!environment) throw new Error('Test flag is missing production');
		environment.on = true;
		mockLaunchDarklySource(flag);
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags`).reply(200, {
			data: [
				{
					id: 'dd-flag-1',
					type: 'feature-flags',
					attributes: {
						key: flag.key,
						name: 'Old Datadog name',
						migration_metadata: {
							project_key: 'proj',
							flag_key: flag.key,
						},
					},
				},
			],
			meta: { page: { total: 1 } },
		});
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags/environments`).reply(200, {
			data: [ddEnvironment('dd-prod', 'Production', true)],
		});

		ddMock
			.onGet(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`)
			.reply(200, ddFlagDetail());

		await runLaunchDarklyMigration('dd-api-key', 'dd-app-key', DD_SITE, true, {
			nonInteractive: {
				projectKey: 'proj',
				envMap: [['production', 'Production']],
				flagKeys: [flag.key],
			},
			doExport: false,
			distributionChannelMode: 'auto',
		});

		const report = parseLastJsonOutput(stdoutWrites);
		expect(report.requests).toContainEqual(
			expect.objectContaining({
				method: 'PUT',
				path: '/api/v2/feature-flags/dd-flag-1',
				body: {
					data: {
						type: 'feature-flags',
						attributes: { name: flag.name },
					},
				},
			}),
		);
	});

	it('synchronizes an Eppo flag name when no environments need enabling', async () => {
		const flag = eppoFlag();
		flag.name = 'Renamed Eppo flag';
		eppoMock.onGet(`${EPPO_BASE}/api/v1/feature-flags`).reply(200, [flag]);
		eppoMock.onGet(`${EPPO_BASE}/api/v1/audiences`).reply(200, []);
		mockDatadogForEppoExistingFlag();
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`).reply(
			200,
			ddFlagDetail([
				{
					id: 'on-id',
					key: 'on',
					name: 'On',
					value: 'on',
					migration_metadata: { provider: 'eppo', source_id: '10' },
				},
				{
					id: 'off-id',
					key: 'off',
					name: 'Off',
					value: 'off',
					migration_metadata: { provider: 'eppo', source_id: '20' },
				},
			]),
		);
		ddMock.onPut(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`).reply(200, {});

		await runEppoMigration('dd-api-key', 'dd-app-key', DD_SITE, false, {
			nonInteractive: {
				envMap: [['Production', 'Production']],
				flagKeys: [flag.key],
			},
			doExport: false,
		});

		const updateAttributes = flagUpdateAttributes(ddMock, 'dd-flag-1');
		expect(updateAttributes).toContainEqual({ name: flag.name });
	});

	it('includes an Eppo name update in a full-sync dry run', async () => {
		const flag = eppoFlag();
		flag.name = 'Renamed Eppo flag';
		const environment = flag.environments?.[0];
		if (!environment) throw new Error('Test flag is missing production');
		environment.active = true;
		eppoMock.onGet(`${EPPO_BASE}/api/v1/feature-flags`).reply(200, [flag]);
		eppoMock.onGet(`${EPPO_BASE}/api/v1/audiences`).reply(200, []);
		mockDatadogForEppoExistingFlag();
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`).reply(
			200,
			ddFlagDetail([
				{
					id: 'on-id',
					key: 'on',
					name: 'On',
					value: 'on',
					migration_metadata: { provider: 'eppo', source_id: '10' },
				},
				{
					id: 'off-id',
					key: 'off',
					name: 'Off',
					value: 'off',
					migration_metadata: { provider: 'eppo', source_id: '20' },
				},
			]),
		);

		await runEppoMigration('dd-api-key', 'dd-app-key', DD_SITE, true, {
			nonInteractive: {
				envMap: [['Production', 'Production']],
				flagKeys: [flag.key],
			},
			doExport: false,
		});

		const report = parseLastJsonOutput(stdoutWrites);
		expect(report.requests).toContainEqual(
			expect.objectContaining({
				method: 'PUT',
				path: '/api/v2/feature-flags/dd-flag-1',
				body: {
					data: {
						type: 'feature-flags',
						attributes: { name: flag.name },
					},
				},
			}),
		);
	});

	it('reports Eppo audience saved filters in the dry-run report', async () => {
		const flag = eppoFlag();
		eppoMock.onGet(`${EPPO_BASE}/api/v1/feature-flags`).reply(200, [flag]);
		eppoMock.onGet(`${EPPO_BASE}/api/v1/audiences`).reply(200, [
			{
				id: 7,
				name: 'Beta testers',
				description: '',
				targeting_rules: [
					{
						id: 1,
						conditions: [
							{ operator: 'ONE_OF', attribute: 'tier', values: ['beta'] },
						],
					},
				],
				is_archived: false,
			},
			{
				id: 8,
				name: 'Empty',
				description: '',
				targeting_rules: [],
				is_archived: false,
			},
		]);
		ddMock
			.onGet(`${DD_BASE}/api/v2/feature-flags/saved-filters`)
			.reply(200, { data: [], meta: { total: 0 } });
		mockDatadogForEppoExistingFlag();
		ddMock
			.onGet(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`)
			.reply(200, ddFlagDetail());

		await runEppoMigration('dd-api-key', 'dd-app-key', DD_SITE, true, {
			nonInteractive: {
				envMap: [['Production', 'Production']],
				flagKeys: [flag.key],
			},
			doExport: false,
		});

		const report = parseLastJsonOutput(stdoutWrites) as unknown as {
			savedFilters?: unknown[];
		};
		expect(report.savedFilters).toEqual([
			{
				status: 'created',
				sourceId: '7',
				sourceName: 'Beta testers',
				datadogName: 'Beta testers',
			},
			{
				status: 'skipped',
				sourceId: '8',
				sourceName: 'Empty',
				details: 'Audience has no targeting rules',
			},
		]);
	});

	it('fails an Eppo flag whose targeting filter uses an audience that was not migrated', async () => {
		const flag = eppoFlag();
		flag.allocations?.unshift({
			id: 999,
			key: 'holdout',
			name: 'Holdout',
			environment_id: 100,
			type: 'FEATURE_GATE',
			enabled: true,
			percent_exposure: 1,
			is_default: false,
			variation_weight: [{ id: 4999, variation_id: 10, weight: 100 }],
			targeting_rules: [],
			audiences: [{ audience_id: 8, type: 'IS_IN' }],
		});
		eppoMock.onGet(`${EPPO_BASE}/api/v1/feature-flags`).reply(200, [flag]);
		eppoMock.onGet(`${EPPO_BASE}/api/v1/audiences`).reply(200, [
			{
				id: 8,
				name: 'Empty',
				description: '',
				targeting_rules: [],
				is_archived: false,
			},
		]);
		ddMock
			.onGet(`${DD_BASE}/api/v2/feature-flags/saved-filters`)
			.reply(200, { data: [], meta: { total: 0 } });
		mockDatadogForEppoExistingFlag();
		ddMock
			.onGet(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`)
			.reply(200, ddFlagDetail());

		await runEppoMigration('dd-api-key', 'dd-app-key', DD_SITE, true, {
			nonInteractive: {
				envMap: [['Production', 'Production']],
				flagKeys: [flag.key],
			},
			doExport: false,
		});

		const report = parseLastJsonOutput(stdoutWrites);
		expect(report.summary).toMatchObject({ errored: 1, created: 0, synced: 0 });
		expect(report.failures).toEqual([
			{
				key: flag.key,
				error:
					'Flag "flag-with-bad-variant" (Production): targeting filter "Holdout" uses audience "Empty", which could not be migrated as a saved filter: Audience has no targeting rules.',
			},
		]);
		expect(report.requests).toEqual([]);
	});

	it('reports an archived Eppo audience that blocks a flag on the Saved Filters tab', async () => {
		const flag = eppoFlag();
		flag.allocations?.unshift({
			id: 999,
			key: 'holdout',
			name: 'Holdout',
			environment_id: 100,
			type: 'FEATURE_GATE',
			enabled: true,
			percent_exposure: 1,
			is_default: false,
			variation_weight: [{ id: 4999, variation_id: 10, weight: 100 }],
			targeting_rules: [],
			audiences: [{ audience_id: 8, type: 'IS_IN' }],
		});
		eppoMock.onGet(`${EPPO_BASE}/api/v1/feature-flags`).reply(200, [flag]);
		// Only active audiences are listed, so the archived audience 8 is absent.
		eppoMock.onGet(`${EPPO_BASE}/api/v1/audiences`).reply(200, []);
		ddMock
			.onGet(`${DD_BASE}/api/v2/feature-flags/saved-filters`)
			.reply(200, { data: [], meta: { total: 0 } });
		mockDatadogForEppoExistingFlag();
		ddMock
			.onGet(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`)
			.reply(200, ddFlagDetail());

		await runEppoMigration('dd-api-key', 'dd-app-key', DD_SITE, true, {
			nonInteractive: {
				envMap: [['Production', 'Production']],
				flagKeys: [flag.key],
			},
			doExport: false,
		});

		const report = parseLastJsonOutput(stdoutWrites) as ReturnType<
			typeof parseLastJsonOutput
		> & { savedFilters?: unknown[] };
		expect(report.summary).toMatchObject({ errored: 1 });
		expect(report.failures[0].error).toContain(
			'uses audience 8, which could not be migrated as a saved filter: it is not an active Eppo audience.',
		);
		expect(report.savedFilters).toEqual([
			{
				status: 'skipped',
				sourceId: '8',
				sourceName: '8',
				details: 'Not found among active Eppo audiences',
			},
		]);
	});

	function eppoFlagWithAudienceFilter(): EppoFlag {
		const flag = eppoFlag();
		const [production] = flag.environments ?? [];
		if (!production) throw new Error('Test flag is missing Production');
		production.active = true;
		flag.allocations?.unshift({
			id: 999,
			key: 'holdout',
			name: 'Holdout',
			environment_id: 100,
			type: 'FEATURE_GATE',
			enabled: true,
			percent_exposure: 1,
			is_default: false,
			variation_weight: [{ id: 4999, variation_id: 10, weight: 100 }],
			targeting_rules: [],
			audiences: [{ audience_id: 8, type: 'IS_IN' }],
		});
		return flag;
	}

	function mockDatadogForEppoNewFlag(): void {
		ddMock
			.onGet(`${DD_BASE}/api/v2/feature-flags/saved-filters`)
			.reply(200, { data: [], meta: { total: 0 } });
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags`).reply(200, {
			data: [],
			meta: { page: { total: 0 } },
		});
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags/environments`).reply(200, {
			data: [ddEnvironment('dd-prod', 'Production', true)],
		});
	}

	function flagWriteRequests(): string[] {
		return [
			...ddMock.history.post,
			...ddMock.history.put,
			...ddMock.history.delete,
		]
			.map((r) => r.url?.replace(DD_BASE, '') ?? '')
			.filter((url) => !url.startsWith('/api/v2/feature-flags/saved-filters'));
	}

	it('fails a live Eppo flag in an active environment whose audience was not migrated', async () => {
		const flag = eppoFlagWithAudienceFilter();
		eppoMock.onGet(`${EPPO_BASE}/api/v1/feature-flags`).reply(200, [flag]);
		eppoMock.onGet(`${EPPO_BASE}/api/v1/audiences`).reply(200, [
			{
				id: 8,
				name: 'Empty',
				description: '',
				targeting_rules: [],
				is_archived: false,
			},
		]);
		mockDatadogForEppoNewFlag();

		await runEppoMigration('dd-api-key', 'dd-app-key', DD_SITE, false, {
			nonInteractive: {
				envMap: [['Production', 'Production']],
				flagKeys: [flag.key],
			},
			doExport: false,
		});

		const report = parseLastJsonOutput(stdoutWrites);
		expect(report.summary).toMatchObject({ errored: 1, created: 0, synced: 0 });
		expect(report.success).toBe(false);
		expect(report.failures).toEqual([
			{
				key: flag.key,
				error:
					'Flag "flag-with-bad-variant" (Production): targeting filter "Holdout" uses audience "Empty", which could not be migrated as a saved filter: Audience has no targeting rules.',
			},
		]);
		expect(flagWriteRequests()).toEqual([]);
		expect(process.exitCode).toBe(1);
	});

	const switchbackAllocation = {
		id: 998,
		key: 'switchback',
		name: 'Switchback',
		environment_id: 100,
		type: 'SWITCHBACK',
		enabled: true,
		percent_exposure: 1,
		is_default: false,
		variation_weight: [{ id: 4998, variation_id: 10, weight: 100 }],
		targeting_rules: [],
	};

	it.each([
		[
			'a SWITCHBACK targeting filter',
			(flag: EppoFlag) => {
				flag.allocations?.push({ ...switchbackAllocation });
			},
			'failed',
			'Flag "flag-with-bad-variant" (Production): targeting filter "Holdout" uses audience "Empty", which could not be migrated as a saved filter: Audience has no targeting rules. Also skipped otherwise: SWITCHBACK targeting not supported',
		],
		[
			'the BANDIT type',
			(flag: EppoFlag) => {
				flag.type = 'BANDIT';
			},
			'skipped',
			'BANDIT flags not supported',
		],
		[
			'the LAYER type',
			(flag: EppoFlag) => {
				flag.type = 'LAYER';
			},
			'skipped',
			'LAYER flags not supported',
		],
		[
			'the unavailable audience only on its SWITCHBACK targeting filter',
			(flag: EppoFlag) => {
				const holdout = flag.allocations?.find((a) => a.key === 'holdout');
				if (!holdout) throw new Error('Test flag is missing Holdout');
				holdout.type = 'SWITCHBACK';
			},
			'skipped',
			'SWITCHBACK targeting not supported',
		],
	])('handles an Eppo flag with an unavailable audience and %s', async (_label, configure, status, reason) => {
		const flag = eppoFlagWithAudienceFilter();
		configure(flag);
		eppoMock.onGet(`${EPPO_BASE}/api/v1/feature-flags`).reply(200, [flag]);
		eppoMock.onGet(`${EPPO_BASE}/api/v1/audiences`).reply(200, [
			{
				id: 8,
				name: 'Empty',
				description: '',
				targeting_rules: [],
				is_archived: false,
			},
		]);
		mockDatadogForEppoNewFlag();

		await runEppoMigration('dd-api-key', 'dd-app-key', DD_SITE, false, {
			nonInteractive: {
				envMap: [['Production', 'Production']],
				flagKeys: [flag.key],
			},
			doExport: false,
		});

		const report = parseLastJsonOutput(stdoutWrites) as ReturnType<
			typeof parseLastJsonOutput
		> & { skippedFlags?: Array<{ key: string; reason: string }> };
		if (status === 'failed') {
			expect(report.summary).toMatchObject({ errored: 1, skipped: 0 });
			expect(report.success).toBe(false);
			expect(report.failures).toEqual([{ key: flag.key, error: reason }]);
			expect(process.exitCode).toBe(1);
		} else {
			expect(report.summary).toMatchObject({ errored: 0, skipped: 1 });
			expect(report.failures).toEqual([]);
			expect(report.skippedFlags).toEqual([{ key: flag.key, reason }]);
			expect(process.exitCode).toBeUndefined();
		}
		expect(flagWriteRequests()).toEqual([]);
	});

	it('fails an Eppo SWITCHBACK flag whose other targeting filter excludes a migrated audience', async () => {
		const flag = eppoFlagWithAudienceFilter();
		const holdout = flag.allocations?.find((a) => a.key === 'holdout');
		if (!holdout) throw new Error('Test flag is missing Holdout');
		holdout.audiences = [{ audience_id: 8, type: 'IS_NOT_IN' }];
		flag.allocations?.push({ ...switchbackAllocation });
		eppoMock.onGet(`${EPPO_BASE}/api/v1/feature-flags`).reply(200, [flag]);
		eppoMock.onGet(`${EPPO_BASE}/api/v1/audiences`).reply(200, [
			{
				id: 8,
				name: 'US users',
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
			},
		]);
		mockDatadogForEppoNewFlag();
		ddMock
			.onPost(`${DD_BASE}/api/v2/feature-flags/saved-filters`)
			.reply(201, { data: { id: 'sf-us-users' } });

		await runEppoMigration('dd-api-key', 'dd-app-key', DD_SITE, false, {
			nonInteractive: {
				envMap: [['Production', 'Production']],
				flagKeys: [flag.key],
			},
			doExport: false,
		});

		const report = parseLastJsonOutput(stdoutWrites) as ReturnType<
			typeof parseLastJsonOutput
		> & { savedFilters?: Array<{ status: string }> };
		expect(report.savedFilters).toEqual([
			expect.objectContaining({ status: 'created' }),
		]);
		expect(report.summary).toMatchObject({ errored: 1, skipped: 0 });
		expect(report.failures).toEqual([
			{
				key: flag.key,
				error:
					'Flag "flag-with-bad-variant" (Production): targeting filter "Holdout" excludes subjects in audience 8, but Datadog saved filters cannot be negated. Migrate this flag manually. Also skipped otherwise: SWITCHBACK targeting not supported',
			},
		]);
		expect(process.exitCode).toBe(1);
		expect(flagWriteRequests()).toEqual([]);
	});

	it('reports Eppo audiences as failed when the audience phase fails', async () => {
		const flag = eppoFlagWithAudienceFilter();
		eppoMock.onGet(`${EPPO_BASE}/api/v1/feature-flags`).reply(200, [flag]);
		eppoMock
			.onGet(`${EPPO_BASE}/api/v1/audiences`)
			.reply(500, { message: 'Eppo is down' });
		mockDatadogForEppoNewFlag();

		await runEppoMigration('dd-api-key', 'dd-app-key', DD_SITE, false, {
			nonInteractive: {
				envMap: [['Production', 'Production']],
				flagKeys: [flag.key],
			},
			doExport: false,
		});

		const report = parseLastJsonOutput(stdoutWrites) as ReturnType<
			typeof parseLastJsonOutput
		> & { savedFilters?: unknown[] };
		expect(report.summary).toMatchObject({ errored: 1, created: 0 });
		expect(report.savedFilters).toEqual([
			{
				status: 'failed',
				sourceId: '8',
				sourceName: '8',
				details: 'Audience migration failed: Eppo is down',
			},
		]);
		expect(flagWriteRequests()).toEqual([]);
		expect(process.exitCode).toBe(1);
	});

	it.each([
		[
			'a big segment',
			{
				_id: 'r1',
				variation: 0,
				trackEvents: false,
				clauses: [
					{
						_id: 'c1',
						attribute: 'segmentMatch',
						op: 'segmentMatch',
						values: ['synced-power-users'],
						contextKind: 'user',
						negate: true,
					},
				],
			},
			'Rule uses not in segment "synced-power-users", which could not be migrated as a saved filter: Big segment (synced from hightouch); the LaunchDarkly segment endpoints do not return big segment membership, and the migration tool does not import big segment exports, so it cannot be copied to a saved filter (env: production)',
			'failed',
		],
		[
			'a split bucketed by visitor_id',
			{
				_id: 'r1',
				trackEvents: false,
				clauses: [],
				rollout: {
					variations: [
						{ variation: 0, weight: 50000 },
						{ variation: 1, weight: 50000 },
					],
					bucketBy: 'visitor_id',
				},
			},
			'Rule 1 in production splits traffic by "visitor_id", but Datadog buckets subjects by their targeting key, so subjects would get different variations. Change the rollout to bucket by the user key in LaunchDarkly, or migrate this flag manually',
			'skipped',
		],
	])('does not migrate a LaunchDarkly flag with %s', async (_label, rule, reason, status) => {
		const flag = ldFlag();
		const production = flag.environments?.production;
		if (!production) throw new Error('Test flag is missing production');
		production.rules = [rule as never];
		mockLaunchDarklyNewFlag(flag);
		ldMock
			.onGet(`${LD_BASE}/api/v2/segments/proj/production?limit=50`)
			.reply(200, {
				items: [
					{
						key: 'synced-power-users',
						name: 'Power users',
						unbounded: true,
						_external: 'hightouch',
					},
				],
			});
		ddMock
			.onGet(`${DD_BASE}/api/v2/feature-flags/saved-filters`)
			.reply(200, { data: [], meta: { total: 0 } });

		await runLaunchDarklyMigration('dd-api-key', 'dd-app-key', DD_SITE, false, {
			nonInteractive: {
				projectKey: 'proj',
				envMap: [['production', 'Production']],
				flagKeys: [flag.key],
			},
			doExport: false,
		});

		const report = parseLastJsonOutput(stdoutWrites) as ReturnType<
			typeof parseLastJsonOutput
		> & {
			skippedFlags?: Array<{ key: string; reason: string }>;
			savedFilters?: unknown[];
		};
		if (status === 'failed') {
			// Saved filter blocks need action, so they fail the run.
			expect(report.summary).toMatchObject({
				created: 0,
				skipped: 0,
				errored: 1,
			});
			expect(report.success).toBe(false);
			expect(report.failures).toEqual([{ key: flag.key, error: reason }]);
			expect(report.savedFilters).toEqual([
				expect.objectContaining({
					status: 'skipped',
					sourceId: 'synced-power-users',
					sourceName: 'Power users',
					environment: 'production',
					negated: true,
				}),
			]);
			expect(process.exitCode).toBe(1);
		} else {
			expect(report.summary).toMatchObject({
				created: 0,
				skipped: 1,
				errored: 0,
			});
			expect(report.skippedFlags).toEqual([{ key: flag.key, reason }]);
			expect(process.exitCode).toBeUndefined();
		}
		expect(
			ddMock.history.post.filter(
				(request) => request.url === `${DD_BASE}/api/v2/feature-flags`,
			),
		).toHaveLength(0);
		expect(
			ddMock.history.post.filter((request) =>
				request.url?.endsWith('/saved-filters'),
			),
		).toHaveLength(0);
	});

	describe('re-migrating an existing LaunchDarkly flag', () => {
		const bigSegmentRule = {
			_id: 'r1',
			variation: 0,
			trackEvents: false,
			clauses: [
				{
					_id: 'c1',
					attribute: 'segmentMatch',
					op: 'segmentMatch',
					values: ['synced-power-users'],
					contextKind: 'user',
					negate: true,
				},
			],
		};
		const bucketedSplitRule = {
			_id: 'r2',
			trackEvents: false,
			clauses: [],
			rollout: {
				variations: [
					{ variation: 0, weight: 50000 },
					{ variation: 1, weight: 50000 },
				],
				bucketBy: 'visitor_id',
			},
		};

		function mockExistingFlagSync(
			flag: LDFlag,
			{ mockProductionSegments = true, variants = [] as unknown[] } = {},
		): void {
			ldMock.onGet(`${LD_BASE}/api/v2/projects`).reply(200, {
				items: [{ key: 'proj', name: 'Project' }],
				totalCount: 1,
			});
			ldMock.onGet(`${LD_BASE}/api/v2/flags/proj/${flag.key}`).reply(200, flag);
			ldMock.onGet(`${LD_BASE}/api/v2/projects/proj`).reply(200, {
				environments: {
					items: [
						{ key: 'production', name: 'Production', archived: false },
						{ key: 'staging', name: 'Staging', archived: false },
					],
				},
			});
			ldMock
				.onGet(`${LD_BASE}/api/v2/roles`)
				.reply(200, { items: [], totalCount: 0 });
			ldMock
				.onGet(`${LD_BASE}/api/v2/teams`)
				.reply(200, { items: [], totalCount: 0 });
			if (mockProductionSegments) {
				ldMock
					.onGet(`${LD_BASE}/api/v2/segments/proj/production?limit=50`)
					.reply(200, {
						items: [
							{
								key: 'synced-power-users',
								name: 'Power users',
								unbounded: true,
								_external: 'hightouch',
							},
						],
					});
			}
			ddMock
				.onGet(`${DD_BASE}/api/v2/feature-flags/saved-filters`)
				.reply(200, { data: [], meta: { total: 0 } });
			ddMock.onGet(`${DD_BASE}/api/v2/feature-flags`).reply(200, {
				data: [
					{
						id: 'dd-flag-1',
						type: 'feature-flags',
						attributes: {
							key: flag.key,
							name: flag.name,
							migration_metadata: { project_key: 'proj', flag_key: flag.key },
						},
					},
				],
				meta: { page: { total: 1 } },
			});
			ddMock.onGet(`${DD_BASE}/api/v2/feature-flags/environments`).reply(200, {
				data: [
					ddEnvironment('dd-prod', 'Production', true),
					ddEnvironment('dd-staging', 'Staging'),
				],
			});
			ddMock
				.onGet(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`)
				.reply(200, ddFlagDetail(variants));
			ddMock.onPut(/\/api\/v2\/feature-flags\/dd-flag-1/).reply(200, {});
			ddMock
				.onPost(/\/api\/v2\/feature-flags\/dd-flag-1\/environments\//)
				.reply(200, {});
		}

		it.each([
			[false, false],
			[false, true],
			[true, false],
			[true, true],
		])('disables an inactive environment whose targeting is blocked (dryRun=%s, active staging=%s)', async (dryRun, withActiveStaging) => {
			const flag = ldFlag();
			const production = flag.environments?.production;
			if (!production) throw new Error('Test flag is missing production');
			production.rules = [bigSegmentRule, bucketedSplitRule] as never;
			const envMap: Array<[string, string]> = [['production', 'Production']];
			if (withActiveStaging) {
				(flag.environments as Record<string, typeof production>).staging = {
					...production,
					on: true,
					rules: [],
					_environmentName: 'Staging',
				};
				envMap.push(['staging', 'Staging']);
			}
			mockExistingFlagSync(flag);

			await runLaunchDarklyMigration(
				'dd-api-key',
				'dd-app-key',
				DD_SITE,
				dryRun,
				{
					nonInteractive: {
						projectKey: 'proj',
						envMap,
						flagKeys: [flag.key],
					},
					doExport: false,
				},
			);

			const report = parseLastJsonOutput(stdoutWrites);
			expect(report.summary).toMatchObject({
				synced: 1,
				skipped: 0,
				errored: 0,
			});
			expect(report.failures).toEqual([]);
			expect(process.exitCode).toBeUndefined();

			const writes = dryRun
				? (report.requests ?? []).map((r) => `${r.method} ${r.path}`)
				: [...ddMock.history.post, ...ddMock.history.put].map(
						(r) => `${r.method?.toUpperCase()} ${r.url?.replace(DD_BASE, '')}`,
					);
			expect(writes).toContain(
				'POST /api/v2/feature-flags/dd-flag-1/environments/dd-prod/disable',
			);
			expect(writes.some((w) => w.includes('dd-prod/allocations'))).toBe(false);
			expect(writes.some((w) => w.includes('dd-staging/allocations'))).toBe(
				withActiveStaging,
			);
		});

		function segmentRule(id: string, segmentKey: string) {
			return {
				_id: id,
				variation: 0,
				trackEvents: false,
				clauses: [
					{
						_id: `${id}-c1`,
						attribute: 'segmentMatch',
						op: 'segmentMatch',
						values: [segmentKey],
						contextKind: 'user',
						negate: false,
					},
				],
			};
		}

		it.each([
			false,
			true,
		])('limits a segment read failure to its environment (dryRun=%s)', async (dryRun) => {
			const flag = ldFlag();
			const production = flag.environments?.production;
			if (!production) throw new Error('Test flag is missing production');
			production.rules = [segmentRule('r1', 'prod-segment')] as never;
			(flag.environments as Record<string, typeof production>).staging = {
				...production,
				on: true,
				rules: [segmentRule('r2', 'beta-users')] as never,
				_environmentName: 'Staging',
			};
			mockExistingFlagSync(flag, {
				mockProductionSegments: false,
				variants: [
					{ id: 'v-true', key: 'true', name: 'On', value: 'true' },
					{ id: 'v-false', key: 'false', name: 'Off', value: 'false' },
				],
			});
			ldMock
				.onGet(`${LD_BASE}/api/v2/segments/proj/production?limit=50`)
				.reply(403, { message: 'Access denied' });
			ldMock
				.onGet(`${LD_BASE}/api/v2/segments/proj/staging?limit=50`)
				.reply(200, {
					items: [{ key: 'beta-users', name: 'Beta users', included: ['u1'] }],
				});
			ddMock
				.onPost(`${DD_BASE}/api/v2/feature-flags/saved-filters`)
				.reply(200, { data: { id: 'sf-beta' } });

			await runLaunchDarklyMigration(
				'dd-api-key',
				'dd-app-key',
				DD_SITE,
				dryRun,
				{
					nonInteractive: {
						projectKey: 'proj',
						envMap: [
							['production', 'Production'],
							['staging', 'Staging'],
						],
						flagKeys: [flag.key],
					},
					doExport: false,
				},
			);

			const report = parseLastJsonOutput(stdoutWrites) as ReturnType<
				typeof parseLastJsonOutput
			> & { savedFilters?: Array<Record<string, unknown>> };
			expect(report.failures).toEqual([]);
			expect(report.summary).toMatchObject({ synced: 1, errored: 0 });
			expect(report.failures).toEqual([]);
			expect(process.exitCode).toBeUndefined();
			expect(report.savedFilters).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						status: 'failed',
						sourceId: 'prod-segment',
						environment: 'production',
						details: expect.stringMatching(
							/^Failed to read the segment from LaunchDarkly: /,
						),
					}),
					expect.objectContaining({
						status: 'created',
						sourceId: 'beta-users',
						environment: 'staging',
					}),
				]),
			);
			expect(
				report.savedFilters?.some(
					(r) => r.environment === 'staging' && r.status === 'failed',
				),
			).toBe(false);

			const writes = dryRun
				? (report.requests ?? []).map((r) => `${r.method} ${r.path}`)
				: [...ddMock.history.post, ...ddMock.history.put].map(
						(r) => `${r.method?.toUpperCase()} ${r.url?.replace(DD_BASE, '')}`,
					);
			expect(writes).toContain(
				'POST /api/v2/feature-flags/dd-flag-1/environments/dd-prod/disable',
			);
			expect(writes.some((w) => w.includes('dd-prod/allocations'))).toBe(false);
			expect(writes.some((w) => w.includes('dd-staging/allocations'))).toBe(
				true,
			);
		});

		it.each([
			false,
			true,
		])('fails a new flag whose mapped environment could not be read (dryRun=%s)', async (dryRun) => {
			const flag = ldFlag();
			const production = flag.environments?.production;
			if (!production) throw new Error('Test flag is missing production');
			production.rules = [segmentRule('r1', 'prod-segment')] as never;
			mockLaunchDarklyNewFlag(flag);
			ldMock
				.onGet(`${LD_BASE}/api/v2/segments/proj/production?limit=50`)
				.reply(403, { message: 'Access denied' });
			ddMock
				.onGet(`${DD_BASE}/api/v2/feature-flags/saved-filters`)
				.reply(200, { data: [], meta: { total: 0 } });

			await runLaunchDarklyMigration(
				'dd-api-key',
				'dd-app-key',
				DD_SITE,
				dryRun,
				{
					nonInteractive: {
						projectKey: 'proj',
						envMap: [['production', 'Production']],
						flagKeys: [flag.key],
					},
					doExport: false,
				},
			);

			const report = parseLastJsonOutput(stdoutWrites);
			expect(report.summary).toMatchObject({ created: 0, errored: 1 });
			expect(report.failures).toEqual([
				{
					key: flag.key,
					error: expect.stringContaining(
						'Rule uses segment "prod-segment", which could not be migrated as a saved filter: Failed to read the segment from LaunchDarkly: ',
					),
				},
			]);
			expect(process.exitCode).toBe(1);
			expect(
				ddMock.history.post.some(
					(r) => r.url === `${DD_BASE}/api/v2/feature-flags`,
				),
			).toBe(false);
		});

		it('still fails when the blocked targeting is in an active environment', async () => {
			const flag = ldFlag();
			const production = flag.environments?.production;
			if (!production) throw new Error('Test flag is missing production');
			production.on = true;
			production.rules = [bigSegmentRule] as never;
			mockExistingFlagSync(flag);

			await runLaunchDarklyMigration(
				'dd-api-key',
				'dd-app-key',
				DD_SITE,
				false,
				{
					nonInteractive: {
						projectKey: 'proj',
						envMap: [['production', 'Production']],
						flagKeys: [flag.key],
					},
					doExport: false,
				},
			);

			const report = parseLastJsonOutput(stdoutWrites);
			expect(report.summary).toMatchObject({ synced: 0, errored: 1 });
			expect(process.exitCode).toBe(1);
			expect(
				ddMock.history.post.filter((r) => r.url?.includes('/environments/')),
			).toHaveLength(0);
		});

		it.each([
			false,
			true,
		])('fails a flag that also uses unsupported targeting when a segment blocks it (dryRun=%s)', async (dryRun) => {
			const flag = ldFlag();
			const production = flag.environments?.production;
			if (!production) throw new Error('Test flag is missing production');
			production.rules = [bigSegmentRule, bucketedSplitRule] as never;
			mockLaunchDarklyNewFlag(flag);
			ldMock
				.onGet(`${LD_BASE}/api/v2/segments/proj/production?limit=50`)
				.reply(200, {
					items: [
						{
							key: 'synced-power-users',
							name: 'Power users',
							unbounded: true,
							_external: 'hightouch',
						},
					],
				});
			ddMock
				.onGet(`${DD_BASE}/api/v2/feature-flags/saved-filters`)
				.reply(200, { data: [], meta: { total: 0 } });

			await runLaunchDarklyMigration(
				'dd-api-key',
				'dd-app-key',
				DD_SITE,
				dryRun,
				{
					nonInteractive: {
						projectKey: 'proj',
						envMap: [['production', 'Production']],
						flagKeys: [flag.key],
					},
					doExport: false,
				},
			);

			const report = parseLastJsonOutput(stdoutWrites);
			expect(report.summary).toMatchObject({
				created: 0,
				skipped: 0,
				errored: 1,
			});
			expect(report.success).toBe(false);
			expect(report.failures).toEqual([
				{
					key: flag.key,
					error:
						'Rule uses not in segment "synced-power-users", which could not be migrated as a saved filter: Big segment (synced from hightouch); the LaunchDarkly segment endpoints do not return big segment membership, and the migration tool does not import big segment exports, so it cannot be copied to a saved filter (env: production)' +
						'; also skipped otherwise: Rule 2 in production splits traffic by "visitor_id", but Datadog buckets subjects by their targeting key, so subjects would get different variations. Change the rollout to bucket by the user key in LaunchDarkly, or migrate this flag manually',
				},
			]);
			expect(process.exitCode).toBe(1);
			if (dryRun) expect(report.requests ?? []).toEqual([]);
			expect(
				ddMock.history.post.filter(
					(r) => r.url === `${DD_BASE}/api/v2/feature-flags`,
				),
			).toHaveLength(0);
		});

		const bigSegmentFailure =
			'Rule uses not in segment "synced-power-users", which could not be migrated as a saved filter: Big segment (synced from hightouch); the LaunchDarkly segment endpoints do not return big segment membership, and the migration tool does not import big segment exports, so it cannot be copied to a saved filter (env: production)';
		const progressiveFallthrough = {
			progressiveRolloutConfig: {
				controlVariation: 1,
				endVariation: 0,
				steps: [
					{ rolloutWeight: 10000, duration: { quantity: 1, unit: 'hour' } },
					{ rolloutWeight: 100000, duration: { quantity: 1, unit: 'hour' } },
				],
			},
		};

		function mockBigSegmentRead(): void {
			ldMock
				.onGet(`${LD_BASE}/api/v2/segments/proj/production?limit=50`)
				.reply(200, {
					items: [
						{
							key: 'synced-power-users',
							name: 'Power users',
							unbounded: true,
							_external: 'hightouch',
						},
					],
				});
			ddMock
				.onGet(`${DD_BASE}/api/v2/feature-flags/saved-filters`)
				.reply(200, { data: [], meta: { total: 0 } });
		}

		it.each([
			['in progress', 'Progressive rollout is in progress', false],
			['in progress', 'Progressive rollout is in progress', true],
			['unavailable', 'Failed to check progressive rollout status', false],
			['unavailable', 'Failed to check progressive rollout status', true],
		])('fails a flag whose progressive release is %s when a segment blocks it (dryRun=%s)', async (releaseState, skipReason, dryRun) => {
			const flag = ldFlag();
			const production = flag.environments?.production;
			if (!production) throw new Error('Test flag is missing production');
			production.rules = [bigSegmentRule] as never;
			production.fallthrough = progressiveFallthrough as never;
			mockLaunchDarklyNewFlag(flag);
			mockBigSegmentRead();
			const release = ldMock.onGet(
				`${LD_BASE}/api/v2/flags/proj/${flag.key}/release`,
			);
			if (releaseState === 'in progress') {
				release.reply(200, {
					phases: [
						{ _id: 'p1', _name: 'Phase 1', status: 'Started', complete: false },
					],
				});
			} else {
				release.reply(500, { message: 'unavailable' });
			}

			await runLaunchDarklyMigration(
				'dd-api-key',
				'dd-app-key',
				DD_SITE,
				dryRun,
				{
					nonInteractive: {
						projectKey: 'proj',
						envMap: [['production', 'Production']],
						flagKeys: [flag.key],
					},
					doExport: false,
				},
			);

			const report = parseLastJsonOutput(stdoutWrites);
			expect(report.summary).toMatchObject({ skipped: 0, errored: 1 });
			expect(report.failures).toEqual([
				{
					key: flag.key,
					error: `${bigSegmentFailure}; also skipped otherwise: ${skipReason}`,
				},
			]);
			expect(process.exitCode).toBe(1);
			if (dryRun) expect(report.requests ?? []).toEqual([]);
			expect(
				ddMock.history.post.filter(
					(r) => r.url === `${DD_BASE}/api/v2/feature-flags`,
				),
			).toHaveLength(0);
		});

		const dateRule = {
			_id: 'r3',
			variation: 0,
			trackEvents: false,
			clauses: [
				{
					_id: 'c3',
					attribute: 'signup',
					op: 'before',
					values: [0],
					contextKind: 'user',
					negate: false,
				},
			],
		};
		const dateSkipReason =
			'Date-based targeting (before/after) is not supported in Datadog';
		const fanOutSegmentKeys = Array.from(
			{ length: 11 },
			(_, i) => `segment-${i}`,
		);
		const fanOutRule = {
			_id: 'r0',
			variation: 0,
			trackEvents: false,
			clauses: ['c0a', 'c0b'].map((id) => ({
				_id: id,
				attribute: 'segmentMatch',
				op: 'segmentMatch',
				values: fanOutSegmentKeys,
				contextKind: 'user',
				negate: false,
			})),
		};

		it.each([
			[
				'without variants',
				(
					flag: LDFlag,
					production: NonNullable<LDFlag['environments']>[string],
				) => {
					flag.variations = [];
					production.rules = [bigSegmentRule, dateRule] as never;
				},
				dateSkipReason,
			],
			[
				'that stops at the fan-out cap before the blocked segment',
				(
					_flag: LDFlag,
					production: NonNullable<LDFlag['environments']>[string],
				) => {
					production.rules = [fanOutRule, bigSegmentRule] as never;
					production.fallthrough = {
						rollout: bucketedSplitRule.rollout,
					} as never;
				},
				'The default rule in production splits traffic by "visitor_id"',
			],
		])('keeps skipping a flag %s when a segment would block it', async (_label, configure, skipReason) => {
			const flag = ldFlag();
			const production = flag.environments?.production;
			if (!production) throw new Error('Test flag is missing production');
			configure(flag, production);
			mockLaunchDarklyNewFlag(flag);
			ldMock
				.onGet(`${LD_BASE}/api/v2/segments/proj/production?limit=50`)
				.reply(200, {
					items: [
						{
							key: 'synced-power-users',
							name: 'Power users',
							unbounded: true,
							_external: 'hightouch',
						},
						...fanOutSegmentKeys.map((key) => ({
							key,
							name: key,
							included: [`user-${key}`],
							excluded: [],
							rules: [],
						})),
					],
				});

			// A dry run plans saved filters for readable segments without writing.
			await runLaunchDarklyMigration(
				'dd-api-key',
				'dd-app-key',
				DD_SITE,
				true,
				{
					nonInteractive: {
						projectKey: 'proj',
						envMap: [['production', 'Production']],
						flagKeys: [flag.key],
					},
					doExport: false,
				},
			);

			const report = parseLastJsonOutput(stdoutWrites) as ReturnType<
				typeof parseLastJsonOutput
			> & { skippedFlags?: Array<{ key: string; reason: string }> };
			expect(report.summary).toMatchObject({ skipped: 1, errored: 0 });
			expect(report.failures).toEqual([]);
			expect(report.skippedFlags).toEqual([
				{ key: flag.key, reason: expect.stringContaining(skipReason) },
			]);
			expect(process.exitCode).toBeUndefined();
		});

		it('keeps excluding an archived flag when a segment would block it', async () => {
			const flag = ldFlag();
			flag.archived = true;
			const production = flag.environments?.production;
			if (!production) throw new Error('Test flag is missing production');
			production.rules = [bigSegmentRule, bucketedSplitRule] as never;
			mockLaunchDarklyNewFlag(flag);
			mockBigSegmentRead();

			await runLaunchDarklyMigration(
				'dd-api-key',
				'dd-app-key',
				DD_SITE,
				false,
				{
					nonInteractive: {
						projectKey: 'proj',
						envMap: [['production', 'Production']],
						flagKeys: [flag.key],
					},
					doExport: false,
				},
			);

			const report = parseLastJsonOutput(stdoutWrites);
			expect(report.summary).toMatchObject({ errored: 0 });
			expect(report.failures).toEqual([]);
			expect(process.exitCode).toBeUndefined();
			expect(
				ddMock.history.post.filter(
					(r) => r.url === `${DD_BASE}/api/v2/feature-flags`,
				),
			).toHaveLength(0);
		});

		it.each([
			false,
			true,
		])('skips an existing flag when its blocked segment is only in an inactive environment (dryRun=%s)', async (dryRun) => {
			const flag = ldFlag();
			const production = flag.environments?.production;
			if (!production) throw new Error('Test flag is missing production');
			production.rules = [bigSegmentRule] as never;
			(flag.environments as Record<string, typeof production>).staging = {
				...production,
				on: true,
				rules: [bucketedSplitRule] as never,
				_environmentName: 'Staging',
			};
			mockExistingFlagSync(flag);

			await runLaunchDarklyMigration(
				'dd-api-key',
				'dd-app-key',
				DD_SITE,
				dryRun,
				{
					nonInteractive: {
						projectKey: 'proj',
						envMap: [
							['production', 'Production'],
							['staging', 'Staging'],
						],
						flagKeys: [flag.key],
					},
					doExport: false,
				},
			);

			const report = parseLastJsonOutput(stdoutWrites) as ReturnType<
				typeof parseLastJsonOutput
			> & { skippedFlags?: Array<{ key: string; reason: string }> };
			expect(report.summary).toMatchObject({
				synced: 0,
				skipped: 1,
				errored: 0,
			});
			expect(report.failures).toEqual([]);
			expect(report.skippedFlags).toEqual([
				{
					key: flag.key,
					reason: expect.stringContaining(
						'Rule 1 in staging splits traffic by "visitor_id"',
					),
				},
			]);
			expect(process.exitCode).toBeUndefined();
		});
	});

	it.each([
		true,
		false,
	])('fails LaunchDarkly flags when their segments cannot be read (dryRun=%s)', async (dryRun) => {
		const flag = ldFlag();
		const production = flag.environments?.production;
		if (!production) throw new Error('Test flag is missing production');
		production.rules = [
			{
				_id: 'r1',
				variation: 0,
				trackEvents: false,
				clauses: [
					{
						_id: 'c1',
						attribute: 'segmentMatch',
						op: 'segmentMatch',
						values: ['beta-users'],
						contextKind: 'user',
						negate: true,
					},
				],
			},
		];
		mockLaunchDarklyNewFlag(flag);
		ldMock
			.onGet(`${LD_BASE}/api/v2/segments/proj/production?limit=50`)
			.reply(403, { message: 'Access denied' });
		ddMock
			.onGet(`${DD_BASE}/api/v2/feature-flags/saved-filters`)
			.reply(200, { data: [], meta: { total: 0 } });

		await runLaunchDarklyMigration(
			'dd-api-key',
			'dd-app-key',
			DD_SITE,
			dryRun,
			{
				nonInteractive: {
					projectKey: 'proj',
					envMap: [['production', 'Production']],
					flagKeys: [flag.key],
				},
				doExport: false,
			},
		);

		const report = parseLastJsonOutput(stdoutWrites) as ReturnType<
			typeof parseLastJsonOutput
		> & { savedFilters?: Array<Record<string, unknown>> };
		expect(report.summary).toMatchObject({ created: 0, errored: 1 });
		expect(report.success).toBe(false);
		expect(report.failures).toEqual([
			{
				key: flag.key,
				error: expect.stringMatching(
					/^Rule uses not in segment "beta-users", which could not be migrated as a saved filter: Failed to read the segment from LaunchDarkly: /,
				),
			},
		]);
		if (dryRun) {
			expect(report.requests).toEqual([]);
		} else {
			expect([...ddMock.history.post, ...ddMock.history.put]).toEqual([]);
		}
		expect(report.savedFilters).toEqual([
			expect.objectContaining({
				status: 'failed',
				sourceId: 'beta-users',
				environment: 'production',
				negated: true,
			}),
		]);
		expect(process.exitCode).toBe(1);
	});

	describe('LaunchDarkly saved filter phase failures', () => {
		function segmentFlag() {
			const flag = ldFlag();
			const production = flag.environments?.production;
			if (!production) throw new Error('Test flag is missing production');
			production.rules = [
				{
					_id: 'r1',
					variation: 0,
					trackEvents: false,
					clauses: [
						{
							_id: 'c1',
							attribute: 'segmentMatch',
							op: 'segmentMatch',
							values: ['beta-users'],
							contextKind: 'user',
							negate: false,
						},
					],
				},
			];
			return flag;
		}

		async function runAndExpectPhaseFailure(dryRun: boolean) {
			const flag = segmentFlag();
			await runLaunchDarklyMigration(
				'dd-api-key',
				'dd-app-key',
				DD_SITE,
				dryRun,
				{
					nonInteractive: {
						projectKey: 'proj',
						envMap: [['production', 'Production']],
						flagKeys: [flag.key],
					},
					doExport: false,
				},
			);

			const report = parseLastJsonOutput(stdoutWrites) as ReturnType<
				typeof parseLastJsonOutput
			> & { savedFilters?: Array<Record<string, unknown>> };
			expect(report.summary).toMatchObject({ created: 0, errored: 1 });
			expect(report.success).toBe(false);
			expect(report.failures).toEqual([
				{
					key: flag.key,
					error: expect.stringMatching(
						/^Rule uses segment "beta-users", which could not be migrated as a saved filter: Segment migration failed: /,
					),
				},
			]);
			if (dryRun) {
				expect(report.requests).toEqual([]);
			} else {
				expect([...ddMock.history.post, ...ddMock.history.put]).toEqual([]);
			}
			expect(report.savedFilters).toEqual([
				expect.objectContaining({
					status: 'failed',
					sourceId: 'beta-users',
					environment: 'production',
					negated: false,
					details: expect.stringMatching(/^Segment migration failed: /),
				}),
			]);
			expect(process.exitCode).toBe(1);
		}

		it('fails dependent flags when dry-run segment planning fails', async () => {
			mockLaunchDarklyNewFlag(segmentFlag());
			// A rule without clauses makes the planner throw after the read.
			ldMock
				.onGet(`${LD_BASE}/api/v2/segments/proj/production?limit=50`)
				.reply(200, {
					items: [{ key: 'beta-users', name: 'Beta users', rules: [{}] }],
				});

			await runAndExpectPhaseFailure(true);
		});

		it('fails dependent flags when the Datadog saved filter list fails', async () => {
			mockLaunchDarklyNewFlag(segmentFlag());
			ldMock
				.onGet(`${LD_BASE}/api/v2/segments/proj/production?limit=50`)
				.reply(200, {
					items: [{ key: 'beta-users', name: 'Beta users', included: ['u1'] }],
				});
			ddMock
				.onGet(`${DD_BASE}/api/v2/feature-flags/saved-filters`)
				.reply(403, { errors: ['Forbidden'] });

			await runAndExpectPhaseFailure(false);
		});
	});

	it('records an Eppo disable approval request without counting the environment as disabled', async () => {
		mockEppoSourceData();
		mockDatadogForEppoExistingFlag();
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`).reply(
			200,
			ddFlagDetail([
				{
					id: 'on-id',
					key: 'on',
					name: 'On',
					value: 'on',
					migration_metadata: { provider: 'eppo', source_id: '10' },
				},
				{
					id: 'off-id',
					key: 'off',
					name: 'Off',
					value: 'off',
					migration_metadata: { provider: 'eppo', source_id: '20' },
				},
			]),
		);
		ddMock.onPut(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`).reply(200, {});
		ddMock
			.onPut(
				`${DD_BASE}/api/v2/feature-flags/dd-flag-1/environments/dd-prod/allocations`,
			)
			.reply(200, {});
		ddMock
			.onPost(
				`${DD_BASE}/api/v2/feature-flags/dd-flag-1/environments/dd-prod/disable`,
			)
			.reply(202, {});

		await runEppoMigration('dd-api-key', 'dd-app-key', DD_SITE, false, {
			nonInteractive: {
				envMap: [['Production', 'Production']],
				flagKeys: ['flag-with-bad-variant'],
			},
			doExport: false,
		});

		const report = parseLastJsonOutput(stdoutWrites);
		expect(report.summary).toMatchObject({ disabled: 0 });
		expect(report.disableApprovalRequests).toEqual([
			{ key: 'flag-with-bad-variant', env: 'Production' },
		]);
	});

	it('captures Eppo live variant sync failures in the migration report', async () => {
		mockEppoSourceData();
		mockDatadogForEppoExistingFlag();
		ddMock
			.onGet(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`)
			.reply(200, ddFlagDetail());
		ddMock.onPut(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`).reply(200, {});
		ddMock
			.onPost(`${DD_BASE}/api/v2/feature-flags/dd-flag-1/variants`)
			.reply(400, { errors: [{ detail: 'Invalid variant value' }] });

		await runEppoMigration('dd-api-key', 'dd-app-key', DD_SITE, false, {
			nonInteractive: {
				envMap: [['Production', 'Production']],
				flagKeys: ['flag-with-bad-variant'],
			},
			doExport: false,
		});

		const report = parseLastJsonOutput(stdoutWrites);
		expect(report.success).toBe(false);
		expect(report.summary).toMatchObject({ created: 0, synced: 0, errored: 1 });
		expect(report.failures).toEqual([
			{ key: 'flag-with-bad-variant', error: 'Invalid variant value' },
		]);
		expect(process.exitCode).toBe(1);
	});

	it('captures Eppo dry-run flag failures in the dry-run report', async () => {
		mockEppoSourceData();
		mockDatadogForEppoExistingFlag();
		ddMock
			.onGet(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`)
			.reply(500, { errors: [{ detail: 'detail lookup failed' }] });

		await runEppoMigration('dd-api-key', 'dd-app-key', DD_SITE, true, {
			nonInteractive: {
				envMap: [['Production', 'Production']],
				flagKeys: ['flag-with-bad-variant'],
			},
			doExport: false,
		});

		const report = parseLastJsonOutput(stdoutWrites);
		expect(report.success).toBe(false);
		expect(report.summary).toMatchObject({ created: 0, synced: 0, errored: 1 });
		expect(report.failures).toEqual([
			{ key: 'flag-with-bad-variant', error: 'detail lookup failed' },
		]);
		expect(process.exitCode).toBe(1);
	});

	it('captures LaunchDarkly live variant sync failures in the migration report', async () => {
		// Must be multivariate: boolean flags skip variant sync and would not hit this path.
		const flag: LDFlag = {
			name: 'Flag With Bad Variant',
			kind: 'multivariate',
			key: 'flag-with-bad-variant',
			variations: [
				{ _id: 'var-on', value: 'on', name: 'On' },
				{ _id: 'var-off', value: 'off', name: 'Off' },
			],
			defaults: { onVariation: 0, offVariation: 1 },
			environments: {
				production: {
					on: false,
					archived: false,
					targets: [],
					contextTargets: [],
					rules: [],
					fallthrough: { variation: 1 },
					offVariation: 1,
					prerequisites: [],
					_environmentName: 'Production',
				},
			},
			tags: [],
			archived: false,
			deprecated: false,
			temporary: false,
		};
		ldMock.onGet(`${LD_BASE}/api/v2/projects`).reply(200, {
			items: [{ key: 'proj', name: 'Project' }],
			totalCount: 1,
		});
		ldMock.onGet(`${LD_BASE}/api/v2/flags/proj/${flag.key}`).reply(200, flag);
		ldMock.onGet(`${LD_BASE}/api/v2/projects/proj`).reply(200, {
			environments: {
				items: [
					{
						key: 'production',
						name: 'Production',
						color: '417505',
						archived: false,
					},
				],
			},
		});
		ldMock.onGet(`${LD_BASE}/api/v2/roles`).reply(200, {
			items: [],
			totalCount: 0,
		});
		ldMock.onGet(`${LD_BASE}/api/v2/teams`).reply(200, {
			items: [],
			totalCount: 0,
		});
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags`).reply(200, {
			data: [
				{
					id: 'dd-flag-1',
					type: 'feature-flags',
					attributes: {
						key: flag.key,
						name: flag.name,
						migration_metadata: {
							project_key: 'proj',
							flag_key: flag.key,
						},
					},
				},
			],
			meta: { page: { total: 1 } },
		});
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags/environments`).reply(200, {
			data: [ddEnvironment('dd-prod', 'Production', true)],
		});
		ddMock
			.onGet(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`)
			.reply(200, ddFlagDetail());
		ddMock.onPut(`${DD_BASE}/api/v2/feature-flags/dd-flag-1`).reply(200, {});
		ddMock
			.onPost(`${DD_BASE}/api/v2/feature-flags/dd-flag-1/variants`)
			.reply(400, { errors: [{ detail: 'Invalid LD variant value' }] });

		await runLaunchDarklyMigration('dd-api-key', 'dd-app-key', DD_SITE, false, {
			nonInteractive: {
				projectKey: 'proj',
				envMap: [['production', 'Production']],
				flagKeys: [flag.key],
			},
			doExport: false,
		});

		const report = parseLastJsonOutput(stdoutWrites);
		expect(report.success).toBe(false);
		expect(report.summary).toMatchObject({ created: 0, synced: 0, errored: 1 });
		expect(report.failures).toEqual([
			{ key: flag.key, error: 'Invalid LD variant value' },
		]);
		expect(process.exitCode).toBe(1);
	});

	it('captures LaunchDarkly remapped create failures under the source flag key', async () => {
		const flag = ldFlag();
		const datadogKey = `mobile-${flag.key}`;
		ldMock.onGet(`${LD_BASE}/api/v2/projects`).reply(200, {
			items: [{ key: 'proj', name: 'Project' }],
			totalCount: 1,
		});
		ldMock.onGet(`${LD_BASE}/api/v2/flags/proj/${flag.key}`).reply(200, flag);
		ldMock.onGet(`${LD_BASE}/api/v2/projects/proj`).reply(200, {
			environments: {
				items: [
					{
						key: 'production',
						name: 'Production',
						color: '417505',
						archived: false,
					},
				],
			},
		});
		ldMock.onGet(`${LD_BASE}/api/v2/roles`).reply(200, {
			items: [],
			totalCount: 0,
		});
		ldMock.onGet(`${LD_BASE}/api/v2/teams`).reply(200, {
			items: [],
			totalCount: 0,
		});
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags`).reply(200, {
			data: [],
			meta: { page: { total: 0 } },
		});
		ddMock.onGet(`${DD_BASE}/api/v2/feature-flags/environments`).reply(200, {
			data: [ddEnvironment('dd-prod', 'Production', true)],
		});
		ddMock
			.onPost(`${DD_BASE}/api/v2/feature-flags`)
			.reply(400, { errors: [{ detail: 'Create failed' }] });

		await runLaunchDarklyMigration('dd-api-key', 'dd-app-key', DD_SITE, false, {
			nonInteractive: {
				projectKey: 'proj',
				envMap: [['production', 'Production']],
				flagKeys: [`${flag.key},${datadogKey}`],
			},
			doExport: false,
		});

		const report = parseLastJsonOutput(stdoutWrites);
		expect(report.success).toBe(false);
		expect(report.summary).toMatchObject({ created: 0, synced: 0, errored: 1 });
		expect(report.failures).toEqual([
			{ key: flag.key, error: 'Create failed' },
		]);
		expect(report.flagKeyMapping).toEqual([
			{ sourceKey: flag.key, datadogKey },
		]);
		expect(process.exitCode).toBe(1);
	});
});
