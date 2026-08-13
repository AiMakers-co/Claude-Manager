#!/usr/bin/env node
// Claude Code session dashboard — local server.
// Scans ~/.claude/projects/*/*.jsonl, builds a cached index, serves a
// browsable/searchable dashboard with full-transcript view + resume.

import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { execFile, exec as execCb, spawn as spawnChild } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const PROJECTS_DIR = path.join(HOME, '.claude', 'projects');
const CACHE_DIR = path.join(__dirname, '.cache');
const CACHE_FILE = path.join(CACHE_DIR, 'sessions-index.json');
// Default 8934; override with PORT env for local testing on an alternate port.
const PORT = Number(process.env.PORT) || 8934;

// Bridge settings surface (tray-settings port). The runtime .env the daemon
// reads at boot; editable keys mirror the old tray settings window. Secrets
// (WA_API_TOKEN) are listed by name only — their values never leave the file.
const BRIDGE_ENV_PATH = path.join(
  HOME, 'Library', 'Application Support', 'co.aimakers.whatsapp-bridge', 'bridge', '.env'
);
const BRIDGE_ENV_EDITABLE = [
  'WORKDIR', 'GROUP_NAME', 'EXTRA_GROUPS', 'PROVIDER', 'CLAUDE_MODEL', 'MODEL',
  'COMMAND_PREFIX', 'ENABLE_MENTION_TRIGGER', 'MENTION_TRIGGER', 'MENTION_TRIGGERS',
  'ALLOWED_JIDS', 'ACK_ENABLED', 'TASK_TIMEOUT_SECONDS', 'PROGRESS_INTERVAL_SECONDS',
  'PROGRESS_MAX_UPDATES', 'JOB_TIMEOUT_SECONDS', 'MAX_CONCURRENT_JOBS',
  'MAX_QUEUED_JOBS', 'WA_LOG_LEVEL', 'MEDIA_STORE',
];
const BRIDGE_ENV_SECRET = ['WA_API_TOKEN'];

const execFileP = promisify(execFile);
const execP = promisify(execCb);

const CLAUDE_DIR = path.join(HOME, '.claude');
const ACCOUNTS_REGISTRY_PATH = path.join(CLAUDE_DIR, 'accounts.json');

// ---------- ONE-STORE, ACCOUNTS-AS-KEYS credential model (R11) ----------
// The per-account CLAUDE_CONFIG_DIR isolation is GONE (one-store collapse,
// 2026-07-21). There is exactly ONE config dir — ~/.claude — for every account:
// one projects/ store, one settings.json, one instruction set. What varies per
// account is only the CREDENTIAL:
//
//   ~/.claude/accounts-keys/<slug>.credentials.json   (0600) — one key file
//                                                     per account, the REAL file
//   ~/.claude/.credentials.json                       — a SYMLINK to the active
//                                                     account's key file
//
// Switching accounts = atomically repointing that one symlink (ln -sfn
// semantics: create temp link, rename over). The CLI (and every spawned agent)
// always reads/writes ~/.claude/.credentials.json; writes land THROUGH the
// symlink in the real key file. Still zero macOS Keychain.
//
// REFRESH-PATH RULE: any write to a credential file must resolve the symlink
// and temp+rename IN THE REAL FILE'S DIRECTORY — replacing the symlink itself
// with a plain file would silently detach the active account from its key
// (writeSecretFile enforces this via realpath).
const ACCOUNTS_KEYS_DIR = path.join(CLAUDE_DIR, 'accounts-keys');
const ACTIVE_CREDS_LINK = path.join(CLAUDE_DIR, '.credentials.json');
// LEGACY (pre-collapse) root. ~/.claude-accounts proper was retired to
// ~/.claude-accounts.retired-<ts>; a transitional stub dir remains with
// <slug> -> ~/.claude symlinks so live processes that still carry the old
// CLAUDE_CONFIG_DIR resolve into the one store. We keep writing the plain-text
// active-pointer file here (transitional) for consumers that still read it
// (e.g. the bridge's 150ms pointer-file fallback); the SYMLINK is the source
// of truth, the pointer is a mirror.
const ACCOUNTS_CONFIG_ROOT = path.join(HOME, '.claude-accounts');
const ACTIVE_POINTER_PATH = path.join(ACCOUNTS_CONFIG_ROOT, 'active');

// ---------- Codex (ChatGPT) provider ----------
// Codex creds live in a FILE, not Keychain: ~/.codex/auth.json (mode 0600).
// Additional (stashed) accounts live as files under ~/.codex/accounts/<8hex>.json,
// with a separate registry at ~/.codex/accounts-registry.json mapping
// <8hex> -> { label }. The Codex registry is kept fully separate from the Claude
// one to avoid coupling the two providers.
const CODEX_DIR = path.join(HOME, '.codex');
const CODEX_AUTH_PATH = path.join(CODEX_DIR, 'auth.json');
const CODEX_ACCOUNTS_DIR = path.join(CODEX_DIR, 'accounts');
const CODEX_REGISTRY_PATH = path.join(CODEX_DIR, 'accounts-registry.json');
// OpenAI OAuth (Codex CLI client). client_id is the `aud` of the codex id_token.
// All params below are VERIFIED from the open-source Codex CLI Rust login server
// (codex-rs/login/src/server.rs + pkce.rs) — do not change without re-checking source.
//   - issuer/authorize:  https://auth.openai.com/oauth/authorize   (DEFAULT_ISSUER)
//   - token:             https://auth.openai.com/oauth/token
//   - loopback port:     1455 (DEFAULT_PORT), fallback 1457 (FALLBACK_PORT)
//   - redirect_uri:      http://localhost:<port>/auth/callback
//   - PKCE:              verifier = 64 random bytes URL-safe-base64 no-pad;
//                        challenge = base64url(sha256(verifier)); method S256
//                        (identical to Claude's makePkce — reused directly)
const CODEX_OAUTH = {
  authorizeUrl: 'https://auth.openai.com/oauth/authorize',
  tokenUrl: 'https://auth.openai.com/oauth/token',
  clientId: 'app_EMoamEEZ73f0CkXaXp7hrann',
  scope: 'openid profile email offline_access api.connectors.read api.connectors.invoke',
  loopbackPort: 1455,
  fallbackPort: 1457,
  callbackPath: '/auth/callback',
  originator: 'codex_cli_rs',
};
// OpenAI's auth-claims namespace inside a Codex JWT (id_token / access_token).
const CODEX_AUTH_CLAIM = 'https://api.openai.com/auth';

// ---------- indexing ----------

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');
  }
  return '';
}

async function parseSessionFile(filePath) {
  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  let sessionId = null;
  let cwd = null; // first cwd whose encoding matches the parent project dir (ground truth)
  let firstCwd = null; // fallback: first cwd seen in the file
  const parentDirName = path.basename(path.dirname(filePath));
  let gitBranch = null;
  let firstTimestamp = null;
  let lastTimestamp = null;
  let aiTitle = null;
  let lastPrompt = null;
  let firstUserText = null;
  let userCount = 0;
  let assistantCount = 0;
  let lineCount = 0;

  for await (const line of rl) {
    if (!line.trim()) continue;
    lineCount++;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (!sessionId && d.sessionId) sessionId = d.sessionId;
    if (d.cwd) {
      if (!firstCwd) firstCwd = d.cwd;
      // The CLI files a session under projects/<encodeProjectDir(START cwd)>/
      // and resolves --resume from that dir. Keep the FIRST cwd that matches
      // the parent folder; a session that cd's later must not change it.
      if (!cwd && encodeProjectDir(d.cwd) === parentDirName) cwd = d.cwd;
    }
    if (d.gitBranch) gitBranch = d.gitBranch;
    if (d.timestamp) {
      if (!firstTimestamp) firstTimestamp = d.timestamp;
      lastTimestamp = d.timestamp;
    }
    if (d.type === 'ai-title' && d.aiTitle) aiTitle = d.aiTitle;
    if (d.type === 'last-prompt' && d.lastPrompt) lastPrompt = d.lastPrompt;
    if (d.type === 'user') {
      userCount++;
      if (!firstUserText) {
        const t = extractText(d.message?.content);
        if (t) firstUserText = t;
      }
    }
    if (d.type === 'assistant') assistantCount++;
  }

  const title =
    (aiTitle && aiTitle.trim()) ||
    (lastPrompt && lastPrompt.trim().slice(0, 100)) ||
    (firstUserText && firstUserText.trim().slice(0, 100)) ||
    '(untitled session)';

  return {
    id: sessionId || path.basename(filePath, '.jsonl'),
    file: filePath,
    cwd: cwd || firstCwd,
    gitBranch,
    title,
    lastPrompt: lastPrompt || firstUserText || '',
    firstTimestamp,
    lastTimestamp,
    userCount,
    assistantCount,
    lineCount,
  };
}

// Session sources: ONE store — ~/.claude/projects (one-store collapse, R11).
// The per-account ~/.claude-accounts/<slug>/projects scan is gone; scanning the
// legacy root now would double-index the whole store through the transitional
// <slug> -> ~/.claude stub symlinks. account/configDir tags stay in the shape
// (null) so the index/consumers don't change.
async function listSessionSources() {
  return [{ projectsDir: PROJECTS_DIR, account: null, configDir: null }];
}

// Returns [{ file, account, configDir }] across all sources.
async function listSessionFiles() {
  const files = [];
  for (const src of await listSessionSources()) {
    let projectDirs;
    try {
      projectDirs = await fsp.readdir(src.projectsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of projectDirs) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(src.projectsDir, entry.name);
      let children;
      try {
        children = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const c of children) {
        // Only plain `<session-id>.jsonl` files are sessions. Dotted-suffix
        // siblings (`<id>.account.jsonl`, `<id>.main-pre-collapse.jsonl` — the
        // one-store collapse's preservation copies) are not resumable and must
        // not surface in Recents as broken sessions.
        if (c.isFile() && c.name.endsWith('.jsonl') && !path.basename(c.name, '.jsonl').includes('.')) {
          files.push({ file: path.join(dir, c.name), account: src.account, configDir: src.configDir });
        }
      }
    }
  }
  return files;
}

async function loadCache() {
  try {
    const raw = await fsp.readFile(CACHE_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function saveCache(cache) {
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  await fsp.writeFile(CACHE_FILE, JSON.stringify(cache));
}

let building = null;

async function buildIndex() {
  if (building) return building;
  building = (async () => {
    const cache = await loadCache();
    const files = await listSessionFiles();
    const nextCache = {};
    const results = [];

    for (const f of files) {
      const filePath = f.file;
      let stat;
      try {
        stat = await fsp.stat(filePath);
      } catch {
        continue;
      }
      const cached = cache[filePath];
      let data;
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        data = cached.data;
      } else {
        try {
          data = await parseSessionFile(filePath);
        } catch (e) {
          continue;
        }
      }
      // Tag with the owning account + its config dir (global sessions => null),
      // so RECENTS can show the account and resume can pin CLAUDE_CONFIG_DIR.
      data = { ...data, account: f.account || null, configDir: f.configDir || null };
      nextCache[filePath] = { mtimeMs: stat.mtimeMs, size: stat.size, data };
      results.push({ ...data, size: stat.size, mtimeMs: stat.mtimeMs });
    }

    await saveCache(nextCache);
    results.sort((a, b) => (b.lastTimestamp || '').localeCompare(a.lastTimestamp || ''));
    return results;
  })();
  try {
    return await building;
  } finally {
    building = null;
  }
}

// ---------- transcript rendering ----------

const TRUNCATE_AT = 6000;
function truncate(text) {
  if (typeof text !== 'string') return text;
  if (text.length <= TRUNCATE_AT) return text;
  return text.slice(0, TRUNCATE_AT) + `\n… [truncated, ${text.length - TRUNCATE_AT} more chars]`;
}

async function getTranscript(filePath) {
  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  const turns = [];

  for await (const line of rl) {
    if (!line.trim()) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }

    if (d.type === 'user') {
      const content = d.message?.content;
      if (typeof content === 'string') {
        if (content.trim()) turns.push({ role: 'user', kind: 'text', text: truncate(content), ts: d.timestamp });
      } else if (Array.isArray(content)) {
        for (const b of content) {
          if (!b) continue;
          if (b.type === 'text' && b.text?.trim()) {
            turns.push({ role: 'user', kind: 'text', text: truncate(b.text), ts: d.timestamp });
          } else if (b.type === 'tool_result') {
            const t = extractText(b.content) || (typeof b.content === 'string' ? b.content : JSON.stringify(b.content));
            turns.push({ role: 'user', kind: 'tool_result', text: truncate(t || ''), ts: d.timestamp });
          }
        }
      }
    } else if (d.type === 'assistant') {
      const content = d.message?.content;
      if (Array.isArray(content)) {
        for (const b of content) {
          if (!b) continue;
          if (b.type === 'text' && b.text?.trim()) {
            turns.push({ role: 'assistant', kind: 'text', text: truncate(b.text), ts: d.timestamp });
          } else if (b.type === 'tool_use') {
            turns.push({
              role: 'assistant',
              kind: 'tool_use',
              name: b.name,
              input: truncate(JSON.stringify(b.input, null, 2) || ''),
              ts: d.timestamp,
            });
          }
        }
      } else if (typeof content === 'string' && content.trim()) {
        turns.push({ role: 'assistant', kind: 'text', text: truncate(content), ts: d.timestamp });
      }
    }
  }

  return turns;
}

// ---------- resume ----------

function escapeAppleScriptString(s) {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// Build the shell command that resumes a session, optionally pinned to an
// account's CLAUDE_CONFIG_DIR so it always resumes on the account it ran under.
function resumeShellCommand(cwd, sessionId, configDir) {
  void configDir; // kept in the signature; one-store collapse — every store IS ~/.claude
  const dir = cwd || HOME;
  // ALWAYS pin ~/.claude explicitly. One-store collapse (R11): every session —
  // legacy, per-account, live — lives in ~/.claude/projects, and
  // ~/.claude/.credentials.json symlinks to the active account's key, so every
  // resume authenticates as the active account. The explicit export shields the
  // resume from any stale CLAUDE_CONFIG_DIR still floating in an old shell env.
  const home = path.join(HOME, '.claude');
  const prefix = `export CLAUDE_CONFIG_DIR=\\"${escapeAppleScriptString(home)}\\" && `;
  return `${prefix}cd \\"${escapeAppleScriptString(dir)}\\" && claude --resume ${escapeAppleScriptString(sessionId)}`;
}

function runOsascript(script) {
  return new Promise((resolve, reject) => {
    execFile('osascript', ['-e', script], (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function resumeSession(cwd, sessionId, configDir = null) {
  const cmd = resumeShellCommand(cwd, sessionId, configDir);
  const script = `tell application "Terminal"
    activate
    do script "${cmd}"
  end tell`;
  return runOsascript(script);
}

// Resume a session, PREFERRING the Terminal tab whose tty matches `ttyDev`
// (e.g. "/dev/ttys014") so a migrated session reappears in its original tab.
// Falls back to a new Terminal window if no tab matches (tab closed, non-Terminal
// host, or the process had no controlling tty).
async function resumeSessionInTty(cwd, sessionId, configDir, ttyDev) {
  const cmd = resumeShellCommand(cwd, sessionId, configDir);
  if (!ttyDev) return resumeSession(cwd, sessionId, configDir);
  const target = escapeAppleScriptString(ttyDev);
  const script = `tell application "Terminal"
    activate
    set targetTTY to "${target}"
    set didResume to false
    repeat with w in windows
      repeat with t in tabs of w
        try
          if (tty of t) is targetTTY then
            do script "${cmd}" in t
            set didResume to true
            exit repeat
          end if
        end try
      end repeat
      if didResume then exit repeat
    end repeat
    if not didResume then
      do script "${cmd}"
    end if
  end tell`;
  return runOsascript(script);
}

// ---------- OAuth loopback login (in-app "Add account") ----------
//
// Replaces the old `claude /login` Terminal dance with a real OAuth
// authorization-code + PKCE flow. The browser opens straight to the Claude
// login page, approves, and redirects back to THIS server's /callback route,
// which exchanges the code for tokens and stashes the account.
//
// All params below are VERIFIED from the real Claude CLI — do not change.
const OAUTH = {
  authorizeUrl: 'https://claude.com/cai/oauth/authorize',
  tokenUrl: 'https://platform.claude.com/v1/oauth/token',
  clientId: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
  redirectUri: `http://localhost:${PORT}/callback`,
  scope: 'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload',
};

// Single-flight in-memory login state. Holds secrets (code_verifier, state) —
// never logged, never persisted to disk.
let pendingLogin = null; // { code_verifier, state, createdAt, status, email, error }

function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// PKCE: verifier = 64 random bytes base64url; challenge = base64url(sha256(verifier)).
function makePkce() {
  const verifier = base64url(crypto.randomBytes(64));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

// Build the authorize URL. encodeURIComponent renders spaces in scope as %20
// (not '+'), which the auth server accepts. NOTE: deliberately no `code=true`
// (that triggers the manual code-paste page; we want a loopback redirect).
function buildAuthorizeUrl({ challenge, state, email }) {
  const pairs = [
    ['response_type', 'code'],
    ['client_id', OAUTH.clientId],
    ['redirect_uri', OAUTH.redirectUri],
    ['scope', OAUTH.scope],
    ['code_challenge', challenge],
    ['code_challenge_method', 'S256'],
    ['state', state],
  ];
  if (email) pairs.push(['login_hint', email]);
  const qs = pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  return `${OAUTH.authorizeUrl}?${qs}`;
}

// Exchange the authorization code for tokens. Tries JSON first; on a 4xx that
// looks like a format error, retries once as form-encoded. Never logs tokens.
async function exchangeCodeForTokens(code, verifier, state) {
  const fields = {
    grant_type: 'authorization_code',
    code,
    redirect_uri: OAUTH.redirectUri,
    client_id: OAUTH.clientId,
    code_verifier: verifier,
    state,
  };

  let res = await fetch(OAUTH.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(fields),
  });

  if (res.ok) {
    console.log('[login] token exchange ok via json');
    return res.json();
  }

  // JSON attempt failed — capture the error body (OAuth error JSON, not a
  // secret) so we can see WHY (e.g. invalid_grant / redirect_uri_mismatch).
  const jsonBody = await res.text().catch(() => '');
  console.log(`[login] token exchange JSON failed ${res.status}: ${jsonBody.slice(0, 400)}`);

  // Retry once form-encoded.
  const res2 = await fetch(OAUTH.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
  if (res2.ok) {
    console.log('[login] token exchange ok via form-encoded');
    return res2.json();
  }
  const formBody = await res2.text().catch(() => '');
  console.log(`[login] token exchange FORM failed ${res2.status}: ${formBody.slice(0, 400)}`);

  const err = new Error(`token exchange failed (json:${res.status} form:${res2.status})`);
  err.status = res.status;
  throw err;
}

// Pull the fields we need to build the stored blob from the profile endpoint.
async function fetchProfileForBlob(accessToken) {
  try {
    const headers = { authorization: `Bearer ${accessToken}`, ...ANTHROPIC_HEADERS_BASE };
    const res = await fetch('https://api.anthropic.com/api/oauth/profile', { headers });
    if (!res.ok) return { email: null, rateLimitTier: null, subscriptionType: null };
    const profile = await res.json();
    const rateLimitTier = profile.organization?.rate_limit_tier || null;
    const orgType = profile.organization?.organization_type || null;
    const hasMax = !!profile.account?.has_claude_max;
    const hasPro = !!profile.account?.has_claude_pro;
    let subscriptionType = null;
    if (hasMax) subscriptionType = 'max';
    else if (hasPro) subscriptionType = 'pro';
    else if (orgType) subscriptionType = orgType;
    return { email: profile.account?.email || null, rateLimitTier, subscriptionType };
  } catch {
    return { email: null, rateLimitTier: null, subscriptionType: null };
  }
}

// Given a raw token response, build the stored blob in the existing shape and
// write it straight into the account's per-account config dir (file-only, no
// Keychain), keyed by email->slug, then register it. Never logs the blob.
async function completeLoginFromTokens(tokenResp) {
  const accessToken = tokenResp.access_token;
  if (!accessToken) throw new Error('token response missing access_token');
  const refreshToken = tokenResp.refresh_token || null;

  let expiresAt;
  if (typeof tokenResp.expires_in === 'number') expiresAt = Date.now() + tokenResp.expires_in * 1000;
  else if (typeof tokenResp.expires_at === 'number') expiresAt = tokenResp.expires_at;
  else expiresAt = Date.now() + 3600 * 1000;

  const prof = await fetchProfileForBlob(accessToken);
  const email = prof.email;
  if (!email) throw new Error('could not resolve account email from profile');

  const blob = {
    claudeAiOauth: {
      accessToken,
      refreshToken,
      expiresAt,
      scopes: OAUTH.scope.split(' '),
      subscriptionType: prof.subscriptionType,
      rateLimitTier: prof.rateLimitTier,
    },
  };
  const raw = JSON.stringify(blob);
  const slug = accountSlug(email);

  // Write straight into the account's key file (accounts-keys/<slug>…, 0600).
  await ensureAccountKeyFile(email, raw);
  await registerLabel(slug, email, email, 'ok');

  // Do NOT auto-activate the newly-added account. Adding an account only
  // stores it; the active pointer stays untouched (so adding never switches you
  // onto a fresh/maxed account by surprise). The user switches deliberately via
  // the switcher, which has its own confirmation.
  accountCache.clear();
  return { service: slug, email };
}

function escapeHtmlServer(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Minimal self-contained page shown in the browser after redirect.
function callbackPage(message, ok) {
  const accent = ok ? '#7fbf7f' : '#d4685a';
  return `<!doctype html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI Ops</title>
<style>
  body{margin:0;background:#0e0f11;color:#e7e8ea;
    font:15px/1.6 -apple-system,"Helvetica Neue",Helvetica,Arial,sans-serif;
    display:flex;align-items:center;justify-content:center;min-height:100vh}
  .card{background:#16181c;border:1px solid #2a2d33;border-radius:12px;
    padding:32px 40px;text-align:center;max-width:440px}
  .dot{color:${accent};font-size:34px;line-height:1;margin-bottom:12px}
  h1{font-size:16px;font-weight:600;margin:0 0 8px}
  p{color:#9a9ea6;font-size:13px;margin:0}
</style></head>
<body><div class="card"><div class="dot">${ok ? '&#10003;' : '&#33;'}</div>
<h1>${message}</h1>
<p>${ok ? 'This tab will close automatically.' : 'You can close this tab and try again from the dashboard.'}</p>
</div>${ok ? '<script>setTimeout(function(){window.close()},2000)</script>' : ''}</body></html>`;
}

// ---------- accounts: file-only credentials + Claude usage ----------

// NOTE ON SECRETS: never log accessToken/refreshToken. Only slugs, emails, and
// status make it into console.log or server.log.

// Path to an account's on-disk credential KEY file (the ONLY store — no
// Keychain, no per-account dirs). This is the REAL file the active symlink
// (~/.claude/.credentials.json) points at when the account is active.
function accountCredsPath(slug) {
  return path.join(ACCOUNTS_KEYS_DIR, `${slug}.credentials.json`);
}

// Read a slug's raw credentials JSON string (or null if absent/unreadable).
async function readAccountCreds(slug) {
  return readFileSafe(accountCredsPath(slug));
}

// ---------- active account: pointer file + CLI-owned live credential ----------
// ARCHITECTURE CHANGE (2026-07-25, after the symlink died in the field): the
// claude CLI does NOT cooperate with a symlinked credentials file — its token
// rotation replaces the file (severing the link) and some flows delete it.
// So: ~/.claude/.credentials.json is a REGULAR FILE owned by the CLI; the
// POINTER FILE names the active slug; the server MIRRORS the live file into
// accounts-keys/<active-slug> (mirrorActiveLive) so rotations are never lost.

// The pointer file is the authority; a legacy symlink is honored as fallback.
async function readActiveSlug() {
  const raw = await readFileSafe(ACTIVE_POINTER_PATH);
  if (raw && raw.trim()) return raw.trim();
  try {
    const target = await fsp.readlink(ACTIVE_CREDS_LINK);
    const abs = path.resolve(path.dirname(ACTIVE_CREDS_LINK), target);
    if (path.dirname(abs) === ACCOUNTS_KEYS_DIR && abs.endsWith('.credentials.json')) {
      const slug = path.basename(abs, '.credentials.json');
      if (slug) return slug;
    }
  } catch { /* not a symlink / missing */ }
  return null;
}

// Mirror the CLI-owned live file into the active slug's key file (and heal the
// live file FROM the key file if it's missing). Runs before any store read
// that matters, so CLI token rotations always land in the store. Identity
// mismatches (a raw /login as another account) are NOT resolved here — the
// token-keyed profile check + adoption in buildAccountsList handles those.
async function mirrorActiveLive() {
  const slug = await readActiveSlug();
  if (!slug) return;
  const keyPath = accountCredsPath(slug);
  let liveRaw = null, liveIsFile = false;
  try {
    const st = await fsp.lstat(ACTIVE_CREDS_LINK);
    liveIsFile = st.isFile();
    if (liveIsFile) liveRaw = await readFileSafe(ACTIVE_CREDS_LINK);
  } catch { /* live file missing */ }
  const keyRaw = await readFileSafe(keyPath);
  if (liveIsFile && liveRaw && normalizeBlob(liveRaw)) {
    if (liveRaw !== keyRaw) {
      try {
        await writeSecretFile(keyPath, liveRaw);
        console.log(`[mirror] live credential rotated — mirrored into '${slug}'`);
      } catch (e) { console.log(`[mirror] key write failed: ${e.message}`); }
    }
    return;
  }
  // Live file absent (CLI deleted it / fresh boot) — heal it from the store.
  if (keyRaw) {
    try {
      const tmp = ACTIVE_CREDS_LINK + '.tmp-' + process.pid;
      await fsp.rm(ACTIVE_CREDS_LINK, { force: true }); // clears a dead symlink too
      await fsp.writeFile(tmp, keyRaw, { mode: 0o600 });
      await fsp.rename(tmp, ACTIVE_CREDS_LINK);
      console.log(`[mirror] live credential missing — restored from '${slug}'`);
    } catch (e) { console.log(`[mirror] live restore failed: ${e.message}`); }
  }
}

// One-store collapse: the active config dir IS ~/.claude, always.
async function resolveActiveConfigDir() {
  return CLAUDE_DIR;
}

// Push CLAUDE_CONFIG_DIR into the launchd/GUI session env. One-store collapse:
// the value is ALWAYS ~/.claude — kept as a boot task so a stale pre-collapse
// value (an old account dir) gets overwritten. Fire-and-forget; non-fatal.
function applyLaunchctlEnv(dir) {
  if (process.platform !== 'darwin') return;
  try { execFile('launchctl', ['setenv', 'CLAUDE_CONFIG_DIR', dir || CLAUDE_DIR], () => {}); } catch {}
}

// Activate `slug`'s key: atomically repoint ~/.claude/.credentials.json at the
// account's accounts-keys file (ln -sfn semantics — build a temp symlink, then
// rename over, so there is never a moment without a credential path). Also
// mirrors the slug into the legacy pointer file + a transitional
// ~/.claude-accounts/<slug> -> ~/.claude stub (pre-collapse consumers), and
// re-asserts CLAUDE_CONFIG_DIR=~/.claude in the launchd env.
async function writeActiveSlug(slug) {
  // Regular-file copy, NOT a symlink (2026-07-25): the CLI severs symlinks on
  // rotation and may delete the file; mirrorActiveLive() carries rotations
  // back into the store. Pointer file (below) is the active-slug authority.
  const keyRaw = await readAccountCreds(slug);
  if (!keyRaw) throw new Error(`no credentials on file for '${slug}'`);
  const tmp = ACTIVE_CREDS_LINK + '.tmp-' + process.pid + '-' + Date.now();
  await fsp.rm(ACTIVE_CREDS_LINK, { force: true }); // clears any legacy symlink
  await fsp.writeFile(tmp, keyRaw, { mode: 0o600 });
  try {
    await fsp.rename(tmp, ACTIVE_CREDS_LINK); // atomic, never a gap
  } catch (e) {
    try { await fsp.unlink(tmp); } catch {}
    throw e;
  }
  // Transitional mirrors — best-effort, the symlink above is the truth.
  try {
    await fsp.mkdir(ACCOUNTS_CONFIG_ROOT, { recursive: true });
    try { await fsp.symlink(CLAUDE_DIR, path.join(ACCOUNTS_CONFIG_ROOT, slug)); } catch { /* exists */ }
    const ptmp = ACTIVE_POINTER_PATH + '.tmp-' + process.pid;
    await fsp.writeFile(ptmp, `${slug}\n`, { mode: 0o644 });
    await fsp.rename(ptmp, ACTIVE_POINTER_PATH);
  } catch { /* legacy mirror only */ }
  applyLaunchctlEnv(CLAUDE_DIR);
}

// Normalize a raw keychain blob into { accessToken, refreshToken, expiresAt,
// scopes, subscriptionType, rateLimitTier }. Returns null if the blob isn't
// a recognizable Claude credential (e.g. an mcpOAuth plugin-auth blob).
function normalizeBlob(raw) {
  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  let oauth = parsed.claudeAiOauth;
  if (typeof oauth === 'string') {
    try {
      oauth = JSON.parse(oauth);
    } catch {
      oauth = null;
    }
  }

  if (oauth && typeof oauth === 'object' && oauth.accessToken) {
    return {
      accessToken: oauth.accessToken,
      refreshToken: oauth.refreshToken || null,
      expiresAt: oauth.expiresAt ?? null,
      scopes: oauth.scopes || null,
      subscriptionType: oauth.subscriptionType || null,
      rateLimitTier: oauth.rateLimitTier || null,
    };
  }

  // Flat shape, e.g. some third-party tools: { access_token, refresh_token, expires_at }
  if (typeof parsed.access_token === 'string') {
    return {
      accessToken: parsed.access_token,
      refreshToken: parsed.refresh_token || null,
      expiresAt: parsed.expires_at ?? null,
      scopes: parsed.scopes || null,
      subscriptionType: parsed.subscriptionType || null,
      rateLimitTier: parsed.rateLimitTier || null,
    };
  }

  return null; // not a Claude credential blob (e.g. mcpOAuth plugin auth)
}

function planLabel(rateLimitTier) {
  if (!rateLimitTier) return null;
  if (rateLimitTier === 'default_claude_max_20x') return 'Max 20x';
  if (rateLimitTier === 'default_claude_max_5x') return 'Max 5x';
  if (rateLimitTier.includes('pro')) return 'Pro';
  return rateLimitTier;
}

const ANTHROPIC_HEADERS_BASE = {
  'anthropic-beta': 'oauth-2025-04-20',
};

// Fetch /usage with one retry on 429. IMPORTANT: a 429 here means the usage
// ENDPOINT throttled our request (too many rapid calls) — it does NOT mean the
// account is at its usage limit. A genuinely maxed account returns 200 with
// percent=100 bars. So 429 => "usage temporarily unavailable", never "at limit".
async function fetchUsageWithRetry(headers) {
  // The /usage endpoint throttles intermittently under load (the active account
  // 429s often but 200s if you retry). Up to 3 attempts with increasing backoff.
  const backoffs = [700, 1500];
  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try {
      res = await fetch('https://api.anthropic.com/api/oauth/usage', { headers });
    } catch {
      return { ok: false, status: 0 };
    }
    if (res.ok) return { ok: true, json: await res.json() };
    if (res.status === 429 && attempt < backoffs.length) {
      await new Promise((r) => setTimeout(r, backoffs[attempt]));
      continue;
    }
    return { ok: false, status: res.status };
  }
  return { ok: false, status: 429 };
}

// Last successfully-fetched usage per account (keyed by stable email). When a
// fresh /usage fetch fails (429 throttle), we fall back to this so the account —
// especially the ACTIVE one under load — shows its last-known bars with a
// "stale" marker instead of blanking to "Usage unavailable".
const lastGoodUsage = new Map(); // email -> { usage, ts }
const USAGE_CACHE_FILE = path.join(CACHE_DIR, 'usage-cache.json');

// Persist last-good usage to disk so a heavily-throttled account (esp. the
// active one) still shows its last-known bars immediately after a restart,
// rather than blanking until it wins a race with the throttled /usage endpoint.
function saveUsageCache() {
  fsp.mkdir(CACHE_DIR, { recursive: true })
    .then(() => fsp.writeFile(USAGE_CACHE_FILE, JSON.stringify([...lastGoodUsage])))
    .catch(() => {}); // fire-and-forget; not critical
}
async function loadUsageCache() {
  try {
    const raw = await fsp.readFile(USAGE_CACHE_FILE, 'utf8');
    for (const [email, v] of JSON.parse(raw)) {
      if (email && v && v.usage) lastGoodUsage.set(email, v);
    }
  } catch { /* no cache yet */ }
}

async function fetchProfileAndUsage(accessToken) {
  const headers = { authorization: `Bearer ${accessToken}`, ...ANTHROPIC_HEADERS_BASE };
  // Token validity is determined by the PROFILE call only.
  let profileRes;
  try {
    profileRes = await fetch('https://api.anthropic.com/api/oauth/profile', { headers });
  } catch {
    return { status: 'error', error: 'network error' };
  }
  if (profileRes.status === 401 || profileRes.status === 403) {
    return { status: 'needs_refresh' };
  }
  if (!profileRes.ok) {
    return { status: 'error', error: `profile:${profileRes.status}` };
  }

  const profile = await profileRes.json();

  // Usage is best-effort with a retry. If we still can't fetch it, degrade
  // (status stays 'ok') and mark usageUnavailable — NOT "at limit".
  const email = profile.account?.email || null;
  const usageResult = await fetchUsageWithRetry(headers);
  let usage = null;
  let usageError = null;
  let usageStale = false;
  let usageAsOf = null;
  if (usageResult.ok) {
    const u = usageResult.json;
    const limits = (u.limits || []).map((l) => {
      let label = l.kind;
      if (l.kind === 'session') label = 'Current session';
      else if (l.kind === 'weekly_all') label = 'All models';
      else if (l.kind === 'weekly_scoped') label = l.scope?.model?.display_name || l.kind;
      return { ...l, label };
    });
    usage = { limits, five_hour: u.five_hour || null, seven_day: u.seven_day || null };
    if (email) { lastGoodUsage.set(email, { usage, ts: Date.now() }); saveUsageCache(); }
  } else {
    // Endpoint threw/throttled — fall back to the last-known usage so the
    // account still shows its bars (marked stale), NOT a blank "unavailable".
    const cached = email ? lastGoodUsage.get(email) : null;
    if (cached) {
      usage = cached.usage;
      usageStale = true;
      usageAsOf = cached.ts;
    } else {
      usageError = String(usageResult.status);
    }
  }

  return {
    status: 'ok',
    email,
    fullName: profile.account?.full_name || null,
    hasMax: !!profile.account?.has_claude_max,
    hasPro: !!profile.account?.has_claude_pro,
    plan: planLabel(profile.organization?.rate_limit_tier),
    usage,
    usageError,
    usageStale,
    usageAsOf,
  };
}

// service -> { data, ts } — keyed by service+tokenHash so a rotated token
// (e.g. after `claude` refreshes it, or after activate) auto-invalidates.
const accountCache = new Map();
const ACCOUNT_CACHE_TTL_MS = 60_000;

async function getAccountInfoCached(service, accessToken) {
  const tokenHash = crypto.createHash('sha256').update(accessToken).digest('hex').slice(0, 12);
  const key = `${service}:${tokenHash}`;
  const cached = accountCache.get(key);
  if (cached && Date.now() - cached.ts < ACCOUNT_CACHE_TTL_MS) {
    return cached.data;
  }
  let data;
  try {
    data = await fetchProfileAndUsage(accessToken);
  } catch (e) {
    data = { status: 'error', error: 'network error' };
  }
  accountCache.set(key, { data, ts: Date.now() });
  return data;
}

async function loadAccountsRegistry() {
  try {
    const raw = await fsp.readFile(ACCOUNTS_REGISTRY_PATH, 'utf8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

let writeSecretSeq = 0;
async function writeSecretFile(filePath, contents) {
  // WRITE-THROUGH RULE (R11): if the target is a symlink (or sits behind one —
  // e.g. ~/.claude/.credentials.json -> accounts-keys/<slug>…), resolve it and
  // write the REAL file, temp+rename IN THAT directory. Renaming a temp over
  // the symlink path itself would replace the LINK with a plain file and
  // silently detach the active account from its key.
  let target = filePath;
  try { target = await fsp.realpath(filePath); } catch { /* new file — write at the given path */ }
  // Per-call unique tmp name: pid alone collides when two writes to the same
  // target overlap inside this one process (the loser's rename ENOENTs after
  // the winner renamed the shared tmp away).
  const tmp = target + '.tmp-' + process.pid + '-' + (++writeSecretSeq);
  await fsp.writeFile(tmp, contents, { mode: 0o600 });
  await fsp.chmod(tmp, 0o600);
  await fsp.rename(tmp, target);
  await fsp.chmod(target, 0o600);
}

// Refresh tokens are SINGLE-USE: two concurrent refreshes for the same account
// both POST the same token — the loser gets HTTP 400 invalid_grant, which (for
// Claude) marks a perfectly healthy account 'dead' in the registry. Serialize
// per key: concurrent callers share the one in-flight refresh promise.
const refreshInFlight = new Map();
function dedupeRefresh(key, run) {
  const existing = refreshInFlight.get(key);
  if (existing) return existing;
  const p = run().finally(() => refreshInFlight.delete(key));
  refreshInFlight.set(key, p);
  return p;
}

// Use a stored refresh token to mint a fresh access token, and persist the
// rotated pair back to the account's accounts-keys/<slug>.credentials.json in
// the blob's original shape. accountCredsPath targets the REAL key file
// directly (never the ~/.claude/.credentials.json symlink), and writeSecretFile
// additionally resolves any symlink and temp+renames in the real file's
// directory — the active symlink is never replaced by a refresh.
// Refresh tokens are SINGLE-USE — the new one is written to disk
// BEFORE it is used (persist-first ordering), so a crash mid-refresh never loses
// the only usable refresh token. Returns the updated normalized blob, or null if
// refresh is impossible/failed. On an HTTP 400 (invalid_grant → refresh token
// truly dead) the registry status is set 'dead' and the account is never
// auto-retried until a re-login. Mirrors Codex's refreshCodexToken. Never logs
// tokens.
async function refreshAccountToken(slug) {
  // Serialized per slug — see dedupeRefresh. Concurrent triggers (agent-env,
  // dashboard /api/accounts build, activate) share one in-flight refresh
  // instead of racing the single-use refresh token against each other.
  return dedupeRefresh(`claude:${slug}`, () => doRefreshAccountToken(slug));
}
async function doRefreshAccountToken(slug) {
  const raw = await readAccountCreds(slug);
  const norm = normalizeBlob(raw);
  if (!norm || !norm.refreshToken) return null;

  let resp;
  try {
    resp = await fetch(OAUTH.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: norm.refreshToken,
        client_id: OAUTH.clientId,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return null; // network error / timeout — transient, don't mark dead
  }
  if (!resp.ok) {
    console.log(`[refresh] ${slug}: refresh grant failed ${resp.status}`);
    if (resp.status === 400) {
      // invalid_grant — but a SEPARATE process (e.g. the CLI self-refreshing
      // after the bridge's 150ms budget fell back to the pointer file) may have
      // consumed this single-use token and already persisted the rotated pair.
      // Re-read the file: if the refresh token on disk changed under us, the
      // account is healthy — return the rotated creds instead of bricking it.
      const rawNow = await readAccountCreds(slug);
      const normNow = normalizeBlob(rawNow);
      if (normNow?.refreshToken && normNow.refreshToken !== norm.refreshToken) {
        console.log(`[refresh] ${slug}: lost race to concurrent external refresh; using rotated creds from disk`);
        await setRegistryStatus(slug, 'ok').catch(() => {});
        return normNow;
      }
      // → the refresh token is truly dead. Mark it and never auto-retry until
      // the user re-logs in.
      await setRegistryStatus(slug, 'dead').catch(() => {});
    }
    return null;
  }
  let tok;
  try { tok = await resp.json(); } catch { return null; }
  if (!tok.access_token) return null;

  const newExpiresAt = typeof tok.expires_in === 'number'
    ? Date.now() + tok.expires_in * 1000
    : (typeof tok.expires_at === 'number' ? tok.expires_at : Date.now() + 3600 * 1000);

  // Rewrite the blob preserving its original shape — only rotate the token trio.
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  if (parsed && parsed.claudeAiOauth) {
    let o = parsed.claudeAiOauth;
    const wasString = typeof o === 'string';
    if (wasString) { try { o = JSON.parse(o); } catch { o = {}; } }
    o.accessToken = tok.access_token;
    o.refreshToken = tok.refresh_token || norm.refreshToken;
    o.expiresAt = newExpiresAt;
    parsed.claudeAiOauth = wasString ? JSON.stringify(o) : o;
  } else if (parsed && parsed.access_token) {
    parsed.access_token = tok.access_token;
    parsed.refresh_token = tok.refresh_token || norm.refreshToken;
    parsed.expires_at = newExpiresAt;
  } else {
    parsed = {
      claudeAiOauth: {
        accessToken: tok.access_token,
        refreshToken: tok.refresh_token || norm.refreshToken,
        expiresAt: newExpiresAt,
        scopes: norm.scopes,
        subscriptionType: norm.subscriptionType,
        rateLimitTier: norm.rateLimitTier,
      },
    };
  }

  const newRaw = JSON.stringify(parsed);
  // Persist-first: write the rotated tokens to disk BEFORE returning them for
  // use, so the single-use refresh token can never be lost on a crash.
  try {
    await writeSecretFile(accountCredsPath(slug), newRaw);
  } catch {
    console.log(`[refresh] ${slug}: creds write-back failed`);
    return null;
  }
  await setRegistryStatus(slug, 'ok').catch(() => {});
  await syncCredShadow(slug); // rotated pair is the only valid one — shadow it now
  // Active account: the CLI reads/writes the live file — push the rotated pair
  // there too, or the CLI keeps a consumed token and 401s (2026-07-25).
  try {
    if ((await readActiveSlug()) === slug) {
      const tmp = ACTIVE_CREDS_LINK + '.tmp-' + process.pid;
      await fsp.rm(ACTIVE_CREDS_LINK, { force: true });
      await fsp.writeFile(tmp, newRaw, { mode: 0o600 });
      await fsp.rename(tmp, ACTIVE_CREDS_LINK);
    }
  } catch (e) { console.log(`[refresh] ${slug}: live-file sync failed: ${e.message}`); }
  console.log(`[refresh] ${slug}: access token refreshed`);
  return normalizeBlob(newRaw);
}

// Discover every Claude account: scan ~/.claude/accounts-keys/ for
// <slug>.credentials.json files that normalize to a Claude credential. Email
// comes from the registry (accounts.json). Mirrors Codex's
// discoverCodexAccounts. Never throws if the keys dir is absent.
async function discoverClaudeAccounts() {
  const activeSlug = await readActiveSlug();
  const registry = await loadAccountsRegistry();
  const found = [];
  let entries = [];
  try { entries = await fsp.readdir(ACCOUNTS_KEYS_DIR, { withFileTypes: true }); }
  catch { entries = []; }
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.credentials.json')) continue;
    const slug = e.name.slice(0, -'.credentials.json'.length);
    if (!slug) continue;
    const raw = await readAccountCreds(slug);
    const norm = normalizeBlob(raw);
    if (!norm) continue; // not a usable Claude credential — skip
    const meta = registry[slug] || {};
    const email = meta.email || (meta.label && String(meta.label).includes('@') ? meta.label : null);
    found.push({ slug, raw, norm, email, isActive: slug === activeSlug });
  }
  return found;
}

// Build the Claude slice of the unified accounts list. UNION of (a) every
// account dir holding usable credentials and (b) every registry entry (so an
// account that needs re-login still shows a card the user can act on). Only the
// ACTIVE account auto-refreshes in the background here; others refresh
// on-demand at activate. Mirrors buildCodexAccountsList.
// ---------- external-login adoption (Mark, 2026-07-23) --------------------
// A raw `claude /login` in a terminal writes THROUGH the active-credential
// symlink: the key file keeps its old NAME but now holds a different
// account's tokens — a silent identity lie. Detected here (the accounts poll
// already fetches the live profile): re-file the key under its true slug,
// repoint the symlink, register the account, mark the overwritten one
// needs_relogin (its tokens are genuinely gone — the CLI clobbered them),
// and queue a notification. Never mislabel, never pretend.
const adoptionNotices = [];
let adoptionInFlight = false;
// Shadow copies of each account's last identity-verified credentials.
// Purpose: a raw `claude /login` writes the NEW account's tokens through the
// symlink, physically overwriting the old account's file. Anthropic does not
// revoke the old grant server-side on a new login, so the shadow's token pair
// stays valid — adoption restores it and the clobbered account never needs a
// re-add. Synced at every refresh persist and every identity-verified poll,
// so it only misses a rotation that lands in the seconds before a clobber.
const SHADOW_DIR = path.join(HOME, '.claude', 'accounts-keys', '.shadow');
async function syncCredShadow(slug) {
  try {
    await fsp.mkdir(SHADOW_DIR, { recursive: true, mode: 0o700 });
    const dst = path.join(SHADOW_DIR, `${slug}.credentials.json`);
    await fsp.copyFile(accountCredsPath(slug), dst);
    await fsp.chmod(dst, 0o600);
  } catch { /* best-effort — worst case is a needs_relogin fallback */ }
}

async function adoptExternalLogin(oldSlug, email) {
  if (adoptionInFlight) return null;
  const newSlug = accountSlug(email);
  if (!newSlug || newSlug === oldSlug) return null;
  adoptionInFlight = true;
  try {
    const oldPath = accountCredsPath(oldSlug);
    const newPath = accountCredsPath(newSlug);
    await fsp.copyFile(oldPath, newPath);
    await fsp.chmod(newPath, 0o600);
    // Atomic symlink swap, same pattern as activateAccount.
    const link = path.join(HOME, '.claude', '.credentials.json');
    const tmp = `${link}.tmp-${process.pid}`;
    await fsp.rm(tmp, { force: true });
    await fsp.symlink(newPath, tmp);
    await fsp.rename(tmp, link);
    // The old-named file duplicates the new identity. Shadow-restore: put the
    // old account's last verified token pair back so it stays signed in. Only
    // if no shadow exists yet does it fall back to needs_relogin.
    await syncCredShadow(newSlug);
    let restored = false;
    try {
      await fsp.copyFile(path.join(SHADOW_DIR, `${oldSlug}.credentials.json`), oldPath);
      await fsp.chmod(oldPath, 0o600);
      restored = true;
    } catch {
      await fsp.rm(oldPath, { force: true });
    }
    await writeActiveSlug(newSlug);
    const registry = await loadAccountsRegistry();
    const oldMeta = registry[oldSlug] || {};
    await registerLabel(newSlug, email, email, 'ok').catch(() => {});
    await registerLabel(oldSlug, oldMeta.label || oldSlug, oldMeta.email || null, restored ? 'ok' : 'needs_relogin').catch(() => {});
    adoptionNotices.push({
      key: `${newSlug}:${Date.now()}`,
      line: restored
        ? `login switch: active account is now ${email}; ${oldMeta.label || oldSlug} stays signed in`
        : `external login adopted: active account is now ${email}; ${oldMeta.label || oldSlug} needs a re-login when you next want it`,
    });
    console.log(`[adopt] active credential belonged to ${email} — adopted as '${newSlug}'; '${oldSlug}' ${restored ? 'restored from shadow' : 'marked needs_relogin'}`);
    return newSlug;
  } finally {
    adoptionInFlight = false;
  }
}

async function buildAccountsList() {
  // CLI rotations land in the live file — pull them into the store FIRST so
  // every read below (and any refresh) uses the current token pair.
  await mirrorActiveLive();
  const registry = await loadAccountsRegistry();
  const discovered = await discoverClaudeAccounts();
  const activeSlug = await readActiveSlug();

  const bySlug = new Map();
  for (const d of discovered) bySlug.set(d.slug, d);

  const slugs = new Set([...Object.keys(registry), ...bySlug.keys()]);

  const out = await Promise.all(
    [...slugs].map(async (slug) => {
      const meta = registry[slug] || {};
      const d = bySlug.get(slug);
      const isActive = slug === activeSlug;

      // Registry-only (no usable creds on disk) → the account needs a re-login.
      if (!d) {
        return {
          service: slug,
          isActive,
          email: meta.email || (meta.label && meta.label.includes('@') ? meta.label : null),
          plan: null,
          // Map the persisted registry status onto a value the UI understands:
          // both 'dead' and 'needs_relogin' present as "session expired, re-add".
          status: 'needs_refresh',
          usage: null,
        };
      }

      let norm = d.norm;
      // Proactive refresh — EVERY account, active or not (Mark, 2026-07-25:
      // "log in once, like the rest of my systems" — idle accounts must never
      // decay into 'expired'). Still never once marked 'dead' (invalid_grant):
      // a dead refresh token must not be retried until the user re-logs in.
      // Safe for non-active accounts: the server is their only token consumer,
      // refreshes are deduped, and the 400-race recovery re-reads disk.
      if (meta.status !== 'dead' &&
          norm.refreshToken && norm.expiresAt && norm.expiresAt <= Date.now() + 60_000) {
        const refreshed = await refreshAccountToken(slug);
        if (refreshed) norm = refreshed;
      }

      let info = await getAccountInfoCached(slug, norm.accessToken);
      // Reactive refresh — every account (same rationale as proactive above):
      // token looked valid but the API rejected it; one refresh before degrading.
      if (info.status === 'needs_refresh' && meta.status !== 'dead' && norm.refreshToken) {
        const refreshed = await refreshAccountToken(slug);
        if (refreshed) {
          norm = refreshed;
          info = await getAccountInfoCached(slug, norm.accessToken);
        }
      }

      // External-login adoption: the live profile's identity outranks the
      // file's name. Mismatch on the ACTIVE account = a raw CLI login wrote a
      // different account's tokens through the symlink — adopt it properly.
      if (isActive && info.status === 'ok' && info.email && accountSlug(info.email) !== slug) {
        const adopted = await adoptExternalLogin(slug, info.email)
          .catch((e) => { console.log(`[adopt] failed: ${e.message}`); return null; });
        if (adopted) {
          return {
            service: adopted,
            isActive: true,
            email: info.email,
            plan: info.plan || null,
            status: 'ok',
            usage: info.usage ?? null,
          };
        }
      }

      // Learn/repair registry email + status from the live profile — but never
      // learn a FOREIGN identity onto this slug (that's adoption's job above;
      // formalizing the mislabel here was the old failure mode).
      const learnedEmail = info.status === 'ok' ? (info.email || d.email || meta.email || null)
                                                : (d.email || meta.email || null);
      // Never learn a FOREIGN identity onto this slug — that's adoption's job
      // above; formalizing the mislabel here was the old failure mode.
      const foreignIdentity = Boolean(learnedEmail) && learnedEmail.includes('@')
        && accountSlug(learnedEmail) !== slug;
      const regStatus = info.status === 'ok' ? 'ok'
                       : info.status === 'needs_refresh' ? (meta.status === 'dead' ? 'dead' : 'needs_relogin')
                       : meta.status || 'ok';
      if (learnedEmail && !foreignIdentity
          && (meta.label !== learnedEmail || meta.email !== learnedEmail || meta.status !== regStatus)) {
        await registerLabel(slug, meta.label || learnedEmail, learnedEmail, regStatus).catch(() => {});
      }
      // Identity verified fresh against THIS file's token (cache is token-keyed,
      // so a clobbered file can never be shadowed under the wrong slug).
      if (info.status === 'ok' && info.email && accountSlug(info.email) === slug) {
        await syncCredShadow(slug);
      }

      const base = {
        service: slug,
        isActive,
        email: learnedEmail || info.email || null,
        plan: info.plan || null,
        status: info.status,
      };
      if (info.status === 'ok') {
        base.usage = info.usage;               // may be last-known (stale) or null
        if (info.usageError) base.usageError = info.usageError;
        if (info.usageStale) { base.usageStale = true; base.usageAsOf = info.usageAsOf; }
      } else if (info.status === 'error') {
        base.error = info.error;
      }
      return base;
    })
  );

  return out;
}

// Switch the active account (accounts-as-keys): validate the target KEY file
// holds usable credentials, JIT-refresh it if stale, then atomically repoint
// the ~/.claude/.credentials.json symlink at it (writeActiveSlug — ln -sfn
// semantics), mirror the legacy pointer, and re-assert
// CLAUDE_CONFIG_DIR=~/.claude in the launchd env. Running sessions keep the
// token they already hold; NEW sessions read the swapped key. The optional
// kill+resume migration of running sessions is driven separately by the
// endpoint (startMigration). Mirrors Codex's activateCodexAccount.
async function activateAccount(targetSlug) {
  if (!targetSlug || typeof targetSlug !== 'string') {
    const err = new Error('service is required'); err.code = 'INVALID'; throw err;
  }
  if (!isSafeSlug(targetSlug)) {
    const err = new Error('invalid slug'); err.code = 'INVALID'; throw err;
  }
  const targetRaw = await readAccountCreds(targetSlug);
  if (!targetRaw) {
    const err = new Error('account not found (no key file on disk — re-login required)');
    err.code = 'NOT_FOUND';
    throw err;
  }
  const targetNorm = normalizeBlob(targetRaw);
  if (!targetNorm) {
    const err = new Error('account key file does not hold a Claude credential');
    err.code = 'INVALID';
    throw err;
  }

  // On-demand refresh for the account we're switching TO if its token is stale,
  // so the switched-in account is immediately usable (background auto-refresh
  // only ever touches the active account). Skip if marked dead.
  const meta = (await loadAccountsRegistry())[targetSlug] || {};
  if (meta.status !== 'dead' &&
      targetNorm.refreshToken && targetNorm.expiresAt && targetNorm.expiresAt <= Date.now() + 60_000) {
    await refreshAccountToken(targetSlug).catch(() => {});
  }

  // Promote it: atomically swap the active-key symlink (+ legacy mirrors).
  await writeActiveSlug(targetSlug);

  // Invalidate cache so the next /api/accounts poll reflects reality.
  accountCache.clear();

  return { ok: true, activeService: targetSlug };
}

// Import a pasted credential blob straight into an accounts-keys file
// (file-only, no Keychain), keyed by email->slug, and register it. Never
// activates. Mirrors importCodexAccount.
async function importAccount(jsonText, label) {
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    const err = new Error('invalid JSON');
    err.code = 'INVALID';
    throw err;
  }

  // Accept either the full { claudeAiOauth: {...} } wrapper or the bare
  // inner object — store consistently in the wrapper shape.
  let toStore;
  if (parsed && parsed.claudeAiOauth) {
    toStore = parsed;
  } else if (parsed && parsed.accessToken) {
    toStore = { claudeAiOauth: parsed };
  } else {
    toStore = parsed; // may still normalize (e.g. flat access_token shape)
  }

  const raw = JSON.stringify(toStore);
  const norm = normalizeBlob(raw);
  if (!norm) {
    const err = new Error('does not look like a claudeAiOauth credential blob');
    err.code = 'INVALID';
    throw err;
  }

  // Resolve the owning email so we can pick a stable slug. Prefer an emailish
  // label; else fetch the profile from the token.
  let email = (label && label.includes('@')) ? label : null;
  const info = await getAccountInfoCached('import-probe', norm.accessToken);
  if (!email && info.status === 'ok' && info.email) email = info.email;
  if (!email) {
    const err = new Error('could not resolve account email (pass an email label or a valid token)');
    err.code = 'INVALID';
    throw err;
  }

  const slug = accountSlug(email);
  await ensureAccountKeyFile(email, raw);
  await registerLabel(slug, label || email, email, info.status === 'ok' ? 'ok' : 'needs_relogin');

  return {
    service: slug,
    isActive: false,
    email: label || email,
    plan: info.plan || null,
    status: info.status,
    usage: info.status === 'ok' ? info.usage : undefined,
    error: info.status === 'error' ? info.error : undefined,
  };
}

// Upsert a registry entry. New shape: { [slug]: { label, email, status } }.
// status ∈ 'ok' | 'dead' | 'needs_relogin'. Idempotent — no write if unchanged.
async function registerLabel(slug, label, email, status) {
  if (!slug) return;
  const registry = await loadAccountsRegistry();
  const cur = registry[slug] || {};
  const next = {
    label: label ?? cur.label ?? email ?? null,
    email: email ?? cur.email ?? (label && String(label).includes('@') ? label : null),
    status: status ?? cur.status ?? 'ok',
  };
  if (cur.label === next.label && cur.email === next.email && cur.status === next.status) return;
  registry[slug] = next;
  await writeSecretFile(ACCOUNTS_REGISTRY_PATH, JSON.stringify(registry, null, 2));
}

// Set just the status field on a registry entry (creates a bare entry if the
// slug is unknown). Used by the refresh path to mark an account 'dead'/'ok'.
async function setRegistryStatus(slug, status) {
  if (!slug || !status) return;
  const registry = await loadAccountsRegistry();
  const cur = registry[slug] || {};
  if (cur.status === status) return;
  registry[slug] = { label: cur.label ?? null, email: cur.email ?? null, status };
  await writeSecretFile(ACCOUNTS_REGISTRY_PATH, JSON.stringify(registry, null, 2));
}

// Remove a stored account: delete its accounts-keys file + registry entry.
// Session history is untouched (one shared ~/.claude/projects store). Refuses
// to remove the currently-active account — switch away first (the active
// symlink must never be left dangling).
async function removeAccount(slug) {
  if (!slug || typeof slug !== 'string') {
    const err = new Error('service is required');
    err.code = 'INVALID';
    throw err;
  }
  if (slug === (await readActiveSlug())) {
    const err = new Error('cannot remove the active account — switch to another first');
    err.code = 'INVALID';
    throw err;
  }

  const registry = await loadAccountsRegistry();
  const hadEntry = !!registry[slug];
  if (hadEntry) {
    delete registry[slug];
    await writeSecretFile(ACCOUNTS_REGISTRY_PATH, JSON.stringify(registry, null, 2));
  }

  let removedCreds = false;
  try {
    await fsp.unlink(accountCredsPath(slug));
    removedCreds = true;
  } catch {
    // Not present on disk (already gone, or registry-only entry) — fine.
  }

  accountCache.clear();
  return { ok: true, removed: slug, removedCreds, hadRegistryEntry: hadEntry };
}

// ---------- Codex (ChatGPT) account provider ----------
//
// SECRETS: never log id_token / access_token / refresh_token or their decoded
// JWT claims. PII claims (chatgpt_user_id, user_id, emails) are never logged and
// never sent to the browser. Only plan label, org title, an account-id HASH,
// status and (best-effort) usage leave this module.

// Decode the middle (payload) segment of a JWT. base64url -> JSON. Returns the
// claims object, or null if the token is malformed. Never logs the contents.
function decodeJwtClaims(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const json = Buffer.from(
      parts[1].replace(/-/g, '+').replace(/_/g, '/'),
      'base64'
    ).toString('utf8');
    return JSON.parse(json);
  } catch {
    return null;
  }
}

// Map ChatGPT's plan slug to a human label.
function codexPlanLabel(planType) {
  if (!planType) return null;
  const map = {
    free: 'Free',
    plus: 'Plus',
    pro: 'Pro',
    prolite: 'Pro Lite',
    team: 'Team',
    business: 'Business',
    enterprise: 'Enterprise',
    edu: 'Edu',
  };
  const k = String(planType).toLowerCase();
  if (map[k]) return map[k];
  // Fallback: title-case whatever slug we got.
  return k.charAt(0).toUpperCase() + k.slice(1);
}

async function readFileSafe(filePath) {
  try {
    return await fsp.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

// Parse a raw auth.json string into the Codex blob shape. Returns the parsed
// object (with a valid tokens sub-object) or null. Accepts either the on-disk
// shape { auth_mode, OPENAI_API_KEY, tokens:{...}, last_refresh } or a bare
// tokens object.
function parseCodexBlob(raw) {
  if (!raw) return null;
  let parsed;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  // Bare tokens object?
  if (!parsed.tokens && (parsed.access_token || parsed.id_token || parsed.refresh_token)) {
    parsed = { auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: parsed, last_refresh: null };
  }
  const t = parsed.tokens;
  if (!t || typeof t !== 'object') return null;
  if (!t.access_token && !t.id_token) return null;
  return parsed;
}

// Stable 8-hex id for a Codex account, derived from its account_id (which is
// stable across token refreshes, unlike the access token). Used as the stash
// filename and the account's public `id`.
function codexStableId(parsed) {
  const accountId =
    parsed?.tokens?.account_id ||
    // Fall back to a claim if account_id is somehow absent.
    decodeJwtClaims(parsed?.tokens?.id_token || parsed?.tokens?.access_token)?.[
      'https://api.openai.com/auth'
    ]?.chatgpt_account_id ||
    '';
  return crypto.createHash('sha256').update(String(accountId)).digest('hex').slice(0, 8);
}

// A non-reversible hash of the account_id — safe to send to the browser as a
// stable identifier without leaking the real id.
function codexAccountIdHash(parsed) {
  const accountId = parsed?.tokens?.account_id || '';
  return crypto.createHash('sha256').update(String(accountId)).digest('hex').slice(0, 12);
}

// Derive account info purely from the JWT claims (the JWT *is* the profile for
// Codex — plan/org/subscription all live in claims). No network call.
//   status: 'ok'           access token present and not expired
//           'needs_refresh' access token expired (or about to be)
//           'error'         no decodable token
function codexDeriveInfo(parsed) {
  const accessClaims = decodeJwtClaims(parsed?.tokens?.access_token);
  const idClaims = decodeJwtClaims(parsed?.tokens?.id_token);
  if (!accessClaims && !idClaims) return { status: 'error', error: 'undecodable token' };

  // Prefer the id_token for org/subscription (richer), either for plan.
  const AUTH = 'https://api.openai.com/auth';
  const accessAuth = (accessClaims && accessClaims[AUTH]) || {};
  const idAuth = (idClaims && idClaims[AUTH]) || {};

  const planType = idAuth.chatgpt_plan_type || accessAuth.chatgpt_plan_type || null;
  const orgs = Array.isArray(idAuth.organizations) ? idAuth.organizations : [];
  const defaultOrg = orgs.find((o) => o && o.is_default) || orgs[0] || null;
  const orgTitle = defaultOrg?.title || null;
  const subscriptionUntil = idAuth.chatgpt_subscription_active_until || null;

  // Expiry is on the access token's standard `exp` (unix seconds). If we only
  // have an id_token, use its exp.
  const exp = (accessClaims && accessClaims.exp) || (idClaims && idClaims.exp) || null;
  const nowSec = Math.floor(Date.now() / 1000);
  const expired = exp ? exp <= nowSec + 60 : false; // 60s skew, mirror Claude

  return {
    status: expired ? 'needs_refresh' : 'ok',
    plan: codexPlanLabel(planType),
    planType: planType || null,
    orgTitle,
    subscriptionUntil,
    accountIdHash: codexAccountIdHash(parsed),
    exp,
    expired,
  };
}

// Build the display label: prefer a user-set registry label, else plan + org,
// else a generic fallback. Never includes PII.
function codexLabel(info, registryLabel) {
  if (registryLabel) return registryLabel;
  const bits = [];
  if (info.plan) bits.push(info.plan);
  if (info.orgTitle) bits.push(info.orgTitle);
  if (bits.length) return bits.join(' · ') + ' (ChatGPT)';
  return 'ChatGPT account';
}

async function loadCodexRegistry() {
  try {
    const raw = await fsp.readFile(CODEX_REGISTRY_PATH, 'utf8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function writeCodexRegistry(registry) {
  await writeSecretFile(CODEX_REGISTRY_PATH, JSON.stringify(registry, null, 2));
}

// Persist a (possibly refreshed) Codex blob back to its source file, 0600.
async function persistCodexBlob(targetPath, parsed) {
  await writeSecretFile(targetPath, JSON.stringify(parsed, null, 2));
}

// Use the stored refresh token to mint a fresh token trio and persist the
// rotated tokens back to `targetPath`. Refresh tokens are SINGLE-USE — if we
// don't save the new one the account bricks. Mirrors Claude's refreshAccountToken.
// Returns the updated parsed blob, or null if refresh is impossible/failed.
// Never logs tokens.
async function refreshCodexToken(parsed, targetPath) {
  // Serialized per target file — see dedupeRefresh (same single-use-token race
  // as refreshAccountToken). The loser reuses the winner's refreshed blob.
  return dedupeRefresh(`codex:${targetPath}`, () => doRefreshCodexToken(parsed, targetPath));
}
async function doRefreshCodexToken(parsed, targetPath) {
  const refreshToken = parsed?.tokens?.refresh_token;
  if (!refreshToken) return null;

  let resp;
  try {
    resp = await fetch(CODEX_OAUTH.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: CODEX_OAUTH.clientId,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return null; // network error / timeout
  }
  if (!resp.ok) {
    // e.g. invalid_grant -> refresh token truly dead; leave the blob as-is.
    console.log(`[codex refresh] ${codexStableId(parsed)}: refresh grant failed ${resp.status}`);
    return null;
  }
  let tok;
  try { tok = await resp.json(); } catch { return null; }
  if (!tok.access_token && !tok.id_token) return null;

  const updated = {
    ...parsed,
    tokens: {
      ...parsed.tokens,
      id_token: tok.id_token || parsed.tokens.id_token,
      access_token: tok.access_token || parsed.tokens.access_token,
      refresh_token: tok.refresh_token || parsed.tokens.refresh_token,
    },
    last_refresh: new Date().toISOString(),
  };

  try {
    await persistCodexBlob(targetPath, updated);
  } catch {
    console.log(`[codex refresh] ${codexStableId(parsed)}: write-back failed`);
    return null;
  }
  console.log(`[codex refresh] ${codexStableId(parsed)}: token refreshed`);
  return updated;
}

// BEST-EFFORT Codex/ChatGPT usage fetch. This is UNCONFIRMED against a live,
// non-expired account — Mark's current token is expired (403s), so this path is
// not exercised in practice yet and MUST degrade gracefully.
//
// What was tried / documented for later validation:
//   Endpoint attempted: GET https://chatgpt.com/backend-api/codex/usage
//   Headers:            authorization: Bearer <access_token>
//                       chatgpt-account-id: <account_id>
//                       user-agent: <browser-ish UA>
//   Also read rate-limit hints from response headers (x-ratelimit-*).
// Real shape: UNCONFIRMED. On any non-2xx / parse failure / timeout we return
// { usage: null, usageError } and NEVER invent usage numbers. When a live
// account is connected, verify the true endpoint + JSON shape and map it into
// Claude's usage shape (usage.limits[] = {kind,label,percent,severity,resets_at}).
async function fetchCodexUsage(accessToken, accountId) {
  const headers = {
    authorization: `Bearer ${accessToken}`,
    'user-agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36',
  };
  if (accountId) headers['chatgpt-account-id'] = accountId;

  // CONFIRMED endpoint (2026-07-09, live token): the real usage lives at
  // /backend-api/wham/usage. `/codex/usage` returns an HTML error page.
  let res;
  try {
    res = await fetch('https://chatgpt.com/backend-api/wham/usage', {
      headers,
      signal: AbortSignal.timeout(6_000),
    });
  } catch {
    return { usage: null, usageError: 'network' };
  }
  if (!res.ok) {
    return { usage: null, usageError: String(res.status) };
  }

  let body;
  try {
    body = await res.json();
  } catch {
    return { usage: null, usageError: 'parse' };
  }

  // Real shape: { email, plan_type, rate_limit:{ primary_window, secondary_window },
  // additional_rate_limits:[{ limit_name, rate_limit:{ primary_window, secondary_window }}] }.
  // Windows: primary = 5h session, secondary = 7d weekly; each { used_percent, reset_at (unix s) }.
  const sev = (p) => (p >= 90 ? 'high' : p >= 70 ? 'warning' : 'normal');
  const toLimit = (win, kind, label, scope) => {
    if (!win || typeof win.used_percent !== 'number') return null;
    const percent = Math.max(0, Math.min(100, Math.round(win.used_percent)));
    return {
      kind, label, percent, severity: sev(percent),
      resets_at: win.reset_at ? new Date(win.reset_at * 1000).toISOString() : null,
      ...(scope ? { scope } : {}),
    };
  };
  try {
    const rl = body.rate_limit || {};
    const limits = [];
    const session = toLimit(rl.primary_window, 'session', 'Current session');
    if (session) limits.push(session);
    const weekly = toLimit(rl.secondary_window, 'weekly_all', 'All models');
    if (weekly) limits.push(weekly);
    // Per-model limits (e.g. "GPT-5.3-Codex-Spark") → weekly-scoped rows.
    for (const a of (body.additional_rate_limits || [])) {
      const w = a.rate_limit?.secondary_window || a.rate_limit?.primary_window;
      const scoped = toLimit(w, 'weekly_scoped', a.limit_name || 'model',
        { model: { display_name: a.limit_name || 'model' } });
      if (scoped) limits.push(scoped);
    }
    if (limits.length) {
      return { usage: { limits }, usageError: null, email: body.email || null };
    }
    return { usage: null, usageError: 'unrecognized_shape' };
  } catch {
    return { usage: null, usageError: 'unrecognized_shape' };
  }
}

// Discover every Codex account: the active ~/.codex/auth.json (if present +
// parseable) plus every ~/.codex/accounts/<id>.json stash. Never throws if
// ~/.codex is absent. Dedupes a stash that duplicates the active account.
async function discoverCodexAccounts() {
  const found = [];
  const activeParsed = parseCodexBlob(await readFileSafe(CODEX_AUTH_PATH));
  let activeId = null;
  if (activeParsed) {
    activeId = codexStableId(activeParsed);
    found.push({ id: activeId, path: CODEX_AUTH_PATH, isActive: true, parsed: activeParsed });
  }

  let files = [];
  try {
    files = await fsp.readdir(CODEX_ACCOUNTS_DIR);
  } catch {
    files = [];
  }
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const id = f.replace(/\.json$/, '');
    if (activeId && id === activeId) continue; // stash duplicates active -> hide
    const parsed = parseCodexBlob(await readFileSafe(path.join(CODEX_ACCOUNTS_DIR, f)));
    if (!parsed) continue;
    found.push({ id, path: path.join(CODEX_ACCOUNTS_DIR, f), isActive: false, parsed });
  }
  return found;
}

// Build the Codex slice of the unified accounts list. Each entry mirrors the
// Claude shape but carries provider:'codex'. NEVER includes tokens. Returns []
// (never throws) when ~/.codex is absent or has no parseable accounts.
async function buildCodexAccountsList() {
  let found;
  try {
    found = await discoverCodexAccounts();
  } catch {
    return [];
  }
  if (!found.length) return [];

  const registry = await loadCodexRegistry();

  return Promise.all(
    found.map(async ({ id, path: filePath, isActive, parsed }) => {
      let blob = parsed;
      let info = codexDeriveInfo(blob);

      // Proactive refresh: if the access token is expired, mint a fresh one from
      // the refresh token and persist the rotated tokens back to this file.
      if (info.expired && blob?.tokens?.refresh_token) {
        const refreshed = await refreshCodexToken(blob, filePath);
        if (refreshed) {
          blob = refreshed;
          info = codexDeriveInfo(blob);
        }
      }

      let usage = null;
      let usageError = null;
      if (info.status === 'ok') {
        const u = await fetchCodexUsage(blob.tokens.access_token, blob.tokens.account_id);
        usage = u.usage;
        usageError = u.usageError;
      } else {
        usageError = info.status === 'needs_refresh' ? 'token_expired' : (info.error || 'token_error');
      }

      const label = codexLabel(info, registry[id]?.label);
      return {
        provider: 'codex',
        id,
        service: id,        // parallel to Claude's `service` for UI compatibility
        label,
        email: null,        // Codex has no email in claims
        plan: info.plan || null,
        isActive,
        status: info.status,
        usage,
        usageError,
        orgTitle: info.orgTitle || null,
        accountIdHash: info.accountIdHash || null,
        subscriptionUntil: info.subscriptionUntil || null,
      };
    })
  );
}

// Set a Codex account active: back up the CURRENT ~/.codex/auth.json into a
// stash file first (so it is never lost), then write the chosen blob to
// ~/.codex/auth.json (0600, temp+rename). Mirrors Claude's activate safety.
async function activateCodexAccount(targetId) {
  if (!targetId || typeof targetId !== 'string') {
    const err = new Error('id is required'); err.code = 'INVALID'; throw err;
  }
  const stashPath = path.join(CODEX_ACCOUNTS_DIR, `${targetId}.json`);
  const targetParsed = parseCodexBlob(await readFileSafe(stashPath));
  if (!targetParsed) {
    const err = new Error('codex account not found'); err.code = 'NOT_FOUND'; throw err;
  }

  // Back up the current active account into a stash before overwriting it.
  const activeParsed = parseCodexBlob(await readFileSafe(CODEX_AUTH_PATH));
  if (activeParsed) {
    const activeId = codexStableId(activeParsed);
    if (activeId !== targetId) {
      await fsp.mkdir(CODEX_ACCOUNTS_DIR, { recursive: true });
      await persistCodexBlob(path.join(CODEX_ACCOUNTS_DIR, `${activeId}.json`), activeParsed);
    }
  }

  // Promote the chosen account to the live slot.
  await persistCodexBlob(CODEX_AUTH_PATH, targetParsed);
  return { ok: true, provider: 'codex', activeId: targetId };
}

// Remove a stashed Codex account (delete its stash file + registry entry).
// NEVER removes the live ~/.codex/auth.json active slot.
async function removeCodexAccount(id) {
  if (!id || typeof id !== 'string') {
    const err = new Error('id is required'); err.code = 'INVALID'; throw err;
  }
  // If this id is the currently-active Codex account, removing it means
  // DISCONNECT: back up ~/.codex/auth.json (so it's recoverable), then delete
  // the live slot. Unlike Claude's active Keychain slot (the live CLI cred we
  // protect), a Codex disconnect is a legitimate management action.
  const activeParsed = parseCodexBlob(await readFileSafe(CODEX_AUTH_PATH));
  if (activeParsed && codexStableId(activeParsed) === id) {
    try {
      const raw = await readFileSafe(CODEX_AUTH_PATH);
      if (raw) {
        await fsp.mkdir(CODEX_ACCOUNTS_DIR, { recursive: true });
        await writeSecretFile(path.join(CODEX_ACCOUNTS_DIR, `removed-${id}.json`), raw);
      }
    } catch { /* backup best-effort */ }
    await fsp.unlink(CODEX_AUTH_PATH).catch(() => {});
    const registry = await loadCodexRegistry();
    if (registry[id]) { delete registry[id]; await writeCodexRegistry(registry); }
    return { removed: id, disconnected: true };
  }

  const registry = await loadCodexRegistry();
  const hadEntry = !!registry[id];
  if (hadEntry) {
    delete registry[id];
    await writeCodexRegistry(registry);
  }

  let removedFile = false;
  try {
    await fsp.unlink(path.join(CODEX_ACCOUNTS_DIR, `${id}.json`));
    removedFile = true;
  } catch {
    // already gone / registry-only entry — fine
  }

  return { ok: true, provider: 'codex', removed: id, removedFile, hadRegistryEntry: hadEntry };
}

// Codex "add account" (import/stash only — NO browser OAuth login flow yet).
// Two modes:
//   { importActive: true, label? } — stash a copy of the current ~/.codex/auth.json
//   { json: <auth.json string|object>, label? } — stash a pasted blob
// Writes a stash file under ~/.codex/accounts/<id>.json (0600) and, if a label
// is given, records it in the Codex registry. Never overwrites the live slot.
async function importCodexAccount({ json, importActive, label }) {
  let parsed;
  if (importActive) {
    parsed = parseCodexBlob(await readFileSafe(CODEX_AUTH_PATH));
    if (!parsed) {
      const err = new Error('no active codex account to import'); err.code = 'NOT_FOUND'; throw err;
    }
  } else {
    if (!json) {
      const err = new Error('json or importActive is required'); err.code = 'INVALID'; throw err;
    }
    parsed = parseCodexBlob(json);
    if (!parsed) {
      const err = new Error('does not look like a codex auth.json blob'); err.code = 'INVALID'; throw err;
    }
  }

  const id = codexStableId(parsed);
  await fsp.mkdir(CODEX_ACCOUNTS_DIR, { recursive: true });
  await persistCodexBlob(path.join(CODEX_ACCOUNTS_DIR, `${id}.json`), parsed);

  if (label) {
    const registry = await loadCodexRegistry();
    registry[id] = { label };
    await writeCodexRegistry(registry);
  }

  const info = codexDeriveInfo(parsed);
  return {
    provider: 'codex',
    id,
    service: id,
    label: codexLabel(info, label),
    email: null,
    plan: info.plan || null,
    isActive: false,
    status: info.status,
    orgTitle: info.orgTitle || null,
    accountIdHash: info.accountIdHash || null,
    subscriptionUntil: info.subscriptionUntil || null,
  };
}

// ---------- Codex (ChatGPT) browser OAuth login (in-app "Add account") ----------
//
// A real authorization-code + PKCE loopback flow that mirrors Claude's, so ANY
// user can add their ChatGPT/Codex account from the browser. The Codex OAuth
// client registers a FIXED loopback redirect (http://localhost:1455/auth/callback,
// fallback :1457) — NOT this server's 8934 port — so we spin up a short-lived
// listener on that exact port, handle the one callback, then close it.
//
// SECRETS: never log id_token / access_token / refresh_token or decoded PII
// claims. Only status, a plan label, and an account-id HASH ever leave here.

// Single-flight in-memory login state. Holds secrets (code_verifier, state) and
// the live loopback server handle — never logged, never persisted to disk.
let pendingCodexLogin = null; // { code_verifier, state, port, server, createdAt, status, label, error, timer }

// Tear down any in-flight Codex login: close its loopback listener + clear timer.
// Safe to call repeatedly.
function endCodexLoopback() {
  if (!pendingCodexLogin) return;
  if (pendingCodexLogin.timer) { try { clearTimeout(pendingCodexLogin.timer); } catch {} }
  const srv = pendingCodexLogin.server;
  if (srv) { try { srv.close(); } catch {} }
  pendingCodexLogin.server = null;
}

// Build the OpenAI authorize URL. Param order + values mirror the Codex CLI
// (build_authorize_url in server.rs) exactly. encodeURIComponent renders spaces
// in `scope` as %20, which the auth server accepts.
function buildCodexAuthorizeUrl({ challenge, state, port }) {
  const redirectUri = `http://localhost:${port}${CODEX_OAUTH.callbackPath}`;
  const pairs = [
    ['response_type', 'code'],
    ['client_id', CODEX_OAUTH.clientId],
    ['redirect_uri', redirectUri],
    ['scope', CODEX_OAUTH.scope],
    ['code_challenge', challenge],
    ['code_challenge_method', 'S256'],
    ['id_token_add_organizations', 'true'],
    ['codex_cli_simplified_flow', 'true'],
    ['state', state],
    ['originator', CODEX_OAUTH.originator],
  ];
  const qs = pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  return `${CODEX_OAUTH.authorizeUrl}?${qs}`;
}

// Exchange the authorization code for tokens. Codex uses form-encoded ONLY (no
// JSON fallback) and does NOT send `state` in the body. Response JSON carries
// { id_token, access_token, refresh_token }. Never logs tokens.
async function exchangeCodexCodeForTokens(code, verifier, port) {
  const redirectUri = `http://localhost:${port}${CODEX_OAUTH.callbackPath}`;
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: CODEX_OAUTH.clientId,
    code_verifier: verifier,
  }).toString();

  let res;
  try {
    res = await fetch(CODEX_OAUTH.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new Error(`codex token exchange transport error: ${e.message}`);
  }
  if (!res.ok) {
    // Error body is OAuth error JSON (e.g. invalid_grant), not a secret.
    const errBody = await res.text().catch(() => '');
    console.log(`[codex login] token exchange failed ${res.status}: ${errBody.slice(0, 300)}`);
    const err = new Error(`codex token exchange failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// Pull the chatgpt_account_id claim out of an id_token (lives under OpenAI's
// auth-claims namespace). Mirrors the CLI's persist logic. Returns null if absent.
function codexAccountIdFromIdToken(idToken) {
  const claims = decodeJwtClaims(idToken);
  const auth = claims && claims[CODEX_AUTH_CLAIM];
  const id = auth && auth.chatgpt_account_id;
  return typeof id === 'string' && id ? id : null;
}

// Given a raw token response, build the on-disk ~/.codex/auth.json blob shape and
// stash it as a Codex account. Does NOT clobber a live active account: if the user
// already has a ~/.codex/auth.json we stash the new one under ~/.codex/accounts/
// (inactive); only if they have NO active account do we make this the live slot.
// Derives label/plan from the JWT. Never logs tokens. Returns { id, label, isActive }.
async function completeCodexLoginFromTokens(tokenResp) {
  const idToken = tokenResp.id_token || null;
  const accessToken = tokenResp.access_token || null;
  const refreshToken = tokenResp.refresh_token || null;
  if (!idToken && !accessToken) throw new Error('codex token response missing tokens');

  const accountId = codexAccountIdFromIdToken(idToken);
  const parsed = {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: idToken,
      access_token: accessToken,
      refresh_token: refreshToken,
      account_id: accountId,
    },
    last_refresh: new Date().toISOString(),
  };

  // Sanity-check the blob normalizes + decodes before persisting.
  const norm = parseCodexBlob(parsed);
  if (!norm) throw new Error('constructed codex blob failed validation');
  const info = codexDeriveInfo(norm);
  const id = codexStableId(norm);
  const label = codexLabel(info, null);

  await fsp.mkdir(CODEX_DIR, { recursive: true });

  // Is there already a live active account? If NOT, make this one active.
  const existingActive = parseCodexBlob(await readFileSafe(CODEX_AUTH_PATH));
  if (!existingActive) {
    await persistCodexBlob(CODEX_AUTH_PATH, norm);
    return { id, label, isActive: true };
  }

  // Active account exists — stash the new one (inactive), never clobbering it.
  // If this account is ALREADY the active one (re-login of same account), just
  // refresh the live slot in place rather than creating a redundant stash.
  if (codexStableId(existingActive) === id) {
    await persistCodexBlob(CODEX_AUTH_PATH, norm);
    return { id, label, isActive: true };
  }
  await fsp.mkdir(CODEX_ACCOUNTS_DIR, { recursive: true });
  await persistCodexBlob(path.join(CODEX_ACCOUNTS_DIR, `${id}.json`), norm);
  return { id, label, isActive: false };
}

// Handle the single OAuth callback hitting the loopback listener. Validates
// state, exchanges the code, stashes the account, and writes the browser page.
// Mutates pendingCodexLogin.status. Always ends the loopback afterward.
async function handleCodexCallback(reqUrl, res) {
  const p = pendingCodexLogin;
  const code = reqUrl.searchParams.get('code');
  const state = reqUrl.searchParams.get('state');
  const oauthError = reqUrl.searchParams.get('error');
  const errorDesc = reqUrl.searchParams.get('error_description');

  const respond = (statusCode, message, ok) => {
    res.writeHead(statusCode, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
    res.end(callbackPage(message, ok));
  };

  if (oauthError) {
    if (p) { p.status = 'error'; p.error = errorDesc || oauthError; }
    respond(400, `Login failed: ${escapeHtmlServer(errorDesc || oauthError)}`, false);
    endCodexLoopback();
    return;
  }
  if (!p || !state || state !== p.state) {
    respond(400, 'Login state mismatch. Please retry from the dashboard.', false);
    return; // don't tear down a valid pending login on a stray/foreign hit
  }
  if (!code) {
    p.status = 'error'; p.error = 'no authorization code';
    respond(400, 'No authorization code received.', false);
    endCodexLoopback();
    return;
  }

  try {
    const tokenResp = await exchangeCodexCodeForTokens(code, p.code_verifier, p.port);
    const { label, isActive } = await completeCodexLoginFromTokens(tokenResp);
    p.status = 'done';
    p.label = label || null;
    respond(200, `Signed in to ${escapeHtmlServer(label || 'your ChatGPT account')}${isActive ? '' : ' (added)'}. You can close this tab.`, true);
  } catch (e) {
    console.log(`[codex callback] failed: ${e.status || ''} ${e.message}`);
    p.status = 'error'; p.error = e.message;
    respond(500, 'Could not complete sign-in. Please retry from the dashboard.', false);
  } finally {
    endCodexLoopback();
  }
}

// Start the short-lived loopback listener on the Codex redirect port. Tries the
// fixed port 1455, then the registered fallback 1457 (mirrors the CLI's
// bind_server). Resolves { server, port }; rejects if neither port binds.
function startCodexLoopback() {
  return new Promise((resolve, reject) => {
    const tryPort = (port, isLast) => {
      const server = http.createServer(async (req, res) => {
        try {
          const reqUrl = new URL(req.url, `http://localhost:${port}`);
          if (req.method === 'GET' && reqUrl.pathname === CODEX_OAUTH.callbackPath) {
            await handleCodexCallback(reqUrl, res);
            return;
          }
          res.writeHead(404, { 'Content-Type': 'text/plain', Connection: 'close' });
          res.end('not found');
        } catch (e) {
          try {
            res.writeHead(500, { 'Content-Type': 'text/plain', Connection: 'close' });
            res.end('error');
          } catch {}
        }
      });
      server.on('error', (err) => {
        if (err && err.code === 'EADDRINUSE' && !isLast) {
          tryPort(CODEX_OAUTH.fallbackPort, true);
        } else {
          reject(err);
        }
      });
      // Bind to 127.0.0.1 exactly like the CLI; localhost resolves here.
      server.listen(port, '127.0.0.1', () => resolve({ server, port }));
    };
    tryPort(CODEX_OAUTH.loopbackPort, false);
  });
}

// ---------- Automations / MCP / Skills (read + control surfaces) ----------
//
// Three additional local surfaces. All READ paths are safe. The MUTATING
// automation paths (run / toggle) validate the target id against the live list
// first, back up the crontab before any edit, and only ever touch the exact
// matched line. NEVER return secrets — MCP env/args/headers are hard-excluded.

const CRON_BACKUP_DIR = path.join(HOME, '.claude', 'crontab-backups');
const LAUNCHD_LABEL_RX = /aimakers|nora|upwork|veo|claudesessions|x-growth|seo/i;
const UID = typeof process.getuid === 'function' ? process.getuid() : 501;
const DOW_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function pad2(n) { return String(n).padStart(2, '0'); }

// Expand one 5-field-cron field ("*", "1,2", "1-5", "*/5", "1-10/2", "5/10")
// into the sorted list of allowed integers within [min,max].
function expandCronField(field, min, max) {
  const out = new Set();
  for (const part of String(field).split(',')) {
    let m;
    if (part === '*') { for (let v = min; v <= max; v++) out.add(v); }
    else if ((m = part.match(/^\*\/(\d+)$/))) { const s = +m[1]; if (s > 0) for (let v = min; v <= max; v += s) out.add(v); }
    else if ((m = part.match(/^(\d+)-(\d+)\/(\d+)$/))) { const a = +m[1], b = +m[2], s = +m[3]; if (s > 0) for (let v = a; v <= b; v += s) out.add(v); }
    else if ((m = part.match(/^(\d+)-(\d+)$/))) { const a = +m[1], b = +m[2]; for (let v = a; v <= b; v++) out.add(v); }
    else if ((m = part.match(/^(\d+)\/(\d+)$/))) { const a = +m[1], s = +m[2]; if (s > 0) for (let v = a; v <= max; v += s) out.add(v); }
    else if (/^\d+$/.test(part)) { out.add(+part); }
  }
  return [...out].filter((v) => v >= min && v <= max);
}

// Build allowed-value Sets from the 5 cron fields, plus dom/dow "restricted"
// flags (standard cron: if BOTH dom and dow are restricted, a day matches if
// EITHER matches; if only one is restricted, only that one gates the day).
function cronSets(min, hour, dom, mon, dow) {
  let dows = new Set(expandCronField(dow, 0, 7).map((v) => (v === 7 ? 0 : v)));
  return {
    minutes: new Set(expandCronField(min, 0, 59)),
    hours: new Set(expandCronField(hour, 0, 23)),
    doms: new Set(expandCronField(dom, 1, 31)),
    months: new Set(expandCronField(mon, 1, 12)),
    dows,
    domR: String(dom).trim() !== '*',
    dowR: String(dow).trim() !== '*',
  };
}

// Next fire time (ISO string, local) for a matcher-set, stepping minute by
// minute from `fromMs`. Bounded to 366 days so an impossible spec can't loop
// forever. Daily/weekly jobs resolve in a few thousand iterations.
function nextFireFromSets(sets, fromMs) {
  if (!sets || !sets.minutes.size || !sets.hours.size || !sets.months.size) return null;
  const d = new Date(fromMs);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limitMs = fromMs + 366 * 24 * 3600 * 1000;
  while (d.getTime() <= limitMs) {
    const mo = d.getMonth() + 1, dom = d.getDate(), dow = d.getDay(), h = d.getHours(), mi = d.getMinutes();
    if (sets.months.has(mo)) {
      let dayOk;
      if (sets.domR && sets.dowR) dayOk = sets.doms.has(dom) || sets.dows.has(dow);
      else if (sets.domR) dayOk = sets.doms.has(dom);
      else if (sets.dowR) dayOk = sets.dows.has(dow);
      else dayOk = true;
      if (dayOk && sets.hours.has(h) && sets.minutes.has(mi)) return d.toISOString();
    }
    d.setMinutes(d.getMinutes() + 1);
  }
  return null;
}

// Readable summary of a 5-field cron expression (falls back to the raw expr).
function humanCron(min, hour, dom, mon, dow) {
  const raw = `${min} ${hour} ${dom} ${mon} ${dow}`;
  const single = (f) => /^\d+$/.test(f);
  let m;
  if ((m = String(min).match(/^\*\/(\d+)$/)) && hour === '*' && dom === '*' && mon === '*' && dow === '*') return `every ${m[1]} min`;
  if (min === '*' && hour === '*') return 'every minute';
  if (single(min) && single(hour)) {
    const t = `${pad2(+hour)}:${pad2(+min)}`;
    if (dom === '*' && mon === '*' && dow === '*') return `daily ${t}`;
    if (dom === '*' && mon === '*' && single(dow)) return `weekly ${DOW_NAMES[(+dow) % 7]} ${t}`;
    if (single(dom) && mon === '*' && dow === '*') return `monthly day ${dom} ${t}`;
    return `${t} (${raw})`;
  }
  return raw;
}

// Parse a single crontab command line into its 5 fields + command, or null if
// it isn't a schedule line (env assignment, prose comment, blank, etc.).
function parseCronLine(line) {
  const m = line.match(/^\s*(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/);
  if (!m) return null;
  const [, min, hour, dom, mon, dow, command] = m;
  const fieldRx = /^[\d*,\-/]+$/; // numeric cron fields only (no month/day names)
  if (![min, hour, dom, mon, dow].every((f) => fieldRx.test(f))) return null;
  return { min, hour, dom, mon, dow, command: command.trim() };
}

// Capture a `>> /path/log` (or `> /path/log`) redirect target from a command.
function extractLogPath(command) {
  const m = command.match(/>>?\s*("([^"]+)"|'([^']+)'|(\S+))/);
  if (!m) return null;
  const p = m[2] || m[3] || m[4];
  if (!p || p === '/dev/null') return null;
  return p;
}

// Basename-ish target from a shell command: prefer the first script-looking
// argument, else the leading token's basename.
function commandTarget(command) {
  const scriptM = command.match(/(\S+\.(?:sh|mjs|js|py|ts|rb|pl))\b/);
  if (scriptM) return path.basename(scriptM[1]);
  const first = command.trim().split(/\s+/)[0] || '';
  return path.basename(first) || first;
}

// Derive a clean, scannable name for a cron row. Prefer a short prose "# name"
// annotation, but strip trailing detail (everything after the first em/en-dash,
// colon, comma or pipe — e.g. "X Growth Agent — 10x/day, Thailand…" -> "X Growth
// Agent") and truncate to ~40 chars. Fall back to the script basename.
function cleanCronName(comment, command) {
  if (comment && comment.trim()) {
    let n = comment.trim().replace(/^#+\s*/, '');
    // Cut at the first "detail" separator so the name stays a name, not a blurb.
    n = n.split(/\s*[—–:|]\s*|\s+[-]\s+|,\s+/)[0].trim();
    if (n.length > 40) n = n.slice(0, 40).replace(/\s+\S*$/, '').trim() + '…';
    if (n) return n;
  }
  return commandTarget(command);
}

// Build the crontab slice of the automations list. Handles disabled
// (commented-out) schedule lines and prose "# name" annotations. Never throws.
async function buildCronAutomations() {
  let raw;
  try { const r = await execP('crontab -l 2>/dev/null'); raw = r.stdout; }
  catch { return []; }
  if (!raw || !raw.trim()) return [];

  const lines = raw.split('\n');
  const out = [];
  let pendingComment = null;

  for (const line of lines) {
    if (!line.trim()) continue;
    let enabled = true;
    let toParse = line;

    if (/^\s*#/.test(line)) {
      const inner = line.replace(/^\s*#+\s?/, '');
      if (parseCronLine(inner)) { toParse = inner; enabled = false; } // disabled schedule
      else { pendingComment = inner.trim() || pendingComment; continue; } // prose name
    }

    const parsed = parseCronLine(toParse);
    if (!parsed) continue;
    const { min, hour, dom, mon, dow, command } = parsed;

    const target = commandTarget(command);
    const name = cleanCronName(pendingComment, command);
    const fullComment = pendingComment && pendingComment.trim() ? pendingComment.trim() : null;
    pendingComment = null;

    const logPath = extractLogPath(command);
    let lastRun = null;
    if (logPath) { try { const st = await fsp.stat(logPath); lastRun = new Date(st.mtimeMs).toISOString(); } catch {} }

    const scheduleStr = `${min} ${hour} ${dom} ${mon} ${dow}`;
    const id = 'cron:' + crypto.createHash('sha1').update(scheduleStr + '|' + command).digest('hex').slice(0, 10);

    out.push({
      id,
      kind: 'cron',
      name,
      subtitle: target,       // script/program basename — scannable secondary label
      schedule: humanCron(min, hour, dom, mon, dow),
      rawSchedule: scheduleStr, // the raw 5-field cron expression
      target,
      status: 'idle',
      enabled,
      disabled: !enabled,     // true if the schedule line is commented-out
      lastExit: null,
      lastRun,
      nextRun: enabled ? nextFireFromSets(cronSets(min, hour, dom, mon, dow), Date.now()) : null,
      logPath,
      command,        // full user command string — used by run-now + detail view
      fullComment,    // the complete "# ..." annotation (may be long) for detail
      rawLine: line,  // exact source crontab line — used by toggle + detail view
    });
  }
  return out;
}

// Duration seconds -> short human string (for launchd StartInterval).
function humanDuration(s) {
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) { const h = s / 3600; return `${Number.isInteger(h) ? h : h.toFixed(1)} h`; }
  const d = s / 86400; return `${Number.isInteger(d) ? d : d.toFixed(1)} d`;
}

// Matcher-set from a StartCalendarInterval object (missing key = wildcard).
function calSets(c) {
  const one = (v, min, max) => {
    if (typeof v === 'number') return new Set([v]);
    const s = new Set(); for (let i = min; i <= max; i++) s.add(i); return s;
  };
  let dows = one(c.Weekday, 0, 7); dows = new Set([...dows].map((v) => (v === 7 ? 0 : v)));
  return {
    minutes: one(c.Minute, 0, 59),
    hours: one(c.Hour, 0, 23),
    doms: one(c.Day, 1, 31),
    months: one(c.Month, 1, 12),
    dows,
    domR: typeof c.Day === 'number',
    dowR: typeof c.Weekday === 'number',
  };
}

// Best-effort target basename from a launchd plist's ProgramArguments/Program,
// skipping known interpreters so we surface the actual script.
function launchdTarget(plist) {
  const interp = new Set(['bash', 'sh', 'zsh', 'node', 'python', 'python3', 'npx', 'env', 'claude', 'ruby', 'perl']);
  const args = Array.isArray(plist.ProgramArguments)
    ? plist.ProgramArguments
    : (plist.Program ? [plist.Program] : []);
  const paths = args.filter((a) => typeof a === 'string' && a.startsWith('/'));
  for (let i = paths.length - 1; i >= 0; i--) {
    const b = path.basename(paths[i]);
    if (!interp.has(b)) return b;
  }
  if (paths.length) return path.basename(paths[0]);
  if (args.length) return path.basename(String(args[0]));
  return null;
}

// Human schedule + nextRun from a launchd plist.
function launchdSchedule(plist) {
  if (typeof plist.StartInterval === 'number') {
    return {
      human: `every ${humanDuration(plist.StartInterval)}`,
      nextRun: new Date(Date.now() + plist.StartInterval * 1000).toISOString(),
    };
  }
  const sci = plist.StartCalendarInterval;
  if (sci) {
    const arr = Array.isArray(sci) ? sci : [sci];
    let next = null;
    const times = [];
    for (const c of arr) {
      const nf = nextFireFromSets(calSets(c), Date.now());
      if (nf && (!next || nf < next)) next = nf;
      if (typeof c.Hour === 'number') times.push(`${pad2(c.Hour)}:${pad2(typeof c.Minute === 'number' ? c.Minute : 0)}`);
    }
    let human;
    if (arr.length > 1) {
      times.sort();
      human = times.length ? `${arr.length}x/day ${times[0]}–${times[times.length - 1]}` : `${arr.length}x/day`;
    } else {
      const c = arr[0];
      const t = typeof c.Hour === 'number' ? `${pad2(c.Hour)}:${pad2(typeof c.Minute === 'number' ? c.Minute : 0)}` : null;
      if (typeof c.Weekday === 'number') human = `weekly ${DOW_NAMES[c.Weekday % 7]}${t ? ' ' + t : ''}`;
      else if (typeof c.Day === 'number') human = `monthly day ${c.Day}${t ? ' ' + t : ''}`;
      else if (t) human = `daily ${t}`;
      else human = 'calendar';
    }
    return { human, nextRun: next };
  }
  if (plist.RunAtLoad) return { human: 'at load', nextRun: null };
  return { human: '(on demand)', nextRun: null };
}

// Build the launchd (user agent) slice of the automations list. Filters to the
// user's own labels; skips transient GUI-app registrations ("application.*").
async function buildLaunchdAutomations() {
  let listOut;
  try { const r = await execP('launchctl list 2>/dev/null'); listOut = r.stdout; }
  catch { return []; }

  const out = [];
  for (const line of listOut.split('\n')) {
    if (!line.trim()) continue;
    const cols = line.split('\t');
    if (cols.length < 3) continue;
    const [pidStr, exitStr, label] = cols;
    if (!label || !LAUNCHD_LABEL_RX.test(label)) continue;
    if (/^application\./.test(label)) continue; // transient GUI-app registration

    const plistPath = path.join(HOME, 'Library', 'LaunchAgents', `${label}.plist`);
    let plist = null;
    try {
      const { stdout } = await execFileP('plutil', ['-convert', 'json', '-o', '-', plistPath]);
      plist = JSON.parse(stdout);
    } catch { plist = null; } // plist missing/unreadable — degrade, don't crash

    const pid = (pidStr === '-' || pidStr === '') ? null : parseInt(pidStr, 10);
    const lastExit = (exitStr === '-' || exitStr === '') ? null : parseInt(exitStr, 10);
    let status;
    if (pid != null && !Number.isNaN(pid)) status = 'running';
    else if (lastExit && lastExit !== 0) status = 'error';
    else status = 'idle';

    let schedule = '(on demand)', nextRun = null, target = label, logPath = null;
    let programArguments = [], workingDir = null, stdout = null, stderr = null;
    let rawSchedule = null, runAtLoad = null, keepAlive = null, envVars = null, command = null;
    if (plist) {
      programArguments = Array.isArray(plist.ProgramArguments)
        ? plist.ProgramArguments
        : (plist.Program ? [plist.Program] : []);
      command = programArguments.length ? programArguments.join(' ') : (plist.Program || null);
      workingDir = plist.WorkingDirectory || null;
      stdout = plist.StandardOutPath || null;
      stderr = plist.StandardErrorPath || null;
      logPath = stdout || stderr || null;
      runAtLoad = plist.RunAtLoad != null ? plist.RunAtLoad : null;
      keepAlive = plist.KeepAlive != null ? plist.KeepAlive : null;
      // Raw schedule: interval seconds, or the calendar-interval array/dict.
      if (typeof plist.StartInterval === 'number') rawSchedule = { StartInterval: plist.StartInterval };
      else if (plist.StartCalendarInterval) rawSchedule = { StartCalendarInterval: plist.StartCalendarInterval };
      else if (plist.RunAtLoad) rawSchedule = { RunAtLoad: true };
      // Env is rare in these plists; on the owner's own machine we surface it
      // (consistent with the MCP view) rather than hide it.
      if (plist.EnvironmentVariables && typeof plist.EnvironmentVariables === 'object') {
        envVars = plist.EnvironmentVariables;
      }
      target = launchdTarget(plist) || label;
      const s = launchdSchedule(plist);
      schedule = s.human; nextRun = s.nextRun;
    }
    let lastRun = null;
    if (logPath) { try { const st = await fsp.stat(logPath); lastRun = new Date(st.mtimeMs).toISOString(); } catch {} }

    out.push({
      id: 'launchd:' + label,
      kind: 'launchd',
      name: label,           // the launchd label is the clean canonical name
      subtitle: target,      // resolved script/program basename
      schedule,
      rawSchedule,           // { StartInterval } | { StartCalendarInterval } | { RunAtLoad }
      target,
      status,
      enabled: true,
      disabled: false,
      lastExit,
      pid,
      statusLine: `${pidStr}\t${exitStr}\t${label}`, // raw `launchctl list` line
      lastRun,
      nextRun,
      logPath,
      plistPath,
      programArguments,      // full ProgramArguments array
      command,               // programArguments joined into one string
      workingDir,
      stdout,
      stderr,
      runAtLoad,
      keepAlive,
      envVars,               // EnvironmentVariables dict if present, else null
      label,
    });
  }
  return out;
}

// Unified automations list, sorted running-first then soonest nextRun.
async function buildAutomationsList() {
  const [cron, launchd] = await Promise.all([buildCronAutomations(), buildLaunchdAutomations()]);
  const all = [...cron, ...launchd];
  all.sort((a, b) => {
    const ar = a.status === 'running' ? 0 : 1;
    const br = b.status === 'running' ? 0 : 1;
    if (ar !== br) return ar - br;
    const an = a.nextRun || '9999', bn = b.nextRun || '9999';
    return an.localeCompare(bn);
  });
  return all;
}

async function findAutomation(id) {
  if (!id || typeof id !== 'string') return null;
  const list = await buildAutomationsList();
  return list.find((a) => a.id === id) || null;
}

// Run-now. cron -> fire the command detached (don't await); launchd -> kickstart.
async function runAutomation(id) {
  const a = await findAutomation(id);
  if (!a) { const e = new Error('unknown automation id'); e.code = 'NOT_FOUND'; throw e; }
  if (a.kind === 'cron') {
    execCb(a.command, { cwd: HOME }, () => {}); // detached fire-and-forget
    return { ok: true, started: true, id, kind: 'cron' };
  }
  await execFileP('launchctl', ['kickstart', '-k', `gui/${UID}/${a.label}`]);
  return { ok: true, started: true, id, kind: 'launchd' };
}

// Read the last ~maxLines of a file without loading the whole thing.
async function tailFile(fp, maxLines = 80, maxBytes = 200_000) {
  const st = await fsp.stat(fp);
  const start = Math.max(0, st.size - maxBytes);
  const fh = await fsp.open(fp, 'r');
  try {
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, start);
    let text = buf.toString('utf8');
    if (start > 0) { const nl = text.indexOf('\n'); if (nl >= 0) text = text.slice(nl + 1); }
    return text.split('\n').slice(-maxLines);
  } finally {
    await fh.close();
  }
}

async function automationLogs(id) {
  const a = await findAutomation(id);
  if (!a) { const e = new Error('unknown automation id'); e.code = 'NOT_FOUND'; throw e; }
  if (!a.logPath) return { id, logPath: null, lines: [], note: 'no log path known for this automation' };
  try {
    const lines = await tailFile(a.logPath, 80);
    return { id, logPath: a.logPath, lines };
  } catch {
    return { id, logPath: a.logPath, lines: [], note: 'log not readable' };
  }
}

// Toggle a cron line: back up the full crontab first, then comment/uncomment
// ONLY the exact matched line and reinstall via `crontab <file>`.
async function toggleCron(a, enabled) {
  if (a.enabled === enabled) return { ok: true, id: a.id, kind: 'cron', enabled, note: 'already in desired state' };

  const { stdout: raw } = await execP('crontab -l 2>/dev/null');
  const lines = raw.split('\n');
  const matches = lines.filter((l) => l === a.rawLine).length;
  if (matches === 0) { const e = new Error('could not locate the crontab line to toggle'); e.code = 'NOT_FOUND'; throw e; }
  if (matches !== 1) { const e = new Error('ambiguous crontab line — refusing to edit'); e.code = 'INVALID'; throw e; }
  const idx = lines.findIndex((l) => l === a.rawLine);
  const newLine = enabled ? a.rawLine.replace(/^\s*#+\s?/, '') : '# ' + a.rawLine;

  // Back up BEFORE writing.
  await fsp.mkdir(CRON_BACKUP_DIR, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(CRON_BACKUP_DIR, `${ts}.txt`);
  await writeSecretFile(backupPath, raw);

  lines[idx] = newLine;
  const tmp = path.join(os.tmpdir(), `crontab-${process.pid}-${Date.now()}.txt`);
  await fsp.writeFile(tmp, lines.join('\n'), { mode: 0o600 });
  try { await execFileP('crontab', [tmp]); }
  finally { try { await fsp.unlink(tmp); } catch {} }

  return { ok: true, id: a.id, kind: 'cron', enabled, backup: backupPath };
}

async function toggleAutomation(id, enabled) {
  if (typeof enabled !== 'boolean') { const e = new Error('enabled must be boolean'); e.code = 'INVALID'; throw e; }
  const a = await findAutomation(id);
  if (!a) { const e = new Error('unknown automation id'); e.code = 'NOT_FOUND'; throw e; }
  if (a.kind === 'cron') return toggleCron(a, enabled);
  await execFileP('launchctl', [enabled ? 'enable' : 'disable', `gui/${UID}/${a.label}`]);
  return { ok: true, id, kind: 'launchd', enabled };
}

// ---------- MCP connections ----------

function mcpTransport(s) {
  if (s && typeof s.type === 'string') {
    const t = s.type.toLowerCase();
    if (t === 'stdio' || t === 'http' || t === 'sse') return t;
  }
  if (s && s.url) return /sse/i.test(s.url) ? 'sse' : 'http';
  if (s && s.command) return 'stdio';
  return 'unknown';
}

// Summary target: url -> host, stdio -> command basename.
function mcpTarget(s) {
  if (s && s.url) { try { return new URL(s.url).host; } catch { return '(url)'; } }
  if (s && s.command) return path.basename(String(s.command));
  return null;
}

// Read MCP servers from ~/.claude.json (+ ~/.mcp.json). This is a LOCAL,
// localhost-only management tool on the owner's own machine — it returns the
// FULL server config (command, args, env, url, headers — including API keys /
// tokens) so the user can view and manage their own connections. Not stripped.
async function buildMcpList() {
  const out = { counts: { user: 0, project: 0 }, user: [], project: [] };
  const readJson = async (fp) => { try { return JSON.parse(await fsp.readFile(fp, 'utf8')); } catch { return null; } };

  const entry = (name, scope, s, extra = {}) => ({
    name, scope,
    transport: mcpTransport(s),
    target: mcpTarget(s),
    command: s?.command ?? null,
    args: s?.args ?? null,
    env: s?.env ?? null,        // full env incl. secrets — owner's own machine
    url: s?.url ?? null,
    headers: s?.headers ?? null, // full headers incl. auth tokens
    type: s?.type ?? null,
    ...extra,
  });

  const merge = (src) => {
    if (!src || typeof src !== 'object') return;
    const us = src.mcpServers;
    if (us && typeof us === 'object') {
      for (const [name, s] of Object.entries(us)) {
        out.user.push(entry(name, 'user', s));
      }
    }
    const projs = src.projects;
    if (projs && typeof projs === 'object') {
      for (const [ppath, pv] of Object.entries(projs)) {
        const ps = pv && pv.mcpServers;
        if (ps && typeof ps === 'object') {
          for (const [name, s] of Object.entries(ps)) {
            out.project.push(entry(name, 'project', s, { project: path.basename(ppath) }));
          }
        }
      }
    }
  };

  merge(await readJson(path.join(HOME, '.claude.json')));
  merge(await readJson(path.join(HOME, '.mcp.json')));
  out.counts.user = out.user.length;
  out.counts.project = out.project.length;
  return out;
}

// ---------- Skills ----------

// Minimal YAML-ish frontmatter parser (handles folded multiline values).
function parseFrontmatter(text) {
  const m = text.match(/^﻿?---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const obj = {};
  let curKey = null;
  for (const line of m[1].split(/\r?\n/)) {
    const km = line.match(/^([A-Za-z0-9_-]+):\s?(.*)$/);
    if (km && !/^\s/.test(line)) { curKey = km[1]; obj[curKey] = km[2]; }
    else if (curKey && /^\s+\S/.test(line)) { obj[curKey] += ' ' + line.trim(); }
  }
  return obj;
}

// Enumerate SKILL.md-bearing subdirs under ~/.claude/skills and ~/.codex/skills.
async function buildSkillsList() {
  const roots = [
    { source: 'claude', dir: path.join(HOME, '.claude', 'skills') },
    { source: 'codex', dir: path.join(HOME, '.codex', 'skills') },
  ];
  const skills = [];
  const counts = { claude: 0, codex: 0 };

  for (const { source, dir } of roots) {
    let entries = [];
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      // Accept real dirs AND symlinks-to-dirs (codex skills are often symlinks
      // into ~/.claude/skills). isDirectory() is false for symlinks, so a plain
      // isDirectory() gate silently drops them.
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      if (e.name.startsWith('.')) continue;
      let text;
      try { text = await fsp.readFile(path.join(dir, e.name, 'SKILL.md'), 'utf8'); } catch { continue; }
      const fm = parseFrontmatter(text);
      let name = ((fm.name && fm.name.trim()) || e.name).replace(/^["']|["']$/g, '');
      let description = (fm.description || '').replace(/^["']|["']$/g, '').trim();
      if (description) {
        const sentence = description.match(/^(.*?[.!?])(\s|$)/);
        let d = sentence ? sentence[1] : description;
        if (d.length > 200) d = d.slice(0, 200).trim() + '…';
        description = d;
      }
      skills.push({ source, name, description, dir: e.name });
      counts[source]++;
    }
  }
  return { counts, skills };
}

// ---------- account key files (accounts-as-keys, one-store) ----------
//
// Per-account CLAUDE_CONFIG_DIR isolation is gone (R11). An "account" is now
// just a key file at ~/.claude/accounts-keys/<slug>.credentials.json; the
// active one is whatever ~/.claude/.credentials.json symlinks to.

function accountSlug(email) {
  return String(email).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'account';
}

// Resolve a slug's account email: registry first (offline), then a live
// profile fetch. Returns null if it can't be determined.
async function emailForSlug(slug) {
  const registry = await loadAccountsRegistry();
  const reg = registry[slug] || {};
  if (reg.email) return reg.email;
  if (reg.label && reg.label.includes('@')) return reg.label;
  const raw = await readAccountCreds(slug);
  const norm = normalizeBlob(raw);
  if (!norm) return null;
  const info = await getAccountInfoCached(slug, norm.accessToken);
  return info.status === 'ok' ? info.email : null;
}

// Write/refresh an account's key file (0600, keys dir 0700). This replaced
// ensureAccountConfigDir: no dirs, no symlink farms, no per-account projects —
// just the one credential file, keyed by email->slug.
async function ensureAccountKeyFile(email, rawBlob) {
  await fsp.mkdir(ACCOUNTS_KEYS_DIR, { recursive: true, mode: 0o700 });
  try { await fsp.chmod(ACCOUNTS_KEYS_DIR, 0o700); } catch {}
  const p = accountCredsPath(accountSlug(email));
  if (rawBlob) await writeSecretFile(p, rawBlob);
  return p;
}

// Open a new terminal running claude. One-store collapse: there is no
// per-account dir to pin, so this only makes sense for the ACTIVE account —
// a terminal can't run as a non-active account any more. Refuse honestly
// otherwise (switch first), instead of silently opening the wrong identity.
async function openAccountTerminal(slug) {
  const raw = await readAccountCreds(slug);
  const norm = normalizeBlob(raw);
  if (!norm) { const e = new Error('account has no key file on disk — re-login required'); e.code = 'INVALID'; throw e; }
  const activeSlug = await readActiveSlug();
  if (activeSlug && slug !== activeSlug) {
    const e = new Error('one-store model: terminals always run the ACTIVE account — switch to this account first');
    e.code = 'INVALID';
    throw e;
  }
  const email = await emailForSlug(slug);
  // No CLAUDE_CONFIG_DIR gymnastics — the default ~/.claude store + the active
  // key symlink are the whole story. Export it only to shield against stale
  // pre-collapse values in login shells.
  const cmd = `export CLAUDE_CONFIG_DIR=\\"${escapeAppleScriptString(CLAUDE_DIR)}\\" && cd \\"${escapeAppleScriptString(HOME)}\\" && claude`;
  const script = `tell application "Terminal"\n  activate\n  do script "${cmd}"\nend tell`;
  await runOsascript(script);
  return { ok: true, dir: CLAUDE_DIR, email };
}

// ---------- running-session detection (ps / lsof / ps eww) ----------

function encodeProjectDir(cwd) {
  // Claude encodes a cwd as its project dir by replacing every non-alphanumeric
  // char with '-'  (e.g. /Users/m/Claude Sessions -> -Users-m-Claude-Sessions).
  return String(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

function isClaudeCliCommand(command) {
  if (!command) return false;
  const first = command.trim().split(/\s+/)[0];
  return first.split('/').pop() === 'claude';
}
function ttyDevFromPs(tty) {
  if (!tty || tty === '??' || tty === '-') return null;
  return tty.startsWith('/dev/') ? tty : `/dev/${tty}`;
}

async function execOut(cmd, args) {
  try { return (await execFileP(cmd, args)).stdout; }
  catch (e) { return e && typeof e.stdout === 'string' ? e.stdout : ''; } // some pids gone → nonzero exit, still parse
}

async function lsofCwds(pids) {
  const map = new Map();
  const out = await execOut('lsof', ['-a', '-d', 'cwd', '-p', pids.join(','), '-Fpn']);
  let cur = null;
  for (const line of out.split('\n')) {
    if (line[0] === 'p') cur = Number(line.slice(1));
    else if (line[0] === 'n' && cur != null) map.set(cur, line.slice(1));
  }
  return map;
}

// pid -> { configDir, managed } from the process env (ps eww).
// configDir: CLAUDE_CONFIG_DIR when the process was launched with it.
// managed:   AIOPS_MANAGED=<service> — the GENERIC marker every non-interactive
// spawner stamps (bridge, x-agent, cron wrappers, future services). Marked PIDs
// belong to their owning service: the migrate/SIGTERM sweep must never touch
// them (a SIGTERM'd cron or WhatsApp job never auto-reruns; kill semantics stay
// with the service). See bridge-merge plan §0c / risk #2.
async function claudeSpawnEnv(pids) {
  const map = new Map();
  const out = await execOut('ps', ['eww', '-o', 'pid=,command=', '-p', pids.join(',')]);
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!m) continue;
    const cm = m[2].match(/CLAUDE_CONFIG_DIR=(\S+)/);
    const mm = m[2].match(/AIOPS_MANAGED=(\S+)/);
    if (cm || mm) map.set(Number(m[1]), { configDir: cm ? cm[1] : null, managed: mm ? mm[1] : null });
  }
  return map;
}

// pid -> epoch-ms process start time (ps lstart). Missing/unparsable pids absent.
async function pidStartTimes(pids) {
  const map = new Map();
  const out = await execOut('ps', ['-o', 'pid=,lstart=', '-p', pids.join(',')]);
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(.+)$/);
    if (!m) continue;
    const t = Date.parse(m[2].trim()); // "Wed Jul 30 12:00:00 2026" — local time
    if (Number.isFinite(t)) map.set(Number(m[1]), t);
  }
  return map;
}

// All plausible session files for a cwd, newest-mtime first.
async function sessionCandidatesForCwd(cwd, projectsRoot) {
  const dir = path.join(projectsRoot, encodeProjectDir(cwd));
  const out = [];
  try {
    for (const name of await fsp.readdir(dir)) {
      if (!name.endsWith('.jsonl')) continue;
      if (path.basename(name, '.jsonl').includes('.')) continue; // preservation copies, not sessions
      const st = await fsp.stat(path.join(dir, name)).catch(() => null);
      if (st) out.push({ id: path.basename(name, '.jsonl'), mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs || 0 });
    }
  } catch { /* no project dir for this cwd */ }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

async function newestSessionIdForCwd(cwd, projectsRoot) {
  const c = await sessionCandidatesForCwd(cwd, projectsRoot);
  return c.length ? c[0].id : null;
}

// pid -> session mapping heuristic. macOS gives NO direct signal without sudo
// (verified 2026-07-30: the claude process env carries no session id — only
// CLAUDE_CONFIG_DIR / Terminal's TERM_SESSION_ID — and the CLI never holds its
// session .jsonl open; it appends and closes). So cwd mapping stays, made
// honest: sessions claimed by another pid's --resume are excluded, among the
// sessions written during this pid's lifetime the one whose file was CREATED
// right after the pid launched wins (a fresh `claude` births its jsonl within
// moments), and when 2+ sessions in the folder were active while the pid was
// alive the mapping is flagged sessionGuess:true so callers know it's a guess.
async function guessSessionForPid(cwd, projectsRoot, claimedIds, startedAtMs) {
  const all = await sessionCandidatesForCwd(cwd, projectsRoot);
  if (all.length === 0) return { sessionId: null, sessionGuess: false };
  let pool = all.filter((c) => !claimedIds.has(c.id));
  if (pool.length === 0) pool = all; // every candidate resume-claimed; don't go unmappable
  if (!Number.isFinite(startedAtMs)) return { sessionId: pool[0].id, sessionGuess: pool.length > 1 };
  const SLACK_MS = 120_000;
  const alive = pool.filter((c) => c.mtimeMs >= startedAtMs - SLACK_MS);
  if (alive.length === 1) return { sessionId: alive[0].id, sessionGuess: false };
  if (alive.length > 1) {
    const born = alive
      .filter((c) => c.birthtimeMs >= startedAtMs - SLACK_MS)
      .sort((a, b) => a.birthtimeMs - b.birthtimeMs);
    return { sessionId: (born[0] || alive[0]).id, sessionGuess: true };
  }
  // Nothing written since this pid started (fresh launch, no message yet, or
  // long-idle): newest mtime is the only guess there is.
  return { sessionId: pool[0].id, sessionGuess: pool.length > 1 };
}

const CLAUDE_RESUME_RE = /--resume\s+([0-9a-fA-F][0-9a-fA-F-]{7,})/;

// All running `claude` CLI processes, mapped to their session where possible.
// Unmappable ones (no cwd/session) are returned with mappable:false so callers
// can report "manual restart only" and never touch them.
async function listRunningClaude() {
  const out = await execOut('ps', ['-axo', 'pid=,tty=,command=']);
  const rows = [];
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const command = m[3];
    if (!isClaudeCliCommand(command)) continue;
    rows.push({ pid: Number(m[1]), tty: m[2], command });
  }
  if (rows.length === 0) return [];
  const pids = rows.map((r) => r.pid);
  const [cwdByPid, envByPid, startByPid] = await Promise.all([lsofCwds(pids), claudeSpawnEnv(pids), pidStartTimes(pids)]);
  // Session ids explicitly claimed on some pid's command line (--resume <id>)
  // belong to THAT pid — cwd-based guessing for other pids must not steal them.
  const claimed = new Set();
  for (const r of rows) {
    const cm = r.command.match(CLAUDE_RESUME_RE);
    if (cm) claimed.add(cm[1]);
  }
  const results = [];
  for (const r of rows) {
    const ttyDev = ttyDevFromPs(r.tty);
    const cwd = cwdByPid.get(r.pid) || null;
    const spawnEnv = envByPid.get(r.pid) || {};
    const configDir = spawnEnv.configDir || null;
    const managed = spawnEnv.managed || null;
    let sessionId = null;
    let sessionGuess = false;
    const rm = r.command.match(CLAUDE_RESUME_RE);
    if (rm) sessionId = rm[1];
    else if (cwd) {
      ({ sessionId, sessionGuess } = await guessSessionForPid(
        cwd, configDir ? path.join(configDir, 'projects') : PROJECTS_DIR, claimed, startByPid.get(r.pid)));
    }
    // R11: CLAUDE_CONFIG_DIR=~/.claude is the one-store DEFAULT every shell now
    // exports — it is not an isolation pin, and such sessions must stay
    // migratable (a running CLI holds the old account's token in memory; only a
    // restart moves it onto the swapped key). Only a genuinely different dir
    // (legacy per-account spawn) counts as pinned. realpath so the transitional
    // ~/.claude-accounts/<slug> -> ~/.claude stubs resolve to the one store.
    let resolvedDir = null;
    if (configDir) {
      try { resolvedDir = fs.realpathSync(configDir); } catch { resolvedDir = path.resolve(configDir); }
    }
    const pinned = !!resolvedDir && resolvedDir !== CLAUDE_DIR;
    results.push({
      pid: r.pid, ttyDev, cwd, sessionId, sessionGuess, configDir, managed,
      pinned, mappable: !!(cwd && sessionId),
      name: null, kind: null, registryStatus: null, socketPath: null, peerProtocol: null,
    });
  }

  // Registry overlay (CLI 2.1.224+). Where the CLI publishes a session file the
  // pid -> sessionId mapping is EXACT, so the mtime heuristic above is replaced
  // outright and sessionGuess drops to false. Pre-2.1.224 sessions have no file
  // and keep the heuristic. Read-only: nothing here writes or unlinks.
  try {
    const reg = await readClaudeRegistry();
    const byPid = new Map(reg.map((row) => [row.pid, row]));
    for (const r of results) {
      const row = byPid.get(r.pid);
      if (!row) continue;
      if (row.sessionId) { r.sessionId = row.sessionId; r.sessionGuess = false; }
      if (!r.cwd && row.cwd) r.cwd = row.cwd;
      r.name = row.name;
      r.kind = row.kind;
      r.registryStatus = row.status;
      r.socketPath = row.socketPath;
      r.peerProtocol = row.peerProtocol;
      r.mappable = !!(r.cwd && r.sessionId);
    }
  } catch { /* registry unreadable — heuristic results stand on their own */ }
  return results;
}

// ---------- Claude Code session registry (read-only) ----------
//
// ~/.claude/sessions/<pid>.json is written and reaped by the CLI itself. AI Ops
// only ever READS it: no writes, no unlinks, not even for a file whose pid is
// long gone. See the protocol block near LIVE_SOCK_PATH for the field contract.

let ccRegistryCache = { at: 0, rows: [] };
let ccRegistryInflight = null;

// pid -> raw `ps -o lstart=` string, batched, in the exact locale/timezone the
// CLI used when it stamped `procStart` (LC_ALL=C TZ=UTC).
async function ccProcStarts(pids) {
  const map = new Map();
  if (!pids.length) return map;
  let out = '';
  try {
    const r = await execFileP('ps', ['-o', 'pid=,lstart=', '-p', pids.join(',')],
      { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 5000 });
    out = r.stdout;
  } catch (e) {
    out = e && typeof e.stdout === 'string' ? e.stdout : ''; // some pids gone → nonzero exit
  }
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(.+)$/);
    if (m) map.set(Number(m[1]), m[2].trim());
  }
  return map;
}

async function readRegistryFile(name) {
  const m = name.match(/^(\d+)\.json$/);
  if (!m) return null;
  const pid = Number(m[1]);
  if (!Number.isInteger(pid) || pid <= 1 || String(pid) !== m[1]) return null;
  const file = path.join(CC_SESSIONS_DIR, name);
  let raw;
  try {
    const st = await fsp.stat(file);
    if (!st.isFile() || st.size > CC_REGISTRY_MAX_BYTES) return null;
    raw = await fsp.readFile(file, 'utf8');
  } catch { return null; }
  let d;
  try { d = JSON.parse(raw); } catch { return null; }
  if (!d || typeof d !== 'object') return null;
  const str = (v) => (typeof v === 'string' && v ? v : null);
  return {
    pid,
    sessionId: str(d.sessionId),
    cwd: str(d.cwd),
    name: str(d.name),
    nameSource: str(d.nameSource),
    kind: CC_KINDS.includes(d.kind) ? d.kind : null,
    status: CC_STATUSES.includes(d.status) ? d.status : null,
    version: str(d.version),
    entrypoint: str(d.entrypoint),
    peerProtocol: typeof d.peerProtocol === 'number' ? d.peerProtocol : null,
    socketPath: str(d.messagingSocketPath),
    procStart: str(d.procStart),
    startedAt: Number.isFinite(d.startedAt) ? d.startedAt : null,
    updatedAt: Number.isFinite(d.updatedAt) ? d.updatedAt : null,
  };
}

// Live rows only: pid alive AND procStart matches. A file whose pid died (or was
// reused) is skipped, never deleted — the CLI owns cleanup.
async function readClaudeRegistry({ fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && now - ccRegistryCache.at < CC_REGISTRY_TTL_MS) return ccRegistryCache.rows;
  if (!fresh && ccRegistryInflight) return ccRegistryInflight;
  const run = (async () => {
    let names;
    try { names = await fsp.readdir(CC_SESSIONS_DIR); }
    catch { return []; }
    const parsed = (await Promise.all(names.map(readRegistryFile))).filter(Boolean);
    const alive = parsed.filter((row) => pidAlive(row.pid));
    if (!alive.length) return [];
    const starts = await ccProcStarts(alive.map((row) => row.pid));
    // procStart absent (older CLI) → nothing to compare, pid-alive is all we have.
    return alive.filter((row) => !row.procStart || starts.get(row.pid) === row.procStart);
  })();
  if (!fresh) ccRegistryInflight = run;
  try {
    const rows = await run;
    ccRegistryCache = { at: Date.now(), rows };
    return rows;
  } finally {
    if (ccRegistryInflight === run) ccRegistryInflight = null;
  }
}

// ---------- feature 1: graceful migration of running sessions ----------

const MIGRATION_IDLE_MS = 45_000;        // idle = session jsonl mtime older than this
const MIGRATION_POLL_MS = 10_000;        // idle-mode re-check cadence
const MIGRATION_GIVEUP_MS = 30 * 60_000; // give up (surface) after ~30 min busy
const MIGRATION_TERM_GRACE_MS = 5_000;   // SIGTERM grace before SIGKILL

let migration = null; // single in-memory run
const DONE_STATES = new Set(['done', 'skipped-pinned', 'skipped-managed', 'unmappable', 'gave-up', 'error', 'left-old']);

function migrationSnapshot() {
  if (!migration) return { active: false, total: 0, done: 0, remaining: 0, sessions: [] };
  const sessions = [...migration.sessions.values()].map((s) => ({
    sessionId: s.sessionId, pid: s.pid, cwd: s.cwd, pinned: s.pinned, status: s.status, note: s.note || null,
  }));
  const done = sessions.filter((s) => DONE_STATES.has(s.status)).length;
  return {
    active: migration.active, mode: migration.mode, startedAt: migration.startedAt,
    total: sessions.length, done, remaining: sessions.length - done, sessions,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

function sessionJsonlPath(s) {
  const root = s.configDir ? path.join(s.configDir, 'projects') : PROJECTS_DIR;
  return path.join(root, encodeProjectDir(s.cwd), `${s.sessionId}.jsonl`);
}
async function sessionIdleMs(s) {
  const st = await fsp.stat(sessionJsonlPath(s)).catch(() => null);
  if (!st) return Infinity; // no jsonl → nothing writing → idle
  return Date.now() - st.mtimeMs;
}

// SIGTERM (SIGKILL after grace), then resume in the same Terminal tab pinned to
// the newly-activated account's config dir (so the migrated session comes back
// ON the switched-in account). NEVER called for pinned sessions. File-only — no
// Keychain involved; the account is selected purely by CLAUDE_CONFIG_DIR.
async function killAndResume(s) {
  s.status = 'migrating';
  try {
    try { process.kill(s.pid, 'SIGTERM'); } catch {}
    const deadline = Date.now() + MIGRATION_TERM_GRACE_MS;
    while (Date.now() < deadline && pidAlive(s.pid)) await sleep(400);
    if (pidAlive(s.pid)) { try { process.kill(s.pid, 'SIGKILL'); } catch {} await sleep(400); }
    await resumeSessionInTty(s.cwd, s.sessionId, s.targetDir || null, s.ttyDev);
    s.status = 'done';
    console.log(`[migrate] resumed ${s.sessionId} (pid ${s.pid}) in ${s.ttyDev || 'new window'}`);
  } catch (e) {
    s.status = 'error'; s.note = String(e && e.message || e);
    console.log(`[migrate] failed ${s.sessionId}: ${s.note}`);
  }
}

function runIdleLoop() {
  const tick = async () => {
    if (!migration) return;
    if (Date.now() - migration.startedAt > MIGRATION_GIVEUP_MS) {
      for (const s of migration.sessions.values()) {
        if (s.status === 'waiting-idle') { s.status = 'gave-up'; s.note = 'still busy after 30 min — resume manually'; }
      }
      migration.active = false; return;
    }
    for (const s of migration.sessions.values()) {
      if (s.status !== 'waiting-idle') continue;
      if (!pidAlive(s.pid)) { s.status = 'left-old'; s.note = 'process exited before idle'; continue; }
      if ((await sessionIdleMs(s)) > MIGRATION_IDLE_MS) await killAndResume(s);
    }
    const stillWaiting = [...migration.sessions.values()].some((s) => s.status === 'waiting-idle');
    if (stillWaiting) migration.timer = setTimeout(tick, MIGRATION_POLL_MS);
    else migration.active = false;
  };
  migration.timer = setTimeout(tick, MIGRATION_POLL_MS);
}

// Start a migration run after an account switch. mode: 'now' | 'idle'.
// 'none' never reaches here. targetSlug names the switched-in account so each
// resumed session is pinned to its config dir. Returns the initial snapshot.
async function startMigration(mode, targetSlug) {
  if (migration && migration.timer) clearTimeout(migration.timer);
  // One-store collapse: every resume pins ~/.claude regardless of account.
  const targetDir = targetSlug ? CLAUDE_DIR : null;
  const running = await listRunningClaude();
  const sessions = new Map();
  for (const r of running) {
    let status, note = null;
    // Sweep exclusion (generic, bridge-merge risk #2): ANY AIOPS_MANAGED-marked
    // spawn belongs to its owning service (bridge, x-agent, cron, …) — never
    // SIGTERM it here; a killed non-interactive job would not auto-rerun.
    // Checked BEFORE pinned: a managed spawn without CLAUDE_CONFIG_DIR (plain
    // ~/.claude fallback path) must still be excluded.
    if (r.managed) { status = 'skipped-managed'; note = `service-managed (AIOPS_MANAGED=${r.managed})`; }
    else if (r.pinned) { status = 'skipped-pinned'; note = 'isolated (CLAUDE_CONFIG_DIR)'; }
    else if (!r.mappable) { status = 'unmappable'; note = 'unknown session — manual restart only'; }
    else status = mode === 'now' ? 'migrating' : 'waiting-idle';
    sessions.set(r.sessionId || `pid-${r.pid}`, { ...r, status, note, targetDir });
  }
  migration = { active: true, mode, targetSlug, targetDir, startedAt: Date.now(), sessions, timer: null };

  const targets = [...sessions.values()].filter((s) => !s.managed && !s.pinned && s.mappable);
  if (targets.length === 0) { migration.active = false; return migrationSnapshot(); }

  if (mode === 'now') {
    Promise.all(targets.map(killAndResume)).then(() => { if (migration) migration.active = false; });
  } else {
    runIdleLoop();
  }
  return migrationSnapshot();
}

// ---------- boot-time integration (one-store accounts-as-keys) ----------
//
// One store, one dir: every shell (and the launchd env) points
// CLAUDE_CONFIG_DIR at ~/.claude, always. The account is selected by the
// ~/.claude/.credentials.json symlink, not by the config dir — so the shell
// block is now a constant export that also overrides any stale pre-collapse
// per-account value a lingering environment might still carry.

const ZSHRC_PATH = path.join(HOME, '.zshrc');
const SHELL_MARK_BEGIN = '# >>> ai-ops config >>>';
const SHELL_MARK_END = '# <<< ai-ops config <<<';

// The managed ~/.zshrc block (idempotently replaced between the markers).
function shellIntegrationBlock() {
  return [
    SHELL_MARK_BEGIN,
    '# Managed by AI Ops (Claude Sessions dashboard) — one-store Claude accounts.',
    '# The active account is the ~/.claude/.credentials.json symlink; the config',
    '# dir is always ~/.claude.',
    'export CLAUDE_CONFIG_DIR="$HOME/.claude"',
    SHELL_MARK_END,
    '',
  ].join('\n');
}

// Idempotently install/refresh the ~/.zshrc block between the marker comments.
// Replaces an existing block in place; appends if absent. Best-effort.
async function ensureShellIntegration() {
  const block = shellIntegrationBlock();
  let existing = '';
  try { existing = await fsp.readFile(ZSHRC_PATH, 'utf8'); } catch { existing = ''; }

  const bi = existing.indexOf(SHELL_MARK_BEGIN);
  const ei = existing.indexOf(SHELL_MARK_END);
  let next;
  if (bi !== -1 && ei !== -1 && ei > bi) {
    const before = existing.slice(0, bi);
    const after = existing.slice(ei + SHELL_MARK_END.length).replace(/^\n/, '');
    if (existing.slice(bi, ei + SHELL_MARK_END.length + 1) === block) return; // unchanged
    next = `${before}${block}${after}`;
  } else {
    const sep = existing && !existing.endsWith('\n') ? '\n\n' : (existing ? '\n' : '');
    next = `${existing}${sep}${block}`;
  }
  try { await fsp.writeFile(ZSHRC_PATH, next, { mode: 0o644 }); }
  catch (e) { console.log(`[shell] could not update ~/.zshrc: ${e.message}`); }
}

// One-time migration of the OLD registry format (keychain-style keys
// "Claude Code-credentials-<hex>" -> { label }) to the new slug-keyed shape
// { [slug]: { label, email, status } }. Keys mapped by their email label; any
// key without an email label is dropped. Also folds in every on-disk
// accounts-keys file so a re-login shows up. Idempotent.
async function migrateRegistry() {
  const raw = await loadAccountsRegistry();
  const next = {};

  // (a) Carry over already-migrated (slug-keyed) entries untouched.
  for (const [key, meta] of Object.entries(raw)) {
    if (!meta || typeof meta !== 'object') continue;
    if (key.startsWith('Claude Code-credentials')) continue; // legacy — handled below
    next[key] = {
      label: meta.label ?? meta.email ?? null,
      email: meta.email ?? (meta.label && String(meta.label).includes('@') ? meta.label : null),
      status: meta.status ?? 'needs_relogin',
    };
  }

  // (b) Migrate legacy keychain-style keys by their email label.
  for (const [key, meta] of Object.entries(raw)) {
    if (!key.startsWith('Claude Code-credentials')) continue;
    const label = meta && meta.label;
    if (!label || !String(label).includes('@')) continue; // no email → drop
    const slug = accountSlug(label);
    if (next[slug]) continue; // already present (dir scan or prior entry)
    next[slug] = { label, email: label, status: 'needs_relogin' };
  }

  // (c) Fold in every accounts-keys file with usable creds on disk (status ok).
  // R11: the legacy ~/.claude-accounts dir scan is gone — scanning it now would
  // walk the transitional <slug> -> ~/.claude stub symlinks and invent entries.
  let keyEntries = [];
  try { keyEntries = await fsp.readdir(ACCOUNTS_KEYS_DIR, { withFileTypes: true }); }
  catch { keyEntries = []; }
  for (const e of keyEntries) {
    if (!e.isFile() || !e.name.endsWith('.credentials.json')) continue;
    const slug = e.name.slice(0, -'.credentials.json'.length);
    if (!slug) continue;
    const hasCreds = !!normalizeBlob(await readAccountCreds(slug));
    const prev = next[slug] || {};
    next[slug] = {
      label: prev.label ?? prev.email ?? slug,
      email: prev.email ?? null,
      status: hasCreds ? (prev.status === 'dead' ? 'dead' : 'ok') : (prev.status ?? 'needs_relogin'),
    };
  }

  // Only rewrite if something actually changed.
  if (JSON.stringify(raw) !== JSON.stringify(next)) {
    await writeSecretFile(ACCOUNTS_REGISTRY_PATH, JSON.stringify(next, null, 2));
    console.log('[migrate] registry migrated to slug-keyed file-only shape');
  }
}

// ---------- real-time event layer: hook installer ----------
//
// At server boot we install (idempotently) a hook script + settings entries that
// stream every Claude Code / Codex lifecycle event over the /tmp/aiops.sock Unix
// socket. Everything below is GENERIC — no user emails/slugs/paths are baked in;
// only $HOME-relative locations and the caller-provided event name are used.
//
// SYMLINK TRAP (verified live): ~/.claude-accounts/<slug>/settings.json symlinks
// to ~/.claude/settings.json. We write settings.json with a plain writeFile to
// the REALPATH of ~/.claude/settings.json — NEVER temp-file+rename (rename would
// swap the inode / sever the per-account symlinks). writeFile follows the symlink
// and writes through to the shared target, keeping every account's config intact.

const CLAUDE_HOOKS_DIR = path.join(CLAUDE_DIR, 'hooks');
const CLAUDE_HOOK_PATH = path.join(CLAUDE_HOOKS_DIR, 'aiops-hook.sh');
const CLAUDE_SETTINGS_PATH = path.join(CLAUDE_DIR, 'settings.json');
const CLAUDE_HOOK_EVENTS = [
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse',
  'PermissionRequest', 'PreCompact', 'Stop', 'SubagentStop', 'SessionEnd',
];
// Events Claude Code matches against a tool-name pattern get a "*" matcher; the
// rest are lifecycle events with no matcher.
const MATCHER_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PermissionRequest']);

const CODEX_HOOKS_DIR = path.join(CODEX_DIR, 'hooks');
const CODEX_HOOK_PATH = path.join(CODEX_HOOKS_DIR, 'aiops-codex-hook.sh');
const CODEX_HOOKS_JSON = path.join(CODEX_DIR, 'hooks.json');
const CODEX_CONFIG_TOML = path.join(CODEX_DIR, 'config.toml');

const LIVE_SOCK_PATH = '/tmp/aiops.sock';
const HOOK_MARKER = 'aiops-hook.sh';
const CODEX_HOOK_MARKER = 'aiops-codex-hook.sh';

// ---------- Claude Code cross-session messaging (CLI 2.1.224+) ----------
//
// Every shape below was READ OUT OF the installed CLI binary (2.1.226,
// verified 2026-08-08), not guessed. Keep this block the single source of
// truth — protocol drift shows up here first.
//
//   registry   ~/.claude/sessions/<pid>.json. The CLI owns these files and
//              unlinks its own; AI Ops is STRICTLY READ-ONLY and never unlinks.
//              Liveness = pid alive AND the file's `procStart` still equals
//              `LC_ALL=C TZ=UTC ps -o lstart= -p <pid>` (PID-reuse guard).
//   socket     the registry's `messagingSocketPath`, normally
//              <XDG_RUNTIME_DIR|CLAUDE_CODE_TMPDIR|/tmp>/cc-socks/<pid>.sock.
//              It only exists when the feature gate was on at session start.
//   send frame newline-delimited JSON, 1 MiB cap, write-then-half-close:
//                { msgV: 1, msg_id: <uuid v4>, type: 'user',
//                  message: { role: 'user', content: <wrapped text> },
//                  priority: 'next', from: 'uds:<our receipt sock>' }
//              msg_id is a UUID v4 — the CLI validates it against
//              /^[0-9a-f]{8}-...-[0-9a-f]{12}$/i and DROPS a non-UUID id from
//              the message origin, which would silently break receipt matching.
//              (24-hex is the hop-chain entry format, not the msg id.)
//   body       <cross-session-message from=… from-session=… hop-chain=…
//              from-name=… from-mode=…>\nTEXT\n</cross-session-message>
//              Attribute ORDER is fixed: the receiver re-serializes what it
//              parsed and compares it byte-for-byte against the original, so any
//              deviation (order, extra attribute, bad value) drops provenance —
//              the text still arrives, just tagged from the frame's `from` only.
//              We send `from` + `from-name` and omit the rest, exactly like the
//              CLI's own peer sender does for a first-hop message.
//   receipts   control frames pushed BACK to our socket:
//                { type: 'control', action: 'peer_message_status',
//                  status: 'held'|'denied'|'expired'|'delivered',
//                  reason: <text>, from: 'uds:<their sock>',
//                  orig_msg_id: <our msg_id>, msgV: 1, msg_id: <theirs> }
//              A normally ACCEPTED message produces NO receipt at all — only
//              held/denied/expired, plus a late `delivered` when a held message
//              is approved. So "no receipt" means delivered, not failure.
//              The CLI only sends a receipt when our `from` address resolves to
//              a .sock in the SAME DIRECTORY as its own socket — hence AI Ops
//              binds its receipt socket inside CC_SOCKS_DIR.
const CC_SESSIONS_DIR = path.join(CLAUDE_DIR, 'sessions');
const CC_SOCKS_DIR = path.join(
  process.env.XDG_RUNTIME_DIR || process.env.CLAUDE_CODE_TMPDIR || '/tmp',
  'cc-socks',
);
const AIOPS_RECEIPT_SOCK = path.join(CC_SOCKS_DIR, 'aiops.sock');

const PEER_PROTOCOL_SUPPORTED = 1;          // registry `peerProtocol` we speak
const CC_MSG_TAG = 'cross-session-message';
const CC_FROM_NAME = 'AI Ops';              // shown as "@ AI Ops" in the receiver
const CC_TEXT_MAX = 32 * 1024;              // our own cap; the frame cap is 1 MiB
const CC_FRAME_MAX = 1024 * 1024;           // CLI drops a connection past this
const CC_PROBE_MS = 250;                    // same as the CLI's liveness probe
const CC_RECEIPT_WAIT_MS = 4000;            // then report receipt:null (= delivered)
const CC_SEND_TIMEOUT_MS = 5000;            // CLI's own send timeout
const CC_HALF_CLOSE_MS = 150;               // macOS: CLI delays end() by 150ms
const CC_REGISTRY_TTL_MS = 2000;            // read-only registry cache
const CC_REGISTRY_MAX_BYTES = 256 * 1024;   // CLI's own per-file read cap
const CC_KINDS = ['interactive', 'bg', 'daemon', 'daemon-worker'];
const CC_STATUSES = ['busy', 'shell', 'idle', 'waiting'];
const CC_RECEIPT_STATUSES = new Set(['held', 'denied', 'expired', 'delivered']);
// Addresses are `uds:<percent-encoded path>`; the CLI validates the whole thing
// against this and refuses to reply to anything else.
const CC_ADDR_RE = /^(?:uds|bridge|did):[A-Za-z0-9%:_/.-]{1,200}$/;
// Anything outside this set is percent-encoded (UTF-8 bytes, uppercase hex).
const CC_ADDR_SAFE_RE = /[^A-Za-z0-9:_/.\\-]/gu;
// The CLI's from-name sanitizer: strip format/control/surrogate/line separators.
const CC_INVISIBLE_RE = /[\p{Cf}\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/gu;

// `uds:` address for a local socket path, encoded exactly as the CLI encodes it.
function ccUdsAddr(sockPath) {
  const enc = String(sockPath).replace(CC_ADDR_SAFE_RE, (ch) =>
    Array.from(Buffer.from(ch, 'utf8'), (b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join(''));
  return `uds:${enc}`;
}

// Build the message body. Attribute order and the surrounding newlines are load
// bearing (see the receiver's re-serialize-and-compare above) — do not reformat.
function ccWrapMessage(text, from, fromName = CC_FROM_NAME) {
  const attrs = [];
  if (from) attrs.push(`from="${from}"`);
  // from-session / hop-chain are omitted: AI Ops is not a Claude session and
  // this is always the first hop. from-mode is omitted deliberately — AI Ops has
  // no permission mode to attest, so a bypassPermissions receiver holds the
  // message and tells us so with a `held` receipt. That is the honest outcome.
  const name = String(fromName || '').replace(/["<>]/g, '').replace(CC_INVISIBLE_RE, '');
  if (name) attrs.push(`from-name="${name}"`);
  const head = attrs.length ? ` ${attrs.join(' ')}` : '';
  return `<${CC_MSG_TAG}${head}>\n${text}\n</${CC_MSG_TAG}>`;
}

// The hook body is a single self-contained bash file that pipes the hook JSON
// (stdin) into an inline python3 program. python is used only for JSON + the
// Unix-socket round-trip; the bash wrapper passes provider + event as argv so the
// same python serves both providers. The python source uses NO single quotes
// (it lives inside a single-quoted bash heredoc-less block), so bash never
// interpolates it. A dead/absent server can never slow the CLI: non-blocking
// events use a sub-second socket timeout, blocking events a ~290s read timeout.
function hookScript(provider) {
  const py = [
    'import sys, os, json, socket, subprocess, time',
    '',
    'provider = sys.argv[1] if len(sys.argv) > 1 else "claude"',
    'event = sys.argv[2] if len(sys.argv) > 2 else "unknown"',
    'SOCK = "' + LIVE_SOCK_PATH + '"',
    '',
    'data = sys.stdin.read()',
    'try:',
    '    hook = json.loads(data) if data.strip() else {}',
    'except Exception:',
    '    hook = {}',
    'if not isinstance(hook, dict):',
    '    hook = {}',
    '',
    '# Walk the process tree to the nearest ancestor whose argv0 basename is',
    '# claude or codex (the CLI that spawned this hook).',
    'def find_cli_pid():',
    '    pid = os.getppid()',
    '    for _ in range(40):',
    '        if pid <= 1:',
    '            break',
    '        try:',
    '            out = subprocess.run(["ps", "-o", "ppid=,command=", "-p", str(pid)],',
    '                                 capture_output=True, text=True, timeout=2).stdout.strip()',
    '        except Exception:',
    '            break',
    '        if not out:',
    '            break',
    '        parts = out.split(None, 1)',
    '        try:',
    '            ppid = int(parts[0])',
    '        except Exception:',
    '            break',
    '        cmd = parts[1] if len(parts) > 1 else ""',
    '        toks = cmd.split()',
    '        argv0 = os.path.basename(toks[0]) if toks else ""',
    '        if argv0 in ("claude", "codex"):',
    '            return pid',
    '        pid = ppid',
    '    return None',
    '',
    'tool_name = hook.get("tool_name")',
    'blocking = event == "PermissionRequest" or (event == "PreToolUse" and tool_name == "AskUserQuestion")',
    '',
    'env = {',
    '    "v": 1,',
    '    "provider": provider,',
    '    "event": event,',
    '    "session_id": hook.get("session_id"),',
    '    "transcript_path": hook.get("transcript_path"),',
    '    "cwd": hook.get("cwd"),',
    '    "tool_name": tool_name,',
    '    "tool_input": hook.get("tool_input"),',
    '    "prompt": hook.get("prompt"),',
    '    "permission_mode": hook.get("permission_mode"),',
    '    # Service-origin tagging (bridge-merge Phase 2): non-interactive spawners',
    '    # (WhatsApp bridge, cron wrappers) stamp AIOPS_SOURCE/LABEL/MANAGED into the',
    '    # CLI env; the hook inherits that env and forwards the tags so the live',
    '    # store can badge the session ("WhatsApp - <chat>"). Absent for terminals.',
    '    "source": os.environ.get("AIOPS_SOURCE") or None,',
    '    "label": os.environ.get("AIOPS_LABEL") or None,',
    '    "managed": os.environ.get("AIOPS_MANAGED") or None,',
    '    "cli_pid": find_cli_pid(),',
    '    "blocking": blocking,',
    '    "ts": int(time.time() * 1000),',
    '}',
    '',
    'payload = (json.dumps(env) + "\\n").encode("utf-8")',
    '',
    'try:',
    '    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)',
    '    s.settimeout(290 if blocking else 0.4)',
    '    s.connect(SOCK)',
    '    s.sendall(payload)',
    '    try:',
    '        s.shutdown(socket.SHUT_WR)',
    '    except Exception:',
    '        pass',
    '    if blocking:',
    '        buf = b""',
    '        while True:',
    '            try:',
    '                chunk = s.recv(65536)',
    '            except Exception:',
    '                break',
    '            if not chunk:',
    '                break',
    '            buf += chunk',
    '            if b"\\n" in buf:',
    '                break',
    '        resp = buf.split(b"\\n", 1)[0].decode("utf-8", "replace").strip()',
    '        if resp:',
    '            sys.stdout.write(resp)',
    '    s.close()',
    'except Exception:',
    '    pass',
    '',
    'sys.exit(0)',
  ].join('\n');

  return [
    '#!/usr/bin/env bash',
    '# AI Ops live-event hook — managed by the Claude Sessions dashboard (server.mjs).',
    '# Identifiable by this filename; safe to remove via the dashboard uninstall helper.',
    '# argv: $1 = event name (passed from settings.json). Hook JSON arrives on stdin.',
    'EVENT="${1:-unknown}"',
    "python3 -c '" + py + "' " + provider + ' "$EVENT" 2>/dev/null',
    '',
  ].join('\n');
}

// True if a settings hook-array entry is one of ours (command references our
// managed hook filename). Used for dedupe-on-reinstall and the removal helper.
// hookPath is the full managed script path (CLAUDE_HOOK_PATH / CODEX_HOOK_PATH).
// Match ONLY commands that ARE our script (optionally followed by an event arg) —
// never a substring, so a user command like `/x/wrapper-calls-aiops-hook.sh` that
// merely contains our filename is left untouched.
function isOurHookEntry(entry, hookPath) {
  if (!entry || !Array.isArray(entry.hooks)) return false;
  return entry.hooks.some((h) => h && typeof h.command === 'string' &&
    (h.command === hookPath || h.command.startsWith(hookPath + ' ')));
}

// Merge our hook entries into ~/.claude/settings.json, preserving ALL existing
// user content. Writes through the realpath (never rename) to respect the
// per-account symlinks. Idempotent: prunes our old entries first, then appends
// the current set, so a reinstall is a no-op.
async function mergeClaudeSettingsHooks() {
  let realPath = CLAUDE_SETTINGS_PATH;
  try { realPath = fs.realpathSync(CLAUDE_SETTINGS_PATH); } catch { /* file may not exist yet */ }

  let settings = {};
  let rawSettings = null;
  try { rawSettings = await fsp.readFile(realPath, 'utf8'); } catch { rawSettings = null; }
  if (rawSettings != null && rawSettings.trim()) {
    try { settings = JSON.parse(rawSettings); }
    catch (e) {
      // Non-empty but unparseable (hand-edit typo, trailing comma, truncated
      // write). Overwriting with a fresh object would SILENTLY WIPE the user's
      // entire config (permissions, model, plugins, ...). Abort — never write.
      return { changed: false, path: realPath, error: `settings.json unparseable — hooks NOT merged: ${e.message}` };
    }
  }
  if (!settings || typeof settings !== 'object') settings = {};
  if (!settings.hooks || typeof settings.hooks !== 'object') settings.hooks = {};

  let changed = false;
  for (const event of CLAUDE_HOOK_EVENTS) {
    const cmd = `${CLAUDE_HOOK_PATH} ${event}`;
    const desired = MATCHER_EVENTS.has(event)
      ? { matcher: '*', hooks: [{ type: 'command', command: cmd }] }
      : { hooks: [{ type: 'command', command: cmd }] };
    const original = Array.isArray(settings.hooks[event]) ? settings.hooks[event] : [];
    const pruned = original.filter((e) => !isOurHookEntry(e, CLAUDE_HOOK_PATH));
    pruned.push(desired);
    if (JSON.stringify(original) !== JSON.stringify(pruned)) changed = true;
    settings.hooks[event] = pruned;
  }

  if (changed) await fsp.writeFile(realPath, JSON.stringify(settings, null, 2) + '\n');
  return { changed, path: realPath };
}

// Removal helper — prunes ONLY our entries (leaves all user hooks intact). Not
// called at boot; exposed for a future dashboard "disable live layer" action.
async function removeClaudeSettingsHooks() {
  let realPath = CLAUDE_SETTINGS_PATH;
  try { realPath = fs.realpathSync(CLAUDE_SETTINGS_PATH); } catch { return { changed: false }; }
  let settings;
  try { settings = JSON.parse(await fsp.readFile(realPath, 'utf8')); } catch { return { changed: false }; }
  if (!settings || !settings.hooks) return { changed: false };
  let changed = false;
  for (const event of Object.keys(settings.hooks)) {
    if (!Array.isArray(settings.hooks[event])) continue;
    const pruned = settings.hooks[event].filter((e) => !isOurHookEntry(e, CLAUDE_HOOK_PATH));
    if (pruned.length !== settings.hooks[event].length) changed = true;
    if (pruned.length) settings.hooks[event] = pruned;
    else delete settings.hooks[event];
  }
  if (changed) await fsp.writeFile(realPath, JSON.stringify(settings, null, 2) + '\n');
  return { changed };
}

// Merge our entries into ~/.codex/hooks.json (SessionStart startup|resume,
// UserPromptSubmit, Stop). Same preserve-all + dedupe discipline as Claude.
async function ensureCodexHooksJson() {
  let data = {};
  let rawCodex = null;
  try { rawCodex = await fsp.readFile(CODEX_HOOKS_JSON, 'utf8'); } catch { rawCodex = null; }
  if (rawCodex != null && rawCodex.trim()) {
    try { data = JSON.parse(rawCodex); }
    catch (e) {
      // Non-empty but unparseable — overwriting would wipe the user's Codex
      // hook config. Abort rather than clobber.
      console.log(`[boot] ~/.codex/hooks.json unparseable — hooks NOT merged: ${e.message}`);
      return false;
    }
  }
  if (!data || typeof data !== 'object') data = {};
  if (!data.hooks || typeof data.hooks !== 'object') data.hooks = {};

  const events = [
    { event: 'SessionStart', matcher: 'startup|resume' },
    { event: 'UserPromptSubmit' },
    { event: 'Stop' },
  ];
  let changed = false;
  for (const { event, matcher } of events) {
    const cmd = `${CODEX_HOOK_PATH} ${event}`;
    const desired = matcher
      ? { matcher, hooks: [{ type: 'command', command: cmd }] }
      : { hooks: [{ type: 'command', command: cmd }] };
    const original = Array.isArray(data.hooks[event]) ? data.hooks[event] : [];
    const pruned = original.filter((e) => !isOurHookEntry(e, CODEX_HOOK_PATH));
    pruned.push(desired);
    if (JSON.stringify(original) !== JSON.stringify(pruned)) changed = true;
    data.hooks[event] = pruned;
  }
  if (changed) await fsp.writeFile(CODEX_HOOKS_JSON, JSON.stringify(data, null, 2) + '\n');
  return changed;
}

// Careful regex upsert of `codex_hooks = true` under [features] in
// ~/.codex/config.toml. Creates the file/section if absent; NEVER clobbers other
// keys (e.g. js_repl). Idempotent.
async function ensureCodexHooksFeature() {
  let text = '';
  try { text = await fsp.readFile(CODEX_CONFIG_TOML, 'utf8'); } catch { text = ''; }

  // Tolerate a legal trailing comment on the table header (`[features] # note`);
  // requiring bare EOL would miss it and append a SECOND [features], which is
  // invalid TOML (table redefinition) and breaks Codex's whole config.
  const sectionRx = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/;
  const lines = text.split('\n');

  let featIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(sectionRx);
    if (m && m[1].trim() === 'features') { featIdx = i; break; }
  }

  if (featIdx === -1) {
    // No [features] section — append one.
    const sep = text ? (text.endsWith('\n') ? '\n' : '\n\n') : '';
    const next = text + sep + '[features]\ncodex_hooks = true\n';
    await fsp.writeFile(CODEX_CONFIG_TOML, next);
    return true;
  }

  let endIdx = lines.length;
  for (let i = featIdx + 1; i < lines.length; i++) {
    if (sectionRx.test(lines[i])) { endIdx = i; break; }
  }
  const keyRx = /^(\s*)codex_hooks\s*=\s*(.+?)\s*$/;
  let keyLine = -1;
  for (let i = featIdx + 1; i < endIdx; i++) {
    if (keyRx.test(lines[i])) { keyLine = i; break; }
  }
  if (keyLine !== -1) {
    const cur = lines[keyLine].match(keyRx);
    if (cur && cur[2].trim() === 'true') return false; // already correct
    lines[keyLine] = `${cur[1]}codex_hooks = true`;
  } else {
    lines.splice(featIdx + 1, 0, 'codex_hooks = true');
  }
  await fsp.writeFile(CODEX_CONFIG_TOML, lines.join('\n'));
  return true;
}

// Install all hooks (idempotent). Claude always; Codex only when ~/.codex exists
// (don't materialize a Codex config for a user who doesn't use Codex).
async function installHooks() {
  const out = {};
  try {
    await fsp.mkdir(CLAUDE_HOOKS_DIR, { recursive: true });
    await fsp.writeFile(CLAUDE_HOOK_PATH, hookScript('claude'), { mode: 0o755 });
    await fsp.chmod(CLAUDE_HOOK_PATH, 0o755);
    out.claude = await mergeClaudeSettingsHooks();
  } catch (e) { out.claudeError = e.message; }

  try {
    if (fs.existsSync(CODEX_DIR)) {
      await fsp.mkdir(CODEX_HOOKS_DIR, { recursive: true });
      await fsp.writeFile(CODEX_HOOK_PATH, hookScript('codex'), { mode: 0o755 });
      await fsp.chmod(CODEX_HOOK_PATH, 0o755);
      out.codexHooksJson = await ensureCodexHooksJson();
      out.codexFeature = await ensureCodexHooksFeature();
    } else {
      out.codexSkipped = 'no ~/.codex';
    }
  } catch (e) { out.codexError = e.message; }
  return out;
}

// ---------- real-time event layer: live session store + SSE + socket receiver ----------

const LIVE_STALE_MS = 30 * 60 * 1000;   // drop sessions idle this long (no pending)
const LIVE_END_GRACE_MS = 15_000;       // keep a SessionEnd'd session visible briefly
// Safety net for a blocking (permission/question) socket whose decision never
// arrives. The hook half-closes its write side (SHUT_WR) before we hold the
// socket open to reply later; when the hook then gives up (its read timeout) and
// closes, the peer death is NOT observable on our half-open *writable* socket, so
// 'close' may never fire and the pending would stay stuck forever (the stale
// sweep also skips sessions with a pending). This timer is the reliable reaper.
// Env-overridable for testing; default 300s sits just past the hook's ~290s read
// window so a real decision (fast, via the dashboard) always wins.
const LIVE_PENDING_TIMEOUT_MS = Number(process.env.AIOPS_PENDING_TIMEOUT_MS) || 300_000;

// session_id -> live record (see sessionPublic for the serialized shape).
const liveSessions = new Map();
// session_id -> { sock, event, pendingId } for a blocking event awaiting a decision.
const heldConnections = new Map();
// Connected SSE response objects (unlimited; cleaned up on disconnect).
const sseClients = new Set();

function sessionPublic(r) {
  return {
    session_id: r.session_id,
    provider: r.provider,
    state: r.state,
    current_tool: r.current_tool || null,
    last_event_ts: r.last_event_ts,
    cwd: r.cwd || null,
    transcript_path: r.transcript_path || null,
    cli_pid: r.cli_pid || null,
    pending: r.pending || null,
    // Service-origin tags (bridge-merge Phase 2, all additive). source names the
    // originating surface ("whatsapp"), label the human context ("Support"),
    // managed the owning service for sweep semantics ("bridge").
    source: r.source || null,
    label: r.label || null,
    managed: r.managed || null,
    // notchi conversation-view fields (all additive):
    last_user_prompt: r.last_user_prompt || null,
    spinner_verb: r.spinner_verb || null,
    recent_events: r.recent_events || [],
    recent_assistant: r.recent_assistant || [],
    // Claude Code session-registry fusion (all additive — an older menubar
    // decodes them as nil and behaves exactly as it does today).
    name: r.name || null,                       // the CLI's own session name
    kind: r.kind || null,                       // interactive | bg | daemon | daemon-worker
    registry_status: r.registry_status || null, // busy | shell | idle | waiting
    registry_only: r.registry_only === true,    // running but not hook-tracked
    can_message: r.can_message === true,        // gates every message affordance
  };
}

// ---------- notchi conversation-view additions ----------

// Working verb shown next to the spinner while a tool runs (design doc §2c:
// 12pt italic status line). Keyed per tool; default 'Working'.
const SPINNER_VERBS = {
  Bash: 'Running',
  Read: 'Searching', Grep: 'Searching', Glob: 'Searching',
  Edit: 'Editing', Write: 'Editing', MultiEdit: 'Editing', NotebookEdit: 'Editing',
  Task: 'Delegating',
};
function spinnerVerbFor(tool_name) {
  return SPINNER_VERBS[tool_name] || 'Working';
}

// One-line arg summary for a tool row (design doc §2c: tool name 13pt semibold
// + detail 12pt). Command for Bash, path for file tools, best-effort otherwise.
function oneLine(s, max = 160) {
  if (typeof s !== 'string') return '';
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}
function toolDetail(tool_name, tool_input) {
  if (!tool_input || typeof tool_input !== 'object') return '';
  if (tool_name === 'Bash') return oneLine(tool_input.command);
  const p = tool_input.file_path || tool_input.notebook_path || tool_input.path;
  if (p) return oneLine(p);
  if (tool_input.pattern) return oneLine(tool_input.pattern);
  if (tool_input.url) return oneLine(tool_input.url);
  if (tool_input.description) return oneLine(tool_input.description);
  if (tool_input.prompt) return oneLine(tool_input.prompt);
  if (tool_input.query) return oneLine(tool_input.query);
  return '';
}

const RECENT_EVENTS_MAX = 30;
const RECENT_ASSISTANT_MAX = 5;
const LAST_PROMPT_MAX = 500;
const ASSISTANT_TEXT_MAX = 400;
const TRANSCRIPT_TAIL_BYTES = 50 * 1024;

// Read only the LAST ~50KB of a session transcript (jsonl) and return the text
// block(s) of the final assistant message found there. Never throws.
async function tailFinalAssistantTexts(transcriptPath) {
  let fh;
  try { fh = await fsp.open(transcriptPath, 'r'); } catch { return []; }
  try {
    const { size } = await fh.stat();
    if (!size) return [];
    const readLen = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const buf = Buffer.alloc(readLen);
    await fh.read(buf, 0, readLen, size - readLen);
    const lines = buf.toString('utf8').split('\n');
    if (size > readLen) lines.shift(); // drop the partial first line of the tail
    // Scan backwards for the last assistant entry that carries text block(s).
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let d;
      try { d = JSON.parse(line); } catch { continue; }
      if (d.type !== 'assistant') continue;
      const ts = d.timestamp ? (Date.parse(d.timestamp) || Date.now()) : Date.now();
      const content = d.message?.content;
      const out = [];
      if (typeof content === 'string' && content.trim()) {
        out.push({ text: content.trim(), ts });
      } else if (Array.isArray(content)) {
        for (const b of content) {
          if (b && b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
            out.push({ text: b.text.trim(), ts });
          }
        }
      }
      if (out.length) return out.slice(-RECENT_ASSISTANT_MAX);
      // tool_use-only assistant entry — keep scanning backwards.
    }
    return [];
  } catch {
    return [];
  } finally {
    try { await fh.close(); } catch {}
  }
}

// On Stop/SubagentStop: tail the transcript, append the final assistant text(s)
// to recent_assistant (deduped against the newest entry), and re-broadcast.
async function updateRecentAssistant(r) {
  if (!r.transcript_path) return;
  const texts = await tailFinalAssistantTexts(r.transcript_path);
  if (!texts.length) return;
  if (!Array.isArray(r.recent_assistant)) r.recent_assistant = [];
  let changed = false;
  for (const t of texts) {
    const text = t.text.slice(0, ASSISTANT_TEXT_MAX);
    const last = r.recent_assistant[r.recent_assistant.length - 1];
    if (last && last.text === text) continue; // Stop + SubagentStop double-fire
    r.recent_assistant.push({ id: crypto.randomBytes(6).toString('hex'), text, ts: t.ts });
    changed = true;
  }
  if (r.recent_assistant.length > RECENT_ASSISTANT_MAX) {
    r.recent_assistant.splice(0, r.recent_assistant.length - RECENT_ASSISTANT_MAX);
  }
  if (changed && liveSessions.get(r.session_id) === r) broadcastSession(r);
}

function liveSnapshot() {
  return [...liveSessions.values()].map(sessionPublic);
}

function sseSend(res, event, data) {
  try {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
    // A stalled reader (zero-window, backgrounded tab) never fires close/error,
    // so buffered events would pile up in heap forever. Cut it loose past ~1 MB
    // pending — its `retry: 3000` reconnects it cleanly when it recovers.
    if (res.writableLength > 1_000_000) { try { res.destroy(); } catch {} }
  } catch { /* client gone — reaped on its own close */ }
}
function sseBroadcast(event, data) {
  for (const res of sseClients) sseSend(res, event, data);
}
function broadcastSession(r) {
  sseBroadcast('session_update', sessionPublic(r));
}

// Derive the next state from an event (prev preserved where an event isn't a
// state transition, e.g. SubagentStop while the main agent keeps working).
function deriveState(event, tool_name, prev) {
  switch (event) {
    case 'SessionStart': return 'working';
    case 'UserPromptSubmit': return 'working';
    case 'PreToolUse': return tool_name === 'AskUserQuestion' ? 'question' : 'working';
    case 'PostToolUse': return 'working';
    case 'PermissionRequest': return 'needs_permission';
    case 'PreCompact': return 'compacting';
    case 'Stop': return 'done';
    case 'SubagentStop': return prev || 'working';
    case 'SessionEnd': return 'done';
    default: return prev || 'working';
  }
}

// Handle one normalized envelope line. For blocking events the socket is held
// open (a decision arrives later via /api/live/:id/respond); for everything else
// the socket is ended immediately after the store update + broadcast.
function processEnvelope(line, sock) {
  let env;
  try { env = JSON.parse(line); } catch { try { sock.end(); } catch {} return; }
  if (!env || typeof env !== 'object') { try { sock.end(); } catch {} return; }

  const sid = env.session_id || `pid-${env.cli_pid || 'unknown'}`;
  const now = Date.now();
  let r = liveSessions.get(sid);
  if (!r) {
    r = {
      session_id: sid, provider: env.provider || 'claude', state: 'working',
      current_tool: null, last_event_ts: now, cwd: env.cwd || null,
      transcript_path: env.transcript_path || null, cli_pid: env.cli_pid || null,
      pending: null,
      source: null, label: null, managed: null,
      last_user_prompt: null, spinner_verb: null,
      recent_events: [], recent_assistant: [],
    };
    liveSessions.set(sid, r);
  }
  if (env.cwd) r.cwd = env.cwd;
  if (env.transcript_path) r.transcript_path = env.transcript_path;
  if (env.cli_pid) r.cli_pid = env.cli_pid;
  if (env.provider) r.provider = env.provider;
  // A hook event means this session is hook-tracked now, whatever the registry
  // poller injected it as. Registry-derived fields (name/kind/can_message) stay.
  if (r.registry_only) r.registry_only = false;
  // Service-origin tags (bridge-merge Phase 2). Sticky once set — a later
  // untagged event (e.g. a subagent hook missing the env) never clears them.
  if (typeof env.source === 'string' && env.source) r.source = oneLine(env.source, 64);
  if (typeof env.label === 'string' && env.label) r.label = oneLine(env.label, 120);
  if (typeof env.managed === 'string' && env.managed) r.managed = oneLine(env.managed, 64);
  r.last_event_ts = now;

  const event = env.event;
  const blocking = env.blocking === true ||
    event === 'PermissionRequest' ||
    (event === 'PreToolUse' && env.tool_name === 'AskUserQuestion');

  // Conversation-view capture (all additive; design doc §2c).
  if (event === 'UserPromptSubmit' && typeof env.prompt === 'string' && env.prompt.trim()) {
    r.last_user_prompt = env.prompt.trim().slice(0, LAST_PROMPT_MAX);
  }

  if (event === 'PreToolUse') {
    r.current_tool = env.tool_name || null;
    r.spinner_verb = spinnerVerbFor(env.tool_name);
    if (!Array.isArray(r.recent_events)) r.recent_events = [];
    r.recent_events.push({
      id: crypto.randomBytes(6).toString('hex'),
      tool_name: env.tool_name || null,
      detail: toolDetail(env.tool_name, env.tool_input),
      status: 'running',
      ts: now,
    });
    if (r.recent_events.length > RECENT_EVENTS_MAX) {
      r.recent_events.splice(0, r.recent_events.length - RECENT_EVENTS_MAX);
    }
  } else if (event === 'PostToolUse') {
    r.current_tool = null;
    r.spinner_verb = null;
    if (Array.isArray(r.recent_events)) {
      // Mark the newest still-running event for this tool as done.
      for (let i = r.recent_events.length - 1; i >= 0; i--) {
        const ev = r.recent_events[i];
        if (ev.status === 'running' && ev.tool_name === (env.tool_name || null)) {
          ev.status = 'done';
          break;
        }
      }
    }
  } else if (event === 'Stop' || event === 'SessionEnd') {
    r.spinner_verb = null;
  }

  // Final assistant text: tail the transcript off the hot path and re-broadcast
  // when done (fire-and-forget; never blocks the hook socket).
  if (event === 'Stop' || event === 'SubagentStop') {
    updateRecentAssistant(r).catch(() => {});
  }

  // Subagents report the PARENT session_id, so a subagent's PreToolUse/PostToolUse
  // can arrive while the main thread's permission/question is still held. Don't let
  // such a non-blocking event knock the card out of needs_permission/question
  // mid-decision — the held socket's clear path owns that transition.
  if (!(r.pending && !blocking)) {
    r.state = deriveState(event, env.tool_name, r.state);
  }

  if (blocking) {
    // Nobody watching the dashboard? Holding the hook would stall the CLI's own
    // permission prompt for up to ~290s (the hook's read timeout). Release
    // immediately so the terminal prompt appears normally; a remote decision is
    // only possible when at least one SSE client is connected to answer it.
    if (sseClients.size === 0) {
      r.state = 'working';
      r.pending = null;
      r.last_event_ts = now;
      try { sock.end(); } catch {}
      return;
    }
    sock.setTimeout(0); // cancel the non-blocking idle timeout — we hold this open
    // A second concurrent blocking event for the same session would otherwise
    // orphan the first held socket (never written, never end()ed) — its hook
    // hangs the full ~290s read timeout. Release the previous one cleanly first.
    const prevHeld = heldConnections.get(sid);
    if (prevHeld) {
      if (prevHeld.timer) clearTimeout(prevHeld.timer);
      try { prevHeld.sock.destroy(); } catch {}
      heldConnections.delete(sid);
    }
    const pendingId = crypto.randomBytes(8).toString('hex');
    const type = event === 'PermissionRequest' ? 'permission' : 'question';
    r.pending = {
      id: pendingId,
      type,
      payload: {
        tool_name: env.tool_name || null,
        tool_input: env.tool_input ?? null,
        permission_mode: env.permission_mode || null,
      },
      received_at: now,
    };
    // Clear this pending + release the held socket. Idempotent, keyed on the
    // pendingId so a late decision or a second trigger can't clobber a newer one.
    const clearPending = () => {
      const h = heldConnections.get(sid);
      if (h && h.pendingId === pendingId) {
        if (h.timer) clearTimeout(h.timer);
        heldConnections.delete(sid);
      }
      if (r.pending && r.pending.id === pendingId) {
        r.pending = null;
        if (r.state === 'needs_permission' || r.state === 'question') r.state = 'working';
        r.last_event_ts = Date.now();
        broadcastSession(r);
      }
    };
    // Reliable reaper: if no decision arrives, destroy the (possibly half-open,
    // peer-dead) socket and clear the pending so the session can't stay stuck.
    const timer = setTimeout(() => { try { sock.destroy(); } catch {} clearPending(); }, LIVE_PENDING_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    heldConnections.set(sid, { sock, event, pendingId, timer });
    // If the hook DOES close cleanly (fast client, or a close we can observe),
    // clear immediately rather than waiting for the reaper.
    sock.on('close', clearPending);
    broadcastSession(r);
    return; // keep the socket open awaiting a decision
  }

  if (event === 'SessionEnd') {
    broadcastSession(r);
    setTimeout(() => {
      const cur = liveSessions.get(sid);
      if (cur && cur === r && !cur.pending && now === cur.last_event_ts) {
        liveSessions.delete(sid);
        sseBroadcast('session_update', { session_id: sid, removed: true });
      }
    }, LIVE_END_GRACE_MS);
    try { sock.end(); } catch {}
    return;
  }

  broadcastSession(r);
  try { sock.end(); } catch {}
}

// Build the JSON the CLI receives back for a blocking event. {raw:{...}} is an
// exact passthrough; {decision} maps allow/deny/ask onto the PermissionRequest /
// PreToolUse hook-output shape Claude Code expects. Reason is optional.
function buildHookResponse(body, event) {
  if (body && body.raw && typeof body.raw === 'object') return body.raw;
  const d = String((body && body.decision) || '').toLowerCase();
  const decision = (d === 'allow' || d === 'approve' || d === 'yes') ? 'allow'
    : (d === 'deny' || d === 'block' || d === 'no') ? 'deny'
      : 'ask';
  const reason = (body && body.reason) || '';

  // PermissionRequest and PreToolUse take DIFFERENT hook-output shapes.
  // PermissionRequest (Claude Code 2.1.x) reads `hookSpecificOutput.decision` as
  // an OBJECT { behavior: 'allow' | 'deny', ... } — the PreToolUse-style
  // `permissionDecision` string is ignored here, so emitting it silently no-ops
  // Allow/Deny. There is no 'allow-with-ask'; an unknown/ask decision emits no
  // decision so the CLI falls back to its own terminal prompt.
  if (event === 'PermissionRequest') {
    if (decision === 'allow') {
      return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };
    }
    if (decision === 'deny') {
      return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: reason || 'Denied from the AI Ops dashboard' } } };
    }
    return {}; // no decision → CLI prompts normally
  }

  // AskUserQuestion arrives as a PreToolUse hook, which DOES use the
  // permissionDecision string (allow/deny/ask are all valid).
  return {
    hookSpecificOutput: {
      hookEventName: event || 'PreToolUse',
      permissionDecision: decision,
      permissionDecisionReason: reason,
    },
  };
}

// ---------- cross-surface write policy (one table, two callers) ----------
//
// Both writes into somebody else's session — a permission decision (`respond`)
// and a peer message (`message`) — read THIS function, so the policy flips in
// one place if it is ever revisited.
//
//   source-tagged (whatsapp bridge / Nora lanes) → READONLY, both actions.
//     A turn injected here flushes that job's outbox files into the requesting
//     third-party chat (2026-07-18 outbox rule).
//   managed (AIOPS_MANAGED service spawns)       → MANAGED, message only.
//   registry kind daemon / daemon-worker         → MANAGED, message only.
//   interactive + bg, untagged                   → allowed. Mark's own sessions.
//
// `respond` has shipped with the source-only rule since Phase 2 and keeps it:
// answering a permission prompt the CLI is already blocked on is not the same
// act as injecting a new turn, and narrowing it here would silently break the
// dashboard's existing approvals for managed spawns.
function sessionWriteGuard(sid, action) {
  const r = liveSessions.get(sid) || null;
  if (r && r.source) {
    const e = new Error(`session originates from service '${r.source}' — read-only until the outbox rule ships (Phase 3)`);
    e.code = 'READONLY';
    throw e;
  }
  if (action === 'message') {
    if (r && r.managed) {
      const e = new Error(`session is managed by service '${r.managed}' — it belongs to that service, not the dashboard`);
      e.code = 'MANAGED';
      throw e;
    }
    if (r && (r.kind === 'daemon' || r.kind === 'daemon-worker')) {
      const e = new Error(`session kind '${r.kind}' is infrastructure — not a conversation to message`);
      e.code = 'MANAGED';
      throw e;
    }
  }
  return r;
}

// Forward a decision to the held socket for a session, then release it.
function respondToSession(sid, body) {
  sessionWriteGuard(sid, 'respond');
  const held = heldConnections.get(sid);
  if (!held) { const e = new Error('no pending blocking event for this session'); e.code = 'NOT_FOUND'; throw e; }
  if (held.timer) clearTimeout(held.timer);
  const resp = buildHookResponse(body || {}, held.event);
  try {
    held.sock.write(JSON.stringify(resp) + '\n');
    held.sock.end();
  } catch { /* socket already gone; store cleanup below still runs */ }
  heldConnections.delete(sid);
  const r = liveSessions.get(sid);
  if (r) {
    r.pending = null;
    r.state = 'working';
    r.last_event_ts = Date.now();
    broadcastSession(r);
  }
  return { ok: true, session_id: sid, sent: resp };
}

// ---------- cross-session messaging: receipt socket + send path ----------

// Flipped off (and left off) when /tmp/cc-socks fails the safety check below.
// /tmp is world-writable, so a hostile or squatted socket dir means every
// messagingSocketPath under it is untrustworthy: we refuse to send at all rather
// than hand Mark's text to whatever is squatting. Everything else in AI Ops is
// unaffected — this only turns the message affordance off.
let ccMessagingEnabled = false;
let ccReceiptServer = null;
// msg_id -> { resolve, timer }. Bounded; entries clear on receipt or timeout.
const ccPendingSends = new Map();
const CC_PENDING_SENDS_MAX = 200;

// The socket dir must be ours, 0700, and a real directory — never a symlink
// somebody else can repoint. mkdir 0700 when it does not exist yet.
function ccEnsureSocksDir() {
  let st;
  try { st = fs.lstatSync(CC_SOCKS_DIR); }
  catch {
    try { fs.mkdirSync(CC_SOCKS_DIR, { recursive: true, mode: 0o700 }); fs.chmodSync(CC_SOCKS_DIR, 0o700); return null; }
    catch (e) { return `cannot create ${CC_SOCKS_DIR}: ${e.message}`; }
  }
  if (st.isSymbolicLink()) return `${CC_SOCKS_DIR} is a symlink`;
  if (!st.isDirectory()) return `${CC_SOCKS_DIR} is not a directory`;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid !== null && st.uid !== uid) return `${CC_SOCKS_DIR} is owned by uid ${st.uid}, expected ${uid}`;
  if ((st.mode & 0o777) !== 0o700) return `${CC_SOCKS_DIR} is mode ${(st.mode & 0o777).toString(8)}, expected 700`;
  return null;
}

// One inbound line. INBOUND IS NEVER A COMMAND: the only frame we act on is a
// peer_message_status receipt correlated to a send we made. user/control frames
// of any other shape are dropped and logged — a peer cannot drive AI Ops.
function ccHandleReceiptLine(line) {
  let f;
  try { f = JSON.parse(line); } catch { console.log('[cc-receipt] dropped: unparseable line'); return; }
  if (!f || typeof f !== 'object') { console.log('[cc-receipt] dropped: non-object frame'); return; }
  if (f.type !== 'control' || f.action !== 'peer_message_status') {
    console.log(`[cc-receipt] dropped inbound frame type=${JSON.stringify(f.type)} action=${JSON.stringify(f.action)} — AI Ops accepts receipts only`);
    return;
  }
  if (!CC_RECEIPT_STATUSES.has(f.status)) { console.log(`[cc-receipt] dropped: unknown status ${JSON.stringify(f.status)}`); return; }
  const orig = typeof f.orig_msg_id === 'string' ? f.orig_msg_id : null;
  const pending = orig ? ccPendingSends.get(orig) : null;
  if (!pending) {
    // Normal for a late `delivered` — a held message approved minutes later,
    // long after the send call returned. Informational only.
    console.log(`[cc-receipt] ${f.status} for ${orig || '(no orig_msg_id)'} — no send waiting`);
    return;
  }
  ccPendingSends.delete(orig);
  clearTimeout(pending.timer);
  // Unknown extra fields are tolerated by design (protocol drift).
  pending.resolve({ status: f.status, reason: typeof f.reason === 'string' ? f.reason : null });
}

// Bind /tmp/cc-socks/aiops.sock so held/denied receipts can reach us. The CLI
// only replies to a `from` address whose .sock sits in the same directory as its
// own socket, which is why this lives in CC_SOCKS_DIR and not next to
// /tmp/aiops.sock. Stale-socket rebind mirrors startLiveSocketServer.
function startReceiptSocket() {
  const problem = ccEnsureSocksDir();
  if (problem) {
    console.log(`[cc-receipt] refusing to bind — ${problem}; cross-session messaging disabled`);
    return null;
  }
  const srv = net.createServer({ allowHalfOpen: true }, (sock) => {
    sock.setEncoding('utf8');
    let buf = '';
    sock.setTimeout(5000, () => { try { sock.destroy(); } catch {} });
    const drain = () => {
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) ccHandleReceiptLine(line);
      }
    };
    sock.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > CC_FRAME_MAX) { buf = ''; try { sock.destroy(); } catch {} return; }
      drain();
    });
    sock.on('end', () => { if (buf.trim()) ccHandleReceiptLine(buf); buf = ''; try { sock.end(); } catch {} });
    sock.on('error', () => {});
  });

  const onListen = () => {
    try { fs.chmodSync(AIOPS_RECEIPT_SOCK, 0o600); } catch {}
    ccMessagingEnabled = true;
    console.log(`[cc-receipt] listening on ${AIOPS_RECEIPT_SOCK}`);
  };

  srv.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && !srv.__retried) {
      srv.__retried = true;
      // Only ever probes/unlinks OUR OWN aiops.sock — a <pid>.sock belonging to
      // a live CLI session is never touched.
      const probe = net.connect(AIOPS_RECEIPT_SOCK);
      probe.on('connect', () => {
        probe.destroy();
        console.log('[cc-receipt] socket already owned by a live server — not rebinding');
      });
      probe.on('error', () => {
        try { fs.unlinkSync(AIOPS_RECEIPT_SOCK); } catch {}
        srv.listen(AIOPS_RECEIPT_SOCK, onListen);
      });
    } else {
      console.log(`[cc-receipt] error: ${err.code || ''} ${err.message}`);
    }
  });

  srv.listen(AIOPS_RECEIPT_SOCK, onListen);
  ccReceiptServer = srv;
  return srv;
}

// Is a socket file there and accepting? EBUSY counts as live (the CLI treats it
// the same) — a bound-but-saturated socket is not a dead one. Never hangs.
function ccProbeSocket(sockPath) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; try { s.destroy(); } catch {} resolve(v); } };
    const s = net.connect({ path: sockPath });
    s.on('connect', () => finish(true));
    s.on('error', (e) => finish(e && e.code === 'EBUSY'));
    s.setTimeout(CC_PROBE_MS, () => finish(false));
  });
}

// Write one frame: connect, write JSON + '\n', half-close, wait for the peer to
// close. The 150ms delay before end() mirrors the CLI's own macOS behaviour —
// an immediate half-close there can race the write off the wire.
function ccWriteFrame(sockPath, frame) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(frame) + '\n';
    if (Buffer.byteLength(payload) > CC_FRAME_MAX) { reject(new Error('frame exceeds the 1 MiB limit')); return; }
    const s = net.connect({ path: sockPath });
    let failed = false;
    s.setTimeout(CC_SEND_TIMEOUT_MS, () => { failed = true; try { s.destroy(); } catch {} reject(new Error(`timed out sending to ${sockPath}`)); });
    s.on('error', (e) => { if (!failed) { failed = true; reject(e); } });
    s.on('connect', () => {
      s.write(payload);
      const t = setTimeout(() => { if (!s.destroyed) s.end(); }, CC_HALF_CLOSE_MS);
      if (t.unref) t.unref();
    });
    s.on('close', () => { if (!failed) resolve(); });
  });
}

function ccFail(message, code) { const e = new Error(message); e.code = code; throw e; }

// Send a peer message to a live Claude session. Returns
// { ok, msg_id, receipt, receipt_reason } — receipt null means the receiver
// accepted it outright (the CLI sends no receipt on the happy path).
async function sendMessageToSession(sid, text) {
  const body = typeof text === 'string' ? text.trim() : '';
  if (!body) ccFail('message text is required', 'BAD_REQUEST');
  if (Buffer.byteLength(body, 'utf8') > CC_TEXT_MAX) ccFail(`message exceeds ${CC_TEXT_MAX} bytes`, 'TOO_LARGE');

  const rec = sessionWriteGuard(sid, 'message');
  if (!rec) ccFail('unknown session', 'NOT_FOUND');
  if (!ccMessagingEnabled) ccFail(`cross-session messaging is disabled — ${CC_SOCKS_DIR} failed its safety check at startup`, 'NO_SOCKET');

  // Never trust the TTL cache for a send: re-read the registry and re-validate
  // procStart at this exact moment, so a pid recycled since the last poll can
  // not receive a message meant for a session that is already gone.
  const rows = await readClaudeRegistry({ fresh: true });
  const row = rows.find((x) => x.sessionId && x.sessionId === sid)
    || (rec.cli_pid ? rows.find((x) => x.pid === rec.cli_pid) : null);
  if (!row) ccFail('session is not in the Claude session registry — restart it to enable cross-session messaging', 'NO_SOCKET');
  if (row.kind === 'daemon' || row.kind === 'daemon-worker') {
    ccFail(`session kind '${row.kind}' is infrastructure — not a conversation to message`, 'MANAGED');
  }
  if (row.peerProtocol != null && row.peerProtocol > PEER_PROTOCOL_SUPPORTED) {
    ccFail(`session speaks peer protocol ${row.peerProtocol}; AI Ops speaks ${PEER_PROTOCOL_SUPPORTED}`, 'PROTOCOL');
  }
  if (!row.socketPath) ccFail('session started without cross-session messaging — restart it to enable', 'NO_SOCKET');
  if (!path.isAbsolute(row.socketPath) || !fs.existsSync(row.socketPath)) {
    ccFail('session started without cross-session messaging — restart it to enable', 'NO_SOCKET');
  }
  if (!(await ccProbeSocket(row.socketPath))) {
    ccFail('the session inbox socket is stale (the process was killed) — restart the session to enable messaging', 'NO_SOCKET');
  }

  const from = ccUdsAddr(AIOPS_RECEIPT_SOCK);
  if (!CC_ADDR_RE.test(from)) ccFail('receipt address is not a valid peer address', 'NO_SOCKET');
  const msgId = crypto.randomUUID();
  const frame = {
    msgV: 1,
    msg_id: msgId,
    type: 'user',
    message: { role: 'user', content: ccWrapMessage(body, from) },
    priority: 'next',
    from,
  };

  // Arm the receipt wait BEFORE writing — a `held` receipt can come back before
  // the write's own close event does.
  const waited = new Promise((resolve) => {
    if (ccPendingSends.size >= CC_PENDING_SENDS_MAX) {
      const oldest = ccPendingSends.keys().next().value;
      const p = ccPendingSends.get(oldest);
      if (p) { clearTimeout(p.timer); p.resolve(null); }
      ccPendingSends.delete(oldest);
    }
    const timer = setTimeout(() => { ccPendingSends.delete(msgId); resolve(null); }, CC_RECEIPT_WAIT_MS);
    if (timer.unref) timer.unref();
    ccPendingSends.set(msgId, { resolve, timer });
  });

  try {
    await ccWriteFrame(row.socketPath, frame);
  } catch (e) {
    const p = ccPendingSends.get(msgId);
    if (p) { clearTimeout(p.timer); ccPendingSends.delete(msgId); p.resolve(null); }
    ccFail(`could not deliver to the session inbox: ${e.message}`, 'NO_SOCKET');
  }

  const receipt = await waited;
  return {
    ok: true,
    session_id: sid,
    msg_id: msgId,
    // null = accepted. The CLI only emits a receipt for held/denied/expired
    // (and a late `delivered` once a held message is approved).
    receipt: receipt ? receipt.status : null,
    receipt_reason: receipt ? receipt.reason : null,
  };
}

// The Unix-socket receiver. Length-agnostic: parse on the first newline (the hook
// always terminates its envelope with one) or on half-close. allowHalfOpen keeps
// the socket writable after the hook half-closes its write side, so blocking
// events can still receive their decision.
function startLiveSocketServer() {
  const srv = net.createServer({ allowHalfOpen: true }, (sock) => {
    sock.setEncoding('utf8');
    let buf = '';
    let handled = false;
    sock.setTimeout(5000, () => { if (!handled) { try { sock.destroy(); } catch {} } });
    sock.on('data', (chunk) => {
      // Once the envelope is dispatched (or the connection is held for a blocking
      // decision) stop accumulating — every further byte the peer streams would
      // otherwise grow buf without bound. Also cap a newline-less flood so a
      // rogue local process can't OOM the heap before the idle timeout fires.
      if (handled) return;
      buf += chunk;
      if (buf.length > 1_000_000) { handled = true; try { sock.destroy(); } catch {} return; }
      const nl = buf.indexOf('\n');
      if (nl >= 0) { handled = true; processEnvelope(buf.slice(0, nl), sock); }
    });
    sock.on('end', () => { if (!handled) { handled = true; processEnvelope(buf, sock); } });
    sock.on('error', () => {});
  });

  const onListen = () => {
    try { fs.chmodSync(LIVE_SOCK_PATH, 0o600); } catch {}
    console.log(`[live-sock] listening on ${LIVE_SOCK_PATH}`);
  };

  srv.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && !srv.__retried) {
      srv.__retried = true;
      // Stale-socket probe: a live server accepts the connect; a stale file
      // refuses (ECONNREFUSED) or is missing (ENOENT) → unlink + rebind.
      const probe = net.connect(LIVE_SOCK_PATH);
      probe.on('connect', () => {
        probe.destroy();
        console.log('[live-sock] socket already owned by a live server — not rebinding');
      });
      probe.on('error', () => {
        try { fs.unlinkSync(LIVE_SOCK_PATH); } catch {}
        srv.listen(LIVE_SOCK_PATH, onListen);
      });
    } else {
      console.log(`[live-sock] error: ${err.code || ''} ${err.message}`);
    }
  });

  srv.listen(LIVE_SOCK_PATH, onListen);
  return srv;
}

// Drop sessions with no events for LIVE_STALE_MS and no pending item.
function startLiveSweep() {
  setInterval(async () => {
    const now = Date.now();
    // A session sitting idle for half an hour is still a session you want to
    // message. The registry proves the process is alive, so those records stay
    // regardless of how long ago their last hook event was.
    let alivePids = new Set();
    let aliveSids = new Set();
    try {
      const rows = await readClaudeRegistry();
      alivePids = new Set(rows.map((r) => r.pid));
      aliveSids = new Set(rows.map((r) => r.sessionId).filter(Boolean));
    } catch { /* registry unreadable — fall back to the plain age sweep */ }
    for (const [sid, r] of liveSessions) {
      if (r.pending) continue;
      if (aliveSids.has(sid) || (r.cli_pid && alivePids.has(r.cli_pid))) continue;
      if (now - r.last_event_ts > LIVE_STALE_MS) {
        liveSessions.delete(sid);
        sseBroadcast('session_update', { session_id: sid, removed: true });
      }
    }
  }, 60_000).unref();
}

// ---------- registry fusion: the Live tab IS the sessions list ----------
//
// The registry is a third source of truth about the same sessions, not a third
// system. It merges INTO liveSessions (session_id primary key, cli_pid the
// secondary join) so /api/live, the SSE stream, the dashboard and the notch all
// keep reading exactly one store. Registry-only sessions — running right now but
// never seen by a hook — appear as minimal idle records flagged registry_only.
function ccCanMessage(row) {
  if (!ccMessagingEnabled) return false;
  if (!row.socketPath) return false;
  if (row.kind === 'daemon' || row.kind === 'daemon-worker') return false;
  if (row.peerProtocol != null && row.peerProtocol > PEER_PROTOCOL_SUPPORTED) return false;
  try { if (!fs.existsSync(row.socketPath)) return false; } catch { return false; }
  return true;
}

async function fuseRegistry() {
  const rows = await readClaudeRegistry();
  const changed = [];
  const removed = [];
  const covered = new Set();

  for (const row of rows) {
    const sid = row.sessionId || `pid-${row.pid}`;
    let r = liveSessions.get(sid) || null;
    if (!r && row.sessionId) {
      for (const cand of liveSessions.values()) {
        if (cand.cli_pid && cand.cli_pid === row.pid) { r = cand; break; }
      }
    }
    if (!r) {
      r = {
        session_id: sid, provider: 'claude', state: 'idle',
        current_tool: null, last_event_ts: row.updatedAt || row.startedAt || Date.now(),
        cwd: row.cwd || null, transcript_path: null, cli_pid: row.pid,
        pending: null, source: null, label: null, managed: null,
        last_user_prompt: null, spinner_verb: null,
        recent_events: [], recent_assistant: [],
        registry_only: true,
      };
      liveSessions.set(sid, r);
      changed.push(r);
      covered.add(r.session_id);
    }
    covered.add(r.session_id);
    // Policy runs against the live record (source/managed tags live there), so a
    // bridge-tagged session never shows a composer even when its socket is up.
    const allowed = !r.source && !r.managed && ccCanMessage(row);
    const next = {
      name: row.name || null,
      kind: row.kind || null,
      registry_status: row.status || null,
      can_message: allowed,
      cli_pid: row.pid,
      cwd: r.cwd || row.cwd || null,
    };
    let dirty = false;
    for (const [k, v] of Object.entries(next)) {
      if (r[k] !== v) { r[k] = v; dirty = true; }
    }
    if (r.registry_only && row.status && row.status !== 'busy' && r.state !== 'idle') { r.state = 'idle'; dirty = true; }
    if (dirty && !changed.includes(r)) changed.push(r);
  }

  // Registry coverage lost: either the process ended (drop a registry-only
  // record outright) or the session predates the registry (just clear the
  // registry-derived fields and let the hook store carry it).
  for (const [sid, r] of liveSessions) {
    if (covered.has(sid)) continue;
    if (r.registry_only) {
      liveSessions.delete(sid);
      removed.push(sid);
      continue;
    }
    if (r.name || r.kind || r.registry_status || r.can_message) {
      r.name = null; r.kind = null; r.registry_status = null; r.can_message = false;
      changed.push(r);
    }
  }

  for (const r of changed) if (liveSessions.get(r.session_id) === r) broadcastSession(r);
  for (const sid of removed) sseBroadcast('session_update', { session_id: sid, removed: true });
  return { changed: changed.length, removed: removed.length };
}

// 5s tick, and only while somebody is watching (same rule as the accounts
// poller) — no background ps/readdir churn for an unopened dashboard.
function startRegistryPoller() {
  const tick = async () => {
    if (sseClients.size === 0) return;
    try { await fuseRegistry(); } catch { /* transient — next tick */ }
  };
  setInterval(tick, 5_000).unref();
}

// Feature 5: when the accounts cache refreshes with CHANGED data, push an
// accounts_changed SSE event. Only polls while at least one SSE client is
// connected (no background network churn when nobody is watching).
let lastAccountsHash = null;
function startAccountsPoller() {
  const tick = async () => {
    if (sseClients.size === 0) return;
    try {
      const claude = await buildAccountsList();
      let codex = [];
      try { codex = await buildCodexAccountsList(); } catch { codex = []; }
      const accounts = [
        ...claude.map((a) => ({ provider: 'claude', id: a.service, ...a })),
        ...codex,
      ];
      const hash = crypto.createHash('sha1').update(JSON.stringify(accounts)).digest('hex');
      if (hash !== lastAccountsHash) {
        lastAccountsHash = hash;
        sseBroadcast('accounts_changed', { accounts, ts: Date.now() });
      }
    } catch { /* transient — try again next tick */ }
  };
  setInterval(tick, 45_000).unref();
}

// ---------- usage watchdog: auto-switch the active account when it caps ----------
//
// Every 5 minutes (plus one sweep ~60s after boot) probe /api/oauth/usage for
// EVERY registered Claude account, persist the parsed numbers for external
// consumers (a terminal statusline reads this file), and auto-promote a
// healthy account when the active one hits its cap — so interactive terminal
// sessions stop dying on usage limits.
//
// Cache file: <CACHE_DIR>/usage.json — STABLE CONTRACT, do not rename fields:
// {
//   updatedAt: <ms epoch of the last completed sweep>,
//   accounts: [{
//     slug,             // registry slug (accounts.json key)
//     active,           // true for the currently-promoted account
//     fiveHourPct,      // five-hour window utilization 0-100 (null if unknown)
//     weeklyPct,        // seven-day all-models utilization 0-100
//     weeklyOpusPct,    // model-scoped weekly (Fable) utilization, when reported
//     resets: { fiveHour, weekly },  // ISO timestamps (or null)
//     checkedAt,        // ms epoch of THIS account's probe
//     error,            // string when the probe failed → row is NOT fresh
//   }],
//   lastSwitch: { from, to, reason, at } | null,   // at = ms epoch
// }
//
// Switch rule: active account's five-hour OR weekly >= 99% AND some other
// account has BOTH windows < 90% → activateAccount(best), best = lowest
// weekly. Guardrails: decisions only on fresh successful probes from THIS
// sweep; max one auto-switch per 15 minutes; every sweep's decision is logged.
const USAGE_WATCHDOG_FILE = path.join(CACHE_DIR, 'usage.json');
const WATCHDOG_SWEEP_MS = 5 * 60_000;
const WATCHDOG_BOOT_DELAY_MS = 60_000;
const WATCHDOG_MIN_SWITCH_GAP_MS = 15 * 60_000;
const WATCHDOG_CAP_PCT = 99;    // active is "capped" at/above this
const WATCHDOG_SAFE_PCT = 90;   // a candidate needs BOTH windows below this
let watchdogLastSwitch = null;  // { from, to, reason, at } — persisted in the cache file
let watchdogSweeping = false;   // re-entrancy guard (probes take ~10s across 4 accounts)

// Probe one account's usage. JIT-refreshes a stale token (same policy as
// buildAccountsList: never for registry-dead accounts). Returns a cache row.
async function watchdogProbeAccount(slug, registryMeta, isActive) {
  const row = {
    slug, active: isActive,
    fiveHourPct: null, weeklyPct: null, weeklyOpusPct: null,
    resets: { fiveHour: null, weekly: null },
    checkedAt: Date.now(), error: null,
  };
  try {
    let norm = normalizeBlob(await readAccountCreds(slug));
    if (!norm) { row.error = 'no credential on disk'; return row; }
    if (registryMeta.status !== 'dead' &&
        norm.refreshToken && norm.expiresAt && norm.expiresAt <= Date.now() + 60_000) {
      const refreshed = await refreshAccountToken(slug).catch(() => null);
      if (refreshed) norm = refreshed;
    }
    const headers = {
      authorization: `Bearer ${norm.accessToken}`,
      ...ANTHROPIC_HEADERS_BASE,
      'user-agent': 'claude-code/2.0.0 (external, cli)',
    };
    const result = await fetchUsageWithRetry(headers);
    if (!result.ok) { row.error = `usage:${result.status}`; return row; }
    const u = result.json;
    // Shape verified live 2026-07-30: five_hour/seven_day = { utilization
    // (0-100), resets_at (ISO) }; seven_day_opus present only on plans that
    // report an opus-scoped window.
    if (u.five_hour && typeof u.five_hour.utilization === 'number') {
      row.fiveHourPct = Math.round(u.five_hour.utilization);
      row.resets.fiveHour = u.five_hour.resets_at || null;
    }
    if (u.seven_day && typeof u.seven_day.utilization === 'number') {
      row.weeklyPct = Math.round(u.seven_day.utilization);
      row.resets.weekly = u.seven_day.resets_at || null;
    }
    if (u.seven_day_opus && typeof u.seven_day_opus.utilization === 'number') {
      row.weeklyOpusPct = Math.round(u.seven_day_opus.utilization);
    }
    // weeklyOpusPct now means "model-scoped weekly (Fable)": since ~Jul 2026
    // seven_day_opus is null and the scoped window lives in limits[] as
    // kind === 'weekly_scoped' (scope.model.display_name = 'Fable').
    if (row.weeklyOpusPct === null && Array.isArray(u.limits)) {
      const scoped = u.limits.filter((l) => l && l.kind === 'weekly_scoped' && typeof l.percent === 'number');
      const pick = scoped.find((l) => l.scope?.model?.display_name === 'Fable') || scoped[0];
      if (pick) row.weeklyOpusPct = Math.round(pick.percent);
    }
    if (row.fiveHourPct === null && row.weeklyPct === null) row.error = 'unrecognized usage shape';
  } catch (e) {
    row.error = e.message || 'probe failed';
  }
  return row;
}

// PURE decision — no I/O, no side effects, so it can be dry-run tested with
// fabricated data. rows = cache rows from ONE sweep; returns
// { switch:false, reason } or { switch:true, from, to, fromRow, toRow, reason }.
function decideUsageSwitch(rows, activeSlug, lastSwitchAt, now = Date.now()) {
  const active = rows.find((r) => r.slug === activeSlug);
  if (!active) return { switch: false, reason: `active '${activeSlug}' not in probe set` };
  if (active.error) return { switch: false, reason: `active probe failed (${active.error}) — no decision on stale data` };
  if (active.fiveHourPct === null || active.weeklyPct === null) {
    return { switch: false, reason: 'active probe incomplete — no decision' };
  }
  const capped = active.fiveHourPct >= WATCHDOG_CAP_PCT || active.weeklyPct >= WATCHDOG_CAP_PCT;
  // Model-scoped weekly (Fable) cap: Mark runs Fable everywhere, so an active
  // account whose Fable window is spent is a dead account for him even with
  // all-models headroom (2026-07-31 — the bridge relayed a raw Fable-cap
  // notice because this lane only keyed on the all-models windows).
  const fableCapped = typeof active.weeklyOpusPct === 'number' && active.weeklyOpusPct >= WATCHDOG_CAP_PCT;
  if (!capped && !fableCapped) {
    return { switch: false, reason: `active healthy (5h ${active.fiveHourPct}% / weekly ${active.weeklyPct}% / fable ${active.weeklyOpusPct ?? '?'}%)` };
  }
  if (lastSwitchAt && now - lastSwitchAt < WATCHDOG_MIN_SWITCH_GAP_MS) {
    const mins = Math.ceil((WATCHDOG_MIN_SWITCH_GAP_MS - (now - lastSwitchAt)) / 60_000);
    return { switch: false, reason: `active capped but rate-limited — last switch <15min ago (~${mins}min left)` };
  }
  const base = rows.filter((r) =>
    r.slug !== activeSlug && !r.error &&
    typeof r.fiveHourPct === 'number' && r.fiveHourPct < WATCHDOG_SAFE_PCT &&
    typeof r.weeklyPct === 'number' && r.weeklyPct < WATCHDOG_SAFE_PCT);
  // A fable-only trigger additionally needs the candidate's OWN Fable window
  // under the safe line — otherwise the switch lands on an equally dead box.
  const candidates = capped
    ? base
    : base.filter((r) => typeof r.weeklyOpusPct === 'number' && r.weeklyOpusPct < WATCHDOG_SAFE_PCT);
  if (!candidates.length) {
    return { switch: false, reason: `active capped (5h ${active.fiveHourPct}% / weekly ${active.weeklyPct}% / fable ${active.weeklyOpusPct ?? '?'}%) but NO candidate has ${capped ? 'both windows' : `5h/weekly/fable`} <${WATCHDOG_SAFE_PCT}%` };
  }
  const best = capped
    ? candidates.reduce((a, b) => (b.weeklyPct < a.weeklyPct ? b : a))
    : candidates.reduce((a, b) => (b.weeklyOpusPct < a.weeklyOpusPct ? b : a));
  const trigger = active.weeklyPct >= WATCHDOG_CAP_PCT
    ? `weekly ${active.weeklyPct}%`
    : active.fiveHourPct >= WATCHDOG_CAP_PCT
      ? `five-hour ${active.fiveHourPct}%`
      : `fable ${active.weeklyOpusPct}%`;
  return {
    switch: true, from: activeSlug, to: best.slug, fromRow: active, toRow: best,
    reason: `active capped (${trigger}) → '${best.slug}' (weekly ${best.weeklyPct}%${typeof best.weeklyOpusPct === 'number' ? ` / fable ${best.weeklyOpusPct}%` : ''})`,
  };
}

// WhatsApp notify on auto-switch — straight to the bridge control API (the
// /api/wa/send proxy route is self-chat-only by design; this is a server-side
// notification to the ops group). Bridge down → log and move on, never throw.
const WATCHDOG_NOTIFY_JID = '120363429090780243@g.us';
async function watchdogNotifySwitch(decision) {
  try {
    const { port, token } = await bridgeApiTarget();
    if (!token) { console.log('[usage-watchdog] notify skipped: bridge token unavailable'); return; }
    const text = `Auto-switched active account: ${decision.from} capped (weekly ${decision.fromRow.weeklyPct}%) → ${decision.to} (weekly ${decision.toRow.weeklyPct}%). Running terminal sessions need /login to adopt it.`;
    const out = await waProxyRaw({ port, token, method: 'POST', apiPath: '/send', payload: { to: WATCHDOG_NOTIFY_JID, text } });
    if (out.error) console.log(`[usage-watchdog] notify failed: bridge unreachable (${out.error})`);
    else if (out.statusCode !== 200) console.log(`[usage-watchdog] notify failed: bridge HTTP ${out.statusCode}`);
    else console.log('[usage-watchdog] switch notification sent to WhatsApp ops group');
  } catch (e) {
    console.log(`[usage-watchdog] notify failed: ${e.message}`);
  }
}

async function watchdogWriteCache(rows) {
  try {
    await fsp.mkdir(CACHE_DIR, { recursive: true });
    const payload = JSON.stringify({ updatedAt: Date.now(), accounts: rows, lastSwitch: watchdogLastSwitch }, null, 2);
    const tmp = USAGE_WATCHDOG_FILE + '.tmp-' + process.pid;
    await fsp.writeFile(tmp, payload);
    await fsp.rename(tmp, USAGE_WATCHDOG_FILE);
  } catch (e) {
    console.log(`[usage-watchdog] cache write failed: ${e.message}`);
  }
}

async function runUsageWatchdogSweep() {
  if (watchdogSweeping) { console.log('[usage-watchdog] sweep still running — skipping tick'); return; }
  watchdogSweeping = true;
  try {
    await mirrorActiveLive(); // pull any CLI token rotation in before probing
    const registry = await loadAccountsRegistry();
    const activeSlug = await readActiveSlug();
    const slugs = Object.keys(registry);
    if (!slugs.length) { console.log('[usage-watchdog] no registered accounts — nothing to do'); return; }

    const rows = [];
    for (const slug of slugs) {
      rows.push(await watchdogProbeAccount(slug, registry[slug] || {}, slug === activeSlug));
      // Small gap between accounts — the /usage endpoint rate-limits rapid calls.
      await new Promise((r) => setTimeout(r, 1_500));
    }

    const decision = decideUsageSwitch(rows, activeSlug, watchdogLastSwitch?.at || null);
    const probeLine = rows.map((r) => r.error
      ? `${r.slug}: ERR(${r.error})`
      : `${r.slug}${r.active ? '*' : ''}: 5h ${r.fiveHourPct}% wk ${r.weeklyPct}% fa ${r.weeklyOpusPct ?? '?'}%`).join(' | ');
    console.log(`[usage-watchdog] sweep — ${probeLine}`);
    console.log(`[usage-watchdog] decision: ${decision.switch ? 'SWITCH — ' : 'no switch — '}${decision.reason}`);

    if (decision.switch) {
      try {
        await activateAccount(decision.to);
        watchdogLastSwitch = { from: decision.from, to: decision.to, reason: decision.reason, at: Date.now() };
        console.log(`[usage-watchdog] auto-switched active account: ${decision.from} → ${decision.to}`);
        // Reflect the new active flag in the rows we persist.
        for (const r of rows) r.active = r.slug === decision.to;
        await watchdogNotifySwitch(decision);
      } catch (e) {
        console.log(`[usage-watchdog] switch to '${decision.to}' FAILED: ${e.message}`);
      }
    }
    await watchdogWriteCache(rows);
  } catch (e) {
    console.log(`[usage-watchdog] sweep failed: ${e.message}`);
  } finally {
    watchdogSweeping = false;
  }
}

function startUsageWatchdog() {
  // Restore lastSwitch so the 15-minute guard survives a server restart.
  fsp.readFile(USAGE_WATCHDOG_FILE, 'utf8')
    .then((raw) => {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.lastSwitch && typeof parsed.lastSwitch.at === 'number') {
        watchdogLastSwitch = parsed.lastSwitch;
      }
    })
    .catch(() => {}) // no cache yet — fine
    .finally(() => {
      setTimeout(() => { runUsageWatchdogSweep(); }, WATCHDOG_BOOT_DELAY_MS).unref();
      setInterval(() => { runUsageWatchdogSweep(); }, WATCHDOG_SWEEP_MS).unref();
      console.log(`[usage-watchdog] armed — first sweep in ${WATCHDOG_BOOT_DELAY_MS / 1000}s, then every ${WATCHDOG_SWEEP_MS / 60_000}min`);
    });
}

// ---------- agent-env: per-spawn credential resolution (Phase 0a) ----------
//
// GET /api/agent-env?provider=claude|codex[&slug=][&scope=]
//   → { slug, label, status: 'ok'|'dead', env: { CLAUDE_CONFIG_DIR | CODEX_HOME } }
//
// R11 (one-store): CLAUDE_CONFIG_DIR is ALWAYS the absolute ~/.claude, for
// every account; status always reflects the ACTIVE key (the credential any
// spawn will actually read through the ~/.claude/.credentials.json symlink).
//
// Contract is OS-NEUTRAL by design: plain files + loopback REST only —
// nothing launchctl/zshrc/keychain-shaped leaks into the shape, so it ports to
// server Nora (Linux/systemd) unchanged. `scope` is RESERVED for per-consumer /
// per-tenant resolution ("active account" is per-slug on server Nora, not
// per-machine) — accepted and threaded through now so the shape never has to
// break, ignored until a scoped resolver exists. status is HONEST: 'dead' means
// the credential cannot be made usable right now (caller should fail over),
// never a guess. Tokens themselves NEVER appear in the response.

// Claude (one-store, accounts-as-keys): env is ~/.claude for EVERY account —
// a spawn cannot select a non-active account any more, because the credential
// it will read is whatever ~/.claude/.credentials.json symlinks to. So the
// reported status is ALWAYS derived from the ACTIVE key (honest: that is the
// credential the spawned process will actually use), while slug/label echo the
// requested account for caller-side bookkeeping. JIT-refreshes the active
// account's OAuth token via refreshAccountToken (persist-first,
// single-use-safe, writes through to the real accounts-keys file) before
// answering. Never retries an account the registry marks 'dead'.
async function resolveClaudeAgentEnv(requestedSlug) {
  const env = { CLAUDE_CONFIG_DIR: CLAUDE_DIR };
  // Pull any CLI rotation into the store before reading/refreshing, or the
  // JIT refresh below would consume an already-rotated (dead) token.
  await mirrorActiveLive();
  const activeSlug = await readActiveSlug();
  const registry = await loadAccountsRegistry();
  const slug = requestedSlug || activeSlug;
  const meta = (slug && registry[slug]) || {};
  const label = meta.label || meta.email || null;

  if (!activeSlug) {
    // No managed active key — standalone ~/.claude (plain credentials file).
    const norm = normalizeBlob(await readFileSafe(ACTIVE_CREDS_LINK));
    const ok = !!(norm && (!norm.expiresAt || norm.expiresAt > Date.now() + 60_000));
    return { slug, label, status: ok ? 'ok' : 'dead', env };
  }

  const activeMeta = registry[activeSlug] || {};
  let norm = normalizeBlob(await readAccountCreds(activeSlug));
  if (!norm) return { slug, label, status: 'dead', env };
  if (activeMeta.status !== 'dead' &&
      norm.refreshToken && norm.expiresAt && norm.expiresAt <= Date.now() + 60_000) {
    const refreshed = await refreshAccountToken(activeSlug); // persist-first; marks 'dead' on invalid_grant
    if (refreshed) norm = refreshed;
  }
  const regStatus = ((await loadAccountsRegistry())[activeSlug] || {}).status;
  const expired = !!(norm.expiresAt && norm.expiresAt <= Date.now() + 60_000);
  return { slug, label, status: expired || regStatus === 'dead' ? 'dead' : 'ok', env };
}

// Codex: one shared home (~/.codex, auth.json = active), so only the active
// account is resolvable; a mismatched slug is NOT_FOUND, honestly. Same JIT
// refresh via refreshCodexToken (persists rotated tokens before returning).
async function resolveCodexAgentEnv(requestedId) {
  const env = { CODEX_HOME: CODEX_DIR };
  const parsed = parseCodexBlob(await readFileSafe(CODEX_AUTH_PATH));
  if (!parsed) return { slug: null, label: null, status: 'dead', env };
  const id = codexStableId(parsed);
  if (requestedId && requestedId !== id) {
    const err = new Error('codex has a single shared home — only the active account resolves');
    err.code = 'NOT_FOUND';
    throw err;
  }
  let info = codexDeriveInfo(parsed);
  if (info.status === 'needs_refresh' && parsed?.tokens?.refresh_token) {
    const refreshed = await refreshCodexToken(parsed, CODEX_AUTH_PATH);
    if (refreshed) info = codexDeriveInfo(refreshed);
  }
  const label = codexLabel(info, (await loadCodexRegistry())[id]?.label);
  return { slug: id, label, status: info.status === 'ok' ? 'ok' : 'dead', env };
}

// Mirror of the bridge's fromPointerFile slug check: a slug is a bare name,
// never a path. Rejects traversal-shaped values before they reach path.join
// (accountCredsPath) — matters more once chat-level pinnedSlug feeds this.
function isSafeSlug(slug) {
  return (
    typeof slug === 'string' &&
    slug.length > 0 &&
    !slug.includes('/') &&
    !slug.includes('\\') &&
    !slug.includes('..')
  );
}

async function resolveAgentEnv(provider, { slug = null, scope = null } = {}) {
  void scope; // reserved: per-consumer/tenant scoping — see contract note above
  if (slug !== null && !isSafeSlug(slug)) {
    const err = new Error('invalid slug');
    err.code = 'INVALID';
    throw err;
  }
  if (provider === 'claude') return resolveClaudeAgentEnv(slug);
  if (provider === 'codex') return resolveCodexAgentEnv(slug);
  const err = new Error("provider must be 'claude' or 'codex'");
  err.code = 'INVALID';
  throw err;
}

// ---------- service registry (bridge-merge Phases 1+2) ----------
//
// Generic manifest of N external/managed services (WhatsApp bridge today;
// telegram/email/x-agent tomorrow). The schema is service-shaped, NEVER
// bridge-shaped: nothing service-specific is hard-coded here — every port,
// path, label, token reference and plist lives in the manifest as DATA
// (NoraAI scaling rule: no personal data baked into platform code).
//
// Contract (OS-neutral like agent-env): loopback REST + plain files only.
//   { "services": [ { name, label, kind: 'external'|'managed', plist?,
//       launchdLabel?, api?: { host?, port, health?, status?, tokenHeader?,
//       tokenRef?, envFile?, proxyAllow? }, notify?, manage: false } ] }
//
// tokenRef 'env:KEY' resolves KEY from the service's own envFile at probe time
// — the token is read into memory per-request, sent only to the service's
// loopback port, and NEVER stored in this process's state, logged, or included
// in any API response. manage:false = observe/report only (the owning
// supervisor — e.g. the bridge's tray app — keeps lifecycle ownership).

const SERVICES_PATH = process.env.AIOPS_SERVICES_PATH ||
  path.join(HOME, 'Library', 'Application Support', 'AI Ops', 'services.json');

const SERVICE_NAME_RX = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function expandHomePath(p) {
  if (typeof p !== 'string' || !p) return null;
  if (p === '~') return HOME;
  if (p.startsWith('~/')) return path.join(HOME, p.slice(2));
  return p;
}

// Validate + shape one manifest entry; returns null for garbage. Unknown keys
// are dropped so the on-disk manifest can't smuggle state into the server.
function normalizeService(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!SERVICE_NAME_RX.test(name)) return null;
  const out = {
    name,
    label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 120) : name,
    kind: raw.kind === 'managed' ? 'managed' : 'external',
    manage: raw.manage === true,
  };
  if (typeof raw.plist === 'string' && raw.plist.trim()) out.plist = raw.plist.trim();
  if (typeof raw.launchdLabel === 'string' && raw.launchdLabel.trim()) out.launchdLabel = raw.launchdLabel.trim();
  // Phase 5: notification channel config — data only, and OFF unless the
  // manifest explicitly says enabled:true (never a code default).
  if (raw.notify && typeof raw.notify === 'object') {
    out.notify = {
      channel: typeof raw.notify.channel === 'string' ? raw.notify.channel.trim().slice(0, 64) : null,
      enabled: raw.notify.enabled === true,
    };
  }
  // Phase 5: a single manifest-declared image the dashboard may proxy read-only
  // (e.g. the bridge's re-link qr.png). Nothing service-specific in code.
  if (typeof raw.qrPath === 'string' && raw.qrPath.trim()) out.qrPath = raw.qrPath.trim();
  // Phase 5: explicit opt-in for POST /api/services/:name/restart. Absent this
  // flag a service stays strictly observe-only (the Phase 1 contract).
  if (raw.allowRestart === true) out.allowRestart = true;
  // Phase 6 (supervision takeover): mode:"supervised" services are child
  // processes THIS server spawns and keeps alive (tray-supervisor semantics).
  // Everything about the child is manifest DATA: argv command, cwd, extra env,
  // and the log file its stdout/stderr append to. Nothing service-specific
  // lives in code.
  if (raw.mode === 'supervised') out.mode = 'supervised';
  if (Array.isArray(raw.command)) {
    const cmd = raw.command.filter((c) => typeof c === 'string' && c.trim()).slice(0, 32);
    if (cmd.length) out.command = cmd;
  }
  if (typeof raw.cwd === 'string' && raw.cwd.trim()) out.cwd = raw.cwd.trim();
  if (raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)) {
    const env = {};
    for (const [k, v] of Object.entries(raw.env)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === 'string' && v.length <= 4096) env[k] = v;
    }
    if (Object.keys(env).length) out.env = env;
  }
  if (typeof raw.log === 'string' && raw.log.trim()) out.log = raw.log.trim();
  if (raw.api && typeof raw.api === 'object') {
    const port = Number(raw.api.port);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      const api = { port };
      // Loopback only, by contract — a manifest host never widens the blast
      // radius of this unauthenticated control plane to off-box targets.
      api.host = '127.0.0.1';
      for (const k of ['health', 'status']) {
        if (typeof raw.api[k] === 'string' && raw.api[k].startsWith('/')) api[k] = raw.api[k];
      }
      if (typeof raw.api.tokenHeader === 'string' && raw.api.tokenHeader.trim()) api.tokenHeader = raw.api.tokenHeader.trim();
      if (typeof raw.api.tokenRef === 'string' && raw.api.tokenRef.trim()) api.tokenRef = raw.api.tokenRef.trim();
      if (typeof raw.api.envFile === 'string' && raw.api.envFile.trim()) api.envFile = raw.api.envFile.trim();
      if (Array.isArray(raw.api.proxyAllow)) {
        api.proxyAllow = raw.api.proxyAllow.filter((p) => typeof p === 'string' && p.startsWith('/')).slice(0, 32);
      }
      out.api = api;
    }
  }
  return out;
}

// ---------- managed-job runner (see /api/jobs routes for the why) ----------
const managedJobs = new Map();          // name -> { pid, startedAt, child }
const managedJobLastExit = new Map();   // name -> code
async function runManagedJob(name) {
  if (!/^[a-z0-9-]+$/i.test(name)) return { ok: false, code: 400, error: 'bad job name' };
  let raw;
  try { raw = JSON.parse(await fsp.readFile(SERVICES_PATH, 'utf8')); }
  catch { return { ok: false, code: 500, error: 'services.json unreadable' }; }
  const job = (Array.isArray(raw.jobs) ? raw.jobs : []).find((j) => j.name === name);
  if (!job || !Array.isArray(job.command) || !job.command.length) {
    return { ok: false, code: 404, error: `no job '${name}' in services.json` };
  }
  if (managedJobs.has(name)) {
    return { ok: false, code: 409, error: 'already running', pid: managedJobs.get(name).pid };
  }
  const logDir = path.join(path.dirname(SERVICES_PATH), 'logs');
  await fsp.mkdir(logDir, { recursive: true });
  const logFd = await fsp.open(path.join(logDir, `job-${name}.log`), 'a');
  await logFd.write(`\n===== ${new Date().toISOString()} run ${name} =====\n`);
  const child = spawnChild(job.command[0], job.command.slice(1), {
    cwd: (job.cwd || HOME).replace(/^~(?=\/|$)/, HOME),
    env: {
      ...process.env,
      ...(job.env || {}),
      AIOPS_MANAGED: name,
      CLAUDE_CONFIG_DIR: path.join(HOME, '.claude'),
    },
    stdio: ['ignore', logFd.fd, logFd.fd],
  });
  managedJobs.set(name, { pid: child.pid, startedAt: Date.now(), child });
  child.on('exit', (code) => {
    managedJobs.delete(name);
    managedJobLastExit.set(name, code);
    logFd.write(`===== exit ${code} =====\n`).finally(() => logFd.close().catch(() => {}));
    console.log(`[jobs] ${name} exited ${code}`);
  });
  child.on('error', (e) => {
    managedJobs.delete(name);
    managedJobLastExit.set(name, -1);
    logFd.close().catch(() => {});
    console.log(`[jobs] ${name} spawn error: ${e.message}`);
  });
  console.log(`[jobs] ${name} started (pid ${child.pid})`);
  return { ok: true, name, pid: child.pid };
}

async function loadServicesManifest() {
  // corrupt:true = the file EXISTS but does not parse (review finding #8b).
  // Callers that mutate must refuse to save over a corrupt manifest — the old
  // behavior (treat as empty) meant the next heartbeat register silently
  // replaced the whole file with a single bare entry, vaporizing the
  // supervised config without trace. Absent file stays corrupt:false.
  let text = null;
  try { text = await fsp.readFile(SERVICES_PATH, 'utf8'); } catch { text = null; }
  let parsed = null;
  let corrupt = false;
  if (text !== null) {
    try { parsed = JSON.parse(text); } catch { corrupt = true; }
  }
  const list = parsed && Array.isArray(parsed.services) ? parsed.services : [];
  const services = [];
  const seen = new Set();
  for (const raw of list) {
    const svc = normalizeService(raw);
    if (svc && !seen.has(svc.name)) { seen.add(svc.name); services.push(svc); }
  }
  return { services, corrupt };
}

async function saveServicesManifest(manifest) {
  await fsp.mkdir(path.dirname(SERVICES_PATH), { recursive: true });
  // 0600 (writeSecretFile pattern): the manifest holds no tokens, but its
  // envFile/tokenRef pointers are part of the same trust domain as the
  // services' own secret files. Only `services` is persisted — loader-side
  // flags (corrupt) never round-trip to disk.
  await writeSecretFile(SERVICES_PATH, JSON.stringify({ services: manifest.services }, null, 2) + '\n');
}

// Serialize manifest mutations (review finding #8a): register/deregister do
// read-modify-write with awaits in between — two concurrent handlers would
// last-writer-win and silently drop the other's update. Promise-chain mutex;
// mutating routes wrap their whole load→modify→save in this.
let servicesManifestChain = Promise.resolve();
function withServicesManifestLock(fn) {
  const run = servicesManifestChain.then(fn, fn);
  servicesManifestChain = run.then(() => {}, () => {});
  return run;
}

// Create an empty manifest at boot if absent, so the file's existence/perms are
// deterministic and the dashboard never special-cases ENOENT.
async function ensureServicesManifest() {
  try { await fsp.access(SERVICES_PATH); } catch { await saveServicesManifest({ services: [] }); }
}

// Resolve the service's API token at probe time. Supported refs:
//   'env:KEY'   → parse KEY out of api.envFile (dotenv-style lines)
//   'file:PATH' → whole trimmed file content
// Returns string|null. Never logs values; callers must never echo it either.
async function resolveServiceToken(svc) {
  const ref = svc.api && svc.api.tokenRef;
  if (!ref) return null;
  try {
    if (ref.startsWith('env:')) {
      const key = ref.slice(4).trim();
      const envFile = expandHomePath(svc.api.envFile);
      if (!key || !envFile) return null;
      const text = await fsp.readFile(envFile, 'utf8');
      for (const line of text.split('\n')) {
        const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
        if (!m || m[1] !== key) continue;
        let v = m[2].trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
        return v || null;
      }
      return null;
    }
    if (ref.startsWith('file:')) {
      const p = expandHomePath(ref.slice(5).trim());
      if (!p) return null;
      const v = (await fsp.readFile(p, 'utf8')).trim();
      return v || null;
    }
  } catch { /* unreadable ref — probe proceeds tokenless and reports honestly */ }
  return null;
}

// One read-only HTTP GET against the service's loopback API. Times out fast so
// a dead service can never stall /api/services. Returns
// { ok, statusCode?, body?, error? }; body is parsed JSON when possible.
function probeServiceHttp(svc, apiPath, token, timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (!svc.api || !apiPath) return resolve({ ok: false, error: 'no api path' });
    const headers = {};
    if (token && svc.api.tokenHeader) headers[svc.api.tokenHeader] = token;
    const req2 = http.get({
      host: svc.api.host || '127.0.0.1', port: svc.api.port, path: apiPath,
      headers, timeout: timeoutMs,
    }, (resp) => {
      let buf = '';
      resp.setEncoding('utf8');
      resp.on('data', (c) => { buf += c; if (buf.length > 1_000_000) resp.destroy(); });
      resp.on('end', () => {
        let body = null;
        try { body = JSON.parse(buf); } catch { body = null; }
        resolve({ ok: resp.statusCode >= 200 && resp.statusCode < 300, statusCode: resp.statusCode, body });
      });
      resp.on('error', () => resolve({ ok: false, error: 'read error' }));
    });
    req2.on('timeout', () => { req2.destroy(new Error('timeout')); });
    req2.on('error', (e) => resolve({ ok: false, error: e.code || e.message }));
  });
}

// Read-only launchd state for a service (macOS best-effort; absent elsewhere).
// STRICTLY observational: `launchctl list <label>` only — never kickstart /
// bootout / load. Lifecycle stays with the owning supervisor (manage:false).
async function serviceLaunchdInfo(svc) {
  const plist = expandHomePath(svc.plist);
  const label = svc.launchdLabel ||
    (plist ? path.basename(plist).replace(/\.plist$/i, '') : null);
  if (!label) return null;
  const out = { label, plistExists: null, loaded: false, pid: null };
  if (plist) { try { await fsp.access(plist); out.plistExists = true; } catch { out.plistExists = false; } }
  try {
    const { stdout } = await execFileP('launchctl', ['list', label]);
    out.loaded = true;
    const m = stdout.match(/"PID"\s*=\s*(\d+)/);
    if (m) out.pid = Number(m[1]);
  } catch { out.loaded = false; }
  return out;
}

// Cached per-service snapshot (probe results only — never the token). The tiny
// TTL keeps a polling dashboard + notch from hammering the service's API.
const serviceSnapshotCache = new Map(); // name -> { at, snap }
const SERVICE_SNAPSHOT_TTL_MS = 2_000;

async function serviceSnapshot(svc, { fresh = false } = {}) {
  const cached = serviceSnapshotCache.get(svc.name);
  if (!fresh && cached && Date.now() - cached.at < SERVICE_SNAPSHOT_TTL_MS) return cached.snap;

  const snap = {
    name: svc.name, label: svc.label, kind: svc.kind, manage: svc.manage,
    notify: svc.notify || null,
    api: svc.api ? { port: svc.api.port, health: svc.api.health || null, status: svc.api.status || null } : null,
    // Phase 5 capability flags so the dashboard renders controls only when the
    // manifest actually declares them.
    qr: !!svc.qrPath,
    canRestart: svc.allowRestart === true &&
      (svc.mode === 'supervised' || !!(svc.launchdLabel || svc.plist)),
    up: false, health: null, status: null, launchd: null, error: null,
    checkedAt: Date.now(),
  };
  // Phase 6: supervised children report their supervisor state (running/pid/
  // restarts/adopted) alongside the health probe.
  if (svc.mode === 'supervised') {
    snap.mode = 'supervised';
    snap.supervised = supSnapshot(svc.name);
  }
  try {
    snap.launchd = await serviceLaunchdInfo(svc);
    if (svc.api) {
      const token = await resolveServiceToken(svc);
      if (svc.api.health) {
        const h = await probeServiceHttp(svc, svc.api.health, token);
        snap.up = h.ok === true;
        snap.health = h.ok ? h.body : null;
        if (!h.ok) snap.error = h.statusCode ? `health HTTP ${h.statusCode}` : (h.error || 'unreachable');
      }
      if (snap.up && svc.api.status) {
        const s = await probeServiceHttp(svc, svc.api.status, token);
        if (s.ok) snap.status = s.body;
      }
    }
  } catch (e) {
    snap.error = String(e && e.message || e);
  }
  serviceSnapshotCache.set(svc.name, { at: Date.now(), snap });
  return snap;
}

// Proxy seam (Phase 2): GET-only, restricted to the manifest-DECLARED paths
// (health/status + explicit proxyAllow, e.g. '/qr' in Phase 5). This server has
// no auth of its own, so the proxy must never expose a service's full API
// (the bridge's /send would otherwise become an unauthenticated local surface).
function serviceProxyAllowed(svc, apiPath) {
  if (!svc.api || typeof apiPath !== 'string' || !apiPath.startsWith('/')) return false;
  const bare = apiPath.split('?')[0];
  const allowed = new Set([svc.api.health, svc.api.status, ...(svc.api.proxyAllow || [])].filter(Boolean));
  return allowed.has(bare);
}

// ---------- supervised services (Phase 6 — supervision takeover) ----------
//
// Zero-dep child supervisor for manifest entries with mode:"supervised".
// Semantics deliberately MIRROR the bridge tray app's sidecar supervisor
// (whatsapp-claude-bridge app/src-tauri/src/lib.rs):
//   POLL_INTERVAL 10s · BACKOFF_MIN 1s · BACKOFF_MAX 60s · STABLE_RUN 60s
//   respawn on exit with exponential backoff (1s→60s), backoff resets after a
//   60s stable run; manual restart resets backoff to minimum and short-circuits
//   any pending backoff sleep; stop = SIGTERM → 5s grace → SIGKILL.
// Single-instance safety (tray parity, strengthened): before every spawn the
// service's own health endpoint is probed — healthy answer = another instance
// owns the port, so we ADOPT (observe, never duplicate). A port that is
// LISTENing but unhealthy also blocks the spawn (mid-boot instance or a
// squatter — spawning a twin would be worse than waiting).
// Child stdout/stderr append to the manifest-declared log file; the child owns
// its own richer logging (e.g. the bridge daemon writes logs/bridge.log itself
// and loads its own .env from cwd — we pass through, never duplicate config).

const SUP_POLL_MS = 10_000;        // tray POLL_INTERVAL
const SUP_BACKOFF_MIN_MS = 1_000;  // tray BACKOFF_MIN
const SUP_BACKOFF_MAX_MS = 60_000; // tray BACKOFF_MAX
const SUP_STABLE_MS = 60_000;      // tray STABLE_RUN
const SUP_STOP_GRACE_MS = 5_000;   // SIGTERM → grace → SIGKILL

const supervisors = new Map(); // name -> supervisor state

// GUI-launched servers inherit a stripped PATH (no /opt/homebrew/bin, no
// ~/.local/bin) — children like the bridge daemon shell out to `claude`/
// `codex` and would not find them. Tray parity (sidecar_path): prefer the
// login-shell PATH, then guarantee the usual CLI install dirs + our own node.
let supPathCache = null;
async function supEnvPath() {
  if (supPathCache) return supPathCache;
  let base = process.env.PATH || '';
  try {
    const shell = process.env.SHELL || '/bin/zsh';
    const { stdout } = await execFileP(shell, ['-lc', 'printf %s "$PATH"'], { timeout: 8000 });
    if (stdout && stdout.trim()) base = stdout.trim();
  } catch { /* stripped-PATH fallback + extras below */ }
  const parts = base.split(':').filter(Boolean);
  const extras = [
    path.dirname(process.execPath),
    path.join(HOME, '.local', 'bin'),
    path.join(HOME, '.bun', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  for (const extra of extras) if (!parts.includes(extra)) parts.push(extra);
  supPathCache = parts.join(':');
  return supPathCache;
}

// Manifest env values stay DATA: '~/'-prefixed values expand to $HOME, and the
// literal token ${AIOPS_PID} becomes this server's pid (so a child that
// self-exits when its supervisor dies — the bridge's WA_PARENT_PID contract —
// can be declared generically without baking pids into the manifest).
function supEnvValue(v) {
  let out = String(v).replaceAll('${AIOPS_PID}', String(process.pid));
  if (out === '~' || out.startsWith('~/')) out = expandHomePath(out);
  return out;
}

// Fast loopback occupancy check — is anything LISTENing on the port at all?
function supPortListening(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port, timeout: 800 });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('timeout', () => { s.destroy(); resolve(false); });
    s.once('error', () => resolve(false));
  });
}

async function supProbeHealthy(svc) {
  if (!svc.api || !svc.api.port || !svc.api.health) return false;
  const token = await resolveServiceToken(svc);
  const h = await probeServiceHttp(svc, svc.api.health, token, 1500);
  return h.ok === true;
}

function supSchedule(st, delayMs) {
  if (st.timer) clearTimeout(st.timer);
  st.timer = setTimeout(() => { st.timer = null; supTick(st).catch(() => {}); }, delayMs);
}

// One supervisor pass: adopt a healthy foreign instance, hold off on an
// occupied-but-unhealthy port, otherwise spawn.
// Re-entrancy (review finding #3): st.child is null until spawnChild returns,
// but a tick awaits health/port probes (and supSpawn awaits the first-ever
// login-shell PATH resolve, up to 8s) — a manual restart's supSchedule(st, 0)
// firing mid-tick would pass the null-child guard and spawn a twin. st.ticking
// makes the whole probe→spawn pass single-flight; a blocked tick can drop out
// safely because every in-flight pass ends by rescheduling (or hands off to
// the child's exit handler).
async function supTick(st) {
  if (st.stopping || st.child || st.ticking) return;
  st.ticking = true;
  try {
    const svc = st.svc;
    if (svc.api && svc.api.port) {
      if (await supProbeHealthy(svc)) {
        if (!st.adopted) console.log(`[supervise] '${svc.name}': healthy instance already on port ${svc.api.port} — adopting, not duplicating`);
        st.adopted = true;
        supSchedule(st, SUP_POLL_MS);
        return;
      }
      if (await supPortListening(svc.api.port)) {
        console.log(`[supervise] '${svc.name}': port ${svc.api.port} is LISTENing but unhealthy — not spawning a twin; re-checking in ${SUP_POLL_MS / 1000}s`);
        st.adopted = false;
        supSchedule(st, SUP_POLL_MS);
        return;
      }
    }
    if (st.adopted) {
      console.log(`[supervise] '${svc.name}': adopted instance is gone — taking over`);
      st.adopted = false;
    }
    await supSpawn(st);
  } finally {
    st.ticking = false;
  }
}

async function supSpawn(st) {
  const svc = st.svc;
  const argv = svc.command;
  if (!Array.isArray(argv) || !argv.length) return;
  const cwd = expandHomePath(svc.cwd) || HOME;
  const env = { ...process.env, PATH: await supEnvPath() };
  for (const [k, v] of Object.entries(svc.env || {})) env[k] = supEnvValue(v);

  let logStream = null;
  const logPath = expandHomePath(svc.log);
  if (logPath) {
    try {
      await fsp.mkdir(path.dirname(logPath), { recursive: true });
      logStream = fs.createWriteStream(logPath, { flags: 'a' });
      logStream.on('error', () => {});
    } catch { logStream = null; }
  }

  // Re-check after the awaits above (env PATH resolve can take seconds on the
  // first call; log dir mkdir also yields) — a stop or a competing spawn in
  // that window must win (review finding #3).
  if (st.stopping || st.child) {
    if (logStream) { try { logStream.end(); } catch {} }
    return;
  }

  let child = null;
  try {
    // detached:true → the child leads its OWN process group, so stop/restart
    // can signal the whole tree (a `sh -c "…"` wrapper would otherwise leave
    // its grandchildren running after SIGTERM).
    child = spawnChild(argv[0], argv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  } catch (e) {
    console.log(`[supervise] '${svc.name}': spawn failed: ${e.message} — retrying in ${st.backoffMs / 1000}s`);
    if (logStream) logStream.end();
    supSchedule(st, st.backoffMs);
    st.backoffMs = Math.min(st.backoffMs * 2, SUP_BACKOFF_MAX_MS);
    return;
  }
  st.child = child;
  st.pid = child.pid || null;
  st.startedAt = Date.now();
  console.log(`[supervise] '${svc.name}': spawned pid ${st.pid} (${argv[0]})`);
  if (logStream) {
    child.stdout.pipe(logStream, { end: false });
    child.stderr.pipe(logStream, { end: false });
  } else {
    child.stdout.resume();
    child.stderr.resume();
  }

  const finish = (code, signal, errMsg) => {
    if (st.child !== child) return; // stale event from a replaced child
    // Sweep the child's process group so a wrapper's grandchildren never
    // outlive it (they would squat the port and stall the respawn).
    if (child.pid) { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }
    st.child = null;
    st.pid = null;
    st.lastExit = { code: code ?? null, signal: signal || null, error: errMsg || null, at: Date.now() };
    if (logStream) { try { logStream.end(); } catch {} }
    serviceSnapshotCache.delete(svc.name);
    if (st.stopping) return;
    const ranMs = Date.now() - st.startedAt;
    if (ranMs >= SUP_STABLE_MS) st.backoffMs = SUP_BACKOFF_MIN_MS; // stable run → reset (tray STABLE_RUN)
    st.restarts += 1;
    console.log(`[supervise] '${svc.name}': exited (code=${code} signal=${signal || ''}${errMsg ? ` err=${errMsg}` : ''}) after ${Math.round(ranMs / 1000)}s — restarting in ${st.backoffMs / 1000}s`);
    supSchedule(st, st.backoffMs);
    st.backoffMs = Math.min(st.backoffMs * 2, SUP_BACKOFF_MAX_MS); // tray backoff_sleep doubling
  };
  child.once('exit', (code, signal) => finish(code, signal, null));
  child.once('error', (e) => finish(null, null, e.message)); // spawn-time ENOENT etc.
}

// Signal a supervised child's whole process group (detached spawn = child is
// group leader); falls back to the single pid if the group signal fails.
function supSignal(child, sig) {
  try { process.kill(-child.pid, sig); return; } catch { /* group gone or not leader */ }
  try { child.kill(sig); } catch { /* already dead */ }
}

// Stop one supervised child: SIGTERM → 5s grace → SIGKILL (tray kill parity,
// with the grace the tray's hard kill lacks). Resolves when the child is gone.
function supStop(st) {
  st.stopping = true;
  if (st.timer) { clearTimeout(st.timer); st.timer = null; }
  const child = st.child;
  if (!child) return Promise.resolve();
  return new Promise((resolve) => {
    const killTimer = setTimeout(() => supSignal(child, 'SIGKILL'), SUP_STOP_GRACE_MS);
    const doneTimer = setTimeout(() => resolve(), SUP_STOP_GRACE_MS + 2_000); // never hang shutdown
    child.once('exit', () => {
      clearTimeout(killTimer); clearTimeout(doneTimer);
      // The leader is dead; sweep any group stragglers (sh -c grandchildren).
      try { process.kill(-child.pid, 'SIGTERM'); } catch {}
      resolve();
    });
    supSignal(child, 'SIGTERM');
  });
}

// Manual restart (the /api/services/:name/restart route for supervised
// services). Tray parity: a manual restart resets the backoff to minimum and
// short-circuits any pending backoff sleep.
async function supRestart(st) {
  st.backoffMs = SUP_BACKOFF_MIN_MS;
  if (st.timer) { clearTimeout(st.timer); st.timer = null; }
  const child = st.child;
  if (child) {
    // The exit handler respawns with the (reset) minimum backoff.
    supSignal(child, 'SIGTERM');
    const kt = setTimeout(() => { if (st.child === child) supSignal(child, 'SIGKILL'); }, SUP_STOP_GRACE_MS);
    if (kt.unref) kt.unref();
    return { ok: true, action: 'child SIGTERMed — supervisor respawns in ~1s' };
  }
  if (st.adopted && st.svc.api?.port) {
    // Review finding #1: if the ORIGINAL supervisor (the tray's launchd job)
    // is still loaded, killing its daemon starts a respawn race — the tray
    // respawns after ~1s while our 2s tick can see the port free and spawn a
    // twin → two daemons on one Baileys identity (stream conflict 440, worst
    // case a forced re-pair). Refuse until the old job is booted out.
    const ld = await serviceLaunchdInfo(st.svc).catch(() => null);
    if (ld && ld.loaded) {
      return {
        ok: false,
        error: `refusing restart: launchd job '${ld.label}' (the previous supervisor) is still loaded and would respawn a competing instance — bootout that job first, then retry`,
      };
    }
    // Adopted foreign instance: SIGTERM whoever owns the LISTEN socket, then
    // the supervisor takes over on the next (near-immediate) tick.
    try {
      const { stdout } = await execFileP('/usr/sbin/lsof', ['-ti', `tcp:${st.svc.api.port}`, '-sTCP:LISTEN']);
      const pids = stdout.split('\n').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 1);
      for (const p of pids) { try { process.kill(p, 'SIGTERM'); } catch {} }
      supSchedule(st, 2_000);
      return { ok: true, action: `SIGTERMed adopted pid(s) ${pids.join(', ') || '(none found)'} — supervisor takes over` };
    } catch (e) {
      return { ok: false, error: `could not resolve adopted instance's pid: ${e.message}` };
    }
  }
  supSchedule(st, 0);
  return { ok: true, action: 'spawn requested' };
}

function supSnapshot(name) {
  const st = supervisors.get(name);
  if (!st) return { active: false, running: false, pid: null, adopted: false, restarts: 0, note: 'supervisor not started (server boot predates this entry — restart the server)' };
  return {
    active: true,
    running: !!st.child,
    pid: st.pid,
    adopted: st.adopted,
    restarts: st.restarts,
    startedAt: st.child ? st.startedAt : null,
    backoffMs: st.backoffMs,
    lastExit: st.lastExit,
    stopping: st.stopping,
  };
}

// Boot: start a supervisor loop for every mode:"supervised" manifest entry.
// Called only after the HTTP server is listening, so /api/agent-env (and every
// other endpoint a child needs) is answerable before the child's first task.
async function startSupervisedServices() {
  const manifest = await loadServicesManifest();
  for (const svc of manifest.services) {
    if (svc.mode !== 'supervised') continue;
    if (!Array.isArray(svc.command) || !svc.command.length) {
      console.log(`[supervise] '${svc.name}': mode is supervised but no command declared — skipping`);
      continue;
    }
    if (supervisors.has(svc.name)) continue;
    const st = {
      svc, child: null, pid: null, startedAt: null, restarts: 0,
      backoffMs: SUP_BACKOFF_MIN_MS, stopping: false, adopted: false,
      timer: null, lastExit: null, ticking: false,
    };
    supervisors.set(svc.name, st);
    console.log(`[supervise] '${svc.name}': supervision active (${svc.command[0]})`);
    supTick(st).catch(() => {});
  }
}

// Clean shutdown: stop every supervised child (SIGTERM→5s→SIGKILL), then exit.
let supShuttingDown = false;
async function supShutdown(sig) {
  if (supShuttingDown) return;
  supShuttingDown = true;
  // Close the listener FIRST (review finding #7): a dying server that keeps
  // answering HTTP for the up-to-7s child-stop grace can 200 the app's
  // ensureRunning ping (or install.sh's verify), which then skips its own
  // spawn and is left with no backend once we exit.
  try { server.close(); } catch {}
  const states = [...supervisors.values()];
  if (states.length) {
    console.log(`[shutdown] ${sig} — stopping ${states.length} supervised child(ren)`);
    await Promise.all(states.map((st) => supStop(st)));
  }
  process.exit(0);
}
process.on('SIGTERM', () => { supShutdown('SIGTERM').catch(() => process.exit(0)); });
process.on('SIGINT', () => { supShutdown('SIGINT').catch(() => process.exit(0)); });

// Crash backstop (review finding #2): post-cutover this server IS the bridge
// supervisor, and nothing respawns it (AI Ops.app spawns it once at login).
// Node ≥15 kills the process on any unhandled rejection — one stray rejection
// anywhere in ~5,600 async lines would silently take the WhatsApp bridge down
// until the app is relaunched. Log and continue instead; the supervised
// children and their WA_PARENT_PID contract stay intact.
process.on('unhandledRejection', (reason) => {
  console.log(`[backstop] unhandledRejection: ${reason && reason.stack || reason}`);
});
process.on('uncaughtException', (err) => {
  console.log(`[backstop] uncaughtException: ${err && err.stack || err}`);
});

// ---------- notify channel (Phase 5 — WhatsApp self-chat alerts) ----------
//
// Posts AI Ops events (usage >=90%, automation failure, account went dead) to
// Mark's OWN self-chat through the registered notify service's send API (the
// bridge). Rails:
//   • OFF by default — fires only when the manifest entry carries
//     notify: { channel: "whatsapp-self-chat", enabled: true }.
//   • Target is ALWAYS the bridge account's own jid (`me` from its /health),
//     resolved fresh per send — there is no target parameter anywhere, so the
//     channel can never drift to another chat.
//   • Rate-limited: max 1 send per event-type per hour, and a given offender
//     is reported once until it recovers (a re-failure re-notifies).
//   • Honest no-op when the bridge is down/disconnected: the attempt result is
//     recorded (GET /api/notify/status), nothing is queued or retried blindly.

const NOTIFY_CHANNEL = 'whatsapp-self-chat';
const NOTIFY_TICK_MS = 5 * 60_000;
const NOTIFY_RATE_MS = 60 * 60_000;          // 1 per event-type per hour
const NOTIFY_EVENT_TYPES = ['usage_limit', 'automation_failure', 'account_dead', 'account_adopted'];
const NOTIFY_TITLES = {
  usage_limit: 'usage limit',
  automation_failure: 'automation failure',
  account_dead: 'account needs re-login',
  account_adopted: 'account switch detected',
};
const notifyLastSent = new Map();            // type -> ts of last successful send
const notifyReported = new Map();            // type -> Set(offender keys already sent)
let notifyLastResult = null;                 // { at, kind, ok, error? }

function findNotifyService(manifest) {
  return manifest.services.find((s) => s.notify && s.notify.channel === NOTIFY_CHANNEL) || null;
}

// POST JSON to a service's loopback API (write-side mirror of probeServiceHttp).
function postServiceHttp(svc, apiPath, token, body, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    const payload = JSON.stringify(body || {});
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) };
    if (token && svc.api?.tokenHeader) headers[svc.api.tokenHeader] = token;
    const req2 = http.request({
      host: svc.api?.host || '127.0.0.1', port: svc.api?.port, path: apiPath,
      method: 'POST', headers, timeout: timeoutMs,
    }, (resp) => {
      let buf = '';
      resp.setEncoding('utf8');
      resp.on('data', (c) => { buf += c; if (buf.length > 1_000_000) resp.destroy(); });
      resp.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(buf); } catch { parsed = null; }
        resolve({ ok: resp.statusCode >= 200 && resp.statusCode < 300, statusCode: resp.statusCode, body: parsed });
      });
      resp.on('error', () => resolve({ ok: false, error: 'read error' }));
    });
    req2.on('timeout', () => req2.destroy(new Error('timeout')));
    req2.on('error', (e) => resolve({ ok: false, error: e.code || e.message }));
    req2.end(payload);
  });
}

// One self-chat send through the notify service. The jid comes from the
// service's own /health (`me`) — the only permitted target.
async function sendSelfChatNotification(svc, text) {
  if (!svc?.api?.port) return { ok: false, error: 'notify service declares no api' };
  const token = await resolveServiceToken(svc);
  const health = await probeServiceHttp(svc, svc.api.health || '/health', token, 2500);
  if (!health.ok) {
    return { ok: false, error: health.statusCode ? `bridge health HTTP ${health.statusCode}` : (health.error || 'bridge unreachable') };
  }
  const me = health.body?.me;
  if (!health.body?.connected || !me) return { ok: false, error: 'bridge not connected to WhatsApp' };
  const sent = await postServiceHttp(svc, '/send', token, { jid: me, text });
  if (!sent.ok) return { ok: false, error: sent.body?.error || sent.error || `send HTTP ${sent.statusCode}` };
  return { ok: true, id: sent.body?.id || null };
}

// Current offenders per event type. Each offender: { key, line }.
async function collectNotifyOffenders() {
  const out = { usage_limit: [], automation_failure: [], account_dead: [], account_adopted: [] };
  // Adoption notices are one-shot events (keys carry a timestamp so the
  // reported-set never suppresses a new adoption); prune >24h-old entries.
  const dayAgo = Date.now() - 86_400_000;
  for (let i = adoptionNotices.length - 1; i >= 0; i--) {
    if (Number(adoptionNotices[i].key.split(':').pop()) < dayAgo) adoptionNotices.splice(i, 1);
  }
  out.account_adopted.push(...adoptionNotices);
  let accounts = [];
  try {
    const claude = (await buildAccountsList()).map((a) => ({ provider: 'claude', ...a }));
    let codex = [];
    try { codex = await buildCodexAccountsList(); } catch { codex = []; }
    accounts = [...claude, ...codex];
  } catch { /* account scan failed — report nothing rather than guess */ }
  for (const a of accounts) {
    const who = a.email || a.label || a.service || a.id;
    if (a.status !== 'ok') {
      out.account_dead.push({ key: `${a.provider}:${a.service || a.id}`, line: `${who} (${a.provider}) — ${a.status}` });
      continue;
    }
    for (const lim of (a.usage?.limits || [])) {
      if (typeof lim.percent === 'number' && lim.percent >= 90) {
        const resets = lim.resets_at ? ` (resets ${new Date(lim.resets_at).toLocaleString()})` : '';
        out.usage_limit.push({
          key: `${a.provider}:${a.service || a.id}:${lim.kind}:${lim.label || ''}`,
          line: `${who} — ${lim.label || lim.kind} at ${lim.percent}%${resets}`,
        });
      }
    }
  }
  try {
    for (const auto of await buildAutomationsList()) {
      if (auto.status === 'error') {
        out.automation_failure.push({
          key: auto.id,
          line: `${auto.label || auto.id}${auto.lastExit != null ? ` (exit ${auto.lastExit})` : ''}`,
        });
      }
    }
  } catch { /* automations scan failed — skip this type this tick */ }
  return out;
}

let notifyTickRunning = false;
async function notifyTick() {
  if (notifyTickRunning) return;
  notifyTickRunning = true;
  try {
    const manifest = await loadServicesManifest();
    const svc = findNotifyService(manifest);
    // Disabled or unconfigured: full no-op — no account/automation scans, no sends.
    if (!svc || svc.notify.enabled !== true) return;
    const offenders = await collectNotifyOffenders();
    for (const type of NOTIFY_EVENT_TYPES) {
      const current = offenders[type];
      const reported = notifyReported.get(type) || new Set();
      // Recovered offenders drop out so a later re-failure notifies again.
      const currentKeys = new Set(current.map((o) => o.key));
      for (const k of [...reported]) if (!currentKeys.has(k)) reported.delete(k);
      notifyReported.set(type, reported);
      const fresh = current.filter((o) => !reported.has(o.key));
      if (!fresh.length) continue;
      const last = notifyLastSent.get(type) || 0;
      if (Date.now() - last < NOTIFY_RATE_MS) continue;   // 1/type/hour
      const text = `AI Ops — ${NOTIFY_TITLES[type]}\n` + current.map((o) => `• ${o.line}`).join('\n');
      const res = await sendSelfChatNotification(svc, text);
      notifyLastResult = { at: Date.now(), kind: type, ok: res.ok, ...(res.ok ? {} : { error: res.error }) };
      if (res.ok) {
        notifyLastSent.set(type, Date.now());
        for (const o of current) reported.add(o.key);
        console.log(`[notify] sent '${type}' to self-chat (${current.length} item(s))`);
      } else {
        console.log(`[notify] '${type}' NOT sent — ${res.error}`);
      }
    }
  } catch (e) {
    notifyLastResult = { at: Date.now(), kind: 'tick', ok: false, error: String(e?.message || e) };
  } finally {
    notifyTickRunning = false;
  }
}

// ---------- WhatsApp bridge API proxy (/api/wa/* — dashboard R1-R8) ----------
//
// Thin loopback proxy in front of the bridge daemon's OWN HTTP API
// (127.0.0.1:<WA_API_PORT> from the bridge's runtime .env). The x-wa-token
// auth header is injected SERVER-SIDE from that same .env — the token never
// reaches the browser, never appears in any response body, and is never
// logged. The bridge daemon's code is untouched; everything here drives its
// existing API.
//
// Contract (JSON passthrough unless noted; query strings forwarded verbatim):
//   GET  /api/wa/status|health|chats|jobs|history|logs|config|claudemd
//                            → proxied 1:1 to the bridge's same-named GET
//   GET  /api/wa/qr          → serves the bridge's qr.png read-only (PNG;
//                              404 when no pairing QR is on file)
//   POST /api/wa/config      → proxied to the bridge's POST /config
//   POST /api/wa/claudemd    → proxied to the bridge's POST /claudemd
//   POST /api/wa/send        → SELF-CHAT ONLY (hard rail): body {text}. The
//                              jid is ALWAYS the bridge account's own jid
//                              (health.me, resolved fresh per send); a body
//                              jid that differs is rejected, never sent.
//   POST /api/wa/restart     → bounce the supervised bridge daemon
//   POST /api/wa/unpair      → LOUD, explicit-confirm-gated de-link. Requires
//                              {"confirm":"CONFIRM"}. Stops the supervised
//                              daemon, MOVES (never deletes) bridge/auth →
//                              bridge/auth.retired-<ts> — the ONE sanctioned
//                              auth touch — then restarts the daemon, which
//                              writes a fresh pairing QR (poll /api/wa/qr).
//                              The response carries the exact one-command
//                              rollback (mv the retired dir back).
// Every POST carries the same CSRF posture as /respond (application/json
// content-type forcing a preflight + local-Origin only).

const BRIDGE_DIR = path.dirname(BRIDGE_ENV_PATH);
const BRIDGE_QR_PATH = path.join(BRIDGE_DIR, 'qr.png');
const BRIDGE_AUTH_DIR = path.join(BRIDGE_DIR, 'auth');
const WA_PROXY_GETS = new Set(['status', 'health', 'chats', 'jobs', 'history', 'logs', 'config', 'claudemd']);
const WA_PROXY_POSTS = new Set(['config', 'claudemd', 'chat-settings']);

// Read one value out of the bridge's dotenv-style runtime .env. Secrets read
// here live only in this function's caller for the duration of one request.
async function readBridgeEnvValue(key) {
  try {
    const text = await fsp.readFile(BRIDGE_ENV_PATH, 'utf8');
    for (const line of text.split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m || m[1] !== key) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      return v || null;
    }
  } catch { /* unreadable .env — caller reports honestly */ }
  return null;
}

async function bridgeApiTarget() {
  const port = Number(await readBridgeEnvValue('WA_API_PORT')) || 8477;
  const token = await readBridgeEnvValue('WA_API_TOKEN'); // NEVER logged or echoed
  return { port, token };
}

// One raw loopback round-trip to the bridge API. Returns the bridge's response
// verbatim ({ statusCode, contentType, text }) or { error } when unreachable.
function waProxyRaw({ port, token, method, apiPath, payload = null, timeoutMs = 15_000 }) {
  return new Promise((resolve) => {
    const bodyText = payload == null ? null : JSON.stringify(payload);
    const headers = { 'x-wa-token': token };
    if (bodyText != null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(bodyText);
    }
    const req2 = http.request(
      { host: '127.0.0.1', port, path: apiPath, method, headers, timeout: timeoutMs },
      (resp) => {
        let buf = '';
        resp.setEncoding('utf8');
        resp.on('data', (c) => { buf += c; if (buf.length > 5_000_000) resp.destroy(); });
        resp.on('end', () => resolve({
          statusCode: resp.statusCode || 502,
          contentType: resp.headers['content-type'] || null,
          text: buf,
        }));
        resp.on('error', () => resolve({ error: 'read error' }));
      }
    );
    req2.on('timeout', () => req2.destroy(new Error('timeout')));
    req2.on('error', (e) => resolve({ error: e.code || e.message }));
    if (bodyText != null) req2.write(bodyText);
    req2.end();
  });
}

function findWaSupervisor() {
  for (const [name, st] of supervisors) if (/whatsapp/i.test(name)) return st;
  return null;
}

// ---------- http server ----------

const DASHBOARD_HTML = path.join(__dirname, 'dashboard.html');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  // DNS-rebinding guard (server-wide). A hostile page whose hostname is
  // rebound to 127.0.0.1 becomes same-origin with this server and could READ
  // every GET (session transcripts, WhatsApp history/chats/logs) — the Origin
  // checks on POSTs never fire for same-origin reads. Rebound requests still
  // carry the attacker's hostname in the Host header, so reject any Host that
  // isn't a local name. Host-less requests (raw net clients) stay allowed.
  const reqHost = (req.headers.host || '').toLowerCase();
  if (reqHost && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(reqHost)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'forbidden host (this server only answers to localhost)' }));
    return;
  }

  try {
    if (url.pathname === '/' && req.method === 'GET') {
      const html = await fsp.readFile(DASHBOARD_HTML, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (url.pathname === '/api/sessions' && req.method === 'GET') {
      const data = await buildIndex();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
      return;
    }

    // ---------- real-time event layer ----------

    // Snapshot of the live session store. Fused with the Claude session registry
    // on the way out so a caller that polls this instead of holding the SSE
    // stream open (where the 5s poller runs) still sees running sessions.
    if (url.pathname === '/api/live' && req.method === 'GET') {
      try { await fuseRegistry(); } catch { /* registry optional — serve the hook store */ }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sessions: liveSnapshot(), ts: Date.now() }));
      return;
    }

    // Forward a decision to a held (blocking) hook connection. Body:
    //   { decision: 'allow'|'deny'|'ask', reason? }  → mapped to hook-output JSON
    //   { raw: {...} }                                → exact passthrough
    if (url.pathname.startsWith('/api/live/') && url.pathname.endsWith('/respond') && req.method === 'POST') {
      // This approves/denies a live permission prompt — treat it as sensitive.
      // Require application/json (forces a CORS preflight, so a drive-by web page
      // firing a simple text/plain cross-origin POST at localhost:8934 to blind-
      // approve a guessable `pid-N` session is blocked by the browser), and reject
      // any non-local Origin outright.
      const ctype = (req.headers['content-type'] || '').toLowerCase();
      if (!ctype.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Content-Type must be application/json' }));
        return;
      }
      const origin = req.headers.origin;
      if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      const sid = decodeURIComponent(url.pathname.slice('/api/live/'.length, -('/respond'.length)));
      const body = await readJsonBody(req);
      try {
        const result = respondToSession(sid, body || {});
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(e.code === 'NOT_FOUND' ? 404 : e.code === 'READONLY' ? 409 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // Send a peer message into a live Claude session. Body: { text }.
    // Same CSRF posture as /respond — this injects a turn into somebody's
    // session, so application/json is required (forcing a CORS preflight) and a
    // non-local Origin is rejected outright.
    if (url.pathname.startsWith('/api/live/') && url.pathname.endsWith('/message') && req.method === 'POST') {
      const ctype = (req.headers['content-type'] || '').toLowerCase();
      if (!ctype.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Content-Type must be application/json' }));
        return;
      }
      const origin = req.headers.origin;
      if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      const sid = decodeURIComponent(url.pathname.slice('/api/live/'.length, -('/message'.length)));
      const body = await readJsonBody(req);
      try {
        const result = await sendMessageToSession(sid, body && body.text);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        const status = e.code === 'NOT_FOUND' ? 404
          : e.code === 'TOO_LARGE' ? 413
            : (e.code === 'READONLY' || e.code === 'MANAGED' || e.code === 'NO_SOCKET' || e.code === 'PROTOCOL') ? 409
              : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message, code: e.code || null }));
      }
      return;
    }

    // SSE stream: hello (full snapshot) on connect, then session_update /
    // accounts_changed deltas, with 25s heartbeat comments.
    if (url.pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 3000\n\n');
      sseClients.add(res);
      sseSend(res, 'hello', { sessions: liveSnapshot(), ts: Date.now() });
      const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch {} }, 25_000);
      const cleanup = () => { clearInterval(hb); sseClients.delete(res); };
      req.on('close', cleanup);
      res.on('error', cleanup);
      return;
    }

    if (url.pathname.startsWith('/api/session/') && req.method === 'GET') {
      const id = decodeURIComponent(url.pathname.slice('/api/session/'.length));
      const index = await buildIndex();
      const session = index.find((s) => s.id === id);
      if (!session) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      const turns = await getTranscript(session.file);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ session, turns }));
      return;
    }

    if (url.pathname.startsWith('/api/resume/') && req.method === 'POST') {
      const id = decodeURIComponent(url.pathname.slice('/api/resume/'.length));
      const index = await buildIndex();
      const session = index.find((s) => s.id === id);
      if (!session) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      // Resume pinned to the account the session ran under (configDir), so a
      // per-account session always comes back on its own account.
      await resumeSession(session.cwd, session.id, session.configDir || null);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // Running claude CLI sessions — used by the menubar to decide whether to
    // offer the "migrate running" choices on a switch.
    if (url.pathname === '/api/claude/running' && req.method === 'GET') {
      const running = await listRunningClaude();
      // Managed (AIOPS_MANAGED) spawns are never migratable — owned by their
      // service, excluded from every sweep (see startMigration).
      const migratable = running.filter((r) => !r.managed && !r.pinned && r.mappable);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        count: migratable.length,
        pinned: running.filter((r) => !r.managed && r.pinned).length,
        managed: running.filter((r) => r.managed).length,
        unmappable: running.filter((r) => !r.managed && !r.pinned && !r.mappable).length,
        sessions: running.map((r) => ({
          sessionId: r.sessionId, sessionGuess: !!r.sessionGuess, cwd: r.cwd, pinned: r.pinned, mappable: r.mappable, managed: r.managed || null,
          // Registry overlay (null for pre-2.1.224 sessions with no session file).
          pid: r.pid, name: r.name || null, kind: r.kind || null, status: r.registryStatus || null,
        })),
      }));
      return;
    }

    // Live migration status (feature 1) for the menubar footer/subtitle.
    if (url.pathname === '/api/migration' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(migrationSnapshot()));
      return;
    }

    // Clobber-guard endpoint — retired in the file-only model (one credential
    // file per account, nothing to clobber). Kept as a stable no-op so the
    // dashboard's guard panel doesn't break: reports disabled with no events.
    if (url.pathname === '/api/guard' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ armed: false, suspended: false, disabled: true, events: [] }));
      return;
    }

    // Open a new isolated per-account terminal (feature 3).
    if (url.pathname === '/api/accounts/open-terminal' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body || !body.service) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'service is required' }));
        return;
      }
      try {
        const result = await openAccountTerminal(body.service);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        console.log(`[open-terminal] failed: ${e.code || ''} ${e.message}`);
        res.writeHead(e.code === 'INVALID' ? 400 : 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // Phase 0a: per-spawn env resolution for services (bridge, cron, terminals).
    // Loopback-only by construction (server binds 127.0.0.1). Read-only + JIT
    // token refresh; response carries paths and status, never token material.
    if (url.pathname === '/api/agent-env' && req.method === 'GET') {
      const provider = url.searchParams.get('provider') || 'claude';
      const slug = url.searchParams.get('slug') || null;
      const scope = url.searchParams.get('scope') || null;
      try {
        const out = await resolveAgentEnv(provider, { slug, scope });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out));
      } catch (e) {
        const code = e.code === 'INVALID' ? 400 : e.code === 'NOT_FOUND' ? 404 : 500;
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // ---------- service registry (bridge-merge Phases 1+2) ----------

    // ---------- notify channel (Phase 5) ----------

    // Honest status of the WhatsApp self-chat alert channel (config + results).
    if (url.pathname === '/api/notify/status' && req.method === 'GET') {
      const manifest = await loadServicesManifest();
      const svc = findNotifyService(manifest);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        configured: !!svc,
        service: svc ? svc.name : null,
        channel: NOTIFY_CHANNEL,
        enabled: !!(svc && svc.notify.enabled === true),
        lastSent: Object.fromEntries(notifyLastSent),
        reported: Object.fromEntries([...notifyReported].map(([t, s]) => [t, [...s]])),
        lastResult: notifyLastResult,
        ts: Date.now(),
      }));
      return;
    }

    // One explicit, clearly-marked test line to Mark's OWN self-chat. Works
    // regardless of the enabled flag (it IS the manual channel probe) but still
    // refuses honestly when the bridge is down. Mutating + unauthenticated-
    // loopback → same CSRF posture as /respond.
    if (url.pathname === '/api/notify/test' && req.method === 'POST') {
      const ctype = (req.headers['content-type'] || '').toLowerCase();
      if (!ctype.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Content-Type must be application/json' }));
        return;
      }
      const origin = req.headers.origin;
      if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      const manifest = await loadServicesManifest();
      const svc = findNotifyService(manifest);
      if (!svc) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `no service with notify.channel '${NOTIFY_CHANNEL}' is registered` }));
        return;
      }
      const out = await sendSelfChatNotification(svc, `aiops notify test — ${new Date().toISOString()}`);
      notifyLastResult = { at: Date.now(), kind: 'test', ok: out.ok, ...(out.ok ? {} : { error: out.error }) };
      res.writeHead(out.ok ? 200 : 502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
      return;
    }

    // ---------- Bridge settings (Mark, 2026-07-20: full tray-settings port) ----
    // The daemon reads its config from the runtime .env at boot. GET returns the
    // editable subset (secret keys listed by NAME only, values never leave the
    // file); POST rewrites the file atomically — comments, order, and unknown
    // keys preserved — then bounces the supervised daemon so it applies.
    if (url.pathname === '/api/bridge/config' && req.method === 'GET') {
      try {
        const raw = await fsp.readFile(BRIDGE_ENV_PATH, 'utf8');
        const values = {};
        const present = new Set();
        for (const line of raw.split('\n')) {
          const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
          if (!m) continue;
          present.add(m[1]);
          if (BRIDGE_ENV_EDITABLE.includes(m[1])) values[m[1]] = m[2];
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          values,
          editable: BRIDGE_ENV_EDITABLE,
          secret: BRIDGE_ENV_SECRET.filter((k) => present.has(k)),
          envPath: BRIDGE_ENV_PATH,
        }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `bridge .env unreadable: ${e.message}` }));
      }
      return;
    }
    if (url.pathname === '/api/bridge/config' && req.method === 'POST') {
      // Same CSRF posture as /respond: JSON content-type + local origin.
      const ctype = (req.headers['content-type'] || '').toLowerCase();
      if (!ctype.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Content-Type must be application/json' }));
        return;
      }
      const origin = req.headers.origin;
      if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      const body = await readJsonBody(req);
      const updates = body?.updates;
      if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'body must be {updates:{KEY:value}}' }));
        return;
      }
      for (const [k, v] of Object.entries(updates)) {
        if (!BRIDGE_ENV_EDITABLE.includes(k)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `key '${k}' is not editable` }));
          return;
        }
        // Single-line values only — a newline here is an env-injection.
        if (typeof v !== 'string' || /[\r\n]/.test(v)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `value for '${k}' must be a single-line string` }));
          return;
        }
      }
      try {
        const raw = await fsp.readFile(BRIDGE_ENV_PATH, 'utf8');
        const lines = raw.split('\n');
        const pending = { ...updates };
        const out = lines.map((line) => {
          const m = line.match(/^([A-Z0-9_]+)=/);
          if (m && Object.prototype.hasOwnProperty.call(pending, m[1])) {
            const v = pending[m[1]];
            delete pending[m[1]];
            return `${m[1]}=${v}`;
          }
          return line;
        });
        for (const [k, v] of Object.entries(pending)) out.push(`${k}=${v}`);
        // Atomic + mode-600, same discipline as every secret file here.
        const tmp = `${BRIDGE_ENV_PATH}.tmp-${process.pid}`;
        await fsp.writeFile(tmp, out.join('\n'), { mode: 0o600 });
        await fsp.rename(tmp, BRIDGE_ENV_PATH);
        // Apply: bounce the supervised daemon (reads .env at boot).
        let restart = { ok: false, error: 'no supervised bridge found' };
        for (const [name, st] of supervisors) {
          if (/whatsapp/i.test(name)) { restart = await supRestart(st); break; }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, applied: Object.keys(updates), restart }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `write failed: ${e.message}` }));
      }
      return;
    }

    // ---------- /api/wa/*: bridge API proxy (dashboard R1-R8 backend) ----------
    // Contract + rails documented at the helper block (search "WhatsApp bridge
    // API proxy"). Token injection is server-side only.

    // Read-only pairing QR (bridge/qr.png). Exists only while the bridge is
    // waiting for a link (e.g. right after /api/wa/unpair).
    if (url.pathname === '/api/wa/qr' && req.method === 'GET') {
      // Guard: while the bridge is genuinely linked, NEVER serve a QR — the
      // file on disk is a stale leftover from the original pairing and showing
      // it reads as "your pairing is gone" when it isn't. If health is
      // unreachable (daemon restarting mid-re-pair) fall through and serve,
      // because that is exactly when a fresh QR is being written.
      try {
        const { port: qport, token: qtoken } = await bridgeApiTarget();
        if (qtoken) {
          const qh = await waProxyRaw({ port: qport, token: qtoken, method: 'GET', apiPath: '/health', timeoutMs: 2500 });
          if (!qh.error && qh.statusCode === 200) {
            const hs = JSON.parse(qh.text || '{}');
            if (hs.connected === true && hs.loggedOut !== true) {
              res.writeHead(409, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'already linked — no pairing QR needed (a QR only exists while the bridge is waiting for a link)' }));
              return;
            }
          }
        }
      } catch { /* health probe is best-effort; never block a real pairing */ }
      let qst = null, qbuf = null;
      try { qst = await fsp.stat(BRIDGE_QR_PATH); qbuf = await fsp.readFile(BRIDGE_QR_PATH); } catch { /* 404 below */ }
      if (!qbuf) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'no QR image on file (a QR only exists while the bridge is waiting for a link)' }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'image/png', 'Content-Length': qbuf.length,
        'Cache-Control': 'no-store',
        'Last-Modified': qst.mtime.toUTCString(),
        'X-QR-Mtime': String(Math.floor(qst.mtimeMs)),
      });
      res.end(qbuf);
      return;
    }

    if (url.pathname.startsWith('/api/wa/')) {
      const sub = url.pathname.slice('/api/wa/'.length);

      // GET passthrough — bridge response (status, headers' content-type, body)
      // is forwarded verbatim; the query string travels untouched.
      if (req.method === 'GET' && WA_PROXY_GETS.has(sub)) {
        const { port, token } = await bridgeApiTarget();
        if (!token) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'bridge API token unavailable (bridge .env unreadable)' }));
          return;
        }
        const out = await waProxyRaw({ port, token, method: 'GET', apiPath: `/${sub}${url.search || ''}` });
        if (out.error) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `bridge unreachable: ${out.error}` }));
          return;
        }
        res.writeHead(out.statusCode, { 'Content-Type': out.contentType || 'application/json' });
        res.end(out.text);
        return;
      }

      if (req.method === 'POST') {
        // Same CSRF posture as /respond on EVERY /api/wa POST: application/json
        // (forces a cross-origin preflight) + local-Origin only.
        const ctype = (req.headers['content-type'] || '').toLowerCase();
        if (!ctype.includes('application/json')) {
          res.writeHead(415, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Content-Type must be application/json' }));
          return;
        }
        const origin = req.headers.origin;
        if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'forbidden origin' }));
          return;
        }
        const body = await readJsonBody(req);

        // Bounce the supervised daemon (config changes, stuck states).
        if (sub === 'restart') {
          const st = findWaSupervisor();
          if (!st) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'no supervised whatsapp bridge in the services manifest' }));
            return;
          }
          const out = await supRestart(st);
          serviceSnapshotCache.delete(st.svc.name);
          if (!out.ok) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: out.error || 'restart failed' }));
            return;
          }
          console.log(`[wa] restart: ${out.action}`);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, action: out.action }));
          return;
        }

        // LOUD: de-link WhatsApp. The ONE sanctioned touch of bridge/auth —
        // a MOVE (never a delete), gated on an explicit typed confirmation.
        if (sub === 'unpair') {
          if (!body || body.confirm !== 'CONFIRM') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              error: 'unpair de-links WhatsApp: the daemon is stopped, its auth state is retired (moved, not deleted), and a fresh QR pair is required. Pass {"confirm":"CONFIRM"} to proceed.',
            }));
            return;
          }
          const st = findWaSupervisor();
          if (!st) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'no supervised whatsapp bridge — refusing to touch auth while daemon ownership is unclear' }));
            return;
          }
          // A foreign (adopted, non-child) instance can't be stopped by us —
          // moving auth under a live daemon we don't own would corrupt its
          // Baileys auth state. Without our own child we must PROVE the daemon
          // is dead before touching auth: no declared api.port means we cannot
          // probe liveness at all → refuse; a LISTENing port → refuse.
          if (!st.child) {
            const apiPort = st.svc.api?.port;
            if (!apiPort) {
              res.writeHead(409, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'bridge is not supervised as our child and its manifest declares no api.port to probe — cannot prove the daemon is down; refusing to touch auth' }));
              return;
            }
            if (await supPortListening(apiPort)) {
              res.writeHead(409, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'bridge is running outside this supervisor (adopted instance) — bootout its old supervisor first, then retry' }));
              return;
            }
          }
          const ts = new Date().toISOString().replace(/[:.]/g, '-');
          const retired = `${BRIDGE_AUTH_DIR}.retired-${ts}`;
          await supStop(st); // SIGTERM → 5s grace → SIGKILL; resolves when gone
          let moved = false, moveError = null;
          try { await fsp.rename(BRIDGE_AUTH_DIR, retired); moved = true; }
          catch (e) { moveError = e.code === 'ENOENT' ? 'no auth dir on disk (already unpaired?)' : e.message; }
          // Bring the daemon back regardless — unpaired, it writes a fresh
          // qr.png and waits for a link.
          st.stopping = false;
          st.backoffMs = SUP_BACKOFF_MIN_MS;
          supSchedule(st, 500);
          serviceSnapshotCache.delete(st.svc.name);
          if (moved) {
            console.log(`[wa] unpair: auth retired to ${retired}; daemon restarting (fresh QR incoming)`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              ok: true,
              authRetiredTo: retired,
              rollback: `stop the daemon, then: mv '${retired}' '${BRIDGE_AUTH_DIR}' && restart`,
              note: 'daemon restarting — poll GET /api/wa/qr for the fresh pairing QR',
            }));
          } else if (moveError && moveError.startsWith('no auth dir')) {
            console.log('[wa] unpair: no auth dir on disk — daemon restarted, already unpaired');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, authRetiredTo: null, warning: moveError, note: 'daemon restarting — poll GET /api/wa/qr' }));
          } else {
            console.log(`[wa] unpair: auth move FAILED (${moveError}) — daemon restarted with existing auth`);
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `auth retire failed: ${moveError} — daemon restarted with its existing auth (still paired)` }));
          }
          return;
        }

        // SELF-CHAT ONLY send (hard rail). The target jid is always the bridge
        // account's own jid, resolved fresh from /health per send — there is no
        // way to message any other chat through this route.
        if (sub === 'send') {
          const text = body && typeof body.text === 'string' ? body.text.trim() : '';
          if (!text) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'text is required' }));
            return;
          }
          const { port, token } = await bridgeApiTarget();
          if (!token) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'bridge API token unavailable (bridge .env unreadable)' }));
            return;
          }
          const health = await waProxyRaw({ port, token, method: 'GET', apiPath: '/health', timeoutMs: 4000 });
          let me = null, connected = false;
          if (!health.error) {
            try { const h = JSON.parse(health.text || 'null'); me = h?.me || null; connected = !!h?.connected; } catch { /* not JSON */ }
          }
          if (!connected || !me) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'bridge not connected to WhatsApp' }));
            return;
          }
          if (body.jid && body.jid !== me) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'self-chat only: this route always targets the bridge account’s own jid — other chats are never messaged from the dashboard' }));
            return;
          }
          const out = await waProxyRaw({ port, token, method: 'POST', apiPath: '/send', payload: { jid: me, text } });
          if (out.error) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `bridge unreachable: ${out.error}` }));
            return;
          }
          res.writeHead(out.statusCode, { 'Content-Type': out.contentType || 'application/json' });
          res.end(out.text);
          return;
        }

        // Plain POST passthrough (config, claudemd).
        if (WA_PROXY_POSTS.has(sub)) {
          if (!body || typeof body !== 'object') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'JSON body required' }));
            return;
          }
          const { port, token } = await bridgeApiTarget();
          if (!token) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'bridge API token unavailable (bridge .env unreadable)' }));
            return;
          }
          const out = await waProxyRaw({ port, token, method: 'POST', apiPath: `/${sub}${url.search || ''}`, payload: body });
          if (out.error) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `bridge unreachable: ${out.error}` }));
            return;
          }
          res.writeHead(out.statusCode, { 'Content-Type': out.contentType || 'application/json' });
          res.end(out.text);
          return;
        }
      }

      res.writeHead(req.method === 'GET' || req.method === 'POST' ? 404 : 405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unknown /api/wa operation' }));
      return;
    }

    // Health/status snapshot of every registered service. Read-only: loopback
    // probes with the service's own token (resolved per-request, never echoed).
    // ---------- managed jobs (Mark, 2026-07-23: no more popup roulette) ------
    // launchd/cron keep the SCHEDULE but fire a bare curl here; the command
    // spawns as a CHILD of this server, so macOS attributes every file touch
    // to "AI Ops" (granted once) — not raw node or version-named claude
    // binaries, the source of the recurring permission dialogs. Definitions
    // are DATA in services.json: { jobs: [{ name, command:[argv…], cwd? }] }.
    if (url.pathname.startsWith('/api/jobs/run/') && req.method === 'POST') {
      const name = decodeURIComponent(url.pathname.slice('/api/jobs/run/'.length));
      const ctype = (req.headers['content-type'] || '').toLowerCase();
      if (!ctype.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Content-Type must be application/json' }));
        return;
      }
      const origin = req.headers.origin;
      if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      const result = await runManagedJob(name);
      res.writeHead(result.ok ? 200 : (result.code || 400), { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }
    if (url.pathname === '/api/jobs/managed' && req.method === 'GET') {
      const raw = JSON.parse(await fsp.readFile(SERVICES_PATH, 'utf8').catch(() => '{}') || '{}');
      const defs = Array.isArray(raw.jobs) ? raw.jobs : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jobs: defs.map((j) => ({
          name: j.name,
          running: managedJobs.has(j.name),
          pid: managedJobs.get(j.name)?.pid ?? null,
          startedAt: managedJobs.get(j.name)?.startedAt ?? null,
          lastExit: managedJobLastExit.get(j.name) ?? null,
        })),
      }));
      return;
    }

    if (url.pathname === '/api/services' && req.method === 'GET') {
      const manifest = await loadServicesManifest();
      const services = await Promise.all(manifest.services.map((svc) => serviceSnapshot(svc)));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ services, ts: Date.now() }));
      return;
    }

    // Upsert one service into the manifest (Phase 2 seam — services register
    // themselves on boot/reconnect; a 404-on-poll means "re-register").
    // Mutating + unauthenticated-loopback, so same CSRF posture as /respond:
    // JSON content-type (forces preflight cross-origin) + local-origin only.
    if (url.pathname === '/api/services/register' && req.method === 'POST') {
      const ctype = (req.headers['content-type'] || '').toLowerCase();
      if (!ctype.includes('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Content-Type must be application/json' }));
        return;
      }
      const origin = req.headers.origin;
      if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      const body = await readJsonBody(req);
      const svc = normalizeService(body);
      if (!svc) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid service (name must match [a-z0-9][a-z0-9._-]{0,63})' }));
        return;
      }
      // Review finding #6: supervision config is exec persistence — a
      // mode:"supervised" entry with an arbitrary command[] would be spawned
      // and kept alive by this server (with its TCC identity) at every boot.
      // This unauthenticated loopback seam never accepts it: supervision
      // config enters the manifest ONLY by editing services.json directly.
      // (Existing supervised entries keep theirs via the preservation block.)
      delete svc.mode;
      delete svc.command;
      delete svc.cwd;
      delete svc.env;
      delete svc.log;
      // Whole read-modify-write under the manifest lock (review finding #8a).
      const result = await withServicesManifestLock(async () => {
        const manifest = await loadServicesManifest();
        if (manifest.corrupt) return { corrupt: true };
        const idx = manifest.services.findIndex((s) => s.name === svc.name);
        if (idx >= 0) {
          // Phase 5: notify / qrPath / allowRestart are OPERATOR policy, not
          // service self-description — a service re-registering itself (which the
          // bridge does periodically) must never strip or rewrite them. They are
          // honored from the payload only on FIRST registration.
          const prev = manifest.services[idx];
          if (prev.notify) svc.notify = prev.notify;
          if (prev.qrPath) svc.qrPath = prev.qrPath;
          if (prev.allowRestart === true) svc.allowRestart = true;
          // Phase 6: supervision config is OPERATOR policy too. The bridge's
          // heartbeat re-register (aiops-client.ts) sends its Phase-1 self-
          // description — without these, every heartbeat would strip the
          // supervised takeover out of the manifest.
          if (prev.mode === 'supervised') {
            svc.mode = prev.mode;
            if (prev.command) svc.command = prev.command;
            if (prev.cwd) svc.cwd = prev.cwd;
            if (prev.env) svc.env = prev.env;
            if (prev.log) svc.log = prev.log;
            svc.kind = prev.kind;
            svc.manage = prev.manage;
          }
          manifest.services[idx] = svc;
        } else {
          manifest.services.push(svc);
        }
        await saveServicesManifest(manifest);
        return { idx };
      });
      if (result.corrupt) {
        // Review finding #8b: never "recover" an unparseable manifest by
        // overwriting it with this one entry — that silently destroys the
        // operator's config. Surface it instead.
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `services manifest at ${SERVICES_PATH} exists but is not valid JSON — refusing to overwrite; fix or remove it` }));
        return;
      }
      serviceSnapshotCache.delete(svc.name);
      console.log(`[services] ${result.idx >= 0 ? 're-registered' : 'registered'} '${svc.name}'`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: svc }));
      return;
    }

    // Single service: snapshot (GET), deregister (DELETE — the one-command
    // Phase 1 rollback is deleting the manifest entry), and the GET-only
    // read-path proxy (?path= must be manifest-declared; see serviceProxyAllowed).
    if (url.pathname.startsWith('/api/services/')) {
      const rest = decodeURIComponent(url.pathname.slice('/api/services/'.length));
      const [svcName, sub] = rest.split('/', 2);
      const manifest = await loadServicesManifest();
      const svc = manifest.services.find((s) => s.name === svcName);
      if (!svc) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `unknown service '${svcName}' — re-register via POST /api/services/register` }));
        return;
      }
      if (!sub && req.method === 'GET') {
        const snap = await serviceSnapshot(svc, { fresh: true });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(snap));
        return;
      }
      if (!sub && req.method === 'DELETE') {
        // Re-load + filter + save under the manifest lock (review finding #8a
        // — the lookup load above may be stale by the time we write).
        const result = await withServicesManifestLock(async () => {
          const cur = await loadServicesManifest();
          if (cur.corrupt) return { corrupt: true };
          cur.services = cur.services.filter((s) => s.name !== svcName);
          await saveServicesManifest(cur);
          return {};
        });
        if (result.corrupt) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `services manifest at ${SERVICES_PATH} exists but is not valid JSON — refusing to rewrite; fix or remove it` }));
          return;
        }
        // Review finding #9: without this, a supervised child kept being
        // respawned forever after its manifest entry was gone — with every
        // route (including restart) 404ing, so only killing the whole server
        // could stop it. Tear the supervisor down with the entry.
        const supSt = supervisors.get(svcName);
        if (supSt) {
          supervisors.delete(svcName);
          console.log(`[supervise] '${svcName}': entry deregistered — stopping supervised child`);
          supStop(supSt).catch(() => {});
        }
        serviceSnapshotCache.delete(svcName);
        console.log(`[services] deregistered '${svcName}'`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, removed: svcName }));
        return;
      }
      if (sub === 'proxy' && req.method === 'GET') {
        const apiPath = url.searchParams.get('path') || svc.api?.status || svc.api?.health || null;
        if (!serviceProxyAllowed(svc, apiPath)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'path not declared for proxying in the service manifest' }));
          return;
        }
        const token = await resolveServiceToken(svc);
        const out = await probeServiceHttp(svc, apiPath, token, 4000);
        res.writeHead(out.ok ? 200 : 502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out.ok ? { ok: true, path: apiPath, body: out.body }
          : { ok: false, path: apiPath, error: out.error || `HTTP ${out.statusCode}` }));
        return;
      }
      // Phase 5: read-only QR proxy — serves the ONE manifest-declared PNG
      // (e.g. the bridge's re-link qr.png). Never lists or reads anything else.
      if (sub === 'qr' && req.method === 'GET') {
        const qrPath = expandHomePath(svc.qrPath);
        if (!qrPath) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'service declares no qrPath in the manifest' }));
          return;
        }
        let st = null, buf = null;
        try { st = await fsp.stat(qrPath); buf = await fsp.readFile(qrPath); } catch { /* fall through */ }
        if (!buf) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'no QR image on file (a QR only exists while the service is waiting for a link)' }));
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'image/png', 'Content-Length': buf.length,
          'Cache-Control': 'no-store',
          'Last-Modified': st.mtime.toUTCString(),
          'X-QR-Mtime': String(Math.floor(st.mtimeMs)),
        });
        res.end(buf);
        return;
      }
      // Phase 5: restart — manifest opt-in (allowRestart) + launchd label
      // required. Uses the deploy mechanism verbatim: launchctl kickstart -k.
      // Mutating → same CSRF posture as /respond.
      if (sub === 'restart' && req.method === 'POST') {
        const ctype = (req.headers['content-type'] || '').toLowerCase();
        if (!ctype.includes('application/json')) {
          res.writeHead(415, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Content-Type must be application/json' }));
          return;
        }
        const origin = req.headers.origin;
        if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'forbidden origin' }));
          return;
        }
        if (svc.allowRestart !== true) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'service is not restartable (set allowRestart:true in the manifest to opt in)' }));
          return;
        }
        // Phase 6: supervised services restart via THIS server's supervisor —
        // never launchctl (there is no launchd job to kickstart).
        if (svc.mode === 'supervised') {
          const st = supervisors.get(svc.name);
          if (!st) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'no active supervisor for this service (entry added after boot? restart the AI Ops server)' }));
            return;
          }
          const out = await supRestart(st);
          serviceSnapshotCache.delete(svc.name);
          if (!out.ok) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: out.error || 'restart failed' }));
            return;
          }
          console.log(`[services] restarted '${svc.name}' via supervisor (${out.action})`);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, restarted: svc.name, via: 'supervisor', action: out.action }));
          return;
        }
        const plistPath = expandHomePath(svc.plist);
        const label = svc.launchdLabel ||
          (plistPath ? path.basename(plistPath).replace(/\.plist$/i, '') : null);
        if (!label) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'no launchd label known for this service' }));
          return;
        }
        const target = `gui/${process.getuid()}/${label}`;
        try {
          await execFileP('launchctl', ['kickstart', '-k', target]);
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `launchctl kickstart failed: ${e.message}` }));
          return;
        }
        serviceSnapshotCache.delete(svc.name);
        console.log(`[services] restarted '${svc.name}' (launchctl kickstart -k ${target})`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, restarted: svc.name, target }));
        return;
      }
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unsupported service operation' }));
      return;
    }

    if (url.pathname === '/api/accounts' && req.method === 'GET') {
      const all = await buildAccountsList();
      const registry = await loadAccountsRegistry();

      // File-only model: one dir/registry entry per account keyed by slug, so
      // buildAccountsList is already deduped (one card per slug). No email-dedup
      // gymnastics and no shared "active slot" to special-case. Every account is
      // shown (an account that needs re-login shows degraded, never removed).
      const claudeAccounts = all.map((a) => ({
        provider: 'claude',
        id: a.service,
        label: a.email || registry[a.service]?.label || null,
        ...a,
      }));

      // Append Codex accounts (provider:'codex'). Never crash if ~/.codex is
      // absent — buildCodexAccountsList returns [] and the UI shows a
      // "Connect Codex" prompt instead.
      let codexAccounts = [];
      try {
        codexAccounts = await buildCodexAccountsList();
      } catch (e) {
        console.log(`[accounts] codex build skipped: ${e.message}`);
      }

      const accounts = [...claudeAccounts, ...codexAccounts];

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(accounts));
      return;
    }

    if (url.pathname === '/api/accounts/activate' && req.method === 'POST') {
      const body = await readJsonBody(req);

      // Codex switch (file-based). Body: { provider:'codex', id }.
      if (body && body.provider === 'codex') {
        if (!body.id) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'id is required' }));
          return;
        }
        try {
          const result = await activateCodexAccount(body.id);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ...result,
            note: 'Running codex sessions must be restarted to pick up the new account — new sessions read ~/.codex/auth.json fresh.',
          }));
        } catch (e) {
          console.log(`[accounts/activate codex] failed: ${e.code || ''} ${e.message}`);
          res.writeHead(e.code === 'NOT_FOUND' ? 404 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
        return;
      }

      // Claude switch (keychain). Backward-compatible: no provider => claude.
      if (!body || !body.service) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'service is required' }));
        return;
      }
      // migrate: 'idle' (graceful — kill+resume each running session when it goes
      // idle) | 'now' (kill+resume all running sessions immediately) | 'none' /
      // absent (leave running sessions on the old account — backward-compatible).
      const migrate = (body.migrate === 'idle' || body.migrate === 'now') ? body.migrate : 'none';
      try {
        const result = await activateAccount(body.service);
        let migration = null;
        if (migrate !== 'none') {
          try { migration = await startMigration(migrate, body.service); }
          catch (e) { console.log(`[migrate] start failed: ${e.message}`); }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ...result,
          migrate,
          migration,
          note: migrate === 'none'
            ? 'Running claude sessions keep their old account until restarted — new sessions read credentials fresh.'
            : 'New sessions use the switched account; running sessions are being migrated.',
        }));
      } catch (e) {
        console.log(`[accounts/activate] failed: ${e.code || ''} ${e.message}`);
        res.writeHead(e.code === 'NOT_FOUND' ? 404 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (url.pathname === '/api/accounts/import' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body || !body.json) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'json is required' }));
        return;
      }
      try {
        const account = await importAccount(body.json, body.label);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(account));
      } catch (e) {
        console.log(`[accounts/import] failed: ${e.code || ''} ${e.message}`);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (url.pathname === '/api/accounts/login-start' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const email = body && typeof body.email === 'string' && body.email.trim()
          ? body.email.trim() : null;

        // File-only model: each account is its own dir, so a new login can't
        // clobber an existing account — nothing to protect/re-stash here.

        const { verifier, challenge } = makePkce();
        const state = base64url(crypto.randomBytes(24));
        pendingLogin = {
          code_verifier: verifier,
          state,
          createdAt: Date.now(),
          status: 'pending',
          email: null,
          error: null,
        };

        const authorizeUrl = buildAuthorizeUrl({ challenge, state, email });

        // Open in the default browser server-side. Front-end may also open it
        // as a fallback (returned below).
        execFile('open', [authorizeUrl], () => {});

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, authorizeUrl }));
      } catch (e) {
        console.log(`[accounts/login-start] failed: ${e.code || ''} ${e.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // OAuth redirect target. The browser lands here after the user approves.
    if (url.pathname === '/callback' && req.method === 'GET') {
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      const oauthError = url.searchParams.get('error');

      if (oauthError) {
        if (pendingLogin) { pendingLogin.status = 'error'; pendingLogin.error = oauthError; }
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(callbackPage(`Login failed: ${escapeHtmlServer(oauthError)}`, false));
        return;
      }
      if (!pendingLogin || !state || state !== pendingLogin.state) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(callbackPage('Login state mismatch. Please retry from the dashboard.', false));
        return;
      }
      if (!code) {
        pendingLogin.status = 'error';
        pendingLogin.error = 'no authorization code';
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(callbackPage('No authorization code received.', false));
        return;
      }

      try {
        const tokenResp = await exchangeCodeForTokens(code, pendingLogin.code_verifier, pendingLogin.state);
        const { email } = await completeLoginFromTokens(tokenResp);
        pendingLogin.status = 'done';
        pendingLogin.email = email || null;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(callbackPage(`Signed in as ${escapeHtmlServer(email || 'your account')}. You can close this tab.`, true));
      } catch (e) {
        console.log(`[callback] failed: ${e.status || ''} ${e.message}`);
        if (pendingLogin) { pendingLogin.status = 'error'; pendingLogin.error = e.message; }
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(callbackPage('Could not complete sign-in. Please retry from the dashboard.', false));
      }
      return;
    }

    if (url.pathname === '/api/accounts/login-status' && req.method === 'GET') {
      const p = pendingLogin;
      let out;
      if (!p) {
        out = { status: 'idle' };
      } else {
        out = { status: p.status };
        if (p.email) out.email = p.email;
        if (p.error) out.error = p.error;
      }
      // Reset after a terminal state is read once, so the next add starts clean.
      if (p && (p.status === 'done' || p.status === 'error')) pendingLogin = null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
      return;
    }

    // Obsolete in the file-only model. There is no shared "current" Keychain
    // slot to snapshot — accounts are added via login/import straight into their
    // own dirs. Kept as a stable endpoint that reports its own obsolescence.
    if (url.pathname === '/api/accounts/save-current' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'obsolete' }));
      return;
    }

    if (url.pathname === '/api/accounts/remove' && req.method === 'POST') {
      const body = await readJsonBody(req);

      // Codex remove (delete stash file + registry entry). Body: { provider:'codex', id }.
      if (body && body.provider === 'codex') {
        if (!body.id) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'id is required' }));
          return;
        }
        try {
          const result = await removeCodexAccount(body.id);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        } catch (e) {
          console.log(`[accounts/remove codex] failed: ${e.code || ''} ${e.message}`);
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
        return;
      }

      // Claude remove (keychain). Backward-compatible.
      if (!body || !body.service) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'service is required' }));
        return;
      }
      try {
        const result = await removeAccount(body.service);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        console.log(`[accounts/remove] failed: ${e.code || ''} ${e.message}`);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // Codex "add account" (import/stash only — the browser OAuth login flow is
    // a LATER task and is intentionally NOT built here). Body:
    //   { importActive: true, label? }             stash the live ~/.codex/auth.json
    //   { json: <auth.json string|object>, label? } stash a pasted blob
    if (url.pathname === '/api/accounts/codex-import' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body || (!body.json && !body.importActive)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'json or importActive is required' }));
        return;
      }
      try {
        const account = await importCodexAccount({
          json: body.json,
          importActive: !!body.importActive,
          label: body.label,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(account));
      } catch (e) {
        console.log(`[accounts/codex-import] failed: ${e.code || ''} ${e.message}`);
        res.writeHead(e.code === 'NOT_FOUND' ? 404 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // Codex browser OAuth login — start. Spins up the fixed-port loopback
    // listener (1455/1457), builds + opens the OpenAI authorize URL, and stashes
    // pending PKCE state. The callback is served by that loopback listener (NOT
    // this server), so nothing else here handles /auth/callback. Returns the
    // authorizeUrl so the front-end can also open it as a fallback.
    if (url.pathname === '/api/accounts/codex-login-start' && req.method === 'POST') {
      try {
        // Cancel any in-flight login (close its listener) before starting fresh.
        endCodexLoopback();

        const { verifier, challenge } = makePkce(); // identical spec to Codex CLI
        const state = base64url(crypto.randomBytes(32));

        const { server, port } = await startCodexLoopback();

        pendingCodexLogin = {
          code_verifier: verifier,
          state,
          port,
          server,
          createdAt: Date.now(),
          status: 'pending',
          label: null,
          error: null,
          timer: null,
        };
        // Auto-expire the listener after 5 minutes so an abandoned login can't
        // leak an open port forever.
        pendingCodexLogin.timer = setTimeout(() => {
          if (pendingCodexLogin && pendingCodexLogin.status === 'pending') {
            pendingCodexLogin.status = 'error';
            pendingCodexLogin.error = 'login timed out';
          }
          endCodexLoopback();
        }, 5 * 60 * 1000);

        const authorizeUrl = buildCodexAuthorizeUrl({ challenge, state, port });

        // Open in the default browser server-side (front-end may also open it).
        execFile('open', [authorizeUrl], () => {});

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, authorizeUrl, port }));
      } catch (e) {
        console.log(`[accounts/codex-login-start] failed: ${e.code || ''} ${e.message}`);
        endCodexLoopback();
        pendingCodexLogin = null;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: e && e.code === 'EADDRINUSE'
            ? `Codex login port ${CODEX_OAUTH.loopbackPort}/${CODEX_OAUTH.fallbackPort} is in use — close any running "codex login" and retry.`
            : e.message,
        }));
      }
      return;
    }

    // Codex browser OAuth login — status poll. Mirrors Claude's login-status:
    // { status:'idle'|'pending'|'done'|'error', label?, error? }, reset after a
    // terminal state is read once so the next add starts clean.
    if (url.pathname === '/api/accounts/codex-login-status' && req.method === 'GET') {
      const p = pendingCodexLogin;
      let out;
      if (!p) {
        out = { status: 'idle' };
      } else {
        out = { status: p.status };
        if (p.label) out.label = p.label;
        if (p.error) out.error = p.error;
      }
      if (p && (p.status === 'done' || p.status === 'error')) {
        endCodexLoopback();
        pendingCodexLogin = null;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
      return;
    }

    // ---------- Automations ----------

    if (url.pathname === '/api/automations' && req.method === 'GET') {
      const list = await buildAutomationsList();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(list));
      return;
    }

    if (url.pathname === '/api/automations/run' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body || !body.id) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'id is required' }));
        return;
      }
      try {
        const result = await runAutomation(body.id);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        console.log(`[automations/run] failed: ${e.code || ''} ${e.message}`);
        res.writeHead(e.code === 'NOT_FOUND' ? 400 : 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (url.pathname === '/api/automations/logs' && (req.method === 'POST' || req.method === 'GET')) {
      let id;
      if (req.method === 'GET') id = url.searchParams.get('id');
      else { const body = await readJsonBody(req); id = body && body.id; }
      if (!id) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'id is required' }));
        return;
      }
      try {
        const result = await automationLogs(id);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(e.code === 'NOT_FOUND' ? 400 : 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (url.pathname === '/api/automations/toggle' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body || !body.id || typeof body.enabled !== 'boolean') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'id and enabled (boolean) are required' }));
        return;
      }
      try {
        const result = await toggleAutomation(body.id, body.enabled);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        console.log(`[automations/toggle] failed: ${e.code || ''} ${e.message}`);
        res.writeHead(e.code === 'NOT_FOUND' || e.code === 'INVALID' ? 400 : 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // ---------- MCP connections ----------

    if (url.pathname === '/api/mcp' && req.method === 'GET') {
      const result = await buildMcpList();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }

    // ---------- Skills ----------

    if (url.pathname === '/api/skills' && req.method === 'GET') {
      const result = await buildSkillsList();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }

    res.writeHead(404);
    res.end('not found');
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(e && e.message || e) }));
  }
});

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 5_000_000) {
        req.destroy();
        reject(new Error('body too large'));
      }
    });
    req.on('end', () => {
      if (!body) return resolve(null);
      try {
        resolve(JSON.parse(body));
      } catch {
        resolve(null);
      }
    });
    req.on('error', reject);
  });
}

// Bind to localhost only — this server can rewrite on-disk credentials via
// /api/accounts/activate, so it must never be reachable off-box.
loadUsageCache(); // warm the last-good-usage cache from disk before serving

// Boot-time file-only integration (replaces the clobber-guard):
//   1. Migrate the accounts registry to the slug-keyed shape.
//   2. Install/refresh the ~/.zshrc CLAUDE_CONFIG_DIR snippet (idempotent).
//   3. Mirror the active account's config dir into the launchd env so
//      GUI-spawned processes inherit it.
(async () => {
  try { await migrateRegistry(); } catch (e) { console.log(`[boot] registry migrate skipped: ${e.message}`); }
  // Service registry (bridge-merge Phases 1+2): make the manifest's existence
  // and 0600 perms deterministic. Entries are DATA — registered at deploy time
  // or by services themselves via POST /api/services/register, never coded here.
  try { await ensureServicesManifest(); } catch (e) { console.log(`[boot] services manifest skipped: ${e.message}`); }

  // Phase 5: WhatsApp self-chat alert ticker. Cheap when disabled (manifest
  // read only, no scans/sends) — the enabled flag lives in services.json.
  setTimeout(() => { notifyTick().catch(() => {}); }, 60_000).unref();
  setInterval(() => { notifyTick().catch(() => {}); }, NOTIFY_TICK_MS).unref();
  try { await ensureShellIntegration(); } catch (e) { console.log(`[boot] shell integration skipped: ${e.message}`); }
  try { applyLaunchctlEnv(await resolveActiveConfigDir()); } catch (e) { console.log(`[boot] launchctl setenv skipped: ${e.message}`); }
  // Install the real-time event hooks (idempotent) so every Claude/Codex session
  // streams its lifecycle over /tmp/aiops.sock.
  try {
    const r = await installHooks();
    const claudeStatus = r.claude
      ? (r.claude.error ? 'skipped(unparseable)' : (r.claude.changed ? 'updated' : 'current'))
      : 'err';
    console.log(`[boot] hooks installed: claude=${claudeStatus}` +
      (r.codexSkipped ? ` codex=skipped(${r.codexSkipped})`
        : ` codex=hooks.json:${r.codexHooksJson ? 'updated' : 'current'},feature:${r.codexFeature ? 'updated' : 'current'}`));
    if (r.claude && r.claude.error) console.log(`[boot] WARNING: ${r.claude.error}`);
    if (r.claudeError) console.log(`[boot] claude hook install error: ${r.claudeError}`);
    if (r.codexError) console.log(`[boot] codex hook install error: ${r.codexError}`);
  } catch (e) { console.log(`[boot] hook install skipped: ${e.message}`); }
})();

// Real-time event layer: bind the Unix socket, start the stale sweep + the
// accounts-change poller.
startLiveSocketServer();
startLiveSweep();
startAccountsPoller();
startUsageWatchdog();
// Claude Code session registry: fuse running sessions into the live store, and
// bind the receipt socket so held/denied peer messages report back.
startRegistryPoller();
startReceiptSocket();

// Without an 'error' handler an EADDRINUSE (a second launch — launchd retry or a
// manual start racing the running one) throws an unhandled 'error' and crashes
// the process. Exit cleanly instead: the already-running instance owns the port.
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`[boot] port ${PORT} already in use — another dashboard instance is running; exiting`);
    process.exit(0);
  }
  console.log(`[http] server error: ${err.code || ''} ${err.message}`);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`AI Ops dashboard running at http://localhost:${PORT}`);
  // Phase 6: supervised children start ONLY after the HTTP server is
  // listening — /api/agent-env must be answerable before a child's first task.
  startSupervisedServices().catch((e) => console.log(`[supervise] boot failed: ${e.message}`));
});
