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
import { spawn, spawnSync } from 'child_process';
import { createRequire } from 'module';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
export class PTYWorkerError extends Error {
    code;
    retryable;
    constructor(code, message, retryable = false) {
        super(message);
        this.name = 'PTYWorkerError';
        this.code = code;
        this.retryable = retryable;
    }
}
// ---------------------------------------------------------------------------
// Constants & regexes
// ---------------------------------------------------------------------------
const DEFAULT_CONFIG = {
    timeout: 180000,
    readyTimeout: 30000,
    keepaliveInterval: 30000,
    expiryWarningMs: 600000,
    pollInterval: 200,
    quietWindowMs: 250,
    maxRetries: 2,
    maxBuffer: 400000,
    cleanStaleSessions: true,
    ptyFallbackGraceMs: 2000,
    cols: 120,
    rows: 40,
    debug: false,
};
const ANSI_RE = /\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const CPR_RE = /\x1b\[(\d+);(\d+)R/;
const READY_RE = /coding task|current task|enter a|session active|what would you like|type your message/i;
const ADMISSION_FAIL_RE = /not enough hours|freebuff\.com\/plans|choose another model/i;
const BOX_ONLY_RE = /^[\s─━═╭╮╯╰┌┐└┘├┤┬┴┼│║▔▁▂▃▄▅▆▇█▓▒░•·]+$/;
const INPUT_PROMPT_RE = /(?:❯|›|>\s|>\s*$|:\s*$|\[y\/n\]|\(y\/n\)|press\s+.*\s+to)/i;
const PROBE_RESPONSES = {
    osc10: '\x1b]10;rgb:ffff/ffff/ffff\x07',
    osc11: '\x1b]11;rgb:1e1e/1e1e/1e1e\x07',
    osc12: '\x1b]12;rgb:ffff/ffff/ffff\x07',
    dsr: '\x1b[1;1R',
};
const SESSION_EXPIRED_HINTS = [
    'session expired',
    'session has ended',
    'session ended after',
    'session ended',
    'session timed out',
    'your session has expired',
    'session is no longer active',
    'session not found',
];
const WEBSOCKET_CLOSED_HINTS = [
    'websocket closed',
    'ws closed',
    'websocket connection closed',
    'socket hang up',
    'close frame',
    '1006',
    '1008',
];
const CONNECTION_LOST_HINTS = [
    'connection lost',
    'connection reset',
    'connection refused',
    'network error',
    'econnreset',
    'etimedout',
    'enotfound',
    'disconnected',
    'failed to connect',
];
const STREAM_ENDED_HINTS = [
    'stream ended',
    'stream closed',
    'stream aborted',
    'premature close',
    'response stream ended',
    'unexpected end of stream',
];
const AUTH_HINTS = [
    'not logged in',
    'please log in',
    'please sign in',
    'sign in to continue',
    'unauthorized',
    'invalid api key',
    'invalid token',
    '401',
];
const QUOTA_HINTS = [
    'out of credits',
    'out of freebucks',
    'not enough freebucks',
    'session limit',
    'rate limit',
    'rate_limited',
    'limit reached',
    'daily limit',
    'ip_capped',
    'quota',
    'try again in',
    'resets at',
    'too many sessions',
    '429',
];
const BUSY_HINTS = ['slot limit', 'another session is active', 'already running', 'bridge is busy'];
const LOGIN_PROMPT_HINTS = [
    'we found an api key but it appears to be invalid',
    'please log in again to continue',
    'press enter to login',
    'press enter to log in',
    'sign in with your account to continue',
];
const UI_CHROME_RE = /^(?:[─━═\-]{3,}|[│║|].*[│║|]|\s*(?:⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏|◐|◓|◑|◒|✓|✗|❯|›|▌|█)\s*)$/;
const STATUS_LINE_RE = /^(?:freebucks|free\s*bucks|balance|daily\s+reset|resets?\s+in|session\s+ends?\s+in|time\s+remaining|\d+(?::\d+)?(?:\s*h(?:ours?)?)?(?:\s*\d+\s*m(?:inutes?)?)?\s*(?:remaining|left)|.*•\s*\d+\s*\/\s*\d+)/i;
const FREEBUCKS_PATTERNS = [
    /freebucks\s*(?:remaining|left|balance)?\s*[:\-=]?\s*(\d+(?:\.\d+)?)/i,
    /free\s*bucks\s*[:\-=]?\s*(\d+(?:\.\d+)?)/i,
    /balance\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*freebucks/i,
];
const TIME_LEFT_PATTERNS = [
    /(\d+(?::\d+)?(?:\s*h(?:ours?)?)?)\s*\/\s*\d+(?::\d+)?(?:\s*h(?:ours?)?)?\s*(?:hours?\s*)?(?:remaining|left)/i,
    /(\d+)\s*h(?:ours?)?\s*(\d+)?\s*m(?:inutes?)?(?:\s*(\d+)\s*s(?:econds?)?)?\s*(?:remaining|left)/i,
    /(\d+)\s*h(?:ours?)?\s*(?:remaining|left)/i,
    /(\d+)\s*m(?:inutes?)?\s*(?:remaining|left)/i,
    /(?:session\s+ends?\s+in|time\s+remaining|remaining\s+time|expires?\s+in|window\s+ends?\s+in)\s*:?\s*([0-9:hm\s]+)/i,
    /(\d{1,2}:\d{2}(?::\d{2})?)\s*(?:remaining|left)/i,
];
const DAILY_RESET_PATTERNS = [
    /(?:daily|quota)\s+reset\s+(?:in|at)\s*:?\s*([0-9:hm\s]+(?:AM|PM)?)/i,
    /resets?\s+(?:in|at)\s*:?\s*([0-9:hm\s]+(?:AM|PM)?)/i,
];
function stripAnsi(text) {
    return String(text).replace(ANSI_RE, '');
}
/**
 * True when scraped PTY text is the TUI echoing our own prompt (wrapped or
 * truncated) rather than a model answer. Prevents the prompt echo from being
 * returned as a successful answer when the CLI actually failed.
 */
function looksLikePromptEcho(answer, prompt) {
    const a = String(answer || '').replace(/\s+/g, '');
    if (a.length < 40)
        return false;
    const p = String(prompt || '').replace(/\s+/g, '');
    if (!p)
        return false;
    if (p.includes(a))
        return true;
    const probe = a.slice(0, Math.min(240, a.length));
    return probe.length >= 60 && p.includes(probe);
}
function debugLog(enabled, message) {
    if (enabled)
        process.stderr.write(`[pty-worker] ${message}\n`);
}
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        // EPERM means the process exists but belongs to another user.
        return err?.code === 'EPERM';
    }
}
function formatDuration(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0)
        return `${h}h ${m}m ${s}s`;
    if (m > 0)
        return `${m}m ${s}s`;
    return `${s}s`;
}
/** Parse strings such as "2h 30m", "2h30m", "1:30:00", "90m", "45s". */
export function parseDurationMs(text) {
    const trimmed = String(text || '').trim().toLowerCase();
    if (!trimmed)
        return null;
    const clock = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
    if (clock) {
        return ((Number(clock[1]) * 3600) + (Number(clock[2]) * 60) + Number(clock[3] || 0)) * 1000;
    }
    let total = 0;
    let matched = false;
    const unitRe = /(\d+(?:\.\d+)?)\s*(h(?:ours?)?|m(?:inutes?)?|s(?:econds?)?)/g;
    let m;
    while ((m = unitRe.exec(trimmed)) !== null) {
        matched = true;
        const value = Number(m[1]);
        const unit = m[2].charAt(0);
        total += value * (unit === 'h' ? 3600000 : unit === 'm' ? 60000 : 1000);
    }
    if (matched)
        return Math.round(total);
    const bare = /^(\d+)$/.exec(trimmed);
    return bare ? Number(bare[1]) * 60000 : null;
}
function emptySessionInfo() {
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
        conversationId: null,
        model: null,
        ageMs: null,
        warning: null,
        matchedPatterns: [],
    };
}
// ---------------------------------------------------------------------------
// ANSI state machine
// ---------------------------------------------------------------------------
/**
 * Line-oriented ANSI parser. Handles CR overwrite, erase-line/display,
 * alternate screen, cursor visibility, OSC 10/11/12 and DSR probes without
 * letting spinner redraws inflate the accumulated text.
 */
export class AnsiParser {
    maxBuffer;
    raw = '';
    lines = [];
    screenLine = '';
    savedScreen = null;
    state = 'normal';
    carriageReturn = false;
    seq = '';
    cursorVisible = null;
    lastCursorShowAt = 0;
    lastDataAt = 0;
    lastCprAt = 0;
    pendingProbes = new Set();
    constructor(maxBuffer = 400000) {
        this.maxBuffer = maxBuffer;
    }
    get rawText() {
        return this.raw;
    }
    get cleanText() {
        return [...this.lines, this.screenLine].join('\n');
    }
    get lineCount() {
        return this.lines.length;
    }
    getLinesFrom(index) {
        return this.lines.slice(Math.max(0, index));
    }
    get tail() {
        return this.cleanText.slice(-500);
    }
    feed(chunk) {
        this.lastDataAt = Date.now();
        this.raw += chunk;
        if (this.raw.length > this.maxBuffer)
            this.raw = this.raw.slice(-this.maxBuffer);
        for (let i = 0; i < chunk.length; i += 1) {
            const ch = chunk[i];
            const code = chunk.charCodeAt(i);
            if (this.state === 'esc') {
                if (ch === '[') {
                    this.state = 'csi';
                    this.seq = '';
                }
                else if (ch === ']') {
                    this.state = 'osc';
                    this.seq = '';
                }
                else if (ch === 'P' || ch === 'X' || ch === '^' || ch === '_') {
                    this.state = 'dcs';
                    this.seq = '';
                }
                else if (ch === '7') {
                    this.savedScreen = { lines: [...this.lines], screenLine: this.screenLine };
                    this.state = 'normal';
                }
                else if (ch === '8' && this.savedScreen) {
                    this.lines = [...this.savedScreen.lines];
                    this.screenLine = this.savedScreen.screenLine;
                    this.state = 'normal';
                }
                else {
                    this.state = 'normal';
                }
                continue;
            }
            if (this.state === 'csi') {
                if (code >= 0x40 && code <= 0x7e) {
                    this.handleCsi(this.seq, ch);
                    this.state = 'normal';
                    this.seq = '';
                }
                else {
                    this.seq += ch;
                }
                continue;
            }
            if (this.state === 'osc') {
                if (ch === '\x07') {
                    this.handleOsc(this.seq);
                    this.state = 'normal';
                    this.seq = '';
                }
                else if (ch === '\x1b' && chunk[i + 1] === '\\') {
                    this.handleOsc(this.seq);
                    i += 1;
                    this.state = 'normal';
                    this.seq = '';
                }
                else {
                    this.seq += ch;
                }
                continue;
            }
            if (this.state === 'dcs') {
                if (ch === '\x1b' && chunk[i + 1] === '\\') {
                    i += 1;
                    this.state = 'normal';
                    this.seq = '';
                }
                continue;
            }
            // normal state
            if (ch === '\x1b') {
                this.state = 'esc';
            }
            else if (ch === '\r') {
                // CR moves to column 0; CRLF ends the line, CR+text overwrites it.
                this.carriageReturn = true;
            }
            else if (ch === '\n') {
                this.pushLine(this.screenLine);
                this.screenLine = '';
                this.carriageReturn = false;
            }
            else if (ch === '\b') {
                this.screenLine = this.screenLine.slice(0, -1);
            }
            else if (ch === '\t') {
                if (this.carriageReturn) {
                    this.screenLine = '';
                    this.carriageReturn = false;
                }
                this.screenLine += '    ';
            }
            else if (code >= 0x20 && code !== 0x7f) {
                if (this.carriageReturn) {
                    this.screenLine = '';
                    this.carriageReturn = false;
                }
                this.screenLine += ch;
            }
        }
        if (CPR_RE.test(chunk))
            this.lastCprAt = Date.now();
    }
    pushLine(line) {
        this.lines.push(line);
        if (this.lines.length > 600)
            this.lines.splice(0, this.lines.length - 600);
    }
    handleCsi(params, final) {
        const numeric = params.replace(/[?><=!]/g, '');
        switch (final) {
            case 'h':
                if (params === '?25') {
                    this.cursorVisible = true;
                    this.lastCursorShowAt = Date.now();
                }
                else if (params === '?1049' || params === '?47') {
                    this.savedScreen = { lines: [...this.lines], screenLine: this.screenLine };
                    this.lines = [];
                    this.screenLine = '';
                }
                break;
            case 'l':
                if (params === '?25')
                    this.cursorVisible = false;
                else if (params === '?1049' || params === '?47') {
                    if (this.savedScreen) {
                        this.lines = [...this.savedScreen.lines];
                        this.screenLine = this.savedScreen.screenLine;
                        this.savedScreen = null;
                    }
                }
                break;
            case 'K':
                // Erase in line (0=to end, 1=from start, 2=whole line).
                if (!numeric || numeric === '0' || numeric === '2')
                    this.screenLine = '';
                else if (numeric === '1')
                    this.screenLine = '';
                break;
            case 'J':
                if (numeric === '2' || numeric === '3') {
                    this.lines = [];
                    this.screenLine = '';
                }
                break;
            case 'n':
                if (numeric === '6')
                    this.pendingProbes.add('dsr');
                break;
            case 'G':
            case 'H':
            case 'f':
                // Cursor positioning: treat as start of a new line for TUI redraws.
                if (numeric && numeric !== '1') {
                    this.screenLine = '';
                    this.carriageReturn = false;
                }
                break;
            default:
                break;
        }
    }
    handleOsc(seq) {
        if (/^\d+;(\?|)/.test(seq) && seq.includes('?')) {
            const code = seq.split(';')[0];
            if (code === '10')
                this.pendingProbes.add('osc10');
            else if (code === '11')
                this.pendingProbes.add('osc11');
            else if (code === '12')
                this.pendingProbes.add('osc12');
        }
    }
    /** Consume detected terminal capability queries once per CLI session. */
    consumeProbes() {
        const found = [...this.pendingProbes];
        this.pendingProbes.clear();
        return found;
    }
}
// ---------------------------------------------------------------------------
// Session discovery & persistence
// ---------------------------------------------------------------------------
function defaultAccountsDir() {
    return path.join(os.homedir(), '.config', 'freebuff-cli-accounts');
}
function defaultConfigDir() {
    return path.join(os.homedir(), '.config', 'manicode');
}
function resolveChatRoot(accountsDir, configDir, email) {
    const roots = [];
    const accountRoot = email ? path.join(accountsDir, email) : accountsDir;
    roots.push(path.join(accountRoot, 'projects'));
    if (!email)
        roots.push(path.join(configDir, 'projects'));
    return [...new Set(roots)];
}
function candidateLiveFiles(accountsDir, configDir, email) {
    const out = new Set();
    const accountRoots = email ? [path.join(accountsDir, email)] : [accountsDir];
    for (const base of accountRoots) {
        if (!fs.existsSync(base))
            continue;
        let entries;
        try {
            entries = fs.readdirSync(base, { withFileTypes: true });
        }
        catch {
            continue;
        }
        for (const entry of entries) {
            if (!entry.isDirectory())
                continue;
            const accountDir = path.join(base, entry.name);
            // Account root live files (observed layout: freebuff-live-<pid>.json).
            scanLiveJson(accountDir, (file) => out.add(file), 1);
            // Project chat live files: projects/*/chats/*/freebuff-live-*.json
            const projects = path.join(accountDir, 'projects');
            if (fs.existsSync(projects)) {
                for (const project of safeReadDir(projects)) {
                    const chats = path.join(projects, project, 'chats');
                    for (const chat of safeReadDir(chats)) {
                        scanLiveJson(path.join(chats, chat), (file) => out.add(file), 1);
                    }
                }
            }
        }
    }
    // Bridge's own config directory may hold projects/*/chats/*/freebuff-live-*.json.
    const bridgeProjects = path.join(configDir, 'projects');
    if (fs.existsSync(bridgeProjects)) {
        for (const project of safeReadDir(bridgeProjects)) {
            const chats = path.join(bridgeProjects, project, 'chats');
            for (const chat of safeReadDir(chats)) {
                scanLiveJson(path.join(chats, chat), (file) => out.add(file), 1);
            }
        }
    }
    return [...out].sort();
}
function safeReadDir(dir) {
    if (!fs.existsSync(dir))
        return [];
    try {
        return fs.readdirSync(dir);
    }
    catch {
        return [];
    }
}
function scanLiveJson(dir, collect, depth) {
    if (depth < 0 || !fs.existsSync(dir))
        return;
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    }
    catch {
        return;
    }
    for (const entry of entries) {
        if (entry.isFile() && /^freebuff-live-.*\.json$/.test(entry.name)) {
            collect(path.join(dir, entry.name));
        }
        else if (entry.isDirectory() && depth > 0) {
            scanLiveJson(path.join(dir, entry.name), collect, depth - 1);
        }
    }
}
function parseLiveFile(filePath, now, expiryWarningMs) {
    try {
        const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (!data || typeof data !== 'object')
            return null;
        const stat = fs.statSync(filePath);
        const expiresAt = Number.isFinite(Number(data.expiresAt)) ? Number(data.expiresAt) : null;
        const ownerPid = Number.isInteger(Number(data.ownerPid)) ? Number(data.ownerPid) : null;
        const createdAt = Number.isFinite(Number(data.createdAt)) ? Number(data.createdAt) : null;
        const updatedAt = Number(stat.mtimeMs) || now;
        const isExpired = expiresAt !== null ? expiresAt <= now : now - updatedAt > 2 * 3600000;
        const pidAlive = ownerPid !== null ? isPidAlive(ownerPid) : null;
        // A live file is reusable when its window has not expired and its owner is
        // either unknown/alive; a dead ownerPid marks the file as stale.
        const isAlive = !isExpired && pidAlive !== false;
        const timeLeftMs = expiresAt !== null ? Math.max(0, expiresAt - now) : null;
        const ageMs = createdAt !== null ? now - createdAt : now - updatedAt;
        const parts = filePath.split(path.sep);
        const chatsIdx = parts.lastIndexOf('chats');
        const conversationId = chatsIdx >= 0 && parts[chatsIdx + 1] ? parts[chatsIdx + 1] : null;
        const accountIdx = parts.findIndex((p) => p.includes('@'));
        const email = accountIdx >= 0 ? parts[accountIdx] : null;
        let warning = null;
        if (isExpired)
            warning = 'Freebuff session has expired';
        else if (timeLeftMs !== null && timeLeftMs <= expiryWarningMs) {
            warning = `Freebuff session expires in ${formatDuration(timeLeftMs)}`;
        }
        return {
            freebucks: null,
            timeLeftMs,
            timeLeftText: timeLeftMs !== null ? formatDuration(timeLeftMs) : null,
            dailyResetMs: null,
            dailyResetAt: null,
            sessionEndsAt: expiresAt,
            expiresAt,
            instanceId: typeof data.instanceId === 'string' ? data.instanceId : null,
            ownerPid,
            conversationId,
            model: typeof data.model === 'string' ? data.model : null,
            ageMs,
            warning,
            matchedPatterns: [],
            tokenKey: typeof data.tokenKey === 'string' ? data.tokenKey : '',
            liveFilePath: filePath,
            email,
            updatedAt,
            isAlive,
            isExpired,
        };
    }
    catch {
        return null;
    }
}
/**
 * Discover active sessions under
 * ~/.config/freebuff-cli-accounts/{email}/projects/*\/chats/*\/freebuff-live-*.json
 * (and account-root freebuff-live-*.json / bridge config dir).
 */
export function discoverActiveSessions(options = {}) {
    const accountsDir = options.accountsDir || defaultAccountsDir();
    const configDir = options.configDir || defaultConfigDir();
    const now = Date.now();
    const warningMs = options.expiryWarningMs ?? DEFAULT_CONFIG.expiryWarningMs;
    return candidateLiveFiles(accountsDir, configDir, options.email)
        .map((file) => parseLiveFile(file, now, warningMs))
        .filter((s) => s !== null)
        .sort((a, b) => b.updatedAt - a.updatedAt);
}
/** Parse remaining time / freebucks / daily reset from plain CLI output. */
export function parseSessionInfoText(text, observedAt = Date.now()) {
    const clean = stripAnsi(text);
    const info = { matchedPatterns: [] };
    for (const re of FREEBUCKS_PATTERNS) {
        const m = re.exec(clean);
        if (m) {
            info.freebucks = Number(m[1]);
            info.matchedPatterns.push(`freebucks:${m[0]}`);
            break;
        }
    }
    for (const re of TIME_LEFT_PATTERNS) {
        const m = re.exec(clean);
        if (!m)
            continue;
        // Never interpret a per-model usage ratio such as "12/14" as a duration.
        if (/\b\d+\s*\/\s*\d+\b/.test(m[0]) && !/h(?:ours?)?\s*remaining|h(?:ours?)?\s*left/i.test(m[0]))
            continue;
        const candidate = m.length > 2 && m[2] !== undefined
            ? `${m[1]}h ${m[2] || 0}m${m[3] ? ` ${m[3]}s` : ''}`
            : m[1];
        const ms = parseDurationMs(candidate);
        if (ms !== null) {
            info.timeLeftMs = ms;
            info.timeLeftText = formatDuration(ms);
            info.sessionEndsAt = observedAt + ms;
            info.matchedPatterns.push(`timeLeft:${m[0]}`);
            break;
        }
    }
    for (const re of DAILY_RESET_PATTERNS) {
        const m = re.exec(clean);
        if (!m)
            continue;
        const raw = m[1].trim();
        if (/\d/.test(raw)) {
            const ms = parseDurationMs(raw);
            if (ms !== null) {
                info.dailyResetMs = ms;
                info.dailyResetAt = observedAt + ms;
                info.matchedPatterns.push(`dailyReset:${m[0]}`);
                break;
            }
        }
        const clock = /^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i.exec(raw);
        if (clock) {
            let hours = Number(clock[1]);
            const ampm = clock[3]?.toUpperCase();
            if (ampm === 'PM' && hours < 12)
                hours += 12;
            if (ampm === 'AM' && hours === 12)
                hours = 0;
            const d = new Date(observedAt);
            d.setHours(hours, Number(clock[2]), 0, 0);
            if (d.getTime() <= observedAt)
                d.setDate(d.getDate() + 1);
            info.dailyResetAt = d.getTime();
            info.dailyResetMs = d.getTime() - observedAt;
            info.matchedPatterns.push(`dailyReset:${m[0]}`);
            break;
        }
    }
    return info;
}
// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------
export function classifyFailure(rawText, sessionExpired = false) {
    const clean = stripAnsi(rawText);
    const lower = clean.toLowerCase();
    const tail = clean.slice(-500).trim();
    const has = (hints) => hints.some((hint) => lower.includes(hint));
    if (has(LOGIN_PROMPT_HINTS)) {
        return { code: 'auth', reason: 'Freebuff CLI reported an invalid API key / login prompt', tail, retryable: false };
    }
    if (sessionExpired || has(SESSION_EXPIRED_HINTS)) {
        return { code: 'session_expired', reason: 'Freebuff session expired', tail, retryable: false };
    }
    if (has(WEBSOCKET_CLOSED_HINTS)) {
        return { code: 'websocket_closed', reason: 'CLI websocket closed', tail, retryable: true };
    }
    if (has(CONNECTION_LOST_HINTS)) {
        return { code: 'connection_lost', reason: 'CLI lost connection', tail, retryable: true };
    }
    if (has(STREAM_ENDED_HINTS)) {
        return { code: 'stream_ended', reason: 'CLI response stream ended prematurely', tail, retryable: true };
    }
    if (has(AUTH_HINTS)) {
        return { code: 'auth', reason: 'Freebuff CLI reported a sign-in error', tail, retryable: false };
    }
    if (has(QUOTA_HINTS)) {
        return { code: 'quota', reason: 'Freebuff CLI reported a quota/limit error', tail, retryable: false };
    }
    if (has(BUSY_HINTS)) {
        return { code: 'busy', reason: 'Freebuff CLI slot is busy', tail, retryable: true };
    }
    return { code: 'error', reason: 'Freebuff CLI did not return an answer', tail, retryable: false };
}
export function hasLoginPrompt(rawText) {
    const lower = stripAnsi(rawText).toLowerCase();
    return LOGIN_PROMPT_HINTS.some((hint) => lower.includes(hint));
}
/** Remove expired freebuff-live-*.json files left behind by previous CLI runs. */
export function cleanupStaleLiveFiles(options = {}) {
    const accountsDir = options.accountsDir || defaultAccountsDir();
    const configDir = options.configDir || defaultConfigDir();
    const now = Date.now();
    const removed = [];
    for (const file of candidateLiveFiles(accountsDir, configDir, options.email)) {
        const session = parseLiveFile(file, now, 0);
        if (!session || !session.isExpired)
            continue;
        if (session.ownerPid !== null && isPidAlive(session.ownerPid))
            continue;
        try {
            fs.unlinkSync(file);
            removed.push(file);
        }
        catch {
            // file disappeared concurrently
        }
    }
    return removed;
}
function createNodePtyBackend(cliPath, args, env, cwd, cols, rows, onData, onExit) {
    const require = createRequire(import.meta.url);
    const nodePty = require('node-pty');
    const isWindows = os.platform() === 'win32';
    const pty = nodePty.spawn(cliPath, args, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd,
        env,
        encoding: 'utf8',
        ...(isWindows ? { useConpty: true } : {}),
    });
    pty.onData(onData);
    pty.onExit((event) => onExit(event.exitCode, event.signal ? String(event.signal) : null));
    return {
        kind: 'node-pty',
        pid: pty.pid,
        write: (data) => pty.write(data),
        resize: (c, r) => pty.resize(c, r),
        kill: (signal) => {
            try {
                if (os.platform() === 'win32')
                    pty.kill();
                else
                    pty.kill(signal || 'SIGHUP');
            }
            catch {
                // already exited
            }
        },
    };
}
function createBunBackend(cliPath, args, env, cwd, cols, rows, onData, onExit) {
    const bun = globalThis.Bun;
    if (!bun || typeof bun.spawn !== 'function')
        throw new Error('Bun runtime is not available');
    const decoder = new TextDecoder();
    let terminalRef = null;
    const proc = bun.spawn([cliPath, ...args], {
        cwd,
        env,
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
        terminal: {
            cols,
            rows,
            data(terminal, data) {
                terminalRef = terminal;
                onData(decoder.decode(data));
            },
        },
    });
    let exited = false;
    void Promise.resolve(proc.exited).then((code) => {
        if (!exited) {
            exited = true;
            onExit(code, null);
        }
    }).catch(() => { });
    return {
        kind: 'bun',
        pid: typeof proc.pid === 'number' ? proc.pid : undefined,
        write: (data) => {
            if (!terminalRef)
                throw new Error('Bun terminal is not ready');
            terminalRef.write(data);
        },
        resize: () => { },
        kill: () => {
            try {
                proc.kill();
            }
            catch { /* already exited */ }
        },
    };
}
function createChildProcessBackend(cliPath, args, env, cwd, onData, onExit) {
    const isWindows = os.platform() === 'win32';
    const child = spawn(cliPath, args, {
        cwd,
        shell: isWindows,
        env,
        windowsHide: true,
    });
    child.stdout?.on('data', (buf) => onData(buf.toString('utf8')));
    child.stderr?.on('data', (buf) => onData(buf.toString('utf8')));
    child.on('error', (err) => {
        onData(`\r\n${err.message}\r\n`);
        onExit(-1, null);
    });
    child.on('exit', (code, signal) => onExit(code, signal));
    return {
        kind: 'child_process',
        pid: child.pid,
        write: (data) => { child.stdin?.write(data); },
        resize: () => { },
        kill: () => {
            try {
                child.kill('SIGTERM');
            }
            catch { /* already exited */ }
            if (isWindows && child.pid) {
                try {
                    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
                }
                catch { /* ignore */ }
            }
        },
    };
}
// ---------------------------------------------------------------------------
// chat-messages.json helpers (bridge-compatible fallback)
// ---------------------------------------------------------------------------
function listChatFiles(roots) {
    const out = new Set();
    for (const projects of roots) {
        if (!fs.existsSync(projects))
            continue;
        for (const project of safeReadDir(projects)) {
            const chats = path.join(projects, project, 'chats');
            for (const chat of safeReadDir(chats)) {
                const file = path.join(chats, chat, 'chat-messages.json');
                if (fs.existsSync(file))
                    out.add(file);
            }
        }
    }
    return [...out].sort();
}
function chatFileSignature(file) {
    try {
        const stat = fs.statSync(file);
        return `${stat.size}:${stat.mtimeMs}`;
    }
    catch {
        return '';
    }
}
function snapshotChatFiles(roots) {
    const snap = new Map();
    for (const file of listChatFiles(roots))
        snap.set(file, chatFileSignature(file));
    return snap;
}
function readChatAnswer(files, prompt, emitted) {
    const out = { answer: '', conversationId: '', userSeen: false, error: '', truncated: 0, deltas: [] };
    const want = prompt.replace(/\r\n/g, '\n');
    for (const file of files) {
        let messages;
        try {
            const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!Array.isArray(parsed))
                continue;
            messages = parsed;
        }
        catch {
            continue;
        }
        let userIndex = -1;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            const m = messages[i];
            if (m?.variant !== 'user')
                continue;
            const content = typeof m?.content === 'string' ? m.content : '';
            const got = content.replace(/\r\n/g, '\n');
            if (got === want) {
                userIndex = i;
                break;
            }
            // The CLI recorded only a suffix of what we sent: the TUI input was cut
            // off (seen with a ~280KB single PTY write arriving as "der>").
            if (got && want.length > got.length && want.endsWith(got)) {
                out.truncated = content.length;
                out.conversationId = path.basename(path.dirname(file));
                return out;
            }
        }
        if (userIndex < 0)
            continue;
        out.userSeen = true;
        for (const message of messages.slice(userIndex + 1)) {
            if (message?.variant !== 'ai')
                continue;
            const identifier = String(message.id || path.basename(file));
            const blocks = Array.isArray(message.blocks) ? message.blocks : [];
            // Surface CLI userError (e.g. context-size-guard.ts:45) immediately so
            // the bridge does not hang until timeout.
            const userError = typeof message.userError === 'string' ? message.userError.trim() : '';
            const errorMessage = typeof message.error === 'string' ? message.error.trim() : '';
            const blockError = blocks.find((b) => b && b.type === 'error' && String(b.content || '').trim());
            if (userError || errorMessage || blockError) {
                out.error = userError || errorMessage || String(blockError.content).trim();
                out.conversationId = path.basename(path.dirname(file));
                return out;
            }
            blocks.forEach((block, position) => {
                if (!block || block.type !== 'text')
                    return;
                const key = `${identifier}|${position}|${block.textType || ''}`;
                const text = String(block.content || '');
                const sent = emitted.get(key) || 0;
                if (text.length > sent) {
                    emitted.set(key, text.length);
                    const type = block.textType === 'reasoning' ? 'reasoning' : 'content';
                    out.deltas.push({ type, text: text.slice(sent) });
                }
            });
            if (!message.isComplete)
                continue;
            const visible = blocks
                .filter((b) => b && b.type === 'text' && b.textType !== 'reasoning' && String(b.content || '').trim())
                .map((b) => String(b.content || ''))
                .join('')
                .trim();
            const fallback = blocks
                .filter((b) => b && b.type === 'text')
                .map((b) => String(b.content || ''))
                .join('')
                .trim();
            out.answer = visible || fallback;
            if (out.answer) {
                out.conversationId = path.basename(path.dirname(file));
                return out;
            }
        }
    }
    return out;
}
// ---------------------------------------------------------------------------
// PTYWorker
// ---------------------------------------------------------------------------
export class PTYWorker {
    static instances = new Map();
    config;
    events;
    backend = null;
    parser;
    isRunning = false;
    busy = false;
    isAttached = false;
    attachedWorker = null;
    detachRelay = null;
    relayListeners = new Set();
    exitListeners = new Set();
    startedAt = 0;
    lastActivityAt = 0;
    lastPromptSentAt = 0;
    sessionCreatedAt = null;
    keepaliveTimer = null;
    answeredProbes = new Set();
    dsrPending = false;
    keepaliveTicks = 0;
    warnedExpiry = false;
    activeSession = null;
    conversationId = null;
    sessionInfo = emptySessionInfo();
    sessionInfoObservedAt = 0;
    emittedKeys = new Map();
    ptyLineCursor = 0;
    lastChatDeltaAt = 0;
    promptCount = 0;
    waiters = new Set();
    constructor(config, events = {}) {
        this.config = {
            ...DEFAULT_CONFIG,
            cliPath: config.cliPath,
            cwd: config.cwd,
            env: config.env,
            email: config.email,
            accountsDir: config.accountsDir || defaultAccountsDir(),
            configDir: config.configDir || defaultConfigDir(),
            accountConfigDir: config.accountConfigDir,
            conversationId: config.conversationId,
            model: config.model,
            backend: config.backend || 'auto',
            timeout: config.timeout ?? DEFAULT_CONFIG.timeout,
            readyTimeout: config.readyTimeout ?? DEFAULT_CONFIG.readyTimeout,
            keepaliveInterval: config.keepaliveInterval ?? DEFAULT_CONFIG.keepaliveInterval,
            expiryWarningMs: config.expiryWarningMs ?? DEFAULT_CONFIG.expiryWarningMs,
            pollInterval: config.pollInterval ?? DEFAULT_CONFIG.pollInterval,
            quietWindowMs: config.quietWindowMs ?? DEFAULT_CONFIG.quietWindowMs,
            maxRetries: config.maxRetries ?? DEFAULT_CONFIG.maxRetries,
            maxBuffer: config.maxBuffer ?? DEFAULT_CONFIG.maxBuffer,
            cleanStaleSessions: config.cleanStaleSessions ?? DEFAULT_CONFIG.cleanStaleSessions,
            ptyFallbackGraceMs: config.ptyFallbackGraceMs ?? DEFAULT_CONFIG.ptyFallbackGraceMs,
            cols: config.cols ?? DEFAULT_CONFIG.cols,
            rows: config.rows ?? DEFAULT_CONFIG.rows,
            debug: config.debug ?? DEFAULT_CONFIG.debug,
        };
        this.events = events;
        this.parser = new AnsiParser(this.config.maxBuffer);
    }
    /** Return a running in-process worker for an active session, or create one. */
    static async getOrCreate(config, events = {}) {
        const sessions = discoverActiveSessions({
            email: config.email,
            accountsDir: config.accountsDir,
            configDir: config.configDir,
            expiryWarningMs: config.expiryWarningMs,
        });
        const active = sessions.find((s) => s.isAlive && s.instanceId);
        if (active?.instanceId) {
            const existing = PTYWorker.instances.get(active.instanceId);
            if (existing?.isActive())
                return existing;
        }
        const worker = new PTYWorker(config, events);
        await worker.start();
        return worker;
    }
    /** Subscribe to raw PTY chunks (used when attaching to an existing worker). */
    addOutputListener(listener) {
        this.relayListeners.add(listener);
        return () => this.relayListeners.delete(listener);
    }
    /** Start the CLI, reusing an active session when one exists. */
    async start() {
        if (this.isRunning)
            throw new Error('PTY worker is already running');
        if (this.config.cleanStaleSessions) {
            const removed = cleanupStaleLiveFiles({
                email: this.config.email,
                accountsDir: this.config.accountsDir,
                configDir: this.config.configDir,
            });
            for (const file of removed)
                debugLog(this.config.debug, `removed stale live session ${file}`);
        }
        const sessions = discoverActiveSessions({
            email: this.config.email,
            accountsDir: this.config.accountsDir,
            configDir: this.config.configDir,
            expiryWarningMs: this.config.expiryWarningMs,
        });
        const active = sessions.find((s) => s.isAlive && s.instanceId);
        this.activeSession = active || null;
        this.conversationId = this.config.conversationId
            || (active?.conversationId ?? null)
            || (active?.instanceId ?? null);
        this.startedAt = Date.now();
        this.lastActivityAt = this.startedAt;
        this.warnedExpiry = false;
        this.answeredProbes.clear();
        this.emittedKeys.clear();
        this.promptCount = 0;
        if (active) {
            this.applyLiveSession(active);
            // Reuse the in-process PTY when the active CLI is owned by this process.
            const existing = active.instanceId ? PTYWorker.instances.get(active.instanceId) : undefined;
            if (existing && existing.isActive() && existing !== this) {
                this.attach(existing);
                return;
            }
            // Another process owns the live CLI session. Free tier allows one slot;
            // broadcasting a fresh CLI would evict or conflict with it.
            if (active.ownerPid !== null && isPidAlive(active.ownerPid) && active.ownerPid !== process.pid) {
                throw new PTYWorkerError('busy', `Active Freebuff CLI session ${active.instanceId} is owned by PID ${active.ownerPid}; attach to it or wait for it to exit`, true);
            }
        }
        const args = ['--cwd', this.config.cwd, '--trust-agents'];
        if (this.conversationId)
            args.push('--continue', this.conversationId);
        const accountConfigDir = this.resolveAccountConfigDir(active?.email || null);
        const env = {
            ...process.env,
            ...this.config.env,
            TERM: 'xterm-256color',
            COLORTERM: 'truecolor',
            COLUMNS: String(this.config.cols),
            LINES: String(this.config.rows),
        };
        // Without FREEBUFF_CONFIG_DIR pointing at the account directory, the CLI
        // picks up a stale/global API key and blocks on "Press ENTER to login...".
        if (accountConfigDir)
            env.FREEBUFF_CONFIG_DIR = accountConfigDir;
        delete env.CODEBUFF_LAUNCHER_PID;
        delete env.CODEBUFF_LAUNCHER_VERSION;
        this.backend = await this.spawnBackend(args, env);
        this.isRunning = true;
        if (this.activeSession?.instanceId) {
            PTYWorker.instances.set(this.activeSession.instanceId, this);
        }
        // Wait for ready screen (cursor visible or known UI text); fall back to
        // typing anyway after readyTimeout so UI text changes cannot deadlock us.
        const readyDeadline = Date.now() + this.config.readyTimeout;
        while (Date.now() < readyDeadline && this.isRunning) {
            if (hasLoginPrompt(this.parser.rawText)) {
                const failure = classifyFailure(this.parser.rawText);
                this.backend?.kill('SIGTERM');
                this.isRunning = false;
                this.stopKeepalive();
                if (this.activeSession?.instanceId)
                    PTYWorker.instances.delete(this.activeSession.instanceId);
                throw new PTYWorkerError('auth', failure.tail || failure.reason, false);
            }
            // The CLI emits cursor-show long before the TUI is interactive
            // (measured ~220ms vs ~2s for the input box), so cursor visibility alone
            // is not enough: require the ready UI text, or a settled cursor after
            // a short grace period.
            // The TUI repaints with cursor addressing, so the reconstructed
            // cleanText tail often misses the placeholder; match the raw stream.
            const readyText = READY_RE.test(this.parser.rawText.slice(-4000));
            const settled = this.parser.cursorVisible === true && Date.now() - this.startedAt >= 2500;
            if (readyText || settled)
                break;
            await sleep(150);
        }
        if (!this.isRunning) {
            throw new PTYWorkerError('exit', 'Freebuff CLI exited during startup');
        }
        debugLog(this.config.debug, `ready after ${Date.now() - this.startedAt}ms (backend=${this.backend.kind}, pid=${this.backend.pid})`);
        this.startKeepalive();
        this.warnIfNearExpiry();
    }
    /** Resolve the account directory that holds credentials/projects for this CLI. */
    resolveAccountConfigDir(email) {
        if (this.config.accountConfigDir)
            return this.config.accountConfigDir;
        const targetEmail = email || this.config.email;
        if (targetEmail) {
            const dir = path.join(this.config.accountsDir, targetEmail);
            if (fs.existsSync(dir))
                return dir;
        }
        const entries = safeReadDir(this.config.accountsDir).filter((e) => e.includes('@'));
        if (entries.length) {
            const dir = path.join(this.config.accountsDir, entries[0]);
            if (fs.existsSync(dir))
                return dir;
        }
        return process.env.FREEBUFF_CONFIG_DIR || null;
    }
    async spawnBackend(args, env) {
        const onData = (chunk) => this.handleData(chunk);
        const onExit = (code, signal) => this.handleExit(code, signal);
        const order = this.config.backend === 'auto'
            ? ['node-pty', 'bun', 'child_process']
            : [this.config.backend];
        const errors = [];
        for (const kind of order) {
            try {
                if (kind === 'node-pty') {
                    return createNodePtyBackend(this.config.cliPath, args, env, this.config.cwd, this.config.cols, this.config.rows, onData, onExit);
                }
                if (kind === 'bun') {
                    return createBunBackend(this.config.cliPath, args, env, this.config.cwd, this.config.cols, this.config.rows, onData, onExit);
                }
                return createChildProcessBackend(this.config.cliPath, args, env, this.config.cwd, onData, onExit);
            }
            catch (err) {
                errors.push(`${kind}: ${err.message}`);
            }
        }
        throw new Error(`Failed to spawn PTY backend (${errors.join('; ')})`);
    }
    attach(existing) {
        this.attachedWorker = existing;
        this.isAttached = true;
        this.isRunning = true;
        this.sessionInfo = existing.getSessionInfo();
        this.detachRelay = existing.addOutputListener((chunk) => {
            this.parser.feed(chunk);
            this.events.onOutput?.(chunk);
            this.notifyWaiters();
        });
        debugLog(this.config.debug, `reused in-process PTY session ${this.activeSession?.instanceId}`);
    }
    handleData(chunk) {
        this.parser.feed(chunk);
        this.lastActivityAt = Date.now();
        for (const listener of this.relayListeners)
            listener(chunk);
        this.events.onOutput?.(chunk);
        this.respondToProbes();
        this.updateSessionFromOutput();
        this.notifyWaiters();
    }
    handleExit(code, signal) {
        if (!this.isRunning)
            return;
        this.isRunning = false;
        this.busy = false;
        this.stopKeepalive();
        if (this.activeSession?.instanceId)
            PTYWorker.instances.delete(this.activeSession.instanceId);
        for (const listener of this.exitListeners)
            listener(code, signal);
        this.events.onExit?.(code, signal);
        this.notifyWaiters();
    }
    write(data) {
        const target = this.attachedWorker || this;
        const backend = target.backend;
        if (!backend)
            throw new Error('PTY worker is not running');
        backend.write(data);
    }
    /** Reply to terminal capability probes so the CLI never hangs waiting. */
    respondToProbes() {
        const probes = this.parser.consumeProbes();
        for (const probe of probes) {
            if (this.answeredProbes.has(probe))
                continue;
            const response = PROBE_RESPONSES[probe];
            if (!response)
                continue;
            this.answeredProbes.add(probe);
            try {
                this.write(response);
                debugLog(this.config.debug, `answered terminal probe ${probe}`);
            }
            catch (err) {
                debugLog(this.config.debug, `probe ${probe} write failed: ${err.message}`);
            }
        }
        if (this.dsrPending && this.parser.lastCprAt >= this.lastActivityAt - 50) {
            this.dsrPending = false;
        }
    }
    updateSessionFromOutput() {
        const parsed = parseSessionInfoText(this.parser.rawText, Date.now());
        const hasValues = parsed.freebucks !== null || parsed.timeLeftMs !== null || parsed.dailyResetMs !== null;
        if (!hasValues)
            return;
        // Live JSON expiresAt is authoritative; UI text (help overlay, "12/14"
        // usage counters) must never override it.
        const liveExpiresAt = this.sessionInfo.expiresAt;
        this.sessionInfo = {
            ...this.sessionInfo,
            ...parsed,
            ...(liveExpiresAt !== null ? {
                expiresAt: liveExpiresAt,
                sessionEndsAt: liveExpiresAt,
                timeLeftMs: Math.max(0, liveExpiresAt - Date.now()),
                timeLeftText: formatDuration(Math.max(0, liveExpiresAt - Date.now())),
            } : {}),
            matchedPatterns: [...new Set([...this.sessionInfo.matchedPatterns, ...(parsed.matchedPatterns || [])])].slice(-20),
        };
        this.sessionInfoObservedAt = Date.now();
    }
    applyLiveSession(session) {
        if (session.expiresAt !== null && session.ageMs !== null) {
            this.sessionCreatedAt = session.expiresAt - session.ageMs;
        }
        this.sessionInfo = {
            freebucks: this.sessionInfo.freebucks,
            timeLeftMs: session.timeLeftMs,
            timeLeftText: session.timeLeftText,
            dailyResetMs: this.sessionInfo.dailyResetMs,
            dailyResetAt: this.sessionInfo.dailyResetAt,
            sessionEndsAt: session.sessionEndsAt,
            expiresAt: session.expiresAt,
            instanceId: session.instanceId,
            ownerPid: session.ownerPid,
            conversationId: session.conversationId,
            model: session.model,
            ageMs: session.ageMs,
            warning: session.warning,
            matchedPatterns: this.sessionInfo.matchedPatterns,
        };
        this.sessionInfoObservedAt = Date.now();
    }
    refreshLiveSession() {
        const sessions = discoverActiveSessions({
            email: this.config.email,
            accountsDir: this.config.accountsDir,
            configDir: this.config.configDir,
            expiryWarningMs: this.config.expiryWarningMs,
        });
        const match = sessions.find((s) => this.activeSession
            ? s.liveFilePath === this.activeSession.liveFilePath || (s.instanceId && s.instanceId === this.activeSession.instanceId)
            : true) || sessions[0] || null;
        this.activeSession = match;
        if (match)
            this.applyLiveSession(match);
    }
    warnIfNearExpiry() {
        const info = this.getSessionInfo();
        const expired = info.expiresAt !== null && info.expiresAt <= Date.now();
        const nearExpiry = info.timeLeftMs !== null && info.timeLeftMs <= this.config.expiryWarningMs;
        const lowFreebucks = info.freebucks !== null && info.freebucks <= 5;
        let warning = null;
        if (expired)
            warning = 'Freebuff session has expired; restart the CLI to get a fresh window';
        else if (nearExpiry)
            warning = `Freebuff session expires in ${formatDuration(info.timeLeftMs)}`;
        else if (lowFreebucks)
            warning = `Low freebucks remaining: ${info.freebucks}`;
        this.sessionInfo.warning = warning;
        if (warning && !this.warnedExpiry) {
            this.warnedExpiry = true;
            this.events.onWarning?.(warning);
            debugLog(this.config.debug, `warning: ${warning}`);
        }
    }
    startKeepalive() {
        if (this.keepaliveTimer || this.isAttached)
            return;
        this.keepaliveTimer = setInterval(() => this.keepaliveTick(), this.config.keepaliveInterval);
        this.keepaliveTimer.unref?.();
    }
    stopKeepalive() {
        if (this.keepaliveTimer) {
            clearInterval(this.keepaliveTimer);
            this.keepaliveTimer = null;
        }
    }
    keepaliveTick() {
        if (!this.isRunning || this.busy || this.isAttached)
            return;
        this.keepaliveTicks += 1;
        this.refreshLiveSession();
        this.warnIfNearExpiry();
        if (this.sessionInfo.expiresAt !== null && this.sessionInfo.expiresAt <= Date.now()) {
            this.events.onWarning?.('Freebuff session expired; next request will restart the CLI');
            return;
        }
        try {
            // NOP keeps the ConPTY/PTY channel warm without disturbing the TUI.
            this.write('\x00');
            // Periodic DSR acts as a liveness probe; the CLI's terminal emulator
            // responds with \x1b[row;colR, consumed by AnsiParser.
            if (this.keepaliveTicks % 3 === 0 && !this.dsrPending) {
                this.dsrPending = true;
                this.write('\x1b[6n');
            }
        }
        catch (err) {
            debugLog(this.config.debug, `keepalive failed: ${err.message}`);
        }
    }
    notifyWaiters() {
        for (const waiter of this.waiters)
            waiter();
    }
    waitForChange(deadline) {
        return new Promise((resolve) => {
            if (Date.now() >= deadline) {
                resolve();
                return;
            }
            const timer = setTimeout(() => {
                this.waiters.delete(done);
                resolve();
            }, Math.min(100, Math.max(10, deadline - Date.now())));
            const done = () => {
                clearTimeout(timer);
                this.waiters.delete(done);
                resolve();
            };
            this.waiters.add(done);
        });
    }
    /** Send a prompt to the CLI (legacy fire-and-forget API). */
    async sendPrompt(prompt) {
        if (!this.isRunning)
            throw new Error('PTY worker is not running');
        this.lastPromptSentAt = Date.now();
        await this.writePromptText(prompt);
    }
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
    async writePromptText(prompt) {
        const text = prompt.replace(/\t/g, '    ').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
        // Fast path: the TUI's Ctrl+V handler reads the Windows clipboard
        // (powershell Get-Clipboard) and inserts the whole text in one state
        // update. Typing 150k characters key by key costs minutes of CPU.
        let pasted = false;
        if (process.platform === 'win32') {
            const tmp = path.join(os.tmpdir(), `freebuff-prompt-${process.pid}-${Date.now()}.txt`);
            try {
                fs.writeFileSync(tmp, text, 'utf8');
                const quoted = tmp.replace(/'/g, "''");
                const res = spawnSync('powershell', ['-NoProfile', '-Command', `Get-Content -Raw -LiteralPath '${quoted}' -Encoding UTF8 | Set-Clipboard`], { timeout: 20000, windowsHide: true });
                pasted = res.status === 0;
            }
            catch {
                pasted = false;
            }
            finally {
                try {
                    fs.unlinkSync(tmp);
                }
                catch { /* ignore */ }
            }
        }
        if (pasted) {
            this.write('\x16'); // Ctrl+V -> paste action -> onPasteText(clipboard)
            await sleep(2500);
        }
        else {
            // Fallback: meta+return primes "return seen" so LF inserts newlines
            // instead of submitting; then stream the text chunked.
            this.write('\x1b\r');
            await sleep(80);
            const CHUNK = 1000;
            for (let i = 0; i < text.length; i += CHUNK) {
                this.write(text.slice(i, i + CHUNK));
                await sleep(5);
            }
            await sleep(60);
        }
        this.write('\r');
    }
    /** Send raw input to the CLI. */
    async sendInput(input) {
        if (!this.isRunning)
            throw new Error('PTY worker is not running');
        this.write(input);
    }
    /** Get current raw output buffer. */
    getOutput() {
        return this.attachedWorker ? this.attachedWorker.getOutput() : this.parser.rawText;
    }
    /** Clear output buffer. */
    clearOutput() {
        if (this.attachedWorker) {
            this.attachedWorker.clearOutput();
            return;
        }
        this.parser = new AnsiParser(this.config.maxBuffer);
        this.emittedKeys.clear();
        this.ptyLineCursor = 0;
    }
    /** Check if process is running. */
    isActive() {
        return this.isRunning;
    }
    /** Bridge-compatible session info, parsed from PTY output and live files. */
    getSessionInfo() {
        const info = { ...this.sessionInfo, matchedPatterns: [...this.sessionInfo.matchedPatterns] };
        const observed = this.sessionInfoObservedAt || Date.now();
        if (info.expiresAt !== null) {
            info.timeLeftMs = Math.max(0, info.expiresAt - Date.now());
            info.timeLeftText = formatDuration(info.timeLeftMs);
        }
        else if (info.timeLeftMs !== null) {
            info.timeLeftMs = Math.max(0, info.timeLeftMs - (Date.now() - observed));
            info.timeLeftText = formatDuration(info.timeLeftMs);
        }
        if (info.dailyResetAt !== null) {
            info.dailyResetMs = Math.max(0, info.dailyResetAt - Date.now());
        }
        if (this.activeSession) {
            info.ageMs = Date.now() - (this.sessionCreatedAt ?? this.startedAt);
        }
        else if (this.startedAt) {
            info.ageMs = Date.now() - this.startedAt;
        }
        const expired = info.expiresAt !== null && info.expiresAt <= Date.now();
        const nearExpiry = info.timeLeftMs !== null && info.timeLeftMs <= this.config.expiryWarningMs;
        if (expired)
            info.warning = 'Freebuff session has expired';
        else if (nearExpiry)
            info.warning = `Freebuff session expires in ${formatDuration(info.timeLeftMs)}`;
        else if (info.freebucks !== null && info.freebucks <= 5)
            info.warning = `Low freebucks remaining: ${info.freebucks}`;
        return info;
    }
    /**
     * Send a prompt, stream bridge events, detect completion from PTY + chat
     * files, and retry retryable failures with exponential backoff.
     */
    async runPrompt(prompt, options = {}) {
        const timeout = options.timeout ?? this.config.timeout;
        const maxRetries = options.maxRetries ?? this.config.maxRetries;
        if (options.conversationId)
            this.conversationId = options.conversationId;
        let last = null;
        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
            if (!this.isRunning) {
                try {
                    await this.start();
                }
                catch (err) {
                    const failure = err instanceof PTYWorkerError
                        ? err
                        : new PTYWorkerError('error', err.message, true);
                    last = {
                        type: 'result',
                        ok: false,
                        text: '',
                        conversationId: this.conversationId || '',
                        error: failure.message,
                        code: failure.code,
                        retryable: false,
                    };
                    if (!failure.retryable || attempt === maxRetries)
                        break;
                    await sleep(this.backoffDelay(attempt));
                    continue;
                }
            }
            const result = await this.executePromptOnce(prompt, timeout, options.freshChat === true);
            last = result;
            if (result.ok) {
                this.events.onEvent?.(result);
                return result;
            }
            const failure = classifyFailure(`${this.parser.rawText}\n${result.error}`, this.sessionInfo.expiresAt !== null && this.sessionInfo.expiresAt <= Date.now());
            const retryable = result.retryable !== false && (result.code === 'timeout' || failure.retryable);
            debugLog(this.config.debug, `attempt ${attempt + 1} failed (code=${result.code}, retryable=${retryable}): ${result.error}`);
            if (!retryable || attempt === maxRetries)
                break;
            await sleep(this.backoffDelay(attempt));
            if (result.code === 'session_expired' || result.code === 'exit') {
                await this.stop();
            }
        }
        const finalResult = last || {
            type: 'result',
            ok: false,
            text: '',
            conversationId: this.conversationId || '',
            error: 'Freebuff CLI did not return an answer',
            code: 'error',
        };
        this.events.onEvent?.(finalResult);
        return finalResult;
    }
    backoffDelay(attempt) {
        const base = Math.min(30000, 1000 * (2 ** attempt));
        return base + Math.floor(Math.random() * 250);
    }
    async executePromptOnce(prompt, timeout, freshChat = false) {
        this.busy = true;
        if (freshChat && this.promptCount > 0) {
            // TUI slash command `/new` (aliases n, clear, c, reset) clears the chat history.
            this.write('/new\r');
            await sleep(400);
        }
        this.promptCount += 1;
        const started = Date.now();
        const deadline = started + Math.max(15000, timeout);
        const roots = resolveChatRoot(this.config.accountsDir, this.config.configDir, this.config.email);
        const baseline = snapshotChatFiles(roots);
        this.emittedKeys.clear();
        this.ptyLineCursor = this.parser.lineCount;
        this.lastChatDeltaAt = 0;
        this.lastPromptSentAt = started;
        const ptyStartOffset = this.parser.rawText.length;
        let chatAnswer = '';
        let chatText = '';
        let chatError = '';
        let chatUserSeen = false;
        let conversationId = this.conversationId || '';
        let ptyAnswer = '';
        let chatStreaming = false;
        let ptyCollected = [];
        let ptyCompletedAt = 0;
        let exitCode = null;
        let exitSignal = null;
        const onExitCapture = (code, signal) => {
            exitCode = code;
            exitSignal = signal;
        };
        this.exitListeners.add(onExitCapture);
        try {
            await this.writePromptText(prompt);
            while (Date.now() < deadline && this.isRunning) {
                const candidates = this.conversationId
                    ? listChatFiles(roots).filter((file) => path.basename(path.dirname(file)) === this.conversationId)
                    : listChatFiles(roots).filter((file) => baseline.get(file) !== chatFileSignature(file));
                if (candidates.length) {
                    const chat = readChatAnswer(candidates, prompt, this.emittedKeys);
                    for (const delta of chat.deltas) {
                        chatStreaming = true;
                        if (delta.type === 'content')
                            chatText += delta.text;
                        this.lastChatDeltaAt = Date.now();
                        this.events.onEvent?.({ type: delta.type, text: delta.text });
                    }
                    if (chat.userSeen)
                        chatUserSeen = true;
                    if (chat.truncated) {
                        this.conversationId = chat.conversationId || this.conversationId;
                        return {
                            type: 'result',
                            ok: false,
                            text: '',
                            conversationId: this.conversationId || '',
                            error: `Freebuff CLI received a truncated prompt (${chat.truncated} of ${prompt.length} chars recorded). The TUI input was cut off.`,
                            code: 'user_error',
                            retryable: false,
                        };
                    }
                    if (chat.error) {
                        chatError = chat.error;
                        conversationId = chat.conversationId || conversationId;
                        break;
                    }
                    if (chat.answer)
                        chatAnswer = chat.answer;
                    if (chat.conversationId)
                        conversationId = chat.conversationId;
                }
                if (!chatAnswer) {
                    const screen = stripAnsi(this.parser.rawText.slice(ptyStartOffset));
                    if (ADMISSION_FAIL_RE.test(screen)) {
                        const match = screen.match(/Not enough hours[^\n]*/i);
                        return {
                            type: 'result',
                            ok: false,
                            text: '',
                            conversationId: this.conversationId || '',
                            error: match
                                ? `Freebuff CLI refused to start a session: ${match[0].trim()}`
                                : 'Freebuff CLI refused to start a session (quota / plan limit). Choose another model or wait for the daily reset.',
                            code: 'quota',
                            retryable: false,
                        };
                    }
                    const pty = this.pollPtyStream(started, ptyStartOffset);
                    const promptNorm = prompt.replace(/\s+/g, '');
                    const isEchoLine = (line) => {
                        const n = line.replace(/\s+/g, '');
                        return n.length >= 8 && promptNorm.includes(n);
                    };
                    const freshLines = pty.lines.filter((line) => !isEchoLine(line));
                    ptyCollected.push(...freshLines);
                    // Only stream PTY lines once the paste echo has settled; before that
                    // the screen is just our own prompt and must never reach the client.
                    if (!chatStreaming && !chatUserSeen && Date.now() - started > 5000) {
                        for (const line of freshLines)
                            this.events.onEvent?.({ type: 'content', text: line });
                    }
                    if (pty.completed) {
                        const collected = chatText.trim() || ptyCollected.join('\n').trim() || pty.answer;
                        if (looksLikePromptEcho(collected, prompt)) {
                            // The TUI echoed our own prompt; that is not an answer. Wait for the chat file.
                            ptyCollected = [];
                            ptyAnswer = '';
                            ptyCompletedAt = 0;
                        }
                        else {
                            if (!ptyCompletedAt)
                                ptyCompletedAt = Date.now();
                            ptyAnswer = collected;
                        }
                    }
                }
                if (chatAnswer)
                    break;
                if (ptyCompletedAt) {
                    // Even before the chat file shows our user message, give the CLI a
                    // real grace window: the TUI can go quiet long before it writes it.
                    const grace = chatUserSeen ? this.config.ptyFallbackGraceMs : Math.max(this.config.ptyFallbackGraceMs, 15000);
                    if (Date.now() - ptyCompletedAt >= grace)
                        break;
                }
                if (exitCode !== null || exitSignal !== null)
                    break;
                if (hasLoginPrompt(this.parser.rawText.slice(ptyStartOffset)))
                    break;
                const failure = classifyFailure(this.parser.rawText.slice(ptyStartOffset), false);
                if (failure.code !== 'error' && Date.now() - this.parser.lastDataAt >= 400)
                    break;
                await this.waitForChange(deadline);
            }
        }
        finally {
            this.busy = false;
            this.exitListeners.delete(onExitCapture);
        }
        const text = chatError ? '' : chatAnswer || ptyAnswer || chatText.trim();
        if (text) {
            this.conversationId = conversationId || this.conversationId;
            return {
                type: 'result',
                ok: true,
                text,
                conversationId: this.conversationId || '',
                error: '',
                code: '',
            };
        }
        const expired = this.sessionInfo.expiresAt !== null && this.sessionInfo.expiresAt <= Date.now();
        const failure = classifyFailure(this.parser.rawText, expired);
        let code = failure.code;
        let error = `${failure.reason}: ${failure.tail}`.trim();
        let retryable = failure.retryable;
        if (chatError) {
            code = 'user_error';
            error = `Freebuff CLI userError: ${chatError}`;
            retryable = false;
        }
        if (exitCode !== null || exitSignal !== null) {
            code = 'exit';
            error = `Freebuff CLI exited (code=${exitCode}, signal=${exitSignal}) ${failure.tail}`.trim();
        }
        else if (Date.now() >= deadline) {
            code = 'timeout';
            error = `Freebuff CLI bridge timed out after ${timeout}ms${failure.tail ? ` (screen: ${failure.tail.slice(-200)})` : ''}`;
        }
        return {
            type: 'result',
            ok: false,
            text: '',
            conversationId: this.conversationId || '',
            error,
            code,
            retryable,
        };
    }
    /** Extract streamed lines and detect completion from PTY output alone. */
    pollPtyStream(promptSentAt, startOffset) {
        const fresh = this.parser.getLinesFrom(this.ptyLineCursor);
        const lines = [];
        for (let i = 0; i < fresh.length; i += 1) {
            const lineIndex = this.ptyLineCursor + i;
            const line = fresh[i].trim();
            if (!line || UI_CHROME_RE.test(line))
                continue;
            if (BOX_ONLY_RE.test(line))
                continue;
            if (STATUS_LINE_RE.test(line))
                continue;
            if (INPUT_PROMPT_RE.test(line) && line.length < 80)
                continue;
            const key = `pty:${lineIndex}`;
            if (this.emittedKeys.has(key))
                continue;
            this.emittedKeys.set(key, 1);
            lines.push(line);
        }
        this.ptyLineCursor = this.parser.lineCount;
        const rawAfterPrompt = this.parser.rawText.slice(startOffset);
        const quiet = Date.now() - this.parser.lastDataAt >= this.config.quietWindowMs;
        const cursorBack = this.parser.cursorVisible === true
            && this.parser.lastCursorShowAt > promptSentAt + 50;
        const readyText = READY_RE.test(this.parser.tail);
        const inputPrompt = INPUT_PROMPT_RE.test(this.parser.tail);
        const completed = Boolean(rawAfterPrompt.trim())
            && cursorBack
            && (quiet || readyText || inputPrompt)
            && Date.now() > promptSentAt + 150;
        const answer = completed ? lines.join('\n').trim() : '';
        return { lines, answer, completed };
    }
    /** Graceful stop with /exit, then SIGTERM and Windows process-tree kill. */
    async stop() {
        this.stopKeepalive();
        const target = this.attachedWorker;
        if (target && target !== this) {
            this.detachRelay?.();
            this.detachRelay = null;
            this.isAttached = false;
            this.attachedWorker = null;
            this.isRunning = false;
            return;
        }
        if (this.backend && this.isRunning) {
            try {
                this.backend.write('/exit\r');
            }
            catch { /* ignore */ }
            const exited = new Promise((resolve) => {
                const done = () => resolve();
                this.waiters.add(done);
                setTimeout(() => {
                    this.waiters.delete(done);
                    resolve();
                }, 1500);
            });
            await exited;
            if (this.isRunning)
                this.backend.kill('SIGTERM');
        }
        this.backend = null;
        this.isRunning = false;
        this.busy = false;
        if (this.config.cleanStaleSessions) {
            cleanupStaleLiveFiles({
                email: this.config.email,
                accountsDir: this.config.accountsDir,
                configDir: this.config.configDir,
            });
        }
        if (this.activeSession?.instanceId)
            PTYWorker.instances.delete(this.activeSession.instanceId);
    }
}
export default PTYWorker;
//# sourceMappingURL=pty-worker.js.map