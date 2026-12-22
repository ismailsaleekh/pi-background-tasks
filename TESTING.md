# pi-background-tasks Testing

This package follows the package-local QA navigation docs:

- `BACKGROUND-TASKS-INSTRUCTIONS.md` — required agent gateway/read order
- [`docs/operations/testing.md`](docs/operations/testing.md) — gate selection and isolation
- [`TEST_PLAN.md`](TEST_PLAN.md) — exhaustive feature coverage matrix and acceptance truth

The historical monorepo extension standards are contextual background only; do not leave standalone package links to parent `../EXTENSION_*` files in this package's published docs.

## Current commands

Compiled runtime build:

```bash
npm run build:runtime
```

This produces the published `dist/` JavaScript entrypoints and their complete deferred runtime closure from authoritative TypeScript. SDK/package/smoke/release scripts build it before exercising compiled distribution paths.

Default gate:

```bash
npm run test
```

This runs:

```bash
npm run typecheck
npm run test:type-safety
npm run test:unit
npm run test:sdk
npm run test:rpc
npm run test:component
npm run test:package
npm run test:hook-contract
```

`npm run test:hook-contract` is the **Pi hook characterisation gate**. It drives a
real Pi agent loop against a deterministic scripted provider and records what Pi's
`context` and `tool_result` hooks actually do, because the `bg_delegate` child-side
guard depends on that behaviour and it must be proven by execution rather than read
from type declarations.

The conservative guarantees shared by every supported Pi line are written to
`tests/scripted-provider/pi-hook-contract-evidence.json` and shipped as
`src/core/delegate/hook-contract-evidence.json`. A package test asserts the two are
byte-identical, so the runtime gate and its proving evidence cannot drift apart. If the evidence file already exists, the gate **compares** against it rather
than rewriting it: a change in a required Pi hook invariant fails loudly and forces
a deliberate re-review of the child guard instead of silent regeneration. The
release compatibility gate additionally pins each supported line's exact abort mode.

Across the supported Pi lines, the gates establish by execution:

| Question | Observed |
|---|---|
| Does `context` fire before every model call? | yes, once per call, in extension load order |
| Do messages returned from `context` reach the provider? | yes |
| Does **throwing** in `context` prevent the provider call? | **no** — Pi catches it and dispatches anyway |
| Does `ctx.abort()` prevent transport? | yes; Pi 0.81.1–0.83.0 invoke the provider with an already-aborted signal, while Pi 0.84.0 skips provider invocation during signal-aware auth resolution; every line terminates |
| Does `tool_result` fire before the transcript entry, and can a handler replace it? | yes, chained in load order; the replacement reaches the provider and the original does not |
| Do tool-call id, role, and `isError` survive replacement? | yes |

Because a throw is not a barrier and older supported Pi lines still enter the
provider with an aborted signal, the child guard uses abort **and** removes the
oversized content from the outgoing message set. A Pi build that cannot provide the
required guarantees causes `bg_delegate` to refuse to spawn with a typed
`delegate_hook_contract_unsupported`.

Full interactive gate:

```bash
npm run test:full
```

This runs the default gate plus:

```bash
npm run test:pty
npm run test:agent-loop
```

Smoke/release checks:

```bash
npm run smoke
npm run smoke:large-context
npm run pack:dry-run
npm run test:compat
```

Current smoke builds the runtime and then runs `tsx scripts/smoke.ts`. It creates a temporary Pi agent/session directory, sets offline/telemetry-suppression environment variables, and runs the compiled package entrypoints with `/jobs`.

`npm run smoke:large-context` is the Fusion context-policy evidence harness. It rebuilds the byte composition of the production failure (696,929 B tool results, 251,508 B tool arguments, 34,959 B user text, 24,733 B assistant text, 10,303 B thinking) as a real `SessionManager` branch, then prints:

- the pre-fix full-transcript canonical input and the fact that it is rejected against the panel's smallest route;
- the post-fix projected canonical input with full omission accounting and a byte-identical rebuild check;
- the measured candidate, evaluator, evaluation-repair, and merger prompt sizes against the allowed input budget, using the enforced contract maxima: 48 KiB (49,152 B) for each candidate output and 64 KiB (65,536 B) for evaluator output.

It performs no inference and spawns no child, so it is safe to run offline and costs nothing. It exits non-zero if any stage would exceed the budget.

### Pi 0.86 transcript regressions

`tests/unit/anthropic-role-progress.test.ts` owns a hard subprocess/SIGKILL deadline for unknown-role conversion, so a synchronous infinite loop cannot hang the test runner. `anthropic-transcript.test.ts` covers legacy-byte preservation, injected host replay, hybrid bases, missing/malformed helpers, malformed system state, tool-result grouping, and pre-network refusal. `anthropic-attribution-lineage.test.ts` covers a compaction summary behind a system checkpoint, signature non-inheritance, and subsequent valid chaining. `parent-transcript.test.ts` pins one effective-prompt capture, prompt-state filtering, sibling-leaf exclusion, and unchanged frozen-transform rejection behavior.

The production-only packed test runs `tests/fixtures/packed-transcript-runtime.mjs` in a separately bounded process. It tests both real gateways, Anthropic prompt/section/tool replay and compaction, plus successful `bg_delegate` and `fusion_reason` launch → fake child → hash-verified `bg_result`. Only inference/child results are faked; the host loader, projection, registry, and artifacts are real. No Pi SDK/TypeBox is installed beside the tarball. It uses the locked development host by default; explicitly select an installed Pi 0.86 host without changing dependencies:

```bash
PI_BG_TEST_HOST_PACKAGE=/absolute/path/to/@earendil-works/pi-coding-agent \
  node --import tsx --test tests/package/lazy-packed-missing-module.test.ts
```

Build `dist/` first and use the isolated environment below. The supplied package identity is checked; a missing/invalid host is an error, not an automatic fallback. This focused host witness is not full support-matrix certification and makes no network/model calls.

### Anthropic interoperability regressions (#32–#35)

`anthropic-attribution-session.test.ts` adapts PR #34's concurrent one-off requests and includes an active supplied parent ID plus malformed-ID controls. `anthropic-attribution-network.test.ts` uses owned loopback sockets to prove real Undici disconnect/retry and post-header cancellation. `anthropic-attribution-retry.test.ts` uses fake fetch and a controlled clock for exact retry counts/backoff, immutable wire identity, middleware/terminal-event counts, in-flight ownership, cancellation/deadline cleanup, safe diagnostics, aggregate/cyclic causes, explicit zero and malformed options, and refusal to replay HTTP responses, middleware failures, or partial streams.

The production-only packed transcript fixture additionally drives one-off/retried calls through both real gateways and the host's `ModelRegistry.streamSimple` API (the public `ModelRuntime.streamSimple` path on legacy hosts, with explicit version assertions). The packed `attribution-host-capabilities.mjs` fixture links actual compiled entrypoints against missing/malformed compat exports: disabled ambient attribution must load without importing its transport; enabled ambient and mandatory child activation must refuse without publishing registrations. Supported controls preserve foreign-provider argument/stream identity. This simulated ESM shim reproduces #35's linking failure but is not native OMP/Windows qualification. Run via `tests/package/lazy-packed-missing-module.test.ts` after building `dist/`, using the explicit installed-host seam and isolation above. No real inference or credentials are used.

### Shell prompt-shape regression (#35 follow-up)

`tests/unit/shell-policy-prompt.test.ts` reproduces OMP 18.3.0's `before_agent_start` shape (no `systemPromptOptions`, `systemPrompt:string[]`) and covers missing/null/legacy options, exact string preservation, empty/frozen arrays, Unicode/commas/line endings, existing embedded blocks, split/unmatched markers, both peer-hook orders, idempotent replacement, structured/forced Pi prompts, and loud malformed-input refusal. The packed transcript fixture invokes the hook **registered by the actual compiled public entrypoint** with OMP-shaped and Pi-shaped events in process-only and full-capability activations, with a UI access trap. It asserts preserved prompt content and repeat behavior, not just successful startup. Existing SDK feature/shell-union tests still drive real Pi prompting, reload, and spawn using the same activation policy. The OMP-shaped fixture is a host-contract witness, not native OMP/Windows certification.

### Fusion byte-immutability gates

Two unit gates protect Fusion's persisted artifact bytes, which are a frozen format:

- `tests/unit/fusion-golden-bytes.test.ts` renders an exhaustive 28-case differential
  corpus (empty conversations, run-boundary and image-coalescing branches, unknown
  blocks, tool-name ordering, `compactCounts` combinations, UTF-8 and lone-surrogate
  content, every budget stage across three route sets) and compares the raw bytes
  against `tests/fixtures/fusion-golden-bytes.json`. The golden file is never
  auto-updated once it exists.
- `tests/unit/fusion-extraction-equivalence.test.ts` compares the current
  implementation against `tests/oracle/fusion-context-pre-extraction.ts`, a verbatim
  copy of the projection engine as it existed before the shared transform was
  extracted. This is an **independent oracle**, so equivalence is proven rather than
  merely self-consistent, including `Object.is` comparison of budget floats and exact
  error-message parity.

### Delegate gates

- `tests/unit/delegate-seed.test.ts` — verbatim visible text, thinking/tool-payload
  exclusion, marker-only images, sibling-batch exclusion, byte-identical construction
  across repeated builds and separate processes, and receive-side seed verification.
- `tests/unit/delegate-budget.test.ts` — reserve arithmetic, backed-family versus conservative launch policy, incident byte-class fixture replay, provable multibyte counter-forecast, retained-growth runway, boundary accept/reject, and advisory runtime measurement.
- `tests/unit/delegate-result-package.test.ts` — hash verification, strict base64,
  encoding refusal for lone surrogates, route-mismatch and missing-attestation
  detection, and explicitly unavailable usage.
- `tests/unit/delegate-artifacts.test.ts` — spill/receipt coordinates under
  out-of-order completion, aggregate caps, exact bounded range reads, and terminal
  evaluation including a zero-exit child that never committed.
- `tests/unit/delegate-launch.test.ts` — route pinning without substitution, isolated
  versus ambient extension argv, invariant inspect-tool/resource restrictions, the
  hook-contract gate, and the property that a refused launch creates **zero** children
  and **zero** artifacts.
- `tests/scripted-provider/delegate-ambient-provider.test.ts` — a fresh real Pi child
  with a provider available only through temp-agent ambient extension discovery:
  isolated mode fails with an unknown provider and no result, while ambient mode
  resolves the exact pinned provider, retains the package guard, and commits.
- `tests/scripted-provider/delegate-child-guard.test.ts` — the child guard inside a
  real Pi agent loop: a 2 MB tool result spilled to a hashed artifact with the payload
  kept out of the transcript, structured preservation of image-bearing results,
  repeated sub-64-KiB results spilling against protected route runway, BUG-185
  regression coverage proving advisory estimates do not abort a valid live request,
  graceful no-tool finalization, byte-exact base64 range reads including a split UTF-8
  sequence, malformed-Unicode spill refusal, exclusion of intermediate tool-use
  narration from the committed answer, multi-turn usage accumulation, route-drift
  refusal, answer capture, and turn-limit enforcement.
- `tests/sdk/delegate-sdk.test.ts` — the full public loop through the shipped
  entrypoint with a fake child `pi`: launch receipt, projected context actually
  reaching the child, default isolated argv, explicit ambient argv/warning/metadata,
  child session isolation, not-ready retrieval, corruption detection, and oversized
  answers degrading to an artifact reference without truncation.
- `tests/package/delegate-mutation-guard.test.ts` — fails if silent truncation, a
  silent fallback, a route substitution, an unbounded inline answer, a dropped
  preflight, a synthesized zero usage, a fail-open guard hook, or an undelivered
  seed is reintroduced. Verified by actually mutating the source: disabling the
  spill makes two behavioural tests fail.

### Live subscription evidence run

`npx tsx scripts/delegate-live-run.ts` is a release-time evidence harness. It
builds a genuinely large parent session (43 visible text entries plus 120 omitted
tool events withholding ~162 KB of tool-result payload), launches **one** real
child `pi` on the parent's current **subscription OAuth** route with no API-key
argument, and asserts that the child produced a hash-verified answer that used
**both** its read-only file tools and the projected conversation. It also asserts
the omitted payload never appears in the seed or the child prompt.

It is not part of the default gate because it performs real inference. It caught
two defects that no offline gate did: a child that verified its seed file but was
never handed a prompt, and a budget that measured the seed instead of the prompt
actually sent. Both are now pinned by unit and mutation-guard tests.

Smoke proves loadability only; completion requires `npm run test`, `npm run test:full`, `npm run pack:dry-run`, and the release-only compatibility gate when preparing a release.

### Docs/gateway focused checks

Current package docs gates are `npm run docs:generate` and `npm run docs:verify`; semantic receipt freshness is advisory there. Use `npm run docs:verify:attestations` only when a release or operator explicitly requires fresh independent receipts, and record them with `npm run docs:attest/record -- <doc_id> --reviewer <identity-after-semantic-review> --verdict PASS --notes <review-notes>`.

## Required isolated environment

Automated tests run with isolated temp project/agent/session directories and should use:

```bash
PI_OFFLINE=1
PI_SKIP_VERSION_CHECK=1
PI_TELEMETRY=0
CI=1
```

Tests must not use the user's real `~/.pi/agent`.

### Trustworthy package verification

`test:type-safety` uses the TypeScript parser, not line regexes. Its direct adversarial corpus separates executable type escapes from comment prose and string/template/regex contents, while retaining compiler-recognized suppression comments and multiline/parenthesized assertion coverage. Parentheses and type-transparent `satisfies` wrappers cannot hide a directly nested assertion. Assertions split through an identifier are intentionally outside this syntactic rule so a separately validated `unknown` boundary is not banned; the gate does not claim whole-program type soundness.

The package URL guard separates syntax-wide discovery of self-contained file-URL `pathname` hazards from finite flow-sensitive provenance at each use. Sequential overwrites replace prior provenance; feasible branches and distinct normal/break/continue/return/explicit-throw completions merge without discarding live states; and `finally` is inspected for every incoming completion. Static strings and static-head templates use the WHATWG URL parser's preprocessing and absolute-first behavior, including leading C0/space and TAB/CR/LF handling; proven absolute first values ignore bases, while `./` and `../` template heads use the explicit base. Direct/computed access and declaration, assignment, and statically known `for...of` destructuring are covered. Exact static keys distinguish lowercase `import.meta['url']` from uppercase intrinsic `globalThis['URL']`, while compiler-resolved parameter/local `globalThis` bindings stay controls. Any explicitly traced may-file branch is rejected. An unknown dynamic first value remains unknown but, when a base is explicit, also joins that base's possible provenance because it may be relative; known absolute HTTP(S) values remain non-file controls. Calls, implicit exceptions, interprocedural/later-closure effects, and heap/proxy mutation are not executed or inferred; this is a bounded source-policy guard, not complete JavaScript dataflow analysis.

The local-tarball consumer test does not borrow a warm user npm cache or npm configuration. It first proves a truly empty isolated cache fails with `ENOTCACHED`, then archives the already-published files in the installed `turndown` production closure through the public portable `tar` API bundled with the active npm CLI, without invoking npm's directory-pack lifecycle. A task-owned package with executable `prepack`, `prepare`, and `postpack` hooks proves plain packing attempts lifecycle code, characterizes npm 10.9.3's unsafe `--ignore-scripts` prepare behavior versus npm 11.13.0, and then proves the fixture archive path runs no hook on either line. The installed source hashes and original script-bearing manifest bytes must remain unchanged. The resulting real closure is exposed through a temporary loopback-only registry to seed a separate empty task-owned cache. Every npm subprocess uses explicit task-owned user/global config, a task-owned project cwd with empty project config, `GIT_ALLOW_PROTOCOL=file`, and absolute filesystem operands. A no-request config probe demonstrates that a hostile scoped global/project registry would win without isolation but is absent from the effective preparation environment. After the registry is closed, consumer installation runs with `--offline`; the test checks exact Turndown/Domino versions and performs a real HTML-to-Markdown conversion to prove the transitive dependency loads. Missing registry inputs, failed cache preparation, lifecycle execution, source mutation, or missing runtime dependencies are hard failures.

A separate packed-runtime regression copies only that production Turndown/Domino closure beneath the extracted tarball and proves `@earendil-works/pi-ai`, coding-agent, TUI, and TypeBox are absent from the package-local `node_modules`. Pi's real SDK loader must still activate both compiled default entrypoints, invoke the delegate, attested, Fusion, task-manager, and Fusion-selector lazy lanes through their public surfaces, reach post-import semantic validation, and shut down cleanly. A source-graph guard requires every host-sensitive internal dynamic-import issuer to retain its alias-aware host import. This catches native lazy imports that bypass Pi's host aliases; the fixture no longer symlinks the development `node_modules`, which previously masked that entire installed-package failure class. Direct Node imports of private `dist/src/**` implementation chunks are not package entrypoint tests.

Fusion-specific targeted gates:

```bash
npm run typecheck
npm run test:type-safety
npm run test:unit
npm run test:component
npm run test:sdk
npm run test:rpc
npm run test:agent-loop
```

The Fusion SDK/RPC/scripted-provider tests install a deterministic fake child `pi` in a temp `PATH` from `tests/helpers/fusion-fake-pi.ts`. Parent Pi remains the real SDK/RPC runtime; only direct child `pi --mode text` calls with the package-owned private compact metadata extension are intercepted. SDK coverage proves the Fusion tools return after durable no-child preflight without waiting for delayed children, transfer cancellation ownership away from the completed tool call, remain tracked through status/dock/kill/notification, verify manifest-bound `result.json` plus `merged.md`, and attach complete usage on the first `bg_result` retrieval exactly once. The scripted provider proves launch → no-poll parent response → terminal wake → `bg_result` → verified answer. `PI_CODING_AGENT_DIR` is pointed at the temp agent directory so `fusion-models.json` is never read from the user's real global Pi directory. Fusion v1 public-surface coverage asserts exactly four tools (`fusion_reason`, `fusion_investigate`, `fusion_research`, `fusion_validate`), no public capability argument, retired-tool active-tool removal, `/fusion` mapping to reason/no-tool candidates, closed schemas with Google-compatible enum status, targeted URL fetch not search, URL exfiltration warnings, strict validation verification rules, historical v4 rendering without old-tool activation, and actionable migration errors for `fusion_validate({prompt})`. Fusion context coverage covers both reason conversation projection and clean-task non-interference invariants, including parent-sentinel absence from every clean downstream prompt/artifact and byte-identical clean inputs across unrelated parent sessions. `tests/unit/fusion-context-prompts.test.ts` verifies that a synthetic session carrying more than 1 MB of tool arguments/results still yields a small canonical input, that user and assistant text survive verbatim, that thinking and tool payloads never appear (including no head/tail/preview sentinel), that omission counts, byte totals, and hashes are exact and stable, that repeated construction is byte-identical, that the active Fusion tool leaf and sibling calls stay scope-excluded, that images remain marker-only or ledger-only with no raw base64 in child prompts, and that every retained source block receives exactly one disposition. `tests/unit/fusion-high-cardinality.test.ts` covers the receipt-cardinality regression: a session of many short interleaved tool events (rather than a few enormous results) pins per-receipt cost, proves the compact `omitted_activity` fields are the only model-facing ones, reconciles every receipt against the ledger through `projection_map`, and proves the whole workflow fits a real route budget. `tests/unit/fusion-budget.test.ts` covers stage budgets and stage-local refusal wording; orchestrator coverage derives terminal run progress from durable attempts after usage persistence so late evaluator/merge refusal reports completed, failed, cancelled, and not-started truth instead of claiming zero children. Each route reserves the larger of Fusion's output contract and the model's declared maximum output, the limiting model is selected by conservative byte capacity (including when it is the evaluator rather than a candidate), unknown or too-small capacities fail before spawn, boundary prompts pass at exactly the limit and fail one byte past it, the child system prompt counts as input, dense multi-byte UTF-8 cannot bypass byte accounting, and candidate, evaluator, evaluation-repair, and merger expansions are each rejected before their child is spawned with zero partial launches. `tests/unit/fusion-pi-child.test.ts` covers the post-launch `fusion-runtime-guard.v2` protocol, BUG-185 removal of live token/output-reservation admission, stable payload normalization, 550-request/600-tool limits enforced by child guards and parent-sealed evidence, the 32 MiB aggregate tool-result ceiling enforced at both boundaries, malformed or duplicate evidence rejection, typed parent errors, and failed audit sealing. `tests/unit/fusion-claude-cache.test.ts` pins native pre-serialization `ttl: "1h"` requests, explicit short/none/long policy, call-level compaction opt-out, model compatibility fallback, non-mutation, the four-breakpoint ceiling, subscription prompt-caching-scope beta idempotence, malformed-control refusal, and distinct `child_cache_policy_invalid` parent errors. Child argv tests pin the package attribution/sanitization → runtime-governor order; root attribution tests pin linked OAuth account/device/session metadata, all exact-match sanitizer variants, beta-resource request shape, cache surfaces, one-hour provider usage pricing, duplicate-owner suppression, and the 200K subscription policy. Compact/result usage tests preserve Anthropic `cacheWrite1h` and provider `reasoning` subsets, and child metadata binds each requested/effective payload observation plus JSON-rendered output accounting in `fusion-child-result.v4`. Live subscription-OAuth acceptance on 2026-08-04 proved cold writes plus exact-repeat reads on Sonnet 4.5 and Opus 5 while both reported `cacheWrite1h = 0`. Separate normal-spawn and exact Fusion-child Opus 5 controls—with unique prompts—still read their caches after 370 idle seconds; the Fusion control wrote and reread 9,922 tokens through the attribution/sanitization → governor path. Documentation therefore treats positive `cacheWrite1h` as definitive but zero as inconclusive on subscription OAuth; payload intent, provider itemization, and behavioral lifetime remain separate evidence. Terminal `fusion-child-settlement.v3` is published only at `agent_settled`; recovered non-final provider errors must be zero-content/zero-usage retry markers named by that settlement, and one non-final candidate `stop` is accepted only when it is a hash-bound oversized original immediately followed by a same-session replacement. Failed/cancelled Fusion coverage also verifies canonical manifest-bound `failure-summary.json` evidence with no stage-output bodies, truthful classifications/omission receipts, subordinate one-shot summary persistence after `writeError`, and typed answer-free `bg_result` terminal views that never claim usage or expose partial output. `tests/scripted-provider/fusion-output-recovery.test.ts` drives a real Pi print-mode process and proves one PID/session context, one queued continuation before settlement, tool removal on turn two, original-artifact preservation, and replacement-only stdout. Missing/duplicate/tampered/failed settlements or substantive error records remain fatal. `tests/scripted-provider/fusion-runtime-guard.test.ts` drives a real Pi agent loop through Pi's `openai-codex-responses` adapter against local HTTP and proves provider-payload transforms chain in load order and `ctx.abort()` prevents transport for the execution/cache-policy refusals that remain. `tests/package/typebox-compat.test.ts` pins the TypeBox posture and compiles nullable-array schemas. The release-only `npm run test:compat` packs the package, installs exact supported Pi versions, runs `/jobs`, runs `/fusion` through the installed package entrypoint with the fake child Pi, verifies five child invocations, verifies `/fusion-models` rejects non-TUI mode, requires each supported Pi line to declare terminal `agent_settled` and `before_provider_request`, verifies the installed Anthropic adapter exposes cache breakpoints plus long/tool compatibility controls, asserts the resolved `typebox` is Pi's bundled peer rather than a private or nested copy, and scans the installed package bytes for TypeBox APIs removed in the 1.3.x line. Pi 0.75.5 is intentionally unsupported because it lacks the terminal event required to seal a Fusion audit after retries and compaction. It then drives the current host Pi through a real RPC `fusion_reason` parent-agent loop, checks the persisted tool result carries the complete Pi `Usage.cost` object, invokes `get_session_stats` (the same aggregation boundary used by the TUI footer), reopens the durable session, and verifies identical token/cost totals. All parent and child inference remains deterministic and local.

### Host interface gates

The optional host interface (`pi-background-tasks:host:*:v1`, see [`docs/api/eventbus-host-v1.md`](docs/api/eventbus-host-v1.md)) has focused gates that run inside the default suites:

- `tests/unit/host-protocol.test.ts` — closed frame validation, exact numeric/task-id/selection bounds, request identity, activation-scoped opaque cursors, newest-first order, bounded error text, and typed `TOO_LARGE` replacement of oversize responses.
- `tests/unit/host-api.test.ts` — readiness and lease rules, no timers or frames without leases, coalesced change frames, identical replay/`CONFLICT`/`STALE_REQUEST` without re-execution, foreign activation/lease refusal, paging beyond the 100-task retention bound, explicit list preview truncation, UTF-8-safe log windows, frozen stop-all selection, never pre-acknowledging running work, rerun refusal for typed/agent work, in-flight bound, post-close `CLOSED` instead of success, and throwing change listeners isolated from registry state.
- `tests/unit/host-results.test.ts` — verified delegate inline/artifact views with no `outcome.json` write, tamper refusal, truthful failed/cancelled/running states, and Fusion reads without a usage claim or file creation.
- `tests/sdk/host-api-sdk.test.ts` — the compiled `dist/extensions/background-tasks.js` entrypoint through the real Pi SDK and EventBus: exact reads/controls over real processes with no transcript change, and no change publication without a lease plus closure on shutdown.
- `tests/package/host-api-packed.test.ts` — the packed tarball ships the host modules and loads through Pi with no package-local Pi SDK/TypeBox peers. In that production-only install it launches a real packed delegate and a real packed `/fusion` task with deterministic child processes (only inference is substituted) and retrieves both verified results through the host interface, asserting exact text/length/digest and no artifact, transcript or usage-claim change. Only afterwards it removes the deferred result-reader chunk and, in a fresh bounded process (so no module cache from the positive load can mask it), proves the packed entrypoint still starts and serves inventory while the first verified read fails with the bounded, sticky `lazy_module_load_failed` error. The delegate producer's own `outcome.json` adjudication record keeps its presence, bytes and mtime across the UI read. A second case proves a newly authored host doc generates and verifies in one invocation and that the next generation is byte-identical without touching review receipts.

`node tests/helpers/host-api-check.mjs --cache <npm-cache-dir> [--logs-root <dir>] [--mode units|round1|qa|root]` is the bounded offline check. `--cache` is required and must name an existing npm cache; nothing is fetched. The default `units` mode runs `npm ci --offline --ignore-scripts` and then the three host unit files with `--test-force-exit`; `round1` adds typecheck, type-safety, runtime build, docs generate/verify/tests and the host SDK and packed tests; `qa` runs the standalone package's full default suite file sets plus payload checks; `root` runs the supervisor-owned feature and guard acceptance lanes. Every subprocess has a hard timeout with SIGKILL (each mode stays under four hours), each step gets its own temporary HOME that is removed afterwards, temporary paths and the children's `TMPDIR`/`TMP`/`TEMP` use the canonical (realpath) OS temporary directory so tests comparing resolved paths are not misled by a symlinked alias such as macOS `/tmp`, complete per-step logs and a `receipt.json` are preserved in a printed run directory, and any real failure makes the helper exit non-zero.

### D1 reload-survival gates

D1 is opt-in ordinary-shell behavior. Run it with isolated roots and serial real lifecycle tests:

```bash
node node_modules/tsx/dist/cli.mjs --test --test-concurrency=1 \
  tests/unit/reload-shell-owner.test.ts \
  tests/unit/registry.test.ts \
  tests/unit/extension-api.test.ts \
  tests/unit/windows-taskkill.test.ts \
  tests/unit/posix-invariance.test.ts
node node_modules/tsx/dist/cli.mjs --test --test-concurrency=1 \
  tests/sdk/reload-survival-sdk.test.ts \
  tests/sdk/sdk.test.ts \
  tests/sdk/lifecycle-sdk.test.ts \
  tests/sdk/fusion-sdk.test.ts
npm run test:component
```

The real SDK suite uses counted `AgentSession.reload()` and actual POSIX processes for same-child continuity, a deterministic nonzero loader gap, fresh status/log/kill and slash commands, repeated handoff, original timeout, shell-policy refresh, leader-exit plus TERM-ignoring descendant proof, default kill control, copied-JSON nonadoption, and actual runtime new/switch/fork/clone/dispose refusal. Owner/registry units pin structural global reuse, exact identity, two-phase claims, stale/conflict errors, fixed no-claim cleanup, admission commit, cumulative cap, publication attempts, retention/reentrancy inheritance, and injected Windows taskkill ownership. Permanent race cases additionally prove that failed post-spawn admission retains its real child authority until natural terminal settlement, a reentrant reload-detach emitter throw remains pending for fresh cumulative attempt two, and a child closing after the deadline stop wait releases the orphaned slot so a later activation can bind.

`tests/windows/windows-integration.test.ts` remains the native qualification gate and deliberately fails off Windows. Mocked Windows branches do not count as native evidence. D1 remains blocked for Windows until native continuity, post-reload descendant kill, original timeout/cap, gap completion, helper/handle uniqueness, and no-claim tree cleanup all pass. Pi 0.84/0.86 empty or mode-only binding after reload and direct `AgentSession.dispose()` are permanent host-characterization cases, not passes; normal modes/counted binding and `AgentSessionRuntime.dispose()` are supported.

Passing real-process cases contain no success-path rescue. A failure-only `finally` rescue must be disclosed if an assertion fails, and every fixture PID/group must be gone before its temporary root is removed.

## Coverage summary

Implemented coverage includes:

- tools: `bg_run`, `bg_run_pi_attested`, `bg_status`, `bg_logs`, `bg_kill`, `fusion_reason`, `fusion_investigate`, `fusion_research`, `fusion_validate`, including required `isAgent` schema/runtime validation, the event-driven no-sleep/no-poll system-prompt contract, truthful launch receipts for all four notification/wake combinations, non-terminating `bg_run` compatibility, point-in-time status/log guidance, durable terminal-notification authority, attested direct Pi spawn validation, Fusion immediate launch receipts, managed progress, hash-verified `bg_result` delivery, exactly-once usage, and context exclusion, reason versioned conversation projection with explicit hash-accounted tool/thinking omissions, clean-task context isolation, pre-spawn stage budget rejection for all four expansion stages, image omission markers with raw image data excluded from child prompts, unknown/ambiguous IDs, completed-kill failure, legacy no-name preparation, head/tail truncation, and notification on/off behavior
- commands: `/bg`, `/jobs`, `/logs`, `/kill`, `/tasks`, `/bg-tasks`, `/bg-clear`, `/claude-cache`, `/fusion`, `/fusion-models` discovery, happy paths, `/fusion` non-blocking managed-task launch and terminal notification, `/fusion` editor/cancel flow, `/fusion-models` TUI save and non-TUI rejection, `/bg --agent` parsing, finished-notice clearing, malformed `/bg`, unknown/ambiguous IDs, completed-task `/kill`, byte-limit normalization, and RPC no-hang fallback behavior
- shortcut/UI: component coverage for focused dock list/detail/key handling, detail output-tail scrolling (arrow/page scroll, follow-pause-on-scroll, `lines X–Y of N` position indicator, resume-follow-at-bottom, and no-scroll when output fits), empty/history/unread states, paging, close aliases, stop/stop-all/rerun/path actions, missing output files; SDK coverage for explicit `/bg-clear` finished-notice clearing, `/bg-clear` footer hinting, optional `Ctrl+Alt+C` fallback shortcut registration, and mixed failed/stopped/done/focused footer status; RPC coverage that `/bg-clear` works as a terminal-independent clear path; and PTY coverage for `/tasks`, `/bg-tasks`, real `Shift+Down`, arrows, page keys, detail/back/history/stop/stop-all/rerun/path/close, failed unread badges, and running/completed/failed/killed rerun paths
- runtime files: output and metadata files under `.pi/tasks/`, Fusion private `.pi/fusion/<session-id>-<pid>/<run-id>/` artifacts plus global `fusion-models.json`, persisted `isAgent` classification, task-owned context-window telemetry snapshots, cumulative background Pi-agent token usage, tool-use counts, agent model identifier (preferring the fully-qualified `provider/model` form), explicit `isAgent:true` telemetry wrapping for background `pi` agents, `isAgent:false` non-wrapping for scripts, attested Pi flat siblings (`.pi-events.jsonl`, `.stderr`, `.pi-telemetry-wrapper.cjs`, `.attestation.json`), real child `pi --mode json` tool-event parsing for background-agent telemetry, split/large telemetry ingestion, metadata after completion/failure, Fusion v2 compact final-only metadata and explicitly marked partial-response artifacts, and Fusion manifest token plus complete cost-component aggregates equal to the sum of successful and observed failed/cancelled attempts
- extension EventBus API: unit coverage for `pi-background-tasks:request:v1`/`response:v1` closed-frame validation, exact capability handshake, malformed payload rejection, unknown keys, unknown operations, duplicate request IDs, missing `session_start`, shutdown refusal, unsubscribe, strict terminal frame shape, and response-barrier ordering; registry coverage for one terminal publication after durable metadata when emit succeeds plus loud/retriable delivery failure. A retry after a listener throws can redeliver to an earlier listener, so consumers deduplicate by task id. SDK coverage uses a shared real `createEventBus()`, starts `printf api-ok`, reads bounded logs, observes one terminal event after the run response, and kills a real sleep task without model/provider calls
- attested Pi producer: unit/SDK coverage for 128-bit attested task ids, exact direct argv/cwd, explicit package attribution on Anthropic routes only, ModelRegistry OAuth observation without secrets, raw Pi session/message events, separate stderr, prompt/report/source hashes, authority start/finish commit/tree/clean checks, atomic metadata serialization, completion visibility only after the sidecar is durable, malformed event rejection, and no attestation sidecar for ordinary tasks
- agent activity transcript: pure `parseAgentActivity`/`formatAgentActivityLine` coverage (assistant text, reasoning, tool start with arg summary, silent successful tool end, `✗ tool failed` errors, truncation, invalid/non-activity narrowing); registry-unit coverage that wrapped-agent stdout is reconstructed across split chunks into the human-readable transcript while telemetry/activity control JSON is stripped from the output file (telemetry fields still updated), stderr passes through, and the trailing partial line is flushed on finalize; SDK coverage that fake and real child `pi --mode json` runs surface `→ tool`/`✗ tool failed`/assistant text in `bg_logs` with no control JSON leaking into the visible output
- durability: `tests/unit/durable-fs.test.ts` covers the shared `src/core/durable-fs.ts` primitive used for metadata, event/stderr buffers, attestations, delegate/Fusion artifacts, and configuration — single-open write/sync/close ordering, exclusive `wx` temp creation at `0o600`, direct `w` writes with inherited mode, never reopening a pathname merely to flush it, temp ownership, primary-versus-cleanup error precedence, `renameCompleted` after a post-rename directory failure, the Windows directory-sync skip, atomic replacement, and fatal `fsync` failures. Ordinary task `.output` is a streaming file ended/drained before terminal metadata and is not explicitly fsynced. `tests/package/package.test.ts` mutation guards pin the durable-helper invariants
- safety: kill, already-finished kill failure, timeout failure, spawn failure, low output-cap failure, multi-task shutdown cleanup, POSIX process-group kill fallback, Windows `taskkill /T` then `/T /F` tree termination with shared soft attempts, soft-abort-on-force, exit-128 race tolerance, loud force failures, no root-only fallback, SIGKILL escalation that terminates instead of re-arming (a SIGKILL never schedules a further escalation, and concurrent stop requests share exactly one escalation timer that is cleared on finalize), duplicate finalization/notification races, metadata/notification failure handling, and pruning
- agent loop: deterministic scripted-provider coverage against `extensions/background-tasks.ts` for actual event-driven `bg_run` behavior. The provider observes the effective system prompt, public tool descriptions, and real launch receipt and deliberately emits the pre-fix `bg_status` poll if any contract layer is absent; the passing path proves one launch, no sleep/status/log polling, one durable terminal notification, and exactly one follow-up turn. It also covers notification-only `triggerOnCompletion:false`, `/bg` display-only behavior, `notifyOnCompletion:false`, failed-task notification error fields, and parent-model `fusion_reason` tool use followed by normal parent response
- package: manifest, docs, ordered `pi.extensions`, exported `src/core/extension-api.ts`, registry-only production dependencies, host-provided Pi AI peer posture, packed runtime files/notices, production-only no-host-peer activation plus all public lazy lanes and shutdown, alias-aware dynamic-import issuer guards, tarball-install smoke, direct-completion import bans, test/helper/script/artifact exclusion, compiler-tree type-escape and file-URL provenance guards, explicitly prepared isolated offline npm installation with an empty-cache negative control and real transitive load, exact-version compatibility, and current-host persisted/replayed tool-usage safety

## PTY notes

`test:pty` uses `/usr/bin/expect` to drive a real pseudo-terminal. It verifies:

- `/tasks` and `/bg-tasks` open the focused dock and close with `x`.
- A named `/bg` task appears in the dock when opened with xterm `Shift+Down` (`ESC [ 1 ; 2 B`).
- Secondary dock keys work in a real TUI: arrows, page keys, detail/back, history, stop selected, stop-all confirmation, rerun, output path, and failed/unread history surfacing.
- Detail output-tail scrolling works with real arrow/page keys: opening a 60-line task's detail and pressing `↑` shows the `lines X–Y of N` position indicator and pauses the live tail.
- Fusion TUI surfaces work end to end: `/fusion <prompt>` renders the exact fake merged answer directly in the real TUI, and `/fusion-models` opens the five-slot selector.

The detail-view `Model:` line and the compact `model <id>` dock row are also exercised deterministically by the component layer (`tests/component/background-tasks-manager.test.ts`), which is the lowest reliable layer for dock rendering.

### Terminal keyboard-protocol negotiation

`pi` enables the Kitty keyboard protocol at startup by emitting `ESC[>7u ESC[?u ESC[c` and briefly intercepts stdin until that negotiation completes. The expect harness therefore must not key on a bare `>` (which matches the `ESC[>7u` push instantly and fires input before pi is listening); instead it waits for the steady-state status marker `(auto)`, answers the keyboard-protocol query (`ESC[?0u`, i.e. legacy keyboard) and the device-attributes query (`ESC[?1;2c`), and settles briefly before sending keys. This makes legacy keystrokes reach pi deterministically rather than racing the 150 ms negotiation fallback.

### Interactive-stdin capability probe

`test:pty` begins with a one-shot probe (`ptyInputSupported()`) that spawns a minimal raw-mode Node stdin reader under the same `/usr/bin/expect` driver and checks that a sent byte is received. Some hosts cannot deliver stdin to a raw-mode Node TUI through expect (a plain `cat` receives input but Node `process.stdin` does not). On such hosts every PTY case is skipped with a loud reason instead of failing; where stdin is deliverable the full interactive dock scenarios run for real. The deterministic SDK/RPC/component layers remain the authoritative gates in `npm run test` either way.

## Artifact policy

Use package-local or repo-level artifacts if future snapshot/log persistence is needed:

```text
artifacts/pi-extension-tests/pi-background-tasks/
├── summary.json
├── rpc-events.jsonl
├── tui-ansi.log
├── screen.normalized.txt
└── snapshots/
```

Normalize volatile values before snapshotting: task IDs, session IDs, PIDs, timestamps, durations, temp paths, and `.pi/tasks/<session-pid>/...` run directories.

## Remaining full exhaustive coverage work

The Lane A residual hardening items, Fusion repair hardening, and the explicit `isAgent` agent-vs-script classification are covered by default unit/SDK/RPC/component/package gates plus full PTY and scripted-provider gates. `TEST_PLAN.md` remains the source of truth for future edge-case additions, especially any new telemetry surfaces added after this baseline.
