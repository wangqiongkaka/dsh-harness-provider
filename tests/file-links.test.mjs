import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { Context } from '@deepseek-ai/cordis';
import { parseLocalFileUrl, rewriteLocalFileLinks, sessionFileResource } from '../dist/file-links.js';
import { DshOutput } from '../dist/dsh-output.js';

test('rewriteLocalFileLinks strips local file:// schemes in Markdown links while sparing code and non-local URLs', () => {
  const input = [
    '- [AGENTS.md](file:///Users/me/.gemini/AGENTS.md) and [settings.json](file:///Users/me/.claude/settings.json#L139)',
    '- [range](FILE://localhost/Users/me/notes.md#L10-L20), [`code`](file:///Users/me/My%20Notes/a(1).md), ![img](file:///Users/me/pic.png)',
    '- [win](file:///C:/work/file.ts#L2), [winEnc](file:///c%3A/work/file.ts), [angled](<file:///Users/me/My Notes/a (1).md#L3>)',
    '- [titled](file:///Users/me/a.md "title"), [ref], [unc](file://server/share/a.md), [query](file:///a.md?raw=1), [bad](file:///a%ZZ.md)',
    '- inline code `[keep.md](file:///Users/me/keep.md)` and ``[`double`](file:///Users/me/keep2.md)``',
    '```markdown',
    '[fenced.md](file:///Users/me/fenced.md)',
    '```',
    '~~~',
    '[tilde.md](file:///Users/me/tilde.md)',
    '~~~',
    '[ref]: file:///Users/me/ref.md#L5',
  ].join('\n');

  const expected = [
    '- [AGENTS.md](/Users/me/.gemini/AGENTS.md) and [settings.json](/Users/me/.claude/settings.json#L139)',
    '- [range](/Users/me/notes.md#L10-L20), [`code`](/Users/me/My%20Notes/a(1).md), ![img](/Users/me/pic.png)',
    '- [win](C:/work/file.ts#L2), [winEnc](c:/work/file.ts), [angled](</Users/me/My Notes/a (1).md#L3>)',
    '- [titled](/Users/me/a.md "title"), [ref], [unc](file://server/share/a.md), [query](file:///a.md?raw=1), [bad](file:///a%ZZ.md)',
    '- inline code `[keep.md](file:///Users/me/keep.md)` and ``[`double`](file:///Users/me/keep2.md)``',
    '```markdown',
    '[fenced.md](file:///Users/me/fenced.md)',
    '```',
    '~~~',
    '[tilde.md](file:///Users/me/tilde.md)',
    '~~~',
    '[ref]: /Users/me/ref.md#L5',
  ].join('\n');

  assert.equal(rewriteLocalFileLinks(input), expected);
});

test('parseLocalFileUrl and sessionFileResource decode local paths, lines, and workspace-relative targets', () => {
  assert.deepEqual(parseLocalFileUrl('file:///Users/me/.gemini/AGENTS.md'), { path: '/Users/me/.gemini/AGENTS.md' });
  assert.deepEqual(parseLocalFileUrl('file:///Users/me/.claude/settings.json#L139'), { path: '/Users/me/.claude/settings.json', line: 139 });
  assert.deepEqual(parseLocalFileUrl('file:///Users/me/My%20Notes.md#L10-L20'), { path: '/Users/me/My Notes.md', line: 10 });
  assert.deepEqual(parseLocalFileUrl('file:///Users/me/a.ts:42:3'), { path: '/Users/me/a.ts', line: 42 });
  assert.deepEqual(parseLocalFileUrl('file:///C:/work/file.ts#L2'), { path: 'C:/work/file.ts', line: 2 });
  assert.equal(parseLocalFileUrl('file://server/share/a.md'), undefined);
  assert.equal(parseLocalFileUrl('https://example.com/a.md'), undefined);

  assert.equal(
    sessionFileResource('s1', '/Users/me/repo', '/Users/me/repo/src/a.ts'),
    'dsh-resource://file/session/s1/src/a.ts',
  );
  assert.equal(
    sessionFileResource('s1', '/Users/me/repo', '/Users/me/.gemini/AGENTS.md'),
    'dsh-resource://file/session/s1//Users/me/.gemini/AGENTS.md',
  );
  assert.equal(
    sessionFileResource('s1', 'D:\\other', 'C:\\work\\file.ts'),
    'dsh-resource://file/session/s1/C:/work/file.ts',
  );
});

test('DshOutput rewrites local file:// links when committing agent messages and reasoning', async () => {
  const records = [];
  const ctx = new Context();
  const agent = {
    id: 's1',
    session: { append(type, data) { records.push({ type, data }); return { seq: records.length }; } },
  };
  const output = new DshOutput(ctx, agent, { turn: 1, step: 1 }, () => 1, () => ({ provider: 'antigravity', model: 'Gemini' }));
  output.start({ type: 'agentMessage', itemId: 'msg-1', text: '' });
  output.update('msg-1', {
    type: 'text.append',
    text: '查看 [AGENTS.md](file:///Users/me/.gemini/AGENTS.md#L12) 与 `[literal](file:///Users/me/literal.md)`',
  });
  await output.complete({
    item: { type: 'agentMessage', itemId: 'msg-1', text: '查看 [AGENTS.md](file:///Users/me/.gemini/AGENTS.md#L12) 与 `[literal](file:///Users/me/literal.md)`' },
    outcome: { status: 'succeeded' },
  });
  await output.finish();
  const committed = records.find(record => record.type === 'assistant/message');
  assert.equal(
    committed.data.message.content[0].text,
    '查看 [AGENTS.md](/Users/me/.gemini/AGENTS.md#L12) 与 `[literal](file:///Users/me/literal.md)`',
  );
  await ctx.fiber.dispose();
});

test('client intercepts persisted file:// links in chat flow and opens them in the right sidebar', async () => {
  const require = createRequire(resolve('node_modules/@deepseek-ai/dsh-client-ui-skill/package.json'));
  const listeners = new Map();
  let client;
  runInNewContext(await readFile('dist/client.js', 'utf8'), {
    window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(require); } } },
    document: {
      createElement: () => ({ setAttribute() {}, remove() {} }),
      head: { append() {} },
      addEventListener(type, fn) { listeners.set(type, fn); },
      removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
    },
  });
  const opened = [];
  const ctx = new Context();
  ctx.provide('remote', { $mount: async () => () => {} });
  ctx.provide('locale', { register: () => () => {}, bind: () => key => key });
  ctx.provide('sessions', {
    list: {
      getSnapshot: () => ({
        byId: {
          s1: { id: 's1', cwd: '/Users/me/api-to-mcp', retainedBy: { mainView: 1 } },
        },
      }),
      subscribe: () => () => {},
    },
  });
  ctx.provide('sidebarRight', {
    openResource(address, options) { opened.push([address, options]); },
  });
  try {
    const plugin = ctx.plugin({ inject: ['remote', 'locale'], apply: scope => client.apply(scope) });
    await plugin;
    const onClick = listeners.get('click');
    assert.equal(typeof onClick, 'function', 'client must register a click listener for persisted file:// links');
    const makeAnchor = (href, inChat = true) => ({
      tagName: 'A',
      getAttribute: name => name === 'href' ? href : null,
      closest: selector => {
        if (selector === 'a[href]') return anchor;
        if (selector === '[data-chat-flow]') return inChat ? {} : null;
        return null;
      },
    });
    let anchor = makeAnchor('file:///Users/me/.gemini/AGENTS.md#L139');
    let prevented = false;
    onClick({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, target: anchor, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(opened.length, 1);
    assert.equal(opened[0][0], 'dsh-resource://file/session/s1//Users/me/.gemini/AGENTS.md');
    assert.equal(opened[0][1]?.params?.line, 139);

    // Workspace-internal path resolves relative to the active session's cwd.
    anchor = makeAnchor('file:///Users/me/api-to-mcp/src/index.ts');
    prevented = false;
    onClick({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, target: anchor, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(opened[1][0], 'dsh-resource://file/session/s1/src/index.ts');
    assert.equal(opened[1][1], undefined);

    // Links outside chat flow, non-file URLs, or modified clicks are left alone.
    for (const [href, inChat, extra] of [
      ['file:///Users/me/.gemini/AGENTS.md', false, {}],
      ['https://example.com/AGENTS.md', true, {}],
      ['file://server/share/AGENTS.md', true, {}],
      ['file:///Users/me/.gemini/AGENTS.md', true, { metaKey: true }],
    ]) {
      anchor = makeAnchor(href, inChat);
      prevented = false;
      onClick({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, ...extra, target: anchor, preventDefault() { prevented = true; } });
      assert.equal(prevented, false);
    }
    assert.equal(opened.length, 2);

    await plugin.dispose();
    assert.equal(listeners.has('click'), false, 'click listener must be removed on dispose');
  } finally { await ctx.fiber.dispose(); }
});
