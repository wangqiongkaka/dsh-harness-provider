import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import Typert from '@deepseek-ai/dsh-typert-registry';
import { AcpAdapter } from '../dist/acp-adapter.js';
import { piProfile } from '../dist/acp-profiles.js';
import { ClaudeDshModels, dshModelId, dshThinkingId } from '../dist/claude-dsh-models.js';
import { HarnessService, inject } from '../dist/dsh.js';
import { defaultSettings } from '../dist/settings.js';
import dshProvider from '../dist/pi-dsh-provider.mjs';

const m1 = dshModelId('prov', 'm1');
const high = dshThinkingId('prov', 'm1', 'high');
const dshModels = () => new ClaudeDshModels({
  listProviders: () => [{ id: 'prov', name: '服务商' }],
  listModels: async () => [{ id: 'm1', name: '模型一' }],
  resolveModelInfo: async (provider, id) => ({ provider, id, name: '模型一', context: { contextWindow: 64000 }, defaultMaxTokens: 4096, inputModalities: ['text'],
    reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' } }),
  stream: async function* () { assert.fail('no turn runs here'); },
});

test('pi-dsh-provider 只在带 DSH 网关环境时注册 dsh 服务商，模型参数来自网关', () => {
  const saved = { ...process.env };
  const registered = [];
  const pi = { registerProvider: (name, config) => registered.push([name, config]) };
  try {
    for (const key of Object.keys(process.env)) if (key.startsWith('DSH_PI_')) delete process.env[key];
    dshProvider(pi);
    assert.deepEqual(registered, []);
    Object.assign(process.env, { DSH_PI_GATEWAY_URL: 'http://127.0.0.1:1/thinking/x', DSH_PI_GATEWAY_TOKEN: 'secret', DSH_PI_MODEL: m1, DSH_PI_MODEL_NAME: '模型一',
      DSH_PI_CONTEXT_WINDOW: '64000', DSH_PI_MAX_TOKENS: '4096', DSH_PI_TEXT_ONLY: '1' });
    dshProvider(pi);
    const [[name, config]] = registered;
    assert.equal(name, 'dsh');
    assert.deepEqual([config.baseUrl, config.apiKey, config.api], ['http://127.0.0.1:1/thinking/x', 'secret', 'anthropic-messages']);
    // Commands the model runs inherit pi's environment: the gateway credential is gone from it once registered.
    assert.deepEqual(Object.keys(process.env).filter(key => key.startsWith('DSH_PI_')), []);
    assert.deepEqual(config.models.map(model => [model.id, model.name, model.reasoning, model.input, model.contextWindow, model.maxTokens]), [[m1, '模型一', false, ['text'], 64000, 4096]]);
  } finally { process.env = saved; }
});

// A stand-in for `pi --mode rpc`: started with `--provider dsh --model <id>` it runs on that model, as the extension makes pi do.
const fakePi = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const log = entry => appendFileSync(process.env.PI_FAKE_LOG, JSON.stringify(entry) + '\\n');
const argv = process.argv.slice(2);
log({ argv, gateway: process.env.DSH_PI_GATEWAY_URL ?? null });
const at = argv.indexOf('--model');
const dsh = argv[argv.indexOf('--provider') + 1] === 'dsh' && at >= 0 ? argv[at + 1] : undefined;
// PI_FAKE_NO_LOGIN: pi without a provider of its own, which pi-acp reports as authentication required.
const models = [...(process.env.PI_FAKE_NO_LOGIN ? [] : [{ provider: 'own', id: 'own-model', name: 'Own' }]), ...(dsh ? [{ provider: 'dsh', id: dsh, name: 'DSH' }] : [])];
const state = { model: dsh ? { provider: 'dsh', id: dsh } : { provider: 'own', id: 'own-model' }, thinkingLevel: 'off', sessionFile: process.env.PI_FAKE_DIR + '/s.jsonl' };
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const command = JSON.parse(line);
  log({ command: command.type });
  const ok = data => send({ type: 'response', id: command.id, command: command.type, success: true, data: data ?? {} });
  switch (command.type) {
    case 'get_state': return ok(state);
    case 'get_available_models': return ok({ models });
    case 'get_available_thinking_levels': return ok({ levels: ['off'] });
    case 'get_commands': return ok({ commands: [] });
    case 'get_messages': return ok({ messages: [] });
    default: return ok();
  }
});
`;

test('Pi 选 DSH 模型时带扩展启动在该模型上：目录不重复，不发 set_model；原生模型不加载扩展', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pi-dsh-'));
  const pi = join(root, 'pi');
  await writeFile(pi, `#!${process.execPath}\n${fakePi}`);
  await chmod(pi, 0o755);
  const log = join(root, 'log.jsonl');
  const environment = { PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: join(root, 'agent'), PI_ACP_PI_COMMAND: pi, PI_FAKE_LOG: log, PI_FAKE_DIR: root };
  const entries = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const bridge = dshModels();
  const adapter = new AcpAdapter({ profile: piProfile(() => defaultSettings(), environment, bridge), environment });
  try {
    const session = (await adapter.open({ kind: 'create', cwd: root, permissionModeId: 'default', model: { id: m1 }, thinkingOptionId: high })).value;
    assert.ok(session, 'session opens on a DSH model');
    const launch = (await entries()).filter(entry => entry.argv?.includes('--mode')).at(-1);
    const after = flag => launch.argv[launch.argv.indexOf(flag) + 1];
    // Every session carries the account extension; the DSH model adds the gateway provider in the same launch.
    const extensions = argv => argv.flatMap((arg, index) => arg === '--extension' ? [resolve(argv[index + 1])] : []);
    assert.ok(extensions(launch.argv).includes(resolve('dist/pi-dsh-provider.mjs')), JSON.stringify(launch.argv));
    assert.deepEqual([after('--provider'), after('--model')], ['dsh', m1]);
    // The selected effort rides on the gateway URL.
    assert.match(launch.gateway, new RegExp(`/thinking/${high}$`));
    assert.deepEqual([session.initialState.effectiveModel?.id, session.initialState.effectiveThinkingOptionId], [m1, high]);
    // Native menu names keep their provider prefix; DSH models keep their configured labels.
    assert.deepEqual(session.inspect().catalog.models.map(model => model.ref.id === m1 ? 'm1' : model.label), ['own/Own', 'm1']);
    assert.equal((await entries()).some(entry => entry.command === 'set_model'), false);
    await session.close();

    const native = (await adapter.open({ kind: 'create', cwd: root, permissionModeId: 'default' })).value;
    const plain = (await entries()).filter(entry => entry.argv?.includes('--mode')).at(-1);
    // A native model loads no gateway provider; the account extension stays, it reads headers for every provider.
    assert.deepEqual([extensions(plain.argv).some(path => path.endsWith('pi-dsh-provider.mjs')), plain.gateway], [false, null]);
    await native.close();

    // Not logged in to pi and no model picked yet: the session runs on the first DSH model, the menu's default.
    const loggedOut = new AcpAdapter({ profile: piProfile(() => defaultSettings(), { ...environment, PI_FAKE_NO_LOGIN: '1' }, bridge), environment: { ...environment, PI_FAKE_NO_LOGIN: '1' } });
    try {
      const fallback = await loggedOut.open({ kind: 'create', cwd: root, permissionModeId: 'default', thinkingOptionId: 'medium' });
      assert.equal(fallback.ok, true, JSON.stringify(fallback.error));
      assert.equal(fallback.value.initialState.effectiveModel?.id, m1);
      const relaunch = (await entries()).filter(entry => entry.argv?.includes('--mode')).at(-1);
      assert.equal(relaunch.argv[relaunch.argv.indexOf('--model') + 1], m1);
      await fallback.value.close();
    } finally { await loggedOut.close(); }
  } finally { await adapter.close(); await rm(root, { recursive: true, force: true }); }
});

test('Pi 会话在原生与 DSH 模型间切换时重开进程而不是只改模型 id', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pi-dsh-host-')), ctx = new Context();
  const agent = { id: 'source', status: 'idle', inbox: { nextTurn: [], nextStep: [] }, session: { header: { cwd: root }, snapshotEvents: () => [] } };
  class Commands extends Service {
    constructor(ctx) { super(ctx, 'sessionController'); }
    async resolveAgent() { return { agent }; }
    async prompt() {} async fork() {} async selectModel() {} updateQueue() {}
  }
  const ready = { status: 'ready', capabilities: {}, catalog: { models: [{ ref: { id: 'own' }, label: 'own/Own', supportedThinkingOptionIds: [] },
    { ref: { id: m1 }, label: '模型一', supportedThinkingOptionIds: [high], defaultThinkingOptionId: high }],
    defaultModel: { id: 'own' }, thinkingOptions: [{ id: high, label: 'High' }] } };
  const adapter = { inspect: async () => ready, async close() {} };
  let closed = 0;
  const session = { inspect: () => ready, hasBackgroundTasks: () => false, async close() { closed++; }, async execute() { assert.fail('a provider change must reopen the process'); } };
  try {
    await ctx.plugin(Typert); await ctx.plugin(Commands);
    ctx.provide('agents', { get: () => agent }); ctx.provide('sessions', {}); ctx.provide('userQuestions', {});
    ctx.provide('attachments', {}); ctx.provide('fileUploads', {});
    await ctx.plugin({ inject, apply(scope) { new HarnessService(scope, root, { pi: adapter }); } });
    const h = ctx.harness;
    await h.select({ sessionId: 'source', harness: 'pi' });
    h.runner.live.set('source', { session });
    await h.selectModel({ sessionId: 'source', model: m1 });
    assert.equal(closed, 1);
    assert.equal(h.runner.live.has('source'), false);
    assert.equal((await h.bindings.read('source')).thinking, high);
    h.runner.live.set('source', { session });
    await h.selectModel({ sessionId: 'source', model: 'own' });
    assert.equal(closed, 2);
  } finally { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }); }
});

test('登录 shell 环境快照不收进某次启动的会话变量：DSH 网关凭据不会串到之后的 Pi 进程', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-pi-shell-'));
  try {
    await writeFile(join(home, '.bash_profile'), 'export FROM_PROFILE=1\n');
    const base = { PATH: process.env.PATH, HOME: home, SHELL: '/bin/bash' };
    const profile = piProfile(() => defaultSettings(), base);
    // The first spawn of this HOME takes the snapshot while carrying a DSH model's gateway.
    profile.spawn({ ...base, DSH_PI_GATEWAY_URL: 'http://127.0.0.1:1', DSH_PI_GATEWAY_TOKEN: 'secret', DSH_PI_MODEL: m1 });
    const { env, args } = profile.spawn({ ...base });
    assert.equal(env.FROM_PROFILE, '1');
    assert.deepEqual([env.DSH_PI_GATEWAY_URL, env.DSH_PI_GATEWAY_TOKEN, env.DSH_PI_MODEL], [undefined, undefined, undefined]);
    assert.equal(JSON.parse(env.DSH_PI_EXTRA_ARGS).some(arg => arg.endsWith('pi-dsh-provider.mjs')), false);
    assert.deepEqual(args.length, 1);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('Pi 的 DSH 模型进程给本机网关加 NO_PROXY 例外，原生进程不改代理；发布包带上扩展', async () => {
  const base = { PATH: process.env.PATH, HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: 'corp.internal' };
  const profile = piProfile(() => defaultSettings(), base);
  const dsh = profile.spawn({ ...base, DSH_PI_GATEWAY_URL: 'http://127.0.0.1:1', DSH_PI_GATEWAY_TOKEN: 'secret', DSH_PI_MODEL: m1 }).env;
  for (const host of ['127.0.0.1', 'localhost', 'corp.internal']) assert.ok(dsh.NO_PROXY.split(',').includes(host), host);
  assert.equal(profile.spawn({ ...base }).env.NO_PROXY, 'corp.internal');
  assert.ok(JSON.parse(await readFile('package.json', 'utf8')).files.includes('dist/pi-dsh-provider.mjs'));
});
