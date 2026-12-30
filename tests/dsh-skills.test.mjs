import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { Context, Service } from '@deepseek-ai/cordis';
import Typert from '@deepseek-ai/dsh-typert-registry';
import SkillRegistry from '@deepseek-ai/dsh-skill';
import * as filesystem from '@deepseek-ai/dsh-skill-filesystem';
import { HarnessService, inject } from '../dist/dsh.js';
import { defaultSettings } from '../dist/settings.js';

test('共享技能目录随设置切换并卸载，保留宿主来源与调用策略', async t => {
  const root = await mkdtemp(join(tmpdir(), 'harness-skills-'));
  const ctx = new Context();
  t.after(async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }); });
  async function skill(dir, name, flags = '') {
    await mkdir(join(dir, name), { recursive: true });
    await writeFile(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: 测试技能\n${flags}---\n正文 ${name}`);
  }
  const preset = join(root, 'preset'), first = join(root, '自定义 skills'), second = join(root, 'next');
  await skill(preset, 'preset-skill');
  await skill(first, 'first-skill');
  await skill(second, 'second-skill', 'disable-model-invocation: true\n');
  await ctx.plugin(SkillRegistry);
  await ctx.plugin(filesystem, { includeDefaultRoots: false, customSkillDirs: [preset], watch: false });
  await ctx.plugin(Typert);
  class Controller extends Service {
    constructor(scope) { super(scope, 'sessionController'); }
    async prompt() {} async fork() {} async selectModel() {} updateQueue() {}
  }
  await ctx.plugin(Controller);
  for (const name of ['agents', 'sessions', 'attachments', 'fileUploads', 'userQuestions']) ctx.provide(name, {});
  let sharedSkillsDir = first;
  const fiber = await ctx.plugin({ inject, apply(scope) {
    new HarnessService(scope, root, {}, () => ({ ...defaultSettings(), sharedSkillsDir }));
  } });
  const names = async () => (await ctx.skills.list()).map(s => s.name).sort();
  assert.deepEqual(await names(), ['first-skill', 'preset-skill']);
  assert.equal(ctx.harness.sharedSkillsDir, first);
  assert.match((await ctx.skills.get('first-skill')).content, /正文 first-skill/);
  sharedSkillsDir = second;
  await ctx.parallel('settings/document-updated', 'harness-plugin', 2);
  assert.deepEqual(await names(), ['preset-skill', 'second-skill']);
  assert.equal((await ctx.skills.get('second-skill')).invocation.modelInvocable, false);
  assert.equal(await ctx.skills.get('first-skill'), undefined);
  sharedSkillsDir = defaultSettings().sharedSkillsDir;
  await ctx.parallel('settings/document-updated', 'harness-plugin', 3);
  assert.equal(ctx.harness.sharedSkillsDir, join(homedir(), '.agents', 'skills'));
  assert.deepEqual(await names(), ['preset-skill']);
  sharedSkillsDir = first;
  await ctx.parallel('settings/document-updated', 'harness-plugin', 4);
  await fiber.dispose();
  assert.deepEqual(await names(), ['preset-skill']);
});

test('real slash skill source follows Harness selection, invalidates pending catalogs, retries and restores DSH', async () => {
 const root=await mkdtemp(join(tmpdir(),'dsh-skills-')), ctx=new Context();
 const agents=Object.fromEntries(['one','two','remembered'].map(id=>[id,{id,status:'idle',inbox:{nextTurn:[],nextStep:[]},session:{header:{cwd:root,agentPreset:'default'},snapshotEvents:()=>[],requestHeader(){}}}]));
 class Commands extends Service {
  constructor(ctx){super(ctx,'sessionController');}
  async resolveAgent(id){if(id==='idle-child')return {error:{code:'session/agent-busy'}};if(!agents[id])return {error:new Error('not authorized')};return {agent:agents[id]};}
  async prompt(){} async fork(){} async selectModel(){} updateQueue(){}
 }
 const skill=name=>({name,description:name,modelInvocable:true});
 let dshCalls=0, codexCalls=0, fail=false, pending, shareSkills=false;
 class Catalog extends Service {
  constructor(ctx){super(ctx,'sessionSkillCatalog');}
  async list(){dshCalls++;return {skills:shareSkills?[skill('dsh-only'),skill('codex-only'),skill('plan'),{...skill('private'),modelInvocable:false}]:[skill('dsh-only')]};}
 }
 const adapter=name=>({
  async listSkills({cwd}) {assert.equal(cwd,root);if(name==='pi')return [skill('skill:dsh-only')];if(name==='codex'){codexCalls++;if(fail)throw new Error('catalog unavailable');if(pending){pending.entered.resolve();await pending.promise;}}return [skill(name+'-only')];},
  async close(){},
 });
 const disposers=[];
 try {
  await ctx.plugin(Typert);await ctx.plugin(Commands);await ctx.plugin(Catalog);
  ctx.provide('agents',{get:id=>agents[id],list:()=>Object.values(agents)});ctx.provide('sessions',{});ctx.provide('userQuestions',{});ctx.provide('attachments',{});ctx.provide('fileUploads',{});
  const original=Object.getOwnPropertyDescriptor(ctx.sessionSkillCatalog,'list');
  const fiber=await ctx.plugin({inject,apply(scope){new HarnessService(scope,root,{codex:adapter('codex'),'claude-code':adapter('claude'),pi:adapter('pi')},()=>({...defaultSettings(),shareSkills}));}});
  // Execute the shipped DSH browser source, including its real per-session cache and invalidation callbacks.
  let plugin,source;
  runInNewContext(await readFile('node_modules/@deepseek-ai/dsh-client-ui-skill/lib/client.js','utf8'),{
   AbortController,console,window:{__ModuleLoader__:{load(entry){plugin=entry.factory(name=>name.includes('primitives')?{rankByName:(items,query)=>items.filter(item=>item.name.includes(query))}:name==='react/jsx-runtime'?{jsx:()=>null,jsxs:()=>null,Fragment:Symbol('Fragment')}:{});}}},
  });
  plugin.apply({
   locale:{register(){},bind(){return key=>key;}},slots:{inject(){}},
   // 0.2.1-rc.3's skill client registers its user-text reference rule through this service.
   uiConversation:{userText:{register(){}}},
   sessions:{subagentAddress(){},binding(){return {};},async using(id,options,run){return run({binding:{session:{getSnapshot:()=>({openState:'open'})}}});},list:{getSnapshot(){return {byId:{}};}}},
   remote:{skills:{async list(request,signal){return {ok:true,value:await ctx.sessionSkillCatalog.list(request,signal)};}},$on(event,fn){disposers.push(ctx.on(event,fn));}},
   on(){},get(){return {registerSource(value){source=value;return ()=>{};}};},effect(fn){const dispose=fn();if(dispose)disposers.push(dispose);},
  });
  const candidates=async(id='one',query='')=>Array.from(await source.candidates({sessionId:id},{query,signal:new AbortController().signal}),entry=>entry.name);
  assert.deepEqual(await candidates(),['dsh-only']);
  await ctx.harness.select({sessionId:'one',harness:'codex'});
  assert.deepEqual(await candidates(),['codex-only']);
  assert.deepEqual(await candidates('one','codex'),['codex-only']);assert.equal(codexCalls,1);
  assert.equal(source.onPick({candidate:{name:'codex-only'}}).text,'/codex-only ');
  // Scope-birth warmup must honor the remembered Harness, even before its selector has mounted.
  assert.deepEqual(await candidates('remembered'),['codex-only']);
  await ctx.harness.select({sessionId:'two',harness:'dsh'});
  assert.deepEqual(await candidates('two'),['dsh-only']);
  await ctx.harness.select({sessionId:'one',harness:'claude-code'});
  assert.deepEqual(await candidates(),['claude-only']);
  assert.deepEqual(await candidates('two'),['dsh-only']);
  await ctx.harness.select({sessionId:'one',harness:'codex'});
  fail=true;await assert.rejects(candidates(),/catalog unavailable/);
  fail=false;assert.deepEqual(await candidates(),['codex-only']);
  await assert.rejects(ctx.sessionSkillCatalog.list({sessionId:'denied'},new AbortController().signal),/not authorized/);
  // A switch during a pending fetch must not repopulate the menu with the old catalog.
  await ctx.harness.select({sessionId:'one',harness:'codex'});
  pending={...Promise.withResolvers(),entered:Promise.withResolvers()};const stale=candidates();
  await pending.entered.promise;
  const switched=ctx.harness.select({sessionId:'one',harness:'claude-code'});
  pending.resolve();await switched;await stale.catch(()=>{});pending=undefined;
  assert.deepEqual(await candidates(),['claude-only']);
  await ctx.harness.select({sessionId:'one',harness:'codex'});
  assert.deepEqual(await candidates(),['codex-only']);
  shareSkills=true;
  ctx.emit('settings/document-updated','harness-plugin',1);
  assert.deepEqual(await candidates(),['codex-only','dsh-only']);
  await ctx.harness.select({sessionId:'two',harness:'pi'});
  assert.deepEqual(await candidates('two'),['skill:dsh-only','codex-only'],'Pi 保留原始调用名，隐藏同名 DSH 技能');
  const binding=await ctx.harness.bindings.read('one');
  for(const extra of [{managedBy:'worker'},{delegation:{parentSessionId:'parent',requestHash:'child'}},{permission:'read-only'},{permission:'readOnly'}]){
   await ctx.harness.bindings.write({...binding,...extra});
   const view=await ctx.sessionSkillCatalog.list({sessionId:'one'},new AbortController().signal);
   assert.deepEqual(view.skills.map(item=>item.name),['codex-only']);
  }
  await ctx.harness.bindings.write(binding);
  await ctx.harness.bindings.write({...binding,sessionId:'idle-child'});
  assert.deepEqual(await candidates('idle-child'),['codex-only']);
  shareSkills=false;
  ctx.emit('settings/document-updated','harness-plugin',2);
  assert.deepEqual(await candidates(),['codex-only']);
  await ctx.harness.select({sessionId:'one',harness:'dsh'});
  assert.deepEqual(await candidates(),['dsh-only']);assert.ok(dshCalls>=3);
  for(const dispose of disposers.splice(0).reverse())dispose();
  await fiber.dispose();
  assert.deepEqual(Object.getOwnPropertyDescriptor(ctx.sessionSkillCatalog,'list'),original);
  assert.deepEqual(await ctx.sessionSkillCatalog.list({sessionId:'one'},new AbortController().signal),{skills:[skill('dsh-only')]});
 } finally {for(const dispose of disposers.reverse())dispose();await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});}
});
