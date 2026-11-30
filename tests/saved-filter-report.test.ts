import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	jest,
} from '@jest/globals';
import ExcelJS from 'exceljs';
import type { DatadogMigrationFile } from '../src/datadog-migration/types.js';
import { exportDatadogMigrationToXlsx } from '../src/datadog-migration/xlsx.js';
import { exportMigrationToXlsx } from '../src/eppo/helpers/xlsx.js';
import type { MigrationFile } from '../src/eppo/types.js';
import {
	addSavedFiltersSheet,
	formatSavedFilterCounts,
	SAVED_FILTERS_SHEET_NAME,
	type SavedFilterResult,
} from '../src/helpers/saved-filter-report.js';
import { exportLDMigrationToXlsx } from '../src/launchdarkly/helpers/xlsx.js';
import type { LDMigrationFile } from '../src/launchdarkly/types.js';

const results: SavedFilterResult[] = [
	{
		status: 'skipped',
		sourceId: 'b',
		sourceName: 'Beta',
		details: 'Name conflicts with an existing saved filter',
	},
	{
		status: 'created',
		sourceId: 'a',
		sourceName: 'Alpha',
		datadogName: 'Alpha',
		datadogId: 'sf-a',
	},
	{
		status: 'reused',
		sourceId: 'c',
		sourceName: 'Charlie',
		datadogName: 'Charlie',
		datadogId: 'sf-c',
		details: 'Existing saved filter updated',
	},
	{
		status: 'failed',
		sourceId: 'd',
		sourceName: '=Delta',
		datadogName: '=Delta',
		details: 'Failed to create saved filter: boom',
	},
];

function sheetRows(sheet: ExcelJS.Worksheet): unknown[][] {
	const rows: unknown[][] = [];
	sheet.eachRow((row) => rows.push((row.values as unknown[]).slice(1)));
	return rows;
}

function rowsAfterHeader(sheet: ExcelJS.Worksheet): unknown[][] {
	const rows = sheetRows(sheet);
	const header = rows.findIndex((row) => row[0] === 'Status');
	return rows.slice(header + 1);
}

describe('addSavedFiltersSheet', () => {
	it('lists every saved filter grouped by status, then sorted by source name', () => {
		const workbook = new ExcelJS.Workbook();
		const sheet = addSavedFiltersSheet(workbook, results, {
			sourceLabel: 'Eppo Audience',
			title: 'Saved Filters',
		});

		expect(sheet.name).toBe(SAVED_FILTERS_SHEET_NAME);
		const rows = sheetRows(sheet);
		expect(rows).toContainEqual([
			'Status',
			'Eppo Audience Name',
			'Eppo Audience ID',
			'Datadog Saved Filter Name',
			'Datadog Saved Filter ID',
			'Details',
		]);
		expect(rowsAfterHeader(sheet)).toEqual([
			// Formula-like source names are escaped.
			[
				'Failed',
				"'=Delta",
				'd',
				"'=Delta",
				'',
				'Failed to create saved filter: boom',
			],
			[
				'Skipped',
				'Beta',
				'b',
				'',
				'',
				'Name conflicts with an existing saved filter',
			],
			['Created', 'Alpha', 'a', 'Alpha', 'sf-a', ''],
			[
				'Reused',
				'Charlie',
				'c',
				'Charlie',
				'sf-c',
				'Existing saved filter updated',
			],
		]);
	});

	it('adds environment and negation columns and dry-run labels', () => {
		const workbook = new ExcelJS.Workbook();
		const sheet = addSavedFiltersSheet(
			workbook,
			[
				{
					status: 'created',
					sourceId: 'seg',
					sourceName: 'Segment',
					environment: 'prod',
					negated: true,
					datadogName: 'NOT Segment (prod)',
				},
				{
					status: 'reused',
					sourceId: 'seg',
					sourceName: 'Segment',
					environment: 'prod',
					negated: false,
					datadogName: 'Segment (prod)',
					datadogId: 'sf-1',
				},
			],
			{
				sourceLabel: 'LD Segment',
				title: 'Saved Filters',
				perEnvironment: true,
				dryRun: true,
			},
		);

		expect(sheetRows(sheet)).toContainEqual([
			'Status',
			'LD Segment Name',
			'LD Segment ID',
			'Environment',
			'Negated',
			'Datadog Saved Filter Name',
			'Datadog Saved Filter ID',
			'Details',
		]);
		expect(rowsAfterHeader(sheet)).toEqual([
			[
				'Would create',
				'Segment',
				'seg',
				'prod',
				'Yes',
				'NOT Segment (prod)',
				'',
				'',
			],
			[
				'Would reuse',
				'Segment',
				'seg',
				'prod',
				'No',
				'Segment (prod)',
				'sf-1',
				'',
			],
		]);
	});

	it.each([
		[[], 'No saved filters were referenced by this migration.'],
		[undefined, 'Saved filter results were not recorded for this migration.'],
	])('explains when there are no rows (%p)', (input, message) => {
		const workbook = new ExcelJS.Workbook();
		const sheet = addSavedFiltersSheet(workbook, input, {
			sourceLabel: 'Eppo Audience',
			title: 'Saved Filters',
		});
		expect(rowsAfterHeader(sheet)).toEqual([[message]]);
	});
});

describe('formatSavedFilterCounts', () => {
	it('summarizes counts by status', () => {
		expect(formatSavedFilterCounts(results)).toBe(
			'4 saved filters exported (1 created, 1 reused, 1 skipped, 1 failed)',
		);
		expect(formatSavedFilterCounts(results, true)).toBe(
			'4 saved filters exported (1 would create, 1 would reuse, 1 skipped, 1 failed)',
		);
		expect(formatSavedFilterCounts([])).toBeUndefined();
		expect(formatSavedFilterCounts(undefined)).toBeUndefined();
	});
});

describe('migration exports include a Saved Filters sheet', () => {
	let exported: ExcelJS.Workbook | undefined;

	beforeEach(() => {
		exported = undefined;
		jest.spyOn(console, 'log').mockImplementation(() => {});
		jest
			.spyOn(ExcelJS.Workbook.prototype, 'xlsx', 'get')
			.mockImplementation(function (this: ExcelJS.Workbook) {
				exported = this;
				return {
					writeFile: jest
						.fn<ExcelJS.Xlsx['writeFile']>()
						.mockResolvedValue(undefined),
				} as unknown as ExcelJS.Xlsx;
			});
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	const base = {
		migratedAt: '2025-01-01T00:00:00.000Z',
		success: true,
		summary: {
			created: 0,
			synced: 0,
			skipped: 0,
			errored: 0,
			enabled: 0,
			disabled: 0,
		},
		failures: [],
		enableFailures: [],
		disableFailures: [],
		disableApprovalRequests: [],
		flags: [],
		environmentMapping: [],
		savedFilters: results,
	};

	function savedFilterSheet(): ExcelJS.Worksheet {
		const sheet = exported?.getWorksheet(SAVED_FILTERS_SHEET_NAME);
		if (!sheet) throw new Error('Missing Saved Filters sheet');
		return sheet;
	}

	it('Eppo', async () => {
		await exportMigrationToXlsx({ ...base, provider: 'eppo' } as MigrationFile);
		expect(exported?.worksheets.map((sheet) => sheet.name)).toEqual([
			'Migration Results',
			SAVED_FILTERS_SHEET_NAME,
		]);
		expect(rowsAfterHeader(savedFilterSheet())).toHaveLength(results.length);
		expect(sheetRows(savedFilterSheet())).toContainEqual(
			expect.arrayContaining(['Eppo Audience Name']),
		);
	});

	it('LaunchDarkly', async () => {
		await exportLDMigrationToXlsx({
			...base,
			provider: 'launchdarkly',
			projectKey: 'proj',
			projectName: 'Project',
		} as LDMigrationFile);
		expect(exported?.worksheets.map((sheet) => sheet.name)).toEqual([
			'Migration Results',
			SAVED_FILTERS_SHEET_NAME,
		]);
		expect(sheetRows(savedFilterSheet())).toContainEqual(
			expect.arrayContaining(['LD Segment Name', 'Environment', 'Negated']),
		);
		expect(rowsAfterHeader(savedFilterSheet())).toHaveLength(results.length);
	});

	it('LaunchDarkly dry run', async () => {
		await exportLDMigrationToXlsx(
			{
				...base,
				provider: 'launchdarkly',
				projectKey: 'proj',
				projectName: 'Project',
			} as LDMigrationFile,
			true,
		);
		expect(rowsAfterHeader(savedFilterSheet()).map((row) => row[0])).toEqual([
			'Failed',
			'Skipped',
			'Would create',
			'Would reuse',
		]);
	});

	it('Datadog', async () => {
		await exportDatadogMigrationToXlsx({
			...base,
			provider: 'datadog',
			sourceSite: 'source.example',
			targetSite: 'target.example',
		} as DatadogMigrationFile);
		expect(exported?.worksheets.map((sheet) => sheet.name)).toEqual([
			'Migration',
			SAVED_FILTERS_SHEET_NAME,
		]);
		expect(sheetRows(savedFilterSheet())).toContainEqual(
			expect.arrayContaining(['Source Saved Filter Name']),
		);
		expect(rowsAfterHeader(savedFilterSheet())).toHaveLength(results.length);
	});
});
