import { compareStrings, invalid, sortedUnique, type Context, type Topic } from '../types.js';
import { auditSample, type Boundaries, type Cohort } from './regression.js';
import type { Sample } from './sample-metrics.js';
import type { Policy } from '../language/policy.js';
import { classifySlot, type SlotKind, type TrialScope } from './trial.js';
import { slotKey } from './scopes.js';

type Change = 'contradicted' | 'lost_label' | 'lost_citation' | 'new_review' | 'recovered_label';
const bucketNames: SlotKind[] = ['trial', 'cross', 'base'];

type KeyTriple = { topic: Topic; traveler: string; leg: string; key: string };

function parseKey(key: string): KeyTriple {
    const [topic, traveler, leg] = key.split('/');
    return { topic: topic as Topic, traveler, leg, key };
}

/** 一个标注只按其登记对象归入一个桶，跨范围语料不会在两版中重复计数。 */
export function bucketOf(key: string, context: Context, scope: TrialScope): SlotKind {
    const parsed = parseKey(key);
    if (!scope.topics.includes(parsed.topic)) {
        return 'base';
    }
    if (scope.legs.includes('*') || parsed.leg === '*') {
        return classifySlot(parsed.topic, parsed.leg, scope);
    }
    const known = context.legs.some(item => item.id === parsed.leg);
    if (!known) {
        return 'cross';
    }
    return scope.legs.includes(parsed.leg) ? 'trial' : 'base';
}

function emptyCounters(): Record<Change, number> {
    return { contradicted: 0, lost_label: 0, lost_citation: 0, new_review: 0, recovered_label: 0 };
}

function checkLimits(boundaries: Boundaries) {
    const limits: [Change, number][] = [
        ['contradicted', boundaries.maxContradictedRequests],
        ['lost_label', boundaries.maxLostLabels],
        ['lost_citation', boundaries.maxLostCitations],
        ['new_review', boundaries.maxNewReviews],
    ];
    if (limits.some(([, limit]) => !Number.isSafeInteger(limit) || limit < 0)) {
        invalid('qualification_limit', '允许的退化数量应是非负整数');
    }
    return limits;
}

export interface TrialQualification {
    from: string;
    to: string;
    scope: TrialScope;
    ok: boolean;
    buckets: Record<SlotKind, {
        totals: Record<Change, number>;
        distinctSamples: string[];
        exceeded: { kind: Change; maximum: number; actual: number; samples: string[] }[];
    }>;
    perSample: { id: string; bucket: SlotKind; events: { kind: Change; key: string; before?: string; after?: string }[] }[];
    omittedCohorts: string[];
}

/**
 * 试用词表的回归单独核算：
 * - 试用桶只统计落在维护人员登记范围内的标注；
 * - 旧版桶的正确结果不会抵消试用范围内的反转；
 * - 跨范围语料中的同一个标注只进入一个桶，绝不重复计数。
 */
export function qualifyTrial(baseline: Policy, proposal: Policy, cohorts: Cohort[],
    scope: TrialScope, boundaries: Boundaries): TrialQualification {
    const limits = checkLimits(boundaries);
    const existing = new Set<string>();
    const samples = new Map<string, Sample>();
    const sampleCohort = new Map<string, string>();
    for (const cohort of cohorts) {
        if (existing.has(cohort.id) || !cohort.samples.length) {
            invalid('qualification_cohort', '语料分组必须唯一且含有样本');
        }
        existing.add(cohort.id);
        for (const sample of cohort.samples) {
            if (samples.has(sample.id)) {
                invalid('qualification_sample', '同一个样本不能重复计入不同分组：' + sample.id);
            }
            samples.set(sample.id, sample);
            sampleCohort.set(sample.id, cohort.id);
        }
    }
    const omitted = sortedUnique(boundaries.requiredCohorts.filter(id => !existing.has(id)));

    const buckets = Object.fromEntries(bucketNames.map(name => [name, {
        totals: emptyCounters(),
        samples: new Map<string, Set<Change>>(),
        events: [] as TrialQualification['perSample'][number]['events'],
    }])) as Record<SlotKind, {
        totals: Record<Change, number>;
        samples: Map<string, Set<Change>>;
        events: TrialQualification['perSample'][number]['events'];
    }>;
    const perSample: TrialQualification['perSample'] = [];

    for (const cohort of cohorts) {
        for (const sample of cohort.samples) {
            const audited = auditSample(baseline, proposal, sample);
            const primaryBucket = sample.expected.length
                ? bucketOf(slotKey(sample.expected[0].topic, sample.expected[0].traveler, sample.expected[0].leg),
                    sample.context, scope)
                : 'base';
            const chosen = audited.events.length
                ? bucketOf(audited.events[0].key, sample.context, scope)
                : primaryBucket;
            const seen = new Map<string, Change>();
            const rows: TrialQualification['perSample'][number]['events'] = [];
            for (const event of audited.events) {
                // 同一标注同一变化类型只计一次，避免一条跨范围语料被两版重复计算。
                const identity = event.kind + '/' + event.key;
                if (seen.has(identity)) {
                    continue;
                }
                seen.set(identity, event.kind);
                buckets[chosen].totals[event.kind] += 1;
                const set = buckets[chosen].samples.get(sample.id) ?? new Set<Change>();
                set.add(event.kind);
                buckets[chosen].samples.set(sample.id, set);
                rows.push({ kind: event.kind, key: event.key, before: event.before, after: event.after });
            }
            perSample.push({ id: sample.id, bucket: chosen, events: rows });
        }
    }

    const result = Object.fromEntries(bucketNames.map(name => {
        const bucket = buckets[name];
        const exceeded = limits.flatMap(([kind, maximum]) =>
            bucket.totals[kind] > maximum
                ? [{
                    kind, maximum, actual: bucket.totals[kind],
                    samples: [...bucket.samples.entries()].filter(([, set]) => set.has(kind))
                        .map(([id]) => id).sort(compareStrings),
                }]
                : []);
        return [name, {
            totals: bucket.totals,
            distinctSamples: [...bucket.samples.keys()].sort(compareStrings),
            exceeded,
        }];
    })) as TrialQualification['buckets'];

    const ok = !omitted.length && bucketNames.every(name => result[name].exceeded.length === 0);
    return {
        from: baseline.version,
        to: proposal.version,
        scope: structuredClone(scope),
        ok,
        buckets: result,
        perSample: perSample.sort((a, b) => compareStrings(a.id, b.id)),
        omittedCohorts: omitted,
    };
}
