import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, "../..")

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8")
}

function exists(relativePath) {
  return fs.existsSync(path.join(root, relativePath))
}

const workflow = read(".github/workflows/pr-checks.yml")
const bridgePackage = JSON.parse(read("bridge/package.json"))

const REQUIRED_BRIDGE_PROVIDER_TESTS = [
  "bridge/test/pi-session-history.test.js",
  "bridge/test/harness-capability-contract.test.js",
  "bridge/test/native-session-claim-lifecycle.test.js",
  "bridge/test/native-session-model-routing.test.js",
  "bridge/test/real-harness-release-gate.test.js"
]

test("blocking PR workflow keeps the bridge behavioral suite wired", () => {
  assert.match(workflow, /run: npm test\s+working-directory: bridge/, "bridge behavioral suite must remain blocking")
})

test("bridge CI auto-discovers PI and release-gate reliability tests", () => {
  assert.equal(bridgePackage.scripts?.test, "node --test", "bridge npm test must keep Node test auto-discovery")

  for (const relativePath of REQUIRED_BRIDGE_PROVIDER_TESTS) {
    assert.ok(exists(relativePath), `${relativePath} is part of the supported-harness reliability contract`)
  }
})
