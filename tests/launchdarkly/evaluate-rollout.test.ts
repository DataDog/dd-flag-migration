import { describe, expect, it, jest } from '@jest/globals';
import {
	evaluateLDFlag,
	evaluateLDFlagAdvanced,
	isPercentageRolloutDifference,
	type LDClient,
} from '../../src/launchdarkly/evaluate.js';
import type {
	LDEnvironmentConfig,
	LDFlag,
	LDRollout,
} from '../../src/launchdarkly/types.js';

const fiftyFifty: LDRollout = {
	variations: [
		{ variation: 0, weight: 50000 },
		{ variation: 1, weight: 50000 },
		{ variation: 2, weight: 0 },
	],
};

function flagWith(
	config: Partial<LDEnvironmentConfig>,
	values: unknown[] = ['control', 'treatment', 'holdout'],
): LDFlag {
	return {
		name: 'Checkout',
		kind: 'multivariate',
		key: 'checkout',
		variations: values.map((value, i) => ({ _id: `v${i}`, value })),
		defaults: { onVariation: 0, offVariation: 2 },
		environments: {
			production: {
				on: true,
				archived: false,
				targets: [],
				contextTargets: [],
				rules: [],
				fallthrough: { variation: 0 },
				offVariation: 2,
				prerequisites: [],
				_environmentName: 'Production',
				...config,
			},
		},
		tags: [],
		archived: false,
		deprecated: false,
		temporary: false,
	};
}

const rule = (id: string, rollout?: LDRollout) => ({
	_id: id,
	clauses: [],
	trackEvents: false,
	...(rollout ? { rollout } : { variation: 0 }),
});

describe('isPercentageRolloutDifference', () => {
	it('recognizes a default rule rollout', () => {
		const flag = flagWith({ fallthrough: { rollout: fiftyFifty } });
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				{ kind: 'FALLTHROUGH' },
				'treatment',
			),
		).toBe(true);
	});

	it('requires the Datadog value to be served by the rollout', () => {
		const flag = flagWith({ fallthrough: { rollout: fiftyFifty } });
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				{ kind: 'FALLTHROUGH' },
				'holdout',
			),
		).toBe(false);
	});

	it('finds the serving rule by ID before index', () => {
		const flag = flagWith({
			rules: [rule('fixed'), rule('split', fiftyFifty)],
		});
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				{ kind: 'RULE_MATCH', ruleIndex: 0, ruleId: 'split' },
				'treatment',
			),
		).toBe(true);
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				{ kind: 'RULE_MATCH', ruleIndex: 1, ruleId: 'fixed' },
				'treatment',
			),
		).toBe(false);
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				{ kind: 'RULE_MATCH', ruleIndex: 1 },
				'treatment',
			),
		).toBe(true);
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				{ kind: 'RULE_MATCH', ruleIndex: 1, ruleId: 'deleted' },
				'treatment',
			),
		).toBe(false);
	});

	it.each([
		['individual targets', { kind: 'TARGET_MATCH' }, 'production'],
		['an unknown environment', { kind: 'FALLTHROUGH' }, 'staging'],
		['no reason', undefined, 'production'],
	])('ignores %s', (_label, reason, envKey) => {
		const flag = flagWith({ fallthrough: { rollout: fiftyFifty } });
		expect(
			isPercentageRolloutDifference(flag, envKey, reason, 'treatment'),
		).toBe(false);
	});

	it('ignores a rollout that serves a single variation', () => {
		const flag = flagWith({
			fallthrough: {
				rollout: {
					variations: [
						{ variation: 0, weight: 100000 },
						{ variation: 1, weight: 0 },
					],
				},
			},
		});
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				{ kind: 'FALLTHROUGH' },
				'treatment',
			),
		).toBe(false);
	});

	it('matches JSON values as the evaluation table shows them', () => {
		const flag = flagWith({ fallthrough: { rollout: fiftyFifty } }, [
			{ b: 1, a: 2 },
			['x', 'y'],
			null,
		]);
		const fallthrough = { kind: 'FALLTHROUGH' };
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				fallthrough,
				'{"a":2,"b":1}',
			),
		).toBe(true);
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				fallthrough,
				'{"value":["x","y"]}',
			),
		).toBe(true);
	});
});

describe('LaunchDarkly evaluation reasons', () => {
	const detail = {
		value: 'treatment',
		variationIndex: 1,
		reason: {
			kind: 'RULE_MATCH',
			ruleIndex: 1,
			ruleId: 'split',
			inExperiment: false,
		},
	};
	const client = {
		variationDetail: jest.fn(async () => detail),
	} as unknown as LDClient;
	const ddFlags = {
		checkout: { variationValue: 'control', variationType: 'STRING' },
	};

	it('returns the serving rule from basic evaluation', async () => {
		const result = await evaluateLDFlag(
			flagWith({}),
			'user-1',
			{},
			client,
			ddFlags,
			new Set(['checkout']),
		);
		expect(result).toEqual({
			providerResult: 'treatment',
			ddResult: 'control',
			ddStatus: 'assigned',
			reason: { kind: 'RULE_MATCH', ruleIndex: 1, ruleId: 'split' },
		});
	});

	it('returns the serving rule from advanced evaluation', async () => {
		const result = await evaluateLDFlagAdvanced(
			'checkout',
			'STRING',
			'user-1',
			{},
			client,
			ddFlags,
			new Set(['checkout']),
		);
		expect(result).toMatchObject({
			providerStatus: 'found',
			reason: { kind: 'RULE_MATCH', ruleIndex: 1, ruleId: 'split' },
		});
	});
});
