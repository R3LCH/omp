# Agent setup contract

Read this file before installation. Work on the colleague's machine, not by copying the export owner's runtime. The English/Russian READMEs describe the same installation. This repository is a harness layer for genuine OMP, not its private auth store or a substitute client.

## 1. Inventory, prerequisites and immutable boundaries

1. Inspect `publication.json`; run `bun run audit` after locked dependencies are installed. Reject unknown files, symlinks, credentials, history/checkpoints, skills and browser state. Never add scan exemptions automatically.
2. Require Bun >=1.4.4, Git and compatible genuine OMP18.20.3. Install OMP according to its upstream distribution at https://github.com/can1357/oh-my-pi . Do not replace an existing protected executable with a different SDK CLI to make a smoke test pass. Never import or rebuild the owner's custom binary from private caches.
3. Install dependencies with `bun install --ignore-scripts --no-env-file --frozen-lockfile --cwd agent/tooling`. No lifecycle scripts run. Keep this checkout: the installed tooling link points here. Native runtime packages may need a separately reviewed upstream native-artifact installation; report a missing artifact rather than claiming the host works.
4. Run `bun run doctor`; then the documented source tests and typecheck. No provider/account request is needed for these steps.
5. Credentials, provider identities, actual model choice, proxy addresses, native transport profile and approved public exits belong exclusively to the colleague. Request missing values privately from that operator; never invent them or put them in Git.

## 2. Install only the public agent layer

The operator selects a real available `provider/model` in their OMP. Run:

```sh
bun run setup --model YOUR_PROVIDER/YOUR_AVAILABLE_MODEL
```

A clean alternate home is supported for testing with `--home /absolute/clean-home`. Existing different files, rosters and tooling links cause a refusal before files are copied. Do not remove private/auth/protective files to override this refusal. Review/manual migration is required. No force flag is provided. No global OMP auth/config/model snapshot is installed. No skills are installed.

Restart ordinary OMP in the intended project directory, not a private application directory. Run `/harness preflight`; verify `xd://harness`, swarm/roster and the desired native model through the actual host, not just imports. Extensions depend on the OMP host's native task/agent APIs and Zod. Shared dollar budgets additionally need native `costGate`; if absent, state that it is unavailable. Do not emulate enforcement with a model counter.

Use native task start, recorded behavior/impact, exact `check` command/cwd, native execution receipts and integration links. Diagnostic source tests are not account or actual browser evidence. Inline self-review is not an independent restricted acceptance review. Preserve all approval/publication hooks.

Entire is optional. Its bridge uses `ENTIRE_BIN` or `PATH` and acts only in clones already explicitly configured by their operator for local-only tracking. Inspect installed CLI help for the current commands. Never enable automatic checkpoint/session upload, publish Entire/shadow refs or export transcripts. This setup does not modify Entire configuration.

## 3. Optional Linux browser/network containment

This section is deliberately operator-gated. Basic harness setup above does **not** install a firewall, arm a route, touch browser files or supply private transport state. Do not claim browser protection before actual host and browser verification.

Required: Linux with unprivileged user/network namespaces, Python3.12+, bubblewrap, libseccomp, nftables, systemd, OpenSSH, OpenBSD netcat, a genuine compiled native OMP executable, supported Firefox-family/Chromium browser and compatible Xray. Resolve required package names against the colleague's distribution. The Python production code uses the standard library. The exported `security/` source is the actual implementation; do not broaden it to desktop/network-manager access to make tests easier.

### Private inputs and explicit review

- Use the colleague's own HTTP(S) proxy. Configure from `security/` using `python3 -B privacy.py configure --proxy-stdin --country COUNTRY`; supply a credential-bearing URL through private stdin, not command history, agent output or repository files. A non-secret loopback URL can use `--proxy` explicitly.
- The selected private transport export must contain one supported encrypted VLESS/VMess/Trojan outbound and compatible TLS/REALITY transport. Preparation strips direct/block/routing metadata and refuses ambiguous/insecure alternatives. Keep it outside the checkout with owner-only permissions.
- This implementation's approved-set bootstrap is intentionally specific: exactly the explicitly reviewed current DE/PL pair, not arbitrary country-wide permission. Colleagues without that exact intended setup must stop and review the contract; do not fake it, silently accept another address or promise generic VPN portability.
- Review the impact of blocking all current published Cloudflare IPv4/IPv6 ranges. It can disrupt unrelated sites or the transport itself. Obtain the actual operator decision; there is no automatic privileged approval.
- Select a root-trusted native Xray path; do not copy any owner's transport credentials or binary. Do not embed private paths in this repository.

### Owned installation sequence

After the operator supplies and reviews private inputs, from `security/` in an ordinary host terminal:

```sh
python3 -B privacy.py doctor
python3 -B privacy.py install
python3 -B host_policy.py prepare \
  --profile "$HOME/.config/omp-claude-privacy/selected-profile.json" \
  --xray /OPERATOR_SELECTED_TRUSTED_XRAY \
  --approve-current-de-pl-pair --accept-shared-cdn-impact
python3 -B browser_policy.py install
sudo python3 -B host_policy.py install \
  --config "$HOME/.config/omp-claude-privacy/bootstrap.json"
sudo python3 -B host_policy.py verify
python3 -B default_omp.py install
```

The Xray path is an operator input, not a bundled executable. Sudo/root actions must be performed by the actual operator in the ordinary terminal, never from a tool attempting to escape containment. `prepare` measures unauthenticated witnesses and refuses private configuration replacement; it is not arming. Root installation requires trusted source/executable parents and journals owned files. Upgrade an already-owned installation with `browser_policy.py upgrade`, `sudo host_policy.py upgrade --config ...`, then `sudo host_policy.py verify`; never uninstall first to create a protection gap. Source fingerprint mismatch intentionally blocks launching the default entry until the owned upgrade completes.

Restart all affected ordinary browsers. Inspect actual loaded policies and test both protected denial when closed and unrelated proxy access. Host `verify` reports `browserRuntimeVerified:false` even when kernel/files match: that is an honest limit, not failure to conceal. Use actual disposable-profile fixtures (`python3 -B tests/browser_scenarios.py firefox`, or the supported actual browser name) and separately observe the real restarted personal browser. Do not read/copy its profile or expose GUI/D-Bus sockets to coding tools.

Managed Firefox-family policy disables WebRTC and geolocation, so calls/location features are lost. It does not hide timezone/fonts/locale/identity and is not an account-ban guarantee. Chromium policy is routing enforcement; do not assert identical API behavior without actual proof. No personal Zen files are exported.

Gateway startup is `BLOCKED`. In a fresh ordinary OMP session the operator initially uses `/privacy status`, `/privacy arm`. Only the primary operator control channel may arm/trip; tools and nested clients cannot. Technical `TRIPPED` recovery verifies the same immutable approved set/fixed transport with bounded backoff, admits only new connections, and never resumes tools/replays requests. Manual `/privacy trip`, initial blocks, cancellation and persistence failure remain closed. No IP/quota rotation is included. Remote egress witnesses are not packet-level attestation for every provider destination.

Use `bun test tests/recovery.test.ts` from `security/` for the real-socket closed-channel scenarios. Kernel and browser regressions require an actual host-compatible environment; inherited netfilter-netlink refusal inside ordinary protected OMP is not permission to disable the filter. Record the exact unavailable proof rather than fabricate it.

## 4. Publication is a separate operator boundary

Keep GitHub visibility private. Run `bun run audit` on the complete default-deny inventory, inspect every finding and fix its source. Before publishing, an outside operator must install/review the mandatory actual Git scanning hook; the agent must not weaken hooks, scanners or local-only Entire settings. This repository intentionally does not auto-create an active protected hook.

Commit only reviewed source files; push one explicit normal branch. No transcript/history/checkpoint/shadow refs, mirror/all-ref push, broad staging, direct API file upload or hook bypass. Verify the actual remote privacy and commit after publication. If the hook, authority or network is unavailable, state the exact blocker; never report an empty private repository as a completed code publication.

## 5. Completion evidence

Report separately: (a) code/dependency tests and doctor, (b) actual native host loading, (c) optional host kernel/file verification, (d) actual restarted browser observations, (e) authenticated model/tool/stream/cancellation journey if requested and possible, (f) actual private GitHub branch publication. Success in one category does not substitute for another. Never include private probe values, network exports, account IDs, tokens, browser snapshots or transcripts in a deliverable.
