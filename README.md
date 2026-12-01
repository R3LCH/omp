# OMP — Portable Private Harness

[Русский](README.ru.md) · [Agent setup](SETUP.md)

Code-only export of the actual local OMP harness: durable repository tasks, native check receipts, source-aware navigation contracts, exact operator approvals, swarm/roster orchestration, failover, local-only Entire integration and publication protection. This is an extension layer for the genuine OMP client, not a replacement chat client or an export of an account.

## Included

- `agent/extensions/`: actual harness, swarm and supporting extension source; dependency-complete relative library layout, including `opencode-free.ts` and `lib/network/`.
- `agent/agents/`: generic engineering roles. No private prompts/persona/configuration or skills.
- `agent/tooling/`: pinned public OMP 18.20.3 SDK, TypeScript, parsers and browser-driver dependencies. Dependencies are downloaded, never vendored from private caches.
- `security/`: optional Linux containment, fixed-egress gate and owned host/browser policy implementation. No private transport profile, approved addresses, credentials or browser profile.
- Existing source regressions and isolated clean-home installer/publication tests.
- `external-dependencies.json`: pinned public native dependency URLs and SHA256 digests, including wireproxy and optional Antigravity proxy; binaries are acquired on the colleague's machine, not copied from the owner's installation.

The generic provider integration code is included: the OpenCode free catalog, MiMo/DeepSeek native tool aliases and question dialog, Google Antigravity native OAuth/context compatibility, provider-scoped proxy/relay routing, and the existing standalone WARP egress manager. These run inside the colleague's genuine OMP; there is no second chat client. Account records/tokens, personal IP mappings, saved model selections, private transport exports, private group/service credentials, skills and personal Zen state are not distributed. Each colleague configures their own inputs using [SETUP.md](SETUP.md).

| Integration | Exported implementation |
|---|---|
| OpenCode free and MiMo/DeepSeek | Public free-model catalog, native request templates, streamed output/cancellation, guarded native tool compatibility |
| Google Antigravity | Native account login/refresh wrapping, context preservation, provider-only proxy and public relay compatibility |
| Provider network | `/network status`, `/network google`, standalone `/network rotate`, own wireproxy dependency and locally generated state |
| Claude privacy | Explicit colleague-reviewed exits, initial `BLOCKED`, fixed transport, fail-closed streams and same-set technical recovery |

The standalone free-provider manager retains its original bounded retry/egress behavior. The contained session route instead uses its supplied loopback bridge and never rotates or replays quota responses. Neither source tests nor a changed public address establish account eligibility, quota reset or model access.

## Install

Requirements: Bun 1.4.4+, Git and a compatible genuine OMP 18.20.3 host. `gitleaks` is mandatory for publication. Optional Linux security additionally needs Python 3.12+, bubblewrap, libseccomp, nftables, systemd, OpenSSH, OpenBSD netcat, an actual compatible Xray and a supported browser.

```sh
bun install --ignore-scripts --no-env-file --frozen-lockfile --cwd agent/tooling
bun run doctor
bun run setup --model YOUR_PROVIDER/YOUR_AVAILABLE_MODEL
```

Replace the model with one actually available in your own OMP account. Setup copies only reviewed public agent files and writes a new non-secret roster. It refuses changed existing files instead of overwriting them. Tooling dependencies are linked to this checkout: retain its location. For an existing installation, review conflicts and migrate manually; do not delete existing protection/auth files to force installation.

Install the genuine OMP host using its upstream instructions: https://github.com/can1357/oh-my-pi . The SDK dependency is not silently installed as a replacement global client. This harness uses OMP-specific `ExtensionAPI`, `pi.zod`, `pi.pi.AgentRegistry` and registered native task APIs. Shared dollar budgets additionally require native `costGate` support; an extension alone cannot enforce a provider-wide budget. Start a fresh ordinary OMP process after installation. Use `/harness preflight`; do not infer host compatibility merely from successful TypeScript compilation.

The harness is installed under `~/.omp/agent`; no authentication, saved history, private global configuration or browser policy is installed by this command. Entire is optional and inert unless the operator explicitly enables local-only tracking in a clone. Its executable is resolved from `ENTIRE_BIN` or `PATH`; session/checkpoint data must stay local.

## Verification

```sh
bun run test
bun run typecheck
bun run check:install
bun run audit
```

`doctor` imports the harness and checks real dependencies, inventory and the shipped public free-model catalog. `check:install` installs into a disposable clean home, verifies the installed adapter against an offline SSE fixture, then launches actual native OMP and checks free-model selection, exported commands and native Google OAuth registration without owner credentials. It does not send an authenticated model request or claim browser protection. Optional security cases use real isolated sockets and kernel/browser fixtures; some require an ordinary host terminal rather than an already-contained OMP tool. See `SETUP.md` before privileged changes.

## Browser and network security

Setup does not alter any browser. The optional reviewed security sources require the colleague's own private configuration and explicit operator install. Managed Firefox-family policies disable WebRTC and geolocation; calling/location features will be unavailable. No Zen-specific files or personal policy/profile snapshots are included. Browser timezone, fonts and other ordinary fingerprint values are not spoofed or concealed by disabling these APIs. Browser heuristics do not prove the provider-visible IP, DNS/IPv6 containment, subscription access or absence of account blocks.

The fixed approved-egress gate starts `BLOCKED`, needs an explicit initial `/privacy arm`, closes streams on technical failure and recovers only after fresh verification of the same approved set. Manual trip remains closed. Requests/tools are never automatically replayed. A remote transport can still choose different public exits for different destinations; polling witnesses cannot guarantee the first packet at a remote provider uses a particular exit. Shared-CDN blocking affects unrelated services and must be explicitly reviewed by the operator.

## Sharing and publication

This repository is intended to remain **private**. `.gitignore` excludes skills, Zen/browser state, local auth/configuration, databases, logs, images and Entire/runtime state; `publication.json` is the authoritative default-deny file inventory. Unknown files and symlinks are refused. `bun run audit` scans the exact reviewed files with the actual redacting secret scanner; a successful scan is necessary, not a guarantee that every private semantic detail was detected.

Before pushing, an outside operator must install/review the mandatory Git scanning hook. No active hook is supplied or modified automatically by this export. The unchanged publication guard refuses attempts to weaken protection. Never bypass it, never allowlist scanner findings automatically, never publish session/checkpoint/shadow refs, and push only an explicit normal branch. No broad staging or all-ref publication.

Each colleague supplies their own credentials locally, selects their own models and reviews privileged network impact. Do not copy the owner's `.omp`, `.config`, private network exports, browser directories or runtime state into this repository.

## Provenance

`source-provenance.json` records original code hashes and export transformations, not private transcripts. Runtime packages retain their upstream licenses. `security/LICENSE` covers the included security implementation; the project-level license covers original export integration. No warranty of account access or geographic undetectability is made.
