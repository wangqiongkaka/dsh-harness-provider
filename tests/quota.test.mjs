import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseZaiQuota, parseDeepSeekBalance, fetchNativeQuota, nativeQuotaRoute } from '../dist/native-quota.js';
import { codexAccountSnapshot as accountSnapshot, claudeRateLimitSnapshot } from '../dist/acp-profiles.js';
import { accountQuota, HarnessQuotaCache } from '../dist/dsh.js';

test('智谱 Coding Plan limits[] 映射为 5 小时与周窗口，忽略 MCP TIME_LIMIT', () => {
 const quota = parseZaiQuota({ success: true, data: { limits: [
  { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 23, nextResetTime: 1_700_000_000_000 },
  { type: 'CREDIT_LIMIT', unit: 6, number: 1, currentValue: 47, usage: 100 },
  { type: 'TIME_LIMIT', unit: 5, number: 1, percentage: 99 },
 ], level: 'lite' } }, 'glm');
 assert.deepEqual(quota, { kind: 'windows', source: 'glm', plan: 'lite', windows: [
  { id: 'five_hour', label: 'five_hour', usedPercent: 23, resetsAt: new Date(1_700_000_000_000).toISOString() },
  { id: 'seven_day', label: 'seven_day', usedPercent: 47, resetsAt: null },
 ] });
 assert.equal(parseZaiQuota({ data: { limits: [{ type: 'TIME_LIMIT', percentage: 50 }] } }, 'glm'), null);
});

test('DeepSeek 余额映射与按端点选择探测', async () => {
 assert.deepEqual(parseDeepSeekBalance({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }] }, 'deepseek-official'),
  { kind: 'balance', source: 'deepseek-official', currency: 'CNY', total: '110.00', granted: '10.00', toppedUp: '100.00' });
 const calls = [];
 const fetchImpl = async (url, init) => { calls.push([url, init.headers.Authorization]); return { ok: true, json: async () => url.includes('deepseek')
  ? { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '1', granted_balance: '0', topped_up_balance: '1' }] }
  : { data: { limits: [{ type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 1 }] } } }; };
 assert.equal((await fetchNativeQuota({ baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4', apiKey: 'k1', source: 'glm' }, fetchImpl)).kind, 'windows');
 assert.equal((await fetchNativeQuota({ baseURL: 'https://api.z.ai/api/paas/v4', apiKey: 'k2', source: 'zai' }, fetchImpl)).kind, 'windows');
 assert.equal((await fetchNativeQuota({ baseURL: 'https://api.deepseek.com', apiKey: 'k3', source: 'ds' }, fetchImpl)).kind, 'balance');
 assert.equal(await fetchNativeQuota({ baseURL: 'https://example.com/v1', apiKey: 'k4', source: 'x' }, fetchImpl), null);
 assert.deepEqual(calls.map(([url, auth]) => [new URL(url).host, auth]), [['open.bigmodel.cn', 'k1'], ['api.z.ai', 'Bearer k2'], ['api.deepseek.com', 'Bearer k3']]);
});

test('DeepSeek 多币种钱包取人民币主钱包，不受 balance_infos 顺序影响', () => {
 const wallet = (currency, total) => ({ currency, total_balance: total, granted_balance: '0.00', topped_up_balance: total });
 const usdFirst = { is_available: true, balance_infos: [wallet('USD', '0.00'), wallet('CNY', '17.11')] };
 const cnyFirst = { is_available: true, balance_infos: [wallet('CNY', '17.11'), wallet('USD', '0.00')] };
 // 同一账户的 balance_infos 顺序会在 [CNY, USD] 与 [USD, CNY] 之间变化，两种顺序都必须给出同一个 ¥17.11。
 assert.equal(parseDeepSeekBalance(usdFirst, 'deepseek-official').total, '17.11');
 assert.equal(parseDeepSeekBalance(cnyFirst, 'deepseek-official').total, '17.11');
 assert.equal(parseDeepSeekBalance(usdFirst, 'deepseek-official').currency, 'CNY');
 // 人民币钱包为空而其它币种有钱时显示有钱的那个，全部为空时退回第一项。
 assert.equal(parseDeepSeekBalance({ is_available: true, balance_infos: [wallet('USD', '5.00'), wallet('CNY', '0.00')] }, 'x').currency, 'USD');
 assert.deepEqual(parseDeepSeekBalance({ is_available: false, balance_infos: [wallet('USD', '0.00')] }, 'x'),
  { kind: 'balance', source: 'x', currency: 'USD', total: '0.00', granted: '0.00', toppedUp: '0.00' });
 assert.equal(parseDeepSeekBalance({ is_available: true, balance_infos: [] }, 'x'), null);
});

test('设置在 llm-pi-ai 里只写 apiKeyEnv 的 provider 仍按自带默认端点探测额度', async () => {
 const calls = [];
 const fetchImpl = async url => { calls.push(new URL(url)); return { ok: true, json: async () => url.includes('deepseek')
  ? { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '17.11', granted_balance: '0.00', topped_up_balance: '17.11' }] }
  : { success: true, data: { level: 'lite', limits: [
    { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 0 },
    { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 1, nextResetTime: 1_700_000_000_000 },
  ] } } }; };
 // zai-coding-cn 默认端点 https://open.bigmodel.cn/api/coding/paas/v4（pi-ai dist/providers/zai-coding-cn.js）。
 const glm = await fetchNativeQuota({ provider: 'zai-coding-cn', apiKey: 'k1', source: 'zai-coding-cn' }, fetchImpl);
 assert.deepEqual(glm.windows.map(window => [window.id, window.usedPercent, window.resetsAt]), [['five_hour', 0, null], ['seven_day', 1, new Date(1_700_000_000_000).toISOString()]]);
 assert.equal(glm.plan, 'lite');
 assert.equal((await fetchNativeQuota({ provider: 'zai', apiKey: 'k2', source: 'zai' }, fetchImpl)).kind, 'windows');
 assert.equal((await fetchNativeQuota({ provider: 'deepseek', apiKey: 'k3', source: 'deepseek' }, fetchImpl)).total, '17.11');
 assert.deepEqual(calls.map(url => url.host), ['open.bigmodel.cn', 'api.z.ai', 'api.deepseek.com']);
 assert.equal(calls[0].pathname, '/api/monitor/usage/quota/limit');
 // 用户显式配置的 baseURL 优先于默认端点；未知 provider 且没有 baseURL 时不发请求。
 assert.equal((await fetchNativeQuota({ provider: 'zai-coding-cn', baseURL: 'https://gateway.example/v1', apiKey: 'k4', source: 'zai-coding-cn' }, fetchImpl)), null);
 assert.equal(await fetchNativeQuota({ provider: 'unknown', apiKey: 'k5', source: 'unknown' }, fetchImpl), null);
 assert.equal(calls.length, 3);
 // dsh.ts 用 nativeQuotaRoute 合并设置与默认值：zai-coding-cn 的设置段只有 apiKeyEnv 时仍拿到智谱端点。
 assert.deepEqual(nativeQuotaRoute('zai-coding-cn', { apiKeyEnv: 'ZAI_CODING_CN_API_KEY' }),
  { provider: 'zai-coding-cn', baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4', apiKeyEnv: 'ZAI_CODING_CN_API_KEY' });
 assert.deepEqual(nativeQuotaRoute('zai-coding-cn', { baseURL: 'https://gateway.example/v1', apiKeyEnv: 'MY_KEY' }),
  { provider: 'zai-coding-cn', baseURL: 'https://gateway.example/v1', apiKeyEnv: 'MY_KEY' });
 assert.deepEqual(nativeQuotaRoute('deepseek-official'),
  { provider: 'deepseek-official', baseURL: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY' });
 assert.deepEqual(nativeQuotaRoute('unknown'), { provider: 'unknown', baseURL: undefined, apiKeyEnv: undefined });
});

test('Codex 限速快照与账户快照展开为额度窗口', () => {
 const snapshot = accountSnapshot({ rateLimits: { planType: 'plus',
  primary: { usedPercent: 62, windowDurationMins: 300, resetsAt: 1_700_000_000 },
  secondary: { usedPercent: 31, windowDurationMins: 10080, resetsAt: 1_700_500_000_000 } } });
 assert.equal(snapshot.plan, 'plus');
 assert.equal(snapshot.credits.periodType, 'five_hour');
 assert.equal(snapshot.credits.resetsAt, new Date(1_700_000_000_000).toISOString());
 assert.equal(snapshot.credits.productUsage[0].resetsAt, new Date(1_700_500_000_000).toISOString());
 assert.equal(accountSnapshot({ rateLimits: { primary: null, secondary: null } }), null);
 const quota = accountQuota({ plan: 'max', credits: { usedPercent: 62, periodType: 'five_hour', resetsAt: '2026-09-15T06:30:00.000Z',
  productUsage: [{ product: '7-day window', usagePercent: 31 }, { product: 'Opus · 7-day', usagePercent: 54, resetsAt: '2026-09-21T00:00:00.000Z' }] } }, 'claude-code');
 assert.deepEqual(quota.windows.map(w => [w.id, w.label, w.usedPercent, w.resetsAt]), [
  ['five_hour', 'five_hour', 62, '2026-09-15T06:30:00.000Z'], ['product:7-day window', '7-day window', 31, null], ['product:Opus · 7-day', 'Opus · 7-day', 54, '2026-09-21T00:00:00.000Z'],
 ]);
 assert.equal(accountQuota(null, 'codex'), null);
});

test('外部 Harness 额度缓存：只在无缓存或回合结束时探测，已重置的窗口按未使用返回', async () => {
 let clock = Date.parse('2026-09-19T00:00:00.000Z'), probes = 0, settle;
 const probe = () => { probes++; return new Promise(resolve => { settle = resolve; }); };
 const cache = new HarnessQuotaCache(probe, () => clock);
 const windows = (usedPercent, resetsAt) => ({ kind: 'windows', source: 'codex', plan: null, windows: [
  { id: 'five_hour', label: 'five_hour', usedPercent, resetsAt }, { id: 'seven_day', label: 'seven_day', usedPercent: 10, resetsAt: '2026-09-25T00:00:00.000Z' }] });
 const drain = () => new Promise(resolve => setImmediate(() => setImmediate(resolve)));
 // 首次没有缓存：并发读取共用一次探测并等待结果。
 const first = cache.read(), again = cache.read();
 settle(windows(40, '2026-09-19T05:00:00.000Z'));
 assert.equal((await first).windows[0].usedPercent, 40);
 assert.equal((await again).windows[0].usedPercent, 40);
 assert.equal(probes, 1);
 // 窗口重置前，无论闲置多久（切换会话、轮询）都只读缓存。
 clock = Date.parse('2026-09-19T04:59:59.999Z');
 assert.equal((await cache.read()).windows[0].usedPercent, 40);
 assert.equal(probes, 1);
 // 回合结束后台探测；完成前读取拿旧值。
 cache.invalidate();
 assert.equal(probes, 2);
 assert.equal((await cache.read()).windows[0].usedPercent, 40);
 settle(windows(90, '2026-09-19T05:00:00.000Z'));
 await drain();
 assert.equal((await cache.read()).windows[0].usedPercent, 90);
 // 过了重置时间：该窗口按未使用（剩余 100%）返回，不探测；其余窗口不变。
 clock = Date.parse('2026-09-19T05:00:00.000Z');
 const reset = cache.read();
 assert.equal(probes, 2);
 assert.deepEqual((await reset).windows.map(w => [w.id, w.usedPercent, w.resetsAt]), [
  ['five_hour', 0, null], ['seven_day', 10, '2026-09-25T00:00:00.000Z']]);
 clock = Date.parse('2026-09-19T09:00:00.000Z');
 assert.equal((await cache.read()).windows[0].usedPercent, 0);
 assert.equal(probes, 2);
 // 下一回合结束的探测带回真实用量和新的重置时间。
 cache.invalidate();
 assert.equal(probes, 3);
 settle(windows(15, '2026-09-19T14:00:00.000Z'));
 await drain();
 assert.equal((await cache.read()).windows[0].usedPercent, 15);
});

test('外部 Harness 额度缓存：从未读取过也在回合结束时探测，之后读取直接命中', async () => {
 let probes = 0;
 const cache = new HarnessQuotaCache(() => { probes++; return Promise.resolve({ kind: 'balance', source: 'codex', currency: 'CNY', total: '7', granted: '0', toppedUp: '7' }); }, () => 0);
 cache.invalidate();
 assert.equal(probes, 1);
 assert.equal((await cache.read()).total, '7');
 assert.equal(probes, 1);
});

test('外部 Harness 额度缓存：探测失败记为无数据直到下一回合，已有旧值保留', async () => {
 let clock = 0, probes = 0, settle, failing = true;
 const probe = () => { probes++; return failing ? Promise.reject(new Error('offline')) : new Promise(resolve => { settle = resolve; }); };
 const cache = new HarnessQuotaCache(probe, () => clock);
 const wallet = total => ({ kind: 'balance', source: 'codex', currency: 'CNY', total, granted: '0', toppedUp: total });
 const drain = () => new Promise(resolve => setImmediate(() => setImmediate(resolve)));
 // 首次失败：返回 null，之后的读取不再探测。
 assert.equal(await cache.read(), null);
 clock = 60 * 60_000;
 assert.equal(await cache.read(), null);
 assert.equal(probes, 1);
 // 下一回合结束才重试。
 failing = false;
 cache.invalidate();
 assert.equal(probes, 2);
 settle(wallet('5'));
 await drain();
 assert.equal((await cache.read()).total, '5');
 // 后台探测失败：保留仍有效的旧值，也不会每次读取都重试。
 failing = true;
 cache.invalidate();
 await drain();
 assert.equal((await cache.read()).total, '5');
 assert.equal(probes, 3);
});


test('账户切换清空额度并丢弃旧账户正在进行的探测', async () => {
 const pending = [];
 const cache = new HarnessQuotaCache(() => new Promise(resolve => pending.push(resolve)));
 const old = cache.read();
 cache.reset();
 const current = cache.read();
 const quota = total => ({ kind:'balance',source:'codex',currency:'CNY',total,granted:'0',toppedUp:total });
 pending[1](quota('20'));
 assert.equal((await current).total,'20');
 pending[0](quota('10'));
 await old;
 assert.equal((await cache.read()).total,'20');
});

test('Claude 会话内推送的限额：unifiedWindows 的小数用量与秒级重置时间映射成与探测一致的窗口', () => {
 // 实测事件（Claude Code 2.1.289，2026-10-05）：顶层只有当前约束窗口的状态，两个窗口的用量都在 unifiedWindows 里。
 const snapshot = claudeRateLimitSnapshot({ status: 'allowed', resetsAt: 1791178800, rateLimitType: 'five_hour', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', isUsingOverage: false,
  unifiedWindows: { five_hour: { utilization: 0.07, resetsAt: 1791178800 }, seven_day: { utilization: 0.14, resetsAt: 1791255600 } } });
 assert.deepEqual(accountQuota(snapshot, 'claude-code').windows, [
  { id: 'five_hour', label: 'five_hour', usedPercent: 7, resetsAt: '2026-10-05T05:40:00.000Z' },
  { id: 'product:7-day window', label: '7-day window', usedPercent: 14, resetsAt: '2026-10-06T03:00:00.000Z' },
 ]);
 // 超出限额的窗口按用完显示，而不是被丢掉。
 assert.equal(claudeRateLimitSnapshot({ unifiedWindows: { five_hour: { utilization: 1.02, resetsAt: 1791178800 } } }).credits.usedPercent, 100);
 // 不带 unifiedWindows 的事件没有可用的用量。
 assert.equal(claudeRateLimitSnapshot({ status: 'allowed', resetsAt: 1791178800, rateLimitType: 'five_hour' }), null);
 assert.equal(claudeRateLimitSnapshot(undefined), null);
});

test('外部 Harness 额度缓存：会话内推送更新对应窗口，此后回合结束不再探测，账户切换后恢复', async () => {
 let probes = 0;
 const window = (id, usedPercent, resetsAt) => ({ id, label: id.replace('product:', ''), usedPercent, resetsAt });
 const probed = { kind: 'windows', source: 'claude-code', plan: 'max', windows: [
  window('five_hour', 8, '2026-10-05T05:40:00.000Z'), window('product:7-day window', 15, '2026-10-06T03:00:00.000Z'), window('product:Fable · 7-day', 0, '2026-10-06T03:00:00.000Z')] };
 const pushed = five => ({ kind: 'windows', source: 'claude-code', plan: null, windows: [
  window('five_hour', five, '2026-10-05T05:40:00.000Z'), window('product:7-day window', 16, '2026-10-06T03:00:00.000Z')] });
 const cache = new HarnessQuotaCache(() => { probes++; return Promise.resolve(probed); }, () => Date.parse('2026-10-05T01:00:00.000Z'));
 const drain = () => new Promise(resolve => setImmediate(() => setImmediate(resolve)));
 // 首次读取仍探测套餐与分模型窗口，但保留早到的推送；匹配后由推送接管刷新。
 cache.supply(pushed(9));
 assert.deepEqual((await cache.read()).windows.map(w => w.usedPercent), [9, 16, 0]);
 assert.equal(probes, 1);
 cache.invalidate();
 await drain();
 assert.equal(probes, 1);
 // 重新建立尚未由推送接管的完整缓存，保留未知窗口的兼容边界。
 cache.reset(); await cache.read(); assert.equal(probes, 2);
 // 推送里有探测结果没有的窗口：两边对账户的描述不一致，只更新对得上的，回合结束继续探测。
 cache.supply({ ...pushed(10), windows: [...pushed(10).windows, window('product:Opus · 7-day', 3, null)] });
 assert.deepEqual((await cache.read()).windows.map(w => w.usedPercent), [10, 16, 0]);
 cache.invalidate();
 await drain();
 assert.equal(probes, 3);
 // 推送按窗口覆盖：套餐名和推送里没有的窗口保留探测值。
 cache.supply(pushed(12));
 const merged = await cache.read();
 assert.equal(merged.plan, 'max');
 assert.deepEqual(merged.windows.map(w => [w.id, w.usedPercent]), [['five_hour', 12], ['product:7-day window', 16], ['product:Fable · 7-day', 0]]);
 // 推送只在用量变化时到达，所以没有新推送的回合结束同样不探测。
 cache.invalidate(); cache.invalidate();
 await drain();
 assert.equal(probes, 3);
 assert.equal((await cache.read()).windows[0].usedPercent, 12);
 // 换了账户：旧推送作废，重新探测，回合结束也恢复探测，直到新账户的会话再次推送。
 cache.reset();
 assert.equal((await cache.read()).windows[0].usedPercent, 8);
 assert.equal(probes, 4);
 cache.invalidate();
 await drain();
 assert.equal(probes, 5);
});

test('Kimi Code 读取订阅实际提供的窗口，保留零用量', async () => {
 const route = { ...nativeQuotaRoute('kimi-coding'), apiKey: 'test', source: 'kimi-coding' };
 const probe = usages => fetchNativeQuota(route, async (url, init) => {
  assert.equal(url, 'https://api.kimi.com/coding/v1/usages');
  assert.equal(init.headers.Authorization, 'Bearer test');
  return { ok: true, json: async () => ({ usages }) };
 });
 const quota = await probe({ limit_5h: { used_ratio: 0.25, reset_time: '2026-11-18T16:00:00Z' },
  limit_month_total: { used_ratio: 0 }, limit_month_code: { used_ratio: 1 }, limit_7d: { used_ratio: 0.5 } });
 assert.deepEqual(quota?.windows.map(w => [w.id, w.usedPercent]), [['five_hour', 25], ['seven_day', 50], ['month_total', 0], ['month_code', 100]]);
 assert.equal(quota.windows[0].resetsAt, '2026-11-18T16:00:00Z');
 assert.equal(await probe({}), null);
});

test('macOS 进程环境：ps eww 一行里命令在前、环境在后，值内空格保留，命令参数里形似变量的项被真实环境覆盖', async () => {
  const { parsePsEnvironment } = await import('../dist/oneapi-quota.js');
  // 实测格式（macOS，2026-12-03）：`ps eww -o command= -p <pid>` 在命令后直接以空格接 NAME=value。
  const line = '/u/.baidu-cc/claude-code/bin/claude.exe --model a=b DUCC_AUTH_TOKEN=fake -e x ANTHROPIC_BASE_URL=https://gw.example.com/ BAIDU_CC_USERNAME=alice NOTE=a b c DUCC_AUTH_TOKEN=tok';
  const env = parsePsEnvironment(line);
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://gw.example.com/');
  assert.equal(env.BAIDU_CC_USERNAME, 'alice');
  assert.equal(env.NOTE, 'a b c');
  assert.equal(env.DUCC_AUTH_TOKEN, 'tok');
  // 读不到环境（平台二进制或别人的进程）时只有命令本身：没有任何变量。
  assert.deepEqual(parsePsEnvironment('sleep 3'), {});
});

test('ducc OneAPI 额度：只从 ducc 启动的引擎进程读取凭据，按会话的网关地址读取人民币余额', async () => {
  const { findDuccCredentials, fetchOneApiQuota, parseOneApiQuota } = await import('../dist/oneapi-quota.js');
  // ducc 把用户名和令牌交给它启动的 Claude Code 引擎进程；启动器外壳和其他程序里没有。
  const processes = [
    { pid: '11', command: '/Users/u/.baidu-cc/baidu-cc/bin/ducc --output-format stream-json' },
    { pid: '12', command: '/Users/u/.baidu-cc/baidu-cc/claude-code/bin/claude.exe --settings x' },
    { pid: '13', command: 'node server.js' },
    { pid: '14', command: '/opt/ducc-old/claude-code/bin/claude.exe --settings y' },
  ];
  const environments = {
    11: { PATH: '/usr/bin' },
    12: { ANTHROPIC_BASE_URL: 'http://oneapi.example:8602/', BAIDU_CC_USERNAME: 'alice', DUCC_AUTH_TOKEN: 't-alice', PATH: '/usr/bin' },
    14: { ANTHROPIC_BASE_URL: 'http://oneapi.example:8602', BAIDU_CC_USERNAME: 'bob', DUCC_AUTH_TOKEN: 't-bob' },
  };
  const asked = [];
  const list = async () => processes;
  const readEnvironment = async pid => { asked.push(pid); return environments[pid] ?? null; };
  assert.deepEqual(await findDuccCredentials(readEnvironment, list), { baseURL: 'http://oneapi.example:8602', username: 'alice', token: 't-alice' });
  assert.deepEqual(asked, ['12']);
  // 没有运行中的 ducc 会话、进程已退出读不到环境、或引擎进程缺少任一字段：null，不抛错。
  assert.equal(await findDuccCredentials(readEnvironment, async () => []), null);
  assert.equal(await findDuccCredentials(async () => null, list), null);
  assert.equal(await findDuccCredentials(async pid => pid === '14' ? { BAIDU_CC_USERNAME: 'bob' } : null, list), null);

  const calls = [];
  const respond = payload => async (url, init) => {
    calls.push([url, init.headers.Authorization, init.redirect]);
    return { ok: true, json: async () => payload };
  };
  const credentials = { baseURL: 'http://oneapi.example:8602', username: 'alice', token: 't-alice' };
  // 请求：会话网关地址 + /openapi/v3/user/quota?username=…，Bearer 令牌，不跟随重定向。
  assert.deepEqual(await fetchOneApiQuota(credentials, 'ducc', respond({ code: 200, success: true, message: '', data: { is_unlimited: false, month_quota_limit: 1500, remaining_quota: 1470.5, used_quota: 29.5, request_count: 252, should_warning_level: 0, username: 'alice' } })),
    { kind: 'balance', source: 'ducc', currency: 'CNY', total: '1470.5', granted: '0', toppedUp: '1470.5' });
  assert.deepEqual(calls, [['http://oneapi.example:8602/openapi/v3/user/quota?username=alice', 'Bearer t-alice', 'error']]);
  // 用户名需要转义；接口报告失败或无限额时不显示数值，不以零代替未知。
  await fetchOneApiQuota({ ...credentials, username: 'a b&c' }, 'ducc', respond({ code: 403, success: false, message: '用户不是合法的uuap用户', data: null }));
  assert.equal(calls[1][0], 'http://oneapi.example:8602/openapi/v3/user/quota?username=a%20b%26c');
  assert.equal(await fetchOneApiQuota(credentials, 'ducc', respond({ code: 403, success: false, message: 'x', data: null })), null);
  assert.equal(parseOneApiQuota({ code: 200, success: true, data: { is_unlimited: true, month_quota_limit: 0, remaining_quota: 0, used_quota: 0 } }, 'ducc'), null);
  assert.equal(parseOneApiQuota({ code: 200, success: true, data: { is_unlimited: false, month_quota_limit: 1500 } }, 'ducc'), null);
  assert.equal(parseOneApiQuota('not an object', 'ducc'), null);
  assert.equal(parseOneApiQuota({ code: 200, success: true, data: { is_unlimited: false, month_quota_limit: 1500, remaining_quota: 0, used_quota: 1500 } }, 'ducc').total, '0');
  await assert.rejects(() => fetchOneApiQuota(credentials, 'ducc', async () => ({ ok: false, status: 500, json: async () => ({}) })), /OneAPI 额度查询失败：HTTP 500/);
});

test('ducx OneAPI 额度：从 codex 引擎进程读取用户名和令牌，网关取自其 Codex 主目录的 oneapi 提供方', async () => {
  const { findDucxCredentials } = await import('../dist/oneapi-quota.js');
  const home = await mkdtemp(join(tmpdir(), 'ducx-home-'));
  try {
    await writeFile(join(home, 'config.toml'), [
      'model = "x"',
      '[model_providers.other]',
      'base_url = "https://other.example/v1"',
      '[model_providers.oneapi]',
      'name = "oneapi"',
      'base_url = "http://oneapi.example:8602/v1"',
      'env_key = "ONEAPI_AUTH_TOKEN"',
      '',
    ].join('\n'));
    // 启动器进程没有用户名；只有引擎进程带齐凭据。
    const processes = [
      { pid: '31', command: 'ducx app-server' },
      { pid: '32', command: '/Users/u/.baidu-cx/baidu-cx/codex/bin/codex -c model_provider=oneapi' },
      { pid: '33', command: '/usr/local/bin/codex app-server' },
    ];
    const environments = {
      31: { ONEAPI_AUTH_TOKEN: 't-shell', CODEX_HOME: home },
      32: { DUCX_USERNAME: 'alice', ONEAPI_AUTH_TOKEN: 't-alice', CODEX_HOME: home },
      33: { DUCX_USERNAME: 'bob', ONEAPI_AUTH_TOKEN: 't-bob', CODEX_HOME: join(home, 'missing') },
    };
    const asked = [];
    const read = async pid => { asked.push(pid); return environments[pid] ?? null; };
    assert.deepEqual(await findDucxCredentials(read, async () => processes), { baseURL: 'http://oneapi.example:8602', username: 'alice', token: 't-alice' });
    assert.deepEqual(asked, ['32']);
    // 只有启动器在运行、或没有 codex 进程：null。
    assert.equal(await findDucxCredentials(read, async () => processes.slice(0, 1)), null);
    assert.equal(await findDucxCredentials(read, async () => []), null);
    // 引擎进程的配置目录读不到 oneapi 提供方：null。
    assert.equal(await findDucxCredentials(async () => environments[33], async () => processes.slice(2)), null);
  } finally { await rm(home, { recursive: true, force: true }); }
});


test('Ducc 退出后可复用唯一的本地登录记录，缺失或多账号时不猜测账号', async () => {
  const quota = await import('../dist/oneapi-quota.js');
  const root = await mkdtemp(join(tmpdir(), 'ducc-login-'));
  try {
    await mkdir(join(root, '.comate/login-user'), { recursive: true });
    await mkdir(join(root, '.baidu-cc/baidu-cc'), { recursive: true });
    assert.equal(quota.findDuccLoginCredentials(root), null);
    await writeFile(join(root, '.comate/login-user/alice'), 'fixture-jwt\n');
    await writeFile(join(root, '.baidu-cc/baidu-cc/settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://example.test/' } }));
    assert.deepEqual(quota.findDuccLoginCredentials(root), { baseURL: 'https://example.test', username: 'alice', token: 'fixture-jwt' });
    await writeFile(join(root, '.comate/login-user/bob'), 'other-jwt');
    assert.equal(quota.findDuccLoginCredentials(root), null);
    await rm(join(root, '.comate/login-user/bob'));
    await writeFile(join(root, '.comate/login-user/alice'), '');
    assert.equal(quota.findDuccLoginCredentials(root), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});
