/**
 * Freebuff browser sign-in / logout helpers.
 *
 * Mirrors the official CLI auth flow:
 *   POST /api/auth/cli/code    -> { loginUrl, fingerprintHash, expiresAt }
 *   GET  /api/auth/cli/status  -> polled until { user: { authToken, id, email, name } }
 *   credentials.json           -> { "default": { "authToken": "...", "id": "...", "email": "...", "name": "..." } }
 *
 * The returned object from startBrowserSignIn() matches Magpie's oauth auth
 * method shape: { url, instructions, method: 'auto', callback }.
 * Magpie opens `url` in the user's default browser.
 */
export declare const API_ORIGIN = "https://www.codebuff.com";
export declare const USER_AGENT = "ai-sdk/openai-compatible/1.0.0/codebuff";
export interface AccountCredentials {
    token: string;
    id: string;
    email: string;
    name: string;
}
export interface MagpieAccount {
    id: string;
    key: string;
    configDir: string;
    email: string;
    label: string;
}
export interface MagpieAuthSuccess {
    type: 'success';
    key: string;
    metadata: {
        accountId: string;
        email: string;
        name: string;
        configDir: string;
    };
}
export interface MagpieAuthFailed {
    type: 'failed';
}
export interface BrowserSignInMethod {
    url: string;
    instructions: string;
    method: 'auto';
    callback: () => Promise<MagpieAuthSuccess | MagpieAuthFailed>;
}
export declare function accountsRoot(): string;
export declare function sanitizeName(value: string): string;
/** codebuff.com/login?auth_code=... -> freebuff.com/login?... (the browser sign-in page). */
export declare function webLoginUrl(loginUrl: string): string;
/** Open a URL in the user's default browser (Windows / macOS / Linux). */
export declare function openInBrowser(url: string): boolean;
export declare function verifyToken(token: string): Promise<{
    id: string;
    email: string;
    name: string;
} | null>;
/** Write credentials.json in the format the official CLI reads (FREEBUFF_CONFIG_DIR). */
export declare function writeAccountCredentials(configDir: string, creds: AccountCredentials): string;
export declare function readAccountCredentials(configDir: string): AccountCredentials | null;
/**
 * Start a browser sign-in (official CLI auth code flow).
 * Returns { url, instructions, method: 'auto', callback } for Magpie.
 * Set `open: true` to also launch the default browser directly.
 */
export declare function startBrowserSignIn(options?: {
    open?: boolean;
    pollMs?: number;
    timeoutMs?: number;
}): Promise<BrowserSignInMethod>;
export interface MagpieAuthMethod {
    type: 'oauth';
    label: string;
    prompts?: Array<{
        type: 'text';
        key: string;
        message: string;
    }>;
    authorize: (inputs?: Record<string, unknown>) => Promise<BrowserSignInMethod>;
}
/** Magpie auth method: sign in with a label + authToken (verified via /api/v1/me). */
export declare function tokenAuthMethod(label?: string): MagpieAuthMethod;
/**
 * Normalise Magpie's getAuth() map into accounts.
 * Accepts { [provider]: record, [provider#id]: record } or a plain record / array.
 */
export declare function collectAccounts(auth: unknown, provider?: string): MagpieAccount[];
export declare function listAccountDirs(root?: string): string[];
/**
 * Log out an account locally: removes credentials.json and live session files.
 * The CLI has no `logout` subcommand; inside the TUI use `/logout` (alias `/signout`).
 */
export declare function logoutAccount(options?: {
    email?: string;
    configDir?: string;
    accountsDir?: string;
}): {
    configDirs: string[];
    removed: string[];
};
/** Run the official `freebuff login` (opens the default browser) with inherited stdio. */
export declare function loginWithCli(cliPath: string, env?: NodeJS.ProcessEnv): Promise<{
    code: number | null;
}>;
//# sourceMappingURL=login.d.ts.map