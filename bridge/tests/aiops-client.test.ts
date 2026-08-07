import { test } from "node:test";
import assert from "node:assert/strict";
import { buildServiceManifest } from "../src/aiops-client.js";

test("manifest carries the service identity the control plane expects", () => {
  const m = buildServiceManifest(8477) as any;
  assert.equal(m.name, "whatsapp-bridge");
  assert.equal(m.label, "WhatsApp Bridge");
  assert.equal(m.kind, "external");
  assert.equal(m.manage, false);
  assert.deepEqual(m.notify, { channel: "whatsapp-self-chat" });
  if (process.platform === "darwin") {
    assert.equal(m.launchdLabel, "WhatsApp Bridge");
    assert.equal(m.plist, "~/Library/LaunchAgents/WhatsApp Bridge.plist");
  }
  assert.equal(m.api.port, 8477);
  assert.equal(m.api.host, "127.0.0.1");
  assert.equal(m.api.health, "/health");
  assert.equal(m.api.status, "/status");
  assert.equal(m.api.tokenHeader, "x-wa-token");
  assert.ok(m.api.envFile.endsWith("/.env"));
});

test("manifest references the token, never contains it", () => {
  const m = buildServiceManifest(8477);
  assert.equal((m as any).api.tokenRef, "env:WA_API_TOKEN");
  const flat = JSON.stringify(m);
  // No token-material-shaped fields anywhere in the payload.
  assert.ok(!/"token"\s*:/.test(flat));
  const envToken = process.env.WA_API_TOKEN;
  if (envToken) assert.ok(!flat.includes(envToken));
});
