import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import Typert from '@deepseek-ai/dsh-typert-registry';
import Agents from '@deepseek-ai/dsh-agent';
import Llm, { createUserMessage } from '@deepseek-ai/dsh-llm';
import Sessions from '@deepseek-ai/dsh-session';
import Projections from '@deepseek-ai/dsh-session-projection';
import Prompt from '@deepseek-ai/dsh-system-prompt';
import Tools from './tools.mjs';
import Loop from '@deepseek-ai/dsh-agent-loop';
import SessionQueryEngine from '@deepseek-ai/dsh-session-query';
import * as SubagentService from '@deepseek-ai/dsh-subagent';
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process';
import * as TeamService from '@deepseek-ai/dsh-agent-team';
import * as TeamTools from '@deepseek-ai/dsh-tool-agent-team';
import * as SubagentControl from '@deepseek-ai/dsh-tool-subagent-control';
import LocalAttachments from '@deepseek-ai/dsh-attachment-local';
import Persistence from './session-persistence.mjs';
import { HarnessOutputChannel } from '../dist/contracts.js';
import { HarnessService, inject } from '../dist/dsh.js';

const exec = promisify(execFile);
const plugin = module => module.default ?? { name: module.name, apply: module.apply, inject: module.inject, Config: module.Config };
const textOf = input => input.filter(part => part.type === 'text').map(part => part.text).join('');

class WorkingDirectory extends Service {
  constructor(ctx) { super(ctx, 'workingDirectory'); }
  get(session) { return session?.header.cwd ?? process.cwd(); }
  async ensure(agent) { return this.get(agent.session); }
  async set(agent) { return this.get(agent.session); }
}
class SessionQuery extends SessionQueryEngine {
  searchSessions() { return Promise.reject(new Error('unused')); }
  searchEvents() { return Promise.reject(new Error('unused')); }
}

test('an external Harness Lead runs a Team of external and native teammates through the session CLI', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-team-'));
  const ctx = new Context();
  const opens = [], turns = [], steers = [], presetSets = [];
  const cli = async (env, value) => {
    const { stdout } = await exec(process.execPath, [resolve('dist/delegate-cli.mjs'), 'team', JSON.stringify(value)], { env: { ...process.env, ...env } });
    const result = JSON.parse(stdout);
    return typeof result === 'string' ? JSON.parse(result) : result;
  };
  const failure = (env, value) => cli(env, value).then(() => assert.fail('expected rejection'), error => JSON.parse(error.stdout).error);
  // What each external member does in its turn, keyed by the text that opens it.
  const scripts = [];
  const adapter = (harness, modes) => ({
    async inspect() { return { status: 'ready', catalog: { models: [], thinkingOptions: [] },
      permissionModes: { modes: modes.map(id => ({ id, label: id })), defaultModeId: modes[0] } }; },
    async open(input) {
      const open = { harness, input, env: input.environment };
      opens.push(open);
      const channel = new HarnessOutputChannel();
      return { ok: true, value: { initialState: { effectivePermissionModeId: input.permissionModeId }, outputs: channel.outputs, async close() { channel.end(); },
        // A message that arrives while a turn runs is steered into it, as Codex does.
        async steer(input) { steers.push({ open, text: textOf(input) }); return { ok: true, value: {} }; },
        async execute(command) {
          if (command.type !== 'turn.start') return { ok: true, value: {} };
          const text = textOf(command.input);
          turns.push({ open, text });
          void (async () => {
            const script = scripts.find(entry => text.includes(entry.when));
            const reply = script ? await script.run(open.env, text) : 'ok';
            channel.emit({ kind: 'event', event: { type: 'item.completed', turnId: command.turnId, snapshot: { item: { type: 'agentMessage', itemId: `a-${turns.length}`, text: reply }, outcome: { status: 'succeeded' } } } });
            channel.emit({ kind: 'event', event: { type: 'turn.completed', turnId: command.turnId, outcome: { status: 'succeeded' } } });
          })();
          return { ok: true, value: { turnId: command.turnId } };
        } } };
    }, async close() {}, async listSkills() { return []; },
  });
  class Commands extends Service {
    constructor(ctx) { super(ctx, 'sessionController'); }
    // Like the host's session controller: subagent children belong to subagent routing.
    async resolveAgent(id) {
      const agent = ctx.agents.get(id);
      if (agent?.session.header.origin === 'subagent') return { error: new Error(`session "${id}" is owned by subagent routing`) };
      return agent ? { agent } : { error: new Error('missing session') };
    }
    async rename(request) { return { title: request.title, seq: 1 }; }
    async prompt() {} async fork() {} async selectModel() {} updateQueue() {}
  }
  const waitFor = async (check, what) => {
    for (let i = 0; i < 200; i++) { const value = check(); if (value) return value; await new Promise(r => setTimeout(r, 25)); }
    assert.fail(`timed out waiting for ${what}: ${JSON.stringify(turns.map(turn => [turn.open.harness, turn.text.slice(0, 60)]))} steers=${JSON.stringify(steers.map(s => s.text.slice(0, 60)))}`);
  };
  try {
    for (const host of [Llm, Sessions, Projections, Prompt, Tools]) await ctx.plugin(host);
    // Newer hosts pick their tool registry in the composition; older ones have none to pick.
    const registry = await import('@deepseek-ai/dsh-tool-registry-native').catch(() => undefined);
    if (registry) await ctx.plugin(plugin(registry));
    await ctx.plugin(Agents);
    await ctx.plugin(WorkingDirectory);
    await ctx.plugin(LocalAttachments, { dshHome: root });
    await ctx.plugin(Typert);
    await ctx.plugin(Persistence, { root: join(root, 'sessions'), compression: 'none' });
    await ctx.plugin(SessionQuery);
    await ctx.plugin(Commands);
    ctx.provide('userQuestions', {}); ctx.provide('fileUploads', {}); ctx.provide('workspaceRegistry', { list: () => [] });
    ctx.provide('permissionPresets', { names: ['read-only', 'workspace-write'], current: () => 'read-only', resolve: name => ({ sandbox: name }), set: (session, name) => presetSets.push([session.id, name]) });
    await ctx.plugin({ inject, apply(scope) { new HarnessService(scope, join(root, 'bindings'), { codex: adapter('codex', ['read-only', 'agent', 'agent-full-access']),
      'claude-code': adapter('claude-code', ['default', 'plan', 'auto', 'bypassPermissions']) }); } });
    // Native members never reach a model in this test.
    const nativeInputs = [];
    ctx.on('agent/pre-step', async (payload, next) => {
      if (await ctx.harness.bindings.read(payload.agent.id)) return next();
      nativeInputs.push({ id: payload.agent.id, text: JSON.stringify(payload.messages) });
      return { kind: 'enter', messages: [] };
    });
    await ctx.plugin(Loop, { agents: [] });
    await ctx.plugin(plugin(SubagentService));
    await ctx.plugin(plugin(SubagentSpawn), { providerName: 'spawn' });
    await ctx.plugin(plugin(TeamService));
    await ctx.plugin(plugin(TeamTools));
    await ctx.plugin(plugin(SubagentControl), { interrupt: false });
    const { agent: lead } = await ctx.agents.create({ agentOptions: { provider: 'fixture', model: 'fixture' }, sessionId: 'lead', meta: { cwd: root } });
    const h = ctx.harness;
    await h.bindings.write({ version: 1, sessionId: 'lead', harness: 'codex', cwd: root, locked: true, permission: 'agent' });
    const leadEnv = await h.delegation.environment('lead');

    // Team mode off: no Team action, and nothing is created.
    assert.match(await failure(leadEnv, { tool: 'harness_teammate', arguments: { harness: 'codex', task: 'x' } }), /未开启/);
    assert.match(await failure(leadEnv, { tool: 'team_task_list' }), /未开启/);
    assert.match(await failure(leadEnv, { tool: 'subagent', arguments: {} }), /Invalid/);

    await ctx.agentTeams.setEnabled(lead, true);
    const task = await cli(leadEnv, { tool: 'team_task_create', arguments: { subject: 'Fix parser', description: 'Make the parser accept trailing commas', write_scopes: ['src/parser.ts'] } });
    let coderOwner;
    scripts.push({ when: 'Fix the parser', run: async env => {
      const [listed] = (await cli(env, { tool: 'team_task_list' })).tasks;
      const claimed = await cli(env, { tool: 'team_task_update', arguments: { task_id: listed.id, expected_revision: listed.revision, action: 'claim' } });
      coderOwner = claimed.owner;
      await cli(env, { tool: 'team_task_update', arguments: { task_id: claimed.id, expected_revision: claimed.revision, action: 'complete' } });
      return 'parser fixed';
    } });
    const coder = await cli(leadEnv, { tool: 'harness_teammate', arguments: { harness: 'codex', task: 'Fix the parser', name: 'coder' } });
    assert.equal(coder.harness, 'codex'); assert.equal(coder.name, 'coder');
    const binding = await h.bindings.read(coder.sessionId);
    assert.equal(binding.harness, 'codex'); assert.equal(binding.cwd, root);
    assert.equal(binding.permission, 'agent', 'the teammate keeps the Lead permission');

    // The teammate's own turn runs on Codex, sees the Team hint, and works the board under its own name.
    const coderTurn = await waitFor(() => turns.find(turn => turn.text.includes('Fix the parser')), 'the teammate turn');
    assert.match(coderTurn.text, /智能体团队协作已开启/);
    // The host refuses generic routing for subagent children; the composer still reads the teammate's own Harness.
    assert.equal((await h.state({ sessionId: coder.sessionId })).harness, 'codex');
    assert.ok(coderTurn.open.env.DSH_DELEGATE_TOKEN);
    assert.notEqual(coderTurn.open.env.DSH_DELEGATE_TOKEN, leadEnv.DSH_DELEGATE_TOKEN);
    // Its result wakes the Lead's own Codex turn.
    await waitFor(() => turns.find(turn => turn.open !== coderTurn.open && turn.text.includes('parser fixed')), 'the result delivered to the Lead');
    const done = await cli(leadEnv, { tool: 'team_task_get', arguments: { task_id: task.id } });
    assert.equal(done.status, 'completed'); assert.equal(coderOwner, 'coder');
    const members = JSON.stringify(await cli(leadEnv, { tool: 'list_agents' }));
    assert.match(members, /coder/);

    // A message wakes the teammate for another turn, attributed to the sender.
    scripts.push({ when: 'add tests', run: async () => 'tests added' });
    await cli(leadEnv, { tool: 'send_message', arguments: { agent: 'coder', message: 'please add tests' } });
    const followup = await waitFor(() => turns.find(turn => turn.text.includes('please add tests')), 'the message turn');
    assert.match(followup.text, /sent a message/);

    // Mid-turn: the Lead starts a teammate and is still working when the result arrives; it is neither cancelled nor lost.
    let leadSaw;
    scripts.push({ when: 'Review the API', run: async () => 'api reviewed' });
    scripts.push({ when: 'Coordinate the review', run: async env => {
      await cli(env, { tool: 'harness_teammate', arguments: { harness: 'codex', task: 'Review the API' } });
      for (let i = 0; i < 120 && !leadSaw; i++) { leadSaw = steers.find(steer => steer.open.env === env && steer.text.includes('api reviewed')); await new Promise(r => setTimeout(r, 25)); }
      return 'coordinated';
    } });
    await lead.whenIdle();
    lead.followup(createUserMessage({ content: [{ type: 'text', text: 'Coordinate the review' }], source: { kind: 'user' } }));
    await waitFor(() => turns.some(turn => turn.text.includes('Review the API')), 'the mid-turn teammate');
    await waitFor(() => leadSaw || turns.some(turn => turn.open.env === leadEnv && turn.text.includes('api reviewed')), 'the mid-turn result at the Lead');
    await lead.whenIdle();
    const reasons = lead.session.snapshotEvents().filter(event => event.type === 'turn/end').map(event => event.data.reason.kind);
    assert.ok(!reasons.some(kind => /cancel|abort/.test(kind)), `Lead turns ended: ${reasons}`);

    // Across Harness kinds a read-only Lead hands down read-only, never the target's automatic mode.
    const leadBinding = await h.bindings.read('lead');
    await h.bindings.write({ ...leadBinding, permission: 'read-only' });
    const planner = await cli(leadEnv, { tool: 'harness_teammate', arguments: { harness: 'claude-code', task: 'Plan the migration' } });
    assert.equal((await h.bindings.read(planner.sessionId)).permission, 'plan');
    await h.bindings.write({ ...(await h.bindings.read('lead')), permission: 'agent' });

    // A DSH teammate of an external Lead starts under the preset its permission maps to.
    const native = await cli(leadEnv, { tool: 'harness_teammate', arguments: { harness: 'dsh', task: 'Review the diff' } });
    assert.equal(await h.bindings.read(native.sessionId), undefined);
    assert.equal((await h.state({ sessionId: native.sessionId })).harness, 'dsh');
    assert.equal(await h.bindings.read(native.sessionId), undefined, 'reading a native teammate never binds it');
    assert.deepEqual(presetSets.find(([id]) => id === native.sessionId), [native.sessionId, 'workspace-write']);
    assert.match(await failure(leadEnv, { tool: 'harness_teammate', arguments: { harness: 'dsh', task: 'x', model: 'm' } }), /不能单独指定模型/);
    assert.match(await failure(leadEnv, { tool: 'harness_teammate', arguments: { harness: 'opencode', task: 'x' } }), /must be one of/);
    // A start the host refuses leaves no binding behind for a child that never existed.
    const removed = [], remove = h.bindings.remove.bind(h.bindings);
    h.bindings.remove = async id => { removed.push(id); return remove(id); };
    assert.match(await failure(leadEnv, { tool: 'harness_teammate', arguments: { harness: 'codex', task: 'x', name: 'coder' } }), /coder/);
    assert.equal(removed.length, 1); assert.equal(await h.bindings.read(removed[0]), undefined); assert.equal(ctx.agents.get(removed[0]), undefined);

    // A native Lead reaches the same teammates through its own tool, and the result lands in its session.
    const { agent: nativeLead } = await ctx.agents.create({ agentOptions: { provider: 'fixture', model: 'fixture' }, sessionId: 'native-lead', meta: { cwd: root } });
    // Hosts with step-time conditions offer the tool to a native model only while Team mode is on.
    const offered = async () => { const set = await ctx.tools.resolve({ agent: nativeLead, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: AbortSignal.timeout(5000) }); try { return set.view(nativeLead).has('harness_teammate'); } finally { set.dispose(); } };
    if (ctx.tools.resolve) assert.equal(await offered(), false);
    await ctx.agentTeams.setEnabled(nativeLead, true);
    if (ctx.tools.resolve) assert.equal(await offered(), true);
    assert.ok(ctx.tools.get('harness_teammate', nativeLead));
    scripts.push({ when: 'Write the docs', run: async () => 'docs written' });
    const writer = JSON.parse(await ctx.tools.get('harness_teammate', nativeLead).execute({ harness: 'codex', task: 'Write the docs' }, { agent: nativeLead, signal: AbortSignal.timeout(5000) }));
    assert.equal((await h.bindings.read(writer.sessionId)).harness, 'codex');
    await waitFor(() => turns.some(turn => turn.text.includes('Write the docs')), 'the writer turn');
    await waitFor(() => nativeInputs.some(input => input.id === 'native-lead' && input.text.includes('docs written')), 'the result in the native Lead');

    await ctx.agentTeams.setEnabled(lead, false);
    assert.match(await failure(leadEnv, { tool: 'team_task_list' }), /未开启/);
    assert.match(await failure(leadEnv, { tool: 'harness_teammate', arguments: { harness: 'codex', task: 'x' } }), /未开启/);
  } finally {
    await ctx.fiber?.dispose?.();
    await rm(root, { recursive: true, force: true });
  }
});
