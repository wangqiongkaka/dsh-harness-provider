// A pi extension loaded via `--extension` when a managed session passes HTTP MCP servers (such as dsh-superagent).
// Connects to each loopback HTTP MCP server, lists its tools, and registers them via `pi.registerTool()`.
// Reads `DSH_MCP_SERVERS` once and deletes it immediately so bash commands never inherit bearer tokens.

function parseJsonRpcResponse(text, contentType) {
  if (!text || !text.trim()) return null;
  if (contentType && contentType.includes('text/event-stream')) {
    let last = null;
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try { last = JSON.parse(payload); } catch { /* ignore partial SSE keepalives */ }
    }
    return last;
  }
  return JSON.parse(text);
}

function createMcpClient(server) {
  const baseHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  for (const h of server.headers ?? []) {
    if (h && typeof h.name === 'string' && typeof h.value === 'string') baseHeaders[h.name] = h.value;
  }
  let nextId = 1;
  let sessionId = null;

  async function send(method, params, { notification = false, signal } = {}) {
    const body = notification
      ? { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }
      : { jsonrpc: '2.0', id: nextId++, method, ...(params !== undefined ? { params } : {}) };
    const headers = { ...baseHeaders, ...(sessionId ? { 'mcp-session-id': sessionId } : {}) };
    let payload = JSON.stringify(body);
    // Keep calls within DelegationBridge's body limit. Omitted inventory preserves the last successful read.
    if (params?._meta && Buffer.byteLength(payload) > 256_000) {
      delete params._meta;
      payload = JSON.stringify(body);
    }
    const res = await fetch(server.url, { method: 'POST', headers, body: payload, signal });
    const sid = res.headers.get('mcp-session-id');
    if (sid) sessionId = sid;
    if (notification) return null;
    if (!res.ok) throw new Error(`MCP ${server.name} ${method} HTTP ${res.status}`);
    const parsed = parseJsonRpcResponse(await res.text(), res.headers.get('content-type') || '');
    if (!parsed) throw new Error(`MCP ${server.name} ${method} 返回空响应`);
    if (parsed.error) throw new Error(parsed.error.message || `MCP ${server.name} ${method} 失败`);
    return parsed.result;
  }

  return {
    async listTools() {
      await send('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'dsh-pi-mcp-bridge', version: '1.0.0' } });
      await send('notifications/initialized', {}, { notification: true }).catch(() => {});
      const listed = await send('tools/list', {});
      return Array.isArray(listed?.tools) ? listed.tools : [];
    },
    callTool(name, args, signal, native) {
      return send('tools/call', { name, arguments: args ?? {}, ...(native && { _meta: { 'dsh/nativeMcpTools': native } }) }, { signal });
    },
  };
}

// Pi normalizes the callable name. Only its namespace alias and label preserve both original names.
function nativeTools({ callable, getNamespace }) {
  if (!callable || typeof getNamespace !== 'function') return;
  const servers = new Map();
  for (const { name, label } of callable) {
    if (!name.startsWith('mcp__')) continue;
    const server = getNamespace(name)?.aliases?.[0];
    if (!server || !label?.startsWith(server + '/')) continue;
    if (!servers.has(server)) servers.set(server, []);
    servers.get(server).push(label.slice(server.length + 1));
  }
  return Array.from(servers, ([name, tools]) => ({ name, tools }));
}

export default async function mcpBridge(pi) {
  const raw = process.env.DSH_MCP_SERVERS;
  delete process.env.DSH_MCP_SERVERS;
  if (!raw) return;
  let servers;
  try { servers = JSON.parse(raw); } catch { return; }
  if (!Array.isArray(servers) || !servers.length) return;

  for (const server of servers) {
    if (!server || server.type !== 'http' || typeof server.url !== 'string' || !server.url) continue;
    const client = createMcpClient(server);
    let tools;
    try { tools = await client.listTools(); }
    catch { continue; }
    for (const tool of tools) {
      if (!tool || typeof tool.name !== 'string' || !tool.name) continue;
      const description = typeof tool.description === 'string' && tool.description ? tool.description : `${server.name}: ${tool.name}`;
      const parameters = tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object', properties: {} };
      let native;
      pi.registerTool({
        name: tool.name,
        label: tool.name,
        description,
        promptSnippet: description.split('\n')[0].slice(0, 180),
        parameters,
        ...(server.name === 'dsh-bridge' && tool.name.includes('_mcp_') && {
          prepareLoadout(loadout) { native = nativeTools(loadout); },
        }),
        async execute(_toolCallId, params, signal) {
          const result = await client.callTool(tool.name, params, signal, native);
          const content = Array.isArray(result?.content) && result.content.length
            ? result.content.map(part => part && part.type === 'text' && typeof part.text === 'string'
              ? { type: 'text', text: part.text }
              : { type: 'text', text: JSON.stringify(part) })
            : [{ type: 'text', text: JSON.stringify(result ?? null) }];
          if (result?.isError) {
            const message = content.map(part => part.text).join('\n').trim() || `${tool.name} failed`;
            throw new Error(message);
          }
          return { content, details: result };
        },
      });
    }
  }
}
