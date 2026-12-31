import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AcpAdapter } from '../dist/acp-adapter.js';
import { claudeProfile, codexProfile } from '../dist/acp-profiles.js';

// Exercise the bundled ACP programs. Only the native CLI is a fixture.
async function nativeCli() {
  const { writeFileSync } = await import('node:fs');
  const { createInterface } = await import('node:readline');
  const captured = {};
  const flag = process.argv.indexOf('--mcp-config');
  if (flag >= 0 && process.argv[flag + 1]) {
    Object.assign(captured, JSON.parse(process.argv[flag + 1]).mcpServers ?? {});
    if (process.env.CAPTURE_MCP_CONFIG) writeFileSync(process.env.CAPTURE_MCP_CONFIG, JSON.stringify(captured));
  }
  const thread = { id: '00000000-0000-4000-8000-000000000001', cwd: process.cwd(), turns: [], status: { type: 'idle' }, path: null, source: 'appServer' };
  const model = 'test';
  const tool = { name: 'find.logs', description: '不应传回', inputSchema: { type: 'object' } };
  const send = message => process.stdout.write(JSON.stringify(message) + '\n');
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params, type, request, request_id } = JSON.parse(line);
    if (type === 'control_request') {
      const mcpServers = request.mcpServers ?? request.mcp_servers;
      if (request.subtype === 'initialize' && mcpServers && process.env.CAPTURE_MCP_CONFIG) {
        Object.assign(captured, mcpServers);
        writeFileSync(process.env.CAPTURE_MCP_CONFIG, JSON.stringify(captured));
      }
      const response = request.subtype === 'mcp_status'
        ? { mcpServers: [
          { name: 'logs', status: 'connected', tools: [tool] },
          { name: 'waiting', status: 'pending' },
          { name: 'broken', status: 'failed', tools: [tool] },
          { name: 'off', status: 'disabled', tools: [tool] },
        ] }
        : { commands: [], agents: [], models: [{ value: 'default', displayName: 'Default', description: '' }], account: {}, output_style: 'default', available_output_styles: [], ...(mcpServers ? { mcp_servers_applied: true } : {}) };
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

test('claudeProfile 仅为 dsh-bridge 传递 alwaysLoad: true，避免被 ToolSearch 二次延迟', { timeout: 20000, skip: process.platform === 'win32' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-claude-always-load-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const command = join(home, 'cli.mjs');
  const capturedPath = join(home, 'mcp-config.json');
  await writeFile(command, '#!' + process.execPath + '\nawait (' + nativeCli + ')();', { mode: 0o755 });
  const environment = { ...process.env, SHELL: '/bin/false', CLAUDE_CONFIG_DIR: home, CAPTURE_MCP_CONFIG: capturedPath };
  const adapter = new AcpAdapter({ profile: claudeProfile({ command, environment, harnessId: 'custom-claude' }), environment });
  t.after(() => adapter.close());
  const opened = await adapter.open({
    kind: 'create', cwd: home,
    mcpServers: [
      { type: 'http', name: 'dsh-bridge', url: 'http://127.0.0.1:1/mcp', headers: [{ name: 'Authorization', value: 'Bearer tok' }] },
      { type: 'http', name: 'other', url: 'http://127.0.0.1:2/mcp', headers: [] },
    ],
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const captured = JSON.parse(await readFile(capturedPath, 'utf8'));
  assert.equal(captured['dsh-bridge']?.alwaysLoad, true);
  assert.equal('alwaysLoad' in (captured.other ?? {}), false);
  await opened.value.close();
});

test('workbuddy 仅为 dsh-bridge 附加 _meta.defer_loading: false，避免被 ToolSearch 二次延迟', { timeout: 20000, skip: process.platform === 'win32' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-wb-defer-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const capturedPath = join(home, 'session-mcp.json');
  const script = join(home, 'acp-stub.mjs');
  await writeFile(script, [
    'import { writeFileSync } from "node:fs";',
    'import { createInterface } from "node:readline";',
    'const send = m => process.stdout.write(JSON.stringify(m) + "\\n");',
    'for await (const line of createInterface({ input: process.stdin })) {',
    '  const { id, method, params } = JSON.parse(line);',
    '  if (id === undefined) continue;',
    '  if (method === "initialize") send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });',
    '  else if (method === "session/new") {',
    '    writeFileSync(process.env.CAPTURE_SESSION_MCP, JSON.stringify(params.mcpServers));',
    '    send({ jsonrpc: "2.0", id, result: { sessionId: "wb-1" } });',
    '  } else send({ jsonrpc: "2.0", id, result: {} });',
    '}',
  ].join('\n'));
  const mcpServers = [
    { type: 'http', name: 'dsh-bridge', url: 'http://127.0.0.1:1/mcp', headers: [{ name: 'Authorization', value: 'Bearer tok' }] },
    { type: 'http', name: 'other', url: 'http://127.0.0.1:2/mcp', headers: [] },
  ];
  const runFor = async kind => {
    const adapter = new AcpAdapter({
      profile: {
        harnessId: kind, kind,
        isInstalled: () => true,
        spawn: env => ({ command: process.execPath, args: [script], env: { ...env, CAPTURE_SESSION_MCP: capturedPath } }),
      },
      environment: process.env,
    });
    t.after(() => adapter.close());
    const opened = await adapter.open({ kind: 'create', cwd: home, mcpServers });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const got = JSON.parse(await readFile(capturedPath, 'utf8'));
    await opened.value.close();
    return got;
  };
  const wb = await runFor('workbuddy');
  assert.deepEqual(wb.find(s => s.name === 'dsh-bridge')?._meta, { defer_loading: false });
  assert.equal('_meta' in wb.find(s => s.name === 'other'), false);
  const devin = await runFor('devin');
  assert.equal('_meta' in devin.find(s => s.name === 'dsh-bridge'), false);
});
