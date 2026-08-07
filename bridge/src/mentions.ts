export interface MentionRoute {
  trigger: string;
  provider: string;
  /** Per-call-sign model override. Undefined uses the provider default. */
  model?: string;
}

export interface MentionMatch extends MentionRoute {
  /** Character offset where the trigger itself begins. */
  idx: number;
}

export type MentionRouteParseResult =
  | { route: MentionRoute }
  | {
      error: "missing-provider" | "empty-trigger" | "unknown-provider";
      provider?: string;
    };

/**
 * Parse one `trigger:provider[:model]` route while retaining the legacy
 * `trigger:provider` form. Triggers may contain colons; model identifiers may
 * too. A known provider token separates the trigger from the optional model.
 */
export function parseMentionRouteEntry(
  entry: string,
  knownProviders: ReadonlySet<string>,
): MentionRouteParseResult {
  const raw = entry.trim();
  const parts = raw.split(":");
  if (parts.length < 2) return { error: "missing-provider" };

  const providerAt = (idx: number): string => parts[idx]?.trim().toLowerCase() ?? "";
  let providerIdx = -1;

  // Prefer the penultimate token when it is a provider: that is the explicit
  // trigger:provider:model form, including a model whose name matches another
  // provider. Otherwise preserve the old final-token provider parsing. A
  // right-to-left scan additionally permits model identifiers containing `:`.
  if (parts.length >= 3 && knownProviders.has(providerAt(parts.length - 2))) {
    providerIdx = parts.length - 2;
  } else if (knownProviders.has(providerAt(parts.length - 1))) {
    providerIdx = parts.length - 1;
  } else {
    for (let i = parts.length - 2; i >= 1; i--) {
      if (knownProviders.has(providerAt(i))) {
        providerIdx = i;
        break;
      }
    }
  }

  if (providerIdx < 0) {
    // For a three-field-looking entry, report the middle token as the likely
    // provider; for the legacy form, report the final token.
    const candidateIdx = parts.length >= 3 ? parts.length - 2 : parts.length - 1;
    const provider = providerAt(candidateIdx);
    return provider
      ? { error: "unknown-provider", provider }
      : { error: "missing-provider" };
  }

  const trigger = parts.slice(0, providerIdx).join(":").trim();
  if (!trigger) return { error: "empty-trigger" };
  const provider = providerAt(providerIdx);
  const model = parts.slice(providerIdx + 1).join(":").trim();
  return { route: { trigger, provider, ...(model ? { model } : {}) } };
}

/**
 * Stable persisted session key for a route: the PROVIDER name alone. One chat
 * keeps exactly ONE session per provider — the mention lane ("@computer") and
 * the plain lane in a monitored command group share it, so a bare follow-up
 * ("1") lands in the conversation the call sign started instead of a stale
 * parallel session (the 2026-07-23 split-session routing bug). Distinct
 * providers ("@codex") still keep their own sessions.
 */
export function mentionSessionKey(route: Pick<MentionRoute, "provider">): string {
  return route.provider.trim().toLowerCase();
}

/** Legacy call-sign-scoped session/lane key: "mention:<provider>:<trigger>". */
const LEGACY_MENTION_KEY = /^mention:([^:]+):([\s\S]+)$/;

/** Trigger preferred when several legacy call-sign sessions exist for one provider. */
const PREFERRED_LEGACY_TRIGGER = "@computer";

/**
 * One-off migration of a chat's persisted state from legacy call-sign-scoped
 * keys ("mention:<provider>:<trigger>") to provider-only keys. The mention
 * session WINS over an existing provider-keyed one — the plain lane is
 * exactly the stale side of the split this migration removes. With several
 * mention keys for one provider, "@computer" wins; otherwise the first key
 * in sorted order (last use is not tracked). Lane generations merge into the
 * provider lane by max, so a reset issued under either legacy lane still
 * invalidates its recovered turns. Returns true when anything changed.
 */
export function migrateLegacySessionKeys(
  sessions: Record<string, string>,
  laneGenerations?: Record<string, number>,
): boolean {
  let changed = false;
  const byProvider = new Map<string, Array<{ key: string; trigger: string }>>();
  for (const key of Object.keys(sessions)) {
    const m = LEGACY_MENTION_KEY.exec(key);
    if (!m) continue;
    const provider = m[1].toLowerCase();
    const list = byProvider.get(provider) ?? [];
    list.push({ key, trigger: m[2] });
    byProvider.set(provider, list);
  }
  for (const [provider, entries] of byProvider) {
    entries.sort((a, b) => a.key.localeCompare(b.key));
    const winner = entries.find((e) => e.trigger === PREFERRED_LEGACY_TRIGGER) ?? entries[0];
    sessions[provider] = sessions[winner.key];
    for (const e of entries) delete sessions[e.key];
    changed = true;
  }
  if (laneGenerations) {
    for (const [laneId, generation] of Object.entries(laneGenerations)) {
      const m = LEGACY_MENTION_KEY.exec(laneId);
      if (!m) continue;
      const provider = m[1].toLowerCase();
      laneGenerations[provider] = Math.max(laneGenerations[provider] ?? 0, generation);
      delete laneGenerations[laneId];
      changed = true;
    }
  }
  return changed;
}

export interface ClaimedMentionSession {
  key: string;
  sessionId?: string;
  /** True when a legacy call-sign-scoped session was migrated to the provider key. */
  migratedLegacy: boolean;
}

/** Read the provider session for a route. */
export function getMentionSession(
  sessions: Record<string, string>,
  route: Pick<MentionRoute, "provider">,
): ClaimedMentionSession {
  const key = mentionSessionKey(route);
  return {
    key,
    sessionId: sessions[key],
    migratedLegacy: false,
  };
}

/**
 * Select the provider session, claiming any leftover legacy call-sign-scoped
 * session on first use. Belt-and-braces: the load-time migration in index.ts
 * normally leaves none behind, but a sessions map written by an older build
 * mid-flight must still converge instead of resurrecting the split.
 */
export function claimMentionSession(
  sessions: Record<string, string>,
  route: Pick<MentionRoute, "provider">,
): ClaimedMentionSession {
  const current = getMentionSession(sessions, route);
  if (current.sessionId) return current;

  const migrated = migrateLegacySessionKeys(sessions);
  if (!migrated) return current;
  return { key: current.key, sessionId: sessions[current.key], migratedLegacy: true };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Find a configured provider trigger as a standalone token. */
export function matchMention(
  raw: string,
  routes: MentionRoute[],
  options: { leadingOnly?: boolean } = {},
): MentionMatch | undefined {
  // Longest first so a shorter trigger cannot shadow an overlapping one.
  for (const route of [...routes].sort((a, b) => b.trigger.length - a.trigger.length)) {
    const start = options.leadingOnly ? "^(\\s*)" : "(^|\\s)";
    const re = new RegExp(`${start}${escapeRegex(route.trigger)}(?=\\s|$|[:;,.!?](?:\\s|$))`, "i");
    const match = re.exec(raw);
    if (match) {
      return {
        ...route,
        idx: match.index + match[1].length,
      };
    }
  }
  return undefined;
}

/**
 * Remove a matched provider selector without dropping the task text around it.
 * Used by dedicated groups, where the whole message remains the instruction.
 */
export function stripMentionToken(raw: string, match: MentionMatch): string {
  const before = raw.slice(0, match.idx).trimEnd();
  const after = raw
    .slice(match.idx + match.trigger.length)
    .replace(/^[:,.!?\s]+/, "")
    .trimStart();
  return [before, after].filter(Boolean).join(" ").trim();
}
