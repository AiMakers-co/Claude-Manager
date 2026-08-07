import { homedir } from "node:os";
import { resolve } from "node:path";
import { config } from "./config.js";
import { log } from "./logger.js";

/**
 * AI Ops control-plane registration (Phase 3 of the bridge merge plan).
 *
 * The control plane keeps a generic services manifest
 * (`~/Library/Application Support/AI Ops/services.json`) and polls each
 * registered service's own loopback API for health. The bridge's entry was
 * first seeded as data via the API (Phase 1); from Phase 3 on the bridge
 * re-registers ITSELF — on boot and on a slow heartbeat — so the entry
 * survives a wiped manifest or a reinstalled server without anyone
 * re-seeding it by hand (the server's 404 "re-register hint" seam).
 *
 * Security posture, mirrored from the server side:
 *  - loopback-only in both directions (config.aiopsUrl defaults to
 *    127.0.0.1:8934; our API binds 127.0.0.1 only);
 *  - NO token material crosses this call. `tokenRef: "env:WA_API_TOKEN"` +
 *    `api.envFile` tell the server where to resolve the probe token itself,
 *    per-probe, from the bridge's own .env — never stored, never echoed;
 *  - registration is fire-and-forget and bounded: the bridge never blocks on
 *    (or fails because of) the control plane. Server absent = quiet retry.
 */

const REGISTER_TIMEOUT_MS = 1500;
/** Server absent/erroring — try again in a minute. */
const RETRY_MS = 60_000;
/** Registered — idempotent upsert heartbeat every 5 minutes. */
const HEARTBEAT_MS = 5 * 60_000;

/** The manifest stores home-relative paths as "~/..." — mirror that so a
 *  re-register with unchanged values is byte-identical to the stored entry. */
function tildeify(path: string): string {
  const home = homedir();
  return path.startsWith(home + "/") ? "~" + path.slice(home.length) : path;
}

/**
 * The manifest entry this bridge registers for itself. Field-for-field the
 * schema the Phase-1 seed put in services.json (an upsert with identical
 * values is a no-op). Exported for tests — MUST never contain token material.
 */
export function buildServiceManifest(port: number): Record<string, unknown> {
  return {
    name: "whatsapp-bridge",
    label: "WhatsApp Bridge",
    kind: "external",
    // The control plane observes but never supervises the bridge: restart /
    // kill semantics stay exclusively with the tray app + launchd.
    manage: false,
    ...(process.platform === "darwin"
      ? {
          plist: "~/Library/LaunchAgents/WhatsApp Bridge.plist",
          launchdLabel: "WhatsApp Bridge",
        }
      : {}),
    notify: { channel: "whatsapp-self-chat" },
    api: {
      port,
      host: "127.0.0.1",
      health: "/health",
      status: "/status",
      tokenHeader: "x-wa-token",
      // Where the server resolves the probe token itself — a REFERENCE into
      // the bridge's own .env, never the token.
      tokenRef: "env:WA_API_TOKEN",
      envFile: tildeify(resolve(config.authDir, "..", ".env")),
    },
  };
}

let registrationStarted = false;

/**
 * Start the register-on-boot + heartbeat loop. Idempotent; called from
 * startApi() once the control API is actually listening (so we never
 * advertise an API another instance owns — the EADDRINUSE guard in api.ts
 * has already exited us in that case).
 */
export function startAiopsRegistration(port: number): void {
  if (registrationStarted || !config.aiopsEnable) return;
  registrationStarted = true;

  let announced = false; // log the first success once, not every 5 minutes
  let warned = false; // and the first failure once, not every minute

  const attempt = async (): Promise<boolean> => {
    try {
      const res = await fetch(new URL("/api/services/register", config.aiopsUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildServiceManifest(port)),
        signal: AbortSignal.timeout(REGISTER_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (!announced) {
        log.info(`Registered with AI Ops control plane at ${config.aiopsUrl}.`);
        announced = true;
      }
      warned = false; // a later failure is news again
      return true;
    } catch (e: any) {
      if (!warned) {
        log.warn(
          `AI Ops registration unavailable (${e?.message ?? e}) — retrying quietly; the bridge is unaffected.`,
        );
        warned = true;
      }
      return false;
    }
  };

  const loop = async (): Promise<void> => {
    const ok = await attempt();
    // unref: this timer must never hold the process open on shutdown.
    setTimeout(loop, ok ? HEARTBEAT_MS : RETRY_MS).unref();
  };
  void loop();
}

/** Test hook: allow a re-start in the same process. */
export function _resetRegistrationForTests(): void {
  registrationStarted = false;
}
