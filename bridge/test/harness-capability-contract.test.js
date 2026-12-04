import assert from "node:assert/strict"
import test from "node:test"
import { acpHarnessCapabilityContract } from "../src/harness-capability-contract.js"
import { harnessProfile } from "../src/harness-profiles.js"

test("ACP capability contract preserves runtime-specific model controls without inventing them", () => {
  const pi = acpHarnessCapabilityContract(harnessProfile("pi"))

  for (const contract of [pi]) {
    assert.equal(contract.version, 2)
    assert.equal(contract.protocol, "acp")
    assert.equal(contract.transport.control, "stdio-json-rpc")
    assert.equal(contract.models.cacheScope, "machine")
    assert.equal(contract.lifecycle.sessionAuthority, "native-harness")
    assert.equal(contract.sessions.authority, "native-harness")
    assert.equal(contract.sessions.discovery, "native-list")
  }

  assert.ok(pi.models.variantConfigIDs.some((id) => ["thinkingLevel", "thinking_level", "thinking"].includes(id)))
})

test("Session-first contract separates discovery, transcript reads and writer acquisition for PI", () => {
  const pi = acpHarnessCapabilityContract(harnessProfile("pi"))

  assert.equal(pi.sessions.transcript, "native-journal-authoritative")
  assert.equal(pi.sessions.externalWriterObservation, "supported-via-journal")
  assert.equal(pi.sessions.writerOwnership, "claim-on-session-load")

  for (const contract of [pi]) {
    assert.equal(contract.sessions.stop, "owned-session-native-cancel")
  }
})

