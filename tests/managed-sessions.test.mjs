import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { opencodeProfile, piProfile } from '../dist/acp-profiles.js';
import mcpBridge from '../dist/pi-mcp-bridge.mjs';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import Typert from '@deepseek-ai/dsh-typert-registry';
import { HarnessService, inject } from '../dist/dsh.js';

test('工单绑定不修改个人默认值，主会话固定原生，停止接入后拒绝继续', async () => {
  const root = await mkdtemp(join(tmpdir(), 'managed-harness-')), ctx = new Context();
  const agents = new Map();
  const agent = id => { if (!agents.has(id)) agents.set(id, { id, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
    session: { header: { cwd: root }, snapshotEvents: () => [] } }); return agents.get(id); };
  class Commands extends Service {
    constructor(scope) { super(scope, 'sessionController'); }
    async resolveAgent(id) { return { agent: agent(id) }; }
    async prompt() {} async fork() {} async selectModel() {} updateQueue() {}
  }
  const configOptions = [{ id: 'fast-mode', label: 'Fast', currentValue: false }];
  const adapter = { async close() {}, async inspect() { return { status: 'ready', catalog: {
    models: [{ ref: { id: 'deep' }, label: 'Deep', supportedThinkingOptionIds: ['low', 'high'] },
      { ref: { id: 'small' }, label: 'Small', supportedThinkingOptionIds: ['low'] }],
    thinkingOptions: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }], defaultModel: { id: 'deep' },
    configOptions,
  } }; } };
  try {
    await ctx.plugin(Typert); await ctx.plugin(Commands);
    for (const [name, value] of Object.entries({ agents: { get: agent }, sessions: {}, userQuestions: {}, attachments: {}, fileUploads: {} })) ctx.provide(name, value);
    await ctx.plugin({ inject, apply(scope) { new HarnessService(scope, root, { codex: adapter, 'claude-code': adapter, antigravity: adapter, pi: adapter, opencode: adapter }); } });
    const h = ctx.harness;
    // Pi and OpenCode now receive managed MCP tools and full-access permission enforcement.
    assert.deepEqual((await h.managedHarnesses({})).map(item => item.id), ['dsh', 'codex', 'claude-code', 'antigravity', 'pi', 'opencode']);
    await h.manageSession('pi-worker', { owner: 'superagent', harness: 'pi', context: async () => ({ instructions: 'run', mcpServers: [] }) });
    assert.deepEqual([(await h.bindings.read('pi-worker')).permission, (await h.bindings.read('pi-worker')).managedBy], ['default', 'superagent']);
    await h.manageSession('opencode-worker', { owner: 'superagent', harness: 'opencode', context: async () => ({ instructions: 'run', mcpServers: [] }) });
    assert.deepEqual([(await h.bindings.read('opencode-worker')).permission, (await h.bindings.read('opencode-worker')).managedBy], ['default', 'superagent']);
    await h.bindings.writeDefaults({ harness: 'claude-code' });
    assert.equal((await h.state({ sessionId: 'main' })).harness, 'claude-code');
    await h.manageSession('main', { owner: 'superagent', harness: 'dsh' });
    assert.equal((await h.state({ sessionId: 'main' })).harness, 'dsh');
    assert.equal((await h.state({ sessionId: 'main' })).locked, true);
    await assert.rejects(h.select({ sessionId: 'main', harness: 'codex' }), /受控/);
    const context = async () => ({ instructions: '工单说明', mcpServers: [] });
    await h.manageSession('worker', { owner: 'superagent', harness: 'codex', context });
    assert.equal((await h.bindings.read('worker')).managedBy, 'superagent');
    assert.equal((await h.bindings.readDefaults()).harness, 'claude-code');
    await assert.rejects(h.select({ sessionId: 'worker', harness: 'claude-code' }), /受控/);
    await assert.rejects(h.manageSession('worker', { owner: 'other', harness: 'codex', context }), /受控/);
    assert.equal(h.managedSessionOptionsVersion, 1);
    const defaults = await h.bindings.readDefaults();
    await h.manageSession('picked', { owner: 'superagent', harness: 'codex', context,
      selection: { model: 'deep', thinking: 'high', fast: true } });
    const picked = await h.bindings.read('picked');
    assert.deepEqual(picked.model, { id: 'deep' });
    assert.equal(picked.thinking, 'high');
    assert.deepEqual(picked.configs, { 'fast-mode': true });
    await h.manageSession('picked', { owner: 'superagent', harness: 'codex', context,
      selection: { model: 'small', thinking: 'low', fast: false } });
    assert.deepEqual(await h.bindings.read('picked'), picked);
    assert.deepEqual(await h.bindings.readDefaults(), defaults);
    for (const selection of [{ model: 'missing' }, { model: 'small', thinking: 'high' }, { fast: 'true' }, { unknown: true }]) {
      await assert.rejects(h.manageSession('invalid', { owner: 'superagent', harness: 'codex', context, selection }));
      assert.equal(await h.bindings.read('invalid'), undefined);
    }
    await h.validateManagedSessionSelection('main', 'codex', { model: 'small', thinking: 'low', fast: false });
    await assert.rejects(h.validateManagedSessionSelection('main', 'codex', { model: 'small', thinking: 'high' }));
    configOptions.splice(0, 1, { id: 'fast', label: 'Fast', currentValue: 'off', choices: [{ value: 'on', label: 'On' }, { value: 'off', label: 'Off' }] });
    for (const fast of [true, false]) {
      await h.manageSession(`claude-${fast}`, { owner: 'superagent', harness: 'claude-code', context, selection: { fast } });
      assert.deepEqual((await h.bindings.read(`claude-${fast}`)).configs, { fast: fast ? 'on' : 'off' });
    }
    // Antigravity runs managed with full access, which the plugin's operator chose by picking it, never left unauthorized.
    await h.manageSession('agy', { owner: 'superagent', harness: 'antigravity', context });
    assert.deepEqual([(await h.bindings.read('agy')).permission, (await h.bindings.read('agy')).managedBy], ['bypassPermissions', 'superagent']);
    configOptions.length = 0;
    await assert.rejects(h.manageSession('no-fast', { owner: 'superagent', harness: 'codex', context, selection: { fast: true } }), /不支持快速模式/);
    assert.equal(await h.bindings.read('no-fast'), undefined);
    await h.manageSession('no-fast-default', { owner: 'superagent', harness: 'codex', context });
    assert.equal((await h.bindings.read('no-fast-default')).configs, undefined);
    assert.deepEqual(await h.bindings.readDefaults(), defaults);
    await h.releaseManagedSession('worker', 'superagent');
    assert.equal(h.runner.managed.has('worker'), false);
    await assert.rejects(h.runner.run({ agent: agent('worker'), signal: new AbortController().signal }, await h.bindings.read('worker')), /未恢复/);
  } finally { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }); }
});

test('Pi MCP 桥接扩展发现并转发受控 HTTP MCP 工具，且加载后清除凭据环境变量', async () => {
  const token = 'Bearer test-secret-token';
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== token) { res.writeHead(403); res.end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.id === undefined) { res.writeHead(202); res.end(); return; }
    const reply = result => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result })); };
    if (body.method === 'initialize') reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} } });
    else if (body.method === 'tools/list') reply({
      tools: [
        { name: 'report_ticket', description: '汇报工单进度', inputSchema: { type: 'object', properties: { status: { type: 'string' } }, required: ['status'] } },
        { name: 'fail_tool', description: '触发工具错误', inputSchema: { type: 'object', properties: {} } },
      ],
    });
    else if (body.method === 'tools/call') {
      calls.push(body.params);
      if (body.params.name === 'fail_tool') reply({ isError: true, content: [{ type: 'text', text: '工单已关闭' }] });
      else reply({ content: [{ type: 'text', text: JSON.stringify({ ok: true, status: body.params.arguments?.status }) }] });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const registered = [];
  try {
    process.env.DSH_MCP_SERVERS = JSON.stringify([{
      type: 'http', name: 'dsh-superagent', url: `http://127.0.0.1:${port}/mcp/s1`,
      headers: [{ name: 'Authorization', value: token }],
    }]);
    await mcpBridge({ registerTool: tool => registered.push(tool) });
    assert.equal(process.env.DSH_MCP_SERVERS, undefined, '扩展加载后必须立即删除含 Bearer token 的环境变量');
    assert.deepEqual(registered.map(t => t.name), ['report_ticket', 'fail_tool']);
    const result = await registered[0].execute('call-1', { status: 'done' }, new AbortController().signal);
    assert.deepEqual(calls[0], { name: 'report_ticket', arguments: { status: 'done' } });
    assert.equal(JSON.parse(result.content[0].text).status, 'done');
    await assert.rejects(registered[1].execute('call-2', {}, new AbortController().signal), /工单已关闭/);
  } finally {
    delete process.env.DSH_MCP_SERVERS;
    await new Promise(resolve => server.close(resolve));
  }
});

test('OpenCode 与 Pi 受控会话 spawn 注入 MCP 配置、受控权限与回环 NO_PROXY', async () => {
  const mcp = [{ type: 'http', name: 'dsh-superagent', url: 'http://127.0.0.1:4321/mcp/w1', headers: [{ name: 'Authorization', value: 'Bearer xyz' }] }];
  const oc = opencodeProfile(undefined, {}).spawn(
    { HOME: tmpdir(), DSH_PERMISSION_GATE: 'allow-all', DSH_MCP_SERVERS: JSON.stringify(mcp), HTTP_PROXY: 'http://127.0.0.1:7890' },
    'managed instructions',
  );
  try {
    assert.equal(oc.env.DSH_PERMISSION_GATE, undefined);
    assert.equal(oc.env.DSH_MCP_SERVERS, undefined);
    assert.equal(oc.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
    assert.match(oc.env.NO_PROXY ?? '', /127\.0\.0\.1/);
    const cfg = JSON.parse(await readFile(join(oc.env.OPENCODE_CONFIG_DIR, 'opencode.jsonc'), 'utf8'));
    assert.deepEqual(cfg.permission, { '*': 'allow' });
    assert.deepEqual(cfg.mcp['dsh-superagent'], {
      type: 'remote',
      url: 'http://127.0.0.1:4321/mcp/w1',
      enabled: true,
      headers: { Authorization: 'Bearer xyz' },
    });
  } finally {
    oc.cleanup?.();
  }

  const pi = piProfile(undefined, {}).spawn(
    { HOME: tmpdir(), DSH_MCP_SERVERS: JSON.stringify(mcp), HTTP_PROXY: 'http://127.0.0.1:7890' },
    'managed instructions',
  );
  const piArgs = JSON.parse(pi.env.DSH_PI_EXTRA_ARGS);
  assert.ok(piArgs.some(arg => typeof arg === 'string' && arg.endsWith('pi-mcp-bridge.mjs')));
  assert.match(pi.env.NO_PROXY ?? '', /127\.0\.0\.1/);
});
