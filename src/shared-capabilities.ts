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
export type McpServerSummary = { name: string; tools: string[] };
export type SharedSkillSummary = Pick<SkillSummary, 'name' | 'description' | 'whenToUse'>;

const MAX_HINT_CHARS = 600;
const MAX_INLINE_TOOLS = 8;
const MAX_SKILL_HINT_CHARS = 6_000;
const MAX_SKILL_DESC_CHARS = 250;
const MIN_SKILL_DESC_CHARS = 60;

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

function serverHint(servers: readonly (string | McpServerSummary)[]) {
  if (!servers.length) return '';
  const items = servers.map(entry => typeof entry === 'string' ? { name: entry, tools: [] } : entry);
  const format = (inline: boolean) => items.map(({ name, tools }) => {
    if (!tools.length) return name;
    return inline && tools.length <= MAX_INLINE_TOOLS ? `${name} (${tools.join(', ')})` : `${name} (${tools.length} 个工具)`;
  });
  const wrap = (parts: string[], total: number) =>
    `当前 DSH 可共享的 MCP 服务：${parts.join('、')}${parts.length < total ? ` 等 ${total} 个服务` : ''}。`;
  let formatted = format(true);
  if (wrap(formatted, items.length).length <= MAX_HINT_CHARS) return wrap(formatted, items.length);
  formatted = format(false);
  if (wrap(formatted, items.length).length <= MAX_HINT_CHARS) return wrap(formatted, items.length);
  const kept: string[] = [];
  for (const part of formatted) {
    if (kept.length > 0 && wrap([...kept, part], items.length).length > MAX_HINT_CHARS) break;
    kept.push(part);
  }
  return wrap(kept, items.length);
}

function cleanText(text: string | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const chars = Array.from(text);
  return chars.length <= maxChars ? text : chars.slice(0, Math.max(1, maxChars - 1)).join('') + '…';
}

function skillHint(skills: readonly SharedSkillSummary[]): string {
  const items = skills.flatMap(skill => {
    const name = cleanText(skill.name);
    if (!name) return [];
    const desc = cleanText(skill.description);
    const when = cleanText(skill.whenToUse);
    const combined = desc && when && !desc.includes(when) ? `${desc}（适用：${when}）` : desc || when;
    return [{ name, desc: combined }];
  });
  if (!items.length) return '';
  const fullHeader = '当前 DSH 可共享技能（任务匹配且无同名原生技能时，直接用 dsh_load_skill 加载正文）：';
  const render = (cap: number) => `${fullHeader}\n${items.map(({ name, desc }) => desc ? `- ${name}: ${truncateText(desc, cap)}` : `- ${name}`).join('\n')}`;
  const full = render(MAX_SKILL_DESC_CHARS);
  if (full.length <= MAX_SKILL_HINT_CHARS) return full;

  const withDescCount = items.filter(item => item.desc).length;
  const fixedLen = fullHeader.length + items.reduce((sum, item) => sum + 3 + item.name.length + (item.desc ? 2 : 0), 0);
  const perItem = withDescCount ? Math.floor((MAX_SKILL_HINT_CHARS - fixedLen) / withDescCount) : 0;
  if (perItem >= MIN_SKILL_DESC_CHARS) {
    const compressed = render(Math.min(MAX_SKILL_DESC_CHARS, perItem));
    if (compressed.length <= MAX_SKILL_HINT_CHARS) return compressed;
  }

  // Keep every skill name even over budget; drop trailing descriptions first (Claude Code style).
  const partialHeader = '当前 DSH 可共享技能（任务匹配且无同名原生技能时，直接用 dsh_load_skill 加载正文；未附说明项可用 dsh_search_skills 查详情）：';
  let budgetLeft = MAX_SKILL_HINT_CHARS - partialHeader.length - items.reduce((sum, item) => sum + 3 + item.name.length, 0);
  const lines = items.map(({ name, desc }) => {
    if (desc && budgetLeft > 2) {
      const clipped = truncateText(desc, MIN_SKILL_DESC_CHARS);
      if (2 + clipped.length <= budgetLeft) {
        budgetLeft -= 2 + clipped.length;
        return `- ${name}: ${clipped}`;
      }
    }
    return `- ${name}`;
  });
  return `${partialHeader}\n${lines.join('\n')}`;
}

export function sharingInstructions(sharing: Sharing, mcpServers: readonly (string | McpServerSummary)[] = [], skills: readonly SharedSkillSummary[] = [], hostTools: readonly string[] = []): string {
  return [
    '\n\n[DSH 共享能力]',
    'dsh-bridge 共享能力会随用户设置变化，以当前工具目录为准。若工具延迟加载，先用当前 Harness 的工具搜索查找该服务或完整工具名。不要调用已移除的工具。',
    sharing.shareMcpTools && `优先使用当前 Harness 的原生 MCP。仅在确认原生工具不存在时才通过 dsh-bridge 查找和调用。原生调用失败或被拒绝时，不自动改用桥接。用 dsh_search_mcp_tools 按关键词搜索（工具名和描述常为英文，可用英文短词或中英混搜，如 "pod logs 日志"；可用 server 或 +必含词 限定范围，浏览单个服务时可仅传 server 分页查看），唯一命中已含 inputSchema，无需重复取参。已知完整工具名时，直接用 dsh_get_mcp_tool_schema 单条或用 names 批量获取（按需工具会自动加载）。用 dsh_call_mcp_tool 传入完整工具名 name 和 arguments。调用 load_tools 后重新搜索。${serverHint(mcpServers)}`,
    hostTools.length > 0 && `当前 DSH 可共享的 Host 工具：${hostTools.join('、')}。当前 Harness 已有同名原生工具时优先用原生的。用 dsh_search_host_tools 按关键词搜索（不传 query 浏览全部），唯一命中已含 inputSchema；已知完整工具名时用 dsh_get_host_tool_schema 取参。用 dsh_call_host_tool 传入完整工具名 name 和 arguments。`,
    sharing.shareSkills && '任务匹配技能或以 /技能名 开头时，优先使用同名原生技能。用 dsh_search_skills 按关键词查找 DSH 技能，只返回摘要。已知技能名时直接用 dsh_load_skill 加载正文。配套文本用 dsh_read_skill_resource 按相对路径读取。命令和脚本仍须通过当前 Harness 的授权工具执行。',
    sharing.shareSkills && skillHint(skills),
    '工具或技能不可用时如实告知，不要读取账号凭据或尝试绕过审批。',
    '[/DSH 共享能力]',
  ].filter(Boolean).join('\n');
}

const skill = z.strictObject({ name: z.string().min(1) });
const resource = skill.extend({ path: z.string().min(1), offset: z.number().int().positive().optional(), limit: z.number().int().positive().optional() });
const mcpName = z.string().startsWith('mcp__').min(6);
const lookup = z.strictObject({ name: mcpName });
const schemaLookup = z.strictObject({
  name: mcpName.optional(),
  names: z.array(mcpName).min(1).max(10).optional(),
});
const nativeServer = z.object({ name: z.string().min(1), tools: z.array(z.string()).optional() });
const nativeInventory = z.array(z.unknown());
const nativeMeta = z.object({ 'dsh/nativeMcpTools': nativeInventory });
const invoke = lookup.extend({ arguments: z.record(z.string(), z.unknown()).optional() });
const defaultSearchLimit = 5;
const maxSearchLimit = 20;
const paging = z.strictObject({
  limit: z.number().int().min(1).max(maxSearchLimit).optional(),
  offset: z.number().int().nonnegative().optional(),
});
const serverFilter = z.string().trim().min(1).max(128);
const skillSearch = paging.extend({ query: z.string().trim().min(1).max(512) });
const mcpSearch = paging.extend({
  query: z.string().trim().min(1).max(512).optional(),
  server: serverFilter.optional(),
});
const hostToolName = z.string().min(1).max(64);
const hostLookup = z.strictObject({ name: hostToolName });
const hostSchemaLookup = z.strictObject({
  name: hostToolName.optional(),
  names: z.array(hostToolName).min(1).max(10).optional(),
});
const hostInvoke = hostLookup.extend({ arguments: z.record(z.string(), z.unknown()).optional() });
const hostSearch = paging.extend({ query: z.string().trim().min(1).max(512).optional() });
const request = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number().int()]).nullish(), method: z.string(),
  params: z.record(z.string(), z.unknown()).optional() });
const entries = [
  { group: 'shareMcpTools', name: 'dsh_search_mcp_tools', description: `按工具名、描述、参数和加载提示进行 BM25 检索。工具名和描述常为英文，可用英文短词或中英混搜（如 "pod logs 日志"）；+词为必含词，也可用 server 限定服务（仅浏览单个服务时可省略 query）。唯一全命中返回含 inputSchema 的完整定义，其余只返回摘要。默认每页 ${defaultSearchLimit} 项（上限 ${maxSearchLimit}），可用 offset 和 limit 分页。`, schema: mcpSearch },
  { group: 'shareMcpTools', name: 'dsh_get_mcp_tool_schema', description: '按完整工具名 name 或批量 names（最多 10 个）获取 DSH MCP 工具的说明、inputSchema 和加载提示；按需工具会自动加载。', schema: schemaLookup },
  { group: 'shareMcpTools', name: 'dsh_call_mcp_tool', description: '按完整工具名和参数调用 DSH MCP 工具；按需工具会自动加载。加载新工具后重新查询目录。', schema: invoke },
  { group: 'shareSkills', name: 'dsh_search_skills', description: `按技能名、说明和适用场景进行 BM25 检索。支持中英文分词、+必含词和部分命中兜底。只返回摘要，默认每页 ${defaultSearchLimit} 项（上限 ${maxSearchLimit}），可用 offset 和 limit 分页。`, schema: skillSearch },
  { group: 'shareSkills', name: 'dsh_load_skill', description: '按名称 name 直接加载指定 DSH 技能的完整指令。', schema: skill },
  { group: 'shareSkills', name: 'dsh_read_skill_resource', description: '读取 DSH 技能本机目录中的资料。path 为相对路径，offset 从第 1 行开始。', schema: resource },
  { group: 'shareMcpTools', host: true, name: 'dsh_search_host_tools', description: '按工具名、描述和参数进行 BM25 检索 DSH Host 工具（仅含用户列入 sharedHostTools 的工具）。不传 query 时分页浏览全部。', schema: hostSearch },
  { group: 'shareMcpTools', host: true, name: 'dsh_get_host_tool_schema', description: '按工具名 name 或批量 names（最多 10 个）获取 DSH Host 工具的说明和 inputSchema。', schema: hostSchemaLookup },
  { group: 'shareMcpTools', host: true, name: 'dsh_call_host_tool', description: '按完整工具名 name 和 arguments 调用 DSH Host 工具。', schema: hostInvoke },
] as const;

const message = (text: string, isError = false) => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) });
const denied = () => message('当前会话未开放该能力或调用已结束。', true);
const nativeToolDenied = () => message('当前会话未开放该桥接工具：当前 Harness 已提供同名原生工具，请直接使用原生工具。', true);
const nativeSkillDenied = () => message('当前会话未开放该桥接技能：当前 Harness 已提供同名原生技能，请直接使用原生技能。', true);
const excludedServerDenied = () => message('当前会话未开放该服务：该 MCP 服务已在共享设置中排除。', true);
const toolNotFound = (name: string) => message(`未找到可用的 DSH MCP 工具 "${name}"；请用 dsh_search_mcp_tools 重新搜索，或确认对应按需加载服务已连接。`, true);
const hostToolNotFound = (name: string) => message(`未找到可共享的 DSH Host 工具 "${name}"；请用 dsh_search_host_tools 重新搜索，或确认它已列入 sharedHostTools。`, true);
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

function matchesServerName(toolOrName: ToolDefinition | string, server: string) {
  if (typeof toolOrName !== 'string') {
    const loader = loaderServer(toolOrName);
    if (loader) return loader === server;
  }
  const name = typeof toolOrName === 'string' ? toolOrName : toolOrName.name;
  const prefix = `mcp__${server.replace(/[^A-Za-z0-9_-]/g, '_')}__`;
  return prefix.length <= 51
    ? name.startsWith(prefix)
    : name.startsWith(prefix.slice(0, 51)) && /_[0-9a-f]{12}$/.test(name);
}

function isExcludedMcp(toolOrName: ToolDefinition | string, excluded: readonly string[]) {
  return excluded.some(server => matchesServerName(toolOrName, server));
}

function guidanceText(tool: ToolDefinition) {
  const { name, guidance } = tool;
  return typeof guidance?.text === 'function' ? guidance.text([name]) : guidance?.text;
}

function onDemandRawNames(tool: ToolDefinition) {
  const hint = guidanceText(tool);
  if (!hint) return [];
  return hint.split('\n').flatMap(line => {
    if (!line.startsWith('- ')) return [];
    const raw = line.slice(2).split(': ', 1)[0]!;
    return raw ? [raw] : [];
  });
}

function sharedMcpServerSummaries(tools: readonly ToolDefinition[], excluded: readonly string[]): McpServerSummary[] {
  const groups = new Map<string, Set<string>>();
  for (const tool of tools) {
    if (!mcpName.safeParse(tool.name).success || isExcludedMcp(tool, excluded)) continue;
    const loader = loaderServer(tool);
    if (loader) {
      let bucket = groups.get(loader);
      if (!bucket) { bucket = new Set(); groups.set(loader, bucket); }
      const rawNames = onDemandRawNames(tool);
      for (const raw of rawNames.length ? rawNames : ['load_tools']) bucket.add(raw);
      continue;
    }
    const match = /^mcp__(.+?)__(.+)$/.exec(tool.name);
    if (!match) continue;
    const [, server, shortName] = match;
    let bucket = groups.get(server!);
    if (!bucket) { bucket = new Set(); groups.set(server!, bucket); }
    bucket.add(shortName!);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, set]) => ({ name, tools: [...set].sort() }));
}

export async function sharedMcpServers(ctx: Context, agent: Agent, settings: SettingsSource, signal: AbortSignal): Promise<McpServerSummary[]> {
  try {
    const tools = await resolveHostTools(ctx, agent, signal);
    try { return sharedMcpServerSummaries(tools.list(), settings().excludedSharedMcpServers ?? []); }
    finally { tools.dispose(); }
  } catch {
    return [];
  }
}

const EMPTY_NATIVE: NativeTools = new Map();

function hostAllowed(settings: Settings): Set<string> {
  return new Set(((settings.sharedHostTools ?? []) as readonly string[]).filter(name => !mcpName.safeParse(name).success));
}

/** Names of the Host tools an ordinary external session may call: the non-MCP `sharedHostTools` allowlist intersected with what the Agent's scope admits. */
export async function sharedHostTools(ctx: Context, agent: Agent, settings: SettingsSource, signal: AbortSignal): Promise<string[]> {
  const allowed = hostAllowed(settings());
  if (!allowed.size) return [];
  try {
    const tools = await resolveHostTools(ctx, agent, signal);
    try {
      return tools.list().filter(tool => allowed.has(tool.name)).map(tool => tool.name);
    } finally { tools.dispose(); }
  } catch {
    return [];
  }
}

async function visibleSharedSkills(agent: Agent, signal: AbortSignal, nativeSkills?: ReadonlySet<string>): Promise<SharedSkillSummary[]> {
  const skills = agent.ctx.get('skills');
  if (!skills) return [];
  const wd = workingDirectory(agent), host = wd?.host?.(agent.session);
  const cwd = host?.cwd ?? wd?.get(agent.session) ?? agent.session.header.cwd;
  const hostIsOnlyMachine = !!host && agent.ctx.get('execHostPolicy')?.canSwitchHosts(agent.session) === false;
  const list = await skills.list({ scope: agent, cwd, host: host?.id, hostIsOnlyMachine, signal });
  return list
    .filter(item => item.invocation.modelInvocable && !nativeSkills?.has(item.name) && (!hostIsOnlyMachine
      || !item.resourceBase || item.resourceBase.kind === 'url' || (item.resourceBase.kind === 'directory' && item.resourceBase.host === host?.id)))
    .map(({ name, description, whenToUse }) => ({ name, description, whenToUse }));
}

export async function sharedSkills(ctx: Context, agent: Agent, signal: AbortSignal): Promise<SharedSkillSummary[]> {
  try {
    const tools = await resolveHostTools(ctx, agent, signal);
    try { return tools.get('skill') ? await visibleSharedSkills(agent, signal) : []; }
    finally { tools.dispose(); }
  } catch {
    return [];
  }
}

function findOnDemandTarget(tools: readonly ToolDefinition[], name: string, excluded: readonly string[], native: NativeTools) {
  for (const loader of tools) {
    if (isExcludedMcp(loader, excluded)) continue;
    const server = loaderServer(loader);
    if (!server) continue;
    const blocked = native.get(server);
    for (const raw of onDemandRawNames(loader)) {
      if (blocked?.has(raw)) continue;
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

function paramText(schema: unknown): string {
  if (!schema || typeof schema !== 'object' || !('properties' in schema)) return '';
  const props = (schema as { properties?: Record<string, unknown> }).properties;
  if (!props || typeof props !== 'object') return '';
  return Object.entries(props).map(([key, value]) =>
    typeof (value as { description?: unknown })?.description === 'string'
      ? `${key} ${(value as { description: string }).description}` : key,
  ).join(' ');
}

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

/** Split CamelCase/symbols and segment non-ASCII text (such as Chinese without spaces) via Intl.Segmenter. */
function tokenize(text: string): string[] {
  const normalized = text
    .normalize('NFC')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ');
  const words = /^[a-z0-9 ]*$/.test(normalized)
    ? normalized.split(' ')
    : Array.from(wordSegmenter.segment(normalized), segment => (segment.isWordLike ? segment.segment : ''));
  return words.filter(Boolean);
}

function brief(text: string, terms: string[]) {
  const match = terms.length && text.split('\n').find(line => terms.some(term => line.toLowerCase().includes(term)));
  const line = (match || text).replace(/\s+/g, ' ').trim();
  return line.length <= 160 ? line : Array.from(line).slice(0, 160).join('') + '…';
}

type CatalogItem = ReturnType<typeof describeTool> | Pick<SkillSummary, 'name' | 'description' | 'whenToUse'>;

function catalog(items: CatalogItem[], options: { query?: string; limit: number; offset: number; expandUnique: boolean }) {
  const docs = items.flatMap((detail, index) => {
    if (!detail) return [];
    const nameLower = detail.name.toLowerCase();
    const bodyRaw = [
      detail.description,
      'inputSchema' in detail ? [detail.guidance, paramText(detail.inputSchema)].filter(Boolean).join(' ') : detail.whenToUse,
    ].filter(Boolean).join(' ');
    const fullLower = `${nameLower} ${bodyRaw.toLowerCase()}`;
    const nameTokens = new Set(tokenize(detail.name));
    const bodyTokens = tokenize(bodyRaw);
    const bodyFreq = new Map<string, number>();
    for (const token of bodyTokens) bodyFreq.set(token, (bodyFreq.get(token) ?? 0) + 1);
    return [{ detail, index, nameLower, fullLower, nameTokens, bodyFreq, bodyLen: bodyTokens.length }];
  });

  const rawTerms = options.query ? options.query.trim().toLowerCase().split(/\s+/).filter(Boolean) : [];
  const required: string[] = [];
  const optional: string[] = [];
  for (const term of rawTerms) {
    if (term.startsWith('+') && term.length > 1) required.push(term.slice(1));
    else if (term.startsWith('mcp__')) required.push(term);
    else optional.push(term);
  }

  const termMatches = (doc: (typeof docs)[number], term: string) => {
    if (term.startsWith('mcp__')) return doc.nameLower.includes(term);
    if (doc.fullLower.includes(term)) return true;
    const toks = tokenize(term);
    return toks.length > 0 && toks.every(tok => doc.nameTokens.has(tok) || doc.bodyFreq.has(tok) || doc.fullLower.includes(tok));
  };

  const filtered = required.length ? docs.filter(doc => required.every(term => termMatches(doc, term))) : docs;
  let ranked: Array<{ detail: NonNullable<CatalogItem>; allMatched: boolean }>;
  const highlightTerms = [...new Set([...required, ...optional].flatMap(t => [t, ...tokenize(t)]))];

  if (!optional.length) {
    ranked = filtered.map(doc => ({ detail: doc.detail, allMatched: true }));
  } else {
    const bm25Terms = [...new Set(optional.flatMap(tokenize))];
    const totalDocs = filtered.length || 1;
    const avgLen = filtered.reduce((sum, doc) => sum + doc.bodyLen, 0) / totalDocs || 1;
    const idf = new Map<string, number>();
    for (const tok of bm25Terms) {
      const df = filtered.filter(doc => doc.nameTokens.has(tok) || doc.bodyFreq.has(tok) || doc.fullLower.includes(tok)).length;
      idf.set(tok, Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5)));
    }
    const K1 = 1.2, B = 0.75, NAME_WEIGHT = 3;
    const phrase = optional.join(' ');
    const scored = filtered.flatMap(doc => {
      const matchedCount = optional.filter(term => termMatches(doc, term)).length;
      let score = 0;
      for (const tok of bm25Terms) {
        const tf = doc.bodyFreq.get(tok) ?? 0;
        const inName = doc.nameTokens.has(tok);
        let weight = (inName ? NAME_WEIGHT : 0) + (tf > 0 ? (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * doc.bodyLen / avgLen)) : 0);
        if (weight === 0 && doc.fullLower.includes(tok)) weight = 0.5;
        score += (idf.get(tok) ?? 0) * weight;
      }
      if (matchedCount === 0 && score === 0) return [];
      const exact = doc.nameLower === phrase ? 2 : optional.includes(doc.nameLower) ? 1 : 0;
      const nameHits = optional.filter(term => doc.nameLower.includes(term) || tokenize(term).every(tok => doc.nameTokens.has(tok))).length;
      return [{ detail: doc.detail, index: doc.index, allMatched: matchedCount === optional.length, exact, matchedCount, nameHits, score }];
    });
    const fullMatches = scored.filter(item => item.allMatched);
    const pool = fullMatches.length ? fullMatches : scored;
    pool.sort((a, b) => b.exact - a.exact || b.matchedCount - a.matchedCount || b.nameHits - a.nameHits || b.score - a.score || a.index - b.index);
    ranked = pool;
  }

  const page = ranked.slice(options.offset, options.offset + options.limit);
  const itemsOut = page.map(({ detail, allMatched }) => {
    if (!('inputSchema' in detail) || (options.expandUnique && ranked.length === 1 && allMatched)) return detail;
    const { name, description, guidance } = detail;
    const rest = highlightTerms.filter(term => !name.toLowerCase().includes(term));
    return { name, description: brief(description, rest), guidance: guidance && brief(guidance, rest) };
  });
  return { items: itemsOut, total: ranked.length };
}

function pagedMessage(items: unknown[], total: number, start: number, searchTool: string) {
  const content = [{ type: 'text', text: JSON.stringify(items) }];
  if (total > start + items.length) {
    const next = start + items.length;
    const range = items.length ? `第 ${start + 1}-${next} 项` : `第 ${start + 1} 项起无结果`;
    content.push({ type: 'text', text: `共 ${total} 项，当前返回${range}，可用 offset=${next} 翻页或用 ${searchTool} 搜索。` });
  }
  return { content };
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
  const safeGetAll = () => {
    try { return agent.ctx.get('tools')?.getAll(agent) ?? []; }
    catch { return []; }
  };
  const hostToolNames = () => {
    const allowed = hostAllowed(settings());
    if (!allowed.size) return [];
    return safeGetAll().flatMap(tool => allowed.has(tool.name) ? [tool.name] : []);
  };
  const describeEntry = (entry: (typeof entries)[number]) => {
    if (entry.name === 'dsh_search_host_tools') {
      const names = hostToolNames();
      return names.length ? `${entry.description} 当前 DSH 可共享的 Host 工具：${names.join('、')}。` : entry.description;
    }
    if (entry.name !== 'dsh_search_mcp_tools') return entry.description;
    const hint = serverHint(sharedMcpServerSummaries(safeGetAll(), settings().excludedSharedMcpServers ?? []));
    return hint ? `${entry.description} ${hint}` : entry.description;
  };
  const available = () => {
    const hasHost = hostAllowed(settings()).size > 0;
    return entries.filter(entry => enabled(entry.group) && (!('host' in entry) || hasHost));
  };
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
    const data = args.data as { name?: string; names?: string[]; query?: string; server?: string; limit?: number; offset?: number; arguments?: Record<string, unknown>; path?: string };
    if (((entry.name === 'dsh_get_mcp_tool_schema' || entry.name === 'dsh_get_host_tool_schema') && Boolean(data.name) === Boolean(data.names))
      || (entry.name === 'dsh_search_mcp_tools' && !data.query && !data.server)) {
      return reply(message('工具参数无效或请求编号重复。', true));
    }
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
        if (data.name && nativeSkills.has(data.name)) return reply(nativeSkillDenied());
      } else if (!('host' in entry) && active.session.listNativeMcpTools) {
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
        if ('host' in entry) {
          // The allowlist is the grant: only listed non-MCP names that the Agent's scope admits are discoverable or callable.
          const allowed = hostAllowed(settings());
          const shared = tools.list().filter(tool => allowed.has(tool.name));
          const find = (name: string | undefined) => shared.find(tool => tool.name === name);
          if (entry.name === 'dsh_search_host_tools') {
            const offset = data.offset ?? 0;
            const limit = data.limit ?? defaultSearchLimit;
            const result = catalog(shared.map(tool => describeTool(tool, EMPTY_NATIVE)), { query: data.query, limit, offset, expandUnique: true });
            return reply(pagedMessage(result.items, result.total, offset, 'dsh_search_host_tools'));
          }
          if (entry.name === 'dsh_get_host_tool_schema') {
            if (data.names) {
              const out = data.names.map(name => {
                const tool = find(name);
                return (tool && describeTool(tool, EMPTY_NATIVE)) ?? { name, error: hostToolNotFound(name).content[0]!.text };
              });
              return reply(message(JSON.stringify(out), out.every(item => 'error' in item)));
            }
            const tool = find(data.name);
            const detail = tool && describeTool(tool, EMPTY_NATIVE);
            return detail ? reply(message(JSON.stringify(detail))) : reply(hostToolNotFound(data.name ?? ''));
          }
          const tool = find(data.name);
          if (!tool) return reply(hostToolNotFound(data.name ?? ''));
          return reply(await mcpResult(ctx, await tools.execute(tool.name, data.arguments ?? {}, 'bridge'), signal));
        }
        const excluded: string[] = settings().excludedSharedMcpServers ?? [];
        const allowedMcp = (toolOrName: ToolDefinition | string) => {
          const name = typeof toolOrName === 'string' ? toolOrName : toolOrName.name;
          return !duplicates.has(name) && !isExcludedMcp(toolOrName, excluded);
        };
        if (entry.name === 'dsh_search_mcp_tools') {
          const offset = data.offset ?? 0;
          const limit = data.limit ?? defaultSearchLimit;
          const list = tools.list().filter(tool => mcpName.safeParse(tool.name).success && allowedMcp(tool) && (!data.server || matchesServerName(tool, data.server)));
          const result = catalog(list.map(tool => describeTool(tool, native)), { query: data.query, limit, offset, expandUnique: true });
          return reply(pagedMessage(result.items, result.total, offset, 'dsh_search_mcp_tools'));
        }
        if (entry.group === 'shareSkills' && !tools.get('skill')) return reply(denied());
        if (entry.name === 'dsh_search_skills') {
          if (!agent.ctx.get('skills')) return reply(denied());
          const summaries = await visibleSharedSkills(agent, signal, nativeSkills);
          const offset = data.offset ?? 0;
          const limit = data.limit ?? defaultSearchLimit;
          const result = catalog(summaries, { query: data.query, limit, offset, expandUnique: false });
          return reply(pagedMessage(result.items, result.total, offset, 'dsh_search_skills'));
        }
        const resolveMcpTool = async (targetName: string): Promise<{ ok: true; tool: ToolDefinition; detail?: ReturnType<typeof describeTool> } | { ok: false; error: ReturnType<typeof message> | Awaited<ReturnType<typeof mcpResult>> }> => {
          if (duplicates.has(targetName)) return { ok: false, error: nativeToolDenied() };
          if (isExcludedMcp(targetName, excluded)) return { ok: false, error: excludedServerDenied() };
          let tool = tools.get(targetName);
          if (!tool) {
            const target = findOnDemandTarget(tools.list(), targetName, excluded, native);
            if (target) {
              const loaded = await tools.execute(target.loader.name, { tools: [target.raw] }, 'bridge');
              if (loaded.isError) return { ok: false, error: await mcpResult(ctx, loaded, signal) };
              if (!enabled(entry.group) || signal.aborted) return { ok: false, error: denied() };
              tools.dispose();
              tools = await resolveHostTools(ctx, agent, signal);
              tool = tools.get(targetName);
            }
          }
          if (!tool) return { ok: false, error: toolNotFound(targetName) };
          if (isExcludedMcp(tool, excluded)) return { ok: false, error: excludedServerDenied() };
          const server = loaderServer(tool);
          if (entry.name === 'dsh_get_mcp_tool_schema' || server) {
            const detail = describeTool(tool, native);
            if (!detail) return { ok: false, error: nativeToolDenied() };
            return { ok: true, tool, detail };
          }
          return { ok: true, tool };
        };
        if (entry.name === 'dsh_get_mcp_tool_schema') {
          if (data.names) {
            const unique = [...new Set(data.names)];
            const out: unknown[] = [];
            let okCount = 0;
            for (const itemName of unique) {
              const resolved = await resolveMcpTool(itemName);
              if (resolved.ok && resolved.detail) { okCount++; out.push(resolved.detail); }
              else out.push({ name: itemName, error: resolved.ok ? toolNotFound(itemName).content[0]!.text : resolved.error.content.map(p => 'text' in p ? p.text : '').join('\n') });
            }
            return reply(message(JSON.stringify(out), okCount === 0));
          }
          if (!data.name) return reply(denied());
          const resolved = await resolveMcpTool(data.name);
          if (!resolved.ok || !resolved.detail) return reply(resolved.ok ? toolNotFound(data.name) : resolved.error);
          return reply(message(JSON.stringify(resolved.detail)));
        }
        if (!data.name) return reply(denied());
        const { name } = data;
        if (entry.name === 'dsh_call_mcp_tool') {
          const resolved = await resolveMcpTool(name);
          if (!resolved.ok) return reply(resolved.error);
          const server = loaderServer(resolved.tool);
          const values: Record<string, unknown> = data.arguments ?? {};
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
        if (!data.path || !tools.get('read')) return reply(denied());
        const file = await resourcePath(agent, loaded.value, data.path);
        if (!file || !enabled(entry.group)) return reply(message('只能读取该技能本地目录内的相对路径。', true));
        const result = await tools.execute('read', { file_path: file, offset: data.offset, limit: data.limit }, 'bridge');
        return reply(await mcpResult(ctx, result, signal));
      } finally { tools.dispose(); }
    } catch {
      return reply(message(signal.aborted ? '调用已取消。' : '无法读取或执行 DSH 共享能力，请检查工具、技能和权限。', true));
    } finally { pending.delete(id); }
  };
}
