import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-agent-team';
import { modelPick, selection } from './remote.js';

/** The plugin's own step tool: start a continuable teammate on any Harness, DSH native included. */
export const TEAMMATE_TOOL = 'harness_teammate';
/** What an external Harness member may run on the Team through the session CLI, under its own Agent. */
export const TEAM_TOOLS = [TEAMMATE_TOOL, 'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'list_agents', 'send_message'] as const;
export const teamRequest = z.object({ tool: z.enum(TEAM_TOOLS), arguments: z.record(z.string(), z.unknown()).default({}) }).strict();
export const teammateRequest = z.object({
  harness: selection, task: z.string().trim().min(1).max(64_000),
  name: z.string().trim().regex(/^[a-z][a-z0-9_-]{0,31}$/, '名称只能用小写字母、数字、- 和 _，并以字母开头').optional(),
  // Teammates are no longer read-only: a Lead following older instructions is told so rather than getting a writable one silently.
  readOnly: z.never({ error: '队友不再区分只读，readOnly 已取消；队友按设置中该 Harness 的权限启动，只需调研或评审时请在 task 中写明不要修改文件' }).optional(),
  worktree: z.boolean().optional(),
}).extend(modelPick.shape).strict();

/** Worktree teammates (and read-only ones started by earlier versions) carry delegation metadata, keyed like this, to reuse its locks; they are not delegations. */
export const TEAMMATE_REQUEST_PREFIX = 'team:';

export function teamEnabled(agent: Agent): boolean {
  // A child resumed without a live root has no Team mode to read.
  try { return agent.ctx.get('agentTeams')?.isEnabled(agent) ?? false; } catch { return false; }
}

/** Added after a Team member's turn input; the Team mode can change mid-session, while launch instructions cannot. */
export const TEAM_HINT = '\n\n[DSH 智能体团队协作已开启：可按 DSH 会话能力中的 team 命令派出队友、使用共享任务板和发送消息]';

/**
 * Run one Team tool for an external Harness member exactly as its DSH model step would: the step-time admission decides
 * (Team tools exist only while the root's Team mode is on), then the host's dispatch runs it with its policy and guards.
 */
export async function runTeamTool(ctx: Context, agent: Agent, name: (typeof TEAM_TOOLS)[number], args: unknown, signal: AbortSignal): Promise<unknown> {
  const tools = agent.ctx.get('tools');
  if (!tools) throw new Error('DSH 工具服务不可用');
  // Hosts with step-time conditions admit per step; older ones keep per-Agent registrations that `get` already scopes.
  const resolver = tools as unknown as { resolve?(context: unknown): Promise<{ view(scope: Agent): ReadonlyMap<string, ToolDefinition>; dispose(): void }> };
  type Selection = { provider: string; model: string };
  const state = ctx.get('sessionProjections')?.stateOf(agent.session, 'modelSelection') as { pending: Selection | null; lastUsed: Selection | null } | undefined;
  const selection = state?.pending ?? state?.lastUsed ?? ctx.get('agentDefaultModel')?.currentSelection();
  const toolSet = await resolver.resolve?.({ agent, modelSelection: selection ?? { provider: '', model: '' }, signal });
  try {
    const tool = toolSet ? toolSet.view(agent).get(name) : tools.get(name, agent);
    if (!tool) throw new Error(teamEnabled(agent) ? `当前会话不能使用 ${name}` : '智能体团队协作未开启；请让用户在模型菜单中开启后再试');
    // Through the host's own dispatch, so pre-execute policy, approval and guards apply as they do to a DSH member's call.
    // The admitted set goes along: a host that admits per step runs no conditional tool (every Team tool is one) without it.
    const batch = await tools.execute({ calls: [{ type: 'tool-call', id: ToolCallId(`harness-team-${randomUUID()}`), name, arguments: JSON.stringify(args) }], signal, agent,
      ...(toolSet ? { toolSet } : {}) } as Parameters<typeof tools.execute>[0]);
    const result = batch.results[0]!.result;
    if (result.isError) throw new Error(result.error.message);
    return result.value;
  } finally { toolSet?.dispose(); }
}
