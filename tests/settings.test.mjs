import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Config, defaultSettings, settingsOf } from '../dist/settings.js';
import { Config as PluginConfig } from '../dist/dsh.js';
import { antigravityProfile, claudeProfile, codexProfile } from '../dist/acp-profiles.js';
import { DelegationBridge } from '../dist/delegation.js';

// The built-in progress contract, as the profiles injected it before it became a setting.
const feedbackInstructions = defaultSettings().progressFeedbackText;
test('the plugin Config keeps the former built-in defaults, rejects out-of-range values, and is what the Loader validates with', () => {
  assert.deepEqual(settingsOf(PluginConfig({}))(), defaultSettings(), "the entry exports the plugin Config");
  assert.match(feedbackInstructions, /^\[DSH 进展反馈\][\s\S]*每个执行步骤开始前[\s\S]*\[\/DSH 进展反馈\]$/);
  assert.deepEqual(defaultSettings(), {
    codexCommand: 'codex', codexConfigDir: undefined, claudeCommand: undefined, claudeConfigDir: undefined, customHarnesses: [],
    builtinHarnesses: { dsh: {}, codex: {}, 'claude-code': {}, antigravity: {}, pi: {}, opencode: {} }, customHarnessOverrides: {}, dispatchModels: {}, defaultHarness: 'last', idleCloseSeconds: 60,
    delegateHarnesses: ['codex'], delegateReportBack: false, delegateWorktree: false, discussHarnesses: ['codex', 'claude-code'],
    progressFeedback: true, progressFeedbackText: feedbackInstructions,
    requestTimeoutSeconds: 60, sessionLoadTimeoutSeconds: 120, discussionTimeoutMinutes: 30,
    toolOutputChars: 64_000, peerReviewChars: 12_000, discussionResultChars: 16_000, branchContextChars: 60_000,
    catalogCacheSeconds: 60, quotaCacheSeconds: 60, antigravityQuotaSeconds: 30, pluginCacheSeconds: 30, recoveryCheckSeconds: 30, acpStderr: false,
  });
  // The existing profile entry options still parse; `root` stays an ordinary, non-live field.
  const parsed = Config['~standard'].validate({ root: '/state', codexCommand: '/bin/codex', claudeConfigDir: '/custom/claude-config' }).value;
  assert.equal(parsed.root, '/state');assert.equal(settingsOf(parsed)().codexCommand, '/bin/codex');assert.equal(settingsOf(parsed)().claudeConfigDir, '/custom/claude-config');assert.equal('root' in settingsOf(parsed)(), false);
  for (const invalid of [{ idleCloseSeconds: 1 }, { discussionResultChars: 64_001 }, { branchContextChars: 120_001 }, { quotaCacheSeconds: 5 }, { delegateHarnesses: ['bad id!'] }, { delegateHarnesses: ['last'] }, { delegateHarnesses: ['harness'] }, { discussHarnesses: ['dsh'] }]) {
    assert.ok(Config['~standard'].validate(invalid).issues?.length, JSON.stringify(invalid));
  }
});

test('both profiles retain the interaction contract while reading live settings', () => {
  let current = { ...defaultSettings(), codexCommand: '/opt/codex', claudeCommand: process.execPath, requestTimeoutSeconds: 7, sessionLoadTimeoutSeconds: 9, toolOutputChars: 1234, acpStderr: true };
  const settings = () => current;
  const codex = codexProfile({ environment: {}, settings }), claude = claudeProfile({ environment: {}, settings });
  const developer = () => JSON.parse(codex.spawn({}, '\n\n[HOST]').env.CODEX_CONFIG).developer_instructions;
  const questionContract = /用户决定[\s\S]*request_user_input[\s\S]*AskUserQuestion[\s\S]*不要仅在正文/;
  assert.match(developer(), questionContract);
  assert.match(claude.sessionMeta('create').systemPrompt.append, questionContract);
  assert.equal(codex.spawn({}).env.CODEX_PATH, '/opt/codex');
  assert.equal(claude.spawn({ PATH: '' }).env.CLAUDE_CODE_EXECUTABLE, process.execPath);
  assert.ok(developer().endsWith(`${feedbackInstructions}\n\n[HOST]`));
  assert.deepEqual(codex.limits(), { requestTimeoutMs: 7000, loadTimeoutMs: 9000, toolOutputChars: 1234, stderr: true });
  assert.deepEqual(claude.limits(), codex.limits());
  // An edit reaches the next spawn and session without rebuilding the profile.
  current = { ...current, codexCommand: 'codex-next', progressFeedbackText: '[CUSTOM]' };
  assert.equal(codex.spawn({}).env.CODEX_PATH, 'codex-next');
  assert.ok(developer().endsWith('[CUSTOM]\n\n[HOST]'));
  assert.ok(claude.sessionMeta('create', '\n\n[HOST]').systemPrompt.append.endsWith('[CUSTOM]\n\n[HOST]'));
  // Turning off progress feedback leaves user interaction available.
  current = { ...current, progressFeedback: false };
  assert.match(developer(), questionContract);
  assert.match(claude.sessionMeta('resume').systemPrompt.append, questionContract);
  // An explicit command still pins the executable over the setting.
  assert.equal(codexProfile({ command: 'pinned', environment: {}, settings }).spawn({}).env.CODEX_PATH, 'pinned');

  // Antigravity defaults to native `agy acp` with live feedback/interaction instructions via sessionMeta.
  current = { ...current, progressFeedback: true, progressFeedbackText: '[AGY-FEEDBACK]' };
  const agy = antigravityProfile(settings, {});
  const normal = agy.spawn({ AGY_BIN: '/opt/agy' });
  assert.equal(normal.command, '/opt/agy');
  assert.deepEqual(normal.args, ['acp', '--stdio']);
  const full = agy.spawn({ AGY_BIN: '/opt/agy', DSH_PERMISSION_MODE: 'bypassPermissions' });
  assert.equal(full.command, '/opt/agy');
  assert.deepEqual(full.args, ['acp', '--stdio', '--dangerously-skip-permissions']);
  const discuss = agy.spawn({ AGY_BIN: '/opt/agy', DSH_DISCUSSION_READ_ONLY: '1' });
  assert.equal(discuss.command, '/opt/agy');
  assert.deepEqual(discuss.args, ['acp', '--stdio', '--sandbox']);
  const custom = agy.spawn({ ANTIGRAVITY_ACP_PATH: '/custom/agy-acp' });
  assert.equal(custom.command, '/custom/agy-acp');
  assert.deepEqual(custom.args, []);
  const agyAppend = agy.sessionMeta('create', '\n\n[HOST]').antigravity.systemPrompt.append;
  assert.match(agyAppend, questionContract);
  assert.ok(agyAppend.endsWith('[AGY-FEEDBACK]\n\n[HOST]'));
  current = { ...current, progressFeedback: false };
  assert.match(agy.sessionMeta('resume').antigravity.systemPrompt.append, questionContract);
  assert.doesNotMatch(agy.sessionMeta('resume').antigravity.systemPrompt.append, /\[AGY-FEEDBACK\]/);
});

test('the delegation CLI waits for a discussion as long as the setting said when its session process started', async () => {
  let minutes = 30;
  const bridge = new DelegationBridge(async () => ({}), () => minutes * 60_000);
  try {
    assert.equal((await bridge.environment('source')).DSH_DELEGATE_DISCUSS_TIMEOUT_MS, '1800000');
    minutes = 2;
    assert.equal((await bridge.environment('source')).DSH_DELEGATE_DISCUSS_TIMEOUT_MS, '120000');
  } finally { await bridge.close(); }
});

test('the schema DSH Settings sends to the page still accepts the values after a JSON round trip', async () => {
  const { default: Schema } = await import('@deepseek-ai/schemastery');
  // The Host serializes the form schema with toJSON; the page rebuilds it and validates the section before showing it.
  const rebuilt = new Schema(JSON.parse(JSON.stringify(Config.toJSON())));
  assert.doesNotThrow(() => rebuilt(defaultSettings()));
  const renamed = { dsh: { label: '原生' }, antigravity: { hidden: true } };
  // A volatile field parses to a live reference; its value is behind get().
  assert.deepEqual(rebuilt({ ...defaultSettings(), builtinHarnesses: renamed }).builtinHarnesses.get(), { ...renamed, codex: {}, 'claude-code': {}, pi: {}, opencode: {} });
  assert.throws(() => rebuilt({ ...defaultSettings(), builtinHarnesses: { codex: { hidden: 'yes' } } }));
  assert.throws(() => rebuilt({ ...defaultSettings(), discussionResultChars: 64_001 }), /64000/);
  assert.throws(() => rebuilt({ ...defaultSettings(), idleCloseSeconds: 1 }));
});
