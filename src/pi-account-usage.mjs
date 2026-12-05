// A pi extension the plugin loads with `--extension` in every Pi session. Pi's openai-codex provider reads no
// subscription quota itself: the ChatGPT windows ride on the response headers of each model request, which Pi drops.
// `after_provider_response` still sees them, so the extension forwards them to the client through `ctx.ui.setStatus`,
// the one fire-and-forget record pi emits in rpc mode; pi-acp turns that record into `usage_update._meta.dshAccount`.
// Other providers send no such headers and the extension stays silent, so nothing changes for them.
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

export default function accountUsage(pi) {
  pi.on('after_provider_response', async (event, ctx) => {
    if (!ctx.hasUI) return;
    const account = accountOf(event?.headers);
    if (account) await ctx.ui.setStatus(STATUS_KEY, JSON.stringify(account));
  });
}
