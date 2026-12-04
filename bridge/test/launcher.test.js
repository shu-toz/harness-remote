import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"
import { bridgeEnvironment, buildBridgeArgs, buildDaemonArgs, canListenForBind, detectBackends, formatStartupSummary, lanAddresses, resolveBackend, resolveLaunchPlan } from "../src/launcher.js"

test("detects executable agent files on PATH without running them", () => {
  const pathValue = ["/bin", "/tools"].join(path.delimiter)
  const existing = new Set([path.join("/tools", "pi")])
  assert.deepEqual(detectBackends({ pathValue, platform: "linux", exists: (candidate) => existing.has(candidate), access: () => {} }), ["pi"])
})

test("auto-selects a lone detected PI into daemon mode", () => {
  assert.equal(resolveBackend([], ["pi"]), "pi")
  assert.deepEqual(resolveLaunchPlan([], ["pi"]), { mode: "daemon", backend: "pi", detected: ["pi"] })
})

test("ignores non-executable PATH entries on Unix", () => {
  const candidate = path.join("/tools", "pi")
  assert.deepEqual(detectBackends({ pathValue: "/tools", platform: "linux", exists: (value) => value === candidate, access: () => { throw new Error("not executable") } }), [])
})

test("uses an explicit backend on a fresh environment with no detected CLI", () => {
  assert.equal(resolveBackend(["--backend", "pi"], []), "pi")
  assert.deepEqual(resolveLaunchPlan(["--backend", "pi"], []), { mode: "single", backend: "pi", detected: [] })
})

test("uses --backend to select the daemon primary", () => {
  assert.deepEqual(resolveLaunchPlan(["--backend", "pi"], ["pi"]), { mode: "daemon", backend: "pi", detected: ["pi"] })
})

test("uses --single as the daemon opt-out", () => {
  assert.deepEqual(resolveLaunchPlan(["--single", "--backend", "pi"], ["pi"]), { mode: "single", backend: "pi", detected: ["pi"] })
  assert.deepEqual(resolveLaunchPlan(["--single"], ["pi"]), { mode: "single", backend: "pi", detected: ["pi"] })
  assert.throws(() => resolveLaunchPlan(["--single"], ["pi", "agent-b"]), /--single requires --backend/)
})

test("keeps the legacy resolver strict for callers that still require one backend", () => {
  assert.throws(() => resolveBackend([], ["pi", "agent-b"]), /Multiple supported agent CLIs were found on PATH/)
})

test("requires an installed or explicit backend when discovery finds none", () => {
  assert.throws(() => resolveLaunchPlan([], []), /No supported agent CLI was found on PATH/)
})

test("startup summary prints one non-clickable address and a plain harness list", () => {
  const summary = formatStartupSummary({
    plan: { mode: "daemon", backend: "pi", detected: ["pi"] },
    addresses: ["192.168.1.42", "192.168.1.43"],
    port: 4097,
    username: "harness",
    password: "secret"
  })
  assert.match(summary, /Address\s+192\.168\.1\.42:4097/)
  assert.doesNotMatch(summary, /192\.168\.1\.43/)
  assert.doesNotMatch(summary, /https?:\/\//)
  assert.doesNotMatch(summary, /Open in browser/)
  assert.match(summary, /• pi/)
  assert.doesNotMatch(summary, /— primary|starts on first use|— available|managed, starts/)
  assert.match(summary, /see docs\/API.md/)
})

test("keeps the single-backend startup summary simple", () => {
  const summary = formatStartupSummary({
    plan: { mode: "single", backend: "pi", detected: ["pi"] },
    addresses: [],
    port: 4097,
    username: "harness",
    password: "secret"
  })
  assert.match(summary, /Harness  pi/)
  assert.match(summary, /<LAN address>:4097/)
  assert.doesNotMatch(summary, /https?:\/\//)
  assert.doesNotMatch(summary, /Harnesses/)
})

test("injects quick-start defaults but never places credentials or launcher-only flags on child argv", () => {
  const argv = buildBridgeArgs(["--root", "/work", "--single", "--username", "harness", "--password", "secret"], { backend: "pi", host: "0.0.0.0", port: 4098 })
  assert.deepEqual(argv, ["--root", "/work", "--backend", "pi", "--host", "0.0.0.0", "--port", "4098"])
  assert.equal(argv.includes("secret"), false)
  const environment = bridgeEnvironment({ PATH: "/bin" }, "harness", "secret")
  assert.equal(environment.HARNESS_REMOTE_USERNAME, "harness")
  assert.equal(environment.HARNESS_REMOTE_PASSWORD, "secret")
  assert.equal(environment.HARNESS_REMOTE_LAUNCHED_BY_LAUNCHER, "1")
  assert.equal(environment.PATH, "/bin")
})

test("builds daemon argv with the selected primary and no OpenCode options", () => {
  assert.deepEqual(buildDaemonArgs(["--root", "/work"], { backend: "pi", host: "0.0.0.0", port: 4097 }), ["--root", "/work", "--backend", "pi", "--host", "0.0.0.0", "--port", "4097"])
})

test("does not override explicit backend, host, or port", () => {
  const explicit = ["--backend", "pi", "--host", "127.0.0.1", "--port", "5000"]
  assert.deepEqual(buildBridgeArgs(explicit, { backend: "pi", host: "0.0.0.0", port: 4098 }), explicit)
})

test("prefers physical LAN addresses over obvious virtual interfaces", () => {
  assert.deepEqual(lanAddresses({ docker0: [{ family: "IPv4", internal: false, address: "172.17.0.1" }], wlan0: [{ family: "IPv4", internal: false, address: "192.168.1.42" }], lo: [{ family: "IPv4", internal: true, address: "127.0.0.1" }] }), ["192.168.1.42"])
})

test("falls back to virtual candidates when no physical-looking address exists", () => {
  assert.deepEqual(lanAddresses({ docker0: [{ family: "IPv4", internal: false, address: "172.17.0.1" }] }), ["172.17.0.1"])
})

test("treats a wildcard bind as unavailable when localhost is already occupied", async () => {
  const probes = []
  const available = await canListenForBind(4097, "0.0.0.0", async (_port, host) => {
    probes.push(host)
    return host !== "127.0.0.1"
  })
  assert.equal(available, false)
  assert.ok(probes.includes("0.0.0.0"))
  assert.ok(probes.includes("127.0.0.1"))
})

test("does not require IPv6 to validate an IPv4 wildcard bind", async () => {
  const probes = []
  const available = await canListenForBind(4097, "0.0.0.0", async (_port, host) => {
    probes.push(host)
    return true
  })
  assert.equal(available, true)
  assert.ok(probes.includes("0.0.0.0"))
  assert.ok(probes.includes("127.0.0.1"))
  assert.ok(!probes.includes("::1"))
})

test("--allow-firewall is handled by the launcher and never reaches the runtime", () => {
  assert.deepEqual(
    buildDaemonArgs(["--allow-firewall", "--root", "/work"], { backend: "pi", host: "0.0.0.0", port: 4097 }),
    ["--root", "/work", "--backend", "pi", "--host", "0.0.0.0", "--port", "4097"]
  )
})
