import { z } from 'zod';
import type { InvocationDescriptor } from '@deepseek-ai/dsh-typert-protocol';
import { EXTERNAL_HARNESS_ID_PATTERN, HARNESS_SELECTION_PATTERN, modelStatusSchema } from './contracts.js';

/** The profile entry id `cordis.patch.yml` installs this plugin under; DSH Settings addresses its form by it. */
export const SETTINGS_ENTRY = 'harness-plugin';
const externalHarness = z.string().regex(EXTERNAL_HARNESS_ID_PATTERN, '无效的外部 Harness ID');
export const selection = z.string().regex(HARNESS_SELECTION_PATTERN, '无效的 Harness ID');
export const harnessMetaSchema = z.object({
  id: selection,
  label: z.string().min(1),
  kind: z.enum(['dsh', 'codex', 'claude-code', 'antigravity', 'pi', 'opencode']),
  custom: z.object({ label: z.string().min(1) }).strict().optional(),
}).strict();
export const quotaRequest = z.object({ sessionId: z.string().min(1), provider: z.string().min(1).optional() }).strict();
export const address = z.object({ sessionId: z.string().min(1) }).strict();
export const stateSchema = z.object({
  harness: selection, availableHarnesses: z.array(selection).optional(), harnessCatalog: z.array(harnessMetaSchema).optional(), locked: z.boolean(), model: z.string().nullable(), thinking: z.string().nullable(), permission: z.string().nullable(),
  authStatus: z.object({ kind: z.string(), label: z.string(), detail: z.string().optional(), account: z.object({ email: z.string().optional(), plan: z.string().optional(), organization: z.string().optional() }).optional() }).optional(),
  configs: z.record(z.string(), z.union([z.string(), z.boolean()])),
  /** Ids of the other registered projects this session's Harness may also work in. */
  linked: z.array(z.string()),
  /** Directories outside the registered projects, linked to this session alone. */
  linkedPaths: z.array(z.string()),
  recoveryRequired: z.boolean(),
  rewindRecoveryToken: z.string().nullable(),
  rewindableTurns: z.array(z.number().int()),
  /** DSH turns whose native boundary is known, so their prompt can be edited and rerun in place. */
  editableTurns: z.array(z.number().int()),
  /** Turns replaced by a later edit; kept in the event log but hidden from the chat. */
  supersededTurns: z.array(z.number().int()),
});
export const selectRequest = address.extend({ harness: selection });
export const modelRequest = address.extend({ model: z.string().min(1) });
/** Without `harness`, the session's own Harness; with it, that Harness in the session's workspace, or in `workspaceId` (delegation picks). */
export const dispatchModelsRequest = z.object({ harness: externalHarness }).strict();
export const modelsRequest = address.extend({ harness: externalHarness.optional(), workspaceId: z.string().min(1).optional() });
export const thinkingRequest = address.extend({ thinking: z.string().min(1) });
export const permissionRequest = address.extend({ permission: z.string().min(1) });
export const configRequest = address.extend({ configId: z.string().min(1), value: z.union([z.string(), z.boolean()]) });
/** The full set of linked projects, and of directories picked for this session alone; empty lists unlink all. */
export const linkRequest = address.extend({
  workspaceIds: z.array(z.string().min(1)).max(16).refine(values => new Set(values).size === values.length, '不能重复关联项目'),
  paths: z.array(z.string().min(1).max(4096)).max(16).default([]),
});
/** One level of the Host's folders, for picking a directory to link; without `path`, the home directory. */
export const directoriesRequest = address.extend({ path: z.string().min(1).max(4096).optional() });
export const directoriesSchema = z.object({ path: z.string(), parent: z.string().nullable(), entries: z.array(z.object({ name: z.string(), path: z.string() })), truncated: z.boolean() });
export const modelsSchema = z.object({
  models: z.array(z.object({ id: z.string(), label: z.string(), resolved: z.string().nullable(), thinkingOptionIds: z.array(z.string()).nullable(),
    billingMultiplier: z.number().finite().nonnegative().nullable().optional(), modelStatus: modelStatusSchema.optional() })),
  /** What the Harness runs when no model is picked here: its own CLI configuration. */
  defaultModel: z.object({ id: z.string(), label: z.string(), resolved: z.string().nullable() }).nullable(),
  thinkingOptions: z.array(z.object({ id: z.string(), label: z.string() })),
  defaultThinkingOptionId: z.string().nullable(),
  /** Selectable permission modes; empty when the Harness only reports its policy (Codex sandbox). */
  permissionModes: z.array(z.object({ id: z.string(), label: z.string(), dangerous: z.boolean() })),
  defaultPermissionModeId: z.string().nullable(),
  configOptions: z.array(z.object({ id: z.string(), label: z.string(), description: z.string().nullable(), currentValue: z.union([z.string(), z.boolean()]),
    choices: z.array(z.object({ value: z.string(), label: z.string(), description: z.string().nullable() })).nullable() })),
  error: z.string().nullable(),
});
/** Context occupancy the Harness reported for the live native session; null until it reports one. */
export const usageSchema = z.object({
  contextUsedTokens: z.number().nullable(), contextWindowTokens: z.number().nullable(), totalTokens: z.number().nullable(),
}).nullable();
export const quotaWindowSchema = z.object({
  id: z.string(), label: z.string(), usedPercent: z.number(), resetsAt: z.string().nullable(),
  amount: z.object({ used: z.string(), limit: z.string() }).optional(),
});
/** Account quota of whatever serves the session's model: rolling windows, a prepaid balance, or nothing known. */
export const quotaSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('windows'), source: z.string(), plan: z.string().nullable(), windows: z.array(quotaWindowSchema) }),
  z.object({ kind: z.literal('balance'), source: z.string(), currency: z.string(), total: z.string(), granted: z.string(), toppedUp: z.string(), multipliers: z.record(z.string(), z.number()).optional(), modelStatuses: z.record(z.string(), modelStatusSchema).optional(), selectedModel: z.string().optional() }),
  z.object({ kind: z.literal('multipliers'), source: z.string(), multipliers: z.record(z.string(), z.number()), modelStatuses: z.record(z.string(), modelStatusSchema).optional(), selectedModel: z.string().optional() }),
]).nullable();
/** Sidebar marks: the Harness of each listed session and whether it was delegated, read from bindings only (no agent load, no remembered-Harness binding). */
export const harnessesRequest = z.object({ sessionIds: z.array(z.string().min(1)).max(1000) }).strict();
/** Agent card: each Session's last own task end (null: none yet), read on the computer so a slow link pays one round trip. */
export const completionsSchema = z.record(z.string(), z.number().finite().nonnegative().nullable());
export const harnessesSchema = z.record(z.string(), z.object({ harness: selection, delegated: z.boolean(), running: z.boolean(), cwd: z.string().optional() }));
const delegationAttachmentSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('image'), mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']), data: z.string().min(1), name: z.string().min(1).max(255).optional() }).strict(),
  z.object({ type: z.literal('file'), receiptId: z.string().min(1) }).strict(),
]);
/** A model / thinking picked for one delegated session; omitted fields keep the Harness's last pick. */
export const modelPick = z.object({ model: z.string().min(1).max(200).optional(), thinking: z.string().min(1).max(100).optional() }).strict();
export const delegateFromUserRequest = address.extend({
  requestId: z.string().min(1).max(128), harness: selection.optional(),
  harnesses: z.array(selection).min(1, '至少选择一个 Harness').max(16).refine(values => new Set(values).size === values.length, '不能重复选择 Harness').optional(),
  prompt: z.string().max(64_000), title: z.string().trim().min(1).max(80).optional(),
  reportBack: z.boolean().default(false), worktree: z.boolean().default(false), attachments: z.array(delegationAttachmentSchema).max(20).default([]),
  picks: z.partialRecord(externalHarness, modelPick).default({}),
  /** The project the delegated sessions run in; omitted keeps the source session's project. */
  workspaceId: z.string().min(1).optional(),
}).refine(request => request.harnesses || request.harness, { message: '至少选择一个 Harness' })
  .refine(request => !request.harnesses || !request.harness, { message: '不能同时指定 harness 和 harnesses' })
  .transform(({ harness, harnesses, ...request }) => ({ ...request, harnesses: harnesses ?? [harness!] }))
  .refine(request => request.prompt.trim() || request.attachments.length, { message: '请输入任务或上传附件' })
  .refine(request => !request.worktree || !request.harnesses.includes('dsh'), { message: '独立 worktree 仅支持 Codex / Claude Code / Antigravity / Pi 及自定义外部 Harness' });
export const startDiscussionFromUserRequest = address.extend({
  requestId: z.string().min(1).max(128), prompt: z.string().max(64_000), attachments: z.array(delegationAttachmentSchema).max(20).default([]),
  harnesses: z.array(externalHarness).min(1, '至少选择一个 Harness').max(4)
    .refine(values => new Set(values).size === values.length, '不能重复选择 Harness').optional(),
}).refine(request => request.prompt.trim() || request.attachments.length, { message: '请输入讨论任务或上传附件' });
// No sessionId yet when a leading skill of the source session runs first; the delegation starts after that turn.
export const delegationAcceptedSchema = z.object({ sessionId: z.string().optional(), harness: selection, accepted: z.literal(true),
  sessions: z.array(z.object({ sessionId: z.string(), harness: selection })).optional() });
export const discussionAcceptedSchema = z.object({ accepted: z.literal(true) });
/** The Host's registered projects a delegation can target; `current` marks the one holding the session. */
export const workspacesSchema = z.array(z.object({ id: z.string(), title: z.string(), path: z.string(), current: z.boolean() }));
/** Harness-internal subagents of the native session, oldest first: live, else as last seen before its idle process was reclaimed. */
export const subagentsSchema = z.array(z.object({
  id: z.string(), parentId: z.string().nullable(), name: z.string(), task: z.string().nullable(), status: z.enum(['running', 'completed', 'failed', 'cancelled']),
  startedAt: z.string(), updatedAt: z.string(), finishedAt: z.string().nullable(),
  entries: z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.enum(['message', 'thought']), text: z.string() }),
    z.object({ kind: z.literal('tool'), title: z.string(), status: z.enum(['running', 'completed', 'failed']), output: z.string().nullable() }),
  ])),
}));
/** `@` menu entries of the session's Harness; empty for DSH sessions and Harnesses without plugins. */
export const pluginsSchema = z.array(z.object({ name: z.string(), displayName: z.string(), description: z.string().nullable(), mention: z.string() }));
export const editRequest = address.extend({ seq: z.number().int().nonnegative(), text: z.string().max(1_000_000), requestId: z.string().min(1).max(200) });
export const rewindRequest = address.extend({ turn: z.number().int().nonnegative() });
export const confirmRewindRequest = address.extend({ token: z.string().uuid() });
export const rewindPreviewSchema = z.object({ token: z.string(), paths: z.array(z.string()), conflicts: z.array(z.string()), diff: z.string(), truncated: z.boolean(), turns: z.number().int() });
export const recoveryRequest = address.extend({ action: z.enum(['check', 'unlock']) });
export const recoverySchema = stateSchema.extend({ detail: z.string() });
export const secretAnswerRequest = address.extend({ id: z.string().min(1), answers: z.record(z.string(), z.array(z.string().min(1).max(64_000))), cancelled: z.boolean().optional() });
export const secretStatusSchema = z.object({ id: z.string(), title: z.string(), questions: z.array(z.discriminatedUnion('type', [
  z.object({ id: z.string(), type: z.literal('text'), prompt: z.string(), secret: z.boolean(), multiline: z.boolean(), optional: z.boolean(), placeholder: z.string().optional() }),
  z.object({ id: z.string(), type: z.literal('choice'), prompt: z.string(), secret: z.boolean().optional(), multiple: z.boolean(), allowOther: z.boolean(), optional: z.boolean(), options: z.array(z.object({ value: z.string(), label: z.string(), description: z.string().optional() })) }),
])) }).nullable();
/** This plugin's settings for a page without the Host settings form (a remote browser); null when the Host does not serve them. */
export const settingsViewSchema = z.object({ value: z.record(z.string(), z.unknown()), user: z.unknown(), revision: z.number().int(), writable: z.boolean() }).nullable();
/** Top-level field edits, fenced by the revision last read; the Host checks the field names against `Config`. */
export const updateSettingsRequest = z.object({
  ops: z.array(z.discriminatedUnion('op', [
    z.object({ op: z.literal('set'), path: z.tuple([z.string().min(1)]), value: z.json() }).strict(),
    z.object({ op: z.literal('unset'), path: z.tuple([z.string().min(1)]) }).strict(),
  ])).min(1).max(50),
  revision: z.number().int().nonnegative().optional(),
}).strict();
const codec = (schema: z.ZodType) => ({ mode: 'strict' as const, typeSymbol: 'dsh-harness-provider#Contract', create: () => schema });
export const descriptors: InvocationDescriptor[] = [
  ['recover', recoveryRequest, recoverySchema], ['rollback', address, stateSchema], ['edit', editRequest, stateSchema],
  ['previewRewind', rewindRequest, rewindPreviewSchema], ['confirmRewind', confirmRewindRequest, stateSchema],
  ['secretStatus', address, secretStatusSchema], ['answerSecret', secretAnswerRequest, z.object({ accepted: z.boolean() })],
  ['state', address, stateSchema], ['select', selectRequest, stateSchema], ['availableHarnesses', z.object({}).strict(), z.array(selection)], ['harnessCatalog', z.object({}).strict(), z.array(harnessMetaSchema)],
  ['models', modelsRequest, modelsSchema], ['dispatchModels', dispatchModelsRequest, modelsSchema], ['selectModel', modelRequest, stateSchema],
  ['selectThinking', thinkingRequest, stateSchema], ['selectPermission', permissionRequest, stateSchema], ['selectConfig', configRequest, stateSchema], ['linkProjects', linkRequest, stateSchema], ['directories', directoriesRequest, directoriesSchema],
  ['usage', address, usageSchema], ['harnesses', harnessesRequest, harnessesSchema], ['completions', harnessesRequest, completionsSchema], ['quota', quotaRequest, quotaSchema],
  ['delegateFromUser', delegateFromUserRequest, delegationAcceptedSchema],
  ['startDiscussionFromUser', startDiscussionFromUserRequest, discussionAcceptedSchema], ['workspaces', address, workspacesSchema],
  ['subagents', address, subagentsSchema], ['plugins', address, pluginsSchema], ['viewing', address, z.null()],
  ['readSettings', z.object({}).strict(), settingsViewSchema], ['updateSettings', updateSettingsRequest, settingsViewSchema],
].map(([method, request, result]) => ({
  id: `dsh-harness-provider#harness/${method}`, service: 'harness', namespace: 'harness', method: method as string,
  invocation: { kind: 'direct' },
  parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec(request as z.ZodType) }],
  result: codec(result as z.ZodType),
}));
descriptors.push({
  id: 'dsh-harness-provider#harness/watchQuota', service: 'harness', namespace: 'harness', method: 'watchQuota',
  mode: 'stream', invocation: { kind: 'direct' },
  parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec(address) }],
  cancellation: { parameter: 'signal' }, result: codec(z.null()),
});
export const contribution = { package: 'dsh-harness-provider', descriptors };
