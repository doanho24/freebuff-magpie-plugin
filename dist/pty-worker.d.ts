/**
 * PTY Worker for Freebuff CLI
 *
 * Manages PTY-based interaction with the official Freebuff CLI while keeping the
 * stdin/stdout JSON contract of freebuff-cli-bridge:
 *   {"type":"reasoning"|"content","text":"..."}
 *   {"type":"result","ok":true,"text":"...","conversationId":"...","error":"","code":""}
 *
 * Backends (in priority order):
 *   1. node-pty  — ConPTY on Windows, openpty/pts on Linux/macOS
 *   2. Bun.spawn({ terminal }) — built-in ConPTY/PTY when running under Bun
 *   3. child_process — portable fallback when no pseudo-terminal is available
 *
 * Features:
 *   - Active session discovery and reuse (~/.config/freebuff-cli-accounts/**\/freebuff-live-*.json)
 *   - Direct PTY streaming response detection + chat-messages.json fallback
 *   - ANSI/CSI/OSC state machine with terminal capability probe responses
 *   - Keepalive (NOP + DSR liveness probe), expiry tracking and warnings
 *   - Error classification, exponential backoff retries, session info parsing
 */
export type PTYBackendKind = 'auto' | 'node-pty' | 'bun' | 'child_process';
export interface PTYWorkerConfig {
    cliPath: string;
    cwd: string;
    model?: string;
    env?: NodeJS.ProcessEnv;
    /** Account email used to scope session discovery. */
    email?: string;
    /** Root containing {email}/projects/*\/chats/*\/freebuff-live-*.json */
    accountsDir?: string;
    /** Bridge config dir containing projects/ and settings.json */
    configDir?: string;
    /** Explicit CLI config dir (account dir); passed as FREEBUFF_CONFIG_DIR */
    accountConfigDir?: string;
    /** Remove expired freebuff-live-*.json files on start/stop (default: true) */
    cleanStaleSessions?: boolean;
    /** Grace period before PTY fallback answer is accepted (default: 2000ms) */
    ptyFallbackGraceMs?: number;
    /** Continue an existing conversation instead of starting a new one. */
    conversationId?: string;
    /** Response deadline in ms (default: 180000). */
    timeout?: number;
    /** Time to wait for CLI ready screen in ms (default: 30000). */
    readyTimeout?: number;
    /** Keepalive interval in ms (default: 30000). */
    keepaliveInterval?: number;
    /** Warn this many ms before session expiry (default: 600000). */
    expiryWarningMs?: number;
    /** Poll interval for chat-messages.json fallback in ms (default: 200). */
    pollInterval?: number;
    /** Quiet window before declaring PTY response complete in ms (default: 250). */
    quietWindowMs?: number;
    /** Retries for retryable failures in runPrompt (default: 2). */
    maxRetries?: number;
    /** Cap on retained raw PTY output (default: 400000 chars). */
    maxBuffer?: number;
    cols?: number;
    rows?: number;
    debug?: boolean;
    backend?: PTYBackendKind;
}
export interface PTYWorkerEvents {
    onOutput?: (data: string) => void;
    onError?: (error: Error) => void;
    onExit?: (code: number | null, signal: string | null) => void;
    onWarning?: (warning: string) => void;
    /** Bridge-compatible streaming/result events. */
    onEvent?: (event: BridgeEvent) => void;
}
export type BridgeEvent = {
    type: 'reasoning' | 'content';
    text: string;
} | {
    type: 'result';
    ok: boolean;
    text: string;
    conversationId: string;
    error: string;
    code: string;
    retryable?: boolean;
};
export type FailureCode = 'session_expired' | 'connection_lost' | 'websocket_closed' | 'stream_ended' | 'auth' | 'quota' | 'user_error' | 'busy' | 'timeout' | 'exit' | 'error';
export interface ClassifiedFailure {
    code: FailureCode;
    reason: string;
    tail: string;
    retryable: boolean;
}
export interface SessionInfo {
    freebucks: number | null;
    timeLeftMs: number | null;
    timeLeftText: string | null;
    dailyResetMs: number | null;
    dailyResetAt: number | null;
    sessionEndsAt: number | null;
    expiresAt: number | null;
    instanceId: string | null;
    ownerPid: number | null;
    conversationId: string | null;
    model: string | null;
    ageMs: number | null;
    warning: string | null;
    matchedPatterns: string[];
}
export interface ActiveSession extends SessionInfo {
    tokenKey: string;
    liveFilePath: string;
    email: string | null;
    updatedAt: number;
    isAlive: boolean;
    isExpired: boolean;
}
export interface RunPromptOptions {
    timeout?: number;
    maxRetries?: number;
    conversationId?: string;
    /** Reset the CLI chat with `/new` before sending this prompt (stateless requests). */
    freshChat?: boolean;
}
export declare class PTYWorkerError extends Error {
    readonly code: FailureCode;
    readonly retryable: boolean;
    constructor(code: FailureCode, message: string, retryable?: boolean);
}
/** Parse strings such as "2h 30m", "2h30m", "1:30:00", "90m", "45s". */
export declare function parseDurationMs(text: string): number | null;
/**
 * Line-oriented ANSI parser. Handles CR overwrite, erase-line/display,
 * alternate screen, cursor visibility, OSC 10/11/12 and DSR probes without
 * letting spinner redraws inflate the accumulated text.
 */
export declare class AnsiParser {
    private maxBuffer;
    private raw;
    private lines;
    private screenLine;
    private savedScreen;
    private state;
    private carriageReturn;
    private seq;
    cursorVisible: boolean | null;
    lastCursorShowAt: number;
    lastDataAt: number;
    lastCprAt: number;
    private pendingProbes;
    constructor(maxBuffer?: number);
    get rawText(): string;
    get cleanText(): string;
    get lineCount(): number;
    getLinesFrom(index: number): string[];
    get tail(): string;
    feed(chunk: string): void;
    private pushLine;
    private handleCsi;
    private handleOsc;
    /** Consume detected terminal capability queries once per CLI session. */
    consumeProbes(): string[];
}
/**
 * Discover active sessions under
 * ~/.config/freebuff-cli-accounts/{email}/projects/*\/chats/*\/freebuff-live-*.json
 * (and account-root freebuff-live-*.json / bridge config dir).
 */
export declare function discoverActiveSessions(options?: {
    email?: string;
    accountsDir?: string;
    configDir?: string;
    expiryWarningMs?: number;
}): ActiveSession[];
/** Parse remaining time / freebucks / daily reset from plain CLI output. */
export declare function parseSessionInfoText(text: string, observedAt?: number): Partial<SessionInfo>;
export declare function classifyFailure(rawText: string, sessionExpired?: boolean): ClassifiedFailure;
export declare function hasLoginPrompt(rawText: string): boolean;
/** Remove expired freebuff-live-*.json files left behind by previous CLI runs. */
export declare function cleanupStaleLiveFiles(options?: {
    email?: string;
    accountsDir?: string;
    configDir?: string;
}): string[];
export declare class PTYWorker {
    private static instances;
    private config;
    private events;
    private backend;
    private parser;
    private isRunning;
    private busy;
    private isAttached;
    private attachedWorker;
    private detachRelay;
    private relayListeners;
    private exitListeners;
    private startedAt;
    private lastActivityAt;
    private lastPromptSentAt;
    private sessionCreatedAt;
    private keepaliveTimer;
    private answeredProbes;
    private dsrPending;
    private keepaliveTicks;
    private warnedExpiry;
    private activeSession;
    private conversationId;
    private sessionInfo;
    private sessionInfoObservedAt;
    private emittedKeys;
    private ptyLineCursor;
    private lastChatDeltaAt;
    private promptCount;
    private waiters;
    constructor(config: PTYWorkerConfig, events?: PTYWorkerEvents);
    /** Return a running in-process worker for an active session, or create one. */
    static getOrCreate(config: PTYWorkerConfig, events?: PTYWorkerEvents): Promise<PTYWorker>;
    /** Subscribe to raw PTY chunks (used when attaching to an existing worker). */
    addOutputListener(listener: (chunk: string) => void): () => void;
    /** Start the CLI, reusing an active session when one exists. */
    start(): Promise<void>;
    /** Resolve the account directory that holds credentials/projects for this CLI. */
    resolveAccountConfigDir(email?: string | null): string | null;
    private spawnBackend;
    private attach;
    private handleData;
    private handleExit;
    private write;
    /** Reply to terminal capability probes so the CLI never hangs waiting. */
    private respondToProbes;
    private updateSessionFromOutput;
    private applyLiveSession;
    private refreshLiveSession;
    private warnIfNearExpiry;
    private startKeepalive;
    private stopKeepalive;
    private keepaliveTick;
    private notifyWaiters;
    private waitForChange;
    /** Send a prompt to the CLI (legacy fire-and-forget API). */
    sendPrompt(prompt: string): Promise<void>;
    /**
     * Deliver a prompt into the TUI input box.
     *
     * The TUI key parser maps CR to "return" and LF to "linefeed":
     *   - CR always submits the input box.
     *   - LF submits too until a return/enter key has been seen once
     *     (internal flag pE$); after that every LF inserts a literal newline.
     *   - Meta+CR (ESC CR) inserts a newline and flips that flag without
     *     submitting.
     * So: prime with ESC CR, then stream the prompt chunked (a single ~280KB
     * write was observed arriving as just the last 4 characters through
     * ConPTY), and finally submit with CR.
     */
    private writePromptText;
    /** Send raw input to the CLI. */
    sendInput(input: string): Promise<void>;
    /** Get current raw output buffer. */
    getOutput(): string;
    /** Clear output buffer. */
    clearOutput(): void;
    /** Check if process is running. */
    isActive(): boolean;
    /** Bridge-compatible session info, parsed from PTY output and live files. */
    getSessionInfo(): SessionInfo;
    /**
     * Send a prompt, stream bridge events, detect completion from PTY + chat
     * files, and retry retryable failures with exponential backoff.
     */
    runPrompt(prompt: string, options?: RunPromptOptions): Promise<Extract<BridgeEvent, {
        type: 'result';
    }>>;
    private backoffDelay;
    private executePromptOnce;
    /** Extract streamed lines and detect completion from PTY output alone. */
    private pollPtyStream;
    /** Graceful stop with /exit, then SIGTERM and Windows process-tree kill. */
    stop(): Promise<void>;
}
export default PTYWorker;
//# sourceMappingURL=pty-worker.d.ts.map