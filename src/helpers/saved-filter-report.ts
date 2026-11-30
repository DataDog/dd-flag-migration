import type ExcelJS from 'exceljs';
import {
	ARGB,
	addHeaderRow,
	addSheetHeader,
	colorRow,
	safeCell,
} from './xlsx-helpers.js';

// ─── Per-saved-filter results ────────────────────────────────────────────────

/**
 * Outcome of migrating one source construct (Eppo audience, LaunchDarkly
 * segment per environment and negation, or source Datadog saved filter) as a
 * Datadog saved filter.
 *
 * - `created`: a new saved filter was added.
 * - `reused`: an existing saved filter was matched (and re-synced) or adopted.
 * - `skipped`: no saved filter was written, by design (unsupported, conflict…).
 * - `failed`: a Datadog request or source read failed.
 */
export type SavedFilterResultStatus =
	| 'created'
	| 'reused'
	| 'skipped'
	| 'failed';

export interface SavedFilterResult {
	status: SavedFilterResultStatus;
	/** Eppo audience ID, LaunchDarkly segment key, or source saved filter UUID. */
	sourceId: string;
	sourceName: string;
	/** LaunchDarkly environment key (LaunchDarkly segments are per environment). */
	environment?: string;
	/** LaunchDarkly negated (`NOT`) saved filter. */
	negated?: boolean;
	/** Datadog saved filter name, when one was (or would be) written. */
	datadogName?: string;
	/** Datadog saved filter UUID. Omitted for planned dry-run creates. */
	datadogId?: string;
	/** Skip reason, error, or a note about the write. */
	details?: string;
}

export function countSavedFilterResults(
	results: readonly SavedFilterResult[],
): Record<SavedFilterResultStatus, number> {
	const counts = { created: 0, reused: 0, skipped: 0, failed: 0 };
	for (const result of results) counts[result.status]++;
	return counts;
}

// ─── Spreadsheet ──────────────────────────────────────────────────────────────

export const SAVED_FILTERS_SHEET_NAME = 'Saved Filters';

const STATUS_LABEL: Record<SavedFilterResultStatus, string> = {
	created: 'Created',
	reused: 'Reused',
	skipped: 'Skipped',
	failed: 'Failed',
};

const DRY_RUN_STATUS_LABEL: Record<SavedFilterResultStatus, string> = {
	created: 'Would create',
	reused: 'Would reuse',
	skipped: 'Skipped',
	failed: 'Failed',
};

/** Rows needing attention first. */
const STATUS_ORDER: Record<SavedFilterResultStatus, number> = {
	failed: 0,
	skipped: 1,
	created: 2,
	reused: 3,
};

const STATUS_ARGB: Record<SavedFilterResultStatus, string> = {
	created: ARGB.created,
	reused: ARGB.created,
	skipped: ARGB.skipped,
	failed: ARGB.failed,
};

export interface SavedFiltersSheetOptions {
	/** Source construct label, e.g. "Eppo Audience" or "LD Segment". */
	sourceLabel: string;
	/** Report title, e.g. "Saved Filter Migration Report — Eppo → Datadog". */
	title: string;
	/** Adds Environment and Negated columns (LaunchDarkly). */
	perEnvironment?: boolean;
	dryRun?: boolean;
}

export function savedFilterStatusLabel(
	status: SavedFilterResultStatus,
	dryRun = false,
): string {
	return (dryRun ? DRY_RUN_STATUS_LABEL : STATUS_LABEL)[status];
}

/**
 * Add a "Saved Filters" worksheet listing each saved filter outcome. The sheet
 * is always added so every migration report has the same tabs; `undefined`
 * results (Phase 1 did not run or older records) and empty results get a note.
 */
export function addSavedFiltersSheet(
	workbook: ExcelJS.Workbook,
	results: readonly SavedFilterResult[] | undefined,
	options: SavedFiltersSheetOptions,
): ExcelJS.Worksheet {
	const {
		sourceLabel,
		title,
		perEnvironment = false,
		dryRun = false,
	} = options;
	const ws = workbook.addWorksheet(SAVED_FILTERS_SHEET_NAME);

	const headers = [
		'Status',
		`${sourceLabel} Name`,
		`${sourceLabel} ID`,
		...(perEnvironment ? ['Environment', 'Negated'] : []),
		'Datadog Saved Filter Name',
		'Datadog Saved Filter ID',
		'Details',
	];
	ws.columns = [
		{ width: 14 },
		{ width: 36 },
		{ width: 36 },
		...(perEnvironment ? [{ width: 18 }, { width: 10 }] : []),
		{ width: 40 },
		{ width: 38 },
		{ width: 70 },
	];

	const statusText = dryRun
		? "Dry run — no saved filters were written. 'Would create' and 'Would reuse' describe planned changes."
		: "'Created' saved filters were added to Datadog. 'Reused' saved filters already existed and were matched to this source (and updated to its current definition). 'Skipped' saved filters were not written; see Details. 'Failed' saved filters hit an error.";
	addSheetHeader(ws, headers.length, title, statusText);
	addHeaderRow(ws, headers);

	const rows = [...(results ?? [])].sort(
		(a, b) =>
			STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
			a.sourceName.localeCompare(b.sourceName) ||
			(a.environment ?? '').localeCompare(b.environment ?? '') ||
			Number(a.negated ?? false) - Number(b.negated ?? false),
	);

	if (rows.length === 0) {
		ws.addRow([
			results === undefined
				? 'Saved filter results were not recorded for this migration.'
				: 'No saved filters were referenced by this migration.',
		]);
		return ws;
	}

	for (const result of rows) {
		const values = [
			savedFilterStatusLabel(result.status, dryRun),
			result.sourceName,
			result.sourceId,
			...(perEnvironment
				? [result.environment ?? '', result.negated ? 'Yes' : 'No']
				: []),
			result.datadogName ?? '',
			result.datadogId ?? '',
			result.details ?? '',
		];
		const row = ws.addRow(values.map(safeCell));
		colorRow(row, STATUS_ARGB[result.status]);
	}
	return ws;
}

export function formatSavedFilterCounts(
	results: readonly SavedFilterResult[] | undefined,
	dryRun = false,
): string | undefined {
	if (!results || results.length === 0) return undefined;
	const counts = countSavedFilterResults(results);
	return `${results.length} saved filter${results.length === 1 ? '' : 's'} exported (${counts.created} ${dryRun ? 'would create' : 'created'}, ${counts.reused} ${dryRun ? 'would reuse' : 'reused'}, ${counts.skipped} skipped, ${counts.failed} failed)`;
}
