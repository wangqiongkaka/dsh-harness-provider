import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AcpAdapter } from '../dist/acp-adapter.js';
import { claudeProfile, codexProfile } from '../dist/acp-profiles.js';

// Exercise the bundled ACP programs. Only the native CLI is a fixture.
async function nativeCli() {
  const { createInterface } = await import('node:readline');
  const thread = { id: '00000000-0000-4000-8000-000000000001', cwd: process.cwd(), turns: [], status: { type: 'idle' }, path: null, source: 'appServer' };
  const model = 'test';
  const tool = { name: 'find.logs', description: '不应传回', inputSchema: { type: 'object' } };
  const send = message => process.stdout.write(JSON.stringify(message) + '\n');
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params, type, request, request_id } = JSON.parse(line);
    if (type === 'control_request') {
      const response = request.subtype === 'mcp_status'
        ? { mcpServers: [
          { name: 'logs', status: 'connected', tools: [tool] },
          { name: 'waiting', status: 'pending' },
          { name: 'broken', status: 'failed', tools: [tool] },
          { name: 'off', status: 'disabled', tools: [tool] },
        ] }
        : { commands: [], agents: [], models: [{ value: 'default', displayName: 'Default', description: '' }], account: {}, output_style: 'default', available_output_styles: [] };
      send({ type: 'control_response', response: { subtype: 'success', request_id, response } });
      continue;
    }
    if (id === undefined) continue;
    const result = method === 'initialize' ? { userAgent: 'fixture' }
      : method === 'account/read' ? { account: { type: 'apiKey' }, requiresOpenaiAuth: false }
      : method === 'config/read' ? { config: { model, model_provider: 'test', approval_policy: 'never', sandbox_mode: 'danger-full-access' }, origins: {}, layers: [] }
      : method === 'model/list' ? { data: [{ id: model, model, displayName: model, description: '', hidden: false, supportedReasoningEfforts: [], defaultReasoningEffort: 'medium', isDefault: true }], nextCursor: null }
      : method === 'configRequirements/read' ? { requirements: null }
      : method === 'thread/start' ? { thread, model, modelProvider: 'test', cwd: process.cwd(), approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' }, reasoningEffort: 'medium' }
      : method === 'thread/read' ? { thread }
      : method === 'plugin/installed' ? { marketplaces: [] }
      : method === 'mcpServerStatus/list' && params.threadId === thread.id ? params.cursor === 'next'
        ? { data: [
          { name: 'waiting', runtimeStatus: 'starting', tools: {} },
          { name: 'unknown', runtimeStatus: null, tools: {} },
          { name: 'broken', runtimeStatus: 'connected', tools: { 'find.logs': tool }, toolsError: 'boom' },
          { name: 'off', runtimeStatus: 'disabled', tools: { 'find.logs': tool } },
        ], nextCursor: null }
        : { data: [{ name: 'logs', runtimeStatus: 'connected', tools: { 'find.logs': tool } }], nextCursor: 'next' }
      : { data: [], nextCursor: null };
    send({ id, result });
  }
}

for (const [profile, expected] of [
  [codexProfile, [{ name: 'logs', tools: ['find.logs'] }, { name: 'waiting' }, { name: 'unknown' }, { name: 'broken' }, { name: 'off', tools: [] }]],
  [claudeProfile, [{ name: 'logs', tools: ['find.logs'] }, { name: 'waiting' }, { name: 'broken' }, { name: 'off', tools: [] }]],
]) test(profile.name + ' 读取当前原生会话的 MCP 清单，仅传递服务和工具名称', { timeout: 20000, skip: process.platform === 'win32' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-native-mcp-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const command = join(home, 'cli.mjs');
  await writeFile(command, '#!' + process.execPath + '\nawait (' + nativeCli + ')();', { mode: 0o755 });
  const environment = { ...process.env, SHELL: '/bin/false', CODEX_HOME: home, CLAUDE_CONFIG_DIR: home };
  const adapter = new AcpAdapter({ profile: profile({ command, environment, harnessId: 'custom-mcp' }), environment });
  t.after(() => adapter.close());
  const opened = await adapter.open({ kind: 'create', cwd: home });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.deepEqual(await opened.value.listNativeMcpTools(), expected);
  await opened.value.close();
});
