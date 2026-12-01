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
	const fallthroughKey = 'checkout-production-fallthrough';

	it('recognizes a default rule rollout', () => {
		const flag = flagWith({ fallthrough: { rollout: fiftyFifty } });
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				{ kind: 'FALLTHROUGH' },
				'treatment',
				fallthroughKey,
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
				fallthroughKey,
			),
		).toBe(false);
	});

	it('requires Datadog to serve the allocation migrated from the rollout', () => {
		// LaunchDarkly's rule served the rollout, but Datadog's targeting didn't
		// match and served the default rule instead: real drift, not bucketing.
		const flag = flagWith(
			{ rules: [rule('split', fiftyFifty)], fallthrough: { variation: 0 } },
			[false, true],
		);
		const reason = { kind: 'RULE_MATCH', ruleIndex: 0, ruleId: 'split' };
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				reason,
				'false',
				fallthroughKey,
			),
		).toBe(false);
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				reason,
				'false',
				'checkout-production-rule-0',
			),
		).toBe(true);
		// A renamed Datadog flag keeps the allocation suffix.
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				reason,
				'false',
				'mobile-checkout-production-rule-0',
			),
		).toBe(true);
	});

	it('ignores a Datadog assignment without an allocation key', () => {
		const flag = flagWith({ fallthrough: { rollout: fiftyFifty } });
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				{ kind: 'FALLTHROUGH' },
				'treatment',
				undefined,
			),
		).toBe(false);
	});

	it('finds the serving rule by ID before index', () => {
		const flag = flagWith({
			rules: [rule('fixed'), rule('split', fiftyFifty)],
		});
		const ruleOne = 'checkout-production-rule-1';
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				{ kind: 'RULE_MATCH', ruleIndex: 0, ruleId: 'split' },
				'treatment',
				ruleOne,
			),
		).toBe(true);
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				{ kind: 'RULE_MATCH', ruleIndex: 1, ruleId: 'fixed' },
				'treatment',
				ruleOne,
			),
		).toBe(false);
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				{ kind: 'RULE_MATCH', ruleIndex: 1 },
				'treatment',
				ruleOne,
			),
		).toBe(true);
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				{ kind: 'RULE_MATCH', ruleIndex: 1, ruleId: 'deleted' },
				'treatment',
				ruleOne,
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
			isPercentageRolloutDifference(
				flag,
				envKey,
				reason,
				'treatment',
				fallthroughKey,
			),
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
				fallthroughKey,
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
				fallthroughKey,
			),
		).toBe(true);
		expect(
			isPercentageRolloutDifference(
				flag,
				'production',
				fallthrough,
				'{"value":["x","y"]}',
				fallthroughKey,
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
		checkout: {
			variationValue: 'control',
			variationType: 'STRING',
			allocationKey: 'checkout-production-rule-1',
		},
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
			ddAllocationKey: 'checkout-production-rule-1',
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
			ddAllocationKey: 'checkout-production-rule-1',
		});
	});
});
