import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';

test('回退支持三模式选择、按需彩色差异与自动回填草稿，编辑支持可选同步恢复文件', async () => {
  const require = createRequire(resolve('node_modules/@deepseek-ai/dsh-client-ui-skill/package.json'));
  const bundle = await build({ stdin: { contents: await readFile('src/client.tsx', 'utf8') + `
import { createRoot } from 'react-dom/client';
const state = { harness: 'codex', editableTurns: [1], rewindableTurns: [1], recoveryRequired: false };
const read = async () => state;
const useSessions = pick => pick({ byId: { session: { running: false } } });
const node = { data: { seq: 1, content: [{ type: 'text', text: '把主题改成蓝白' }] }, location: { kind: 'turn', turn: { turn: 1 } } };
const Host = () => <div>把主题改成蓝白</div>;
const host = () => Host;
window.requests = [];
window.rewinds = [];
window.drafts = [];
window.diffCalls = 0;
const previewRewind = async (...args) => {
  window.rewinds.push(['preview', ...args]);
  return {
    token: 'preview-token',
    canRestoreFiles: true,
    paths: ['src/app.ts', 'src/theme.css'],
    stats: [
      { path: 'src/app.ts', added: 12, removed: 4, binary: false, status: 'M' },
      { path: 'src/theme.css', added: 28, removed: 0, binary: false, status: 'A' },
    ],
    conflicts: window.conflict ? ['src/app.ts'] : [],
    diff: '',
    truncated: false,
    turns: 1,
  };
};
const rewindDiff = async (...args) => {
  window.diffCalls++;
  window.rewinds.push(['diff', ...args]);
  return { diff: 'diff --git a/src/app.ts b/src/app.ts\\n@@ -1,2 +1,2 @@\\n-const theme = "dark";\\n+const theme = "light";', truncated: false };
};
const confirmRewind = async (...args) => { window.rewinds.push(['confirm', ...args]); return state; };
const restoreDraft = (id, text) => { window.drafts.push([id, text]); };
const edit = async (...args) => { window.requests.push(args); return state; };
const root = createRoot(document.querySelector('#root'));
window.renderEditor = locale => root.render(<><style>{styles}</style><EditableUserMessage
  sessionId="session" useSessions={useSessions} node={node} read={read} edit={edit}
  previewRewind={previewRewind} rewindDiff={rewindDiff} confirmRewind={confirmRewind} restoreDraft={restoreDraft} host={host}
  ht={(key, vars) => Object.entries(vars ?? {}).reduce((s, [k, v]) => s.replaceAll('{' + k + '}', String(v)), (locale === 'zh' ? zh : en)[key] ?? key)} /></>);
window.renderEditor('zh');`, resolveDir: resolve('src'), loader: 'tsx' }, bundle: true, write: false,
    platform: 'browser', format: 'iife', jsx: 'automatic',
    plugins: [{ name: 'stub-primitives', setup(b) {
      b.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives$/ }, () => ({ path: 'stub', namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const Button="button",Switch=()=>null,Tag="span",Tooltip=({children})=>children,IconInfoOutlineRegular=()=>null,MenuSurface="div",useDismissOnOutsidePointer=()=>{};', loader: 'js' }));
    } }],
    alias: { react: require.resolve('react'), 'react/jsx-runtime': require.resolve('react/jsx-runtime'), 'react-dom': require.resolve('react-dom'), 'react-dom/client': require.resolve('react-dom/client') } });
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 520 } });
    await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: `<style>:root{--dsw-alias-label-primary:#f8f8fa;--dsw-alias-label-secondary:#b4b4b8;--dsw-alias-label-tertiary:#8a8a92;--dsw-alias-border-l2:#404044;--dsw-alias-border-l3:#666;--dsw-specific-bubble:#29292c;--dsw-alias-interactive-bg-hover:rgba(255,255,255,.08);--dsw-alias-state-error-primary:#f06565}body{margin:40px;background:#1b1b1b;color:#f8f8fa;font:16px sans-serif}</style><div id="root"></div>` }));
    await page.goto('http://localhost/');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    // 消息外层操作栏只保留单个「编辑」按钮
    await expect(page.getByRole('button', { name: '编辑', exact: true })).toHaveCount(1);
    await mkdir('.cache', { recursive: true });
    await page.screenshot({ path: resolve('.cache/rewind-icon-web.png') });

    // 点击「编辑」进入卡片，再点右下角合并后的「与文件一起重置 / 回退」按钮，在卡片下方展开回退与文件差异面板
    await page.getByRole('button', { name: '编辑', exact: true }).click();
    await page.getByRole('button', { name: '与文件一起重置 / 回退', exact: true }).click();
    const region = page.getByRole('region', { name: '回退到此轮之前' });
    await expect(region).toBeVisible();
    await expect(region).toContainText('src/app.ts');
    await expect(region).toContainText('+12');
    await expect(region).toContainText('-4');
    assert.equal(await page.evaluate(() => window.diffCalls), 0);

    // 冲突时自动切到「仅恢复对话」，仍可执行
    await page.getByRole('button', { name: '取消', exact: true }).last().click();
    await page.evaluate(() => { window.conflict = true; });
    await page.getByRole('button', { name: '与文件一起重置 / 回退', exact: true }).click();
    await expect(region).toContainText('存在冲突');
    await expect(page.getByRole('radio', { name: /仅恢复对话/ })).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByRole('button', { name: '仅恢复对话', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: '取消', exact: true }).last().click();

    // 正常状态：按需展开彩色 diff + 桌面/手机截图
    await page.evaluate(() => { window.conflict = false; });
    await page.getByRole('button', { name: '与文件一起重置 / 回退', exact: true }).click();
    await page.screenshot({ path: resolve('.cache/rewind-preview-web.png') });
    await page.getByRole('button', { name: '查看文件差异', exact: true }).click();
    assert.equal(await page.evaluate(() => window.diffCalls), 1);
    await expect(page.locator('.hp-diff-add')).toContainText('+const theme = "light";');
    await page.screenshot({ path: resolve('.cache/rewind-diff-web.png') });
    await page.setViewportSize({ width: 390, height: 720 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.screenshot({ path: resolve('.cache/rewind-preview-mobile-web.png') });

    // 确认恢复文件与对话后，自动回填原消息到底部输入框并关闭编辑卡片
    await page.setViewportSize({ width: 1000, height: 520 });
    await page.getByRole('button', { name: '恢复文件与对话', exact: true }).click();
    await expect(region).toHaveCount(0);
    assert.deepEqual((await page.evaluate(() => window.rewinds)).at(-1), ['confirm', 'session', 'preview-token', 'both']);
    assert.deepEqual(await page.evaluate(() => window.drafts), [['session', '把主题改成蓝白']]);

    // 编辑消息：检查极简 4 按钮卡片、悬浮提示气泡与点亮「与文件一起重置 / 回退」联动态
    for (const [locale, labels] of [['zh', ['编辑', '取消', '发送', '与文件一起重置 / 回退', '添加图片']], ['en', ['Edit', 'Cancel', 'Send', 'Reset with files / Rewind', 'Add image']]]) {
      await page.evaluate(locale => window.renderEditor(locale), locale);
      await page.getByRole('button', { name: labels[0], exact: true }).click();
      const box = page.getByRole('textbox', { name: labels[0], exact: true });
      await expect(box).toHaveValue('把主题改成蓝白');
      await expect(page.getByRole('button', { name: labels[4], exact: true })).toBeVisible();
      const restoreBtn = page.getByRole('button', { name: labels[3], exact: true });
      await expect(restoreBtn).toHaveAttribute('aria-pressed', 'false');
      if (locale === 'zh') {
        await page.getByRole('button', { name: labels[1], exact: true }).first().hover();
        await page.waitForTimeout(140);
        await expect(page.getByRole('tooltip').filter({ hasText: 'Esc' })).toBeVisible();
        await page.screenshot({ path: resolve('.cache/edit-tip-cancel-web.png') });
        await restoreBtn.click();
        await expect(restoreBtn).toHaveAttribute('aria-pressed', 'true');
        await page.waitForTimeout(160);
        await page.screenshot({ path: resolve('.cache/edit-message-restore-on-web.png') });
      }
      await page.getByRole('button', { name: labels[1], exact: true }).first().click();
      await expect(box).toHaveCount(0);
      assert.deepEqual(await page.evaluate(() => window.requests), []);
    }

    // 点亮「与文件一起重置 / 回退」后直接点上方发送按钮（↑），携带 restoreFiles: true 重发
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.getByRole('textbox', { name: 'Edit', exact: true }).fill('改成蓝白主题');
    await page.getByRole('button', { name: 'Reset with files / Rewind', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Rewind to before this turn' })).toBeVisible();
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.locator('.hp-edit')).toHaveCount(0);
    const [request] = await page.evaluate(() => window.requests);
    assert.deepEqual(request.slice(0, 3), ['session', 1, '改成蓝白主题']);
    assert.match(request[3], /^[0-9a-f-]{36}$/);
    assert.deepEqual(request[4], { restoreFiles: true });
  } finally { await browser.close(); }
});
