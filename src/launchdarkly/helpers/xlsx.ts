import path from 'node:path';
import chalk from 'chalk';
import ExcelJS from 'exceljs';
import {
	addSavedFiltersSheet,
	formatSavedFilterCounts,
} from '../../helpers/saved-filter-report.js';
import {
	ARGB,
	addEnvironmentMappingSection,
	addHeaderRow,
	addSheetHeader,
	colorRow,
} from '../../helpers/xlsx-helpers.js';
import type { LDFlag, LDMigrationFile } from '../types.js';

// ─── LaunchDarkly Migration Export ───────────────────────────────────────────

type LDMigrationRowStatus = 'Created' | 'Synced' | 'Failed' | 'Skipped';

interface LDMigrationSheetRow {
	flag: LDFlag;
	status: LDMigrationRowStatus;
	errorOrWarn: string;
	datadogKey: string;
}

const JSON_ARRAY_WARN =
	'Warning: One or more JSON variants had a top-level array and were wrapped as { "value": [...] }';

/** Collect warnings for flags that were migrated, keyed by source flag key. */
function buildWarningsByKey(migration: LDMigrationFile): Map<string, string[]> {
	const warnings = new Map<string, string[]>();
	const add = (key: string, warning: string) =>
		warnings.set(key, [...(warnings.get(key) ?? []), `Warning: ${warning}`]);
	for (const key of migration.jsonArrayWrappedKeys ?? [])
		warnings.set(key, [...(warnings.get(key) ?? []), JSON_ARRAY_WARN]);
	for (const f of migration.flagWarnings ?? []) add(f.key, f.warning);
	for (const f of migration.enableApprovalRequests ?? [])
		add(f.key, `Enable in ${f.env} is awaiting approval`);
	for (const f of migration.enableFailures ?? [])
		add(f.key, `Could not enable in ${f.env}: ${f.error}`);
	for (const f of migration.disableFailures ?? [])
		add(f.key, `Could not disable in ${f.env}: ${f.error}`);
	for (const f of migration.disableApprovalRequests ?? [])
		add(f.key, `Disable in ${f.env} is awaiting approval`);
	return warnings;
}

export function buildLDMigrationRows(
	migration: LDMigrationFile,
): LDMigrationSheetRow[] {
	const failedKeys = new Set(migration.failures.map((f) => f.key));
	const skippedKeys = new Set((migration.skippedFlags ?? []).map((f) => f.key));
	const syncedKeys = new Set(migration.syncedFlagKeys ?? []);
	const warningsByKey = buildWarningsByKey(migration);
	const errorByKey = new Map(migration.failures.map((f) => [f.key, f.error]));
	const skipReasonByKey = new Map(
		(migration.skippedFlags ?? []).map((f) => [f.key, f.reason]),
	);
	const datadogKeyBySource = new Map(
		(migration.flagKeyMapping ?? []).map((m) => [m.sourceKey, m.datadogKey]),
	);

	const rows: LDMigrationSheetRow[] = [];

	for (const flag of migration.flags) {
		const datadogKey = datadogKeyBySource.get(flag.key) ?? flag.key;
		if (failedKeys.has(flag.key)) {
			rows.push({
				flag,
				status: 'Failed',
				errorOrWarn: errorByKey.get(flag.key) ?? '',
				datadogKey,
			});
		} else if (skippedKeys.has(flag.key)) {
			rows.push({
				flag,
				status: 'Skipped',
				errorOrWarn: skipReasonByKey.get(flag.key) ?? '',
				datadogKey,
			});
		} else {
			rows.push({
				flag,
				status: syncedKeys.has(flag.key) ? 'Synced' : 'Created',
				errorOrWarn: (warningsByKey.get(flag.key) ?? []).join('\n'),
				datadogKey,
			});
		}
	}

	return rows.sort(
		(a, b) =>
			(
				a.flag._maintainerTeam?.name ??
				a.flag._maintainer?.email ??
				''
			).localeCompare(
				b.flag._maintainerTeam?.name ?? b.flag._maintainer?.email ?? '',
			) || a.flag.name.localeCompare(b.flag.name),
	);
}

const LD_MIGRATION_STATUS_ARGB: Record<LDMigrationRowStatus, string> = {
	Created: ARGB.created,
	Synced: ARGB.created,
	Failed: ARGB.failed,
	Skipped: ARGB.skipped,
};

function formatLDMaintainer(flag: LDFlag): string {
	if (flag._maintainerTeam) return flag._maintainerTeam.name;
	if (flag._maintainer) {
		const { firstName, lastName, email } = flag._maintainer;
		if (firstName || lastName)
			return [firstName, lastName].filter(Boolean).join(' ');
		return email;
	}
	return '';
}

function formatLDVariations(flag: LDFlag): string {
	return flag.variations.map((v) => v.name ?? String(v.value)).join(', ');
}

function mapLDFlagKind(flag: LDFlag): string {
	if (flag.kind === 'boolean') return 'boolean';
	const val = flag.variations[0]?.value;
	if (typeof val === 'number') return 'number';
	if (typeof val === 'string') return 'string';
	if (typeof val === 'object' && val !== null) return 'json';
	return flag.kind;
}

export async function exportLDMigrationToXlsx(
	migration: LDMigrationFile,
	dryRun = false,
): Promise<void> {
	const workbook = new ExcelJS.Workbook();
	const ws = workbook.addWorksheet('Migration Results');

	const headers = [
		'Flag Name',
		'Flag Key',
		'Flag Kind',
		'Variations',
		'Maintainer',
		'Tags',
		'Temporary',
		'Migration Status',
		'Error / Warning',
		'Action Required',
	];

	ws.columns = [
		{ width: 30 }, // Flag Name
		{ width: 30 }, // Flag Key
		{ width: 12 }, // Flag Kind
		{ width: 24 }, // Variations
		{ width: 24 }, // Maintainer
		{ width: 20 }, // Tags
		{ width: 10 }, // Temporary
		{ width: 18 }, // Migration Status
		{ width: 60 }, // Error / Warning
		{ width: 50 }, // Action Required
	];

	const migratedAt = new Date(migration.migratedAt);
	const dateLabel = migratedAt.toLocaleDateString('en-US', {
		year: 'numeric',
		month: 'short',
		day: 'numeric',
	});

	const projectLabel = `${migration.projectName} (${migration.projectKey})`;
	addSheetHeader(
		ws,
		headers.length,
		dryRun
			? 'Dry Run Migration Report — LaunchDarkly → Datadog'
			: 'Flag Migration Report — LaunchDarkly → Datadog',
		dryRun
			? `Dry run on ${dateLabel} for project ${projectLabel}. No changes were written to Datadog. 'Would create' and 'Would sync' describe planned changes.`
			: `Migration completed on ${dateLabel} for project ${projectLabel}. Flags with status 'Created' require a code change: update your flag evaluation calls to reference the Datadog flag key shown in the 'Action Required' column. Flags with status 'Skipped' were not migrated (unsupported operator, rollout bucketing, or archived). Flags with status 'Failed' were not migrated and need action first; see 'Error / Warning'.`,
	);
	addEnvironmentMappingSection(
		ws,
		headers.length,
		'LD',
		(migration.environmentMapping ?? []).map((m) => ({
			sourceLabel: m.sourceEnvName,
			datadogLabel: m.datadogEnvName,
		})),
	);
	addHeaderRow(ws, headers);

	const rows = buildLDMigrationRows(migration);

	for (const { flag, status, errorOrWarn, datadogKey } of rows) {
		const actionRequired =
			status === 'Created'
				? `${dryRun ? 'After migration: ' : ''}Update your code to reference Datadog flag key: ${datadogKey}`
				: '';

		const dataRow = ws.addRow([
			flag.name,
			flag.key,
			mapLDFlagKind(flag),
			formatLDVariations(flag),
			formatLDMaintainer(flag),
			flag.tags.join(', '),
			flag.temporary ? 'Yes' : 'No',
			dryRun && status === 'Created'
				? 'Would create'
				: dryRun && status === 'Synced'
					? 'Would sync'
					: status,
			errorOrWarn,
			actionRequired,
		]);
		const rowColor = errorOrWarn.startsWith('Warning:')
			? ARGB.skipped
			: LD_MIGRATION_STATUS_ARGB[status];
		colorRow(dataRow, rowColor);
	}

	addSavedFiltersSheet(workbook, migration.savedFilters, {
		sourceLabel: 'LD Segment',
		title: dryRun
			? 'Dry Run Saved Filter Report — LaunchDarkly Segments → Datadog'
			: 'Saved Filter Migration Report — LaunchDarkly Segments → Datadog',
		perEnvironment: true,
		dryRun,
	});

	const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
	const filename = `migration-${dryRun ? 'dry-run-' : ''}export-${timestamp}.xlsx`;
	const filepath = path.join(process.cwd(), filename);
	await workbook.xlsx.writeFile(filepath);

	const counts = {
		created: rows.filter((r) => r.status === 'Created').length,
		synced: rows.filter((r) => r.status === 'Synced').length,
		failed: rows.filter((r) => r.status === 'Failed').length,
		skipped: rows.filter((r) => r.status === 'Skipped').length,
	};

	console.log();
	console.log(chalk.green('  Spreadsheet saved!'));
	console.log(`  ${chalk.cyan(filepath)}`);
	console.log(
		chalk.gray(
			`  ${rows.length} flag${rows.length === 1 ? '' : 's'} exported (${counts.created} ${dryRun ? 'would create' : 'created'}, ${counts.synced} ${dryRun ? 'would sync' : 'synced'}, ${counts.failed} failed, ${counts.skipped} skipped)`,
		),
	);
	const savedFilterCounts = formatSavedFilterCounts(
		migration.savedFilters,
		dryRun,
	);
	if (savedFilterCounts) console.log(chalk.gray(`  ${savedFilterCounts}`));
	console.log();
}
