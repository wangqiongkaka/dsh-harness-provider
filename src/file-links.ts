/**
 * Normalizes local `file://` Markdown links into the plain paths DSH opens in the right sidebar.
 * Antigravity's built-in prompt requires `file://` links, whereas DSH's Markdown file-link parser rejects URI schemes.
 */

export interface LocalFileTarget {
  readonly path: string;
  readonly line?: number;
}

/**
 * Strips `file://` (or `file://localhost`) from a local file URL while keeping percent-encoding and `#fragment` intact
 * for Markdown destinations. Returns undefined for non-local hosts, queries, UNC paths, malformed escapes, or controls.
 */
export function localFileDestination(raw: string): string | undefined {
  if (!/^file:\/\//i.test(raw)) return undefined;
  const hash = raw.indexOf('#');
  const beforeHash = hash < 0 ? raw : raw.slice(0, hash);
  if (beforeHash.includes('?')) return undefined;
  const afterScheme = beforeHash.slice(7);
  const slash = afterScheme.indexOf('/');
  if (slash < 0) return undefined;
  const authority = afterScheme.slice(0, slash);
  if (authority !== '' && authority.toLowerCase() !== 'localhost') return undefined;
  const rest = afterScheme.slice(slash);
  if (/^\/[\\/]/.test(rest)) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    return undefined;
  }
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return undefined;
  const path = /^\/[a-z]:[\\/]/i.test(rest)
    ? rest.slice(1)
    : /^\/[a-z]%3a[\\/]/i.test(rest)
      ? `${rest.slice(1, 2)}:${rest.slice(5)}`
      : rest;
  if (!path) return undefined;
  return hash < 0 ? path : path + raw.slice(hash);
}

/** Parses a local `file://` href into a decoded filesystem path and optional 1-based line number. */
export function parseLocalFileUrl(href: string): LocalFileTarget | undefined {
  const local = localFileDestination(href);
  if (local === undefined) return undefined;
  const hash = local.indexOf('#');
  const rawPath = hash < 0 ? local : local.slice(0, hash);
  let path = decodeURIComponent(rawPath);
  let line: number | undefined;
  if (hash >= 0) {
    const match = /^L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(local.slice(hash + 1));
    if (match) {
      const start = Number(match[1]);
      const end = match[2] === undefined ? start : Number(match[2]);
      if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start) line = start;
    }
  } else {
    const match = /:([1-9]\d*)(?::\d+|-([1-9]\d*))?$/.exec(rawPath);
    if (match) {
      const stripped = path.slice(0, -match[0].length);
      const start = Number(match[1]);
      const end = match[2] === undefined ? start : Number(match[2]);
      if (stripped.length > 0 && Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start) {
        path = stripped;
        line = start;
      }
    }
  }
  return line === undefined ? { path } : { path, line };
}

/** Builds DSH's `dsh-resource://file/session/<id>/<path>` address matching `@deepseek-ai/dsh-util-workspace-path`. */
export function sessionFileResource(sessionId: string, cwd: string | undefined, path: string): string {
  const encodeSegment = (segment: string) => encodeURIComponent(segment).replace(/%3A/gi, ':');
  const encodePath = (value: string) => value.split('/').map(encodeSegment).join('/');
  const normalized = path.replace(/\\/g, '/');
  const absolute = normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized);
  let target: string;
  if (!absolute) {
    target = normalized.replace(/^(?:\.\/)+/, '');
  } else {
    const root = cwd ? cwd.replace(/\\/g, '/').replace(/\/+$/, '') : '';
    if (root && normalized === root) target = '';
    else if (root && normalized.startsWith(`${root}/`)) target = normalized.slice(root.length + 1);
    else target = normalized;
  }
  return `dsh-resource://file/session/${encodeSegment(sessionId)}/${encodePath(target)}`;
}

/**
 * Rewrites local `file://` destinations in Markdown links, images, and reference definitions into plain local paths,
 * leaving fenced code blocks and inline code spans untouched.
 */
export function rewriteLocalFileLinks(text: string): string {
  if (!/file:\/\//i.test(text)) return text;
  let out = '';
  let i = 0;
  let lineStart = true;
  const n = text.length;

  while (i < n) {
    if (lineStart) {
      let indent = 0;
      while (indent < 3 && i + indent < n && text[i + indent] === ' ') indent++;
      const ch = text[i + indent];
      // Fenced code block: copy verbatim until a matching closing fence or EOF.
      if (ch === '`' || ch === '~') {
        let len = 0;
        while (i + indent + len < n && text[i + indent + len] === ch) len++;
        if (len >= 3) {
          const lineEnd = text.indexOf('\n', i + indent + len);
          const infoEnd = lineEnd < 0 ? n : lineEnd;
          if (ch === '~' || !text.slice(i + indent + len, infoEnd).includes('`')) {
            const fenceEnd = findFenceClose(text, lineEnd < 0 ? n : lineEnd + 1, ch, len);
            out += text.slice(i, fenceEnd);
            i = fenceEnd;
            lineStart = true;
            continue;
          }
        }
      }
      // Link reference definition: `[label]: file://...` or `[label]: <file://...>`
      if (ch === '[') {
        const rewritten = rewriteReferenceDefinition(text, i, indent);
        if (rewritten) {
          out += rewritten.text;
          i = rewritten.next;
          lineStart = i > 0 && text[i - 1] === '\n';
          continue;
        }
      }
    }

    const ch = text[i]!;
    if (ch === '\n') {
      out += ch;
      i++;
      lineStart = true;
      continue;
    }
    lineStart = false;

    if (ch === '\\' && i + 1 < n && text[i + 1] !== '\n') {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }

    // Inline code span: exact matching run of backticks.
    if (ch === '`') {
      let ticks = 0;
      while (i + ticks < n && text[i + ticks] === '`') ticks++;
      const close = findClosingTicks(text, i + ticks, ticks);
      if (close >= 0) {
        out += text.slice(i, close);
        i = close;
        lineStart = text[i - 1] === '\n';
      } else {
        out += text.slice(i, i + ticks);
        i += ticks;
      }
      continue;
    }

    // Inline link or image destination: `](...)`
    if (ch === ']' && text[i + 1] === '(') {
      const rewritten = rewriteInlineDestination(text, i + 2);
      if (rewritten) {
        out += '](' + rewritten.text;
        i = rewritten.next;
        lineStart = text[i - 1] === '\n';
        continue;
      }
    }

    out += ch;
    i++;
  }
  return out;
}

function findFenceClose(text: string, start: number, marker: string, minLen: number): number {
  let i = start;
  const n = text.length;
  while (i < n) {
    const nl = text.indexOf('\n', i);
    const end = nl < 0 ? n : nl;
    let indent = 0;
    while (indent < 3 && i + indent < end && text[i + indent] === ' ') indent++;
    let len = 0;
    while (i + indent + len < end && text[i + indent + len] === marker) len++;
    if (len >= minLen && /^[ \t\r]*$/.test(text.slice(i + indent + len, end))) {
      return nl < 0 ? n : nl + 1;
    }
    i = nl < 0 ? n : nl + 1;
  }
  return n;
}

function findClosingTicks(text: string, start: number, ticks: number): number {
  let i = start;
  const n = text.length;
  while (i < n) {
    if (text[i] === '`') {
      let run = 0;
      while (i + run < n && text[i + run] === '`') run++;
      if (run === ticks) return i + run;
      i += run;
    } else {
      i++;
    }
  }
  return -1;
}

function rewriteInlineDestination(text: string, start: number): { text: string; next: number } | undefined {
  const n = text.length;
  let i = start;
  while (i < n && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n')) i++;
  if (i >= n) return undefined;
  const prefix = text.slice(start, i);
  if (text[i] === '<') {
    let j = i + 1;
    while (j < n && text[j] !== '>' && text[j] !== '\n') {
      if (text[j] === '\\' && j + 1 < n) j += 2;
      else j++;
    }
    if (j >= n || text[j] !== '>') return undefined;
    const replaced = localFileDestination(text.slice(i + 1, j));
    if (replaced === undefined) return undefined;
    return { text: `${prefix}<${replaced}>`, next: j + 1 };
  }
  let j = i;
  let depth = 0;
  while (j < n) {
    const ch = text[j]!;
    if (ch === '\\' && j + 1 < n && text[j + 1] !== '\n') { j += 2; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') break;
    if (ch === '(') depth++;
    else if (ch === ')') {
      if (depth === 0) break;
      depth--;
    }
    j++;
  }
  if (j === i) return undefined;
  const replaced = localFileDestination(text.slice(i, j));
  if (replaced === undefined) return undefined;
  return { text: prefix + replaced, next: j };
}

function rewriteReferenceDefinition(text: string, start: number, indent: number): { text: string; next: number } | undefined {
  const n = text.length;
  let j = start + indent + 1;
  while (j < n && text[j] !== ']') {
    if (text[j] === '\\' && j + 1 < n) j += 2;
    else if (text[j] === '[') return undefined;
    else j++;
  }
  if (j >= n || text[j] !== ']' || text[j + 1] !== ':') return undefined;
  let k = j + 2;
  while (k < n && (text[k] === ' ' || text[k] === '\t')) k++;
  if (k < n && text[k] === '\r') k++;
  if (k < n && text[k] === '\n') {
    k++;
    while (k < n && (text[k] === ' ' || text[k] === '\t')) k++;
  }
  if (k >= n) return undefined;
  if (text[k] === '<') {
    let end = k + 1;
    while (end < n && text[end] !== '>' && text[end] !== '\n') {
      if (text[end] === '\\' && end + 1 < n) end += 2;
      else end++;
    }
    if (end >= n || text[end] !== '>') return undefined;
    const replaced = localFileDestination(text.slice(k + 1, end));
    if (replaced === undefined) return undefined;
    return { text: `${text.slice(start, k)}<${replaced}>`, next: end + 1 };
  }
  let end = k;
  while (end < n && text[end] !== ' ' && text[end] !== '\t' && text[end] !== '\r' && text[end] !== '\n') end++;
  if (end === k) return undefined;
  const replaced = localFileDestination(text.slice(k, end));
  if (replaced === undefined) return undefined;
  return { text: text.slice(start, k) + replaced, next: end };
}
