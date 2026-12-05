// A pi extension the plugin loads with `--extension` when a Pi session runs on a mode that asks before tools run.
// Pi itself approves nothing: a `tool_call` handler decides, and `ctx.ui.select()` becomes the ACP permission request
// through pi-acp in rpc mode (or a native dialog in a terminal). `DSH_PERMISSION_GATE` picks the policy:
//   ask        every tool call is confirmed
//   auto-read  read, grep, find and ls run on their own; everything else is confirmed
// Without a UI the gate blocks rather than runs unattended.
const READ_ONLY_TOOLS = new Set(['read', 'grep', 'find', 'ls']);
const ALLOW = '允许';
const REJECT = '拒绝';

/** The part of a call a person needs to recognise it: the command, the path, or the raw arguments. */
function subjectOf(toolName, input) {
  const args = input && typeof input === 'object' ? input : {};
  if (toolName === 'bash') return String(args.command ?? '').trim();
  if (typeof args.path === 'string' && args.path.trim()) return args.path.trim();
  if (typeof args.file_path === 'string' && args.file_path.trim()) return args.file_path.trim();
  if (typeof args.pattern === 'string' && args.pattern.trim()) return args.pattern.trim();
  try { return JSON.stringify(args).slice(0, 400); } catch { return ''; }
}

export default function permissionGate(pi) {
  const policy = process.env.DSH_PERMISSION_GATE;
  if (policy !== 'ask' && policy !== 'auto-read') return;
  // The model's commands inherit pi's environment; the setting is read once and then goes. (It is not named DSH_PI_*
  // on purpose: pi-dsh-provider sweeps that prefix, and the order extensions load in is not guaranteed.)
  delete process.env.DSH_PERMISSION_GATE;
  pi.on('tool_call', async (event, ctx) => {
    if (policy === 'auto-read' && READ_ONLY_TOOLS.has(event.toolName)) return undefined;
    if (!ctx.hasUI) return { block: true, reason: `DSH: ${event.toolName} 未获批准（无确认界面）` };
    const subject = subjectOf(event.toolName, event.input);
    const title = subject && subject !== event.toolName ? `${event.toolName}: ${subject}` : event.toolName;
    const choice = await ctx.ui.select(title, [ALLOW, REJECT], { blockedKind: 'permission' });
    return choice === ALLOW ? undefined : { block: true, reason: `用户拒绝了 ${event.toolName}` };
  });
}
