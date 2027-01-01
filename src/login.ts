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

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const API_ORIGIN = 'https://www.codebuff.com';
export const USER_AGENT = 'ai-sdk/openai-compatible/1.0.0/codebuff';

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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function accountsRoot(): string {
  return process.env.FREEBUFF_CLI_ACCOUNTS_DIR || path.join(os.homedir(), '.config', 'freebuff-cli-accounts');
}

export function sanitizeName(value: string): string {
  return String(value || 'account').replace(/[^A-Za-z0-9._@-]+/g, '_').slice(0, 80) || 'account';
}

/** codebuff.com/login?auth_code=... -> freebuff.com/login?... (the browser sign-in page). */
export function webLoginUrl(loginUrl: string): string {
  try {
    const url = new URL(loginUrl);
    if (/(^|\.)codebuff\.com$/i.test(url.hostname) && url.pathname === '/login' && url.searchParams.has('auth_code')) {
      url.protocol = 'https:';
      url.hostname = 'freebuff.com';
      url.port = '';
      return url.toString();
    }
  } catch {
    // keep original
  }
  return loginUrl;
}

/** Open a URL in the user's default browser (Windows / macOS / Linux). */
export function openInBrowser(url: string): boolean {
  try {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

export async function verifyToken(token: string): Promise<{ id: string; email: string; name: string } | null> {
  try {
    const res = await fetch(`${API_ORIGIN}/api/v1/me?fields=id%2Cemail%2Cname`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    if (!json || typeof json !== 'object') return null;
    return {
      id: typeof (json as Record<string, unknown>).id === 'string' ? (json as Record<string, string>).id : '',
      email: typeof (json as Record<string, unknown>).email === 'string' ? (json as Record<string, string>).email : '',
      name: typeof (json as Record<string, unknown>).name === 'string' ? (json as Record<string, string>).name : '',
    };
  } catch {
    return null;
  }
}

/** Write credentials.json in the format the official CLI reads (FREEBUFF_CONFIG_DIR). */
export function writeAccountCredentials(configDir: string, creds: AccountCredentials): string {
  fs.mkdirSync(configDir, { recursive: true });
  const file = path.join(configDir, 'credentials.json');
  const profile = {
    authToken: creds.token,
    id: creds.id || '',
    email: creds.email || '',
    name: creds.name || '',
  };
  fs.writeFileSync(file, JSON.stringify({ default: profile }, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // ignore on Windows
  }
  return file;
}

export function readAccountCredentials(configDir: string): AccountCredentials | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(configDir, 'credentials.json'), 'utf8')) as Record<string, unknown>;
    const def = (parsed?.default ?? parsed) as Record<string, unknown>;
    const token = typeof def?.authToken === 'string' ? def.authToken : '';
    if (!token) return null;
    return {
      token,
      id: typeof def.id === 'string' ? def.id : '',
      email: typeof def.email === 'string' ? def.email : '',
      name: typeof def.name === 'string' ? def.name : '',
    };
  } catch {
    return null;
  }
}

function accountFromUser(user: Record<string, unknown>, label = ''): MagpieAuthSuccess | null {
  const token = String(user?.authToken || user?.key || '').trim();
  if (!token) return null;
  const email = typeof user.email === 'string' && user.email ? user.email : '';
  const id = typeof user.id === 'string' ? user.id : '';
  const name = typeof user.name === 'string' && user.name ? user.name : label || email;
  const accountId = email || label || id || `account-${crypto.randomUUID().slice(0, 8)}`;
  const configDir = path.join(accountsRoot(), sanitizeName(accountId));
  writeAccountCredentials(configDir, { token, id, email: email || accountId, name });
  return {
    type: 'success',
    key: token,
    metadata: { accountId, email: email || accountId, name, configDir },
  };
}

/**
 * Start a browser sign-in (official CLI auth code flow).
 * Returns { url, instructions, method: 'auto', callback } for Magpie.
 * Set `open: true` to also launch the default browser directly.
 */
export async function startBrowserSignIn(options: { open?: boolean; pollMs?: number; timeoutMs?: number } = {}): Promise<BrowserSignInMethod> {
  const fingerprintId = crypto.randomUUID();
  let codeRes: Response;
  try {
    codeRes = await fetch(`${API_ORIGIN}/api/auth/cli/code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': USER_AGENT },
      body: JSON.stringify({ fingerprintId }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    throw new Error(`Could not reach Freebuff to start sign-in: ${(err as Error)?.message ?? err}`);
  }
  const code = (await codeRes.json().catch(() => null)) as Record<string, unknown> | null;
  if (!codeRes.ok) throw new Error(`Freebuff sign-in could not start (HTTP ${codeRes.status})`);
  const loginUrl = typeof code?.loginUrl === 'string' ? code.loginUrl : '';
  const fingerprintHash = typeof code?.fingerprintHash === 'string' ? code.fingerprintHash : '';
  const expiresAt = code?.expiresAt ?? '';
  if (!loginUrl || !fingerprintHash) throw new Error('Freebuff sign-in response is missing loginUrl');

  const url = webLoginUrl(loginUrl);
  if (options.open) openInBrowser(url);

  const query = new URLSearchParams({
    fingerprintId,
    fingerprintHash,
    expiresAt: String(expiresAt),
  }).toString();

  return {
    url,
    instructions: 'Sign in in the browser with the freebuff.com account to add (Google / GitHub / Email). The account is saved automatically when sign-in completes.',
    method: 'auto',
    async callback() {
      const pollMs = options.pollMs && options.pollMs > 0 ? options.pollMs : Number(process.env.FREEBUFF_LOGIN_POLL_MS) > 0 ? Number(process.env.FREEBUFF_LOGIN_POLL_MS) : 2000;
      const expiresMs = Number(expiresAt);
      const deadline =
        Number.isFinite(expiresMs) && expiresMs > Date.now()
          ? Math.min(expiresMs, Date.now() + 60 * 60 * 1000)
          : Date.now() + (options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 10 * 60 * 1000);
      while (Date.now() < deadline) {
        await sleep(pollMs);
        try {
          const res = await fetch(`${API_ORIGIN}/api/auth/cli/status?${query}`, {
            headers: { accept: 'application/json', 'user-agent': USER_AGENT },
            signal: AbortSignal.timeout(15000),
          });
          if (!res.ok) continue;
          const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
          const user = data?.user;
          if (user && typeof user === 'object') {
            const result = accountFromUser(user as Record<string, unknown>);
            if (result) return result;
          }
        } catch {
          // keep polling
        }
      }
      return { type: 'failed' } as MagpieAuthFailed;
    },
  };
}

export interface MagpieAuthMethod {
  type: 'oauth';
  label: string;
  prompts?: Array<{ type: 'text'; key: string; message: string }>;
  authorize: (inputs?: Record<string, unknown>) => Promise<BrowserSignInMethod>;
}

/** Magpie auth method: sign in with a label + authToken (verified via /api/v1/me). */
export function tokenAuthMethod(label = 'Freebuff account (label + authToken)'): MagpieAuthMethod {
  return {
    type: 'oauth',
    label,
    prompts: [
      { type: 'text', key: 'label', message: 'Account label (email or note, used to tell accounts apart)' },
      { type: 'text', key: 'token', message: 'Freebuff authToken (credentials.json default.authToken or a token from browser sign-in)' },
    ],
    async authorize(inputs: Record<string, unknown> = {}) {
      const token = String(inputs?.token || '').trim();
      const labelText = String(inputs?.label || '').trim();
      return {
        url: '',
        instructions: '',
        method: 'auto' as const,
        async callback() {
          if (!token) return { type: 'failed' } as MagpieAuthFailed;
          const info = await verifyToken(token);
          if (!info) return { type: 'failed' } as MagpieAuthFailed;
          const accountId = info.email || labelText || info.id || `account-${crypto.randomUUID().slice(0, 8)}`;
          const configDir = path.join(accountsRoot(), sanitizeName(accountId));
          writeAccountCredentials(configDir, {
            token,
            id: info.id,
            email: info.email || accountId,
            name: info.name || labelText || accountId,
          });
          return {
            type: 'success',
            key: token,
            metadata: { accountId, email: info.email || accountId, name: info.name || labelText || accountId, configDir },
          } as MagpieAuthSuccess;
        },
      };
    },
  };
}

/**
 * Normalise Magpie's getAuth() map into accounts.
 * Accepts { [provider]: record, [provider#id]: record } or a plain record / array.
 */
export function collectAccounts(auth: unknown, provider = 'freebuff-magpie'): MagpieAccount[] {
  const accounts: MagpieAccount[] = [];
  const push = (record: unknown, suffix: string) => {
    if (!record || typeof record !== 'object') return;
    const r = record as Record<string, unknown>;
    const meta = (r.metadata && typeof r.metadata === 'object' ? r.metadata : {}) as Record<string, unknown>;
    const id = String(meta.accountId || meta.email || meta.label || (suffix ? `account-${suffix}` : 'default'));
    const configDir = String(meta.configDir || (meta.accountId ? path.join(accountsRoot(), sanitizeName(id)) : path.join(os.homedir(), '.config', 'manicode')));
    accounts.push({
      id,
      key: typeof r.key === 'string' ? r.key : typeof r.access === 'string' ? r.access : '',
      configDir,
      email: String(meta.email || (id.includes('@') ? id : '')),
      label: String(meta.name || meta.email || id),
    });
  };

  if (Array.isArray(auth)) {
    auth.forEach((record, index) => push(record, String(index)));
  } else if (auth && typeof auth === 'object') {
    const map = auth as Record<string, unknown>;
    const keys = Object.keys(map);
    const providerKeys = keys.filter((key) => key === provider || key.startsWith(`${provider}#`));
    if (providerKeys.length) {
      for (const key of providerKeys) {
        push(map[key], key.includes('#') ? key.slice(key.indexOf('#') + 1) : '');
      }
    } else if (typeof map.key === 'string' || typeof map.access === 'string') {
      push(map, '');
    }
  }

  const seen = new Set<string>();
  return accounts.filter((account) => {
    if (seen.has(account.configDir)) return false;
    seen.add(account.configDir);
    return true;
  });
}

export function listAccountDirs(root = accountsRoot()): string[] {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name));
  } catch {
    return [];
  }
}

function findLiveFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/^freebuff-live-.*\.json$/i.test(entry.name)) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/**
 * Log out an account locally: removes credentials.json and live session files.
 * The CLI has no `logout` subcommand; inside the TUI use `/logout` (alias `/signout`).
 */
export function logoutAccount(options: { email?: string; configDir?: string; accountsDir?: string } = {}): {
  configDirs: string[];
  removed: string[];
} {
  const root = options.accountsDir || accountsRoot();
  const dirs = options.configDir
    ? [options.configDir]
    : options.email
      ? [path.join(root, sanitizeName(options.email))]
      : listAccountDirs(root);
  const removed: string[] = [];
  for (const dir of dirs) {
    const cred = path.join(dir, 'credentials.json');
    try {
      if (fs.existsSync(cred)) {
        fs.rmSync(cred, { force: true });
        removed.push(cred);
      }
    } catch {
      // ignore
    }
    for (const live of findLiveFiles(dir)) {
      try {
        fs.rmSync(live, { force: true });
        removed.push(live);
      } catch {
        // ignore
      }
    }
  }
  return { configDirs: dirs, removed };
}

/** Run the official `freebuff login` (opens the default browser) with inherited stdio. */
export function loginWithCli(cliPath: string, env: NodeJS.ProcessEnv = process.env): Promise<{ code: number | null }> {
  return new Promise((resolve) => {
    const proc = spawn(cliPath, ['login'], { stdio: 'inherit', env, shell: process.platform === 'win32' });
    proc.on('close', (code) => resolve({ code }));
    proc.on('error', () => resolve({ code: null }));
  });
}
