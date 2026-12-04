import assert from "node:assert/strict"
import test from "node:test"
import { parseDaemonOptions } from "../src/daemon-cli.js"

const detect = (backend = "pi") => () => ({ backend, detected: ["pi"], mode: "daemon" })

// A daemon is started once per machine and is expected to work out what that machine has. The
// shared bridge parser defaults to `pi`, and a daemon without --backend must still resolve the
// installed agent from PATH rather than trust that default.
test("a daemon started without --backend resolves one from PATH", () => {
  let detections = 0
  const spy = () => { detections += 1; return detect()() }
  assert.equal(parseDaemonOptions([], {}, spy).config.backend, "pi")
  assert.equal(detections, 1, "detection must run when no backend is named")
})

test("an explicit backend and the environment both outrank detection", () => {
  const never = () => { throw new Error("detection must not run when the backend is named") }
  assert.equal(parseDaemonOptions(["--backend", "pi"], {}, never).config.backend, "pi")
  assert.equal(parseDaemonOptions([], { HARNESS_REMOTE_BACKEND: "pi" }, never).config.backend, "pi")
  assert.equal(parseDaemonOptions([], { OMP_BRIDGE_BACKEND: "pi" }, never).config.backend, "pi")
})

// Starting up and failing later is worse than refusing to start: the message the launcher already
// writes names what it looked for.
test("a machine with no supported agent is refused rather than defaulted", () => {
  const empty = () => { throw new Error("No supported agent CLI was found on PATH.") }
  assert.throws(() => parseDaemonOptions([], {}, empty), /No supported agent CLI/)
})

// The harness and its ACP adapter are two separate installations. PI's own installer puts `pi` on
// PATH and no adapter with it, so detecting the harness and assuming npx can fetch an adapter is
// how a machine with PI installed ends up unable to run PI.
test("an ACP adapter already on PATH is preferred over fetching one", async () => {
  const { harnessProfile, resolveAcpLaunch } = await import("../src/harness-profiles.js")
  const profile = harnessProfile("pi")

  const installed = resolveAcpLaunch(profile, { find: (name) => name === "pi-acp" ? "/usr/bin/pi-acp" : null })
  assert.deepEqual(installed, { command: "/usr/bin/pi-acp", args: [], source: "path" })

  // A scoped package spec is not itself a command. Real npm/npx can install the package successfully
  // and then hand its literal package spec to /bin/sh, which exits 127. Always put the package on the
  // temporary PATH explicitly and name the published executable.
  const fetched = resolveAcpLaunch(profile, { find: () => null })
  assert.equal(fetched.source, "npx")
  assert.equal(fetched.command, process.platform === "win32" ? "npx.cmd" : "npx")
  assert.deepEqual(fetched.args, ["--yes", "--package=@automatalabs/pi-acp@0.5.0", "pi-acp"])
  assert.equal(fetched.args.at(-1), profile.adapterCommand)
})
