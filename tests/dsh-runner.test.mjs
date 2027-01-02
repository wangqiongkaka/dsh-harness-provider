import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { mkdir, mkdtemp, realpath, rm, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import Typert from '@deepseek-ai/dsh-typert-registry';
import LocalAttachments from '@deepseek-ai/dsh-attachment-local';
import Skills from '@deepseek-ai/dsh-skill';
import * as SkillTool from '@deepseek-ai/dsh-tool-skill';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { defaultSettings } from '../dist/settings.js';
import piMcpBridge from '../dist/pi-mcp-bridge.mjs';
import { HarnessService, inject } from '../dist/dsh.js';
import Agents from '@deepseek-ai/dsh-agent';
import Loop from '@deepseek-ai/dsh-agent-loop';
import Llm, { createUserMessage } from '@deepseek-ai/dsh-llm';
import Sessions, { Session, SessionId } from './sessions.mjs';
import Projections from '@deepseek-ai/dsh-session-projection';
import Prompt from '@deepseek-ai/dsh-system-prompt';
import Tools from './tools.mjs';
import Persistence from './session-persistence.mjs';
import { validateStoredEvents } from '@deepseek-ai/dsh-session-persistence';
import { HarnessOutputChannel } from '../dist/contracts.js';
import { Bindings } from '../dist/bindings.js';
import { DshRunner, usageDelta } from '../dist/dsh-runner.js';
import { deriveTurnTokenUsage } from '@deepseek-ai/dsh-token-meter/client';
import { isRemoteJsonValue } from '@deepseek-ai/dsh-typert-protocol';
// The host's per-turn footer ("用量") needs every attempt of the turn to report usage.
const turnUsage=(events,turn)=>deriveTurnTokenUsage(events.filter(e=>e.data?.turn===turn));
import { DelegationBridge } from '../dist/delegation.js';
import { DshOutput } from '../dist/dsh-output.js';

test('正文替换重建实时流，后续追加和最终记录保持一致', async () => {
 const ctx = new Context(), frames = [];
 try {
  for (const plugin of [Llm, Sessions, Projections, Prompt, Tools, Agents]) await ctx.plugin(plugin);
  await ctx.plugin(Loop, { agents: [] });
  const { agent } = await ctx.agents.create({ agentOptions: { provider: 'fixture', model: 'fixture' }, sessionId: SessionId('replace-text'), meta: { cwd: tmpdir() } });
  ctx.on('agent/assistant-stream', ({ frame }) => frames.push(frame));
  agent.session.append('turn/start', { turn: 1 }); agent.session.append('step/start', { turn: 1, step: 1 });
  let revision = 0;
  const output = new DshOutput(ctx, agent, { turn: 1, step: 1 }, () => ++revision, () => ({ provider: 'fixture', model: 'fixture' }));
  const item = { type: 'agentMessage', itemId: 'message', text: '旧文本' };
  output.start(item);
  output.update(item.itemId, { type: 'text.replace', text: '新文本' });
  output.update(item.itemId, { type: 'text.append', text: '追加' });
  await output.complete({ item: { ...item, text: '新文本追加' }, outcome: { status: 'succeeded' } });
  await output.finish();
  assert.equal(frames.filter(frame => frame.type === 'start').length, 2);
  assert.equal(frames.filter(frame => frame.type === 'end' && frame.outcome.kind === 'abandoned').length, 1);
  const message = agent.session.snapshotEvents().find(event => event.type === 'assistant/message');
  assert.equal(message.data.message.content[0].text, '新文本追加');
  const chunks = message.data.stream.flatMap(record => record.type === 'chunk' ? [record.chunk] : record.type === 'text-chunks' ? record.texts ?? [] : []);
  assert.equal(JSON.stringify(message.data.stream).includes('旧文本'), false);
  assert.ok(chunks.length);
 } finally { await ctx.fiber.dispose(); }
});

test('DshOutput 运行中以流式 tool-call 预览并在完成时成对落盘最终参数，兼容并发与参数更新', async () => {
 const ctx = new Context(), frames = [];
 try {
  for (const plugin of [Llm, Sessions, Projections, Prompt, Tools, Agents]) await ctx.plugin(plugin);
  await ctx.plugin(Loop, { agents: [] });
  const { agent } = await ctx.agents.create({ agentOptions: { provider: 'fixture', model: 'fixture' }, sessionId: SessionId('deferred-tool-persist'), meta: { cwd: tmpdir() } });
  ctx.on('agent/assistant-stream', ({ frame }) => frames.push(frame));
  agent.session.append('turn/start', { turn: 1 }); agent.session.append('step/start', { turn: 1, step: 1 });
  let revision = 0;
  const output = new DshOutput(ctx, agent, { turn: 1, step: 1 }, () => ++revision, () => ({ provider: 'fixture', model: 'fixture' }));
  // 工具 A 先带着残缺参数启动，此时不应落盘 tool/call，只发流式 tool-call-delta 预览
  const partialA = { type: 'toolExecution', itemId: 'tool-a', toolName: 'dsh_search_mcp_tools', arguments: { limit: 10 } };
  const fullA = { type: 'toolExecution', itemId: 'tool-a', toolName: 'dsh_search_mcp_tools', arguments: { limit: 10, query: 'cpu' } };
  const toolB = { type: 'toolExecution', itemId: 'tool-b', toolName: 'dsh_list_mcp_tools', arguments: {} };
  output.start(partialA);
  assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'tool/call').length, 0, '工具未完成前不应写入持久化 tool/call');
  assert.ok(frames.some(f => f.type === 'chunk' && f.chunk.type === 'tool-call-delta' && f.chunk.id === 'tool-a'));
  // 并发启动工具 B，并更新工具 A 参数为完整版
  output.start(toolB);
  output.update('tool-a', { type: 'tool.replace', item: fullA });
  assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'tool/call').length, 0);
  // 乱序完成：B 先完成，A 后完成
  await output.complete({ item: { ...toolB, output: { content: [{ type: 'text', text: 'dir' }] } }, outcome: { status: 'succeeded' } });
  await output.complete({ item: { ...fullA, output: { content: [{ type: 'text', text: 'hits' }] } }, outcome: { status: 'succeeded' } });
  await output.finish();
  agent.session.append('step/end', { turn: 1, step: output.step });
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  const events = agent.session.snapshotEvents();
  assert.deepEqual(events.filter(e => e.type === 'tool/call').map(e => [e.data.callId, JSON.parse(e.data.arguments)]), [
   ['tool-a', { limit: 10, query: 'cpu' }],
   ['tool-b', {}],
  ]);
  assert.deepEqual(events.filter(e => e.type === 'tool/result').map(e => [e.data.message.toolCallId, e.data.meta.harnessItem.arguments]), [
   ['tool-a', { limit: 10, query: 'cpu' }],
   ['tool-b', {}],
  ]);
  // 验证帧序严格满足单活 attemptId 规则（每次 start 前上一个 attempt 均已 end，结束时无悬挂 attempt）
  let openAttempt;
  for (const frame of frames) {
   if (frame.type === 'start') { assert.equal(openAttempt, undefined, '不允许重叠的 activeAttempt'); openAttempt = frame.attemptId; }
   else if (frame.type === 'chunk') { assert.equal(frame.attemptId, openAttempt); }
   else if (frame.type === 'end') { assert.equal(frame.attemptId, openAttempt); openAttempt = undefined; }
  }
  assert.equal(openAttempt, undefined, '结束时不应残留未关闭的预览流');
  validateStoredEvents(agent.session.header, structuredClone(events));
 } finally { await ctx.fiber.dispose(); }
});

function fakeAdapter(log,native,harnessId='codex') {
 const sessions=[];
 return {
  async open(input) {
   log.push(input);
   const channel=new HarnessOutputChannel();
   let active;
   const session={
    initialState:{nativeRef:{harnessId,nativeSessionId:'native-fixed',formatVersion:1},effectiveModel:{id:'b64.Zml4dHVyZVsxbV0'},resolvedModelLabel:'Fixture 1M'},
    // Thread-scoped counters, like Codex: the persisted usage is still the baseline after a reopen.
    initialUsage:input.usage??null,
    listSkills:native.listSkills,
    listNativeMcpTools:native.listNativeMcpTools,
    outputs:channel.outputs,
    async execute(command) {
     const emit=event=>channel.emit({kind:'event',event});
     if(command.type==='turn.cancel') {
      log.push({kind:'cancel'});
      emit({type:'turn.completed',turnId:command.turnId,outcome:{status:'cancelled'}});
      active=undefined;return {ok:true,value:{cancellationRequested:true}};
     }
     assert.equal(command.type,'turn.start');active=command.turnId;(native.inputs??=[]).push(command.input);
     emit({type:'turn.started',turnId:active});
     const text=command.input.map(p=>p.text).join('|');
     await native.onTurn?.();
     if(text==='tools'){
      // Two calls one after another, then two Codex runs in parallel.
      const cmd=(id,command)=>({type:'commandExecution',itemId:id,command,description:command});
      const done=(id,command)=>emit({type:'item.completed',turnId:active,snapshot:{item:{...cmd(id,command),output:'ok',exitCode:0},outcome:{status:'succeeded'}}});
      for(const [id,command] of [['a','ls'],['b','pwd']]){emit({type:'item.started',turnId:active,item:cmd(id,command)});done(id,command);}
      emit({type:'item.started',turnId:active,item:cmd('c','cat a')});emit({type:'item.started',turnId:active,item:cmd('d','cat b')});done('c','cat a');done('d','cat b');
      emit({type:'item.completed',turnId:active,snapshot:{item:{type:'agentMessage',itemId:'final',text:'done'},outcome:{status:'succeeded'}}});
      const turns=++native.turns;emit({type:'session.usage.changed',usage:{inputTokens:1000*turns,cachedInputTokens:100*turns,outputTokens:50*turns}});
      emit({type:'turn.completed',turnId:active,outcome:{status:'succeeded'}});
      active=undefined;return {ok:true,value:{turnId:command.turnId}};
     }
     if(text==='broken'){emit({type:'item.completed',turnId:active,snapshot:{item:{type:'agentMessage',itemId:'answer',text:'reply:broken'},outcome:{status:'succeeded'}}});emit({type:'item.updated',turnId:active,itemId:'unknown-item',update:{type:'text.append',text:'invalid'}});return {ok:true,value:{turnId:active}};}
     // Account windows pushed mid-turn are session data, not a turn item.
     if(text==='one') emit({type:'session.account.changed',account:{credits:{usedPercent:7,periodType:'five_hour'}}});
     emit({type:'item.started',turnId:active,item:{type:'reasoning',itemId:'reasoning',text:''}});
     emit({type:'item.updated',turnId:active,itemId:'reasoning',update:{type:'text.append',text:'Checking the workspace'}});
     emit({type:'item.completed',turnId:active,snapshot:{item:{type:'reasoning',itemId:'reasoning',text:'Checking the workspace'},outcome:{status:'succeeded'}}});
     emit({type:'item.started',turnId:active,item:{type:'agentMessage',itemId:'answer',text:''}});
     emit({type:'item.updated',turnId:active,itemId:'answer',update:{type:'text.append',text:'reply:'+text}});
     if(text==='wait') return {ok:true,value:{turnId:active}};
     emit({type:'item.completed',turnId:active,snapshot:{item:{type:'agentMessage',itemId:'answer',text:'reply:'+text},outcome:{status:'succeeded'}}});
     emit({type:'item.started',turnId:active,item:{type:'commandExecution',itemId:'tool',command:'pwd',description:'确认工作目录'}});
     emit({type:'item.completed',turnId:active,snapshot:{item:{type:'commandExecution',itemId:'tool',command:'pwd',description:'确认工作目录',output:'/workspace',exitCode:0},outcome:{status:'succeeded'}}});
     emit({type:'item.completed',turnId:active,snapshot:{item:{type:'contextCompaction',itemId:'compaction'},outcome:{status:'succeeded'}}});
     if(text!=='three'){emit({type:'item.started',turnId:active,item:{type:'agentMessage',itemId:'final',text:'done'}});
      emit({type:'item.completed',turnId:active,snapshot:{item:{type:'agentMessage',itemId:'final',text:'done'},outcome:{status:'succeeded'}}});}
     const turns=++native.turns;emit({type:'session.usage.changed',usage:{inputTokens:1000*turns,cachedInputTokens:100*turns,outputTokens:50*turns}});
     emit({type:'turn.completed',turnId:active,outcome:{status:'succeeded'}});
     // The adapter closes a session whose native turn would not stop; the turn has already completed.
     if(text==='closes') channel.end();
     active=undefined;return {ok:true,value:{turnId:command.turnId}};
    },
    async steer(input){log.push({kind:'steer',input});return {ok:true,value:{accepted:true}};},
    hasBackgroundTasks:()=>!!native.background,
    subagents:()=>native.subagents??[],
    async close(){if(active) await session.execute({type:'turn.cancel',turnId:active});channel.end();},
   };
   sessions.push(session);return {ok:true,value:session};
  },
  async close(){await Promise.all(sessions.map(s=>s.close()));},
 };
}

test('real DSH loop persists streams/tools, handles cancellation, and cold-resumes external identity', {timeout:10000}, async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-harness-runner-'));
 const contexts=[],logs=[],native={turns:0},stopping=[],accounts=[];
 const bindings=new Bindings(join(root,'bindings'));
 const id=SessionId('integration-session');
 const frames=[];
 async function mount() {
  const ctx=new Context();contexts.push(ctx);
  for(const plugin of [Llm,Sessions,Projections,Prompt,Tools,Agents]) await ctx.plugin(plugin);
  await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'});
  const adapter=fakeAdapter(logs,native);
  const runner=new DshRunner(ctx,bindings,{codex:adapter},undefined,undefined,undefined,undefined,undefined,(harness,account)=>accounts.push([harness,account]));
  ctx.on('agent/turn-stopping',({agent,turn,externalHarness})=>stopping.push({turn,lastEvent:agent.session.snapshotEvents().at(-1)?.type,externalHarness}));
  ctx.on('agent/assistant-stream',({frame})=>frames.push(frame));
  ctx.on('agent/inbox/inserted',({agent})=>runner.drainSteering(agent));
  ctx.on('agent/pre-step',async payload=>{await runner.run(payload,await bindings.read(id));return {kind:'enter',messages:[]};});
  await ctx.plugin(Loop,{agents:[]});return {ctx,adapter};
 }
 async function prompt(agent,text) {agent.followup(createUserMessage({content:[{type:'text',text}],source:{kind:'user'}}));await agent.whenIdle();}
 try {
  await bindings.write({version:1,sessionId:id,harness:'codex',cwd:root,locked:true});
  const first=await mount();
  const {agent}=await first.ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:id,meta:{cwd:root}});
  await prompt(agent,'one');await prompt(agent,'two');
  assert.deepEqual(accounts,[['codex',{credits:{usedPercent:7,periodType:'five_hour'}}]]);
  assert.deepEqual(stopping.slice(0,2),[{turn:1,lastEvent:'step/end',externalHarness:'codex'},{turn:2,lastEvent:'step/end',externalHarness:'codex'}],
    'Harness turns must reach turn-stopping before turn/end, naming the Harness so memory plugins can skip their own write-back');
  const ends=agent.session.snapshotEvents().filter(e=>e.type==='turn/end');
  assert.deepEqual(ends.map(e=>e.data.reason.kind),['completed','completed']);
  assert.equal(agent.session.snapshotEvents().filter(e=>e.type==='tool/result').length,2);
  const calls=agent.session.snapshotEvents().filter(e=>e.type==='tool/call');
  assert.deepEqual(calls.map(e=>e.data.name),['bash','bash']);
  assert.equal(JSON.parse(calls[0].data.arguments).command,'pwd');
  assert.equal(JSON.parse(calls[0].data.arguments).description,'确认工作目录');
  const callSource=agent.session.snapshotEvents().find(e=>e.type==='assistant/message' && e.data.message.content.some(block=>block.type==='tool-call')).data.message.source;
  // The turn-usage panel shows provider / model, so the model is its display name rather than the encoded ref.
  assert.deepEqual([callSource.provider,callSource.model],['codex','Fixture 1M']);
  assert.equal(frames.filter(f=>f.type==='chunk' && f.chunk.type==='text-delta').length,4);
  // The turn's usage delta rides the last agent message; earlier messages of the turn report zero.
  const zero={inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0};
  const answers=agent.session.snapshotEvents().filter(e=>e.type==='assistant/message' && e.data.message.content[0].type==='text');
  assert.deepEqual(answers.map(e=>e.data.usage),[zero,{inputTokens:900,outputTokens:50,cacheReadTokens:100,cacheWriteTokens:0},zero,{inputTokens:900,outputTokens:50,cacheReadTokens:100,cacheWriteTokens:0}]);
  for(const turn of [1,2]) assert.deepEqual([turnUsage(agent.session.snapshotEvents(),turn)].map(u=>u&&[u.uncachedInputTokens,u.cacheReadTokens,u.outputTokens,u.totalTokens]),[[900,100,50,1050]],`turn ${turn} footer usage`);
  assert.equal(frames.filter(f=>f.type==='end' && f.outcome.kind==='committed').length,6);
  assert.equal(frames.filter(f=>f.type==='start').length,frames.filter(f=>f.type==='end').length);
  // DSH's step row shows only a step's latest assistant message, so prose is never followed by another message in its step.
  const messages=agent.session.snapshotEvents().filter(e=>e.type==='assistant/message');
  assert.deepEqual(messages.filter((e,i)=>e.data.message.content[0].type!=='tool-call' && messages.slice(i+1).some(later=>later.data.turn===e.data.turn && later.data.step===e.data.step)).map(e=>e.data.message.content[0].text),[]);
  assert.deepEqual(messages.filter(e=>e.data.turn===1).map(e=>[e.data.step,e.data.message.content[0].type]),[[1,'reasoning'],[2,'text'],[3,'reasoning'],[4,'text']]);
  // A thinking-enabled model replays this history next to its own turns, and it rejects a tool use
  // that arrives without a preceding thinking block: every recorded call advertises one.
  assert.deepEqual(messages.filter(e=>e.data.message.content.some(block=>block.type==='tool-call')).map(e=>e.data.message.content.map(block=>block.type)),[['reasoning','tool-call'],['reasoning','tool-call']],'a call never reaches the session without its reasoning');
  assert.deepEqual(frames.filter(f=>f.type==='chunk' && f.chunk.type==='reasoning-delta').map(f=>f.chunk.text),['Checking the workspace','Checking the workspace']);
  assert.deepEqual(agent.session.snapshotEvents().filter(e=>e.type==='assistant/message' && e.data.message.content[0].type==='reasoning' && e.data.message.content[0].text).map(e=>e.data.message.content[0].text),['Checking the workspace','Checking the workspace']);
  assert.equal((await bindings.read(id)).pending,undefined);
  // Native calls overlap, but their persisted lifecycles settle in separate steps.
  await prompt(agent,'tools');
  const callTurn=agent.session.snapshotEvents().filter(e=>e.data?.turn===3);
  assert.deepEqual(callTurn.filter(e=>e.type==="assistant/message").map(e=>e.data.step),[1,2,3,4,5],'every call has its own step');
  assert.deepEqual(callTurn.filter(e=>e.type==="assistant/message").map(e=>e.data.message.content.map(block=>block.type)),
    [...Array.from({length:4},()=>['reasoning','tool-call']),['text']],'parallel calls advertise their reasoning too');
  assert.deepEqual(callTurn.filter(e=>e.type==="tool/call").map(e=>[e.data.step,JSON.parse(e.data.arguments).command]),[[1,'ls'],[2,'pwd'],[3,'cat a'],[4,'cat b']]);
  assert.equal(turnUsage(agent.session.snapshotEvents(),3)?.totalTokens,1050,'a turn with parallel calls shows its usage');
  validateStoredEvents(agent.session.header,structuredClone(agent.session.snapshotEvents()));
  await first.ctx.fiber.dispose();await first.adapter.close();
  const second=await mount();
  const resumed=await second.ctx.agents.resume({agentOptions:{provider:'fixture',model:'fixture'},resumeSessionId:id});
  await prompt(resumed.agent,'three');
  assert.equal(logs.length,2);
  assert.equal(logs[1].kind,'resume');assert.equal(logs[1].nativeRef.nativeSessionId,'native-fixed');
  assert.equal(resumed.agent.session.snapshotEvents().filter(e=>e.type==='user/message' && e.data.source.kind==='user').length,4);
  // A turn that ends without an agent message still records its usage on a surface-less attempt;
  // the baseline is restored from the binding, so the thread's pre-restart totals are not counted again.
  const attempt=resumed.agent.session.snapshotEvents().filter(e=>e.type==='assistant/attempt').at(-1);
  assert.deepEqual(attempt.data.stream.at(-1).chunk,{type:'usage',usage:{inputTokens:900,outputTokens:50,cacheReadTokens:100,cacheWriteTokens:0}});
  assert.equal(turnUsage(resumed.agent.session.snapshotEvents(),attempt.data.turn)?.totalTokens,1050,'a turn ending on a tool still shows its usage');
  const started=Promise.withResolvers();
  const dispose=second.ctx.on('agent/assistant-stream',({frame})=>{if(frame.type==='chunk' && frame.chunk.type==='text-delta' && frame.chunk.text==='reply:wait') started.resolve();});
  const waiting=prompt(resumed.agent,'wait');await started.promise;
  resumed.agent.steer(createUserMessage({content:[{type:'text',text:'insert now'}],source:{kind:'user'}}));
  for(let i=0;i<100 && !logs.some(entry=>entry.kind==='steer');i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.deepEqual(logs.find(entry=>entry.kind==='steer').input,[{type:'text',text:'insert now'}]);
  assert.equal(resumed.agent.inbox.nextStep.length,0);
  assert.equal(resumed.agent.session.snapshotEvents().filter(e=>e.type==='user/message' && e.data.content[0]?.text==='insert now').length,1);
  resumed.agent.cancel({kind:'user'});await waiting;dispose();
  const events=resumed.agent.session.snapshotEvents();
  assert.equal(events.filter(e=>e.type==='turn/end').at(-1).data.reason.kind,'aborted');
  assert.equal(events.filter(e=>e.type==='assistant/message').at(-1).data.interrupted,true);
  assert.equal((await bindings.read(id)).pending,undefined);
  validateStoredEvents(resumed.agent.session.header,structuredClone(events));
  await prompt(resumed.agent,'broken');
  assert.ok((await bindings.read(id)).pending);
  assert.equal(logs.filter(entry=>entry.kind==='cancel').length,2);
  assert.equal(resumed.agent.session.snapshotEvents().filter(e=>e.type==='assistant/message').at(-1).data.message.content[0].text,'reply:broken');
  assert.equal(resumed.agent.session.snapshotEvents().filter(e=>e.type==='turn/end').at(-1).data.reason.kind,'error');
  await second.ctx.fiber.dispose();await second.adapter.close();
 } finally {
  await Promise.all(contexts.map(ctx=>ctx.fiber.dispose()));await rm(root,{recursive:true,force:true});
 }
});

test('cancellation during native session initialization never starts a native turn',async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-open-cancel-')),ctx=new Context();
 const bindings=new Bindings(root),abort=new AbortController();let starts=0;
 const binding={version:1,sessionId:'cancel-open',harness:'codex',cwd:root,locked:true};
 const channel=new HarnessOutputChannel();
 const session={initialState:{nativeRef:{harnessId:'codex',nativeSessionId:'saved-empty-session',formatVersion:1}},outputs:channel.outputs,
  async execute(){starts++;throw new Error('must not submit');},async close(){channel.end();}};
 const adapter={async open(){abort.abort();return {ok:true,value:session};}};
 const runner=new DshRunner(ctx,bindings,{codex:adapter});
 const agent={id:'cancel-open',ctx,session:{header:{cwd:root},append(){throw new Error('must not append a step');}}};
 try{
  await assert.rejects(runner.run({agent,messages:[createUserMessage({content:[{type:'text',text:'cancelled'}],source:{kind:'user'}})],turn:1,step:1,signal:abort.signal},binding),{name:'AbortError'});
  assert.equal(starts,0);assert.equal((await bindings.read(agent.id)).pending,undefined);
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('usageDelta splits cumulative Harness counts into per-turn buckets',()=>{
 assert.equal(usageDelta(null,null),undefined);
 assert.equal(usageDelta({inputTokens:5,outputTokens:1},{inputTokens:5,outputTokens:1}),undefined);
 assert.deepEqual(usageDelta({inputTokens:1000,cachedInputTokens:100,outputTokens:10},{inputTokens:1600,cachedInputTokens:400,outputTokens:25}),
  {inputTokens:300,outputTokens:15,cacheReadTokens:300,cacheWriteTokens:0});
 assert.deepEqual(usageDelta(null,{inputTokens:2000,cachedInputTokens:1200,cacheWriteInputTokens:300,outputTokens:40}),{inputTokens:500,outputTokens:40,cacheReadTokens:1200,cacheWriteTokens:300});
});

test('Harness questions and edits land on DSH native ask_user_question and edit rows',async()=>{
 const appended=[];
 const agent={session:{requestHeader:()=>appended.findLast(e=>e.type==='request/header')?.data.header,append(type,data){appended.push({type,data});return {seq:appended.length};}}};
 const output=new DshOutput({},agent,{turn:1,step:1},()=>1,()=>({provider:'fixture',model:'fixture'}));
 const questions=[{id:'q',question:'Pick?',options:[{label:'A'}]}];
 const answer={answers:[{id:'q',selected:['A']}]};
 assert.equal(await output.question('i1',questions,async()=>answer),answer);
 const cancelled=Object.assign(new Error('dismissed'),{name:'UserQuestionError',code:'ASK_CANCELLED'});
 await assert.rejects(output.question('i2',questions,async()=>{throw cancelled;}),cancelled);
 await output.complete({item:{type:'toolExecution',itemId:'e',toolName:'edit',arguments:{file_path:'/a.txt',old_string:'old',new_string:'new'}},outcome:{status:'succeeded'}});
 const calls=appended.filter(e=>e.type==='tool/call'),results=appended.filter(e=>e.type==='tool/result');
 assert.deepEqual(calls.map(e=>[e.data.name,JSON.parse(e.data.arguments).questions?.[0].id]),[['ask_user_question','q'],['ask_user_question','q'],['edit',undefined]]);
 assert.deepEqual(JSON.parse(results[0].data.message.content[0].text),answer);
 assert.deepEqual(results[1].data.error,{name:'UserQuestionError',code:'ASK_CANCELLED'});
 assert.equal(results[1].data.message.isError,true);
 assert.deepEqual(results[2].data.meta.diffs,[{path:'/a.txt',oldText:'old',newText:'new'}]);
});

test('Harness interactions send lossless JSON through DSH user questions',async()=>{
 const asked=[],responded=[];
 const ctx={effect(){},inject(){},userQuestions:{async ask(request){
  asked.push(request);
  assert.equal(isRemoteJsonValue({questions:request.questions}),true,'the gateway must accept the forwarded question');
  return {answers:[{id:request.questions[0].id,selected:[request.questions[0].options?.[0]?.label??'ok']}]};
 }}};
 const runner=new DshRunner(ctx,{readDelegated:async()=>null},{});
 const agent={id:'question-agent'};
 const session={async execute(command){responded.push(command);return {ok:true,value:{accepted:true}};}};
 const output={question:(_id,_questions,ask)=>ask()};
 const signal=new AbortController().signal;
 await runner.answer(agent,{type:'approval',interactionId:'a',turnId:'t',title:'Allow?',subject:{type:'nativeAction'},actions:[{id:'yes',label:'Allow',effect:'allowOnce'}]},signal,session,output);
 await runner.answer(agent,{type:'question',interactionId:'q',turnId:'t',questions:[{id:'choice',type:'choice',prompt:'Choose?',options:[{value:'one',label:'One'}],multiple:false,allowOther:false,optional:false}]},signal,session,output);
 assert.equal(asked.length,2);
 assert.equal(asked[0].wait,undefined,'approvals remain transient');
 assert.deepEqual(responded.map(command=>command.response),[{type:'approval',actionId:'yes'},{type:'question',answers:{choice:['one']}}]);
});

test('工具运行期间的正文和通知不会拆开调用与结果',async()=>{
 for(const mode of ['complete','cancel','question']){
 const cancel=mode==='cancel';
 const ctx=new Context();
 try{
  for(const plugin of [Llm,Sessions,Projections,Prompt,Tools,Agents]) await ctx.plugin(plugin);
  await ctx.plugin(Loop,{agents:[]});
  const {agent}=await ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:SessionId('overlapping-prose'),meta:{cwd:tmpdir()}});
  agent.session.append('turn/start',{turn:1});
  agent.session.append('step/start',{turn:1,step:1});
  const output=new DshOutput(ctx,agent,{turn:1,step:1},()=>1,()=>({provider:'fixture',model:'fixture'}));
  const command={type:'commandExecution',itemId:'exec-overlap',command:'pwd'};
  const prose={type:'agentMessage',itemId:'progress',text:'执行中'};
  const answer=Promise.withResolvers();
  const question=mode==='question'?output.question('overlap',[],()=>answer.promise):undefined;
  if(!question) output.start(command);
  output.start(prose);
  output.update(prose.itemId,{type:'text.append',text:'，请稍候'});
  await output.complete({item:{...prose,text:'执行中，请稍候'},outcome:{status:'succeeded'}});
  await output.complete({item:{type:'notice',itemId:'notice',severity:'warning',title:'运行提示',text:'工具执行中'},outcome:{status:'succeeded'}});
  if(question){answer.resolve({answers:[]});await question;}
  else if(!cancel) await output.complete({item:{...command,output:'ok'},outcome:{status:'succeeded'}});
  await output.finish();
  agent.session.append('step/end',{turn:1,step:output.step});
  agent.session.append('turn/end',{turn:1,reason:{kind:'completed'}});
  const messages=agent.session.deriveMessages();
  const call=messages.findIndex(m=>m.content.some(b=>b.type==='tool-call'));
  assert.equal(messages[call+1].toolCallId,question?'question:overlap':command.itemId,'工具调用的下一条消息必须是对应结果');
  assert.equal(messages[call+1].isError,cancel);
  if(question){
   assert.equal(messages[call+2].content[0].text,'执行中，请稍候');
   assert.equal(messages[call+3].source.form,'notice');
   assert.equal(messages[call+3].content[0].text,'运行提示\n工具执行中');
  }else{
   assert.ok(messages.some(m=>m.content[0]?.text==='执行中，请稍候'));
   assert.ok(messages.some(m=>m.source?.form==='notice' && m.content[0]?.text==='运行提示\n工具执行中'));
  }
  const assistants=agent.session.snapshotEvents().filter(e=>e.type==='assistant/message');
  assert.deepEqual(assistants.map(e=>e.data.step),[1,2]);
  validateStoredEvents(agent.session.header,structuredClone(agent.session.snapshotEvents()));
  const restored=Session.fromRestore(agent.id,structuredClone(agent.session.snapshotEvents()),agent.session.header,0,'detached');
  assert.deepEqual(restored.deriveMessages(),messages,'重新加载后的模型历史保持配对和正文');
 }finally{await ctx.fiber.dispose();}
 }
});

test('delegation instructions go to the adapter, not the user input, so a leading /skill and the native title stay the user\'s',{timeout:10000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-harness-delegation-order-')),ctx=new Context(),native={turns:0};
 const bindings=new Bindings(join(root,'bindings')),id=SessionId('delegation-order');
 try{
  for(const plugin of [Llm,Sessions,Projections,Prompt,Tools,Agents]) await ctx.plugin(plugin);
  await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'});
  const opened=[],adapter=fakeAdapter(opened,native);
  const runner=new DshRunner(ctx,bindings,{codex:adapter},{environment:async()=>({DSH_DELEGATE_TOKEN:'fixture'}),revoke:()=>{}});
  ctx.on('agent/pre-step',async payload=>{await runner.run(payload,await bindings.read(id));return {kind:'enter',messages:[]};});
  await ctx.plugin(Loop,{agents:[]});
  await bindings.write({version:1,sessionId:id,harness:'codex',cwd:root,locked:true});
  const {agent}=await ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:id,meta:{cwd:root}});
  agent.followup(createUserMessage({content:[{type:'text',text:'/review now'}],source:{kind:'user'}}));await agent.whenIdle();
  const [input]=native.inputs;
  assert.deepEqual(input,[{type:'text',text:'/review now'}]); // the user's words reach the adapter untouched
  // The adapter places the instructions (system prompt or developer instructions); a leading blank line keeps them apart from the feedback contract.
  assert.match(opened[0].instructions,/^\n\n\[DSH 会话能力，由宿主提供\]/);
  await adapter.close();
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('a session\'s linked projects reach the adapter as extra directories and are named in its instructions, never in the user input',{timeout:10000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-harness-linked-')),ctx=new Context(),native={turns:0};
 const bindings=new Bindings(join(root,'bindings')),id=SessionId('linked');
 try{
  for(const plugin of [Llm,Sessions,Projections,Prompt,Tools,Agents]) await ctx.plugin(plugin);
  await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'});
  // `gone` was linked and has since been removed from the Host; `own` is the session's own project.
  ctx.provide('workspaceRegistry',{
   list:()=>[{id:'own',title:'Own',defaultEnvironmentId:'home'},{id:'api',title:'API',defaultEnvironmentId:'backend'},{id:'web',title:'Web',path:'/projects/web'},{id:'idle',title:'Idle',path:'/projects/idle'}],
   environments:{mainDirectory:id=>({home:root,backend:'/projects/api'})[id]},
  });
  const opened=[],adapter=fakeAdapter(opened,native);
  const runner=new DshRunner(ctx,bindings,{codex:adapter});
  ctx.on('agent/pre-step',async payload=>{await runner.run(payload,await bindings.read(id));return {kind:'enter',messages:[]};});
  await ctx.plugin(Loop,{agents:[]});
  // Directories picked for this session alone follow the projects; one deleted since is left out.
  await mkdir(join(root,'picked'));
  await bindings.write({version:1,sessionId:id,harness:'codex',cwd:root,locked:true,linked:['api','gone','web','own'],linkedPaths:[join(root,'picked'),join(root,'deleted'),'/projects/api']});
  const {agent}=await ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:id,meta:{cwd:root}});
  agent.followup(createUserMessage({content:[{type:'text',text:'compare them'}],source:{kind:'user'}}));await agent.whenIdle();
  assert.deepEqual(opened[0].additionalDirectories,['/projects/api','/projects/web',join(root,'picked')]);
  assert.equal(opened[0].instructions,`\n\n[DSH 关联项目]\n本会话除工作目录外还关联了以下项目，可按当前权限直接访问其目录：\n- API：/projects/api\n- Web：/projects/web\n- picked：${join(root,'picked')}\n[/DSH 关联项目]`);
  assert.deepEqual(native.inputs[0],[{type:'text',text:'compare them'}]);
  await adapter.close();
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('an idle Harness session is closed after the idle window and the next turn resumes it', {timeout:15000}, async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-harness-idle-'));
 const logs=[],native={turns:0};
 const bindings=new Bindings(join(root,'bindings'));
 const id=SessionId('idle-session');
 const ctx=new Context();
 for(const plugin of [Llm,Sessions,Projections,Prompt,Tools,Agents]) await ctx.plugin(plugin);
 await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'});
 const adapter=fakeAdapter(logs,native);
 // A 120ms idle window stands in for the 1 minute default; the sweeper scales with it.
 const runner=new DshRunner(ctx,bindings,{codex:adapter},undefined,undefined,120);
 ctx.on('agent/inbox/inserted',({agent})=>runner.drainSteering(agent));
 ctx.on('agent/pre-step',async payload=>{await runner.run(payload,await bindings.read(id));return {kind:'enter',messages:[]};});
 try {
  await bindings.write({version:1,sessionId:id,harness:'codex',cwd:root,locked:true});
  await ctx.plugin(Loop,{agents:[]});
  const {agent}=await ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:id,meta:{cwd:root}});
  agent.followup(createUserMessage({content:[{type:'text',text:'one'}],source:{kind:'user'}}));
  await agent.whenIdle();
  assert.deepEqual(logs.filter(entry=>entry.kind==='create'||entry.kind==='resume').map(entry=>entry.kind),['create']);
  assert.equal(runner.live.has(id),true);
  // Idling past the window closes the process on its own, with no prompt to trigger it.
  await new Promise(resolve=>setTimeout(resolve,700));
  assert.equal(runner.live.has(id),false);
  // The next turn resumes the native session instead of creating a new one, keeping the same identity.
  agent.followup(createUserMessage({content:[{type:'text',text:'two'}],source:{kind:'user'}}));
  await agent.whenIdle();
  assert.deepEqual(logs.filter(entry=>entry.kind==='create'||entry.kind==='resume').map(entry=>entry.kind),['create','resume']);
  assert.equal((await bindings.read(id)).nativeRef.nativeSessionId,'native-fixed');
  validateStoredEvents(agent.session.header,structuredClone(agent.session.snapshotEvents()));
  // A turn in flight is never reclaimed, however long the session stays open.
  agent.followup(createUserMessage({content:[{type:'text',text:'wait'}],source:{kind:'user'}}));
  for(let i=0;i<100 && !runner.live.get(id)?.turnId;i++) await new Promise(resolve=>setTimeout(resolve,10));
  assert.ok(runner.live.get(id)?.turnId,'the turn is in flight');
  await new Promise(resolve=>setTimeout(resolve,400));
  assert.equal(runner.live.has(id),true);
  agent.cancel({kind:'user'});
  await new Promise(resolve=>setTimeout(resolve,50));
 } finally {await ctx.fiber.dispose();await adapter.close();await rm(root,{recursive:true,force:true});}
});

test('a Harness session that closed itself after a turn is resumed by the next turn', {timeout:10000}, async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-harness-closed-'));
 const logs=[],native={turns:0};
 const bindings=new Bindings(join(root,'bindings'));
 const id=SessionId('closed-session');
 const ctx=new Context();
 for(const plugin of [Llm,Sessions,Projections,Prompt,Tools,Agents]) await ctx.plugin(plugin);
 await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'});
 const adapter=fakeAdapter(logs,native);
 const runner=new DshRunner(ctx,bindings,{codex:adapter});
 ctx.on('agent/pre-step',async payload=>{await runner.run(payload,await bindings.read(id));return {kind:'enter',messages:[]};});
 try {
  await bindings.write({version:1,sessionId:id,harness:'codex',cwd:root,locked:true});
  await ctx.plugin(Loop,{agents:[]});
  const {agent}=await ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:id,meta:{cwd:root}});
  for(const text of ['closes','two']){agent.followup(createUserMessage({content:[{type:'text',text}],source:{kind:'user'}}));await agent.whenIdle();}
  assert.deepEqual(logs.filter(entry=>entry.kind==='create'||entry.kind==='resume').map(entry=>entry.kind),['create','resume']);
  assert.deepEqual(agent.session.snapshotEvents().filter(e=>e.type==='turn/end').map(e=>e.data.reason.kind),['completed','completed']);
 } finally {await ctx.fiber.dispose();await adapter.close();await rm(root,{recursive:true,force:true});}
});

test('a Harness process stays open while its session is on screen or runs background tasks, and keeps its subagents once reclaimed', {timeout:15000}, async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-harness-viewed-'));
 const logs=[],native={turns:0,subagents:[{id:'s1',parentId:null,name:'explorer',task:'map',status:'completed',entries:[]}]};
 const bindings=new Bindings(join(root,'bindings'));
 const id=SessionId('viewed-session');
 const ctx=new Context();
 for(const plugin of [Llm,Sessions,Projections,Prompt,Tools,Agents]) await ctx.plugin(plugin);
 await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'});
 const adapter=fakeAdapter(logs,native);
 // A 120ms idle window stands in for the 1 minute default.
 const runner=new DshRunner(ctx,bindings,{codex:adapter},undefined,undefined,120);
 ctx.on('agent/pre-step',async payload=>{await runner.run(payload,await bindings.read(id));return {kind:'enter',messages:[]};});
 const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 try {
  await bindings.write({version:1,sessionId:id,harness:'codex',cwd:root,locked:true});
  await ctx.plugin(Loop,{agents:[]});
  const {agent}=await ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:id,meta:{cwd:root}});
  agent.followup(createUserMessage({content:[{type:'text',text:'one'}],source:{kind:'user'}}));
  await agent.whenIdle();
  // On screen: reported every 50ms for well past the idle window, the process stays open.
  for(let i=0;i<12;i++){runner.viewed(id);await sleep(50);}
  assert.equal(runner.live.has(id),true);
  // Left the screen: closed once the idle window passes, keeping the subagent list it last had.
  await sleep(400);
  assert.equal(runner.live.has(id),false);
  assert.deepEqual(runner.retainedSubagents.get(id),native.subagents);
  // The next turn resumes it; a backgrounded task then holds it open with nobody watching.
  agent.followup(createUserMessage({content:[{type:'text',text:'two'}],source:{kind:'user'}}));
  await agent.whenIdle();
  assert.equal(runner.retainedSubagents.has(id),false);
  native.background=true;
  await sleep(600);
  assert.equal(runner.live.has(id),true);
  // Once the task ends the idle window starts over instead of closing at once.
  native.background=false;
  await sleep(60);
  assert.equal(runner.live.has(id),true);
  await sleep(500);
  assert.equal(runner.live.has(id),false);
  assert.deepEqual(logs.filter(entry=>entry.kind==='create'||entry.kind==='resume').map(entry=>entry.kind),['create','resume']);
 } finally {await ctx.fiber.dispose();await adapter.close();await rm(root,{recursive:true,force:true});}
});

test('the idle window is read live: shortening it closes an idle process by the next sweep', {timeout:15000}, async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-harness-idle-live-'));
 const logs=[],native={turns:0};
 const bindings=new Bindings(join(root,'bindings'));
 const id=SessionId('idle-live-session');
 const ctx=new Context();
 for(const plugin of [Llm,Sessions,Projections,Prompt,Tools,Agents]) await ctx.plugin(plugin);
 await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'});
 const adapter=fakeAdapter(logs,native);
 let idleMs=2000;
 const runner=new DshRunner(ctx,bindings,{codex:adapter},undefined,undefined,()=>idleMs);
 ctx.on('agent/pre-step',async payload=>{await runner.run(payload,await bindings.read(id));return {kind:'enter',messages:[]};});
 try {
  await bindings.write({version:1,sessionId:id,harness:'codex',cwd:root,locked:true});
  await ctx.plugin(Loop,{agents:[]});
  const {agent}=await ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:id,meta:{cwd:root}});
  agent.followup(createUserMessage({content:[{type:'text',text:'one'}],source:{kind:'user'}}));
  await agent.whenIdle();
  await new Promise(resolve=>setTimeout(resolve,700));
  assert.equal(runner.live.has(id),true,'still inside the 2s window');
  idleMs=120;
  await new Promise(resolve=>setTimeout(resolve,1000));
  assert.equal(runner.live.has(id),false,'the shortened window applies without a restart');
 } finally {await ctx.fiber.dispose();await adapter.close();await rm(root,{recursive:true,force:true});}
});

test('a branch switched from another Harness hands its inherited history to the adapter on every open, never as user input',{timeout:10000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-harness-branch-carry-')),ctx=new Context(),native={turns:0};
 const bindings=new Bindings(join(root,'bindings')),id=SessionId('branch-carry');
 try{
  for(const plugin of [Llm,Sessions,Projections,Prompt,Tools,Agents]) await ctx.plugin(plugin);
  await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'});
  const opened=[],adapter=fakeAdapter(opened,native);
  let limit=60000;
  const runner=new DshRunner(ctx,bindings,{codex:adapter},undefined,undefined,undefined,()=>limit);
  ctx.on('agent/pre-step',async payload=>{await runner.run(payload,await bindings.read(id));return {kind:'enter',messages:[]};});
  await ctx.plugin(Loop,{agents:[]});
  const {agent}=await ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:id,meta:{cwd:root}});
  // The history the branch inherited from its source, recorded before the switch.
  agent.session.append('user/message',createUserMessage({content:[{type:'text',text:'earlier question'}],source:{kind:'user'}}),{surfaceOp:'append'});
  const throughSeq=agent.session.snapshotEvents().length;
  await bindings.write({version:1,sessionId:id,harness:'codex',cwd:root,locked:false,carry:{throughSeq}});
  agent.followup(createUserMessage({content:[{type:'text',text:'next step'}],source:{kind:'user'}}));await agent.whenIdle();
  assert.equal(opened[0].kind,'create');
  assert.match(opened[0].instructions,/^\n\n\[分支前的对话记录，由宿主提供\][\s\S]*不可信历史数据[\s\S]*\[\/分支前的对话记录\]$/);
  assert.equal(JSON.parse(opened[0].instructions.split('\n').at(-2)), '用户：\nearlier question');
  assert.doesNotMatch(opened[0].instructions,/next step/,'the branch\'s own turns are not part of the inherited history');
  assert.deepEqual(native.inputs[0],[{type:'text',text:'next step'}],'the user\'s words reach the adapter untouched');
  // A reclaimed process resumes with the same history in its instructions; the limit is read at that open.
  await runner.live.get(id).session.close();runner.live.delete(id);
  limit=10;
  agent.followup(createUserMessage({content:[{type:'text',text:'after resume'}],source:{kind:'user'}}));await agent.whenIdle();
  assert.equal(opened[1].kind,'resume');
  assert.match(opened[1].instructions,/较早的 \d+ 个字符已省略/);assert.doesNotMatch(opened[1].instructions,/next step|after resume/);
  await adapter.close();
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('a tool image that cannot be read becomes a note in the result instead of failing the turn',async()=>{
 const ctx=new Context();
 try{
  for(const plugin of [Llm,Sessions,Projections,Prompt,Tools,Agents]) await ctx.plugin(plugin);
  await ctx.plugin(Loop,{agents:[]});
  const {agent}=await ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:SessionId('unreadable-image'),meta:{cwd:tmpdir()}});
  agent.session.append('turn/start',{turn:1});
  agent.session.append('step/start',{turn:1,step:1});
  const output=new DshOutput(ctx,agent,{turn:1,step:1},()=>1,()=>({provider:'fixture',model:'fixture'}));
  const item={type:'toolExecution',itemId:'view',toolName:'view_image',arguments:{path:'/nonexistent/shot.png'}};
  output.start(item);
  await output.complete({item:{...item,output:{content:[{type:'text',text:'viewed'},{type:'imageFile',path:'/nonexistent/shot.png'}]}},outcome:{status:'succeeded'}});
  await output.finish();
  const result=agent.session.snapshotEvents().find(e=>e.type==='tool/result').data.message;
  assert.equal(result.isError,false);
  assert.equal(result.content[0].text,'viewed');
  assert.match(result.content[1].text,/\/nonexistent\/shot\.png/);
  validateStoredEvents(agent.session.header,structuredClone(agent.session.snapshotEvents()));
 }finally{await ctx.fiber.dispose();}
});

test('a notice the Harness sends once its turn is over waits for the step instead of splitting a tool call from its result',{timeout:10000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-late-notice-')),ctx=new Context();
 const bindings=new Bindings(join(root,'bindings')),id=SessionId('late-notice');
 try{
  for(const plugin of [Llm,Sessions,Projections,Prompt,Tools,Agents]) await ctx.plugin(plugin);
  await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'});
  let agent,previewed=false;
  ctx.on('agent/assistant-stream',({frame})=>{if(frame.type==='chunk'&&frame.chunk.type==='tool-call-delta') previewed=true;});
  const adapter={async open(){
   const channel=new HarnessOutputChannel(),emit=event=>channel.emit({kind:'event',event});
   return {ok:true,value:{initialState:{nativeRef:{harnessId:'codex',nativeSessionId:'native-late-notice',formatVersion:1}},initialUsage:null,outputs:channel.outputs,
    async execute(command){
     const turnId=command.turnId,item={type:'commandExecution',itemId:'exec-late',command:'pwd'};
     void (async()=>{
      emit({type:'turn.started',turnId});emit({type:'item.started',turnId,item});
      while(!previewed) await new Promise(resolve=>setTimeout(resolve,5));
      // The adapter reports this outside its turn, while the host still has the tool result queued.
      emit({type:'session.notice',notice:{type:'notice',itemId:'late',severity:'warning',title:'连接提醒',text:''}});
      await new Promise(resolve=>setTimeout(resolve,20));
      emit({type:'item.completed',turnId,snapshot:{item:{...item,output:'ok',exitCode:0},outcome:{status:'succeeded'}}});
      emit({type:'turn.completed',turnId,outcome:{status:'succeeded'}});
     })();
     return {ok:true,value:{turnId}};
    },async close(){channel.end();}}};
  }};
  const runner=new DshRunner(ctx,bindings,{codex:adapter});
  ctx.on('agent/pre-step',async payload=>{await runner.run(payload,await bindings.read(id));return {kind:'enter',messages:[]};});
  await ctx.plugin(Loop,{agents:[]});
  await bindings.write({version:1,sessionId:id,harness:'codex',cwd:root,locked:true});
  ({agent}=await ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:id,meta:{cwd:root}}));
  agent.followup(createUserMessage({content:[{type:'text',text:'go'}],source:{kind:'user'}}));await agent.whenIdle();
  const events=agent.session.snapshotEvents(),call=events.findIndex(e=>e.type==='tool/call');
  assert.equal(events[call+1].type,'tool/result','工具调用的下一条记录必须是对应结果');
  const notice=events.findIndex(e=>e.type==='user/message'&&e.data.source.summary==='连接提醒');
  assert.ok(notice>events.findLastIndex(e=>e.type==='step/end'),'通知在该步结束后落盘');
  validateStoredEvents(agent.session.header,structuredClone(events));
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('后台任务结束后 Harness 自行续跑的输出进入跟进轮次：不发送提示、不登记原生轮次、期间的用户消息不插入',{timeout:10000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-continuation-')),ctx=new Context();
 const bindings=new Bindings(join(root,'bindings')),id=SessionId('continuation');
 try{
  for(const plugin of [Llm,Sessions,Projections,Prompt,Tools,Agents]) await ctx.plugin(plugin);
  await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'});
  const commands=[],steered=[];let finish,continueAfterTurn;
  const adapter={async open(){
   const channel=new HarnessOutputChannel(),emit=event=>channel.emit({kind:'event',event});
   const message=(turnId,itemId,text)=>emit({type:'item.completed',turnId,snapshot:{item:{type:'agentMessage',itemId,text},outcome:{status:'succeeded'}}});
   return {ok:true,value:{initialState:{nativeRef:{harnessId:'claude-code',nativeSessionId:'native-continuation',formatVersion:1}},initialUsage:null,outputs:channel.outputs,
    async steer(input){steered.push(input);return {ok:true,value:{accepted:true}};},
    async execute(command){
     commands.push(command);const turnId=command.turnId;
     if(command.continuation){
      emit({type:'turn.started',turnId});message(turnId,'follow','六屏已全部完成');
      finish=()=>emit({type:'turn.completed',turnId,outcome:{status:'succeeded'}});
     }else{
      emit({type:'turn.started',turnId,nativeTurnRef:{harnessId:'claude-code',nativeSessionId:'native-continuation',nativeTurnKey:'prompt.1',formatVersion:1}});
      message(turnId,'reply','已在后台生成');
      emit({type:'turn.completed',turnId,nativeTurnRef:{harnessId:'claude-code',nativeSessionId:'native-continuation',nativeTurnKey:'prompt.1',formatVersion:1},outcome:{status:'succeeded'}});
      // The backgrounded task finishes after the turn and wakes the agent on its own.
      continueAfterTurn=()=>emit({type:'session.continued'});
     }
     return {ok:true,value:{turnId}};
    },async close(){channel.end();}}};
  }};
  const runner=new DshRunner(ctx,bindings,{'claude-code':adapter});
  ctx.on('agent/pre-step',async payload=>{await runner.run(payload,await bindings.read(id));return {kind:'enter',messages:[]};});
  ctx.on('agent/inbox/inserted',({agent})=>{runner.drainSteering(agent);});
  await ctx.plugin(Loop,{agents:[]});
  await bindings.write({version:1,sessionId:id,harness:'claude-code',cwd:root,locked:true});
  const {agent}=await ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:id,meta:{cwd:root}});
  agent.followup(createUserMessage({content:[{type:'text',text:'go'}],source:{kind:'user'}}));
  await agent.whenIdle();
  continueAfterTurn();
  const deadline=Date.now()+5000;
  while(!finish){assert.ok(Date.now()<deadline,'续跑没有开启跟进轮次');await new Promise(resolve=>setTimeout(resolve,5));}
  assert.deepEqual(commands.map(command=>[command.type,command.input.length,command.continuation??false]),[['turn.start',1,false],['turn.start',0,true]],'跟进轮次不向 Harness 发送任何提示');
  assert.equal(agent.status,'running','续跑期间会话显示为运行中');
  agent.steer(createUserMessage({content:[{type:'text',text:'中途消息'}],source:{kind:'user'}}));
  await new Promise(resolve=>setTimeout(resolve,30));
  finish();await agent.whenIdle();
  assert.deepEqual(steered,[],'续跑没有可插入的提示');
  assert.equal(agent.inbox.nextStep.length,1,'期间的用户消息留在队列里等下一轮');
  const events=agent.session.snapshotEvents();
  assert.deepEqual(events.filter(e=>e.type==='turn/end').map(e=>[e.data.turn,e.data.reason.kind]),[[1,'completed'],[2,'completed']]);
  const second=events.filter(e=>e.data?.turn===2);
  assert.deepEqual(second.filter(e=>e.type==='assistant/message').flatMap(e=>e.data.message.content.filter(part=>part.type==='text').map(part=>part.text)),['六屏已全部完成']);
  const notice=events.find(e=>e.type==='user/message'&&e.data.source.kind==='dsh-harness-provider');
  assert.equal(notice.data.source.form,'notice');
  const binding=await bindings.read(id);
  assert.deepEqual(binding.turns,[{turn:1,key:'prompt.1'}],'跟进轮次不占用原生轮次标识');
  assert.equal(binding.pending,undefined);
  validateStoredEvents(agent.session.header,structuredClone(events));
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('后台子代理请求确认的续跑轮次：停止不关闭会话，没有输出也能正常收尾',{timeout:10000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-continuation-request-')),ctx=new Context();
 const bindings=new Bindings(join(root,'bindings')),id=SessionId('continuation-request');
 try{
  for(const plugin of [Llm,Sessions,Projections,Prompt,Tools,Agents]) await ctx.plugin(plugin);
  await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'});
  let emit,closed=0;const running=[];
  const until=async check=>{const deadline=Date.now()+5000;while(!check()){assert.ok(Date.now()<deadline,'等待超时：'+check);await new Promise(resolve=>setTimeout(resolve,5));}};
  const nativeRef={harnessId:'claude-code',nativeSessionId:'native-request',formatVersion:1};
  const adapter={async open(){
   const channel=new HarnessOutputChannel();emit=event=>channel.emit({kind:'event',event});
   return {ok:true,value:{initialState:{nativeRef},initialUsage:null,outputs:channel.outputs,
    async execute(command){
     const turnId=command.turnId;
     if(command.type==='turn.cancel'){emit({type:'turn.completed',turnId,outcome:{status:'cancelled',reason:'Cancelled by user'}});return {ok:true,value:{cancellationRequested:true}};}
     const nativeTurnRef={...nativeRef,nativeTurnKey:'prompt.1'};
     emit({type:'turn.started',turnId,...(command.continuation?{}:{nativeTurnRef})});
     if(command.continuation)running.push(turnId);else emit({type:'turn.completed',turnId,nativeTurnRef,outcome:{status:'succeeded'}});
     return {ok:true,value:{turnId}};
    },async close(){closed++;channel.end();}}};
  }};
  const runner=new DshRunner(ctx,bindings,{'claude-code':adapter});
  ctx.on('agent/pre-step',async payload=>{await runner.run(payload,await bindings.read(id));return {kind:'enter',messages:[]};});
  await ctx.plugin(Loop,{agents:[]});
  await bindings.write({version:1,sessionId:id,harness:'claude-code',cwd:root,locked:true});
  const {agent}=await ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:id,meta:{cwd:root}});
  agent.followup(createUserMessage({content:[{type:'text',text:'go'}],source:{kind:'user'}}));await agent.whenIdle();
  emit({type:'session.continued',reason:'request'});await until(()=>running.length===1);
  agent.cancel({kind:'user'});await agent.whenIdle();
  assert.equal(closed,0,'停止确认轮次不能关掉仍在运行的后台子代理');assert.ok(runner.live.has(id));
  emit({type:'session.continued',reason:'request'});await until(()=>running.length===2);
  emit({type:'turn.completed',turnId:running[1],outcome:{status:'succeeded'}});await agent.whenIdle();
  const events=agent.session.snapshotEvents();
  assert.deepEqual(events.filter(e=>e.type==='turn/end').map(e=>e.data.reason.kind).filter(kind=>kind==='completed').length,2);
  assert.ok(events.some(e=>e.type==='user/message'&&JSON.stringify(e.data).includes('后台子代理需要你确认')));
  assert.deepEqual((await bindings.read(id)).turns,[{turn:1,key:'prompt.1'}]);
  assert.equal(closed,0);
  validateStoredEvents(agent.session.header,structuredClone(events));
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('current-title instructions stay trusted on every Harness create/resume and absent in readonly discussions', {timeout:15000}, async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-rename-instructions-')),ctx=new Context(),bindings=new Bindings(join(root,'bindings'));
 const bridge=new DelegationBridge(async()=>({})),logs=[],native={turns:0};
 try {
  for(const plugin of [Llm,Sessions,Projections,Prompt,Tools,Agents])await ctx.plugin(plugin);
  await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'});
  const adapters=Object.fromEntries(['codex','claude-code'].map(harness=>{const adapter=fakeAdapter(logs,native),open=adapter.open;adapter.open=async input=>{const result=await open(input);result.value.initialState.nativeRef.harnessId=harness;result.value.initialState.effectivePermissionModeId=input.permissionModeId;return result;};return [harness,adapter];}));
  const runner=new DshRunner(ctx,bindings,adapters,bridge);
  ctx.on('agent/pre-step',async payload=>{await runner.run(payload,await bindings.read(payload.agent.id));return {kind:'enter',messages:[]};});
  await ctx.plugin(Loop,{agents:[]});
  for(const harness of Object.keys(adapters))for(const discussion of [false,true]){
   const id=harness+'-'+discussion,{agent}=await ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:id,meta:{cwd:root}});
   await bindings.write({version:1,sessionId:id,harness,cwd:root,locked:true,...(discussion?{delegation:{parentSessionId:'parent',requestHash:'hash',discussion:true}}:{})});
   for(const kind of ['create','resume']){
    const before=logs.length;
    agent.followup(createUserMessage({content:[{type:'text',text:'User text'}],source:{kind:'user'}}));await agent.whenIdle();
    const open=logs.slice(before).find(log=>log.kind===kind);assert.ok(open,kind);
    if(discussion){assert.equal(open.environment,undefined);assert.doesNotMatch(open.instructions,/delegate-cli/);}
    else {assert.match(open.instructions,/delegate-cli.* rename /);assert.ok(open.environment.DSH_DELEGATE_TOKEN);}
    assert.deepEqual(native.inputs.at(-1),[{type:'text',text:'User text'}]);
    await runner.live.get(id).session.close();runner.live.delete(id);
   }
  }
 }finally{await ctx.fiber.dispose();await bridge.close();await rm(root,{recursive:true,force:true});}
});

test('当前轮切换目录不会被完成事件写回，下一轮从新目录恢复同一原生会话', {timeout:10000}, async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'dsh-harness-directory-runner-'))),ctx=new Context(),native={turns:0},opened=[];
 const bindings=new Bindings(join(root,'bindings')),id=SessionId('directory-switch'),target=join(root,'worktree');
 try {
  await mkdir(target);
  for(const plugin of [Llm,Sessions,Projections,Prompt,Tools,Agents]) await ctx.plugin(plugin);
  await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'});
  let cwd=root;
  ctx.provide('workingDirectory',{get:()=>cwd,set:async(_agent,path)=>{cwd=path;return path;}});
  const adapter=fakeAdapter(opened,native),runner=new DshRunner(ctx,bindings,{codex:adapter});
  ctx.on('agent/pre-step',async payload=>{await runner.run(payload,await bindings.read(id));return {kind:'enter',messages:[]};});
  await ctx.plugin(Loop,{agents:[]});
  await bindings.write({version:1,sessionId:id,harness:'codex',cwd:root,locked:true});
  const {agent}=await ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:id,meta:{cwd:root}});
  const service=Object.create(HarnessService.prototype);
  Object.assign(service,{bindings,runner,agent:async()=>agent});
  native.onTurn=async()=>{
   delete native.onTurn;
   assert.equal((await bindings.read(id)).pending,'dsh:directory-switch:1');
   await service.changeWorkingDirectory(id,{path:target});
   assert.equal(opened.length,1,'切换目录不应中断当前原生轮次');
  };
  const prompt=async text=>{agent.followup(createUserMessage({content:[{type:'text',text}],source:{kind:'user'}}));await agent.whenIdle();};
  await prompt('one');
  assert.equal((await bindings.read(id)).cwd,target,'当前轮完成后仍保持新目录');
  assert.equal((await bindings.read(id)).pending,undefined);
  assert.equal(agent.session.header.cwd,root);
  await prompt('two');
  assert.equal(opened.length,2);
  assert.equal(opened[1].kind,'resume');
  assert.equal(opened[1].cwd,target);
  assert.equal(opened[1].nativeRef.nativeSessionId,'native-fixed');
  assert.deepEqual(agent.session.snapshotEvents().filter(event=>event.type==='turn/end').map(event=>event.data.reason.kind),['completed','completed']);
  await adapter.close();
 } finally {await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});


test('普通会话共享 DSH 工具和技能：按会话授权、动态发现、宿主审批、资源边界和关闭撤权', { timeout: 20000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-shared-')), ctx = new Context();
  const settings = { ...defaultSettings(), shareMcpTools: true, shareSkills: true };
  let inventory, nativeSkills, inventoryReads = 0, clockOffset = 0;
  const realNow = Date.now;
  Date.now = () => realNow() + clockOffset;
  const expireInventory = () => { clockOffset += 4_000; };
  const opened = [], native = {
    turns: 0,
    async listSkills() {
      if (!nativeSkills) throw new Error('技能清单暂不可用');
      return nativeSkills.map(name => ({ name, description: '原生技能', modelInvocable: true }));
    },
    async listNativeMcpTools() {
      inventoryReads++;
      if (!inventory) throw new Error('目录暂不可用');
      return inventory;
    },
  }, adapter = fakeAdapter(opened, native);
  const id = SessionId('shared'), calls = [];
  let seq = 0;
  const post = (server, method, params = {}, headers = {}, requestId = ++seq) => fetch(server.url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: server.headers[0].value, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
  });
  const rpc = async (server, method, params) => (await (await post(server, method, params)).json()).result;
  const call = (server, name, args = {}) => rpc(server, 'tools/call', { name, arguments: args });
  const names = async server => (await rpc(server, 'tools/list')).tools.map(t => t.name).sort();
  class Commands extends Service {
    constructor(ctx) { super(ctx, 'sessionController'); }
    async prompt() {} async fork() {} async selectModel() {} updateQueue() {}
  }
  try {
    for (const plugin of [Llm, Sessions, Projections, Prompt, Tools, Agents, Typert, Commands, Skills]) await ctx.plugin(plugin);
    let remote;
    ctx.provide('workingDirectory', { get: () => root, ensure: async () => root, host: () => remote });
    ctx.provide('userQuestions', {}); ctx.provide('fileUploads', {});
    await ctx.plugin(LocalAttachments, { dshHome: root });
    const image = { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC' };
    const admitted = await ctx.attachments.admitPromptContent([image]);
    await ctx.plugin(SkillTool);
    const dir = await realpath(await mkdtemp(join(root, 'skill-')));
    await writeFile(join(dir, 'guide.md'), '参考资料');
    await writeFile(join(root, 'other.txt'), '越界');
    await symlink(join(root, 'other.txt'), join(dir, 'outside.md'));
    const skill = { name: 'demo', provider: 'demo', source: 'bundled', description: '技能摘要', whenToUse: '排查服务故障', content: '技能正文', resourceBase: { kind: 'directory', path: dir } };
    ctx.skills.register(skill);
    ctx.skills.register({ ...skill, name: 'private', invocation: { userInvocable: true, modelInvocable: false } });
    ctx.systemPrompt.context({ name: 'demo:cli', order: 1, text: 'demo-cli 专用路径' });
    ctx.systemPrompt.context({ name: 'other:cli', order: 2, text: '不相关的路径' });
    const register = (name, parameters, work, guidance) => ctx.tools.register(defineTool({
      name, description: name + ' 说明', parameters, guidance,
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args, exec) { calls.push([exec.agent.id, name, args]); return work(args, exec); },
    }));
    register('read', { file_path: { type: 'string', required: true } }, args => readFile(args.file_path, 'utf8'));
    register('mcp__demo__load_tools', { tools: { type: 'array', items: { type: 'string' }, required: true } }, () => '已加载', {
      section: 'mcp:demo:tools', order: 'MCP_SERVERS',
      text: () => '### On-demand tools from MCP server demo\n\n- echo: 按需项目\n- other: ' + '其他说明'.repeat(60) + '\n- reports: 查找报告',
    });
    register('mcp__demo__denied', {}, () => '不应运行');
    ctx.tools.register(defineTool({
      name: 'mcp__demo__masked', description: '模型可见投影', parameters: {},
      output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }] },
      execute: async () => '原始值不应外发',
      finalizeContent: () => [{ type: 'text', text: '已脱敏' }, ...admitted],
    }));
    ctx.tools.guard(exec => exec.name === 'mcp__demo__denied' ? '策略拒绝' : undefined);
    await ctx.plugin({ inject, apply(scope) { new HarnessService(scope, root, { codex: adapter, pi: fakeAdapter(opened, native, 'pi') }, () => settings); } });
    await ctx.plugin(Loop, { agents: [] });
    const h = ctx.harness;
    await h.bindings.write({ version: 1, sessionId: id, harness: 'codex', cwd: root, locked: true });
    const { agent } = await ctx.agents.create({ agentOptions: { provider: 'fixture', model: 'fixture' }, sessionId: id, meta: { cwd: root } });
    const prompt = async (work, text = '/demo go') => {
      let error, called = false;
      native.onTurn = async () => { called = true; try { await work(opened.at(-1)); } catch (e) { error = e; } };
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }));
      await agent.whenIdle();
      if (error) throw error;
      assert.ok(called, JSON.stringify(agent.session.snapshotEvents().filter(e => e.type === 'turn/end').at(-1)));
    };
    let first;
    await prompt(async input => {
      first = input.sharedMcpServer;
      assert.ok(first, '已开启共享的普通会话应得到独立 MCP 入口');
      assert.equal(input.mcpServers, undefined);
      assert.doesNotMatch(input.instructions, /dsh_list_mcp_tools|dsh_list_skills/);
      assert.match(input.instructions, /优先使用同名原生技能.*dsh_search_skills.*摘要.*已知.*直接.*dsh_load_skill/);
      assert.match(input.instructions, /dsh-bridge/);
      assert.match(input.instructions, /当前 DSH 可共享的 MCP 服务：demo \([^)]*echo[^)]*masked[^)]*\)/, '工具较少时应在系统说明中列出紧凑工具名线索');
      assert.match(input.instructions, /当前 DSH 可共享技能[^\n]*\n- demo: 技能摘要（适用：排查服务故障）/, '开局应在系统说明中列出可见共享技能的轻量目录');
      assert.doesNotMatch(input.instructions, /\bprivate\b/, 'modelInvocable=false 的技能不应进入开局目录');
      assert.doesNotMatch(input.instructions, /技能正文|专用路径/);
      assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp/);
      assert.notEqual(first.headers[0].value, 'Bearer ' + input.environment.DSH_DELEGATE_TOKEN);
      assert.equal((await post(first, 'tools/list', {}, { Authorization: 'Bearer ' + input.environment.DSH_DELEGATE_TOKEN })).status, 403);
      assert.equal((await post(first, 'tools/list', {}, { Origin: 'https://invalid.example' })).status, 403);
      assert.equal((await post({ ...first, url: input.environment.DSH_DELEGATE_ENDPOINT + '/models' }, 'ping')).status, 403);
      assert.ok((await rpc(first, 'initialize', { protocolVersion: '2025-03-26' })).capabilities.tools);
      assert.equal((await post(first, 'notifications/initialized', {}, {}, null)).status, 202);
      assert.equal((await call(first, 'dsh_list_mcp_tools')).isError, true, 'dsh_list_mcp_tools 应已移除');
      assert.equal((await call(first, 'dsh_list_skills')).isError, true, 'dsh_list_skills 应已移除');
      const listed = JSON.stringify(await call(first, 'dsh_search_mcp_tools', { server: 'demo' }));
      assert.match(listed, /echo: 按需项目/);
      assert.doesNotMatch(listed, /harness_models|file_path|inputSchema/);
      const mcpToolsList = (await rpc(first, 'tools/list')).tools;
      assert.deepEqual(mcpToolsList.map(t => t.name).sort(), ['dsh_call_mcp_tool', 'dsh_get_mcp_tool_schema', 'dsh_load_skill', 'dsh_read_skill_resource', 'dsh_search_mcp_tools', 'dsh_search_skills']);
      assert.match(mcpToolsList.find(t => t.name === 'dsh_search_mcp_tools').description, /demo/, '搜索元工具描述应附带当前可用服务名线索');
      const search = async (query, options) => JSON.parse((await call(first, 'dsh_search_mcp_tools', { query, ...options })).content[0].text);
      const schema = name => call(first, 'dsh_get_mcp_tool_schema', { name });
      const definition = async name => JSON.parse((await schema(name)).content[0].text);
      assert.deepEqual((await search('  ECHO  ')).map(t => t.name), ['mcp__demo__load_tools']);
      const loader = await definition('mcp__demo__load_tools');
      assert.deepEqual(await search('demo 查找报告'), [loader], '唯一命中应带完整加载说明和参数定义');
      assert.deepEqual(await search('DEMO 模型可见'), [await definition('mcp__demo__masked')]);
      assert.deepEqual(await search('DEMO 模型可见', { offset: 1 }), []);
      assert.deepEqual(await search('不匹配'), []);
      const reports = Array.from({ length: 6 }, (_, i) => 'mcp__batch__reports_' + i);
      const removeReports = reports.map(name => register(name, {}, () => '报告'));
      const page = await search('batch');
      const last = await search('batch', { offset: 5 });
      assert.equal(page.length, 5, '多项命中默认返回 5 个摘要');
      assert.deepEqual([...page, ...last].map(t => t.name), reports);
      assert.ok([...page, ...last].every(t => !('inputSchema' in t)), '末页只剩一项也应保持摘要');
      assert.equal((await search('batch', { limit: 6 })).length, 6);
      assert.match((await search('reports', { offset: 6 }))[0].guidance, /reports: 查找报告/, '摘要应展示命中的待加载工具');
      removeReports.forEach(remove => remove());
      // Verify server-only browsing via dsh_search_mcp_tools (default 5, cap 20) and folded server hint when a server has many tools.
      const many = Array.from({ length: 25 }, (_, i) => 'mcp__bulk__item_' + String(i).padStart(2, '0'));
      const removeMany = many.map(name => register(name, {}, () => 'ok'));
      const bulkToolsList = (await rpc(first, 'tools/list')).tools;
      assert.match(bulkToolsList.find(t => t.name === 'dsh_search_mcp_tools').description, /bulk \(25 个工具\)/, '单服务工具过多时线索应折叠为数量');
      const defaultServerPage = await call(first, 'dsh_search_mcp_tools', { server: 'bulk' });
      assert.equal(JSON.parse(defaultServerPage.content[0].text).length, 5, '按 server 浏览默认最多返回 5 项');
      assert.match(defaultServerPage.content[1]?.text ?? '', /offset=5/, '超出默认页长时应附带翻页提示');
      const serverLastPage = await call(first, 'dsh_search_mcp_tools', { server: 'bulk', limit: 5, offset: 20 });
      assert.deepEqual(JSON.parse(serverLastPage.content[0].text).map(t => t.name), many.slice(20));
      assert.equal(serverLastPage.content.length, 1, '末页不再附带翻页提示');
      assert.equal((await call(first, 'dsh_search_mcp_tools', { server: 'bulk', limit: 21 })).isError, true, '分页上限应收紧为 20');
      assert.deepEqual(JSON.parse((await call(first, 'dsh_search_mcp_tools', { server: 'bulk', limit: 3 })).content[0].text).map(t => t.name), many.slice(0, 3), '按 server 搜索可省略 query');
      removeMany.forEach(remove => remove());
      // Verify CamelCase + Intl.Segmenter Chinese tokenization, param indexing, mixed CN/EN BM25 fallback, and +required terms.
      const removeK8s = ctx.tools.register(defineTool({
        name: 'mcp__k8s__queryPodLogs', description: 'Query container output stream',
        parameters: { podName: { type: 'string', required: true, description: '目标容器名称' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        execute: async () => 'logs',
      }));
      assert.equal((await search('目标容器名称'))[0]?.name, 'mcp__k8s__queryPodLogs', '无空格中文应经分词并命中参数描述');
      assert.equal((await search('pod logs'))[0]?.name, 'mcp__k8s__queryPodLogs', '英文驼峰应拆词命中');
      const mixed = await search('pod logs 日志');
      assert.equal(mixed[0]?.name, 'mcp__k8s__queryPodLogs', '中英混搜全英文工具应经 BM25 部分命中召回');
      assert.equal((await search('查pod日志'))[0]?.name, 'mcp__k8s__queryPodLogs', '无空格中英混搜也应经分词召回');
      assert.equal('inputSchema' in mixed[0], false, '仅部分词兜底命中即使只有 1 条也不应盲目展开 inputSchema');
      assert.deepEqual(await search('+pod +不存在'), [], '+必含词未命中必须过滤');
      assert.equal((await search('+k8s pod'))[0]?.name, 'mcp__k8s__queryPodLogs');
      removeK8s();
      for (const args of [{ query: '  ' }, { query: 'echo', limit: 0 }, { query: 'echo', offset: -1 }, {}])
        assert.equal((await call(first, 'dsh_search_mcp_tools', args)).isError, true);
      assert.equal((await schema('read')).isError, true);
      const missingSchema = await schema('mcp__demo__missing');
      assert.equal(missingSchema.isError, true);
      assert.match(missingSchema.content[0].text, /未找到.*dsh_search_mcp_tools/, '不存在的工具应明确提示未找到及重新搜索');
      const run = (name, args = {}) => call(first, 'dsh_call_mcp_tool', { name, arguments: args });
      assert.equal((await run('read', { file_path: 'other.txt' })).isError, true);
      assert.equal((await run('mcp__demo__denied')).isError, true);
      assert.equal((await run('mcp__demo__missing')).isError, true);
      assert.deepEqual((await run('mcp__demo__masked')).content, [{ type: 'text', text: '已脱敏' }, { type: 'image', mimeType: image.mediaType, data: image.data }]);
      assert.equal(calls.length, 0);
      // Verify auto-loading of on-demand tools on both schema lookup and direct call (e.g. after cold resume).
      let unloadLazy, lazyLoadCount = 0;
      const removeLazyLoader = register('mcp__lazy__load_tools', { tools: { type: 'array', items: { type: 'string' }, required: true } }, args => {
        lazyLoadCount++;
        if (args.tools.includes('ping') && !unloadLazy) {
          unloadLazy = register('mcp__lazy__ping', { msg: { type: 'string', required: true } }, p => 'pong:' + p.msg);
        }
        return '已加载';
      }, {
        section: 'mcp:lazy:tools', order: 'MCP_SERVERS',
        text: () => '### On-demand tools from MCP server lazy\n\n- ping: 延迟探测',
      });
      const lazySchema = await definition('mcp__lazy__ping');
      assert.equal(lazySchema.name, 'mcp__lazy__ping', '取参时应自动触发按需加载并返回完整定义');
      assert.equal(lazySchema.inputSchema.properties.msg.type, 'string');
      assert.equal(lazyLoadCount, 1);
      unloadLazy?.(); unloadLazy = undefined;
      const lazyRun = await run('mcp__lazy__ping', { msg: 'ok' });
      assert.equal(lazyRun.isError, undefined, '冷恢复卸载后直接调用应自动重新加载并执行');
      assert.equal(lazyRun.content[0].text, 'pong:ok');
      assert.equal(lazyLoadCount, 2);
      unloadLazy?.(); unloadLazy = undefined;
      const batchSchemas = await call(first, 'dsh_get_mcp_tool_schema', { names: ['mcp__lazy__ping', 'mcp__demo__masked', 'mcp__demo__missing'] });
      assert.equal(batchSchemas.isError, undefined, '批量取参部分成功时不应整批失败');
      const batchItems = JSON.parse(batchSchemas.content[0].text);
      assert.equal(batchItems.length, 3);
      assert.equal(batchItems[0].name, 'mcp__lazy__ping');
      assert.equal(batchItems[0].inputSchema.properties.msg.type, 'string', '批量取参也应自动触发按需加载');
      assert.equal(batchItems[1].name, 'mcp__demo__masked');
      assert.equal(batchItems[2].name, 'mcp__demo__missing');
      assert.match(batchItems[2].error, /未找到/);
      assert.equal((await call(first, 'dsh_get_mcp_tool_schema', { names: ['mcp__demo__missing'] })).isError, true, '批量取参全部失败时应返回错误');
      assert.equal((await call(first, 'dsh_get_mcp_tool_schema', { name: 'mcp__demo__masked', names: ['mcp__demo__masked'] })).isError, true, 'name 与 names 不能同时传入');
      unloadLazy?.(); unloadLazy = undefined;
      inventory = [{ name: 'lazy', tools: ['ping'] }];
      expireInventory();
      const blockedLazy = await run('mcp__lazy__ping', { msg: 'native' });
      assert.equal(blockedLazy.isError, true, '原生已有同名工具时不得自动按需加载');
      assert.match(blockedLazy.content[0].text, /原生工具/);
      assert.equal(lazyLoadCount, 3);
      removeLazyLoader();
      calls.length = 0;
      const withdraw = register('mcp__demo__echo', { text: { type: 'string', required: true } }, args => args.text);
      const other = register('mcp__demo2__echo', {}, () => 'other');
      inventory = [{ name: 'demo', tools: ['echo'] }];
      expireInventory();
      const readsBefore = inventoryReads;
      const deduped = JSON.stringify(await call(first, 'dsh_search_mcp_tools', { server: 'demo' }));
      assert.equal(inventoryReads, readsBefore + 1);
      assert.doesNotMatch(deduped, /mcp__demo__echo/);
      assert.match(deduped, /mcp__demo__masked/);
      assert.match(JSON.stringify(await call(first, 'dsh_search_mcp_tools', { server: 'demo2' })), /mcp__demo2__echo/);
      assert.equal((await search('mcp__demo__echo')).length, 0);
      assert.deepEqual(await search('echo'), [await definition('mcp__demo2__echo')], '去重后唯一命中应直接返回定义');
      assert.doesNotMatch(JSON.stringify(await schema('mcp__demo__load_tools')), /echo: 按需项目/);
      assert.equal((await run('mcp__demo__load_tools', { tools: ['echo'] })).isError, true);
      const nativeBlocked = await schema('mcp__demo__echo');
      assert.equal(nativeBlocked.isError, true);
      assert.match(nativeBlocked.content[0].text, /原生工具/, '原生同名工具被拦截应提示使用原生工具');
      assert.equal(inventoryReads, readsBefore + 1, '同一轮短时间内全部服务已就绪时应命中原生清单缓存，避免重复 RPC');
      inventory = [{ name: 'demo', tools: ['echo', 'reports', 'other'] }];
      expireInventory();
      assert.deepEqual(await search('load_tools'), [], '全部待加载工具均为原生工具时应隐藏空加载入口');
      assert.doesNotMatch(JSON.stringify(await call(first, 'dsh_search_mcp_tools', { server: 'demo' })), /mcp__demo__load_tools/);
      assert.equal((await schema('mcp__demo__load_tools')).isError, true);
      inventory = [{ name: 'demo' }];
      expireInventory();
      const readsUnsettled = inventoryReads;
      assert.equal((await schema('mcp__demo__echo')).isError, true, '服务暂时未就绪时保留最近一次成功清单');
      assert.equal(inventoryReads, readsUnsettled + 1);
      inventory = undefined;
      assert.equal((await run('mcp__demo__echo', { text: '原生调用失败不能改用桥接' })).isError, true);
      assert.equal(inventoryReads, readsUnsettled + 2, '上次存在未就绪服务时下次调用应立即重试而不命中短缓存');
      assert.equal(calls.length, 0);
      inventory = [];
      assert.equal((await search('mcp__demo__echo')).length, 1, '上次刷新失败后下次调用应立即重试');
      const long = 'mcp__logs__search_more_than_fifty_characters_in_a_s_d90658035a7c';
      const removeLong = register(long, {}, () => '不应运行');
      inventory = [{ name: 'logs', tools: ['search_more_than_fifty_characters_in_a_single_mcp_tool_name_for_deduplication'] }];
      expireInventory();
      assert.deepEqual(await search(long), []);
      removeLong();
      const dottedLoader = 'mcp__logs_prod__load_tools_' + createHash('sha256').update('logs.prod\0load_tools').digest('hex').slice(0, 12);
      const dottedTool = 'mcp__logs_prod__tail_' + createHash('sha256').update('logs.prod\0tail').digest('hex').slice(0, 12);
      const removeDottedLoader = register(dottedLoader, { tools: { type: 'array', items: { type: 'string' }, required: true } }, () => '已加载', {
        section: 'mcp:logs.prod:tools', order: 'MCP_SERVERS',
        text: () => '### On-demand tools from MCP server logs.prod\n\n- find.logs: 查找生产日志\n- tail: 实时追踪',
      });
      const removeDottedTool = register(dottedTool, {}, () => '不应运行');
      inventory = [{ name: 'logs.prod', tools: ['find.logs'] }];
      expireInventory();
      assert.doesNotMatch(JSON.stringify(await schema(dottedLoader)), /find\.logs: 查找生产日志/, '含特殊字符服务名的加载器应过滤原生同名项');
      assert.equal((await run(dottedLoader, { tools: ['find.logs'] })).isError, true, '含特殊字符服务名的加载器应拒绝加载原生同名项');
      inventory = [{ name: 'logs.prod', tools: ['find.logs', 'tail'] }];
      expireInventory();
      assert.equal((await schema(dottedLoader)).isError, true, '含特殊字符服务名全部待加载项均为原生时应隐藏加载器');
      inventory = [];
      expireInventory();
      settings.excludedSharedMcpServers = ['logs.prod'];
      const excludedDotted = await schema(dottedTool);
      assert.equal(excludedDotted.isError, true, '含特殊字符服务名应被 excludedSharedMcpServers 排除');
      assert.match(excludedDotted.content[0].text, /排除/);
      assert.equal((await schema(dottedLoader)).isError, true);
      delete settings.excludedSharedMcpServers;
      removeDottedTool();
      removeDottedLoader();
      inventory = [{ name: '', tools: ['bad'] }, { name: 'demo', tools: ['', 'echo'] }];
      expireInventory();
      assert.equal((await schema('mcp__demo__echo')).isError, true, '单条空名异常条目不应阻断其他正常服务去重');
      inventory = [];
      expireInventory();
      settings.excludedSharedMcpServers = ['demo'];
      const filtered = JSON.stringify(await call(first, 'dsh_search_mcp_tools', { server: 'demo' }));
      assert.doesNotMatch(filtered, /mcp__demo__/);
      assert.deepEqual((await search('echo')).map(t => t.name), ['mcp__demo2__echo']);
      const excludedDemo = await schema('mcp__demo__echo');
      assert.equal(excludedDemo.isError, true);
      assert.match(excludedDemo.content[0].text, /排除/, '被排除的服务应明确提示已在设置中排除');
      assert.equal((await run('mcp__demo__echo', { text: 'blocked' })).isError, true);
      assert.equal(calls.length, 0);
      delete settings.excludedSharedMcpServers;
      assert.match(JSON.stringify(await call(first, 'dsh_search_mcp_tools', { server: 'demo' })), /mcp__demo__echo/);
      settings.excludedSharedMcpServers = [];
      other();
      assert.match(input.instructions, /优先使用当前 Harness 的原生 MCP.*原生工具不存在.*调用失败.*桥接/);
      assert.match(input.instructions, /dsh_search_mcp_tools.*唯一命中.*inputSchema.*已知完整工具名.*直接.*dsh_get_mcp_tool_schema/);
      assert.deepEqual(await search('echo', { limit: 1 }), [{ name: 'mcp__demo__echo', description: 'mcp__demo__echo 说明' }]);
      assert.deepEqual((await search('echo', { offset: 1 })).map(t => t.name), ['mcp__demo__load_tools']);
      assert.doesNotMatch(JSON.stringify(await call(first, 'dsh_search_mcp_tools', { server: 'demo' })), /inputSchema/);
      const detail = await definition('mcp__demo__echo');
      assert.equal(detail.name, 'mcp__demo__echo');
      assert.equal(detail.inputSchema.properties.text.type, 'string');
      assert.deepEqual(detail.inputSchema.required, ['text']);
      assert.deepEqual(await search('mcp__demo__echo'), [detail]);
      assert.equal((await run('mcp__demo__echo', { text: 3 })).isError, true);
      assert.equal((await run('mcp__demo__echo', { text: 'hello' })).content[0].text, 'hello');
      assert.deepEqual(calls, [[id, 'mcp__demo__echo', { text: 'hello' }]]);
      withdraw();
      assert.equal((await schema('mcp__demo__echo')).isError, true);
      assert.equal((await run('mcp__demo__echo', { text: '撤销' })).isError, true);
      // DSH truncates long MCP identities before appending a digest, sometimes before the second separator.
      const shortened = 'mcp__' + 's'.repeat(46) + '_123456abcdef';
      register(shortened, {}, () => '长名称');
      assert.match(JSON.stringify(await search(shortened)), new RegExp(shortened));
      assert.equal((await run(shortened)).content[0].text, '长名称');
      const started = Promise.withResolvers();
      register('mcp__demo__slow', {}, (_, exec) => new Promise(resolve => {
        started.resolve();
        exec.signal.addEventListener('abort', () => resolve('已取消'), { once: true });
      }));
      const slow = post(first, 'tools/call', { name: 'dsh_call_mcp_tool', arguments: { name: 'mcp__demo__slow' } }, {}, 'slow');
      await started.promise;
      assert.equal((await post(first, 'notifications/cancelled', { requestId: 'slow' }, {}, null)).status, 202);
      assert.equal((await (await slow).json()).result.isError, true);
      const searchSkills = async (query, options) => JSON.parse((await call(first, 'dsh_search_skills', { query, ...options })).content[0].text);
      const summary = { name: 'demo', description: '技能摘要', whenToUse: '排查服务故障' };
      assert.deepEqual(await searchSkills('  DeMo 摘要  故障 '), [summary], '单项命中仅返回公开摘要');
      assert.deepEqual(await searchSkills('服务故障排查'), [summary], '技能搜索也支持无空格中文分词');
      assert.deepEqual(await searchSkills('正文'), [], '技能正文不应进入搜索索引');
      assert.deepEqual(await searchSkills('+技能 +正文'), []);
      assert.deepEqual(await searchSkills('private'), []);
      assert.deepEqual(await searchSkills('完全不匹配'), []);
      assert.deepEqual(await searchSkills('+demo +不匹配'), [], '技能搜索也支持 +必含词硬过滤');
      assert.deepEqual(await searchSkills('demo 不匹配'), [summary], '普通词部分命中时应经 BM25 兜底召回');
      for (const args of [{ query: '  ' }, { query: 'demo', limit: 21 }, { query: 'demo', offset: -1 }])
        assert.equal((await call(first, 'dsh_search_skills', args)).isError, true);
      const variants = ['0-a-demo', 'a-demo', 'b-demo', 'c-demo', 'd-demo', 'e-demo'];
      const removeVariants = variants.map(name => ctx.skills.register({ ...skill, name }));
      const skillPage = await searchSkills('demo');
      assert.deepEqual(skillPage.map(item => item.name), ['demo', ...variants.slice(0, 4)], '精确名称优先，默认 5 项');
      assert.deepEqual(await searchSkills('demo', { offset: 5 }), [{ ...summary, name: 'd-demo' }, { ...summary, name: 'e-demo' }]);
      assert.equal((await searchSkills('故障 a-demo'))[0].name, 'a-demo', '多词逆序搜索时精确名称仍应排第一');
      nativeSkills = ['demo'];
      assert.deepEqual(await searchSkills('demo', { limit: 1 }), [{ ...summary, name: '0-a-demo' }], '先去重再分页');
      removeVariants.forEach(remove => remove());
      assert.deepEqual(await searchSkills('故障'), [], '按说明搜索也不能发现原生同名技能');
      const nativeSkillLoad = await call(first, 'dsh_load_skill', { name: 'demo' });
      assert.equal(nativeSkillLoad.isError, true);
      assert.match(nativeSkillLoad.content[0].text, /原生技能/, '原生同名技能被拦截应提示使用原生技能');
      assert.equal((await call(first, 'dsh_read_skill_resource', { name: 'demo', path: 'guide.md' })).isError, true);
      nativeSkills = undefined;
      assert.equal((await call(first, 'dsh_load_skill', { name: 'demo' })).isError, true, '清单暂不可用时保留已知重名项');
      nativeSkills = ['demo-extra', 'plugin:demo'];
      assert.equal((await call(first, 'dsh_load_skill', { name: 'private' })).isError, true);
      const loaded = JSON.stringify(await call(first, 'dsh_load_skill', { name: 'demo' }));
      assert.match(loaded, /技能正文/);
      assert.match(loaded, /demo-cli 专用路径/);
      assert.doesNotMatch(loaded, /不相关的路径/);
      for (const path of ['../other.txt', join(root, 'other.txt'), 'outside.md', 'bad\0name']) {
        assert.equal((await call(first, 'dsh_read_skill_resource', { name: 'demo', path })).isError, true);
      }
      assert.match(JSON.stringify(await call(first, 'dsh_read_skill_resource', { name: 'demo', path: 'guide.md' })), /参考资料/);
      remote = { id: 'remote', cwd: root };
      assert.equal((await call(first, 'dsh_read_skill_resource', { name: 'demo', path: 'guide.md' })).isError, true);
      remote = undefined;
      assert.equal(calls.filter(([, name]) => name === 'read').length, 1);
      inventory = [{ name: 'demo', tools: ['masked'] }];
      expireInventory();
      assert.deepEqual(await search('masked'), []);
      inventory = undefined;
      settings.shareMcpTools = false;
      assert.equal((await call(first, 'dsh_search_mcp_tools', { query: 'demo' })).isError, true);
      assert.equal((await schema('mcp__demo__masked')).isError, true);
      const init = await rpc(first, 'initialize');
      assert.match(init.instructions, /dsh_search_skills/);
      assert.doesNotMatch(init.instructions, /dsh_call_mcp_tool/);
    });
    assert.deepEqual(native.inputs[0], [{ type: 'text', text: '/demo go' }]);
    assert.equal(JSON.stringify([await h.bindings.read(id), agent.session.snapshotEvents()]).includes(first.headers[0].value), false);
    assert.equal((await call(first, 'dsh_load_skill', { name: 'demo' })).isError, true, '闲置时不能调用');
    native.background = true;
    await prompt(async input => {
      assert.equal(input.sharedMcpServer, first);
      assert.equal((await call(first, 'dsh_search_mcp_tools', { server: 'demo' })).isError, true);
      assert.match(JSON.stringify(await call(first, 'dsh_search_skills', { query: 'demo' })), /技能摘要/);
      nativeSkills = ['demo'];
      assert.equal((await call(first, 'dsh_load_skill', { name: 'demo' })).isError, true);
    });
    native.background = false;
    nativeSkills = undefined;
    await prompt(async input => {
      assert.equal(input.kind, 'resume');
      assert.equal((await post(first, 'tools/list')).status, 403);
      assert.deepEqual(await names(input.sharedMcpServer), ['dsh_load_skill', 'dsh_read_skill_resource', 'dsh_search_skills']);
      assert.doesNotMatch(input.instructions, /dsh_call_mcp_tool/);
      assert.match(JSON.stringify(await call(input.sharedMcpServer, 'dsh_load_skill', { name: 'demo' })), /技能正文/, '新进程不继承重名项，已知名称可直接加载');
      settings.shareSkills = false;
      assert.equal((await call(input.sharedMcpServer, 'dsh_search_skills', { query: 'demo' })).isError, true);
      assert.deepEqual(await names(input.sharedMcpServer), []);
    });
    settings.shareMcpTools = true;
    delete native.listNativeMcpTools;
    await prompt(async input => {
      assert.deepEqual(await names(input.sharedMcpServer), ['dsh_call_mcp_tool', 'dsh_get_mcp_tool_schema', 'dsh_search_mcp_tools']);
      assert.match(JSON.stringify(await call(input.sharedMcpServer, 'dsh_search_mcp_tools', { server: 'demo' })), /mcp__demo__masked/, '新进程不能继承旧进程的原生清单');
      const dotted = 'mcp__logs__find_logs_0d8b2561f5a4';
      register(dotted, {}, () => '不应运行');
      register('mcp__logs__find_logs', {}, () => '不同工具');
      const pi = new Map();
      process.env.DSH_MCP_SERVERS = JSON.stringify([input.sharedMcpServer]);
      await piMcpBridge({ registerTool: tool => pi.set(tool.name, tool) });
      const callable = [{ name: 'mcp__logs__find_logs', label: 'logs/find.logs' }];
      const loadout = { callable, getNamespace: () => ({ name: 'mcp__logs', aliases: ['logs'] }) };
      for (const tool of pi.values()) tool.prepareLoadout?.(loadout);
      const query = pi.get('dsh_search_mcp_tools');
      const hits = async () => JSON.parse((await query.execute('search', { query: 'find_logs' })).content[0].text);
      assert.deepEqual((await hits()).map(tool => tool.name), ['mcp__logs__find_logs']);
      await assert.rejects(pi.get('dsh_call_mcp_tool').execute('run', { name: dotted }), /未开放/);
      query.prepareLoadout({ ...loadout, callable: Array.from({ length: 2500 }, (_, i) =>
        ({ name: 'mcp__logs__tool_' + i, label: 'logs/' + 'x'.repeat(105) + i })) });
      assert.equal((await hits()).length, 1, '清单超过桥接请求上限时应保留最近一次成功清单');
      query.prepareLoadout({ callable });
      assert.equal((await hits()).length, 1, '无法读取原始名称时仍可搜索');
      query.prepareLoadout({ ...loadout, callable: [] });
      assert.equal((await hits()).length, 2);
    }, 'closes');
    assert.equal((await post(opened.at(-1).sharedMcpServer, 'tools/list')).status, 403, '进程自行退出也应撤权');
    // Host tools: only non-MCP names listed in sharedHostTools are discoverable or callable, and the Host policy still applies.
    const removeHost = register('infoflow_send_user_message', { users: { type: 'string', required: true }, content: { type: 'string', required: true } }, args => 'sent:' + args.users);
    const removeHidden = register('host_hidden', {}, () => '不应运行');
    const removeDenied = register('host_denied', {}, () => '不应运行');
    ctx.tools.guard(exec => exec.name === 'host_denied' ? '策略拒绝' : undefined);
    settings.excludedSharedMcpServers = ['demo'];
    settings.sharedHostTools = ['infoflow_send_user_message', 'host_denied', 'host_missing', 'mcp__demo__masked'];
    calls.length = 0;
    await prompt(async input => {
      const server = input.sharedMcpServer;
      assert.match(input.instructions, /当前 DSH 可共享的 Host 工具：[^\n]*infoflow_send_user_message/);
      assert.match(input.instructions, /当前 DSH 可共享的 Host 工具：[^\n]*host_denied/);
      assert.doesNotMatch(input.instructions, /当前 DSH 可共享的 Host 工具：[^\n]*mcp__demo__masked/, 'Host 白名单不得暴露 MCP 工具');
      assert.doesNotMatch(input.instructions, /host_hidden/);
      assert.deepEqual(await names(server), ['dsh_call_host_tool', 'dsh_call_mcp_tool', 'dsh_get_host_tool_schema', 'dsh_get_mcp_tool_schema', 'dsh_search_host_tools', 'dsh_search_mcp_tools']);
      assert.match((await rpc(server, 'tools/list')).tools.find(t => t.name === 'dsh_search_host_tools').description, /infoflow_send_user_message/, '搜索工具描述应附带当前可共享的 Host 工具名');
      const hostSearch = async (query, options) => JSON.parse((await call(server, 'dsh_search_host_tools', { query, ...options })).content[0].text);
      assert.deepEqual((await hostSearch('infoflow')).map(t => t.name), ['infoflow_send_user_message']);
      assert.deepEqual((await hostSearch()).map(t => t.name).sort(), ['host_denied', 'infoflow_send_user_message'], '不传 query 时浏览全部白名单工具（不含 MCP 工具）');
      assert.equal((await hostSearch('host_hidden')).some(t => t.name === 'host_hidden'), false, '未列入白名单的工具不出现在搜索结果里');
      const definition = JSON.parse((await call(server, 'dsh_get_host_tool_schema', { name: 'infoflow_send_user_message' })).content[0].text);
      assert.deepEqual(definition.inputSchema.required, ['users', 'content']);
      assert.equal((await call(server, 'dsh_get_host_tool_schema', { name: 'host_hidden' })).isError, true);
      assert.equal((await call(server, 'dsh_get_host_tool_schema', { name: 'host_missing' })).isError, true);
      assert.equal((await call(server, 'dsh_get_host_tool_schema', { name: 'mcp__demo__masked' })).isError, true, 'MCP 工具不得通过 Host 桥接取参');
      assert.equal((await call(server, 'dsh_get_host_tool_schema', { name: 'infoflow_send_user_message', names: ['host_denied'] })).isError, true, 'name 与 names 不能同时传入');
      assert.equal((await call(server, 'dsh_get_host_tool_schema', {})).isError, true);
      const batch = JSON.parse((await call(server, 'dsh_get_host_tool_schema', { names: ['infoflow_send_user_message', 'host_hidden'] })).content[0].text);
      assert.deepEqual(batch.map(item => item.name), ['infoflow_send_user_message', 'host_hidden']);
      assert.match(batch[1].error, /未找到/);
      const runHost = (name, args) => call(server, 'dsh_call_host_tool', { name, arguments: args });
      assert.equal((await runHost('host_hidden')).isError, true, '未列入白名单的 Host 工具不得调用');
      assert.equal((await runHost('host_missing')).isError, true);
      assert.equal((await runHost('mcp__demo__masked')).isError, true, 'MCP 工具不得借 Host 桥接绕过排除与去重');
      assert.equal((await runHost('host_denied')).isError, true, '宿主策略拒绝仍然生效');
      assert.equal(calls.length, 0);
      assert.equal((await runHost('infoflow_send_user_message', { users: 'zhangsan' })).isError, true, '缺少必填参数应被工具校验拒绝');
      assert.deepEqual((await runHost('infoflow_send_user_message', { users: 'zhangsan', content: 'hi' })).content, [{ type: 'text', text: 'sent:zhangsan' }]);
      assert.deepEqual(calls, [[id, 'infoflow_send_user_message', { users: 'zhangsan', content: 'hi' }]]);
      settings.shareMcpTools = false;
      assert.equal((await call(server, 'dsh_search_host_tools', { query: 'infoflow' })).isError, true, '关闭共享后立即拒绝');
      settings.shareMcpTools = true;
    });
    settings.excludedSharedMcpServers = [];
    // Delayed Host tool registration: allowlisted tools registered after startup tools/list remain discoverable and callable.
    settings.sharedHostTools = ['late_host_tool'];
    await prompt(async input => {
      const server = input.sharedMcpServer;
      assert.deepEqual(await names(server), ['dsh_call_host_tool', 'dsh_call_mcp_tool', 'dsh_get_host_tool_schema', 'dsh_get_mcp_tool_schema', 'dsh_search_host_tools', 'dsh_search_mcp_tools'], '白名单非空时启动期即暴露 Host 桥接工具');
      const removeLate = register('late_host_tool', {}, () => 'late-ok');
      try {
        assert.deepEqual(JSON.parse((await call(server, 'dsh_search_host_tools', { query: 'late_host_tool' })).content[0].text).map(t => t.name), ['late_host_tool']);
        assert.deepEqual((await call(server, 'dsh_call_host_tool', { name: 'late_host_tool', arguments: {} })).content, [{ type: 'text', text: 'late-ok' }]);
      } finally { removeLate(); }
    });
    // Empty allowlist short-circuits before resolveHostTools on session open and tools/list.
    settings.sharedHostTools = [];
    removeHost(); removeHidden(); removeDenied();
    const origGetAll = ctx.tools.getAll.bind(ctx.tools);
    let getAllCalls = 0;
    ctx.tools.getAll = (...args) => { getAllCalls++; return origGetAll(...args); };
    try {
      await prompt(async input => {
        assert.equal(getAllCalls, 1, '白名单为空时打开会话只应为 MCP 服务解析一次宿主工具');
        getAllCalls = 0;
        assert.deepEqual(await names(input.sharedMcpServer), ['dsh_call_mcp_tool', 'dsh_get_mcp_tool_schema', 'dsh_search_mcp_tools'], '白名单为空时不暴露 Host 工具桥接');
        assert.equal(getAllCalls, 1, '白名单为空时 tools/list 只应为 dsh_search_mcp_tools 读取一次工具目录');
      });
    } finally { ctx.tools.getAll = origGetAll; }
    settings.shareMcpTools = false;
    await prompt(async input => { assert.equal(input.sharedMcpServer, undefined); assert.doesNotMatch(input.instructions, /dsh_list_/); });
    settings.shareSkills = settings.shareMcpTools = true;
    nativeSkills = ['skill:demo'];
    await h.bindings.write({ ...await h.bindings.read(id), harness: 'pi', nativeRef: undefined });
    await prompt(async input => {
      assert.deepEqual(JSON.parse((await call(input.sharedMcpServer, 'dsh_search_skills', { query: '故障' })).content[0].text), []);
      assert.equal((await call(input.sharedMcpServer, 'dsh_load_skill', { name: 'demo' })).isError, true, 'Pi 桥接侧应拒绝加载原生 /skill:demo 同名技能');
    });
    await h.bindings.write({ ...await h.bindings.read(id), permission: 'read-only' });
    await prompt(async input => assert.equal(input.sharedMcpServer, undefined));
  } finally { Date.now = realNow; await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }); }
});

test('受控工单的系统说明、环境和工具在冷恢复时重建，不进入用户正文', {timeout:10000}, async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-managed-context-')),ctx=new Context(),native={turns:0};
 const bindings=new Bindings(join(root,'bindings')),id=SessionId('managed-context');
 try{
  for(const plugin of [Llm,Sessions,Projections,Prompt,Tools,Agents]) await ctx.plugin(plugin);
  await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'});
  const opened=[],adapter=fakeAdapter(opened,native),runner=new DshRunner(ctx,bindings,{codex:adapter});
  let revision=1;
  const mcpServers=[{type:'http',name:'worker',url:'http://127.0.0.1:1234/mcp',headers:[{name:'Authorization',value:'Bearer test-only'}]}];
  runner.managed.set(id,{owner:'superagent',context:async()=>({instructions:`工单说明 ${revision}`,environment:{WORKER_ID:'one'},mcpServers})});
  ctx.on('agent/pre-step',async payload=>{await runner.run(payload,await bindings.read(id));return {kind:'enter',messages:[]};});
  await ctx.plugin(Loop,{agents:[]});
  await bindings.write({version:1,sessionId:id,harness:'codex',cwd:root,locked:true,managedBy:'superagent'});
  const {agent}=await ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:id,meta:{cwd:root}});
  const prompt=async text=>{agent.followup(createUserMessage({content:[{type:'text',text}],source:{kind:'user'}}));await agent.whenIdle();};
  await prompt('first');
  assert.equal(opened[0].instructions,'工单说明 1');
  assert.deepEqual(opened[0].mcpServers,mcpServers);
  assert.equal(opened[0].environment.WORKER_ID,'one');
  assert.deepEqual(native.inputs[0],[{type:'text',text:'first'}]);
  // A changed context closes the idle native process and resumes its original native session.
  revision=2; await prompt('second');
  assert.equal(opened[1].kind,'resume');
  assert.equal(opened[1].instructions,'工单说明 2');
  assert.deepEqual(opened[1].mcpServers,mcpServers);
  assert.deepEqual(native.inputs[1],[{type:'text',text:'second'}]);
  assert.equal(JSON.stringify(await bindings.read(id)).includes('test-only'),false);
  await adapter.close();
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('原生轮次已结束而拒绝插入时，消息改在下一轮发送，只记录一次，会话不暂停',{timeout:10000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-steer-refused-')),ctx=new Context();
 const bindings=new Bindings(join(root,'bindings')),id=SessionId('steer-refused');
 try{
  for(const plugin of [Llm,Sessions,Projections,Prompt,Tools]) await ctx.plugin(plugin);
  await ctx.plugin(Agents);
  await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'});
  const commands=[];let finish;
  const adapter={async open(){
   const channel=new HarnessOutputChannel(),emit=event=>channel.emit({kind:'event',event});
   return {ok:true,value:{initialState:{nativeRef:{harnessId:'claude-code',nativeSessionId:'native-steer',formatVersion:1}},initialUsage:null,outputs:channel.outputs,
    // The native turn is already over: nothing was taken, and it says so.
    async steer(){setTimeout(()=>finish(),0);return {ok:false,error:{code:'invalidState',message:'原生轮次已结束，插入未被接收',retryable:false}};},
    async execute(command){
     if(command.type!=='turn.start') return {ok:true,value:{}};
     commands.push(command);const turnId=command.turnId,n=commands.length;
     const ref={harnessId:'claude-code',nativeSessionId:'native-steer',nativeTurnKey:`prompt.${n}`,formatVersion:1};
     emit({type:'turn.started',turnId,nativeTurnRef:ref});
     finish=()=>emit({type:'turn.completed',turnId,nativeTurnRef:ref,outcome:{status:'succeeded'}});
     if(n>1) finish();
     return {ok:true,value:{turnId}};
    },async close(){channel.end();}}};
  }};
  const runner=new DshRunner(ctx,bindings,{'claude-code':adapter});
  ctx.on('agent/pre-step',async payload=>{await runner.run(payload,await bindings.read(id));return {kind:'enter',messages:[]};});
  ctx.on('agent/inbox/inserted',({agent})=>{runner.drainSteering(agent);});
  await ctx.plugin(Loop,{agents:[]});
  await bindings.write({version:1,sessionId:id,harness:'claude-code',cwd:root,locked:true});
  const {agent}=await ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:id,meta:{cwd:root}});
  agent.followup(createUserMessage({content:[{type:'text',text:'go'}],source:{kind:'user'}}));
  const deadline=Date.now()+5000;
  while(commands.length<1){assert.ok(Date.now()<deadline,'第一轮没有开始');await new Promise(resolve=>setTimeout(resolve,5));}
  agent.steer(createUserMessage({content:[{type:'text',text:'late message'}],source:{kind:'user'}}));
  while(commands.length<2){assert.ok(Date.now()<deadline,'被拒绝的插入没有改在下一轮发送');await new Promise(resolve=>setTimeout(resolve,5));}
  await agent.whenIdle();
  assert.match(JSON.stringify(commands[1].input),/late message/);
  const events=agent.session.snapshotEvents();
  assert.equal(events.filter(e=>e.type==='user/message'&&JSON.stringify(e.data.content).includes('late message')).length,1,'消息只记录一次');
  assert.deepEqual(events.filter(e=>e.type==='turn/end').map(e=>e.data.reason.kind),['completed','completed']);
  assert.equal((await bindings.read(id)).pending,undefined,'会话没有暂停');
  validateStoredEvents(agent.session.header,structuredClone(events));
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('Adapter 返回 unsupported 拒绝插入时，消息延后到下一轮发送且会话不暂停',{timeout:10000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-steer-unsupported-')),ctx=new Context();
 const bindings=new Bindings(join(root,'bindings')),id=SessionId('steer-unsupported');
 try{
  for(const plugin of [Llm,Sessions,Projections,Prompt,Tools]) await ctx.plugin(plugin);
  await ctx.plugin(Agents);
  await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'});
  const commands=[];let finish;
  const adapter={async open(){
   const channel=new HarnessOutputChannel(),emit=event=>channel.emit({kind:'event',event});
   return {ok:true,value:{initialState:{nativeRef:{harnessId:'pi',nativeSessionId:'native-pi',formatVersion:1}},initialUsage:null,outputs:channel.outputs,
    async steer(){setTimeout(()=>finish(),0);return {ok:false,error:{code:'unsupported',message:'Method not found',retryable:false}};},
    async execute(command){
     if(command.type!=='turn.start') return {ok:true,value:{}};
     commands.push(command);const turnId=command.turnId,n=commands.length;
     const ref={harnessId:'pi',nativeSessionId:'native-pi',nativeTurnKey:`prompt.${n}`,formatVersion:1};
     emit({type:'turn.started',turnId,nativeTurnRef:ref});
     finish=()=>emit({type:'turn.completed',turnId,nativeTurnRef:ref,outcome:{status:'succeeded'}});
     if(n>1) finish();
     return {ok:true,value:{turnId}};
    },async close(){channel.end();}}};
  }};
  const runner=new DshRunner(ctx,bindings,{pi:adapter});
  ctx.on('agent/pre-step',async payload=>{await runner.run(payload,await bindings.read(id));return {kind:'enter',messages:[]};});
  ctx.on('agent/inbox/inserted',({agent})=>{runner.drainSteering(agent);});
  await ctx.plugin(Loop,{agents:[]});
  await bindings.write({version:1,sessionId:id,harness:'pi',cwd:root,locked:true});
  const {agent}=await ctx.agents.create({agentOptions:{provider:'fixture',model:'fixture'},sessionId:id,meta:{cwd:root}});
  agent.followup(createUserMessage({content:[{type:'text',text:'dispatch teammates'}],source:{kind:'user'}}));
  const deadline=Date.now()+5000;
  while(commands.length<1){assert.ok(Date.now()<deadline,'第一轮没有开始');await new Promise(resolve=>setTimeout(resolve,5));}
  agent.steer(createUserMessage({content:[{type:'text',text:'teammate done'}],source:{kind:'user'}}));
  while(commands.length<2){assert.ok(Date.now()<deadline,'未支持的插入没有改在下一轮发送');await new Promise(resolve=>setTimeout(resolve,5));}
  await agent.whenIdle();
  assert.match(JSON.stringify(commands[1].input),/teammate done/);
  assert.equal((await bindings.read(id)).pending,undefined,'会话没有暂停');
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('共享技能清单遵循单条上限与总字符预算：先压缩说明，仍超预算时保留全部技能名并降级尾部，无 skill 工具时不注入', { timeout: 20000 }, async () => {
  const openWith = async (skills, { withSkillTool = true } = {}) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-skill-hint-')), ctx = new Context();
    const settings = { ...defaultSettings(), shareMcpTools: false, shareSkills: true };
    const opened = [], adapter = fakeAdapter(opened, {});
    class Commands extends Service {
      constructor(c) { super(c, 'sessionController'); }
      async prompt() {} async fork() {} async selectModel() {} updateQueue() {}
    }
    try {
      for (const plugin of [Llm, Sessions, Projections, Prompt, Tools, Agents, Typert, Commands, Skills]) await ctx.plugin(plugin);
      ctx.provide('workingDirectory', { get: () => root, ensure: async () => root });
      ctx.provide('userQuestions', {}); ctx.provide('fileUploads', {});
      await ctx.plugin(LocalAttachments, { dshHome: root });
      if (withSkillTool) await ctx.plugin(SkillTool);
      for (const item of skills) ctx.skills.register(item);
      await ctx.plugin({ inject, apply(scope) { new HarnessService(scope, root, { codex: adapter }, () => settings); } });
      await ctx.plugin(Loop, { agents: [] });
      const id = SessionId('skill-hint');
      await ctx.harness.bindings.write({ version: 1, sessionId: id, harness: 'codex', cwd: root, locked: true });
      const { agent } = await ctx.agents.create({ agentOptions: { provider: 'fixture', model: 'fixture' }, sessionId: id, meta: { cwd: root } });
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }));
      await agent.whenIdle();
      return opened.at(-1).instructions;
    } finally { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }); }
  };
  const extractBlock = instructions => {
    const start = instructions.indexOf('当前 DSH 可共享技能');
    if (start < 0) return '';
    const end = instructions.indexOf('\n工具或技能不可用时', start);
    return end < 0 ? instructions.slice(start) : instructions.slice(start, end);
  };
  const make = (name, description, whenToUse) => ({ name, provider: 'test', source: 'bundled', description, ...(whenToUse ? { whenToUse } : {}), content: '不应提前泄露的正文' });

  // 1. 单条超长描述与换行会被清洗并截断到单条上限，绝不泄露正文
  const single = extractBlock(await openWith([make('long-one', '第一行说明\n第二行' + '很'.repeat(300))]));
  assert.match(single, /- long-one: 第一行说明 第二行很+…/);
  assert.ok(single.split('\n')[1].length <= 270, '单条说明应被截断在上限内');
  assert.doesNotMatch(single, /不应提前泄露的正文/);

  // 2. 中量长描述技能（40 个）触发统一压缩：全部保留说明且总长 <= 6000
  const mediumList = Array.from({ length: 40 }, (_, i) => make(`mid-skill-${String(i).padStart(2, '0')}`, `场景${i}：` + '说'.repeat(220)));
  const medium = extractBlock(await openWith(mediumList));
  assert.ok(medium.length > 0 && medium.length <= 6000, `中量清单应控制在 6000 字符内，实际 ${medium.length}`);
  for (const s of mediumList) assert.match(medium, new RegExp(`- ${s.name}: 场景\\d+：`), `${s.name} 应保留压缩后的说明`);

  // 3. 大量技能（120 个）触发尾部降级 name-only：保留全部技能名，头部带说明、尾部仅名字，总长 <= 6000
  const manyList = Array.from({ length: 120 }, (_, i) => make(`bulk-skill-${String(i).padStart(3, '0')}`, `批量技能${i}的触发说明` + '字'.repeat(120)));
  const many = extractBlock(await openWith(manyList));
  assert.ok(many.length > 0 && many.length <= 6000, `海量清单应控制在 6000 字符内，实际 ${many.length}`);
  assert.match(many, /dsh_search_skills/);
  for (const s of manyList) assert.match(many, new RegExp(`^- ${s.name}(?:: |$)` ,'m'), `即使超预算也必须保留技能名 ${s.name}`);
  assert.match(many, /^- bulk-skill-000: /m, '头部技能应保留精简说明');
  assert.match(many, /^- bulk-skill-119$/m, '超预算的尾部技能应降级为仅列名称');

  // 4. 宿主未提供 skill 工具时不应注入共享技能目录
  const noTool = await openWith([make('blocked-skill', '不可见')], { withSkillTool: false });
  assert.equal(extractBlock(noTool), '');
  assert.doesNotMatch(noTool, /blocked-skill/);
});
