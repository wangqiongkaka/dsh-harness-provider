import { randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';

/** Use the same Agent scope, step admission and policy pipeline for discovery and dispatch. */
export async function resolveHostTools(ctx: Context, agent: Agent, signal: AbortSignal) {
  const tools = agent.ctx.get('tools');
  if (!tools) throw new Error('DSH 工具服务不可用');
  // Hosts with step-time conditions admit per step; older ones keep per-Agent registrations that `get` already scopes.
  const resolver = tools as unknown as { resolve?(context: unknown): Promise<{ view(scope: Agent): ReadonlyMap<string, ToolDefinition>; dispose(): void }> };
  type Selection = { provider: string; model: string };
  const state = ctx.get('sessionProjections')?.stateOf(agent.session, 'modelSelection') as { pending: Selection | null; lastUsed: Selection | null } | undefined;
  const selection = state?.pending ?? state?.lastUsed ?? ctx.get('agentDefaultModel')?.currentSelection();
  const toolSet = await resolver.resolve?.({ agent, modelSelection: selection ?? { provider: '', model: '' }, signal });
  return {
    get: (name: string) => toolSet ? toolSet.view(agent).get(name) : tools.get(name, agent),
    list: () => toolSet ? [...toolSet.view(agent).values()] : tools.getAll(agent),
    async execute(name: string, args: unknown, source: 'team' | 'bridge') {
      signal.throwIfAborted();
      const batch = await tools.execute({ calls: [{ type: 'tool-call', id: ToolCallId(`harness-${source}-${randomUUID()}`), name, arguments: JSON.stringify(args) }], signal, agent,
        ...(toolSet ? { toolSet } : {}) } as Parameters<typeof tools.execute>[0]);
      return batch.results[0]!.result;
    },
    dispose: () => toolSet?.dispose(),
  };
}
