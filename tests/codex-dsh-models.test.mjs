import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Context, Service } from '@deepseek-ai/cordis';
import Typert from '@deepseek-ai/dsh-typert-registry';
import { AcpAdapter, catalogsOf } from '../dist/acp-adapter.js';
import { codexProfile } from '../dist/acp-profiles.js';
import { Bindings } from '../dist/bindings.js';
import { ClaudeDshModels, dshModelId } from '../dist/claude-dsh-models.js';
import { harnessPermissionModeIdSchema, hostTurnIdSchema, supportsModelConfig } from '../dist/contracts.js';
import { HarnessService, inject } from '../dist/dsh.js';

const model = dshModelId('my/provider', 'model/with space');
const model2 = dshModelId('my/provider', 'model/second');

function bridge(stream, extra = {}) {
  return new ClaudeDshModels({
    listProviders: () => [{ id: 'my/provider', name: '服务商' }],
    listModels: async () => [
      { id: 'model/with space', name: '外部模型' },
      { id: 'model/second', name: '第二外部模型' },
    ],
    resolveModelInfo: async (provider, id) => ({ provider, id, name: id === 'model/second' ? '第二外部模型' : '外部模型', ...extra.modelInfo }),
    stream,
  }, extra.attachments);
}

async function responsesRequest(gateway, body, headers = {}, env = undefined) {
  const targetEnv = env ?? await gateway.codexEnvironment(model);
  return fetch(`${targetEnv.DSH_CODEX_GATEWAY_URL}/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${targetEnv.DSH_CODEX_GATEWAY_TOKEN}`, ...headers },
    body: JSON.stringify({ model, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '你好' }] }], ...body }),
  });
}

function parseSse(text) {
  return text.trim().split('\n\n').filter(Boolean).map(chunk => {
    const event = /^event:\s*(.+)$/m.exec(chunk)?.[1];
    const data = /^data:\s*(.+)$/m.exec(chunk)?.[1];
    return { event, data: data ? JSON.parse(data) : null };
  });
}

function hasRealCodex() {
  if (process.platform === 'win32') return false;
  try {
    execFileSync('which', ['codex'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('Responses API 网关保留服务商身份并转换 developer 指令、合并历史、自定义与命名空间工具、图片附件及 web_search', async t => {
  let received;
  const savedImages = [];
  const gateway = bridge(async function* (options) {
    received = options;
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: '完成' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '完成' } };
    yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 5, cacheReadTokens: 4 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }, {
    attachments: {
      async saveImage(image) {
        savedImages.push(image);
        return { id: `att-${savedImages.length}`, mediaType: image.mediaType, bytes: image.data.length };
      },
    },
  });
  t.after(() => gateway.close());

  const pngBase64 = Buffer.from('fake-png').toString('base64');
  const response = await responsesRequest(gateway, {
    instructions: '顶层指令',
    stream: false,
    tools: [
      { type: 'function', name: 'exec_command', description: '执行命令', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
      { type: 'custom', name: 'apply_patch', description: '编辑补丁' },
      { type: 'namespace', name: 'multi_agent_v1', description: '子代理', tools: [{ type: 'function', name: 'spawn_agent', description: '启动子代理', parameters: { type: 'object' } }] },
      { type: 'web_search', external_web_access: false },
    ],
    input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Codex 开发者指令' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '看图并调用工具' }, { type: 'input_image', image_url: `data:image/png;base64,${pngBase64}` }] },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: '加密推理' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '我来检查' }] },
      { type: 'function_call', call_id: 'c_fn', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
      { type: 'custom_tool_call', call_id: 'c_custom', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' },
      { type: 'function_call', call_id: 'c_ns', namespace: 'multi_agent_v1', name: 'spawn_agent', arguments: '{"message":"hi"}' },
      { type: 'function_call_output', call_id: 'c_fn', output: '/repo\n' },
      { type: 'custom_tool_call_output', call_id: 'c_custom', output: [{ type: 'input_text', text: 'patched' }, { type: 'input_image', image_url: `data:image/jpeg;base64,${pngBase64}` }] },
    ],
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.status, 'completed');
  assert.equal(payload.output[0].content[0].text, '完成');
  assert.equal(payload.usage.input_tokens, 20);
  assert.equal(payload.usage.input_tokens_details.cached_tokens, 4);

  assert.equal(received.provider, 'my/provider');
  assert.equal(received.model, 'model/with space');
  assert.equal(received.system, '顶层指令');
  // developer 角色必须提升为 system，否则 dsh-llm 的 withoutDeveloperMessages 会将其过滤丢失
  assert.deepEqual(received.messages.map(entry => entry.role), ['system', 'user', 'assistant', 'tool', 'tool']);
  assert.equal(received.messages[0].content[0].text, 'Codex 开发者指令');
  assert.equal(received.messages[1].content[1].type, 'image');
  // 相邻 assistant 文本 + 三个工具调用应合并在一条 assistant 消息中
  assert.equal(received.messages[2].content.length, 4);
  assert.equal(received.messages[2].content[1].name, 'exec_command');
  assert.equal(received.messages[2].content[2].name, 'apply_patch');
  assert.equal(received.messages[2].content[2].arguments, JSON.stringify({ input: '*** Begin Patch\n*** End Patch' }));
  assert.equal(received.messages[2].content[3].name, 'multi_agent_v1__spawn_agent');
  assert.equal(received.messages[3].toolCallId, 'c_fn');
  assert.equal(received.messages[4].toolCallId, 'c_custom');
  assert.equal(savedImages.length, 2);

  // 工具列表应过滤 web_search 并正确包装 custom 和 namespace 工具
  assert.deepEqual(received.tools.map(tool => tool.name), ['exec_command', 'apply_patch', 'multi_agent_v1__spawn_agent']);
  assert.deepEqual(received.tools[1].parameters.required, ['input']);
});

test('Responses API 流式 SSE 正确编码文本、function_call、custom_tool_call、namespace 还原与 incomplete 状态', async t => {
  const gateway = bridge(async function* () {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' };
    yield { type: 'reasoning-delta', index: 0, text: '外源思考' };
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '外源思考' } };
    yield { type: 'block-start', index: 1, blockType: 'text' };
    yield { type: 'text-delta', index: 1, text: '正文' };
    yield { type: 'block-end', index: 1, block: { type: 'text', text: '正文' } };
    yield { type: 'block-end', index: 2, block: { type: 'tool-call', id: 'c1', name: 'apply_patch', arguments: JSON.stringify({ input: 'PATCH_BODY' }) } };
    yield { type: 'block-end', index: 3, block: { type: 'tool-call', id: 'c2', name: 'multi_agent_v1__spawn_agent', arguments: '{"message":"go"}' } };
    yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 7, cacheReadTokens: 2 } };
    yield { type: 'finish', reason: { kind: 'max-tokens' } };
  });
  t.after(() => gateway.close());

  const response = await responsesRequest(gateway, {
    stream: true,
    tools: [
      { type: 'custom', name: 'apply_patch', description: '补丁' },
      { type: 'namespace', name: 'multi_agent_v1', tools: [{ type: 'function', name: 'spawn_agent', parameters: { type: 'object' } }] },
    ],
  });
  assert.equal(response.status, 200);
  const raw = await response.text();
  assert.doesNotMatch(raw, /外源思考/, '不应把外源推理项伪造成 Codex 推理项');
  const events = parseSse(raw);
  assert.equal(events[0].event, 'response.created');
  assert.ok(events.some(entry => entry.event === 'response.output_text.delta' && entry.data.delta === '正文'));
  assert.ok(events.some(entry => entry.event === 'response.custom_tool_call_input.done' && entry.data.input === 'PATCH_BODY'));
  const doneNs = events.find(entry => entry.event === 'response.output_item.done' && entry.data.item?.call_id === 'c2');
  assert.equal(doneNs.data.item.type, 'function_call');
  assert.equal(doneNs.data.item.name, 'spawn_agent');
  assert.equal(doneNs.data.item.namespace, 'multi_agent_v1');
  const terminal = events.at(-1);
  assert.equal(terminal.event, 'response.incomplete');
  assert.equal(terminal.data.response.status, 'incomplete');
  assert.equal(terminal.data.response.incomplete_details.reason, 'max_output_tokens');
});

test('Responses API 推理档位路由、鉴权与输入校验及错误中止处理', async t => {
  const requests = [];
  const llm = {
    listProviders: () => [{ id: 'provider', name: '服务商' }],
    listModels: async () => [{ id: 'reasoner', name: 'reasoner' }, { id: 'failing', name: 'failing' }],
    resolveModelInfo: async (provider, id) => ({
      provider, id, name: id,
      ...(id === 'reasoner' ? { reasoning: { efforts: [{ id: 'off', name: '关闭' }, { id: 'high', name: '高' }], defaultEffort: 'high' } } : {}),
    }),
    async *stream(options) {
      requests.push(options);
      if (options.model === 'failing') {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: '部分' };
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'limit', status: 429 } } };
        return;
      }
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const gateway = new ClaudeDshModels(llm);
  t.after(() => gateway.close());
  const catalog = await gateway.catalog();
  const reasoner = catalog.models.find(entry => entry.label === 'reasoner');
  const failing = catalog.models.find(entry => entry.label === 'failing');
  const off = catalog.thinkingOptions.find(entry => entry.label === '关闭').id;
  const high = catalog.thinkingOptions.find(entry => entry.label === '高').id;

  // 默认和显式推理档位
  for (const [choice, expected] of [[undefined, 'high'], [off, 'off'], [high, 'high']]) {
    const env = await gateway.codexEnvironment(reasoner.ref.id, choice);
    const res = await responsesRequest(gateway, { model: reasoner.ref.id, stream: false }, {}, env);
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(requests.at(-1).reasoningEffort, expected);
  }
  await assert.rejects(gateway.codexEnvironment(failing.ref.id, high), /推理/);

  // 鉴权、未知模型与不支持的参数校验
  const failEnv = await gateway.codexEnvironment(failing.ref.id);
  const badAuth = await responsesRequest(gateway, { model: reasoner.ref.id }, { authorization: 'Bearer wrong' }, failEnv);
  assert.equal(badAuth.status, 401);
  assert.equal((await badAuth.json()).error.code, 'invalid_api_key');

  const missingModel = await responsesRequest(gateway, { model: dshModelId('missing', 'model') }, {}, failEnv);
  assert.equal(missingModel.status, 404);

  for (const invalidBody of [
    { model: reasoner.ref.id, previous_response_id: 'resp_prev' },
    { model: reasoner.ref.id, tool_choice: { type: 'function', name: 'x' } },
    { model: reasoner.ref.id, tools: [{ type: 'code_interpreter', name: 'ci' }] },
    { model: reasoner.ref.id, input: [{ type: 'unknown_item' }] },
    { model: reasoner.ref.id, input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/a.png' }] }] },
  ]) {
    const bad = await responsesRequest(gateway, invalidBody, {}, failEnv);
    assert.equal(bad.status, 400, JSON.stringify(invalidBody));
    assert.equal((await bad.json()).error.code, 'invalid_request_error');
  }

  // 流式报错输出 event: error + response.failed 且绝不发送 response.completed
  const failedStream = await responsesRequest(gateway, { model: failing.ref.id, stream: true }, {}, failEnv);
  const failedRaw = await failedStream.text();
  assert.match(failedRaw, /event: error/);
  assert.match(failedRaw, /event: response\.failed/);
  assert.doesNotMatch(failedRaw, /response\.completed/);
});

test('断连会中止 Codex DSH 模型请求信号', async t => {
  const stopped = Promise.withResolvers();
  const gateway = bridge(async function* ({ signal }) {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: '开始' };
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    stopped.resolve();
    yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } };
  });
  t.after(() => gateway.close());

  const res = await responsesRequest(gateway, { stream: true });
  const reader = res.body.getReader();
  await reader.read();
  await reader.cancel();
  await Promise.race([
    stopped.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('cancel was not forwarded')), 2000).unref()),
  ]);
});

test('codexProfile 注入 DSH 模型与 CODEX_CONFIG、配置 NO_PROXY 环回例外并彻底隔离内部凭据', async t => {
  const gateway = bridge(async function* () {}, { modelInfo: { context: { contextWindow: 131_072 } } });
  t.after(() => gateway.close());

  const baseEnv = { HOME: '/tmp', PATH: process.env.PATH, HTTPS_PROXY: 'http://127.0.0.1:8888', NO_PROXY: 'corp.internal' };
  const profile = codexProfile({ environment: baseEnv, dshModels: gateway });

  // 原生模型不注入 gateway env 和 authRequest
  const nativeEnv = await profile.modelEnvironment({ id: 'gpt-5' });
  assert.deepEqual(nativeEnv, {});
  assert.equal(profile.authRequest(baseEnv), undefined);
  const nativeSpawn = profile.spawn({ ...baseEnv, ...nativeEnv }, 'HOST');
  assert.equal(JSON.parse(nativeSpawn.env.CODEX_CONFIG).model, undefined);

  // DSH 模型注入 codexEnvironment、authRequest、CODEX_CONFIG 与 NO_PROXY，同时剥离 DSH_CODEX_* 凭据
  const dshEnv = await profile.modelEnvironment({ id: model });
  const runtimeEnv = { ...baseEnv, ...dshEnv };
  const auth = profile.authRequest(runtimeEnv);
  assert.equal(auth.methodId, 'gateway');
  assert.equal(auth._meta.gateway.baseUrl, dshEnv.DSH_CODEX_GATEWAY_URL);
  assert.equal(auth._meta.gateway.headers.Authorization, `Bearer ${dshEnv.DSH_CODEX_GATEWAY_TOKEN}`);

  const dshSpawn = profile.spawn(runtimeEnv, 'HOST');
  const codexConfig = JSON.parse(dshSpawn.env.CODEX_CONFIG);
  assert.equal(codexConfig.model, model);
  assert.equal(codexConfig.model_context_window, 131_072);
  assert.match(dshSpawn.env.NO_PROXY, /\b127\.0\.0\.1\b/);
  assert.match(dshSpawn.env.NO_PROXY, /\blocalhost\b/);
  assert.match(dshSpawn.env.NO_PROXY, /\bcorp\.internal\b/);
  for (const secretKey of ['DSH_CODEX_GATEWAY_URL', 'DSH_CODEX_GATEWAY_TOKEN', 'DSH_CODEX_MODEL', 'DSH_CODEX_CONTEXT_WINDOW']) {
    assert.equal(secretKey in dshSpawn.env, false, `${secretKey} 不得泄漏到子进程环境`);
  }

  // catalog 将 DSH 模型并入 Codex 目录且保留支持列表
  const extras = await profile.modelCatalog();
  const merged = catalogsOf({
    configOptions: [
      { id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: model, options: [{ value: 'gpt-5', name: 'GPT-5' }] },
      { id: 'reasoning_effort', category: 'thought_level', type: 'select', name: 'Effort', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }] },
    ],
  }, extras);
  assert.deepEqual(merged.catalog.models.map(entry => entry.ref.id), ['gpt-5', model, model2]);
  assert.equal(merged.currentModel, model);
});

test('Codex HarnessService 生命周期支持 DSH 模型切换、fast-mode 屏蔽，且已开始会话禁止跨服务商切换', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-dsh-service-'));
  const ctx = new Context();
  const agent = { id: 'source', status: 'idle', inbox: { nextTurn: [], nextStep: [] }, session: { header: { cwd: root }, snapshotEvents: () => [] } };
  class Commands extends Service {
    constructor(ctx) { super(ctx, 'sessionController'); }
    async resolveAgent() { return { agent }; }
    async prompt() {} async fork() {} async selectModel() {} updateQueue() {}
  }
  const thinkingOptions = [{ id: 'dsh~off', label: '关闭' }, { id: 'dsh~high', label: '高' }, { id: 'low', label: 'Low' }];
  const ready = {
    status: 'ready',
    capabilities: {},
    catalog: {
      models: [
        { ref: { id: 'gpt-5' }, label: 'GPT-5', supportedThinkingOptionIds: ['low'] },
        { ref: { id: model }, label: '外部模型', supportedThinkingOptionIds: ['dsh~off', 'dsh~high'], defaultThinkingOptionId: 'dsh~high' },
        { ref: { id: model2 }, label: '第二外部模型', supportedThinkingOptionIds: ['dsh~off', 'dsh~high'], defaultThinkingOptionId: 'dsh~high' },
      ],
      defaultModel: { id: 'gpt-5' },
      thinkingOptions,
      configOptions: [
        { id: 'fast-mode', label: 'Fast mode', currentValue: false },
        { id: 'collaboration_mode', label: 'Collaboration mode', currentValue: 'default', choices: [{ value: 'default', label: '默认' }, { value: 'plan', label: '计划' }] },
      ],
    },
  };
  let closed = 0, background = false;
  const adapter = { inspect: async () => ready, inspectAccount: async () => ({ credits: { usedPercent: 10, periodType: 'five_hour' } }), async close() {} };
  const session = { inspect: () => ready, hasBackgroundTasks: () => background, async close() { closed++; }, async execute() { assert.fail('跨服务商或 DSH 路由切换必须重建进程'); } };
  try {
    await ctx.plugin(Typert);
    await ctx.plugin(Commands);
    ctx.provide('agents', { get: () => agent });
    ctx.provide('sessions', {});
    ctx.provide('userQuestions', {});
    ctx.provide('attachments', {});
    ctx.provide('fileUploads', {});
    await ctx.plugin({ inject, apply(scope) { new HarnessService(scope, root, { codex: adapter, 'claude-code': adapter }); } });

    const h = ctx.harness;
    await h.select({ sessionId: 'source', harness: 'codex' });
    assert.deepEqual((await h.models({ sessionId: 'source' })).configOptions.map(option => option.id), ['fast-mode', 'collaboration_mode']);

    // 1. 未开始的空白会话可在原生与 DSH 之间自由切换
    h.runner.live.set('source', { session });
    await h.selectModel({ sessionId: 'source', model });
    assert.equal(closed, 1);
    assert.equal(h.runner.live.has('source'), false);
    assert.equal((await new Bindings(root).read('source')).model.id, model);
    assert.equal((await h.bindings.read('source')).thinking, 'dsh~high');
    assert.deepEqual((await h.models({ sessionId: 'source' })).configOptions.map(option => option.id), ['collaboration_mode']);
    await assert.rejects(h.selectConfig({ sessionId: 'source', configId: 'fast-mode', value: true }), /不支持/);
    await h.selectConfig({ sessionId: 'source', configId: 'collaboration_mode', value: 'plan' });
    assert.equal(await h.quota({ sessionId: 'source' }), null, '选中 DSH 模型时不读取 Codex 原生额度');

    // 未开始时仍可切回原生模型
    await h.selectModel({ sessionId: 'source', model: 'gpt-5' });
    assert.equal((await h.bindings.read('source')).model.id, 'gpt-5');

    // 2. 模拟已在 DSH 模型上开始（存在 nativeRef）：允许 DSH 模型间切换与调整推理强度，但拒绝切回原生模型
    await h.selectModel({ sessionId: 'source', model });
    const started = await h.bindings.read('source');
    started.nativeRef = { harnessId: 'codex', nativeSessionId: 'thread-1', formatVersion: 1 };
    await h.bindings.write(started);

    h.runner.live.set('source', { session });
    background = true;
    await assert.rejects(h.selectThinking({ sessionId: 'source', thinking: 'dsh~off' }), /后台任务/);
    background = false;
    await h.selectThinking({ sessionId: 'source', thinking: 'dsh~off' });
    assert.equal(closed, 2);
    assert.equal((await h.bindings.read('source')).thinking, 'dsh~off');

    h.runner.live.set('source', { session });
    await h.selectModel({ sessionId: 'source', model: model2 });
    assert.equal(closed, 3);
    assert.equal((await h.bindings.read('source')).model.id, model2);

    await assert.rejects(h.selectModel({ sessionId: 'source', model: 'gpt-5' }), /会话开始后不能在原生模型与 DSH 外部模型之间切换/);
    assert.equal((await h.bindings.read('source')).model.id, model2, '被拒绝的切换不得覆盖原绑定');

    // 3. 模拟已在原生模型上开始（无 DSH 前缀或未记录模型）：拒绝切到 DSH 模型
    const nativeStarted = await h.bindings.read('source');
    nativeStarted.model = { id: 'gpt-5' };
    await h.bindings.write(nativeStarted);
    await assert.rejects(h.selectModel({ sessionId: 'source', model }), /会话开始后不能在原生模型与 DSH 外部模型之间切换/);
  } finally {
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test('端到端使用真实 codex-acp 与本机 codex CLI 通过本地 Responses 网关完成工具调用与 DSH 模型切换续跑', { skip: !hasRealCodex(), timeout: 45_000 }, async t => {
  const codexHome = await mkdtemp(join(tmpdir(), 'codex-real-e2e-'));
  const workDir = join(codexHome, 'work');
  await mkdir(workDir, { recursive: true });
  const observedModels = [];
  let stage = 0;

  const gateway = new ClaudeDshModels({
    listProviders: () => [{ id: 'e2e', name: 'E2E' }],
    listModels: async () => [{ id: 'model-a', name: 'Model A' }, { id: 'model-b', name: 'Model B' }],
    resolveModelInfo: async (provider, id) => ({
      provider, id, name: id, context: { contextWindow: 131_072 },
      reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }], defaultEffort: 'high' },
    }),
    async *stream(options) {
      observedModels.push({ model: options.model, reasoning: options.reasoningEffort, roles: options.messages.map(m => m.role) });
      stage++;
      if (stage === 1) {
        // 触发真实 Codex exec_command 工具调用
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_real_1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'echo CODEX_DSH_TOOL_OK' }) } };
        yield { type: 'usage', usage: { inputTokens: 80, outputTokens: 20, cacheReadTokens: 10 } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      const replyText = stage === 2 ? 'E2E_TURN1_COMPLETE' : 'E2E_RESUMED_MODEL_B_OK';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: replyText };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: replyText } };
      yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 15, cacheReadTokens: 30 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  const env = { HOME: codexHome, CODEX_HOME: codexHome, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}` };
  const profile = codexProfile({ environment: env, dshModels: gateway });
  const adapter = new AcpAdapter({ profile, environment: env });
  t.after(async () => {
    await adapter.close();
    await gateway.close();
    await rm(codexHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. 无 OpenAI 登录下，inspect() 自动回退到 DSH 首模型完成初始化探测
  const inspection = await adapter.inspect({ cwd: workDir });
  assert.equal(inspection.status, 'ready');
  const catalog = await gateway.catalog();
  const modelA = catalog.models.find(entry => entry.label === 'Model A');
  const modelB = catalog.models.find(entry => entry.label === 'Model B');
  const lowThinking = catalog.thinkingOptions.find(entry => entry.label === '低' && modelB.supportedThinkingOptionIds.includes(entry.id));

  async function runTurn(session, text, turnId) {
    const iterator = session.outputs[Symbol.asyncIterator]();
    const settled = (async () => {
      const seen = [];
      while (true) {
        const next = await iterator.next();
        if (next.done) break;
        const output = next.value;
        seen.push(output);
        if (output.kind === 'interaction' && output.interaction.type === 'approval') {
          const allow = output.interaction.actions.find(a => a.effect === 'allowOnce') ?? output.interaction.actions[0];
          await session.execute({ type: 'interaction.respond', interactionId: output.interaction.interactionId, response: { type: 'approval', actionId: allow.id } });
        }
        if (output.kind === 'event' && output.event.type === 'turn.completed' && output.event.turnId === turnId) break;
      }
      return seen;
    })();
    const startResult = await session.execute({ type: 'turn.start', turnId, input: [{ type: 'text', text }] });
    assert.equal(startResult.ok, true);
    return settled;
  }

  // 2. 使用 Model A 启动真实 Codex 会话，触发 exec_command 工具执行与回传
  const open1 = await adapter.open({
    kind: 'create', cwd: workDir, model: modelA.ref,
    permissionModeId: harnessPermissionModeIdSchema.parse('agent-full-access'),
  });
  assert.equal(open1.ok, true);
  const s1 = open1.value;
  assert.equal(s1.initialState.effectiveModel?.id, modelA.ref.id);
  const nativeRef = s1.initialState.nativeRef;
  assert.ok(nativeRef?.nativeSessionId);
  const events1 = await runTurn(s1, 'run echo', hostTurnIdSchema.parse('e2e-turn-1'));
  const completed1 = events1.filter(e => e.kind === 'event' && e.event.type === 'item.completed').map(e => e.event.snapshot.item);
  assert.ok(completed1.some(item => item.type === 'commandExecution' && item.output?.includes('CODEX_DSH_TOOL_OK')));
  assert.ok(completed1.some(item => item.type === 'agentMessage' && item.text.includes('E2E_TURN1_COMPLETE')));
  await s1.close();

  // 3. 切换为 Model B + 低推理强度并从原生线程恢复续跑
  const open2 = await adapter.open({
    kind: 'resume', cwd: workDir, nativeRef, model: modelB.ref, thinkingOptionId: lowThinking.id,
    permissionModeId: harnessPermissionModeIdSchema.parse('agent-full-access'),
  });
  assert.equal(open2.ok, true);
  const s2 = open2.value;
  assert.equal(s2.initialState.effectiveModel?.id, modelB.ref.id);
  assert.equal(s2.initialState.effectiveThinkingOptionId, lowThinking.id);
  const events2 = await runTurn(s2, 'continue on model b', hostTurnIdSchema.parse('e2e-turn-2'));
  const completed2 = events2.filter(e => e.kind === 'event' && e.event.type === 'item.completed').map(e => e.event.snapshot.item);
  assert.ok(completed2.some(item => item.type === 'agentMessage' && item.text.includes('E2E_RESUMED_MODEL_B_OK')));
  await s2.close();

  assert.equal(observedModels[0].model, 'model-a');
  assert.equal(observedModels[0].reasoning, 'high');
  // 验证 Codex 的 developer 指令被转换成了 system，没有被丢弃
  assert.ok(observedModels[0].roles.includes('system'));
  assert.equal(observedModels.at(-1).model, 'model-b');
  assert.equal(observedModels.at(-1).reasoning, 'low');
});

test('Codex 当前模型只有六档时，6.3 Astra 仍可选持续工作', () => {
  const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const models = ['gpt-6.2-astra', 'gpt-6.3-astra'];
  const options = values => values.map(value => ({ value, name: value }));
  const { catalog, currentThinking } = catalogsOf({
    configOptions: [
      { id: 'model', category: 'model', type: 'select', currentValue: models[0], options: options(models) },
      { id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: 'medium', options: options(levels) },
    ],
    models: { availableModels: models.flatMap((model, index) =>
      (index ? [...levels, 'persistent'] : levels).map(level => ({ modelId: model + '[' + level + ']' }))) },
  });
  assert.deepEqual(catalog.models[1].supportedThinkingOptionIds, [...levels, 'persistent']);
  assert.deepEqual(catalog.models[0].supportedThinkingOptionIds, levels);
  assert.deepEqual(catalog.thinkingOptions.map(option => option.id), [...levels, 'persistent']);
  assert.equal(currentThinking, 'medium');
});

test('ACP v2 通过模型选项 AIR reasoningEfforts 补齐各模型档位、顺序、推荐值与无推理模型', () => {
  const levels62 = ['medium', 'high', 'xhigh', 'max', 'ultra'];
  const levels63 = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
  const airEfforts = (values, recommended) => ({ jetbrains: { air: { version: 1, reasoningEfforts: { values, recommended } } } });
  const { catalog, currentThinking } = catalogsOf({
    configOptions: [
      {
        id: 'model', category: 'model', type: 'select', currentValue: 'gpt-6.2-astra',
        options: [
          { value: 'gpt-6.2-astra', name: '6.2 Astra', _meta: airEfforts(levels62, 'medium') },
          { value: 'gpt-6.3-astra', name: '6.3 Astra', _meta: airEfforts(levels63, 'high') },
          { value: 'gpt-no-effort', name: 'No Effort' },
        ],
      },
      {
        id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: 'medium',
        options: levels62.map(value => ({ value, name: value.charAt(0).toUpperCase() + value.slice(1) })),
      },
    ],
  });
  assert.deepEqual(catalog.thinkingOptions.map(option => option.id), levels63);
  assert.deepEqual(catalog.models[0].supportedThinkingOptionIds, levels62);
  assert.equal(catalog.models[0].defaultThinkingOptionId, 'medium');
  assert.deepEqual(catalog.models[1].supportedThinkingOptionIds, levels63);
  assert.equal(catalog.models[1].defaultThinkingOptionId, 'high');
  assert.deepEqual(catalog.models[2].supportedThinkingOptionIds, []);
  assert.equal(catalog.models[2].defaultThinkingOptionId, undefined);
  assert.equal(currentThinking, 'medium');
});

test('当前模型不支持推理强度时，其他模型仍通过 AIR reasoningEfforts 暴露档位', () => {
  const { catalog } = catalogsOf({
    configOptions: [
      {
        id: 'model', category: 'model', type: 'select', currentValue: 'haiku',
        options: [
          { value: 'haiku', name: 'Haiku' },
          { value: 'sonnet', name: 'Sonnet', _meta: { jetbrains: { air: { version: 1, reasoningEfforts: { values: ['low', 'medium', 'high'], recommended: 'medium' } } } } },
        ],
      },
    ],
  });
  assert.deepEqual(catalog.thinkingOptions.map(option => option.id), ['low', 'medium', 'high']);
  assert.deepEqual(catalog.models[0].supportedThinkingOptionIds, []);
  assert.deepEqual(catalog.models[1].supportedThinkingOptionIds, ['low', 'medium', 'high']);
  assert.equal(catalog.models[1].defaultThinkingOptionId, 'medium');
});

test('ACP v2 仅向当前模型发送其支持的推理档位，切到 6.3 Astra 后可选持续工作', async () => {
  const peer = `
import { createInterface } from 'node:readline';
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
const levels62 = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const levels63 = [...levels62, 'persistent'];
const effortsOf = { 'gpt-6.2-astra': levels62, 'gpt-6.3-astra': levels63 };
let model = 'gpt-6.2-astra', effort = 'medium';
const options = () => [
  {
    configId: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model,
    options: [
      { value: 'gpt-6.2-astra', name: '6.2 Astra', _meta: { jetbrains: { air: { version: 1, reasoningEfforts: { values: levels62, recommended: 'medium' } } } } },
      { value: 'gpt-6.3-astra', name: '6.3 Astra', _meta: { jetbrains: { air: { version: 1, reasoningEfforts: { values: levels63, recommended: 'medium' } } } } },
    ],
  },
  {
    configId: 'reasoning_effort', name: 'Reasoning effort', category: 'thought_level', type: 'select', currentValue: effort,
    options: effortsOf[model].map(value => ({ value, name: value })),
  },
];
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 2, info: { name: 'codex-v2-peer', version: '1' }, capabilities: {}, authMethods: [] } });
  if (method === 'session/new') return send({ id, result: { sessionId: 'v2-effort-1', configOptions: options(), availableCommands: [] } });
  if (method === 'session/close') return send({ id, result: {} });
  if (method === 'session/set_config_option') {
    if (params.configId === 'model') {
      if (!effortsOf[params.value]) return send({ id, error: { code: -32602, message: 'unknown model' } });
      model = params.value;
      if (!effortsOf[model].includes(effort)) effort = 'medium';
      return send({ id, result: { configOptions: options() } });
    }
    if (params.configId === 'reasoning_effort') {
      if (!effortsOf[model].includes(params.value)) return send({ id, error: { code: -32602, message: 'unsupported effort' } });
      effort = params.value;
      return send({ id, result: { configOptions: options() } });
    }
  }
});
`;
  const dir = await mkdtemp(join(tmpdir(), 'dsh-codex-v2-effort-'));
  const adapter = new AcpAdapter({
    profile: { harnessId: 'codex', kind: 'codex', protocolVersion: 2, spawn: env => ({ command: process.execPath, args: ['--input-type=module', '-e', peer], env }) },
    environment: process.env,
  });
  try {
    const inspected = await adapter.inspect({ cwd: dir });
    assert.equal(inspected.status, 'ready');
    assert.deepEqual(inspected.catalog.models.find(m => m.ref.id === 'gpt-6.3-astra')?.supportedThinkingOptionIds, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
    assert.deepEqual(inspected.catalog.models.find(m => m.ref.id === 'gpt-6.2-astra')?.supportedThinkingOptionIds, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

    // 打开 6.2 会话时若带入 6.3 独有的 persistent，不应向 6.2 发送该档位而导致打开失败
    const opened = await adapter.open({ kind: 'create', cwd: dir, model: { id: 'gpt-6.2-astra' }, thinkingOptionId: 'persistent' });
    assert.equal(opened.ok, true, opened.ok ? '' : opened.error.message);
    const session = opened.value;
    assert.equal(session.initialState.effectiveThinkingOptionId, 'medium');

    // 在 6.2 上直接选择 persistent 应被拒绝
    const rejected = await session.execute({ type: 'thinking.select', thinkingOptionId: 'persistent' });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, 'invalidRequest');

    // 切到 6.3 后可以选择 persistent
    const switched = await session.execute({ type: 'model.select', model: { id: 'gpt-6.3-astra' } });
    assert.equal(switched.ok, true);
    const picked = await session.execute({ type: 'thinking.select', thinkingOptionId: 'persistent' });
    assert.equal(picked.ok, true);
    assert.equal(session.inspect().catalog.thinkingOptions.some(option => option.id === 'persistent'), true);
    await session.close();
  } finally {
    await adapter.close();
    await rm(dir, { recursive: true, force: true });
  }
});
