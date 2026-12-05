// A pi extension the plugin loads with `--extension` when a session runs on a DSH model: it registers that one model as
// provider `dsh`, served by the plugin's local Anthropic Messages gateway (ClaudeDshModels.piEnvironment sets these).
export default function dshProvider(pi) {
  const env = { ...process.env };
  if (!env.DSH_PI_GATEWAY_URL || !env.DSH_PI_MODEL) return;
  // The gateway credential stays inside pi: commands the model runs inherit pi's environment, so the variables go.
  for (const name of Object.keys(process.env)) if (name.startsWith('DSH_PI_')) delete process.env[name];
  pi.registerProvider('dsh', {
    name: 'DSH',
    baseUrl: env.DSH_PI_GATEWAY_URL,
    apiKey: env.DSH_PI_GATEWAY_TOKEN,
    api: 'anthropic-messages',
    models: [{
      type: 'chat',
      id: env.DSH_PI_MODEL,
      name: env.DSH_PI_MODEL_NAME || env.DSH_PI_MODEL,
      // DSH applies the selected reasoning effort itself (through the gateway URL), so pi asks for none.
      reasoning: false,
      input: env.DSH_PI_TEXT_ONLY === '1' ? ['text'] : ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: Number(env.DSH_PI_CONTEXT_WINDOW) || 128000,
      maxTokens: Number(env.DSH_PI_MAX_TOKENS) || 32000,
    }],
  });
}
