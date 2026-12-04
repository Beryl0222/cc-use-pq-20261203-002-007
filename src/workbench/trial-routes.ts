import { Problem, compareStrings, conflict, invalid, own, type Context, type Decision, type Evidence } from '../types.js';
import { interpret } from '../semantics/interpret.js';
import {
    classifySlot, interpretTrial, unifiedResolution,
    type ResolutionSnapshot, type Trial, type TrialScope,
} from '../semantics/trial.js';
import { qualifyTrial } from '../semantics/trial-regression.js';
import type { Boundaries, Cohort } from '../semantics/regression.js';
import type { Actor, State } from './state.js';
import * as field from './fields.js';
import { activeTrial, policyOf } from './resolution.js';
import { caseById, current } from './cases.js';

function now(): string {
    return new Date().toISOString();
}

function ensureEditor(actor: Actor) {
    if (actor.role !== 'editor') {
        throw new Problem(403, 'role', '当前角色无此操作权限');
    }
}

function ensureAnalyst(actor: Actor) {
    if (actor.role === 'agent') {
        throw new Problem(403, 'analysis_role', '该分析入口仅供词表维护和审阅');
    }
}

function validateScope(state: State, scope: TrialScope, candidate: string) {
    if (!own(state.policies, candidate)) {
        invalid('policy_missing', '候选词表版本尚未登记');
    }
    if (candidate === state.livePolicy) {
        invalid('trial_policy', '候选词表不能与当前全站词表相同');
    }
    if (!scope.topics.length || !scope.legs.length) {
        invalid('trial_scope', '试用范围须至少包含一个席位主题和一条行程（或全部行程 *）');
    }
}

function stamp(trial: Trial, actor: string, action: Trial['history'][number]['action'], reason: string): Trial {
    const entry = { at: now(), actor, action, scope: structuredClone(trial.scope), reason };
    trial.history.push(entry);
    trial.updatedAt = entry.at;
    return trial;
}

export function openTrial(state: State, actor: Actor, data: field.Input): Trial {
    ensureEditor(actor);
    const candidate = field.id(data.candidate, '候选词表版本');
    const scope = field.trialScope(data.scope);
    validateScope(state, scope, candidate);
    if (activeTrial(state)) {
        conflict('trial_active', '已有进行中的试用，请先撤回或调整');
    }
    const trial: Trial = {
        candidate,
        scope,
        status: 'active',
        openedAt: now(),
        updatedAt: now(),
        history: [],
    };
    stamp(trial, actor.id, 'open', field.reason(data.reason));
    state.trials.push(trial);
    return trial;
}

export function adjustTrial(state: State, actor: Actor, data: field.Input): Trial {
    ensureEditor(actor);
    const trial = activeTrial(state);
    if (!trial) {
        conflict('trial_missing', '没有进行中的试用');
    }
    const scope = field.trialScope(data.scope);
    validateScope(state, scope, trial.candidate);
    trial.scope = scope;
    return stamp(trial, actor.id, 'scope', field.reason(data.reason));
}

export function withdrawTrial(state: State, actor: Actor, data: field.Input): Trial {
    ensureEditor(actor);
    const trial = activeTrial(state);
    if (!trial) {
        conflict('trial_missing', '没有进行中的试用');
    }
    trial.status = 'withdrawn';
    return stamp(trial, actor.id, 'withdraw', field.reason(data.reason));
}

export function resumeTrial(state: State, actor: Actor, data: field.Input): Trial {
    ensureEditor(actor);
    if (activeTrial(state)) {
        conflict('trial_active', '已有进行中的试用');
    }
    const candidate = field.id(data.candidate, '候选词表版本');
    const scope = field.trialScope(data.scope);
    validateScope(state, scope, candidate);
    const trial: Trial = {
        candidate,
        scope,
        status: 'active',
        openedAt: now(),
        updatedAt: now(),
        history: [],
    };
    stamp(trial, actor.id, 'resume', field.reason(data.reason));
    state.trials.push(trial);
    return trial;
}

export function listTrials(state: State) {
    return { active: activeTrial(state)?.candidate ?? null, trials: state.trials };
}

export interface TraceRow {
    key: string;
    classification: 'trial' | 'base' | 'cross';
    selected: string;
    reason?: string;
    status: Decision['status'];
    versions: {
        policyVersion: string;
        classification: 'trial' | 'base';
        selected: boolean;
        status: Decision['status'];
        reason?: string;
        evidence: Evidence[];
    }[];
    original: Evidence[];
}

/** 回查一次判读为何选用某一版：返回每个 slot 的版本选择、理由与原文。 */
export function traceAnalysis(state: State, data: field.Input, context: Context) {
    const text = field.text(data.text, '留言原文', 3000, true);
    const explicit = field.optional(data.version, value => field.id(value, '词表版本'));
    if (explicit || !activeTrial(state)) {
        const version = explicit ?? state.livePolicy;
        const analysis = interpret(text, policyOf(state, version), context);
        return {
            resolution: unifiedResolution(version),
            traces: analysis.decisions.map(decision => ({
                key: decision.key,
                classification: 'base' as const,
                selected: version,
                reason: decision.reason,
                status: decision.status,
                versions: [{
                    policyVersion: version,
                    classification: 'base' as const,
                    selected: true,
                    status: decision.status,
                    reason: decision.reason,
                    evidence: decision.primary
                        ? decision.primary.findings.map(finding => finding.evidence)
                        : [],
                }],
                original: decision.primary?.clause ? [decision.primary.clause] : [],
            })),
        };
    }
    const trial = activeTrial(state)!;
    const merged = interpretTrial(text, policyOf(state, state.livePolicy), policyOf(state, trial.candidate), trial, context);
    const traces: TraceRow[] = merged.decisions.map(decision => {
        const selectedTrace = decision.trace?.find(item => item.selected);
        const anchor = decision.primary?.clause ?? decision.alternatives[0]?.clause;
        return {
            key: decision.key,
            classification: classifySlot(decision.topic, decision.leg, trial.scope),
            selected: selectedTrace?.policyVersion ?? merged.policyVersion,
            reason: decision.reason,
            status: decision.status,
            versions: (decision.trace ?? []).map(item => ({
                policyVersion: item.policyVersion,
                classification: item.classification,
                selected: item.selected,
                status: item.status,
                reason: item.reason,
                evidence: item.evidence,
            })),
            original: anchor ? [anchor] : [],
        };
    });
    return { traces, resolution: merged.resolution };
}

/** 撤回或调整后，未完成复核还能沿用哪一版的哪条解释。 */
export function carryover(state: State, caseId: string) {
    const record = caseById(state.cases, caseId);
    const revision = current(record);
    const trial = activeTrial(state);
    const live = policyOf(state, state.livePolicy);
    const fresh = trial
        ? interpretTrial(revision.text, live, policyOf(state, trial.candidate), trial, revision.context)
        : interpret(revision.text, live, revision.context);
    const resolution = 'resolution' in fresh
        ? (fresh as { resolution: ResolutionSnapshot }).resolution
        : unifiedResolution(live.version);
    const done = new Set(revision.reviews.map(item => item.key));
    const waiting = revision.analysis.decisions.filter(item => item.status === 'review' && !done.has(item.key));
    const currentById = new Map(fresh.decisions.map(item => [item.key, item]));
    return {
        revision: revision.number,
        resolution,
        waiting: waiting.map(decision => {
            const latest = currentById.get(decision.key);
            const reusable = latest?.status === 'usable' ? {
                candidate: latest.primary!.id,
                polarity: latest.primary!.polarity,
                policyVersion: latest.primary!.policyVersion,
                evidence: latest.primary!.clause,
            } : undefined;
            return {
                key: decision.key,
                historicalReason: decision.reason,
                currentStatus: latest?.status ?? 'absent',
                currentReason: latest?.reason,
                reusable,
                note: reusable
                    ? '当前词表配置下该项已有可用解释，可据此沿用或重新确认'
                    : '当前词表配置下仍需人工复核，历史候选保留在原修订中可查',
            };
        }),
    };
}

/** 维护人员用实际试用结果决定继续或撤回：汇总工单中按新版办理的复核与交接。 */
export function trialResults(state: State) {
    const trial = activeTrial(state);
    const rows: {
        caseId: string; revision: number; key: string; provenance: string;
        status: string; reason?: string; policyVersion?: string; reviewed: boolean; handedOff: boolean;
    }[] = [];
    for (const [caseId, record] of Object.entries(state.cases)) {
        for (const revision of record.revisions) {
            if (revision.resolution.mode !== 'trial') {
                continue;
            }
            const reviewed = new Set(revision.reviews.map(item => item.key));
            const handed = new Set(record.deliveries.flatMap(item =>
                item.revision === revision.number
                    ? item.lines.map(line => line.topic + '/' + line.traveler + '/' + line.leg)
                    : []));
            for (const decision of revision.analysis.decisions) {
                if (decision.provenance !== 'trial') {
                    continue;
                }
                rows.push({
                    caseId,
                    revision: revision.number,
                    key: decision.key,
                    provenance: decision.provenance,
                    status: decision.status,
                    reason: decision.reason,
                    policyVersion: decision.primary?.policyVersion,
                    reviewed: reviewed.has(decision.key),
                    handedOff: handed.has(decision.key),
                });
            }
        }
    }
    return {
        trial: trial ? {
            candidate: trial.candidate,
            scope: trial.scope,
            openedAt: trial.openedAt,
            updatedAt: trial.updatedAt,
        } : null,
        total: rows.length,
        usable: rows.filter(item => item.status === 'usable').length,
        review: rows.filter(item => item.status === 'review').length,
        reviewed: rows.filter(item => item.reviewed).length,
        handedOff: rows.filter(item => item.handedOff).length,
        rows: rows.sort((a, b) => compareStrings(a.caseId, b.caseId) || compareStrings(a.key, b.key)),
    };
}

export function checkTrialPolicy(state: State, actor: Actor, data: field.Input, cohorts: Cohort[], bounds: Boundaries) {
    ensureAnalyst(actor);
    const baseline = policyOf(state, field.id(data.from, '原词表版本'));
    const proposal = policyOf(state, field.id(data.to, '候选词表版本'));
    if (baseline.version === proposal.version) {
        invalid('same_policy', '请分别选择原词表和候选词表');
    }
    const scope = field.trialScope(data.scope);
    return qualifyTrial(baseline, proposal, cohorts, scope, bounds);
}
