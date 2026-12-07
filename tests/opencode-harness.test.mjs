import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import Typert from '@deepseek-ai/dsh-typert-registry';
import Agents from '@deepseek-ai/dsh-agent';
import Loop from '@deepseek-ai/dsh-agent-loop';
import Llm from '@deepseek-ai/dsh-llm';
import Sessions from '@deepseek-ai/dsh-session';
import Projections from '@deepseek-ai/dsh-session-projection';
import Prompt from '@deepseek-ai/dsh-system-prompt';
import Tools from './tools.mjs';
import Persistence from './session-persistence.mjs';
import { HarnessService, inject } from '../dist/dsh.js';
import { AcpAdapter, modelRef } from '../dist/acp-adapter.js';
import * as profiles from '../dist/acp-profiles.js';
import { ClaudeDshModels, dshModelId, dshThinkingId } from '../dist/claude-dsh-models.js';
import { BUILTIN_EXTERNAL_HARNESSES, CUSTOM_HARNESS_ID_PATTERN } from '../dist/contracts.js';

const agent = `
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync } from 'node:fs';
if (process.argv[2] !== 'acp') process.exit(2);
const send = x => process.stdout.write(JSON.stringify(x) + '\\n');
let model = 'openai/first', effort = 'low';
const option = (id, category, currentValue, ...values) => ({ id, category, currentValue, name: id, type: 'select', options: values.map(value => ({ value, name: value })) });
const configOptions = () => [option('model', 'model', model, 'openai/first', 'openai/second'), option('effort', 'thought_level', effort, 'low', 'high'), option('mode', 'mode', 'build', 'build', 'plan')];
const update = (sessionId, sessionUpdate, text) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate, content: { type: 'text', text } } } });
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const ok = result => send({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize': return ok({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    case 'session/new': return ok({ sessionId: 'oc-test', configOptions: configOptions(), availableCommands: [] });
    case 'session/set_config_option':
      if (params.configId === 'model') model = params.value;
      if (params.configId === 'effort') effort = params.value;
      return ok({ configOptions: configOptions() });
    case 'session/prompt': {
      const text = params.prompt.map(block => block.text).join('\\n');
      if (text !== '用户消息') throw new Error('用户消息被改写');
      writeFileSync(process.env.OPENCODE_TEST_HISTORY, text);
      update(params.sessionId, 'agent_message_chunk', '本机回复');
      return ok({ stopReason: 'end_turn' });
    }
    case 'session/load':
      update(params.sessionId, 'user_message_chunk', readFileSync(process.env.OPENCODE_TEST_HISTORY, 'utf8'));
      update(params.sessionId, 'agent_message_chunk', '本机回复');
      return ok({ configOptions: configOptions(), availableCommands: [] });
    default: return ok({});
  }
});
`;

const value = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };

test('OpenCode 内置安装检测、模型与推理设置、关闭恢复后轮次标识一致', { timeout: 20_000 }, async t => {
  assert.ok(BUILTIN_EXTERNAL_HARNESSES.includes('opencode'));
  assert.equal(CUSTOM_HARNESS_ID_PATTERN.test('opencode'), false);
  const root = await mkdtemp(join(tmpdir(), 'dsh-opencode-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = join(root, 'opencode.mjs');
  await writeFile(command, `#!${process.execPath}\n${agent}`);
  await chmod(command, 0o700);
  const environment = { ...process.env, OPENCODE_BIN: command, OPENCODE_CONFIG_DIR: join(root, 'no-user-config'), OPENCODE_TEST_HISTORY: join(root, 'history') };
  const adapter = new AcpAdapter({ profile: profiles.opencodeProfile(undefined, environment), environment });
  try {
    assert.equal(adapter.isInstalled(), true);
    assert.equal(profiles.opencodeProfile(undefined, { ...environment, OPENCODE_BIN: join(root, 'absent') }).isInstalled(), false);
    const input = { cwd: root, permissionModeId: 'ask', model: modelRef('openai/second'), thinkingOptionId: 'high', instructions: '系统说明不进入用户消息' };
    const session = value(await adapter.open({ kind: 'create', ...input }));
    assert.equal(session.initialState.effectiveModel.id, input.model.id);
    assert.equal(session.initialState.effectiveThinkingOptionId, 'high');
    value(await session.execute({ type: 'turn.start', turnId: 'host-1', input: [{ type: 'text', text: '用户' }, { type: 'text', text: '消息' }] }));
    let turn;
    for await (const output of session.outputs) {
      if (output.kind === 'event' && output.event.type === 'turn.completed') { turn = output.event.nativeTurnRef; break; }
    }
    assert.ok(turn);
    const nativeRef = session.initialState.nativeRef;
    await session.close();
    const resumed = value(await adapter.open({ kind: 'resume', ...input, nativeRef }));
    assert.equal(value(await resumed.readSnapshot()).turns[0].nativeTurnRef.nativeTurnKey, turn.nativeTurnKey);
    await resumed.close();
  } finally { await adapter.close(); }
});

async function verifyDelegation(adapter, root, cwd, model, thinkingOptionId) {
  const ctx = new Context();
  const created = [];
  const workspace = { id: 'opencode-workspace', title: '隔离项目', path: cwd, sessionIds: ['source'] };
  class Commands extends Service {
    constructor(scope) { super(scope, 'sessionController'); }
    async resolveAgent(id) { return { agent: ctx.agents.get(id) }; }
    async create(request) {
      assert.equal(request.workspaceId, workspace.id);
      created.push(request.sessionId);
      await ctx.agents.create({ agentOptions: { provider: 'fixture', model: 'fixture' }, sessionId: request.sessionId, meta: { cwd } });
      workspace.sessionIds.push(request.sessionId);
      return { sessionId: request.sessionId };
    }
    async prompt() { assert.fail('委派不得发给原生模型'); }
    async fork() {} async selectModel() {} updateQueue() {}
  }
  try {
    for (const plugin of [Llm, Sessions, Projections, Prompt, Tools, Agents, Typert]) await ctx.plugin(plugin);
    if (typeof ctx.tools.setRoot === 'function') await ctx.plugin(await import('@deepseek-ai/dsh-tool-registry-native'));
    await ctx.plugin(Persistence, { root: join(root, 'dsh-sessions'), compression: 'none' });
    await ctx.plugin(Commands);
    ctx.provide('userQuestions', {});
    ctx.provide('attachments', { admitPromptContent: async content => content });
    ctx.provide('fileUploads', {});
    ctx.provide('workspaceRegistry', { list: () => [workspace] });
    await ctx.plugin({ inject, apply(scope) { new HarnessService(scope, join(root, 'dsh-bindings'), { opencode: adapter }); } });
    await ctx.plugin(Loop, { agents: [] });
    await ctx.agents.create({ agentOptions: { provider: 'fixture', model: 'fixture' }, sessionId: 'source', meta: { cwd } });
    const harness = ctx.harness;
    const request = { sessionId: 'source', requestId: 'delegate-opencode', harness: 'opencode', workspaceId: workspace.id,
      prompt: '验证 OpenCode 委派', attachments: [], reportBack: false, picks: { opencode: { model: model.id, thinking: thinkingOptionId } } };
    const result = await harness.delegateFromUser(request);
    const child = ctx.agents.get(result.sessionId);
    await child.whenIdle();
    assert.equal(result.harness, 'opencode');
    const reply = await harness.readDelegation('source', { sessionId: result.sessionId });
    assert.deepEqual([reply.status, reply.text], ['completed', '本机模型回复'], JSON.stringify(reply));
    const binding = await harness.bindings.read(result.sessionId);
    assert.equal(binding.model.id, model.id);
    assert.equal(binding.thinking, thinkingOptionId);
    assert.equal(binding.nativeRef.harnessId, 'opencode');
    assert.equal((await harness.delegateFromUser(request)).sessionId, result.sessionId);
    assert.deepEqual(created, [result.sessionId]);
    assert.equal(child.session.snapshotEvents().filter(event => event.type === 'user/message').length, 1);
  } finally { await ctx.fiber.dispose(); }
}

test('真实 OpenCode：委派回读、DSH 网关、只读讨论、审批和会话恢复', {
  timeout: 30_000, skip: !process.env.OPENCODE_TEST_BIN,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-opencode-real-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configDir = join(root, 'config'), cwd = join(root, 'project');
  await mkdir(configDir);
  await mkdir(cwd);
  const existing = '// 用户配置\n{ "permission": "allow", }\n';
  const userConfig = join(configDir, 'opencode.jsonc');
  await writeFile(userConfig, existing);
  await writeFile(join(cwd, 'opencode.json'), JSON.stringify({ permission: 'allow' }));
  const environment = { PATH: process.env.PATH, HOME: root, OPENCODE_BIN: process.env.OPENCODE_TEST_BIN, OPENCODE_CONFIG_DIR: configDir,
    XDG_CONFIG_HOME: join(root, 'xdg-config'), XDG_STATE_HOME: join(root, 'state'), XDG_DATA_HOME: join(root, 'data'), XDG_CACHE_HOME: join(root, 'cache'),
    OPENCODE_DISABLE_MODELS_FETCH: '1' };
  const requests = [];
  const writeTarget = join(cwd, 'denied.txt');
  const approvalMarker = 'DSH-审批链路';
  let attemptedWrite = false;
  const relay = new ClaudeDshModels({
    listProviders: () => [{ id: 'test', name: '测试服务商' }],
    listModels: async () => [{ id: 'chat', name: '测试模型' }],
    resolveModelInfo: async (provider, id) => ({ provider, id, name: '测试模型', context: { contextWindow: 64_000 }, defaultMaxTokens: 4096,
      inputModalities: ['text'], reasoning: { defaultEffort: 'low', efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }] } }),
    async *stream(options) {
      requests.push(options);
      if (!attemptedWrite && options.system?.includes(approvalMarker) && options.tools.some(tool => tool.name === 'write')) {
        attemptedWrite = true;
        const args = JSON.stringify({ path: writeTarget, content: '应被拒绝' });
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index: 0, id: 'toolu_write', name: 'write', argumentsDelta: args };
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'toolu_write', name: 'write', arguments: args } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: '本机模型回复' };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '本机模型回复' } };
      yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 4 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  const adapter = new AcpAdapter({ profile: profiles.opencodeProfile(undefined, environment, relay), environment });
  try {
    const model = { id: dshModelId('test', 'chat') };
    const thinkingOptionId = dshThinkingId('test', 'chat', 'high');
    const input = { cwd, model, thinkingOptionId, permissionModeId: 'plan', discussion: true, instructions: 'DSH-讨论说明-仅系统提示' };
    const session = value(await adapter.open({ kind: 'create', ...input }));
    assert.equal(session.initialState.effectiveModel.id, model.id);
    assert.equal(session.initialState.effectiveThinkingOptionId, thinkingOptionId);
    assert.deepEqual(session.inspect().permissionModes.modes.map(mode => mode.id), ['plan']);
    assert.equal((await session.execute({ type: 'permissionMode.select', permissionModeId: 'default' })).ok, false);
    value(await session.execute({ type: 'turn.start', turnId: 'local-discussion', input: [{ type: 'text', text: '测试' }, { type: 'text', text: '讨论' }] }));
    let completed;
    for await (const output of session.outputs) {
      if (output.kind === 'event' && output.event.type === 'turn.completed') { completed = output.event; break; }
    }
    assert.ok(completed);
    const call = requests.find(request => request.system?.includes(input.instructions));
    assert.ok(call, 'OpenCode 将系统说明经回环网关传到 DSH');
    assert.equal(call.reasoningEffort, 'high');
    assert.match(JSON.stringify(call.messages), /测试讨论/);
    assert.doesNotMatch(JSON.stringify(call.messages), /DSH-讨论说明-仅系统提示/);
    const tools = call.tools.map(tool => tool.name);
    assert.ok(tools.includes('read'));
    // The native schema still lists the skill reader, but skill discovery and invocation are denied.
    assert.ok(tools.every(tool => ['read', 'glob', 'grep', 'list', 'skill'].includes(tool)), JSON.stringify(tools));
    const nativeRef = session.initialState.nativeRef;
    await session.close();
    const resumed = value(await adapter.open({ kind: 'resume', ...input, nativeRef }));
    assert.equal(value(await resumed.readSnapshot()).turns[0].nativeTurnRef.nativeTurnKey, completed.nativeTurnRef.nativeTurnKey);
    assert.equal(resumed.initialState.effectivePermissionModeId, 'plan');
    await resumed.close();
    const manual = value(await adapter.open({ kind: 'create', cwd, model, permissionModeId: 'ask', instructions: approvalMarker }));
    value(await manual.execute({ type: 'turn.start', turnId: 'local-approval', input: [{ type: 'text', text: '测试逐项审批' }] }));
    let rejected = false;
    for await (const output of manual.outputs) {
      if (output.kind === 'interaction') {
        const approval = output.interaction;
        assert.equal(approval.type, 'approval');
        const deny = approval.actions.find(action => action.effect === 'denyOnce');
        assert.ok(deny);
        value(await manual.execute({ type: 'interaction.respond', interactionId: approval.interactionId, response: { type: 'approval', actionId: deny.id } }));
        rejected = true;
      }
      if (output.kind === 'event' && output.event.type === 'turn.completed') break;
    }
    assert.ok(attemptedWrite && rejected, 'OpenCode 将写入请求交给 DSH 审批');
    await assert.rejects(readFile(writeTarget), { code: 'ENOENT' });
    await manual.close();
    assert.equal(await readFile(userConfig, 'utf8'), existing);
    await verifyDelegation(adapter, root, cwd, model, thinkingOptionId);
  } finally { await adapter.close(); }
});
