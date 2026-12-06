import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';
import { defaultSettings } from '../dist/settings.js';

async function bundle() {
  const require = createRequire(resolve('node_modules/@deepseek-ai/dsh-client-ui-skill/package.json'));
  const result = await build({ stdin: { contents: await readFile('src/client.tsx', 'utf8') + '\nexport { styles, zh, en }; export { createRoot } from "react-dom/client"; export { createElement, useSyncExternalStore } from "react";', resolveDir: resolve('src'), loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', globalName: 'HarnessProvider', jsx: 'automatic', logLevel: 'warning',
    nodePaths: ['react', 'react-dom'].map(name => dirname(dirname(require.resolve(name + '/package.json')))), external: ['@deepseek-ai/dsh-client-ui-primitives'] });
  return 'window.require = () => ({});\n' + result.outputFiles[0].text;
}
const css = ':root{--dsw-alias-label-primary:#eee;--dsw-alias-label-secondary:#bbb;--dsw-alias-label-tertiary:#999;--dsw-alias-label-caption:#aaa;--dsw-alias-border-l2:#444;--dsw-alias-bg-layer-3:#29292c;--dsw-specific-menu:#29292c;--dsw-alias-interactive-bg-hover:#333;--dsw-alias-state-success-primary:#22c55e;--dsw-alias-state-warn-primary:#eab308;--dsw-alias-state-error-primary:#ef4444}body{margin:24px;background:#1b1b1b;color:var(--dsw-alias-label-primary);font:14px sans-serif}';

test('额度通知立即更新数字，隐藏页面取消订阅，回到页面重连，卸载后停止订阅', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 300 } });
    await page.setContent(`<style>${css}</style><div id="root"></div>`); await page.addScriptTag({ content: await bundle() });
    await page.evaluate(() => {
      const { createRoot, createElement, HarnessSelect, styles, zh } = HarnessProvider;
      document.head.append(Object.assign(document.createElement('style'), { textContent: styles }));
      const a = window.quotaDemo = { used: 10, reads: 0, opens: 0, closes: 0, listener: null };
      const state = { harness: 'antigravity', locked: false, model: 'gemini', configs: {}, recoveryRequired: false };
      const api = { sessionId: 's1', useSessions: pick => pick({ byId: { s1: { running: true, retainedBy: { mainView: 1 } } } }),
        read: async () => state, select: async () => state, changed() {}, subscribe: () => () => {}, viewing: async () => null,
        modelProvider: () => null, secretStatus: async () => null,
        subscribeQuota: (_id, listener) => { a.opens++; a.listener = listener; return () => { a.closes++; a.listener = null; }; },
        quota: async () => { a.reads++; return { kind: 'windows', source: 'antigravity', plan: null, windows: [{ id: 'five_hour', label: 'five_hour', usedPercent: a.used, resetsAt: null }] }; },
        t: key => zh[key] ?? key };
      a.root = createRoot(document.getElementById('root')); a.root.render(createElement(HarnessSelect, api));
    });
    const chip = page.getByRole('button', { name: '额度', exact: true });
    await expect(chip).toContainText('90%');
    await page.waitForFunction(() => window.quotaDemo.opens === 1);
    await page.evaluate(() => { window.quotaDemo.used = 40; window.quotaDemo.listener(); });
    await expect(chip).toContainText('60%', { timeout: 2000 });
    await mkdir('.cache', { recursive: true }); await page.screenshot({ path: '.cache/quota-live-page.png' });
    await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
    assert.equal(await page.evaluate(() => window.quotaDemo.closes), 1);
    await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
    await page.waitForFunction(() => window.quotaDemo.opens === 2);
    await page.evaluate(() => window.quotaDemo.root.unmount());
    assert.equal(await page.evaluate(() => window.quotaDemo.closes), 2);
  } finally { await browser.close(); }
});

test('Agy 间隔设置：默认值、保存、拒绝零值，宽窄屏与中英文深浅主题', async () => {
  const script = await bundle(), browser = await chromium.launch({ headless: true });
  try {
    for (const [width, language, theme] of [[1000, 'zh', 'dark'], [390, 'zh', 'light'], [1000, 'en', 'light'], [390, 'en', 'dark']]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await page.setContent(`<style>${css}${theme === 'light' ? ':root{--dsw-alias-label-primary:#222;--dsw-alias-label-secondary:#555;--dsw-alias-label-tertiary:#666;--dsw-alias-label-caption:#666;--dsw-alias-border-l2:#ccc;--dsw-alias-bg-layer-3:#fff;--dsw-alias-interactive-bg-hover:#eee}body{background:#f8f8f8}' : ''}</style><div id="root"></div>`);
      await page.addScriptTag({ content: script });
      await page.evaluate(({ defaults, language }) => {
        const { createRoot, createElement, HarnessSettingsSection, useSyncExternalStore, styles } = HarnessProvider;
        const messages = HarnessProvider[language], listeners = new Set();
        document.head.append(Object.assign(document.createElement('style'), { textContent: styles }));
        const a = window.settingsDemo = { snapshot: { status: 'ready', value: defaults, user: {}, revision: 1, writable: true } };
        const form = { getSnapshot: () => a.snapshot, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
          set: async (field, value) => {
            if (field === 'antigravityQuotaSeconds' && (!Number.isInteger(value) || value < 1)) return false;
            a.snapshot = { ...a.snapshot, value: { ...a.snapshot.value, [field]: value }, user: { ...a.snapshot.user, [field]: value }, revision: a.snapshot.revision + 1 };
            for (const listener of listeners) listener(); return true;
          } };
        createRoot(document.getElementById('root')).render(createElement(HarnessSettingsSection, { form,
          useHarnessSettings: pick => pick(useSyncExternalStore(form.subscribe, form.getSnapshot)),
          t: (key, params = {}) => Object.entries(params).reduce((text, [name, value]) => text.replaceAll('{' + name + '}', value), messages[key] ?? key) }));
      }, { defaults: defaultSettings(), language });
      await page.getByRole('button', { name: language === 'zh' ? /超时、缓存与上限/ : /Timeouts, caches and limits/ }).click();
      const field = page.getByRole('textbox', { name: language === 'zh' ? 'Agy 额度刷新间隔（秒）' : 'Agy quota refresh interval (s)', exact: true });
      await expect(field).toHaveValue('30');
      await field.fill('0'); await field.press('Enter'); await expect(page.getByRole('alert')).toBeVisible();
      assert.equal(await page.evaluate(() => window.settingsDemo.snapshot.value.antigravityQuotaSeconds), 30);
      await field.fill('7'); await field.press('Enter'); await expect(field).toHaveValue('7');
      await page.waitForFunction(() => window.settingsDemo.snapshot.value.antigravityQuotaSeconds === 7);
      await expect(page.getByRole('alert')).toHaveCount(0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      const row = field.locator('xpath=ancestor::div[contains(@class,"hp-set-row")][1]');
      await row.scrollIntoViewIfNeeded();
      await mkdir('.cache', { recursive: true }); await page.screenshot({ path: `.cache/quota-settings-${language}-${theme}-${width}.png` });
      await row.screenshot({ path: `.cache/quota-settings-field-${language}-${theme}-${width}.png` });
      await page.close();
    }
  } finally { await browser.close(); }
});
