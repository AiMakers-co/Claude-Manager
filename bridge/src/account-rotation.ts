import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { config } from "./config.js";
import { log } from "./logger.js";

/**
 * Claude subscription-account auto-rotation (ported from Nora's
 * `src/auth/oauth-quota.ts` + the `rotation:` loop in `src/agent-runner.ts`).
 *
 * Problem killed: a single Claude account hits its 5-hour or weekly cap and
 * every WhatsApp turn from then on answers with the raw "you're out of usage"
 * notice until Mark notices and switches accounts by hand. There are four
 * accounts in `~/.claude/accounts.json`; the bridge should ride whichever one
 * still has headroom.
 *
 * HARD RULE (inherited from Nora, 2026-05-13 / 2026-06-01 directives): a bare
 * HTTP 429 / `rate_limit_error` is NEVER quota exhaustion. Only the explicit,
 * human-readable cap notice triggers a rotation — and even then the regex is a
 * LOOSE TRIGGER ONLY ("this looks like a limit notice, worth checking"). The
 * authoritative answer comes from the structured /api/oauth/usage numbers
 * (Anthropic reworded the notice once already and silently broke rotation).
 *
 * Ownership boundaries, deliberately narrow:
 *   - Activation is per-spawn env injection (CLAUDE_CODE_OAUTH_TOKEN), exactly
 *     as Nora does it. We NEVER swap `~/.claude/.credentials.json` and NEVER
 *     move the `~/.claude-accounts/active` pointer — both are the AI Ops
 *     server's, and a global side effect would surprise every other surface.
 *   - `~/.claude/accounts.json` is READ-ONLY here (server-owned registry).
 *     Health state lives in the bridge's own `data/account-health.json`.
 *   - The ONLY file we write inside `~/.claude` is
 *     `accounts-keys/<slug>.credentials.json`, and only to persist a token
 *     pair Anthropic just rotated — dropping it would strand the account.
 */

// ── Registry / pointer (read-only, server-owned) ────────────────────────────

const CLAUDE_HOME = join(homedir(), ".claude");
const ACCOUNTS_FILE = join(CLAUDE_HOME, "accounts.json");
const KEYS_DIR = join(CLAUDE_HOME, "accounts-keys");
const ACTIVE_POINTER = join(homedir(), ".claude-accounts", "active");

/** Slugs in registry order — the stable tie-break for "any other healthy". */
export function listSlugs(): string[] {
  try {
    const raw = JSON.parse(readFileSync(ACCOUNTS_FILE, "utf8"));
    if (!raw || typeof raw !== "object") return [];
    return Object.keys(raw).filter((s) => s && !s.includes("/") && !s.includes(".."));
  } catch {
    return []; // no registry (standalone clone) — rotation stays disabled
  }
}

/** The slug the AI Ops server currently considers active. */
export function activeSlug(): string | undefined {
  try {
    const s = readFileSync(ACTIVE_POINTER, "utf8").trim();
    return s && !s.includes("/") && !s.includes("..") ? s : undefined;
  } catch {
    return undefined;
  }
}

/** Rotation only makes sense with a registry holding more than one account. */
export function rotationEnabled(): boolean {
  return listSlugs().length > 1;
}

// ── Health state (bridge-owned) ─────────────────────────────────────────────

interface HealthEntry {
  /** ISO instant the account's cap lifts; null/absent = healthy. */
  rateLimitedUntil: string | null;
  /** ISO instant the account's MODEL-SCOPED (Fable) weekly cap lifts.
   *  Independent of rateLimitedUntil: a Fable-capped account can still serve
   *  Opus/Sonnet turns, so it only blocks selection for window "fable". */
  fableLimitedUntil?: string | null;
  /** ISO instant of the last authoritative /usage probe. */
  quotaCheckedAt: string | null;
}

type HealthMap = Record<string, HealthEntry>;

function healthFile(): string {
  return join(resolve(config.authDir, "..", "data"), "account-health.json");
}

let healthCache: HealthMap | undefined;

function readHealth(): HealthMap {
  if (healthCache) return healthCache;
  let map: HealthMap = {};
  try {
    const raw = JSON.parse(readFileSync(healthFile(), "utf8"));
    if (raw && typeof raw === "object") map = raw as HealthMap;
  } catch {
    /* missing or corrupt — everything is healthy, which is today's behavior */
  }
  healthCache = map;
  return map;
}

function writeHealth(map: HealthMap): void {
  healthCache = map;
  const file = healthFile();
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(map, null, 2), "utf8");
    renameSync(tmp, file);
  } catch (e: any) {
    // Best-effort: losing the file only costs us the hold across a restart.
    log.warn(`account-rotation: could not persist ${file}: ${e?.message ?? e}`);
  }
}

/** Hold end for a slug in ms, or 0 when it is healthy right now. Recovery is
 *  implicit: a timestamp in the past simply reads as healthy — no unmark job. */
export function heldUntil(slug: string): number {
  const until = readHealth()[slug]?.rateLimitedUntil;
  if (!until) return 0;
  const t = Date.parse(until);
  return Number.isNaN(t) || t <= Date.now() ? 0 : t;
}

/** Hold end for the MODEL-SCOPED (Fable) window, 0 = no fable hold. */
export function fableHeldUntil(slug: string): number {
  const until = readHealth()[slug]?.fableLimitedUntil;
  if (!until) return 0;
  const t = Date.parse(until);
  return Number.isNaN(t) || t <= Date.now() ? 0 : t;
}

/**
 * Which usage window a spawn needs headroom in. "all" = the classic
 * five-hour/weekly all-models windows. "fable" = those PLUS the model-scoped
 * weekly Fable window (Anthropic added per-model weekly caps ~Jul 2026 — an
 * account can be wide open on all-models and still refuse every Fable turn).
 */
export type RequiredWindow = "all" | "fable";

export function isHealthy(slug: string, window: RequiredWindow = "all"): boolean {
  if (heldUntil(slug) !== 0) return false;
  if (window !== "fable") return true;
  if (fableHeldUntil(slug) !== 0) return false;
  // Cheap pre-filter from the AI Ops usage cache (5-min refreshed): an account
  // whose fresh numbers already show a window ≥90% is not a fable candidate.
  // No/stale cache row → permissive: the rotation loop discovers by trying.
  const row = usageCacheRow(slug);
  if (!row || row.error) return true;
  return (
    (row.weeklyOpusPct ?? 0) < CACHE_SAFE_PCT &&
    (row.weeklyPct ?? 0) < CACHE_SAFE_PCT &&
    (row.fiveHourPct ?? 0) < CACHE_SAFE_PCT
  );
}

/** Fallback hold when the notice says "capped" but carries no parseable reset.
 *  Subscription windows are 5h; an hour is a conservative re-check that never
 *  strands an account for a whole window. */
const FALLBACK_HOLD_MS = 60 * 60 * 1000;

export function markRateLimited(slug: string, resetsAt: string | null): void {
  const until = resetsAt || new Date(Date.now() + FALLBACK_HOLD_MS).toISOString();
  const map = { ...readHealth() };
  map[slug] = { ...map[slug], rateLimitedUntil: until, quotaCheckedAt: new Date().toISOString() };
  writeHealth(map);
  log.warn(`account-rotation: ${slug} marked capped until ${until} — rotating to an account with headroom`);
}

/** Mark ONLY the model-scoped (Fable) window capped — all-models health is
 *  untouched, so the account stays eligible for Opus/Sonnet turns. */
export function markFableLimited(slug: string, resetsAt: string | null): void {
  const until = resetsAt || new Date(Date.now() + FALLBACK_HOLD_MS).toISOString();
  const map = { ...readHealth() };
  map[slug] = {
    rateLimitedUntil: map[slug]?.rateLimitedUntil ?? null,
    fableLimitedUntil: until,
    quotaCheckedAt: new Date().toISOString(),
  };
  writeHealth(map);
  log.warn(`account-rotation: ${slug} Fable window marked capped until ${until} (all-models headroom intact)`);
}

function reconcileFromProbe(slug: string, until: string | null, fableUntil: string | null): void {
  const map = { ...readHealth() };
  map[slug] = {
    rateLimitedUntil: until,
    fableLimitedUntil: fableUntil,
    quotaCheckedAt: new Date().toISOString(),
  };
  writeHealth(map);
}

// ── AI Ops usage cache (read-only, watchdog-owned) ──────────────────────────
//
// The AI Ops server's usage watchdog probes /api/oauth/usage for every
// account every 5 minutes and persists the parsed numbers to a STABLE-contract
// cache file. Reading it here is free (no /usage rate-limit spend) and gives
// selection the per-account MODEL-SCOPED (Fable) picture the health map alone
// cannot: weeklyOpusPct IS the Fable weekly window.

const USAGE_CACHE_FILE = join(
  homedir(), "Library", "Application Support", "AI Ops", ".cache", "usage.json",
);
/** A cache row older than this is ignored (watchdog refreshes every 5 min). */
const USAGE_CACHE_MAX_AGE_MS = 20 * 60_000;
/** Selection pre-filter threshold — mirrors the watchdog's SAFE_PCT. */
const CACHE_SAFE_PCT = 90;
/** A window at/above this reads as capped — mirrors the watchdog's CAP_PCT. */
const CACHE_CAP_PCT = 99;

export interface UsageCacheRow {
  slug: string;
  active: boolean;
  fiveHourPct: number | null;
  weeklyPct: number | null;
  /** Model-scoped weekly (Fable) utilization 0-100, when reported. */
  weeklyOpusPct: number | null;
  resets: { fiveHour: string | null; weekly: string | null };
  checkedAt: number;
  error: string | null;
}

/** Fresh rows from the AI Ops usage cache, or [] when missing/stale. */
export function readUsageCache(): UsageCacheRow[] {
  try {
    const raw = JSON.parse(readFileSync(USAGE_CACHE_FILE, "utf8"));
    if (!raw || !Array.isArray(raw.accounts)) return [];
    if (typeof raw.updatedAt !== "number" || Date.now() - raw.updatedAt > USAGE_CACHE_MAX_AGE_MS) return [];
    return raw.accounts.filter((r: unknown): r is UsageCacheRow => {
      const o = r as UsageCacheRow;
      return Boolean(o && typeof o.slug === "string");
    });
  } catch {
    return []; // no AI Ops install / unreadable — cache-based checks disable
  }
}

function usageCacheRow(slug: string): UsageCacheRow | undefined {
  return readUsageCache().find((r) => r.slug === slug);
}

/** Fresh cache evidence that a slug's Fable window is capped right now. */
export function cacheSaysFableCapped(slug: string): boolean {
  const row = usageCacheRow(slug);
  return Boolean(row && !row.error && typeof row.weeklyOpusPct === "number" && row.weeklyOpusPct >= CACHE_CAP_PCT);
}

// ── Quota detection (loose trigger only) ────────────────────────────────────

export interface QuotaSignal {
  exhausted: boolean;
  /** ISO instant the window resets, when the notice said so. */
  resetsAt: string | null;
}

// The explicit cap phrasings observed from subscription OAuth accounts.
// Deliberately narrow — the real signal, never generic error words, never a
// bare 429. Anthropic varies the wording, hence the spread.
const QUOTA_PATTERNS: RegExp[] = [
  /out of (?:extra )?usage/i,
  /usage limit (?:reached|exceeded)/i,
  /(?:5-hour|five-hour|weekly) limit/i,
  /(?:hit|reached|exceeded) your (?:usage |weekly )?limit/i,
  /you(?:'ve| have)? (?:hit|reached|exceeded) your limit/i,
  /limit (?:reached|exceeded)/i,
  // Model-scoped cap family, new CLI wording (observed live 2026-07-29):
  // "You've reached your Fable 5 limit. Run /usage-credits to continue or
  // switch models with /model." The model name varies, hence the .{0,30}.
  /you(?:'ve| have) (?:reached|hit|exceeded) your .{0,30}\blimit\b/i,
  /run \/usage-credits/i,
];

// "resets 6am (UTC)", "resets at 13:00 (UTC)", "resets Wed, 10 Jun 2026
// 13:00:00 GMT", "resets in 2 hours".
const RESETS_CLAUSE = /resets?\s+(?:at\s+)?([^·\n]+?)(?:\s*[·.]|$)/i;

/** "6am" / "6 pm" / "13:00" (read as UTC) → the NEXT occurrence of that
 *  wall-clock time. */
function parseClockTimeUtc(raw: string): Date | null {
  const m = raw.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (!m) return null;
  let hours = parseInt(m[1]!, 10);
  const minutes = m[2] ? parseInt(m[2], 10) : 0;
  const meridiem = m[3]?.toLowerCase();
  if (Number.isNaN(hours) || hours > 23 || minutes > 59) return null;
  if (meridiem === "pm" && hours < 12) hours += 12;
  if (meridiem === "am" && hours === 12) hours = 0;
  const now = new Date();
  const candidate = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hours, minutes, 0, 0),
  );
  if (candidate.getTime() <= now.getTime()) candidate.setUTCDate(candidate.getUTCDate() + 1);
  return candidate;
}

/** Reset clause → ISO instant, or null when nothing parses. */
export function parseResetTime(text: string): string | null {
  const clause = text.match(RESETS_CLAUSE)?.[1]?.trim();
  if (!clause) return null;

  // "in 2 hours" / "in 30 minutes"
  const rel = clause.match(/^in\s+(\d+)\s*(hour|hr|minute|min)/i);
  if (rel) {
    const n = parseInt(rel[1]!, 10);
    const ms = /hour|hr/i.test(rel[2]!) ? n * 3_600_000 : n * 60_000;
    return new Date(Date.now() + ms).toISOString();
  }

  // Strip a trailing "(UTC)"/"(GMT)" the wall-clock/date parsers choke on.
  const cleaned = clause.replace(/\s*\((?:UTC|GMT)\)\s*$/i, "").trim();

  // Weekly reset — "Jul 10, 6pm" / "Jul 10 6:30pm". Without this branch the
  // DAY gets parsed as an HOUR and the account is held for the wrong window.
  // Skipped when the clause states an explicit year ("Wed, 10 Jun 2099
  // 13:00:00 GMT"): this branch assumes the current year and would silently
  // discard the stated one, so a dated notice must fall through to Date.parse.
  const hasExplicitYear = /\b(?:19|20)\d{2}\b/.test(cleaned);
  const md = hasExplicitYear
    ? null
    : cleaned.match(/([A-Za-z]{3,})\s+(\d{1,2})(?:[,\s]+.*?(\d{1,2})(?::(\d{2}))?\s*(am|pm))?/i);
  if (md && /[A-Za-z]/.test(md[1]!)) {
    const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    const mon = months.indexOf(md[1]!.slice(0, 3).toLowerCase());
    if (mon >= 0) {
      const day = parseInt(md[2]!, 10);
      let hh = md[3] ? parseInt(md[3], 10) : 18; // date only → assume 6pm
      const mm = md[4] ? parseInt(md[4], 10) : 0;
      const mer = md[5]?.toLowerCase();
      if (mer === "pm" && hh < 12) hh += 12;
      if (mer === "am" && hh === 12) hh = 0;
      const year = new Date().getUTCFullYear();
      let t = Date.UTC(year, mon, day, hh, mm, 0, 0);
      // The notice carries no year. A reset that crosses New Year ("Jan 2,
      // 6pm" read on Dec 30) would land in the PAST with the current year,
      // the hold would read as already expired, and the cap would never be
      // honored. Roll forward a year when that happens.
      if (!Number.isNaN(t) && t <= Date.now()) t = Date.UTC(year + 1, mon, day, hh, mm, 0, 0);
      if (!Number.isNaN(t) && t > Date.now()) return new Date(t).toISOString();
    }
  }

  // Full date string — "Wed, 10 Jun 2026 13:00:00 GMT" or ISO.
  const parsed = Date.parse(cleaned);
  if (!Number.isNaN(parsed) && parsed > Date.now() - 60_000) return new Date(parsed).toISOString();

  // Bare wall-clock — "6am (UTC)", "13:00".
  const clock = parseClockTimeUtc(clause);
  return clock ? clock.toISOString() : null;
}

/** Does this run's text carry the explicit cap notice? Anything else — bare
 *  429s included — is `{ exhausted: false }` by hard rule. */
export function detectQuotaExhaustion(text: string | null | undefined): QuotaSignal {
  if (!text) return { exhausted: false, resetsAt: null };
  if (!QUOTA_PATTERNS.some((re) => re.test(text))) return { exhausted: false, resetsAt: null };
  return { exhausted: true, resetsAt: parseResetTime(text) };
}

// ── 429 classifier ──────────────────────────────────────────────────────────

/**
 * Deterministically classify a 429 from its HEADERS + BODY so nobody — no
 * caller, no future agent reading the logs — has to guess what
 * "rate_limit_error" meant. A 429 is overloaded across three unrelated causes
 * and the disambiguating evidence lives in fields retry loops usually discard:
 *
 *   quota-exhausted → the body carries the explicit cap notice. The ONLY 429
 *                     that may influence rotation.
 *   rate-limited    → a retry-after / anthropic-ratelimit-* header told us how
 *                     long. A genuine throttle: wait and retry, never rotate.
 *   spurious        → 429 with NO rate-limit headers and a generic/empty body.
 *                     An Anthropic-side soft-block on request shape. NOT quota,
 *                     NOT load: retry, never mark the account.
 *
 * The bridge consumes the claude CLI's TEXT output, so headers are usually
 * invisible — CLI-level errors go through the regex+probe path instead. This
 * lives here so any future direct-HTTP caller inherits the answer rather than
 * re-deriving it.
 */
export type Rate429Kind = "quota-exhausted" | "rate-limited" | "spurious";

export interface Rate429 {
  kind: Rate429Kind;
  retryAfterSec: number | null;
  resetsAt: string | null;
  detail: string;
  message: string | null;
  /** Whether ANY rate-limit header was present — the spurious/genuine tell. */
  hasRateHeaders: boolean;
}

export function classify429(
  headers: Headers | Record<string, string | null | undefined>,
  bodyText: string | null | undefined,
): Rate429 {
  const get = (k: string): string | null => {
    if (headers instanceof Headers) return headers.get(k); // already case-insensitive
    const h = headers as Record<string, string | null | undefined>;
    const lk = k.toLowerCase();
    for (const key of Object.keys(h)) if (key.toLowerCase() === lk) return h[key] ?? null;
    return null;
  };
  const retryAfterRaw = get("retry-after");
  const resetHeader =
    get("anthropic-ratelimit-unified-reset") ||
    get("anthropic-ratelimit-unified-5h-reset") ||
    get("anthropic-ratelimit-requests-reset") ||
    get("anthropic-ratelimit-tokens-reset");
  const hasRateHeaders = Boolean(retryAfterRaw || resetHeader || get("anthropic-ratelimit-unified-status"));

  let message: string | null = null;
  const body = bodyText ?? "";
  try {
    const parsed = JSON.parse(body);
    message = parsed?.error?.message ?? parsed?.message ?? null;
  } catch {
    message = body ? body.slice(0, 200) : null;
  }

  const retryAfterSec = (() => {
    if (!retryAfterRaw) return null;
    const n = parseInt(retryAfterRaw, 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
  })();

  const quota = detectQuotaExhaustion(message);
  if (quota.exhausted) {
    return {
      kind: "quota-exhausted",
      retryAfterSec,
      resetsAt: quota.resetsAt,
      detail: `quota exhausted — account is capped${quota.resetsAt ? ` (resets ${quota.resetsAt})` : ""}`,
      message,
      hasRateHeaders,
    };
  }
  if (hasRateHeaders) {
    return {
      kind: "rate-limited",
      retryAfterSec,
      resetsAt: null,
      detail: `genuine rate limit${retryAfterSec != null ? ` — wait ${retryAfterSec}s` : ""}`,
      message,
      hasRateHeaders,
    };
  }
  return {
    kind: "spurious",
    retryAfterSec: null,
    resetsAt: null,
    detail: `spurious 429 soft-block (no rate-limit headers, body=${JSON.stringify(message ?? "")}) — NOT quota, NOT load; retry, do not rotate`,
    message,
    hasRateHeaders,
  };
}

// ── Token acquisition (per-slug, with rotation-safe refresh) ────────────────

/** Shape on disk of `~/.claude/accounts-keys/<slug>.credentials.json` —
 *  identical to the CLI's own `~/.claude/.credentials.json`. */
interface CredsFile {
  claudeAiOauth?: {
    accessToken?: string;
    refreshToken?: string;
    /** ms since epoch. */
    expiresAt?: number;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

const OAUTH_TOKEN_URL = "https://console.anthropic.com/v1/oauth/token";
const OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
/** Refresh this far ahead of expiry so a long turn never dies mid-flight. */
const REFRESH_MARGIN_MS = 5 * 60_000;

function credsPath(slug: string): string {
  return join(KEYS_DIR, `${slug}.credentials.json`);
}

function readCreds(slug: string): CredsFile | undefined {
  try {
    const raw = JSON.parse(readFileSync(credsPath(slug), "utf8"));
    return raw && typeof raw === "object" ? (raw as CredsFile) : undefined;
  } catch {
    return undefined;
  }
}

/** Atomic write that preserves the file's 0600 mode — a credential file must
 *  never widen because we rewrote it. */
function writeCreds(slug: string, data: CredsFile): void {
  const file = credsPath(slug);
  let mode = 0o600;
  try {
    mode = statSync(file).mode & 0o777;
  } catch {
    /* new file — 0600 is the right default */
  }
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  try {
    chmodSync(tmp, mode);
  } catch {
    /* best-effort */
  }
  renameSync(tmp, file);
}

/** In-flight refreshes, one per slug: concurrent spawns must never both spend
 *  the same refresh token (Anthropic ROTATES it — the loser's copy is dead). */
const refreshInFlight = new Map<string, Promise<string | undefined>>();

async function refreshToken(slug: string, refresh: string): Promise<string | undefined> {
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: OAUTH_CLIENT_ID,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    log.warn(`account-rotation: token refresh for ${slug} failed (HTTP ${res.status})`);
    return undefined;
  }
  const body = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!body?.access_token) return undefined;
  // PERSIST-FIRST, before the token is handed to any caller: Anthropic ROTATES
  // the refresh token, so the old one is already dead. If we returned the
  // access token and crashed (or raced) before writing, the account would be
  // stranded with a consumed refresh token and no way back.
  const current = readCreds(slug) ?? {};
  const oauth = { ...(current.claudeAiOauth ?? {}) };
  oauth.accessToken = body.access_token;
  if (body.refresh_token) oauth.refreshToken = body.refresh_token;
  if (typeof body.expires_in === "number") oauth.expiresAt = Date.now() + body.expires_in * 1000;
  writeCreds(slug, { ...current, claudeAiOauth: oauth });
  return body.access_token;
}

function storedOAuth(slug: string): CredsFile["claudeAiOauth"] {
  return readCreds(slug)?.claudeAiOauth;
}

/**
 * The token to INJECT for a spawn on `slug` — or undefined when the spawn
 * should just use the CLI's own credential file.
 *
 * The active slug deliberately returns undefined. Two reasons, both hard:
 *
 *  1. It is unnecessary. `~/.claude/.credentials.json` already IS the active
 *     account, and the `/api/agent-env` hop that runs immediately before this
 *     (aiops-env.ts) JIT-refreshes it server-side, persist-first.
 *  2. Refreshing it ourselves is DESTRUCTIVE. The AI Ops server's
 *     `mirrorActiveLive()` runs on every agent-env call and copies
 *     `~/.claude/.credentials.json` over `accounts-keys/<active>.credentials.json`
 *     whenever they differ. Our margin (5 min) is wider than the server's
 *     (60 s), so we would refresh first, write the rotated pair to the key
 *     file, and then have the server mirror the STALE live file back over it —
 *     leaving a consumed refresh token on disk and the account marked dead.
 *
 * Non-active slugs are ours alone: nothing else reads or mirrors those files,
 * so refreshing them is safe.
 */
export async function accessTokenFor(slug: string): Promise<string | undefined> {
  if (slug === activeSlug()) return undefined;
  const oauth = storedOAuth(slug);
  if (!oauth?.accessToken) return undefined;
  const expiresAt = typeof oauth.expiresAt === "number" ? oauth.expiresAt : 0;
  const stale = expiresAt > 0 && expiresAt - REFRESH_MARGIN_MS <= Date.now();
  if (!stale || !oauth.refreshToken) return oauth.accessToken;

  const pending = refreshInFlight.get(slug);
  if (pending) return (await pending) ?? oauth.accessToken;
  const p = refreshToken(slug, oauth.refreshToken)
    .catch((e: any) => {
      log.warn(`account-rotation: token refresh for ${slug} threw: ${e?.message ?? e}`);
      return undefined;
    })
    .finally(() => refreshInFlight.delete(slug));
  refreshInFlight.set(slug, p);
  // A failed refresh falls back to the stored token — it may still work, and an
  // honest 401 downstream beats refusing to spawn at all.
  return (await p) ?? oauth.accessToken;
}

/**
 * Read-only token for the /usage probe. For the active slug this NEVER
 * refreshes (same clobber hazard as above) — it reads whatever the server last
 * persisted, which the agent-env hop has just made fresh.
 */
async function probeToken(slug: string): Promise<string | undefined> {
  if (slug !== activeSlug()) return accessTokenFor(slug);
  return storedOAuth(slug)?.accessToken;
}

// ── Authoritative probe (on-demand only) ────────────────────────────────────

/*
 * Verified empirically against api.anthropic.com:
 *   GET /api/oauth/profile → { account:{email,…}, organization:{…} }
 *   GET /api/oauth/usage   → { five_hour:{utilization,resets_at},
 *                              seven_day:{…}, limits:[…] }
 * BOTH require Authorization: Bearer, anthropic-beta: oauth-2025-04-20, AND a
 * claude-code User-Agent — without the UA you land in an aggressively
 * rate-limited bucket. /usage rate-limits hard even then, so this is called
 * ON DEMAND only (after a cap notice). NEVER on an interval.
 */
const OAUTH_API = "https://api.anthropic.com/api/oauth";
const PROBE_HEADERS_BASE = {
  "anthropic-beta": "oauth-2025-04-20",
  "User-Agent": "claude-code/2.0.0",
};

interface UsageWindow {
  utilization: number | null;
  resetsAt: string | null;
}

function parseWindow(w: unknown): UsageWindow | null {
  if (!w || typeof w !== "object") return null;
  const o = w as { utilization?: unknown; resets_at?: unknown };
  return {
    utilization: typeof o.utilization === "number" ? o.utilization : null,
    resetsAt: typeof o.resets_at === "string" ? o.resets_at : null,
  };
}

export interface ProbeResult {
  /** The probe actually reached /usage and got a 200. */
  fresh: boolean;
  /** Server truth: is the account capped right now? Only meaningful if fresh. */
  capped: boolean;
  /** Server truth: is the MODEL-SCOPED (Fable) weekly window capped? Only
   *  meaningful if fresh; false when the plan doesn't report a scoped window. */
  fableCapped: boolean;
  /** ISO reset for the Fable window, when the server stated one. */
  fableResetsAt: string | null;
}

/**
 * Probe one account live and reconcile its hold against SERVER TRUTH (the
 * structured utilization numbers), not a parsed prose message. Capped when
 * EITHER window is fully used; the hold runs to the LATER of the two resets
 * (both must clear). A failed probe returns `fresh:false` and must NOT clear
 * an existing hold — that is what makes a transient network blip harmless.
 */
const PROBE_MISS: ProbeResult = { fresh: false, capped: false, fableCapped: false, fableResetsAt: null };

/**
 * The model-scoped weekly (Fable) window out of a /usage body. Two shapes:
 * legacy `seven_day_opus` ({utilization, resets_at}), and since ~Jul 2026 a
 * `limits[]` entry with kind "weekly_scoped" (scope.model.display_name =
 * "Fable", percent 0-100, resets_at when stated).
 */
function parseFableWindow(usage: any): { pct: number | null; resetsAt: string | null } {
  const legacy = usage?.seven_day_opus;
  if (legacy && typeof legacy.utilization === "number") {
    return {
      pct: legacy.utilization,
      resetsAt: typeof legacy.resets_at === "string" ? legacy.resets_at : null,
    };
  }
  if (Array.isArray(usage?.limits)) {
    const scoped = usage.limits.filter(
      (l: any) => l && l.kind === "weekly_scoped" && typeof l.percent === "number",
    );
    const pick = scoped.find((l: any) => l.scope?.model?.display_name === "Fable") ?? scoped[0];
    if (pick) {
      return {
        pct: pick.percent,
        resetsAt: typeof pick.resets_at === "string" ? pick.resets_at : null,
      };
    }
  }
  return { pct: null, resetsAt: null };
}

export async function probeAccount(slug: string): Promise<ProbeResult> {
  const token = await probeToken(slug);
  if (!token) return { ...PROBE_MISS };
  const headers = { ...PROBE_HEADERS_BASE, Authorization: `Bearer ${token}` };
  const get = async (path: string): Promise<{ status: number; json: any }> => {
    const r = await fetch(`${OAUTH_API}${path}`, { headers, signal: AbortSignal.timeout(10_000) });
    let json: any = null;
    try {
      json = await r.json();
    } catch {
      /* non-JSON body */
    }
    return { status: r.status, json };
  };
  try {
    // /profile is fetched alongside /usage purely so a revoked token surfaces
    // as an auth failure rather than a mystery empty usage body.
    const [profile, usage] = await Promise.all([get("/profile"), get("/usage")]);
    if (profile.status === 401 || profile.status === 403) {
      log.warn(`account-rotation: ${slug} token invalid or revoked (HTTP ${profile.status})`);
      return { ...PROBE_MISS };
    }
    if (usage.status !== 200) return { ...PROBE_MISS };

    const fiveHour = parseWindow(usage.json?.five_hour);
    const sevenDay = parseWindow(usage.json?.seven_day);
    const HOUR = 60 * 60 * 1000;
    const capReset = (w: UsageWindow | null): number | null =>
      w && w.utilization != null && w.utilization >= 100
        ? w.resetsAt
          ? Date.parse(w.resetsAt)
          : Date.now() + HOUR
        : null;
    const resets = [capReset(fiveHour), capReset(sevenDay)].filter(
      (n): n is number => n != null && !Number.isNaN(n),
    );
    const until = resets.length ? new Date(Math.max(...resets)).toISOString() : null;

    // Model-scoped (Fable) weekly window — its own hold, all-models untouched.
    // CACHE_CAP_PCT (99) not 100: the server reports 99.x as capped in practice.
    const fable = parseFableWindow(usage.json);
    const fableCapped = fable.pct != null && fable.pct >= CACHE_CAP_PCT;
    const fableUntil = fableCapped
      ? fable.resetsAt ?? new Date(Date.now() + HOUR).toISOString()
      : null;

    reconcileFromProbe(slug, until, fableUntil);
    return { fresh: true, capped: Boolean(until), fableCapped, fableResetsAt: fable.resetsAt };
  } catch {
    return { ...PROBE_MISS };
  }
}

// ── Selection policy ────────────────────────────────────────────────────────

/**
 * Pick the slug this spawn should run on:
 *   1. the preferred account (session pin, else the active pointer) while healthy
 *   2. any other healthy account, registry order
 *   3. the account whose hold expires soonest — ride the closest reset rather
 *      than refuse to run
 */
export function chooseSlug(
  preferred: string | undefined,
  window: RequiredWindow = "all",
): string | undefined {
  const slugs = listSlugs();
  if (!slugs.length) return preferred;
  const want = preferred && slugs.includes(preferred) ? preferred : activeSlug();
  if (want && slugs.includes(want) && isHealthy(want, window)) return want;
  const healthy = slugs.find((s) => isHealthy(s, window));
  if (healthy) return healthy;
  return [...slugs].sort((a, b) => heldUntil(a) - heldUntil(b))[0];
}

/** The next healthy account (for the required window) that is NOT one we have
 *  already tried this turn. */
export function nextHealthySlug(
  tried: ReadonlySet<string>,
  window: RequiredWindow = "all",
): string | undefined {
  return listSlugs().find((s) => !tried.has(s) && isHealthy(s, window));
}

/**
 * Honest one-liner for the chat when every account is capped. Local time,
 * because Mark reads this on a phone in Asia/Bangkok — a UTC instant would
 * make him do the arithmetic.
 */
export function allCappedMessage(): string {
  const holds = listSlugs()
    .map((s) => heldUntil(s))
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  if (!holds.length) return "All Claude accounts are capped right now — try again shortly.";
  const when = new Date(holds[0]!).toLocaleString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    day: "2-digit",
    month: "short",
    timeZone: "Asia/Bangkok",
  });
  return `All Claude accounts are capped right now. The first one frees up at ${when} (Bangkok).`;
}

/** Local-time formatter shared by the option messages (Mark reads on a phone
 *  in Asia/Bangkok). */
function bkk(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return new Date(t).toLocaleString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    day: "2-digit",
    month: "short",
    timeZone: "Asia/Bangkok",
  });
}

/**
 * Last-resort reply when the Fable window is capped on every account AND the
 * Opus 5 fallback could not produce an answer: actionable options, never the
 * raw provider notice. Built from the AI Ops usage cache when fresh, from the
 * bridge's own holds otherwise. Deliberately avoids the QUOTA_PATTERNS
 * phrasings so it can never re-trigger detection on itself.
 */
export function capOptionsMessage(): string {
  const lines: string[] = ["⚠️ Claude's Fable window is used up on every account right now."];
  const rows = readUsageCache();
  if (rows.length) {
    for (const r of rows) {
      const bits: string[] = [];
      if (typeof r.weeklyOpusPct === "number") bits.push(`Fable ${r.weeklyOpusPct}%`);
      if (typeof r.weeklyPct === "number") bits.push(`weekly ${r.weeklyPct}%`);
      const reset = bkk(r.resets?.weekly);
      lines.push(
        `• ${r.slug}${r.active ? " (active)" : ""}: ${bits.join(" · ") || "no data"}` +
          (reset ? ` — weekly resets ${reset} (Bangkok)` : ""),
      );
    }
  } else {
    for (const s of listSlugs()) {
      const hold = Math.max(heldUntil(s), fableHeldUntil(s));
      lines.push(`• ${s}: ${hold ? `capped until ${bkk(new Date(hold).toISOString())} (Bangkok)` : "state unknown"}`);
    }
  }
  lines.push("Options: wait for the earliest reset above, or reply /use codex to switch provider for this chat.");
  return lines.join("\n");
}

/** Test/diagnostic hook: drop the in-memory health cache. */
export function _resetHealthCacheForTests(): void {
  healthCache = undefined;
}

/** True when the account store looks usable at all (registry + keys dir). */
export function storeAvailable(): boolean {
  return existsSync(ACCOUNTS_FILE) && existsSync(KEYS_DIR);
}
