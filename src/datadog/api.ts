import axios, { type AxiosInstance } from 'axios';
import {
	datadogBaseUrl,
	datadogHeaders,
	datadogSensitiveHeaderNames,
} from './auth.js';
import { flagNameCandidate, MAX_FLAG_NAME_SUFFIX } from './flag-names.js';
import {
	buildVariantMigrationMetadata,
	eppoSourceIdLookupKey,
	FEATURE_FLAG_PAGE_LIMIT,
	nextFeatureFlagOffset,
	planVariantSync,
} from './helpers.js';
import type {
	BucketingMode,
	CreateSavedFilterRequest,
	DatadogAllocationSyncRequest,
	DatadogCreatedFlag,
	DatadogCreateFlagRequest,
	DatadogEnvironment,
	DatadogEnvironmentStatus,
	DatadogFlagDistributionChannel,
	DatadogFlagEntry,
	DatadogStatusAllocation,
	DatadogStatusFlagDetail,
	DatadogTeam,
	DatadogVariantDetail,
	DDRestrictionBinding,
	MigrationMetadata,
	PendingVariantDelete,
	RestrictionPolicyTeamAction,
	RestrictionPolicyTeamRelation,
	RestrictionPolicyTeamUpdateResult,
	SavedFilterMigrationMetadata,
	SavedFilterSummary,
	SourceVariant,
	VariantMigrationMetadata,
	VariantSyncCounts,
} from './types.js';
import { isDatadogFlagDistributionChannel } from './types.js';

// ─── Rate Limiting ──────────────────────────────────────────────────────────

const DD_MAX_RETRIES = 3;
const DD_RETRY_BASE_DELAY_MS = 1_000;
const DD_RETRY_FACTOR = 2;
// Pause proactively when this many requests remain in the current window.
const DD_PROACTIVE_THRESHOLD = 5;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function ddBackoffDelayMs(attempt: number): number {
	return Math.min(30_000, DD_RETRY_BASE_DELAY_MS * DD_RETRY_FACTOR ** attempt);
}

function isFeatureFlagPermissionPropagationError(error: unknown): boolean {
	if (!axios.isAxiosError(error) || error.response?.status !== 403) {
		return false;
	}

	const url = error.config?.url ?? '';
	const method = error.config?.method?.toUpperCase();
	const responseBody = JSON.stringify(error.response.data) ?? '';
	const isFlagRelationDenied =
		responseBody.includes(
			'feature-flag permission for contributing to feature flag',
		) ||
		responseBody.includes('feature-flag permission for modifying feature flag');
	return (
		method !== 'GET' &&
		url.includes('/api/v2/feature-flags/') &&
		isFlagRelationDenied &&
		responseBody.includes('permission denied')
	);
}

function redactRequestCredentials(error: unknown): void {
	if (!axios.isAxiosError(error) || !error.config?.headers) return;
	const sensitiveNames = datadogSensitiveHeaderNames();
	for (const name of Object.keys(error.config.headers)) {
		if (sensitiveNames.has(name.toLowerCase())) {
			delete error.config.headers[name];
		}
	}

	// Node's ClientRequest retains a fully rendered raw header string. It is not
	// part of AxiosError#toJSON, but it can appear when an error is inspected or
	// logged directly, so do not expose the request object on terminal errors.
	error.request = undefined;
	if (error.response) error.response.request = undefined;
}

export function createDDClient(): AxiosInstance {
	// Earliest epoch-ms at which the next request may be sent. Scoped per client
	// so tests (and any callers that build their own client) get isolated state.
	let pauseUntil = 0;

	const client = axios.create();

	client.interceptors.request.use(async (config) => {
		const wait = pauseUntil - Date.now();
		if (wait > 0) await sleep(wait);
		return config;
	});

	client.interceptors.response.use(
		(response) => {
			const headers = response.headers as Record<string, string | undefined>;
			const remaining = headers['x-ratelimit-remaining'];
			const reset = headers['x-ratelimit-reset'];
			if (remaining !== undefined && reset !== undefined) {
				const rem = Number(remaining);
				const resetSec = Number(reset);
				if (
					Number.isFinite(rem) &&
					Number.isFinite(resetSec) &&
					rem <= DD_PROACTIVE_THRESHOLD &&
					resetSec > 0
				) {
					const wasPaused = pauseUntil > Date.now();
					pauseUntil = Math.max(pauseUntil, Date.now() + resetSec * 1_000);
					// Warn only on transition into a paused window so concurrent
					// in-flight requests don't each emit their own warning.
					if (!wasPaused) {
						console.warn(
							`Datadog rate limit nearly exhausted (${rem} remaining); pausing ${resetSec}s before next request.`,
						);
					}
				}
			}
			return response;
		},
		async (error) => {
			if (!axios.isAxiosError(error)) {
				throw error;
			}

			const config = error.config;
			if (!config) throw error;

			const configAny = config as unknown as Record<string, unknown>;
			if (isFeatureFlagPermissionPropagationError(error)) {
				const permissionRetryCount: number =
					(configAny.__permissionRetryCount as number) ?? 0;
				if (permissionRetryCount >= DD_MAX_RETRIES) {
					redactRequestCredentials(error);
					throw error;
				}

				const delayMs = ddBackoffDelayMs(permissionRetryCount);
				console.warn(
					`Datadog feature flag permissions are still propagating; retrying after ${Math.ceil(delayMs / 1_000)}s (attempt ${permissionRetryCount + 1} of ${DD_MAX_RETRIES}).`,
				);
				configAny.__permissionRetryCount = permissionRetryCount + 1;
				await sleep(delayMs);
				return client.request(config);
			}

			if (error.response?.status !== 429) {
				redactRequestCredentials(error);
				throw error;
			}

			const retryCount: number = (configAny.__retryCount as number) ?? 0;
			if (retryCount >= DD_MAX_RETRIES) {
				throw new Error(
					`Datadog API rate-limited after ${DD_MAX_RETRIES} retries; try again later`,
				);
			}

			const hdrs = error.response?.headers as
				| Record<string, string | undefined>
				| undefined;
			const resetHeader = hdrs?.['x-ratelimit-reset'];
			const delayMs =
				resetHeader !== undefined && Number(resetHeader) > 0
					? (Number(resetHeader) + 1) * 1_000
					: ddBackoffDelayMs(retryCount);

			console.warn(
				`Datadog API returned 429; retrying after ${Math.ceil(delayMs / 1_000)}s (attempt ${retryCount + 1} of ${DD_MAX_RETRIES}).`,
			);
			configAny.__retryCount = retryCount + 1;
			pauseUntil = Math.max(pauseUntil, Date.now() + delayMs);
			await sleep(delayMs);
			return client.request(config);
		},
	);

	return client;
}

// Module-level client used by all DD API functions.
// Exported for testing so AxiosMockAdapter can be attached to this instance.
export const ddClient = createDDClient();

// ────────────────────────────────────────────────────────────────────────────

const ddHeaders = datadogHeaders;

type JsonApiEnvironment = {
	id: string;
	type: string;
	attributes: {
		name: string;
		is_production: boolean;
		queries: string[];
		require_feature_flag_approval: boolean;
	};
};

export async function fetchDatadogEnvironments(
	apiKey: string,
	appKey: string,
	site = 'datadoghq.com',
): Promise<DatadogEnvironment[]> {
	const baseUrl = datadogBaseUrl(site);
	const response = await ddClient.get<{ data: JsonApiEnvironment[] }>(
		`${baseUrl}/api/v2/feature-flags/environments`,
		{ headers: ddHeaders(apiKey, appKey) },
	);
	return response.data.data.map((item) => ({
		id: item.id,
		name: item.attributes.name,
		is_production: item.attributes.is_production,
		queries: item.attributes.queries ?? [],
	}));
}

// Local type for JSON:API flag list response
type JsonApiFlag = {
	id: string;
	type: string;
	attributes: {
		key: string;
		name: string;
		value_type?: string;
		tags?: string[];
		archived_at?: string | null;
		migration_metadata?: MigrationMetadata;
		bucketing_mode?: BucketingMode;
		feature_flag_environments?: Array<{
			environment_id: string;
			status: DatadogEnvironmentStatus;
		}>;
	};
};

type JsonApiFlagListResponse = {
	data: JsonApiFlag[];
	meta?: {
		page?: {
			total?: number;
			total_count?: number;
			total_filtered_count?: number;
			next_offset?: number | null;
		};
	};
};

export async function fetchDatadogFlagKeys(
	apiKey: string,
	appKey: string,
	site = 'datadoghq.com',
): Promise<Map<string, string>> {
	return indexDatadogFlagKeys(await fetchDatadogFlags(apiKey, appKey, site));
}

export function indexDatadogFlagKeys(
	flags: DatadogFlagEntry[],
): Map<string, string> {
	const keys = new Map<string, string>();
	for (const flag of flags) {
		keys.set(flag.key, flag.id);
		const metadata = flag.migration_metadata;
		if (metadata?.provider === 'eppo') {
			if (metadata.source_key) keys.set(metadata.source_key, flag.id);
			if (metadata.source_id)
				keys.set(eppoSourceIdLookupKey(metadata.source_id), flag.id);
		}
	}
	return keys;
}

export async function fetchDatadogFlags(
	apiKey: string,
	appKey: string,
	site = 'datadoghq.com',
	options: { includeArchived?: boolean } = {},
): Promise<DatadogFlagEntry[]> {
	const baseUrl = datadogBaseUrl(site);
	const allFlags: DatadogFlagEntry[] = [];
	let offset = 0;
	while (true) {
		const response = await ddClient.get<JsonApiFlagListResponse>(
			`${baseUrl}/api/v2/feature-flags`,
			{
				headers: ddHeaders(apiKey, appKey),
				params: {
					limit: FEATURE_FLAG_PAGE_LIMIT,
					offset,
					...(options.includeArchived ? {} : { is_archived: false }),
				},
			},
		);
		const data = response.data.data ?? [];
		for (const f of data) {
			const flagEnvironments = f.attributes.feature_flag_environments;
			allFlags.push({
				id: f.id,
				key: f.attributes.key,
				...(f.attributes.name !== undefined ? { name: f.attributes.name } : {}),
				...(f.attributes.value_type !== undefined
					? { value_type: f.attributes.value_type }
					: {}),
				...(f.attributes.tags !== undefined ? { tags: f.attributes.tags } : {}),
				...(f.attributes.archived_at !== undefined
					? { archived_at: f.attributes.archived_at }
					: {}),
				migration_metadata: f.attributes.migration_metadata,
				...(f.attributes.bucketing_mode !== undefined
					? { bucketing_mode: f.attributes.bucketing_mode }
					: {}),
				...(flagEnvironments !== undefined
					? {
							environmentStatuses: new Map(
								flagEnvironments.map(
									(environment) =>
										[environment.environment_id, environment.status] as const,
								),
							),
						}
					: {}),
			});
		}
		const nextOffset = nextFeatureFlagOffset(
			response.data,
			offset,
			data.length,
		);
		if (nextOffset === undefined) break;
		offset = nextOffset;
	}
	return allFlags;
}

function isFlagNameConflict(error: unknown): boolean {
	return (
		axios.isAxiosError(error) &&
		error.response?.status === 409 &&
		JSON.stringify(error.response.data)?.includes(
			'a feature flag with this name already exists',
		) === true
	);
}

export async function createFeatureFlag(
	apiKey: string,
	appKey: string,
	request: DatadogCreateFlagRequest,
	site = 'datadoghq.com',
): Promise<DatadogCreatedFlag> {
	const baseUrl = datadogBaseUrl(site);
	let attempt = 0;
	for (;;) {
		const name = flagNameCandidate(request.name, attempt);
		const body = {
			data: { type: 'feature-flags', attributes: { ...request, name } },
		};
		try {
			const response = await ddClient.post<{
				data: { id: string; attributes: { key: string } };
			}>(`${baseUrl}/api/v2/feature-flags`, body, {
				headers: {
					...ddHeaders(apiKey, appKey),
					'Content-Type': 'application/json',
				},
			});
			return {
				id: response.data.data.id,
				key: response.data.data.attributes.key,
			};
		} catch (err) {
			if (attempt < MAX_FLAG_NAME_SUFFIX && isFlagNameConflict(err)) {
				attempt++;
				continue;
			}
			throw err;
		}
	}
}

export async function unarchiveFeatureFlag(
	apiKey: string,
	appKey: string,
	flagId: string,
	site = 'datadoghq.com',
): Promise<void> {
	const response = await ddClient.post(
		`${datadogBaseUrl(site)}/api/v2/feature-flags/${flagId}/unarchive`,
		{},
		{
			headers: {
				...ddHeaders(apiKey, appKey),
				'Content-Type': 'application/json',
			},
		},
	);
	if (response.status === 201 || response.status === 202) {
		throw new Error(
			`Restoring Datadog flag "${flagId}" requires approval. Approve the restoration in Datadog and re-run the migration; the flag was not synced.`,
		);
	}
	if (response.status !== 200) {
		throw new Error(
			`Unexpected status ${response.status} when restoring Datadog flag "${flagId}"; the flag was not synced.`,
		);
	}
}

export async function archiveFeatureFlag(
	apiKey: string,
	appKey: string,
	flagId: string,
	site = 'datadoghq.com',
): Promise<void> {
	const response = await ddClient.post(
		`${datadogBaseUrl(site)}/api/v2/feature-flags/${flagId}/archive`,
		{},
		{
			headers: {
				...ddHeaders(apiKey, appKey),
				'Content-Type': 'application/json',
			},
		},
	);
	if (response.status === 201 || response.status === 202) {
		throw new Error(
			`Archiving Datadog flag "${flagId}" requires approval. Approve the archive in Datadog and re-run the migration.`,
		);
	}
	if (response.status !== 200) {
		throw new Error(
			`Unexpected status ${response.status} when archiving Datadog flag "${flagId}".`,
		);
	}
}

export async function fetchFlagTags(
	apiKey: string,
	appKey: string,
	flagId: string,
	site = 'datadoghq.com',
): Promise<string[]> {
	const baseUrl = datadogBaseUrl(site);
	const response = await ddClient.get<{
		data: { attributes: { tags?: string[] } };
	}>(`${baseUrl}/api/v2/feature-flags/${flagId}`, {
		headers: ddHeaders(apiKey, appKey),
	});
	return response.data.data.attributes.tags ?? [];
}

export async function updateFlagTags(
	apiKey: string,
	appKey: string,
	flagId: string,
	tags: string[],
	site = 'datadoghq.com',
): Promise<void> {
	const baseUrl = datadogBaseUrl(site);
	const body = {
		data: { type: 'feature-flags', attributes: { tags } },
	};
	await ddClient.put(`${baseUrl}/api/v2/feature-flags/${flagId}`, body, {
		headers: {
			...ddHeaders(apiKey, appKey),
			'Content-Type': 'application/json',
		},
	});
}

export async function updateFlagName(
	apiKey: string,
	appKey: string,
	flagId: string,
	name: string,
	site = 'datadoghq.com',
): Promise<void> {
	const baseUrl = datadogBaseUrl(site);
	for (let attempt = 0; ; attempt++) {
		const body = {
			data: {
				type: 'feature-flags',
				attributes: { name: flagNameCandidate(name, attempt) },
			},
		};
		try {
			await ddClient.put(`${baseUrl}/api/v2/feature-flags/${flagId}`, body, {
				headers: {
					...ddHeaders(apiKey, appKey),
					'Content-Type': 'application/json',
				},
			});
			return;
		} catch (error) {
			if (attempt >= MAX_FLAG_NAME_SUFFIX || !isFlagNameConflict(error))
				throw error;
		}
	}
}

export async function updateFlagDistributionChannel(
	apiKey: string,
	appKey: string,
	flagId: string,
	distributionChannel: 'CLIENT' | 'SERVER' | 'BOTH' | 'ALL',
	site = 'datadoghq.com',
): Promise<void> {
	const baseUrl = datadogBaseUrl(site);
	const body = {
		data: {
			type: 'feature-flags',
			attributes: { distribution_channel: distributionChannel },
		},
	};
	await ddClient.put(`${baseUrl}/api/v2/feature-flags/${flagId}`, body, {
		headers: {
			...ddHeaders(apiKey, appKey),
			'Content-Type': 'application/json',
		},
	});
}

export async function updateFlagDescription(
	apiKey: string,
	appKey: string,
	flagId: string,
	description: string,
	site = 'datadoghq.com',
): Promise<void> {
	const baseUrl = datadogBaseUrl(site);
	const body = {
		data: { type: 'feature-flags', attributes: { description } },
	};
	await ddClient.put(`${baseUrl}/api/v2/feature-flags/${flagId}`, body, {
		headers: {
			...ddHeaders(apiKey, appKey),
			'Content-Type': 'application/json',
		},
	});
}

/** Full replacement; null removes a JSON flag's schema. */
export async function updateFlagJsonSchema(
	apiKey: string,
	appKey: string,
	flagId: string,
	jsonSchema: string | null,
	site = 'datadoghq.com',
): Promise<void> {
	await ddClient.put(
		`${datadogBaseUrl(site)}/api/v2/feature-flags/${flagId}`,
		{
			data: { type: 'feature-flags', attributes: { json_schema: jsonSchema } },
		},
		{
			headers: {
				...ddHeaders(apiKey, appKey),
				'Content-Type': 'application/json',
			},
		},
	);
}

export async function fetchDatadogTeams(
	apiKey: string,
	appKey: string,
	site = 'datadoghq.com',
): Promise<DatadogTeam[]> {
	const baseUrl = datadogBaseUrl(site);
	const teams: DatadogTeam[] = [];
	let pageNumber = 0;
	const pageSize = 100;
	while (true) {
		const response = await ddClient.get<{
			data: Array<{
				id: string;
				attributes: { handle: string; name: string };
			}>;
		}>(`${baseUrl}/api/v2/team`, {
			headers: ddHeaders(apiKey, appKey),
			params: {
				'page[size]': pageSize,
				'page[number]': pageNumber,
			},
		});
		const data = response.data.data ?? [];
		for (const t of data) {
			teams.push({
				id: t.id,
				handle: t.attributes.handle,
				name: t.attributes.name,
			});
		}
		if (data.length < pageSize) break;
		pageNumber++;
	}
	return teams;
}

export type FeatureFlagEnvironmentEnableOutcome =
	| 'enabled'
	| 'approval_requested';

export async function enableFeatureFlagEnvironmentWithOutcome(
	apiKey: string,
	appKey: string,
	flagId: string,
	environmentId: string,
	site = 'datadoghq.com',
): Promise<FeatureFlagEnvironmentEnableOutcome> {
	const baseUrl = datadogBaseUrl(site);
	const response = await ddClient.post(
		`${baseUrl}/api/v2/feature-flags/${flagId}/environments/${environmentId}/enable`,
		{},
		{
			headers: {
				...ddHeaders(apiKey, appKey),
				'Content-Type': 'application/json',
			},
		},
	);
	return response.status === 202 ? 'approval_requested' : 'enabled';
}

export async function enableFeatureFlagEnvironment(
	apiKey: string,
	appKey: string,
	flagId: string,
	environmentId: string,
	site = 'datadoghq.com',
): Promise<void> {
	await enableFeatureFlagEnvironmentWithOutcome(
		apiKey,
		appKey,
		flagId,
		environmentId,
		site,
	);
}

export type FeatureFlagEnvironmentDisableOutcome =
	| 'disabled'
	| 'approval_requested';

export async function disableFeatureFlagEnvironmentWithOutcome(
	apiKey: string,
	appKey: string,
	flagId: string,
	environmentId: string,
	site = 'datadoghq.com',
): Promise<FeatureFlagEnvironmentDisableOutcome> {
	const baseUrl = datadogBaseUrl(site);
	const response = await ddClient.post(
		`${baseUrl}/api/v2/feature-flags/${flagId}/environments/${environmentId}/disable`,
		{},
		{
			headers: {
				...ddHeaders(apiKey, appKey),
				'Content-Type': 'application/json',
			},
		},
	);
	return response.status === 202 ? 'approval_requested' : 'disabled';
}

export async function disableFeatureFlagEnvironment(
	apiKey: string,
	appKey: string,
	flagId: string,
	environmentId: string,
	site = 'datadoghq.com',
): Promise<void> {
	await disableFeatureFlagEnvironmentWithOutcome(
		apiKey,
		appKey,
		flagId,
		environmentId,
		site,
	);
}

type JsonApiFlagDetail = {
	id: string;
	type: string;
	attributes: {
		variants: Array<{
			id: string;
			key: string;
			name: string;
			value: string;
			// The backend variant DTO carries arbitrary migration_metadata; we
			// treat it loosely and read `provider` / `source_id` when present.
			migration_metadata?: Record<string, unknown>;
		}>;
		feature_flag_environments: Array<{
			environment_id: string;
			status: 'ENABLED' | 'DISABLED';
			default_variant_id?: string | null;
			default_variant_key?: string;
			allocations: Array<{ id: string; key: string }> | null;
		}>;
	};
};

/**
 * Fetch the complete flag state needed for a read-only migration status
 * comparison. Unlike fetchFlagDetail, this preserves targeting filter bodies.
 */
export async function fetchDatadogStatusFlagDetail(
	apiKey: string,
	appKey: string,
	flagId: string,
	site = 'datadoghq.com',
): Promise<DatadogStatusFlagDetail> {
	const baseUrl = datadogBaseUrl(site);
	const response = await ddClient.get<{
		data: { id: string; attributes: Record<string, unknown> };
	}>(`${baseUrl}/api/v2/feature-flags/${flagId}`, {
		headers: ddHeaders(apiKey, appKey),
	});
	const data = response.data.data;
	if (!isRecord(data) || !isRecord(data.attributes)) {
		throw new DatadogStatusDetailError(
			flagId,
			'flag response has no object attributes',
		);
	}
	const attributes = data.attributes;
	if (
		typeof attributes.key !== 'string' ||
		typeof attributes.name !== 'string'
	) {
		throw new DatadogStatusDetailError(flagId, 'flag key or name is missing');
	}
	if (!Array.isArray(attributes.variants)) {
		throw new DatadogStatusDetailError(flagId, 'variants is not an array');
	}
	if (!Array.isArray(attributes.feature_flag_environments)) {
		throw new DatadogStatusDetailError(
			flagId,
			'feature_flag_environments is not an array',
		);
	}

	const variants = attributes.variants.map((variant) => {
		if (
			!isRecord(variant) ||
			typeof variant.id !== 'string' ||
			typeof variant.key !== 'string' ||
			typeof variant.name !== 'string' ||
			typeof variant.value !== 'string'
		) {
			throw new DatadogStatusDetailError(
				flagId,
				'a variant has an invalid shape',
			);
		}
		return {
			id: variant.id,
			key: variant.key,
			name: variant.name,
			value: variant.value,
			migration_metadata: isRecord(variant.migration_metadata)
				? variant.migration_metadata
				: undefined,
		};
	});

	const environments = attributes.feature_flag_environments.map(
		(environment) => {
			if (
				!isRecord(environment) ||
				typeof environment.environment_id !== 'string' ||
				(environment.status !== 'ENABLED' &&
					environment.status !== 'DISABLED') ||
				(environment.allocations !== null &&
					!Array.isArray(environment.allocations))
			) {
				throw new DatadogStatusDetailError(
					flagId,
					'an environment has an invalid shape',
				);
			}
			const allocations =
				environment.allocations === null
					? null
					: parseDatadogStatusAllocations(
							flagId,
							environment.environment_id,
							environment.allocations,
						);
			const declaredDefaultVariantId =
				typeof environment.default_variant_id === 'string'
					? environment.default_variant_id
					: undefined;
			const declaredDefaultVariantKey =
				typeof environment.default_variant_key === 'string'
					? environment.default_variant_key
					: variants.find((variant) => variant.id === declaredDefaultVariantId)
							?.key;
			const overrideVariantKey =
				typeof environment.override_variant_id === 'string'
					? (variants.find(
							(variant) => variant.id === environment.override_variant_id,
						)?.key ?? environment.override_variant_id)
					: undefined;
			return {
				environmentId: environment.environment_id,
				status: environment.status as DatadogEnvironmentStatus,
				defaultVariantKey:
					declaredDefaultVariantKey ??
					(attributes.bucketing_mode === 'EPPO'
						? undefined
						: inferStatusDefaultVariantKey(allocations, variants)),
				...(overrideVariantKey !== undefined ? { overrideVariantKey } : {}),
				allocations,
			};
		},
	);

	return {
		id: data.id,
		key: attributes.key,
		name: attributes.name,
		...(attributes.bucketing_mode === 'EPPO' ||
		attributes.bucketing_mode === 'DATADOG'
			? { bucketingMode: attributes.bucketing_mode }
			: {}),
		...(typeof attributes.description === 'string'
			? { description: attributes.description }
			: {}),
		...(typeof attributes.value_type === 'string'
			? { valueType: attributes.value_type }
			: {}),
		...(typeof attributes.distribution_channel === 'string'
			? { distributionChannel: attributes.distribution_channel }
			: {}),
		...(typeof attributes.json_schema === 'string'
			? { jsonSchema: attributes.json_schema }
			: {}),
		...(Array.isArray(attributes.tags)
			? {
					tags: attributes.tags.filter(
						(tag): tag is string => typeof tag === 'string',
					),
				}
			: {}),
		migrationMetadata: isRecord(attributes.migration_metadata)
			? (attributes.migration_metadata as MigrationMetadata)
			: undefined,
		variants,
		environments,
	};
}

function parseDatadogStatusAllocations(
	flagId: string,
	environmentId: string,
	allocations: unknown[],
): DatadogStatusAllocation[] {
	return allocations.map((item) => {
		if (!isRecord(item)) {
			throw new DatadogStatusDetailError(
				flagId,
				`a targeting filter for ${environmentId} has an invalid shape`,
			);
		}
		const attributes = isRecord(item.attributes) ? item.attributes : item;
		if (
			typeof attributes.key !== 'string' ||
			(attributes.targeting_rules !== undefined &&
				!Array.isArray(attributes.targeting_rules)) ||
			(attributes.variant_weights !== undefined &&
				!Array.isArray(attributes.variant_weights))
		) {
			throw new DatadogStatusDetailError(
				flagId,
				`a targeting filter for ${environmentId} is malformed`,
			);
		}
		return {
			...attributes,
			...(typeof item.id === 'string' ? { id: item.id } : {}),
		} as unknown as DatadogStatusAllocation;
	});
}

function inferStatusDefaultVariantKey(
	allocations: DatadogStatusAllocation[] | null,
	variants: DatadogVariantDetail[],
): string | undefined {
	if (allocations === null) return undefined;
	const fallthroughs = allocations.filter(
		(allocation) =>
			allocation.key.endsWith('-fallthrough') &&
			(allocation.targeting_rules?.length ?? 0) === 0 &&
			allocation.variant_weights?.length === 1 &&
			allocation.variant_weights[0]?.value === 100,
	);
	if (fallthroughs.length !== 1) return undefined;
	const weight = fallthroughs[0].variant_weights?.[0];
	if (!weight) return undefined;
	if (weight.variant_key) {
		return variants.some((variant) => variant.key === weight.variant_key)
			? weight.variant_key
			: undefined;
	}
	return variants.find((variant) => variant.id === weight.variant_id)?.key;
}

export class DatadogStatusDetailError extends Error {
	constructor(flagId: string, reason: string) {
		super(`Could not verify Datadog flag ${flagId}: ${reason}`);
		this.name = 'DatadogStatusDetailError';
	}
}

function isStringArray(value: unknown): value is string[] {
	return (
		Array.isArray(value) && value.every((entry) => typeof entry === 'string')
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function fetchFeatureFlagEnvironmentStatuses(
	apiKey: string,
	appKey: string,
	flagId: string,
	site = 'datadoghq.com',
): Promise<Map<string, 'ENABLED' | 'DISABLED'>> {
	const baseUrl = datadogBaseUrl(site);
	const response = await ddClient.get<{ data: JsonApiFlagDetail }>(
		`${baseUrl}/api/v2/feature-flags/${flagId}`,
		{ headers: ddHeaders(apiKey, appKey) },
	);
	return new Map(
		(response.data.data.attributes.feature_flag_environments ?? []).map(
			(environment) => [environment.environment_id, environment.status],
		),
	);
}

export async function fetchFlagDetail(
	apiKey: string,
	appKey: string,
	flagId: string,
	site = 'datadoghq.com',
): Promise<{
	variantKeyToId: Map<string, string>;
	variants: DatadogVariantDetail[];
	allocationKeyToIdByEnv: Map<string, Map<string, string>>;
}> {
	const baseUrl = datadogBaseUrl(site);
	const response = await ddClient.get<{ data: JsonApiFlagDetail }>(
		`${baseUrl}/api/v2/feature-flags/${flagId}`,
		{ headers: ddHeaders(apiKey, appKey) },
	);
	const { variants, feature_flag_environments } = response.data.data.attributes;

	const variantKeyToId = new Map<string, string>();
	const variantDetails: DatadogVariantDetail[] = [];
	for (const v of variants ?? []) {
		variantKeyToId.set(v.key, v.id);
		variantDetails.push({
			id: v.id,
			key: v.key,
			name: v.name,
			value: v.value,
			migration_metadata: v.migration_metadata,
		});
	}

	const allocationKeyToIdByEnv = new Map<string, Map<string, string>>();
	for (const env of feature_flag_environments ?? []) {
		const allocKeyToId = new Map<string, string>();
		for (const alloc of env.allocations ?? []) {
			allocKeyToId.set(alloc.key, alloc.id);
		}
		allocationKeyToIdByEnv.set(env.environment_id, allocKeyToId);
	}

	return {
		variantKeyToId,
		variants: variantDetails,
		allocationKeyToIdByEnv,
	};
}

/** Read and validate the state needed before a destructive flag replacement. */
export async function fetchFlagReplacementDetails(
	apiKey: string,
	appKey: string,
	flagId: string,
	site = 'datadoghq.com',
): Promise<{
	key: string;
	eppoSourceId: string | undefined;
	archived: boolean;
	requiresApproval: boolean;
	distributionChannel: DatadogFlagDistributionChannel | undefined;
	tags: string[];
	enabledEnvironmentIds: string[];
	environmentIdsWithTargeting: string[];
}> {
	const response = await ddClient.get<{ data: { attributes: unknown } }>(
		`${datadogBaseUrl(site)}/api/v2/feature-flags/${flagId}`,
		{ headers: ddHeaders(apiKey, appKey) },
	);
	const attributes = response.data.data?.attributes;
	if (
		!isRecord(attributes) ||
		typeof attributes.key !== 'string' ||
		typeof attributes.require_approval !== 'boolean' ||
		(attributes.archived_at != null &&
			typeof attributes.archived_at !== 'string') ||
		(attributes.tags != null && !isStringArray(attributes.tags)) ||
		!Array.isArray(attributes.feature_flag_environments)
	) {
		throw new DatadogStatusDetailError(
			flagId,
			'replacement preflight requires flag identity, approval settings, tags, and environment state',
		);
	}
	const enabledEnvironmentIds: string[] = [];
	const environmentIdsWithTargeting: string[] = [];
	for (const environment of attributes.feature_flag_environments) {
		if (
			!isRecord(environment) ||
			typeof environment.environment_id !== 'string' ||
			(environment.status !== 'ENABLED' && environment.status !== 'DISABLED') ||
			(environment.allocations !== null &&
				!Array.isArray(environment.allocations))
		) {
			throw new DatadogStatusDetailError(
				flagId,
				'an environment has incomplete status or targeting information',
			);
		}
		if (environment.status === 'ENABLED')
			enabledEnvironmentIds.push(environment.environment_id);
		if (environment.allocations?.length)
			environmentIdsWithTargeting.push(environment.environment_id);
	}
	const metadata = attributes.migration_metadata;
	return {
		key: attributes.key,
		eppoSourceId:
			isRecord(metadata) &&
			metadata.provider === 'eppo' &&
			typeof metadata.source_id === 'string'
				? metadata.source_id
				: undefined,
		archived: !!attributes.archived_at,
		requiresApproval: attributes.require_approval,
		distributionChannel: isDatadogFlagDistributionChannel(
			attributes.distribution_channel,
		)
			? attributes.distribution_channel
			: undefined,
		tags: isStringArray(attributes.tags) ? attributes.tags : [],
		enabledEnvironmentIds,
		environmentIdsWithTargeting,
	};
}

// ─── Variants ────────────────────────────────────────────────────────────────

export async function createVariant(
	apiKey: string,
	appKey: string,
	flagId: string,
	variant: {
		key: string;
		name: string;
		value: string;
		migrationMetadata?: VariantMigrationMetadata;
	},
	site = 'datadoghq.com',
): Promise<DatadogVariantDetail> {
	const baseUrl = datadogBaseUrl(site);
	const body = {
		data: {
			type: 'variants',
			attributes: {
				key: variant.key,
				name: variant.name,
				value: variant.value,
				...(variant.migrationMetadata !== undefined
					? { migration_metadata: variant.migrationMetadata }
					: {}),
			},
		},
	};
	const response = await ddClient.post<{
		data: {
			id: string;
			attributes: { key: string; name: string; value: string };
		};
	}>(`${baseUrl}/api/v2/feature-flags/${flagId}/variants`, body, {
		headers: {
			...ddHeaders(apiKey, appKey),
			'Content-Type': 'application/vnd.api+json',
		},
	});
	return {
		id: response.data.data.id,
		key: response.data.data.attributes.key,
		name: response.data.data.attributes.name,
		value: response.data.data.attributes.value,
	};
}

export async function updateVariant(
	apiKey: string,
	appKey: string,
	flagId: string,
	variantId: string,
	variant: {
		name: string;
		value: string;
		migrationMetadata?: VariantMigrationMetadata;
	},
	site = 'datadoghq.com',
): Promise<void> {
	const baseUrl = datadogBaseUrl(site);
	const body = {
		data: {
			type: 'variants',
			id: variantId,
			attributes: {
				name: variant.name,
				value: variant.value,
				...(variant.migrationMetadata !== undefined
					? { migration_metadata: variant.migrationMetadata }
					: {}),
			},
		},
	};
	await ddClient.put(
		`${baseUrl}/api/v2/feature-flags/${flagId}/variants/${variantId}`,
		body,
		{
			headers: {
				...ddHeaders(apiKey, appKey),
				'Content-Type': 'application/vnd.api+json',
			},
		},
	);
}

export async function deleteVariant(
	apiKey: string,
	appKey: string,
	flagId: string,
	variantId: string,
	site = 'datadoghq.com',
): Promise<void> {
	const baseUrl = datadogBaseUrl(site);
	await ddClient.delete(
		`${baseUrl}/api/v2/feature-flags/${flagId}/variants/${variantId}`,
		{ headers: ddHeaders(apiKey, appKey) },
	);
}

/**
 * Apply variant creates + updates only. Returns the resulting variantKey→UUID
 * map (for callers that need to resolve allocation variant references) and the
 * list of variants flagged for deletion but **not yet deleted**.
 *
 * The caller is expected to perform any allocation rewrites BEFORE invoking
 * `applyVariantDeletes` — variants must outlive references to them.
 */
export async function syncVariantsCreatesAndUpdates(
	apiKey: string,
	appKey: string,
	flagId: string,
	sourceVariants: SourceVariant[],
	provider: 'launchdarkly' | 'eppo',
	site = 'datadoghq.com',
): Promise<{
	variantKeyToId: Map<string, string>;
	sourceKeyToDatadogKey: Map<string, string>;
	counts: VariantSyncCounts;
	pendingDeletes: PendingVariantDelete[];
}> {
	const { variants: existingVariants } = await fetchFlagDetail(
		apiKey,
		appKey,
		flagId,
		site,
	);
	const plan = planVariantSync(sourceVariants, existingVariants);

	const variantKeyToId = new Map<string, string>();
	for (const v of existingVariants) variantKeyToId.set(v.key, v.id);
	const sourceKeyToDatadogKey = new Map<string, string>();

	for (const v of plan.toUpdate) {
		await updateVariant(
			apiKey,
			appKey,
			flagId,
			v.id,
			{
				name: v.name,
				value: v.value,
				migrationMetadata:
					provider === 'eppo' && v.preserveEppoArrayHint
						? undefined
						: buildVariantMigrationMetadata(provider, v),
			},
			site,
		);
		variantKeyToId.set(v.sourceKey, v.id);
		sourceKeyToDatadogKey.set(v.sourceKey, v.key);
	}
	for (const v of plan.toCreate) {
		const sourceKey = v.sourceKey ?? v.key;
		const created = await createVariant(
			apiKey,
			appKey,
			flagId,
			{
				key: v.key,
				name: v.name,
				value: v.value,
				migrationMetadata: buildVariantMigrationMetadata(provider, v),
			},
			site,
		);
		variantKeyToId.set(created.key, created.id);
		variantKeyToId.set(sourceKey, created.id);
		sourceKeyToDatadogKey.set(sourceKey, created.key);
	}

	return {
		variantKeyToId,
		sourceKeyToDatadogKey,
		counts: {
			added: plan.toCreate.length,
			updated: plan.toUpdate.length,
			deleted: plan.toDelete.length,
		},
		pendingDeletes: plan.toDelete,
	};
}

/**
 * Perform variant deletes. MUST run after any allocation rewrites that may
 * have referenced these variants — variants are write-after-references.
 *
 * Failures are intentionally silent — a variant that cannot be deleted (e.g.
 * due to a foreign key constraint) must not mark the flag migration as failed.
 */
export async function applyVariantDeletes(
	apiKey: string,
	appKey: string,
	flagId: string,
	pendingDeletes: PendingVariantDelete[],
	site = 'datadoghq.com',
): Promise<void> {
	for (const v of pendingDeletes) {
		try {
			await deleteVariant(apiKey, appKey, flagId, v.id, site);
		} catch {
			// Variant deletes are best-effort; failure does not affect flag status.
		}
	}
}

/**
 * Convenience wrapper for callers that have no allocation rewrites to
 * interleave: creates+updates first, then deletes.
 */
export async function syncVariants(
	apiKey: string,
	appKey: string,
	flagId: string,
	sourceVariants: SourceVariant[],
	provider: 'launchdarkly' | 'eppo',
	site = 'datadoghq.com',
): Promise<{
	variantKeyToId: Map<string, string>;
	counts: VariantSyncCounts;
}> {
	const { variantKeyToId, counts, pendingDeletes } =
		await syncVariantsCreatesAndUpdates(
			apiKey,
			appKey,
			flagId,
			sourceVariants,
			provider,
			site,
		);
	await applyVariantDeletes(apiKey, appKey, flagId, pendingDeletes, site);
	for (const v of pendingDeletes) variantKeyToId.delete(v.key);
	return { variantKeyToId, counts };
}

export async function syncAllocationsForEnvironment(
	apiKey: string,
	appKey: string,
	flagId: string,
	environmentId: string,
	allocations: DatadogAllocationSyncRequest[],
	site = 'datadoghq.com',
	defaultVariantKey?: string,
	variantKeyToIdAliases?: ReadonlyMap<string, string>,
): Promise<void> {
	const baseUrl = datadogBaseUrl(site);

	// Fetch flag detail to get existing allocation IDs (so the sync endpoint
	// treats them as updates) and variant key→UUID mapping
	const { variantKeyToId, allocationKeyToIdByEnv } = await fetchFlagDetail(
		apiKey,
		appKey,
		flagId,
		site,
	);
	for (const [key, id] of variantKeyToIdAliases ?? []) {
		variantKeyToId.set(key, id);
	}
	const existingKeyToId =
		allocationKeyToIdByEnv.get(environmentId) ?? new Map<string, string>();

	const unresolvedVariantKeys = new Set<string>();
	const resolveVariantId = (variantKey: string): string => {
		const variantId = variantKeyToId.get(variantKey);
		if (variantId !== undefined) return variantId;
		unresolvedVariantKeys.add(variantKey);
		return variantKey;
	};
	const body = {
		data: allocations.map((alloc) => ({
			type: 'allocations',
			id: existingKeyToId.get(alloc.key) ?? undefined,
			attributes: {
				...alloc,
				variant_weights: alloc.variant_weights.map((vw) => ({
					variant_id: resolveVariantId(vw.variant_key),
					value: vw.value,
					...(vw.eppo_variant_weight_id !== undefined
						? { eppo_variant_weight_id: vw.eppo_variant_weight_id }
						: {}),
				})),
			},
		})),
	};
	if (unresolvedVariantKeys.size > 0) {
		throw new Error(
			`Unable to resolve variant key(s) to Datadog variant UUIDs for flag ${flagId} in environment ${environmentId}: ${[
				...unresolvedVariantKeys,
			].join(', ')}`,
		);
	}
	await ddClient.put(
		`${baseUrl}/api/v2/feature-flags/${flagId}/environments/${environmentId}/allocations`,
		body,
		{
			headers: {
				...ddHeaders(apiKey, appKey),
				'Content-Type': 'application/vnd.api+json',
			},
			...(defaultVariantKey !== undefined
				? { params: { default_variant_key: defaultVariantKey } }
				: {}),
		},
	);
}

/**
 * Remove every targeting filter of a flag in one environment. Targeting filter
 * keys are unique per org even on archived flags, so this frees them for reuse.
 */
export async function clearAllocationsForEnvironment(
	apiKey: string,
	appKey: string,
	flagId: string,
	environmentId: string,
	site = 'datadoghq.com',
): Promise<void> {
	const response = await ddClient.put(
		`${datadogBaseUrl(site)}/api/v2/feature-flags/${flagId}/environments/${environmentId}/allocations`,
		{ data: [] },
		{
			headers: {
				...ddHeaders(apiKey, appKey),
				'Content-Type': 'application/vnd.api+json',
			},
		},
	);
	if (response.status === 201 || response.status === 202) {
		throw new Error(
			`Clearing the targeting filters of Datadog flag "${flagId}" in environment "${environmentId}" requires approval. Approve the change in Datadog and re-run the migration.`,
		);
	}
	if (response.status !== 200) {
		throw new Error(
			`Unexpected status ${response.status} when clearing the targeting filters of Datadog flag "${flagId}" in environment "${environmentId}".`,
		);
	}
}

// ─── Restriction Policy ───────────────────────────────────────────────────────

export async function fetchCurrentUserIdentity(
	apiKey: string,
	appKey: string,
	site = 'datadoghq.com',
): Promise<{ userId: string; orgId: string }> {
	const baseUrl = datadogBaseUrl(site);
	const response = await ddClient.get<{
		data: {
			id: string;
			relationships: { org: { data: { id: string } } };
		};
	}>(`${baseUrl}/api/v2/current_user`, {
		headers: ddHeaders(apiKey, appKey),
	});
	const userId = response.data.data.id;
	const orgId = response.data.data.relationships.org.data.id;
	if (!userId || !orgId) {
		throw new Error(
			'Could not determine Datadog user and org IDs from /api/v2/current_user',
		);
	}
	return { userId, orgId };
}

/**
 * Fetch the current restriction policy bindings for a feature flag.
 * Returns empty array when no policy exists (404).
 */
export async function fetchRestrictionPolicy(
	apiKey: string,
	appKey: string,
	flagId: string,
	site = 'datadoghq.com',
): Promise<DDRestrictionBinding[]> {
	const baseUrl = datadogBaseUrl(site);
	try {
		const response = await ddClient.get<{
			data: { attributes: { bindings: DDRestrictionBinding[] } };
		}>(`${baseUrl}/api/v2/restriction_policy/feature-flag:${flagId}`, {
			headers: ddHeaders(apiKey, appKey),
		});
		const bindings = response.data.data?.attributes?.bindings;
		if (!Array.isArray(bindings)) {
			throw new Error(
				`Could not verify the restriction policy for Datadog flag "${flagId}": missing bindings.`,
			);
		}
		return bindings;
	} catch (err) {
		if (axios.isAxiosError(err) && err.response?.status === 404) {
			return [];
		}
		throw err;
	}
}

export function buildRestrictionPolicyBindings(
	editorTeamIds: string[],
	userId: string,
	orgId: string,
	existingBindings: DDRestrictionBinding[],
): DDRestrictionBinding[] {
	const requiredEditorPrincipals = [
		`user:${userId}`,
		...editorTeamIds.map((id) => `team:${id}`),
	];
	const editorBinding = existingBindings.find((b) => b.relation === 'editor');
	const mergedEditorPrincipals = [
		...new Set([
			...(editorBinding?.principals ?? []),
			...requiredEditorPrincipals,
		]),
	];
	const editorPrincipalSet = new Set(mergedEditorPrincipals);

	// A principal can have only one relation. Promote required editors out of
	// lower-access bindings and omit bindings that become empty.
	const otherBindings = existingBindings
		.filter((b) => b.relation !== 'editor' && b.relation !== 'viewer')
		.map((binding) => ({
			...binding,
			principals: binding.principals.filter(
				(principal) => !editorPrincipalSet.has(principal),
			),
		}))
		.filter((binding) => binding.principals.length > 0);

	const principalsWithHigherAccess = new Set([
		...mergedEditorPrincipals,
		...otherBindings.flatMap((binding) => binding.principals),
	]);
	const viewerBinding = existingBindings.find((b) => b.relation === 'viewer');
	const mergedViewerPrincipals = [
		...new Set(
			(viewerBinding?.principals ?? []).filter(
				(principal) => !principalsWithHigherAccess.has(principal),
			),
		),
	];
	const orgPrincipal = `org:${orgId}`;
	if (
		!principalsWithHigherAccess.has(orgPrincipal) &&
		!mergedViewerPrincipals.includes(orgPrincipal)
	) {
		mergedViewerPrincipals.push(orgPrincipal);
	}

	return [
		...otherBindings,
		...(mergedViewerPrincipals.length > 0
			? [
					{
						principals: mergedViewerPrincipals,
						relation: 'viewer',
					},
				]
			: []),
		{ principals: mergedEditorPrincipals, relation: 'editor' },
	];
}

export function buildRestrictionPolicyBindingsForTeamRelation(
	teamIds: string[],
	relation: RestrictionPolicyTeamRelation,
	userId: string,
	orgId: string,
	existingBindings: DDRestrictionBinding[],
): DDRestrictionBinding[] {
	if (relation === 'editor') {
		return buildRestrictionPolicyBindings(
			teamIds,
			userId,
			orgId,
			existingBindings,
		);
	}

	const teamPrincipals = teamIds.map((id) => `team:${id}`);
	const bindingsWithoutSelectedTeams =
		buildRestrictionPolicyBindingsForTeamRemoval(
			teamIds,
			buildRestrictionPolicyBindings([], userId, orgId, existingBindings),
		);
	const targetBinding = bindingsWithoutSelectedTeams.find(
		(binding) => binding.relation === relation,
	);

	if (targetBinding) {
		targetBinding.principals = [
			...new Set([...targetBinding.principals, ...teamPrincipals]),
		];
		return bindingsWithoutSelectedTeams;
	}

	return [
		...bindingsWithoutSelectedTeams,
		{ principals: teamPrincipals, relation },
	];
}

/** Remove selected team principals from every explicit relation. */
export function buildRestrictionPolicyBindingsForTeamRemoval(
	teamIds: string[],
	existingBindings: DDRestrictionBinding[],
): DDRestrictionBinding[] {
	const teamPrincipals = new Set(teamIds.map((id) => `team:${id}`));
	return existingBindings
		.map((binding) => ({
			...binding,
			principals: binding.principals.filter(
				(principal) => !teamPrincipals.has(principal),
			),
		}))
		.filter((binding) => binding.principals.length > 0);
}

/**
 * Add or remove explicit team access on a flag restriction policy.
 *
 * Additions grant the requested relation and preserve the authenticated user
 * as an editor plus the org as a viewer. Removals delete the selected team
 * principals from every explicit relation. If the requested end state already
 * exists, no write is sent.
 */
export class RestrictionPolicyTeamUpdateError extends Error {
	constructor(
		readonly updateResult: RestrictionPolicyTeamUpdateResult,
		readonly originalError: unknown,
	) {
		super('Failed to update restriction policy team permissions');
		this.name = 'RestrictionPolicyTeamUpdateError';
	}
}

export async function updateRestrictionPolicyTeams(
	apiKey: string,
	appKey: string,
	flagId: string,
	teamIds: string[],
	action: RestrictionPolicyTeamAction,
	relation: RestrictionPolicyTeamRelation,
	userId: string,
	orgId: string,
	site = 'datadoghq.com',
): Promise<RestrictionPolicyTeamUpdateResult> {
	const uniqueTeamIds = [...new Set(teamIds)];
	if (uniqueTeamIds.length === 0) {
		return { changedTeamIds: [], unchangedTeamIds: [] };
	}

	const existingBindings = await fetchRestrictionPolicy(
		apiKey,
		appKey,
		flagId,
		site,
	);
	const relationByTeamId = new Map<string, string>();
	for (const binding of existingBindings) {
		for (const principal of binding.principals) {
			if (principal.startsWith('team:')) {
				relationByTeamId.set(principal.slice('team:'.length), binding.relation);
			}
		}
	}

	const changedTeamIds = uniqueTeamIds.filter((teamId) =>
		action === 'add'
			? relationByTeamId.get(teamId) !== relation
			: relationByTeamId.has(teamId),
	);
	const changedTeamIdSet = new Set(changedTeamIds);
	const unchangedTeamIds = uniqueTeamIds.filter(
		(teamId) => !changedTeamIdSet.has(teamId),
	);
	if (changedTeamIds.length === 0) {
		return { changedTeamIds, unchangedTeamIds };
	}

	const updatedBindings =
		action === 'add'
			? buildRestrictionPolicyBindingsForTeamRelation(
					uniqueTeamIds,
					relation,
					userId,
					orgId,
					existingBindings,
				)
			: buildRestrictionPolicyBindingsForTeamRemoval(
					uniqueTeamIds,
					existingBindings,
				);
	const baseUrl = datadogBaseUrl(site);
	const resourceId = `feature-flag:${flagId}`;
	try {
		await ddClient.post(
			`${baseUrl}/api/v2/restriction_policy/${resourceId}`,
			{
				data: {
					id: resourceId,
					type: 'restriction_policy',
					attributes: { bindings: updatedBindings },
				},
			},
			{
				headers: {
					...ddHeaders(apiKey, appKey),
					'Content-Type': 'application/json',
				},
				params: { allow_self_lockout: false },
			},
		);
	} catch (error) {
		throw new RestrictionPolicyTeamUpdateError(
			{ changedTeamIds, unchangedTeamIds },
			error,
		);
	}

	return { changedTeamIds, unchangedTeamIds };
}

/**
 * Grant editor access to additional teams on a feature flag's restriction policy.
 * Fetches the existing policy, merges new team IDs into the editor binding,
 * and POSTs the result. No-op if editorTeamIds is empty.
 *
 * Teams are specified as Datadog team UUIDs and converted to "team:<id>"
 * principals (the `type:id` format the restriction policy API expects).
 * The authenticated user is included as an editor so the migration can be
 * rerun, while the org remains a viewer.
 *
 * POST on a resource with no existing policy creates it (upsert semantics), so
 * the 404→[] path in fetchRestrictionPolicy + a subsequent POST is safe and
 * intentional.
 */
export async function applyRestrictionPolicy(
	apiKey: string,
	appKey: string,
	flagId: string,
	editorTeamIds: string[],
	userId: string,
	orgId: string,
	site = 'datadoghq.com',
): Promise<void> {
	if (editorTeamIds.length === 0) return;

	const baseUrl = datadogBaseUrl(site);
	const resourceId = `feature-flag:${flagId}`;
	// GET → merge → POST is not atomic; a concurrent writer between the GET and POST would
	// cause last-writer-wins. Safe for the expected single in-flight sequential migration.
	const existingBindings = await fetchRestrictionPolicy(
		apiKey,
		appKey,
		flagId,
		site,
	);

	const updatedBindings = buildRestrictionPolicyBindings(
		editorTeamIds,
		userId,
		orgId,
		existingBindings,
	);

	const body = {
		data: {
			id: resourceId,
			type: 'restriction_policy',
			attributes: { bindings: updatedBindings },
		},
	};

	await ddClient.post(
		`${baseUrl}/api/v2/restriction_policy/${resourceId}`,
		body,
		{
			headers: {
				...ddHeaders(apiKey, appKey),
				'Content-Type': 'application/json',
			},
			params: { allow_self_lockout: false },
		},
	);
}

// ─── Permissions ─────────────────────────────────────────────────────────────

// Read permissions we can verify upfront by hitting their actual API endpoint.
// Write permissions and approvals overrides can't be probed safely, so we let
// runtime errors surface naturally if they're missing.
const PROBABLE_PERMISSIONS: ReadonlyMap<string, string> = new Map([
	['feature_flag_config_read', '/api/v2/feature-flags'],
	[
		'feature_flag_environment_config_read',
		'/api/v2/feature-flags/environments',
	],
	['teams_read', '/api/v2/team'],
	[
		'restriction_policies_read',
		'/api/v2/restriction_policy/feature-flag:permission-probe',
	],
]);

async function probePermission(
	url: string,
	apiKey: string,
	appKey: string,
): Promise<boolean> {
	try {
		await ddClient.get(url, { headers: ddHeaders(apiKey, appKey) });
		return true;
	} catch (err) {
		if (axios.isAxiosError(err) && err.response?.status === 404) {
			// Endpoint reachable but resource absent → permission is present
			return true;
		}
		// 403 = explicitly forbidden; network errors and 5xx → don't assume permission
		return false;
	}
}

export async function fetchCurrentUserPermissions(
	apiKey: string,
	appKey: string,
	site = 'datadoghq.com',
): Promise<string[]> {
	const baseUrl = datadogBaseUrl(site);
	const results = await Promise.all(
		[...PROBABLE_PERMISSIONS].map(async ([permission, path]) => {
			const accessible = await probePermission(
				`${baseUrl}${path}`,
				apiKey,
				appKey,
			);
			return { permission, accessible };
		}),
	);
	return results.filter((r) => r.accessible).map((r) => r.permission);
}

// ─── Saved Filters ───────────────────────────────────────────────────────────

export async function createSavedFilter(
	apiKey: string,
	appKey: string,
	request: CreateSavedFilterRequest,
	site = 'datadoghq.com',
): Promise<{ id: string }> {
	const baseUrl = datadogBaseUrl(site);
	const body = { data: { type: 'saved-filters', attributes: request } };
	const response = await ddClient.post<{ data: { id: string } }>(
		`${baseUrl}/api/v2/feature-flags/saved-filters`,
		body,
		{
			headers: {
				...ddHeaders(apiKey, appKey),
				'Content-Type': 'application/json',
			},
		},
	);
	return { id: response.data.data.id };
}

/**
 * Replace the body of an existing saved filter. Used by re-migration to
 * propagate source-side edits (segment rule changes, audience renames) into
 * the previously-created saved filter without changing its UUID, so allocations
 * that reference it stay valid.
 */
export async function updateSavedFilter(
	apiKey: string,
	appKey: string,
	id: string,
	request: CreateSavedFilterRequest,
	site = 'datadoghq.com',
): Promise<void> {
	const baseUrl = datadogBaseUrl(site);
	const body = { data: { type: 'saved-filters', id, attributes: request } };
	await ddClient.put(
		`${baseUrl}/api/v2/feature-flags/saved-filters/${id}`,
		body,
		{
			headers: {
				...ddHeaders(apiKey, appKey),
				'Content-Type': 'application/json',
			},
		},
	);
}

type JsonApiSavedFilter = {
	id: string;
	attributes: {
		name: string;
		description?: string | null;
		creation_type?: string;
		targeting_rules?: Array<{
			conditions?: Array<{
				operator?: string;
				attribute?: string;
				value?: string[];
			}>;
		}>;
		migration_metadata?: SavedFilterMigrationMetadata;
	};
};

function toSavedFilterSummary(item: JsonApiSavedFilter): SavedFilterSummary {
	const { attributes } = item;
	const creationType = attributes.creation_type;
	return {
		id: item.id,
		name: attributes.name,
		migration_metadata: attributes.migration_metadata,
		...(typeof attributes.description === 'string'
			? { description: attributes.description }
			: {}),
		...(creationType === 'RULES' || creationType === 'LIST'
			? { creation_type: creationType }
			: {}),
		...(Array.isArray(attributes.targeting_rules)
			? {
					// Responses carry server-assigned rule and condition IDs; keep only
					// the authoring shape so filters can be compared and re-created.
					targeting_rules: attributes.targeting_rules.map((rule) => ({
						conditions: (rule.conditions ?? []).map((condition) => ({
							operator: condition.operator,
							attribute: condition.attribute,
							value: condition.value,
						})),
					})),
				}
			: {}),
	};
}

/**
 * List saved filters (paginated). The v2 endpoint does not support filtering
 * by migration_metadata, so results are paged and matched client-side.
 */
export async function listSavedFilters(
	apiKey: string,
	appKey: string,
	opts: {
		search?: string;
		offset?: number;
		include_archived?: boolean;
		include_rules?: boolean;
	} = {},
	site = 'datadoghq.com',
): Promise<{ data: SavedFilterSummary[]; total: number }> {
	const baseUrl = datadogBaseUrl(site);
	const response = await ddClient.get<{
		data: JsonApiSavedFilter[];
		meta?: { total?: number };
	}>(`${baseUrl}/api/v2/feature-flags/saved-filters`, {
		headers: ddHeaders(apiKey, appKey),
		params: {
			...(opts.search !== undefined ? { search: opts.search } : {}),
			...(opts.offset !== undefined ? { offset: opts.offset } : {}),
			...(opts.include_archived !== undefined
				? { include_archived: opts.include_archived }
				: {}),
			...(opts.include_rules !== undefined
				? { include_rules: opts.include_rules }
				: {}),
		},
	});

	const data = response.data.data ?? [];
	return {
		data: data.map(toSavedFilterSummary),
		total: response.data.meta?.total ?? data.length,
	};
}

/** Page through every saved filter in the org. */
export async function fetchAllSavedFilters(
	apiKey: string,
	appKey: string,
	opts: { include_rules?: boolean; include_archived?: boolean } = {},
	site = 'datadoghq.com',
): Promise<SavedFilterSummary[]> {
	const all: SavedFilterSummary[] = [];
	let offset = 0;
	while (true) {
		const page = await listSavedFilters(
			apiKey,
			appKey,
			{ offset, ...opts },
			site,
		);
		all.push(...page.data);
		if (all.length >= page.total || page.data.length === 0) break;
		offset += page.data.length;
	}
	return all;
}

/** Fetch one saved filter, including its targeting rules. */
export async function fetchSavedFilter(
	apiKey: string,
	appKey: string,
	id: string,
	site = 'datadoghq.com',
): Promise<SavedFilterSummary> {
	const baseUrl = datadogBaseUrl(site);
	const response = await ddClient.get<{ data: JsonApiSavedFilter }>(
		`${baseUrl}/api/v2/feature-flags/saved-filters/${id}`,
		{ headers: ddHeaders(apiKey, appKey) },
	);
	return toSavedFilterSummary(response.data.data);
}
