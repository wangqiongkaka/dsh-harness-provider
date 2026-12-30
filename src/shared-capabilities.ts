import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep, win32 } from 'node:path';
import { z } from 'zod';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolDefinition, ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import type { SkillSummary } from '@deepseek-ai/dsh-skill';
import type {} from '@deepseek-ai/dsh-system-prompt';
import { DISCUSSION_PERMISSION, type Binding } from './bindings.js';
import type { BuiltinExternalHarness, HarnessSession, HarnessSkill } from './contracts.js';
import { resolveHostTools } from './host-tools.js';
import type { Settings, SettingsSource } from './settings.js';
import { workingDirectory } from './working-directory.js';

type Sharing = Pick<Settings, 'shareMcpTools' | 'shareSkills'>;

/** Pi publishes /skill:name. Only strip its invocation prefix for comparison with DSH names. */
export function nativeSkillNames(kind: BuiltinExternalHarness | undefined, skills: readonly HarnessSkill[]) {
  return new Set(skills.map(({ name }) => kind === 'pi' ? name.replace(/^skill:/, '') : name));
}

export function sharingFor(settings: Settings, binding: Binding, kind: BuiltinExternalHarness | undefined, subagent = false): Sharing | undefined {
  if (!kind || binding.managedBy || binding.delegation || subagent
    || ['blocked', 'readOnly', 'read-only', 'plan', DISCUSSION_PERMISSION[kind]].includes(binding.permission ?? '')) return;
  const shareMcpTools = settings.shareMcpTools === true, shareSkills = settings.shareSkills === true;
  if (shareMcpTools || shareSkills) return { shareMcpTools, shareSkills };
}

function serverHint(servers: readonly string[]) {
  if (!servers.length) return '';
  const shown = servers.slice(0, 20).join('、');
  return `当前 DSH 可共享的 MCP 服务：${shown}${servers.length > 20 ? ` 等 ${servers.length} 个` : ''}。`;
}

export function sharingInstructions(sharing: Sharing, mcpServers: readonly string[] = []): string {
  return [
    '\n\n[DSH 共享能力]',
    'dsh-bridge 共享能力会随用户设置变化，以当前工具目录为准。若工具延迟加载，先用当前 Harness 的工具搜索查找该服务或完整工具名。不要调用已移除的工具。',
    sharing.shareMcpTools && `优先使用当前 Harness 的原生 MCP。仅在确认原生工具不存在时才通过 dsh-bridge 查找和调用。原生调用失败或被拒绝时，不自动改用桥接。用 dsh_search_mcp_tools 按关键词搜索，唯一命中已含 inputSchema，无需重复取参。已知完整工具名但缺少参数定义时，直接用 dsh_get_mcp_tool_schema 获取（按需工具会自动加载）。用 dsh_call_mcp_tool 传入完整工具名 name 和 arguments。调用 load_tools 后重新搜索。需要浏览目录时用 dsh_list_mcp_tools。${serverHint(mcpServers)}`,
    sharing.shareSkills && '任务匹配技能或以 /技能名 开头时，优先使用同名原生技能。用 dsh_search_skills 按关键词查找 DSH 技能，只返回摘要。已知技能名时直接用 dsh_load_skill 加载正文。需要浏览目录时用 dsh_list_skills。配套文本用 dsh_read_skill_resource 按相对路径读取。命令和脚本仍须通过当前 Harness 的授权工具执行。',
    '工具或技能不可用时如实告知，不要读取账号凭据或尝试绕过审批。',
    '[/DSH 共享能力]',
  ].filter(Boolean).join('\n');
}

const empty = z.strictObject({});
const skill = z.strictObject({ name: z.string().min(1) });
const resource = skill.extend({ path: z.string().min(1), offset: z.number().int().positive().optional(), limit: z.number().int().positive().optional() });
const mcpName = z.string().startsWith('mcp__').min(6);
const lookup = z.strictObject({ name: mcpName });
const nativeServer = z.object({ name: z.string().min(1), tools: z.array(z.string()).optional() });
const nativeInventory = z.array(z.unknown());
const nativeMeta = z.object({ 'dsh/nativeMcpTools': nativeInventory });
const invoke = lookup.extend({ arguments: z.record(z.string(), z.unknown()).optional() });
const defaultSearchLimit = 5;
const search = z.strictObject({
  query: z.string().trim().min(1).max(512),
  limit: z.number().int().min(1).max(50).optional(),
  offset: z.number().int().nonnegative().optional(),
});
const request = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number().int()]).nullish(), method: z.string(),
  params: z.record(z.string(), z.unknown()).optional() });
const entries = [
  { group: 'shareMcpTools', name: 'dsh_list_mcp_tools', description: '列出当前会话的 DSH MCP 工具摘要，不含参数定义。优先按关键词搜索。', schema: empty },
  { group: 'shareMcpTools', name: 'dsh_search_mcp_tools', description: `按工具名、说明和加载提示搜索。query 用空格分隔多个必含关键词。唯一命中返回含 inputSchema 的完整定义，多项只返回摘要。默认每页 ${defaultSearchLimit} 项，可用 offset 和 limit 分页。`, schema: search },
  { group: 'shareMcpTools', name: 'dsh_get_mcp_tool_schema', description: '按完整工具名 name 获取单个 DSH MCP 工具的说明、inputSchema 和加载提示。', schema: lookup },
  { group: 'shareMcpTools', name: 'dsh_call_mcp_tool', description: '按完整工具名和参数调用 DSH MCP 工具。加载新工具后重新查询目录。', schema: invoke },
  { group: 'shareSkills', name: 'dsh_list_skills', description: '列出当前会话可加载的 DSH 技能摘要。优先按关键词搜索。', schema: empty },
  { group: 'shareSkills', name: 'dsh_search_skills', description: `按技能名、说明和适用场景搜索。query 用空格分隔多个必含关键词。只返回摘要，默认每页 ${defaultSearchLimit} 项，可用 offset 和 limit 分页。`, schema: search },
  { group: 'shareSkills', name: 'dsh_load_skill', description: '按名称 name 直接加载指定 DSH 技能的完整指令。', schema: skill },
  { group: 'shareSkills', name: 'dsh_read_skill_resource', description: '读取 DSH 技能本机目录中的资料。path 为相对路径，offset 从第 1 行开始。', schema: resource },
] as const;

const message = (text: string, isError = false) => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) });
const denied = () => message('当前会话未开放该能力或调用已结束。', true);
const nativeToolDenied = () => message('当前会话未开放该桥接工具：当前 Harness 已提供同名原生工具，请直接使用原生工具。', true);
const nativeSkillDenied = () => message('当前会话未开放该桥接技能：当前 Harness 已提供同名原生技能，请直接使用原生技能。', true);
const excludedServerDenied = () => message('当前会话未开放该服务：该 MCP 服务已在共享设置中排除。', true);
const toolNotFound = (name: string) => message(`未找到可用的 DSH MCP 工具 "${name}"；请用 dsh_search_mcp_tools 重新搜索，或确认对应按需加载服务已连接。`, true);
const NATIVE_CACHE_MS = 3_000;
// Match dsh-mcp-client's publicToolName, including its suffix for lossy names.
function publicToolName(server: string, tool: string) {
  const name = `mcp__${server}__${tool}`;
  if (/^[A-Za-z0-9_-]{1,64}$/.test(name)) return name;
  const digest = createHash('sha256').update(server + '\0' + tool).digest('hex').slice(0, 12);
  return name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 51) + '_' + digest;
}

type NativeTools = Map<string, Set<string>>;

function loaderServer(tool: ToolDefinition) {
  const server = /^mcp:(.+):tools$/.exec(tool.guidance?.section ?? '')?.[1];
  return server && tool.name === publicToolName(server, 'load_tools') ? server : undefined;
}

function isExcludedMcp(toolOrName: ToolDefinition | string, excluded: readonly string[]) {
  if (!excluded.length) return false;
  if (typeof toolOrName !== 'string') {
    const server = loaderServer(toolOrName);
    if (server && excluded.includes(server)) return true;
  }
  const name = typeof toolOrName === 'string' ? toolOrName : toolOrName.name;
  return excluded.some(server => {
    const prefix = `mcp__${server.replace(/[^A-Za-z0-9_-]/g, '_')}__`;
    return prefix.length <= 51
      ? name.startsWith(prefix)
      : name.startsWith(prefix.slice(0, 51)) && /_[0-9a-f]{12}$/.test(name);
  });
}

function sharedMcpServerNames(tools: readonly ToolDefinition[], excluded: readonly string[]) {
  const servers = new Set<string>();
  for (const tool of tools) {
    if (!mcpName.safeParse(tool.name).success || isExcludedMcp(tool, excluded)) continue;
    const server = loaderServer(tool) ?? /^mcp__(.+?)__.+$/.exec(tool.name)?.[1];
    if (server) servers.add(server);
  }
  return [...servers].sort();
}

export async function sharedMcpServers(ctx: Context, agent: Agent, settings: SettingsSource, signal: AbortSignal): Promise<string[]> {
  try {
    const tools = await resolveHostTools(ctx, agent, signal);
    try { return sharedMcpServerNames(tools.list(), settings().excludedSharedMcpServers ?? []); }
    finally { tools.dispose(); }
  } catch {
    return [];
  }
}

function guidanceText(tool: ToolDefinition) {
  const { name, guidance } = tool;
  return typeof guidance?.text === 'function' ? guidance.text([name]) : guidance?.text;
}

function findOnDemandTarget(tools: readonly ToolDefinition[], name: string, excluded: readonly string[], native: NativeTools) {
  for (const loader of tools) {
    if (isExcludedMcp(loader, excluded)) continue;
    const server = loaderServer(loader);
    if (!server) continue;
    const hint = guidanceText(loader);
    if (!hint) continue;
    const blocked = native.get(server);
    for (const line of hint.split('\n')) {
      if (!line.startsWith('- ')) continue;
      const raw = line.slice(2).split(': ', 1)[0]!;
      if (!raw || blocked?.has(raw)) continue;
      if (publicToolName(server, raw) === name) return { loader, raw };
    }
  }
}

function describeTool(tool: ToolDefinition, native: NativeTools) {
  const { name, description } = tool;
  let hint = guidanceText(tool);
  const server = loaderServer(tool);
  const duplicates = server && native.get(server);
  // DSH's loader lists raw names as "- name: summary" or "- name".
  if (hint && duplicates) {
    const lines = hint.split('\n');
    const kept = lines.filter(line => !line.startsWith('- ') || !duplicates.has(line.slice(2).split(': ', 1)[0]!));
    if (kept.length < lines.length && !kept.some(line => line.startsWith('- '))) return;
    hint = kept.join('\n');
  }
  return { name, description, guidance: hint, inputSchema: tool.parameters };
}

function brief(text: string, terms: string[]) {
  const match = terms.length && text.split('\n').find(line => terms.some(term => line.toLowerCase().includes(term)));
  const line = (match || text).replace(/\s+/g, ' ').trim();
  return line.length <= 160 ? line : Array.from(line).slice(0, 160).join('') + '…';
}

type CatalogItem = ReturnType<typeof describeTool> | Pick<SkillSummary, 'name' | 'description' | 'whenToUse'>;

function catalog(items: CatalogItem[], filters?: z.infer<typeof search>) {
  const terms = filters?.query.toLowerCase().split(/\s+/) ?? [];
  const matches = items.flatMap(detail => {
    if (!detail) return [];
    const key = detail.name.toLowerCase();
    const rest = terms.filter(term => !key.includes(term));
    const text = [detail.description, 'inputSchema' in detail ? detail.guidance : detail.whenToUse].join(' ').toLowerCase();
    if (!rest.every(term => text.includes(term))) return [];
    const rank = key === terms.join(' ') ? -2 : terms.includes(key) ? -1 : rest.length;
    return [{ detail, rest, rank }];
  });
  const start = filters?.offset ?? 0;
  const page = filters ? matches.sort((a, b) => a.rank - b.rank).slice(start, start + (filters.limit ?? defaultSearchLimit)) : matches;
  return page.map(({ detail, rest }) => {
    if (!('inputSchema' in detail) || (filters && matches.length === 1)) return detail;
    const { name, description, guidance } = detail;
    return { name, description: brief(description, rest), guidance: guidance && brief(guidance, rest) };
  });
}

const directory = z.object({ resourceBase: z.object({ kind: z.literal('directory'), path: z.string(), host: z.string().optional() }) });

// Only the host's final model projection is shareable. Canonical values can contain data removed by a policy.
async function mcpResult(ctx: Context, result: ToolExecutionResult, signal: AbortSignal) {
  const content = [];
  for (const part of result.content) {
    if (part.type === 'text') content.push({ type: 'text', text: part.text });
    else if (part.type === 'image' && !part.offloaded) {
      const image = await ctx.attachments.readImage(part.attachment, signal);
      content.push({ type: 'image', mimeType: image.ref.mediaType, data: Buffer.from(image.data).toString('base64') });
    }
  }
  return { content, ...(result.isError ? { isError: true } : {}) };
}

async function resourcePath(agent: Agent, value: unknown, path: string) {
  const base = directory.safeParse(value);
  if (!base.success || workingDirectory(agent)?.host?.(agent.session)
    || (base.data.resourceBase.host !== undefined && base.data.resourceBase.host !== agent.ctx.get('execHostPolicy')?.localAlias)
    || !isAbsolute(base.data.resourceBase.path) || isAbsolute(path) || win32.parse(path).root
    || path.includes('\0') || path.split(/[\\/]/).includes('..')) return;
  const root = await realpath(base.data.resourceBase.path);
  const target = await realpath(join(root, path));
  const rel = relative(root, target);
  if (rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) return target;
}

/** A fixed MCP catalog also works with clients that only list tools at startup. Resolve the host's catalog on every call. */
export function sharedHandler(ctx: Context, agent: Agent, granted: Sharing, settings: SettingsSource,
  kind: BuiltinExternalHarness | undefined,
  turn: () => { session: HarnessSession; signal: AbortSignal; turnId?: string } | undefined) {
  const pending = new Map<string | number, AbortController>();
  // This handler belongs to one native process. Cache settled native inventory briefly per turn; retry unsettled or failed reads.
  let native: NativeTools = new Map();
  const duplicates = new Set<string>();
  let nativeSkills = new Set<string>();
  let refreshing: Promise<void> | undefined;
  let refreshedAt = -Infinity;
  let refreshedTurn: string | undefined;
  function remember(servers: unknown[]) {
    const next: NativeTools = new Map();
    let settled = true;
    for (const entry of servers) {
      const parsed = nativeServer.safeParse(entry);
      if (!parsed.success || parsed.data.name === 'dsh-bridge') continue;
      const { name, tools } = parsed.data;
      if (tools === undefined) settled = false;
      const known = tools ? new Set(tools.filter(Boolean)) : native.get(name);
      if (known?.size) next.set(name, known);
    }
    native = next;
    duplicates.clear();
    for (const [server, names] of native) for (const name of names) duplicates.add(publicToolName(server, name));
    return settled;
  }
  async function refresh(session: HarnessSession, turnId?: string) {
    const servers = await session.listNativeMcpTools?.();
    if (remember(nativeInventory.parse(servers))) {
      refreshedAt = Date.now();
      refreshedTurn = turnId;
    } else {
      refreshedAt = -Infinity;
    }
  }
  const enabled = (group: keyof Sharing) => granted[group] && settings()[group];
  const describeEntry = (entry: (typeof entries)[number]) => {
    if (entry.name !== 'dsh_search_mcp_tools') return entry.description;
    const hostTools = agent.ctx.get('tools')?.getAll(agent) ?? [];
    const hint = serverHint(sharedMcpServerNames(hostTools, settings().excludedSharedMcpServers ?? []));
    return hint ? `${entry.description} ${hint}` : entry.description;
  };
  const available = () => entries.filter(entry => enabled(entry.group));
  return async (input: unknown, disconnected: AbortSignal) => {
    const { id, method, params = {} } = request.parse(input);
    if (id == null) {
      if (method === 'notifications/cancelled' && (typeof params.requestId === 'string' || typeof params.requestId === 'number')) pending.get(params.requestId)?.abort();
      return;
    }
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') return reply({
      protocolVersion: ['2025-11-25', '2025-06-18'].includes(String(params.protocolVersion)) ? params.protocolVersion : '2025-03-26',
      capabilities: { tools: {} }, serverInfo: { name: 'dsh-bridge', version: '1.0.0' },
      instructions: available().map(item => `${item.name} — ${describeEntry(item)}`).join('\n'),
    });
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply({ tools: available().map(entry =>
      ({ name: entry.name, description: describeEntry(entry), inputSchema: z.toJSONSchema(entry.schema, { target: 'draft-7' }) })) });
    if (method !== 'tools/call') return { jsonrpc: '2.0', id, error: { code: -32601, message: '未知 MCP 方法' } };
    const entry = entries.find(item => item.name === params.name);
    const active = turn();
    if (!entry || !active || active.signal.aborted || !enabled(entry.group)) return reply(denied());
    const args = entry.schema.safeParse(params.arguments === undefined ? {} : params.arguments);
    if (!args.success || pending.has(id)) return reply(message('工具参数无效或请求编号重复。', true));
    const cancel = new AbortController();
    pending.set(id, cancel);
    const signal = AbortSignal.any([active.signal, disconnected, cancel.signal]);
    try {
      if (entry.group === 'shareSkills') {
        if (active.session.listSkills) {
          try { nativeSkills = nativeSkillNames(kind, await active.session.listSkills()); }
          catch { /* Keep the last confirmed names for this process. */ }
        }
        if (signal.aborted || !enabled(entry.group)) return reply(denied());
        if ('name' in args.data && nativeSkills.has(args.data.name)) return reply(nativeSkillDenied());
      } else if (active.session.listNativeMcpTools) {
        const cacheFresh = active.turnId !== undefined && active.turnId === refreshedTurn && Date.now() - refreshedAt < NATIVE_CACHE_MS;
        if (!cacheFresh) {
          await (refreshing ??= refresh(active.session, active.turnId).catch(() => { refreshedAt = -Infinity; /* Keep the last confirmed inventory. */ })
            .finally(() => { refreshing = undefined; }));
          if (signal.aborted || !enabled(entry.group)) return reply(denied());
        }
      } else if (params._meta) {
        const meta = nativeMeta.safeParse(params._meta);
        if (meta.success) remember(meta.data['dsh/nativeMcpTools']);
      }
      let tools = await resolveHostTools(ctx, agent, signal);
      try {
        if (!enabled(entry.group) || signal.aborted) return reply(denied());
        const excluded: string[] = settings().excludedSharedMcpServers ?? [];
        const allowedMcp = (toolOrName: ToolDefinition | string) => {
          const name = typeof toolOrName === 'string' ? toolOrName : toolOrName.name;
          return !duplicates.has(name) && !isExcludedMcp(toolOrName, excluded);
        };
        const filters = 'query' in args.data ? { query: args.data.query, offset: args.data.offset, limit: args.data.limit } : undefined;
        if (entry.name === 'dsh_list_mcp_tools' || entry.name === 'dsh_search_mcp_tools') {
          const list = tools.list().filter(tool => mcpName.safeParse(tool.name).success && allowedMcp(tool));
          return reply(message(JSON.stringify(catalog(list.map(tool => describeTool(tool, native)), filters))));
        }
        if (entry.group === 'shareSkills' && !tools.get('skill')) return reply(denied());
        if (entry.name === 'dsh_list_skills' || entry.name === 'dsh_search_skills') {
          const skills = agent.ctx.get('skills');
          if (!skills) return reply(denied());
          const wd = workingDirectory(agent), host = wd?.host?.(agent.session);
          const cwd = host?.cwd ?? wd?.get(agent.session) ?? agent.session.header.cwd;
          const hostIsOnlyMachine = !!host && agent.ctx.get('execHostPolicy')?.canSwitchHosts(agent.session) === false;
          const lookup = { scope: agent, cwd, host: host?.id, hostIsOnlyMachine, signal };
          const list = await skills.list(lookup);
          const visible = list.filter(item => item.invocation.modelInvocable && !nativeSkills.has(item.name) && (!hostIsOnlyMachine
            || !item.resourceBase || item.resourceBase.kind === 'url' || (item.resourceBase.kind === 'directory' && item.resourceBase.host === host?.id)));
          const summaries = visible.map(({ name, description, whenToUse }) => ({ name, description, whenToUse }));
          return reply(message(JSON.stringify(filters ? catalog(summaries, filters) : summaries)));
        }
        if (!('name' in args.data)) return reply(denied());
        const { name } = args.data;
        if (entry.name === 'dsh_get_mcp_tool_schema' || entry.name === 'dsh_call_mcp_tool') {
          if (duplicates.has(name)) return reply(nativeToolDenied());
          if (isExcludedMcp(name, excluded)) return reply(excludedServerDenied());
          let tool = tools.get(name);
          if (!tool) {
            const target = findOnDemandTarget(tools.list(), name, excluded, native);
            if (target) {
              const loaded = await tools.execute(target.loader.name, { tools: [target.raw] }, 'bridge');
              if (loaded.isError) return reply(await mcpResult(ctx, loaded, signal));
              if (!enabled(entry.group) || signal.aborted) return reply(denied());
              tools.dispose();
              tools = await resolveHostTools(ctx, agent, signal);
              tool = tools.get(name);
            }
          }
          if (!tool) return reply(toolNotFound(name));
          if (isExcludedMcp(tool, excluded)) return reply(excludedServerDenied());
          const server = loaderServer(tool);
          if (entry.name === 'dsh_get_mcp_tool_schema' || server) {
            const detail = describeTool(tool, native);
            if (!detail) return reply(nativeToolDenied());
            if (entry.name === 'dsh_get_mcp_tool_schema') return reply(message(JSON.stringify(detail)));
          }
          const values: Record<string, unknown> = 'arguments' in args.data ? args.data.arguments ?? {} : {};
          if (server && Array.isArray(values.tools) && values.tools.some(raw => native.get(server)?.has(raw))) return reply(nativeToolDenied());
          const result = await tools.execute(name, values, 'bridge');
          return reply(await mcpResult(ctx, result, signal));
        }
        const loaded = await tools.execute('skill', { name }, 'bridge');
        if (loaded.isError) return reply(await mcpResult(ctx, loaded, signal));
        if (entry.name === 'dsh_load_skill') {
          const text = loaded.content.flatMap(part => part.type === 'text' ? [part.text] : []);
          const prompt = agent.ctx.get('systemPrompt');
          const cli = (await prompt?.assemble({ agent, scope: agent, signal }))?.contexts.find(item => item.name === name + ':cli');
          if (cli) text.push(cli.text);
          return reply(message(text.join('\n')));
        }
        if (!('path' in args.data) || !tools.get('read')) return reply(denied());
        const { path, offset, limit } = args.data;
        const file = await resourcePath(agent, loaded.value, path);
        if (!file || !enabled(entry.group)) return reply(message('只能读取该技能本地目录内的相对路径。', true));
        const result = await tools.execute('read', { file_path: file, offset, limit }, 'bridge');
        return reply(await mcpResult(ctx, result, signal));
      } finally { tools.dispose(); }
    } catch {
      return reply(message(signal.aborted ? '调用已取消。' : '无法读取或执行 DSH 共享能力，请检查工具、技能和权限。', true));
    } finally { pending.delete(id); }
  };
}
