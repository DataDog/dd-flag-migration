import type { MigrationMetadata } from './datadog/types.js';

// ─── Evaluation Types ────────────────────────────────────────────────────────

export type SubjectAttributes = Record<
	string,
	string | number | boolean | null
>;

export interface TestCase {
	label: string;
	attributes: SubjectAttributes;
	subjectIdOverride?: string;
	contextAttributes?: Record<string, SubjectAttributes>;
	ldUserAttributes?: SubjectAttributes;
}

export type DDFlagValue = {
	variationValue: unknown;
	variationType: string;
	/** The allocation that served the assignment. */
	allocationKey?: string;
};

export type DDStatus = 'assigned' | 'not-assigned' | 'not-in-dd';

export interface EvaluationResult {
	providerResult: string;
	ddResult: string;
	ddStatus: DDStatus;
	error?: string;
}

// ─── Evaluation Export Types ─────────────────────────────────────────────────

export interface EvaluationExportRow {
	flagKey: string;
	flagName: string;
	team: string;
	testCaseLabel: string;
	providerResult: string;
	ddResult: string;
	match: boolean;
	ddStatus: 'assigned' | 'not-assigned' | 'not-in-dd';
	migrationStatus:
		| 'created'
		| 'partial'
		| 'failed'
		| 'skipped'
		| 'unknown'
		| 'not-in-migration-file';
	ddEnabled: boolean | null;
	error?: string;
	// new fields for advanced evaluation
	inMigrationFile: boolean;
	providerStatus: 'found' | 'not-found' | 'error' | 'not-evaluated';
	ddMigrationMetadata?: MigrationMetadata;
	/** The difference comes from a percentage rollout; see classifyRow. */
	percentageRollout?: boolean;
}
