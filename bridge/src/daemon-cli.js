#!/usr/bin/env node
import path from "node:path"
import { createAcpProviderRuntime, resolveAcpProviderIDs, resolveAcpProviderLaunch } from "./acp-provider-runtime.js"
import { ApprovalDecisionStore } from "./approval-decision-store.js"
import { createApprovalDecisionServer } from "./approval-decision-server.js"
import { parseConfig, usage as bridgeUsage } from "./config.js"
import { ensureRuntimeExecutablePath } from "./executable-path.js"
import { createHarnessLogWriter } from "./harness-log.js"
import { harnessProfile } from "./harness-profiles.js"
import { canListenForBind, harnessPortUnavailableMessage, resolveLaunchPlan } from "./launcher.js"
import { loadMachineIdentity } from "./machine-registry.js"
import { MachineDaemon, createMachineDaemonServer } from "./machine-daemon.js"
import { PluginHost } from "./plugins/plugin-host.js"
import { createPluginServer } from "./plugins/plugin-server.js"

function requireValue(args, index, option) {
  const value = args[index + 1]
  if (!value || value.startsWith("--")) throw new Error(`${option} requires a value`)
  return value
}

function parsePort(value, option) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`${option} must be an integer between 1 and 65535`)
  return port
}

export function parseDaemonOptions(args, environment = process.env, detect = resolveLaunchPlan) {
  const bridgeArgs = []
  const options = {}

  for (let index = 0; index < args.length; index += 1) {
    const option = args[index]
    bridgeArgs.push(option)
    if (["--backend", "--host", "--port", "--username", "--password", "--acp-command", "--acp-arg", "--root", "--cors", "--state-dir"].includes(option)) {
      bridgeArgs.push(requireValue(args, index, option))
      index += 1
    }
  }

  // A daemon is started once per machine and is expected to work out what that machine has.
  // Resolve from PATH the way the launcher does, and let its message explain a machine without PI.
  const named = bridgeArgs.includes("--backend") || environment.HARNESS_REMOTE_BACKEND || environment.OMP_BRIDGE_BACKEND
  if (!named) bridgeArgs.push("--backend", detect(args).backend)

  return { config: parseConfig(bridgeArgs, environment), ...options }
}

export function daemonUsage() {
  return bridgeUsage()
}

export async function ensureHarnessPortAvailable({ port, host, canListenImpl = canListenForBind }) {
  if (await canListenImpl(port, host)) return
  throw new Error(harnessPortUnavailableMessage(port, host))
}

async function main() {
  // The embedded daemon owns harness discovery and launch. Recover the user-level install
  // directories here as well, so a desktop/service launch never hides PI.
  ensureRuntimeExecutablePath()
  let parsed
  try {
    parsed = parseDaemonOptions(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${daemonUsage()}\n`)
    process.exitCode = 1
    return
  }

  const { config } = parsed
  if (config.help) {
    process.stdout.write(`${daemonUsage()}\n`)
    return
  }

  const plan = resolveLaunchPlan(process.argv.slice(2))
  await ensureHarnessPortAvailable({ port: config.port, host: config.host })

  const identity = await loadMachineIdentity(config.stateDirectory)
  const daemon = new MachineDaemon(identity)
  const primaryProfile = harnessProfile(config.backend)
  const acpHosts = new Map()
  const writeHarnessLog = createHarnessLogWriter({ verbose: config.verbose })
  for (const providerID of resolveAcpProviderIDs(plan.detected, config.backend)) {
    const provider = harnessProfile(providerID)
    const launch = resolveAcpProviderLaunch(provider, {
      primary: provider.id === config.backend,
      config
    })
    const runtime = await createAcpProviderRuntime({ provider, launch, config })
    const acp = daemon.registerAcpHost(runtime.registration)
    acpHosts.set(provider.id, acp)
    acp.on("stderr", (line) => writeHarnessLog(provider.id, line))
    acp.on("exit", (error) => process.stderr.write(`[${provider.id}] ${error.message}\n`))
  }
  const acp = acpHosts.get(primaryProfile.id)
  if (!acp) throw new Error(`Primary harness ${primaryProfile.id} was not detected`)

  const machineServer = createMachineDaemonServer({
    daemon,
    config,
    primaryAcp: acp,
    serviceOptions: {
      ...daemon.hostEntry(primaryProfile.id).serviceOptions,
      snapshotDirectory: path.join(config.stateDirectory, primaryProfile.id),
      historyLoader: daemon.hostEntry(primaryProfile.id).serviceOptions.historyLoader,
      preserveListedTimestamps: primaryProfile.preserveListedTimestamps,
      hiddenSessionIDs: daemon.hostEntry(primaryProfile.id).modelCatalog.hiddenSessionIDs,
      reloadOnHistoryRefresh: primaryProfile.reloadOnHistoryRefresh,
      replaySettleMs: primaryProfile.replaySettleMs,
      promptSettleMs: primaryProfile.promptSettleMs
    }
  })
  // Authorization still belongs entirely to the underlying harness. This outer server adds only a
  // durable, authenticated record of decisions that a client has already seen succeed. Every other
  // request is delegated untouched to the existing machine stack.
  const approvalDecisionStore = new ApprovalDecisionStore({ machineID: identity.id, stateDirectory: config.stateDirectory })
  const pluginHost = new PluginHost({ stateDirectory: config.stateDirectory })
  const server = createPluginServer({
    innerServer: createApprovalDecisionServer({ innerServer: machineServer, config, store: approvalDecisionStore }),
    config,
    pluginHost
  })

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error)
    server.once("error", onError)
    server.listen(config.port, config.host, () => {
      server.off("error", onError)
      resolve()
    })
  })

  const managedResults = await daemon.startManagedHosts()
  if (process.env.HARNESS_REMOTE_LAUNCHED_BY_LAUNCHER === "1") {
    process.stdout.write("\nHarness Remote is ready. Keep this terminal open while you use it.\n")
  } else {
    process.stdout.write(`Harness daemon ready at http://${config.host}:${config.port}\n`)
    process.stdout.write(`Machine: ${identity.name} (${identity.id})\n`)
    process.stdout.write("Active agents:\n")
    for (const host of daemon.snapshot().agents) {
      if (host.id === primaryProfile.id) {
        process.stdout.write(`  • ${host.label} - primary (${host.transport.toUpperCase()})\n`)
        continue
      }
      process.stdout.write(`  • ${host.label} - managed ${host.transport.toUpperCase()}, ${host.state}\n`)
    }
  }
  for (const result of managedResults) {
    if (result.status !== "available") process.stderr.write(`[${result.id}] unavailable: ${result.error?.message ?? "startup failed"}\n`)
  }

  let shuttingDown = false
  const shutdown = () => {
    if (shuttingDown) return
    shuttingDown = true
    const closing = Promise.allSettled([daemon.close(), pluginHost.close()])
    server.close(() => { void closing.then(() => process.exit(0)) })
    setTimeout(() => process.exit(1), 5_000).unref()
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}

if (process.argv[1]?.endsWith("daemon-cli.js")) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  })
}
