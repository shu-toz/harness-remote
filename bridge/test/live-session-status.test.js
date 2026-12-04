import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { acpHarnessCapabilityContract } from "../src/harness-capability-contract.js"
import { harnessProfile } from "../src/harness-profiles.js"
import { overlayLiveStatus, probeLiveStatuses } from "../src/live-session-status.js"
import { createBridgeServer } from "../src/server.js"

test("overlay precedence: bridge-owned busy wins, evidence only upgrades idle", () => {
  assert.deepEqual(overlayLiveStatus({ type: "busy" }, { type: "attention", source: "journal" }), { type: "busy" })
  assert.equal(overlayLiveStatus("busy", { type: "busy", source: "journal" }), "busy")
  assert.deepEqual(overlayLiveStatus({ type: "idle" }, { type: "busy", source: "journal" }), { type: "busy", source: "journal" })
  assert.deepEqual(overlayLiveStatus("idle", { type: "attention", source: "journal" }), { type: "attention", source: "journal" })
  assert.deepEqual(overlayLiveStatus({ type: "idle" }, undefined), { type: "idle" })
  assert.deepEqual(overlayLiveStatus({ type: "idle" }, { type: "idle" }), { type: "idle" })
})

test("probeLiveStatuses isolates per-Session failures", async () => {
  const evidence = await probeLiveStatuses(async (sessionID) => {
    if (sessionID === "broken") throw new Error("EACCES")
    return sessionID === "live" ? { type: "busy", source: "journal" } : undefined
  }, ["broken", "live", "quiet", "live", "../bad"])
  assert.deepEqual([...evidence], [["live", { type: "busy", source: "journal" }]])
})

test("harness contracts declare where live status comes from", () => {
  assert.equal(acpHarnessCapabilityContract(harnessProfile("pi")).sessions.liveStatus, "bridge-owned-only")
})

async function withTemp(prefix, run) {
  const directory = await mkdtemp(path.join(tmpdir(), prefix))
  try {
    return await run(directory)
  } finally {
    // A Session snapshot can still be landing just after the server closed; on Windows that makes
    // the recursive delete fail with ENOTEMPTY or EBUSY, so retry rather than fail the test.
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

class StatusFakeAcp extends EventEmitter {
  agentInfo = { version: "1.0.0" }
  pendingPrompts = []

  async start() {}

  async listSessions() {
    return [
      { sessionId: "external-live", title: "Terminal", cwd: process.cwd(), updatedAt: "2026-10-21T10:00:00.000Z" },
      { sessionId: "external-attention", title: "Waiting", cwd: process.cwd(), updatedAt: "2026-10-21T10:00:00.000Z" },
      { sessionId: "broken", title: "Broken", cwd: process.cwd(), updatedAt: "2026-10-21T10:00:00.000Z" },
      { sessionId: "quiet", title: "Quiet", cwd: process.cwd(), updatedAt: "2026-10-21T10:00:00.000Z" },
      { sessionId: "bridge-owned", title: "Owned", cwd: process.cwd(), updatedAt: "2026-10-21T10:00:00.000Z" }
    ]
  }

  async request(method) {
    if (method === "session/prompt") return new Promise((resolve) => this.pendingPrompts.push(resolve))
    return {}
  }

  notify() {}

  diagnostics() {
    return { pendingRequests: this.pendingPrompts.map(() => ({ method: "session/prompt", sessionID: "bridge-owned", idleMs: 10 })) }
  }
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`))
  })
}

function close(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
}

for (const backend of ["pi"]) {
  test(`${backend} Session list overlays external evidence and keeps bridge-owned busy on top`, async () => {
    await withTemp(`hr-live-server-${backend}-`, async (stateDirectory) => {
      const acp = new StatusFakeAcp()
      const probed = []
      const liveStatusProbe = async (sessionID) => {
        probed.push(sessionID)
        if (sessionID === "broken") throw new Error("corrupt journal")
        if (sessionID === "external-live") return { type: "busy", source: "journal" }
        if (sessionID === "external-attention" || sessionID === "bridge-owned") return { type: "attention", source: "journal" }
        return undefined
      }
      const server = createBridgeServer({
        config: { backend, username: "", password: "", corsOrigins: [], roots: [process.cwd()] },
        acp,
        serviceOptions: { snapshotDirectory: path.join(stateDirectory, backend) },
        liveStatusProbe
      })
      const base = await listen(server)
      try {
        const prompt = await fetch(`${base}/session/bridge-owned/prompt_async`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ parts: [{ type: "text", text: "hello" }] })
        })
        assert.ok(prompt.status < 300, `prompt_async returned ${prompt.status}`)
        for (let attempt = 0; attempt < 50 && acp.pendingPrompts.length === 0; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10))
        }

        const response = await fetch(`${base}/session/status`)
        assert.equal(response.status, 200)
        const statuses = await response.json()
        assert.deepEqual(statuses["external-live"], { type: "busy", source: "journal" })
        assert.deepEqual(statuses["external-attention"], { type: "attention", source: "journal" })
        assert.deepEqual(statuses.broken, { type: "idle" })
        assert.deepEqual(statuses.quiet, { type: "idle" })
        assert.equal(statuses["bridge-owned"].type, "busy")
        assert.equal(statuses["bridge-owned"].source, undefined)
        assert.equal(probed.includes("bridge-owned"), false, "bridge-owned busy needs no probe")
      } finally {
        for (const resolve of acp.pendingPrompts) resolve({ stopReason: "end_turn" })
        await close(server)
      }
    })
  })
}

test("a null liveStatusProbe disables external evidence", async () => {
  await withTemp("hr-live-server-off-", async (stateDirectory) => {
    const server = createBridgeServer({
      config: { backend: "pi", username: "", password: "", corsOrigins: [], roots: [process.cwd()] },
      acp: new StatusFakeAcp(),
      serviceOptions: { snapshotDirectory: path.join(stateDirectory, "pi") },
      liveStatusProbe: null
    })
    const base = await listen(server)
    try {
      const statuses = await (await fetch(`${base}/session/status`)).json()
      assert.deepEqual(statuses["external-live"], { type: "idle" })
    } finally {
      await close(server)
    }
  })
})
