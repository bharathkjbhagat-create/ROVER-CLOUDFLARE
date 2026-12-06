// Legacy (face-api) matcher: a profile that cannot be compared must never lead to an UNKNOWN verdict or a crash.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../public/vision-core.js");

const vec = (v) => Array.from({ length: 128 }, () => v);
const near = vec(0.1), far = vec(5);
const alice = { id: "a", name: "Alice", descriptors: [near], descriptor: near };
const purged = { id: "p", name: "Purged", descriptors: [], descriptor: null };   // legacy data removed after an ArcFace upgrade

test("normal matching is unchanged", () => {
  assert.equal(core.matchIdentity(near, [alice]).state, "RECOGNIZED");
  assert.equal(core.matchIdentity(far, [alice]).state, "UNKNOWN");
  assert.equal(core.matchIdentity(far, []).state, "UNKNOWN");   // nobody enrolled: legacy behaviour kept
});

test("no comparable profile at all -> UNVERIFIED, not a crash and not UNKNOWN", () => {
  const r = core.matchIdentity(near, [purged]);
  assert.equal(r.state, "UNVERIFIED");
  assert.equal(core.matchIdentity(near, [{ id: "x", name: "X", descriptors: [[1, 2, 3]] }]).state, "UNVERIFIED");   // wrong-size descriptor
});

test("a profile without legacy data blocks UNKNOWN but does not stop a real match", () => {
  assert.equal(core.matchIdentity(far, [alice, purged]).state, "UNVERIFIED");      // could be the purged person
  assert.equal(core.matchIdentity(near, [alice, purged]).state, "RECOGNIZED");     // Alice is still recognised
});
