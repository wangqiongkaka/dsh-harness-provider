import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { modelPick, selection } from './remote.js';

export const delegationRequest = z.object({
  requestId: z.string().min(1).max(128), harness: selection,
  prompt: z.string().trim().min(1).max(64_000), title: z.string().trim().min(1).max(80).optional(), reportBack: z.boolean().default(false),
}).extend(modelPick.shape).strict();

export const renameRequest = z.object({ title: z.string().trim().min(1).max(512) }).strict();
export const directoryRequest = z.object({ path: z.string().min(1).refine(isAbsolute, '工作目录必须是绝对路径') }).strict();

export const delegationReadRequest = z.object({ sessionId: z.string().min(1), offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(64_000).default(32_000), throughSeq: z.number().int().nonnegative().optional() }).strict();
export const discussionRequest = z.object({ assignments: z.array(z.object({
  harness: selection, role: z.string().trim().min(1).max(80).optional(), task: z.string().trim().min(1).max(64_000),
}).extend(modelPick.shape).strict()).min(1, '至少分配给 1 个参与者').max(4, '讨论最多支持 4 个参与者') }).strict();

/** Loopback-only, per-source credentials; no Host Runtime or global CLI configuration. */
export class DelegationBridge {
  private server?: Server;
  private starting?: Promise<string>;
  private closed = false;
  private readonly pending = new Set<Promise<unknown>>();
  private readonly tokens = new Map<string, { source: string; create: boolean }>();
  constructor(private readonly call: (source: string, method: 'create' | 'read' | 'discuss' | 'models' | 'rename' | 'directory' | 'team', input: unknown) => Promise<unknown>,
    private readonly discussTimeoutMs: () => number = () => 1_800_000) {}

  async environment(source: string, create = false): Promise<Record<string, string>> {
    if (this.closed) throw new Error('DSH delegation is closed');
    const endpoint = await (this.starting ??= this.listen());
    if (this.closed) throw new Error('DSH delegation is closed');
    const token = randomBytes(32).toString('hex');
    this.tokens.set(token, { source, create });
    // The CLI runs in the agent's shell; it waits this long for a discussion, as set when the session's process started.
    return { DSH_DELEGATE_ENDPOINT: endpoint, DSH_DELEGATE_TOKEN: token, DSH_DELEGATE_DISCUSS_TIMEOUT_MS: String(this.discussTimeoutMs()) };
  }

  private listen(): Promise<string> {
    const server = this.server = createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      const credential = typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
        ? this.tokens.get(req.headers.authorization.slice(7)) : undefined;
      if (!credential || req.headers.origin) { res.writeHead(403).end(JSON.stringify({ error: 'Forbidden' })); return; }
      if (req.method !== 'POST' || !['/create', '/read', '/discuss', '/models', '/rename', '/directory', '/team'].includes(req.url ?? '')) {
        res.writeHead(404).end(JSON.stringify({ error: 'Unknown delegation operation' })); return;
      }
      if (req.url === '/create' && !credential.create) { res.writeHead(403).end(JSON.stringify({ error: 'Forbidden' })); return; }
      try {
        let size = 0;
        let oversized = false;
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 256_000) oversized = true;
          if (!oversized) chunks.push(chunk);
        }
        if (oversized) { res.setHeader('Connection', 'close'); res.writeHead(413).end(JSON.stringify({ error: 'Request too large' })); return; }
        if (this.closed) throw new Error('DSH delegation is closed');
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const work = this.call(credential.source, req.url!.slice(1) as 'create' | 'read' | 'discuss' | 'models' | 'rename' | 'directory' | 'team', req.url === '/rename' ? renameRequest.parse(input) : req.url === '/directory' ? directoryRequest.parse(input) : input);
        this.pending.add(work);
        try { res.end(JSON.stringify(await work)); } finally { this.pending.delete(work); }
      } catch (error) {
        res.writeHead(400).end(JSON.stringify({ error: error instanceof Error ? error.message : 'Delegation failed' }));
      }
    });
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') { reject(new Error('Missing delegation address')); return; }
        resolve(`http://127.0.0.1:${address.port}`);
      });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.tokens.clear();
    await this.starting?.catch(() => {});
    const server = this.server;
    if (server) await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    await Promise.allSettled(this.pending);
  }
}

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
export function delegationInstructions(harnesses?: ReadonlyArray<{ id: string; label: string }>): string {
  const command = `${quote(process.execPath)} ${quote(fileURLToPath(new URL('./delegate-cli.mjs', import.meta.url)))}`;
  const participants = harnesses?.length
    ? harnesses.map(item => `${item.label}（${item.id}）`).join('、')
    : 'Codex（codex）、Claude Code（claude-code）、Antigravity（antigravity）、Pi（pi）、OpenCode（opencode）';
  const exampleHarness = harnesses?.[0]?.id ?? 'codex';
  // Leading blank line: the agent joins prompt blocks verbatim, so this stays apart from the user's last line.
  return `\n\n[DSH 会话能力，由宿主提供]
仅当用户明确要求修改当前 DSH 会话标题时，根据上下文选择简洁标题，调用 ${command} rename '{"title":"简洁标题"}'。只修改当前 DSH 标题，不修改原生会话标题；参数只能有 title，不要传 sessionId。等待返回接受的 title 和 seq 后才能声称成功；失败时如实告知，不要声称已改名。
只有用户可以通过界面中的委派指令创建独立会话；不要自行创建或建议调用创建入口。
仅当用户在当前轮明确使用 /discuss 开启讨论模式时，调用 ${command} discuss '{"assignments":[{"harness":"${exampleHarness}","role":"角色","task":"分工"}]}'。根据任务并发性自行选择 1–4 个外部 Harness 参与者（可用 harness：${participants}；DSH 原生暂不支持只读讨论）；一个参与者直接执行，多个参与者会自动互评一轮。参与者只读，不能修改代码。每轮只调用一次，等待返回后综合结论。
可按每项分工的复杂度为参与者加上 model 与 thinking：先运行 ${command} models 查询各 Harness 可用的模型与推理强度，简单分工选较轻的模型或较低强度，复杂分工选更强的模型或更高强度；省略时按设置中该 Harness 的派发模型（未设置时沿用上次的选择）。
仅在收到委派完成通知后，使用 ${command} read '<sessionId>' 读取状态与回复；不要执行 sleep 或定时 read 轮询。结果按字符分页；nextOffset 非空时，用 read '{"sessionId":"目标 ID","offset":下一偏移,"throughSeq":首次返回的 throughSeq}' 继续读取，直到 nextOffset 为 null 才算读完。
状态为 not-started 或 interrupted 时，提醒用户进入目标会话检查和处理，不要自动重发。
仅当本轮输入末尾注明“智能体团队协作已开启”时，可用 ${command} team '{"tool":"操作","arguments":{参数}}' 以本会话身份参与团队，每次等待返回后再继续：
- harness_teammate 派出可继续的队友：{"harness":"${exampleHarness}","task":"分工","name":"可选的小写名称"}；harness 可选 dsh 或上述外部 Harness，外部队友可加 model、thinking，省略时同样按派发模型设置。队友能修改代码、权限沿用本会话、与团队共用工作目录，请按互不重叠的文件范围分工。外部队友可加 "readOnly":true 只读调研或评审（不能使用任务板、消息或派出队友，结果自动送回，由你代为更新任务板），或加 "worktree":true 在独立 worktree 中修改（每轮结束后由用户在团队主会话中决定是否合并，合并或放弃后不能继续）；二者不能同时设置。
- 共享任务板：team_task_create {"subject","description","blocked_by"?,"write_scopes"?}、team_task_list、team_task_get {"task_id"}、team_task_update {"task_id","expected_revision","action":"claim|complete|release|edit|set_dependencies|reopen|reassign|delete"}。先 list/get，再按当前 revision 认领，完成后 complete。
- list_agents 查看成员名称；send_message {"agent":"成员名称","message":"内容"} 请成员行动。队友完成后结果会作为消息送回本会话，不要轮询。
调用返回团队未开启时停止使用 team 命令。
此入口只允许读取由当前会话明确要求回传的结果。环境凭据已注入，不要打印或写入消息。
[/DSH 会话能力]`;
}
