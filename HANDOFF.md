# mcp-chat handoff

## Last Updated

### 2026-12-10 - local reconciliation on published main (Codex)

Goal was to reconcile the six local follow-up commits with published main, without changing the original eval-report branch or pushing. Candidate branch: reconcile/eval-dec10, based on main 3f9fff6. Preserved the published PR #4 runtime, task validation, blind-audit suite and six runner tests. Adapted one boundary assertion to the published upstream-failure wording; kept the published outage-only void/malformed-trace contract and added the missing-required-call clarification. Both HANDOFF histories and their annotations are retained.

Focused gate on reconciled code: npm run test -- test/eval-score.test.ts test/error-strings.test.ts test/eval-blind-audit.test.ts test/eval-run.test.ts: **64 passed, 0 skipped, exit 0**. npm offline; temporary inherited Node restriction rejected non-loopback TCP/DNS, with the rejection probe passing. Restriction removed after testing. Normal Git hook configuration retained, with no bypass flags; no active hook scripts were installed. This final record changes HANDOFF only.

Remaining: review the local candidates and authorize publication. Original branches unchanged; nothing pushed. Codex's exact model id was not exposed in the run header.

### 2026-12-10 - loopback runner follow-up (Codex)

Goal was to run the 3 outstanding runner tests with localhost allowed and external network access off. `test/eval-run.test.ts` at `fe607226ed4e`: **3 passed, 0 skipped, exit 0** (3.20 s). Invoked the installed npm CLI through Node with `run test -- test/eval-run.test.ts`, npm offline and an inherited temporary Node restriction rejecting non-loopback TCP/external DNS. A non-loopback TCP attempt was rejected before connecting; the test fixtures used loopback HTTP and stdio only. Temporary restriction removed; implementation/tests unchanged. This supersedes the prior unrun-runner limitation; all 41 selected MCP Chat tests have passed across the focused runs.

Nothing pushed. Remaining: a later push decision; no outstanding runner test from this review. Codex's exact model id was not exposed in the run header.

### 2026-12-10 - local integration of December 10 maintenance jobs (Codex)

Goal was local integration of the 3 prepared MCP Chat jobs. Accomplished: replayed all 4 original/correction commits in checklist order; resolved HANDOFF-only conflicts while preserving every source entry and the older generic-lint annotation. All other changed files match prepared tips. Combined offline gate at `da5797ea40e7`: `npm run test -- test/eval-score.test.ts test/error-strings.test.ts`, **38 passed, 0 skipped, exit 0**. The 3 eval-run loopback-HTTP tests remain unrun under the no-network restriction.

Local destination: `eval-report`, advanced only after validation. All source branches retained; nothing pushed. Remaining: optional omitted gates and a later push decision. Codex's exact model id was not exposed in the run header.

### 2026-12-10 - review corrections for day-mcp-chat-eval-doc-audit (Codex)

Goal was to prepare the reviewed branch for integration. Corrected docs/evaluation.md's void rule: unexpected error or unexpected success for an expected-error call; missing required calls still fail; mayFail accepts either result. The original audit's no-stale-description conclusion is superseded in this respect.

Fresh offline check: `npm run test -- test/eval-score.test.ts`: **24 passed, 0 skipped, exit 0**. The 3 eval-run tests were not run because their fixtures open loopback HTTP; the no-network restriction remains in effect.

Remaining: integrate the complete original-plus-correction series and preserve all HANDOFF entries when resolving sibling insertion conflicts. No merge or push performed; implementation and tests unchanged. Codex's exact model id was not exposed in this run header.

### 2026-12-10 — job day-mcp-chat-eval-doc-audit: offline docs-consistency pass on docs/evaluation.md (pi)

Goal was to check docs/evaluation.md's Task set and scoring-method sections against `eval/tasks.json`, `eval/score.ts` and the synthetic eval tests, and fix only demonstrably stale facts. Outcome: **no stale descriptions; docs/evaluation.md untouched.** Evidence checked: 24 tasks and per-server counts 8/8/3/2/2/1; kinds 18 lookup / 4 interpretation / 1 failure / 1 control; three `case-*` ids; `match`/`notMatch`/`fromResult`/`near`/`noCalls` semantics incl. thousands separators and sentence-scoped nearest-number rule (score.ts `states`/`answerHolds`); void/incomplete rules; exit 0/1/2; `npm run eval:run|eval:score` flags `--config/--out/--label/--stored-keys/--json` (run.ts/score.ts arg parsing); runner refuses a used directory, exits 2 on a down server, writes `run.json`; system-prompt wording matches `eval/config.example.json`; the "near ties the number to its noun" test exists. Two edge readings noted, not changed (omissions, not stale statements): the doc's void parenthetical ("HTTP 5xx or 429") describes the upstream failures the published runs saw, while score.ts voids any errored matching call; the doc does not spell out the `expectError` success-makes-void case. Gate: `npm run test -- test/eval-score.test.ts test/eval-run.test.ts` → **Test Files 2 passed (2), Tests 27 passed (27)**. Paths changed: HANDOFF.md only. No commit (dispatcher owns it); worktree branch `local/day-mcp-chat-eval-doc-audit`.

*[Review correction, 2026-12-10: The no-stale-description conclusion is superseded in part by the review entry above; docs/evaluation.md now documents the full void rule. The original 27-test result remains historical; this review reran 24 scorer tests only.]*

### 2026-12-10 — job day-mcp-chat-generic-lint: generic-string lint, JSX wrapping and template fragments (pi, local stack; model id not in run header)

Two of the 2026-11-30 review's low findings, fixed in `test/error-strings.test.ts` only — no production change. The scanner (extracted as `lintSource`) now normalizes JSX text with JSX whitespace rules before splitting sentences, so a generic phrase wrapped across source lines is caught, and scans each template expression once with every `${...}` as a non-empty placeholder instead of reading head/middle/tail as independent sentences — fixing false positives on `` `${tool} failed. Check the connection.` `` (flagged "failed") and `` `Invalid ${field} input` `` (flagged "Invalid"). Protocol-state exemptions and all existing cases preserved. Seven synthetic cases added; three proved red before the fix (the JSX miss, the two fragment false positives), green after. Gate `npm run test -- test/error-strings.test.ts` → `Tests  9 passed (9)`, run offline on the ancestor checkout's node_modules (worktree has none); no installs, no network. Paths changed: `test/error-strings.test.ts`, `HANDOFF.md`. Still open from that review: quoted protocol keys (`{"type": "error"}`) lose the exemption; the raw-message log line (ALL-5 scope).

### 2026-12-10 — job day-mcp-chat-eval-test-cases: synthetic boundary coverage for the eval scorer (pi)

Worktree `F:/claude/tools/mcp-chat/.claude/worktrees/local-day-mcp-chat-eval-test-cases`, branch `local/day-mcp-chat-eval-test-cases`. Added one describe block to `test/eval-score.test.ts` (five deterministic synthetic cases over documented behavior only, no scoring or fixture changes): a `done` frame without `stoppedBy` is a fail (`stoppedBy: "unknown"`), not incomplete; `stoppedBy: "error"` fails with `finished: false`; a meta-only trace is incomplete and incompleteness outranks void; a `tool_call` with no `tool_result` fails (neither void nor pass; `answer` also false since `fromResult` needs a successful call); void is withheld when another required call never happened. No discrepancies found in production; one expectation corrected during authoring (the dangling-call `answer` check). Mutation-proofed: removing the `isError !== null` match filter turns the dangling-call case red. Gate `npm run test -- test/eval-score.test.ts`: `Tests 29 passed (29)`. Not committed per card.

### 2026-12-08 — Blind audit fixes merged; live provider checks (Opus 5.5, root cwd)

Part of the blind audit of the nine public repos: mcp-chat 2 merged (`d86bacf`; `80a4689`, `3157b72`, `cc89909`, 9 of 10 fixes, #32 kept by ruling). Live checks 2026-12-07, all passed: OpenAI gpt-4o-mini through `npm start` with the key from the credential store (tool calls, streaming); #13 an 87-character dotted tool name accepted by OpenAI and mapped back; #15 llama-server qwen36-a3b got `reasoning_content` back on the follow-up; #16 Ollama got `think: false` with thinking off, `think: true` with `MCP_CHAT_THINK=1`, and llama3.2 accepted it. Record: `F:/claude/.coord/reviews/blind-public-2026-12-06/merged.md`.

### 2026-12-08 — Blind review of the evaluation code: scorer, task set, runner (Opus 5.5 over a blind Codex `gpt-6.1-sol` read)

Branch `eval-blind-audit`, pull request for the maintainer to merge. 40 findings, 39 reproduced: 38 fixed, 1 not reproduced (MCP servers outliving the runtime: none left after four runner runs, probe shown able to see one), 1 kept by decision (`near` counts characters, so an address number can cause a false fail, never a false pass). Scorer: void only for HTTP 5xx/429 or a timeout, malformed traces are incomplete, the task file is checked before scoring, numbers compared by value. Task set: each value bound to the call the question asks for, patterns refuse denials and longer numbers. Runner: argument and task-file errors exit 2, manifest written per task, bounded health check. Re-scoring the ten runs gives the same 240 verdicts. 277 tests.

verify: `npx vitest run test/eval-blind-audit.test.ts test/eval-score.test.ts test/eval-run.test.ts && npm run typecheck`

### 2026-12-07 — Model evaluation: task set, runner, scorer, report (Fable 5.2 then Opus 5.5)

Branch `eval-report`, pull request for the maintainer to merge. `eval/tasks.json` (24 tasks over the five public servers, the three README defects as `case-*`), `eval/run.ts` (plays the set through the real runtime, one trace per task), `eval/score.ts` (deterministic; exit 0/1/2), `eval/results/*.json`, `docs/evaluation.md`. Every scoring rule has a test that was red first; two rules were added after hand-reading answers the scorer had passed (`near`, `year` absent), one widened after it failed a right answer. Local runs used a llama-server on its own port; a memory guard stopped the 27B twice when other sessions held most of the commit limit, so its passes ran with a q4_0 KV cache (stated in the report). Hosted passes used the stored Anthropic key only; no OpenAI key used.

verify: `npx vitest run test/eval-score.test.ts test/eval-run.test.ts && npm run typecheck`

### 2026-11-30 — App standard ALL-4: failed requests say what failed and what to do next (Opus 5.5 review over Codex `gpt-6.1-sol`, root cwd)

`d79ba52` on main, **not pushed**. Codex card and report: the workspace's `.coord/jobs/all4-mcp-chat.md` and `all4-mcp-chat.report.md`. `test/e2e/errors.spec.ts`: a 4xx, a 5xx, a dropped connection and a stream error with no callId each give the question back to the composer and resend it in one click. That already worked; the wording did not: raw HTTP bodies and stream text reached the page, planted key and stack frame included. `web/src/errorText.ts` keeps the runtime's own reason, strips keys, paths and stack frames, and gives the iteration cap and a model failure their own remedy; `shownError` (`server/api.ts`, `BadRequest` moved there) replies to an unexpected error with a fixed line. `test/error-strings.test.ts` lints stock phrases (one hit, "unknown error"). Codex's version hid the validator's reason; reworked in review, four mutants red. Gates in the base: vitest 188/188, typecheck, eslint, Playwright 65 passed (`verify: npx vitest run test/error-text.test.ts`).

Open, low (Codex reviewer, the workspace's `.coord/reviews/job-all4-mcp-chat.findings.json`): the string lint misses a phrase split across JSX lines and reads template fragments as sentences. The unexpected-error log line still carries the raw message (operator-local stderr; ALL-5 scope). *[2026-12-10: the string-lint half resolved by job day-mcp-chat-generic-lint, entry above; the raw-message log line and the review's quoted-protocol-key finding remain open.]*

### 2026-11-28 — WEB-5/6/7/8 browser gates, Undo, drafts; WEB-1 review cells to gates (Opus 5.5) — branch `web-5-6-7-8`, merged to main as `cafeaa8` 2026-11-28, pushed

Built in a worktree (`F:/claude/.claude/worktrees/mcp-chat-web5678`, branch `web-5-6-7-8` from `c3359ef`) because main's checkout held another session's uncommitted work: a dependency bump (vite 8.4.0, @vitejs/plugin-react 6.3.0, eslint 10.16.0; inside ALL-7's 3-day wait until 2026-11-29/30) and `server/egress.ts` with edits to `server/index.ts`, `CHANGELOG.md`, `README.md`. This branch does not touch `server/index.ts`; `package.json`, `package-lock.json`, `CHANGELOG.md` and `README.md` will conflict with that work on merge. Added: `test/e2e/` (standard + preferences specs, canned stream), `playwright.config.ts`, CI step, Undo for "new chat", composer draft in sessionStorage, contrast/forced-colours CSS, eval lint rules, CORS and TRACE assertions. WEB-1: gate 36, review 19, N/A 29, GAP 0. Every new check shown red by a planted fault. **Operator ruling 2026-11-28: merge this branch after the dependency bump lands on main**, then resolve the four conflicting files, rerun `npm test`, `npm run test:browser` and the vite-dev-csp test against vite 8, and push only on the operator's word. *[2026-11-28: merged after `d7e3439` landed; only `HANDOFF.md` and `package-lock.json` conflicted; the lock was rebuilt from main's with `npm install`; suites rerun on vite 8.4.0, results in the merge commit. Pushed `e3e45ec..cafeaa8` on the operator's word; CI run 46196397894 green on Node 22.12.0 and 24, browser suite included. Branch and worktree removed.]*

### 2026-11-28 — App standard ALL-6: the provider address comes from an allowlist (Opus 5.5, root cwd)

`fc31526` (pushed, CI green on Node 22.12 and 24): `server/egress.ts` checks `OPENAI_BASE_URL` and `OLLAMA_BASE_URL` at startup. https goes only to the known providers or hosts in `MCP_CHAT_PROVIDER_HOSTS`; plain http only to loopback or 100.64.0.0/10; no other scheme, no user or password in the address. The test was red first; a mutant without the host check fails 2 of 6; 170/170. Live: an unlisted host stops the runtime, exit 1, and the message names the fix.

⚠️ Uncommitted `package.json` and `package-lock.json` dependency bumps (vite 8, plugin-react 6, eslint 10.16) were in the tree at the time; not from this work and left alone.

verify: `npx vitest run test/egress.test.ts`

### 2026-11-27 — App standard WEB-2/3: response headers, nonce CSP on the built and dev pages (Opus 5.5, root cwd)

`2ca7372` every runtime response carries the WEB-2 headers and a same-site request is refused (WEB-3). `802f004` the runtime serves the built page itself (`npm run build:web`, then `http://127.0.0.1:8731/`): a fresh nonce CSP per load with `strict-dynamic`, Trusted Types with no policy, and assets confined to `dist/web/assets` (a version without the containment check served an outside file through `..%2f`, test red). `46a8cfd` the Vite dev page gets the same CSP with one nonce per dev-server start (`html.cspNonce`); Trusted Types is report-only there because Vite's error overlay writes innerHTML. The build has no fixed nonce (test). Live: both pages rendered with a clean console and eval blocked. All pushed 2026-11-27 (`2ca7372..9b1ae08`).

`ad2e863` (pushed 2026-11-27, `eff2f55..42e3895`): `46a8cfd`'s dev CSP leaked into `vite preview` (it reuses `server.headers`) and blanked the preview page, now serve-only (test red first); an axe run at WCAG 2.2 AAA, light and dark, then found `--muted` under 7:1, no h1 and the composer outside a landmark, all fixed (0 violations). Populated chat states not audited. *[superseded 2026-11-27 by `9d8d22a`: a route-faked turn (good and failed tool call, markdown, debug view) was audited; the dark theme had no `--ok`/`--err`/`--warn` (below AA) and four light colours were under 7:1, all fixed, 0 violations both themes. `4c523cd` adds CHANGELOG.md. Both local, not pushed.]*

verify: `npx vitest run && npm run typecheck` — 145 tests.

### 2026-11-25 to 26 — MCP security audit: read-only calls only, pinned example config, link hosts shown (Opus 5.5, root cwd)

`44a0193` a tool call runs only when the tool declares `readOnlyHint: true` or its server has `"readOnly": true` in the config; write tools do not run. `ec22488` the example config pins each `npx -y` package to its published version, and fixes `"readOnly"` sitting inside `env`. `b66c613` a `[text](https://...)` link whose text does not name its real host shows the host beside it. `f51dbf7` a started MCP server never inherits the runtime's secrets (test). All pushed. By design, not changed: the OpenAI key follows `OPENAI_BASE_URL` (both are the operator's environment); traces are off unless `MCP_CHAT_TRACE` is set and never deleted (the operator's call). Audit record: the operator's local MCP security audit report, rows 10, 12, 25.

### 2026-11-06 — Vendor keywords and draft-04 no longer fail every call (Fable 5.1)

Audit finding MC-1 (`F:/claude/.coord/reviews/fable-audit-codex-2026-11-06.md`): `validateArgs` compiled every `inputSchema` with Ajv `strict: true`, so one `x-` vendor keyword or OpenAPI `nullable` made every call to that tool fail with "strict mode: unknown keyword" before the server was reached, and a draft-04 `$schema` failed with "no schema with key or ref". Now `strictSchema: false` (undefined keywords ignored as JSON Schema specifies; `strictNumbers` kept; the meta-schema still rejects a malformed keyword the dialect does define) and `ajv-draft-04` serves draft-04 (boolean `exclusiveMaximum` enforced). External `$ref`, `$async` and undeclared dialects (draft-06 in the test) still fail closed. The `unknownValidationKeyword` pin in `test/agent.test.ts` flipped from reject to accept; README rule 1 and GAUNTLET updated. An unknown `format` is ignored with Ajv's console warning at compile time. Four commits ahead of origin now, nothing pushed; `studio-site/public/mcp-chat.html` and the evidence ledger pin dbc1083 and go stale on push (audit S-6).

verify: `npx vitest run && npm run typecheck` — 118 tests. With `strict: true` restored the new case fails on exactly the old error.

### 2026-11-05 — Anthropic continuation and schema dialect (gpt-6.1-terra)

Goal was to preserve signed Anthropic thinking blocks through tool continuations and support draft 2019-09. The agent retains provider-only state per assistant message, replays ordered thinking, redacted, text and tool blocks only to Anthropic, and keeps opaque values out of frames. Concurrent conversations and adapter switching are covered by offline tests. The deliberate simple-schema typo guard and supported dialects are documented. Remaining: live Anthropic confirmation; no paid call was authorized.

verify: `npx vitest run test/agent.test.ts test/providers.test.ts && npm run typecheck`

### 2026-11-05 — Full runtime and browser audit (gpt-6-astra)

Fresh gpt-6.1-sol and gpt-6.1-terra reviews covered the agent, providers, stdio, HTTP, browser, CI and public work sample. The runtime now checks tool argument schemas, origin, input size, stream completion and cancellation across those boundaries. MCP setup drains stderr, closes failed children and validates tool discovery and names. The README distinguishes the published housing regression from its separate successful screenshot.

The final peer challenge reproduced incorrect rejection of an extra key in a pattern-property schema. The flat typo policy now defers to schemas with key constraints or composition. A test exercises permissive, constrained, and explicitly closed cases.

One real local Llama 3.2 turn through the browser called a stdio fixture and returned its value in two iterations. The socket smoke also exercises rejection and client disconnect. See `GAUNTLET.md` for the verification limits.

verify: `npm ci && npm run typecheck && npm test && npm run build:web && npm run smoke`
