import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { HarnessQuotaCache } from '../dist/dsh.js';
import { claudeProfile } from '../dist/acp-profiles.js';

const window = (id, usedPercent) => ({ id, label: id, usedPercent, resetsAt: null });
const pushed = (...windows) => ({ kind: 'windows', source: 'claude-code', plan: null, windows });
const probed = () => ({ ...pushed(window('five_hour', 5), window('seven_day', 10), window('product:model', 3)), plan: 'max' });
const drain = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
const percentages = quota => quota.windows.map(window => window.usedPercent);

async function rateLimitUpdates(tokenUsage, rateLimitInfo) {
  const source = await readFile('dist/claude-agent-acp.mjs', 'utf8');
  const start = source.indexOf('          case "rate_limit_event": {');
  const end = source.indexOf('          case "conversation_reset": {', start);
  assert.ok(start >= 0 && end > start, '构建后的 Claude 额度事件分支必须存在');
  const updates = [];
  const handler = runInNewContext(`(async function(message, lastAssistantTotalUsage) { switch (message.type) { ${source.slice(start, end)} } })`, {
    params: { sessionId: 's1' }, session: { contextWindowSize: 200000 }, attachUsageModel: update => update,
    sendUpdate: async ({ update }) => updates.push(update),
  });
  await handler({ type: 'rate_limit_event', rate_limit_info: rateLimitInfo }, tokenUsage);
  return updates;
}

test('Claude 构建产物在 token 用量未知、零或非零时都独立透传额度，不改写上下文', async () => {
  const info = { unifiedWindows: { five_hour: { utilization: 0.21, resetsAt: 1900000000 } } };
  const profile = claudeProfile({ environment: {} });
  for (const tokens of [null, 0, 4200]) {
    const updates = await rateLimitUpdates(tokens, info);
    assert.equal(updates.length, 1, `token 用量 ${tokens} 不能阻止额度事件`);
    assert.equal(updates[0].sessionUpdate, 'usage_update');
    assert.equal(updates[0].used, 0); assert.equal(updates[0].size, 0, '纯额度事件不能发布上下文用量');
    assert.deepEqual(updates[0]._meta['_claude/rateLimit'], info);
    assert.equal(profile.accountUpdate(updates[0]._meta).credits.usedPercent, 21);
  }
});

test('Claude 首次查询前的多份部分推送按窗口暂存，查询完成后保留最新窗口和完整元数据', async () => {
  let probes = 0, notifications = 0;
  const cache = new HarnessQuotaCache(async () => { probes++; return probed(); });
  cache.subscribe(() => notifications++);
  cache.supply(pushed(window('five_hour', 20)));
  cache.supply(pushed(window('seven_day', 30)));
  cache.supply(pushed(window('five_hour', 21)));
  const value = await cache.read();
  assert.equal(probes, 1); assert.equal(value.plan, 'max');
  assert.deepEqual(percentages(value), [21, 30, 3]); assert.equal(notifications, 1);
  cache.invalidate(); await drain(); assert.equal(probes, 1, '匹配窗口的推送接管后不重复查询');
});

test('Claude 首次查询进行中收到推送，返回给并发读取的是合并后的最新值', async () => {
  let finish, probes = 0;
  const cache = new HarnessQuotaCache(() => { probes++; return new Promise(resolve => { finish = resolve; }); });
  const first = cache.read(), second = cache.read();
  cache.supply(pushed(window('five_hour', 22), window('seven_day', 31)));
  finish(probed());
  assert.deepEqual(percentages(await first), [22, 31, 3]);
  assert.deepEqual(await first, await second); assert.equal(probes, 1);
});

test('Claude 后台查询不能覆盖期间的新推送，包括窗口重置后下降到零的用量', async () => {
  for (const percent of [45, 0]) {
    let finish, probes = 0;
    const cache = new HarnessQuotaCache(() => ++probes === 1 ? Promise.resolve(probed()) : new Promise(resolve => { finish = resolve; }));
    await cache.read(); cache.invalidate();
    cache.supply(pushed(window('five_hour', percent)));
    assert.equal((await cache.read()).windows[0].usedPercent, percent);
    finish({ ...probed(), plan: 'pro' }); await drain();
    const value = await cache.read();
    assert.deepEqual(percentages(value), [percent, 10, 3]); assert.equal(value.plan, 'pro');
    assert.equal(probes, 2);
  }
});

test('Claude 首次查询失败或返回空值仍保留暂存推送，下一次成功查询再合并', async () => {
  for (const failed of [false, true]) {
    let probes = 0;
    const cache = new HarnessQuotaCache(() => ++probes === 1
      ? failed ? Promise.reject(new Error('offline')) : Promise.resolve(null) : Promise.resolve(probed()));
    cache.supply(pushed(window('five_hour', 32)));
    assert.equal(await cache.read(), null, '初始查询未成功时不伪造完整额度');
    cache.invalidate(); await drain();
    assert.deepEqual(percentages(await cache.read()), [32, 10, 3]); assert.equal(probes, 2);
  }
});

test('Claude 账户切换或完整快照丢弃暂存推送，旧查询不能污染新缓存', async () => {
  const pending = [];
  const cache = new HarnessQuotaCache(() => new Promise(resolve => pending.push(resolve)));
  cache.supply(pushed(window('five_hour', 70)));
  const old = cache.read(); cache.reset();
  const current = cache.read(); cache.supply(pushed(window('five_hour', 12)));
  pending[1](probed()); await current;
  pending[0](probed()); await old;
  assert.equal((await cache.read()).windows[0].usedPercent, 12);
  cache.reset(); const stale = cache.read(); cache.supply(pushed(window('five_hour', 80)));
  cache.supply({ ...probed(), windows: [window('five_hour', 8)] }, true);
  pending[2](probed()); await stale;
  assert.deepEqual(percentages(await cache.read()), [8]);
  cache.reset(); const clean = cache.read(); pending[3](probed());
  assert.deepEqual(percentages(await clean), [5, 10, 3]);
});
