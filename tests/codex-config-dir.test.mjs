import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { codexProfile } from '../dist/acp-profiles.js';
import { Config, defaultSettings, settingsOf } from '../dist/settings.js';

test('codexConfigDir parses and controls the next spawn without changing the inherited environment', () => {
  const parsed = Config['~standard'].validate({ codexConfigDir: '~/custom codex' }).value;
  assert.equal(settingsOf(parsed)().codexConfigDir, '~/custom codex');
  let current = { ...defaultSettings(), codexConfigDir: '~/custom codex' };
  const profile = codexProfile({ environment: {}, settings: () => current });
  const env = { HOME: tmpdir(), SHELL: '/bin/false', CODEX_HOME: '/inherited' };
  assert.equal(profile.spawn(env).env.CODEX_HOME, join(tmpdir(), 'custom codex'));
  assert.equal(env.CODEX_HOME, '/inherited');
  current = { ...current, codexConfigDir: ' relative-codex ' };
  assert.equal(profile.spawn(env).env.CODEX_HOME, resolve('relative-codex'));
  current = { ...current, codexConfigDir: ' ' };
  assert.equal(profile.spawn(env).env.CODEX_HOME, '/inherited');
  assert.equal(profile.spawn({}).env.CODEX_HOME, undefined);
});

test('Codex account, plugin and turn probes use the live configured directory', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-config-'));
  const command = join(root, 'codex.mjs'), capture = join(root, 'requests.jsonl');
  await writeFile(command, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  appendFileSync(process.env.CAPTURE, JSON.stringify({ method: request.method, home: process.env.CODEX_HOME }) + '\\n');
  const result = request.method === 'account/rateLimits/read' ? { rateLimits: { primary: null, secondary: null } }
    : request.method === 'plugin/installed' ? { marketplaces: [] }
    : request.method === 'thread/turns/list' ? { data: [], nextCursor: null } : {};
  process.stdout.write(JSON.stringify({ id: request.id, result }) + '\\n');
}
`);
  await chmod(command, 0o755);
  let current = { ...defaultSettings(), codexConfigDir: '~/first' };
  const profile = codexProfile({ command, environment: { HOME: root, SHELL: '/bin/false', CODEX_HOME: '/inherited', CAPTURE: capture }, settings: () => current });
  try {
    for (const dir of ['~/first', '~/second', '']) {
      current = { ...current, codexConfigDir: dir };
      await profile.inspectAccount();
      assert.deepEqual(await profile.listPlugins(root), []);
      assert.deepEqual(await profile.turnOutcomes('thread'), new Map());
    }
    const requests = (await readFile(capture, 'utf8')).trim().split('\n').map(JSON.parse).filter(row => row.method !== 'initialize');
    assert.deepEqual(requests, [join(root, 'first'), join(root, 'second'), '/inherited'].flatMap(home =>
      ['account/rateLimits/read', 'plugin/installed', 'thread/turns/list'].map(method => ({ method, home }))));
  } finally { await rm(root, { recursive: true, force: true }); }
});
