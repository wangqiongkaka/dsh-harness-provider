import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Workspace } from '@deepseek-ai/dsh-workspace';

/** DSH 0.4 moved the workspace's starting directory to its default environment. */
export function workspaceDirectory(ctx: Context, workspace: Workspace | { path: string }): string {
  if ('path' in workspace) return workspace.path;
  const registry = ctx.get('workspaceRegistry');
  if (!registry) throw new Error('目标工作区目录不可用');
  return registry.environments.mainDirectory(workspace.defaultEnvironmentId);
}

interface WorkingDirectory {
  get(session: Agent['session']): string;
  host?(session: Agent['session']): { id: string; cwd: string } | undefined;
  set(agent: Agent, path: string): Promise<string>;
}

/** Optional host capability: older deployments still run without directory switching. */
export function workingDirectory(agent: Agent): WorkingDirectory | undefined {
  return (agent.ctx as Context & { get(name: 'workingDirectory'): WorkingDirectory | undefined }).get('workingDirectory');
}
