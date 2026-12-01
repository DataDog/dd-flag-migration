import { describe, expect, it } from '@jest/globals';
import { buildLDMigrationRows } from '../../src/launchdarkly/helpers/xlsx.js';
import type { LDFlag, LDMigrationFile } from '../../src/launchdarkly/types.js';

function flag(key: string): LDFlag {
	return {
		name: key,
		kind: 'boolean',
		key,
		variations: [
			{ _id: 'on', value: true },
			{ _id: 'off', value: false },
		],
		defaults: { onVariation: 0, offVariation: 1 },
		tags: [],
		archived: false,
		deprecated: false,
		temporary: false,
	};
}

function migration(overrides: Partial<LDMigrationFile>): LDMigrationFile {
	return {
		provider: 'launchdarkly',
		projectKey: 'proj',
		projectName: 'Project',
		migratedAt: '2024-01-01T00:00:00Z',
		success: true,
		summary: { created: 0, synced: 0, skipped: 0, errored: 0, enabled: 0 },
		failures: [],
		enableFailures: [],
		flags: [],
		...overrides,
	} as LDMigrationFile;
}

describe('buildLDMigrationRows', () => {
	it('reports flag warnings and environment issues on migrated flags', () => {
		const rows = buildLDMigrationRows(
			migration({
				flags: [flag('created'), flag('synced')],
				syncedFlagKeys: ['synced'],
				flagWarnings: [
					{
						key: 'created',
						warning: 'Flag has prerequisites which are not enforced in Datadog',
					},
				],
				enableApprovalRequests: [{ key: 'created', env: 'Production' }],
				enableFailures: [{ key: 'synced', env: 'Staging', error: 'boom' }],
				disableFailures: [{ key: 'synced', env: 'Dev', error: 'nope' }],
				disableApprovalRequests: [{ key: 'synced', env: 'Production' }],
			}),
		);

		expect(
			rows.map(({ flag, status, errorOrWarn }) => ({
				key: flag.key,
				status,
				errorOrWarn,
			})),
		).toEqual([
			{
				key: 'created',
				status: 'Created',
				errorOrWarn: [
					'Warning: Flag has prerequisites which are not enforced in Datadog',
					'Warning: Enable in Production is awaiting approval',
				].join('\n'),
			},
			{
				key: 'synced',
				status: 'Synced',
				errorOrWarn: [
					'Warning: Could not enable in Staging: boom',
					'Warning: Could not disable in Dev: nope',
					'Warning: Disable in Production is awaiting approval',
				].join('\n'),
			},
		]);
	});

	it('keeps the failure or skip reason for flags that were not migrated', () => {
		const rows = buildLDMigrationRows(
			migration({
				flags: [flag('failed'), flag('skipped')],
				failures: [{ key: 'failed', error: 'Create failed' }],
				skippedFlags: [{ key: 'skipped', reason: 'Flag is archived' }],
				flagWarnings: [{ key: 'failed', warning: 'ignored' }],
			}),
		);

		expect(
			rows.map(({ status, errorOrWarn }) => ({ status, errorOrWarn })),
		).toEqual([
			{ status: 'Failed', errorOrWarn: 'Create failed' },
			{ status: 'Skipped', errorOrWarn: 'Flag is archived' },
		]);
	});
});
