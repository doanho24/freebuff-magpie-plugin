/**
 * Freebuff Magpie Plugin
 *
 * Provides OpenAI-compatible chat completions via Freebuff official CLI.
 * Uses PTY wrapper to interact with the TUI safely without API bans.
 */
import { type SessionInfo } from './pty-worker.js';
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
/**
 * Freebuff Plugin for Magpie
 */
export declare class FreebuffPlugin {
    private config;
    private worker;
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
}
export default FreebuffPlugin;
export declare function createFreebuffPlugin(config?: FreebuffConfig): FreebuffPlugin;
//# sourceMappingURL=index.d.ts.map