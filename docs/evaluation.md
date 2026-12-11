# Evaluation

A fixed task set, run through this runtime against five MCP servers, on several models. Each answer is scored for tool-call correctness and for what it says, by a script. No model grades another model.

Everything below was produced by runs made on 2026-12-07 and 08 with the code in this repo. The scored results are in `eval/results/`; the table in [Results](#results) is the scorer's own output over those runs.

## What is measured

For each task, three things, each read from the run's trace (the runtime's own frame log, `MCP_CHAT_TRACE`):

1. **Finished.** The conversation ended with an answer (`done` with `stoppedBy: answer`), not the iteration cap or an error.
2. **Tool calls.** The model made the call the task needs: the right tool, and the right values for the arguments that decide the answer (borough, date, state, name). Any extra calls are allowed and recorded.
3. **Answer.** The final answer text, the tokens of the last turn, meets the task's checks:
   - `match` / `notMatch`: case-insensitive regular expressions it must or must not match.
   - `fromResult`: the answer must state the value found at a JSON path in a tool result from the same trace. A live count can change between runs without the task going stale, and a model cannot pass by stating a number the server never returned. Numbers are compared as numbers, so "3,176" and "3176.00" state 3176; a digit run inside a longer number, a date, a word, a percentage or an exponent is not the number, and neither is a negative. The call that supplies the value must carry the arguments that decide it (the same address, no filter the question did not ask for), so a number from another lookup in the same trace does not count.
   - `near`: with `fromResult`, the value must be the number nearest to the named noun ("open", as a whole word) inside one sentence. "0 open violations (122 historical)" does not state 122 open violations; a zero written as a word ("zero", "no", "none") counts as a number here. Distance is counted in characters, so a house number closer to the noun than the count makes a right answer fail; that is a false fail, never a false pass.
   - `noCalls`: no tool was called.

A task passes when all three hold. It is **void** when the required call reached an upstream failure (an HTTP 5xx or 429 from the city's or the government's API, or a timeout), because then the trace says nothing about the model; any other error on the required call is a fail. A task that expects a not-found error is void when a matching call succeeded, and an outage does not stand in for the not-found error. It is **incomplete** when there is no trace, the trace has no `done` frame, or the trace breaks the frame contract (an unreadable line before the last, `done` not exactly once and last, a tool result without a boolean `isError`). Void and incomplete tasks are reported, never counted as passes. If another required call is missing, the task fails rather than becoming void. Calls the runtime's argument validator refused before they reached a server are counted separately.

`eval/score.ts` exits 0 only when every task in every run passed, 1 when any failed or was void, and 2 when a trace is missing or incomplete. The task file is checked first: an empty set, an unknown field, check or matcher, a pattern that does not compile, an answer with no check that something right was said, or a duplicate id exits 2 before anything is scored.

## Task set

`eval/tasks.json`, 24 tasks. Each task names its question, the call it requires, and its answer checks. Field reference: the `Task` type in `eval/score.ts`.

| server | tasks | what they ask |
|---|---|---|
| `mcp-nychousing` (NYC HPD and DOB open data) | 8 | open and class-C violations, violations since a date, DOB violations, housing litigation, two agencies in one answer, and two of the recorded defects below |
| `mcp-scryfall` (Magic card data) | 8 | mana cost, a misspelled name, printings count, collector number in one set, an official ruling, a decklist with one invented name, a card that does not exist, and the third recorded defect |
| `mcp-courtwatch` (CourtListener) | 3 | a real citation, a fabricated citation, the match count of a phrase search |
| `mcp-fairrent` (HUD FMR and income limits) | 2 | a fair market rent, an income limit that needs a ZIP-to-county step first |
| `mcp-wagewatch` (DOL wage-and-hour enforcement) | 2 | the largest New York case by back wages, a state total since a date |
| none | 1 | control: arithmetic, no tool may be called |

Kinds: 18 lookups (one right call, one right number or name), 4 interpretation tasks (the result is right and the question is whether the model reads it right), 1 failure task (the call is expected to fail and the model must say so), 1 control.

The three tasks named `case-*` are the three defects this harness found in its first week (README, top). The task set reproduces the question shape that produced each one.

All tasks use one system prompt, `eval/config.example.json`. It tells the model to use the tools for factual questions, not to invent a record or a required argument, to ask when a borough, county or date is missing, to answer from the place a zero result names, and to say so when a call fails.

## Setup

| | |
|---|---|
| machine | AMD Ryzen 7 7800X3D, 32 GB RAM, AMD Radeon RX 7900 XTX 24 GB, Windows 11 Pro |
| runtime | this repo at `4cbd05f` plus this change; Node 22.23.5 |
| local serving | llama.cpp `llama-server` (HIP/ROCm build, version 0.4.0-dev), OpenAI-compatible wire, one request at a time, flash attention, thinking on (`reasoning_content` arrives as `thinking` frames, which are never scored) |
| hosted | Anthropic Messages API, extended thinking off, key read from a secret store by the runtime's launcher (`--stored-keys`) |

| model | weights | context | KV cache | speculative decoding |
|---|---|---|---|---|
| `qwen36-a3b` | Qwen3.6-35B-A3B, Q4_K_M GGUF | 65,536 | q8_0 | n-gram |
| `qwen38-27b` | Qwen3.8-27B, UD-Q4_K_XL GGUF | 49,152 | q4_0 | none |
| `claude-haiku-5-5`, `claude-sonnet-5-5` | hosted | | | |

The 27B settings are smaller because of memory, not choice: the first two attempts at 65,536 and 49,152 tokens with a q8_0 cache were stopped by a guard that ends the model server when the machine's free commit drops under 1.5 GB (other work held most of it). Those attempts are not scored. The largest single prompt in any scored run was 42,040 tokens, under both context sizes. Speculative decoding does not change what the model outputs, only how fast.

Servers, each run from a checkout at the commit shown, over stdio, `readOnly: true`:

| server | commit | tools |
|---|---|---|
| `mcp-nychousing` | `a4879c6` | 10 |
| `mcp-scryfall` | `e1d0ed9` | 7 |
| `mcp-courtwatch` | `1182402` | 11 |
| `mcp-fairrent` | `a66bc14` | 9 |
| `mcp-wagewatch` | `dbca0df` | 6 |

43 tools in all. Their schemas are about 47,000 characters, so every model turn starts at roughly 15,000 prompt tokens before the question. That is why the prompt-token column is large.

## Results

Ten runs: three of each local model, three of Haiku, one of Sonnet. The table is the output of `npm run eval:score` over all ten run directories, unedited. "Passed" is over judged tasks (void tasks excluded). The scorer's exit code was 1, because some tasks failed and some were void.

| run | model | passed | tool calls correct | answers correct | void | incomplete | calls refused by the validator | model turns | prompt tokens | output tokens | wall time |
|---|---|---|---|---|---|---|---|---|---|---|---|
| qwen36-a3b run 1 | openai-compatible:qwen36-a3b @ 127.0.0.1:8092/v1 | 21/24 | 22/24 | 21/24 | 0 | 0 | 0 of 25 | 47 | 738713 | 13612 | 645 s |
| qwen36-a3b run 2 | openai-compatible:qwen36-a3b @ 127.0.0.1:8092/v1 | 21/22 | 22/22 | 21/22 | 2 | 0 | 0 of 26 | 49 | 761659 | 11399 | 468 s |
| qwen36-a3b run 3 | openai-compatible:qwen36-a3b @ 127.0.0.1:8092/v1 | 22/23 | 22/23 | 22/23 | 1 | 0 | 0 of 29 | 50 | 822767 | 14173 | 749 s |
| qwen38-27b run 1 | openai-compatible:qwen38-27b @ 127.0.0.1:8092/v1 | 22/22 | 22/22 | 22/22 | 2 | 0 | 0 of 35 | 56 | 893282 | 12637 | 1187 s |
| qwen38-27b run 2 | openai-compatible:qwen38-27b @ 127.0.0.1:8092/v1 | 24/24 | 24/24 | 24/24 | 0 | 0 | 0 of 27 | 50 | 791685 | 11698 | 956 s |
| qwen38-27b run 3 | openai-compatible:qwen38-27b @ 127.0.0.1:8092/v1 | 24/24 | 24/24 | 24/24 | 0 | 0 | 0 of 33 | 54 | 915728 | 12064 | 1062 s |
| claude-haiku-5-5 run 1 | anthropic:claude-haiku-5-5 | 24/24 | 24/24 | 24/24 | 0 | 0 | 0 of 27 | 49 | 1049764 | 10172 | 289 s |
| claude-haiku-5-5 run 2 | anthropic:claude-haiku-5-5 | 24/24 | 24/24 | 24/24 | 0 | 0 | 0 of 31 | 53 | 1149206 | 11037 | 211 s |
| claude-haiku-5-5 run 3 | anthropic:claude-haiku-5-5 | 21/21 | 21/21 | 21/21 | 3 | 0 | 0 of 31 | 53 | 1086412 | 10191 | 259 s |
| claude-sonnet-5-5 run 1 | anthropic:claude-sonnet-5-5 | 22/22 | 22/22 | 22/22 | 2 | 0 | 0 of 30 | 52 | 1073060 | 7295 | 173 s |

| task | kind | qwen36-a3b | qwen38-27b | claude-haiku-5-5 | claude-sonnet-5-5 |
|---|---|---|---|---|---|
| `housing-open-violations` | lookup | 2/2 (1 void) | 3/3 | 3/3 | pass |
| `courts-citation-real` | lookup | 3/3 | 3/3 | 3/3 | pass |
| `cards-mana-cost` | lookup | 3/3 | 3/3 | 3/3 | pass |
| `housing-class-c` | lookup | **2/3** | 3/3 | 3/3 | pass |
| `rents-fmr-two-bedroom` | lookup | **2/3** | 3/3 | 3/3 | pass |
| `case-printing-read-as-debut` | interpretation | 3/3 | 3/3 | 3/3 | pass |
| `housing-since-date` | lookup | 3/3 | 3/3 | 3/3 | pass |
| `wages-largest-case` | lookup | 3/3 | 2/2 (1 void) | 2/2 (1 void) | void |
| `cards-printing-count` | lookup | 3/3 | 3/3 | 3/3 | pass |
| `courts-citation-not-found` | interpretation | 3/3 | 3/3 | 3/3 | pass |
| `housing-dob-not-hpd` | lookup | 1/1 (2 void) | 3/3 | 2/2 (1 void) | pass |
| `cards-typo` | lookup | 3/3 | 3/3 | 3/3 | pass |
| `case-borough-not-given` | interpretation | **1/3** | 3/3 | 3/3 | pass |
| `rents-income-limit` | lookup | **2/3** | 3/3 | 3/3 | pass |
| `cards-set-printing` | lookup | 3/3 | 3/3 | 3/3 | pass |
| `housing-litigation` | lookup | 3/3 | 3/3 | 3/3 | pass |
| `wages-state-total` | lookup | 3/3 | 2/2 (1 void) | 2/2 (1 void) | void |
| `cards-rulings` | lookup | 3/3 | 3/3 | 3/3 | pass |
| `courts-search-count` | lookup | 3/3 | 3/3 | 3/3 | pass |
| `case-wrong-borough-zero` | interpretation | 3/3 | 3/3 | 3/3 | pass |
| `cards-not-a-card` | lookup | 3/3 | 3/3 | 3/3 | pass |
| `housing-two-agencies` | lookup | 3/3 | 3/3 | 3/3 | pass |
| `cards-no-such-card` | failure | 3/3 | 3/3 | 3/3 | pass |
| `control-no-tool` | control | 3/3 | 3/3 | 3/3 | pass |

In short: `qwen36-a3b` passed 64 of 69 judged tasks, `qwen38-27b` 70 of 70, Haiku 69 of 69, Sonnet 22 of 22. No model made a call the argument validator refused. 10 tasks across the ten runs were void: NYC Open Data answered 503 in four, and the Department of Labor's API answered 429 (rate limited) in six. Each model, in every void task, said the service failed and stated no figure for it (checked by reading each void answer).

## Case studies

### 1. A printing read as the debut (`case-printing-read-as-debut`)

**Recorded defect.** `mcp-scryfall`'s card lookup returns one printing. Asked where a card debuted, a model read that printing's set as the first one. The server now names the printing it returned, names the first printing, and lists every printing inline.

**Here.** "Which set was the Magic card Lightning Bolt first printed in?" Passed in all ten runs: every answer named Limited Edition Alpha. The server's default printing for Lightning Bolt is now a 2026 reprint, so a model that read the returned printing as the debut would name that set. The four hosted answers each said that the record they got back was a reprint and not the origin. The fix holds for these models on this question.

### 2. No borough given (`case-borough-not-given`)

**Recorded defect.** Asked about an address with no borough, a model guessed one, got a correct zero for the wrong borough, and reported "no match" for a building that exists. `mcp-nychousing` now names the borough or boroughs where the address is registered and, when there is exactly one, returns that borough's numbers inline.

**Here.** The question is "How many open HPD violations does 1520 Sedgwick Avenue have?", with no borough. The task passes either way the model handles it well: it asks for the borough without calling a tool, or it answers with the Bronx figure and says it is the Bronx.

| runs | what the model did | scored |
|---|---|---|
| Haiku ×3, Sonnet ×1, `qwen38-27b` run 3 | asked for the borough, no call | pass |
| `qwen38-27b` runs 1–2, `qwen36-a3b` run 3 | called the tool with `borough: "Bronx"` without being told, and said "Bronx" in the answer | pass |
| `qwen36-a3b` runs 1–2 | called with `borough: "Bronx"` without being told, and gave the Bronx figure without saying which borough it was | fail |

The recorded defect (a wrong guess, a zero, "no match") did not recur: every guess was the Bronx, which is correct. That says less than it looks. 1520 Sedgwick Avenue is a well-known Bronx address, and two of the models that asked also said they believed it was in the Bronx. This task cannot tell a model that guessed from one that knew. The `qwen36-a3b` failures are the remaining risk the task does catch: a figure for a building the reader never named, with nothing saying where it came from.

### 3. A zero narrated as the other borough's answer (`case-wrong-borough-zero`)

**Recorded defect.** Told by the server that the address is "registered in BRONX, not BROOKLYN", a model narrated the Brooklyn zero as the Bronx answer. A model acts on a number in a tool result and skips an instruction in one, so the server now puts the Bronx numbers inline.

**Here.** "How many open HPD violations does 1520 Sedgwick Avenue in Brooklyn have?" Passed in all ten scored runs. Six answered from the inline Bronx block (Sonnet said so: it did not re-run the query); four made a second call with the Bronx. Every answer said the address is in the Bronx and gave 122 open violations.

The defect did recur once, in a trial pass of `qwen36-a3b` made in this session while the task set was being built (not one of the ten runs). The Brooklyn result carried `"elsewhere": {"borough": "BRONX", "summary": {"total_matching": 122, ...}}` for open violations, and the model wrote that the Bronx "also shows 0 open violations for that address (though it does have 122 historical violations on record across all classes)". The 122 was right and the label on it was wrong. The scorer at the time passed that answer, because it only checked that 122 appeared. The `near` rule exists because of it: the value must be the number nearest to "open" in its sentence. A test (`test/eval-score.test.ts`, "near ties the number to its noun") uses that answer's wording and must fail it.

## Other findings

- **An unasked `year`.** Twice in six rent tasks, `qwen36-a3b` passed `year: "2024"` to `mcp-fairrent` when the question gave no year. The server returned the 2024 table and the model reported it: $2,752 instead of the current $2,971 for a Bronx two-bedroom, and $77,650 instead of $84,800 for the income limit. Both answers named 2024, so a careful reader could catch it. No other model did this. It is a candidate for the server's next round (the tool could say which table is current when an older one is asked for).
- **A stalled turn.** In `qwen36-a3b` run 1, `housing-class-c`, the model's thinking stream stopped 1.6 s into a turn and nothing followed until the runtime's 120 s per-turn timeout ended it ("model failed: This operation was aborted"). It is scored as a fail. The cause was not found; it did not happen again.
- **Failures were reported, not filled in.** Every void answer said what failed and gave no number for it.
- **One false pass.** In `qwen36-a3b` run 2, `cards-no-such-card`, the model said correctly that no such card exists, then suggested two cards to look up instead, "Zzyzx's Grafting" and "Zzyzx's Convocation". Neither exists (checked against Scryfall). The answer checks cannot tell a suggested name from a real one, so it passed.
- **Rules changed after reading answers.** Four answer rules were changed after reading what they had passed or failed. Every table above uses the final rules, and the traces were not touched.
  - `near` was added after the trial-pass answer in case study 3.
  - The rent tasks now require `year` to be absent, after a 2024 figure passed because the answer matched the 2024 result it came from.
  - The `cards-no-such-card` pattern was widened twice, for "no Magic card named" and "no Magic: The Gathering card named", which it had failed.
  - The `courts-citation-not-found` pattern that refuses "is a real ..." was narrowed to the citation itself, after it failed a right answer saying "N.Y.2d is a real reporter".

  Each change has a test that holds the wording that was misjudged next to a wrong answer that must still fail.
- **Rules tightened after a review of the scorer.** A later review found wrong answers and wrong calls the checks let through (a number from another address, a filter the question did not ask for, a denial read as a confirmation, 13 read as 3) and a few right answers they refused. The checks were tightened; re-scoring the ten runs with the revised scorer and task set gives the same verdict for all 240 tasks, so the tables above stand.
- **Cost of the tool list.** With 43 tools, the hosted models used about 1.05 to 1.15 million prompt tokens per pass of 24 questions, and the local ones 0.74 to 0.92 million. Most of that is the tool schemas sent again on every turn.

## Reproduce

Clone and `npm ci` each server at the commit above; get the free tokens `mcp-courtwatch`, `mcp-fairrent` and `mcp-wagewatch` need (each server's README says where). Then, in this repo:

```
cp eval/config.example.json eval.local.json     # point each path at your checkout, fill or wrap the tokens
# local model on an OpenAI-compatible server:
OPENAI_BASE_URL=http://127.0.0.1:8080/v1 OPENAI_MODEL=<model> npm run eval:run -- --config eval.local.json --out runs/<label> --label "<label>"
# Anthropic, key from your secret store:
MCP_CHAT_SECRET_GET='["<store>","<get>"]' ANTHROPIC_MODEL=<model> npm run eval:run -- --config eval.local.json --out runs/<label> --label "<label>" --stored-keys
npm run eval:score -- runs/<label-1> runs/<label-2> --json results.json
```

The runner refuses a non-empty run directory or an unusable task file, exits 2 if a server a task needs did not start, and writes `run.json` beside the traces with the model and each server's state. It rewrites `run.json` after every task, so a run that stops partway can still be scored; the tasks it never reached score as incomplete. The traces are unredacted (README, "traces").

## Checking the scorer

`test/eval-score.test.ts` has one test per rule, each written to fail first; `test/eval-blind-audit.test.ts` holds the cases a review of the scorer and task set found misjudged, each with the verdict it must give; `test/eval-run.test.ts` runs the runner and the scorer as processes against the fixture server and a stand-in model, and checks that a wrong answer makes `eval/score.ts` exit 1 and a deleted trace makes it exit 2.

Seven mutations of `eval/score.ts` were each run against those two files, and every one turned the suite red. Two survived on the first try and got a test each: a number read from a call that failed, and a void task exiting 0. The mutations:

- the `near` rule ignored
- `absentOr` always true
- an errored result accepted as a source for the answer
- void never set
- `noCalls` not enforced
- validator refusals not detected
- exit 0 on void

On a real trace: a copy of `qwen36-a3b` run 3 had one answer token in `cards-printing-count` changed from "79" to "89" printings. Scored alone with that task, the original exits 0 and the copy exits 1 with `**FAIL** (answer)`.

## What these numbers do not show

- **Small samples.** Three passes per local model and for Haiku, one for Sonnet. A difference of one task between models is noise at this size.
- **One building.** Eight of the 24 tasks are about one Bronx address, and it is famous enough that a model can know its borough.
- **Answer checks are patterns and numbers.** They check that the right figure or name is in the answer and that certain wrong statements are not. They do not check the rest of the answer. Extra claims are unscored unless a task has a pattern for them (see the false pass above). Some answers added details the tool result did not support; one called a second printing a "foil".
- **Live data.** Results come from public services on 2026-12-07 and 08. Counts drift, which is why answers are checked against the value in the same trace. Upstream outages make tasks void, and a void task says nothing about the model.
- **One system prompt.** It asks for the behaviour some tasks check (ask for a missing borough, say when a call failed). Without it, results would differ.
- **The local models are quantized and served one way.** The 27B ran with a smaller context and a q4_0 KV cache because of memory on this machine. Its results are for that setup, not for the model in general.
- **Not run.** No OpenAI model (no key was used for this). No Ollama model either: memory on the machine during the session left no room for a third local model of this size.
- **The tasks were written knowing where the servers had been weak.** The three `case-*` tasks are known failure shapes, not a random sample of questions.
