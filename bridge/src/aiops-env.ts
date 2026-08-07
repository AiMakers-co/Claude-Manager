import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { config } from "./config.js";

/**
 * Per-spawn credential-env resolution against the AI Ops control plane
 * (Phase 0b of the bridge merge plan).
 *
 * Problem killed: the bridge used to spawn agent CLIs with boot-time
 * `process.env`, so a login/account-switch done anywhere else landed in a
 * credential store the bridge never saw until restart. Now every spawn
 * resolves its env fresh, via a 150ms-timeout fallback chain:
 *
 *   1. GET {AIOPS_URL}/api/agent-env — the control plane answers with the
 *      active (or pinned) account's config dir, refreshing the OAuth token
 *      just-in-time. A `status: "dead"` answer still returns the dir: the
 *      pointer stays authoritative, the failure surfaces honestly downstream.
 *   2. Read the `~/.claude-accounts/active` pointer file directly (server
 *      down; only the server ever writes the pointer, so it is still
 *      authoritative).
 *   3. Plain ambient env (AI Ops absent entirely — the bridge is a public
 *      repo and must work standalone with a stock `~/.claude`).
 *
 * Every spawn is additionally stamped with process markers so the control
 * plane's migrate/terminate sweeps can EXCLUDE bridge-owned PIDs (kill
 * semantics stay exclusively with the bridge):
 *   AIOPS_SOURCE=whatsapp · AIOPS_MANAGED=bridge · AIOPS_LABEL=<chat name>
 *
 * OS-neutral by design: pointer file + loopback REST only — nothing
 * launchctl/keychain-shaped, so this ports to Linux/systemd untouched.
 */

export interface SpawnEnvOpts {
  /**
   * Pin resolution to a specific account slug instead of the active pointer
   * (resume affinity — a session born on an account stays on it). Threaded
   * now so the contract doesn't fossilize; chat-level pinning lands Phase 3.
   */
  pinnedSlug?: string;
  /** Human-readable origin (chat name) stamped as AIOPS_LABEL. */
  label?: string;
}

/** Budget for the control-plane hop — a spawn must never wait on AI Ops. */
const RESOLVE_TIMEOUT_MS = 150;

/** resolveSpawnEnvDetailed's answer: the env plus WHICH slug actually served
 *  it (undefined on the plain-ambient fallback). Callers use the slug for
 *  session→account pinning (src/slug-pins.ts). */
export interface ResolvedSpawnEnv {
  env: NodeJS.ProcessEnv;
  slug?: string;
}

/** Env var names the control plane may legitimately hand us, per provider. */
const MANAGED_ENV_KEYS: Record<string, ReadonlySet<string>> = {
  claude: new Set(["CLAUDE_CONFIG_DIR"]),
  codex: new Set(["CODEX_HOME"]),
};

/** Step 1: ask the control plane (fresh JIT-refreshed token). */
async function fromControlPlane(
  provider: string,
  pinnedSlug: string | undefined,
  allowedKeys: ReadonlySet<string>,
): Promise<{ env: Record<string, string>; slug?: string } | undefined> {
  const url = new URL("/api/agent-env", config.aiopsUrl);
  url.searchParams.set("provider", provider);
  if (pinnedSlug) url.searchParams.set("slug", pinnedSlug);
  const res = await fetch(url, { signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS) });
  if (!res.ok) return undefined; // 404 unresolvable slug / 400 — fail over
  const body = (await res.json()) as {
    status?: string;
    slug?: string;
    env?: Record<string, unknown>;
  };
  if (!body || typeof body !== "object" || !body.env || typeof body.env !== "object") {
    return undefined;
  }
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(body.env)) {
    if (allowedKeys.has(k) && typeof v === "string" && v) env[k] = v;
  }
  if (Object.keys(env).length === 0) return undefined;
  if (body.status === "dead") {
    // Honest failure beats a silent wrong-account fallback: the dir is still
    // the authoritative one, its token just needs a re-login (any surface).
    console.warn(
      `aiops-env: control plane reports the resolved ${provider} account as dead — spawning anyway (re-login via AI Ops heals it).`,
    );
  }
  return { env, slug: typeof body.slug === "string" && body.slug ? body.slug : undefined };
}

/** Step 2: derive the config dir from the pointer file (server down). */
function fromPointerFile(
  provider: string,
  pinnedSlug: string | undefined,
): { env: Record<string, string>; slug: string } | undefined {
  // Codex has one shared home (~/.codex) — nothing to derive without the server.
  if (provider !== "claude") return undefined;
  const accountsDir = join(homedir(), ".claude-accounts");
  let slug = pinnedSlug?.trim() ?? "";
  if (!slug) {
    try {
      slug = readFileSync(join(accountsDir, "active"), "utf8").trim();
    } catch {
      return undefined; // no pointer — step 3 (plain ambient env)
    }
  }
  // The slug names a directory; refuse anything path-shaped.
  if (!slug || slug.includes("/") || slug.includes("\\") || slug.includes("..")) {
    return undefined;
  }
  const dir = join(accountsDir, slug);
  // A pinned-but-deleted slug (or a stale pointer) must not fabricate a
  // nonexistent config dir — fail over honestly instead.
  if (!existsSync(dir)) return undefined;
  return { env: { CLAUDE_CONFIG_DIR: dir }, slug };
}

/**
 * Build the full env for one agent-CLI spawn. Always returns quickly
 * (RESOLVE_TIMEOUT_MS bounds the only network hop) and never throws — the
 * worst case is today's behavior (ambient process.env) plus the markers.
 */
export async function resolveSpawnEnv(
  provider: string,
  opts: SpawnEnvOpts = {},
): Promise<NodeJS.ProcessEnv> {
  return (await resolveSpawnEnvDetailed(provider, opts)).env;
}

/**
 * Like resolveSpawnEnv, but also reports WHICH account slug served the
 * resolution — the input to session→slug pinning (resume affinity, Phase 3).
 * `slug` is undefined on the plain-ambient fallback: nothing to pin, the
 * spawn behaves exactly as a standalone clone.
 */
export async function resolveSpawnEnvDetailed(
  provider: string,
  opts: SpawnEnvOpts = {},
): Promise<ResolvedSpawnEnv> {
  const markers: Record<string, string> = {
    AIOPS_SOURCE: "whatsapp",
    AIOPS_MANAGED: "bridge",
    ...(opts.label ? { AIOPS_LABEL: opts.label } : {}),
  };
  let resolved: { env: Record<string, string>; slug?: string } | undefined;
  const allowedKeys = MANAGED_ENV_KEYS[provider];
  if (config.aiopsEnable && allowedKeys) {
    try {
      resolved = await fromControlPlane(provider, opts.pinnedSlug, allowedKeys);
    } catch {
      /* timeout / connection refused / bad JSON — fall through the chain */
    }
    if (!resolved) resolved = fromPointerFile(provider, opts.pinnedSlug);
  }
  return {
    env: { ...process.env, ...(resolved?.env ?? {}), ...markers },
    slug: resolved?.slug,
  };
}
