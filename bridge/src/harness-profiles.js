import { findExecutable, findPiExecutable } from "./executable-discovery.js"
import { createPiHistoryLoader } from "./pi-session-history.js"
import { createAcpProviderRegistry, defineAcpProvider } from "./acp-provider-kit.js"

const COMMON_ACP_LIFECYCLE_CONTRACT = {
  sessionAuthority: "native-harness",
  create: "native-session",
  resume: "native-session-when-supported",
  stop: "native-abort",
  reconnect: "daemon-reconciliation"
}

const COMMON_CAPABILITIES = {
  sessions: true,
  prompt: true,
  abort: true,
  streaming: true,
  agents: false,
  diff: false,
  filesystemBrowser: true,
  questions: false,
  permissions: true,
  sessionRename: true,
  sessionDelete: true,
  // GET/POST /session/:id/mode list and switch the modes the harness itself advertises over ACP
  // (Claude Code's Manual/Accept edits/Plan/Auto/Bypass, Codex's approval presets, OpenCode's
  // build/plan). A harness that advertises none answers with an empty list.
  sessionModes: true,
  // What a prompt decoded while the harness is still working does. `steer` posts it into the live
  // turn, where the official adapter documents that behavior; `queue` holds it until that turn
  // completes, which is what every other ACP harness does. The UI presentation of one Send falls out
  // of this capability, so it must match what AcpService actually does per harness.
  midTurnPrompt: "queue"
}

export const HARNESS_PROFILES = {
  pi: defineAcpProvider({
    id: "pi",
    label: "PI",
    // @automatalabs/pi-acp embeds PI through its published SDK and runs on Node. Version 0.5.0
    // advertises PI's credential- and provider-filter-aware model catalog directly over ACP, so
    // Harness Remote must not launch a second native `pi` process just to filter membership.
    // npx cannot reliably infer a scoped package's executable from a package spec. Add the package
    // explicitly and invoke the binary the package publishes, otherwise npm may try to execute the
    // literal package spec and exit 127 on a real machine.
    command: process.platform === "win32" ? "npx.cmd" : "npx",
    detectCommands: ["pi"],
    detectExecutable: findPiExecutable,
    launchPriority: 40,
    args: ["--yes", "--package=@automatalabs/pi-acp@0.5.0", "pi-acp"],
    adapterCommand: "pi-acp",
    permissionMode: "prompt",
    historyLoader: createPiHistoryLoader(),
    preserveListedTimestamps: true,
    // PI journals are authoritative for transcript and title metadata. session/load is a live-session
    // operation and cannot be used as a refresh primitive because PI rejects a second open.
    reloadOnHistoryRefresh: false,
    preferListedTitles: true,
    // Keep the replay tail for the one real session/load used when the bridge takes ownership to prompt.
    replaySettleMs: 250,
    // PI can acknowledge session/prompt before its final session/update notifications arrive. Keep
    // that same short drain window around a completed prompt so late reasoning closes as Done.
    promptSettleMs: 250,
    // Current PI ACP calls this `thinkingLevel`. The aliases are harmless compatibility hints for
    // adapter versions that rename the wire id; a variant is emitted only when that option exists.
    modelVariantConfigIDs: ["thinkingLevel", "thinking_level", "thinking"],
    lifecycleContract: COMMON_ACP_LIFECYCLE_CONTRACT,
    sessionContract: {
      authority: "native-harness",
      discovery: "native-list",
      transcript: "native-journal-authoritative",
      externalWriterObservation: "supported-via-journal",
      continuation: "session-load",
      writerOwnership: "claim-on-session-load",
      stop: "owned-session-native-cancel"
    },
    capabilities: {
      ...COMMON_CAPABILITIES,
      models: true,
      todos: false,
      commands: true,
      actions: false,
      sessionRename: true,
      sessionDelete: true,
      // pi-acp advertises no session modes, and reopening a Session over ACP only to look for them
      // can crash its replay ("replayEntry is not a function") on Sessions the journal reads fine.
      sessionModes: false
    }
  })
}

const ACP_PROVIDER_REGISTRY = createAcpProviderRegistry(Object.values(HARNESS_PROFILES))

export function harnessProfile(id) {
  return ACP_PROVIDER_REGISTRY.get(id)
}

export function acpProviderProfile(id) {
  return ACP_PROVIDER_REGISTRY.get(id)
}

export function listAcpProviderProfiles() {
  return ACP_PROVIDER_REGISTRY.list()
}

/**
 * The harness and its ACP adapter are two different installations. `pi` from the project's own
 * installer puts the harness on PATH and no adapter with it, so detecting the harness and then
 * assuming `npx` can fetch an adapter is how a machine with PI installed ends up unable to run PI.
 *
 * An adapter already on PATH is preferred over fetching one: it is what the user installed, it
 * starts without a network round trip, and it sidesteps environments where `npx` cannot link a
 * binary - which is exactly what happens under proot on Android.
 */
export function resolveAcpLaunch(profile, { find = findExecutable, platform = process.platform } = {}) {
  if (!profile.adapterCommand) {
    // Detection finds a harness through PATHEXT, so on Windows it can be only an npm `.cmd` shim.
    // spawn() without a shell cannot run a bare name that resolves to a
    // shim and fails with ENOENT. Launch the exact file detection found; the ACP client already
    // runs `.cmd`/`.bat` paths through cmd.exe.
    const command = platform === "win32" ? find(profile.command) ?? profile.command : profile.command
    return { command, args: [...profile.args], source: "harness" }
  }
  const installed = find(profile.adapterCommand)
  if (installed) return { command: installed, args: [...(profile.adapterArgs ?? [])], source: "path" }
  return { command: profile.command, args: [...profile.args], source: "npx" }
}
