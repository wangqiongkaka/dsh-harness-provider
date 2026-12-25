import { z } from 'zod';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { resolveHostTools } from './host-tools.js';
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
  const tools = await resolveHostTools(ctx, agent, signal);
  try {
    if (!tools.get(name)) throw new Error(teamEnabled(agent) ? `当前会话不能使用 ${name}` : '智能体团队协作未开启；请让用户在模型菜单中开启后再试');
    const result = await tools.execute(name, args, 'team');
    if (result.isError) throw new Error(result.error.message);
    return result.value;
  } finally { tools.dispose(); }
}
