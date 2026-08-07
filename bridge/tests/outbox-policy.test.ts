import { test } from "node:test";
import assert from "node:assert/strict";
import { outboxFileTarget, parseTurnOrigin } from "../src/outbox-policy.js";

const SELF = "31600000000@s.whatsapp.net";
const CLIENT = "5999123456@s.whatsapp.net";
const GROUP = "1203630000000000@g.us";

test("whatsapp-origin mention turn: files follow the requesting chat", () => {
  const d = outboxFileTarget({ mode: "mention", requestJid: CLIENT, selfJid: SELF, turnOrigin: "whatsapp" });
  assert.deepEqual(d, { target: CLIENT, redirected: false });
});

test("absent origin behaves as whatsapp (socket turns carry no stamp)", () => {
  const d = outboxFileTarget({ mode: "mention", requestJid: CLIENT, selfJid: SELF });
  assert.deepEqual(d, { target: CLIENT, redirected: false });
});

test("whatsapp-origin group turn: files go to the group", () => {
  const d = outboxFileTarget({ mode: "group", requestJid: GROUP, selfJid: SELF, turnOrigin: "whatsapp" });
  assert.deepEqual(d, { target: GROUP, redirected: false });
});

test("notch-origin turn in a third-party chat redirects files to self-chat", () => {
  const d = outboxFileTarget({ mode: "mention", requestJid: CLIENT, selfJid: SELF, turnOrigin: "notch" });
  assert.equal(d.target, SELF);
  assert.equal(d.redirected, true);
  assert.equal(d.reason, "notch-origin");
});

test("notch-origin turn in a group also redirects to self-chat", () => {
  const d = outboxFileTarget({ mode: "group", requestJid: GROUP, selfJid: SELF, turnOrigin: "notch" });
  assert.equal(d.target, SELF);
  assert.equal(d.redirected, true);
});

test("notch-origin turn in the self-chat itself delivers there, unremarkably", () => {
  const d = outboxFileTarget({ mode: "mention", requestJid: SELF, selfJid: SELF, turnOrigin: "notch" });
  assert.equal(d.target, SELF);
  assert.equal(d.redirected, false);
});

test("notch-origin with unknown self-chat HOLDS the files — never the requester", () => {
  const d = outboxFileTarget({ mode: "mention", requestJid: CLIENT, turnOrigin: "notch" });
  assert.equal(d.target, undefined);
  assert.equal(d.redirected, true);
  assert.equal(d.reason, "notch-origin");
});

test("parseTurnOrigin: only an explicit notch stamp counts", () => {
  assert.equal(parseTurnOrigin("notch"), "notch");
  assert.equal(parseTurnOrigin("  NOTCH "), "notch");
  assert.equal(parseTurnOrigin("whatsapp"), "whatsapp");
  assert.equal(parseTurnOrigin("dashboard"), "whatsapp");
  assert.equal(parseTurnOrigin(""), "whatsapp");
  assert.equal(parseTurnOrigin(undefined), "whatsapp");
  assert.equal(parseTurnOrigin(null), "whatsapp");
});
