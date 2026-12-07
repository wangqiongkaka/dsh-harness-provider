// Pi forwards ChatGPT quota headers during turns. A separate no-session probe reads the same account's quota
// without a model request, so opening history works before the next turn. Credentials stay inside Pi.
const STATUS_KEY = 'dsh-account';
const percent = value => {
  const text = String(value ?? '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) return undefined;
  const number = Number(text);
  return Number.isFinite(number) && number >= 0 && number <= 100 ? number : undefined;
};
const minutes = value => {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return undefined;
  const number = Number(text);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
};
const epochSeconds = value => {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return undefined;
  const number = Number(text);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
};

/** The subscription windows in one Codex response, or null when the response carried none (another provider, an error). */
export function accountOf(headers) {
  const read = name => headers?.get?.(name) ?? headers?.[name];
  const window = kind => {
    const usedPercent = percent(read(`x-codex-${kind}-used-percent`));
    const windowMinutes = minutes(read(`x-codex-${kind}-window-minutes`));
    // A window the plan does not have comes back as blank/zero fields; that is no window, not an empty one.
    if (usedPercent === undefined || windowMinutes === undefined) return undefined;
    const resetsAt = epochSeconds(read(`x-codex-${kind}-reset-at`));
    return { usedPercent, windowMinutes, ...(resetsAt !== undefined ? { resetsAt } : {}) };
  };
  const primary = window('primary');
  const secondary = window('secondary');
  if (!primary) return null;
  const plan = String(read('x-codex-plan-type') ?? '').trim();
  return { ...(plan ? { plan } : {}), primary, ...(secondary ? { secondary } : {}) };
}

/** Read a Codex OAuth account without sending a model prompt or following redirects with its credential. */
export async function readAccount(token, request = fetch, storedAccountId) {
  try {
    if (typeof token !== 'string' || token.split('.').length !== 3) return null;
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    const accountId = payload?.['https://api.openai.com/auth']?.chatgpt_account_id ?? storedAccountId;
    if (typeof accountId !== 'string' || !accountId.trim()) return null;
    const response = await request('https://chatgpt.com/backend-api/wham/usage', {
      headers: { authorization: `Bearer ${token}`, 'chatgpt-account-id': accountId },
      redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return null;
    const raw = await response.json();
    const headers = { 'x-codex-plan-type': raw?.plan_type };
    for (const kind of ['primary', 'secondary']) {
      const window = raw?.rate_limit?.[`${kind}_window`];
      headers[`x-codex-${kind}-used-percent`] = window?.used_percent;
      headers[`x-codex-${kind}-window-minutes`] = window?.limit_window_seconds / 60;
      headers[`x-codex-${kind}-reset-at`] = window?.reset_at;
    }
    return accountOf(headers);
  } catch { return null; }
}

export default function accountUsage(pi) {
  const probe = process.env.DSH_PI_ACCOUNT_PROBE === '1';
  delete process.env.DSH_PI_ACCOUNT_PROBE;
  if (probe) {
    pi.on('session_start', async (_event, ctx) => {
      try {
        const account = await readAccount(await ctx.modelRegistry.getApiKeyForProvider('openai-codex'));
        if (account) ctx.ui.setStatus(STATUS_KEY, JSON.stringify(account));
      } finally { ctx.shutdown(); }
    });
    return;
  }
  pi.on('after_provider_response', async (event, ctx) => {
    if (!ctx.hasUI) return;
    const account = accountOf(event?.headers);
    if (account) await ctx.ui.setStatus(STATUS_KEY, JSON.stringify(account));
  });
}
