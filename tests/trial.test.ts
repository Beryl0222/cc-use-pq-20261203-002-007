import assert from 'node:assert/strict';
import test from 'node:test';
import { basePolicy, type Policy } from '../src/language/policy.js';
import { classifySlot, interpretTrial, type Trial, type TrialScope } from '../src/semantics/trial.js';
import { bucketOf, qualifyTrial } from '../src/semantics/trial-regression.js';
import type { Sample } from '../src/semantics/sample-metrics.js';

const context = {
    travelers: [{ id: 'child', aliases: ['孩子'] }, { id: 'adult', aliases: ['大人'] }],
    legs: [{ id: 'first', aliases: ['去程'] }, { id: 'second', aliases: ['返程'] }],
};

function makeTrial(over: Partial<Trial['scope']> = {}): Trial {
    return {
        candidate: 'rail-2',
        scope: { legs: over.legs ?? ['first'], topics: over.topics ?? ['quiet'] },
        status: 'active',
        openedAt: '2026-12-04T00:00:00.000Z',
        updatedAt: '2026-12-04T00:00:00.000Z',
        history: [],
    };
}

const reverse: Policy = {
    ...basePolicy,
    version: 'rail-2',
    cues: basePolicy.cues.map(item => item.word === '请不要' ? { ...item, polarity: 'favor' } : item),
};

const zeroLimits = {
    maxContradictedRequests: 0, maxLostLabels: 0, maxLostCitations: 0, maxNewReviews: 0, requiredCohorts: [],
};

test('试用资格只由登记行程与主题决定，与新版是否命中无关', () => {
    const scope: TrialScope = { legs: ['first'], topics: ['quiet'] };
    assert.equal(classifySlot('quiet', 'first', scope), 'trial');
    assert.equal(classifySlot('quiet', 'second', scope), 'base');
    assert.equal(classifySlot('window', 'first', scope), 'base');
    assert.equal(classifySlot('quiet', '*', scope), 'cross');
});

test('同一条留言两段行程分别走新版与旧版，互不覆盖', () => {
    const text = '孩子去程请不要静音车厢。孩子返程请不要静音车厢。';
    const result = interpretTrial(text, basePolicy, reverse, makeTrial(), context);
    const first = result.decisions.find(item => item.key === 'quiet/child/first')!;
    const second = result.decisions.find(item => item.key === 'quiet/child/second')!;
    assert.equal(first.status, 'usable');
    assert.equal(first.provenance, 'trial');
    assert.equal(first.primary?.polarity, 'favor');
    assert.equal(first.primary?.policyVersion, 'rail-2');
    assert.equal(second.status, 'usable');
    assert.equal(second.provenance, 'base');
    assert.equal(second.primary?.polarity, 'avoid');
    assert.equal(second.primary?.policyVersion, 'rail-1');
    assert.equal(result.resolution.mode, 'trial');
});

test('每个判读带双版本回查痕迹，标明选了哪版及原文', () => {
    const text = '孩子去程请不要静音车厢。';
    const result = interpretTrial(text, basePolicy, reverse, makeTrial(), context);
    const decision = result.decisions[0];
    assert.equal(decision.trace?.length, 2);
    const selected = decision.trace!.find(item => item.selected)!;
    const ignored = decision.trace!.find(item => !item.selected)!;
    assert.equal(selected.policyVersion, 'rail-2');
    assert.equal(ignored.policyVersion, 'rail-1');
    assert.ok(selected.evidence.some(item => item.text.includes('静音车厢')));
});

test('只有新版能识别的词落在试用范围外时保留复核，不反推资格', () => {
    const candidate: Policy = {
        ...basePolicy, version: 'rail-2',
        topics: [...basePolicy.topics, { word: '隔音舱', topic: 'quiet' }],
    };
    const result = interpretTrial('孩子返程想要隔音舱', basePolicy, candidate, makeTrial(), context);
    const decision = result.decisions.find(item => item.leg === 'second')!;
    assert.equal(decision.status, 'review');
    assert.equal(decision.reason, 'trial_term_outside_scope');
    assert.ok(result.notices.some(item => item.code === 'trial_term_outside_scope'));
});

test('未点名行程的跨范围别名在两版下都保留复核', () => {
    const result = interpretTrial('孩子请不要静音车厢', basePolicy, reverse, makeTrial(), context);
    assert.ok(result.decisions.length > 0);
    assert.ok(result.decisions.every(item => item.status === 'review'));
    assert.ok(result.decisions.every(item => item.reason === 'cross_scope_alias'));
    assert.ok(result.notices.some(item => item.code === 'trial_cross_scope_alias'));
});

test('长短词互相遮挡时相关解释保留复核并定位原文', () => {
    const candidate: Policy = {
        ...basePolicy, version: 'rail-2',
        topics: [...basePolicy.topics.filter(item => item.word !== '静音车厢'),
            { word: '静音车', topic: 'quiet' }],
    };
    const result = interpretTrial('孩子去程请不要静音车厢', basePolicy, candidate, makeTrial(), context);
    const decision = result.decisions.find(item => item.leg === 'first')!;
    assert.equal(decision.status, 'review');
    assert.equal(decision.reason, 'term_shadow');
    const notice = result.notices.find(item => item.code === 'trial_term_shadow')!;
    assert.equal(notice.evidence?.text, '静音车厢');
});

test('显式两段行程意思证据相互支持时可交接，反转时各走各版', () => {
    const text = '孩子去程请不要静音车厢，孩子返程请不要静音车厢';
    const aligned = interpretTrial(text, basePolicy, basePolicy, makeTrial(), context);
    assert.ok(aligned.decisions.every(item => item.status === 'usable'));
    const conflicted = interpretTrial(text, basePolicy, reverse, makeTrial(), context);
    const first = conflicted.decisions.find(item => item.leg === 'first')!;
    const second = conflicted.decisions.find(item => item.leg === 'second')!;
    assert.equal(first.primary?.polarity, 'favor');
    assert.equal(second.primary?.polarity, 'avoid');
});

test('回归分桶：跨范围语料同一标注只进一个桶，旧版正确不抵消新版反转', () => {
    const scope: TrialScope = { legs: ['first'], topics: ['quiet'] };
    const inTrial: Sample = {
        id: 'in', text: '孩子去程请不要静音车厢', context,
        expected: [{ topic: 'quiet', traveler: 'child', leg: 'first', polarity: 'avoid', evidenceText: '静音车厢' }],
    };
    const outTrial: Sample = {
        id: 'out', text: '孩子返程请不要静音车厢', context,
        expected: [{ topic: 'quiet', traveler: 'child', leg: 'second', polarity: 'avoid', evidenceText: '静音车厢' }],
    };
    assert.equal(bucketOf('quiet/child/first', context, scope), 'trial');
    assert.equal(bucketOf('quiet/child/second', context, scope), 'base');
    const result = qualifyTrial(basePolicy, reverse,
        [{ id: 'group', samples: [inTrial, outTrial] }], scope, zeroLimits);
    // 范围内反转计入试用桶，范围外反转留在旧版桶；两者各自独立，互不抵消
    assert.equal(result.buckets.trial.totals.contradicted, 1);
    assert.equal(result.buckets.base.totals.contradicted, 1);
    assert.deepEqual(result.buckets.trial.distinctSamples, ['in']);
    assert.deepEqual(result.buckets.base.distinctSamples, ['out']);
    assert.equal(new Set(result.perSample.map(row => row.id)).size, result.perSample.length);
});

test('回归分桶：一条跨范围语料的同一标注不会在两版重复计数', () => {
    const scope: TrialScope = { legs: ['first'], topics: ['quiet'] };
    const cross: Sample = {
        id: 'cross-msg', text: '孩子请不要静音车厢', context,
        expected: [{ topic: 'quiet', traveler: 'child', leg: '*', polarity: 'avoid', evidenceText: '静音车厢' }],
    };
    assert.equal(bucketOf('quiet/child/*', context, scope), 'cross');
    const result = qualifyTrial(basePolicy, reverse, [{ id: 'g', samples: [cross] }], scope,
        { maxContradictedRequests: 9, maxLostLabels: 9, maxLostCitations: 9, maxNewReviews: 9, requiredCohorts: [] });
    const totalEvents = Object.values(result.buckets).reduce((sum, bucket) =>
        sum + Object.values(bucket.totals).reduce((a, b) => a + b, 0), 0);
    assert.equal(totalEvents, result.perSample[0].events.length);
    assert.equal(result.buckets.base.totals.contradicted, 0);
});

test('同句两版把同主题候选解析到不同行程时保留范围分歧复核', () => {
    // 新版把“静音包厢”识别为静音诉求；旧版只认出后半句的静音车厢，
    // 两版在同一句对同一主题覆盖的行程集合不同。
    const candidate: Policy = {
        ...basePolicy, version: 'rail-2',
        topics: [...basePolicy.topics, { word: '静音包厢', topic: 'quiet' }],
    };
    const text = '孩子去程想要静音包厢，返程请不要静音车厢';
    const result = interpretTrial(text, basePolicy, candidate, makeTrial(), context);
    const reasons = result.decisions.map(item => item.reason);
    assert.ok(
        result.notices.some(item => item.code === 'trial_term_shadow')
        || reasons.includes('term_shadow') || reasons.includes('scope_disagreement'),
        '跨范围的词形或范围分歧应保留复核',
    );
    assert.ok(result.decisions.some(item => item.status === 'review'));
});

test('范围外主题始终走旧版，不被候选词表影响', () => {
    // 试用只覆盖 quiet；window 主题即便候选词表改了态度也不生效
    const windowReverse: Policy = {
        ...basePolicy, version: 'rail-2',
        cues: basePolicy.cues.map(item => item.word === '希望' ? { ...item, polarity: 'avoid' } : item),
    };
    const result = interpretTrial('孩子去程希望靠窗', basePolicy, windowReverse, makeTrial(), context);
    const decision = result.decisions.find(item => item.topic === 'window')!;
    assert.equal(decision.provenance, 'base');
    assert.equal(decision.primary?.polarity, 'favor');
    assert.equal(decision.primary?.policyVersion, 'rail-1');
});
