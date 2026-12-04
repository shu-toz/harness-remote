import assert from "node:assert/strict"
import test from "node:test"
import { ensureHarnessPortAvailable, parseDaemonOptions } from "../src/daemon-cli.js"

const loopbackEnv = {
  HARNESS_REMOTE_HOST: "127.0.0.1",
  HARNESS_REMOTE_BACKEND: "pi"
}

test("daemon defaults to the PI primary on the default port", () => {
  const parsed = parseDaemonOptions([], loopbackEnv)
  assert.equal(parsed.config.backend, "pi")
  assert.equal(parsed.config.port, 4097)
})

test("daemon forwards bridge options to the PI primary", () => {
  const parsed = parseDaemonOptions([
    "--backend", "pi",
    "--port", "4900",
    "--root", "/work"
  ], loopbackEnv)

  assert.equal(parsed.config.backend, "pi")
  assert.equal(parsed.config.port, 4900)
  assert.deepEqual(parsed.config.roots, ["/work"])
})

test("daemon preflight rejects a wildcard port shadowed by a local listener", async () => {
  await assert.rejects(ensureHarnessPortAvailable({
    port: 4097,
    host: "0.0.0.0",
    canListenImpl: async () => false
  }), /Harness Remote cannot use 0\.0\.0\.0:4097.*omit --port/)
})

test("daemon preflight accepts a free wildcard port", async () => {
  await ensureHarnessPortAvailable({
    port: 4097,
    host: "0.0.0.0",
    canListenImpl: async () => true
  })
})
