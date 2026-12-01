import {
	type DatadogAllocationForFlagCreation,
	type DatadogCreateFlagRequest,
	type DatadogEnvironment,
	type DatadogTargetingRule,
	type EnvironmentMappingInput,
	mappedDatadogEnvironments,
} from '../../datadog/types.js';
import type {
	LDClause,
	LDCustomRole,
	LDFlag,
	LDPolicyStatement,
	LDRollout,
	LDTeamWithRoles,
} from '../types.js';
import { NEGATION_TABLE } from './negation.js';

// ─── Flag Type Mapping ───────────────────────────────────────────────────────

/** Infer Datadog value_type from LD flag kind + variation values */
export function mapFlagType(
	flag: LDFlag,
): DatadogCreateFlagRequest['value_type'] {
	if (flag.kind === 'boolean') return 'BOOLEAN';

	// Multivariate: infer from variation values
	const values = flag.variations.map((v) => v.value);

	if (values.every((v) => typeof v === 'number')) return 'NUMERIC';
	if (values.some((v) => typeof v === 'object' && v !== null)) return 'JSON';
	return 'STRING';
}

// ─── Context-Key Attribute Mapping ───────────────────────────────────────────

/**
 * Datadog's UFC evaluator only treats `"id"` as an alias for the subject's
 * targeting_key. LD's `key` attribute on the user context plays the same role,
 * so any condition referencing the context key must be emitted as `"id"` for
 * user-kind contexts (and as `${ck}.key` for non-user kinds, which DD looks up
 * from the attribute bag as-is).
 */
export function targetKeyAttribute(contextKind: string | undefined): string {
	const ck = contextKind ?? 'user';
	return ck === 'user' ? 'id' : `${ck}.key`;
}

/**
 * Context-aware clauses can reference the identity as either `key` or `/key`.
 * Without contextKind, LD uses legacy literal attribute names, so `/key` is
 * a custom attribute rather than an identity reference.
 */
export function isLaunchDarklyKeyAttribute(
	attribute: string,
	contextKind: string | undefined,
): boolean {
	return attribute === 'key' || (attribute === '/key' && contextKind != null);
}

/**
 * Map an LD clause attribute to Datadog's flat attribute namespace.
 * Pass the original contextKind so legacy `/key` attributes remain literal.
 * Other slash-delimited references are normalized only for `ld_` context kinds;
 * non-leading slashes are part of a literal LD attribute name.
 */
export function normalizeLaunchDarklyAttribute(
	attribute: string,
	contextKind: string | undefined,
): string {
	if (isLaunchDarklyKeyAttribute(attribute, contextKind)) {
		return targetKeyAttribute(contextKind);
	}
	const ck = contextKind ?? 'user';
	const normalizedAttribute =
		ck.startsWith('ld_') && attribute.startsWith('/')
			? attribute.replaceAll('/', '')
			: attribute;
	return ck === 'user' ? normalizedAttribute : `${ck}.${normalizedAttribute}`;
}

// ─── Operator Mapping ────────────────────────────────────────────────────────

type OperatorResult =
	| { operator: string; values: string[]; skip?: undefined }
	| { skip: string; operator?: undefined; values?: undefined };

const UNSUPPORTED_OPS = new Set(['before', 'after']);
const LD_SEMVER_OPS = new Set([
	'semVerEqual',
	'semVerLessThan',
	'semVerGreaterThan',
	'semVerLessThanOrEqual',
	'semVerGreaterThanOrEqual',
]);

function normalizeSemverValue(value: string): string {
	const incompleteSemver = /^(\d+)(?:\.(\d+))?$/.exec(value);
	if (!incompleteSemver) return value;

	return `${incompleteSemver[1]}.${incompleteSemver[2] ?? '0'}.0`;
}

/** Map a single LD operator + negate + values → DD operator + transformed values */
export function mapOperator(
	op: string,
	negate: boolean,
	values: unknown[],
): OperatorResult {
	if (UNSUPPORTED_OPS.has(op)) {
		const reasons: Record<string, string> = {
			before: 'Date-based targeting (before/after) is not supported in Datadog',
			after: 'Date-based targeting (before/after) is not supported in Datadog',
		};
		return { skip: reasons[op] ?? `Unsupported operator: ${op}` };
	}

	const strValues = values.map((v) => String(v));
	const mappedValues = LD_SEMVER_OPS.has(op)
		? strValues.map(normalizeSemverValue)
		: strValues;

	// Direct mapping operators
	const directMap: Record<string, string> = {
		in: 'ONE_OF',
		lessThan: 'LT',
		lessThanOrEqual: 'LTE',
		greaterThan: 'GT',
		greaterThanOrEqual: 'GTE',
		semVerEqual: 'SEMVER_EQ',
		semVerLessThan: 'SEMVER_LT',
		semVerGreaterThan: 'SEMVER_GT',
		semVerLessThanOrEqual: 'SEMVER_LTE',
		semVerGreaterThanOrEqual: 'SEMVER_GTE',
	};

	if (op === 'in') {
		return {
			operator: negate ? 'NOT_ONE_OF' : 'ONE_OF',
			values: strValues,
		};
	}

	if (op === 'contains') {
		const regexValues = strValues.map((v) => `.*${escapeRegex(v)}.*`);
		return {
			operator: negate ? 'NOT_MATCHES' : 'MATCHES',
			values: [combineRegex(regexValues)],
		};
	}

	if (op === 'startsWith') {
		const regexValues = strValues.map((v) => `^${escapeRegex(v)}.*`);
		return {
			operator: negate ? 'NOT_MATCHES' : 'MATCHES',
			values: [combineRegex(regexValues)],
		};
	}

	if (op === 'endsWith') {
		const regexValues = strValues.map((v) => `.*${escapeRegex(v)}$`);
		return {
			operator: negate ? 'NOT_MATCHES' : 'MATCHES',
			values: [combineRegex(regexValues)],
		};
	}

	if (op === 'matches') {
		return {
			operator: negate ? 'NOT_MATCHES' : 'MATCHES',
			values: [combineRegex(strValues)],
		};
	}

	if (directMap[op]) {
		if (negate) {
			const mapped = directMap[op];
			const negated = NEGATION_TABLE[mapped];
			if (!negated) {
				return {
					skip: `Negated "${op}" cannot be mapped to a Datadog operator`,
				};
			}
			return { operator: negated, values: mappedValues };
		}
		return { operator: directMap[op], values: mappedValues };
	}

	// Unknown operator — pass through uppercased
	return { operator: op.toUpperCase(), values: strValues };
}

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Combine multiple regex patterns into one using alternation. Returns the pattern unchanged if there is only one. */
function combineRegex(patterns: string[]): string {
	if (patterns.length === 1) return patterns[0];
	return patterns.map((p) => `(${p})`).join('|');
}

// ─── Segment Match Resolution ────────────────────────────────────────────────

export type SegmentMatchResolution =
	| { combine: 'AND'; savedFilterIds: string[] }
	| { combine: 'OR'; savedFilterIds: string[] }
	| { match: boolean }
	| { skip: string; unmigratedSavedFilter?: true };

/**
 * Resolve a segmentMatch clause to saved filter IDs.
 * negate:false → OR semantics → combine:"OR" (one targeting rule per id)
 * negate:true  → AND semantics → combine:"AND" (all ids in one targeting rule)
 * Constant segment results are folded so empty segments do not require
 * synthetic saved filters.
 *
 * A segment without a saved filter returns `skip`, which blocks the whole flag:
 * dropping the clause would widen (`in`) or invert (`not in`) the rule.
 * `unmigratedReasons` ("segKey:envKey:negated" → reason) explains why.
 */
export function resolveSegmentMatch(
	clause: LDClause,
	envKey: string,
	savedFilterLookup: Map<string, string>,
	segmentConstantLookup: Map<string, boolean> = new Map(),
	unmigratedReasons: ReadonlyMap<string, string> = new Map(),
): SegmentMatchResolution {
	if ((clause.values as unknown[]).length === 0) {
		return { skip: 'segment not migrated' };
	}

	const savedFilterIds: string[] = [];
	for (const segKey of clause.values as string[]) {
		const mapKey = `${segKey}:${envKey}:${clause.negate}`;
		if (segmentConstantLookup.has(mapKey)) continue;
		const id = savedFilterLookup.get(mapKey);
		if (id) {
			savedFilterIds.push(id);
			continue;
		}
		const reason = unmigratedReasons.get(mapKey);
		const segment = `${clause.negate ? 'not in ' : ''}segment "${segKey}"`;
		return {
			skip: reason
				? `Rule uses ${segment}, which could not be migrated as a saved filter: ${reason}`
				: `Rule uses ${segment}, which could not be migrated as a saved filter`,
			unmigratedSavedFilter: true,
		};
	}

	if (clause.negate) {
		if (savedFilterIds.length === 0) return { match: true };
		return { combine: 'AND', savedFilterIds };
	}

	if (savedFilterIds.length === 0) return { match: false };

	return { combine: 'OR', savedFilterIds };
}

// ─── Skip Detection ──────────────────────────────────────────────────────────

export interface SkipResult {
	skip: boolean;
	reason?: string;
	/** Warnings for a flag that is migrated anyway, in the order found. */
	warnings?: string[];
	hasProgressiveRollout?: boolean;
}

/** True when a rollout serves more than one variation. */
export function isPercentageRollout(rollout: LDRollout | undefined): boolean {
	return (rollout?.variations.filter((v) => v.weight > 0).length ?? 0) >= 2;
}

/**
 * Datadog buckets subjects differently from LaunchDarkly, so a migrated
 * percentage rollout reassigns some subjects once, when the application
 * switches to the Datadog SDK.
 */
export function percentageRolloutWarning(locations: string[]): string {
	return (
		`Percentage rollout in ${locations.join(', ')}: Datadog buckets subjects ` +
		'differently from LaunchDarkly, so some subjects will get a different ' +
		'variation when you switch to Datadog. To keep every subject on its ' +
		'variation, fully roll out the flag in LaunchDarkly and re-migrate it before ' +
		'switching'
	);
}

/**
 * Explain why a rollout's bucketing cannot be reproduced, if it cannot. Datadog
 * buckets every subject by its targeting key, which corresponds to the user
 * context key. A split bucketed by another attribute, or by the key of another
 * context kind, would assign subjects differently. Without a contextKind,
 * LaunchDarkly reads bucketBy as a literal attribute name, so `/key` is a
 * custom attribute. A rollout serving a single variation is unaffected.
 */
function unsupportedBucketBy(
	rollout: LDRollout | undefined,
	location: string,
): string | undefined {
	if (!rollout || !isPercentageRollout(rollout)) return undefined;
	const manualFix =
		'so subjects would get different variations. Change the rollout to bucket by the user key in LaunchDarkly, or migrate this flag manually';
	const contextKind = rollout.contextKind ?? 'user';
	if (contextKind !== 'user') {
		return `${location} splits traffic by the "${contextKind}" context, but Datadog buckets subjects by their targeting key, ${manualFix}`;
	}
	const { bucketBy } = rollout;
	if (!bucketBy || isLaunchDarklyKeyAttribute(bucketBy, rollout.contextKind)) {
		return undefined;
	}
	return `${location} splits traffic by "${bucketBy}", but Datadog buckets subjects by their targeting key, ${manualFix}`;
}

/** Check if a flag should be skipped, checking only the selected environments */
export function shouldSkipFlag(flag: LDFlag, envNames: string[]): SkipResult {
	let hasProgressiveRollout = false;
	let hasPrerequisites = false;
	const rolloutLocations: string[] = [];

	for (const envName of envNames) {
		const envConfig = flag.environments?.[envName];
		if (!envConfig) continue;

		// Progressive rollouts need an async release status check, which does
		// not replace the checks below.
		if (envConfig.fallthrough.progressiveRolloutConfig) {
			hasProgressiveRollout = true;
		}
		const fallthroughBucketBy = unsupportedBucketBy(
			envConfig.fallthrough.rollout,
			`The default rule in ${envName}`,
		);
		if (fallthroughBucketBy) return { skip: true, reason: fallthroughBucketBy };
		if (isPercentageRollout(envConfig.fallthrough.rollout)) {
			rolloutLocations.push(`the default rule in ${envName}`);
		}

		for (let ri = 0; ri < envConfig.rules.length; ri++) {
			const rule = envConfig.rules[ri];
			// Allocation building ignores disabled rules, so they cannot block.
			if (rule.disabled) continue;
			if (rule.progressiveRolloutConfig) {
				hasProgressiveRollout = true;
			}

			for (const clause of rule.clauses) {
				if (UNSUPPORTED_OPS.has(clause.op)) {
					const result = mapOperator(clause.op, clause.negate, clause.values);
					if ('skip' in result && result.skip) {
						return { skip: true, reason: result.skip };
					}
				}
			}

			const ruleLocation = `${rule.description ? `Rule "${rule.description}"` : `Rule ${ri + 1}`} in ${envName}`;
			const ruleBucketBy = unsupportedBucketBy(rule.rollout, ruleLocation);
			if (ruleBucketBy) return { skip: true, reason: ruleBucketBy };
			if (isPercentageRollout(rule.rollout)) {
				rolloutLocations.push(ruleLocation);
			}
		}

		// Prerequisites — migrate but warn
		if (envConfig.prerequisites.length > 0) hasPrerequisites = true;
	}

	const warnings: string[] = [];
	if (hasPrerequisites) {
		warnings.push('Flag has prerequisites which are not enforced in Datadog');
	}
	if (rolloutLocations.length > 0) {
		warnings.push(percentageRolloutWarning(rolloutLocations));
	}

	return {
		skip: false,
		...(warnings.length > 0 ? { warnings } : {}),
		...(hasProgressiveRollout ? { hasProgressiveRollout } : {}),
	};
}

// ─── Variant Building ────────────────────────────────────────────────────────

/** Preserve the migration naming behavior when a flag key is remapped. */
export function resolveDatadogFlagName(
	sourceName: string,
	sourceKey: string,
	datadogKey: string,
): string {
	return sourceName === sourceKey ? datadogKey : sourceName;
}

/** Convert LD variations → DD variant list */
export function buildVariants(
	flag: LDFlag,
): Array<{ key: string; name: string; value: string; sourceId: string }> {
	const baseVariants = flag.variations.map((v, i) => {
		// For unnamed non-JSON variations use the stringified value (e.g. "true",
		// "1") so the variant key/name is meaningful and stable. JSON variations
		// fall back to "variation-{i}" because their serialized value is too long.
		const isJsonValue = typeof v.value === 'object' && v.value !== null;
		const fallbackName = isJsonValue
			? `Variation ${i}`
			: String(v.value).toLowerCase();
		const name = v.name ?? fallbackName;
		const baseKey =
			flag.kind === 'boolean' && typeof v.value === 'boolean'
				? String(v.value)
				: slugify(name);
		const rawValue =
			typeof v.value === 'object' && v.value !== null
				? v.value
				: String(v.value);
		const value = Array.isArray(rawValue)
			? JSON.stringify({ value: rawValue })
			: typeof rawValue === 'object'
				? JSON.stringify(rawValue)
				: rawValue;
		// LDVariation._id is the stable identifier — survives renames.
		return { baseKey, name, value, sourceId: v._id };
	});

	const usedKeys = new Set<string>();
	return baseVariants.map((v) => {
		const key = uniqueVariantKey(v.baseKey, usedKeys);
		return { key, name: v.name, value: v.value, sourceId: v.sourceId };
	});
}

function slugify(s: string): string {
	return (
		s
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-|-$/g, '') || 'default'
	);
}

function uniqueVariantKey(preferredKey: string, usedKeys: Set<string>): string {
	let key = preferredKey;
	let suffix = 1;
	while (usedKeys.has(key)) {
		key = `${preferredKey}-${suffix}`;
		suffix++;
	}
	usedKeys.add(key);
	return key;
}

// ─── Targeting Rule Building ─────────────────────────────────────────────────

/**
 * A flag that cannot be migrated. `unmigratedSavedFilter` marks targeting that
 * depends on a segment without a saved filter; the migration reports it as a
 * failure, since the flag needs action before it can be migrated correctly.
 */
export interface FlagSkip {
	flagSkip: string;
	unmigratedSavedFilter?: true;
}

export type BuildTargetingRulesResult =
	| DatadogTargetingRule[]
	| null
	| FlagSkip;

const FAN_OUT_LIMIT = 100;

export interface BuildTargetingOptions {
	/**
	 * Treat clauses with operators `shouldSkipFlag` skips the flag for
	 * (`before`, `after`) as neutral instead of dropping their rule, so a flag
	 * skipped for them can still be checked for saved filter failures.
	 */
	ignoreUnsupportedOperators?: boolean;
}

/**
 * Convert LD clauses → DD targeting rules.
 * Returns null to skip this rule (unsupported non-segment operator — safety net).
 * Returns { flagSkip } to skip the entire flag (missing segment, fan-out cap).
 * Returns DatadogTargetingRule[] (may be multiple rules due to OR fan-out).
 */
export function buildTargetingRules(
	clauses: LDClause[],
	envKey = '',
	savedFilterLookup: Map<string, string> = new Map(),
	segmentConstantLookup: Map<string, boolean> = new Map(),
	unmigratedSegmentReasons: ReadonlyMap<string, string> = new Map(),
	options: BuildTargetingOptions = {},
): BuildTargetingRulesResult {
	if (clauses.length === 0) return [];

	const inlineConditions: DatadogTargetingRule['conditions'] = [];
	const andCombineIds: string[] = [];
	const orCombineGroups: string[][] = [];
	let deferredFlagSkip: FlagSkip | undefined;

	for (const clause of clauses) {
		if (clause.op === 'segmentMatch') {
			const res = resolveSegmentMatch(
				clause,
				envKey,
				savedFilterLookup,
				segmentConstantLookup,
				unmigratedSegmentReasons,
			);
			if ('skip' in res) {
				deferredFlagSkip ??= {
					flagSkip: res.skip,
					...(res.unmigratedSavedFilter ? { unmigratedSavedFilter: true } : {}),
				};
				continue;
			}
			if ('match' in res) {
				if (!res.match) return null;
				continue;
			}
			if (res.combine === 'AND') {
				andCombineIds.push(...res.savedFilterIds);
			} else {
				orCombineGroups.push(res.savedFilterIds);
			}
		} else {
			const result = mapOperator(clause.op, clause.negate, clause.values);
			if ('skip' in result) {
				if (
					options.ignoreUnsupportedOperators &&
					UNSUPPORTED_OPS.has(clause.op)
				) {
					continue;
				}
				return null; // unsupported non-segment op (safety net)
			}
			const attribute = normalizeLaunchDarklyAttribute(
				clause.attribute,
				clause.contextKind,
			);
			inlineConditions.push({
				operator: result.operator,
				attribute,
				value: result.values,
			});
		}
	}

	if (deferredFlagSkip !== undefined) return deferredFlagSkip;

	// Fan-out cap: product of all OR-combine group sizes
	const fanOutSize = orCombineGroups.reduce((prod, g) => prod * g.length, 1);
	if (fanOutSize > FAN_OUT_LIMIT) {
		return { flagSkip: 'segmentMatch fan-out exceeds 100 groups' };
	}

	// Cartesian product of OR-combine groups
	let fanOutCombinations: string[][] = [[]];
	for (const group of orCombineGroups) {
		const next: string[][] = [];
		for (const existing of fanOutCombinations) {
			for (const id of group) {
				next.push([...existing, id]);
			}
		}
		fanOutCombinations = next;
	}

	const targetingRules = fanOutCombinations.map((fanOutIds) => ({
		conditions: [
			...fanOutIds.map((id) => ({ saved_filter_id: id })),
			...andCombineIds.map((id) => ({ saved_filter_id: id })),
			...inlineConditions,
		],
	}));

	return targetingRules.length === 1 &&
		targetingRules[0].conditions.length === 0
		? []
		: targetingRules;
}

/** Build variant weights from a rollout or single variation index */
function buildVariantWeights(
	flag: LDFlag,
	variationIndex?: number,
	rollout?: LDRollout,
): Array<{ variant_key: string; value: number }> {
	const variants = buildVariants(flag);

	if (rollout) {
		// LD weights are out of 100,000 — normalize to 0-100
		return rollout.variations.map((rv) => ({
			variant_key: variants[rv.variation]?.key ?? `variation-${rv.variation}`,
			value: (rv.weight / 100000) * 100,
		}));
	}

	if (variationIndex !== undefined) {
		// 100% on the specified variation (single variant, no split)
		const target = variants[variationIndex];
		if (target) {
			return [{ variant_key: target.key, value: 100 }];
		}
	}

	// Fallback: equal weight
	const equalWeight = 100 / variants.length;
	return variants.map((v) => ({
		variant_key: v.key,
		value: equalWeight,
	}));
}

// ─── Allocation Building ─────────────────────────────────────────────────────

export type BuildAllocationsResult =
	| DatadogAllocationForFlagCreation[]
	| FlagSkip;

/**
 * Resolve an environment fallthrough that Datadog can represent as its default
 * variant. Split and progressive fallthroughs return undefined because a
 * Datadog default can reference only one variant.
 */
function getSingleVariantFallthroughKey(
	flag: LDFlag,
	environmentKey: string,
): string | undefined {
	const fallthrough = flag.environments?.[environmentKey]?.fallthrough;
	if (!fallthrough || fallthrough.progressiveRolloutConfig) return undefined;

	let variationIndex = fallthrough.variation;
	if (variationIndex === undefined && fallthrough.rollout) {
		const nonZeroVariations = fallthrough.rollout.variations.filter(
			(variation) => variation.weight > 0,
		);
		if (
			nonZeroVariations.length !== 1 ||
			nonZeroVariations[0].weight !== 100_000
		) {
			return undefined;
		}
		variationIndex = nonZeroVariations[0].variation;
	}

	return variationIndex === undefined
		? undefined
		: buildVariants(flag)[variationIndex]?.key;
}

/** Build the per-environment Datadog default variant map for a migration. */
export function buildDefaultVariantKeyPerEnv(
	flag: LDFlag,
	envMapping: EnvironmentMappingInput<string>,
): Map<string, string> {
	const result = new Map<string, string>();

	for (const [ldEnvKey, mappedEnvironments] of envMapping) {
		const variantKey = getSingleVariantFallthroughKey(flag, ldEnvKey);
		if (variantKey === undefined) continue;

		for (const ddEnv of mappedDatadogEnvironments(mappedEnvironments)) {
			result.set(ddEnv.id, variantKey);
		}
	}

	return result;
}

export function resolveDefaultVariantKey(
	sourceVariantKey: string | undefined,
	sourceKeyToDatadogKey: ReadonlyMap<string, string>,
): string | undefined {
	if (sourceVariantKey === undefined) return undefined;
	return sourceKeyToDatadogKey.get(sourceVariantKey) ?? sourceVariantKey;
}

export function buildAllocations(
	flag: LDFlag,
	envMapping: EnvironmentMappingInput<string>,
	savedFilterLookup: Map<string, string> = new Map(),
	segmentConstantLookup: Map<string, boolean> = new Map(),
	defaultVariantKeyPerEnv: ReadonlyMap<string, string> = new Map(),
	unmigratedSegmentReasons: ReadonlyMap<string, string> = new Map(),
	options: BuildTargetingOptions = {},
): BuildAllocationsResult {
	const allocations: DatadogAllocationForFlagCreation[] = [];

	for (const [ldEnvKey, mappedEnvironments] of envMapping) {
		const envConfig = flag.environments?.[ldEnvKey];
		if (!envConfig) continue;

		for (const ddEnv of mappedDatadogEnvironments(mappedEnvironments)) {
			const envSlug = ddEnv.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');

			// 1. Individual targets → allocations with ONE_OF targeting.
			// LD's `targets` are always user-kind; DD's evaluator recognises "id"
			// (not "key") as the targeting-key alias on the subject.
			for (let ti = 0; ti < envConfig.targets.length; ti++) {
				const target = envConfig.targets[ti];
				if (target.values.length === 0) continue;

				const variantWeights = buildVariantWeights(flag, target.variation);
				const targetAttribute = targetKeyAttribute(target.contextKind);
				const targetingRules: DatadogTargetingRule[] = [
					{
						conditions: [
							{
								operator: 'ONE_OF',
								attribute: targetAttribute,
								value: target.values,
							},
						],
					},
				];

				allocations.push({
					environment_id: ddEnv.id,
					name: `${flag.key} target ${ti + 1}`,
					key: `${flag.key}-${envSlug}-target-${ti}`,
					type: 'FEATURE_GATE',
					variant_weights: variantWeights,
					targeting_rules: targetingRules,
				});
			}

			// 1b. Non-user context targets (contextTargets)
			for (let ti = 0; ti < envConfig.contextTargets.length; ti++) {
				const target = envConfig.contextTargets[ti];
				if (target.values.length === 0) continue;

				const variantWeights = buildVariantWeights(flag, target.variation);
				const targetAttribute = targetKeyAttribute(target.contextKind);
				const targetingRules: DatadogTargetingRule[] = [
					{
						conditions: [
							{
								operator: 'ONE_OF',
								attribute: targetAttribute,
								value: target.values,
							},
						],
					},
				];

				allocations.push({
					environment_id: ddEnv.id,
					name: `${flag.key} ${target.contextKind} target ${ti + 1}`,
					key: `${flag.key}-${envSlug}-ctx-target-${ti}`,
					type: 'FEATURE_GATE',
					variant_weights: variantWeights,
					targeting_rules: targetingRules,
				});
			}

			// 2. Rules → one allocation per rule (targeting_rules may fan out)
			for (let ri = 0; ri < envConfig.rules.length; ri++) {
				const rule = envConfig.rules[ri];
				if (rule.disabled) continue;

				const targetingRulesResult = buildTargetingRules(
					rule.clauses,
					ldEnvKey,
					savedFilterLookup,
					segmentConstantLookup,
					unmigratedSegmentReasons,
					options,
				);

				if (
					targetingRulesResult !== null &&
					!Array.isArray(targetingRulesResult)
				) {
					return {
						...targetingRulesResult,
						flagSkip: `${targetingRulesResult.flagSkip} (env: ${ldEnvKey})`,
					};
				}
				if (targetingRulesResult === null) continue; // skip this rule

				const targetingRules = targetingRulesResult;
				const variantWeights = buildVariantWeights(
					flag,
					rule.variation,
					rule.rollout,
				);

				const ruleName = rule.description || `${flag.key} rule ${ri + 1}`;

				allocations.push({
					environment_id: ddEnv.id,
					name: ruleName,
					key: `${flag.key}-${envSlug}-rule-${ri}`,
					type: 'FEATURE_GATE',
					variant_weights: variantWeights,
					...(targetingRules.length > 0
						? { targeting_rules: targetingRules }
						: {}),
				});
			}

			// 3. Fallthrough → default allocation when it cannot be represented by
			// Datadog's single default variant.
			if (defaultVariantKeyPerEnv.has(ddEnv.id)) continue;

			const ft = envConfig.fallthrough;
			const fallthroughWeights = buildVariantWeights(
				flag,
				ft.variation,
				ft.rollout,
			);

			allocations.push({
				environment_id: ddEnv.id,
				name: `${flag.key} default`,
				key: `${flag.key}-${envSlug}-fallthrough`,
				type: 'FEATURE_GATE',
				variant_weights: fallthroughWeights,
			});
		}
	}

	return allocations;
}

/**
 * The saved filter failure `buildAllocations` reports for `envMapping`, if
 * any, with `before`/`after` clauses treated as neutral. A flag skipped for
 * unsupported targeting is checked with this so the saved filter failure takes
 * precedence. The builder's own order decides: when it stops first for another
 * reason (such as the fan-out cap), there is no saved filter failure and the
 * flag stays skipped. Rules that can never match are dropped, as usual.
 */
export function findUnmigratedSegmentBlocker(
	flag: LDFlag,
	envMapping: EnvironmentMappingInput<string>,
	savedFilterLookup: Map<string, string> = new Map(),
	segmentConstantLookup: Map<string, boolean> = new Map(),
	unmigratedSegmentReasons: ReadonlyMap<string, string> = new Map(),
): string | undefined {
	const built = buildAllocations(
		flag,
		envMapping,
		savedFilterLookup,
		segmentConstantLookup,
		new Map(),
		unmigratedSegmentReasons,
		{ ignoreUnsupportedOperators: true },
	);
	return !Array.isArray(built) && built.unmigratedSavedFilter
		? built.flagSkip
		: undefined;
}

/**
 * Remap allocation key prefixes from the original LD flag key to the resolved
 * Datadog flag key. This keeps allocation keys consistent with the flag key
 * when a prefix or custom key was applied during conflict resolution.
 *
 * Allocation keys are generated by `buildAllocations` using the original LD
 * `flag.key` (e.g. `my-flag-production-fallthrough`). When the flag is renamed
 * during migration (e.g. prefixed to `mobile-my-flag`), the allocation keys
 * must be updated to use the resolved Datadog key so that:
 *   1. Allocation keys match the flag key for traceability.
 *   2. Sync re-runs can match existing allocations by key (preserving UUIDs).
 *
 * Only the leading `sourceKey-` prefix is replaced; allocation keys that do
 * not start with `sourceKey-` are left unchanged.
 */
export function remapAllocationKeys(
	allocations: DatadogAllocationForFlagCreation[],
	sourceKey: string,
	datadogKey: string,
): DatadogAllocationForFlagCreation[] {
	if (datadogKey === sourceKey) return allocations;
	const prefix = `${sourceKey}-`;
	return allocations.map((a) =>
		a.key.startsWith(prefix)
			? { ...a, key: `${datadogKey}-${a.key.slice(prefix.length)}` }
			: a,
	);
}

/** Returns true if any variation value is a top-level JSON array (wrapped as { value: [...] } on migration). */
export function hasJsonArrayVariants(flag: LDFlag): boolean {
	return flag.variations.some((v) => Array.isArray(v.value));
}

// ─── Environment Enablement ──────────────────────────────────────────────────

/**
 * LaunchDarkly environments whose targeting a re-migration rewrites. An
 * existing Datadog flag gets targeting only for source environments that are
 * on; the others are only disabled, so their targeting must not block the
 * sync. A new flag is created with the targeting of every selected
 * environment, so callers check all of them instead.
 */
export function existingFlagTargetingEnvs(
	flag: LDFlag,
	envKeys: readonly string[],
): string[] {
	return envKeys.filter((envKey) => flag.environments?.[envKey]?.on);
}

/** {@link existingFlagTargetingEnvs}, applied to an environment mapping. */
export function existingFlagTargetingEnvMapping(
	flag: LDFlag,
	envMapping: EnvironmentMappingInput<string>,
): EnvironmentMappingInput<string> {
	return new Map(
		[...envMapping].filter(([envKey]) => flag.environments?.[envKey]?.on),
	);
}

/** Determine which DD environments should be enabled for a flag */
export function getEnvsToEnable(
	flag: LDFlag,
	envMapping: EnvironmentMappingInput<string>,
): DatadogEnvironment[] {
	const envsToEnable: DatadogEnvironment[] = [];

	for (const [ldEnvKey, mappedEnvironments] of envMapping) {
		const envConfig = flag.environments?.[ldEnvKey];
		if (envConfig?.on) {
			envsToEnable.push(...mappedDatadogEnvironments(mappedEnvironments));
		}
	}

	return envsToEnable;
}

/** Determine which DD environments should be disabled for a flag */
export function getEnvsToDisable(
	flag: LDFlag,
	envMapping: EnvironmentMappingInput<string>,
): DatadogEnvironment[] {
	const envsToDisable: DatadogEnvironment[] = [];

	for (const [ldEnvKey, mappedEnvironments] of envMapping) {
		const envConfig = flag.environments?.[ldEnvKey];
		if (!envConfig?.on) {
			envsToDisable.push(...mappedDatadogEnvironments(mappedEnvironments));
		}
	}

	return envsToDisable;
}

// ─── RBAC Team Discovery ─────────────────────────────────────────────────────

// Any update* action, plus the non-update flag write actions, maps to DD write access.
function isEditAction(action: string): boolean {
	return (
		action === '*' ||
		action.startsWith('update') ||
		action === 'createFlag' ||
		action === 'deleteFlag' ||
		action === 'copyFlagConfigTo' ||
		action === 'maintainFlag'
	);
}

/** Check if a resource pattern matches the given project key. */
function resourceMatchesProject(resource: string, projectKey: string): boolean {
	const match = resource.match(/^proj\/([^:;]+)/);
	if (!match) return false;
	const projPattern = match[1];
	return projPattern === '*' || projPattern === projectKey;
}

/**
 * Whether a policy statement covers any flag-edit action.
 * `actions` (allow-list) and `notActions` (block-list) are mutually exclusive in LD.
 */
function statementCoversEditAction(statement: LDPolicyStatement): boolean {
	if (statement.actions !== undefined) {
		return statement.actions.some(isEditAction);
	}
	if (statement.notActions !== undefined) {
		// notActions '*' excludes everything — no edit action is covered.
		if (statement.notActions.includes('*')) return false;
		const excluded = new Set(statement.notActions);
		// Use representative actions since isEditAction matches patterns, not a finite set.
		const REPRESENTATIVE_EDIT_ACTIONS = [
			'createFlag',
			'deleteFlag',
			'copyFlagConfigTo',
			'maintainFlag',
			'updateOn',
			'updateRules',
			'updateTargets',
			'updateFallthrough',
			'updateFlagVariations',
			'updateMaintainer',
			'updateTags',
			'updateScheduledChanges',
		];
		return REPRESENTATIVE_EDIT_ACTIONS.some((a) => !excluded.has(a));
	}
	return false;
}

/** Whether a statement's resource scope includes the given project. */
function statementMatchesProject(
	statement: LDPolicyStatement,
	projectKey: string,
): boolean {
	if (statement.resources !== undefined) {
		return statement.resources.some((r) =>
			resourceMatchesProject(r, projectKey),
		);
	}
	if (statement.notResources !== undefined) {
		return !statement.notResources.some((r) =>
			resourceMatchesProject(r, projectKey),
		);
	}
	return false;
}

/**
 * Find custom role keys that grant edit access to flags in the given project.
 * A role qualifies when it has an allow statement covering an edit action on
 * the project AND no deny statement that revokes that access (LD's "deny wins"
 * evaluation). Deny matching is conservative — any deny on an edit action for
 * the project excludes the role, even if the deny only covers a subset of the
 * allowed actions. This avoids false-positive editor grants at the cost of
 * occasionally missing roles with narrow denies combined with broader allows.
 */
export function findProjectEditorRoleKeys(
	roles: LDCustomRole[],
	projectKey: string,
): Set<string> {
	const editorKeys = new Set<string>();

	for (const role of roles) {
		let hasAllow = false;
		let hasDeny = false;

		for (const statement of role.policy) {
			if (!statementCoversEditAction(statement)) continue;
			if (!statementMatchesProject(statement, projectKey)) continue;

			if (statement.effect === 'allow') hasAllow = true;
			else if (statement.effect === 'deny') hasDeny = true;
		}

		if (hasAllow && !hasDeny) {
			editorKeys.add(role.key);
		}
	}

	return editorKeys;
}

/**
 * Find team keys that have at least one of the given editor role keys assigned.
 */
export function findTeamsWithEditAccess(
	teams: LDTeamWithRoles[],
	editorRoleKeys: Set<string>,
): Set<string> {
	const teamKeys = new Set<string>();
	for (const team of teams) {
		if (team.roles.some((r) => editorRoleKeys.has(r.key))) {
			teamKeys.add(team.key);
		}
	}
	return teamKeys;
}

/**
 * Resolve LaunchDarkly editor teams for Datadog.
 *
 * Only teams matched to a Datadog team are retained for `team:*` tags and
 * restriction policies. An unmatched LaunchDarkly handle is reported but must
 * not produce a tag that points to a nonexistent Datadog team.
 */
export function resolveEditorTeams(
	ldTeamKeys: Iterable<string>,
	teamKeyMapping: ReadonlyMap<string, string> | undefined,
	ddHandleToId: ReadonlyMap<string, string>,
	ddTeamsFetchFailed: boolean,
): {
	editorTeamIds: string[];
	editorTeamHandles: string[];
	unresolvedEditorTeams: string[];
} {
	const editorTeamIds = new Set<string>();
	const editorTeamHandles = new Set<string>();
	const unresolvedEditorTeams = new Set<string>();

	for (const ldKey of ldTeamKeys) {
		const ddHandle = teamKeyMapping?.get(ldKey) ?? ldKey;

		if (ddTeamsFetchFailed) continue;

		const ddId = ddHandleToId.get(ddHandle);
		if (ddId) {
			editorTeamIds.add(ddId);
			editorTeamHandles.add(ddHandle);
		} else {
			unresolvedEditorTeams.add(ddHandle);
		}
	}

	return {
		editorTeamIds: [...editorTeamIds],
		editorTeamHandles: [...editorTeamHandles],
		unresolvedEditorTeams: [...unresolvedEditorTeams],
	};
}

// ─── Tag Building ───────────────────────────────────────────────────────────

/**
 * Build the tag list for a migrated flag, combining the LD flag's own tags,
 * tags for any Datadog teams granted editor access, and a tag identifying the
 * source LaunchDarkly project. The project tag is always added so that migrated
 * flags can be traced back to their LD origin. Duplicates are removed to keep
 * the tag list clean on re-migrations. Uses the project key (not the display
 * name) for a stable, machine-friendly identifier.
 */
export function buildFlagTags(
	flagTags: string[],
	projectKey: string,
	editorTeamHandles: string[] = [],
): string[] {
	const projectTag = `project:${projectKey}`;
	const teamTags = editorTeamHandles.map((handle) => `team:${handle}`);
	return [...new Set([...flagTags, ...teamTags, projectTag])];
}
