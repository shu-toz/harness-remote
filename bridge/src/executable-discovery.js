import fs from "node:fs"
import path from "node:path"
import { homedir } from "node:os"

function executableNames(name, platform = process.platform) {
  if (platform !== "win32") return [name]
  const extensions = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .filter(Boolean)
    .map((extension) => extension.toLowerCase())
  // npm publishes a POSIX shim beside its .cmd shim. Windows must prefer a runnable
  // PATHEXT candidate so version probes and ACP launches never select that shell script.
  return [...extensions.map((extension) => `${name}${extension}`), name]
}

function executable(candidate, { platform = process.platform, exists = fs.existsSync, access = fs.accessSync } = {}) {
  if (!exists(candidate)) return false
  if (platform === "win32") return true
  try {
    access(candidate, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function findExecutable(name, { pathValue = process.env.PATH ?? "", platform = process.platform, exists = fs.existsSync, access = fs.accessSync } = {}) {
  for (const directory of pathValue.split(path.delimiter).filter(Boolean)) {
    for (const candidate of executableNames(name, platform)) {
      const fullPath = path.join(directory, candidate)
      if (executable(fullPath, { platform, exists, access })) return fullPath
    }
  }
  return null
}

/**
 * PI's installer puts its launcher in `~/.pi/agent/bin` and adds that directory to the user's
 * PATH. Windows applications (and terminals opened before the installer ran) can keep an older
 * environment for the rest of the session, which made an installed PI invisible even though its
 * Session journals were there. The history loader already treats this directory as PI's home, so
 * executable discovery uses the same fallback instead of requiring a fresh PATH.
 */
export function findPiExecutable(options = {}) {
  const configured = options.piPath ?? process.env.PI_PATH
  if (configured && executable(configured, options)) return configured
  const onPath = findExecutable("pi", options)
  if (onPath) return onPath
  const platform = options.platform ?? process.platform
  const home = options.homeDirectory ?? homedir()
  const agentDirectory = options.piAgentDirectory
    ?? process.env.PI_CODING_AGENT_DIR
    ?? path.join(home, ".pi", "agent")
  const names = platform === "win32" ? ["pi.cmd", "pi.exe", "pi.bat", "pi"] : ["pi"]
  return names
    .map((name) => path.join(agentDirectory, "bin", name))
    .find((candidate) => executable(candidate, options)) ?? null
}
