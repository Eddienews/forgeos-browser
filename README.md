# ForgeOS Browser

**A private, local-first browser built for humans — and prepared for trusted AI agents.**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Build](https://github.com/Eddienews/forgeos-browser/actions/workflows/build.yml/badge.svg)](https://github.com/Eddienews/forgeos-browser/actions)
[![Tests](https://img.shields.io/badge/tests-449%20passing-brightgreen)](https://github.com/Eddienews/forgeos-browser/blob/main/tests/run-tests.js)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20·%20macOS%20·%20Linux%20·%20Pi-blue)](https://github.com/Eddienews/forgeos-browser/releases)
[![Telemetry](https://img.shields.io/badge/telemetry-zero-orange)](https://github.com/Eddienews/forgeos-browser/blob/main/PRIVACY_MODEL.md)

ForgeOS Browser is an educational, open-source study of what a browser should look like in the age of AI agents: a trust boundary between humans, websites, and autonomous agents. It is **not a production browser** and sends **zero telemetry**.

## Why it exists

Mainstream browsers treat AI as a surface feature. ForgeOS Browser treats the agent as a potentially untrusted entity that needs a structural containment wall:

- **Content is untrusted data** — every page is a sandboxed, unprivileged surface
- **Reading is automatic** — the agent can read
- **Acting requires human approval** — the agent proposes, the user disposes

## Features

- 🛡 **Ad/tracker blocking** — EasyList + EasyPrivacy (110k network rules, trie-optimized, ~µs/request) + cosmetic filtering (13k+17k rules, DOM removal)
- 🧬 **Fingerprint posture** — generic browser UA and restrictive permission defaults; engine-exposed entropy is measured and documented, with page shims intentionally disabled pending a sandbox-safe design
- 🍪 **Cookie policy** — third-party cookies blocked, per-mode storage isolation (Standard/Strict/Ephemeral)
- 🚫 **Prompt-injection scanner + observation filter** — the scanner reports; the filter acts, neutralising planted instructions before any model reads the page (the page itself is never modified)
- 🔌 **Agent API** — localhost-only, capability-token-gated HTTP surface (read/navigate/control/full scopes, TTL, rotation, private token storage, rate limits, bounded private request audit) for external agents
- 🧩 **MCP server** — `mcp/forgeos-mcp.js` lets Claude Code, Claude Desktop, Cursor or any MCP client use the Agent API as tools. Same rules: the agent reads only its own tab, and opening a page or acting with consequences waits for you in the browser
- 🤖 **Agent capabilities** — `GET /snapshot` (page text + a numbered table of interactive elements), `POST /act` (click/type/select/scroll by index), `POST /task` (bounded observe → decide → act loop). Reading is automatic; acting stops at a native dialog when it commits you
- 🔑 **Bring your own inference key** (Settings → AI Agent) — the `/task` loop runs on a built-in offline decider with no key at all; paste a [TypeSafe (Jev)](https://console.typesafe.ai/settings/keys) key and each step is instead decided by the model (`jev-latest`), one request per step, with the answer chosen from the page rather than generated. Stored in its own file, never in settings; never logged, never returned by any endpoint. A provider failure degrades to the offline decider instead of failing the run
- ⚙️ **Trust presets** — one decision releases a whole provider ecosystem (Google, Microsoft, Apple, Social), reversible
- 🔐 **No-credentials policy** — identity-provider sign-in is intercepted with an honest notice; credentials stay in your main browser
- 🕵️ **Zero telemetry** — ForgeOS sends nothing about you anywhere; Settings shows only aggregate local-audit health. Installed builds ask GitHub once a day whether a newer release exists (no identifier; can be turned off). The one opt-in exception is your own inference key: with it set, each `/task` step sends the filtered page observation to that provider

## Security model

See [SECURITY_MODEL.md](SECURITY_MODEL.md), [THREAT_MODEL.md](THREAT_MODEL.md), [PRIVACY_MODEL.md](PRIVACY_MODEL.md), [ARCHITECTURE.md](ARCHITECTURE.md).

**Central rule:** the agent's reads are automatic; acting is not. The line is drawn at consequence, not mechanism — following a link or scrolling is free, while buying, paying, deleting, logging out, submitting a form or downloading stops at a native dialog first. Credential and payment fields are never filled automatically.

## Benchmarks

Measured vs Brave/Chrome/Edge on the same machine (see [results/BENCHMARK.md](results/BENCHMARK.md)):

| Test | ForgeOS | Brave | Chrome | Edge |
|---|---|---|---|---|
| adblock-tester (0-100) | **95** | 96 | 77 | 48 |
| turtlecute (/132) | **94** | ~83 | 30 | 9 |
| CYT canvas/audio/WebGL | **engine-exposed (documented)** | randomized | exposed | exposed |
| Telemetry | **zero** | minimal | massive | massive |

## Build & run

```bash
npm install
npm start                 # dev
npm test                  # 466 unit tests
npm run package           # electron-packager for host platform
node scripts/make-portable.js   # portable zip
# cross-platform: node scripts/package.js --platform=linux,darwin --arch=x64,arm64
```

Portable mode: place a `.portable` marker file next to the executable to keep runtime data local.

### YouTube video and transcript plugins

The toolbar download and transcript actions use a local
[`yt-dlp`](https://github.com/yt-dlp/yt-dlp) installation. Current YouTube
support also requires FFmpeg plus either Deno 2.3+ or Node 22+. ForgeOS detects
these tools without launching them and never installs or updates them silently.

On macOS with Homebrew:

```bash
brew install yt-dlp ffmpeg
```

See the official [yt-dlp installation guide](https://github.com/yt-dlp/yt-dlp#installation)
for Windows and Linux. Restart ForgeOS after installing dependencies. Every job
still requires explicit approval, supports cancellation, writes only to the
downloads directory, and returns actionable errors. Transcript jobs keep clean
`.txt` output for reading alongside timestamped `.vtt` captions for playback
and editing. Video jobs require H.264 video and AAC audio so the resulting MP4
plays in QuickTime and broadly compatible players; an unavailable compatible
format is reported instead of producing a misleading audio-only MP4. Download
only content you are authorized to save.

### Use ForgeOS from an MCP client

`mcp/forgeos-mcp.js` is a Model Context Protocol server for Claude Code,
Claude Desktop, Cursor and other MCP clients. It needs Node 18+ and a checkout
of this repository; it has no dependencies. With ForgeOS Browser running:

```bash
claude mcp add forgeos -- node /path/to/forgeos-browser/mcp/forgeos-mcp.js
```

For Claude Desktop or another client that takes a JSON configuration:

```json
{ "mcpServers": { "forgeos": { "command": "node", "args": ["/path/to/forgeos-browser/mcp/forgeos-mcp.js"] } } }
```

| Tool | What it does |
| --- | --- |
| `browser_status` | Checks that the browser is reachable: privacy mode and number of tabs, never their titles or addresses |
| `read_page` | Text and numbered links, buttons and fields of the agent tab, with planted instructions removed |
| `open_url` | Opens an address in the agent tab after you approve it in the browser |
| `read_pages` | Reads up to 10 public pages off screen after you approve the whole list once. Text and links only, without your cookies |
| `act_on_page` | Click, type, choose, scroll or wait; actions with consequences ask you first |
| `run_task` | Runs the built-in agent loop toward a goal |

`--read-only` offers only `browser_status` and `read_page`. This limits what the
model is shown; the bridge still reads the browser's full-scope token, so the
approval dialogs remain the boundary. The bridge reads that token from the
per-user data folder (or the repository root for `npm start`) and follows it
when the browser restarts or renews it; `--token-file` and `--port` override
the defaults. The packaged browser cannot run the bridge itself, because its
Node mode is disabled.

The agent tab is readable only while it is the tab on screen. If you switch to
one of your own tabs, the tools refuse until you switch back.

### Run on each platform

**Windows**
```bash
# Option A — dev
npm install && npm start
# Option B — packaged exe
npm run package
dist\ForgeBrowserLab-win32-x64\ForgeBrowserLab.exe
# Option C — portable zip (no install, runs from USB)
node scripts/make-portable.js
# unzip dist\ForgeBrowserLab-portable-win32-x64.zip → run ForgeBrowserLab.exe
```

**macOS**
```bash
npm install && npm start
# packaged app:
npm run package
open dist/ForgeBrowserLab-darwin-x64/ForgeBrowserLab.app   # Intel
open dist/ForgeBrowserLab-darwin-arm64/ForgeBrowserLab.app # Apple Silicon
```
Unsigned CI builds: first launch via right-click → Open → Open.

**Linux (x64)**
```bash
npm install && npm start
npm run package
./dist/ForgeBrowserLab-linux-x64/ForgeBrowserLab
```

Install for your user, with a launcher entry and icon (no root needed):
```bash
npm run install:linux                    # package, then install to ~/.local/share/forgeos-browser
bash scripts/install-linux.sh --default  # also make it the default browser
bash scripts/install-linux.sh --uninstall
```
The window has no title bar on Linux; Full screen, Close and (where the desktop
supports it) Minimize are at the right end of the toolbar.
Your profile stays in `~/.config/ForgeOS Browser`. Links opened from other
applications arrive as new tabs in the running browser.

**Raspberry Pi (arm64, Pi 4/5)**
```bash
npm install && npm start
npm run package -- --platform=linux --arch=arm64
./dist/ForgeBrowserLab-linux-arm64/ForgeBrowserLab
```
> armv7l (32-bit Pi) is NOT supported — Electron dropped 32-bit ARM. Use a 64-bit OS (Raspberry Pi OS arm64).

### CI builds (no local compile)

Every version tag (`v0.8.7`, …) triggers GitHub Actions to build all 5 targets:
Windows x64 · macOS x64/arm64 · Linux x64/arm64. The workflow publishes the
portable ZIPs to the tag's **GitHub Release**; the original Actions artifacts
remain available for CI inspection.

### Version policy

Every user-visible fix or improvement increments the application version before
the build is distributed. Fixes use a patch increment, features use a minor
increment, and incompatible releases use a major increment. The current version
is always visible in the browser toolbar and in Settings. Unit verification
fails if `package.json` and `package-lock.json` do not match.

### Public ad-block benchmarks

Run the non-gating live benchmark against TurtleCute, AdBlock Tester, a broad
186-target test, Can You Block It, and the archived d3ward reference:

```bash
npm run test:adblock:public
npm run test:adblock:public -- --target=turtlecute
```

The benchmark requires internet access and runs every site in a fresh in-memory
session with the same network engine, filter lists, cosmetic filtering, and
page sandbox as ForgeOS Browser. It never reads or modifies the user's browser
profile. Public scores can change independently of the repository, so they are
reported for regression analysis but do not gate CI.

## Architecture

```
src/
├── main.js               Electron shell (window, tabs, WebContentsView)
├── main/                 main-process modules composed by main.js
│   ├── agent-actions.js     agent observe / act / human approval
│   ├── downloads.js         download registry + approval-gated plugin jobs
│   ├── page-injection.js    cosmetic rules and browser-owned page styling
│   ├── page-output.js       print and save as PDF
│   ├── update-notice.js     daily update notice
│   └── smoke.js             --smoke self-check
├── engine/               pure, testable core
│   ├── filter-engine.js      network blocking (suffix trie)
│   ├── cosmetic-engine.js    element-hiding rules
│   ├── fingerprint*.js       exposure map + UA/permission posture
│   ├── agent-view.js         untrusted-context boundary
│   ├── credential-policy.js  no-credentials gate
│   └── ...                 testable browser policy and state modules
├── ext/
│   ├── electron-adapter.js  webRequest + cookie policy wiring
│   ├── agent-api.js         localhost capability API
│   ├── plugins.js           approval-gated yt-dlp jobs
│   └── ytdlp-tools.js       discovery, commands, output conversion
└── renderer/              single-bar walnut-glass UI
mcp/
└── forgeos-mcp.js        MCP server over the Agent API (plain Node)
```

The prioritized product backlog lives in [`FEATURE_LIST.md`](FEATURE_LIST.md).

## Disclaimer

**Educational laboratory prototype.** Not a production browser. Not an anonymity tool (see THREAT_MODEL "Out of Scope"). Some identity providers block embedded Chromium; ForgeOS Browser does not pretend to be Chrome — credentials belong in your main browser.

## License

MIT — see [LICENSE](LICENSE). Contributions welcome: issues, PRs, and threat-model reviews.
