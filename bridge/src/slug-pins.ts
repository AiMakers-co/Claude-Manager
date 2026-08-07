import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { config } from "./config.js";
import { log } from "./logger.js";

/**
 * Session → account-slug pins (Phase 3 of the bridge merge plan: resume
 * affinity, risk #1 in the plan's register).
 *
 * Problem killed: a chat session born on account A leaves its conversation
 * jsonl inside A's `projects/` dir. If the active account is switched to B
 * between turns, the next `--resume` would resolve B's config dir, miss the
 * session, and either fork the conversation or fail. The fix: remember which
 * slug each session id was BORN on, and pin every resume of that session back
 * to the same slug via `resolveSpawnEnv({ pinnedSlug })`.
 *
 * Shape on disk (`data/slug-pins.json`): { "pins": { "<sessionId>":
 * { "slug": "<account-slug>", "ts": <ms> } } }. The map is bounded — oldest
 * pins fall off past MAX_PINS — and every mutation is an atomic
 * tmp-file + rename, same as the rest of the data dir. All functions are
 * best-effort and never throw: a broken pins file degrades to "no pin",
 * which is exactly today's behavior (resume follows the active pointer).
 */

const MAX_PINS = 500;

interface PinEntry {
  slug: string;
  ts: number;
}

/** Default pins file — lives beside chats.json in the bridge data dir. */
function defaultFile(): string {
  return join(resolve(config.authDir, "..", "data"), "slug-pins.json");
}

/** One in-memory cache per backing file (tests use temp files). */
const caches = new Map<string, Map<string, PinEntry>>();

function load(file: string): Map<string, PinEntry> {
  const cached = caches.get(file);
  if (cached) return cached;
  const map = new Map<string, PinEntry>();
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const pins = raw && typeof raw === "object" ? raw.pins : undefined;
    if (pins && typeof pins === "object") {
      for (const [id, v] of Object.entries(pins as Record<string, unknown>)) {
        const e = v as Partial<PinEntry> | null;
        if (e && typeof e.slug === "string" && e.slug) {
          map.set(id, { slug: e.slug, ts: typeof e.ts === "number" ? e.ts : 0 });
        }
      }
    }
  } catch {
    /* missing or corrupt file — start empty (no pin = active pointer) */
  }
  caches.set(file, map);
  return map;
}

function persist(file: string, map: Map<string, PinEntry>): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const pins: Record<string, PinEntry> = {};
    for (const [id, e] of map) pins[id] = e;
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ pins }), "utf8");
    renameSync(tmp, file);
  } catch (e: any) {
    // Best-effort: a failed persist only loses affinity across restarts.
    log.warn(`slug-pins: could not persist ${file}: ${e?.message ?? e}`);
  }
}

/** The slug a session id was born on, if we recorded one. */
export function pinnedSlugFor(sessionId: string | undefined, file = defaultFile()): string | undefined {
  if (!sessionId) return undefined;
  return load(file).get(sessionId)?.slug;
}

/**
 * Record (or refresh) the slug a session id is running on. Claude Code hands
 * back a session id on EVERY run (including resumed ones), so callers record
 * each result's id — the whole conversation chain stays pinned to its birth
 * account. Bounded: oldest entries are evicted past MAX_PINS.
 */
export function recordSessionSlug(sessionId: string, slug: string, file = defaultFile()): void {
  if (!sessionId || !slug) return;
  const map = load(file);
  map.delete(sessionId); // re-insert to refresh recency ordering
  map.set(sessionId, { slug, ts: Date.now() });
  while (map.size > MAX_PINS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  persist(file, map);
}

/**
 * Forget a pin — used when the pinned account no longer resolves (deleted /
 * dead slug): the resume falls back to the active pointer once, and the next
 * result re-pins to whatever account actually served it.
 */
export function dropPin(sessionId: string | undefined, file = defaultFile()): void {
  if (!sessionId) return;
  const map = load(file);
  if (map.delete(sessionId)) persist(file, map);
}

/** Test hook: drop the in-memory cache for a file (forces a re-read). */
export function _resetPinCacheForTests(file?: string): void {
  if (file) caches.delete(file);
  else caches.clear();
}
