import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { HarnessQuotaCache, HarnessService } from '../dist/dsh.js';
import { codexProfile, codexAccountSnapshot } from '../dist/acp-profiles.js';
import { Config, defaultSettings, settingsOf } from '../dist/settings.js';

const quota = usedPercent => ({ kind: 'windows', source: 'antigravity', plan: null, windows: [{ id: 'five_hour', label: 'five_hour', usedPercent, resetsAt: null }] });
const drain = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };

test('Agy 刷新间隔默认 30 秒、可保存为正整数且拒绝零和小数', () => {
  assert.equal(defaultSettings().antigravityQuotaSeconds, 30);
  assert.equal(settingsOf(Config({ antigravityQuotaSeconds: 7 }))().antigravityQuotaSeconds, 7);
  for (const value of [0, -1, 1.5]) assert.ok(Config['~standard'].validate({ antigravityQuotaSeconds: value }).issues?.length);
});

test('额度缓存通知：并发刷新合并，完成才通知，失败和空探测保留窗口，取消订阅后不通知', async () => {
  const pending = [], seen = [];
  const cache = new HarnessQuotaCache(() => new Promise((resolve, reject) => pending.push({ resolve, reject })));
  const off = cache.subscribe(() => seen.push(true));
  const first = cache.read();
  cache.invalidate(); cache.invalidate();
  assert.equal(pending.length, 1); assert.equal(seen.length, 0);
  pending[0].resolve(quota(10)); await first;
  assert.equal(seen.length, 1);
  cache.invalidate(); cache.invalidate();
  assert.equal(pending.length, 2);
  assert.equal((await cache.read()).windows[0].usedPercent, 10);
  pending[1].reject(new Error('offline')); await drain();
  assert.equal(seen.length, 1);
  cache.invalidate(); pending[2].resolve(null); await drain();
  assert.equal((await cache.read()).windows[0].usedPercent, 10);
  assert.equal(seen.length, 1);
  cache.supply(quota(30), true); assert.equal(seen.length, 2);
  off(); cache.reset(); assert.equal(seen.length, 2);
});

test('Agy 可见订阅只在运行中按实时配置查询，回合结束共用刷新，关闭订阅停止定时器', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let probes = 0, setting = 30, binding = { harness: 'antigravity' };
  const agent = { status: 'running' };
  const cache = new HarnessQuotaCache(async () => quota(++probes));
  const service = { loadedAgent: async () => agent, bindings: { read: async () => binding },
    settings: () => ({ antigravityQuotaSeconds: setting }), harnessQuota: () => cache,
    kindOf: id => id, usesDshModels: () => false };
  const abort = new AbortController();
  const stream = HarnessService.prototype.watchQuota.call(service, { sessionId: 's1' }, abort.signal);
  assert.deepEqual(await stream.next(), { value: null, done: false });
  t.mock.timers.tick(29_999); await drain(); assert.equal(probes, 0);
  const change = stream.next();
  setting = 7;
  t.mock.timers.tick(1); await drain();
  assert.deepEqual(await change, { value: null, done: false }); assert.equal(probes, 1);
  t.mock.timers.tick(7_000); await drain(); assert.equal(probes, 2);
  agent.status = 'idle'; t.mock.timers.tick(7_000); await drain(); assert.equal(probes, 2);
  await HarnessService.prototype.refreshHarnessQuota.call(service, 's1'); await drain(); assert.equal(probes, 3);
  agent.status = 'running'; binding = { harness: 'codex' };
  t.mock.timers.tick(7_000); await drain(); assert.equal(probes, 3, '切换 Harness 后不查询旧账户');
  abort.abort(); await stream.return();
  binding = { harness: 'antigravity' };
  t.mock.timers.tick(60_000); await drain(); assert.equal(probes, 3);
});

test('Codex 构建产物将原生额度事件转成纯账户 usage_update，网关账户不接收它', async () => {
  const source = await readFile('dist/codex-acp.mjs', 'utf8');
  const start = source.indexOf('      case "account/rateLimits/updated":');
  const end = source.indexOf('      case "account/updated":', start);
  assert.ok(start >= 0 && end > start);
  const state = { rateLimits: new Map() };
  const handler = runInNewContext(`(function(notification) { switch(notification.method) { ${source.slice(start, end)} } })`);
  const limits = { limitId: 'codex', planType: 'plus', primary: { usedPercent: 13, windowDurationMins: 300, resetsAt: null }, secondary: { usedPercent: 24, windowDurationMins: 10080, resetsAt: null } };
  const update = handler.call({ sessionState: state, handleRateLimitsUpdated(params) { state.rateLimits.set('codex', { snapshot: params.rateLimits }); } }, { method: 'account/rateLimits/updated', params: { rateLimits: limits } });
  assert.ok(update, '原生通知不能被丢弃');
  assert.equal(update.sessionUpdate, 'usage_update'); assert.equal(update.used, 0); assert.equal(update.size, 0, '不得污染上下文用量');
  assert.equal(handler.call({ handleRateLimitsUpdated() {} }, { method: 'account/rateLimits/updated', params: { rateLimits: { ...limits, limitId: 'code_review' } } }), null, '其他产品限额不得覆盖 Codex 主额度');
  const profile = codexProfile({ environment: {} });
  assert.deepEqual(profile.accountUpdate(update._meta), codexAccountSnapshot({ rateLimits: limits }));
  assert.equal(profile.accountUpdate({}), null);
  assert.equal(profile.accountUpdate({ dshCodexRateLimits: { rateLimits: {} } }), null);
  assert.equal(codexProfile({ environment: {}, oneApiQuota: { credentials: async () => null } }).accountUpdate(update._meta), null);
});
