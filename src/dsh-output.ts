import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { agentEvents, type Agent, type AssistantStreamFrame } from '@deepseek-ai/dsh-agent';
import {
  AssistantStreamAccumulator, createAssistantMessage, createToolResultMessage, createUserMessage, LlmAttemptId, ToolCallId,
  type ContentBlock, type StreamChunk, type TokenUsage, type ToolSchema,
} from '@deepseek-ai/dsh-llm';
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions';
import type {} from '@deepseek-ai/dsh-attachment';
import type { Context } from '@deepseek-ai/cordis';
import type { SessionEventMap } from '@deepseek-ai/dsh-session';
import type { HostItem, HostItemSnapshot, HostItemUpdate } from './contracts.js';
import { rewriteLocalFileLinks } from './file-links.js';

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Harness lifecycle and delegation notices recorded in the session. */
    'dsh-harness-provider': { kind: 'dsh-harness-provider'; form: 'notice'; summary: string; rewindFromSeq?: number; rewindToken?: string };
  }
}

/**
 * The host footer counts a turn only when every assistant message of it reports usage; the Harness reports one per turn,
 * so the rows before the last one report zero.
 */
const ZERO: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
/** The projected Harness question uses the Host's continuable schema with its wait explicitly disabled. */
const QUESTION_TOOL: ToolSchema = { name: 'ask_user_question', description: 'Ask the user and wait for their answer.',
  parameters: { type: 'object', properties: { questions: { type: 'array', items: { type: 'object' } }, timeout: { type: 'integer', const: -1 } }, required: ['questions'] } };

const isProse = (item: HostItem): item is Extract<HostItem, { type: 'agentMessage' | 'reasoning' }> =>
  item.type === 'agentMessage' || item.type === 'reasoning';
const isTool = (item: HostItem): item is Extract<HostItem, { type: 'commandExecution' | 'toolExecution' | 'fileChange' }> =>
  item.type === 'commandExecution' || item.type === 'toolExecution' || item.type === 'fileChange';

/** Projects external activities into DSH's existing message/tool/stream contracts. */
export class DshOutput {
  private readonly active = new Map<string, {
    item: HostItem; stream: AssistantStreamAccumulator; attemptId: ReturnType<typeof LlmAttemptId>; index: number; position: { turn: number; step: number };
  }>();
  /** The last agent message waits for the turn's usage so the native stats fold sees tokens on the message that produced them. */
  private deferred?: { data: SessionEventMap['assistant/message']; attemptId: ReturnType<typeof LlmAttemptId>; index: number };
  /** One transient assistant-stream preview shared by all currently running tools until they settle with complete arguments. */
  private toolPreview?: { attemptId: ReturnType<typeof LlmAttemptId>; index: number; blocks: number; position: { turn: number; step: number } };
  /** Tools settle in start order once each head completes, so parallel completions never reorder calls or drop finished results on cancel. */
  private readonly toolQueue: Array<{ id: string; item: HostItem; completion?: { snapshot: HostItemSnapshot; interrupted: boolean } }> = [];
  private interrupting = false;
  /** Whether the open step already holds an assistant message, and its calls still awaiting results. */
  private stepMessages = false;
  private openCalls = 0;
  private readonly waitingItems: Array<{ item: HostItem; completion?: { snapshot: HostItemSnapshot; interrupted: boolean } }> = [];
  constructor(private readonly ctx: Context, private readonly agent: Agent,
    private position: { turn: number; step: number },
    private readonly revision: () => number,
    private readonly source: () => { provider: string; model: string }) {}

  /** The step the next message lands in; the caller closes this one when the turn ends. */
  get step(): number { return this.position.step; }

  start(item: HostItem): void {
    if (this.active.has(item.itemId)) throw new Error('Duplicate Harness item');
    const prose = isProse(item);
    const tool = isTool(item);
    if (prose) this.abandonToolPreview();
    if (!tool && !this.openCalls) this.flush();
    if (prose && !this.openCalls) this.enter();
    const entry = { item: structuredClone(item), stream: new AssistantStreamAccumulator(),
      attemptId: LlmAttemptId(`harness:${randomUUID()}`), index: 0, position: this.position };
    this.active.set(item.itemId, entry);
    if (tool) {
      this.toolQueue.push({ id: item.itemId, item: entry.item });
      if (!this.openCalls && !this.hasActiveProse() && !this.interrupting) {
        if (this.toolPreview && this.toolPreview.position.turn === this.position.turn && this.toolPreview.position.step === this.position.step) {
          this.pushToolPreviewBlock(entry.item);
        } else {
          this.syncToolPreview();
        }
      }
      return;
    }
    // Keep every durable message behind the pending question result, including prose and notices.
    if (this.openCalls) { this.waitingItems.push({ item: entry.item }); return; }
    if (prose) {
      this.emit({ type: 'start', attemptId: entry.attemptId, revision: this.revision(), ...this.position });
      this.push(item.itemId, { type: 'block-start', index: 0, blockType: item.type === 'reasoning' ? 'reasoning' : 'text' });
      if (item.text) this.push(item.itemId, { type: item.type === 'reasoning' ? 'reasoning-delta' : 'text-delta', index: 0, text: item.text });
    }
  }

  update(id: string, update: HostItemUpdate): void {
    const entry = this.active.get(id);
    if (!entry) throw new Error('Harness updated an unknown item');
    const item = entry.item;
    if (update.type === 'text.replace' && isProse(item)) {
      item.text = update.text;
      if (!this.waitingItems.some(pending => pending.item.itemId === id)) {
        this.emit({ type: 'end', attemptId: entry.attemptId, revision: this.revision(), index: entry.index, outcome: { kind: 'abandoned' } });
        entry.attemptId = LlmAttemptId(`harness:${randomUUID()}`); entry.index = 0; entry.stream = new AssistantStreamAccumulator();
        this.emit({ type: 'start', attemptId: entry.attemptId, revision: this.revision(), ...entry.position });
        this.push(id, { type: 'block-start', index: 0, blockType: item.type === 'reasoning' ? 'reasoning' : 'text' });
        if (item.text) this.push(id, { type: item.type === 'reasoning' ? 'reasoning-delta' : 'text-delta', index: 0, text: item.text });
      }
    } else if (update.type === 'text.append' && isProse(item)) {
      item.text += update.text;
      if (!this.waitingItems.some(pending => pending.item.itemId === id)) {
        this.push(id, { type: item.type === 'reasoning' ? 'reasoning-delta' : 'text-delta', index: 0, text: update.text });
      }
    } else if (update.type === 'tool.replace' && isTool(item)) {
      entry.item = structuredClone(update.item);
      const queued = this.toolQueue.find(candidate => candidate.id === id);
      if (queued) queued.item = entry.item;
      if (!this.openCalls && !this.hasActiveProse() && !this.interrupting) {
        this.abandonToolPreview();
        this.syncToolPreview();
      }
    } else if (update.type === 'output.append' && item.type === 'commandExecution') item.output = (item.output ?? '') + update.text;
    else if (update.type === 'output.replace' && item.type === 'toolExecution') item.output = update.output;
    else if (update.type === 'fileChanges.replace' && item.type === 'fileChange') item.changes = update.changes;
    else if (update.type === 'subagents.replace' && item.type === 'subagentDelegation') item.subagents = update.subagents;
    else throw new Error('Unsupported Harness item update');
  }

  async complete(snapshot: HostItemSnapshot, interrupted = false): Promise<void> {
    const item = snapshot.item;
    if (isTool(item)) {
      this.active.delete(item.itemId);
      let queued = this.toolQueue.find(candidate => candidate.id === item.itemId);
      if (!queued) {
        queued = { id: item.itemId, item: structuredClone(item) };
        this.toolQueue.push(queued);
      } else {
        queued.item = structuredClone(item);
      }
      queued.completion = { snapshot, interrupted };
      await this.drain();
      if (!this.interrupting) this.syncToolPreview();
      return;
    }
    if (!this.active.has(item.itemId)) this.start(item);
    const waiting = this.waitingItems.find(pending => pending.item.itemId === item.itemId);
    if (waiting) {
      waiting.completion = { snapshot, interrupted };
      return;
    }
    const entry = this.active.get(item.itemId)!;
    if (entry.item.type !== item.type) throw new Error('Harness item changed type');
    if (isProse(item)) {
      const block: ContentBlock = { type: item.type === 'reasoning' ? 'reasoning' : 'text', text: rewriteLocalFileLinks(item.text) };
      this.push(item.itemId, { type: 'block-end', index: 0, block });
      this.push(item.itemId, { type: 'finish', reason: interrupted ? { kind: 'aborted', failure: { code: 'UNKNOWN', message: 'Harness item interrupted' } } : { kind: 'stop' } });
      this.flush();
      this.deferred = { attemptId: entry.attemptId, index: entry.index, data: {
        ...entry.position, message: createAssistantMessage({ source: this.source(), content: [block] }),
        stream: [...entry.stream.snapshot()], ...(interrupted ? { interrupted: true as const } : {}),
      } };
      if (item.type === 'reasoning') this.flush();
    } else {
      this.abandonToolPreview();
      this.flush();
      this.agent.session.append('user/message', createUserMessage({
        source: { kind: 'dsh-harness-provider', form: 'notice',
          summary: item.type === 'notice' ? item.title : item.type === 'contextCompaction' ? 'Harness context compaction' : 'Harness subagent activity' },
        content: [{ type: 'text', text: item.type === 'notice' ? `${item.title}${item.text ? `\n${item.text}` : ''}` : JSON.stringify(snapshot) }],
      }), { surfaceOp: 'append' });
    }
    this.active.delete(item.itemId);
    await this.drain();
    if (!this.interrupting) this.syncToolPreview();
  }

  private async drain(): Promise<void> {
    while (this.openCalls === 0 && !this.hasActiveProse()) {
      if (this.toolQueue[0]?.completion) {
        const next = this.toolQueue.shift()!;
        const { snapshot } = next.completion!;
        const item = snapshot.item;
        this.abandonToolPreview();
        this.flush();
        this.call(toolCall(item));
        this.agent.session.append('tool/result', { ...this.position,
          message: createToolResultMessage({ callId: ToolCallId(item.itemId),
            content: await toolOutput(this.ctx, item), isError: snapshot.outcome.status !== 'succeeded' }),
          meta: { harnessItem: JSON.parse(JSON.stringify(item.type === 'toolExecution' && item.output?.content.some(part => part.type !== 'text') ? { ...item, output: undefined } : item)), outcome: JSON.parse(JSON.stringify(snapshot.outcome)),
            ...editDiffs(item) },
        }, { surfaceOp: 'append' });
        this.openCalls--;
        continue;
      }
      if (!this.waitingItems.length) break;
      const next = this.waitingItems.shift()!;
      this.active.delete(next.item.itemId);
      this.start(next.item);
      if (next.completion) await this.complete(next.completion.snapshot, next.completion.interrupted);
    }
  }

  /** A Harness question as DSH's native `ask_user_question` row: waiting while the user answers, then the answers or the verdict. */
  async question<T extends { answers: readonly unknown[] }>(id: string, questions: readonly AskUserQuestionItem[], ask: (callId: ReturnType<typeof ToolCallId>) => Promise<T>): Promise<T> {
    this.abandonToolPreview();
    this.flush();
    const header = this.agent.session.requestHeader();
    // A named Client card is removed by projection refresh unless the log lists its unanswered call.
    // Keep the existing route and other tools; the Host tracks only question schemas declaring timeout.
    if (!header?.tools?.some(tool => { const properties = tool.parameters.properties;
      return tool.name === QUESTION_TOOL.name && typeof properties === 'object' && properties !== null && 'timeout' in properties;
    })) this.agent.session.append('request/header', { header: { ...(header ?? { config: this.source() }),
      tools: [...(header?.tools ?? []).filter(tool => tool.name !== QUESTION_TOOL.name), QUESTION_TOOL] }, reason: header ? 'change' : 'initial' });
    const call = { type: 'tool-call' as const, id: ToolCallId(`question:${id}`), name: QUESTION_TOOL.name,
      arguments: JSON.stringify({ questions: questions.map(({ multiSelect, ...question }) => ({ ...question, ...(multiSelect === undefined ? {} : { multi_select: multiSelect }) })), timeout: -1 }) };
    this.call(call);
    const position = this.position;
    const result = async (text: string, error?: { name: string; code: string }) => {
      this.agent.session.append('tool/result', { ...position,
        message: createToolResultMessage({ callId: call.id, content: [{ type: 'text', text }], isError: !!error }), ...(error ? { error } : {}) }, { surfaceOp: 'append' });
      this.openCalls--;
      await this.drain();
      if (!this.interrupting) this.syncToolPreview();
    };
    let answer: T;
    try {
      answer = await ask(call.id);
    } catch (error) {
      const failure = error as { name?: unknown; code?: unknown; message?: unknown };
      // DSH names the user's dismissal ASK_CANCELLED and an interrupt ASK_ABORTED; anything else keeps its own identity.
      await result(typeof failure.message === 'string' ? failure.message : String(error),
        { name: typeof failure.name === 'string' ? failure.name : 'Error', code: typeof failure.code === 'string' ? failure.code : failure.name === 'AbortError' ? 'ASK_ABORTED' : 'UNKNOWN' });
      throw error;
    }
    await result(JSON.stringify({ answers: answer.answers }));
    return answer;
  }

  async interrupt(): Promise<void> {
    this.interrupting = true;
    this.abandonToolPreview();
    try {
      for (const entry of [...this.active.values()]) {
        if (!isTool(entry.item) && this.active.has(entry.item.itemId)) await this.complete({ item: entry.item, outcome: { status: 'cancelled' } }, true);
      }
      for (const queued of this.toolQueue) {
        if (!queued.completion) {
          this.active.delete(queued.id);
          queued.completion = { snapshot: { item: queued.item, outcome: { status: 'cancelled' } }, interrupted: true };
        }
      }
      await this.drain();
    } finally {
      this.interrupting = false;
    }
  }
  /** Commit the deferred agent message with the turn's token usage; without one, a surface-less attempt still carries the count. */
  async finish(usage?: TokenUsage): Promise<void> {
    await this.interrupt();
    if (this.deferred || !usage) return this.flush(usage ?? null);
    // A message already settled this step, so the count opens its own.
    if (this.stepMessages) this.next();
    const stream = new AssistantStreamAccumulator();
    stream.push({ time: Date.now(), chunk: { type: 'usage', usage } });
    this.agent.session.append('assistant/attempt', { ...this.position, stream: [...stream.snapshot()] });
  }
  private hasActiveProse(): boolean {
    for (const entry of this.active.values()) {
      if (isProse(entry.item) && !this.waitingItems.some(pending => pending.item.itemId === entry.item.itemId)) return true;
    }
    return false;
  }
  private activeTools(): HostItem[] {
    const tools: HostItem[] = [];
    for (const entry of this.active.values()) if (isTool(entry.item)) tools.push(entry.item);
    return tools;
  }
  private abandonToolPreview(): void {
    const preview = this.toolPreview;
    if (!preview) return;
    this.toolPreview = undefined;
    this.emit({ type: 'end', attemptId: preview.attemptId, revision: this.revision(), index: preview.index, outcome: { kind: 'abandoned' } });
  }
  private syncToolPreview(): void {
    if (this.toolPreview || this.openCalls || this.hasActiveProse()) return;
    const tools = this.activeTools();
    if (!tools.length) return;
    this.flush();
    // Advance past a committed step so ClientAssistantStream retires any retained attempt before a new start frame.
    if (this.stepMessages) this.next();
    const attemptId = LlmAttemptId(`harness:${randomUUID()}`);
    this.toolPreview = { attemptId, index: 0, blocks: 0, position: this.position };
    this.emit({ type: 'start', attemptId, revision: this.revision(), ...this.position });
    for (const item of tools) this.pushToolPreviewBlock(item);
  }
  private pushToolPreviewBlock(item: HostItem): void {
    const preview = this.toolPreview;
    if (!preview) return;
    const blockIndex = preview.blocks++;
    const call = toolCall(item);
    const now = Date.now();
    this.emit({ type: 'chunk', attemptId: preview.attemptId, revision: this.revision(), index: preview.index++, time: now,
      chunk: { type: 'block-start', index: blockIndex, blockType: 'tool-call' } });
    this.emit({ type: 'chunk', attemptId: preview.attemptId, revision: this.revision(), index: preview.index++, time: now,
      chunk: { type: 'tool-call-delta', index: blockIndex, id: call.id, name: call.name, argumentsDelta: call.arguments } });
  }
  /** `null`: the final message of a turn whose usage the Harness did not report. */
  private flush(usage: TokenUsage | null = ZERO): void {
    const pending = this.deferred;
    if (!pending) return;
    this.deferred = undefined;
    const event = this.agent.session.append('assistant/message', { ...pending.data, ...(usage ? { usage } : {}) }, { surfaceOp: 'append' });
    this.emit({ type: 'end', attemptId: pending.attemptId, revision: this.revision(), index: pending.index,
      outcome: { kind: 'committed', eventType: 'assistant/message', seq: event.seq } });
  }
  /**
   * Native calls may overlap, but their durable records settle one at a time.
   * Each step has one assistant advertisement and its result, as required by
   * the session lifecycle validator and exact token accounting.
   *
   * Every advertisement opens with an empty reasoning block: a thinking-enabled
   * model replays the session history beside its own turns, and DeepSeek's
   * Messages API rejects a `tool_use` that arrives without a preceding
   * `thinking`, so a call recorded without one fails the next native request of
   * the session. The block holds no text, so the transcript keeps the call alone.
   */
  private enter(): void {
    if (this.stepMessages && this.openCalls === 0) this.next();
    this.stepMessages = true;
  }
  private call(call: ReturnType<typeof toolCall>): void {
    this.enter();
    this.agent.session.append('assistant/message', { ...this.position,
      message: createAssistantMessage({ source: this.source(),
        content: [{ type: 'reasoning' as const, text: '' }, call] }), stream: [], usage: ZERO,
    }, { surfaceOp: 'append' });
    this.agent.session.append('tool/call', { ...this.position, callId: call.id, name: call.name, arguments: call.arguments });
    this.openCalls++;
  }
  private next(): void {
    this.agent.session.append('step/end', this.position);
    this.position = { ...this.position, step: this.position.step + 1 };
    this.agent.session.append('step/start', this.position);
    this.stepMessages = false;
  }
  private push(id: string, chunk: StreamChunk): void {
    const entry = this.active.get(id)!;
    const timed = entry.stream.push({ time: Date.now(), chunk });
    this.emit({ type: 'chunk', attemptId: entry.attemptId, revision: this.revision(), index: entry.index++, ...timed });
  }
  private emit(frame: AssistantStreamFrame): void {
    if (typeof (this.ctx as { emit?: unknown } | undefined)?.emit !== 'function') return;
    agentEvents(this.ctx, this.agent).emit('agent/assistant-stream', { frame });
  }
}
/** DSH's edit card shows the applied hunk from result metadata; a Harness edit row carries it in its arguments. */
function editDiffs(item: HostItem): { diffs?: Array<{ path: string; oldText: string | null; newText: string }> } {
  if (item.type !== 'toolExecution' || item.toolName !== 'edit' || typeof item.arguments !== 'object' || item.arguments === null || Array.isArray(item.arguments)) return {};
  const { file_path: path, old_string: oldText, new_string: newText } = item.arguments;
  return typeof path === 'string' && typeof newText === 'string' ? { diffs: [{ path, oldText: typeof oldText === 'string' && oldText ? oldText : null, newText }] } : {};
}
function toolCall(item: HostItem): Extract<ContentBlock, { type: 'tool-call' }> {
  const name = (item.type === 'commandExecution' ? 'bash' : item.type === 'toolExecution' ? item.toolName : item.type) || 'tool';
  const args = item.type === 'toolExecution' ? item.arguments : item;
  return { type: 'tool-call', id: ToolCallId(item.itemId), name, arguments: args === undefined ? '{}' : JSON.stringify(args) };
}
const TOOL_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
/** A local image a tool points at, read within the host's image limits. */
async function readToolImage(ctx: Context, path: string): Promise<{ type: 'image'; mimeType: string; base64Data: string }> {
  if (!isAbsolute(path)) throw new Error('工具图片需要绝对路径');
  const file = await open(path, 'r');
  try {
    const stat = await file.stat(), limit = ctx.attachments.imageLimits.maxImageBytes;
    if (!stat.isFile() || stat.size > limit) throw new Error('工具图片不是普通文件或超过大小限制');
    const bytes = Buffer.alloc(Math.min(stat.size + 1, limit + 1));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > stat.size) throw new Error('工具图片在读取期间发生变化');
    const data = bytes.subarray(0, bytesRead);
    const mimeType = data[0] === 0x89 ? 'image/png' : data[0] === 0xff ? 'image/jpeg' : data.toString('ascii', 0, 3) === 'GIF' ? 'image/gif'
      : data.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : undefined;
    if (!mimeType) throw new Error('不支持的工具图片格式');
    return { type: 'image', mimeType, base64Data: data.toString('base64') };
  } finally { await file.close(); }
}
async function toolOutput(ctx: Context, item: HostItem): Promise<ContentBlock[]> {
  if (item.type === 'commandExecution') return [{ type: 'text', text: item.output ?? '' }];
  if (item.type === 'toolExecution' && item.output) {
    // An image the host cannot read or show is named in the result: the tool itself ran, so the turn goes on.
    const missing = (name: string, cause: unknown) => ({ type: 'text' as const, text: `[图片未载入：${name}（${cause instanceof Error ? cause.message : String(cause)}）]` });
    const parts = await Promise.all(item.output.content.map(async part => {
      if (part.type === 'text') return part;
      if (part.type === 'imageFile') return readToolImage(ctx, part.path).catch(cause => missing(part.path, cause));
      return (TOOL_IMAGE_TYPES as readonly string[]).includes(part.mimeType) ? part : missing(part.mimeType, '不支持的工具图片格式');
    }));
    const images = parts.flatMap(part => part.type === 'image' ? [{ type: 'image' as const, mediaType: part.mimeType as typeof TOOL_IMAGE_TYPES[number], data: part.base64Data }] : []);
    const refs = images.length ? await ctx.attachments.admitPromptContent(images) : [];
    let index = 0;
    return parts.map(part => part.type === 'text' ? part : refs[index++]!);
  }
  return [{ type: 'text', text: JSON.stringify(item) }];
}
