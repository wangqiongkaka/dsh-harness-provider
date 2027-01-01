import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { HarnessService } from '../dist/dsh.js';

test('成员目录查询返回绑定的实际工作目录，不加载会话', async () => {
  const binding = { harness: 'codex', cwd: '/work/isolated-checkout' };
  const ctx = { agents: { get: () => undefined } };
  const result = await HarnessService.prototype.harnesses.call({ ctx, runner: { live: new Map() }, bindings: {
    readDelegated: async () => undefined,
    read: async id => id === 'bound' ? binding : undefined,
  } }, { sessionIds: ['bound', 'native'] });
  assert.equal(result.bound.cwd, binding.cwd);
  assert.equal(result.native.cwd, undefined);
});

test('会话顶部不再注册工作目录按钮', async () => {
  const client = await readFile('dist/client.js', 'utf8');
  assert.equal(client.includes('harness-working-directory'), false);
  assert.equal(client.includes('hp-directory-trigger'), false);
});

test('范围冲突通知只发送仍有效的提醒，目标取自任务归属', async () => {
  const sent = [];
  let current = [{ owner: 'writer', tasks: 'a ↔ b', paths: ['src'] }];
  const service = { overlaps: async () => current, team: async (...args) => { sent.push(args); } };
  const request = { sessionId: 's', warning: current[0] };
  const send = () => HarnessService.prototype.notifyOverlap.call(service, request);
  await send();
  assert.equal(sent[0][1].arguments.agent, 'writer');
  assert.match(sent[0][1].arguments.message, /src/);
  current = [];
  await assert.rejects(send, /已变化/);
  assert.equal(sent.length, 1);
});
