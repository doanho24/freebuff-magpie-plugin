/**
 * Freebuff Magpie Plugin
 *
 * Provides OpenAI-compatible chat completions via Freebuff official CLI.
 * Uses PTY wrapper to interact with the TUI safely without API bans.
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  PTYWorker,
  discoverActiveSessions,
  type BridgeEvent,
  type PTYWorkerConfig,
  type PTYWorkerEvents,
  type SessionInfo,
} from './pty-worker.js';
import {
  loginWithCli,
  logoutAccount,
  startBrowserSignIn,
  type MagpieAuthFailed,
  type MagpieAuthSuccess,
} from './login.js';

export * from './login.js';

// Types
export interface FreebuffConfig {
  cliPath?: string;           // Path to freebuff binary (default: 'freebuff')
  model?: string;             // Default model
  cwd?: string;               // Working directory
  timeout?: number;           // Request timeout in ms (default: 600000)
  maxRetries?: number;        // Max retries on retryable failure (default: 2)
  heartbeatInterval?: number; // Keepalive interval (default: 30000)
  email?: string;             // Account email for session discovery
  accountsDir?: string;       // Root of freebuff-cli-accounts
  configDir?: string;         // Bridge config dir
  accountConfigDir?: string;  // Explicit account dir -> FREEBUFF_CONFIG_DIR
  cleanStaleSessions?: boolean;
  pollInterval?: number;
  readyTimeout?: number;
  keepaliveInterval?: number;
  ptyFallbackGraceMs?: number;
  debug?: boolean;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
}

export interface ChatCompletionResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: ChatMessage;
    finish_reason: string;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

export interface ModelInfo {
  id: string;
  object: string;
  created: number;
  owned_by: string;
}

export class FreebuffPluginError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = 'FreebuffPluginError';
    this.code = code;
    this.retryable = retryable;
  }
}

// Models shipped in the official CLI catalog (freebuff.exe v0.2.40).
// `id` is the model id exposed to Magpie/DSH, `cliModel` is the internal id
// the CLI stores in its account settings.json (freebuffModel).
export interface ModelCatalogEntry {
  id: string;
  cliModel: string;
  name: string;
  /** Remote catalog row key (freebuffModelKey). The CLI resolves pricing and
   *  variant from this key; the internal id alone picks the wrong variant. */
  cliKey?: string;
}

export const MODEL_CATALOG: ModelCatalogEntry[] = [
  { id: 'deepseek-v4.1-flash', cliModel: 'deepseek/deepseek-v4-flash', name: 'DeepSeek V4.1 Flash (Balanced, 2x)', cliKey: 'm-8db1ccbba6' },
  { id: 'deepseek-v4.1-flash-efficient', cliModel: 'deepseek/deepseek-v4-flash', name: 'DeepSeek V4.1 Flash Efficient (1x)', cliKey: 'm-61c26317cc' },
  { id: 'deepseek-v4.1-flash-fast', cliModel: 'deepseek/deepseek-v4-flash', name: 'DeepSeek V4.1 Flash Fast (3x)', cliKey: 'm-096e75164d' },
  { id: 'beam-1.0', cliModel: 'fbm1.AAEAAUVPWk8Waj25gfR7D3P2E6Z3tE4i72PfublWkQgv5kESjrwQ4D3c6C3pMVeEa-FFmkyiSUGiavBYw_cJKOM6g0Hi_j52OzAJB7a1pKVlj7U', name: 'Beam 1.0 (Free)', cliKey: 'm-9877f4d3ee' },
  { id: 'nemotron-3.5-lightning', cliModel: 'fbm1.AAEAAUVPpA9LuMZJ8ZIZON8jNqdJVR7I0BK5h2AcFcOSN9QgKA2NwcVDM7unAMLNRNapxulGtAygyd22tF6BfuTVw0rGJEuLUJPFqQ-qY82Ex4c', name: 'Nemotron 3.5 Lightning (Free)', cliKey: 'm-ddc687c50f' },
  { id: 'glyph-cluster', cliModel: 'fbm1.AAEAAUVPLGdC-SGW6xitbcPu_ubQiuECxxEIxNJnW-z_c4bDy0qDvVR-ytzwp94LPnkUl-1S9oLzJCAhYFQu8AvuIt_miu58ziOF3e7-6qIluz8', name: 'Glyph Cluster (Free)', cliKey: 'm-02244092cb' },
  { id: 'claude-haiku-5.5', cliModel: 'anthropic/claude-haiku-5.5', name: 'Claude Haiku 5.5', cliKey: 'm-5b6a604eb6' },
  { id: 'muse-ember', cliModel: 'deepseek/deepseek-v4-flash', name: 'Muse Ember (6x)', cliKey: 'm-7e3441b13b' },
  { id: 'deepseek-v4-pro', cliModel: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
  { id: 'glm-5.3-flash', cliModel: 'z-ai/glm-5.3-flash', name: 'GLM 5.3 Flash' },
  { id: 'glm-5.2', cliModel: 'z-ai/glm-5.2', name: 'GLM 5.2' },
  { id: 'mimo-v2.6-flash-fast', cliModel: 'mimo/mimo-v2.5', name: 'MiMo v2.6 Flash Fast' },
  { id: 'mimo-v2.6-pro', cliModel: 'mimo/mimo-v2.6-pro', name: 'MiMo 2.6 Pro' },
  { id: 'minimax-m3', cliModel: 'minimax/minimax-m3', name: 'MiniMax M3' },
  { id: 'gpt-5.6-luna', cliModel: 'openai/gpt-5.6-luna', name: 'GPT-5.6 Luna' },
  { id: 'gpt-6-luna', cliModel: 'openai/gpt-6-luna', name: 'GPT-6 Luna' },
  { id: 'gpt-6.1-sol', cliModel: 'openai/gpt-6.1-sol', name: 'GPT-6.1 Sol' },
  { id: 'gpt-6.1-terra', cliModel: 'openai/gpt-6.1-terra', name: 'GPT-6.1 Terra' },
  { id: 'gemini-4-argon', cliModel: 'google/gemini-4-argon', name: 'Gemini 4 Argon' },
  { id: 'gemini-3.8-flash', cliModel: 'google/gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
  { id: 'solar-pro4', cliModel: 'upstage/solar-pro4', name: 'Solar Pro 4 (Free)' },
  { id: 'solar-mini4.5', cliModel: 'upstage/solar-mini4', name: 'Solar Mini 4.5 (Free)' },
  { id: 'codex-test', cliModel: 'openai/gpt-5.6-luna-es', name: 'Codex (test)' },
  { id: 'kimi-k3-eco', cliModel: 'crof/kimi-k3-eco', name: 'Kimi K3' },
  { id: 'claude-fable-5.1', cliModel: 'anthropic/claude-fable-5.1', name: 'Claude Fable 5.1' },
  { id: 'muse-spark-1.2', cliModel: 'meta/muse-spark-1.2-contributor', name: 'Muse Spark 1.2' },
  { id: 'muse-spark-1.3', cliModel: 'meta/muse-spark-1.3-contributor', name: 'Muse Spark 1.3' },
  { id: 'ox-alpha', cliModel: 'stealth/ox-alpha', name: 'Ox Alpha' },
  { id: 'space-bunny-alpha', cliModel: 'stealth/space-bunny-alpha', name: 'Space Bunny Alpha' },
];

// Model mapping: OpenAI-style ID -> Freebuff internal
export const MODEL_MAP: Record<string, string> = Object.fromEntries(
  MODEL_CATALOG.map((m) => [m.id, m.cliModel]),
);
// Legacy aliases
MODEL_MAP['deepseek-v4-flash'] = 'deepseek/deepseek-v4-flash';
MODEL_MAP['mimo-v2.5'] = 'mimo/mimo-v2.5';
MODEL_MAP['kimi-k3'] = 'crof/kimi-k3-eco';

export const DEFAULT_MODEL = 'deepseek/deepseek-v4-flash';

export interface ModelSelection {
  model: string;
  key?: string;
}

const LEGACY_MODEL_ALIASES: Record<string, string> = {
  'deepseek-v4-flash': 'deepseek-v4.1-flash',
  'mimo-v2.5': 'mimo-v2.6-flash-fast',
  'kimi-k3': 'kimi-k3-eco',
};

function findCatalogEntry(name: string): ModelCatalogEntry | undefined {
  if (!name) return undefined;
  const direct = MODEL_CATALOG.find((m) => m.id === name);
  if (direct) return direct;
  const legacy = LEGACY_MODEL_ALIASES[name];
  if (legacy) return MODEL_CATALOG.find((m) => m.id === legacy);
  // Prefer an entry that carries a catalog key: several variants share the
  // same internal id and only the key selects the right one.
  return MODEL_CATALOG.find((m) => m.cliModel === name && m.cliKey)
    || MODEL_CATALOG.find((m) => m.cliModel === name);
}

/** Resolve a request to the internal CLI id plus its remote catalog key. */
export function resolveSelection(requested?: string, fallback?: string): ModelSelection {
  const raw = String(requested || '').trim();
  let entry: ModelCatalogEntry | undefined;
  if (raw && raw !== 'freebuff' && raw !== 'freebuff-magpie/freebuff') {
    entry = findCatalogEntry(raw);
    if (!entry) {
      const slash = raw.indexOf('/');
      if (slash > 0) entry = findCatalogEntry(raw.slice(slash + 1));
    }
  }
  if (!entry && fallback) entry = findCatalogEntry(fallback);
  if (!entry) entry = MODEL_CATALOG[0];
  return entry.cliKey ? { model: entry.cliModel, key: entry.cliKey } : { model: entry.cliModel };
}

/**
 * Resolve a requested model (alias, internal CLI id, "freebuff" or a
 * provider-prefixed id such as "freebuff-magpie/glm-5.3-flash") to the
 * internal CLI model id. Unknown ids fall back to `fallback`.
 */
export function resolveModel(requested?: string, fallback?: string): string {
  return resolveSelection(requested, fallback).model;
}

/**
 * Pin the CLI model by writing the account settings.json the CLI reads at
 * startup. freebuffModel holds the internal model id and freebuffModelKey
 * selects the remote catalog variant (pricing/quota). Without a key the CLI
 * resolves by internal id and picks the wrong variant.
 * Returns true when the file was changed.
 */
export function applyCliModelSettings(accountDir: string | null | undefined, model: string, key?: string | null): boolean {
  if (!accountDir || !model) return false;
  const file = path.join(accountDir, 'settings.json');
  const wantKey = key || undefined;
  try {
    fs.mkdirSync(accountDir, { recursive: true });
    let settings: Record<string, unknown> = {};
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          settings = parsed as Record<string, unknown>;
        }
      } catch {
        settings = {};
      }
    }
    if (settings.freebuffModel === model && settings.freebuffModelKey === wantKey) return false;
    settings.freebuffModel = model;
    if (wantKey) settings.freebuffModelKey = wantKey;
    else delete settings.freebuffModelKey;
    fs.writeFileSync(file, JSON.stringify(settings, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

function formatMessages(messages: ChatMessage[]): string {
  if (messages.length === 1 && messages[0].role === 'user') {
    return messages[0].content;
  }
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === 'system') parts.push(`[system]\n${m.content}`);
    else if (m.role === 'assistant') parts.push(`[assistant]\n${m.content}`);
    else parts.push(`[user]\n${m.content}`);
  }
  return parts.join('\n\n');
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Freebuff Plugin for Magpie
 */
export class FreebuffPlugin {
  private config: Required<Pick<FreebuffConfig, 'cliPath' | 'cwd' | 'timeout' | 'maxRetries'>> & FreebuffConfig;
  private worker: PTYWorker | null = null;
  private activeModel: string | null = null;
  private activeKey: string | null = null;
  private lastConversationId: string | null = null;
  private listeners = new Set<(event: BridgeEvent) => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(config: FreebuffConfig = {}) {
    this.config = {
      ...config,
      model: config.model || DEFAULT_MODEL,
      timeout: config.timeout ?? 600000,
      maxRetries: config.maxRetries ?? 2,
      cliPath: config.cliPath || 'freebuff',
      cwd: config.cwd || process.cwd(),
    };
  }

  /**
   * List available models
   */
  async listModels(): Promise<ModelInfo[]> {
    const models = Object.keys(MODEL_MAP).map((id, idx) => ({
      id,
      object: 'model',
      created: 1700000000 + idx,
      owned_by: 'freebuff',
    }));

    for (const internal of Object.values(MODEL_MAP)) {
      if (!models.find((m) => m.id === internal)) {
        models.push({
          id: internal,
          object: 'model',
          created: 1700000000,
          owned_by: 'freebuff',
        });
      }
    }

    return models;
  }

  /**
   * Current session info (remaining time, quota, expiry).
   * Reads live session files + PTY-parsed state; no request needed.
   */
  getSessionInfo(): SessionInfo {
    if (this.worker) return this.worker.getSessionInfo();

    // No worker yet: read active session files directly so remaining time is
    // available before the first request.
    const sessions = discoverActiveSessions({
      email: this.config.email,
      accountsDir: this.config.accountsDir,
      configDir: this.config.configDir,
    });
    const active = sessions.find((s) => s.isAlive) || sessions[0];
    if (active) {
      const now = Date.now();
      const timeLeftMs = active.expiresAt !== null ? Math.max(0, active.expiresAt - now) : null;
      return {
        freebucks: active.freebucks,
        timeLeftMs,
        timeLeftText: active.timeLeftText,
        dailyResetMs: active.dailyResetMs,
        dailyResetAt: active.dailyResetAt,
        sessionEndsAt: active.sessionEndsAt,
        expiresAt: active.expiresAt,
        instanceId: active.instanceId,
        ownerPid: active.ownerPid,
        conversationId: this.lastConversationId || active.conversationId,
        model: active.model,
        ageMs: active.ageMs,
        warning: active.warning,
        matchedPatterns: active.matchedPatterns,
      };
    }

    return {
      freebucks: null,
      timeLeftMs: null,
      timeLeftText: null,
      dailyResetMs: null,
      dailyResetAt: null,
      sessionEndsAt: null,
      expiresAt: null,
      instanceId: null,
      ownerPid: null,
      conversationId: this.lastConversationId,
      model: null,
      ageMs: null,
      warning: null,
      matchedPatterns: [],
    };
  }

  /** Last conversation id returned by the CLI (for --continue). */
  getConversationId(): string | null {
    return this.lastConversationId || this.worker?.getSessionInfo().conversationId || null;
  }

  /**
   * Check if CLI is available
   */
  async checkCLI(): Promise<{ installed: boolean; version?: string; error?: string }> {
    return new Promise((resolve) => {
      const proc = spawn(this.config.cliPath!, ['--version'], { shell: true });
      let output = '';

      proc.stdout.on('data', (data) => {
        output += data.toString();
      });
      proc.stderr.on('data', (data) => {
        output += data.toString();
      });

      proc.on('close', (code) => {
        if (code === 0) {
          const match = output.match(/(\d+\.\d+\.\d+)/);
          resolve({ installed: true, version: match?.[1] || output.trim() });
        } else {
          resolve({ installed: false, error: `Exit code ${code}: ${output}` });
        }
      });

      proc.on('error', (err) => {
        resolve({ installed: false, error: err.message });
      });
    });
  }

  private workerConfig(model?: string): PTYWorkerConfig {
    return {
      cliPath: this.config.cliPath!,
      cwd: this.config.cwd!,
      model: model || this.config.model,
      email: this.config.email,
      accountsDir: this.config.accountsDir,
      configDir: this.config.configDir,
      accountConfigDir: this.config.accountConfigDir,
      cleanStaleSessions: this.config.cleanStaleSessions ?? true,
      ptyFallbackGraceMs: this.config.ptyFallbackGraceMs,
      timeout: this.config.timeout,
      readyTimeout: this.config.readyTimeout,
      keepaliveInterval: this.config.keepaliveInterval ?? this.config.heartbeatInterval,
      pollInterval: this.config.pollInterval,
      maxRetries: this.config.maxRetries,
      debug: this.config.debug,
    };
  }

  private async ensureWorker(model?: string, key?: string): Promise<PTYWorker> {
    if (this.closed) throw new FreebuffPluginError('closed', 'Plugin has been closed');
    const selection = resolveSelection(model || this.config.model || DEFAULT_MODEL);
    const wanted = selection.model;
    const wantedKey = key || selection.key || null;
    if (this.worker?.isActive() && this.activeModel === wanted && this.activeKey === wantedKey) return this.worker;
    if (this.worker) {
      const old = this.worker;
      this.worker = null;
      this.activeModel = null;
      this.activeKey = null;
      try {
        await old.stop();
      } catch {
        /* old CLI already gone */
      }
      // Wait for the old CLI's live session file to disappear before spawning
      // the replacement, otherwise start() sees it as another owner's session.
      for (let i = 0; i < 20; i += 1) {
        const live = discoverActiveSessions({
          email: this.config.email,
          accountsDir: this.config.accountsDir,
          configDir: this.config.configDir,
        }).find((s) => s.isAlive && s.instanceId && s.ownerPid !== process.pid);
        if (!live) break;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }

    // The CLI only reads its model from the account settings.json at startup.
    const accountDir =
      this.config.accountConfigDir
      || (this.config.email && this.config.accountsDir
        ? path.join(this.config.accountsDir, this.config.email)
        : null)
      || process.env.FREEBUFF_CONFIG_DIR
      || null;
    const changed = applyCliModelSettings(accountDir, wanted, wantedKey);
    if (this.config.debug) {
      process.stderr.write(
        `[freebuff-plugin] model ${wanted} key=${wantedKey || '-'} (settings ${changed ? 'updated' : 'unchanged'}: ${accountDir || 'no account dir'})\n`,
      );
    }

    const events: PTYWorkerEvents = {
      onEvent: (event) => {
        for (const listener of this.listeners) listener(event);
      },
      onWarning: (warning) => {
        if (this.config.debug) process.stderr.write(`[freebuff-plugin] ${warning}\n`);
      },
    };

    const worker = new PTYWorker(this.workerConfig(wanted), events);
    await worker.start();
    this.worker = worker;
    this.activeModel = wanted;
    this.activeKey = wantedKey;
    return worker;
  }

  /** Serialize CLI interactions — the free tier has a single slot. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Create a chat completion (non-streaming)
   */
  async createChatCompletion(request: ChatCompletionRequest): Promise<ChatCompletionResponse> {
    const selection = resolveSelection(request.model, this.config.model);
    const model = selection.model;
    const prompt = formatMessages(request.messages);
    if (!prompt.trim()) {
      throw new FreebuffPluginError('user_error', 'No prompt content in messages', false);
    }

    const result = await this.enqueue(async () => {
      const worker = await this.ensureWorker(model, selection.key);
      return worker.runPrompt(prompt, {
        timeout: this.config.timeout,
        maxRetries: this.config.maxRetries,
        // Stateless OpenAI-style requests: do not continue a prior chat,
        // matching freebuff-cli-bridge behavior (fresh conversation each request).
        freshChat: true,
      });
    });

    if (!result.ok) {
      throw new FreebuffPluginError(
        result.code || 'error',
        result.error || 'freebuff CLI returned an error',
        result.retryable ?? false,
      );
    }

    if (result.conversationId) this.lastConversationId = result.conversationId;

    const content = result.text || '';
    return {
      id: `freebuff-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: estimateTokens(prompt),
        completion_tokens: estimateTokens(content),
        total_tokens: estimateTokens(prompt) + estimateTokens(content),
      },
    };
  }

  /**
   * Create a streaming chat completion (SSE chunks as `data: ...\n\n`).
   * Streams content/reasoning deltas as they appear in the CLI output.
   */
  async *createStreamingChatCompletion(
    request: ChatCompletionRequest,
  ): AsyncGenerator<string, void, unknown> {
    const selection = resolveSelection(request.model, this.config.model);
    const model = selection.model;
    const prompt = formatMessages(request.messages);
    if (!prompt.trim()) {
      throw new FreebuffPluginError('user_error', 'No prompt content in messages', false);
    }

    const id = `freebuff-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);
    const pending: BridgeEvent[] = [];
    let wake: (() => void) | null = null;
    let finished = false;
    let emittedContent = false;

    let listener: ((event: BridgeEvent) => void) | null = null;

    const sse = (delta: Record<string, unknown>, finishReason: string | null): string =>
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`;

    const runPromise = this.enqueue(async () => {
      const worker = await this.ensureWorker(model, selection.key);
      // Attach only when this request actually starts so queued requests
      // never receive another request's deltas.
      listener = (event: BridgeEvent) => {
        if (event.type === 'content' || event.type === 'reasoning') {
          pending.push(event);
          if (event.type === 'content' && event.text) emittedContent = true;
        } else if (event.type === 'result') {
          pending.push(event);
          finished = true;
        }
        wake?.();
        wake = null;
      };
      this.listeners.add(listener);
      return worker.runPrompt(prompt, {
        timeout: this.config.timeout,
        maxRetries: this.config.maxRetries,
        // Stateless per request (no --continue), matching freebuff-cli-bridge.
        freshChat: true,
      });
    });
    // swallow unhandled rejection; surfaced below
    runPromise.catch(() => {
      finished = true;
      wake?.();
      wake = null;
    });

    try {
      yield sse({ role: 'assistant' }, null);

      while (true) {
        while (pending.length > 0) {
          const event = pending.shift()!;
          if (event.type === 'content') {
            if (event.text) yield sse({ content: event.text }, null);
          } else if (event.type === 'reasoning') {
            if (event.text) yield sse({ reasoning_content: event.text }, null);
          } else if (event.type === 'result') {
            if (!emittedContent && event.text) {
              yield sse({ content: event.text }, null);
            }
            if (!event.ok) {
              throw new FreebuffPluginError(
                event.code || 'error',
                event.error || 'freebuff CLI returned an error',
                event.retryable ?? false,
              );
            }
            // Deliberately not retained: each request is stateless.
            yield sse({}, 'stop');
            yield 'data: [DONE]\n\n';
            return;
          }
        }
        if (finished) break;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }

      const result = await runPromise;
      if (!result.ok) {
        throw new FreebuffPluginError(
          result.code || 'error',
          result.error || 'freebuff CLI returned an error',
          result.retryable ?? false,
        );
      }
      if (!emittedContent && result.text) yield sse({ content: result.text }, null);
      if (result.conversationId) this.lastConversationId = result.conversationId;
      yield sse({}, 'stop');
      yield 'data: [DONE]\n\n';
    } finally {
      if (listener) this.listeners.delete(listener);
    }
  }

  /**
   * Cleanup resources
   */
  async close(): Promise<void> {
    this.closed = true;
    if (this.worker) {
      const worker = this.worker;
      this.worker = null;
      this.activeModel = null;
      this.activeKey = null;
      await worker.stop();
    }
  }

  /** Sign in via browser (official CLI code flow) and store the account credentials. */
  async login(options: { open?: boolean; pollMs?: number; timeoutMs?: number } = {}): Promise<MagpieAuthSuccess | MagpieAuthFailed> {
    const method = await startBrowserSignIn(options);
    return method.callback();
  }

  /** Remove stored credentials and live session files for this account. */
  async logout(): Promise<{ removed: string[] }> {
    await this.close();
    return logoutAccount({
      email: this.config.email,
      configDir: this.config.accountConfigDir,
      accountsDir: this.config.accountsDir,
    });
  }

  /** Run the official `freebuff login` command in a terminal (interactive). */
  async loginWithCli(env: NodeJS.ProcessEnv = process.env): Promise<{ code: number | null }> {
    return loginWithCli(this.config.cliPath!, env);
  }
}

// Default export
export default FreebuffPlugin;

// Factory function for Magpie integration
export function createFreebuffPlugin(config?: FreebuffConfig): FreebuffPlugin {
  return new FreebuffPlugin(config);
}
