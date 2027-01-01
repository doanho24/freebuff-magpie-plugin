/**
 * Freebuff remote model catalog helpers.
 *
 * The CLI resolves models, pricing and quota from the signed remote catalog
 * (GET /api/v1/freebuff/models). This module fetches it with the account's
 * device key (Ed25519) + CLI token so the plugin can refresh its own model
 * list on demand (Magpie provider card button) and on startup.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

export interface CatalogEntry {
  id: string;
  cliModel: string;
  name: string;
  cliKey?: string;
}

export interface CatalogRow {
  key?: string;
  handle?: string;
  displayName?: string;
  opensAt?: number;
  placement?: { section?: string; order?: number };
  sortOrder?: number;
}

export interface RemoteCatalog {
  version?: string;
  rows?: CatalogRow[];
}

const API = 'https://www.codebuff.com';
const CATALOG_PATH = '/api/v1/freebuff/models';

/** Keys known to run without spending hours (labelled "(Free)"). */
export const FREE_KEYS = new Set([
  'm-69307952f8', // Solar Mini 4.5
  'm-9a7e098cc1', // Solar Pro 4
  'm-9877f4d3ee', // Beam 1.0
  'm-ddc687c50f', // Nemotron 3.5 Lightning
  'm-02244092cb', // Glyph Cluster
  'm-52d8f320d5', // Flint 1.1
]);

export function findFreebuffAccountDir(): string | null {
  const fromEnv = process.env.FREEBUFF_ACCOUNT_DIR;
  if (fromEnv && fs.existsSync(path.join(fromEnv, 'device-key.json'))) return fromEnv;
  const base = process.env.FREEBUFF_ACCOUNTS_DIR || path.join(os.homedir(), '.config', 'freebuff-cli-accounts');
  try {
    for (const d of fs.readdirSync(base, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const dir = path.join(base, d.name);
      if (fs.existsSync(path.join(dir, 'device-key.json'))) return dir;
    }
  } catch {
    // ignore
  }
  return null;
}

const CRED_PS = [
  "$sig = @'",
  'using System;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  'public class Cred {',
  '  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]',
  '  public static extern bool CredRead(string target, int type, int flags, out IntPtr cred);',
  '  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr cred);',
  '  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]',
  '  public struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment; public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist; public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }',
  '  public static string Read(string target) {',
  '    IntPtr p;',
  '    if (!CredRead(target, 1, 0, out p)) return "";',
  '    var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));',
  '    var b = new byte[c.CredentialBlobSize];',
  '    Marshal.Copy(c.CredentialBlob, b, 0, b.Length);',
  '    CredFree(p);',
  '    return Encoding.UTF8.GetString(b);',
  '  }',
  '}',
  "'@",
  'Add-Type -TypeDefinition $sig',
].join('\n');

/** Read the CLI auth token from credentials.json or the Windows Credential Manager. */
export function readCliToken(accountDir: string): string {
  const env = process.env.FREEBUFF_TOKEN;
  if (env && env.trim()) return env.trim();
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(accountDir, 'credentials.json'), 'utf8')) as Record<string, any>;
    const def = parsed?.default ?? parsed;
    if (typeof def?.authToken === 'string' && def.authToken.trim()) return def.authToken.trim();
  } catch {
    // tokenStore may be the Windows keychain
  }
  if (process.platform === 'win32') {
    const target = 'freebuff-cli/' + path.join(accountDir, 'credentials.json');
    const script = CRED_PS + '\n[Console]::Out.Write([Cred]::Read(\'' + target.replace(/'/g, "''") + '\'))';
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const r = spawnSync('powershell', ['-NoProfile', '-EncodedCommand', encoded], { encoding: 'utf8', timeout: 20000 });
    const token = (r.stdout || '').trim();
    if (token) return token;
  }
  throw new Error('Could not read the Freebuff CLI token (set FREEBUFF_TOKEN to override)');
}

export async function fetchRemoteCatalog(accountDir: string, tokenOverride?: string, signal?: AbortSignal): Promise<RemoteCatalog> {
  const dk = JSON.parse(fs.readFileSync(path.join(accountDir, 'device-key.json'), 'utf8')) as Record<string, any>;
  const keyId = Object.values(dk.registrations || {})[0];
  if (typeof keyId !== 'string' || !keyId) throw new Error('device-key.json has no registration');
  const token = (tokenOverride || '').trim() || readCliToken(accountDir);
  const ts = Date.now();
  const bodySha = crypto.createHash('sha256').update('').digest('base64url');
  const fetchId = crypto.randomBytes(8).toString('hex');
  const canonical = ['freebuff-device-v1', 'GET', CATALOG_PATH, String(ts), bodySha, fetchId].join('\n');
  const priv = crypto.createPrivateKey({ key: Buffer.from(String(dk.privateKey || ''), 'base64url'), format: 'der', type: 'pkcs8' });
  const sig = crypto.sign(null, Buffer.from(canonical), priv).toString('base64url');
  const timeout = AbortSignal.timeout(15000);
  const res = await fetch(API + CATALOG_PATH, {
    headers: {
      Authorization: 'Bearer ' + token,
      'x-freebuff-catalog-protocol': '1',
      'x-freebuff-catalog-fetch': fetchId,
      'x-freebuff-device-key': keyId,
      'x-freebuff-device-ts': String(ts),
      'x-freebuff-device-sig': sig,
    },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error('catalog fetch failed: HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200));
  const json = await res.json();
  if (!json || !Array.isArray((json as RemoteCatalog).rows)) throw new Error('catalog response has no rows');
  return json as RemoteCatalog;
}

export function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '');
}

const SECTION_ORDER: Record<string, number> = { standard: 0, premium: 1, powerful: 2, optimized: 3 };

export function buildCatalogEntries(rows: CatalogRow[], existing: CatalogEntry[]): { entries: CatalogEntry[]; added: CatalogEntry[]; removed: string[] } {
  const now = Date.now();
  const byKey = new Map<string, CatalogEntry>();
  for (const e of existing) if (e.cliKey) byKey.set(e.cliKey, e);
  const open = rows
    .filter((r) => (r.opensAt === undefined || r.opensAt <= now) && r.handle && r.key)
    .sort((a, b) => {
      const sa = SECTION_ORDER[a.placement?.section ?? ''] ?? 9;
      const sb = SECTION_ORDER[b.placement?.section ?? ''] ?? 9;
      return sa - sb || (a.placement?.order ?? 999) - (b.placement?.order ?? 999) || (a.sortOrder ?? 999) - (b.sortOrder ?? 999);
    });
  const seen = new Set<string>();
  const entries: CatalogEntry[] = [];
  for (const r of open) {
    const key = String(r.key);
    const prev = byKey.get(key);
    const id = prev?.id || slug(String(r.displayName || r.handle || key));
    if (!id || seen.has(id)) continue;
    seen.add(id);
    let name = String(r.displayName || r.handle || key);
    if ((FREE_KEYS.has(key) || (prev && prev.name.endsWith('(Free)'))) && !name.includes('(Free)')) name += ' (Free)';
    entries.push({ id, cliModel: String(r.handle), name, cliKey: key });
  }
  const oldKeys = new Set(existing.map((e) => e.cliKey).filter((k): k is string => Boolean(k)));
  const newKeys = new Set(entries.map((e) => e.cliKey).filter((k): k is string => Boolean(k)));
  const added = entries.filter((e) => e.cliKey && !oldKeys.has(e.cliKey));
  const removed = [...oldKeys].filter((k) => !newKeys.has(k));
  return { entries, added, removed };
}
