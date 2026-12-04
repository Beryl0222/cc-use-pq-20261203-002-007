import { compareStrings, sortedUnique, type Analysis, type Candidate, type Context, type Decision, type Evidence, type Notice, type Span, type Topic } from '../types.js';
import { normalize, source } from '../language/normalization.js';
import { compile } from '../language/lexicon.js';
import { interpret } from './interpret.js';
import { slotKey, targetIds } from './scopes.js';
import type { Policy } from '../language/policy.js';

export type SlotKind = 'trial' | 'base' | 'cross';

export interface TrialScope {
    legs: string[];
    topics: Topic[];
}

export interface TrialChange {
    at: string;
    actor: string;
    action: 'open' | 'scope' | 'withdraw' | 'resume';
    scope: TrialScope;
    reason: string;
}

export interface Trial {
    candidate: string;
    scope: TrialScope;
    status: 'active' | 'withdrawn';
    openedAt: string;
    updatedAt: string;
    history: TrialChange[];
}

export interface ResolutionSnapshot {
    mode: 'unified' | 'trial';
    live: string;
    trial?: {
        candidate: string;
        scope: TrialScope;
        status: Trial['status'];
        openedAt: string;
        updatedAt: string;
    };
}

export function classifyTopic(topic: Topic, scope: TrialScope): boolean {
    return scope.topics.includes(topic);
}

/** 试用资格只由维护人员登记的行程与主题决定，与词表是否命中无关。 */
export function classifySlot(topic: Topic, leg: string, scope: TrialScope): SlotKind {
    const topicIn = classifyTopic(topic, scope);
    if (!topicIn) {
        return 'base';
    }
    if (scope.legs.includes('*')) {
        return 'trial';
    }
    if (leg === '*') {
        return 'cross';
    }
    return scope.legs.includes(leg) ? 'trial' : 'base';
}

function spanKey(span: Span): string {
    return span.start + ':' + span.end;
}

function uniqueEvidence(candidates: Candidate[]): Evidence[] {
    const map = new Map<string, Evidence>();
    for (const candidate of candidates) {
        for (const { evidence } of candidate.findings) {
            map.set(spanKey(evidence), evidence);
        }
    }
    return [...map.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

function directCandidates(analysis: Analysis): Candidate[] {
    return analysis.candidates.filter(candidate => candidate.source === 'direct' && candidate.tier !== 'context');
}

function remap(candidate: Candidate, prefix: string, map: Map<string, string>): Candidate {
    const nextId = prefix + candidate.id;
    map.set(candidate.id, nextId);
    return { ...candidate, id: nextId };
}

function affectedSlots(candidate: Candidate, context: Context): string[] {
    const travelers = targetIds(context, candidate.travelers, 'travelers');
    const legs = targetIds(context, candidate.legs, 'legs');
    const keys: string[] = [];
    for (const traveler of travelers) {
        for (const leg of legs) {
            keys.push(slotKey(candidate.topic, traveler, leg));
        }
    }
    return keys;
}

/** 跨范围别名：未点名具体行程（*）的候选经别名展开后同时落到试用与非试用行程。 */
function crossAliases(base: Analysis, trial: Analysis, context: Context, scope: TrialScope,
    hazards: Map<string, Set<string>>, notices: Notice[]) {
    const seen = new Set<string>();
    for (const [label, analysis] of [['base', base], ['trial', trial]] as const) {
        for (const candidate of directCandidates(analysis)) {
            if (!classifyTopic(candidate.topic, scope) || !candidate.legs.includes('*')) {
                continue;
            }
            const legs = targetIds(context, candidate.legs, 'legs');
            const kinds = new Set(legs.map(leg => classifySlot(candidate.topic, leg, scope)));
            if (kinds.has('trial') && (kinds.has('base') || kinds.has('cross'))) {
                const keys = affectedSlots(candidate, context);
                const identity = label + '/' + candidate.id;
                if (!seen.has(identity)) {
                    seen.add(identity);
                    notices.push({
                        code: 'trial_cross_scope_alias',
                        detail: '同一称呼或别名同时覆盖试用行程与非试用行程，两套词表的解释均保留待复核',
                        evidence: candidate.clause,
                    });
                }
                for (const key of keys) {
                    if (!hazards.has(key)) {
                        hazards.set(key, new Set());
                    }
                    hazards.get(key)!.add('cross_scope_alias');
                }
            }
        }
    }
}

/** 长短词互相遮挡：两个词表对同一原文区间切出不同用语。 */
function termShadows(original: string, baseline: Policy, proposal: Policy, context: Context,
    base: Analysis, trial: Analysis, hazards: Map<string, Set<string>>, notices: Notice[]) {
    const document = normalize(original);
    const normalized = document.text;
    const baseTokens = compile(baseline, context).scan(normalized);
    const trialTokens = compile(proposal, context).scan(normalized);
    const semantic = (kind: string) => kind === 'topic' || kind === 'cue';
    const left = baseTokens.filter(token => semantic(token.kind));
    const right = trialTokens.filter(token => semantic(token.kind));
    const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;
    const spans: { span: Span; word: string; kind: string }[] = [];
    for (const token of left) {
        // 旧版用语必须在新版里有同类且区间重叠的对应项；纯新增词没有遮挡对象。
        const rival = right.find(other => other.kind === token.kind && overlaps(token, other));
        if (!rival) {
            continue;
        }
        const same = rival.start === token.start && rival.end === token.end
            && normalized.slice(rival.start, rival.end) === normalized.slice(token.start, token.end);
        if (!same) {
            spans.push({ span: { start: token.start, end: token.end }, word: normalized.slice(token.start, token.end), kind: token.kind });
        }
    }
    if (!spans.length) {
        return;
    }
    const mark = (analysis: Analysis) => {
        const keys = new Set<string>();
        for (const candidate of directCandidates(analysis)) {
            const hit = candidate.findings.some(finding =>
                (finding.kind === 'topic' || finding.kind === 'cue')
                && spans.some(item => overlaps(item.span, finding.evidence)));
            if (hit) {
                for (const key of affectedSlots(candidate, context)) {
                    keys.add(key);
                }
            }
        }
        return keys;
    };
    const touched = new Set<string>([...mark(base), ...mark(trial)]);
    if (!touched.size) {
        return;
    }
    for (const item of spans) {
        notices.push({
            code: 'trial_term_shadow',
            detail: '新版与旧版用语在同一原文处长短不一致，存在互相遮挡，相关解释保留待复核',
            evidence: source(document, item.span),
        });
    }
    for (const key of touched) {
        if (!hazards.has(key)) {
            hazards.set(key, new Set());
        }
        hazards.get(key)!.add('term_shadow');
    }
}

/** 同一句中两套词表对同一席位表述所指范围得出不同结论。 */
function scopeDisagreements(base: Analysis, trial: Analysis, context: Context, scope: TrialScope,
    hazards: Map<string, Set<string>>, notices: Notice[]) {
    const clauses = (analysis: Analysis) => {
        const map = new Map<string, Candidate[]>();
        for (const candidate of directCandidates(analysis)) {
            const key = spanKey(candidate.clause);
            const list = map.get(key) ?? [];
            list.push(candidate);
            map.set(key, list);
        }
        return map;
    };
    const baseClauses = clauses(base);
    const trialClauses = clauses(trial);
    const overlap = (a: Candidate, b: Candidate) =>
        a.clause.start < b.clause.end && b.clause.start < a.clause.end && a.topic === b.topic;
    const marked = new Set<string>();
    for (const [clauseKey, baseList] of baseClauses) {
        const trialList = trialClauses.get(clauseKey) ?? [];
        for (const baseCandidate of baseList) {
            for (const trialCandidate of trialList) {
                if (!overlap(baseCandidate, trialCandidate) || !classifyTopic(baseCandidate.topic, scope)) {
                    continue;
                }
                const baseLegs = targetIds(context, baseCandidate.legs, 'legs');
                const trialLegs = targetIds(context, trialCandidate.legs, 'legs');
                const baseKinds = new Set(baseLegs.map(leg => classifySlot(baseCandidate.topic, leg, scope)));
                const trialKinds = new Set(trialLegs.map(leg => classifySlot(trialCandidate.topic, leg, scope)));
                if (sortedUnique([...baseLegs]).join('|') !== sortedUnique([...trialLegs]).join('|')
                    && [...trialKinds].some(kind => !baseKinds.has(kind))) {
                    const keys = new Set<string>([...affectedSlots(baseCandidate, context), ...affectedSlots(trialCandidate, context)]);
                    const noticeKey = spanKey(baseCandidate.clause);
                    if (!marked.has(noticeKey)) {
                        marked.add(noticeKey);
                        notices.push({
                            code: 'trial_scope_disagreement',
                            detail: '同一句中两套词表对该席位表述所指的行程范围结论不同，解释保留待复核',
                            evidence: baseCandidate.clause,
                        });
                    }
                    for (const key of keys) {
                        if (!hazards.has(key)) {
                            hazards.set(key, new Set());
                        }
                        hazards.get(key)!.add('scope_disagreement');
                    }
                }
            }
        }
    }
}

function polarityOf(decision: Decision | undefined): Candidate['polarity'] | undefined {
    if (!decision) {
        return undefined;
    }
    return decision.status === 'review' ? 'unknown' : decision.primary?.polarity;
}

function traceFor(version: string, classification: SlotKind, selected: boolean, decision: Decision | undefined,
    idMap: Map<string, string>, pool: Map<string, Candidate>) {
    if (!decision) {
        return undefined;
    }
    const original = [decision.primary, ...decision.fallback, ...decision.alternatives].filter(Boolean) as Candidate[];
    const candidateIds = original.map(candidate => idMap.get(candidate.id) ?? candidate.id);
    return {
        policyVersion: version,
        classification,
        selected,
        status: decision.status,
        reason: decision.reason,
        candidateIds,
        evidence: uniqueEvidence(candidateIds.map(id => pool.get(id)!).filter(Boolean)),
    };
}

function buildDecision(key: string, kind: SlotKind,
    baseDecision: Decision | undefined, trialDecision: Decision | undefined,
    baseMap: Map<string, string>, trialMap: Map<string, string>,
    base: Analysis, trial: Analysis, hazard: Set<string> | undefined,
    baseCandidates: Candidate[], trialCandidates: Candidate[]): Decision {
    const topic = (baseDecision ?? trialDecision)!.topic;
    const traveler = (baseDecision ?? trialDecision)!.traveler;
    const leg = (baseDecision ?? trialDecision)!.leg;
    const basePolarity = polarityOf(baseDecision);
    const trialPolarity = polarityOf(trialDecision);
    const remapIds = (decision: Decision | undefined, map: Map<string, string>) => {
        if (!decision) {
            return { primary: undefined, fallback: [] as string[], alternatives: [] as string[] };
        }
        const lookup = (id?: string) => id ? map.get(id) ?? id : undefined;
        return {
            primary: lookup(decision.primary?.id),
            fallback: decision.fallback.map(candidate => map.get(candidate.id) ?? candidate.id),
            alternatives: decision.alternatives.map(candidate => map.get(candidate.id) ?? candidate.id),
        };
    };
    const baseRefs = remapIds(baseDecision, baseMap);
    const trialRefs = remapIds(trialDecision, trialMap);
    const allRefs = (refs: { primary?: string; fallback: string[]; alternatives: string[] }) =>
        sortedUnique([...(refs.primary ? [refs.primary] : []), ...refs.fallback, ...refs.alternatives]);
    const hazardReason = hazard?.has('term_shadow') ? 'term_shadow'
        : hazard?.has('scope_disagreement') ? 'scope_disagreement'
        : hazard?.has('cross_scope_alias') ? 'cross_scope_alias' : undefined;

    let status: Decision['status'] = 'usable';
    let reason: string | undefined;
    let provenance: Decision['provenance'];
    let primaryId: string | undefined;
    let fallbackIds: string[] = [];
    let alternativeIds: string[] = [];
    let selectedVersion: string;

    if (kind === 'trial') {
        if (trialDecision) {
            selectedVersion = trial.policyVersion;
            provenance = 'trial';
            status = trialDecision.status;
            reason = trialDecision.reason ?? hazardReason;
            primaryId = trialRefs.primary;
            fallbackIds = trialRefs.fallback;
            alternativeIds = trialRefs.alternatives;
            if (hazardReason && status === 'usable') {
                status = 'review';
                reason = hazardReason;
                alternativeIds = sortedUnique([...allRefs(trialRefs), ...allRefs(baseRefs)]);
                primaryId = undefined;
            }
        } else {
            selectedVersion = base.policyVersion;
            provenance = 'base';
            status = baseDecision!.status;
            reason = baseDecision!.reason;
            primaryId = baseRefs.primary;
            fallbackIds = baseRefs.fallback;
            alternativeIds = baseRefs.alternatives;
        }
    } else if (kind === 'base') {
        if (baseDecision) {
            selectedVersion = base.policyVersion;
            provenance = 'base';
            status = baseDecision.status;
            reason = baseDecision.reason ?? hazardReason;
            primaryId = baseRefs.primary;
            fallbackIds = baseRefs.fallback;
            alternativeIds = baseRefs.alternatives;
            if (hazardReason && status === 'usable') {
                status = 'review';
                reason = hazardReason;
                alternativeIds = sortedUnique([...allRefs(baseRefs), ...allRefs(trialRefs)]);
                primaryId = undefined;
            }
        } else {
            // 只能被新版词表认出的词落在试用范围外：不能据此反推它属于试用范围。
            selectedVersion = trial.policyVersion;
            provenance = 'trial';
            status = 'review';
            reason = 'trial_term_outside_scope';
            primaryId = undefined;
            fallbackIds = trialRefs.fallback;
            alternativeIds = allRefs(trialRefs);
        }
    } else {
        // 跨范围 slot：两套词表都必须表态，意思与证据相互支持才允许交接。
        if (baseDecision && trialDecision) {
            if (hazardReason) {
                status = 'review';
                reason = hazardReason;
                primaryId = undefined;
                fallbackIds = sortedUnique([...baseRefs.fallback, ...trialRefs.fallback]);
                alternativeIds = sortedUnique([...allRefs(baseRefs), ...allRefs(trialRefs)]);
                selectedVersion = base.policyVersion;
                provenance = 'base';
            } else if (basePolarity !== trialPolarity) {
                status = 'review';
                reason = 'cross_scope_conflict';
                primaryId = undefined;
                fallbackIds = sortedUnique([...baseRefs.fallback, ...trialRefs.fallback]);
                alternativeIds = sortedUnique([...allRefs(baseRefs), ...allRefs(trialRefs)]);
                selectedVersion = base.policyVersion;
                provenance = 'base';
            } else {
                selectedVersion = base.policyVersion;
                provenance = 'base';
                primaryId = baseRefs.primary;
                fallbackIds = baseRefs.fallback;
                alternativeIds = sortedUnique([
                    ...trialRefs.fallback, ...trialRefs.alternatives,
                    ...(trialRefs.primary ? [trialRefs.primary] : []),
                ]);
            }
        } else if (baseDecision) {
            selectedVersion = base.policyVersion;
            provenance = 'base';
            status = baseDecision.status;
            reason = baseDecision.reason;
            primaryId = baseRefs.primary;
            fallbackIds = baseRefs.fallback;
            alternativeIds = baseRefs.alternatives;
        } else {
            selectedVersion = trial.policyVersion;
            provenance = 'trial';
            status = trialDecision!.status;
            reason = trialDecision!.reason;
            primaryId = trialRefs.primary;
            fallbackIds = trialRefs.fallback;
            alternativeIds = trialRefs.alternatives;
        }
    }

    if (status === 'review' && primaryId) {
        alternativeIds = sortedUnique([...alternativeIds, primaryId]);
        primaryId = undefined;
    }

    const pool = new Map<string, Candidate>([
        ...baseCandidates.map(candidate => [candidate.id, candidate] as [string, Candidate]),
        ...trialCandidates.map(candidate => [candidate.id, candidate] as [string, Candidate]),
    ]);
    const traces = [
        traceFor(base.policyVersion, kind, selectedVersion === base.policyVersion, baseDecision, baseMap, pool),
        traceFor(trial.policyVersion, kind, selectedVersion === trial.policyVersion, trialDecision, trialMap, pool),
    ].filter(Boolean) as Decision['trace'];

    const decision: Decision = {
        key,
        topic,
        traveler,
        leg,
        fallback: [],
        alternatives: [],
        status,
        reason,
        provenance,
        trace: traces,
    };
    const fill = (ids: string[] | undefined, target: Candidate[]) => {
        for (const id of ids ?? []) {
            const found = pool.get(id);
            if (found) {
                target.push(found);
            }
        }
    };
    if (primaryId) {
        decision.primary = pool.get(primaryId);
    }
    fill(fallbackIds, decision.fallback);
    fill(alternativeIds, decision.alternatives);
    return decision;
}

export interface TrialAnalysis extends Analysis {
    resolution: ResolutionSnapshot;
}

/**
 * 同一留言分别用基线词表与候选词表判读，再按维护人员登记的试用范围合并。
 * 范围判定只依赖登记的行程与席位主题，绝不以新版词表命中作为资格依据。
 */
export function interpretTrial(text: string, baseline: Policy, proposal: Policy,
    trial: Trial, context: Context): TrialAnalysis {
    const base = interpret(text, baseline, context);
    const candidateAnalysis = interpret(text, proposal, context);
    const baseMap = new Map<string, string>();
    const trialMap = new Map<string, string>();
    const baseCandidates = base.candidates.map(candidate => remap(candidate, 'b-', baseMap));
    const trialCandidates = candidateAnalysis.candidates.map(candidate => remap(candidate, 't-', trialMap));

    const hazards = new Map<string, Set<string>>();
    const notices: Notice[] = [];
    crossAliases(base, candidateAnalysis, context, trial.scope, hazards, notices);
    termShadows(text, baseline, proposal, context, base, candidateAnalysis, hazards, notices);
    scopeDisagreements(base, candidateAnalysis, context, trial.scope, hazards, notices);

    const baseDecisions = new Map(base.decisions.map(decision => [decision.key, decision]));
    const trialDecisions = new Map(candidateAnalysis.decisions.map(decision => [decision.key, decision]));
    const keys = sortedUnique([...baseDecisions.keys(), ...trialDecisions.keys()]);
    const mergedCandidates = new Map<string, Candidate>();
    for (const candidate of [...baseCandidates, ...trialCandidates]) {
        mergedCandidates.set(candidate.id, candidate);
    }
    const decisions: Decision[] = [];
    for (const key of keys) {
        const baseDecision = baseDecisions.get(key);
        const trialDecision = trialDecisions.get(key);
        const topic = (baseDecision ?? trialDecision)!.topic;
        const leg = (baseDecision ?? trialDecision)!.leg;
        const kind = classifySlot(topic, leg, trial.scope);
        decisions.push(buildDecision(key, kind, baseDecision, trialDecision,
            baseMap, trialMap, base, candidateAnalysis, hazards.get(key), baseCandidates, trialCandidates));
    }

    const trialOnlyOutside = [...trialDecisions.keys()].filter(key => !baseDecisions.has(key));
    for (const key of trialOnlyOutside) {
        const decision = trialDecisions.get(key)!;
        if (classifySlot(decision.topic, decision.leg, trial.scope) === 'base') {
            const evidence = decision.primary?.clause
                ?? decision.alternatives[0]?.clause
                ?? decision.fallback[0]?.clause;
            if (evidence) {
                notices.push({
                    code: 'trial_term_outside_scope',
                    detail: '该表达只有候选词表能够识别，但其登记行程不在试用范围，按原词表保留人工复核',
                    evidence,
                });
            }
        }
    }

    const carried = base.notices.filter(notice => notice.code !== 'no_direct_preference' || decisions.length === 0);
    const carriedCodes = new Set(carried.map(notice => notice.code + (notice.evidence ? spanKey(notice.evidence) : '')));
    for (const notice of candidateAnalysis.notices) {
        const identity = notice.code + (notice.evidence ? spanKey(notice.evidence) : '');
        if (!carriedCodes.has(identity)) {
            carried.push(notice);
            carriedCodes.add(identity);
        }
    }
    const mergedNotices = [...carried, ...notices].sort((a, b) =>
        compareStrings(a.code, b.code) || (a.evidence?.start ?? 0) - (b.evidence?.start ?? 0));

    return {
        policyVersion: baseline.version + '|trial:' + trial.candidate,
        candidates: [...mergedCandidates.values()].sort((a, b) => compareStrings(a.id, b.id)),
        decisions: decisions.sort((a, b) => compareStrings(a.key, b.key)),
        notices: mergedNotices,
        resolution: {
            mode: 'trial',
            live: baseline.version,
            trial: {
                candidate: trial.candidate,
                scope: structuredClone(trial.scope),
                status: trial.status,
                openedAt: trial.openedAt,
                updatedAt: trial.updatedAt,
            },
        },
    };
}

export function unifiedResolution(live: string): ResolutionSnapshot {
    return { mode: 'unified', live };
}
