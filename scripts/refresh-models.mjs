/**
 * Refresh MODEL_CATALOG from the Freebuff remote catalog.
 *
 *   node scripts/refresh-models.mjs            # update src/index.ts
 *   node scripts/refresh-models.mjs --dry      # print only
 *   node scripts/refresh-models.mjs --install  # also build + copy dist into Magpie
 *
 * Uses the CLI account's device key (Ed25519) + keychain token, the same way
 * freebuff.exe signs GET /api/v1/freebuff/models.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const indexTs = path.join(repo, 'src', 'index.ts');
const dry = process.argv.includes('--dry');
const install = process.argv.includes('--install');
const API = 'https://www.codebuff.com';
const CATALOG_PATH = '/api/v1/freebuff/models';

// Keys that are known to run without spending hours (labelled "(Free)").
const FREE_KEYS = new Set([
  'm-69307952f8', // Solar Mini 4.5
  'm-9a7e098cc1', // Solar Pro 4
  'm-9877f4d3ee', // Beam 1.0
  'm-ddc687c50f', // Nemotron 3.5 Lightning
  'm-02244092cb', // Glyph Cluster
  'm-52d8f320d5', // Flint 1.1
]);

function findAccountDir() {
  if (process.env.FREEBUFF_ACCOUNT_DIR) return process.env.FREEBUFF_ACCOUNT_DIR;
  const base = process.env.FREEBUFF_ACCOUNTS_DIR || path.join(os.homedir(), '.config', 'freebuff-cli-accounts');
  const dirs = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory());
  for (const d of dirs) {
    const dir = path.join(base, d.name);
    if (fs.existsSync(path.join(dir, 'device-key.json'))) return dir;
  }
  throw new Error('No freebuff account dir with device-key.json under ' + base);
}

function getToken(accountDir) {
  if (process.env.FREEBUFF_TOKEN) return process.env.FREEBUFF_TOKEN.trim();
  const ps1 = path.join(here, 'read-token.ps1');
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, accountDir], { encoding: 'utf8' });
  const token = (r.stdout || '').trim();
  if (!token) throw new Error('Could not read CLI token from Windows Credential Manager (set FREEBUFF_TOKEN to override)');
  return token;
}

async function fetchCatalog(accountDir) {
  const dk = JSON.parse(fs.readFileSync(path.join(accountDir, 'device-key.json'), 'utf8'));
  const keyId = Object.values(dk.registrations || {})[0];
  if (!keyId) throw new Error('device-key.json has no registration');
  const token = getToken(accountDir);
  const ts = Date.now();
  const bodySha = crypto.createHash('sha256').update('').digest('base64url');
  const fetchId = crypto.randomBytes(8).toString('hex');
  const canonical = ['freebuff-device-v1', 'GET', CATALOG_PATH, String(ts), bodySha, fetchId].join('\n');
  const priv = crypto.createPrivateKey({ key: Buffer.from(dk.privateKey, 'base64url'), format: 'der', type: 'pkcs8' });
  const sig = crypto.sign(null, Buffer.from(canonical), priv).toString('base64url');
  const res = await fetch(API + CATALOG_PATH, {
    headers: {
      Authorization: 'Bearer ' + token,
      'x-freebuff-catalog-protocol': '1',
      'x-freebuff-catalog-fetch': fetchId,
      'x-freebuff-device-key': keyId,
      'x-freebuff-device-ts': String(ts),
      'x-freebuff-device-sig': sig,
    },
  });
  if (!res.ok) throw new Error('catalog fetch failed: HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200));
  return await res.json();
}

function parseExisting(src) {
  const start = src.indexOf('export const MODEL_CATALOG');
  const end = src.indexOf('];', start);
  if (start < 0 || end < 0) throw new Error('MODEL_CATALOG block not found in src/index.ts');
  const block = src.slice(start, end);
  const map = new Map();
  const re = /\{ id: '([^']+)', cliModel: '([^']*)', name: '([^']*)'(?:, cliKey: '([^']+)')? \}/g;
  let m;
  while ((m = re.exec(block))) map.set(m[4] || '', { id: m[1], name: m[3] });
  return { start, end, map };
}

function slug(name) {
  return name.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '');
}

const SECTION_ORDER = { standard: 0, premium: 1, powerful: 2, optimized: 3 };

function buildEntries(catalog, existing) {
  const now = Date.now();
  const rows = (catalog.rows || [])
    .filter((r) => (r.opensAt === undefined || r.opensAt <= now) && r.handle && r.key)
    .sort((a, b) => {
      const sa = SECTION_ORDER[a.placement?.section] ?? 9;
      const sb = SECTION_ORDER[b.placement?.section] ?? 9;
      return sa - sb || (a.placement?.order ?? 999) - (b.placement?.order ?? 999) || (a.sortOrder ?? 999) - (b.sortOrder ?? 999);
    });
  const seen = new Set();
  const entries = [];
  for (const r of rows) {
    const prev = existing.map.get(r.key);
    const id = prev?.id || slug(r.displayName);
    if (seen.has(id)) continue;
    seen.add(id);
    let name = r.displayName;
    if (FREE_KEYS.has(r.key)) name += ' (Free)';
    entries.push({ id, cliModel: r.handle, name, cliKey: r.key });
  }
  return entries;
}

function renderEntries(entries) {
  const lines = entries.map((e) => {
    const key = e.cliKey ? `, cliKey: '${e.cliKey}'` : '';
    return `  { id: '${e.id}', cliModel: '${e.cliModel}', name: '${e.name.replace(/'/g, "\\'")}'${key} },`;
  });
  return ['export const MODEL_CATALOG: ModelCatalogEntry[] = [', ...lines, '];'].join('\n');
}

async function main() {
  const accountDir = findAccountDir();
  const catalog = await fetchCatalog(accountDir);
  const src = fs.readFileSync(indexTs, 'utf8');
  const existing = parseExisting(src);
  const entries = buildEntries(catalog, existing);
  const oldKeys = new Set(existing.map.keys());
  const newKeys = new Set(entries.map((e) => e.cliKey));
  const added = entries.filter((e) => !oldKeys.has(e.cliKey));
  const removed = [...oldKeys].filter((k) => k && !newKeys.has(k));
  console.log(`catalog ${catalog.version || '?'}: ${entries.length} open models`);
  for (const e of entries) console.log(`  ${e.id} | ${e.name} | ${e.cliKey}`);
  if (added.length) console.log('added:', added.map((e) => e.name).join(', '));
  if (removed.length) console.log('removed:', removed.join(', '));
  if (dry) return;
  const next = src.slice(0, existing.start) + renderEntries(entries) + src.slice(existing.end + 2);
  fs.writeFileSync(indexTs, next, 'utf8');
  console.log('wrote', indexTs);
  if (install) {
    const tsc = spawnSync(process.execPath, [path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc')], { cwd: repo, encoding: 'utf8' });
    if (tsc.status !== 0) { console.error(tsc.stdout, tsc.stderr); throw new Error('tsc failed'); }
    const dst = path.join(os.homedir(), '.config', 'magpie', 'plugins', 'node_modules', '@magpie-community', 'freebuff-plugin', 'dist');
    if (fs.existsSync(dst)) {
      for (const f of fs.readdirSync(path.join(repo, 'dist'))) {
        if (/\.(js|d\.ts|map)$/.test(f)) fs.copyFileSync(path.join(repo, 'dist', f), path.join(dst, f));
      }
      console.log('installed dist into', dst);
    } else {
      console.log('magpie plugin dist not found, skipped install:', dst);
    }
  }
}

main().catch((err) => { console.error(err.message || err); process.exit(1); });