import { absent, own, type Analysis, type Context } from '../types.js';
import { interpret } from '../semantics/interpret.js';
import { interpretTrial, unifiedResolution, type ResolutionSnapshot, type Trial, type TrialAnalysis } from '../semantics/trial.js';
import type { Policy } from '../language/policy.js';
import type { State } from './state.js';

export function activeTrial(state: State): Trial | undefined {
    return state.trials.find(item => item.status === 'active');
}

export function policyOf(state: State, version: string): Policy {
    return own(state.policies, version) ?? absent('policy_missing', '找不到该词表版本');
}

export interface Resolved {
    analysis: Analysis;
    resolution: ResolutionSnapshot;
}

/**
 * 选择当前生效的解析方式：
 * - 显式指定 version 时始终走单一词表，保持原统一词表模式的使用方式；
 * - 否则在试用启用时按维护人员登记的范围合并两版解释，未启用时沿用全站统一词表。
 */
export function resolveText(state: State, text: string, context: Context, explicitVersion?: string): Resolved {
    const live = policyOf(state, state.livePolicy);
    if (explicitVersion) {
        return { analysis: interpret(text, policyOf(state, explicitVersion), context), resolution: unifiedResolution(explicitVersion) };
    }
    const trial = activeTrial(state);
    if (!trial) {
        return { analysis: interpret(text, live, context), resolution: unifiedResolution(live.version) };
    }
    const proposal = policyOf(state, trial.candidate);
    const analysis: TrialAnalysis = interpretTrial(text, live, proposal, trial, context);
    return { analysis, resolution: analysis.resolution };
}

export function snapshotOf(state: State): ResolutionSnapshot {
    const trial = activeTrial(state);
    if (!trial) {
        return unifiedResolution(state.livePolicy);
    }
    return {
        mode: 'trial',
        live: state.livePolicy,
        trial: {
            candidate: trial.candidate,
            scope: structuredClone(trial.scope),
            status: trial.status,
            openedAt: trial.openedAt,
            updatedAt: trial.updatedAt,
        },
    };
}
