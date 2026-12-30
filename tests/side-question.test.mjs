import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';

test('⌘L 复用当前选区的引用，侧边提问只向独立只读会话插入选段，选型和重试不重复创建', async () => {
  const require = createRequire(resolve('node_modules/@deepseek-ai/dsh-client-ui-skill/package.json'));
  const result = await build({ stdin: { contents: await readFile('src/client.tsx', 'utf8') +
    '\nexport { styles, zh, en, registerSideQuestions }; export { createRoot } from "react-dom/client"; export { createElement } from "react";',
    resolveDir: resolve('src'), loader: 'tsx' }, bundle: true, write: false, platform: 'browser', format: 'iife', globalName: 'HP',
    jsx: 'automatic', nodePaths: ['react','react-dom'].map(name => dirname(dirname(require.resolve(name + '/package.json')))),
    external: ['@deepseek-ai/dsh-client-ui-primitives'] });
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 720, height: 220 } });
    await page.setContent(`<style>
      body{margin:26px;font:16px system-ui;background:#111;color:#eee;--dsw-alias-label-primary:#eee;--dsw-alias-label-secondary:#aaa;--dsw-alias-bg-base:#191919;--dsw-alias-border-l3:#494949;--dsw-alias-button-floating-hover:#404040;--dsw-font-xs-13:13px system-ui}
      mark{color:inherit;background:#21365b} [data-selection-action-bar]{margin:8px auto;display:flex;align-items:center;width:fit-content;border-radius:99px;overflow:hidden;background:#232325;box-shadow:0 0 0 1px #444}
      #quote{border:0;padding:5px 10px;background:none;color:inherit;font:var(--dsw-font-xs-13)}
    </style><p>本轮仅查阅了 <mark>源码并生成计划文档</mark>，尚未改动代码。</p>
    <div data-selection-action-bar><button id="quote">引用文本</button><span id="action"></span></div><div id="overlay"></div><div id="tab"></div><div id="draft" contenteditable="true">主会话草稿</div>`);
    await page.addScriptTag({ content: 'window.require = () => ({});' + result.outputFiles[0].text });
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'platform', { value:'MacIntel' });
      const { createRoot, createElement: h, registerSideQuestions, styles, zh } = HP;
      document.head.append(Object.assign(document.createElement('style'), { textContent: styles }));
      const s = window.demo = { calls: [], quotes: [], opened: [], harness: 'codex', availableHarnesses: ['codex','claude-code','pi'],
        text: '源码并生成计划文档', cleared: 0, dismissed: 0, retained: 0 };
      s.nativeQuotes = [];
      document.querySelector('#quote').onclick = () => s.nativeQuotes.push(s.text);
      const entries = {}, t = k => zh[k];
      const render = (name, props = {}) => {
        const [def, Component] = entries[name];
        return h(Component, { t, ...def.inject?.('main'), ...props });
      };
      const ok = value => ({ ok: true, value });
      const ctx = {
        locale: { bind: () => t }, effect: fn => fn(), slots: { inject: (_, fn) => fn(), register(def, Component) { entries[def.name] = [def, Component]; } },
        remote: { harness: { state: async () => ok(s), harnesses: async () => ok({child1:{sideParent:'main'}}), fork: async req => { s.calls.push(req); return ok({sessionId:'child' + s.calls.length}); } } },
        sessions: { list: { getSnapshot: () => ({byId:{child1:{},child2:{}}}) },
          retain(id) { s.retained++; return { binding:{ctx:id}, release(){ s.retained--; } }; } },
        uiConversation: { binding: () => ({setInheritedHistoryFolded(value) { s.folded = value; }}) },
        conversation: { input:{for: id => ({ insertQuote(text) { if (s.fail) return false; s.quotes.push([id,text]); return true; } })} },
        sidebarRightTabs: { register() {} }, sidebarRight: { openResourceIn(...args) { s.opened.push(args); } }
      };
      registerSideQuestions(ctx);
      createRoot(document.querySelector('#overlay')).render(render('shell.overlay'));
      const actions = createRoot(document.querySelector('#action'));
      s.unmount = () => actions.unmount();
      actions.render(render('conversation.chat.selection-actions', {
        sessionId:'main', useSessions: pick => pick({byId:{main:{}}}), readText: () => s.text,
        clearSelection(){ s.cleared++; }, dismiss(){ s.dismissed++; }
      }));
      const tab = createRoot(document.querySelector('#tab'));
      s.showTab = (sessionId = 'main') => tab.render(render('sidebar.right.pane.tab', {
        sessionId, useTabInfo: () => ({tab:{contentId:s.opened[0][1]}}), SessionProvider: ({session}) => h('span',null,session.binding.ctx),
        renderSlot: () => null
      }));
      s.closeTab = () => tab.unmount();
    });
    const action = page.getByRole('button', { name:'侧边提问' });
    await expect(action).toBeVisible();
    await page.locator('#draft').focus();
    await page.keyboard.press('Meta+Shift+l');
    await page.keyboard.press('Meta+Control+l');
    await page.keyboard.press('Meta+l');
    assert.deepEqual(await page.evaluate(() => [demo.nativeQuotes, demo.calls]), [['源码并生成计划文档'], []]);
    await expect(page.locator('#quote')).toHaveAttribute('aria-keyshortcuts', 'Meta+L');
    assert.equal(await page.locator('#quote').evaluate(button => getComputedStyle(button, '::after').content), '"⌘L"');
    await page.screenshot({ path: '.cache/side-question-dark.png' });
    await action.click();
    await page.waitForFunction(() => demo.opened.length === 1);
    assert.deepEqual(await page.evaluate(() => demo.calls), [{ sessionId:'main', harness:'codex', sideChat:true }]);
    assert.deepEqual(await page.evaluate(() => demo.quotes), [['child1','源码并生成计划文档']]);
    assert.deepEqual(await page.evaluate(() => [demo.cleared,demo.dismissed,demo.opened[0][0],demo.retained]), [1,1,'main',0]);
    await page.evaluate(() => demo.showTab('unrelated'));
    await expect(page.locator('#tab [role=alert]')).toBeVisible({timeout:1500});
    assert.equal(await page.evaluate(() => demo.retained), 0);
    await page.evaluate(() => demo.showTab());
    await expect(page.locator('#tab')).toHaveText('child1');
    await page.evaluate(() => { demo.closeTab(); demo.text = null; });
    assert.equal(await page.evaluate(() => demo.folded), false);
    await page.keyboard.press('Meta+l');
    assert.equal(await page.evaluate(() => demo.nativeQuotes.length), 1);
    await action.click();
    assert.equal(await page.evaluate(() => demo.calls.length), 1);
    await page.setViewportSize({width:320,height:360});
    await page.evaluate(() => { demo.harness='pi'; demo.text='片段二'; demo.fail=true; });
    await page.locator('#draft').focus();
    await page.keyboard.press('Meta+e');
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByRole('dialog')).not.toContainText('Pi');
    await expect(page.locator('#draft')).toHaveText('主会话草稿');
    await page.screenshot({ path: '.cache/side-picker.png' });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole('button',{name:'Claude Code'}).click();
    await expect(page.getByRole('alert')).toBeVisible();
    await page.getByRole('button',{name:'重试'}).click();
    await expect(page.getByRole('alert')).toBeVisible();
    await page.evaluate(() => { demo.fail=false; });
    await page.getByRole('button',{name:'重试'}).click();
    await page.waitForFunction(() => demo.opened.length === 2);
    assert.deepEqual(await page.evaluate(() => [demo.calls.length,demo.calls[1],demo.quotes[1],demo.retained]),
      [2,{sessionId:'main',harness:'claude-code',sideChat:true},['child2','片段二'],0]);
    await page.evaluate(() => { demo.availableHarnesses = []; });
    await page.keyboard.press('Control+e');
    await expect(page.getByRole('alert')).toContainText('Codex');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    assert.equal(await page.evaluate(() => demo.calls.length), 2);
    await page.evaluate(() => demo.unmount());
    await page.keyboard.press('Meta+l');
    assert.equal(await page.evaluate(() => demo.nativeQuotes.length), 1);
    await expect(page.locator('#quote')).not.toHaveAttribute('aria-keyshortcuts', 'Meta+L');
  } finally { await browser.close(); }
});
