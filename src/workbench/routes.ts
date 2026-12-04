import { absent, conflict, own, Problem } from '../types.js';
import { interpret } from '../semantics/interpret.js';
import { scoreSamples } from '../semantics/sample-metrics.js';
import { compare } from '../semantics/comparison.js';
import { addRevision, caseById, current, handoff, openReview, review } from './cases.js';
import type { Actor, Repository, State } from './state.js';
import * as field from './fields.js';
import { caseTriage, checkPolicy, inspectCoverage, previewBatch, reconcileAnnotations } from './analysis-routes.js';
import { resolveText } from './resolution.js';
import {
    adjustTrial, carryover, checkTrialPolicy, listTrials, openTrial,
    resumeTrial, traceAnalysis, trialResults, withdrawTrial,
} from './trial-routes.js';

interface Request {
    state: State;
    actor: Actor;
    ids: string[];
    params: URLSearchParams;
    data: field.Input;
    repository: Repository;
}

interface Route {
    method: 'GET' | 'POST';
    pattern: RegExp;
    name: string;
    execute: (request: Request) => unknown;
    readOnly?: boolean;
}

function requireRole(actor: Actor,...roles: Actor['role'][]) {
    if (!roles.includes(actor.role)) {
        throw new Problem(403,'role','当前角色无此操作权限');
    }
}

function policy(state: State, version = state.livePolicy) {
    return own(state.policies,version) ?? absent('policy_missing','找不到该词表版本');
}

function chosen(state: State, raw: unknown) {
    return policy(state,field.optional(raw,v => field.id(v,'词表版本')));
}

function bodyText(data: field.Input) {
    return field.text(data.text,'留言原文',3000,true);
}

export const routes: Route[] = [
    {
        method:'GET',pattern:/^\/policies$/,name:'read_policies',
        execute: ({state}) => ({active:state.livePolicy,policies:Object.values(state.policies)}),
    },
    {
        method:'POST',pattern:/^\/policies$/,name:'create_policy',
        execute: ({state,actor,data}) => {
            requireRole(actor,'editor');
            const next = field.policy(data);
            if (own(state.policies,next.version)) {
                conflict('policy_exists','该版本号已有词表');
            }
            state.policies[next.version] = next;
            return next;
        },
    },
    {
        method:'POST',pattern:/^\/policies\/([^/]+)\/activate$/,name:'activate_policy',
        execute: ({state,actor,data,ids}) => {
            requireRole(actor,'editor');
            const expected = field.id(data.expected,'当前词表');
            if (state.livePolicy !== expected) {
                conflict('policy_changed','当前词表已切换，请重新核对');
            }
            state.livePolicy = policy(state,ids[0]).version;
            return { active:state.livePolicy,previous:expected };
        },
    },
    {
        method:'POST',pattern:/^\/analyze$/,name:'preview_analysis',readOnly:true,
        execute: ({state,data}) => {
            const context = field.context(data.context);
            const explicit = field.optional(data.version,v => field.id(v,'词表版本'));
            return resolveText(state,bodyText(data),context,explicit).analysis;
        },
    },
    {
        method:'POST',pattern:/^\/compare$/,name:'compare_analysis',readOnly:true,
        execute: ({state,data,actor}) => {
            requireRole(actor,'auditor','editor','agent');
            const text = bodyText(data);
            const context = field.context(data.context);
            return compare(interpret(text,chosen(state,data.from),context),interpret(text,chosen(state,data.to),context));
        },
    },
    {
        method:'POST',pattern:/^\/quality\/score$/,name:'calculate_quality',readOnly:true,
        execute: ({state,data,actor}) => {
            requireRole(actor,'auditor','editor');
            return scoreSamples(chosen(state,data.version),field.list(data.samples,'语料',24,field.sample,1));
        },
    },
    {
        method:'POST',pattern:/^\/intake\/preview$/,name:'preview_batch',readOnly:true,
        execute: ({state,data}) => previewBatch(state,data),
    },
    {
        method:'POST',pattern:/^\/quality\/coverage$/,name:'inspect_coverage',readOnly:true,
        execute: ({state,actor,data}) => inspectCoverage(state,actor,data),
    },
    {
        method:'POST',pattern:/^\/quality\/annotations$/,name:'reconcile_annotations',readOnly:true,
        execute: ({actor,data}) => reconcileAnnotations(actor,data),
    },
    {
        method:'POST',pattern:/^\/quality\/qualification$/,name:'qualify_policy',readOnly:true,
        execute: ({state,actor,data}) => checkPolicy(state,actor,data),
    },
    {
        method:'GET',pattern:/^\/cases\/([^/]+)\/triage$/,name:'triage_case',
        execute: ({state,ids}) => caseTriage(state,ids[0]),
    },
    {
        method:'POST',pattern:/^\/cases$/,name:'open_case',
        execute: ({state,actor,data}) => {
            requireRole(actor,'agent');
            const id = field.id(data.id,'工单编号');
            if (own(state.cases,id)) {
                conflict('case_exists','工单编号已使用');
            }
            const context = field.context(data.context);
            const resolved = resolveText(state,bodyText(data),context);
            const opened = { id,revisions:[],deliveries:[] };
            state.cases[id] = opened;
            addRevision(opened,bodyText(data),context,resolved.analysis,resolved.resolution,actor.id);
            return opened;
        },
    },
    {
        method:'POST',pattern:/^\/cases\/([^/]+)\/revisions$/,name:'revise_case',
        execute: ({state,actor,data,ids}) => {
            requireRole(actor,'agent');
            const item = caseById(state.cases,ids[0]);
            const base = current(item,field.revision(data.expected));
            const context = data.context === undefined ? base.context : field.context(data.context);
            const resolved = resolveText(state,bodyText(data),context);
            return addRevision(item,bodyText(data),context,resolved.analysis,resolved.resolution,actor.id);
        },
    },
    {
        method:'POST',pattern:/^\/cases\/([^/]+)\/reviews$/,name:'review_preference',
        execute: ({state,actor,data,ids}) => {
            requireRole(actor,'agent');
            const version = current(caseById(state.cases,ids[0]),field.revision(data.expected));
            return review(version,{
                key:field.decision(data.key),
                action:field.select(data.action,'处理',['confirm','dismiss']),
                reason:field.text(data.reason,'处理原因',500),
                candidate:field.optional(data.candidate,v => field.id(v,'候选')),
                polarity:field.optional(data.polarity,field.polarity),
                evidence:field.optional(data.evidence,field.evidence),
            },actor.id);
        },
    },
    {
        method:'POST',pattern:/^\/cases\/([^/]+)\/handoffs$/,name:'handoff_preference',
        execute: ({state,actor,data,ids}) => {
            requireRole(actor,'agent');
            return handoff(caseById(state.cases,ids[0]),field.revision(data.expected),field.id(data.id,'交接编号'),actor.id);
        },
    },
    {
        method:'GET',pattern:/^\/cases\/([^/]+)$/,name:'read_case',
        execute: ({state,ids}) => caseById(state.cases,ids[0]),
    },
    {
        method:'GET',pattern:/^\/cases\/([^/]+)\/reviews$/,name:'read_waiting',
        execute: ({state,ids}) => openReview(current(caseById(state.cases,ids[0]))),
    },
    {
        method:'GET',pattern:/^\/cases\/([^/]+)\/handoffs\/([^/]+)$/,name:'read_handoff',
        execute: ({state,ids}) => caseById(state.cases,ids[0]).deliveries.find(item => item.id === ids[1])
            ?? absent('handoff_missing','找不到该交接版本'),
    },
    {
        method:'GET',pattern:/^\/cases\/([^/]+)\/policy-impact$/,name:'read_impact',
        execute: ({state,ids,params}) => {
            const original = current(caseById(state.cases,ids[0]));
            const version = params.get('version');
            const candidate = chosen(state,version ?? undefined);
            return compare(original.analysis,interpret(original.text,candidate,original.context));
        },
    },
    {
        method:'GET',pattern:/^\/trials$/,name:'read_trials',
        execute: ({state,actor}) => {
            requireRole(actor,'editor','auditor');
            return listTrials(state);
        },
    },
    {
        method:'POST',pattern:/^\/trials$/,name:'open_trial',
        execute: ({state,actor,data}) => openTrial(state,actor,data),
    },
    {
        method:'POST',pattern:/^\/trials\/scope$/,name:'adjust_trial',
        execute: ({state,actor,data}) => adjustTrial(state,actor,data),
    },
    {
        method:'POST',pattern:/^\/trials\/withdraw$/,name:'withdraw_trial',
        execute: ({state,actor,data}) => withdrawTrial(state,actor,data),
    },
    {
        method:'POST',pattern:/^\/trials\/resume$/,name:'resume_trial',
        execute: ({state,actor,data}) => resumeTrial(state,actor,data),
    },
    {
        method:'GET',pattern:/^\/trials\/results$/,name:'read_trial_results',
        execute: ({state,actor}) => {
            requireRole(actor,'editor','auditor');
            return trialResults(state);
        },
    },
    {
        method:'POST',pattern:/^\/trials\/trace$/,name:'trace_analysis',readOnly:true,
        execute: ({state,actor,data}) => {
            requireRole(actor,'auditor','editor','agent');
            return traceAnalysis(state,data,field.context(data.context));
        },
    },
    {
        method:'POST',pattern:/^\/quality\/trial-qualification$/,name:'qualify_trial',readOnly:true,
        execute: ({state,actor,data}) => {
            const cohorts = field.list(data.cohorts,'语料分组',8,(value) => {
                const item = field.record(value);
                return { id:field.id(item.id,'语料分组'), samples:field.list(item.samples,'语料',12,field.sample,1) };
            },1);
            const bounds = {
                maxContradictedRequests:field.optional(data.boundaries,(v) => {
                    const d = field.record(v);
                    return field.int(d.maxContradictedRequests ?? 0,'强偏好反转上限',0,20736);
                }) ?? 0,
                maxLostLabels:field.optional(data.boundaries,(v) => {
                    const d = field.record(v);
                    return field.int(d.maxLostLabels ?? 0,'漏判上限',0,20736);
                }) ?? 0,
                maxLostCitations:field.optional(data.boundaries,(v) => {
                    const d = field.record(v);
                    return field.int(d.maxLostCitations ?? 0,'出处丢失上限',0,20736);
                }) ?? 0,
                maxNewReviews:field.optional(data.boundaries,(v) => {
                    const d = field.record(v);
                    return field.int(d.maxNewReviews ?? 0,'新增复核上限',0,20736);
                }) ?? 0,
                requiredCohorts:field.list(field.record(data.boundaries ?? {}).requiredCohorts ?? [],
                    '必须包含的分组',8,(v) => field.id(v,'语料分组')),
            };
            return checkTrialPolicy(state,actor,data,cohorts,bounds);
        },
    },
    {
        method:'GET',pattern:/^\/cases\/([^/]+)\/carryover$/,name:'read_carryover',
        execute: ({state,actor,ids}) => {
            requireRole(actor,'agent','auditor','editor');
            return carryover(state,ids[0]);
        },
    },
    {
        method:'GET',pattern:/^\/audit$/,name:'read_audit',
        execute: ({actor,params,repository}) => {
            requireRole(actor,'auditor','editor');
            return repository.audit(field.query(params,'after',0,0,Number.MAX_SAFE_INTEGER),field.query(params,'limit',30,1,100),
                field.optional(params.get('subject') ?? undefined,v => field.id(v,'业务编号')));
        },
    },
];
