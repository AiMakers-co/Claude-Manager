# LANES.md — parallel work lanes in this repo

Two AI lanes work this repo concurrently. Neither lane edits the other's files.

## Merge lane (branch `aiops-merge`) — AI Ops integration

Owns: `src/aiops-env.ts`, `src/aiops-client.ts`, `src/slug-pins.ts`,
`src/outbox-policy.ts`, `src/providers.ts` (spawn-env/pinning block),
`src/api.ts` (single-instance guard + registration kickoff), `src/config.ts`
AIOPS keys, and the matching tests.

Shipped on `aiops-merge` (Phase 0b commit `0190abf`, then Phase 3):

- **Phase 0b** — per-spawn credential env via the AI Ops control plane
  (`resolveSpawnEnv`, 150ms fallback chain), AIOPS_* process markers.
- **Phase 3** (this commit):
  - `src/aiops-client.ts` — the bridge registers itself with the control
    plane (`POST /api/services/register`) once the control API is listening,
    then heartbeat-upserts every 5 min (60s retry while the server is away).
    Token never crosses the wire — `api.tokenRef: "env:WA_API_TOKEN"` only.
  - **Slug pinning** (`src/slug-pins.ts` + `providers.ts`): every run result's
    `sessionId` is pinned to the account slug that served the spawn
    (`data/slug-pins.json`, bounded at 500, atomic writes); every `--resume`
    resolves through its pin, so an account switch between turns can't fork
    or lose a conversation. Dead pin → falls back to the active account once,
    pin dropped, next result re-pins. NOTE: pins deliberately live in their
    own file, NOT `chats.json` — `store.ts` belongs to the chat-settings lane.
  - **Single-instance guard** (`src/api.ts`): `EADDRINUSE` on the control API
    port = another daemon is live → log + exit(1). Defense in depth against
    double-daemon Baileys 440s.
  - **Outbox policy** (`src/outbox-policy.ts`): pure decision layer for
    blind-spot #3 — notch-originated turns must never flush outbox files to
    third-party chats (self-chat only; unknown self-chat = HOLD). Fully
    tested; **not yet consumed** — see the handoff below.

## Chat-settings lane (uncommitted on `main`) — per-chat settings & message paths

Owns: `src/chat-settings.ts`, `src/conversation-mode.ts`, `src/store.ts`,
`src/ui.ts`, and the in-flight `src/index.ts` changes (message-handling paths),
plus their tests. The merge lane never stages, edits, or commits these.

## Handoff — remaining diff for the chat-settings lane (Phase 3 absorption)

The merge lane deliberately made **zero `index.ts` edits**, so your rebase is
conflict-free. When you commit your work and absorb `aiops-merge`, please wire:

1. **`deliverTaskOutbox` consumes `outboxFileTarget`** (src/index.ts ~line 300).
   Add `turnOrigin?: TurnOrigin` (from `./outbox-policy.js`) to its opts and to
   whatever turn/guard struct reaches it. Replace the two target choices:
   - mention branch: `const fileTarget = remoteJid;` →
     ```ts
     const selfJid = currentSock?.user?.id ? jidNormalizedUser(currentSock.user.id) : undefined;
     const d = outboxFileTarget({ mode, requestJid: remoteJid, selfJid, turnOrigin });
     const fileTarget = d.target; // undefined ⇒ orphanTaskOutbox (hold)
     if (d.redirected) /* note in bridgeReply that files went to self-chat */;
     ```
   - group branch: same call with `mode: "group"` (notch-origin redirects
     out of the group too).
   Today every turn is socket-born → pass nothing / `"whatsapp"`; behavior is
   byte-identical. The AI Ops server keeps its 409 on
   `/api/live/:sid/respond` for bridge-tagged sessions UNTIL this lands —
   lifting the 409 is gated on this wiring.
2. **Any future injected-turn path must stamp its origin** (`AIOPS_TURN_ORIGIN`
   → `parseTurnOrigin`) — never default an injected turn to "whatsapp".
3. **`opts.label` on provider.run call sites** (both run closures + jobs):
   pass the chat name so spawned CLIs carry `AIOPS_LABEL` and show up tagged
   in the notch/Live tab. Optional field, safe to add incrementally.
4. **Session-reset outbox redirect** (plan Phase 3, second half of the rule):
   when a chat session resets onto a NEW slug (e.g. `resetSession` after a
   dead pin, or `/new` while files are pending), pending outbox files should
   redirect to self-chat rather than the chat. This lives in your reset paths;
   `outboxFileTarget` + `orphanTaskOutbox` give you the pieces.

Questions → the AI Ops merge-lane plan kept alongside the server repo.

---
## Post-deploy note (2026-07-19, merge lane)

The binary deployed at 23:31 (Phase 0b) was built from the WORKING TREE and
therefore accidentally included this lane's then-uncommitted chat-settings
WIP (/settings command, sticky-settings, anywhere-match triggers were live in
production for ~26 min). The 23:58 Phase-3 deploy was built from the clean
`aiops-merge` branch (committed code only), so those WIP features are OUT of
production again until the chat-settings lane commits and a build ships from
a committed state. Data files any WIP wrote (e.g. chat-settings state) were
left untouched. Build deploys from committed SHAs only, please.

---
# LANES.md — parallel work lanes in this repo

Two AI lanes work this repo concurrently. Neither lane edits the other's files.

## Merge lane (branch `aiops-merge`) — AI Ops integration

Owns: `src/aiops-env.ts`, `src/aiops-client.ts`, `src/slug-pins.ts`,
`src/outbox-policy.ts`, `src/providers.ts` (spawn-env/pinning block),
`src/api.ts` (single-instance guard + registration kickoff), `src/config.ts`
AIOPS keys, and the matching tests.

Shipped on `aiops-merge` (Phase 0b commit `0190abf`, then Phase 3):

- **Phase 0b** — per-spawn credential env via the AI Ops control plane
  (`resolveSpawnEnv`, 150ms fallback chain), AIOPS_* process markers.
- **Phase 3** (this commit):
  - `src/aiops-client.ts` — the bridge registers itself with the control
    plane (`POST /api/services/register`) once the control API is listening,
    then heartbeat-upserts every 5 min (60s retry while the server is away).
    Token never crosses the wire — `api.tokenRef: "env:WA_API_TOKEN"` only.
  - **Slug pinning** (`src/slug-pins.ts` + `providers.ts`): every run result's
    `sessionId` is pinned to the account slug that served the spawn
    (`data/slug-pins.json`, bounded at 500, atomic writes); every `--resume`
    resolves through its pin, so an account switch between turns can't fork
    or lose a conversation. Dead pin → falls back to the active account once,
    pin dropped, next result re-pins. NOTE: pins deliberately live in their
    own file, NOT `chats.json` — `store.ts` belongs to the chat-settings lane.
  - **Single-instance guard** (`src/api.ts`): `EADDRINUSE` on the control API
    port = another daemon is live → log + exit(1). Defense in depth against
    double-daemon Baileys 440s.
  - **Outbox policy** (`src/outbox-policy.ts`): pure decision layer for
    blind-spot #3 — notch-originated turns must never flush outbox files to
    third-party chats (self-chat only; unknown self-chat = HOLD). Fully
    tested; **not yet consumed** — see the handoff below.

## Chat-settings lane (uncommitted on `main`) — per-chat settings & message paths

Owns: `src/chat-settings.ts`, `src/conversation-mode.ts`, `src/store.ts`,
`src/ui.ts`, and the in-flight `src/index.ts` changes (message-handling paths),
plus their tests. The merge lane never stages, edits, or commits these.

## Handoff — remaining diff for the chat-settings lane (Phase 3 absorption)

The merge lane deliberately made **zero `index.ts` edits**, so your rebase is
conflict-free. When you commit your work and absorb `aiops-merge`, please wire:

1. **`deliverTaskOutbox` consumes `outboxFileTarget`** (src/index.ts ~line 300).
   Add `turnOrigin?: TurnOrigin` (from `./outbox-policy.js`) to its opts and to
   whatever turn/guard struct reaches it. Replace the two target choices:
   - mention branch: `const fileTarget = remoteJid;` →
     ```ts
     const selfJid = currentSock?.user?.id ? jidNormalizedUser(currentSock.user.id) : undefined;
     const d = outboxFileTarget({ mode, requestJid: remoteJid, selfJid, turnOrigin });
     const fileTarget = d.target; // undefined ⇒ orphanTaskOutbox (hold)
     if (d.redirected) /* note in bridgeReply that files went to self-chat */;
     ```
   - group branch: same call with `mode: "group"` (notch-origin redirects
     out of the group too).
   Today every turn is socket-born → pass nothing / `"whatsapp"`; behavior is
   byte-identical. The AI Ops server keeps its 409 on
   `/api/live/:sid/respond` for bridge-tagged sessions UNTIL this lands —
   lifting the 409 is gated on this wiring.
2. **Any future injected-turn path must stamp its origin** (`AIOPS_TURN_ORIGIN`
   → `parseTurnOrigin`) — never default an injected turn to "whatsapp".
3. **`opts.label` on provider.run call sites** (both run closures + jobs):
   pass the chat name so spawned CLIs carry `AIOPS_LABEL` and show up tagged
   in the notch/Live tab. Optional field, safe to add incrementally.
4. **Session-reset outbox redirect** (plan Phase 3, second half of the rule):
   when a chat session resets onto a NEW slug (e.g. `resetSession` after a
   dead pin, or `/new` while files are pending), pending outbox files should
   redirect to self-chat rather than the chat. This lives in your reset paths;
   `outboxFileTarget` + `orphanTaskOutbox` give you the pieces.

Questions → the AI Ops merge-lane plan kept alongside the server repo.
