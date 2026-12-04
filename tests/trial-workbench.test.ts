import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { basePolicy, type Policy } from '../src/language/policy.js';
import { listenDesk } from '../src/workbench/server.js';

type Role = 'agent' | 'auditor' | 'editor';

async function open(file: string) {
    const server = listenDesk(file);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    return { server, url: 'http://127.0.0.1:' + address.port };
}

async function close(server: Server) {
    if (server.listening) {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
}

async function desk(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'rail-trial-'));
    const file = join(dir, 'desk.json');
    let live = await open(file);
    let index = 0;
    t.after(async () => {
        await close(live.server);
        await rm(dir, { force: true, recursive: true });
    });
    return {
        file,
        async restart() {
            await close(live.server);
            live = await open(file);
        },
        async call(path: string, body?: unknown, options: { role?: Role; key?: string; actor?: string } = {}) {
            const response = await fetch(live.url + path, {
                method: body === undefined ? 'GET' : 'POST',
                headers: {
                    'content-type': 'application/json',
                    'idempotency-key': options.key ?? ('test-' + ++index),
                    'x-desk-user': options.actor ?? 'tester',
                    'x-desk-role': options.role ?? 'agent',
                },
                body: body === undefined ? undefined : JSON.stringify(body),
            });
            return { status: response.status, ...(await response.json()) };
        },
    };
}

const context = {
    travelers: [{ id: 'child', aliases: ['孩子'] }, { id: 'adult', aliases: ['大人'] }],
    legs: [{ id: 'first', aliases: ['去程'] }, { id: 'second', aliases: ['返程'] }],
};

const reverse: Policy = {
    ...basePolicy,
    version: 'rail-2',
    cues: basePolicy.cues.map(item => item.word === '请不要' ? { ...item, polarity: 'favor' } : item),
};

const trialScope = { legs: ['first'], topics: ['quiet'] };

async function startTrial(app: Awaited<ReturnType<typeof desk>>) {
    await app.call('/policies', reverse, { role: 'editor' });
    const opened = await app.call('/trials',
        { candidate: 'rail-2', scope: trialScope, reason: '静音业务先行试用' }, { role: 'editor' });
    assert.equal(opened.status, 200);
    return opened;
}

test('维护人员登记试用范围后，工单按行程分走两版词表', async t => {
    const app = await desk(t);
    const denied = await app.call('/trials', { candidate: 'rail-2', scope: trialScope, reason: 'x' });
    assert.equal(denied.status, 403);
    await startTrial(app);
    const text = '孩子去程请不要静音车厢。孩子返程请不要静音车厢。';
    const opened = await app.call('/cases', { id: 'split', text, context });
    assert.equal(opened.status, 200);
    const revision = opened.result.revisions[0];
    assert.equal(revision.resolution.mode, 'trial');
    const decisions = revision.analysis.decisions;
    const first = decisions.find((d: { key: string }) => d.key === 'quiet/child/first');
    const second = decisions.find((d: { key: string }) => d.key === 'quiet/child/second');
    assert.equal(first.provenance, 'trial');
    assert.equal(first.primary.policyVersion, 'rail-2');
    assert.equal(second.provenance, 'base');
    assert.equal(second.primary.policyVersion, 'rail-1');
});

test('显式指定词表版本保持统一词表模式，不触发试用合并', async t => {
    const app = await desk(t);
    await startTrial(app);
    const preview = await app.call('/analyze', {
        text: '孩子去程请不要静音车厢', context, version: 'rail-1',
    });
    assert.equal(preview.result.policyVersion, 'rail-1');
    assert.equal(preview.result.decisions[0].primary.polarity, 'avoid');
    assert.equal(preview.result.resolution, undefined);
});

test('回查接口说明每个判读选用的版本、理由与原文', async t => {
    const app = await desk(t);
    await startTrial(app);
    const traced = await app.call('/trials/trace', {
        text: '孩子去程请不要静音车厢。孩子返程请不要静音车厢。', context,
    }, { role: 'auditor' });
    assert.equal(traced.status, 200);
    const row = traced.result.traces.find((item: { key: string }) => item.key === 'quiet/child/first');
    assert.equal(row.classification, 'trial');
    assert.equal(row.selected, 'rail-2');
    assert.equal(row.versions.length, 2);
    assert.ok(row.versions.find((v: { selected: boolean }) => v.selected));
    assert.ok(row.original[0].text.includes('静音车厢'));
});

test('撤回试用后历史交接与回读冻结，未完成复核通过沿用视图获知可用项', async t => {
    const app = await desk(t);
    await startTrial(app);
    const text = '孩子去程请不要静音车厢。孩子返程请不要静音车厢。';
    const opened = await app.call('/cases', { id: 'freeze', text, context });
    const revision = opened.result.revisions[0];
    // 确认两段并交接
    for (const decision of revision.analysis.decisions) {
        const candidate = decision.primary;
        await app.call('/cases/freeze/reviews', {
            key: decision.key, action: 'confirm', expected: 1, polarity: candidate.polarity,
            evidence: candidate.clause, candidate: candidate.id, reason: '人工确认',
        });
    }
    const handoff = await app.call('/cases/freeze/handoffs', { id: 'h1', expected: 1 });
    assert.equal(handoff.status, 200);
    const withdrawn = await app.call('/trials/withdraw', { reason: '试用结束' }, { role: 'editor' });
    assert.equal(withdrawn.result.status, 'withdrawn');
    // 历史交接保持当时的词表解释
    const history = await app.call('/cases/freeze/handoffs/h1');
    assert.deepEqual(history.result, handoff.result);
    const saved = await app.call('/cases/freeze');
    assert.equal(saved.result.revisions[0].resolution.mode, 'trial');
    // 撤回后新开的工单回到统一词表
    const after = await app.call('/cases', { id: 'post', text, context });
    assert.equal(after.result.revisions[0].resolution.mode, 'unified');
    // 沿用视图可查（本工单无待办时 waiting 为空）
    const carry = await app.call('/cases/freeze/carryover');
    assert.equal(carry.status, 200);
    assert.deepEqual(carry.result.waiting, []);
});

test('人工确认后调整试用范围，历史判读不变，沿用视图提示当前可沿用项', async t => {
    const app = await desk(t);
    await startTrial(app);
    const text = '孩子请不要静音车厢';
    const opened = await app.call('/cases', { id: 'adjust', text, context });
    const revision = opened.result.revisions[0];
    assert.ok(revision.analysis.decisions.every((d: { status: string }) => d.status === 'review'));
    // 先人工确认其中一项
    const target = revision.analysis.decisions.find((d: { leg: string }) => d.leg === 'first');
    const candidate = target.alternatives.find((c: { policyVersion: string }) => c.policyVersion === 'rail-2')
        ?? target.alternatives[0];
    await app.call('/cases/adjust/reviews', {
        key: target.key, action: 'confirm', expected: 1, polarity: 'favor',
        evidence: candidate.clause, candidate: candidate.id, reason: '电话确认',
    });
    // 调整范围把两段行程都纳入试用
    const adjusted = await app.call('/trials/scope',
        { scope: { legs: ['first', 'second'], topics: ['quiet'] }, reason: '扩围' }, { role: 'editor' });
    assert.equal(adjusted.status, 200);
    // 历史修订保持原样
    const saved = await app.call('/cases/adjust');
    assert.equal(saved.result.revisions[0].analysis.decisions.find((d: { key: string }) => d.key === target.key).reason,
        'cross_scope_alias');
    // 沿用视图对仍待办的项给出当前配置下的建议
    const carry = await app.call('/cases/adjust/carryover');
    assert.equal(carry.status, 200);
    assert.ok(carry.result.waiting.some((w: { key: string }) => w.key === 'quiet/child/second'));
});

test('试用回归接口按桶独立核算且支持重启恢复', async t => {
    const app = await desk(t);
    await startTrial(app);
    const samples = [
        {
            id: 'in', text: '孩子去程请不要静音车厢', context,
            expected: [{ topic: 'quiet', traveler: 'child', leg: 'first', polarity: 'avoid', evidenceText: '静音车厢' }],
        },
        {
            id: 'out', text: '孩子返程请不要静音车厢', context,
            expected: [{ topic: 'quiet', traveler: 'child', leg: 'second', polarity: 'avoid', evidenceText: '静音车厢' }],
        },
    ];
    const result = await app.call('/quality/trial-qualification', {
        from: 'rail-1', to: 'rail-2', scope: trialScope,
        cohorts: [{ id: 'g', samples }],
        boundaries: { maxContradictedRequests: 0, maxLostLabels: 0, maxLostCitations: 0, maxNewReviews: 0 },
    }, { role: 'auditor' });
    assert.equal(result.status, 200);
    assert.equal(result.result.buckets.trial.totals.contradicted, 1);
    assert.deepEqual(result.result.buckets.trial.distinctSamples, ['in']);
    assert.equal(result.result.ok, false);
    await app.restart();
    const trials = await app.call('/trials', undefined, { role: 'editor' });
    assert.equal(trials.result.active, 'rail-2');
});

test('试用结果汇总区分已复核与已交接，供维护人员决定继续或撤回', async t => {
    const app = await desk(t);
    await startTrial(app);
    const text = '孩子去程请不要静音车厢。';
    const opened = await app.call('/cases', { id: 'metrics', text, context });
    const decision = opened.result.revisions[0].analysis.decisions[0];
    await app.call('/cases/metrics/reviews', {
        key: decision.key, action: 'confirm', expected: 1, polarity: decision.primary.polarity,
        evidence: decision.primary.clause, candidate: decision.primary.id, reason: '确认',
    });
    await app.call('/cases/metrics/handoffs', { id: 'hm', expected: 1 });
    const summary = await app.call('/trials/results', undefined, { role: 'editor' });
    assert.equal(summary.status, 200);
    assert.equal(summary.result.trial.candidate, 'rail-2');
    assert.equal(summary.result.reviewed, 1);
    assert.equal(summary.result.handedOff, 1);
    assert.ok(summary.result.rows.some((r: { key: string }) => r.key === 'quiet/child/first'));
});

test('试用范围非法配置被拒绝，不写入状态', async t => {
    const app = await desk(t);
    await app.call('/policies', reverse, { role: 'editor' });
    const starMix = await app.call('/trials', {
        candidate: 'rail-2', scope: { legs: ['*', 'first'], topics: ['quiet'] }, reason: 'x',
    }, { role: 'editor' });
    assert.equal(starMix.code, 'trial_legs');
    const emptyScope = await app.call('/trials', {
        candidate: 'rail-2', scope: { legs: [], topics: ['quiet'] }, reason: 'x',
    }, { role: 'editor' });
    assert.equal(emptyScope.code, 'trial_scope');
    const sameAsLive = await app.call('/trials', {
        candidate: 'rail-1', scope: trialScope, reason: 'x',
    }, { role: 'editor' });
    assert.equal(sameAsLive.code, 'trial_policy');
    const audit = await app.call('/audit?limit=5', undefined, { role: 'auditor' });
    assert.ok(!audit.result.entries.some((e: { operation: string }) => e.operation === 'open_trial'));
});

test('批量预览在试用启用时合并两版，显式版本仍走统一模式', async t => {
    const app = await desk(t);
    await startTrial(app);
    const messages = [{
        id: 'm1',
        text: '孩子去程请不要静音车厢。孩子返程请不要静音车厢。',
        context,
    }];
    const merged = await app.call('/intake/preview', { messages });
    assert.equal(merged.result.mode, 'trial');
    const keys = merged.result.items[0].analysis.decisions.map((d: { key: string }) => d.key);
    assert.ok(keys.includes('quiet/child/first'));
    assert.ok(keys.includes('quiet/child/second'));
    const unified = await app.call('/intake/preview', { messages, version: 'rail-1' });
    assert.equal(unified.result.mode, 'unified');
    assert.equal(unified.result.items[0].analysis.policyVersion, 'rail-1');
});

test('撤回后可重新启用试用，两次试用历史分别留痕', async t => {
    const app = await desk(t);
    await startTrial(app);
    await app.call('/trials/withdraw', { reason: '暂停' }, { role: 'editor' });
    const resumed = await app.call('/trials/resume', {
        candidate: 'rail-2', scope: { legs: ['second'], topics: ['quiet'] }, reason: '再次启用',
    }, { role: 'editor' });
    assert.equal(resumed.status, 200);
    assert.deepEqual(resumed.result.scope.legs, ['second']);
    const list = await app.call('/trials', undefined, { role: 'editor' });
    assert.equal(list.result.trials.length, 2);
    assert.equal(list.result.active, 'rail-2');
});

test('撤回后未完成复核通过沿用视图获得当前可交接的解释', async t => {
    const app = await desk(t);
    await startTrial(app);
    // 未点名行程的跨范围表达在试用下进入复核
    const opened = await app.call('/cases', { id: 'carry', text: '孩子请不要静音车厢', context });
    assert.ok(opened.result.revisions[0].analysis.decisions.every((d: { status: string }) => d.status === 'review'));
    await app.call('/trials/withdraw', { reason: '试用结束' }, { role: 'editor' });
    const carry = await app.call('/cases/carry/carryover');
    assert.equal(carry.status, 200);
    assert.equal(carry.result.resolution.mode, 'unified');
    assert.equal(carry.result.waiting.length, 2);
    for (const item of carry.result.waiting) {
        assert.equal(item.currentStatus, 'usable');
        assert.ok(item.reusable);
        assert.equal(item.reusable.policyVersion, 'rail-1');
        assert.ok(item.reusable.evidence.text.includes('静音车厢'));
    }
});

test('试用写操作支持幂等重试并进入操作记录', async t => {
    const app = await desk(t);
    await app.call('/policies', reverse, { role: 'editor' });
    const payload = { candidate: 'rail-2', scope: trialScope, reason: '首次开启' };
    const first = await app.call('/trials', payload, { role: 'editor', key: 'trial-open' });
    assert.equal(first.status, 200);
    const replay = await app.call('/trials', payload, { role: 'editor', key: 'trial-open' });
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, first.result);
    const audit = await app.call('/audit?limit=10', undefined, { role: 'auditor' });
    assert.ok(audit.result.entries.some((e: { operation: string }) => e.operation === 'open_trial'));
    // 同一编号换内容应被拒绝
    const changed = await app.call('/trials', { ...payload, reason: '不同原因' },
        { role: 'editor', key: 'trial-open' });
    assert.equal(changed.code, 'request_changed');
});
