import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { listenDesk } from './server.js';
import { basePolicy } from '../language/policy.js';

const root = await mkdtemp(join(tmpdir(),'rail-preference-'));
const server = listenDesk(join(root,'desk.json'));
try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    let sequence = 0;
    const call = async (path: string,input?: unknown, role: 'agent' | 'editor' | 'auditor' = 'agent') => {
        const response = await fetch(base + path,{
            method:input === undefined ? 'GET' : 'POST',
            headers:{
                'x-desk-user':'demo',
                'x-desk-role':role,
                'content-type':'application/json',
                'idempotency-key':'demo-' + ++sequence,
            },
            body:input === undefined ? undefined : JSON.stringify(input),
        });
        const data = await response.json();
        assert.equal(response.status,200,JSON.stringify(data));
        return data.result;
    };
    const context = {
        travelers:[{id:'jia',aliases:['小贾']},{id:'wu',aliases:['吴老师']}],
        legs:[{id:'out',aliases:['去程']},{id:'back',aliases:['返程']}],
    };
    const text = '小贾去程希望靠窗。小贾去程希望靠过道。吴老师返程请不要静音车厢。';
    const inbox = await call('/intake/preview',{messages:[{id:'desk-demo',text,context}]});
    assert.equal(inbox.items[0].disposition.questions[0].code,'seat_side');
    assert.equal(inbox.items[0].disposition.questions.length,1);
    await call('/cases',{id:'desk-demo',text,context});
    const first = await call('/cases/desk-demo/triage');
    assert.equal(first.phase,'clarify');
    const clarified = '小贾去程希望靠窗。吴老师返程请不要静音车厢。';
    await call('/cases/desk-demo/revisions',{expected:1,text:clarified});
    const second = await call('/cases/desk-demo/triage');
    assert.equal(second.phase,'ready');
    const result = await call('/cases/desk-demo/handoffs',{id:'handoff-1',expected:2});
    assert.equal(result.nonBinding,true);
    assert.equal(result.lines.length,2);
    assert.deepEqual(result.lines.map((row: {polarity: string; topic: string}) => [row.topic,row.polarity]),
        [['quiet','avoid'],['window','favor']]);

    // 词表试用：仅在去程的静音主题上启用候选词表，返程仍走旧版
    const trialPolicy = {
        ...basePolicy,
        version:'rail-trial',
        cues:basePolicy.cues.map(item =>
            item.word === '请不要' ? {...item,polarity:'favor' as const} : item),
    };
    await call('/policies',trialPolicy,'editor');
    const trial = await call('/trials',{
        candidate:'rail-trial',
        scope:{legs:['out'],topics:['quiet']},
        reason:'静音车厢用语先在去程试用',
    },'editor');
    assert.equal(trial.status,'active');
    const trialText = '小贾去程请不要静音车厢。吴老师返程请不要静音车厢。';
    const traced = await call('/trials/trace',{text:trialText,context},'auditor');
    assert.equal(traced.resolution.mode,'trial');
    assert.equal(traced.traces.find((row:{key:string}) => row.key === 'quiet/jia/out').selected,'rail-trial');
    assert.equal(traced.traces.find((row:{key:string}) => row.key === 'quiet/wu/back').selected,'rail-1');
    console.log(JSON.stringify({
        firstQuestion:first.questions[0].question,
        handoff:result,
        trialTraces:traced.traces.map((row:{key:string;selected:string;classification:string}) =>
            ({key:row.key,selected:row.selected,classification:row.classification})),
    },null,2));
} finally {
    server.closeAllConnections();
    if (server.listening) {
        await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
    }
    await rm(root,{recursive:true,force:true});
}
