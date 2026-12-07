import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Context, Service } from '@deepseek-ai/cordis';
import Typert from '@deepseek-ai/dsh-typert-registry';
import { AcpAdapter, modelRef } from '../dist/acp-adapter.js';
import { opencodeProfile } from '../dist/acp-profiles.js';
import { HarnessService, inject } from '../dist/dsh.js';

const token = (claim = {}) => `header.${Buffer.from(JSON.stringify(claim)).toString('base64url')}.signature`;
const entry = (methodID, options = {}) => ({ integrationID: 'openai', active: true, value: { type: 'oauth', methodID,
  access: token({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account' } }), ...options } });
const response = () => Response.json({ plan_type: 'plus', rate_limit: {
  primary_window: { used_percent: 26, limit_window_seconds: 604800, reset_at: 1797000000 },
  secondary_window: { used_percent: 10, limit_window_seconds: 18000, reset_at: 1796900000 },
} });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-opencode-account-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = join(root, 'opencode');
  await writeFile(binary, `#!${process.execPath}\nif (process.argv.slice(2).join(' ') !== 'auth export openai --standalone') process.exit(2);\nprocess.stdout.write(process.env.TEST_OC_CREDENTIALS);\n`);
  await chmod(binary, 0o700);
  const adapter = credentials => {
    const environment = { OPENCODE_BIN: binary, TEST_OC_CREDENTIALS: JSON.stringify(credentials), PATH: process.env.PATH };
    return new AcpAdapter({ profile: opencodeProfile(undefined, environment), environment });
  };
  return { root, adapter };
}

test('OpenCode 只用启用中的 Codex OAuth 账号请求固定用量端点，不回退到其他账号', async t => {
  const { adapter } = await fixture(t);
  const request = t.mock.method(globalThis, 'fetch', async () => response());
  const options = entry('chatgpt-browser', { access: token(), metadata: { accountID: 'fixture-account' } });
  for (const credential of [entry('chatgpt-headless'), options]) {
    const acp = adapter([{ ...entry('chatgpt-headless'), active: false }, credential]);
    try {
      const result = await acp.inspectAccount();
      assert.equal(result?.plan, 'plus');
      assert.equal(result?.credits.usedPercent, 26);
      assert.equal(result?.credits.periodType, 'seven_day');
      assert.equal(result?.credits.productUsage?.[0]?.usagePercent, 10);
      const [url, init] = request.mock.calls.at(-1).arguments;
      assert.equal(url, 'https://chatgpt.com/backend-api/wham/usage');
      assert.equal(init.redirect, 'error');
      assert.equal(init.method ?? 'GET', 'GET');
      assert.deepEqual(init.headers, { authorization: `Bearer ${credential.value.access}`, 'chatgpt-account-id': 'fixture-account' });
    } finally { await acp.close(); }
  }
  for (const invalid of [[entry('chatgpt-token-sharing')], [entry('key', { type: 'key' })], [{ ...options, active: false }], [{ ...options, integrationID: 'different' }], [options, entry('chatgpt-headless')]]) {
    const acp = adapter(invalid);
    try { assert.equal(await acp.inspectAccount(), null); } finally { await acp.close(); }
  }
  assert.equal(request.mock.callCount(), 2);
});

test('OpenCode 历史会话可读取订阅额度，其他模型不回显已缓存的 OpenAI 额度', async t => {
  const { root, adapter } = await fixture(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => response());
  const ctx = new Context();
  const agent = { id: 'source', status: 'idle', inbox: { nextTurn: [], nextStep: [] }, session: { header: { cwd: root }, snapshotEvents: () => [] } };
  class Commands extends Service {
    constructor(scope) { super(scope, 'sessionController'); }
    async resolveAgent() { return { agent }; }
    async prompt() {} async fork() {} async selectModel() {} updateQueue() {}
  }
  const acp = adapter([entry('chatgpt-browser')]);
  try {
    await ctx.plugin(Typert); await ctx.plugin(Commands);
    ctx.provide('agents', { get: () => agent }); ctx.provide('sessions', {});
    ctx.provide('userQuestions', {}); ctx.provide('attachments', {}); ctx.provide('fileUploads', {});
    await ctx.plugin({ inject, apply(scope) { new HarnessService(scope, root, { opencode: acp }); } });
    const binding = { version: 1, sessionId: 'source', harness: 'opencode', cwd: root, locked: true,
      nativeRef: { harnessId: 'opencode', nativeSessionId: 'history', formatVersion: 1 } };
    await ctx.harness.bindings.write({ ...binding, model: modelRef('openai/gpt-test') });
    const quota = await ctx.harness.quota({ sessionId: 'source' });
    assert.equal(quota?.kind, 'windows');
    assert.equal(quota?.source, 'opencode');
    assert.equal(ctx.harness.runner.live.size, 0);
    await ctx.harness.bindings.write({ ...binding, model: modelRef('anthropic/other') });
    assert.equal(await ctx.harness.quota({ sessionId: 'source' }), null);
    assert.equal(fetch.mock.callCount(), 1);
  } finally { await ctx.fiber.dispose(); await acp.close(); }
});
