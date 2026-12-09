import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse, type ParseError } from 'jsonc-parser/lib/esm/main.js';

const configFiles = ['opencode.json', 'opencode.jsonc'] as const;
const readonlyTools = ['read', 'glob', 'grep', 'list'];
const agentConfig = ['agent', 'agents'];
const discussionConfig = ['command', 'commands', 'mcp', 'plugin', 'plugins', 'tool', 'tools'];
export const OPENCODE_RELAY = 'dsh-plugin-relay';

function readConfig(file: string): Record<string, unknown> {
  let text: string;
  try { text = readFileSync(file, 'utf8'); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw cause; }
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`无法读取 OpenCode 配置：${file}`);
  return value as Record<string, unknown>;
}

type ManagedMcpServer = { type: 'http'; name: string; url: string; headers: Array<{ name: string; value: string }> };

/** OpenCode 2.2.7 ACP reads its config directory, but not its inline config override, for workspace sessions. */
export function opencodeConfig(environment: NodeJS.ProcessEnv, instructions: string, relay?: Record<string, unknown>, mcpServers?: readonly ManagedMcpServer[]) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-opencode-'));
  const cleanup = () => { try { rmSync(dir, { force: true, recursive: true }); } catch { /* A stopped process no longer owns the directory. */ } };
  try {
    const env = { ...environment };
    const policy = env.DSH_DISCUSSION_READ_ONLY === '1' ? 'plan' : env.DSH_PERMISSION_GATE;
    delete env.DSH_DISCUSSION_READ_ONLY;
    delete env.DSH_PERMISSION_GATE;
    delete env.DSH_MCP_SERVERS;
    const source = resolve(env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'), 'opencode'));
    env.OPENCODE_CONFIG_DIR = dir;
    // Project rules can override global permissions, MCP servers, or redefine the relay provider in OpenCode.
    if (policy || relay || mcpServers?.length) env.OPENCODE_CONFIG_PROJECT_DISABLE = env.OPENCODE_DISABLE_PROJECT_CONFIG = '1';
    if (policy === 'plan') {
      delete env.OPENCODE_CONFIG;
      delete env.OPENCODE_CONFIG_CONTENT;
    }
    const additions = join(dir, 'dsh-instructions.md');
    writeFileSync(additions, instructions, { mode: 0o600 });
    if (policy !== 'plan') {
      let entries: string[];
      try { entries = readdirSync(source); }
      catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause; entries = []; }
      for (const name of entries) {
        if (name === 'dsh-instructions.md' || configFiles.some(file => file === name) || (policy && agentConfig.includes(name))) continue;
        symlinkSync(join(source, name), join(dir, name));
      }
    }
    for (const file of configFiles) {
      const config = readConfig(join(source, file));
      if (policy) for (const key of [...agentConfig, 'permission', 'permissions']) delete config[key];
      if (policy === 'plan') for (const key of discussionConfig) delete config[key];
      if (relay) for (const key of ['provider', 'providers']) {
        const providers = config[key];
        if (providers && typeof providers === 'object' && !Array.isArray(providers)) delete (providers as Record<string, unknown>)[OPENCODE_RELAY];
      }
      if (file === 'opencode.jsonc') {
        config.instructions = [...(Array.isArray(config.instructions) ? config.instructions : []), additions];
        if (policy === 'allow-all') {
          config.permission = { '*': 'allow' };
        } else if (policy) {
          config.permission = {
            '*': policy === 'plan' ? 'deny' : 'ask',
            ...(policy !== 'ask' ? Object.fromEntries(readonlyTools.map(name => [name, 'allow'])) : {}),
            ...(policy === 'plan' ? { skill: 'deny', task: 'deny' } : {}),
          };
        }
        if (policy === 'plan') config.policies = [...(Array.isArray(config.policies) ? config.policies : []),
          ...['skill.use', 'mcp.use'].map(action => ({ action, resource: '*', effect: 'deny' }))];
        if (relay) {
          const { model, provider } = relay;
          config.model = model;
          config.small_model = model;
          config.provider = { ...(config.provider as Record<string, unknown> | undefined), ...provider as Record<string, unknown> };
        }
        if (mcpServers?.length) {
          const existing = config.mcp && typeof config.mcp === 'object' && !Array.isArray(config.mcp)
            ? config.mcp as Record<string, unknown> : {};
          const injected = Object.fromEntries(mcpServers.map(server => [server.name, {
            type: 'remote',
            url: server.url,
            enabled: true,
            ...(server.headers.length ? { headers: Object.fromEntries(server.headers.map(h => [h.name, h.value])) } : {}),
          }]));
          config.mcp = { ...existing, ...injected };
        }
      }
      writeFileSync(join(dir, file), JSON.stringify(config), { mode: 0o600 });
    }
    return { env, cleanup };
  } catch (cause) { cleanup(); throw cause; }
}
