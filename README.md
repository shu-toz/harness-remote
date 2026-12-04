# Harness Remote (PI-only fork)

A PI-only Harness Remote bridge. It runs a local machine daemon that serves your native PI coding-agent sessions over HTTP, so a client you build can list, read, prompt and stop them from another device. Code, credentials and native Sessions stay on the machine.

This is a fork of [giuliastro/harness-remote](https://github.com/giuliastro/harness-remote) (Apache-2.0), reduced to the `pi` harness. The web app, Electron shell and Android app were removed. Credit for the original design and bridge goes to the upstream project; see `LICENSE`.

## Requirements

- Node.js 20 or newer.
- PI installed and on `PATH` (or set `PI_PATH`, or place it under `~/.pi/agent/bin`).
- The ACP adapter `@automatalabs/pi-acp`. Use `pi-acp` if it is on `PATH`. Otherwise the bridge fetches `@automatalabs/pi-acp@0.5.0` through `npx --yes` on first start, which needs network access.

## Run it

From a checkout:

```sh
npm install
node bridge/src/launcher.js
```

Or straight from GitHub:

```sh
npx github:shu-toz/harness-remote#pi-only
```

Options (all optional):

| Option | Meaning |
|---|---|
| `--root <path>` | Directory the bridge may open sessions in. Repeatable. Defaults to the current directory. |
| `--port <port>` | Preferred port. Default `4097`; if omitted, the next free port is chosen. |
| `--host <host>` | Bind address. Default `0.0.0.0` from the launcher, so phones on the LAN can reach it. |
| `--cors <origin>` | Allow a browser client from this exact origin. Repeatable. Not needed for native clients. |
| `--username`, `--password` | Set Basic Auth credentials yourself. Must be given together. |
| `--single` | Start only the bare bridge instead of the machine daemon. |
| `--verbose` | Show all harness diagnostics. |

Without `--username` and `--password`, the launcher generates a username (`harness`) and a random password, and prints both at startup.

On startup the daemon prints a pairing QR code, valid for 5 minutes. Scan it from your client to pair the phone. The QR carries a one-time token, not the password. The password is returned only when the token is claimed. Pairing needs a non-loopback bind; a loopback-only daemon prints a notice instead.

## Building a client

[`docs/API.md`](docs/API.md) is the reference for a mobile or desktop client of this daemon. It covers Basic Auth, the QR pairing flow, every HTTP route, the event stream, the PI session lifecycle, and attachment limits. Only the `pi` harness is served.

## Tests

```sh
npm test
```

This runs `node --test` inside `bridge/`.

## Layout

- `bridge/src/launcher.js`: quick-start entry point. Picks the daemon plan and starts the daemon.
- `bridge/src/daemon-cli.js`: the machine daemon process.
- `bridge/src/server.js`: the PI bridge (sessions, prompts, permissions, events).
- `bridge/src/pairing-server.js`: QR pairing grant and claim.
- `docs/`: [`QUICK_START.md`](docs/QUICK_START.md), [`API.md`](docs/API.md), [`PLUGINS.md`](docs/PLUGINS.md), [`NATIVE_SESSION_RELIABILITY_CONTRACT.md`](docs/NATIVE_SESSION_RELIABILITY_CONTRACT.md), [`DEPENDENCIES.md`](docs/DEPENDENCIES.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
