import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexProfile, claudeProfile } from '../dist/acp-profiles.js';
import { AcpAdapter, modelRef } from '../dist/acp-adapter.js';

const rows = [
  { model: 'gpt-6.2-sol', model_scope: 'external', capability: { ratio: '0.5x', capability_set: ['support_codex'], model_description: '新增 GPT 模型' } },
  { model: '内部模型', model_scope: 'internal', capability: { ratio: '0x', capability_set: ['support_codex'], reasoning_efforts: ['low', 'high'], default_reasoning_effort: 'high' } },
  { model: '仅支持 Ducc', model_scope: 'both', capability: { ratio: '1x', supports_thinking: true } },
  { model: '双域模型', model_scope: 'both', capability: { capability_set: ['support_codex'] } },
];

test('Comate 模型目录保留服务端繁忙度与更新时间', async t => {
  const { models, home } = await fixture(t);
  const status = { status: 'yellow', updated_at: '2026-12-05 16:00:00' };
  rows[0].model_status = status;
  try {
    for (const kind of ['codex', 'claude-code']) assert.deepEqual((await models.models(kind, home))[0].model_status, status);
  } finally { delete rows[0].model_status; }
});

test('Ducc 与 Ducx 配置档从 Comate 获取目录，独立于原生 CLI 的精简列表', async () => {
  for (const [kind, factory] of [['codex', codexProfile], ['claude-code', claudeProfile]]) {
    const calls = [];
    const profile = factory({ environment: {}, comateModels: { models: async (...args) => { calls.push(args); return rows; } } });
    const env = await profile.modelEnvironment?.(undefined, undefined, '/workspace');
    assert.equal(env?.DSH_COMATE_MODELS, JSON.stringify(rows), '配置档必须将 Comate 目录交给实际运行的 ACP 适配器');
    assert.deepEqual(calls, [[kind, '/workspace']]);
    assert.equal(profile.spawn({ ...env, SHELL: '/bin/false', PATH: process.env.PATH }).env.DSH_COMATE_MODELS, JSON.stringify(rows));
  }
  const official = codexProfile({ environment: {} });
  assert.equal(official.spawn({ DSH_COMATE_MODELS: 'stale', SHELL: '/bin/false' }).env.DSH_COMATE_MODELS, undefined);
});

async function fixture(t, external = true, daemon = false) {
  const { ComateModels } = await import('../dist/comate-models.js');
  const home = await mkdtemp(join(tmpdir(), 'comate-models-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, '.comate/extensions/baiducomate.comate-4.13.4/dist');
  await mkdir(directory, { recursive: true });
  if (daemon) {
    await mkdir(join(directory, 'agent-daemon'), { recursive: true });
    await writeFile(join(directory, 'agent-daemon/cli.cjs'), `throw new Error('安装包代码不得执行');
const modules={12(a,b,c){"use strict";c.d(b,{KEY:()=>value});const value="fixture-daemon-token";},
13(a,b,c){"use strict";c.d(b,{KEY:()=>decoy});const decoy="wrong-token";},
14(a,b,c){"use strict";var api=c(12);async function request(){return fetch(base+"/api/claudeCode/openapi/get_token",{headers:{Authorization:api.KEY},body:JSON.stringify({name:user})});}}};`);
  } else {
    await writeFile(join(directory, 'setting.js'), `getModelsAllApi=()=>({Authorization:"fixture-catalog"});getTokenApi=()=>({Authorization:"fixture-token"});getAvailableModelsApi=()=>({url:\`http://stack.test/api/rest/v1/model/visible?username=\${n}&repo=\${t}\`,"x-auth-client-token":"fixture-stack"});`);
  }
  execFileSync('git', ['init', '-q', home]);
  execFileSync('git', ['-C', home, 'remote', 'add', 'origin', 'git@icode.baidu.com:baidu/team/project.git']);
  const calls = [];
  let username = 'alice', failure = false;
  const models = new ComateModels(async () => ({ baseURL: 'http://gateway.test', username, token: 'login' }), () => 60, home, async (url, options) => {
    const path = new URL(url).pathname;
    calls.push({ path, options });
    if (failure) return { ok: false, status: 503 };
    const body = path === '/openapi/get_token' ? { data: { key: 'fixture-user-key' } }
      : path === '/openapi/v2/available_models' ? { success: true, data: rows, external_llm_allowed: external }
      : path === '/openapi/v2/models/all' ? { success: true, data: rows }
      : { data: ['内部 Stack 模型'] };
    return { ok: true, json: async () => body };
  });
  return { models, home, calls, fail: () => { failure = true; }, account: value => { username = value; } };
}

test('Comate 升级移除 setting.js 后，Ducc 和 Ducx 从 daemon 共享模块读取目录认证', async t => {
  const { models, home, calls } = await fixture(t, true, true);
  assert.deepEqual((await models.models('codex', home)).map(row => row.model), ['gpt-6.2-sol', '内部模型', '双域模型']);
  assert.deepEqual((await models.models('claude-code', home)).map(row => row.model), rows.map(row => row.model));
  assert.equal(calls[0].options.headers.Authorization, 'fixture-daemon-token');
  assert.equal(calls[2].options.headers.Authorization, 'fixture-daemon-token');
  assert.equal(calls[3].options.headers.Authorization, 'fixture-daemon-token');
});

test('Ducx 与 Comate 设置页一致：全量目录按 support_codex 和当前仓库的外部模型权限筛选', async t => {
  const { models, home, calls } = await fixture(t);
  assert.deepEqual((await models.models('codex', home)).map(row => row.model), ['gpt-6.2-sol', '内部模型', '双域模型']);
  assert.deepEqual(calls.map(call => call.path), ['/openapi/get_token', '/openapi/v2/available_models', '/openapi/v2/models/all']);
  assert.deepEqual(JSON.parse(calls[1].options.body), { rootRepo: 'baidu/team/project', submodules: [] });
  assert.equal(calls[1].options.headers.Authorization, 'fixture-user-key');
  assert.equal(calls[2].options.headers.Authorization, 'fixture-catalog');
  assert.ok(calls.every(call => call.options.redirect === 'error'));
  await models.models('codex', home);
  assert.equal(calls.length, 3, '重复打开模型菜单复用目录缓存');
  const restricted = await fixture(t, false);
  assert.deepEqual((await restricted.models.models('codex', restricted.home)).map(row => row.model), ['内部模型'], 'both 也必须遵循 Comate 现有过滤条件');
});

test('Ducc 与 Comate 设置页一致：账号目录加内部 Stack，缓存按 Harness 和账号隔离，失败不缓存', async t => {
  const { models, home, calls, fail, account } = await fixture(t);
  assert.deepEqual((await models.models('claude-code', home)).map(row => row.model), [...rows.map(row => row.model), '内部 Stack 模型']);
  await models.models('codex', home);
  assert.equal(calls.length, 6);
  account('bob');
  await models.models('codex', home);
  assert.equal(calls.length, 9);
  account('failed'); fail();
  await assert.rejects(models.models('codex', home), /HTTP 503/);
  await assert.rejects(models.models('codex', home), /HTTP 503/);
  assert.equal(calls.length, 11);
});

test('Comate 权限查询携带嵌套仓库，忽略隐藏目录及依赖目录', async t => {
  const { models, home, calls } = await fixture(t);
  for (const name of ['nested', '.hidden', 'node_modules/ignored']) {
    const directory = join(home, name);
    await mkdir(directory, { recursive: true });
    execFileSync('git', ['init', '-q', directory]);
    execFileSync('git', ['-C', directory, 'remote', 'add', 'origin', `https://icode.baidu.com/baidu/team/${name}.git`]);
  }
  await models.models('codex', home);
  assert.deepEqual(JSON.parse(calls[1].options.body), { rootRepo: 'baidu/team/project', submodules: ['baidu/team/nested'] });
});

test('完整倍率目录使用本机 Comate 的认证，保留精确模型 ID 及零倍率', async t => {
  const { fetchComateModelMultipliers } = await import('../dist/comate-models.js');
  const { home } = await fixture(t);
  const rates = await fetchComateModelMultipliers('http://gateway.test', home, async (url, init) => {
    assert.equal(url, 'http://gateway.test/openapi/v2/models/all');
    assert.equal(init.headers.Authorization, 'fixture-catalog');
    assert.equal(init.redirect, 'error');
    return new Response(JSON.stringify({ success: true, data: rows }));
  });
  assert.deepEqual([...rates], [['gpt-6.2-sol', 0.5], ['内部模型', 0], ['仅支持 Ducc', 1]]);
  await assert.rejects(fetchComateModelMultipliers('http://gateway.test', home, async () => new Response('{}', { status: 503 })), /HTTP 503/);
  await assert.rejects(fetchComateModelMultipliers('http://gateway.test', home, async () => new Response('{"success":false,"data":[]}')), /响应无效/);
});

test('目录进入原生适配器后保留真实模型 ID、能力和默认值，支持目录外新增模型与中文名称', async () => {
  const { comateCodexModels, comateClaudeModels } = await import('../dist/comate-models.js');
  const native = [{ id: 'old', model: 'old', displayName: 'Old', isDefault: true }];
  assert.equal(comateCodexModels(native), native, '官方 Codex 不改变目录');
  assert.equal(comateClaudeModels(native), native, '官方 Claude Code 不改变目录');
  const codex = comateCodexModels(native, JSON.stringify(rows));
  assert.deepEqual(codex.map(model => model.id), rows.map(row => row.model));
  assert.equal(codex[0].isDefault, true);
  assert.deepEqual(codex[1].supportedReasoningEfforts.map(row => row.reasoningEffort), ['low', 'high']);
  assert.equal(codex[1].defaultReasoningEffort, 'high');
  const claude = comateClaudeModels([], JSON.stringify(rows));
  assert.deepEqual(claude.map(model => model.value), rows.map(row => row.model));
  assert.deepEqual(claude[1].supportedEffortLevels, ['low', 'high']);
  assert.equal(claude[0].displayName, 'gpt-6.2-sol');
  assert.throws(() => comateCodexModels([], 'not-json'));
  assert.throws(() => comateClaudeModels([], '[{"model":""}]'));
});

test('构建后的 Codex ACP 用 Comate 目录替换原生精简列表，新增模型可选择并恢复', { timeout: 20000, skip: process.platform === 'win32' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'comate-acp-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cli = join(home, 'codex.mjs');
  await writeFile(cli, `#!${process.execPath}
import { createInterface } from 'node:readline';
const model = 'old';
const thread = { id: '00000000-0000-4000-8000-000000000001', cwd: process.cwd(), turns: [], status: { type: 'idle' }, path: null, source: 'appServer' };
for await (const line of createInterface({ input: process.stdin })) {
 const { id, method } = JSON.parse(line);
 if (id === undefined) continue;
 const result = method === 'initialize' ? { userAgent: 'fixture' }
  : method === 'account/read' ? { account: { type: 'apiKey' }, requiresOpenaiAuth: false }
  : method === 'config/read' ? { config: { model, model_provider: 'oneapi', approval_policy: 'never', sandbox_mode: 'danger-full-access' }, origins: {}, layers: [] }
  : method === 'model/list' ? { data: [{ id: 'old', model: 'old', displayName: 'Old', description: '', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: '' }], defaultReasoningEffort: 'medium', isDefault: true }], nextCursor: null }
  : method === 'configRequirements/read' ? { requirements: null }
  : method === 'thread/start' || method === 'thread/resume' ? { thread, model, modelProvider: 'oneapi', cwd: process.cwd(), approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' }, reasoningEffort: 'medium' }
  : method === 'thread/read' ? { thread }
  : method === 'plugin/installed' ? { marketplaces: [] }
  : { data: [], nextCursor: null };
 process.stdout.write(JSON.stringify({ id, result }) + '\\n');
}
`);
  await chmod(cli, 0o755);
  const environment = { ...process.env, SHELL: '/bin/false', CODEX_HOME: home };
  const profile = codexProfile({ harnessId: 'ducx', environment, command: cli, comateModels: { models: async () => rows } });
  const adapter = new AcpAdapter({ profile, environment });
  t.after(() => adapter.close());
  const inspected = await adapter.inspect({ cwd: home });
  assert.equal(inspected.status, 'ready', JSON.stringify(inspected));
  assert.deepEqual(inspected.catalog.models.map(model => model.label), rows.map(row => row.model));
  const opened = await adapter.open({ kind: 'create', cwd: home, model: modelRef('内部模型') });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.value.initialState.effectiveModel.id, modelRef('内部模型').id);
  assert.equal((await opened.value.execute({ type: 'model.select', model: modelRef('gpt-6.2-sol') })).ok, true);
  const nativeRef = opened.value.initialState.nativeRef;
  await opened.value.close();
  const resumed = await adapter.open({ kind: 'resume', cwd: home, nativeRef, model: modelRef('内部模型') });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.value.initialState.effectiveModel.id, modelRef('内部模型').id);
  await resumed.value.close();
});
