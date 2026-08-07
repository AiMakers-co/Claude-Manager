import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { config } from "./config.js";
import { log } from "./logger.js";

/**
 * Persisted map: per-task outbox dir (absolute path) -> the conversation that
 * requested the task. Task dir names are random and were never recorded
 * anywhere, so a file written into the dir AFTER the task's own delivery pass
 * (a background job briefed with the old path, a slow external writer) had no
 * way back to its chat and stranded silently. The stranded-outbox sweep in
 * index.ts uses this map to route late files to the requesting conversation —
 * surviving restarts, hence a file and not an in-memory map.
 *
 * Entries are cheap and never block anything: recorded at task start and kept
 * until age pruning, so even a SECOND late batch to the same dir still routes
 * to the requesting chat. A stale entry for a long-gone dir is harmless — the
 * sweep only consults it when a dir with that exact random name exists.
 */

interface OwnerEntry {
  remoteJid: string;
  ts: number;
}

interface OwnersFile {
  version: 1;
  owners: Record<string, OwnerEntry>;
}

const ownersFile = resolve(config.authDir, "..", "data", "outbox-owners.json");

/** Entries older than this are pruned on every persist. */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

let state: OwnersFile | undefined;

function load(): OwnersFile {
  if (state) return state;
  const empty: OwnersFile = { version: 1, owners: {} };
  try {
    const parsed = JSON.parse(readFileSync(ownersFile, "utf8"));
    if (parsed?.version === 1 && parsed.owners && typeof parsed.owners === "object") {
      const owners: Record<string, OwnerEntry> = {};
      for (const [dir, e] of Object.entries<any>(parsed.owners)) {
        if (e && typeof e.remoteJid === "string" && typeof e.ts === "number") {
          owners[dir] = { remoteJid: e.remoteJid, ts: e.ts };
        }
      }
      state = { version: 1, owners };
      return state;
    }
  } catch {
    /* absent or unreadable — start empty */
  }
  state = empty;
  return state;
}

function persist(): void {
  const s = load();
  const cutoff = Date.now() - MAX_AGE_MS;
  for (const [dir, e] of Object.entries(s.owners)) {
    if (e.ts < cutoff) delete s.owners[dir];
  }
  try {
    mkdirSync(dirname(ownersFile), { recursive: true });
    const tmp = `${ownersFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(s), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, ownersFile);
  } catch (e: any) {
    // Delivery still works this run (sweep also checks in-memory state);
    // only restart survival is degraded.
    log.warn(`Could not persist outbox owners: ${e?.message ?? e}`);
  }
}

/** Remember which conversation a per-task outbox dir belongs to. */
export function recordOutboxOwner(dir: string, remoteJid: string): void {
  load().owners[dir] = { remoteJid, ts: Date.now() };
  persist();
}

/** The requesting conversation for a task outbox dir, if still known. */
export function getOutboxOwner(dir: string): string | undefined {
  return load().owners[dir]?.remoteJid;
}

/** Drop a dir's entry once its files are delivered (or parked with a notice). */
export function releaseOutboxOwner(dir: string): void {
  const s = load();
  if (s.owners[dir]) {
    delete s.owners[dir];
    persist();
  }
}
