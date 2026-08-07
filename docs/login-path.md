# Login Path — AI Ops is the only one (Phase 0d)

**Rule:** all Claude/Codex account logins and re-logins go through AI Ops — the notch/menubar login button or the dashboard account card's **Re-login** button (OAuth loopback → `completeLoginFromTokens` → `~/.claude-accounts/<slug>/.credentials.json`, registry + pointer updated).

**`claude /login` in ad-hoc terminals is deprecated for account management.** It writes to whatever config dir is ambient in that shell (often plain `~/.claude` or a stale `CLAUDE_CONFIG_DIR`) and diverges from the account registry — the bridge, cron, and other surfaces will never see it. This is documentation/surfacing only, not a blocking mechanism: nothing stops `/login`, it's just the wrong tool.

## Why logging in via AI Ops heals everything

Every non-interactive `claude` spawn resolves credentials **per-spawn** from the control plane, with a file fallback chain (server `GET /api/agent-env` → `~/.claude-accounts/active` pointer → plain `~/.claude`):

| Surface | Resolution | Marker |
|---|---|---|
| WhatsApp bridge | `src/aiops-env.ts` per-spawn (Phase 0b) | `AIOPS_MANAGED=bridge` |
| Scheduled agents (launchd / cron) | `~/bin/aiops-claude-env.sh` sourced at the top of the runner script | `AIOPS_MANAGED=<service>` |
| Other non-interactive jobs | wrapper sourced in the crontab line before the job script | `AIOPS_MANAGED=<service>` |
| Terminals | ambient env (`launchctl setenv` + zshrc block from `activateAccount`) — convenience only, never load-bearing | — |

Login or switch once in AI Ops → every surface uses the new credentials on its **next** task. No restarts.

## The wrapper (`~/bin/aiops-claude-env.sh`)

POSIX sh, designed to be **sourced** (dot), never fails:

```sh
export AIOPS_MANAGED=<service>
. "$HOME/bin/aiops-claude-env.sh"
```

1. `curl --max-time 1` → `GET $AIOPS_URL/api/agent-env?provider=claude` (default `http://127.0.0.1:8934`); skipped if the server answers `status:"dead"`
2. fallback: `~/.claude-accounts/active` pointer → `CLAUDE_CONFIG_DIR=~/.claude-accounts/<slug>`
3. fallback: exports nothing → CLI default `~/.claude`

Gotcha: use an explicit `export AIOPS_MANAGED=...` line before the dot — a `VAR=x . script` prefix assignment is unwound by bash after the sourced script returns.

`AIOPS_MANAGED=<service>` is the generic non-interactive marker: the server's migrate/SIGTERM sweeps exclude ALL marked PIDs (kill semantics stay with the owning service).

## Rollback

- Crontab: restore from the backup you took before editing (`crontab <backup>.txt`)
- Runner scripts: restore each runner from its pre-change copy
- Dashboard copy: string-only change in `dashboard.html` (git revert)
