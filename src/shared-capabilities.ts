import { realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep, win32 } from 'node:path';
import { z } from 'zod';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-skill';
import type {} from '@deepseek-ai/dsh-system-prompt';
import { DISCUSSION_PERMISSION, type Binding } from './bindings.js';
import type { BuiltinExternalHarness } from './contracts.js';
import { resolveHostTools } from './host-tools.js';
import type { Settings, SettingsSource } from './settings.js';
import { workingDirectory } from './working-directory.js';

type Sharing = Pick<Settings, 'shareMcpTools' | 'shareSkills'>;

export function sharingFor(settings: Settings, binding: Binding, kind: BuiltinExternalHarness | undefined, subagent = false): Sharing | undefined {
  if (!kind || binding.managedBy || binding.delegation || subagent
    || ['blocked', 'readOnly', 'read-only', 'plan', DISCUSSION_PERMISSION[kind]].includes(binding.permission ?? '')) return;
  const shareMcpTools = settings.shareMcpTools === true, shareSkills = settings.shareSkills === true;
  if (shareMcpTools || shareSkills) return { shareMcpTools, shareSkills };
}

export function sharingInstructions(sharing: Sharing): string {
  return [
    '\n\n[DSH 共享能力]',
    'dsh-bridge 共享能力会随用户设置变化，以当前工具目录为准。若工具延迟加载，先用当前 Harness 的工具搜索查找该服务或完整工具名。不要调用已移除的工具。',
    sharing.shareMcpTools && '优先使用当前 Harness 的原生 MCP。仅在确认原生服务不存在时才通过 dsh-bridge 查找和调用。原生调用失败或被拒绝时，不自动改用桥接。用 dsh_list_mcp_tools 查看当前工具、参数和按需加载说明。用 dsh_call_mcp_tool 传入完整工具名 name 和 arguments。调用 load_tools 后重新查询目录。',
    sharing.shareSkills && '任务匹配技能或以 /技能名 开头时，优先使用同名原生技能。用 dsh_list_skills 查找 DSH 技能，执行前用 dsh_load_skill 按名称加载。配套文本用 dsh_read_skill_resource 按相对路径读取。命令和脚本仍须通过当前 Harness 的授权工具执行。',
    '工具或技能不可用时如实告知，不要读取账号凭据或尝试绕过审批。',
    '[/DSH 共享能力]',
  ].filter(Boolean).join('\n');
}

const empty = z.strictObject({});
const skill = z.strictObject({ name: z.string().min(1) });
const resource = skill.extend({ path: z.string().min(1), offset: z.number().int().positive().optional(), limit: z.number().int().positive().optional() });
const mcpName = z.string().startsWith('mcp__').min(6);
const invoke = z.strictObject({ name: mcpName, arguments: z.record(z.string(), z.unknown()).optional() });
const request = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number().int()]).nullish(), method: z.string(),
  params: z.record(z.string(), z.unknown()).optional() });
const entries = [
  { group: 'shareMcpTools', name: 'dsh_list_mcp_tools', description: '列出当前会话可用的 DSH MCP 工具、输入参数和按需加载说明。', schema: empty },
  { group: 'shareMcpTools', name: 'dsh_call_mcp_tool', description: '按完整工具名和参数调用 DSH MCP 工具。加载新工具后重新查询目录。', schema: invoke },
  { group: 'shareSkills', name: 'dsh_list_skills', description: '列出当前会话中允许模型加载的 DSH 技能和简短说明。', schema: empty },
  { group: 'shareSkills', name: 'dsh_load_skill', description: '按名称加载 DSH 技能的完整指令。', schema: skill },
  { group: 'shareSkills', name: 'dsh_read_skill_resource', description: '读取 DSH 技能本机目录中的资料。path 为相对路径，offset 从第 1 行开始。', schema: resource },
] as const;

const message = (text: string, isError = false) => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) });
const denied = () => message('当前会话未开放该能力或调用已结束。', true);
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
export function sharedHandler(ctx: Context, agent: Agent, granted: Sharing, settings: SettingsSource, turn: () => AbortSignal | undefined) {
  const pending = new Map<string | number, AbortController>();
  const enabled = (group: keyof Sharing) => granted[group] && settings()[group];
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
      instructions: available().map(item => `${item.name} — ${item.description}`).join('\n'),
    });
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply({ tools: available().map(({ name, description, schema }) =>
      ({ name, description, inputSchema: z.toJSONSchema(schema, { target: 'draft-7' }) })) });
    if (method !== 'tools/call') return { jsonrpc: '2.0', id, error: { code: -32601, message: '未知 MCP 方法' } };
    const entry = entries.find(item => item.name === params.name);
    const active = turn();
    if (!entry || !active || active.aborted || !enabled(entry.group)) return reply(denied());
    const args = entry.schema.safeParse(params.arguments === undefined ? {} : params.arguments);
    if (!args.success || pending.has(id)) return reply(message('工具参数无效或请求编号重复。', true));
    const cancel = new AbortController();
    pending.set(id, cancel);
    const signal = AbortSignal.any([active, disconnected, cancel.signal]);
    try {
      const tools = await resolveHostTools(ctx, agent, signal);
      try {
        if (!enabled(entry.group) || signal.aborted) return reply(denied());
        // shortcut: prefix match can collide when one serverName is `<other>__<suffix>`; switch to server metadata once dsh-tools exposes it.
        const allowedMcp = (name: string) => !(settings().excludedSharedMcpServers ?? []).some((server: string) => name.startsWith(`mcp__${server}__`));
        if (entry.name === 'dsh_list_mcp_tools') {
          const list = tools.list().filter(tool => mcpName.safeParse(tool.name).success && allowedMcp(tool.name)).map(({ name, description, parameters, guidance }) => ({
            name, description, inputSchema: parameters, guidance: typeof guidance?.text === 'function' ? guidance.text([name]) : guidance?.text,
          }));
          return reply(message(JSON.stringify(list)));
        }
        if (entry.group === 'shareSkills' && !tools.get('skill')) return reply(denied());
        if (entry.name === 'dsh_list_skills') {
          const skills = agent.ctx.get('skills');
          if (!skills) return reply(denied());
          const wd = workingDirectory(agent), host = wd?.host?.(agent.session);
          const cwd = host?.cwd ?? wd?.get(agent.session) ?? agent.session.header.cwd;
          const hostIsOnlyMachine = !!host && agent.ctx.get('execHostPolicy')?.canSwitchHosts(agent.session) === false;
          const lookup = { scope: agent, cwd, host: host?.id, hostIsOnlyMachine, signal };
          const list = await skills.list(lookup);
          const visible = list.filter(item => item.invocation.modelInvocable && (!hostIsOnlyMachine
            || !item.resourceBase || item.resourceBase.kind === 'url' || (item.resourceBase.kind === 'directory' && item.resourceBase.host === host?.id)));
          return reply(message(JSON.stringify(visible.map(({ name, description, whenToUse }) => ({ name, description, whenToUse })))));
        }
        if (!('name' in args.data)) return reply(denied());
        const { name } = args.data;
        if (entry.name === 'dsh_call_mcp_tool') {
          if (!allowedMcp(name) || !tools.get(name)) return reply(denied());
          const values = 'arguments' in args.data ? args.data.arguments : undefined;
          const result = await tools.execute(name, values ?? {}, 'bridge');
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
