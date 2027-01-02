/**
 * Freebuff Magpie Plugin
 *
 * Provides OpenAI-compatible chat completions via Freebuff official CLI.
 * Uses PTY wrapper to interact with the TUI safely without API bans.
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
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
import {
  buildCatalogEntries,
  fetchRemoteCatalog,
  findFreebuffAccountDir,
  type CatalogEntry,
} from './catalog.js';

export * from './login.js';

// Types
export interface FreebuffConfig {
  cliPath?: string;           // Path to freebuff binary (default: 'freebuff')
  model?: string;             // Default model
  cwd?: string;               // Working directory
  timeout?: number;           // Request timeout in ms (default: 1800000)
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
  { id: 'deepseek-v4.1-flash-efficient', cliModel: 'fbm1.AAEAAUVP3ZTEpnwoTibkj8GqwP0u6Dm-i9xqVjBGE_kIP2CizH_y1C1hGFIl01hK2wYNr87PHtoP2iKggCqY7p8ciAYRQHW6GV7rseqtHfpN2Io', name: 'DeepSeek V4.1 Flash Efficient', cliKey: 'm-61c26317cc' },
  { id: 'beam-1.0', cliModel: 'fbm1.AAEAAUVPWk8Waj25gfR7D3P2E6Z3tE4i72PfublWkQgv5kESjrwQ4D3c6C3pMVeEa-FFmkyiSUGiavBYw_cJKOM6g0Hi_j52OzAJB7a1pKVlj7U', name: 'Beam 1.0 (Free)', cliKey: 'm-9877f4d3ee' },
  { id: 'nemotron-3.5-lightning', cliModel: 'fbm1.AAEAAUVPpA9LuMZJ8ZIZON8jNqdJVR7I0BK5h2AcFcOSN9QgKA2NwcVDM7unAMLNRNapxulGtAygyd22tF6BfuTVw0rGJEuLUJPFqQ-qY82Ex4c', name: 'Nemotron 3.5 Lightning (Free)', cliKey: 'm-ddc687c50f' },
  { id: 'flint-1.1', cliModel: 'fbm1.AAEAAUVP_9fpaNtaOEGHYghtyf7O9XHiRG_6Hc-MH7n8bA_vmogFYx7PPyzJlyDfQgHE0FGZdCkxv3s3D0FORCi4lFp4H3j8BIwI8xw7C2WvBJU', name: 'Flint 1.1 (Free)', cliKey: 'm-52d8f320d5' },
  { id: 'glyph-cluster', cliModel: 'fbm1.AAEAAUVPLGdC-SGW6xitbcPu_ubQiuECxxEIxNJnW-z_c4bDy0qDvVR-ytzwp94LPnkUl-1S9oLzJCAhYFQu8AvuIt_miu58ziOF3e7-6qIluz8', name: 'Glyph Cluster (Free)', cliKey: 'm-02244092cb' },
  { id: 'solar-pro4', cliModel: 'fbm1.AAEAAUVPQ20oZAVi2OTFf_k8JZnr7onmi_HtROBtCw7fR9_gJtxOjwXlWGI47E9ZKHVIduXU8lgXyvzJviMoZsaqENCER54cJGqWkWsL8-Nv6Jk', name: 'Solar Pro 4 (Free)', cliKey: 'm-9a7e098cc1' },
  { id: 'solar-mini4.5', cliModel: 'fbm1.AAEAAUVP9lAtYirCBEsi7WR22m92y3KnPeNQFWeEkhQKTiweQv_Aaa64Kao1UtpsX9MrmjBRtlG6b9TAKR6BNPKfvU0-RJWJpa9qx0B9oA-qo3o', name: 'Solar Mini 4.5 (Free)', cliKey: 'm-69307952f8' },
  { id: 'deepseek-v4.1-flash', cliModel: 'fbm1.AAEAAUVP43SvsXyU3AjUvp86Jzfb1KIomTpK7dUF1WlXilXfaIC8z99zKn4xDUk2CtjJ2iASI9E21kxO5D7B1htjTDxBiTxjfwA9TyGg-UqQPSk', name: 'DeepSeek V4.1 Flash', cliKey: 'm-8db1ccbba6' },
  { id: 'deepseek-v4.1-flash-fast', cliModel: 'fbm1.AAEAAUVPipCdhwcTHb_nXN3Ea5BAjiL5N93cM8PH_xQV-JfpXkOQ1DRya49Cw-gMZDKRM6Aj5Ex4ab-nHfspskwZveKBXL9DNRoGZM7dnSi7rYQ', name: 'DeepSeek V4.1 Flash Fast', cliKey: 'm-096e75164d' },
  { id: 'gpt-6-luna', cliModel: 'fbm1.AAEAAUVPNBbhVM6UVY2Mm4BEk34UoTHcMwjsReOzDVC8iZzTTdrI4pi_7RqNoFT1uqeJq6aFOK6nPtpFjUXi99A7bNamLahtNlnQsprK9TpQOpg', name: 'GPT-6 Luna', cliKey: 'm-5a5d0e255e' },
  { id: 'muse-spark-1.3', cliModel: 'fbm1.AAEAAUVP7ahq6-gBtA3W9ZP62B_R3EvB2NXLWlMXZvGJtZayJTF9wsgAs-x6PHu5DQLOvpsz955EcxW4Dtp3qBGUSyNKAExHbzrjsk5LHCrUpMo', name: 'Muse Spark 1.3', cliKey: 'm-ffcbc2bcf3' },
  { id: 'claude-haiku-5.5', cliModel: 'fbm1.AAEAAUVP2cpgXb1adXWbgIqB51_rmvzbYVT3TZALg31Iin8v3ETNVJqt9uVLQvbOU1LXg_-QTGRSS5A0woHKfAEzCi1jjEUEipK73XZTqpVs34A', name: 'Claude Haiku 5.5 · 100k context', cliKey: 'm-5b6a604eb6' },
  { id: 'muse-ember', cliModel: 'fbm1.AAEAAUVPqZC9l4063RxCGHX098TEEVKhwa-Rcnr9Pc57o2pAKrLHEjAxpH9nWT0ZoLkJFDX-jwdGMsyiIovrO1PpmtwGzQ-J10MUA4vCPJ9ZQwo', name: 'Muse Ember', cliKey: 'm-7e3441b13b' },
  { id: 'gpt-6.1-terra', cliModel: 'fbm1.AAEAAUVPQZxwMezHXz2D8D_l0GzCN-ug5I4YpuzoyeHTi-6VYDbTXbmhlZlpf98QzsRP6f-oeSJywWn18CoTZyJeAcpHNBuRGye8JO-bPb40Wl0', name: 'GPT-6.1 Terra', cliKey: 'm-7d6e1b3ae0' },
];

// Model mapping: OpenAI-style ID -> Freebuff internal
export const MODEL_MAP: Record<string, string> = Object.fromEntries(
  MODEL_CATALOG.map((m) => [m.id, m.cliModel]),
);
// Legacy aliases
MODEL_MAP['deepseek-v4-flash'] = 'deepseek/deepseek-v4-flash';
MODEL_MAP['mimo-v2.5'] = 'mimo/mimo-v2.5';
MODEL_MAP['kimi-k3'] = 'crof/kimi-k3-eco';

// ---------------------------------------------------------------------------
// Live remote catalog (refresh from the Magpie provider card or on startup)
// ---------------------------------------------------------------------------

const CATALOG_CACHE_FILE = path.join(os.homedir(), '.config', 'magpie', 'plugin-work', 'freebuff-magpie', 'catalog.json');
const CATALOG_TTL_MS = 12 * 60 * 60 * 1000;

export interface CatalogRefreshResult {
  refreshed: boolean;
  count: number;
  added: string[];
  removed: string[];
  updatedAt: string;
  error?: string;
}

export function applyCatalogEntries(entries: CatalogEntry[]): void {
  if (!entries.length) return;
  MODEL_CATALOG.splice(0, MODEL_CATALOG.length, ...entries);
  for (const key of Object.keys(MODEL_MAP)) delete MODEL_MAP[key];
  for (const m of MODEL_CATALOG) MODEL_MAP[m.id] = m.cliModel;
  MODEL_MAP['deepseek-v4-flash'] = 'deepseek/deepseek-v4-flash';
  MODEL_MAP['mimo-v2.5'] = 'mimo/mimo-v2.5';
  MODEL_MAP['kimi-k3'] = 'crof/kimi-k3-eco';
}

function readCatalogCache(): { updatedAt: number; entries: CatalogEntry[] } | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(CATALOG_CACHE_FILE, 'utf8')) as Record<string, unknown>;
    const list = Array.isArray(parsed?.entries) ? (parsed.entries as unknown[]) : [];
    const entries: CatalogEntry[] = [];
    for (const raw of list) {
      const e = raw as Record<string, unknown>;
      if (typeof e?.id !== 'string' || typeof e?.cliModel !== 'string' || typeof e?.name !== 'string') continue;
      entries.push({ id: e.id, cliModel: e.cliModel, name: e.name, ...(typeof e.cliKey === 'string' ? { cliKey: e.cliKey } : {}) });
    }
    if (!entries.length) return null;
    const updatedAt = Date.parse(String(parsed?.updatedAt || '')) || 0;
    return { updatedAt, entries };
  } catch {
    return null;
  }
}

/** Apply the cached catalog (if any) to the in-memory MODEL_CATALOG. */
export function loadCatalogCache(): boolean {
  const cached = readCatalogCache();
  if (!cached) return false;
  applyCatalogEntries(cached.entries);
  return true;
}

/**
 * Refresh MODEL_CATALOG from the Freebuff remote catalog. Without `force` it
 * only fetches when the cache is missing or older than 12h; failures keep the
 * current catalog unless `force` is set.
 */
export async function ensureCatalogFresh(options: { accountDir?: string | null; token?: string; force?: boolean; signal?: AbortSignal } = {}): Promise<CatalogRefreshResult> {
  const cached = readCatalogCache();
  if (cached) applyCatalogEntries(cached.entries);
  const fresh = Boolean(cached && cached.updatedAt && Date.now() - cached.updatedAt < CATALOG_TTL_MS);
  const stamp = cached?.updatedAt ? new Date(cached.updatedAt).toISOString() : '';
  if (fresh && !options.force) {
    return { refreshed: false, count: MODEL_CATALOG.length, added: [], removed: [], updatedAt: stamp };
  }
  const accountDir = options.accountDir || findFreebuffAccountDir();
  if (!accountDir) {
    const error = 'No Freebuff account directory with device-key.json found';
    if (options.force) throw new Error(error);
    return { refreshed: false, count: MODEL_CATALOG.length, added: [], removed: [], updatedAt: stamp, error };
  }
  try {
    const remote = await fetchRemoteCatalog(accountDir, options.token, options.signal);
    const { entries, added, removed } = buildCatalogEntries(remote.rows || [], MODEL_CATALOG);
    if (!entries.length) throw new Error('Remote catalog has no open models');
    applyCatalogEntries(entries);
    const updatedAt = new Date().toISOString();
    try {
      fs.mkdirSync(path.dirname(CATALOG_CACHE_FILE), { recursive: true });
      fs.writeFileSync(CATALOG_CACHE_FILE, JSON.stringify({ updatedAt, entries }, null, 2), 'utf8');
    } catch {
      // cache write is best-effort
    }
    return { refreshed: true, count: entries.length, added: added.map((e) => e.name), removed, updatedAt };
  } catch (err) {
    if (options.force) throw err;
    return { refreshed: false, count: MODEL_CATALOG.length, added: [], removed: [], updatedAt: stamp, error: (err as Error).message };
  }
}

/** Force a catalog refresh (used by the Magpie card action). */
export async function refreshCatalogNow(options: { accountDir?: string | null; token?: string; signal?: AbortSignal } = {}): Promise<CatalogRefreshResult> {
  return ensureCatalogFresh({ ...options, force: true });
}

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

// The Freebuff CLI refuses a new message whose estimated size exceeds
// min(128000, model context) tokens (context-size-guard.ts:45). Its estimator
// (freebuff.exe bundle) is ceil((len + (utf8Bytes - len) * 3) / 3) plus 8
// tokens per message. We stay below that with a margin.
const CLI_PROMPT_TOKEN_BUDGET = 118000;
const CLI_OMIT_MARKER = (count: number): string =>
  `[... ${count} older message(s) omitted to fit the Freebuff CLI limit ...]`;

function cliCharWeight(text: string): number {
  return text.length + (Buffer.byteLength(text, 'utf8') - text.length) * 3;
}

function cliTokens(text: string): number {
  return Math.ceil(cliCharWeight(text) / 3) + 8;
}

function clipTextToTokens(text: string, maxTokens: number): string {
  if (cliTokens(text) <= maxTokens) return text;
  const marker = '\n[... truncated to fit the Freebuff CLI message limit ...]\n';
  const cap = Math.max(600, (maxTokens - 16) * 3 - cliCharWeight(marker));
  const headCap = Math.floor(cap * 0.6);
  const tailCap = cap - headCap;
  const chars = Array.from(text);
  let head = '';
  let used = 0;
  for (const ch of chars) {
    const w = ch.length + (Buffer.byteLength(ch, 'utf8') - ch.length) * 3;
    if (used + w > headCap) break;
    head += ch;
    used += w;
  }
  let tail = '';
  used = 0;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const ch = chars[i];
    const w = ch.length + (Buffer.byteLength(ch, 'utf8') - ch.length) * 3;
    if (used + w > tailCap) break;
    tail = ch + tail;
    used += w;
  }
  return head + marker + tail;
}

export function formatMessages(messages: ChatMessage[]): string {
  if (messages.length === 1 && messages[0].role === 'user') {
    return clipTextToTokens(messages[0].content, CLI_PROMPT_TOKEN_BUDGET);
  }
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === 'system') parts.push(`[system]\n${m.content}`);
    else if (m.role === 'assistant') parts.push(`[assistant]\n${m.content}`);
    else parts.push(`[user]\n${m.content}`);
  }
  let total = parts.reduce((sum, part) => sum + cliTokens(part), 0);
  if (total <= CLI_PROMPT_TOKEN_BUDGET) return parts.join('\n\n');

  let systemEnd = 0;
  while (systemEnd < messages.length && messages[systemEnd].role === 'system') systemEnd += 1;
  const lastIndex = parts.length - 1;

  // Pass 1: keep every turn, shrink the bulkiest history messages first
  // (never the newest message): head 60% + tail 40% survives with a marker.
  const shrink = (cap: number): void => {
    for (;;) {
      if (total <= CLI_PROMPT_TOKEN_BUDGET) return;
      let idx = -1;
      let max = cap;
      for (let i = systemEnd; i < lastIndex; i += 1) {
        const t = cliTokens(parts[i]);
        if (t > max) {
          max = t;
          idx = i;
        }
      }
      if (idx < 0) return;
      const before = cliTokens(parts[idx]);
      parts[idx] = clipTextToTokens(parts[idx], cap);
      total -= before - cliTokens(parts[idx]);
    }
  };
  shrink(2000);
  if (total > CLI_PROMPT_TOKEN_BUDGET) shrink(500);
  if (total <= CLI_PROMPT_TOKEN_BUDGET) return parts.join('\n\n');

  // Pass 2: still over — keep the leading system messages and the newest
  // messages, drop the oldest history in the middle with a visible marker.
  const kept: string[] = parts.slice(0, systemEnd);
  let used = kept.reduce((sum, part) => sum + cliTokens(part), 0);
  const rest = parts.slice(systemEnd);
  const tailKept: string[] = [];
  let cut = rest.length;
  for (let i = rest.length - 1; i >= 0; i -= 1) {
    const cost = cliTokens(rest[i]);
    if (used + cost > CLI_PROMPT_TOKEN_BUDGET - 48) {
      if (tailKept.length === 0) {
        const room = CLI_PROMPT_TOKEN_BUDGET - used - 48;
        if (room > 200) tailKept.unshift(clipTextToTokens(rest[i], room));
        cut = i;
      } else {
        cut = i + 1;
      }
      break;
    }
    used += cost;
    tailKept.unshift(rest[i]);
    cut = i;
  }
  const out: string[] = [...kept];
  if (cut > 0) out.push(CLI_OMIT_MARKER(cut));
  out.push(...tailKept);
  return clipTextToTokens(out.join('\n\n'), CLI_PROMPT_TOKEN_BUDGET + 1000);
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
      timeout: config.timeout ?? 1800000,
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

// Apply the last cached remote catalog at module load (sync, best-effort).
loadCatalogCache();
