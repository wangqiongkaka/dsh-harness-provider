import { execFile } from 'node:child_process';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { parseOneApiModelMetadata, type OneApiModelMetadata, type OneApiCredentials } from './oneapi-quota.js';

const run = promisify(execFile);
const modelSchema = z.object({
  model: z.string().min(1), model_scope: z.string().optional(), model_status: z.unknown().optional(),
  capability: z.object({
    ratio: z.string().optional(), model_description: z.string().optional(),
    capability_set: z.array(z.string()).optional(), supports_thinking: z.boolean().optional(),
    reasoning_efforts: z.array(z.string()).optional(), default_reasoning_effort: z.string().optional(),
  }).nullable().optional(),
});
const directorySchema = z.object({ success: z.literal(true), data: z.array(modelSchema), external_llm_allowed: z.boolean().optional() });
export type ComateModel = z.infer<typeof modelSchema>;
type Kind = 'codex' | 'claude-code';
const directory = (raw: unknown) => {
  const result = directorySchema.safeParse(raw);
  if (!result.success) throw new Error('Comate 模型目录响应无效，请检查登录状态或更新 Comate');
  return result.data;
};

// shortcut: 仅解析 Webpack 中的字符串绑定；Comate 更换打包方式时需扩展。
function daemonAuthorization(source: string): string | undefined {
  const modules = [...source.matchAll(/(?:^|[{},])(\d+)\(([\w$,]*)\)\{/g)];
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const scopeFor = (entry: RegExpExecArray) => source.slice(entry.index, modules[modules.indexOf(entry) + 1]?.index ?? source.length);
  const resolve = (reference: string, scope: string, depth = 0): string | undefined => {
    if (depth > 3) return;
    const [name, member] = reference.split('.');
    const prefix = '(?:^|[;,\\s])' + escape(name!) + '\\s*=\\s*';
    if (member) {
      const id = scope.match(new RegExp(prefix + '[\\w$]+\\((\\d+)\\)'))?.[1];
      const entry = modules.find(module => module[1] === id);
      if (!entry) return;
      const target = scopeFor(entry);
      const exported = target.match(new RegExp(escape(member) + '\\s*:\\s*\\(\\)\\s*=>\\s*([\\w$]+)'))?.[1];
      return exported ? resolve(exported, target, depth + 1) : undefined;
    }
    const literal = scope.match(new RegExp(prefix + '(["\'])([^"\'\\\\\\s]+)\\1'))?.[2];
    if (literal) return literal;
    const alias = scope.match(new RegExp(prefix + '([\\w$]+\\.[\\w$]+)'))?.[1];
    return alias ? resolve(alias, scope, depth + 1) : undefined;
  };
  for (const match of source.matchAll(/\/api\/claudeCode\/openapi\/get_token/g)) {
    const end = source.indexOf('body:', match.index);
    if (end < 0 || end - match.index > 1000) continue;
    const reference = source.slice(match.index, end).match(/Authorization\s*:\s*([\w$]+(?:\.[\w$]+)?)\s*[,}]/i)?.[1];
    const owner = modules.findLast(module => module.index < match.index);
    const token = reference && owner ? resolve(reference, scopeFor(owner)) : undefined;
    if (token) return token;
  }
}

/** Reuse the installed client's directory credentials; never distribute them in the plugin. */
async function authorization(home: string): Promise<{ catalog: string; token: string; stackURL?: string; stackToken?: string }> {
  const installations: string[] = [];
  try {
    const executable = await realpath(join(home, '.comate/bin/comate'));
    installations.push(join(dirname(dirname(executable)), 'extensions/baiducomate.comate'));
  } catch { /* A standalone VS Code extension has no Comate launcher. */ }
  for (const folder of ['.comate/extensions', '.vscode/extensions', '.cursor/extensions']) {
    const root = join(home, folder);
    for (const name of (await readdir(root).catch(() => [])).filter(name => /^baiducomate\.comate(?:-|$)/.test(name)).sort().reverse()) {
      installations.push(join(root, name));
    }
  }
  for (const path of installations.flatMap(root => ['dist/setting.js', 'dist/agent-daemon/cli.cjs'].map(file => join(root, file)))) {
    const source = await readFile(path, 'utf8').catch(() => '');
    const header = (name: string) => source.slice(source.indexOf(`${name}=`), source.indexOf(`${name}=`) + 2000).match(/Authorization:"([^"\s]+)"/)?.[1];
    const catalog = header('getModelsAllApi'), token = header('getTokenApi');
    if (catalog && token) {
      const available = source.slice(source.indexOf('getAvailableModelsApi='), source.indexOf('getAvailableModelsApi=') + 2000);
      const stackURL = available.match(/url:`(https?:\/\/[^?`]+)\?/)?.[1];
      const stackToken = available.match(/"x-auth-client-token":"([^"\s]+)"/)?.[1];
      return { catalog, token, stackURL, stackToken };
    }
    const daemon = daemonAuthorization(source);
    if (daemon) return { catalog: daemon, token: daemon };
  }
  throw new Error('无法读取 Comate 模型目录认证，请确认本机已安装 Comate 并更新插件后重试');
}

export async function fetchComateModelMetadata(baseURL: string, home = homedir(), fetchImpl: typeof fetch = fetch): Promise<OneApiModelMetadata> {
  const auth = await authorization(home);
  const response = await fetchImpl(`${baseURL}/openapi/v2/models/all`, {
    headers: { 'Content-Type': 'application/json', Authorization: auth.catalog }, redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Comate 模型计费查询失败：HTTP ${response.status}`);
  return parseOneApiModelMetadata(directory(await response.json()));
}

export async function fetchComateModelMultipliers(baseURL: string, home = homedir(), fetchImpl: typeof fetch = fetch): Promise<Map<string, number>> {
  return (await fetchComateModelMetadata(baseURL, home, fetchImpl)).multipliers;
}

const repoName = (remote: string) => remote.trim().replace(/^[a-z]+:\/\/[^/]+\//i, '').replace(/^[^@]+@[^:]+:/, '').replace(/\.git\/?$/, '').replace(/^\/+|\/+$/g, '');
async function repositoryContext(cwd: string) {
  if (cwd === homedir() || cwd === parse(cwd).root) return { rootRepo: '', submodules: [] };
  const git = async (args: string[]) => (await run('git', args, { cwd, timeout: 5000, maxBuffer: 1024 * 1024 }).catch(() => ({ stdout: '' }))).stdout.trim();
  const skip = new Set(['node_modules', 'dist', 'build', 'out', 'target', 'vendor', 'coverage']);
  const deadline = Date.now() + 3000, device = (await stat(cwd)).dev;
  const nested: string[] = [];
  const scan = async (directory: string, depth = 0): Promise<void> => {
    if (depth > 5 || Date.now() > deadline) return;
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (Date.now() > deadline) break;
      if ((!entry.isDirectory() && !entry.isSymbolicLink()) || entry.name.startsWith('.') || skip.has(entry.name)) continue;
      const path = join(directory, entry.name), info = await stat(path).catch(() => undefined);
      if (!info?.isDirectory() || info.dev !== device) continue;
      if ((await stat(join(path, '.git')).catch(() => undefined))?.isDirectory()) nested.push(path);
      await scan(path, depth + 1);
    }
  };
  const [remote] = await Promise.all([git(['remote', 'get-url', 'origin']), scan(cwd)]);
  const submodules = await Promise.all(nested.map(async cwd => repoName((await run('git', ['remote', 'get-url', 'origin'], { cwd, timeout: 5000 }).catch(() => ({ stdout: '' }))).stdout)));
  return { rootRepo: repoName(remote), submodules: submodules.filter(Boolean) };
}

export class ComateModels {
  private readonly cache = new Map<string, { until: number; work: Promise<ComateModel[]> }>();
  constructor(private readonly credentials: () => Promise<OneApiCredentials | null>, private readonly cacheSeconds: () => number,
    private readonly home = homedir(), private readonly fetchImpl: typeof fetch = fetch) {}

  async models(kind: Kind, cwd: string): Promise<ComateModel[]> {
    const credentials = await this.credentials();
    if (!credentials?.username) throw new Error('无法读取 Comate 模型目录，请先登录 Ducc 或 Ducx');
    const context = await repositoryContext(cwd);
    const key = JSON.stringify([credentials.baseURL, credentials.username, kind, context]);
    const cached = this.cache.get(key);
    if (cached && cached.until > Date.now()) return cached.work;
    const entry = { until: Infinity, work: this.fetchModels(credentials, kind, context).then(models => {
      entry.until = Date.now() + this.cacheSeconds() * 1000;
      return models;
    }, error => { this.cache.delete(key); throw error; }) };
    this.cache.set(key, entry);
    return entry.work;
  }

  private async fetchModels(credentials: OneApiCredentials, kind: Kind, context: { rootRepo: string; submodules: string[] }) {
    const auth = await authorization(this.home);
    const request = async (path: string, token: string, body?: unknown) => {
      const response = await this.fetchImpl(`${credentials.baseURL}${path}`, {
        method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', Authorization: token },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'error', signal: AbortSignal.timeout(10_000),
      }).catch(() => { throw new Error('Comate 模型目录连接失败，请检查网络及登录状态'); });
      if (!response.ok) throw new Error(`Comate 模型目录查询失败：HTTP ${response.status}`);
      return response.json().catch(() => { throw new Error('Comate 模型目录返回无效 JSON'); });
    };
    const user = z.object({ data: z.object({ key: z.string().min(1) }) }).safeParse(await request('/openapi/get_token', auth.token,
      { name: credentials.username, expired_time: -1, unlimited_quota: true, models: '' }));
    if (!user.success) throw new Error('Comate 模型目录认证失败，请重新登录或更新 Comate');
    const available = directory(await request('/openapi/v2/available_models', user.data.data.key, context));
    if (kind === 'codex') {
      const all = directory(await request('/openapi/v2/models/all', auth.catalog));
      return all.data.filter(model => model.capability?.capability_set?.includes('support_codex')
        && (available.external_llm_allowed === true || model.model_scope === 'internal'));
    }
    let stack: ComateModel[] = [];
    if (auth.stackURL && auth.stackToken) {
      try {
        const url = new URL(auth.stackURL);
        url.searchParams.set('username', credentials.username); url.searchParams.set('repo', context.rootRepo);
        const response = await this.fetchImpl(url, { headers: { 'Content-Type': 'application/json', 'x-auth-client-token': auth.stackToken },
          redirect: 'error', signal: AbortSignal.timeout(10_000) });
        if (response.ok) stack = z.object({ data: z.array(z.string().min(1)) }).parse(await response.json()).data.map(model => ({ model, capability: null }));
      } catch { /* Comate also keeps the primary directory when its internal stack is unavailable. */ }
    }
    return [...available.data, ...stack];
  }
}

type NativeModel = Record<string, unknown>;
const rows = (raw?: string) => raw === undefined ? undefined : z.array(modelSchema).parse(JSON.parse(raw));

/** Codex's ACP picker and set-config validation must see the same directory. */
export function comateCodexModels(native: NativeModel[], raw?: string): NativeModel[] {
  const models = rows(raw);
  if (!models) return native;
  return models.map((row, index) => {
    const prior = native.find(model => model.id === row.model || model.model === row.model);
    const efforts = row.capability?.reasoning_efforts?.length ? row.capability.reasoning_efforts.map(reasoningEffort => ({ reasoningEffort, description: '' }))
      : prior?.supportedReasoningEfforts ?? [{ reasoningEffort: 'medium', description: '' }];
    return { ...prior, id: row.model, model: row.model, displayName: row.model, description: row.capability?.model_description ?? '',
      hidden: false, isDefault: prior?.isDefault === true || (!native.some(model => model.isDefault === true && models.some(row => row.model === model.id)) && index === 0),
      supportedReasoningEfforts: efforts, defaultReasoningEffort: row.capability?.default_reasoning_effort || prior?.defaultReasoningEffort || 'medium' };
  });
}

export function comateClaudeModels(native: NativeModel[], raw?: string): NativeModel[] {
  const models = rows(raw);
  if (!models) return native;
  return models.map(row => {
    const prior = native.find(model => model.value === row.model);
    const efforts = row.capability?.reasoning_efforts?.length ? row.capability.reasoning_efforts
      : prior?.supportedEffortLevels ?? (row.capability?.supports_thinking ? ['low', 'medium', 'high', 'xhigh', 'max'] : []);
    return { ...prior, value: row.model, displayName: row.model, description: row.capability?.model_description ?? '',
      supportsEffort: Array.isArray(efforts) && efforts.length > 0, supportedEffortLevels: efforts };
  });
}
