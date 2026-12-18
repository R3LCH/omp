# Repository reliability in OMP

The entry point is `extensions/harness-reliability.ts`; implementation modules and regression scenarios live in `extensions/lib/reliability/`. The model-facing device is `xd://harness`; `/harness`, `/harness preflight` and `/harness queue` show operator summaries.

## What this changes

- Native TypeScript/JavaScript navigation uses a pinned, local TypeScript language server. A `.git` marker makes the server available when OMP starts in an aggregate workspace; tsserver still resolves opened files against their actual project configuration. `preflight` distinguishes repository root, package root and independent child repositories. Launching OMP directly in the package is preferable when possible.
- `map` reads current files and uses the TypeScript compiler AST for named symbols/imports. It is a bounded orientation map, not type-aware reference analysis, a whole-repository call graph or a persistent semantic index. Use native LSP for definitions, implementations, references and refactors.
- A task record preserves approved intent, acceptance IDs, owners, integration links, principles, decisions, rejected approaches, findings and executed-check receipts across compaction and restarts. Session branch markers select the task; an atomic private session-ID binding index lets workers resolve their parent's assignment without accessing the parent's transcript. Children retain their assigned record if the parent later switches tasks; another main session never inherits it merely because it shares a directory.
- Completion checks distinguish implemented, integrated and verified. A successful test output from another code snapshot cannot close the task.
- Incidental defects become durable findings and explicit repair tasks. A repair queue entry is not a fixed bug.

No new hosted retrieval endpoint, background memory writer, Cursor credential reader, transcript synchronization or Git publication operation is introduced. Existing Entire/publication extensions and pre-push protection are unchanged.

## Normal workflow

1. Inspect `harness preflight` for the real root/package and available servers. Use `map` only for a question that needs orientation; do not replace exact search or live symbol queries.
2. `start` one lightweight task with the approved intent and every acceptance item. Set source/test `paths` explicitly. A direct behavior link is generated for a simple task; supply explicit producer-to-consumer links for cross-component work. Do not create a second planning framework.
3. Read applicable project principle references before local edits. The hook verifies delivery, not comprehension; architecture rules and independent review remain necessary.
4. Delegate a focused capsule/task ID and exact contracts. Implementation workers normally inherit the parent's selected task. If a nonstandard spawning path cannot resolve the parent, explicitly `attach` the supplied task ID. Workers may add findings and collect native evidence; they may not change or finish the owner's acceptance state.
5. `check` arms an exact command, cwd, check kind and watched inputs. It does **not** run a subprocess. Execute the returned command and cwd through native `bash`; all existing approvals and tool hooks remain in control. Avoid concurrent edits during verification.
6. Associate the resulting receipt IDs with the acceptance items and integration links actually exercised. `update` cannot remove an existing integration obligation; use `not_applicable` with a reason where appropriate. Added watched paths widen rather than silently narrow coverage.
7. `finding` records defects, preserving reported/confirmed/suspected status and original evidence. The owner uses `triage` to assign an owner, reason and disposition. Own regressions and acceptance blockers belong in the current fix. Low-risk unrelated repairs proceed under separate ownership; use `repairNow: true` when the standing maintenance authorization actually applies. The main session must claim and execute those repairs before settling. High-risk public API/schema/security/destructive changes require escalation; do not disguise them as low-risk work.
8. `finish` checks the record, live evidence and configured architecture boundaries. The main-session stop hook refuses a purported completed task with missing or stale obligations. `pause` with a concrete blocker or progress reason permits an honest partial answer; paused never means complete.

Read-only research does not require creating a task. EGM remains opt-in. Goldfish and generic independent reviewers receive **no automatic task capsule or harness memory tool**; their caller supplies the explicit review scope and persists their findings.

## Disposable test environments

Before starting a disposable service, call `environment` with `testEnvironment: {action:"begin", kind:"docker"|"compose"|"process"}`. The harness persists ownership **before** returning the startup metadata:

- Docker: pass the issued `dockerLabel` to native `docker create/run --label`.
- Compose: pass the issued `composeProject` to native `docker compose -p`; do not adopt an existing project.
- Process: set the issued `OMP_HARNESS_TEST_ENV` environment value, start a new session/process group, then call `environment` with `{action:"track", id:"<issued-id>", pid:<actual-leader-pid>}` before verification. Registration verifies the marker, UID, session/group leadership and native start identity, then retains a pidfd.

The next finite `check` attaches that caller's active leases. The original native runner/command/trace and genuine report remain unchanged: teardown is a separate adapter-owned operation, not a shell wrapper. Success, failure and cancellation clean the attached resources; a background-start notice is not terminal and must not stop a still-running test service. Explicit `cancel_check`, pause, finish, task switch and session shutdown also clean applicable owned resources; worker completion cleans only its leases. Stop/finish admission waits for an actual pending finite verification rather than destroying its environment mid-check.

`environment` with `{action:"status"}` shows active/failing records; `{action:"cleanup", id:"<issued-id>"}` retries actual teardown, including on a paused task. Cleanup state and append-only attempts survive restart in the task store. A failed cleanup stays visible as `cleanup_failed` and blocks completion even if its genuine test result passed. Retry does not erase the original error or fabricate a new test result. Existing tasks without leases remain readable.

Docker teardown uses the selected local Unix endpoint, verifies the original daemon identity and immutable exact ownership labels, then stops only matching container IDs. No `down`, `prune`, image, volume or network deletion is performed; stopped containers and all data are retained. The explicit `bun extensions/lib/reliability/tests/live-test-environments.ts` smoke additionally removes only the diagnostic containers it created, without volumes/images.

Process groups require Linux 6.9+ and libc pidfd support. Signals use a verified pidfd and `PIDFD_SIGNAL_PROCESS_GROUP`, not a guessed negative PID; TERM is followed by bounded KILL and actual liveness checking. Missing platform support, lost unregistered leaders, changed process identity or unavailable daemons fail explicitly. Namespace-local group metadata is not evidence that an arbitrary host process is owned.

Ownership is cooperative reliability, not hostile-program containment. Agents must apply the issued label/project/marker before startup and must not reuse a cleaned lease or start resources while its lease closes. Untagged/pre-existing/foreign resources are never guessed or adopted. Normal lifecycle hooks cannot guarantee cleanup after uncatchable SIGKILL, host power loss or permanent daemon loss; durable records remain incomplete and support explicit owner recovery. Restart OMP to load the new extension; the old session does not acquire these hooks retroactively.

## Repair queue and recovery

- `queue` lists queued and paused records for the selected root, with revision and maintenance-authorization status.
- `status` with `taskId` returns the full structured record and receipt freshness. `capsule` returns a bounded recovery view and explicitly announces omitted material. A summary is not the source of truth.
- `claim` needs the task ID and revision from `status`. It explicitly transfers only a queued/paused task to the new top-level owner; it cannot steal active or complete work. All requirements, findings and evidence remain, and the ownership transfer is recorded.
- A successfully verified repair updates the originating finding through its actual follow-up task link. Keep “queued”, “in progress” and “fixed” distinct.
- `triage` with `separate_task` and `repairNow: true` marks an evidence-backed low-risk repair as authorized for the current owner's maintenance pass. `finish` reports remaining authorized repairs and the stop hook prevents silently leaving them queued. Claim the repair, fix it, collect its own regression proof and finish it. High/critical or merely suspected defects cannot be automatically authorized. A repair cannot recursively authorize another repair; new discoveries remain owned for a later pass. Explicit pause/escalation remains possible if investigation reveals a risk.
- `fork` creates an independent continuation from a selected task/branch, retaining unresolved findings and decisions but resetting acceptance proof. The original record is preserved.
- A resumed session uses its own branch marker. If a task belongs to another session, explicitly claim paused/queued work or fork; never guess by selecting the most recently modified task in a repository.
- `cancel_check` clears an armed/in-flight check with a recorded reason and creates no pass evidence. Background execution is never called successful from its start notice. Live sessions harvest settled native job output/exit data; an unavailable result remains unverified and needs a new trustworthy check.

## Request and assignment contracts

New tasks capture the latest persisted, non-agent user message as an immutable source, separately from interpreted intent. `source` retrieves a referenced source by `sourceId`. Image-only messages retain their session/entry identity and empty text; image bytes remain in the original session, not the contract capsule. Without an accessible original, provenance is explicitly `legacy_intent`, never manufactured user text.

`amend` requires the current `contractRevision`, a reason, changed requirement definitions and their `sourceIds` (defaulting to the latest captured request). Existing requirements cannot disappear. Changed requirements lose their proof; unaffected requirements retain theirs. `assign` takes the current `contractRevision` and `assignments` containing worker `id`, `requirementIds` and nonoverlapping, root-contained `ownedPaths`. Workers must `acknowledge` their assigned revision from their actual session before edits or checks. An affected amendment requires another acknowledgment; unrelated amendments do not. The owner explicitly `retire`s abandoned assignments with a reason.

Worker acknowledgment and scope survive restart and compaction in the same SQLite store. Recovery includes assignment state and recoverable source references, not copied source bodies. Native checks bind the revisions present when armed; changed contracts, owners or worker acknowledgments are rechecked before execution. A requirement changed while a check runs cannot inherit that check as current proof. These are tool-level controls, not a subprocess sandbox.

Existing task rows remain readable with their original evidence. Explicit owner-only `migrate` adds an honest legacy-intent source and resets acceptance proof; it cannot retroactively establish original user provenance or current revision coverage. Contract metadata uses additive, transactional side tables without rewriting legacy version-1 task JSON. Restart OMP to load enforcement; an older already-running host does not acquire it automatically.

## Feature paths and architectural impact

New contracts require an owner-recorded `impact` assessment for each requirement before completion. Supply the current global `contractRevision` and an `impact` object with `requirementId`, its requirement `revision`, `scope`, `reason`, `stages`, `contracts` and `lifecycle`. A local change needs a concrete rationale and can leave the three arrays empty. Cross-component/public-contract work accounts for all five stages: `entry`, `application`, `state`, `consumer`, `surface`. Each stage cites an actual path and existing integration `linkId`, or a concrete `notApplicableReason`. Applicable stages require verified links covering their paths. Relevant initialization, restart, cancellation, cleanup and migration obligations use existing integration links, not a second checklist.

Example for a local report: `{"op":"impact","contractRevision":1,"impact":{"requirementId":"ISU9","revision":1,"scope":"local","reason":"Only report inputs and outputs change","stages":[],"contracts":[],"lifecycle":[]}}`. Use the actual contract and requirement revisions, not the task revision. An explicit mutation `taskId` must match the bound task. Impact is not a substitute for baseline assessment before editing.

Public-contract assessments identify the changed file/symbol and a `navigationId` produced by a real native LSP `references` call. Runtime hooks retain its native tool/session identity, declaration snapshot, output and parsed locations. Every observed consumer needs either `migrated` with a verified covering integration link, or `unchanged` with a compatibility rationale. Unknown layouts, incomplete counts, out-of-scope locations, failed requests, changed declarations and empty results remain incomplete. Scope, consumers and lifecycle obligations cannot silently disappear from a later assessment; amended acceptance requires a current assessment.

Native rename/file-rename application requires an exact successful `apply:false` preview and unchanged affected-file snapshots. Scope checks include the preview's actual callers and file destination; a symbol's `new_name` is not a filesystem path. Unsupported preview operations fail closed. Workers hand opaque applying code actions to the integration owner because those may execute workspace commands without exposing affected paths.

These contracts make missing registration, consumers and lifecycle proof explicit; they do not prove that a model classified impact correctly. Parsed native locations cover the selected symbol/server response, not dynamic dispatch, reflection or undiscovered runtime consumers. Native refactors recompute their edits when applied; preview checks are not an atomic filesystem sandbox. Use the project's own architecture checker and consumer scenarios for stronger guarantees.

## Typed behavioral and UX acceptance

`behavior` records a requirement-scoped plan using the current `contractRevision`. The plan contains its requirement `revision`, `surface` (`none`, `cli`, `browser`), the observable `journey`, named `assertions` and `states`. Test/integration/browser assertions accept an exact runner identity as `testId: {suite, name}`; canonical `JSON.stringify([suite, name])` strings remain supported and stored unchanged in meaning. Discover actual identities through `report`, not invented names. CLI/external observations instead name the exact observation `command` and literal `expectedOutput`. Changing an existing plan requires an acceptance amendment; old assertion IDs cannot silently disappear.

Interactive plans require actual primary and success surface proof. Add loading, empty, error, recovery, keyboard and responsive states when relevant to the requested change; irrelevant states need no boilerplate waiver. Declared states still map to an actual assertion or concrete inapplicability reason, and primary/success cannot be waived. A browser plan includes its actual tested `url`. Noninteractive changes use `surface: none` and no invented UI states. Assigned workers receive their own plans; capsules index them and direct recovery to `status`.

For typed proof, `check` accepts `evidenceType`, `claims: [{requirementId, assertions}]` and `reportFormat: junit`. Put `{{report}}` in the native runner command; the harness expands it to a unique private report path and returns the exact command to run. Example: `bun test consumer.test.ts --reporter=junit --reporter-outfile {{report}}`. A typed test/integration/browser check requires `checkKind: test`. Build/typecheck receipts never satisfy those assertions. A passing unrelated or skipped case cannot satisfy an exact planned test identity.

A requirement retains its declared primary `verification` receipt kind. Additional test/CLI/external receipts of another kind are permitted only when runtime-collected evidence proves a current planned assertion for that same requirement and candidate. Every cited receipt must still succeed and remain fresh, and every behavioral assertion still needs its own proof. A plan alone, unrelated command output or omitting the primary kind cannot close acceptance.

JUnit parsing uses pinned `saxes`, rejects DTDs, incomplete/count-inconsistent output, duplicate test identities and oversized/deep reports. Native shell metadata must establish one recognized external test-runner invocation with untruncated history; printed commands, echoed summaries and compound scripts that could replace a report are not typed proof. Generic execution receipts still support compound commands. A background start never counts as completion. Settled collection retains the original claims/revisions and, where the native manager is available, recovers the final trace only from the same session's already-owned job with matching command/cwd. Unavailable or ambiguous provenance remains incomplete rather than inventing a pass.

Native Bun reports often emit `classname=""` for top-level tests. Empty or whitespace-only classnames now fall back to actual enclosing `testsuite` names; the aggregate `testsuites` label (for example `bun test`) is not part of test identity. Explicit nonblank classnames remain exact. Same-name cases in different file suites remain distinct; genuinely duplicate identities are still rejected. Existing stored reports/evidence are immutable and are not rewritten.

Incomplete behavioral evidence records the specific missing test identity and bounded same-name alternatives, skipped outcome, missing native report, mismatched CLI observation or missing browser artifacts. Failed `fix_now` resolution surfaces these reasons per cited receipt, including stale inputs and changed plans. Inspect `report` before changing a plan or rerunning a check; diagnostic output never makes incomplete evidence acceptable.

Browser proof additionally requires a real native Playwright CLI invocation, passing test identity, testcase property `url` matching the plan, and newly generated PNG attachments referenced by that test's JUnit `system-out`. Configure the runner's JUnit reporter to embed annotations as properties and attach real browser screenshots. Playwright attachment paths resolve relative to the report file, then must physically remain inside the task root. Keyboard proof uses property `input=keyboard`; responsive proof needs screenshots at two distinct widths on the same test. Each PNG is bounded to 16 MiB and selected images to 64 MiB; missing, stale, out-of-root or changed artifacts cannot close acceptance. These facts supplement real browser interactions/assertions; screenshots alone do not establish usability.

Full native case rosters are immutable, lazy rows in the existing SQLite database. Task records retain compact digest/count references, not thousands of copied test cases. `report` with `receiptId` retrieves case identities/outcomes in pages of 50 (`cursor`, optional `query`); `status` exposes the original private artifact reference. Forks retain plans but reset branch-specific proof/reports. Newly queued repair tasks receive their own strict acceptance contract rather than bypassing these gates.

The source snapshot digest identifies the checked local candidate. A declared URL/runner artifact does not establish that an arbitrary remote deployment serves those exact sources. Tests must exercise the intended runtime/build and consumer outcomes; no report parser proves assertion quality or accessibility. External-effect observations must be read-only status checks chosen for that system; the harness does not automatically repeat deployments, sends or mutations to manufacture proof.

## Stable regression baselines

New tasks capture the initial declared input snapshot. Before their first direct file/LSP mutation, run the relevant native JUnit selection and call `baseline` with current `contractRevision`, its `receiptId`, existing `testPaths` (test sources and runner configuration), optional `contractPaths` and optional stable `baselineId`. A failed native runner can provide a baseline report; collection errors, empty/all-skipped output, changed inputs and stale receipts cannot. If no pre-existing relevant test surface applies, record a concrete `reason` instead, before mutation. Legacy migration explicitly records that the original baseline is unavailable rather than inventing historical evidence.

`reason` selects only the no-test-surface waiver. Combining it with `baselineId`, test paths or contract paths is rejected without recording an assessment; to capture an existing surface, provide its completed native `receiptId` and `testPaths` without `reason`. This prevents a descriptive capture request from accidentally freezing a waiver. Existing captured baselines and waivers still cannot be replaced after implementation begins.

PDF conversion is a write, not a baseline diagnostic. For a bound task, native Bash blocks visible `lab-auto pdf-to-md` and `lab-auto convert` invocations until the original baseline is recorded (or no pre-existing test surface is documented). This includes compound commands and commands armed as checks. For PDF extraction after assessment, use `--output` in a scratch directory if the Markdown, image crops and JSON should not modify watched inputs.

If a previous conversion already changed watched inputs, keep the same task and its receipts. Back up the current files outside the watched paths. Move only confirmed new outputs to that backup and restore any overwritten inputs from a verified original copy. Record the assessment only when Harness accepts the original snapshot; then return the preserved outputs and continue. If the original inputs cannot be recovered, leave the task paused rather than resetting its snapshot or calling today's files the baseline.

Run the original selection after implementation with `check compareWith: baselineId`, `checkKind: test` and `reportFormat: junit`. Original rosters remain immutable in the existing lazy report store across repairs and forks. Comparisons classify previously failing identities separately from introduced failures, newly added failing tests, removed identities and newly skipped checks. Different command selection, cwd, host/runtime environment identity or watched scope is incomparable, not a fabricated regression or pass. Only the allocated report pathname is normalized.

Changed test/config inputs require independent integrity review rather than resetting the baseline. Changed public-contract inputs require a public-consumer impact assessment. A final comparison must be a completed passing native receipt associated with affected acceptance. Forks retain their original baseline references but clear branch-specific comparison results. This detects identity/outcome changes; it does not prove assertion strength, capture every child-process environment or intercept arbitrary subprocess edits.

## Assembled candidates and independent acceptance

After implementation, owner-only `seal` records an immutable candidate identity over all acceptance paths, integration paths, principles and captured policy inputs. Run final native checks after sealing. Receipt-to-candidate bindings are runtime-owned, and each acceptance item needs integration-owner evidence against that assembled candidate; separately passing workers are not integrated verification. Any watched input or contract revision change requires resealing and new relevant evidence. Unrelated workspace files are neither overwritten nor included implicitly.

Public-contract/cross-component impacts, changed test/config inputs and recorded high-risk findings trigger independent acceptance. After associating integrated checks, `review` emits a private machine-generated packet and an exact fresh `harness-reviewer` task request with bounded machine-generated shared context. Do not add implementation narrative. Native `isolated` means a Git worktree and is not needed for this read-only workflow. The packet contains original request sources, current contracts, baseline/comparison data, candidate identity and actual evidence. Native task `context` must be nonempty; builtin tool restrictions belong to the reviewer profile, not `task.tools` (eval-defined tool selectors).

Runtime hooks bind a pending review to the actual child of the integration owner, restrict it to explicit packet/source/evidence reads, and capture only its terminal native assistant result. No harness memory, Bash, mutation, custom devices or delegation are allowed. Malformed, unavailable or stale results remain incomplete. Source-backed findings return to the owner; the reviewer cannot repair its target. Three attempts on one unchanged candidate are the bounded limit, not an approval-retry loop. Candidate edits revoke review. This is ordinary risk-triggered acceptance, not automatic EGM, and a model verdict is not proof of bug absence.

New risky-task reviews also require seven evidence-backed maintainability checks: duplication, state ownership, dependency/config/API surface, observable errors, migration cleanup, test integrity and proportionality. Each is `clear`, `finding` or `not_applicable`, with actual candidate paths for applicable checks and concrete evidence/rationale. A detected problem needs a corresponding source-backed repair finding and cannot coexist with acceptance. Line count is not a gate. Small conventional local fixes do not trigger a model review. Required legacy data readability is not an accidental migration shim.

Reviewers require native memory status `off` both before reading and before recording acceptance; active or unavailable automatic memory makes review unavailable/incomplete rather than silently contaminating it. No global memory setting is changed. The recorded reviewer model comes from the terminal native assistant response, not the profile's requested selector. RPC test clients answer only an exact, authorized test review's native once-only approval; notifications are not approval prompts and global grants/protective hooks remain untouched.

## Shared native task budgets

The budget-enabled 18.20.3 core extends the existing root cost gate, not an extension-owned second ledger. `budget` configures `limits` and an explicit `completionReserve` for dollars, input/output tokens and cache-read/write tokens; an optional absolute `deadlineAt` adds a deliberate wall-time bound. No implicit token deadline or percentage reserve is invented. Querying `budget` without configuration is read-only. Only the integration owner configures allocations and purpose.

Each actual capped dispatch reserves estimated capacity atomically before transport, including concurrent worker-thread requests and direct helpers. Actual native usage reconciles each reservation once, including provider-orchestration buckets. Implementation cannot spend remaining protected completion capacity. `seal`, `check` and `review` select integration, verification and review purpose; owner edits return to implementation. Actual children inherit their native parent's assignment before initialization requests; revived children retain their original allocation. Provider credential/session identity is not the native task identity.

Native session custom entries checkpoint allocations, bindings, actual usage and in-flight identities. Resume retains spent usage and treats abandoned requests as uncertain billing, not restored allowance. Zero-usage aborted/error responses do not establish free billing. Failed checkpoint persistence visibly blocks further requests. New sessions start fresh; late old callbacks cannot write into a successor session.

Reservations are conservative estimates, not provider-enforced hard billing ceilings. Actual usage can exceed estimates. Explicit dollar-constrained task allocations require `unknownRequestDollars` for unpriced requests. Legacy `session.maxCost` retains its actual-usage soft-cap behavior for unknown-price custom providers; missing rates are never relabeled free. The CLI uses its existing refusal/exit-status surface.

The installed local binary is `~/.local/share/omp-chat/versions/18.20.3-harness-refusal`, containing shared budgets, the current-session tokenizer API and prompt-scoped terminal budget-refusal handling. The original `18.20.3` and previous `18.20.3-harness-budget` / `18.20.3-harness-context` remain unchanged for operator rollback. Fresh sessions load new extension/core capabilities; already-running hosts do not acquire them automatically. Existing stats/export assets and publication protections remain enabled.

## Focused context and bounded recovery

Task context is delivered as one native system-prompt block, not another persistent custom message on every prompt. Unchanged task/session/role/model identity reuses the rendered block; clear/compaction/restart rebuild it. Workers receive their assigned obligations and direct path-linked dependencies, plus a bounded global obligation index and explicit recovery pointers. Owner delivery focuses pending work, while high-risk finding and candidate indexes remain visible. This scopes delivery only: authoritative obligations and completion checks never shrink. Independent reviewers receive no automatic task context.

`recover` lists a `section` in pages of ten using `cursor`. Details use `itemId` or `itemIndex`, then `offset` and `nextOffset`. Responses identify their task `revision`; pin it when reconstructing details so changed task snapshots cannot mix. Detail `text` is a fragment of serialized JSON: concatenate fragments before parsing. Original source details resolve the stored immutable text, not an interpretation. All task fields, full plans, baselines, candidates, reviews and receipt references remain recoverable.

Large `status` responses return `partial: true`, bounded context and section pointers instead of emitting truncated invalid JSON. Small responses retain their full task object. `context` exposes the actual rendered harness block and, where the loaded native core supports it, a strict estimate from the current session tokenizer with model identity. It is not full-context usage, provider cache-hit proof or billed tokens. Missing native measurement is explicitly unavailable; no character-count fallback is reported as tokens.

## Artifact-graded evaluation and delegation calibration

The existing `packages/metaharness` in the matching `Projects/oh-my-pi-18.20.3` checkout now has a `quality` adapter, CLI, manager route, store normalization, experiment comparisons and responsive launch controls. It uses real native RPC sessions, disposable feature/API-migration candidates, immutable existing consumer tests, native compaction and a subsequent actual user amendment. Test-specific implementation/review model identity is pinned to Terra; actual terminal owner/worker identities are checked rather than trusting requested aliases.

The single-owner arm forbids implementation workers. The delegated arm admits the two named, scoped implementation slices once each; root remains the integration owner. `--cancel-worker` is a separate disturbance cohort: native cancellation after a real worker assistant event must produce an aborted lifecycle, and the owner must recover unfinished obligations. Approval/publication hooks remain enabled. Only the authorized scoped workers or an exact native restricted-review packet receive once-only approval; unexpected interactive requests fail closed.

Grader-owned consumer probes run outside the candidate workspace. They exercise public API migration, canonical state, observable errors, atomic persistence, cancellation/cleanup, CLI processes and an actual browser journey. Loading, empty, keyboard, real HTTP503, retained input, retry, reload/persistence, remove and two viewport screenshots are observations—not subjective design or complete accessibility certification. Deliberately incomplete, duplicate-state and suppressed-error fixtures test rejection separately from paid model experiments.

Actual native task completion and the full required observation roster determine a pass, never assistant prose. Results retain every attempt and failed rerun without best-of merging or quality projections. Comparisons require identical task/attempt rosters, fixtures, grader/runner, native binary, extension/profile fingerprints, browser/environment, model, task-order seed, disturbance and explicit budgets; unavailable or mismatched observations remain incomparable. Native recorded usage is not a guaranteed provider bill. No budget/delegation policy is tuned automatically from smoke results. Local traces/candidates are private artifacts, not an OS sandbox or publication payload.

The package README documents controls, limitations and paid versus deterministic checks. Existing edit/SnapCompact paths have a paired, same-process reconstructed-original-source performance control with a predeclared 15% screening tolerance. This is an unchanged-adapter overhead check, not a historical binary benchmark or evidence that one model/delegation policy is better.

Paid controlled cohorts remain unaccepted; failed attempts are preserved. The API fixture now defines rename as its commit boundary: precommit errors preserve the destination; postcommit durability errors must explain uncertainty rather than promise rollback. Task-budget refusal now settles the current prompt without disabling stop hooks or poisoning sibling/later-prompt allocations. A fresh compiled RPC scenario returned nonretryable `cost_cap`, emitted the stop hook once, dispatched no provider request and settled without a hidden continuation. The repaired binary is installed with rollback copies retained. The browser grader accepts visible empty cues outside a live status region and still rejects missing cues. Successful matched cohorts and interrupted-worker recovery remain pending; none of these observations justifies tuning delegation defaults.

## Evidence contract

Receipts are written by runtime hooks, not accepted as arbitrary model-authored success JSON. They include the native tool-call/session identity, command/cwd, outcome, timestamps, before/after content snapshots and a private output reference. Watched source, declared principles and the project policy are part of the evidence input set. Relevant edits or deletions after a run revoke freshness; changes during a run cannot produce a pass.

Recognized test summaries are deliberately bounded: Bun, Jest, Vitest, pytest, unittest, node:test and verbose Go formats supported by `evidence.ts`. Go needs per-test output (`go test -v`); bare `ok package` cannot distinguish exercised tests from all-skipped runs. Zero/all-skipped/unrecognized output cannot pass as a recognized test run. Compiler checks and custom reproducers use `checkKind: command`; a successful command proves its execution/exit, not test coverage. The parser does not prove that a command exercised the intended requirement or that a test contains meaningful assertions. Review the acceptance-to-check mapping.

Native output may be truncated/minimized or a background inspector may retain only a tail. The adapter resolves the original native artifact when available (up to 8 MiB); missing, oversized or still-partial test output remains incomplete rather than inferring unseen results. Snapshots follow contained regular-file symlinks, reject escaping targets, and require real watched paths instead of directory symlinks. A task may be paused while an unsupported result format is investigated; do not relabel unknown results as passes.

## Per-project principles and import boundaries

Use an existing project convention if one exists. The harness's optional declarative input is `<root>/.omp/reliability.json`:

```json
{
  "version": 1,
  "principles": [
    { "path": "docs/architecture.md", "why": "Approved module boundaries and public interfaces" }
  ],
  "boundaries": [
    {
      "from": "src/domain/**",
      "disallow": ["src/ui/**", "react"],
      "message": "Domain code must not depend on the UI layer."
    }
  ]
}
```

This is a complete illustrative policy, not an instruction to invent a domain/UI split in every repository. Only use real approved project boundaries and existing principle files. Unknown keys, missing principle files and out-of-root references are errors. There are no executable commands in this policy file.

Boundary analysis uses the current TS/JS AST for imports, re-exports and literal dynamic import/require. Patterns match raw external specifiers or resolved root-relative local targets. It does not model arbitrary dynamic expressions, reflection, dependency injection, generated code or every framework convention. Use the project's established checker/CI for stronger stack-specific rules. Original boundaries are captured at task start and checked alongside current boundaries, so deleting a policy does not erase the task's obligations.

The harness itself has a policy forbidding its core reliability modules from importing the OMP integration layer. Other repositories are not assigned invented architecture rules automatically.

## Storage and installation

Task metadata is local SQLite with WAL transactions, revision checks, schema validation and explicit ownership. The default directory is the active agent directory's `reliability/` adjacent to the extension; `PI_CODING_AGENT_DIR` is honored. `OMP_HARNESS_STATE_DIR` explicitly relocates it for isolated tests or operator-managed storage. The directory is private and database/evidence files are mode 0600. No data is auto-published.

`tooling/package.json` and its lockfile pin the classic TypeScript parser and language server. SDK/Bun types are development dependencies, used to type-check against the installed OMP version; OMP still runs from its existing binary. TypeScript 6 is intentional: the TypeScript 7 compiler package exposes different unstable AST APIs. Upgrade the parser only with map/boundary tests, not by changing the version to latest blindly.

EGM reviewer agent names are explicitly mapped to the roster's review role. Actual model/effort selection still follows `roster.jsonc`, its scoped overrides and failover; a profile's `@review` string is not the final routing authority.

## Swarm handoff compatibility

The swarm adapter changes native task routing, not the assignment contract. Native `task` calls retain their original fields, including `solutionSpace`, eval-defined tool selection, output schemas, isolation, steps and host-specific metadata. Successful alias routing consumes the coarse `effort` hint; unchanged, unresolved and already-pinned items retain their inputs. Nonblank native per-call model selectors bypass alias rewriting so the host still decides capability validation and model selection.

`swarm spawn` members require an explicit nonblank `solutionSpace`. Members can also supply native `tools`, `outputSchema`, `schemaMode` and `isolated` fields. These reach the native task executor; the adapter does not enable capabilities disabled by the host. Swarm `role`, `difficulty`, `model` and `effort` select the generated alias and are not forwarded as native overrides. Existing saved swarm invocations without `solutionSpace` must add it; the adapter does not invent an uncertainty description.

Focused handoff regressions live in `extensions/lib/swarm/tests/`. They validate registered hooks and dispatch against the installed native task schema without starting model workers. Restart OMP to load extension changes. The staged improvement plan is `docs/harness-improvement-plan.md`; later increments are not implied by this compatibility fix.

## Verification commands

Run the narrow regression suite and strict type check from the agent directory:

```bash
bun test extensions/lib/reliability/tests extensions/lib/swarm/tests
node tooling/node_modules/typescript/bin/tsc --project tsconfig.json
```

For OMP upgrades, also exercise a fresh OMP session: native cross-file references, a real command receipt, a background-result case, a failed completion followed by a valid one, worker inheritance and Goldfish isolation. Unit fixtures alone do not prove extension loading and native result shapes.

## Boundaries of the guarantee

This is a tool-level reliability mechanism, **not an OS sandbox**. Direct file tools and mutating LSP actions are checked, but arbitrary subprocesses, other plugins and external programs are not all intercepted. Snapshot checks detect changes only within the declared input set. A model can still choose inadequate tests or miss a dependency; no hook proves full semantic correctness or absence of all bugs. Configured architecture checks supplement—not replace—actual integration tests, native symbols and review.

A load failure cannot enforce a hook that never registered. Treat extension errors as operational failures and repair them before relying on completion gating. Restart/reload OMP after installation; do not claim an already-running session loaded a new extension automatically. Keep publication/Entire guards enabled during recovery and never use blanket extension disabling as a publication workaround.

## Why no Cursor API demo integration

The supplied `eisbaw/cursor_api_demo` targets Cursor 2.6.22 chat/streaming transport and documents incomplete tool handlers. It does not supply the missing server-side code index. OMP already has a native Cursor provider. The exclusion is technical, not based on the user's repository licensing: adding an older experimental transport would not improve local navigation or verification reliability.

## Installation verification — OMP 18.20.3

Observed after installation:

- 168 focused regression tests passed (416 assertions); the strict SDK-backed TypeScript check exited successfully.
- A fresh OMP process used repository preflight, current-file AST mapping and native cross-file LSP references, including the definition and consumer import/call.
- Native completion rejected a pending acceptance item with missing evidence. A real Bun consumer test then produced a passed receipt; associating that receipt with acceptance and its behavior link allowed completion.
- A fresh implementation worker received the selected task before its first provider request, without manually copying its intent or ID into the assignment. The independent Goldfish probe received neither that intent nor the harness tool and actually routed to `my_pool/claude-opus-5-5` at medium effort.
- A separate fresh OMP process executed an asynchronous native Bash consumer test. The settled receipt carried its real job ID, exit code 0 and parsed passing result; verified completion succeeded.
- The repair regression demonstrated an unrelated negative-magnitude defect, separately repaired it and ran its real consumer assertion. Settlement was blocked while the authorized repair remained queued; verified repair closure resolved the originating finding. High/critical authorization and recursive maintenance expansion were rejected.

The native smoke used real configured models and OMP tools, not a replacement model transport. Temporary fixture scripts and their private run data were removed afterward. These are integration/regression proofs, not a benchmark on a production-sized repository or a guarantee of bug-free implementation.

## User-global language servers

The default-profile `lsp.json` uses user-global executables, available across repositories without sudo or shell-profile changes:

| Language | Server | Installation |
| --- | --- | --- |
| Rust | `rust-analyzer` | Existing rustup component in `~/.cargo/bin` |
| JavaScript / TypeScript | `typescript-language-server` | Global npm prefix `~/.local`, with TypeScript 6 |
| Python | `pyright-langserver` | Global npm prefix `~/.local` |
| C / C++ | `clangd` | Verified official bundle in `~/.local/share/language-servers/clangd`, launcher in `~/.local/bin` |
| C# | `csharp-ls` | Global .NET tool in `~/.dotnet/tools`; requires the installed .NET 10 SDK |
| Go | `gopls` | Installed with `GOBIN=~/.local/bin` |

The TypeScript server's `initOptions.tsserver.path` points to the global compiler. The harness-local compiler remains the pinned AST parser for maps and boundary checks. Avoid upgrading the global compiler to TypeScript 7 under this classic-server override without migrating the configuration.

OMP retains its built-in arguments, file types and root markers for Rust, clangd, Pyright and gopls; C# has an explicit `csharp-ls` definition for solution/project roots, including `.slnx`. Start OMP in the actual project root: startup detection checks that cwd's markers, not every nested repository. C/C++ projects should provide their real compilation database; dependencies and SDK/toolchain selection remain project responsibilities. Rust projects pinned to another rustup toolchain may also need that toolchain's `rust-analyzer` and `rust-src` components.

After installing/updating binaries or changing configuration, use native LSP `reload` with `file: "*"`; restarting OMP also refreshes discovery. Existing project-level LSP overrides still take precedence.

Global installation verification returned the expected native OMP document symbols for all seven requested languages: Rust, JavaScript, Python, C, C++, C# and Go. The live-model smoke wrapper subsequently reached its 300-second deadline before producing its final summary; the seven successful tool responses were inspected directly, not rerun or replaced with a claimed process-level pass.

## Guided verification and proportionality

- Start with `guide` (or operator `/harness guide`). It returns task-specific missing prerequisites and executable examples; `status` includes a compact pointer. Errors point back to this workflow rather than asking agents to invent artifacts.
- `guide.completion` lists known later obligations separately from `next` verification prerequisites: the declared primary receipt kind, integration-stage paths absent from their links, and risk-triggered independent review. An already collected current primary receipt is suggested for association instead of another execution. These are read-only hints, not automatic acceptance. Independent review still needs a fresh restricted reviewer; inline-only work cannot self-certify it. Restart the ordinary OMP host process to load updated extension code; existing tasks/receipts are retained.
- JUnit is only a machine-readable **runner output format**, not a test framework or a form to fill. `check` accepts `runner: {name: "bun" | "node" | "pytest" | "playwright", args: ["path/to/test"]}` and builds the report flags and private report destination. The installed runner writes results; the harness never fabricates passing XML. The adapter does not install dependencies. `command` remains available for other existing native runners.
- Plain diagnostic commands/builds/typechecks need neither JUnit nor a sealed candidate. Runner checks without `claims` can discover real tests; inspect `report` to obtain `{suite,name}` identities. They cannot substitute for acceptance evidence.
- A check with acceptance `claims` fails **before execution** with the missing behavior/impact/seal operations. Seal only after the assembled source is ready. A changed source needs resealing and fresh relevant evidence; diagnostic checks remain usable while it is changing.
- Browser acceptance uses actual Playwright execution, the tested URL annotation, and fresh PNG screenshots recorded in the native runner report. `guide` gives the annotation/screenshot instructions. Interactive eval/browser observations remain useful diagnostics; writing a success JSON/XML wrapper around them is not accepted. Build receipts cannot prove layout or interaction.
- `delivery` reports implementation, current execution receipts, browser evidence, reported deployment and formal acceptance independently. Deployment without a receipt is explicitly `reported`; even a completed deployment command does not prove production health. Paused work is always incomplete.

## Causal repairs and mutation safety

- For open reported/confirmed causal findings, `repair_plan` precedes mutations: observed symptom, cause/evidence, proposed change, content/state preserved, and requirement-bound verification assertions. The plan is a hypothesis to test, not permission to edit saved content.
- The `tool_call` guard checks visible shell/eval SQL/API writes and remote `ssh://` targets before the local-file-only gate. Native edit/write checks inspect destination fields and structured patch/move headers, not URI examples inside a local file body. JavaScript HTTP detection uses the existing TypeScript parser to distinguish inert planning descriptions from executable request shapes; a URL and the descriptive word `PATCH` alone are not a request. Known task/evidence-state tampering is denied, and obvious shell/eval file writes must use task-scoped edit tools. Read/backup words do not override a visible mutation. Ordinary local investigation/build/test commands and recognizable remote reads stay usable.
- Visible data writes conflicting with explicit data/content non-goals are denied. Other remote writes and opaque remote scripts require operator approval: by default `/harness approve-mutation <digest>` shows the exact invocation. Agents and noninteractive sessions cannot enable approval. A deployment request never grants general catalogue-write permission.
- To wait for approval, pause the task with a reason and confirm in the same interactive session; look for `Approval recorded for one exact retry`. Pending requests and confirmed approvals have no wall-clock expiration. Confirmation works while paused and survives pause/resume, repeated lifecycle calls and descriptive `nextAction` changes; execution itself remains denied until the task is active. Recording the next user continuation while paused preserves an already confirmed request, not an unconfirmed one. After resuming, the active owner can retry only that exact invocation once, with the same execution options. Genuine task/contract/session/owner/cwd changes, other intervening task edits, cleanup, use or restarting OMP invalidate outstanding requests; none of these rules permits a different operation.
- Type `/approveall` in the main interactive session to toggle broad auto-approval of later eligible Harness requests and native tool prompts. Typing it again switches off only its own broad grants; separately confirmed native approvals and rules set below remain. The mode cannot answer an already-open native prompt.
- Use `/harnessapprove <condition>` for Harness requests or `/taskapprove <condition>` for direct native `task` calls. For example: `/taskapprove Только агент scout, кроме запуска с именем deploy`. The session's current model proposes an exact rule in a tool-free side turn. Review the rendered allow and deny lists and confirm before installation; ambiguous or unsupported conditions leave the previous rule unchanged. Alternatively, supply JSON such as `/taskapprove {"allow":[{"agent":"scout"}],"deny":[{"name":"deploy"}]}` to avoid a model call. Do not put credentials in the condition.
- Rules match exact values: Harness `tool` plus optional whole Bash `command` or literal `path`; task `agent`, `name`, `model`, and `isolated`. All predicates in an allow clause must match. Deny takes precedence: an omitted task field that could match a deny clause requires manual approval unless another field rules out that clause. Every item in a task batch must qualify. A category rule takes precedence over `/approveall`; no match uses the normal approval flow, not a hard block. Each command without arguments shows its current rule; with `off` it opts that category out of broad approval too.
- Ownership, non-goals, strict execution, native explicit/target-only prompts, provider checks, hard denials and publication protections still apply. Conditions govern approval requests, not calls already allowed by native settings or independently granted by the operator. New sessions and restarts do not inherit these controls.
- Use `/approveall review` instead to scroll through pending exact requests for the current task. Submit the list unchanged and confirm once. Each shown operation receives one retry; cancellation, edits or invalidation grant nothing. `/harness approve-mutation <digest>` and its operator alias `/harness-approve <digest>` approve a single request; the alias without a digest reviews the current batch.
- Finding resolution reports the actual resulting state. Queued follow-up work cannot be marked resolved, and `fix_now` needs current native evidence, not prose.
- These are **best-effort tool guards, not a shell parser or OS sandbox**. Dynamic programs, encoded commands, external credentials and dishonest tests require a separately enforced sandbox/review for stronger prevention. No punitive token loops or artificial delays are added: unsafe actions are refused with a corrective next step. Publication/Entire protections are unchanged.
- Terminal background results are harvested once, including incomplete/untrusted-provenance results. A persisted `harvestedAt` marker prevents revision churn during paged recovery; it never converts incomplete execution into success.
- Regression fixtures exercise the actual registered tool/command handlers, exact single-use approval across delayed confirmation and lifecycle transitions, and preserved rejection of real writes. Passing source fixtures does not prove that an already-running OMP host reloaded changed hooks; verify loading by retrying the original harmless blocked operation through the same tool. Never replay it through an alternative tool or encode its payload to avoid the guard.

## Native browser receipts and strict mode

Use `browser` with a sealed candidate, `claims` and a declarative `scenario: {url, viewports, steps}`. Register each claimed behavior assertion as `kind: browser`, `testId: {suite:"harness-browser",name:"<step id>"}`. Start a disposable app fixture at a numeric loopback address and explicit port (for example `http://127.0.0.1:4173/`); this operation does not attach to an existing logged-in session or accept a production URL. `guide` shows a complete call. Supported actions are click, fill and key press; assertions cover visibility, text, attributes, counts and vertical order. No arbitrary scripts, report flags or caller-supplied pass values. The extension runs Chrome, captures viewport PNGs and observed URLs, and stores a native receipt bound to the plan, task and source snapshot. Changed source or screenshots revoke acceptance. The snapshot does not prove what a caller-started fixture actually serves. The driver filters ordinary cross-origin and mutating HTTP requests; use only disposable data, since application code can assign effects to GET and page request filtering is not OS network isolation.

Use `execute` for offline diagnostics and bulk edits: declare a common task root and the separate source paths in acceptance, then supply `command`, optional `cwd` relative to the task root, and `writable` with existing files or directories. Example: `{op:"execute",command:"python3 tools/codemod.py",writable:["src/catalog","src/admin"]}` with `tools/codemod.py` declared read-only by leaving it out of `writable`. This authorizes paths, not the agent's startup directory or a command spelling. Choose directories when the codemod needs atomic replacement or new files. Linux x64/arm64 with `/usr/bin/bwrap`, user namespaces and seccomp is required; no unsandboxed fallback. The child sees declared inputs and system runtimes, has a private scratch directory, and cannot open network or Unix sockets. Existing protected state, harness implementation and Git metadata are not writable via this route. Do not concurrently rearrange its host mount inputs. A scoped diagnostic is not automatically a formal acceptance test.

Launch OMP as `OMP_HARNESS_STRICT=1 omp` to require scoped execution or one-time interactive approval for covered unbounded tools, and independent intake/completion review. A task created in strict mode retains those requirements on resume. Normal native Bash checks in strict mode also need exact operator approval; verification arming establishes provenance, not authorization. Existing tool and publication approvals still apply. This is not a sandbox for OMP itself or every plugin or operator action.

Before mutation, request `coverage_review` with `phase:"intake"` and dispatch its exact fresh read-only reviewer request. After associating sealed evidence, use `phase:"completion"`. The reviewer sees original captured requests, not just owner summaries, and must account for every substantive source span and map regression reports to durable findings. Amend missing acceptance or record the finding, then request fresh review. New originals or changed obligations invalidate prior coverage. This tests coverage independently; it does not guarantee that a reviewer identifies every semantic omission. Sources unavailable to the harness cannot be independently certified from an agent's reconstruction.
