import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Context,Service} from '@deepseek-ai/cordis';
import Typert from '@deepseek-ai/dsh-typert-registry';
import {HarnessService,inject} from '../dist/dsh.js';
import {defaultSettings} from '../dist/settings.js';

// The native sandbox no longer maps across: a session starts in its Harness's Settings permission, else the initial default.
test('new sessions start in the permission set for their Harness, else its initial default, never one mapped from the native sandbox',async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-harness-permission-default-'));
 const ctx=new Context();
 let configs={};
 const agents=Object.fromEntries(['codex','claude','full','readonly','set','gone'].map(id=>[id,{
  id,status:'idle',inbox:{nextTurn:[],nextStep:[]},session:{header:{cwd:root,sandbox:id==='full'?'danger-full-access':id==='readonly'?'read-only':'workspace-write'},snapshotEvents:()=>[]}
 }]));
 class NativeCommands extends Service {
  constructor(ctx){super(ctx,'sessionController');}
  async resolveAgent(id){return {agent:agents[id]};}
  async prompt(){} async fork(){} async selectModel(){} updateQueue(){}
 }
 const inspect=harness=>({status:'ready',capabilities:{},catalog:{models:[],thinkingOptions:[]},permissionModes:harness==='codex'
  ? {modes:[{id:'read-only',label:'Ask'},{id:'agent',label:'Auto'},{id:'agent-full-access',label:'Full'}],defaultModeId:'agent'}
  : {modes:[{id:'default',label:'Manual'},{id:'auto',label:'Auto'},{id:'bypassPermissions',label:'Full'}],defaultModeId:'default'}});
 try{
  await ctx.plugin(Typert);await ctx.plugin(NativeCommands);
  ctx.provide('agents',{get:id=>agents[id]});ctx.provide('sessions',{});ctx.provide('userQuestions',{});
  ctx.provide('sessionProjections',{stateOf:(session,key)=>key==='permissions'?{sandbox:session.header.sandbox}:undefined});
  ctx.provide('attachments',{});ctx.provide('fileUploads',{});
  await ctx.plugin({inject,apply(scope){new HarnessService(scope,root,{
   codex:{inspect:async()=>inspect('codex'),async close(){}},'claude-code':{inspect:async()=>inspect('claude-code'),async close(){}}
  },()=>({...defaultSettings(),harnessConfigs:configs}));}});
  const h=ctx.harness;
  assert.equal((await h.select({sessionId:'codex',harness:'codex'})).permission,'agent');
  assert.equal((await h.select({sessionId:'claude',harness:'claude-code'})).permission,'auto');
  assert.equal((await h.select({sessionId:'full',harness:'claude-code'})).permission,'auto');
  assert.equal((await h.select({sessionId:'readonly',harness:'codex'})).permission,'agent');
  configs={codex:{permission:'agent-full-access'}};
  assert.equal((await h.select({sessionId:'set',harness:'codex'})).permission,'agent-full-access');
  // A mode the Harness no longer offers falls back to the initial default.
  configs={'claude-code':{permission:'gone'}};
  assert.equal((await h.select({sessionId:'gone',harness:'claude-code'})).permission,'auto');
  assert.equal((await h.selectPermission({sessionId:'claude',permission:'default'})).permission,'default');
  assert.equal((await h.state({sessionId:'claude'})).permission,'default');
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('linking projects validates against the registered ones, persists, survives a Harness switch and closes the live process',async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-harness-link-'));
 const ctx=new Context();
 const agents=Object.fromEntries(['bound','native','busy','tree'].map(id=>[id,{
  id,status:id==='busy'?'running':'idle',inbox:{nextTurn:[],nextStep:[]},session:{header:{cwd:root},snapshotEvents:()=>[]}
 }]));
 class NativeCommands extends Service {
  constructor(ctx){super(ctx,'sessionController');}
  async resolveAgent(id){return {agent:agents[id]};}
  async prompt(){} async fork(){} async selectModel(){} updateQueue(){}
 }
 const adapter={inspect:async()=>({status:'ready',capabilities:{},catalog:{models:[],thinkingOptions:[]},permissionModes:{modes:[],defaultModeId:null}}),async close(){}};
 const registered=[{id:'own',title:'Own',path:root,sessionIds:['bound']},{id:'api',title:'API',path:'/projects/api',sessionIds:[]},{id:'web',title:'Web',path:'/projects/web',sessionIds:[]}];
 try{
  await ctx.plugin(Typert);await ctx.plugin(NativeCommands);
  ctx.provide('agents',{get:id=>agents[id]});ctx.provide('sessions',{});ctx.provide('userQuestions',{});
  ctx.provide('sessionProjections',{stateOf:()=>undefined});ctx.provide('attachments',{});ctx.provide('fileUploads',{});
  ctx.provide('workspaceRegistry',{list:()=>registered});
  await ctx.plugin({inject,apply(scope){new HarnessService(scope,root,{codex:adapter,'claude-code':adapter});}});
  const h=ctx.harness;
  assert.deepEqual((await h.select({sessionId:'bound',harness:'codex'})).linked,[]);
  await assert.rejects(h.linkProjects({sessionId:'native',workspaceIds:['api']}),/仅支持 Codex \/ Claude Code/);
  await assert.rejects(h.linkProjects({sessionId:'bound',workspaceIds:['missing']}),/目标项目不存在/);
  await assert.rejects(h.linkProjects({sessionId:'bound',workspaceIds:['own']}),/不能关联会话自己的项目/);
  await assert.rejects(h.linkProjects({sessionId:'bound',workspaceIds:['api','api']}),/不能重复关联项目/);
  await h.bindings.write({version:1,sessionId:'busy',harness:'codex',cwd:root,locked:true});
  await assert.rejects(h.linkProjects({sessionId:'busy',workspaceIds:['api']}),/请等待当前请求结束/);
  assert.deepEqual((await h.bindings.read('bound')).linked,undefined);
  // A worktree delegation works in a checkout of `api`; linking `api` itself would write past the merge step.
  await h.bindings.write({version:1,sessionId:'tree',harness:'codex',cwd:join(root,'checkout'),locked:true,delegation:{parentSessionId:'bound',requestHash:'hash',worktree:{repo:'/projects/api',path:join(root,'checkout'),base:'base'}}});
  await assert.rejects(h.linkProjects({sessionId:'tree',workspaceIds:['api']}),/不能关联会话自己的项目/);
  assert.deepEqual((await h.linkProjects({sessionId:'tree',workspaceIds:['web']})).linked,['web']);

  // A live process cannot take new directories: it is closed (its subagents kept for the card) and the next turn reopens it.
  let closed=0,background=true;
  const live={session:{hasBackgroundTasks:()=>background,subagents:()=>[{id:'sub'}],close:async()=>{closed++;}}};
  h.runner.live.set('bound',live);
  await assert.rejects(h.linkProjects({sessionId:'bound',workspaceIds:['api']}),/后台任务仍在运行/);
  assert.equal(closed,0);background=false;
  assert.deepEqual((await h.linkProjects({sessionId:'bound',workspaceIds:['api','web']})).linked,['api','web']);
  assert.equal(closed,1);assert.equal(h.runner.live.has('bound'),false);
  assert.deepEqual(h.runner.retainedSubagents.get('bound'),[{id:'sub'}]);
  assert.deepEqual((await h.bindings.read('bound')).linked,['api','web']);

  // A directory outside the registered projects is linked to this session alone. The path comes off the wire, so it is
  // checked here whatever the panel offered: absolute, an existing directory, and not the session's own.
  await mkdir(join(root,'picked','inner'),{recursive:true});await mkdir(join(root,'.hidden'));await mkdir(join(root,'docs'));await writeFile(join(root,'notes.txt'),'');
  registered.push({id:'docs',title:'Docs',path:join(root,'docs'),sessionIds:[]});
  const paths=value=>h.linkProjects({sessionId:'bound',workspaceIds:['api','web'],paths:value});
  await assert.rejects(paths(['picked']),/目录必须是绝对路径/);
  await assert.rejects(paths([join(root,'missing')]),/目录不存在或无法读取/);
  await assert.rejects(paths([join(root,'notes.txt')]),/目录不存在或无法读取/);
  await assert.rejects(paths([root]),/不能关联会话自己的项目/);
  assert.deepEqual((await h.bindings.read('bound')).linkedPaths,undefined);
  // A trailing slash and a repeat are one directory; a folder that is a registered project is linked as that project.
  const picked=await paths([join(root,'picked')+'/',join(root,'picked'),join(root,'docs')]);
  assert.deepEqual(picked.linkedPaths,[join(root,'picked')]);assert.deepEqual(picked.linked,['api','web','docs']);
  assert.deepEqual((await h.bindings.read('bound')).linkedPaths,[join(root,'picked')]);
  assert.deepEqual((await h.state({sessionId:'bound'})).linkedPaths,[join(root,'picked')]);
  // The folder browser: one level, plain subdirectories only, hidden ones left out.
  await assert.rejects(h.directories({sessionId:'native'}),/仅支持 Codex \/ Claude Code/);
  await assert.rejects(h.directories({sessionId:'bound',path:'picked'}),/目录必须是绝对路径/);
  await assert.rejects(h.directories({sessionId:'bound',path:join(root,'missing')}),/无法读取目录/);
  const level=await h.directories({sessionId:'bound',path:root+'/'});
  assert.equal(level.path,root);assert.equal(level.parent,join(root,'..'));assert.equal(level.truncated,false);
  assert.deepEqual(level.entries,[{name:'docs',path:join(root,'docs')},{name:'picked',path:join(root,'picked')}]);
  assert.deepEqual((await h.directories({sessionId:'bound',path:join(root,'picked')})).entries,[{name:'inner',path:join(root,'picked','inner')}]);
  assert.equal((await h.directories({sessionId:'bound',path:'/'})).parent,null);
  assert.equal(typeof (await h.directories({sessionId:'bound'})).path,'string','no path lists the home directory');
  registered.pop();await h.linkProjects({sessionId:'bound',workspaceIds:['api','web'],paths:[join(root,'picked')]});

  // Still unstarted, so the Harness can change; the links go along.
  const switched=await h.select({sessionId:'bound',harness:'claude-code'});
  assert.deepEqual(switched.linked,['api','web']);assert.deepEqual(switched.linkedPaths,[join(root,'picked')]);
  // A project the Host no longer lists drops out of the view without an edit.
  registered.pop();
  assert.deepEqual((await h.state({sessionId:'bound'})).linked,['api']);
  const cleared=await h.linkProjects({sessionId:'bound',workspaceIds:[]});
  assert.deepEqual(cleared.linked,[]);assert.deepEqual(cleared.linkedPaths,[]);
  assert.equal((await h.bindings.read('bound')).linked,undefined);assert.equal((await h.bindings.read('bound')).linkedPaths,undefined);
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('thinking selection validates against the catalog, persists, and quota reads the account snapshot once per minute',async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-harness-service-'));
 const ctx=new Context();
 const agent={id:'bound',ctx,status:'idle',inbox:{nextTurn:[],nextStep:[]},session:{header:{cwd:root},snapshotEvents:()=>[],requestHeader:()=>undefined}};
 const fresh={...agent,id:'fresh',session:{...agent.session}};
 const started={...agent,id:'started',session:{...agent.session,snapshotEvents:()=>[{type:'user/message'}]}};
 class NativeCommands extends Service {
  constructor(ctx){super(ctx,'sessionController');}
  async resolveAgent(id){return {agent:{bound:agent,fresh,started}[id]};}
  async prompt(){return {accepted:true};} async fork(){return {};} async selectModel(){return {};} updateQueue(){return {};}
 }
 let inspections=0, accounts=0;
 const adapter={
  async inspect(){inspections++;return {status:'ready',capabilities:{},catalog:{
   models:[{ref:{id:'m1'},label:'One',resolvedModelLabel:'one-2026',supportedThinkingOptionIds:['low','high']},{ref:{id:'m2'},label:'Two',supportedThinkingOptionIds:['low']}],
   thinkingOptions:[{id:'low',label:'Low'},{id:'high',label:'High'}],defaultModel:{id:'m1'},defaultThinkingOptionId:'high',
   configOptions:[{id:'collaboration_mode',label:'Collaboration mode',currentValue:'default',choices:[{value:'default',label:'Default'},{value:'plan',label:'Plan'}]},{id:'fast-mode',label:'Fast mode',currentValue:false}]},
   permissionModes:{modes:[{id:'default',label:'Default'},{id:'bypassPermissions',label:'Bypass',dangerous:true}],defaultModeId:'default'}};},
  async inspectAccount(){accounts++;return {plan:'pro',credits:{usedPercent:40,periodType:'five_hour',productUsage:[{product:'Opus · 7-day',usagePercent:12}]}};},
  async close(){},
 };
 try{
  await ctx.plugin(Typert);await ctx.plugin(NativeCommands);
  ctx.provide('agents',{get:()=>agent});ctx.provide('sessions',{});ctx.provide('userQuestions',{});
  ctx.provide('sessionProjections',{stateOf:(session,key)=>{assert.equal(session.header.cwd,root);return key==='permissions'?{sandbox:'danger-full-access'}:undefined;}});
  ctx.provide('attachments',{});ctx.provide('fileUploads',{});
  const childEvents=[
   // A fork seeds the child with the parent's finished turns; the first entry belongs to the parent, not to this child.
   {type:'user/message',time:Date.parse('2026-01-02T02:00:00.000Z'),data:{content:[{type:'text',text:'父会话的旧提问'}]}},
   {type:'turn/start',time:Date.parse('2026-01-02T03:04:05.000Z'),data:{turn:1}},
   {type:'user/message',time:Date.parse('2026-01-02T03:04:06.000Z'),data:{content:[{type:'text',text:'Map the repo\nthoroughly'}]}},
   {type:'assistant/message',time:Date.parse('2026-01-02T03:04:30.000Z'),data:{message:{content:[{type:'reasoning',text:'plan'},{type:'text',text:'Looking'},{type:'tool-call',id:'c1',name:'bash',arguments:'{"command":"ls"}'},{type:'tool-call',id:'c2',name:'read',arguments:'{"file_path":"a.ts"}'}]}}},
   {type:'tool/result',time:Date.parse('2026-01-02T03:04:40.000Z'),data:{message:{role:'tool',source:{kind:'tool'},toolCallId:'c1',content:[{type:'text',text:'src'}],isError:false}}},
   {type:'turn/end',time:Date.parse('2026-01-02T03:05:00.000Z'),data:{reason:{kind:'completed'}}},
  ];
  ctx.provide('subagents',{listDescendants:async id=>id==='started'?[{kind:'child',id:'child',parentId:'started',depth:1,mode:'one-shot',label:'explorer'},{kind:'diagnostic',id:'bad',reason:'corrupt'},{kind:'child',id:'grandchild',parentId:'child',depth:2,mode:'one-shot'}]:[]});
  // A child log times the subagent; a log that could not be read falls back to when its session was created.
  const completions={child:{asOfSeq:5,values:{harnessTaskCompletedAt:42}},bound:{asOfSeq:0,values:{harnessTaskCompletedAt:null}}};
  ctx.provide('sessionQuery',{observeSession:async id=>{
   if(id==='gone')throw new Error('not found');
   return {events:id==='child'?childEvents:[],inheritedEventCount:id==='child'?1:0,header:{createdAt:Date.parse('2026-01-02T03:00:00.000Z')},projections:completions[id],[Symbol.dispose](){}};
  }});
  let configs={};
  await ctx.plugin({inject,apply(scope){new HarnessService(scope,root,{codex:adapter,'claude-code':adapter},()=>({...defaultSettings(),harnessConfigs:configs}));}});
  const h=ctx.harness;
  // The Agent card's cold task ends, in one call: an unreadable Session or one without the projection is left out.
  assert.deepEqual(await h.completions({sessionIds:['child','bound','gone','started']}),{child:42,bound:null});
  // DSH's own subagents: the descendant tree read from child logs, without loading the parent-owned child Agents.
  assert.deepEqual(await h.subagents({sessionId:'started'}),[
   {id:'child',parentId:null,name:'explorer',task:'Map the repo\nthoroughly',status:'completed',
    startedAt:'2026-01-02T03:04:05.000Z',updatedAt:'2026-01-02T03:05:00.000Z',finishedAt:'2026-01-02T03:05:00.000Z',entries:[
    {kind:'thought',text:'plan'},{kind:'message',text:'Looking'},{kind:'tool',title:'bash · ls',status:'completed',output:'src'},{kind:'tool',title:'read · a.ts',status:'failed',output:null}]},
   {id:'grandchild',parentId:'child',name:'Subagent',task:null,status:'running',
    startedAt:'2026-01-02T03:00:00.000Z',updatedAt:'2026-01-02T03:00:00.000Z',finishedAt:null,entries:[]},
  ]);
  assert.equal(await h.quota({sessionId:'bound'}),null); // native session, no provider route exposed here
  // Native full access no longer carries over: each starts in its initial default, written unchecked as before.
  assert.equal((await h.select({sessionId:'bound',harness:'claude-code'})).permission,'auto');
  await h.select({sessionId:'bound',harness:'dsh'});
  assert.equal((await h.select({sessionId:'bound',harness:'codex'})).permission,'agent');
  const catalog=await h.models({sessionId:'bound'});
  assert.deepEqual(catalog.thinkingOptions,[{id:'low',label:'Low'},{id:'high',label:'High'}]);
  assert.equal(catalog.defaultThinkingOptionId,'high');
  assert.deepEqual(catalog.models[1],{id:'m2',label:'Two',resolved:null,thinkingOptionIds:['low']});
  assert.deepEqual(catalog.defaultModel,{id:'m1',label:'One',resolved:'one-2026'});
  assert.deepEqual(catalog.permissionModes,[{id:'default',label:'Default',dangerous:false},{id:'bypassPermissions',label:'Bypass',dangerous:true}]);
  assert.equal(catalog.defaultPermissionModeId,'default');
  assert.deepEqual(catalog.configOptions.map(option=>[option.id,option.currentValue]),[['collaboration_mode','default'],['fast-mode',false]]);
  assert.equal((await h.selectConfig({sessionId:'bound',configId:'collaboration_mode',value:'plan'})).configs.collaboration_mode,'plan');
  assert.equal((await h.selectConfig({sessionId:'bound',configId:'fast-mode',value:true})).configs['fast-mode'],true);
  await assert.rejects(h.selectConfig({sessionId:'bound',configId:'collaboration_mode',value:'invalid'}),/未提供/);
  assert.equal((await h.selectPermission({sessionId:'bound',permission:'bypassPermissions'})).permission,'bypassPermissions');
  await assert.rejects(h.selectPermission({sessionId:'bound',permission:'root'}),/不支持/);
  let state=await h.selectThinking({sessionId:'bound',thinking:'low'});
  assert.equal(state.thinking,'low');
  assert.equal((await h.state({sessionId:'bound'})).thinking,'low');
  await assert.rejects(h.selectThinking({sessionId:'bound',thinking:'ultra'}),/不支持/);
  state=await h.selectModel({sessionId:'bound',model:'m2'});
  assert.equal(state.thinking,'low');
  state=await h.selectThinking({sessionId:'bound',thinking:'high'}).catch(e=>e);
  assert.match(state.message,/不支持/); // m2 lacks 'high'
  state=await h.selectModel({sessionId:'bound',model:'m1'});
  await h.selectThinking({sessionId:'bound',thinking:'high'});
  state=await h.selectModel({sessionId:'bound',model:'m2'});
  assert.equal(state.thinking,null); // unsupported level dropped on model switch
  // A pick stays in its session: binding again (nothing to restore) starts on the Harness config, here unset.
  await h.selectModel({sessionId:'bound',model:'m1'});await h.selectThinking({sessionId:'bound',thinking:'high'});
  await h.select({sessionId:'bound',harness:'dsh'});
  state=await h.select({sessionId:'bound',harness:'codex'});
  assert.equal(state.model,null);assert.equal(state.thinking,null);
  // The Harness config seeds each binding; a configured level the configured model lacks is not taken.
  configs={codex:{model:'m1',thinking:'high'}};
  await h.select({sessionId:'bound',harness:'dsh'});
  state=await h.select({sessionId:'bound',harness:'codex'});
  assert.equal(state.model,'m1');assert.equal(state.thinking,'high');
  configs={codex:{model:'m2',thinking:'high'}};
  await h.select({sessionId:'bound',harness:'dsh'});
  state=await h.select({sessionId:'bound',harness:'codex'});
  assert.equal(state.model,'m2');assert.equal(state.thinking,null);
  // A fresh session starts on the last picked Harness with its config; a started one stays native; picking native clears it.
  state=await h.state({sessionId:'fresh'});
  assert.equal(state.harness,'codex');assert.equal(state.model,'m2');
  assert.equal((await h.state({sessionId:'started'})).harness,'dsh');
  await h.select({sessionId:'bound',harness:'dsh'});
  await h.select({sessionId:'fresh',harness:'dsh'});
  assert.equal((await h.state({sessionId:'fresh'})).harness,'dsh');
  await h.select({sessionId:'bound',harness:'codex'});
  // Sidebar marks read bindings only: an unbound fresh session stays native instead of adopting the remembered Harness.
  // A Harness session without a live process is closed (gray); a loaded DSH agent is running.
  assert.deepEqual(await h.harnesses({sessionIds:['bound','fresh','unknown']}),{bound:{harness:'codex',delegated:false,running:false,cwd:root},fresh:{harness:'dsh',delegated:false,running:true},unknown:{harness:'dsh',delegated:false,running:true}});
  assert.equal(inspections,1); // Codex's, cached per cwd afterwards; Claude Code bound with nothing configured reads no catalog
  const quota=await h.quota({sessionId:'bound'});
  assert.deepEqual(quota,{kind:'windows',source:'codex',plan:'pro',windows:[
   {id:'five_hour',label:'five_hour',usedPercent:40,resetsAt:null},{id:'product:Opus · 7-day',label:'Opus · 7-day',usedPercent:12,resetsAt:null}]});
  await h.quota({sessionId:'bound'});
  assert.equal(accounts,1);
  assert.equal(await h.usage({sessionId:'bound'}),null);
  // The subagents tab reads the live native session; without one, the list kept when its idle process was reclaimed.
  assert.deepEqual(await h.subagents({sessionId:'bound'}),[]);
  const harnessSubagent={id:'a',parentId:null,name:'explorer',task:null,status:'running',entries:[{kind:'message',text:'hi'}]};
  h.runner.live.set('bound',{session:{subagents:()=>[harnessSubagent]}});
  assert.deepEqual(await h.subagents({sessionId:'bound'}),[harnessSubagent]);
  h.runner.live.delete('bound');
  const kept={...harnessSubagent,status:'completed'};
  h.runner.retainedSubagents.set('bound',[kept]);
  assert.deepEqual(await h.subagents({sessionId:'bound'}),[kept]);
  // A client reporting the session on screen reaches the runner.
  const viewed=[];h.runner.viewed=id=>viewed.push(id);
  assert.equal(await h.viewing({sessionId:'bound'}),null);
  assert.deepEqual(viewed,['bound']);
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('catalog probes are shared while running and a failed probe is not repeated on every read',async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-harness-catalog-'));
 const ctx=new Context();
 const agent={id:'bound',status:'idle',inbox:{nextTurn:[],nextStep:[]},session:{header:{cwd:root},snapshotEvents:()=>[]}};
 class NativeCommands extends Service {
  constructor(ctx){super(ctx,'sessionController');}
  async resolveAgent(){return {agent};}
  async prompt(){return {accepted:true};} async fork(){return {};} async selectModel(){return {};} updateQueue(){return {};}
 }
 let inspections=0;
 const adapter={async inspect(){inspections++;await new Promise(resolve=>setTimeout(resolve,20));return {status:'notInstalled',error:{code:'notInstalled',message:'Codex is not installed'}};},async close(){}};
 try{
  await ctx.plugin(Typert);await ctx.plugin(NativeCommands);
  ctx.provide('agents',{get:()=>agent});ctx.provide('sessions',{});ctx.provide('userQuestions',{});ctx.provide('attachments',{});ctx.provide('fileUploads',{});
  await ctx.plugin({inject,apply(scope){new HarnessService(scope,root,{codex:adapter,'claude-code':adapter});}});
  const h=ctx.harness;
  await h.bindings.write({version:1,sessionId:'bound',harness:'codex',cwd:root,locked:false});
  const lists=await Promise.all([h.models({sessionId:'bound'}),h.models({sessionId:'bound'})]);
  assert.ok(lists.every(list=>list.error==='Codex is not installed'));
  assert.equal((await h.models({sessionId:'bound'})).error,'Codex is not installed');
  assert.equal(inspections,1);
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('a finished turn re-probes the harness account in the background while quota reads answer the old value first',async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-harness-quota-swr-'));
 const ctx=new Context();
 const agent={id:'bound',status:'idle',inbox:{nextTurn:[],nextStep:[]},session:{header:{cwd:root},snapshotEvents:()=>[],requestHeader:()=>undefined}};
 class NativeCommands extends Service {
  constructor(ctx){super(ctx,'sessionController');}
  async resolveAgent(id){return {agent:{bound:agent}[id]};}
  async prompt(){return {accepted:true};} async fork(){return {};} async selectModel(){return {};} updateQueue(){return {};}
 }
 let accounts=0,percent=40;
 const adapter={
  async inspect(){return {status:'ready',capabilities:{},catalog:{
   models:[{ref:{id:'m1'},label:'One',supportedThinkingOptionIds:['low']}],
   thinkingOptions:[{id:'low',label:'Low'}],defaultModel:{id:'m1'},defaultThinkingOptionId:'low',configOptions:[],
   permissionModes:{modes:[{id:'default',label:'Default'}],defaultModeId:'default'}}};},
  async inspectAccount(){accounts++;return {plan:'pro',credits:{usedPercent:percent,periodType:'five_hour'}};},
  async close(){},
 };
 try{
  await ctx.plugin(Typert);await ctx.plugin(NativeCommands);
  ctx.provide('agents',{get:()=>agent});ctx.provide('sessions',{});ctx.provide('userQuestions',{});
  ctx.provide('sessionProjections',{stateOf:(session,key)=>key==='permissions'?{sandbox:'danger-full-access'}:undefined});
  ctx.provide('attachments',{});ctx.provide('fileUploads',{});
  ctx.provide('subagents',{listDescendants:async()=>[]});ctx.provide('sessionQuery',{observeSession:async()=>({events:[],[Symbol.dispose](){}})});
  await ctx.plugin({inject,apply(scope){new HarnessService(scope,root,{codex:adapter,'claude-code':adapter});}});
  const h=ctx.harness;
  await h.select({sessionId:'bound',harness:'codex'});
  const abort = new AbortController(), updates = h.watchQuota({sessionId:'bound'},abort.signal);
  assert.deepEqual(await updates.next(),{value:null,done:false});
  const firstUpdate = updates.next();
  // A turn ending before any quota read (a delegated session nobody opened) still probes; reads then hit the cache.
  ctx.emit('session/event',{id:'bound'},{type:'turn/end',data:{reason:{kind:'completed'}}});
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(accounts,1);
  assert.deepEqual(await firstUpdate,{value:null,done:false},'刷新完成主动通知页面');
  assert.equal((await h.quota({sessionId:'bound'})).windows[0].usedPercent,40);
  await h.quota({sessionId:'bound'});
  assert.equal(accounts,1);
  // A finished turn refreshes in the background on its own: no read is needed to start the probe.
  percent=55;
  ctx.emit('session/event',{id:'bound'},{type:'turn/end',data:{reason:{kind:'completed'}}});
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(accounts,2);
  assert.equal((await h.quota({sessionId:'bound'})).windows[0].usedPercent,55);
  await h.quota({sessionId:'bound'});
  assert.equal(accounts,2);
  // Windows a running session pushed replace the cached ones, and from then on a finished turn spawns no probe.
  h.runner.accountChanged('codex',{credits:{usedPercent:61,periodType:'five_hour'}});
  ctx.emit('session/event',{id:'bound'},{type:'turn/end',data:{reason:{kind:'completed'}}});
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(accounts,2);
  const pushed=await h.quota({sessionId:'bound'});
  assert.deepEqual([pushed.plan,pushed.windows[0].usedPercent],['pro',61]);
  abort.abort(); await updates.return();
  // A DSH-native turn never touches the harness cache.
  await h.select({sessionId:'bound',harness:'dsh'});
  ctx.emit('session/event',{id:'bound'},{type:'turn/end',data:{reason:{kind:'completed'}}});
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(accounts,2);
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('remote pages read and write only the plugin settings namespace through the Harness RPC',async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-harness-settings-'));
 const ctx=new Context();
 class NativeCommands extends Service {
  constructor(ctx){super(ctx,'sessionController');}
  async resolveAgent(){return {};} async prompt(){} async fork(){} async selectModel(){} updateQueue(){}
 }
 let revision=3,present=true,harnesses;const describes=[],mutations=[];
 const settings={writable:true,describe(options){describes.push(options);return [
  {ns:'other',value:{secret:'x'},user:{},revision:9,schema:{}},
  ...present?[{ns:'harness-plugin',value:{idleCloseSeconds:30,...harnesses?{customHarnesses:harnesses}:{}},base:{idleCloseSeconds:60},user:{idleCloseSeconds:30},revision,schema:{},secrets:[]}]:[]];},
  async mutate(ns,ops,expected){mutations.push([ns,ops,expected]);if(expected!==revision)throw Object.assign(new Error('internal /path detail'),{code:'SETTINGS_CONFLICT'});revision++;}};
 const adapter={async inspect(){return {status:'notInstalled',error:{code:'notInstalled',message:'x'}};},async close(){}};
 try{
  await ctx.plugin(Typert);await ctx.plugin(NativeCommands);
  ctx.provide('agents',{get:()=>undefined});ctx.provide('sessions',{});ctx.provide('userQuestions',{});ctx.provide('attachments',{});ctx.provide('fileUploads',{});
  await ctx.plugin({inject,apply(scope){new HarnessService(scope,root,{codex:adapter,'claude-code':adapter});}});
  const h=ctx.harness;
  assert.deepEqual(await h.readSettings({}),null,'no settings service: nothing to show');
  ctx.provide('settings',settings);
  assert.deepEqual(await h.readSettings({}),{value:{idleCloseSeconds:30},user:{idleCloseSeconds:30},revision:3,writable:true},'only the projected view of this namespace');
  assert.ok(describes.every(options=>options?.redactSecrets===true),'remote reads are always redacted');
  harnesses=[{id:'reclaude',kind:'claude-code',command:'reclaude',env:{TOKEN:'v'},reclaudeApiKey:'rk'}];
  assert.deepEqual((await h.readSettings({})).value.customHarnesses,[{id:'reclaude',kind:'claude-code',command:'reclaude'}],'custom Harness env and the reclaude key never reach a remote page');
  harnesses=undefined;
  const ops=[{op:'set',path:['defaultHarness'],value:'codex'},{op:'set',path:['progressFeedback'],value:true},{op:'unset',path:['idleCloseSeconds']},
    {op:'set',path:['builtinHarnesses'],value:{antigravity:{hidden:true},'claude-code':{label:'Claude'}}},{op:'set',path:['customHarnessOverrides'],value:{ducx:{label:'内网',hidden:true}}}];
  assert.deepEqual(await h.updateSettings({ops,revision:3}),{value:{idleCloseSeconds:30},user:{idleCloseSeconds:30},revision:4,writable:true});
  assert.deepEqual(mutations,[['harness-plugin',ops,3]]);
  assert.equal(await h.updateSettings({ops,revision:3}),null,'a stale revision is refused without the internal error');
  await assert.rejects(h.updateSettings({ops:[{op:'set',path:['root'],value:'/tmp'}]}),'the state directory is not remotely editable');
  await assert.rejects(h.updateSettings({ops:[{op:'set',path:['nope'],value:1}]}));
  await assert.rejects(h.updateSettings({ops:[{op:'set',path:['codexCommand'],value:'/tmp/evil'}]}),'nor the Harness executables');
  await assert.rejects(h.updateSettings({ops:[{op:'set',path:['claudeConfigDir'],value:'/tmp/evil'}]}),'nor the Claude config directory');
  await assert.rejects(h.updateSettings({ops:[{op:'set',path:['codexConfigDir'],value:'/tmp/evil'}]}),'nor the Codex config directory');
  await assert.rejects(h.updateSettings({ops:[{op:'set',path:['sharedSkillsDir'],value:'/tmp/evil'}]}),'nor the shared skills directory');
  await assert.rejects(h.updateSettings({ops:[{op:'set',path:['acpStderr','deep'],value:true}]}));
  await assert.rejects(h.updateSettings({ops:[{op:'set',path:['customHarnesses'],value:[]}]}),'custom Harness launch fields stay YAML-only');
  await assert.rejects(h.updateSettings({ops:[{op:'set',path:['sharedHostTools'],value:['read']}]}),/不能修改设置项 sharedHostTools/,'Host tool allowlist stays YAML-only');
  assert.equal(mutations.length,2,'rejected keys never reach the settings service');
  present=false;
  assert.equal(await h.readSettings({}),null,'a namespace the Host does not serve reads as null');
  assert.equal(await h.updateSettings({ops,revision:4}),null);
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('oneApiQuota 自定义 Harness 的额度是网关人民币余额：无会话运行时为空，不回落到订阅窗口，余额读取沿用回合结束刷新',async()=>{
 const root=await mkdtemp(join(tmpdir(),'dsh-harness-service-oneapi-'));
 const ctx=new Context();
 const agent={id:'bound',ctx,status:'idle',inbox:{nextTurn:[],nextStep:[]},session:{header:{cwd:root},snapshotEvents:()=>[],requestHeader:()=>undefined}};
 class NativeCommands extends Service {
  constructor(ctx){super(ctx,'sessionController');}
  async resolveAgent(id){return {agent:{bound:agent}[id]};}
  async prompt(){return {accepted:true};} async fork(){return {};} async selectModel(){return {};} updateQueue(){return {};}
 }
 // 探测把账户快照和余额视图都交给缓存：快照按窗口展开，余额视图原样返回。
 let balance=1470.5,hasSession=true;
 const gateway={
  isInstalled:()=>true,
  async inspect(){return {status:'ready',capabilities:{},catalog:{models:[{ref:{id:'m1'},label:'One'}],thinkingOptions:[],defaultModel:{id:'m1'},configOptions:[]}};},
  async inspectAccount(){return hasSession?{kind:'balance',source:'ducc',currency:'CNY',total:String(balance),granted:'0',toppedUp:String(balance)}:null;},
  async close(){},
 };
 const plan={ isInstalled:()=>true, async inspect(){return gateway.inspect();}, async inspectAccount(){return {plan:'max',credits:{usedPercent:12,periodType:'five_hour'}};}, async close(){} };
 try{
  await ctx.plugin(Typert);await ctx.plugin(NativeCommands);
  ctx.provide('agents',{get:()=>agent});ctx.provide('sessions',{});ctx.provide('userQuestions',{});
  ctx.provide('sessionProjections',{stateOf:()=>undefined});
  ctx.provide('attachments',{});ctx.provide('fileUploads',{});
  await ctx.plugin({inject,apply(scope){new HarnessService(scope,root,{ducc:gateway,codex:plan});}});
  const h=ctx.harness;
  await h.select({sessionId:'bound',harness:'codex'});
  assert.equal((await h.quota({sessionId:'bound'})).windows[0].usedPercent,12);
  await h.select({sessionId:'bound',harness:'ducc'});
  assert.deepEqual(await h.quota({sessionId:'bound'}),{kind:'balance',source:'ducc',currency:'CNY',total:'1470.5',granted:'0',toppedUp:'1470.5'});
  // 回合结束后台重新读取：进行中先返回旧值，随后是新余额。
  balance=1469;
  ctx.emit('session/event',{id:'bound'},{type:'turn/end',data:{reason:{kind:'completed'}}});
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal((await h.quota({sessionId:'bound'})).total,'1469');
  // 网关凭据读不到（没有 ducc 会话在运行）：按现有缓存语义记为无数据，额度入口隐藏；不回落到订阅窗口，也不显示零。
  hasSession=false;
  ctx.emit('session/event',{id:'bound'},{type:'turn/end',data:{reason:{kind:'completed'}}});
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(await h.quota({sessionId:'bound'}),null);
  // 之后再次读到凭据：下一次回合结束刷新到新余额。
  hasSession=true; balance=1400;
  ctx.emit('session/event',{id:'bound'},{type:'turn/end',data:{reason:{kind:'completed'}}});
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal((await h.quota({sessionId:'bound'})).total,'1400');
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('OneAPI 网关型 Harness（ducc / ducx）切换模型时关闭运行中的进程，由下一轮按新模型恢复，而不是在会话内切换',async()=>{
 // 为什么：ducc 启动时按模型固化启动策略（1M 上下文、压缩窗口、白名单），其 PreModelSwitch hook 拒绝白名单外的模型；
 // 以目标模型重新启动进程是唯一能切到该模型的方式，与 DSH 外部模型的切换路径一致。
 const root=await mkdtemp(join(tmpdir(),'dsh-harness-service-gateway-model-'));
 const ctx=new Context();
 const agents=Object.fromEntries(['gw','plain'].map(id=>[id,{id,status:'idle',inbox:{nextTurn:[],nextStep:[]},session:{header:{cwd:root},snapshotEvents:()=>[]},requestHeader:()=>undefined}]));
 class NativeCommands extends Service {
  constructor(ctx){super(ctx,'sessionController');}
  async resolveAgent(id){return {agent:agents[id]};}
  async prompt(){return {accepted:true};} async fork(){return {};} async selectModel(){return {};} updateQueue(){return {};}
 }
 // 两个适配器行为相同；区别只在 HarnessService 收到的元数据：网关型带 oneApiQuota。
 const catalog={status:'ready',capabilities:{},catalog:{models:[{ref:{id:'m1'},label:'A'},{ref:{id:'m2'},label:'B'}],thinkingOptions:[]},permissionModes:{modes:[],defaultModeId:null}};
 const adapter={isInstalled:()=>true,async inspect(){return catalog;},async close(){}};
 const meta=label=>({label,kind:'claude-code',dshModels:false});
 // 假的运行中进程：记录是否被关闭、是否被要求在会话内切模型。
 const liveOf=()=>{const state={closed:0,executed:[]};return [state,{session:{hasBackgroundTasks:()=>false,async execute(command){state.executed.push(command.type);return {ok:true,value:{accepted:true}};},async close(){state.closed++;}}}];};
 const [gwState,gwLive]=liveOf(),[plainState,plainLive]=liveOf();
 try{
  await ctx.plugin(Typert);await ctx.plugin(NativeCommands);
  ctx.provide('agents',{get:id=>agents[id]});ctx.provide('sessions',{});ctx.provide('userQuestions',{});
  ctx.provide('sessionProjections',{stateOf:()=>undefined});
  ctx.provide('attachments',{});ctx.provide('fileUploads',{});
  await ctx.plugin({inject,apply(scope){new HarnessService(scope,root,{ducc:adapter,codex:adapter},undefined,{
   ducc:{...meta('Ducc'),oneApiQuota:{credentials:async()=>null}},codex:{label:'Codex',kind:'codex'},
  });}});
  const h=ctx.harness;
  await h.select({sessionId:'gw',harness:'ducc'});
  await h.select({sessionId:'plain',harness:'codex'});
  h.runner.live.set('gw',gwLive);h.runner.live.set('plain',plainLive);
  // 网关型：关闭进程，不调会话内切换；绑定仍记录新模型，下一轮按它恢复。
  const state=await h.selectModel({sessionId:'gw',model:'m2'});
  assert.equal(state.model,'m2');
  assert.equal(gwState.closed,1,'网关型 Harness 的进程应被关闭');
  assert.equal(h.runner.live.has('gw'),false,'关闭后不再保留运行中会话');
  assert.deepEqual(gwState.executed,[],'网关型 Harness 不应在会话内切换模型');
  assert.equal((await h.bindings.read('gw')).model.id,'m2');
  // 普通 Harness：保持会话内切换，进程不重启。
  await h.selectModel({sessionId:'plain',model:'m2'});
  assert.equal(plainState.closed,0,'普通 Harness 切换模型不应重启进程');
  assert.deepEqual(plainState.executed,['model.select'],'普通 Harness 仍在会话内切换模型');
  assert.equal(h.runner.live.has('plain'),true);
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});

test('hasActiveWork reports live external background tasks and running internal subagents without wake-grace false positives', async () => {
 const root = await mkdtemp(join(tmpdir(),'dsh-active-work-')), ctx = new Context();
 class Controller extends Service {
  constructor(ctx){super(ctx,'sessionController');}
  async resolveAgent(){return {};} async prompt(){return {accepted:true};} async fork(){return {};} async selectModel(){return {};} updateQueue(){return {};}
 }
 try{
  await ctx.plugin(Typert);await ctx.plugin(Controller);
  ctx.provide('agents',{get:()=>undefined});ctx.provide('sessions',{});ctx.provide('userQuestions',{});
  ctx.provide('sessionProjections',{stateOf:()=>undefined});
  ctx.provide('attachments',{});ctx.provide('fileUploads',{});
  await ctx.plugin({inject,apply(scope){new HarnessService(scope,root,{});}});
  const h = ctx.harness;
  assert.equal(h.hasActiveWork('missing'), false);
  let runningBg = false, graceBg = false, subagents = [];
  h.runner.live.set('s1', { session: { hasBackgroundTasks: () => runningBg || graceBg, hasRunningBackgroundTasks: () => runningBg, subagents: () => subagents } });
  assert.equal(h.hasActiveWork('s1'), false);
  graceBg = true;
  assert.equal(h.hasActiveWork('s1'), false, 'post-finish wake grace alone must not block completion notifications');
  runningBg = true;
  assert.equal(h.hasActiveWork('s1'), true, 'running background task marks active work');
  runningBg = false; graceBg = false;
  subagents = [{ id: 'sub-1', status: 'completed' }, { id: 'sub-2', status: 'running' }];
  assert.equal(h.hasActiveWork('s1'), true, 'running internal subagent marks active work');
  subagents = [{ id: 'sub-1', status: 'completed' }, { id: 'sub-2', status: 'failed' }];
  assert.equal(h.hasActiveWork('s1'), false, 'settled subagents do not count as active work');
  // Fallback when a session implementation exposes only hasBackgroundTasks.
  h.runner.live.set('s2', { session: { hasBackgroundTasks: () => true } });
  assert.equal(h.hasActiveWork('s2'), true);
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});
