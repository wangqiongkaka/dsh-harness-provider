import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { Context, Service } from '@deepseek-ai/cordis';

test('the Add menu survives Remote replacement without calling the disposed client scope', async () => {
  const require = createRequire(resolve('node_modules/@deepseek-ai/dsh-client-ui-skill/package.json'));
  let client;
  runInNewContext(await readFile('dist/client.js', 'utf8'), {
    window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(require); } } },
    document: { createElement: () => ({ setAttribute() {}, remove() {} }), head: { append() {} }, addEventListener() {}, removeEventListener() {} },
  });
  const ctx = new Context();
  class Commands extends Service {
    constructor(ctx) { super(ctx, 'commandUi'); this.matchSpace = () => 'existing-override'; }
    register() { return () => {}; }
    async candidates() { return [{ name: 'file' }, { name: 'compact' }]; }
    dispatch() { return 'handled'; }
    matchSpace() { return 'handled'; }
    async matchEnter() { return 'handled'; }
  }
  class Conversation extends Service {
    constructor(ctx) { super(ctx, 'conversation'); }
    async sendSession() { return { kind: 'success' }; }
  }
  class Remote extends Service {
    constructor(ctx) {
      super(ctx, 'remote');
      ctx.provide('remote.harness', { state: async () => ({ ok: true, value: { harness: 'codex' } }) });
      ctx.provide('remote.commands', {});
    }
    async $mount() { return () => {}; }
  }
  ctx.provide('locale', { register: () => () => {}, bind: () => key => key });
  try {
    await ctx.plugin(Commands);
    await ctx.plugin(Conversation);
    const originalSpace = Object.getOwnPropertyDescriptor(ctx.commandUi, 'matchSpace');
    let connection = ctx.plugin(Remote);
    await connection;
    const plugin = ctx.plugin({ inject: ['remote', 'locale'], apply: scope => client.apply(scope) });
    await plugin;
    const menu = async () => Array.from(await ctx.commandUi.candidates({ sessionId: 's1' }, { query: '' }), row => row.name);
    assert.deepEqual(await menu(), ['file', 'compact']);
    for (let reconnect = 0; reconnect < 3; reconnect++) {
      await connection.dispose();
      connection = ctx.plugin(Remote);
      await connection;
      await plugin.await();
      assert.deepEqual(await menu(), ['file', 'compact']);
    }
    await plugin.dispose();
    assert.deepEqual(await menu(), ['file', 'compact']);
    assert.deepEqual(Object.getOwnPropertyDescriptor(ctx.commandUi, 'matchSpace'), originalSpace);
    for (const key of ['candidates', 'dispatch', 'matchEnter']) assert.equal(Object.hasOwn(ctx.commandUi, key), false);
  } finally { await ctx.fiber.dispose(); }
});

test('the Agent board retries only transient completion reads', async () => {
  const require = createRequire(resolve('node_modules/@deepseek-ai/dsh-client-ui-skill/package.json'));
  let client, loadCompletions;
  const delays = [];
  runInNewContext(await readFile('dist/client.js', 'utf8'), {
    window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(require); } } },
    setTimeout: (resume, delay) => { delays.push(delay); resume(); },
  });
  const transient = { ok: false, error: { message: 'Typert gateway: strict definition was withdrawn' } };
  const denied = { ok: false, error: { message: 'Access denied' } };
  const completed = { ok: true, value: { finished: 42 } };
  const responses = [transient, completed, denied, ...Array(6).fill(transient)];
  const requests = [];
  await client.apply({
    remote: { $mount: async () => () => {} }, locale: { register: () => () => {} }, effect() {},
    inject(keys, apply) {
      if (keys.join() !== 'slots,remote.harness') return;
      apply({
        effect: (run, name) => { if (name === 'harness: agent board') run(); },
        slots: { inject: (_name, register) => register(), register: definition => { ({ loadCompletions } = definition.inject()); } },
        remote: { harness: { completions: async request => { requests.push(request.sessionIds); return responses.shift(); } } },
      });
    },
  });
  assert.deepEqual(await loadCompletions(['finished']), completed.value);
  assert.deepEqual(requests, [['finished'], ['finished']]);
  await assert.rejects(loadCompletions(['denied']), /Access denied/);
  assert.deepEqual(requests.at(-1), ['denied']);
  assert.deepEqual(delays, [250]);
  await assert.rejects(loadCompletions(['still-reloading']), /withdrawn/);
  assert.equal(responses.length, 0);
  assert.equal(delays.length, 6);
});

test('the client styles survive another module claiming and removing unowned styles', async () => {
  const require = createRequire(resolve('node_modules/@deepseek-ai/dsh-client-ui-skill/package.json'));
  let client;
  const styles = [];
  const document = {
    createElement: () => ({ attributes: {}, setAttribute(name, value) { this.attributes[name] = value; },
      getAttribute(name) { return this.attributes[name] ?? null; }, remove() { styles.splice(styles.indexOf(this), 1); } }),
    head: { append(style) { styles.push(style); } },
  };
  runInNewContext(await readFile('dist/client.js', 'utf8'), {
    window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(require); } } }, document,
  });
  await client.apply({
    remote: { $mount: async () => () => {} }, locale: { register: () => () => {} },
    effect: execute => execute(), inject() {},
  });
  assert.equal(styles.length, 2);
  assert.ok(styles.every(style => style.getAttribute('data-plugin') === 'dsh-harness-provider'));
  // DSH's client module loader claims every unowned style for the next module it materializes.
  for (const style of styles) if (!style.getAttribute('data-plugin')) style.setAttribute('data-plugin', 'another-module');
  for (const style of [...styles]) if (style.getAttribute('data-plugin') === 'another-module') style.remove();
  assert.equal(styles.length, 2, 'the Harness stylesheet stays installed after the other module unloads');
});
