import { Context, Schema } from 'koishi';

export const name: 'lmstudio';

/** Plugin configuration schema type for `koishi-plugin-lmstudio`. */
export interface Config {
  /** Local LM Studio API base URL (loopback HTTP and `/v1` path only). */
  baseUrl?: string;
  /** Optional Bearer API key when LM Studio authentication is enabled. */
  apiKey?: string;
  /** Default model ID; auto-selected when LM Studio exposes a single chat model. */
  model?: string;
  /** Enable `/lm` chat commands; set `false` to expose only the `ctx.lmstudio` service. */
  enableCommands?: boolean;
  /** User IDs permitted to invoke `/lm` commands; empty or `*` allows all users. */
  allowedUsers?: string[];
  /** Allow invoking `/lm` commands in groups when mentioning the bot. */
  groupChat?: boolean;
  /** Data directory for sessions, histories, presets, and default skills. */
  dataDir?: string;
  /** Optional LM Studio desktop `*.preset.json` directory. */
  presetsDir?: string;
  /** Default preset name applied when a conversation has not chosen one. */
  defaultPreset?: string;
  /** Optional directory containing `<name>/SKILL.md` folders. */
  skillsDir?: string;
  /** Maximum completion tokens per turn (1–32768, default 2048). */
  maxTokens?: number;
  /** Maximum conversation turns retained in context (1–100, default 20). */
  historyTurns?: number;
  /** Character budget across system prompt, retained turns, and current input. */
  historyChars?: number;
  /** Maximum number of images kept in conversation context. */
  historyImages?: number;
  /** Maximum total bytes across images kept in conversation context. */
  historyImageBytes?: number;
  /** Maximum bytes allowed for a single input image. */
  maxImageBytes?: number;
  /** Request timeout in milliseconds for each generation. */
  timeoutMs?: number;
}

export const Config: Schema<Config>;

export type InputSegment =
  | { type: 'text'; text: string }
  | { type: 'image'; bytes: Buffer };

export interface PredictionRequest {
  temperature?: number;
  top_k?: number;
  top_p?: number;
  repeat_penalty?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  max_tokens?: number;
  stop?: string[];
  seed?: number;
}

export interface Preset {
  name?: string;
  prompt?: string;
  request?: PredictionRequest;
}

export interface Skill {
  name: string;
  description: string;
  instructions: string;
}

export interface ChatRequest {
  /** Optional turn ID for idempotent replay of an already committed turn. */
  id?: string;
  /** Conversation key for persistent multi-turn history; omit for stateless chat. */
  conversation?: string | readonly unknown[];
  /** Explicit model ID; falls back to client default or single loaded model. */
  model?: string;
  /** Plain text prompt or ordered text/image segments. */
  input: string | InputSegment[];
  /** Optional plain system prompt prepended before preset and skill prompts. */
  system?: string;
  /** Optional preset containing system prompt and/or sampling parameters. */
  preset?: Preset;
  /** Optional SKILL.md instruction payload. */
  skill?: Skill;
  /** Optional AbortSignal to cancel the request. */
  signal?: AbortSignal;
  /** Optional per-request timeout override in milliseconds. */
  timeoutMs?: number;
}

export interface ChatReply {
  text: string;
  truncated: boolean;
  model: string;
}

export interface ClientOptions {
  root?: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  maxTokens?: number;
  historyTurns?: number;
  historyChars?: number;
  historyImages?: number;
  historyImageBytes?: number;
  maxImageBytes?: number;
  timeoutMs?: number;
}

export interface LMStudioClient {
  models(signal?: AbortSignal): Promise<string[]>;
  resolveModel(selected?: string, signal?: AbortSignal): Promise<string>;
  chat(request: ChatRequest): Promise<ChatReply>;
  /** Clear this model or the client default. In auto mode, omit model to clear all models for the conversation. */
  clearHistory(conversation: string | readonly unknown[], model?: string): void;
}

export interface LMStudioServiceConfig {
  readonly baseUrl: string;
  readonly model: string;
  readonly defaultPreset: string;
  readonly presetsDir: string;
  readonly maxTokens: number;
  readonly historyTurns: number;
  readonly historyChars: number;
  readonly historyImages: number;
  readonly historyImageBytes: number;
  readonly maxImageBytes: number;
  readonly timeoutMs: number;
}

export interface LMStudioPresetService {
  list(): string[];
  read(name: string): Preset;
  listDesktop(): string[];
  readDesktop(name: string): Preset;
}

/** Public Koishi `lmstudio` service exposed via `ctx.lmstudio`. */
export interface LMStudioService extends LMStudioClient {
  readonly config: LMStudioServiceConfig;
  readonly presets: LMStudioPresetService;
  createClient(options?: ClientOptions): LMStudioClient;
}

/** Create a standalone `LMStudioClient` bound to a loopback `/v1` endpoint. */
export function createClient(options?: ClientOptions): LMStudioClient;

/** Koishi plugin entry point. */
export function apply(ctx: Context, config?: Config): void;

declare module '@koishijs/core' {
  interface Context {
    lmstudio: LMStudioService;
  }
}
