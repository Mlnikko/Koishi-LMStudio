import type { Context } from 'koishi';
import type { ChatReply, Config, LMStudioClient } from 'koishi-plugin-lmstudio';

export const inject = ['lmstudio'];
export const exampleConfig: Config = { allowedUids: ['qq:alice'], groupChat: false };

export async function apply(ctx: Context) {
  const { config, presets } = ctx.lmstudio;
  const preset = config.defaultPreset ? presets.read(config.defaultPreset) : undefined;
  const client: LMStudioClient = ctx.lmstudio.createClient({ maxTokens: 128 });
  const conversation = ['example-plugin', 'example-user'] as const;
  const reply: ChatReply = await client.chat({ conversation, input: 'Hello', preset });
  client.clearHistory(conversation, reply.model);
  const content: string = reply.rawText ?? reply.text;
  ctx.command('example').action(() => content);

  // @ts-expect-error Credentials are not part of the public service configuration.
  config.apiKey;
  // @ts-expect-error Image segments require bytes, not a URL.
  await ctx.lmstudio.chat({ input: [{ type: 'image', bytes: 'example.png' }] });
}
