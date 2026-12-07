import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { readdir, realpath, stat } from 'node:fs/promises';
import { Context } from '@deepseek-ai/cordis';
import { TypertRemoteService, RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { SessionId } from '@deepseek-ai/dsh-session';
import { createSystemMessage, createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm';
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { brandString } from '@deepseek-ai/dsh-brand';
import type {} from '@deepseek-ai/dsh-user-questions';
import type {} from '@deepseek-ai/dsh-typert-registry';
import { stagedAttachment } from './media.js';
import type { HarnessAdapter, HarnessAuthStatus, HarnessInspection, HarnessMeta, ManagedSession, BuiltinExternalHarness } from './contracts.js';
import type {} from '@deepseek-ai/dsh-session-projection';
import type {} from '@deepseek-ai/dsh-settings';
import type {} from '@deepseek-ai/dsh-credentials';
import type {} from '@deepseek-ai/dsh-deepseek-account';
import hostPackage from '@deepseek-ai/dsh-agent/package.json' with { type: 'json' };
import type {} from '@deepseek-ai/dsh-permission-presets';
import type {} from '@deepseek-ai/dsh-shell';
import type {} from '@deepseek-ai/dsh-workspace';
import type {} from '@deepseek-ai/dsh-attachment';
import type {} from '@deepseek-ai/dsh-client-file-upload';
import type { FileUploadReceiptId } from '@deepseek-ai/dsh-client-file-upload/types';
import type {} from '@deepseek-ai/dsh-session-title';
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types';
import type {} from '@deepseek-ai/dsh-subagent';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-session-query';
import type {} from '@deepseek-ai/dsh-commands';
import type { CommandDescriptor, CommandExecution, CommandSubmitAttachment } from '@deepseek-ai/dsh-commands/types';
import type {} from '@deepseek-ai/dsh-session-reference';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import type { HarnessPlugin, HarnessSession, HarnessSubagent, HostCommand } from './contracts.js';
import { BUILTIN_EXTERNAL_HARNESSES, isFullAccessOnly, harnessModelRefSchema, harnessThinkingOptionIdSchema, harnessPermissionModeIdSchema, supportsModelConfig, type HarnessAccountSnapshot } from './contracts.js';
import { z } from 'zod';
import { Bindings, DISCUSSION_PERMISSION, rememberedDefaults, type Binding, type RememberedHarnessDefaults, type StashedHarness } from './bindings.js';
import { AcpAdapter, SUBAGENT_ENTRY_LIMIT, SUBAGENT_LIMIT, SUBAGENT_OUTPUT_LIMIT, modelValue } from './acp-adapter.js';
import { antigravityProfile, applyCustomEnv, claudeProfile, codexProfile, opencodeProfile, piProfile } from './acp-profiles.js';
import { ClaudeDshModels, isDshModel, dshModelRoute } from './claude-dsh-models.js';
import { ComateModels, fetchComateModelMetadata } from './comate-models.js';
import { DshRunner, linkedDirectories, linkedWorkspaces, unwrap } from './dsh-runner.js';
import { QueuedTurns } from './queued-turns.js';
import { fetchNativeQuota, fetchReclaudeSeat, nativeQuotaRoute, parseAccountBalance, type NativeRoute, type Quota, type QuotaWindow } from './native-quota.js';
import { findDuccLoginCredentials, findDuccCredentials, findDucxCredentials, fetchOneApiQuota, fetchOneApiModelMetadata, parseOneApiModelMetadata, type OneApiCredentials, type OneApiModelMetadata } from './oneapi-quota.js';
import { reclaudeOrgId, resolveClaudeExecutable } from './claude-sdk.js';
import { address, contribution, quotaRequest, selectRequest, modelPick, modelRequest, modelsRequest, dispatchModelsRequest, thinkingRequest, permissionRequest, configRequest, linkRequest, directoriesRequest, secretAnswerRequest, recoveryRequest, harnessesRequest, editRequest, delegateFromUserRequest, startDiscussionFromUserRequest, SETTINGS_ENTRY, updateSettingsRequest } from './remote.js';
import { DelegationBridge, delegationRequest, delegationReadRequest, discussionRequest, renameRequest, directoryRequest } from './delegation.js';
import { completionProjection } from './completion-projection.js';
import { TEAMMATE_REQUEST_PREFIX, TEAMMATE_TOOL, runTeamTool, teamEnabled, teamRequest, teammateRequest } from './team.js';
import { workingDirectory } from './working-directory.js';
import { createWorktree, mergeWorktree, removeWorktree, worktreeChanged } from './worktree.js';
import { Config, defaultSettings, normalizeCustomHarnesses, settingsOf, type SettingsSource } from './settings.js';
import { applyRestore, previewRestore, repository, restoreDiff, restorePosition, type RestorePlan } from './checkpoints.js';
import { confirmRewindRequest, rewindRequest } from './remote.js';

/** DSH commands a Harness session keeps: the row stays DSH's, the work runs on the Harness's own command or mode. */
const HARNESS_COMMANDS = new Set(['goal', 'plan', 'compact', 'clear']);
const managedSelection = modelPick.extend({ fast: z.boolean().optional() }).strict();
const CLEAR_COMMAND: CommandDescriptor = { name: 'clear', description: 'Clear the Harness context' };
const SWITCH_NOTICE_SUMMARY = 'Harness 已切换';
const REWIND_NOTICE_SUMMARIES = new Set(['对话已回滚', '消息已编辑', '文件与对话已恢复']);
/** Events belonging to the real dialogue rather than Harness switch notices or session setting metadata. */
const isConversationEvent = (event: SessionEvent): boolean => {
  if (event.type === 'turn/start' || event.type === 'turn/end') return true;
  if (event.type !== 'user/message') return false;
  const source = event.data.source as { kind?: string; form?: string; summary?: string };
  return source.kind === 'user' || (source.kind === 'dsh-harness-provider' && source.form === 'notice' && REWIND_NOTICE_SUMMARIES.has(source.summary ?? ''));
};
const conversationAnchor = (events: readonly SessionEvent[]): number => {
  for (let i = events.length - 1; i >= 0; i--) if (isConversationEvent(events[i]!)) return events[i]!.seq;
  return -1;
};

export const inject = ['sessionController', 'sessions', 'agents', 'typert', 'userQuestions', 'attachments', 'fileUploads'];
export { Config };
declare module '@deepseek-ai/cordis' { interface Context { harness: HarnessService } }

/** Standalone DSH entry: no replacement of the original client/plugin row. The Loader hands over `Config`-parsed options. */
export async function apply(ctx: Context, config: ReturnType<typeof Config> = Config({})): Promise<void> {
  ctx.inject(['llm'], scope => {
    scope.inject(['sessionProjections'], ctx => { ctx.sessionProjections.register(completionProjection); });
    const settings = settingsOf(config);
    const environment = { ...process.env };
    const dshModels = new ClaudeDshModels(scope.llm, scope.attachments);
    const adapters: Record<string, HarnessAdapter> = {
      antigravity: new AcpAdapter({ profile: antigravityProfile(settings, environment), environment }),
      pi: new AcpAdapter({ profile: piProfile(settings, environment, dshModels), environment }),
      opencode: new AcpAdapter({ profile: opencodeProfile(settings, environment, dshModels), environment }),
      codex: new AcpAdapter({ profile: codexProfile({ environment, settings, dshModels }), environment }),
      'claude-code': new AcpAdapter({ profile: claudeProfile({ environment, settings, dshModels }), environment }),
    };
    const metadata: Record<string, ExternalHarnessMetadata> = { ...BUILTIN_HARNESS_METADATA };
    for (const entry of normalizeCustomHarnesses(config.customHarnesses)) {
      // One OneAPI account per device: an idle engine falls back to Ducc's saved login.
      const credentials = entry.kind === 'codex' ? async () => await findDucxCredentials() ?? findDuccLoginCredentials()
        : async () => await findDuccCredentials() ?? findDuccLoginCredentials();
      const oneApiQuota = entry.oneApiQuota ? { credentials } : undefined;
      const apiKey = entry.reclaudeApiKey;
      const seatQuota = apiKey && entry.kind === 'claude-code' ? async () => {
        const env = applyCustomEnv(environment, entry.env);
        let executable: string | undefined;
        try { executable = resolveClaudeExecutable(env, entry.command); } catch { /* No CLI: the server's current org stands in. */ }
        return fetchReclaudeSeat(apiKey, executable ? await reclaudeOrgId(executable, env) : undefined);
      } : undefined;
      const comateModels = (entry.id === 'ducx' && entry.kind === 'codex') || (entry.id === 'ducc' && entry.kind === 'claude-code')
        ? new ComateModels(credentials, () => settings().catalogCacheSeconds) : undefined;
      const options = { comateModels, harnessId: entry.id, command: entry.command, configDir: entry.configDir, args: entry.args, env: entry.env, isolated: true, environment, settings,
        dshModels, dshModelsEnabled: () => entry.dshModels, oneApiQuota };
      adapters[entry.id] = new AcpAdapter({ profile: entry.kind === 'codex' ? codexProfile(options) : claudeProfile(options), environment });
      metadata[entry.id] = { label: entry.label, kind: entry.kind, dshModels: entry.dshModels, oneApiQuota, seatQuota,
        ...(comateModels ? { modelMetadata: async (cwd: string) => parseOneApiModelMetadata({ success: true, data: await comateModels.models(entry.kind, cwd) }) } : {}) };
    }
    new HarnessService(scope, resolve(config.root ?? resolve(process.env.DSH_HOME ?? resolve(homedir(), '.dsh'), 'harness-plugin')), adapters, settings, metadata);
    // The plugin ships its own Settings page, so DSH need not build one from the schema; without Settings it runs unchanged.
    scope.inject(['settings'], ctx => { ctx.effect(() => ctx.settings.configure({ auto: false }, scope.fiber), 'harness: settings page policy'); });
  });
}

type Ready = Extract<HarnessInspection, { status: 'ready' }>;
/**
 * Whether two reports name one login. One login is reported with more or fewer fields depending on the source, so only the
 * field that identifies each kind counts (claude-agent-acp dist/auth-status.js `sameIdentity`).
 */
const sameLogin = (a: HarnessAuthStatus, b: HarnessAuthStatus): boolean => a.kind === b.kind
  && (a.kind === 'account' ? (a.account?.email ?? '') === (b.account?.email ?? '') : a.kind !== 'api_key' || a.detail === b.detail);
type DiscussionResult = { peerReview: boolean; participants: Array<{ sessionId: string; harness: Binding['harness'] | 'dsh'; role?: string; task: string; status: string; text: string }> };

const userMessageAt = (events: readonly SessionEvent[], rpcId: string) => events.findIndex(event =>
  event.type === 'user/message' && event.data.source.kind === 'user' && 'rpcId' in event.data.source && event.data.source.rpcId === rpcId);

/** Edited turns remain in DSH's append-only log, but no longer belong to the visible conversation. */
function supersededTurns(events: readonly SessionEvent[]): number[] {
  const starts: Array<{ seq: number; turn: number }> = [], hidden = new Set<number>();
  for (const event of events) {
    if (event.type === 'turn/start') starts.push({ seq: event.seq, turn: event.data.turn });
    if (event.type !== 'user/message') continue;
    const source = event.data?.source as { kind?: string; form?: string; summary?: string; rewindFromSeq?: number } | undefined;
    if (source?.kind !== 'dsh-harness-provider' || source.form !== 'notice' || !['消息已编辑', '文件与对话已恢复'].includes(source.summary ?? '') || source.rewindFromSeq === undefined) continue;
    for (const start of starts) if (start.seq >= source.rewindFromSeq) hidden.add(start.turn);
  }
  return [...hidden];
}

/** Replaces a Service method for the scope's lifetime; a later plugin's replacement is left intact on dispose. */
function override<T extends object, K extends keyof T>(scope: Context, target: T, key: K, replacement: T[K], label: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  scope.effect(() => {
    target[key] = replacement;
    return () => {
      if (Object.getOwnPropertyDescriptor(target, key)?.value !== replacement) return;
      if (descriptor) Object.defineProperty(target, key, descriptor); else Reflect.deleteProperty(target, key);
    };
  }, label);
}

// DSH native sandbox mode -> the Harness permission mode it most closely matches, so switching Harness keeps the
// permission the user already picked. Claude Code has no sandbox tiers; read-only plans, workspace-write falls to its default.
const NATIVE_PERMISSION_MODES: Record<BuiltinExternalHarness, Record<string, string>> = {
  antigravity: { 'read-only': 'plan', 'danger-full-access': 'bypassPermissions' },
  pi: { 'danger-full-access': 'default' },
  opencode: { 'read-only': 'plan', 'danger-full-access': 'default' },
  codex: { 'read-only': 'read-only', 'workspace-write': 'agent', 'danger-full-access': 'agent-full-access' },
  'claude-code': { 'read-only': 'plan', 'danger-full-access': 'bypassPermissions' },
};
/** Full access on either side maps to full access on the other. */
const FULL_ACCESS: Record<BuiltinExternalHarness, string> = { antigravity: 'bypassPermissions', pi: 'default', opencode: 'default', codex: 'agent-full-access', 'claude-code': 'bypassPermissions' };
const AUTOMATIC_PERMISSION: Record<BuiltinExternalHarness, string> = { antigravity: 'auto', pi: 'auto-read', opencode: 'auto-read', codex: 'agent', 'claude-code': 'auto' };
/** Each Harness's mode that asks before acting. */
const MANUAL_PERMISSION: Record<BuiltinExternalHarness, string> = { antigravity: 'default', pi: 'ask', opencode: 'ask', codex: 'read-only', 'claude-code': 'default' };
export interface ExternalHarnessMetadata {
  label: string;
  kind: BuiltinExternalHarness;
  dshModels?: boolean;
  oneApiQuota?: { credentials(): Promise<OneApiCredentials | null> };
  /** reclaude's carpool seat window, fetched apart from the CLI's plan windows (its pushes never carry it). */
  seatQuota?(): Promise<QuotaWindow | null>;
  modelMetadata?(cwd: string): Promise<OneApiModelMetadata>;
}
const BUILTIN_HARNESS_METADATA: Record<BuiltinExternalHarness, ExternalHarnessMetadata> = {
  codex: { label: 'Codex', kind: 'codex', dshModels: true },
  'claude-code': { label: 'Claude Code', kind: 'claude-code', dshModels: true },
  antigravity: { label: 'Antigravity', kind: 'antigravity' },
  pi: { label: 'Pi', kind: 'pi', dshModels: true },
  opencode: { label: 'OpenCode', kind: 'opencode', dshModels: true },
};
function redactCustomHarnessEnv(layer: unknown): unknown {
  if (!layer || typeof layer !== 'object' || Array.isArray(layer)) return layer;
  const copy = { ...(layer as Record<string, unknown>) };
  if (Array.isArray(copy.customHarnesses)) {
    copy.customHarnesses = copy.customHarnesses.map(entry => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const { env: _env, reclaudeApiKey: _key, ...rest } = entry as Record<string, unknown>;
      return rest;
    });
  }
  return copy;
}

/**
 * One DSH child session as a sidebar subagent: its first prompt is the task, its messages, reasoning and tool calls the
 * entries. Timing follows the last turn, which is also what its status describes; `createdAt` is the fallback for a log
 * that could not be read.
 */
export function nativeSubagent(child: { id: string; parentId: string | null; label?: string | undefined; running: boolean; createdAt?: number | undefined }, events: readonly SessionEvent[]): HarnessSubagent {
  const entries: HarnessSubagent['entries'] = [], tools = new Map<string, Extract<HarnessSubagent['entries'][number], { kind: 'tool' }>>();
  let task: string | null = null, end: string | undefined, started: number | undefined, updated: number | undefined, ended: number | undefined;
  const textOf = (blocks: readonly { type: string; text?: unknown }[]) => blocks.flatMap(block => block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n');
  for (const event of events) {
    if (typeof event.time === 'number') updated = event.time;
    if (event.type === 'user/message' && task === null) task = textOf(event.data.content).trim() || null;
    else if (event.type === 'assistant/message') for (const block of event.data.message.content) {
      if ((block.type === 'text' || block.type === 'reasoning') && 'text' in block && typeof block.text === 'string' && block.text.trim()) entries.push({ kind: block.type === 'text' ? 'message' : 'thought', text: block.text });
      else if (block.type === 'tool-call') {
        const args = (() => { try { return JSON.parse(block.arguments) as Record<string, unknown>; } catch { return {}; } })();
        const detail = ['description', 'command', 'file_path', 'path', 'pattern', 'query', 'url'].map(key => args[key]).find(value => typeof value === 'string' && value.trim());
        const entry = { kind: 'tool' as const, title: (detail ? `${block.name} · ${String(detail)}` : block.name).slice(0, 200), status: 'running' as const, output: null };
        tools.set(block.id, entry); entries.push(entry);
      }
    } else if (event.type === 'tool/result') {
      const result = event.data.message, entry = tools.get(result.toolCallId);
      if (entry) Object.assign(entry, { status: result.isError ? 'failed' : 'completed', output: textOf(result.content).slice(0, SUBAGENT_OUTPUT_LIMIT) || null });
    } else if (event.type === 'turn/start') started = event.time ?? started;
    else if (event.type === 'turn/end') { end = event.data.reason.kind; ended = event.time ?? updated; }
  }
  const status = child.running || end === undefined ? 'running' : end === 'completed' || end === 'max-tokens' ? 'completed' : end === 'aborted' ? 'cancelled' : 'failed';
  if (status !== 'running') for (const entry of tools.values()) if (entry.status === 'running') entry.status = 'failed';
  const startedAt = started ?? updated ?? child.createdAt ?? Date.now();
  const finishedAt = status === 'running' ? undefined : ended ?? updated ?? startedAt;
  const updatedAt = updated ?? finishedAt ?? startedAt;
  return { id: child.id, parentId: child.parentId, name: child.label ?? task?.split('\n')[0]!.slice(0, 80) ?? 'Subagent', task, status,
    startedAt: new Date(startedAt).toISOString(), updatedAt: new Date(updatedAt).toISOString(), finishedAt: finishedAt === undefined ? null : new Date(finishedAt).toISOString(),
    entries: entries.slice(-SUBAGENT_ENTRY_LIMIT) };
}

export class HarnessService extends TypertRemoteService {
  readonly managedSessionOptionsVersion = 1;

  /** Validate a plugin's choices without binding a session or changing personal defaults. */
  async validateManagedSessionSelection(sessionId: string, harness: Binding['harness'], selection: unknown): Promise<void> {
    await this.startingManagedSelection(sessionId, harness, selection);
  }

  private async startingManagedSelection(sessionId: string, harness: Binding['harness'], selection: unknown): Promise<Partial<Pick<Binding, 'model' | 'thinking' | 'configs'>>> {
    const pick = managedSelection.parse(selection);
    const cwd = (await this.agent(sessionId)).session.header.cwd;
    if (!cwd) throw new Error('请先连接工作目录');
    const starting = await this.startingModel(harness, cwd, pick);
    if (pick.fast === undefined) return starting ?? {};
    const catalog = await this.catalog({ version: 1, sessionId, harness, cwd, locked: false });
    if ('error' in catalog) throw new Error(catalog.error);
    const option = catalog.configOptions?.find(option => option.id === 'fast' || option.id === 'fast-mode');
    const value = typeof option?.currentValue === 'boolean' ? pick.fast : pick.fast ? 'on' : 'off';
    if (!option || (typeof value === 'string' && !option.choices?.some(choice => choice.value === value))) throw new Error('当前 Harness 不支持快速模式');
    return { ...starting, configs: { [option.id]: value } };
  }

  /** Bind a plugin-owned session without changing the user's remembered Harness or model. */
  async manageSession(sessionId: string, options: { owner: string; harness: 'dsh' | Binding['harness']; context?: ManagedSession['context']; selection?: z.infer<typeof managedSelection> }): Promise<void> {
    if (options.harness !== 'dsh' && !this.adapters[options.harness]) throw new Error(this.missingAdapterMessage(options.harness));
    if (!options.owner || (options.harness !== 'dsh' && !options.context)) throw new Error('受控会话需要管理方和上下文');
    if (options.harness !== 'dsh' && !this.managesTools(options.harness)) throw new Error(`${this.labelOf(options.harness)} 无法接收受控会话的 MCP 工具`);
    await this.bindings.serial(sessionId, async () => {
      const agent = await this.agent(sessionId), current = await this.bindings.read(sessionId);
      const owner = await this.bindings.managedOwner(sessionId);
      if (owner && owner !== options.owner) throw new Error('受控会话的管理方不匹配');
      if (options.harness === 'dsh') {
        if (options.selection) throw new Error('DSH 原生会话使用宿主模型配置');
        if (current && (current.managedBy || current.nativeRef || !this.unstarted(agent))) throw new Error('受控主会话必须使用 DSH 原生 Harness');
        if (owner === options.owner && !current) return;
        await this.bindings.writeNativeSelection(sessionId, options.owner);
        return;
      }
      if (current && (current.managedBy !== options.owner || current.harness !== options.harness)) throw new Error('受控会话的管理方或 Harness 不匹配');
      if (!current && !this.unstarted(agent)) throw new Error('已有对话不能转为受控会话');
      const kind = this.kindOf(options.harness)!;
      const binding = current ?? await this.bind(agent, sessionId, options.harness,
        { permission: harnessPermissionModeIdSchema.parse(FULL_ACCESS[kind]),
          ...options.selection ? await this.startingManagedSelection(sessionId, options.harness, options.selection) : {} });
      binding.managedBy = options.owner;
      binding.locked = true;
      await this.bindings.write(binding);
      this.runner.managed.set(sessionId, { owner: options.owner, context: options.context! });
    });
  }

  /** Revoke a plugin's live context and close its native process, retaining the binding for safe recovery. */
  async releaseManagedSession(sessionId: string, owner: string): Promise<void> {
    if (this.runner.managed.get(sessionId)?.owner !== owner) return;
    this.runner.managed.delete(sessionId);
    const live = this.runner.live.get(sessionId);
    if (live) { await live.session.close(); this.runner.live.delete(sessionId); }
  }

  async changeWorkingDirectory(source: string, input: unknown) {
    const { path } = directoryRequest.parse(input);
    const target = await realpath(path);
    if (!(await stat(target)).isDirectory()) throw new Error('工作目录必须是已存在的目录');
    const agent = await this.agent(source);
    const directory = workingDirectory(agent);
    if (!directory) throw new Error('当前 DSH 不支持切换会话工作目录');
    return this.bindings.serial(source, async () => {
      const binding = await this.bindings.read(source);
      if (binding?.fileRewind) throw new Error('请先完成文件与对话恢复，再切换工作目录');
      if (binding?.delegation?.discussion) throw new Error('只读会话不能切换工作目录');
      if (this.runner.live.get(source)?.session.hasBackgroundTasks?.()) throw new Error('当前会话有后台任务，请等待任务结束后再切换工作目录');
      const previous = directory.get(agent.session);
      const cwd = await directory.set(agent, target);
      try {
        if (binding) await this.bindings.write({ ...binding, cwd });
      } catch (error) {
        try { await directory.set(agent, previous); }
        catch (restoreError) { throw new AggregateError([error, restoreError], '保存会话工作目录失败，且无法恢复原目录'); }
        throw error;
      }
      return { cwd };
    });
  }

  async renameCurrentSession(source: string, input: unknown) {
    const { title } = renameRequest.parse(input);
    if (!await this.bindings.read(source)) throw new Error('当前会话没有 Harness 绑定，无法修改标题');
    return this.ctx.sessionController.rename({ sessionId: SessionId(source), title });
  }

  readonly bindings: Bindings;
  readonly runner: DshRunner;
  readonly delegation: DelegationBridge;
  private stopped = false;
  // ponytail: per-cwd catalog cache; each inspect spawns a native process. In-flight probes are shared, failures kept 10s.
  private readonly catalogs = new Map<string, { until: number; work: Promise<Ready | { error: string }> }>();
  // ponytail: per-session automatic recovery check; each check loads native history in a new agent process.
  private readonly checks = new Map<string, { until: number; work: Promise<void> }>();
  private readonly rewindPreviews = new Map<string, { token: string; index: number; identity: string; fromSeq: number; plan: RestorePlan; at: number }>();
  // ponytail: per-Harness+cwd plugin catalog cache for the `@` menu; installs show up within 30s, failures are not kept.
  private readonly pluginCatalogs = new Map<string, { until: number; plugins: Promise<HarnessPlugin[]> }>();
  // ponytail: per-source quota cache; account probes are rate-limited upstream and identical across sessions.
  private readonly quotas = new Map<string, { until: number; work: Promise<Quota> }>();
  /** Prices and health share the model catalog lifetime and are isolated by gateway credentials. */
  private readonly modelMetadata = new Map<string, { until: number; work: Promise<OneApiModelMetadata> }>();
  // The login each external Harness last reported; kept in memory only, so it also shows while no process is open.
  private readonly accountStatuses = new Map<Binding['harness'], HarnessAuthStatus>();
  // External Harness account quota, one per harness: probing spawns a throwaway CLI process, so it goes stale-while-revalidate
  // and stops once a running session pushes the windows itself.
  private readonly harnessQuotas = new Map<Binding['harness'], HarnessQuotaCache>();
  /** Whether each cached quota above was read from OneAPI. */
  // One user-authorized discussion per source turn; retries share the same work instead of spawning more sessions.
  private readonly discussions = new Map<string, { requestId: string; content: ContentBlock[]; harnesses?: Binding['harness'][]; inputHash?: string; work?: Promise<DiscussionResult> }>();
  // ponytail: in memory; a restart while the source runs the skill drops the hand-off, and the user delegates again.
  // DSH teammates an external Lead started, until their Agent exists: the preset mapped from the Lead's permission.
  private readonly teammatePresets = new Map<string, string>();
  private readonly handoffs = new Map<string, { request: z.infer<typeof delegateFromUserRequest>; skill: string; content: ContentBlock[] }>();
  private readonly worktrees: string;
  private readonly registryMetadata: Record<string, ExternalHarnessMetadata>;
  constructor(ctx: Context, root: string, private readonly adapters: Record<string, HarnessAdapter>, private readonly settings: SettingsSource = defaultSettings, metadata: Record<string, ExternalHarnessMetadata> = {}) {
    super(ctx, 'harness');
    this.registryMetadata = Object.fromEntries(Object.keys(adapters).map(id => [id, metadata[id]
      ?? ((BUILTIN_EXTERNAL_HARNESSES as readonly string[]).includes(id) ? BUILTIN_HARNESS_METADATA[id as BuiltinExternalHarness] : { label: id, kind: 'codex' })]));
    this.worktrees = resolve(root, 'worktrees');
    this.bindings = new Bindings(root);
    this.delegation = new DelegationBridge((source, method, input) => method === 'create' ? this.delegate(source, input) : method === 'discuss' ? this.discuss(source, input)
      : method === 'team' ? this.team(source, input)
      : method === 'rename' ? this.renameCurrentSession(source, input) : method === 'directory' ? this.changeWorkingDirectory(source, input) : method === 'models' ? this.delegationModels(source) : this.readDelegation(source, input), () => settings().discussionTimeoutMinutes * 60_000);
    this.runner = new DshRunner(ctx, this.bindings, adapters, this.delegation, undefined, () => settings().idleCloseSeconds * 1000, () => settings().branchContextChars, (harness, status) => {
      const previous = this.accountStatuses.get(harness);
      this.accountStatuses.set(harness, status);
      // The first report names the login the caches were read under, unless it says there is none.
      if (previous ? sameLogin(previous, status) : status.kind !== 'none') return;
      for (const key of this.catalogs.keys()) if (key.startsWith(`${harness}\0`)) this.catalogs.delete(key);
      this.harnessQuotas.get(harness)?.reset();
    }, (harness, account) => this.harnessQuota(harness)?.supply(accountQuota(account, harness), this.kindOf(harness) === 'pi' || this.kindOf(harness) === 'codex'),
    harness => this.kindOf(harness),
    () => this.availableExternalHarnesses().map(id => ({ id, label: this.labelOf(id) })));
    const queuedTurns = new QueuedTurns(ctx, this.bindings, () => this.stopped);
    ctx.effect(() => ctx.typert.register({ package: contribution.package, face: 'host', schemas: [], invocations: contribution.descriptors, model: { services: [], events: [], objects: [] } }), 'harness: Remote contracts');
    ctx.effect(() => async () => {
      this.stopped = true;
      await this.delegation.close();
      const agents = [...this.runner.live.keys()].flatMap(id => {
        const agent = ctx.agents.get(SessionId(id)); return agent ? [agent] : [];
      });
      for (const agent of agents) agent.cancel({ kind: 'disposed' });
      await Promise.allSettled(agents.map(agent => agent.whenIdle()));
      const results = await Promise.allSettled(Object.values(adapters).map(adapter => adapter.close()));
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, 'Harness shutdown failed');
    }, 'harness: adapters');
    ctx.on('agent/pre-step', async (payload, next) => {
      const binding = await this.bindings.read(payload.agent.id);
      if (!binding) {
        const selection = await this.bindings.readNativeSelection(payload.agent.id);
        if (selection?.clearedThroughSeq !== undefined) await this.clearNativeHistory(payload.agent, selection.clearedThroughSeq);
        return next();
      }
      await this.runner.run(payload, binding);
      queuedTurns.completed(payload.agent, payload.turn, payload.signal, binding);
      return { kind: 'enter', messages: [] };
    }, { prepend: true }); // Own the step before native middleware can append context to the empty completion.
    ctx.on('agent/inbox/inserted', ({ agent }) => { this.runner.drainSteering(agent); });
    ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/end') {
        this.discussions.delete(session.id);
        void this.finishHandoff(session.id).catch(error => console.error('[harness] delegation after skill failed:', error));
        void this.notifyDelegation(session.id).catch(() => {});
        void this.offerWorktreeMerge(session.id).catch(() => {});
        void this.refreshHarnessQuota(session.id).catch(() => {});
      }
    });
    ctx.on('agent/created', async ({ agent }) => {
      // A DSH teammate of an external Lead takes the Lead's mapped preset before its first step reads it.
      const preset = this.teammatePresets.get(agent.id);
      if (preset) { this.teammatePresets.delete(agent.id); ctx.get('permissionPresets')?.set(agent.session, preset); }
      void agent.whenIdle().then(() => this.notifyDelegation(agent.id)).catch(() => {});
    });
    ctx.inject(['tools'], scope => {
      scope.tools.register(defineTool({
        name: 'harness_delegate_read', description: '收到完成通知后，分页读取本会话创建的委派结果；运行中不要定时读取。首次省略 offset/throughSeq；按 nextOffset 和 throughSeq 读到末尾。状态为 not-started 或 interrupted 时提醒用户进入目标会话处理，不要自动重发。',
        parameters: { sessionId: { type: 'string', required: true }, offset: { type: 'integer' }, throughSeq: { type: 'integer' } },
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: async (args, exec) => { if (!exec.agent) throw new Error('查询需要来源会话'); return JSON.stringify(await this.readDelegation(exec.agent.id, args)); },
      }));
      scope.tools.register(defineTool({
        name: 'harness_discussion_dispatch', description: '仅当用户在当前轮明确使用 /discuss 开启讨论模式时调用一次。根据任务并发性选择 1–4 个外部 Harness（如 Codex、Claude Code、Antigravity 或自定义 Harness）只读参与者并给出各自分工；DSH 原生暂不支持。1 个直接执行，多个会话会自动互评一轮。等待返回后由你综合最终答案。普通委派不得调用此入口。可按每项分工的复杂度填写 model 与 thinking（取值先用 harness_models 查询；简单分工选较轻的模型或较低强度，复杂分工选更强的模型或更高强度），省略时按设置中该 Harness 的派发模型（未设置时沿用上次的选择）。',
        parameters: { assignments: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
          harness: { type: 'string', required: true, enum: ['dsh', ...this.registeredExternalHarnesses()] }, role: { type: 'string' }, task: { type: 'string', required: true },
          model: { type: 'string' }, thinking: { type: 'string' },
        } } } },
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: async (args, exec) => { if (!exec.agent) throw new Error('讨论需要来源会话'); return JSON.stringify(await this.discuss(exec.agent.id, args)); },
      }));
      // Hosts with step-time conditions show it only while Team mode is on; older ones ignore the option, and execute still checks.
      (scope.tools.register as (tool: unknown, options?: unknown) => () => void)(defineTool({
        name: TEAMMATE_TOOL, description: '智能体团队协作开启时，派出一名可继续的队友加入当前团队。harness 可选 dsh（DSH 原生）或已安装的外部 Harness；外部队友能修改代码，权限沿用当前会话，与团队共用同一工作目录。返回的 name 用于 send_message、list_agents 和任务负责人。队友完成后结果会自动送回；需要它继续时用 send_message。可按分工复杂度填写 model 与 thinking（先用 harness_models 查询），DSH 原生队友不能指定。只做调研、评审时设 readOnly：外部队友只读，不能使用任务板、消息或派出队友，结果自动送回，由你代为更新任务板。改动可能与其他人冲突时设 worktree：外部队友在独立 worktree 中修改，每轮结束后由用户在你的会话中决定是否合并，合并或放弃后该队友不能继续。二者不能同时设置。',
        parameters: { harness: { type: 'string', required: true, enum: ['dsh', ...this.registeredExternalHarnesses()] }, task: { type: 'string', required: true },
          name: { type: 'string' }, model: { type: 'string' }, thinking: { type: 'string' }, readOnly: { type: 'boolean' }, worktree: { type: 'boolean' } },
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: async (args, exec) => { if (!exec.agent) throw new Error('派出队友需要来源会话'); return JSON.stringify(await this.spawnTeammate(exec.agent, args, exec.signal)); },
      }), { when: ({ agent }: { agent: Agent }) => teamEnabled(agent) });
      scope.tools.register(defineTool({
        name: 'harness_models', description: '查询各可用外部 Harness 在当前工作区可用的模型与推理强度，供 harness_discussion_dispatch 为参与者填写 model 与 thinking。',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: async (_args, exec) => { if (!exec.agent) throw new Error('查询需要来源会话'); return JSON.stringify(await this.delegationModels(exec.agent.id)); },
      }));
    });
    this.wrapCommands(ctx);
    ctx.inject(['sessionSkillCatalog'], scope => {
      const catalog = scope.sessionSkillCatalog;
      const original = catalog.list.bind(catalog);
      override(scope, catalog, 'list', async (request, signal) => {
        signal.throwIfAborted();
        // Resolve remembered Harness selection before the composer's scope-birth prewarm.
        await this.state(request);
        return this.bindings.serial(request.sessionId, async () => {
          signal.throwIfAborted();
          const binding = await this.bindings.read(request.sessionId);
          if (!binding) return original(request, signal);
          // A live native session already holds the agent's current command list; otherwise a short probe reads it.
          const live = this.runner.live.get(request.sessionId)?.session;
          const skills = live?.listSkills ? await live.listSkills() : await this.requireAdapter(binding.harness).listSkills({ cwd: binding.cwd });
          signal.throwIfAborted();
          // The kept DSH rows already carry these; the native entries would list them twice.
          return { skills: skills.filter(skill => !HARNESS_COMMANDS.has(skill.name)) };
        });
      }, 'harness: session skill catalog');
    });
    // A Harness session keeps only the DSH commands every Harness can carry out (`/goal`, `/plan`, `/compact`, `/clear`), run on the
    // Harness itself; the rest act on DSH's agent loop and stay hidden, so their `/…` line reaches the Harness as a prompt.
    // The Remote gateway awaits these methods, so the async overrides keep their wire shape.
    ctx.inject(['commands'], scope => {
      const commands = scope.commands;
      const list = commands.list.bind(commands), execute = commands.execute.bind(commands);
      override(scope, commands, 'list', (async (agent: Parameters<typeof list>[0]) => {
        const original = list(agent);
        return await this.boundHarness(agent.id) ? [...original.filter(command => HARNESS_COMMANDS.has(command.name)), ...(original.some(command => command.name === 'clear') ? [] : [CLEAR_COMMAND])] : original;
      }) as unknown as typeof list, 'harness: DSH commands');
      override(scope, commands, 'execute', async (agent, line, attachments, signal) => {
        if (!await this.boundHarness(agent.id)) return execute(agent, line, attachments, signal);
        const [, name = '', args = ''] = /^\/(\S+)\s*([\s\S]*)$/.exec(line.trim()) ?? [];
        if (!HARNESS_COMMANDS.has(name)) return undefined;
        await this.harnessCommand(agent.id, name, line.trim(), args.trim(), attachments, signal);
        return { commandId: brandString<CommandExecution['commandId']>(`harness-${randomUUID()}`), result: { kind: 'success' } };
      }, 'harness: DSH command execution');
    });
    // `@` session mentions are expanded only by DSH's own agent loop; a Harness would get an unreadable link.
    ctx.inject(['sessionReferenceResolver'], scope => {
      const resolver = scope.sessionReferenceResolver;
      const candidates = resolver.remoteExportCandidates.bind(resolver);
      override(scope, resolver, 'remoteExportCandidates', async (agent, query, signal) =>
        await this.boundHarness(agent.id) ? [] : candidates(agent, query, signal), 'harness: session references');
    });
    void this.bindings.delegated().then(bindings => Promise.allSettled(bindings.map(binding => this.notifyDelegation(binding.sessionId)))).catch(() => {});
  }

  private async withSession<T>(binding: Binding, work: (session: import('./contracts.js').HarnessSession) => Promise<T>): Promise<T> {
    const live = this.runner.live.get(binding.sessionId);
    if (live) return work(live.session);
    if (!binding.nativeRef) throw new Error('尚未保存原生会话身份，无法读取或分支');
    const adapter = this.requireAdapter(binding.harness);
    const kind = this.kindOf(binding.harness);
    const linked = linkedDirectories(this.ctx, binding).map(directory => directory.path);
    const session = unwrap(await adapter.open({ kind: 'resume', cwd: binding.cwd, nativeRef: binding.nativeRef,
      ...(binding.delegation?.discussion ? { discussion: true as const } : linked.length ? { additionalDirectories: linked } : {}),
      ...(binding.model ? { model: binding.model } : {}), ...(binding.thinking ? { thinkingOptionId: binding.thinking } : {}),
      ...(binding.delegation?.discussion && kind ? { permissionModeId: harnessPermissionModeIdSchema.parse(DISCUSSION_PERMISSION[kind]) }
        : { ...(binding.permission ? { permissionModeId: binding.permission } : {}), ...(binding.configs ? { configValues: binding.configs } : {}) }) }));
    try { return await work(session); } finally { await session.close(); }
  }

  async recover(raw: unknown) {
    const { sessionId, action } = recoveryRequest.parse(raw);
    return this.bindings.serial(sessionId, async () => {
      const agent = await this.agent(sessionId), binding = await this.bindings.read(sessionId);
      if (!binding?.pending) return { ...this.view(binding), detail: '没有待恢复的请求' };
      if (agent.status === 'running' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length) throw new Error('请先等待会话停止');
      let detail = '无法确认原请求的执行结果；没有重发任何请求。';
      let confirmed = false;
      if (binding.nativeRef && binding.pendingNative) {
        try {
          const snapshot = await this.withSession(binding, async session => {
            if (!session.readSnapshot) throw new Error('Harness 不支持读取原生记录');
            return unwrap(await session.readSnapshot());
          });
          const index = snapshot.turns.findIndex(turn => turn.nativeTurnRef.nativeTurnKey === binding.pendingNative);
          const tail = index < 0 ? [] : snapshot.turns.slice(index);
          const turn = tail.at(-1);
          const unsettled = tail.find(turn => turn.outcome.status === 'unknown')?.outcome;
          if (unsettled?.status === 'unknown') detail = `无法确认原请求的执行结果（${unsettled.reason}）；没有重发任何请求。`;
          if (turn && !unsettled) {
            confirmed = true;
            const text = tail.flatMap(turn => turn.items.flatMap(entry => entry.item.type === 'agentMessage' ? [entry.item.text] : [])).join('\n');
            detail = `已核对原生记录：${turn.outcome.status}。${text ? `\n原生回复：\n${text}` : ''}`;
          }
        } catch { /* Unavailable history is not evidence that resubmission is safe. */ }
      }
      if (confirmed || action === 'unlock') {
        const live = this.runner.live.get(sessionId);
        if (live) { await live.session.close(); this.runner.live.delete(sessionId); }
        const marker = `Harness recovery ${binding.pending}`;
        if (!agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.source.kind === 'dsh-harness-provider' && event.data.source.form === 'notice' && event.data.source.summary === marker)) {
          agent.session.append('user/message', createUserMessage({ source: { kind: 'dsh-harness-provider', form: 'notice', summary: marker },
            content: [{ type: 'text', text: confirmed ? detail : '用户已手动解除暂停，保留原生上下文；上次请求结果仍不明确，未重发。' }] }), { surfaceOp: 'append' });
          await this.ctx.sessions.flush(agent.session);
        }
        const turnNumber = Number(binding.pending.split(':').at(-1));
        if (binding.pendingNative && Number.isSafeInteger(turnNumber)) binding.turns = [...(binding.turns ?? []).filter(entry => entry.turn !== turnNumber), { turn: turnNumber, key: binding.pendingNative }];
        delete binding.pending; delete binding.pendingNative; delete binding.pendingCheckpoint;
        await this.bindings.write(binding);
      }
      if (!binding.pending) void this.bindings.delegated().then(bindings => Promise.allSettled(bindings.filter(child => child.delegation?.parentSessionId === sessionId).map(child => this.notifyDelegation(child.sessionId)))).catch(() => {});
      return { ...this.view(binding), detail };
    });
  }

  /** Moves the native context back to just before `binding.turns[index]` (the last turn when absent); workspace files stay. */
  private async rewind(agent: Awaited<ReturnType<HarnessService['agent']>>, binding: Binding, index?: number) {
    if (binding.pending || binding.fileRewind || agent.status === 'running' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length) throw new Error('请先结束当前请求并处理未确认结果');
    const ref = await this.forkBefore(binding, index);
    const live = this.runner.live.get(binding.sessionId);
    if (live) { await live.session.close(); this.runner.live.delete(binding.sessionId); }
    if (ref) binding.nativeRef = ref; else delete binding.nativeRef;
    binding.turns = (binding.turns ?? []).slice(0, index ?? -1);
    delete binding.usage;
    delete binding.stashed;
    await this.bindings.write(binding);
  }
  private async forkBefore(binding: Binding, index?: number) {
    return this.withSession(binding, async session => {
      if (!session.fork || !session.readSnapshot) throw new Error('Harness 未提供历史操作');
      const snapshot = unwrap(await session.readSnapshot());
      if (!snapshot.turns.length) throw new Error('没有可回滚的对话');
      const key = binding.turns?.[index ?? binding.turns.length - 1]?.key;
      const native = key ? snapshot.turns.findIndex(turn => turn.nativeTurnRef.nativeTurnKey === key) : index === undefined ? snapshot.turns.length - 1 : -1;
      if (native < 0) throw new Error('无法确认该轮的原生边界');
      const previous = snapshot.turns[native - 1]?.nativeTurnRef.nativeTurnKey;
      return unwrap(await session.fork(previous ?? null));
    });
  }
  private async notice(agent: Awaited<ReturnType<HarnessService['agent']>>, summary: string, text: string, rewindFromSeq?: number, rewindToken?: string) {
    if (typeof agent.session.append !== 'function') return;
    agent.session.append('user/message', createUserMessage({ source: { kind: 'dsh-harness-provider', form: 'notice', summary,
      ...(rewindToken === undefined ? {} : { rewindToken }),
      ...(rewindFromSeq === undefined ? {} : { rewindFromSeq }) },
      content: [{ type: 'text', text }] }), { surfaceOp: 'append' });
    await this.ctx.sessions.flush?.(agent.session);
  }

  private rewindIdentity(binding: Binding): string { return JSON.stringify([binding.cwd, binding.nativeRef, binding.turns]); }
  private async fileOperation<T>(sessionId: string, work: (agent: Awaited<ReturnType<HarnessService['agent']>>, binding: Binding) => Promise<T>): Promise<T> {
    return this.bindings.serial(sessionId, async () => {
      const agent = await this.agent(sessionId), binding = await this.bindings.read(sessionId);
      if (!binding) throw new Error('只有 Codex / Claude Code 会话支持文件恢复');
      const repo = await repository(binding.cwd).catch(() => { throw new Error('当前目录不是 Git 工作区，无法恢复文件'); });
      return this.bindings.serial(`files:${repo}`, () => work(agent, binding));
    });
  }
  private async rewindIdle(agent: Awaited<ReturnType<HarnessService['agent']>>, binding: Binding): Promise<void> {
    if (binding.pending || agent.status === 'running' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length) throw new Error('请先结束当前请求并处理未确认结果');
    const repo = await repository(binding.cwd);
    if ([...this.runner.fileTurns.values()].includes(repo)) throw new Error('同一 Git 仓库仍有请求运行，请结束后再恢复');
    for (const live of this.runner.live.values()) {
      if (!live.turnId && !live.session.hasBackgroundTasks?.()) continue;
      if (await repository(live.cwd).catch(() => '') === repo) throw new Error('同一 Git 仓库仍有请求或后台任务运行，请结束后再恢复');
    }
  }
  async previewRewind(raw: unknown) {
    const { sessionId, turn } = rewindRequest.parse(raw);
    return this.fileOperation(sessionId, async (agent, binding) => {
      if (binding.fileRewind) throw new Error('请先完成上次文件与对话恢复');
      await this.rewindIdle(agent, binding);
      const index = binding.turns?.findIndex(entry => entry.turn === turn) ?? -1;
      if (index < 0) throw new Error('该轮的原生边界无法确认');
      const turns = binding.turns!.slice(index);
      if (turns.some(entry => !entry.checkpoint)) throw new Error('所选轮次或后续轮次缺少完整文件检查点，无法恢复文件');
      const token = randomUUID(), plan = await previewRestore(binding.cwd, turns.map(entry => entry.checkpoint!), token);
      const fromSeq = agent.session.snapshotEvents().find(event => event.type === 'turn/start' && event.data.turn === turn)?.seq;
      if (fromSeq === undefined) throw new Error('无法确认该轮的会话记录边界');
      this.rewindPreviews.set(sessionId, { token, index, identity: this.rewindIdentity(binding), fromSeq, plan, at: Date.now() });
      return { token, paths: plan.paths, conflicts: plan.conflicts, ...(plan.conflicts.length ? { diff: '', truncated: false } : await restoreDiff(plan)), turns: turns.length };
    });
  }
  async confirmRewind(raw: unknown) {
    const { sessionId, token } = confirmRewindRequest.parse(raw);
    return this.fileOperation(sessionId, async (agent, binding) => {
      const noticed = () => agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.source.kind === 'dsh-harness-provider' && event.data.source.rewindToken === token);
      if (!binding.fileRewind && noticed()) return this.view(binding, false, agent.session.snapshotEvents());
      await this.rewindIdle(agent, binding);
      if (!binding.fileRewind) {
        const preview = this.rewindPreviews.get(sessionId);
        if (!preview || preview.token !== token || Date.now() - preview.at > 300_000 || preview.identity !== this.rewindIdentity(binding)) throw new Error('恢复预览已过期，请重新预览');
        if (preview.plan.conflicts.length) throw new Error('文件恢复存在冲突，未执行任何恢复');
        if (await restorePosition(binding.cwd, preview.plan) !== 'before') throw new Error('工作区已变化，请重新预览');
        const target = await this.forkBefore(binding, preview.index);
        const live = this.runner.live.get(sessionId);
        if (live) { await live.session.close(); this.runner.live.delete(sessionId); }
        if (await restorePosition(binding.cwd, preview.plan) !== 'before') throw new Error('工作区已变化，请重新预览');
        binding.fileRewind = { token, keep: preview.index, fromSeq: preview.fromSeq, plan: preview.plan, target: target ?? null, applied: false };
        await this.bindings.write(binding);
      }
      const recovery = binding.fileRewind;
      if (!recovery || recovery.token !== token) throw new Error('恢复标识与待完成操作不一致');
      if (!recovery.applied) {
        const position = await restorePosition(binding.cwd, recovery.plan);
        if (position === 'changed') throw new Error('恢复期间工作区已变化，已暂停；请保留当前文件并核对恢复记录');
        if (position === 'before') await applyRestore(binding.cwd, recovery.plan);
        if (recovery.target) binding.nativeRef = recovery.target; else delete binding.nativeRef;
        binding.turns = (binding.turns ?? []).slice(0, recovery.keep);
        delete binding.usage;
        delete binding.stashed;
        recovery.applied = true;
        await this.bindings.write(binding);
      }
      if (!noticed()) await this.notice(agent, '文件与对话已恢复', '已恢复所选轮次及之后的文件改动和原生对话上下文；不冲突的后续文件修改已保留。', recovery.fromSeq, token);
      else await this.ctx.sessions.flush(agent.session);
      delete binding.fileRewind;
      await this.bindings.write(binding);
      this.rewindPreviews.delete(sessionId);
      return this.view(binding, false, agent.session.snapshotEvents());
    });
  }

  async rollback(raw: unknown) {
    const { sessionId } = address.parse(raw);
    return this.bindings.serial(sessionId, async () => {
      const agent = await this.agent(sessionId), binding = await this.bindings.read(sessionId);
      if (!binding) throw new Error('请先结束当前请求并处理未确认结果');
      const fromTurn = binding.turns?.at(-1)?.turn;
      const fromSeq = agent.session.snapshotEvents().find(event => event.type === 'turn/start' && event.data.turn === fromTurn)?.seq;
      await this.rewind(agent, binding);
      await this.notice(agent, '对话已回滚', '已撤销最后一轮原生对话上下文，工作区文件保持原状。上方原记录保留供查阅，后续对话从回滚位置继续。', fromSeq);
      return this.view(binding);
    });
  }

  /** Reruns a user prompt with new text from its native context boundary. */
  async edit(raw: unknown) {
    const { sessionId, seq, text, requestId } = editRequest.parse(raw);
    return this.bindings.serial(sessionId, async () => {
      const agent = await this.agent(sessionId), binding = await this.bindings.read(sessionId);
      if (!binding) throw new Error('只有 Codex / Claude Code 会话支持编辑消息');
      const events = agent.session.snapshotEvents();
      const typed = (event: SessionEvent | undefined): event is Extract<SessionEvent, { type: 'user/message' }> => event?.type === 'user/message' && event.data.source.kind === 'user';
      if (events.some(event => typed(event) && (event.data.source as { rpcId?: string }).rpcId === requestId)) return this.view(binding, false, events);
      // A turn's prompt is the run of user messages right after its step/start; steering arrives later and cannot be edited alone.
      let start = events.findIndex(event => event.seq === seq);
      const target = events[start];
      while (typed(events[start - 1])) start--;
      const head = events[start - 1];
      if (!typed(target) || head?.type !== 'step/start') throw new Error('只能编辑一轮对话开头的用户消息');
      const prompt: Array<Extract<SessionEvent, { type: 'user/message' }>> = [];
      for (let i = start; typed(events[i]); i++) prompt.push(events[i] as Extract<SessionEvent, { type: 'user/message' }>);
      const index = (binding.turns ?? []).findIndex(entry => entry.turn === head.data.turn);
      if (index < 0) throw new Error('该消息所在轮次的原生边界无法确认（可能已被回滚或编辑过），无法编辑');
      const content = [...(text.trim() ? [{ type: 'text' as const, text }] : []), ...target.data.content.filter(part => part.type !== 'text')];
      if (!content.length) throw new RemoteError('gateway/bad-request', '请输入文字或保留附件', {});
      await this.rewind(agent, binding, index);
      const fromSeq = events.find(event => event.type === 'turn/start' && event.data.turn === head.data.turn)?.seq ?? head.seq;
      await this.notice(agent, '消息已编辑', '已撤销该消息及之后的原生对话上下文，并按编辑后的内容重新执行；工作区文件保持原状。', fromSeq);
      prompt.forEach((event, offset) => {
        agent.followup(createUserMessage({ content: event === target ? content : event.data.content,
          source: { kind: 'user', rpcId: event === target ? requestId : `${requestId}#${offset}` } }));
      });
      return this.view(binding, false, agent.session.snapshotEvents());
    });
  }

  async secretStatus(raw: unknown) {
    const { sessionId } = address.parse(raw);
    await this.agent(sessionId);
    return this.runner.secrets.read(sessionId);
  }
  async answerSecret(raw: unknown) {
    const { sessionId, id, answers, cancelled } = secretAnswerRequest.parse(raw);
    await this.agent(sessionId);
    this.runner.secrets.answer(sessionId, id, { type: 'question', answers, ...(cancelled ? { cancelled } : {}) });
    return { accepted: true };
  }

  private missingAdapterMessage(harness: string): string {
    return `Harness "${harness}" 未配置或已移除，请在 cordis.patch.yml 中恢复后再继续`;
  }
  /** The registered metadata, with a custom Harness's page-edited name applied over its YAML one. */
  private metaOf(harness: string): ExternalHarnessMetadata | undefined {
    const base = this.registryMetadata[harness];
    const label = base && !(BUILTIN_EXTERNAL_HARNESSES as readonly string[]).includes(harness) ? this.settings().customHarnessOverrides?.[harness]?.label?.trim() : undefined;
    return label ? { ...base!, label } : base;
  }
  private isHidden(harness: string): boolean {
    return (this.builtinSetting(harness) ?? (this.registryMetadata[harness] ? this.settings().customHarnessOverrides?.[harness] : undefined))?.hidden === true;
  }
  private kindOf(harness: string): BuiltinExternalHarness | undefined {
    return this.metaOf(harness)?.kind;
  }
  private labelOf(harness: string): string {
    return this.builtinSetting(harness)?.label?.trim() || (harness === 'dsh' ? 'DSH 原生' : this.metaOf(harness)?.label ?? harness);
  }
  /** The user's rename / hide of a built-in Harness; a custom Harness's live with its other overrides in `metaOf`. */
  private builtinSetting(harness: string) {
    const settings = this.settings().builtinHarnesses;
    return harness === 'dsh' || (BUILTIN_EXTERNAL_HARNESSES as readonly string[]).includes(harness) ? settings?.[harness as keyof typeof settings] : undefined;
  }
  // A custom Harness's `dshModels` only decides whether DSH models are offered, not whether existing bindings work.
  private usesDshModels(harness: string): boolean {
    const kind = this.kindOf(harness);
    return kind === 'codex' || kind === 'claude-code' || kind === 'pi' || kind === 'opencode';
  }
  private requireAdapter(harness: string): HarnessAdapter {
    const adapter = this.adapters[harness];
    if (!adapter) throw new Error(this.missingAdapterMessage(harness));
    return adapter;
  }
  /** Managed sessions require forwarding the owner's MCP tools under that owner's permissions. */
  private managesTools(harness: string): boolean { const kind = this.kindOf(harness); return kind !== 'pi' && kind !== 'opencode'; }
  private registeredExternalHarnesses(): Binding['harness'][] {
    const builtins = BUILTIN_EXTERNAL_HARNESSES.filter(id => Object.hasOwn(this.adapters, id));
    const custom = Object.keys(this.adapters).filter(id => !(BUILTIN_EXTERNAL_HARNESSES as readonly string[]).includes(id));
    return [...builtins, ...custom];
  }
  private buildHarnessCatalog(): HarnessMeta[] {
    return [
      { id: 'dsh', label: this.labelOf('dsh'), kind: 'dsh' },
      ...this.registeredExternalHarnesses().map(id => {
        const meta = this.metaOf(id)!, yaml = this.registryMetadata[id]!;
        const custom = (BUILTIN_EXTERNAL_HARNESSES as readonly string[]).includes(id) ? {} : { custom: { label: yaml.label } };
        return { id, label: this.labelOf(id), kind: meta.kind, ...custom };
      }),
    ];
  }
  private isHarnessInstalled(harness: Binding['harness']): boolean {
    const adapter = this.adapters[harness];
    return Boolean(adapter) && (adapter.isInstalled?.() ?? true);
  }
  private availableExternalHarnesses(): Binding['harness'][] {
    return this.registeredExternalHarnesses().filter(harness => this.isHarnessInstalled(harness) && !this.isHidden(harness));
  }
  /** Every picker's choices; hiding them all would leave nothing to pick, so DSH native then stays. */
  private visibleHarnesses(): Array<'dsh' | Binding['harness']> {
    const visible = [...(this.builtinSetting('dsh')?.hidden ? [] : ['dsh' as const]), ...this.availableExternalHarnesses()];
    return visible.length ? visible : ['dsh'];
  }
  async availableHarnesses(raw: unknown): Promise<Array<'dsh' | Binding['harness']>> {
    z.object({}).strict().parse(raw);
    return this.visibleHarnesses();
  }
  async harnessCatalog(raw: unknown): Promise<HarnessMeta[]> {
    z.object({}).strict().parse(raw);
    return this.buildHarnessCatalog();
  }
  /** The installed Harnesses `manageSession` accepts, with their names, for a plugin to offer as its choices. */
  async managedHarnesses(raw: unknown): Promise<Array<{ id: 'dsh' | Binding['harness']; label: string }>> {
    z.object({}).strict().parse(raw);
    // Another plugin's choices, outside the pickers a user hides from: every installed Harness, DSH native included.
    const ids = ['dsh', ...this.registeredExternalHarnesses().filter(harness => this.isHarnessInstalled(harness) && this.managesTools(harness))] as const;
    return ids.map(id => ({ id, label: this.labelOf(id) }));
  }

  async harnesses(raw: unknown) {
    const { sessionIds } = harnessesRequest.parse(raw);
    return Object.fromEntries(await Promise.all(sessionIds.map(async id => {
      const delegated = await this.bindings.readDelegated(id).catch(() => undefined);
      const binding = delegated ?? await this.bindings.read(id).catch(() => undefined);
      const harness = binding?.harness ?? 'dsh';
      const agent = this.ctx.agents.get(SessionId(id));
      const cwd = binding && agent && !binding.delegation?.worktree ? workingDirectory(agent)?.get(agent.session) : undefined;
      // Running: an external Harness has a live process; a DSH session is loaded as an agent.
      const running = harness === 'dsh' ? !!this.ctx.agents.get(SessionId(id)) : this.runner.live.has(id);
      return [id, { harness, delegated: !!delegated && !delegated.delegation.requestHash.startsWith(TEAMMATE_REQUEST_PREFIX), running, ...(binding ? { cwd: cwd ?? binding.cwd } : {}) }] as const;
    })));
  }

  /** Listed Sessions' last own task ends (null: none yet); a Session that cannot be read is left out. */
  async completions(raw: unknown): Promise<Record<string, number | null>> {
    const { sessionIds } = harnessesRequest.parse(raw);
    const query = this.ctx.get('sessionQuery'), found: Record<string, number | null> = {};
    if (!query) return found;
    let next = 0;
    // A few cold log reads at a time bound the computer's work.
    const read = async (): Promise<void> => {
      while (next < sessionIds.length) {
        const id = sessionIds[next++]!;
        try {
          const observation = await query.observeSession(SessionId(id));
          try {
            const at = observation.projections?.values.harnessTaskCompletedAt;
            if (at !== undefined) found[id] = at;
          } finally { observation[Symbol.dispose](); }
        } catch { /* missing or corrupt: no completion to show */ }
      }
    };
    await Promise.all(Array.from({ length: 4 }, read));
    return found;
  }

  async state(raw: unknown) {
    const { sessionId } = address.parse(raw);
    const agent = await this.loadedAgent(sessionId); // Same authorization/ownership rules as native Session commands.
    if (!agent) {
      const binding = await this.bindings.read(sessionId);
      return this.view(binding, !binding && !!await this.bindings.readDelegated(sessionId));
    }
    const binding = await this.bindings.read(sessionId);
    if (!binding && await this.bindings.managedOwner(sessionId)) return this.view(undefined, true, agent.session.snapshotEvents());
    if (binding?.pending && agent.status !== 'running' && !agent.inbox.nextTurn.length && !agent.inbox.nextStep.length) {
      await this.autoCheck(sessionId);
      return this.view(await this.bindings.read(sessionId), false, agent.session.snapshotEvents());
    }
    this.checks.delete(sessionId);
    const nativeDelegation = binding ? undefined : await this.bindings.readDelegated(sessionId);
    // A subagent child runs on whatever Harness its parent bound; never give it the default one.
    if (binding || nativeDelegation || !this.fresh(agent) || agent.session.header.origin === 'subagent') return this.view(binding, Boolean(nativeDelegation), agent.session.snapshotEvents());
    // Initialize only an untouched session; a manual native choice must also survive later state reads.
    return this.bindings.serial(sessionId, async () => {
      const current = await this.bindings.read(sessionId);
      const delegated = current ? undefined : await this.bindings.readDelegated(sessionId);
      if (current || delegated || await this.bindings.isNative(sessionId) || !this.fresh(agent)) return this.view(current, Boolean(delegated), agent.session.snapshotEvents());
      const configured = this.settings().defaultHarness;
      let preferred = (configured === 'last' ? (await this.bindings.readDefaults()).harness : configured) ?? 'dsh';
      // A hidden default (or last choice) is no longer offered: start on the first Harness the pickers do offer.
      if (this.isHidden(preferred)) preferred = this.visibleHarnesses()[0]!;
      if (preferred === 'dsh') {
        if (configured !== 'last') await this.bindings.writeNativeSelection(sessionId);
        return this.view();
      }
      if (!this.isHarnessInstalled(preferred) || !agent.session.header.cwd) return this.view();
      return this.view(await this.bind(agent, sessionId, preferred).catch(() => undefined));
    });
  }

  /**
   * State reads from several UI parts share one recovery check, and a finished check is not repeated for 30 seconds;
   * the user's own check / unlock always runs. A failed automatic check leaves the session paused for the user to act.
   */
  private autoCheck(sessionId: string): Promise<void> {
    const cached = this.checks.get(sessionId);
    if (cached && cached.until > Date.now()) return cached.work;
    const entry = { until: Infinity, work: this.recover({ sessionId, action: 'check' }).then(() => {}, () => {}).finally(() => { entry.until = Date.now() + this.settings().recoveryCheckSeconds * 1000; }) };
    this.checks.set(sessionId, entry);
    return entry.work;
  }

  /** The DSH preset matching a source's permission, never a wider host default: its own preset when native, else its Harness mode's. */
  private inheritedPreset(parent: Awaited<ReturnType<HarnessService['agent']>>, parentBinding: Binding | undefined): string {
    const presets = this.ctx.get('permissionPresets');
    if (!presets) throw new Error('DSH 原生权限预设服务不可用');
    const parentKind = parentBinding ? this.kindOf(parentBinding.harness) : undefined;
    const current = parentBinding ? undefined : presets.current(parent.session);
    const sandbox = parentBinding ? (parentKind === 'opencode' ? 'read-only'
      : (parentKind && parentBinding.permission === FULL_ACCESS[parentKind]) ? 'danger-full-access'
      : parentBinding.permission === 'read-only' || parentBinding.permission === 'plan' ? 'read-only' : 'workspace-write')
      : this.ctx.get('sessionProjections')?.stateOf(parent.session, 'permissions')?.sandbox ?? this.ctx.get('shell')?.sandboxMode;
    const preset = current && presets.names.includes(current) ? current : presets.names.find(name => presets.resolve(name).sandbox === sandbox);
    if (!preset) throw new Error('DSH 原生不支持来源会话的权限模式');
    return preset;
  }

  /** The target Harness's permission mode matching the source session's. */
  private inheritedPermission(parent: Awaited<ReturnType<HarnessService['agent']>>, parentBinding: Binding | undefined, target: Binding['harness']): string | undefined {
    const parentKind = parentBinding ? this.kindOf(parentBinding.harness) : undefined;
    const targetKind = this.kindOf(target)!;
    const nativeSandbox = this.ctx.get('sessionProjections')?.stateOf(parent.session, 'permissions')?.sandbox ?? this.ctx.get('shell')?.sandboxMode;
    return isFullAccessOnly(targetKind) ? FULL_ACCESS[targetKind]
      : !parentBinding && nativeSandbox ? NATIVE_PERMISSION_MODES[targetKind][nativeSandbox] ?? AUTOMATIC_PERMISSION[targetKind]
      : parentBinding?.harness === target ? parentBinding.permission ?? AUTOMATIC_PERMISSION[targetKind]
      : parentBinding && (targetKind === 'opencode' || parentKind === 'opencode') ? this.mapPermission(parentBinding.harness, parentBinding.permission, targetKind)
      : parentBinding && parentKind && parentBinding.permission === FULL_ACCESS[parentKind] ? FULL_ACCESS[targetKind] : AUTOMATIC_PERMISSION[targetKind];
  }

  /** One Team tool run by an external Harness member through its session CLI, under its own live Agent. */
  private async team(source: string, raw: unknown): Promise<unknown> {
    const request = teamRequest.parse(raw);
    if ((await this.bindings.readDelegated(source))?.delegation.discussion) throw new Error('只读会话不能参与智能体团队');
    const agent = this.ctx.agents.get(SessionId(source));
    if (!agent) throw new Error('来源会话已不在运行，请在新一轮中重试');
    // Nothing here cancels: the CLI's own timeout bounds the caller, and a teammate it started must outlive the request.
    return runTeamTool(this.ctx, agent, request.tool, request.arguments, new AbortController().signal);
  }

  /**
   * Start a continuable Team child. An external Harness child is bound before it exists, so its first step already runs
   * there; it inherits the Lead's permission and shares the Lead's working directory.
   */
  async spawnTeammate(parent: Agent, raw: unknown, signal: AbortSignal): Promise<{ name: string; sessionId: string; harness: string }> {
    const request = teammateRequest.parse(raw);
    if (!teamEnabled(parent)) throw new Error('智能体团队协作未开启；请让用户在模型菜单中开启后再试');
    const subagents = this.ctx.get('subagents');
    if (!subagents?.getProvider('spawn')?.prepareContinuable) throw new Error('DSH 子智能体服务不可用');
    if ((await this.bindings.readDelegated(parent.id))?.delegation.discussion) throw new Error('只读会话不能参与智能体团队');
    const parentBinding = await this.bindings.read(parent.id);
    // A Lead running in a delegation worktree works there, as the runner resolves it.
    const cwd = parentBinding?.delegation?.worktree ? parentBinding.cwd : this.sessionCwd(parent, parentBinding);
    if (!cwd) throw new Error('请先连接工作目录');
    const childId = SessionId(randomUUID());
    let worktree: Awaited<ReturnType<typeof createWorktree>> | undefined;
    if (request.harness === 'dsh') {
      if (request.model || request.thinking) throw new Error('DSH 原生队友使用宿主模型，不能单独指定模型或推理强度');
      if (request.readOnly || request.worktree) throw new Error('只读队友和独立 worktree 队友仅支持外部 Harness');
      // A native Lead hands its own policy down; an external Lead's lives in its binding.
      if (parentBinding) this.teammatePresets.set(childId, this.inheritedPreset(parent, parentBinding));
    } else {
      if (!this.adapters[request.harness]) throw new Error(this.missingAdapterMessage(request.harness));
      if (!this.isHarnessInstalled(request.harness)) throw new Error(`${this.labelOf(request.harness)} 未安装，请先安装对应 CLI`);
      const inspection = await this.inspection({ version: 1, sessionId: childId, harness: request.harness, cwd, locked: false });
      if ('error' in inspection) throw new Error(inspection.error);
      // The model starts this child, not the user: an external Lead's mode maps as a Harness switch does, never to a wider automatic one.
      // A read-only teammate takes a discussion's locked mode, and the runner keeps it there as for a discussion.
      const permission = request.readOnly ? DISCUSSION_PERMISSION[this.kindOf(request.harness)!]
        : parentBinding ? this.mapPermission(parentBinding.harness, parentBinding.permission, this.kindOf(request.harness)!)
        : this.inheritedPermission(parent, undefined, request.harness);
      if (permission && !inspection.permissionModes?.modes.some(mode => mode.id === permission)) throw new Error(request.readOnly ? '目标 Harness 不支持只读模式' : '目标 Harness 不支持来源会话的权限模式');
      const starting = await this.startingModel(request.harness, cwd, request, true);
      const mode = permission ?? inspection.permissionModes?.defaultModeId;
      // The Team root, not a teammate that spawned this one, is where a worktree merge is asked.
      const lead = request.readOnly || request.worktree ? (() => { try { return subagents.rootOf?.(parent).id ?? parent.id; } catch { return parent.id; } })() : parent.id;
      if (request.worktree) worktree = await createWorktree(cwd, resolve(this.worktrees, childId));
      await this.bindings.write({ version: 1, sessionId: childId, harness: request.harness, cwd: worktree?.cwd ?? cwd, locked: false, ...starting,
        ...(mode ? { permission: harnessPermissionModeIdSchema.parse(mode) } : {}),
        ...(request.readOnly || worktree ? { delegation: { parentSessionId: lead, requestHash: `${TEAMMATE_REQUEST_PREFIX}${childId}`, reportBack: false,
          ...(request.readOnly ? { discussion: true as const } : {}),
          ...(worktree ? { worktree: { repo: worktree.repo, path: worktree.path, base: worktree.base } } : {}) } } : {}) })
        .catch(async (error: unknown) => { if (worktree) await removeWorktree(worktree).catch(() => {}); throw error; });
    }
    try {
      const started = await subagents.startActivation({ provider: 'spawn', childId, label: `${this.labelOf(request.harness)} · ${request.task.split('\n').find(line => line.trim())!.trim().slice(0, 40)}`,
        ...(request.name ? { name: request.name } : {}), prompt: [{ type: 'text', text: request.task }], parent, signal, delivery: 'parent',
        ...(() => { const maxDepth = subagents.resolveMaxDepth(undefined); return maxDepth === undefined ? {} : { maxDepth }; })() });
      return { name: started.name, sessionId: childId, harness: request.harness };
    } catch (error) {
      this.teammatePresets.delete(childId);
      // Only a child that never came to exist loses its binding; one that did keeps running where it was bound.
      if (!this.ctx.agents.get(childId)) {
        await this.bindings.remove(childId).catch(() => {});
        if (worktree) await removeWorktree(worktree).catch(() => {});
      }
      throw error;
    }
  }

  /** Creates an ordinary DSH session, with a stable identity for admission retries. */
  async delegate(source: string, raw: unknown, admitted?: { content: ContentBlock[]; requestHash: string; worktree?: boolean; discussion?: true; workspaceId?: string }) {
    const request = delegationRequest.parse(raw);
    if ((await this.bindings.readDelegated(source))?.delegation.discussion) throw new Error('只读会话不能创建子会话');
    if (admitted?.discussion && request.harness === 'dsh') throw new Error('DSH 原生暂不支持强制只读讨论');
    if (request.harness !== 'dsh') {
      if (!this.adapters[request.harness]) throw new Error(this.missingAdapterMessage(request.harness));
      if (!this.isHarnessInstalled(request.harness)) throw new Error(`${this.labelOf(request.harness)} 未安装，请先安装对应 CLI`);
    }
    if (request.harness === 'dsh' && (request.model || request.thinking)) throw new Error('DSH 原生委派使用宿主当前模型，不能单独指定模型或推理强度');
    const parent = await this.agent(source);
    const target = admitted?.workspaceId ? this.workspace(admitted.workspaceId) : undefined;
    const cwd = target?.path ?? parent.session.header.cwd;
    if (!cwd) throw new Error('请先连接工作目录');
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const sessionId = SessionId(`session-${hash(JSON.stringify([source, request.requestId]))}`);
    const requestHash = admitted?.requestHash ?? hash(JSON.stringify(request));
    return this.bindings.serial(`delegate:${sessionId}`, async () => {
      try {
        const existing = await this.bindings.readDelegated(sessionId);
        if (existing && (existing.delegation.parentSessionId !== source || existing.delegation.requestHash !== requestHash || existing.delegation.discussion !== admitted?.discussion)) {
          throw new Error('requestId 已用于不同任务，请为新任务提供新标识');
        }
        // Admission locks before followup; while the runner opens its native session, the inbox is already empty
        // but user/message is not persisted yet. Never resend through that gap (or after uncertain cold admission).
        // A native agent writes turn/start before claiming its inbox, so a fresh native child never ran the prompt and resending is safe.
        if (existing?.harness === 'dsh' && !existing.locked && !this.fresh(await this.agent(sessionId))) {
          existing.locked = true;
          await this.bindings.writeDelegated(existing);
          return { sessionId, harness: request.harness, accepted: true };
        }
        if (existing?.locked) {
          if (!this.fresh(await this.agent(sessionId))) return { sessionId, harness: request.harness, accepted: true };
          if (existing.harness !== 'dsh') throw new Error('上次提交结果未确认，请在目标会话检查，禁止自动重发');
        }
        if (!existing) {
          let external: { inspection: Ready; permission?: string; starting?: Pick<Binding, 'model' | 'thinking'> } | undefined;
          const presets = this.ctx.get('permissionPresets');
          const preset = request.harness === 'dsh' ? this.inheritedPreset(parent, await this.bindings.read(source)) : undefined;
          if (admitted?.worktree && request.harness === 'dsh') throw new Error('独立 worktree 仅支持 Codex / Claude Code / Antigravity / Pi / OpenCode 及自定义外部 Harness');
          if (request.harness !== 'dsh') {
            const inspection = await this.inspection({ version: 1, sessionId, harness: request.harness, cwd, locked: false });
            if ('error' in inspection) throw new Error(inspection.error);
            const permission = admitted?.discussion ? DISCUSSION_PERMISSION[this.kindOf(request.harness)!]
              : this.inheritedPermission(parent, await this.bindings.read(source), request.harness);
            if (permission && !inspection.permissionModes?.modes.some(mode => mode.id === permission)) throw new Error('目标 Harness 不支持来源会话的权限模式');
            const starting = await this.startingModel(request.harness, cwd, request, true);
            external = { inspection, ...(permission ? { permission } : {}), ...(starting ? { starting } : {}) };
          }
          // Made before the session so a non-git directory leaves nothing behind; the DSH session stays in the workspace the worktree was taken from.
          const worktree = admitted?.worktree ? await createWorktree(cwd, resolve(this.worktrees, sessionId)) : undefined;
          const workspace = target ?? this.ctx.get('workspaceRegistry')?.list().find(workspace => workspace.sessionIds.includes(parent.id));
          // Hold the same lock as state/select/prompt so the UI cannot auto-bind the new session to its remembered Harness.
          await this.bindings.serial(sessionId, async () => {
            await this.ctx.sessionController.create({ sessionId, ...(workspace ? { workspaceId: workspace.id } : { cwd }) });
            const child = await this.agent(sessionId);
            if (!this.fresh(child)) throw new Error('目标会话已有内容，拒绝重复创建');
            if (preset) presets!.set(child.session, preset);
            if (request.harness === 'dsh') await this.bindings.writeDelegated({ version: 1, sessionId, harness: 'dsh', cwd, locked: false, delegation: { parentSessionId: source, requestHash, reportBack: request.reportBack } });
            else await this.bind(child, sessionId, request.harness, {
              ...external?.starting,
              permission: external?.permission ? harnessPermissionModeIdSchema.parse(external.permission) : external?.inspection.permissionModes?.defaultModeId,
              delegation: { parentSessionId: source, requestHash, reportBack: request.reportBack,
                ...(admitted?.discussion ? { discussion: true as const } : {}),
                ...(worktree ? { worktree: { repo: worktree.repo, path: worktree.path, base: worktree.base } } : {}) },
              ...(worktree ? { cwd: worktree.cwd } : {}),
            });
            if (this.ctx.get('sessionTitle')) await this.ctx.sessionController.rename({ sessionId,
              title: request.title ?? `${this.labelOf(request.harness)} · ${request.prompt.split('\n').find(line => line.trim())!.trim().slice(0, 40)}` });
          });
        }
        if (request.harness === 'dsh') {
          const native = await this.bindings.readDelegated(sessionId);
          if (native?.harness !== 'dsh') throw new Error('DSH 原生委派状态缺失');
          native.locked = true;
          await this.bindings.writeDelegated(native);
        }
        if (admitted) {
          const child = await this.agent(sessionId);
          child.followup(createUserMessage({ content: admitted.content, source: { kind: 'user', rpcId: request.requestId } }));
          await this.ctx.sessions.flush(child.session);
        } else await this.ctx.sessionController.prompt({ sessionId, requestId: brandString<SessionRequestId>(request.requestId), mode: 'queue',
          content: [{ type: 'text', text: request.prompt }] }, new AbortController().signal);
        return { sessionId, harness: request.harness, accepted: true };
      } catch (error) {
        throw new Error(`会话 ${sessionId}：${error instanceof Error ? error.message : '委派失败'}。重试请保持 requestId 和参数不变。`, { cause: error });
      }
    });
  }

  /** The registered project a delegation targets instead of the source session's own. */
  private workspace(id: string) {
    const workspace = this.ctx.get('workspaceRegistry')?.list().find(workspace => workspace.id === id);
    if (!workspace) throw new Error('目标项目不存在，请重新选择');
    return workspace;
  }

  /** The projects a delegation from this session can target. */
  async workspaces(raw: unknown) {
    const { sessionId } = address.parse(raw);
    await this.loadedAgent(sessionId);
    return (this.ctx.get('workspaceRegistry')?.list() ?? []).map(workspace => ({ id: workspace.id as string, title: workspace.title, path: workspace.path,
      current: workspace.sessionIds.some(id => id === sessionId) }));
  }

  async delegateFromUser(raw: unknown) {
    const request = delegateFromUserRequest.parse(raw);
    // Checked before a leading skill runs or any target exists, so a bad pick never leaves a partial multi-target delegation.
    const picked = request.harnesses.flatMap(harness => harness !== 'dsh' && request.picks[harness] ? [[harness, request.picks[harness]] as const] : []);
    const target = request.workspaceId ? this.workspace(request.workspaceId) : undefined;
    if (picked.length) {
      const cwd = target?.path ?? (await this.agent(request.sessionId)).session.header.cwd;
      if (!cwd) throw new Error('请先连接工作目录');
      await Promise.all(picked.map(([harness, pick]) => this.startingModel(harness, cwd, pick)));
    }
    const skill = await this.leadingSkill(request.sessionId, request.prompt);
    if (skill) return this.handOffAfterSkill(request, skill);
    const { content, binding } = await this.admitUserPrompt(request);
    try {
      const result = await this.delegateToSelected(request, content);
      binding?.commit();
      return result;
    } finally { binding?.[Symbol.dispose](); }
  }

  private async delegateToSelected(request: z.infer<typeof delegateFromUserRequest>, content: ContentBlock[], prompt = request.prompt.trim() || '处理附件任务') {
    const requestHash = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const sessions = [];
    for (const harness of request.harnesses) {
      const requestId = request.harnesses.length === 1 ? request.requestId
        : `multi-${createHash('sha256').update(JSON.stringify([request.requestId, harness])).digest('hex')}`;
      const result = await this.delegate(request.sessionId, {
        requestId, harness, reportBack: request.reportBack, prompt, ...(request.title ? { title: request.title } : {}), ...(harness === 'dsh' ? {} : request.picks[harness]),
      }, { content, requestHash, worktree: request.worktree, ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}) });
      sessions.push({ sessionId: result.sessionId, harness: result.harness });
    }
    return { ...sessions[0]!, sessions, accepted: true as const };
  }

  /** The name of the source session's skill that `prompt` starts with, if any. */
  private async leadingSkill(sessionId: string, prompt: string) {
    const name = /^\/(\S+)/u.exec(prompt.trim())?.[1];
    const catalog = this.ctx.get('sessionSkillCatalog');
    if (!name || !catalog) return undefined;
    const { skills } = await catalog.list({ sessionId: SessionId(sessionId) }, new AbortController().signal);
    return skills.some(skill => skill.name === name) ? name : undefined;
  }

  /** `/delegate /skill task`: the source session runs the skill; its reply goes to the delegated Harness when that turn completes. */
  private async handOffAfterSkill(request: z.infer<typeof delegateFromUserRequest>, skill: string) {
    const accepted = { harness: request.harnesses[0]!, accepted: true as const };
    const source = await this.agent(request.sessionId);
    if (userMessageAt(source.session.snapshotEvents(), request.requestId) >= 0) return accepted;
    const pending = this.handoffs.get(request.sessionId);
    if (pending) {
      if (pending.request.requestId === request.requestId) return accepted;
      throw new Error('上一个委派仍在当前会话执行 skill，请等待完成后再委派');
    }
    const admitted = await this.admitUserPrompt(request);
    this.handoffs.set(request.sessionId, { request, skill, content: admitted.content });
    try {
      // The skill line leads so every Harness recognizes it; attachments follow.
      const attachments = admitted.content.slice(0, -1);
      admitted.source.followup(createUserMessage({ content: [admitted.content.at(-1)!, ...attachments], source: { kind: 'user', rpcId: request.requestId } }));
      await this.ctx.sessions.flush(admitted.source.session);
      admitted.binding?.commit();
      return accepted;
    } catch (error) {
      this.handoffs.delete(request.sessionId);
      throw error;
    } finally { admitted.binding?.[Symbol.dispose](); }
  }

  private async finishHandoff(sessionId: string) {
    const handoff = this.handoffs.get(sessionId);
    if (!handoff) return;
    const events = (await this.agent(sessionId)).session.snapshotEvents();
    const start = userMessageAt(events, handoff.request.requestId);
    const end = events.findIndex((event, index) => start >= 0 && index > start && event.type === 'turn/end');
    // An earlier turn ended while the skill line was still queued.
    if (end < 0) return;
    this.handoffs.delete(sessionId);
    const outcome = events[end]!;
    if (outcome.type !== 'turn/end' || outcome.data.reason.kind !== 'completed') return;
    const { request, skill, content } = handoff;
    const reply = events.slice(start, end).flatMap(event => event.type === 'assistant/message'
      ? event.data.message.content.flatMap(part => part.type === 'text' ? [part.text] : []) : []).join('\n\n').trim();
    const task = request.prompt.trim().slice(skill.length + 1).trim();
    const prompt = `${task || `按 /${skill} 的结果继续`}\n\n[来源会话 /${skill} 的结果]\n${reply || '（无文字回复）'}`.slice(0, 64_000);
    await this.delegateToSelected(request, [...content.slice(0, -1), { type: 'text', text: prompt }], prompt);
  }

  private async admitUserPrompt(request: z.infer<typeof delegateFromUserRequest> | z.infer<typeof startDiscussionFromUserRequest>) {
    const source = await this.agent(request.sessionId);
    const receiptIds = request.attachments.flatMap(part => part.type === 'file' ? [brandString<FileUploadReceiptId>(part.receiptId)] : []);
    const admission = request.attachments.map(part => {
      if (part.type === 'image') return part;
      const attachment = this.ctx.fileUploads.resolve(source, brandString<FileUploadReceiptId>(part.receiptId));
      if (!attachment) throw new RemoteError('session/attachment-invalid', '附件不属于当前会话或上传已过期', { reason: 'FILE_NOT_STAGED' });
      return stagedAttachment(attachment);
    });
    const content = await this.ctx.attachments.admitPromptContent([
      ...admission,
      ...(request.prompt.trim() ? [{ type: 'text' as const, text: request.prompt.trim() }] : []),
    ]);
    const binding = receiptIds.length ? this.ctx.fileUploads.bindPrompt(source, receiptIds, request.requestId) : undefined;
    return { source, content, binding };
  }

  async startDiscussionFromUser(raw: unknown) {
    const request = startDiscussionFromUserRequest.parse(raw);
    if ((await this.bindings.readDelegated(request.sessionId))?.delegation.discussion) throw new Error('只读会话不能创建新讨论');
    const missing = request.harnesses?.find(harness => !this.adapters[harness]);
    if (missing) throw new Error(this.missingAdapterMessage(missing));
    const unavailable = request.harnesses?.find(harness => !this.isHarnessInstalled(harness));
    if (unavailable) throw new Error(`${this.labelOf(unavailable)} 未安装，请先安装对应 CLI`);
    const source = await this.agent(request.sessionId);
    if (source.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.source.kind === 'user' && 'rpcId' in event.data.source && event.data.source.rpcId === request.requestId)) return { accepted: true as const };
    const active = this.discussions.get(request.sessionId);
    if (active) {
      if (active.requestId === request.requestId) return { accepted: true as const };
      throw new Error('当前轮次的讨论仍在进行，请等待完成后再开启新讨论');
    }
    const admitted = await this.admitUserPrompt(request);
    this.discussions.set(request.sessionId, { requestId: request.requestId, content: admitted.content, ...(request.harnesses ? { harnesses: request.harnesses } : {}) });
    try {
      const sourceContent = [...admitted.content];
      if (request.prompt.trim() && sourceContent.at(-1)?.type === 'text') sourceContent.pop();
      const selection = request.harnesses ? `\n\n参与 Harness：${request.harnesses.join('、')}；每个选中的 Harness 至少分配一个参与者，只使用这些 Harness。` : '';
      admitted.source.followup(createUserMessage({ content: [{ type: 'text', text: `/discuss ${request.prompt.trim() || '处理附件任务'}${selection}` }, ...sourceContent], source: { kind: 'user', rpcId: request.requestId } }));
      await this.ctx.sessions.flush(admitted.source.session);
      admitted.binding?.commit();
      return { accepted: true as const };
    } catch (error) {
      this.discussions.delete(request.sessionId);
      throw error;
    } finally { admitted.binding?.[Symbol.dispose](); }
  }

  async discuss(source: string, raw: unknown): Promise<DiscussionResult> {
    const request = discussionRequest.parse(raw);
    if ((await this.bindings.readDelegated(source))?.delegation.discussion) throw new Error('只读会话不能创建新讨论');
    await this.agent(source);
    const authorization = this.discussions.get(source);
    if (!authorization) throw new Error('请先由用户使用 /discuss 明确开启讨论模式');
    if (authorization.harnesses && (request.assignments.some(assignment => !authorization.harnesses!.some(harness => harness === assignment.harness))
      || authorization.harnesses.some(harness => !request.assignments.some(assignment => assignment.harness === harness)))) {
      throw new Error('讨论分工必须覆盖每个选中的 Harness，且不能使用未选中的 Harness');
    }
    const inputHash = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    if (authorization.work) {
      if (authorization.inputHash !== inputHash) throw new Error('本轮讨论已使用不同分工启动，不能再次创建会话');
      return authorization.work;
    }
    authorization.inputHash = inputHash;
    // Every pick is checked before any participant exists; a rejected pick frees the turn's authorization for corrected assignments.
    // `work` is set synchronously so a concurrent retry joins it instead of starting a second discussion.
    const work: Promise<DiscussionResult> = (async () => {
      const cwd = (await this.agent(source)).session.header.cwd;
      await Promise.all(request.assignments.map(assignment => assignment.harness !== 'dsh' && cwd ? this.startingModel(assignment.harness, cwd, assignment) : undefined));
    })().then(() => this.runDiscussion(source, authorization, request.assignments), error => {
      if (authorization.work === work) { delete authorization.work; delete authorization.inputHash; }
      throw error;
    });
    return authorization.work = work;
  }

  private async runDiscussion(source: string, authorization: { requestId: string; content: ContentBlock[] }, assignments: z.infer<typeof discussionRequest>['assignments']): Promise<DiscussionResult> {
    if (assignments.some(assignment => assignment.harness === 'dsh')) throw new Error('DSH 原生暂不支持强制只读讨论');
    const participants: Array<{ sessionId: SessionId; harness: 'dsh' | Binding['harness']; role?: string; task: string }> = [];
    for (const [index, assignment] of assignments.entries()) {
      const requestId = `${authorization.requestId}:participant:${index}`;
      const role = assignment.role ? `角色：${assignment.role}\n` : '';
      const prompt = `${role}分工：${assignment.task}`;
      const requestHash = createHash('sha256').update(JSON.stringify([authorization.requestId, index, assignment])).digest('hex');
      const created = await this.delegate(source, { requestId, harness: assignment.harness, prompt, title: `讨论 · ${assignment.role ?? assignment.task}`.slice(0, 80), reportBack: false,
        model: assignment.model, thinking: assignment.thinking }, {
        content: [...authorization.content, { type: 'text', text: `\n\n[讨论分工]\n${prompt}\n独立完成本轮分析；不要等待或联系其他参与者。` }], requestHash, discussion: true,
      });
      participants.push({ sessionId: created.sessionId, harness: created.harness, ...(assignment.role ? { role: assignment.role } : {}), task: assignment.task });
    }
    await Promise.all(participants.map(async participant => (await this.agent(participant.sessionId)).whenIdle()));
    const first = await Promise.all(participants.map(async participant => ({ ...participant, ...await this.readDiscussionResult(source, participant.sessionId) })));
    if (participants.length > 1) {
      await Promise.all(participants.map(async (participant, index) => {
        if (first[index]?.status !== 'completed') return;
        const peers = first.filter((_, peer) => peer !== index).map((entry, peer) => `参与者 ${peer + 1}${entry.role ? `（${entry.role}）` : ''}：\n${entry.text.slice(0, this.settings().peerReviewChars)}`).join('\n\n');
        await this.ctx.sessionController.prompt({ sessionId: participant.sessionId, requestId: brandString<SessionRequestId>(`${authorization.requestId}:review:${index}`), mode: 'queue',
          content: [{ type: 'text', text: `[讨论互评 · 第 2/2 轮]\n请审阅其他参与者的结果，指出冲突、遗漏或可合并之处，并给出修正后的结论。不要创建新会话。\n\n${peers}` }] }, new AbortController().signal);
      }));
      await Promise.all(participants.map(async participant => (await this.agent(participant.sessionId)).whenIdle()));
    }
    const results = await Promise.all(participants.map(async participant => {
      const result = await this.readDiscussionResult(source, participant.sessionId);
      return { sessionId: participant.sessionId, harness: participant.harness, ...(participant.role ? { role: participant.role } : {}), task: participant.task, status: result.status, text: result.text };
    }));
    return { peerReview: participants.length > 1, participants: results };
  }

  private async readDiscussionResult(source: string, sessionId: string) {
    const summary = await this.readDelegation(source, { sessionId, limit: 1 });
    const chars = this.settings().discussionResultChars;
    const result = await this.readDelegation(source, { sessionId, offset: Math.max(0, summary.totalChars - chars), limit: chars, throughSeq: summary.throughSeq });
    return result.status === 'completed' ? result : { ...result, text: `${result.text}\n\n[讨论参与者未完成：${result.status}]\n${JSON.stringify(result.outcome)}` };
  }

  async readDelegation(source: string, raw: unknown) {
    await this.agent(source);
    const { sessionId, offset, limit, throughSeq } = delegationReadRequest.parse(raw);
    const binding = await this.bindings.readDelegated(sessionId);
    if (binding?.delegation.parentSessionId !== source) throw new Error('只能读取由本会话创建的委派会话');
    const agent = await this.agent(sessionId);
    const all = agent.session.snapshotEvents();
    const boundary = throughSeq ?? all.at(-1)?.seq ?? 0;
    const events = all.filter(event => event.seq <= boundary);
    const end = events.findLast(event => event.type === 'turn/end');
    const queued = agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0;
    const text = events.flatMap(event => event.type === 'assistant/message' ? event.data.message.content.flatMap(part => part.type === 'text' ? [part.text] : []) : []).join('\n\n');
    // Native children have no recovery flow: an unstarted prompt is resent by retrying create; an interrupted turn needs the user.
    const unsettled = binding.harness === 'dsh' ? (binding.locked && !end ? (this.fresh(agent) ? 'not-started' : 'interrupted') : undefined)
      : ('pending' in binding && binding.pending) || (binding.locked && !end) ? 'recovery-required' : undefined;
    return { sessionId, harness: binding.harness, status: agent.status === 'running' ? 'running' : queued ? 'queued'
      : unsettled ?? (end?.type === 'turn/end' ? end.data.reason.kind : 'idle'),
      outcome: end?.type === 'turn/end' ? end.data.reason : null,
      text: text.slice(offset, offset + limit), truncated: offset + limit < text.length, totalChars: text.length, throughSeq: boundary,
      nextOffset: offset + limit < text.length ? offset + limit : null,
    };
  }

  private async notifyDelegation(id: string): Promise<void> {
    await this.bindings.serial(`notify:${id}`, async () => {
      if (!(await this.bindings.readDelegated(id))) return;
      const child = await this.agent(id);
      await child.whenIdle();
      const binding = await this.bindings.readDelegated(id);
      if (!binding) return;
      const end = child.session.snapshotEvents().findLast(event => event.type === 'turn/end');
      if (!end || binding.delegation.notifiedSeq !== undefined) return;
      if (binding.delegation.reportBack === false) {
        binding.delegation.notifiedSeq = end.seq;
        await this.bindings.writeDelegated(binding);
        return;
      }
      const parentId = binding.delegation.parentSessionId;
      if ((await this.bindings.read(parentId))?.pending && this.ctx.agents.get(SessionId(parentId))?.status !== 'running') return;
      const parent = await this.agent(parentId);
      if (this.stopped) return;
      const marker = `DSH delegation ${id}:${end.seq}`;
      const delivered = (message: { source: unknown }) => { const source = message.source as { kind?: string; summary?: string }; return source.kind === 'dsh-harness-provider' && source.summary === marker; };
      if (!parent.inbox.nextTurn.some(delivered) && !parent.inbox.nextStep.some(delivered)
        && !parent.session.snapshotEvents().some(event => event.type === 'user/message' && delivered(event.data))) {
        parent.followup(createUserMessage({ source: { kind: 'dsh-harness-provider', form: 'notice', summary: marker },
          content: [{ type: 'text', text: `委派会话 ${id} 已结束，状态：${end.data.reason.kind}。请使用委派查询入口分页读取完整结果，然后继续原任务。不要重复创建该任务。` }] }));
        await this.ctx.sessions.flush(parent.session);
      }
      binding.delegation.notifiedSeq = end.seq;
      await this.bindings.writeDelegated(binding);
    });
  }

  /**
   * After a worktree session's turn, asks whether to merge its changes back and remove the worktree: a delegation in its
   * own session, a teammate in the Team's Lead (the host takes no question from a subagent session), one at a time.
   */
  private async offerWorktreeMerge(id: string): Promise<void> {
    // ponytail: a question left open when the host stops is not restored; the next finished turn asks again.
    const name = this.memberName(id); // Read at turn end, before the host unloads an idle teammate.
    await this.bindings.serial(`worktree:${id}`, async () => {
      const delegation = (await this.bindings.read(id))?.delegation;
      const worktree = delegation?.worktree;
      if (!delegation || !worktree || worktree.removed || !await worktreeChanged(worktree)) return;
      const teammate = delegation.requestHash.startsWith(TEAMMATE_REQUEST_PREFIX);
      // A teammate the Lead has already set to work again is asked after that turn instead of merged mid-turn.
      const busy = () => { const member = this.ctx.agents.get(SessionId(id)); return !!member && (member.status === 'running' || member.inbox.nextTurn.length > 0 || member.inbox.nextStep.length > 0); };
      if (teammate && busy()) return;
      const asker = teammate ? this.ctx.agents.get(SessionId(delegation.parentSessionId)) : await this.agent(id);
      if (!asker) return; // A Lead not loaded is asked after the teammate's next turn.
      const [merge, discard, later] = ['合并并删除 worktree', '放弃改动并删除 worktree', '暂不处理'];
      const subject = teammate ? `队友 ${name} ` : '委派任务';
      const answer = await this.bindings.serial(`worktree-question:${asker.id}`, () => this.ctx.userQuestions.ask({ agent: asker, questions: [{ id: 'worktree', question: `${subject}在独立 worktree 中有未合并的改动，如何处理？`,
        detail: `worktree：${worktree.path}\n合并会把改动作为未提交修改应用到 ${worktree.repo}，不会创建提交；有冲突时不应用任何改动。${teammate ? '\n合并或放弃后，该队友不能再继续工作。' : ''}`,
        options: [{ label: merge, description: '三方合并到主目录后删除 worktree' }, { label: discard, description: '丢弃全部改动' }, { label: later, description: '保留 worktree，下一轮结束时再问' }] }] }));
      const choice = answer.answers.find(entry => entry.id === 'worktree')?.selected[0];
      if (choice !== merge && choice !== discard) return;
      // Outcomes go where the question was answered, and a Lead hears them once its running turn is over.
      const notice = (summary: string, text: string) => teammate
        ? void asker.whenIdle().then(() => this.notice(asker, summary, text)).catch(() => {}) : this.notice(asker, summary, text);
      if (teammate && busy()) {
        await notice('worktree 暂未处理', `队友 ${name} 已开始新一轮，worktree 改动暂未${choice === merge ? '合并' : '放弃'}；该轮结束后会再次询问。`);
        return;
      }
      if (choice === merge) {
        const conflicts = await mergeWorktree(worktree);
        if (conflicts.length) {
          await notice('worktree 合并冲突', `合并冲突，未应用任何改动，worktree 已保留：\n${conflicts.map(path => `- ${path}`).join('\n')}\n请处理冲突后在下一轮结束时再合并，或选择放弃。`);
          return;
        }
      }
      const live = this.runner.live.get(id);
      if (live) { await live.session.close(); this.runner.live.delete(id); }
      await removeWorktree(worktree);
      await this.bindings.serial(id, async () => {
        const binding = await this.bindings.read(id);
        if (!binding?.delegation?.worktree) return;
        binding.delegation.worktree.removed = true;
        await this.bindings.write(binding);
      });
      await notice(choice === merge ? 'worktree 已合并' : 'worktree 已删除', choice === merge
        ? `改动已作为未提交修改应用到 ${worktree.repo}，worktree 已删除。` : '已放弃 worktree 中的改动并删除 worktree。');
    });
  }

  /** A live Team member's model-facing name, or its Session id. */
  private memberName(id: string): string {
    const member = this.ctx.agents.get(SessionId(id));
    try { return (member && this.ctx.get('subagents')?.namesOf(member).self) || id; } catch { return id; }
  }

  private sessionCwd(agent: Awaited<ReturnType<HarnessService['agent']>>, current?: Binding): string | undefined {
    const dir = agent.ctx && typeof agent.ctx.get === 'function' ? workingDirectory(agent) : undefined;
    return dir?.get?.(agent.session) ?? current?.cwd ?? agent.session.header.cwd;
  }

  /** Replace cleared model history only; append-origin events remain available to the UI and early forks. */
  private async clearNativeHistory(agent: Awaited<ReturnType<HarnessService['agent']>>, throughSeq: number): Promise<void> {
    const session = agent.session;
    const events = session.snapshotEvents();
    const groups: Array<typeof session.surface.nodes[number][]> = [];
    let group: typeof session.surface.nodes[number][] = [];
    for (const seq of session.surface?.nodes ?? []) {
      if (seq < throughSeq && events[seq]?.type !== 'system/message') group.push(seq);
      else if (group.length) { groups.push(group); group = []; }
    }
    if (group.length) groups.push(group);
    for (const nodes of groups) session.append('system/message', {
      turn: 1, step: 1, message: createSystemMessage(''),
    }, { surfaceOp: { op: 'replace', startSeq: nodes[0]!, endSeq: nodes[nodes.length - 1]! }, sourceEventSeqs: nodes });
    if (groups.length) await this.ctx.sessions.flush(session);
  }

  /** Maps permission conservatively by security tier across external Harnesses without silent elevation. */
  private mapPermission(fromHarness: string, fromPermission: string | undefined, toKind: BuiltinExternalHarness): string {
    const fromKind = this.kindOf(fromHarness);
    // One base offers the same modes, so the exact pick carries over.
    if (fromKind === toKind && fromPermission && fromPermission !== 'blocked') return fromPermission;
    // OpenCode's native mode follows user rules; it does not prove the source has full access.
    if (fromKind && fromKind !== 'opencode' && fromPermission && fromPermission === FULL_ACCESS[fromKind]) return FULL_ACCESS[toKind];
    if (fromPermission === 'read-only' || fromPermission === 'plan') return isFullAccessOnly(toKind) ? 'blocked' : DISCUSSION_PERMISSION[toKind];
    // Only a mode that already approves on its own becomes the target's automatic one; one that asks first keeps asking.
    if (!fromPermission || (fromKind && !isFullAccessOnly(fromKind) && fromPermission === AUTOMATIC_PERMISSION[fromKind])) return AUTOMATIC_PERMISSION[toKind];
    return MANUAL_PERMISSION[toKind];
  }

  /** Resets an invalid external model route (e.g. from a prior Harness request header) back to DSH's default model. */
  private async ensureNativeModelRoute(agent: Awaited<ReturnType<HarnessService['agent']>>): Promise<void> {
    const modelApi = (agent as unknown as { model?: { current?: () => { provider: string; model: string } | undefined; select?: (selection: { provider: string; model: string; reasoningEffort?: unknown }) => void } }).model;
    const current = modelApi?.current?.();
    if (!current || typeof modelApi?.select !== 'function') return;
    const providers = (this.ctx.get('llm') as { listProviders?: () => Array<{ id: string }> } | undefined)?.listProviders?.();
    const valid = providers ? providers.some(provider => provider.id === current.provider) : !Object.hasOwn(this.adapters, current.provider);
    if (valid) return;
    const fallback = this.ctx.get('agentDefaultModel')?.currentSelection?.();
    if (!fallback?.provider || !fallback?.model) return;
    if (providers && !providers.some(provider => provider.id === fallback.provider)) return;
    modelApi.select(fallback);
    await this.ctx.sessions.flush?.(agent.session);
  }

  async select(raw: unknown) {
    const request = selectRequest.parse(raw);
    return this.bindings.serial(request.sessionId, async () => {
      const agent = await this.agent(request.sessionId);
      const current = await this.bindings.read(request.sessionId);
      if (await this.bindings.managedOwner(request.sessionId)) throw new Error('受控会话的 Harness 由工单管理方决定');
      const delegated = await this.bindings.readDelegated(request.sessionId);
      if (delegated) throw new Error(delegated.delegation.discussion ? '只读会话不能切换 Harness' : '委派会话不能切换 Harness');
      if (this.hasPendingRequest(agent)) throw new Error('请先等待当前请求结束');
      if (current?.pending) throw new Error('请先等待当前请求结束并处理未确认结果');
      if (current?.fileRewind) throw new Error('请先完成文件与对话恢复，再切换 Harness');
      const live = this.runner.live.get(request.sessionId);
      if (live?.session.hasBackgroundTasks?.()) throw new Error('当前会话有后台任务，请等待任务结束后再切换 Harness');

      const fromHarness = current?.harness ?? 'dsh';
      if (fromHarness !== request.harness && request.harness !== 'dsh') {
        if (!this.adapters[request.harness]) throw new Error(this.missingAdapterMessage(request.harness));
        if (!this.isHarnessInstalled(request.harness)) throw new Error(`${this.labelOf(request.harness)} 未安装，请先安装对应 CLI`);
      }
      const cwd = this.sessionCwd(agent, current);
      if (fromHarness !== request.harness && request.harness !== 'dsh' && !cwd) throw new Error('请先连接工作目录');

      const events = agent.session.snapshotEvents();
      const inherited = agent.session.inheritedEventCount ?? 0;
      const started = !this.unstarted(agent);
      const anchor = conversationAnchor(events);
      const nativeSel = current ? undefined : await this.bindings.readNativeSelection(request.sessionId);
      const existingStash = current?.stashed ?? nativeSel?.stashed;
      const validStash = existingStash && existingStash.anchorSeq === anchor ? existingStash : undefined;
      const clearedThroughSeq = current?.clearedThroughSeq ?? nativeSel?.clearedThroughSeq;
      const linked = current?.linked ?? nativeSel?.linked;
      const linkedPaths = current?.linkedPaths ?? nativeSel?.linkedPaths;

      const defaults = await this.bindings.readDefaults();
      await this.bindings.writeDefaults({ ...defaults, harness: request.harness });

      let binding: Binding | undefined = fromHarness === request.harness ? current : undefined;
      let restoredOriginal = false;

      if (fromHarness === request.harness) {
        if (request.harness === 'dsh' && !nativeSel) {
          await this.bindings.writeNativeSelection(request.sessionId, undefined, {
            ...(validStash ? { stashed: validStash } : {}),
            ...(clearedThroughSeq !== undefined ? { clearedThroughSeq } : {}),
            ...(linked?.length ? { linked } : {}),
            ...(linkedPaths?.length ? { linkedPaths } : {}),
          });
        }
      } else {
        if (live) { await live.session.close(); this.runner.live.delete(request.sessionId); }
        this.runner.retainedSubagents.delete(request.sessionId);
        this.rewindPreviews.delete(request.sessionId);

        if (validStash && validStash.harness === request.harness && this.adapters[validStash.harness]) {
          const restored: Binding = {
            version: 1,
            sessionId: request.sessionId,
            harness: validStash.harness,
            cwd: cwd!,
            locked: started,
            ...(validStash.model ? { model: validStash.model } : {}),
            ...(validStash.thinking ? { thinking: validStash.thinking } : {}),
            ...(validStash.permission ? { permission: validStash.permission } : {}),
            ...(validStash.beforePlan ? { beforePlan: validStash.beforePlan } : {}),
            ...(validStash.configs ? { configs: validStash.configs } : {}),
            ...(validStash.nativeRef ? { nativeRef: validStash.nativeRef } : {}),
            ...(validStash.turns ? { turns: validStash.turns } : {}),
            ...(validStash.usage ? { usage: validStash.usage } : {}),
            ...(validStash.carry ? { carry: validStash.carry } : {}),
            ...(validStash.clearedThroughSeq !== undefined ? { clearedThroughSeq: validStash.clearedThroughSeq } : {}),
            ...(linked?.length ? { linked } : {}),
            ...(linkedPaths?.length ? { linkedPaths } : {}),
          };
          await this.bindings.write(restored);
          binding = restored;
          restoredOriginal = true;
        } else {
          const nextStash: StashedHarness | undefined = current && (current.nativeRef || current.turns?.length) ? {
            harness: current.harness,
            anchorSeq: anchor,
            ...(current.nativeRef ? { nativeRef: current.nativeRef } : {}),
            ...(current.turns ? { turns: current.turns } : {}),
            ...(current.usage ? { usage: current.usage } : {}),
            ...(current.carry ? { carry: current.carry } : {}),
            ...(current.clearedThroughSeq !== undefined ? { clearedThroughSeq: current.clearedThroughSeq } : {}),
            ...(current.model ? { model: current.model } : {}),
            ...(current.thinking ? { thinking: current.thinking } : {}),
            ...(current.permission ? { permission: current.permission } : {}),
            ...(current.beforePlan ? { beforePlan: current.beforePlan } : {}),
            ...(current.configs ? { configs: current.configs } : {}),
          } : validStash;

          if (request.harness === 'dsh') {
            if (clearedThroughSeq !== undefined) await this.clearNativeHistory(agent, clearedThroughSeq);
            await this.bindings.writeNativeSelection(request.sessionId, undefined, {
              ...(nextStash ? { stashed: nextStash } : {}),
              ...(clearedThroughSeq !== undefined ? { clearedThroughSeq } : {}),
              ...(linked?.length ? { linked } : {}),
              ...(linkedPaths?.length ? { linkedPaths } : {}),
            });
            await this.ensureNativeModelRoute(agent);
          } else {
            let carry: Binding['carry'];
            if (!started) {
              const fromSeq = clearedThroughSeq ?? 0;
              carry = inherited > fromSeq ? { throughSeq: inherited, ...(fromSeq > 0 ? { fromSeq } : {}) } : undefined;
            } else {
              const minSeq = clearedThroughSeq ?? 0;
              const throughSeq = events.length;
              const hasContent = events.some(event => event.seq >= minSeq && event.seq < throughSeq
                && ((event.type === 'user/message' && event.data.source.kind === 'user') || event.type === 'assistant/message'));
              if (hasContent) carry = { throughSeq, ...(minSeq > 0 ? { fromSeq: minSeq } : {}), reason: 'switch' };
            }
            const toKind = this.kindOf(request.harness);
            const permissionHint = current && toKind ? this.mapPermission(current.harness, current.permission, toKind) : undefined;
            binding = await this.bind(agent, request.sessionId, request.harness, {
              locked: started,
              ...(cwd ? { cwd } : {}),
              ...(carry ? { carry } : {}),
              ...(clearedThroughSeq !== undefined ? { clearedThroughSeq } : {}),
              ...(nextStash ? { stashed: nextStash } : {}),
              ...(linked?.length ? { linked } : {}),
              ...(linkedPaths?.length ? { linkedPaths } : {}),
            }, permissionHint);
          }
        }

        if (started) {
          const fromLabel = this.labelOf(fromHarness), toLabel = this.labelOf(request.harness);
          const detail = restoredOriginal ? `已从 ${fromLabel} 切换回 ${toLabel}（保留原原生上下文）。`
            : request.harness === 'dsh' ? `已从 ${fromLabel} 切换至 ${toLabel}，后续将基于当前会话记录继续对话。`
            : binding?.carry ? `已从 ${fromLabel} 切换至 ${toLabel}，已携带此前对话记录（不含工具原始输出）；此前轮次不支持编辑或文件恢复。`
            : `已从 ${fromLabel} 切换至 ${toLabel}，将以空白上下文开始新对话。`;
          await this.notice(agent, SWITCH_NOTICE_SUMMARY, detail);
        }
      }

      // ponytail: DSH 0.1.6 only exposes preset-event invalidation; use a skill-specific event when available.
      // Re-announce the unchanged preset; no preset selection or durable event is written.
      const preset = this.ctx.get('sessionProjections')?.stateOf(agent.session, 'agentPreset') ?? agent.session.header.agentPreset;
      this.ctx.emit('agent-preset/selected', SessionId(request.sessionId), preset ?? '');
      return this.view(binding, false, agent.session.snapshotEvents());
    });
  }

  private hasPendingRequest(agent: Awaited<ReturnType<HarnessService['agent']>>): boolean {
    // Permission changes inject a next-step notice without waking the agent.
    return agent.status === 'running' || agent.inbox.nextTurn.length > 0
      || agent.inbox.nextStep.some(message => message.source?.kind !== 'user-approval');
  }

  private fresh(agent: Awaited<ReturnType<HarnessService['agent']>>): boolean {
    return !this.hasPendingRequest(agent)
      && !agent.session.snapshotEvents().some(event => event.type === 'turn/start' || event.type === 'user/message');
  }
  /** No prompt of its own yet: a new session, or a branch that has only its inherited history; its Harness can still change. */
  private unstarted(agent: Awaited<ReturnType<HarnessService['agent']>>): boolean {
    const inherited = agent.session.inheritedEventCount ?? 0;
    return !this.hasPendingRequest(agent)
      && !agent.session.snapshotEvents().some(event => event.seq >= inherited && isConversationEvent(event));
  }

  /** Bind a fresh session to a Harness, seeding permission from the native sandbox and model / thinking from the last pick. */
  private async bind(agent: Awaited<ReturnType<HarnessService['agent']>>, sessionId: string, harness: Binding['harness'], overrides: Partial<Pick<Binding, 'permission' | 'delegation' | 'cwd' | 'model' | 'thinking' | 'configs' | 'carry' | 'linked' | 'linkedPaths' | 'clearedThroughSeq' | 'stashed' | 'locked'>> = {}, permissionHint?: string): Promise<Binding> {
    const cwd = overrides.cwd ?? this.sessionCwd(agent);
    if (!cwd) throw new Error('请先连接工作目录');
    const binding: Binding = { version: 1, sessionId, harness, cwd, locked: false };
    const kind = this.kindOf(harness);
    const sandbox = this.ctx.get('sessionProjections')?.stateOf(agent.session, 'permissions')?.sandbox ?? this.ctx.get('shell')?.sandboxMode;
    const seeded = permissionHint ?? (sandbox && kind ? NATIVE_PERMISSION_MODES[kind][sandbox] : undefined);
    const remembered = rememberedDefaults(await this.bindings.readDefaults(), harness);
    if (isFullAccessOnly(kind)) binding.permission = harnessPermissionModeIdSchema.parse(seeded === 'default' ? 'default' : 'blocked');
    // Pi keeps its native full-access default; OpenCode starts with approval unless the session carries a mode.
    if (!seeded && (kind === 'pi' || kind === 'opencode')) binding.permission = harnessPermissionModeIdSchema.parse(kind === 'opencode' ? MANUAL_PERMISSION[kind] : FULL_ACCESS[kind]);
    if (kind === 'claude-code' || kind === 'antigravity') binding.permission = harnessPermissionModeIdSchema.parse(AUTOMATIC_PERMISSION[kind]);
    if (seeded || remembered) {
      const inspection = await this.inspection(binding);
      // Without a catalog to check, the mapped permission still beats the automatic default it would otherwise fall to.
      if ('error' in inspection && seeded) binding.permission = harnessPermissionModeIdSchema.parse(seeded);
      if (!('error' in inspection)) {
        if (seeded && inspection.permissionModes?.modes.some(mode => mode.id === seeded)) binding.permission = harnessPermissionModeIdSchema.parse(seeded);
        // The last model / thinking picked for this Harness carries into the new session while the catalog still offers it.
        const model = remembered?.model && inspection.catalog.models.find(entry => entry.ref.id === remembered.model!.id);
        if (model) binding.model = remembered!.model;
        const allowed = model?.supportedThinkingOptionIds ?? inspection.catalog.thinkingOptions.map(option => option.id);
        if (remembered?.thinking && inspection.catalog.thinkingOptions.some(option => option.id === remembered.thinking) && allowed.includes(remembered.thinking)) binding.thinking = remembered.thinking;
        else if (model?.defaultThinkingOptionId) binding.thinking = model.defaultThinkingOptionId;
      }
    }
    Object.assign(binding, overrides);
    await this.bindings.write(binding);
    return binding;
  }

  async models(raw: unknown) {
    const { sessionId, harness, workspaceId } = modelsRequest.parse(raw);
    const own = (await this.loadedAgent(sessionId))?.session.header.cwd ?? (await this.bindings.read(sessionId))?.cwd;
    const cwd = harness && workspaceId ? this.workspace(workspaceId).path : own;
    // A delegation target's default is what a delegation without a pick starts with (`startingModel` with `dispatch`).
    return this.modelsView(sessionId, harness, cwd, harness ? await this.dispatchDefaults(harness) : undefined);
  }

  /** The Settings page's dispatch pick: a Harness's catalog with its own defaults, read outside any session. */
  async dispatchModels(raw: unknown) {
    const { harness } = dispatchModelsRequest.parse(raw);
    return this.modelsView('', harness, homedir(), undefined);
  }

  private async modelsView(sessionId: string, harness: Binding['harness'] | undefined, cwd: string | undefined, remembered: RememberedHarnessDefaults | undefined) {
    const empty = { models: [], defaultModel: null, thinkingOptions: [], defaultThinkingOptionId: null, permissionModes: [], defaultPermissionModeId: null, configOptions: [] };
    if (harness && !cwd) return { ...empty, error: '请先连接工作目录' };
    // A delegation target reads its catalog without binding this session to it.
    const binding: Binding | undefined = harness ? { version: 1, sessionId, harness, cwd: cwd!, locked: false } : await this.bindings.read(sessionId);
    if (!binding) return { ...empty, error: null };
    if (!this.adapters[binding.harness]) return { ...empty, error: this.missingAdapterMessage(binding.harness) };
    const pushed = !harness && !!this.pushed(binding);
    const inspection = await this.inspection(binding, !harness);
    if ('error' in inspection) return { ...empty, error: inspection.error };
    const { catalog } = inspection;
    const last = remembered?.model && catalog.models.find(model => model.ref.id === remembered.model!.id);
    const defaultId = last ? last.ref.id : catalog.defaultModel?.id;
    const fallback = defaultId !== undefined ? catalog.models.find(model => model.ref.id === defaultId) : undefined;
    const current = catalog.models.find(model => model.ref.id === binding.model?.id) ?? fallback;
    const allowed = current?.supportedThinkingOptionIds ?? catalog.thinkingOptions.map(option => option.id);
    const lastThinking = remembered?.thinking && catalog.thinkingOptions.some(option => option.id === remembered.thinking) && allowed.includes(remembered.thinking) ? remembered.thinking : undefined;
    const defaultThinking = current?.defaultThinkingOptionId ?? catalog.defaultThinkingOptionId;
    const kind = this.kindOf(binding.harness);
    const baiduModels = new Map<string, string>();
    for (const model of catalog.models) {
      if (!isDshModel(model.ref)) continue;
      try {
        const [provider, id] = dshModelRoute(model.ref.id);
        if (provider === 'baidu-oneapi') baiduModels.set(model.ref.id, id);
      } catch { /* Ignore malformed external refs in adapter catalogs. */ }
    }
    const oneApiQuota = this.metaOf(binding.harness)?.oneApiQuota;
    const [metadata, baiduMetadata] = await Promise.all([
      this.metaOf(binding.harness)?.modelMetadata?.(binding.cwd).catch(() => parseOneApiModelMetadata(null)) ?? this.billingMetadata(() => oneApiQuota && (binding.harness === 'ducc' || binding.harness === 'ducx')
        ? this.baiduModelCredentials() : oneApiQuota?.credentials()),
      baiduModels.size ? this.billingMetadata(() => this.baiduModelCredentials(), true) : parseOneApiModelMetadata(null),
    ]);
    return {
      models: catalog.models.map(model => {
        // The gateway names models as ducx does; a ref the adapter encoded (b64.…, e.g. a Chinese name) is read back first,
        // and Claude Code's context-window suffix (`[1m]`) is stripped when the gateway only lists the bare model name.
        const name = modelValue(model.ref);
        const multiplier = isDshModel(model.ref)
          ? baiduMetadata.multipliers.get(baiduModels.get(model.ref.id) ?? '')
          : metadata.multipliers.get(name) ?? metadata.multipliers.get(name.replace(/\[\d+[km]\]$/i, ''));
        const status = isDshModel(model.ref)
          ? baiduModels.has(model.ref.id) ? baiduMetadata.statuses.get(baiduModels.get(model.ref.id)!) ?? { status: 'gray' as const } : undefined
          : metadata.statuses.get(name) ?? metadata.statuses.get(name.replace(/\[\d+[km]\]$/i, ''))
            ?? (binding.harness === 'ducc' || binding.harness === 'ducx' ? { status: 'gray' as const } : undefined);
        return { id: model.ref.id, label: model.label, resolved: model.resolvedModelLabel ?? null, thinkingOptionIds: model.supportedThinkingOptionIds ?? null,
          ...(multiplier !== undefined ? { billingMultiplier: multiplier } : {}), ...(status ? { modelStatus: status } : {}) };
      }),
      defaultModel: defaultId !== undefined ? { id: defaultId, label: fallback?.label ?? defaultId, resolved: fallback?.resolvedModelLabel ?? null } : null,
      thinkingOptions: catalog.thinkingOptions.map(option => ({ id: option.id, label: option.label })),
      defaultThinkingOptionId: lastThinking ?? (defaultThinking && allowed.includes(defaultThinking) ? defaultThinking : null),
      permissionModes: isFullAccessOnly(kind) ? [{ id: 'default', label: '完全访问', dangerous: true }] : (inspection.permissionModes?.modes ?? []).map(mode => ({ id: mode.id, label: mode.label, dangerous: mode.dangerous === true })),
      defaultPermissionModeId: inspection.permissionModes?.defaultModeId ?? null,
      configOptions: (catalog.configOptions ?? []).filter(option => supportsModelConfig(binding.harness, (binding.model ?? current?.ref)?.id, option.id, kind))
        .map(option => ({ id: option.id, label: option.label, description: option.description ?? null,
        currentValue: pushed ? option.currentValue : binding.configs?.[option.id] ?? option.currentValue,
        choices: option.choices?.map(choice => ({ value: choice.value, label: choice.label, description: choice.description ?? null })) ?? null })),
      error: null,
    };
  }

  private async baiduCredentials() {
    return await findDuccCredentials() ?? await findDucxCredentials() ?? findDuccLoginCredentials();
  }

  private async baiduModelCredentials(): Promise<OneApiCredentials | null> {
    const route = await this.nativeRoute('baidu-oneapi');
    return route?.baseURL ? { baseURL: new URL(route.baseURL).origin, username: '', token: route.apiKey } : this.baiduCredentials();
  }

  /** Optional metadata must not hide models when a login or request fails. */
  private async comateModelMetadata(credentials: OneApiCredentials): Promise<OneApiModelMetadata> {
    const account = await this.baiduCredentials();
    // The installed Comate credentials must never be sent to another provider's endpoint.
    if (!account || new URL(account.baseURL).origin !== new URL(credentials.baseURL).origin) return parseOneApiModelMetadata(null);
    return fetchComateModelMetadata(credentials.baseURL);
  }

  private async billingMetadata(read: () => Promise<OneApiCredentials | null> | undefined, complete = false): Promise<OneApiModelMetadata> {
    try {
      const credentials = await read();
      if (!credentials) return parseOneApiModelMetadata(null);
      const key = createHash('sha256').update(JSON.stringify([credentials.baseURL, credentials.username, credentials.token, complete])).digest('hex');
      const cached = this.modelMetadata.get(key);
      if (cached && cached.until > Date.now()) return await cached.work;
      const entry = { until: Infinity, work: fetchOneApiModelMetadata(credentials).then(async metadata => {
        if (complete) {
          const full = await this.comateModelMetadata(credentials).catch(() => parseOneApiModelMetadata(null));
          metadata = { multipliers: new Map([...full.multipliers, ...metadata.multipliers]), statuses: new Map([...full.statuses, ...metadata.statuses]) };
        }
        entry.until = Date.now() + this.settings().catalogCacheSeconds * 1000;
        return metadata;
      }, error => {
        if (this.modelMetadata.get(key) === entry) this.modelMetadata.delete(key);
        throw error;
      }) };
      this.modelMetadata.set(key, entry);
      return await entry.work;
    } catch { return parseOneApiModelMetadata(null); }
  }

  /** The directory this binding's live session pushed; a live session of another Harness says nothing about it. */
  private pushed(binding: Binding): Ready | undefined {
    const session = this.runner.live.get(binding.sessionId)?.session;
    return session?.harnessId === binding.harness ? session.inspect?.() : undefined;
  }
  private inspection(binding: Binding, live = true): Promise<Ready | { error: string }> {
    const pushed = live ? this.pushed(binding) : undefined;
    if (pushed) return Promise.resolve(pushed);
    const adapter = this.requireAdapter(binding.harness);
    if (typeof adapter.inspect !== 'function') return Promise.resolve({ error: 'Harness 未提供能力目录' });
    const key = `${binding.harness}\0${binding.cwd}`;
    const cached = this.catalogs.get(key);
    if (cached && cached.until > Date.now()) return cached.work;
    const entry = { until: Infinity, work: adapter.inspect({ cwd: binding.cwd }).then(result => {
      entry.until = Date.now() + (result.status === 'ready' ? this.settings().catalogCacheSeconds * 1000 : 10_000);
      return result.status === 'ready' ? result : { error: result.error.message };
    }, error => { if (this.catalogs.get(key) === entry) this.catalogs.delete(key); throw error; }) };
    this.catalogs.set(key, entry);
    return entry.work;
  }
  private async catalog(binding: Binding) {
    const inspection = await this.inspection(binding);
    return 'error' in inspection ? inspection : inspection.catalog;
  }

  /**
   * The model / thinking a delegated session starts with when the delegation picks one: checked against the catalog before
   * anything is created, filled from the Harness's last pick where omitted, and never written back as that last pick.
   */
  /** What a dispatched session starts on without a pick: the Harness's dispatch setting, else its last pick. */
  private async dispatchDefaults(harness: Binding['harness']): Promise<RememberedHarnessDefaults | undefined> {
    const setting = this.settings().dispatchModels?.[harness];
    if (!setting) return rememberedDefaults(await this.bindings.readDefaults(), harness);
    return { ...(setting.model ? { model: harnessModelRefSchema.parse({ id: setting.model }) } : {}),
      ...(setting.thinking ? { thinking: harnessThinkingOptionIdSchema.parse(setting.thinking) } : {}) };
  }

  /** `dispatch`: a Team teammate, delegation or discussion participant, whose unpicked half follows the dispatch setting. */
  private async startingModel(harness: Binding['harness'], cwd: string, pick: z.infer<typeof modelPick>, dispatch = false): Promise<Pick<Binding, 'model' | 'thinking'> | undefined> {
    if (!dispatch && !pick.model && !pick.thinking) return undefined;
    const name = this.labelOf(harness);
    const catalog = await this.catalog({ version: 1, sessionId: '', harness, cwd, locked: false });
    if ('error' in catalog) throw new Error(catalog.error);
    if (pick.model && !catalog.models.some(model => model.ref.id === pick.model)) {
      throw new Error(`${name} 没有模型 ${pick.model}；可用模型：${catalog.models.map(model => model.ref.id).join('、') || '无'}`);
    }
    const remembered = dispatch ? await this.dispatchDefaults(harness) : rememberedDefaults(await this.bindings.readDefaults(), harness);
    const modelId = pick.model ?? (remembered?.model && catalog.models.some(model => model.ref.id === remembered.model!.id) ? remembered.model.id : undefined);
    const entry = catalog.models.find(model => model.ref.id === (modelId ?? catalog.defaultModel?.id));
    const allowed: string[] = catalog.thinkingOptions.map(option => option.id).filter(id => !entry?.supportedThinkingOptionIds || entry.supportedThinkingOptionIds.includes(id));
    if (pick.thinking && !allowed.includes(pick.thinking)) {
      throw new Error(`${name} 的模型 ${entry?.ref.id ?? '默认模型'} 不支持推理强度 ${pick.thinking}；可用推理强度：${allowed.join('、') || '无'}`);
    }
    const thinking = pick.thinking ?? (remembered?.thinking && allowed.includes(remembered.thinking) ? remembered.thinking : entry?.defaultThinkingOptionId);
    // Both keys are set so a last-picked thinking level the picked model lacks cannot come back through `bind`.
    return { model: modelId ? harnessModelRefSchema.parse({ id: modelId }) : undefined, thinking: thinking ? harnessThinkingOptionIdSchema.parse(thinking) : undefined };
  }

  /** What a discussion can pick per participant: each external Harness's models and thinking levels in the source workspace. */
  async delegationModels(source: string) {
    const cwd = (await this.agent(source)).session.header.cwd;
    if (!cwd) throw new Error('请先连接工作目录');
    const targets = this.availableExternalHarnesses();
    return Object.fromEntries(await Promise.all(targets.map(async harness => {
      const catalog = await this.catalog({ version: 1, sessionId: source, harness, cwd, locked: false })
        .catch(error => ({ error: error instanceof Error ? error.message : String(error) }));
      if ('error' in catalog) return [harness, { error: catalog.error }];
      const levels = catalog.thinkingOptions.map(option => option.id);
      return [harness, { models: catalog.models.map(model => ({ id: model.ref.id, label: model.label,
        thinking: model.supportedThinkingOptionIds ? levels.filter(id => model.supportedThinkingOptionIds!.includes(id)) : levels })) }];
    })));
  }

  async selectModel(raw: unknown) {
    const request = modelRequest.parse(raw);
    return this.bindings.serial(request.sessionId, async () => {
      const agent = await this.agent(request.sessionId);
      const binding = await this.bindings.read(request.sessionId);
      if (!binding) throw new Error('请使用 DSH 原生模型选择器');
      if (this.hasPendingRequest(agent) || binding.pending || binding.fileRewind) throw new Error('请等待当前请求结束');
      const catalog = await this.catalog(binding);
      if ('error' in catalog) throw new Error(catalog.error);
      const entry = catalog.models.find(model => model.ref.id === request.model);
      if (!entry) throw new Error('Harness 未提供这个模型');
      const model = harnessModelRefSchema.parse({ id: request.model });
      if (binding.nativeRef && this.kindOf(binding.harness) === 'codex' && this.usesDshModels(binding.harness) && isDshModel(binding.model) !== isDshModel(model)) {
        throw new Error('Codex 会话开始后不能在原生模型与 DSH 外部模型之间切换，请新建会话后再选择');
      }
      const live = this.liveOf(request.sessionId);
      // A gateway Harness (ducc, ducx) fixes its launch policy to the model it started with, and ducc's PreModelSwitch hook refuses any
      // other model in the running process: like a DSH external model, the switch closes the process and the next turn resumes on the new model.
      if (live && (this.metaOf(binding.harness)?.oneApiQuota || (this.usesDshModels(binding.harness) && (isDshModel(binding.model) || isDshModel(model))))) {
        if (live.session.hasBackgroundTasks?.()) throw new Error(this.metaOf(binding.harness)?.oneApiQuota ? '请等待后台任务结束后再切换模型' : '请等待后台任务结束后再切换模型服务商');
        await live.session.close(); this.runner.live.delete(request.sessionId);
      } else if (live) await this.applyLive(request.sessionId, { type: 'model.select', model });
      binding.model = model;
      // A thinking level the new model does not support falls back to the Harness default.
      if (binding.thinking && entry.supportedThinkingOptionIds && !entry.supportedThinkingOptionIds.includes(binding.thinking)) delete binding.thinking;
      if (!binding.thinking && entry.defaultThinkingOptionId) binding.thinking = entry.defaultThinkingOptionId;
      await this.bindings.write(binding);
      await this.remember(binding);
      return this.view(binding);
    });
  }

  async selectThinking(raw: unknown) {
    const request = thinkingRequest.parse(raw);
    return this.bindings.serial(request.sessionId, async () => {
      const agent = await this.agent(request.sessionId);
      const binding = await this.bindings.read(request.sessionId);
      if (!binding) throw new Error('请使用 DSH 原生模型选择器');
      if (this.hasPendingRequest(agent) || binding.pending || binding.fileRewind) throw new Error('请等待当前请求结束');
      const catalog = await this.catalog(binding);
      if ('error' in catalog) throw new Error(catalog.error);
      const modelId = binding.model?.id ?? catalog.defaultModel?.id;
      const model = catalog.models.find(entry => entry.ref.id === modelId);
      const allowed = model?.supportedThinkingOptionIds ?? catalog.thinkingOptions.map(option => option.id);
      if (!catalog.thinkingOptions.some(option => option.id === request.thinking) || !allowed.includes(harnessThinkingOptionIdSchema.parse(request.thinking))) {
        throw new Error('当前模型不支持这个推理强度');
      }
      const thinkingOptionId = harnessThinkingOptionIdSchema.parse(request.thinking);
      const live = this.liveOf(request.sessionId);
      if (live && this.usesDshModels(binding.harness) && isDshModel(binding.model)) {
        if (live.session.hasBackgroundTasks?.()) throw new Error('请等待后台任务结束后再切换推理强度');
        await live.session.close(); this.runner.live.delete(request.sessionId);
      } else if (live) await this.applyLive(request.sessionId, { type: 'thinking.select', thinkingOptionId });
      binding.thinking = thinkingOptionId;
      await this.bindings.write(binding);
      await this.remember(binding);
      return this.view(binding);
    });
  }

  private liveOf(sessionId: string) {
    const live = this.runner.live.get(sessionId);
    if (!live) return undefined;
    if (live.ended) { this.runner.live.delete(sessionId); return undefined; }
    return live;
  }

  private async applyLive(sessionId: string, command: HostCommand): Promise<void> {
    const live = this.liveOf(sessionId);
    if (!live) return;
    const result = await live.session.execute(command as never);
    // A permission change that restarts the process closes it; a rapid follow-up change simply persists on the binding.
    if (!result.ok && result.error.code === 'invalidState' && result.error.message === 'ACP session closed') {
      this.runner.live.delete(sessionId);
      return;
    }
    unwrap(result);
  }

  /** Persist the session's model / thinking as the Harness default for future sessions. */
  private async remember(binding: Binding): Promise<void> {
    const defaults = await this.bindings.readDefaults();
    await this.bindings.writeDefaults({ ...defaults, [binding.harness]: { ...(binding.model ? { model: binding.model } : {}), ...(binding.thinking ? { thinking: binding.thinking } : {}) } });
  }

  async selectPermission(raw: unknown) {
    const request = permissionRequest.parse(raw);
    return this.bindings.serial(request.sessionId, async () => {
      const agent = await this.agent(request.sessionId);
      const binding = await this.bindings.read(request.sessionId);
      if (!binding) throw new Error('请使用 DSH 原生权限选择器');
      if (isFullAccessOnly(this.kindOf(binding.harness)) && request.permission !== 'default') throw new Error(`${this.labelOf(binding.harness)} 仅支持完全访问`);
      if (binding.delegation?.discussion) throw new Error('只读会话权限已锁定，不能切换权限模式');
      if (this.hasPendingRequest(agent) || binding.pending || binding.fileRewind) throw new Error('请等待当前请求结束');
      const inspection = await this.inspection(binding);
      if ('error' in inspection) throw new Error(inspection.error);
      if (!inspection.permissionModes?.modes.some(mode => mode.id === request.permission)) throw new Error('这个 Harness 不支持切换权限模式');
      const permissionModeId = harnessPermissionModeIdSchema.parse(request.permission);
      await this.applyLive(request.sessionId, { type: 'permissionMode.select', permissionModeId });
      binding.permission = permissionModeId;
      await this.bindings.write(binding);
      return this.view(binding);
    });
  }

  /**
   * Replaces the other projects the session's Harness may work in. Neither agent can change them on an open session, so
   * a live process is closed and the next turn resumes with the new set.
   */
  async linkProjects(raw: unknown) {
    const request = linkRequest.parse(raw);
    return this.bindings.serial(request.sessionId, async () => {
      const agent = await this.agent(request.sessionId);
      const binding = await this.bindings.read(request.sessionId);
      if (!binding) throw new Error('关联项目仅支持 Codex / Claude Code 会话');
      if (binding.delegation?.discussion) throw new Error('只读会话不能关联项目');
      if (this.hasPendingRequest(agent) || binding.pending || binding.fileRewind) throw new Error('请等待当前请求结束');
      // A worktree delegation works in a checkout of its source repository; linking that repository would bypass the merge.
      const own = [binding.cwd, binding.delegation?.worktree?.repo];
      for (const id of request.workspaceIds) if (own.includes(this.workspace(id).path)) throw new Error('不能关联会话自己的项目');
      // The paths come off the wire, whatever the panel offered: each must be an existing absolute directory.
      const workspaceIds = [...request.workspaceIds], paths: string[] = [];
      for (const given of request.paths) {
        if (!isAbsolute(given)) throw new Error('目录必须是绝对路径');
        const path = resolve(given);
        if (!(await stat(path).catch(() => undefined))?.isDirectory()) throw new Error(`目录不存在或无法读取：${path}`);
        if (own.includes(path)) throw new Error('不能关联会话自己的项目');
        // A registered project is linked as one: it keeps its name and follows the project list.
        const registered = this.ctx.get('workspaceRegistry')?.list().find(workspace => workspace.path === path);
        if (!registered) { if (!paths.includes(path)) paths.push(path); }
        else if (!workspaceIds.includes(registered.id)) workspaceIds.push(registered.id);
      }
      const live = this.runner.live.get(request.sessionId);
      if (live?.session.hasBackgroundTasks?.()) throw new Error('后台任务仍在运行，结束后再调整关联项目');
      if (live) {
        const subagents = live.session.subagents?.();
        if (subagents?.length) this.runner.retainedSubagents.set(request.sessionId, subagents);
        await live.session.close(); this.runner.live.delete(request.sessionId);
      }
      binding.linked = workspaceIds.length ? workspaceIds : undefined;
      binding.linkedPaths = paths.length ? paths : undefined;
      await this.bindings.write(binding);
      return this.view(binding);
    });
  }

  /** One level of the Host's folders for picking a directory to link: plain subdirectories, hidden ones left out. */
  async directories(raw: unknown) {
    const { sessionId, path } = directoriesRequest.parse(raw);
    await this.agent(sessionId);
    if (!await this.bindings.read(sessionId)) throw new Error('关联项目仅支持 Codex / Claude Code 会话');
    if (path !== undefined && !isAbsolute(path)) throw new Error('目录必须是绝对路径');
    const directory = path === undefined ? homedir() : resolve(path);
    const names = (await readdir(directory, { withFileTypes: true }).catch(() => { throw new Error(`无法读取目录：${directory}`); }))
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).map(entry => entry.name).sort((a, b) => a.localeCompare(b));
    const parent = dirname(directory);
    // ponytail: the first 500 folders of a level; add paging or a filter if a directory that large has to be browsed.
    return { path: directory, parent: parent === directory ? null : parent, entries: names.slice(0, 500).map(name => ({ name, path: join(directory, name) })), truncated: names.length > 500 };
  }

  async selectConfig(raw: unknown) {
    const request = configRequest.parse(raw);
    return this.bindings.serial(request.sessionId, async () => {
      const agent = await this.agent(request.sessionId);
      const binding = await this.bindings.read(request.sessionId);
      if (!binding) throw new Error('请使用 DSH 原生配置');
      if (binding.delegation?.discussion) throw new Error('只读会话不能修改 Harness 配置');
      if (this.hasPendingRequest(agent) || binding.pending || binding.fileRewind) throw new Error('请等待当前请求结束');
      if (!supportsModelConfig(binding.harness, binding.model?.id, request.configId, this.kindOf(binding.harness))) throw new Error('当前模型不支持这个配置');
      const catalog = await this.catalog(binding);
      if ('error' in catalog) throw new Error(catalog.error);
      const option = catalog.configOptions?.find(entry => entry.id === request.configId);
      if (!option || typeof option.currentValue !== typeof request.value
        || (option.choices && !option.choices.some(choice => choice.value === request.value))) throw new Error('Harness 未提供这个配置值');
      await this.applyLive(request.sessionId, { type: 'config.select', configId: option.id, value: request.value });
      binding.configs = { ...binding.configs, [option.id]: request.value };
      await this.bindings.write(binding);
      return this.view(binding);
    });
  }

  /**
   * `/goal` and `/compact` reach the Harness as typed, so its own command runs. `/clear` starts a fresh native context.
   * `/plan` switches the Harness's plan mode
   * (Claude Code's `plan` permission mode, Codex's plan collaboration mode): bare toggles, `off` leaves, text enters and sends it.
   */
  private async harnessCommand(sessionId: string, name: string, line: string, args: string, attachments: readonly CommandSubmitAttachment[], signal: AbortSignal): Promise<void> {
    // Command attachments are the prompt's own image / file-receipt parts; only the receipt id's brand differs.
    type Content = Parameters<Context['sessionController']['prompt']>[0]['content'];
    const send = (content: readonly ({ type: 'text'; text: string } | CommandSubmitAttachment)[]) => this.ctx.sessionController.prompt({
      sessionId: SessionId(sessionId), requestId: brandString<SessionRequestId>(`harness-${randomUUID()}`), mode: 'queue', content: content as Content }, signal);
    if (name === 'clear') {
      if (args || attachments.length) throw new Error('用法：/clear（不接受参数或附件）');
      await this.bindings.serial(sessionId, async () => {
        const agent = await this.agent(sessionId), binding = await this.bindings.read(sessionId);
        if (!binding) throw new Error('请使用 DSH 原生上下文管理');
        if (binding.fileRewind) throw new Error('请先完成文件与对话恢复');
        if (binding.pending || this.hasPendingRequest(agent)) throw new Error('请先结束当前请求并处理未确认结果');
        const live = this.runner.live.get(sessionId);
        if (live?.session.hasBackgroundTasks?.()) throw new Error('当前会话有后台任务，请等待任务结束后再清理上下文');
        const events = agent.session.snapshotEvents();
        if (live) { await live.session.close(); this.runner.live.delete(sessionId); }
        this.runner.retainedSubagents.delete(sessionId);
        delete binding.nativeRef; delete binding.usage; delete binding.turns; delete binding.pendingNative; delete binding.carry; delete binding.stashed;
        if (events.length) binding.clearedThroughSeq = events.length; else delete binding.clearedThroughSeq;
        await this.bindings.write(binding);
      });
      return;
    }
    if (name !== 'plan') { await send([{ type: 'text', text: line }, ...attachments]); return; }
    if (args === 'off' && attachments.length) throw new Error('/plan off 不能附带附件');
    const binding = await this.bindings.read(sessionId);
    if (!binding) throw new Error('请使用 DSH 原生计划模式');
    if (binding.delegation?.discussion) throw new Error('只读会话权限已锁定，不能切换计划模式');
    const inspection = await this.inspection(binding);
    if ('error' in inspection) throw new Error(inspection.error);
    const modes = inspection.permissionModes;
    const collaboration = inspection.catalog.configOptions?.find(option => option.id === 'collaboration_mode' && option.choices?.some(choice => choice.value === 'plan'));
    let active: boolean, enter: () => Promise<unknown>, leave: () => Promise<unknown>;
    if (modes?.modes.some(mode => mode.id === 'plan')) {
      const current = binding.permission ?? modes.defaultModeId;
      active = current === 'plan';
      enter = async () => {
        await this.bindings.serial(sessionId, async () => {
          const latest = await this.bindings.read(sessionId);
          if (latest) { latest.beforePlan = harnessPermissionModeIdSchema.parse(current); await this.bindings.write(latest); }
        });
        return this.selectPermission({ sessionId, permission: 'plan' });
      };
      leave = () => this.selectPermission({ sessionId, permission: binding.beforePlan ?? modes.defaultModeId });
    } else if (collaboration) {
      active = (binding.configs?.[collaboration.id] ?? collaboration.currentValue) === 'plan';
      enter = () => this.selectConfig({ sessionId, configId: collaboration.id, value: 'plan' });
      leave = () => this.selectConfig({ sessionId, configId: collaboration.id, value: collaboration.choices!.find(choice => choice.value !== 'plan')!.value });
    } else throw new Error('这个 Harness 没有计划模式');
    const message = args === 'off' ? '' : args;
    const on = args === 'off' ? false : message || attachments.length ? true : !active;
    if (on !== active) await (on ? enter() : leave());
    if (message || attachments.length) await send([...(message ? [{ type: 'text' as const, text: message }] : []), ...attachments]);
  }

  async usage(raw: unknown) {
    const { sessionId } = address.parse(raw);
    await this.agent(sessionId);
    const live = this.runner.live.get(sessionId);
    // Claude Code only reads its context window when asked (the adapter rate-limits repeats); the reading lands as a usage event.
    await live?.session.refreshUsage?.().catch(() => {});
    const usage = live?.usage ?? (await this.bindings.read(sessionId))?.usage;
    if (!usage || (usage.contextUsedTokens === undefined && usage.totalTokens === undefined)) return null;
    return { contextUsedTokens: usage.contextUsedTokens ?? null, contextWindowTokens: usage.contextWindowTokens ?? null, totalTokens: usage.totalTokens ?? null };
  }

  /** The `@` menu queries on every keystroke; a catalog read spawns the Harness program, so one read serves 30 seconds. */
  async plugins(raw: unknown): Promise<HarnessPlugin[]> {
    const { sessionId } = address.parse(raw);
    await this.state({ sessionId });
    const binding = await this.bindings.read(sessionId);
    const adapter = binding && this.adapters[binding.harness];
    if (!binding || !adapter?.listPlugins) return [];
    const key = `${binding.harness}\0${binding.cwd}`, cached = this.pluginCatalogs.get(key);
    if (cached && cached.until > Date.now()) return cached.plugins;
    const plugins = adapter.listPlugins({ cwd: binding.cwd });
    const entry = { until: Infinity, plugins };
    this.pluginCatalogs.set(key, entry);
    plugins.then(() => { entry.until = Date.now() + this.settings().pluginCacheSeconds * 1000; }, () => { if (this.pluginCatalogs.get(key) === entry) this.pluginCatalogs.delete(key); });
    return plugins;
  }

  async subagents(raw: unknown): Promise<HarnessSubagent[]> {
    const { sessionId } = address.parse(raw);
    await this.agent(sessionId);
    if (await this.bindings.read(sessionId)) {
      const live = this.runner.live.get(sessionId);
      return (live ? live.session.subagents?.() : this.runner.retainedSubagents.get(sessionId)) ?? [];
    }
    return this.nativeSubagents(sessionId);
  }

  /** A client shows this session; its Harness process is not reclaimed while it stays on screen. */
  async viewing(raw: unknown): Promise<null> {
    const { sessionId } = address.parse(raw);
    await this.agent(sessionId);
    this.runner.viewed(sessionId);
    return null;
  }

  /** A visible page watches cache changes; only Antigravity needs periodic native probes while its turn runs. */
  async *watchQuota(raw: unknown, signal: AbortSignal): AsyncIterable<null> {
    const { sessionId } = address.parse(raw), agent = await this.agent(sessionId);
    const binding = await this.bindings.read(sessionId);
    const cache = binding && this.harnessQuota(binding.harness);
    if (!cache || signal.aborted) return;
    let pending = true, closed = false, resume: (() => void) | undefined, timer: NodeJS.Timeout | undefined;
    const wake = () => { pending = true; resume?.(); };
    const off = cache.subscribe(wake);
    signal.addEventListener('abort', wake, { once: true });
    const schedule = () => {
      timer = setTimeout(() => { void poll(); }, this.settings().antigravityQuotaSeconds * 1000);
      timer.unref();
    };
    const poll = async () => {
      try {
        const current = await this.bindings.read(sessionId);
        if (!closed && !signal.aborted && !this.stopped && current?.harness === binding.harness && agent.status === 'running') cache.invalidate();
      } catch { /* The next interval retries; a failed query never discards the cache. */ }
      finally { if (!closed && !signal.aborted && !this.stopped) schedule(); }
    };
    if (this.kindOf(binding.harness) === 'antigravity') schedule();
    try {
      while (!signal.aborted) {
        if (!pending) await new Promise<void>(resolve => { resume = resolve; });
        if (signal.aborted) break;
        pending = false;
        yield null;
      }
    } finally {
      closed = true; off(); clearTimeout(timer); signal.removeEventListener('abort', wake);
    }
  }

  /** This plugin's settings for a remote page, which gets no Host settings form; secrets redacted, other plugins' namespaces never exposed. */
  async readSettings(raw: unknown) {
    z.object({}).strict().parse(raw);
    const settings = this.ctx.get('settings');
    const entry = settings?.describe({ redactSecrets: true }).find(row => row.ns === SETTINGS_ENTRY);
    return settings && entry ? { value: redactCustomHarnessEnv(entry.value) as Record<string, unknown>, user: redactCustomHarnessEnv(entry.user), revision: entry.revision, writable: settings.writable } : null;
  }

  /** Edits from a remote page; null when the Host refuses them (stale revision, invalid value), without the Host's error detail. */
  async updateSettings(raw: unknown) {
    const { ops, revision } = updateSettingsRequest.parse(raw);
    // State/config directories and executables stay off the page, so a remote page cannot redirect native processes.
    const bad = ops.find(op => ['root', 'codexCommand', 'codexConfigDir', 'claudeCommand', 'claudeConfigDir', 'customHarnesses'].includes(op.path[0]) || !Object.hasOwn(Config.dict!, op.path[0]));
    if (bad) throw new RemoteError('gateway/bad-request', `不能修改设置项 ${bad.path[0]}`, {});
    const settings = this.ctx.get('settings');
    if (!settings) return null;
    try { await settings.mutate(SETTINGS_ENTRY, ops as Parameters<typeof settings.mutate>[1], revision); } catch { return null; }
    return this.readSettings({});
  }

  /** DSH's own subagents: the durable descendant tree, each child's log observed read-only (its parent owns the child Agent). */
  // ponytail: every poll re-lists the tree and observes each child (cold reads are cached by revision); add a change feed if trees grow large.
  private async nativeSubagents(sessionId: string): Promise<HarnessSubagent[]> {
    const runtime = this.ctx.get('subagents'), query = this.ctx.get('sessionQuery');
    if (!runtime || !query) return [];
    const children = (await runtime.listDescendants(SessionId(sessionId))).flatMap(entry => entry.kind === 'child' ? [entry] : []).slice(-SUBAGENT_LIMIT);
    return Promise.all(children.map(async child => {
      const agent = this.ctx.agents.get(child.id), running = agent?.status === 'running';
      // A live child's session header times it even when its log cannot be read; a child that is gone falls back to now.
      let events: readonly SessionEvent[] = [], createdAt = agent?.session.header.createdAt;
      try {
        const observation = await query.observeSession(child.id, { projectionMode: 'none' });
        // A fork seeds the child with the parent's finished turns: only its own events say when it ran and what it was asked.
        try { events = observation.events.slice(observation.inheritedEventCount); createdAt = observation.header.createdAt; } finally { observation[Symbol.dispose](); }
      } catch { /* an unreadable child still lists, without content */ }
      return nativeSubagent({ id: child.id, parentId: child.depth > 1 ? child.parentId : null, label: child.label, running, createdAt }, events);
    }));
  }

  async quota(raw: unknown): Promise<Quota> {
    const { sessionId, provider: requestedProvider } = quotaRequest.parse(raw);
    const agent = await this.loadedAgent(sessionId);
    const binding = await this.bindings.read(sessionId);
    let provider = requestedProvider;
    let selectedModel: string | undefined;
    if (binding) {
      if (this.usesDshModels(binding.harness) && isDshModel(binding.model)) [provider, selectedModel] = dshModelRoute(binding.model!.id);
      // An external Harness probe spawns a throwaway CLI process, so reads answer the cached snapshot and only a
      // missing or reset snapshot, or a finished turn of a Harness that pushes nothing (in the background), starts a probe.
      else {
        const kind = this.kindOf(binding.harness);
        const prefix = kind === 'pi' ? 'openai-codex/' : kind === 'opencode' ? 'openai/' : undefined;
        if (prefix) {
          const inspection = binding.model ? undefined : await this.inspection(binding);
          const model = binding.model ?? (inspection && !('error' in inspection) ? inspection.catalog.defaultModel : undefined);
          if (!model || !modelValue(model).startsWith(prefix)) return null;
        }
        return this.harnessQuota(binding.harness)?.read() ?? null;
      }
    }
    if (!agent) return null; // An unloaded Team member's own route is read again once it runs.
    const selection = this.ctx.get('sessionProjections')?.stateOf(agent.session, 'modelSelection');
    provider ??= selection?.pending?.provider ?? selection?.lastUsed?.provider ?? agent.session.requestHeader()?.config.provider
      ?? this.ctx.get('agentDefaultModel')?.currentSelection().provider;
    if (provider === 'deepseek-account') {
      const account = this.ctx.get('deepseekAccount');
      if (!account) return null;
      return parseAccountBalance(await account.getBalance({ version: hostPackage.version, locale: Intl.DateTimeFormat().resolvedOptions().locale,
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 }), provider);
    }
    if (provider === 'baidu-oneapi') {
      selectedModel ??= selection?.pending?.model ?? selection?.lastUsed?.model ?? agent.session.requestHeader()?.config.model
        ?? this.ctx.get('agentDefaultModel')?.currentSelection().model;
      const credentials = await this.baiduCredentials();
      const key = createHash('sha256').update(JSON.stringify(credentials)).digest('hex');
      const [balance, metadata] = await Promise.all([
        credentials ? this.cachedQuota(`baidu-oneapi\0${key}`, () => fetchOneApiQuota(credentials, 'baidu-oneapi')).catch(() => null) : null,
        this.billingMetadata(() => this.baiduModelCredentials(), true),
      ]);
      if (!metadata.multipliers.size && !metadata.statuses.size) return balance;
      const multipliers = Object.fromEntries(metadata.multipliers), modelStatuses = Object.fromEntries(metadata.statuses);
      return balance?.kind === 'balance' ? { ...balance, multipliers, modelStatuses, selectedModel } : { kind: 'multipliers', source: provider, multipliers, modelStatuses, selectedModel };
    }
    const route = await this.nativeRoute(provider);
    if (!route) return null;
    const account = createHash('sha256').update(route.apiKey).digest('hex');
    return this.cachedQuota(`native\0${route.source}\0${route.baseURL}\0${account}`, () => fetchNativeQuota(route));
  }

  /** A finished turn is the moment an external Harness's account usage actually changed; refresh its cached quota unless sessions push it. */
  private async refreshHarnessQuota(sessionId: string): Promise<void> {
    const binding = await this.bindings.read(sessionId);
    if (binding && this.usesDshModels(binding.harness) && isDshModel(binding.model)) return;
    if (binding && this.kindOf(binding.harness) === 'opencode' && binding.model && !modelValue(binding.model).startsWith('openai/')) return;
    if (binding) this.harnessQuota(binding.harness)?.invalidate();
  }

  /** The shared quota cache of one external Harness; undefined when its adapter cannot inspect the account. */
  private harnessQuota(harness: Binding['harness']): HarnessQuotaCache | undefined {
    const adapter = this.adapters[harness];
    if (!adapter?.inspectAccount) return undefined;
    let cache = this.harnessQuotas.get(harness);
    if (!cache) this.harnessQuotas.set(harness, cache = new HarnessQuotaCache(() => adapter.inspectAccount!().then(account => isHarnessAccountSnapshot(account) ? accountQuota(account, harness) : account),
      undefined, this.metaOf(harness)?.seatQuota));
    return cache;
  }

  private cachedQuota(key: string, probe: () => Promise<Quota>): Promise<Quota> {
    const cached = this.quotas.get(key);
    if (cached && cached.until > Date.now()) return cached.work;
    const work = probe().catch(error => { this.quotas.delete(key); throw error; });
    this.quotas.set(key, { until: Date.now() + this.settings().quotaCacheSeconds * 1000, work });
    return work;
  }

  /** Endpoint and key of the native provider the session currently routes to; null when the host exposes neither. */
  private async nativeRoute(provider?: string): Promise<NativeRoute | null> {
    const ctx = this.ctx;
    const settings = ctx.get('settings');
    if (!provider || !settings) return null;
    const registration = ctx.get('llm')?.listConfigurableProviders().find(entry => entry.provider === provider);
    if (!registration) return null;
    let config = settings.describe().find(entry => entry.ns === registration.settingsNs)?.value;
    for (const key of registration.settingsPath) config = (config as Record<string, unknown> | undefined)?.[key];
    const section = config as { baseURL?: string; apiKeyEnv?: string } | undefined;
    const route = nativeQuotaRoute(provider, section);
    // llm-deepseek also accepts DEEPSEEK_BASE_URL, below its own settings section but above the shipped default.
    if (provider === 'deepseek-official' && !section?.baseURL) route.baseURL = process.env.DEEPSEEK_BASE_URL ?? route.baseURL;
    const { baseURL, apiKeyEnv } = route;
    if (!apiKeyEnv) return null;
    const stored = await ctx.get('credentials')?.resolve(apiKeyEnv as never);
    const apiKey = stored?.value ?? process.env[apiKeyEnv];
    return apiKey ? { provider, baseURL, apiKey, source: provider } : null;
  }

  private view(binding?: Binding, permanentLocked = false, events: readonly SessionEvent[] = []) {
    const authStatus = binding && !(this.usesDshModels(binding.harness) && isDshModel(binding.model))
      ? this.accountStatuses.get(binding.harness) : undefined;
    return { ...(authStatus ? { authStatus } : {}), harness: binding?.harness ?? 'dsh' as const, availableHarnesses: this.visibleHarnesses(), harnessCatalog: this.buildHarnessCatalog(),
      locked: Boolean(binding?.managedBy || binding?.delegation || permanentLocked),
      model: binding?.model?.id ?? null, thinking: binding?.thinking ?? null, permission: binding?.permission ?? null,
      configs: binding?.configs ?? {}, linked: binding ? linkedWorkspaces(this.ctx, binding).map(workspace => workspace.id as string) : [], linkedPaths: binding?.linkedPaths ?? [], recoveryRequired: !!binding?.pending, editableTurns: binding?.turns?.map(entry => entry.turn) ?? [],
      rewindRecoveryToken: binding?.fileRewind?.token ?? null,
      rewindableTurns: binding?.turns?.filter((entry, index, turns) => !!entry.checkpoint && turns.slice(index).every(turn => !!turn.checkpoint)).map(entry => entry.turn) ?? [],
      supersededTurns: supersededTurns(events) };
  }
  /** Whether the session runs on an external Harness, after its remembered Harness selection has been applied. */
  private async boundHarness(sessionId: string): Promise<boolean> {
    await this.state({ sessionId });
    return !!await this.bindings.read(sessionId);
  }
  /**
   * For reads only: undefined for a Team member the host has unloaded (an idle teammate, or any after a restart), which it
   * routes only through its Team; the next message to it restores it.
   */
  private async loadedAgent(id: string) {
    try { return await this.agent(id); }
    catch (error) { if ((error as { code?: unknown }).code === 'session/agent-busy') return undefined; throw error; }
  }
  private async agent(id: string) {
    // The host refuses its generic routing for subagent children (Team members among them); read the live child instead.
    const child = this.ctx.agents.get(SessionId(id));
    if (child?.session.header.origin === 'subagent') return child;
    const result = await this.ctx.sessionController.resolveAgent(SessionId(id));
    if ('error' in result) throw result.error;
    return result.agent;
  }

  private wrapCommands(ctx: Context): void {
    const controller = ctx.sessionController;
    const originalDescriptors = Object.fromEntries(['prompt', 'fork', 'selectModel', 'updateQueue'].map(key => [key, Object.getOwnPropertyDescriptor(controller, key)]));
    const native = {
      prompt: controller.prompt.bind(controller), fork: controller.fork.bind(controller),
      selectModel: controller.selectModel.bind(controller), updateQueue: controller.updateQueue.bind(controller),
    };
    const prompt: typeof controller.prompt = (request, signal) => this.bindings.serial(request.sessionId, async () => {
      signal.throwIfAborted();
      const binding = await this.bindings.read(request.sessionId);
      if (!binding) return native.prompt(request, signal);
      if (!this.adapters[binding.harness]) throw new RemoteError('gateway/bad-request', this.missingAdapterMessage(binding.harness), {});
      if (binding.fileRewind) throw new RemoteError('gateway/bad-request', '文件与对话恢复尚未完成，请先完成恢复', {});
      if (!request.content.some(part => part.type !== 'text' || part.text.trim())) throw new RemoteError('gateway/bad-request', '请输入文字或上传附件', {});
      const agent = await this.agent(request.sessionId);
      const matches = (message: { source: unknown }) => {
        const source = message.source as { kind?: string; rpcId?: string };
        return source.kind === 'user' && source.rpcId === request.requestId;
      };
      if (this.runner.pendingSteering(request.sessionId).some(matches) || agent.inbox.nextTurn.some(matches) || agent.inbox.nextStep.some(matches)
        || agent.session.snapshotEvents().some(event => event.type === 'user/message' && matches(event.data))) return { accepted: true };
      if (binding.pending && agent.status !== 'running') throw new RemoteError('gateway/bad-request', '上次 Harness 请求结果未确认，已暂停发送以避免重复执行', {});
      signal.throwIfAborted();
      const receiptIds = request.content.flatMap(part => part.type === 'file' ? [part.receiptId] : []);
      const admission = request.content.map(part => {
        if (part.type !== 'file') return part;
        const attachment = ctx.fileUploads.resolve(agent, part.receiptId);
        if (!attachment) throw new RemoteError('session/attachment-invalid', '附件不属于当前会话或上传已过期', { reason: 'FILE_NOT_STAGED' });
        return stagedAttachment(attachment);
      });
      const content = admission.every(part => part.type === 'text') ? admission : await ctx.attachments.admitPromptContent(admission);
      signal.throwIfAborted();
      if (ctx.agents.get(agent.id) !== agent) throw new Error('会话已关闭');
      const receiptBinding = receiptIds.length ? ctx.fileUploads.bindPrompt(agent, receiptIds, request.requestId) : undefined;
      let sent = false;
      const wasLocked = binding.locked;
      try {
        const message = createUserMessage({ content, source: { kind: 'user', rpcId: request.requestId,
          ...(request.clientTimeZone ? { clientTimeZone: request.clientTimeZone } : {}) } });
        if (!binding.locked) { binding.locked = true; await this.bindings.write(binding); }
        if (request.mode === 'steer') agent.steer(message); else agent.followup(message);
        sent = true;
        receiptBinding?.commit();
      } catch (error) {
        if (!sent && !wasLocked) { binding.locked = false; await this.bindings.write(binding); }
        throw error;
      } finally { receiptBinding?.[Symbol.dispose](); }
      return { accepted: true };
    });
    const fork: typeof controller.fork = async request => {
      return this.bindings.serial(request.sessionId, async () => {
        const binding = await this.bindings.read(request.sessionId);
        if (!binding) {
          const selection = await this.bindings.readNativeSelection(request.sessionId);
          const child = await native.fork(request);
          if (selection) {
            const boundary = selection.clearedThroughSeq;
            const clearedThroughSeq = boundary !== undefined && (request.atSeq === undefined || request.atSeq >= boundary) ? boundary : undefined;
            await this.bindings.serial(child.sessionId, () => this.bindings.writeNativeSelection(child.sessionId, undefined, {
              clearedThroughSeq, linked: selection.linked, linkedPaths: selection.linkedPaths,
            }));
          }
          return child;
        }
        if (binding.delegation?.discussion) throw new Error('只读会话不能创建分支');
        const agent = await this.agent(request.sessionId);
        if (binding.pending || binding.fileRewind || agent.status === 'running' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length) throw new Error('请先等待当前请求结束或完成恢复');
        const events = agent.session.snapshotEvents();
        if (!binding.nativeRef || (request.atSeq !== undefined && binding.carry && request.atSeq < binding.carry.throughSeq)) {
          // Either the selected prefix predates the current Harness, or this switched/cleared session has not started a native turn yet.
          const cut = request.atSeq !== undefined ? request.atSeq + 1 : events.length;
          const limit = binding.carry ? (request.atSeq === undefined ? binding.carry.throughSeq : Math.min(binding.carry.throughSeq, cut)) : cut;
          const minSeq = binding.carry?.fromSeq ?? binding.clearedThroughSeq;
          const clearedOnly = !binding.carry && binding.clearedThroughSeq !== undefined && (request.atSeq === undefined || request.atSeq >= binding.clearedThroughSeq);
          const fromSeq = minSeq !== undefined && minSeq > 0 && (request.atSeq === undefined || request.atSeq >= minSeq) ? minSeq : undefined;
          const carry = !clearedOnly && limit > (fromSeq ?? 0) ? { throughSeq: limit, ...(fromSeq !== undefined ? { fromSeq } : {}) } : undefined;
          const child = await native.fork(request);
          await this.bindings.serial(child.sessionId, async () => this.bindings.write({
            ...binding, sessionId: child.sessionId, locked: false, nativeRef: undefined, turns: undefined, usage: undefined,
            delegation: undefined, stashed: undefined, clearedThroughSeq: fromSeq, ...(carry ? { carry } : { carry: undefined }),
          }));
          return child;
        }
        let throughTurn: string | undefined;
        if (request.atSeq !== undefined) {
          const boundary = events.find(event => event.type === 'turn/end' && event.seq >= request.atSeq!);
          throughTurn = boundary?.type === 'turn/end' ? binding.turns?.find(entry => entry.turn === boundary.data.turn)?.key : undefined;
          if (!throughTurn) throw new Error('所选位置没有可确认的原生轮次边界，请选择更新后的已完成轮次');
        }
        const nativeRef = await this.withSession(binding, async session => {
          if (!session.fork) throw new Error('Harness 未提供原生会话分支');
          let nativeBoundary = throughTurn;
          if (throughTurn && session.readSnapshot) {
            const history = unwrap(await session.readSnapshot()).turns;
            const nextKey = binding.turns?.[(binding.turns.findIndex(entry => entry.key === throughTurn)) + 1]?.key;
            const next = nextKey ? history.findIndex(turn => turn.nativeTurnRef.nativeTurnKey === nextKey) : history.length;
            if (next < 1) throw new Error('无法确认分支末尾的原生边界');
            nativeBoundary = history[next - 1]?.nativeTurnRef.nativeTurnKey;
          }
          return unwrap(await session.fork(nativeBoundary));
        });
        const child = await native.fork(request);
        await this.bindings.serial(child.sessionId, async () => {
          const cut = throughTurn ? (binding.turns ?? []).findIndex(entry => entry.key === throughTurn) + 1 : binding.turns?.length;
          // Unlocked: until its first message the branch may switch to another Harness.
          await this.bindings.write({ ...binding, sessionId: child.sessionId, locked: false, nativeRef, delegation: undefined, stashed: undefined, turns: binding.turns?.slice(0, cut) });
        });
        return child;
      });
    };
    const selectModel: typeof controller.selectModel = async request => {
      if (await this.bindings.read(request.sessionId)) throw new RemoteError('gateway/bad-request', '请使用 Harness 模型选择器', {});
      return native.selectModel(request);
    };
    // Synchronous queue API cannot read a sidecar. For attached external sessions the runner owns this identity.
    const updateQueue: typeof controller.updateQueue = request => {
      return native.updateQueue(request);
    };
    ctx.effect(() => {
      controller.prompt = prompt; controller.fork = fork; controller.selectModel = selectModel; controller.updateQueue = updateQueue;
      return () => {
        // Public API compatibility wrapper; leave a later plugin's replacement intact.
        for (const [key, replacement] of Object.entries({ prompt, fork, selectModel, updateQueue })) {
          if (Object.getOwnPropertyDescriptor(controller, key)?.value !== replacement) continue;
          const descriptor = originalDescriptors[key];
          if (descriptor) Object.defineProperty(controller, key, descriptor);
          else Reflect.deleteProperty(controller, key);
        }
      };
    }, 'harness: original Session command integration');
  }
}

/** A probed account is plan windows (shaped by the adapter) or already a quota view (a balance). */
const isHarnessAccountSnapshot = (account: HarnessAccountSnapshot | Quota | null): account is HarnessAccountSnapshot => !!account && 'credits' in account;

/** Flattens the shared account snapshot into quota windows: the primary credits window first, then per-product windows. */
export function accountQuota(snapshot: HarnessAccountSnapshot | null, source: string): Quota {
  if (!snapshot) return null;
  const { credits } = snapshot;
  const windows: QuotaWindow[] = [{ id: credits.periodType, label: credits.label ?? credits.periodType, usedPercent: credits.usedPercent, resetsAt: credits.resetsAt ?? null }];
  for (const product of credits.productUsage ?? []) {
    windows.push({ id: `product:${product.product}`, label: product.product, usedPercent: product.usagePercent, resetsAt: product.resetsAt ?? null });
  }
  return { kind: 'windows', source, plan: snapshot.plan ?? null, windows };
}

/** A window past its reset starts over: nothing used, next reset unknown until the next probe. */
const settleResets = (quota: Quota, now: number): Quota => quota?.kind !== 'windows' ? quota : { ...quota,
  windows: quota.windows.map(window => window.resetsAt && Date.parse(window.resetsAt) <= now
    ? { ...window, usedPercent: 0, resetsAt: null, ...(window.amount ? { amount: { ...window.amount, used: '0' } } : {}) } : window) };

const SEAT_QUOTA_REFRESH_MS = 60_000;

/**
 * Account quota of an external Harness. Every probe spawns a throwaway CLI process (codex app-server or a Claude SDK
 * query), so a probe runs only when a read finds no value (the first one of a run) and after each finished turn in the
 * background — when usage actually changed. A window whose reset time has passed reads as unused instead of probing.
 * Switching sessions and the client's polling interval otherwise only read the cache. A failed probe keeps the
 * previous value, or is remembered as "no data" until the next turn.
 *
 * A Harness whose sessions push the windows as they change (Claude Code) needs no probe after a turn: the pushed
 * windows replace the cached ones, and since a push comes only on a change, one push stops the turn-end probe for good.
 */
export class HarnessQuotaCache {
  #entry?: { value: Quota };
  #refreshing?: Promise<Quota>;
  #generation = 0;
  #supplied = false;
  #pushed?: Extract<Quota, { kind: 'windows' }>;
  #extra?: { window: QuotaWindow | null; fetchedAt: number };
  #extraRefreshing?: Promise<void>;
  #extraGeneration = 0;
  readonly #listeners = new Set<() => void>();
  subscribe(listener: () => void): () => void { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; }
  #changed(): void { for (const listener of this.#listeners) listener(); }
  /** `extra`: reclaude's seat, refreshed after each turn and on stale reads independently of CLI probes. */
  constructor(private readonly probe: () => Promise<Quota>, private readonly now: () => number = () => Date.now(),
    private readonly extra?: () => Promise<QuotaWindow | null>) {}

  /** The cached quota with passed resets applied; with none, waits for one probe that concurrent reads share. */
  read(): Promise<Quota> {
    const extra = this.#extra;
    const now = this.now();
    const resetsAt = extra?.window?.resetsAt ? Date.parse(extra.window.resetsAt) : NaN;
    // A fetch after the reset has already checked this boundary, even if the server still reports it.
    if (!extra || now - extra.fetchedAt >= SEAT_QUOTA_REFRESH_MS || (extra.fetchedAt < resetsAt && resetsAt <= now)) this.#refreshExtra();
    const quota = this.#entry ? Promise.resolve(this.#entry.value) : this.#refreshing ?? this.#refresh();
    return quota.then(value => settleResets(this.#withExtra(value), this.now()));
  }

  /** A finished turn changed the account; re-probe in the background while reads keep answering the old value. */
  invalidate(): void {
    this.#refreshExtra();
    if (!this.#supplied && !this.#refreshing) void this.#refresh();
  }

  // shortcut: the extra window rides on the plan windows, so it is hidden while the CLI probe has none; give it its own
  // quota if the seat must show without them.
  #withExtra(quota: Quota): Quota {
    const extra = this.#extra?.window;
    return extra && quota?.kind === 'windows' ? { ...quota, windows: [...quota.windows.filter(window => window.id !== extra.id), extra] } : quota;
  }

  /** A failed fetch keeps the last window; an answer of "no seat" clears it. */
  #refreshExtra(): void {
    if (!this.extra || this.#extraRefreshing) return;
    const generation = this.#extraGeneration;
    const refreshing = this.extra().then(window => {
      if (generation !== this.#extraGeneration) return;
      this.#extra = { window, fetchedAt: this.now() };
      this.#changed();
    }, () => {
      if (generation === this.#extraGeneration) this.#extra = { window: this.#extra?.window ?? null, fetchedAt: this.now() };
    })
      .finally(() => { if (this.#extraRefreshing === refreshing) this.#extraRefreshing = undefined; });
    this.#extraRefreshing = refreshing;
  }

  /**
   * Pi and Codex push complete snapshots; they replace the cache and supersede any in-flight probe.
   * Partial pushes (Claude) wait for the first probe, then merge into its windows to preserve the plan and model-scoped windows.
   * A partial push with an unknown window keeps turn-end probes active.
   */
  // ponytail: the plan and windows a push never carries stay as first probed until the login changes; re-probe on an
  // interval in invalidate() if they must follow along.
  supply(quota: Quota, complete = false): void {
    if (quota?.kind !== 'windows') return;
    const cached = this.#entry?.value;
    if (complete) {
      this.#generation++;
      this.#refreshing = undefined;
      this.#pushed = undefined;
      this.#entry = { value: { ...quota, plan: quota.plan ?? (cached?.kind === 'windows' ? cached.plan : null) } };
      this.#supplied = true;
      this.#changed();
      return;
    }
    if (cached && cached.kind !== 'windows') return;
    if (!cached || this.#refreshing) {
      const windows = new Map([...(this.#pushed?.windows ?? []), ...quota.windows].map(window => [window.id, window]));
      this.#pushed = { ...quota, windows: [...windows.values()] };
    }
    if (cached?.kind !== 'windows') return;
    this.#entry = { value: this.#mergePushedWindows(cached, quota) };
    this.#changed();
  }

  #mergePushedWindows(cached: Extract<Quota, { kind: 'windows' }>, quota: Extract<Quota, { kind: 'windows' }>): Extract<Quota, { kind: 'windows' }> {
    const pushed = new Map(quota.windows.map(window => [window.id, window]));
    this.#supplied ||= quota.windows.every(window => cached.windows.some(known => known.id === window.id));
    return { ...cached, windows: cached.windows.map(window => pushed.get(window.id) ?? window) };
  }

  /** An identity change must not serve the previous account or accept its in-flight probe. */
  reset(): void {
    this.#generation++; this.#entry = undefined; this.#refreshing = undefined; this.#supplied = false; this.#pushed = undefined;
    this.#extraGeneration++; this.#extra = undefined; this.#extraRefreshing = undefined;
    this.#changed();
  }

  #refresh(): Promise<Quota> {
    const generation = this.#generation;
    const refreshing = this.probe().then(value => {
      if (generation !== this.#generation) return;
      if (value?.kind === 'windows' && this.#pushed) value = this.#mergePushedWindows(value, this.#pushed);
      if (value !== null) this.#pushed = undefined;
      if (value === null && this.#entry?.value?.kind === 'windows') return;
      this.#entry = { value };
      if (value !== null) this.#changed();
    }, () => { if (generation === this.#generation) this.#entry ??= { value: null }; })
      .then(() => generation === this.#generation ? settleResets(this.#entry!.value, this.now()) : null).finally(() => {
        if (this.#refreshing !== refreshing) return;
        this.#refreshing = undefined;
        if (this.#entry?.value?.kind === 'windows') this.#pushed = undefined;
      });
    return this.#refreshing = refreshing;
  }
}
