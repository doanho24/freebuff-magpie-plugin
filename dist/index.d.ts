/**
 * Freebuff Magpie Plugin
 *
 * Provides OpenAI-compatible chat completions via Freebuff official CLI.
 * Uses PTY wrapper to interact with the TUI safely without API bans.
 */
import { type SessionInfo } from './pty-worker.js';
import { type MagpieAuthFailed, type MagpieAuthSuccess } from './login.js';
import { type CatalogEntry } from './catalog.js';
export * from './login.js';
export interface FreebuffConfig {
    cliPath?: string;
    model?: string;
    cwd?: string;
    timeout?: number;
    maxRetries?: number;
    heartbeatInterval?: number;
    email?: string;
    accountsDir?: string;
    configDir?: string;
    accountConfigDir?: string;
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
export declare class FreebuffPluginError extends Error {
    readonly code: string;
    readonly retryable: boolean;
    constructor(code: string, message: string, retryable?: boolean);
}
export interface ModelCatalogEntry {
    id: string;
    cliModel: string;
    name: string;
    /** Remote catalog row key (freebuffModelKey). The CLI resolves pricing and
     *  variant from this key; the internal id alone picks the wrong variant. */
    cliKey?: string;
}
export declare const MODEL_CATALOG: ModelCatalogEntry[];
export declare const MODEL_MAP: Record<string, string>;
export interface CatalogRefreshResult {
    refreshed: boolean;
    count: number;
    added: string[];
    removed: string[];
    updatedAt: string;
    error?: string;
}
export declare function applyCatalogEntries(entries: CatalogEntry[]): void;
/** Apply the cached catalog (if any) to the in-memory MODEL_CATALOG. */
export declare function loadCatalogCache(): boolean;
/**
 * Refresh MODEL_CATALOG from the Freebuff remote catalog. Without `force` it
 * only fetches when the cache is missing or older than 12h; failures keep the
 * current catalog unless `force` is set.
 */
export declare function ensureCatalogFresh(options?: {
    accountDir?: string | null;
    token?: string;
    force?: boolean;
    signal?: AbortSignal;
}): Promise<CatalogRefreshResult>;
/** Force a catalog refresh (used by the Magpie card action). */
export declare function refreshCatalogNow(options?: {
    accountDir?: string | null;
    token?: string;
    signal?: AbortSignal;
}): Promise<CatalogRefreshResult>;
export declare const DEFAULT_MODEL = "deepseek/deepseek-v4-flash";
export interface ModelSelection {
    model: string;
    key?: string;
}
/** Resolve a request to the internal CLI id plus its remote catalog key. */
export declare function resolveSelection(requested?: string, fallback?: string): ModelSelection;
/**
 * Resolve a requested model (alias, internal CLI id, "freebuff" or a
 * provider-prefixed id such as "freebuff-magpie/glm-5.3-flash") to the
 * internal CLI model id. Unknown ids fall back to `fallback`.
 */
export declare function resolveModel(requested?: string, fallback?: string): string;
/**
 * Pin the CLI model by writing the account settings.json the CLI reads at
 * startup. freebuffModel holds the internal model id and freebuffModelKey
 * selects the remote catalog variant (pricing/quota). Without a key the CLI
 * resolves by internal id and picks the wrong variant.
 * Returns true when the file was changed.
 */
export declare function applyCliModelSettings(accountDir: string | null | undefined, model: string, key?: string | null): boolean;
export declare function formatMessages(messages: ChatMessage[]): string;
/**
 * Freebuff Plugin for Magpie
 */
export declare class FreebuffPlugin {
    private config;
    private worker;
    private activeModel;
    private activeKey;
    private lastConversationId;
    private listeners;
    private queue;
    private closed;
    constructor(config?: FreebuffConfig);
    /**
     * List available models
     */
    listModels(): Promise<ModelInfo[]>;
    /**
     * Current session info (remaining time, quota, expiry).
     * Reads live session files + PTY-parsed state; no request needed.
     */
    getSessionInfo(): SessionInfo;
    /** Last conversation id returned by the CLI (for --continue). */
    getConversationId(): string | null;
    /**
     * Check if CLI is available
     */
    checkCLI(): Promise<{
        installed: boolean;
        version?: string;
        error?: string;
    }>;
    private workerConfig;
    private ensureWorker;
    /** Serialize CLI interactions — the free tier has a single slot. */
    private enqueue;
    /**
     * Create a chat completion (non-streaming)
     */
    createChatCompletion(request: ChatCompletionRequest): Promise<ChatCompletionResponse>;
    /**
     * Create a streaming chat completion (SSE chunks as `data: ...\n\n`).
     * Streams content/reasoning deltas as they appear in the CLI output.
     */
    createStreamingChatCompletion(request: ChatCompletionRequest): AsyncGenerator<string, void, unknown>;
    /**
     * Cleanup resources
     */
    close(): Promise<void>;
    /** Sign in via browser (official CLI code flow) and store the account credentials. */
    login(options?: {
        open?: boolean;
        pollMs?: number;
        timeoutMs?: number;
    }): Promise<MagpieAuthSuccess | MagpieAuthFailed>;
    /** Remove stored credentials and live session files for this account. */
    logout(): Promise<{
        removed: string[];
    }>;
    /** Run the official `freebuff login` command in a terminal (interactive). */
    loginWithCli(env?: NodeJS.ProcessEnv): Promise<{
        code: number | null;
    }>;
}
export default FreebuffPlugin;
export declare function createFreebuffPlugin(config?: FreebuffConfig): FreebuffPlugin;
//# sourceMappingURL=index.d.ts.map