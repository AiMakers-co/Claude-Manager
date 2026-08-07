import type { MentionRoute } from "./mentions.js";

/**
 * Per-chat sticky/approval settings and the small numbered-menu machinery
 * shared by the first-task prompt (Change 2) and /settings (Change 3). Kept as
 * pure functions so the policy is unit-testable away from index.ts's socket
 * plumbing; index.ts owns the ChatState mutation + persistence.
 */

export type StickySetting = "on" | "off";

/** A menu awaiting a bare-number reply in one chat (in-memory, TTL-bounded). */
export interface PendingMenu {
  /** first-task = the one-time sticky prompt; settings = the /settings menu. */
  kind: "first-task" | "settings";
  /** Call-sign route the choice applies to (session reset, sticky window). */
  route: MentionRoute;
  /** Highest valid option number (2 for first-task, 7 for /settings). */
  max: number;
  /** Unix ms after which the menu is stale and a stray number is ignored. */
  expiresAt: number;
}

/** How long a shown menu keeps consuming a bare-number reply. */
export const MENU_TTL_MS = 5 * 60_000;

/** Anything holding a pending menu (a ChatState in practice). */
export interface MenuHolder {
  pendingMenu?: PendingMenu;
}

/**
 * Retire any armed menu when a NON-ephemeral agent reply is sent to the chat:
 * the agent's own "next?" menu (house style) supersedes ours, so a bare-number
 * answer meant for the agent can never be stolen (or silently flip sticky).
 * The ephemeral "On it…" ack / progress lines do NOT call this, so a freshly
 * armed first-task prompt survives them and is retired only by the real reply.
 */
export function retireMenu(chat: MenuHolder | undefined): void {
  if (chat?.pendingMenu) delete chat.pendingMenu;
}

/**
 * Effective sticky for a chat: a stored per-chat override wins; otherwise the
 * default is ON in the self-chat and OFF everywhere else (Change 2 — other
 * chats require an explicit call sign each message until the user opts in).
 */
export function effectiveSticky(sticky: StickySetting | undefined, _isSelfChat: boolean): boolean {
  // Mark, 2026-07-24: the pattern NEVER changes — call sign required every
  // time, in every chat (self-chat included). The ONLY exception is an
  // explicit per-chat "on" set from the computer (dashboard) or /settings.
  return sticky === "on";
}

/**
 * Effective sliding-window minutes: a positive per-chat override wins (clamped
 * to the same 7-day ceiling as the global config), else the config default.
 */
export function effectiveWindowMinutes(
  windowMinutes: number | undefined,
  defaultMinutes: number,
): number {
  if (typeof windowMinutes === "number" && Number.isFinite(windowMinutes) && windowMinutes > 0) {
    return Math.min(windowMinutes, 10_080);
  }
  return defaultMinutes;
}

/** A persisted window override is valid only as a positive, in-range number. */
export function sanitizeWindowMinutes(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.min(raw, 10_080);
}

/** Parse a message body as a bare menu number (exact digits only, no words). */
export function parseMenuNumber(raw: string): number | undefined {
  const m = /^\s*(\d+)\s*$/.exec(raw);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isInteger(n) ? n : undefined;
}

export type MenuVerdict =
  | { action: "consume"; choice: number }
  | { action: "expire" }
  | { action: "clear" };

/**
 * Decide what a pending menu does with the next message in its chat. Only a
 * fromMe message that is EXACTLY a bare in-range number is consumed; the 5-min
 * TTL expires it; anything else clears it so a stray "1" typed to a client
 * later is never swallowed.
 */
export function evaluateMenu(
  menu: Pick<PendingMenu, "max" | "expiresAt">,
  opts: { fromMe: boolean; raw: string; now: number; stripped?: string },
): MenuVerdict {
  if (opts.now >= menu.expiresAt) return { action: "expire" };
  // Accept the number bare OR with the call sign ("@computer 2"): in a
  // sticky-off chat the menu itself teaches "@computer each time", so users
  // predictably prefix their answer (Mark, 2026-07-24 — the "2" ran as an
  // agent task and the menu silently died). `stripped` is the message with
  // any mention token removed; it must still be EXACTLY a number.
  const choice = parseMenuNumber(opts.raw) ??
    (opts.stripped !== undefined && opts.stripped !== opts.raw
      ? parseMenuNumber(opts.stripped)
      : undefined);
  if (opts.fromMe && choice !== undefined && choice >= 1 && choice <= menu.max) {
    return { action: "consume", choice };
  }
  return { action: "clear" };
}

/**
 * Natural-language settings request: the stripped instruction must be NOTHING
 * BUT a settings ask — "settings", "config", "show me the settings", "open
 * chat settings please" — and ONLY when an explicit call sign was present
 * ("@computer show settings"). A bare "settings" with no call sign is a
 * legitimate answer to an agent's question ("Which page — settings or
 * billing?" -> "settings") and must go to the agent, never open the menu.
 * A longer sentence containing the word ("update the settings page in my
 * app") is a real task and never matches — the regex is full-string anchored.
 */
export function isSettingsRequest(instruction: string, hasExplicitMatch: boolean): boolean {
  if (!hasExplicitMatch) return false;
  return /^(?:(?:show|open|view|see)\s+)?(?:me\s+)?(?:the\s+|my\s+)?(?:chat\s+)?(?:settings|config(?:uration)?|options)\s*(?:please)?\s*\??$/i.test(
    instruction.trim(),
  );
}
