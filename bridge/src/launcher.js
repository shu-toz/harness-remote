#!/usr/bin/env node
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import { networkInterfaces } from "node:os"
import path from "node:path"
import { ensureRuntimeExecutablePath } from "./executable-path.js"
import { findExecutable } from "./executable-discovery.js"
import { listAcpProviderProfiles } from "./harness-profiles.js"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { allowNodeThroughWindowsFirewall } from "./windows-firewall-rule.js"

function acpProviderProfiles() {
  return listAcpProviderProfiles()
}

function acpBackendPreference() {
  return acpProviderProfiles()
    .slice()
    .sort((left, right) => left.launchPriority - right.launchPriority)
    .map((provider) => provider.id)
}

function supportedBackendIDs() {
  return acpProviderProfiles().map((provider) => provider.id)
}

function supportedBackendText() {
  return supportedBackendIDs().join(", ")
}
const VIRTUAL_INTERFACE = /^(docker|br-|veth|virbr|tun|tap|utun)/i

function optionValue(args, name) {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

function hasOption(args, name) {
  return args.includes(name)
}


export { findExecutable }

export function detectBackends(options = {}) {
  return acpProviderProfiles()
    .filter((provider) => (provider.detectExecutable?.(options) ?? provider.detectCommands.some((command) => findExecutable(command, options)))
      || (provider.allowPackageFallback && Boolean(findExecutable("npx", options))))
    .map((provider) => provider.id)
}

export function resolveBackend(args, detected = detectBackends()) {
  const explicit = optionValue(args, "--backend")
  if (explicit) return explicit
  if (detected.length === 1) return detected[0]
  if (detected.length > 1) {
    throw new Error(`Multiple supported agent CLIs were found on PATH (${detected.join(", ")}). Re-run with --backend <${detected.join("|")}>.`)
  }
  throw new Error(`No supported agent CLI was found on PATH. Install/select one of: ${supportedBackendText()}, then re-run with --backend if needed.`)
}

/** Choose the startup shape: the machine daemon unless --single asks for the bare bridge. */
export function resolveLaunchPlan(args, detected = detectBackends()) {
  const explicit = optionValue(args, "--backend")
  const forceSingle = hasOption(args, "--single")

  if (explicit && !supportedBackendIDs().includes(explicit)) {
    throw new Error(`Unsupported backend '${explicit}'. This build serves: ${supportedBackendText()}.`)
  }
  if (detected.length === 0) {
    if (explicit) return { mode: "single", backend: explicit, detected }
    throw new Error(`No supported agent CLI was found on PATH. Install/select one of: ${supportedBackendText()}, then re-run with --backend if needed.`)
  }

  if (forceSingle) {
    const backend = explicit ?? (detected.length === 1 ? detected[0] : null)
    if (!backend) {
      throw new Error(`--single requires --backend when multiple supported agent CLIs are installed (${detected.join(", ")}).`)
    }
    return { mode: "single", backend, detected }
  }

  // PI-only fork: the machine daemon is the only composition that serves phone pairing and the
  // /v1 machine API a mobile client talks to, so a lone PI still starts it. --single opts out.
  const acpBackends = acpBackendPreference()
  if (explicit && !acpBackends.includes(explicit)) {
    throw new Error(`Unsupported ACP backend '${explicit}' for machine-daemon startup.`)
  }

  const primary = explicit ?? acpBackends.find((backend) => detected.includes(backend))
  if (!primary) return { mode: "single", backend: detected[0], detected }
  return { mode: "daemon", backend: primary, detected }
}

export function generateCredentials() {
  return {
    username: "harness",
    password: randomBytes(18).toString("base64url")
  }
}

function stripOptionWithValue(args, option) {
  const result = []
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === option) {
      index += 1
      continue
    }
    result.push(args[index])
  }
  return result
}

function stripFlag(args, option) {
  return args.filter((value) => value !== option)
}

export function buildBridgeArgs(args, { backend, host, port }) {
  let result = stripOptionWithValue(args, "--username")
  result = stripOptionWithValue(result, "--password")
  result = stripFlag(result, "--single")
  result = stripFlag(result, "--allow-firewall")
  if (!hasOption(result, "--backend")) result.push("--backend", backend)
  if (!hasOption(result, "--host")) result.push("--host", host)
  if (!hasOption(result, "--port")) result.push("--port", String(port))
  return result
}

export function buildDaemonArgs(args, { backend, host, port }) {
  return buildBridgeArgs(args, { backend, host, port })
}

export function bridgeEnvironment(environment, username, password) {
  return {
    ...environment,
    HARNESS_REMOTE_USERNAME: username,
    HARNESS_REMOTE_PASSWORD: password,
    HARNESS_REMOTE_LAUNCHED_BY_LAUNCHER: "1"
  }
}

export function canListen(port, host) {
  return new Promise((resolve) => {
    const probe = net.createServer()
    probe.unref()
    probe.once("error", () => resolve(false))
    probe.listen(port, host, () => probe.close(() => resolve(true)))
  })
}

function bindProbeHosts(host) {
  const normalized = host.trim().toLowerCase()
  if (normalized === "0.0.0.0") {
    // A v4 wildcard can coexist with a more specific v4 listener on Windows. That listener wins
    // for its address, so accepting the wildcard would expose a different service to the client.
    // Do not also probe IPv6 here: an IPv4-only bind does not claim ::1 and IPv6 may be disabled.
    return ["0.0.0.0", "127.0.0.1", ...lanAddresses()]
  }
  if (normalized === "::") {
    return ["::", "::1", "127.0.0.1", ...lanAddresses()]
  }
  return [host]
}

/**
 * A wildcard listener can coexist with a more specific listener on Windows. Probe the wildcard,
 * loopback, and local interface addresses so localhost cannot silently resolve to another service.
 */
export async function canListenForBind(port, host, probe = canListen) {
  for (const probeHost of new Set(bindProbeHosts(host))) {
    if (!(await probe(port, probeHost))) return false
  }
  return true
}

export function harnessPortUnavailableMessage(port, host) {
  return `Harness Remote cannot use ${host}:${port} because another service is already listening there. Choose another --port or omit --port to select one automatically.`
}

export async function findAvailablePort(startPort = 4097, host = "0.0.0.0", attempts = 20, excludedPorts = []) {
  const excluded = new Set(excludedPorts)
  for (let offset = 0; offset < attempts; offset += 1) {
    const port = startPort + offset
    if (port > 65_535) break
    if (excluded.has(port)) continue
    if (await canListenForBind(port, host)) return port
  }
  throw new Error(`No available port found from ${startPort} through ${Math.min(65_535, startPort + attempts - 1)}.`)
}

export function lanAddresses(interfaces = networkInterfaces()) {
  const candidates = []
  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) candidates.push({ name, address: address.address })
    }
  }
  const preferred = candidates.filter(({ name }) => !VIRTUAL_INTERFACE.test(name))
  return [...new Set((preferred.length ? preferred : candidates).map(({ address }) => address))]
}

export function formatStartupSummary({ plan, addresses, port, username, password }) {
  const address = addresses[0]
  const machineAddress = address ? `${address}:${port}` : `<LAN address>:${port}`
  const lines = [
    "Harness Remote",
    "",
    "Connection",
    `  Address   ${machineAddress}`,
    `  Username  ${username}`,
    `  Password  ${password}`
  ]

  if (plan.mode === "daemon") {
    lines.push("", "Harnesses")
    for (const agent of plan.detected) lines.push(`  • ${agent}`)
  } else {
    lines.push("", `Harness  ${plan.backend}`)
  }

  lines.push("", "Manual setup: point your client at the address above with these credentials (see docs/API.md).")
  return `${lines.join("\n")}\n`
}

export function launcherUsage() {
  return `Usage: harness-remote [options]\n\nQuick start options:\n  --backend <name>       Select one of: ${supportedBackendText()} (on multi-agent machines, selects the daemon primary)\n  --single               Force the legacy single-backend path instead of the machine daemon\n  --host <host>          Bind host (quick-start default: 0.0.0.0)\n  --port <port>          Preferred port (default: 4097)\n  --username <username>  Override generated Basic Auth username\n  --password <password>  Override generated Basic Auth password\n  --cors <origin>        Allow a browser client from this exact origin; repeatable\n  --verbose              Forward all harness diagnostics, not only errors\n  --allow-firewall       Windows only: allow phones through Windows Firewall (asks for administrator permission)\n  --help                 Show this help\n\nThis fork serves PI only. It starts the machine daemon, which prints a pairing QR and serves the /v1 machine API.`
}

function spawnNodeEntrypoint(entrypoint, args, username, password) {
  const child = spawn(process.execPath, [entrypoint, ...args], {
    stdio: "inherit",
    env: bridgeEnvironment(process.env, username, password)
  })
  child.once("error", (error) => {
    process.stderr.write(`Failed to start Harness runtime: ${error.message}\n`)
    process.exitCode = 1
  })
  child.once("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal)
    else process.exitCode = code ?? 1
  })
  return child
}

async function main() {
  // A desktop/service launch can arrive with a shorter PATH than the user's shell. Add the known
  // per-user installer directories before choosing a backend, or an installed harness looks absent.
  ensureRuntimeExecutablePath()
  const args = process.argv.slice(2)
  if (hasOption(args, "--help")) {
    process.stdout.write(`${launcherUsage()}\n`)
    return
  }

  const plan = resolveLaunchPlan(args)
  const backend = plan.backend
  const host = optionValue(args, "--host") ?? "0.0.0.0"
  const defaultPort = 4097
  const requestedPort = Number(optionValue(args, "--port") ?? defaultPort)
  if (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65_535) {
    throw new Error("--port must be an integer between 1 and 65535")
  }

  let port
  if (hasOption(args, "--port")) {
    if (!(await canListenForBind(requestedPort, host))) {
      throw new Error(harnessPortUnavailableMessage(requestedPort, host))
    }
    port = requestedPort
  } else {
    port = await findAvailablePort(requestedPort, host)
  }

  let username = optionValue(args, "--username")
  let password = optionValue(args, "--password")
  if (Boolean(username) !== Boolean(password)) {
    throw new Error("--username and --password must be supplied together")
  }
  if (!username) ({ username, password } = generateCredentials())

  if (hasOption(args, "--allow-firewall")) {
    const result = allowNodeThroughWindowsFirewall()
    process[result.ok ? "stdout" : "stderr"].write(`${result.message}\n`)
  }

  const addresses = host === "0.0.0.0" ? lanAddresses() : [host]
  process.stdout.write(formatStartupSummary({ plan, addresses, port, username, password }))

  if (plan.mode === "daemon") {
    const daemonArgs = buildDaemonArgs(args, { backend, host, port })
    const daemonPath = fileURLToPath(new URL("./daemon-cli.js", import.meta.url))
    spawnNodeEntrypoint(daemonPath, daemonArgs, username, password)
    return
  }

  const bridgeArgs = buildBridgeArgs(args, { backend, host, port })
  const cliPath = fileURLToPath(new URL("./cli.js", import.meta.url))
  spawnNodeEntrypoint(cliPath, bridgeArgs, username, password)
}

function isDirectInvocation() {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
  }
}

if (isDirectInvocation()) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  })
}
