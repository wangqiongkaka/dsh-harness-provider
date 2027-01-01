import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { chromium } from '@playwright/test';

async function loadClientModule() {
  const require = createRequire(resolve('node_modules/@deepseek-ai/dsh-client-ui-skill/package.json'));
  let client;
  runInNewContext(await readFile('dist/client.js', 'utf8'), {
    window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(require); } } },
    document: { createElement: () => ({ setAttribute() {}, remove() {} }), head: { append() {} }, body: {}, querySelectorAll: () => [] },
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    setInterval: () => 1,
    clearInterval() {},
  });
  return client;
}

async function applyWithMode({ mode, view, update }) {
  const client = await loadClientModule();
  const registered = [];
  let disposed = [];
  const slots = {
    inject: (_name, register) => register(),
    register(options, component) {
      const entry = { options, component };
      registered.push(entry);
      return () => { disposed.push(entry); };
    },
  };
  const hostForm = {
    getSnapshot: () => ({ status: 'ready', value: { shareMcpTools: true, excludedSharedMcpServers: [] }, base: undefined, user: {}, revision: 1, writable: true, mode }),
    subscribe: () => () => {},
    set: async () => true,
    unset: async () => true,
    mutate: async () => true,
  };
  const configForms = {
    get: () => hostForm,
    whileServed(namespaces, register) { return register(new Set(namespaces)); },
  };
  const harness = {
    async readSettings() { return { ok: true, value: view?.() ?? null }; },
    async updateSettings(request) { return { ok: true, value: update?.(request) ?? null }; },
  };
  const remote = { harness, async $mount() { return () => {}; }, $on: () => () => {} };
  const scope = { slots, configForms, remote, effect(fn) { fn(); }, on: () => () => {} };
  await client.apply({
    remote,
    locale: { register: () => () => {}, bind: () => key => key },
    effect(fn) { fn(); },
    on: () => () => {},
    inject(keys, apply) { if (keys.includes('configForms')) apply(scope); },
  });
  await new Promise(resolve => setImmediate(resolve));
  return {
    client,
    hostForm,
    registered,
    disposed,
    overlay: () => registered.find(entry => entry.options.name === 'shell.overlay' && entry.options.id === 'harness-mcp-sharing'),
  };
}

test('nextExcludedMcpServers toggles server membership without mutating the input list', async () => {
  const { nextExcludedMcpServers } = await loadClientModule();
  const initial = Object.freeze(['firecrawl']);
  assert.deepEqual(Array.from(nextExcludedMcpServers(initial, 'chrome-devtools', false)), ['firecrawl', 'chrome-devtools']);
  assert.deepEqual(Array.from(nextExcludedMcpServers(initial, 'firecrawl', false)), ['firecrawl']);
  assert.deepEqual(Array.from(nextExcludedMcpServers(initial, 'firecrawl', true)), []);
  assert.deepEqual(Array.from(nextExcludedMcpServers(undefined, 'chrome-devtools', false)), ['chrome-devtools']);
  assert.deepEqual(Array.from(nextExcludedMcpServers(undefined, 'chrome-devtools', true)), []);
});

test('host-mode settings registers the MCP sharing overlay on the shared host form', async () => {
  const page = await applyWithMode({ mode: 'host' });
  const overlay = page.overlay();
  assert.ok(overlay, 'harness-mcp-sharing shell.overlay should be registered');
  assert.equal(overlay.options.locale, 'harness');
  const injected = overlay.options.inject();
  assert.equal(injected.form, page.hostForm);
  assert.equal(injected.hooks.harnessSettings, page.hostForm);
});

test('memory-mode settings registers the MCP sharing overlay on the remote form and hides it when unavailable', async () => {
  const ready = await applyWithMode({
    mode: 'memory',
    view: () => ({ value: { shareMcpTools: true, excludedSharedMcpServers: ['chrome-devtools'] }, user: {}, revision: 2, writable: true }),
    update: () => null,
  });
  const overlay = ready.overlay();
  assert.ok(overlay, 'memory-mode ready should register harness-mcp-sharing overlay');
  const injected = overlay.options.inject();
  assert.notEqual(injected.form, ready.hostForm);
  assert.equal(injected.hooks.harnessSettings, injected.form);

  const unavailable = await applyWithMode({ mode: 'memory', view: () => null });
  assert.equal(unavailable.overlay(), undefined, 'unavailable namespace should not register overlay');
});

// ---- real browser interaction tests against dist/client.js ----

const PRIMITIVES_STUB = `
import { createElement } from 'react';
const stub = () => createElement('span');
export const Button = ({ variant, ...props }) => createElement('button', props);
export const IconInfoOutlineRegular = stub;
export const Switch = stub;
export const Tag = stub;
export const Tooltip = ({ children }) => children;
export const IconArchiveOutlineRegular = stub;
export const IconBranchOutlineRegular = stub;
export const IconCopyOutlineRegular = stub;
export const IconEditOutlineRegular = stub;
export const IconEllipsisOutlineRegular = stub;
export const IconPinFillRegular = stub;
export const IconPinOutlineRegular = stub;
export const StateDot = stub;
export const relativeTime = () => ({ unit: 'now', n: 0 });
export const writeClipboard = async () => true;
export const Menu = stub;
export const Modal = stub;
export const Toast = stub;
`;

let browser, runtimeScript, clientCode;
before(async () => {
  const require = createRequire(resolve('node_modules/@deepseek-ai/dsh-client-ui-skill/package.json'));
  const nodePaths = [dirname(dirname(require.resolve('react/package.json'))), dirname(dirname(require.resolve('react-dom/package.json')))];
  const stubPlugin = {
    name: 'primitives',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives$/ }, () => ({ path: 'primitives', namespace: 'stub' }));
      pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: PRIMITIVES_STUB, loader: 'js', resolveDir: resolve('src') }));
    },
  };
  const runtimeBundle = await build({
    stdin: {
      contents: `
        import * as React from 'react';
        import * as JsxRuntime from 'react/jsx-runtime';
        import * as ReactDom from 'react-dom';
        import { createRoot } from 'react-dom/client';
        import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives';
        const modules = {
          react: React,
          'react/jsx-runtime': JsxRuntime,
          'react-dom': ReactDom,
          '@deepseek-ai/dsh-client-ui-primitives': Primitives,
        };
        window.__ModuleLoader__ = {
          load({ factory }) {
            window.ClientPlugin = factory(name => {
              if (name in modules) return modules[name];
              throw new Error('Unexpected require: ' + name);
            });
          },
        };
        window.ReactRuntime = { React, createRoot };
      `,
      resolveDir: resolve('dist'),
      loader: 'js',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    nodePaths,
    plugins: [stubPlugin],
    logLevel: 'warning',
    define: { 'process.env.NODE_ENV': '"development"' },
  });
  runtimeScript = runtimeBundle.outputFiles[0].text;
  clientCode = await readFile('dist/client.js', 'utf8');
  browser = await chromium.launch({ headless: true });
});
after(() => browser?.close());

async function withBrowserPage(fn) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.setContent('<!doctype html><body><div id="overlay-root"></div></body>');
    await page.addScriptTag({ content: runtimeScript });
    await page.addScriptTag({ content: clientCode });
    await page.evaluate(() => {
      const { React, createRoot } = window.ReactRuntime;
      const { McpSharingOverlay, mcpSharingZh, mcpSharingEn, mcpSharingStyles } = window.ClientPlugin;
      const style = document.createElement('style');
      style.textContent = mcpSharingStyles
        + '.hp-switch{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;height:20px;padding:2px;border:0;border-radius:999px;background:#444;cursor:pointer}'
        + '.hp-switch[aria-checked=true]{background:#4d6bfe}'
        + '.hp-switch:disabled{opacity:.5;cursor:default}'
        + '.hp-switch-thumb{display:block;width:16px;height:16px;border-radius:50%;background:#fff;transition:transform 120ms ease}'
        + '.hp-switch[aria-checked=true] .hp-switch-thumb{transform:translateX(16px)}';
      document.head.append(style);

      let snapshot = {
        status: 'ready',
        value: { shareMcpTools: true, excludedSharedMcpServers: [] },
        base: undefined,
        user: {},
        revision: 1,
        writable: true,
      };
      const listeners = new Set();
      const writes = [];
      let nextSetBehavior = null;
      const notify = () => { for (const listener of listeners) listener(); };

      const form = {
        getSnapshot: () => snapshot,
        subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
        async set(field, value) {
          writes.push({ field, value });
          if (nextSetBehavior) {
            const run = nextSetBehavior;
            nextSetBehavior = null;
            return await run({ field, value });
          }
          snapshot = { ...snapshot, revision: snapshot.revision + 1, value: { ...snapshot.value, [field]: value } };
          notify();
          return true;
        },
        unset: async () => true,
        mutate: async () => true,
      };

      let locale = 'zh';
      function HarnessOverlayHost() {
        const current = React.useSyncExternalStore(form.subscribe, form.getSnapshot);
        const dict = locale === 'zh' ? mcpSharingZh : mcpSharingEn;
        return React.createElement(McpSharingOverlay, {
          useHarnessSettings: select => select(current),
          form,
          t: key => dict[key] ?? key,
        });
      }

      const root = createRoot(document.getElementById('overlay-root'));
      const renderOverlay = () => { root.render(React.createElement(HarnessOverlayHost)); };
      renderOverlay();

      window.TestHarness = {
        writes,
        setSnapshot(patch) {
          snapshot = { ...snapshot, ...patch };
          notify();
        },
        setLocale(next) {
          locale = next;
          renderOverlay();
        },
        setNextWrite(fn) {
          nextSetBehavior = fn;
        },
        mountServerPage(name) {
          document.querySelector('[data-custom-servers]')?.remove();
          const section = document.createElement('section');
          section.setAttribute('data-custom-servers', '');
          section.innerHTML = `<div class="CustomServers_detail__x1" data-custom-server-page="${name}">`
            + `<h3 class="CustomServers_detailTitle__x1">${name ? `编辑 ${name}` : '添加服务器'}</h3>`
            + '<div class="CustomServers_form__x1"><label><span>名称</span><input value="' + name + '" disabled /></label></div>'
            + '<div class="CustomServers_footer__x1"><button type="button">删除</button><div class="CustomServers_footerEnd__x1"><button type="button">测试连接</button><button type="button">保存</button></div></div>'
            + '</div>';
          document.body.append(section);
        },
        unmountServerPage() {
          document.querySelector('[data-custom-servers]')?.remove();
        },
        unmountOverlay() {
          root.unmount();
        },
      };
    });
    await fn(page);
  } finally {
    await context.close();
  }
}

test('mounts sharing switch above footer on custom MCP edit page and ignores add-server dialog', () => withBrowserPage(async page => {
  // Add-server dialog has empty data-custom-server-page: switch must not render.
  await page.evaluate(() => window.TestHarness.mountServerPage(''));
  await page.waitForTimeout(40);
  assert.equal(await page.locator('[data-hp-mcp-sharing]').count(), 0);

  // Invalid server name must also be ignored.
  await page.evaluate(() => window.TestHarness.mountServerPage('bad server!'));
  await page.waitForTimeout(40);
  assert.equal(await page.locator('[data-hp-mcp-sharing]').count(), 0);

  // Existing server editor mounts the switch right before the footer.
  await page.evaluate(() => window.TestHarness.mountServerPage('chrome-devtools'));
  const sw = page.getByRole('switch', { name: '允许共享' });
  await sw.waitFor({ state: 'visible' });
  assert.equal(await sw.getAttribute('aria-checked'), 'true');
  assert.equal(await page.locator('.hp-mcp-share-hint').textContent(), '其他端优先使用原生 MCP，缺少时可借用 DSH 服务。');

  const placedBeforeFooter = await page.evaluate(() => {
    const host = document.querySelector('[data-hp-mcp-sharing]');
    return host?.nextElementSibling?.className.includes('footer') === true;
  });
  assert.equal(placedBeforeFooter, true, 'sharing row should sit directly before the footer');
}));

test('toggling switch shows pending state, persists excludedSharedMcpServers, handles failure and recovers', () => withBrowserPage(async page => {
  await page.evaluate(() => window.TestHarness.mountServerPage('chrome-devtools'));
  const sw = page.getByRole('switch', { name: '允许共享' });
  await sw.waitFor({ state: 'visible' });

  // Hold the write pending to verify busy feedback and disabled state.
  await page.evaluate(() => {
    window.TestHarness.setNextWrite(({ field, value }) => new Promise(resolve => {
      window.__finishWrite = () => {
        window.TestHarness.setSnapshot({
          revision: 2,
          value: { shareMcpTools: true, [field]: value },
        });
        resolve(true);
      };
    }));
  });

  await sw.click();
  assert.equal(await sw.isDisabled(), true);
  assert.equal(await page.locator('.hp-mcp-share-hint').textContent(), '正在保存共享设置…');

  await page.evaluate(() => window.__finishWrite());
  await page.waitForFunction(() => {
    const el = document.querySelector('[role="switch"]');
    return el?.getAttribute('aria-checked') === 'false' && el instanceof HTMLButtonElement && !el.disabled;
  });
  assert.equal(await sw.isDisabled(), false);
  assert.equal(await page.locator('.hp-mcp-share-hint').textContent(), '其他端无法通过桥接使用此服务，原生配置不受影响。');
  assert.deepEqual(await page.evaluate(() => window.TestHarness.writes), [
    { field: 'excludedSharedMcpServers', value: ['chrome-devtools'] },
  ]);

  // Refused write displays inline alert without losing interactivity.
  await page.evaluate(() => {
    window.TestHarness.setNextWrite(async () => false);
  });
  await page.locator('.hp-mcp-share-title').click();
  const alert = page.locator('.hp-mcp-share-error[role="alert"]');
  await alert.waitFor({ state: 'visible' });
  assert.equal(await alert.textContent(), '保存共享设置失败，请重试。');
  assert.equal(await sw.getAttribute('aria-checked'), 'false');

  // Retrying succeeds and clears the error.
  await sw.click();
  await page.waitForFunction(() => document.querySelector('[role="switch"]')?.getAttribute('aria-checked') === 'true');
  assert.equal(await alert.count(), 0);
  assert.deepEqual(await page.evaluate(() => window.TestHarness.writes.at(-1)), {
    field: 'excludedSharedMcpServers',
    value: [],
  });
}));

test('reflects global sharing off, read-only state, server switching, live external updates and English locale', () => withBrowserPage(async page => {
  await page.evaluate(() => {
    window.TestHarness.setSnapshot({
      value: { shareMcpTools: false, excludedSharedMcpServers: ['firecrawl'] },
    });
    window.TestHarness.mountServerPage('chrome-devtools');
  });
  const sw = page.getByRole('switch', { name: '允许共享' });
  await sw.waitFor({ state: 'visible' });
  assert.equal(await sw.getAttribute('aria-checked'), 'true');
  assert.equal(await page.locator('.hp-mcp-share-hint').textContent(), '全局共享已关闭，开启「共享 DSH MCP 工具」后生效。');

  // Switching to an excluded server updates checked state and target server.
  await page.evaluate(() => window.TestHarness.mountServerPage('firecrawl'));
  await page.waitForFunction(() => document.querySelector('.hp-mcp-share')?.getAttribute('data-server') === 'firecrawl');
  assert.equal(await sw.getAttribute('aria-checked'), 'false');

  // Live external change (e.g. from Settings or dsh-agent-packages) updates immediately.
  await page.evaluate(() => {
    window.TestHarness.setSnapshot({
      value: { shareMcpTools: true, excludedSharedMcpServers: [] },
      writable: false,
    });
  });
  await page.waitForFunction(() => document.querySelector('[role="switch"]')?.getAttribute('aria-checked') === 'true');
  assert.equal(await sw.isDisabled(), true);
  assert.equal(await page.locator('.hp-mcp-share-hint').textContent(), '其他端优先使用原生 MCP，缺少时可借用 DSH 服务。');

  // English copy works cleanly.
  await page.evaluate(() => window.TestHarness.setLocale('en'));
  await page.getByRole('switch', { name: 'Allow sharing' }).waitFor({ state: 'visible' });
  assert.equal(await page.locator('.hp-mcp-share-hint').textContent(), 'Other Harnesses prefer native MCP and can borrow this DSH server when unavailable.');

  // Leaving the editor unmounts the injected host cleanly.
  await page.evaluate(() => window.TestHarness.unmountServerPage());
  await page.waitForFunction(() => document.querySelector('[data-hp-mcp-sharing]') === null);
}));
