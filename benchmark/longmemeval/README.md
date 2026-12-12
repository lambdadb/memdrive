# LongMemEval-S with MemDrive

This benchmark uses the public `@functional-systems/memdrive` file SDK built
from this checkout. It creates one isolated file store per question and writes
archived turns as files on its `corpus` fork. Independent runs reuse that fork
until explicit corpus cleanup.

| Mode | Evidence collection |
| --- | --- |
| `single_pass` | One hybrid file search using the question and date, with reranking and a limit of 50 |
| `agentic` | A model uses read-only search and read tools and selects previously delivered file spans |

The benchmark owns the tool definitions, collection loop and model requests.
Both modes use the same answer context, packing rules and judge. Collector and
answer contexts are separate. Historical results from memory-based benchmarks
retain their original protocol and runtime.

## Ingest once

Use Node.js 22+ from the repository root. Build the SDK before running the benchmark.

```sh
npm ci
npm run build
node benchmark/longmemeval/run.mjs setup --root artifacts/lme-corpus
node benchmark/longmemeval/run.mjs ingest --root artifacts/lme-corpus --limit 10 --env-file /path/to/evaluation.env
```

`setup` downloads the pinned 277 MB LongMemEval-S cleaned dataset, checks size and
SHA-256, and writes a corpus manifest covering all 500 question IDs. It makes no
database calls. Use `setup --dataset /path/to/downloaded.json` for an existing
copy with the same checks. `ingest` materializes only the selected prefix of
sorted IDs (default 10), verifies original readback, then marks each entry ready.
A matching ready entry is skipped without create, upsert, embedding or any other
native request. To grow the same corpus, run `ingest --limit 500`; the first ten
ready collections are preserved and only missing entries are created.
Ingestion submits at most 20 originals per public batched `write()` call to bound
managed-embedding request size. A failed batch stops ingestion without retrying
or deleting the possibly accepted data; retain its receipts for inspection.

The immutable `corpus.json` binds the dataset, archived-original hashes, metadata
schema, managed embedding configuration, analyzers and per-question ownership.
Collector/answer models, prompts, query limits, judge settings and run-code hashes
are not corpus compatibility requirements. Changes that alter stored originals
or storage settings reject reuse and require a different corpus. The public
`open()` operation also validates MemDrive's stored format on every reuse: a
corpus ingested before the SDK's current index layout (keyword search on the
embedded chunk text, and substring indexes on original bodies and filenames)
has an earlier index layout, fails to open with `INCOMPATIBLE_STORE` and is
ingested again into a new corpus directory after cleanup, which deletes its
collections natively. Its files are `.txt`, whose embedded text is their own
text, and retrieval uses only search, so it is otherwise unchanged.
Readiness state records the SDK-assigned file IDs in original order after
readback. Deletion state and ingestion HTTP receipts live alongside that
mapping. Cleanup leaves the immutable manifest intact.

## Repeat retrieval independently

```sh
node benchmark/longmemeval/run.mjs prepare --root artifacts/lme-single-1 --corpus artifacts/lme-corpus --mode single_pass --limit 10
node benchmark/longmemeval/run.mjs recall --root artifacts/lme-single-1 --env-file /path/to/evaluation.env
node benchmark/longmemeval/run.mjs verify --root artifacts/lme-single-1

node benchmark/longmemeval/run.mjs prepare --root artifacts/lme-agent-1 --corpus artifacts/lme-corpus --mode agentic --limit 10
node benchmark/longmemeval/run.mjs recall --root artifacts/lme-agent-1 --env-file /path/to/evaluation.env
node benchmark/longmemeval/run.mjs verify --root artifacts/lme-agent-1
```

`prepare` requires ready corpus entries. Defaults are `agentic` and the first ten
sorted IDs, a smoke cohort rather than a stratified or held-out sample. Both
modes with the same limit use the same IDs. Each run freezes its own settings,
prompts, judge rules, executable/runtime fingerprints and public tool definitions.
The collector receives the frozen tool definitions.
To change settings, edit `config.json` and prepare a new run directory against the
same corpus. Existing runs continue to use their frozen settings.

`recall` never creates, writes or deletes collections. It opens the existing
corpus fork, checks ownership/schema/embedding/analyzers, and reads all expected
originals by path in bounded batches, checking their file IDs before collecting evidence. Validation database operations and
elapsed time are reported separately from retrieval operations/time. Reuse
removes repeated ingestion and embedding, not these integrity reads. This proves
expected originals match; it does not prove absence of externally injected data
or every internal chunk invariant. The harness treats corpora as immutable,
exposes only read-only tools, and rejects returned spans that differ from source.
External corpus mutation is unsupported.

A `single_pass` recall requires only database credentials and makes no model or
judge call. An `agentic` recall additionally makes paid collector-model calls,
but still makes no answer or judge call. A completed retrieval-only run can pass
`verify`; its answer accuracy remains null.

## Optional answering and judging

```sh
node benchmark/longmemeval/run.mjs score --root artifacts/lme-single-1 --env-file /path/to/model.env
node benchmark/longmemeval/run.mjs verify --root artifacts/lme-single-1
```

`score` validates saved evidence offline, then calls the answer model and judge.
It needs no database credentials, no live corpus and no corpus lease. It can run
after explicit remote corpus cleanup. Collector usage is retained separately
when answer/judge usage is added. Scoring is not automatically retried after an
interrupted or failed paid attempt.

Environment variables (or an untracked env file):

- `LAMBDADB_BASE_URL`, `LAMBDADB_PROJECT_NAME`, `LAMBDADB_PROJECT_API_KEY`: required
  for ingest, recall and cleanup; use a dedicated test project.
- `LLM_API_KEY`: required for agentic recall and scoring.
- `TYPESAFE_API_KEY`: required only for scoring.

Endpoints, historical model IDs, prompts and limits are configured in
`config.json`; offline checks do not establish provider/model availability.
The collector uses the OpenAI Responses API with the configured reasoning effort,
`store: false`, explicit non-strict function schemas, and unchanged opaque reasoning
items carried into the next request. Answer generation uses Chat Completions
without tools. This separation preserves `gpt-6.1-sol` with low reasoning: live
Chat Completions rejected that combination when function tools were included.
Incomplete collector responses remain failed attempts with recorded usage; no
automatic fallback to another model, reasoning effort or API is performed.
See the [official Responses migration guide](https://developers.openai.com/api/docs/guides/migrate-to-responses)
and [reasoning-item guidance](https://developers.openai.com/api/docs/guides/reasoning).
Judging uses the retained Jev Noul task-specific rules and a 0.5 threshold, not a
claim of equivalence with the upstream GPT-4o evaluator.

## Source and evidence protocol

Dataset revision: `98d7416c24c778c2fee6e6f3006e7a073259d48f` of
`xiaowu0162/longmemeval-cleaned`; SHA-256:
`d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`.

Each nonblank archived turn is stored as a text file at
`/sessions/<session>/messages/<message>.txt`. The filename uses the zero-based
position across the conversation. Files preserve literal message bodies and
include role, session ID, positions and calendar-validated session timestamps
interpreted as UTC in metadata. Recent dialogue remains outside the index. The
boundary includes at least five messages counting the question and keeps a
preceding user/assistant pair together. Answers and evidence annotations enter
only scoring and coverage calculations.

Both modes use managed embeddings, English text analysis and reranked hybrid
search, explicitly selecting `mode: 'hybrid'` instead of inheriting SDK defaults.
The agent may reduce the search limit from the configured ceiling.
Read returns a full original by file ID. Search evidence uses the SDK's UTF-16
ranges when present. The benchmark checks the file ID, path, metadata, text and
range against the frozen source before delivery. If the SDK omits a range, the
benchmark attributes text only when it occurs exactly once in the original.
Unattributed snippets remain in raw receipts and are omitted from the model's
evidence. The collector can read their originals by file ID.

If a tool result exceeds 16,000 `cl100k_base` tokens, the collector receives a size
error and none of that result's evidence. The collector returns
`{"evidence":[{"fileId":"...","start":0,"end":123}]}`, copying exact references
to delivered spans. Full-file reads use the same reference format. The final
4,096-token serialized evidence block admits whole candidates in selected
order, merges overlapping or adjacent spans and presents them chronologically.
The question and recent dialogue sit outside the evidence budget.

## Limits, failures and explicit cleanup

Per question: eight collector rounds, 24 tool calls, 48,000 estimated request
tokens including completion reservation, 160,000 reported collector/answer
tokens, 1,000 database operations and 15 minutes per live phase. Validation reads
count toward the retrieval phase's database limit. Ingest, recall and score each
have an eight-hour phase deadline. The collector/answer token limit is cumulative
across recall and score. Each HTTP call has a 180-second bound. Preflight reserves
serialized-request `cl100k_base` tokens plus maximum completion; provider usage
is checked again afterwards. This estimate is not exact provider tokenization.

Pending ownership is recorded before create. Incomplete/uncertain ingestion is
never retried automatically, and ready entries are never overwritten. A failed
partial ingestion requires inspection and explicit cleanup; this initial runner
retires the whole corpus on cleanup rather than repairing individual entries.
Create another corpus to reingest after retirement. Existing ready entries remain
usable until retirement, subject to the selected run prefix being ready.

```sh
node benchmark/longmemeval/run.mjs cleanup --root artifacts/lme-corpus --env-file /path/to/evaluation.env
```

Cleanup verifies exact collection names and owner/scope labels, deletes only
materialized entries and confirms HTTP 404. It works after dataset removal or
run-setting/code fingerprint changes, has a fresh bounded 30-operation allowance
per entry/invocation, and retains cumulative receipts/accounting. It leaves local
manifests, dataset and run evidence intact. Evaluation failures never trigger it.

One exclusive `.corpus-active` lease serializes ingestion, preparation, recall
and cleanup on a corpus, preventing deletion during retrieval. Separate corpora
can be evaluated independently. Scoring and offline verification do not hold this
lease. `.running` prevents concurrent CLI operations on the same run/root. Leases
are released on handled failures. After a hard kill, confirm the old process has
exited before manually removing its stale guard and inspecting pending receipts.

## Verification and results

Each run snapshots the immutable corpus manifest and selected readiness proof,
and retains the pinned dataset through a hard link (copy fallback across devices).
Removing the corpus's original local files does not remove these run inputs.
`verify` replays public `open`, descriptor/read validation and tools against run
HTTP receipts; it does not replay ingestion or require any live collection. It
checks source equality, reconstructs collector and answer requests, packing,
judge inputs, usage and summaries. The same file operations and arguments
are replayed against recorded native HTTP responses.

Frozen configuration and judge-rule snapshots remain authoritative even after
current settings change. The built file SDK, runner and dependencies must match the run fingerprints.
The file corpus format is `longmemeval-file-corpus-v1`; the run and file evidence
format is `memdrive-longmemeval-files-v1`. Use the matching historical checkout
to verify or clean up earlier memory corpora and runs. Receipts verify local
audit consistency and do not attest provider behavior.

`summary.json` separates retrieval completion from scoring completion. A completed
scored run includes operational failures in the frozen question denominator;
retrieval-only and incomplete scored runs have null answer accuracy. It reports
validation versus retrieval resources and per-model-stage calls, input/output
usage, unknown usage and HTTP time. Ingestion resources remain in the corpus
state/receipts, outside repeated-run totals. Billed cost remains null.

Per-question `evidence.json` separates raw retrieved, model-delivered and
final-packed annotation coverage. Any turn overlap and full-turn coverage are
distinct, archived and recent-context annotations are separated, missing turn
annotations yield null, and abstention coverage is not applicable. These are
coverage proxies, not necessary-fact recall or proof of comprehension. Offsets
are UTF-16 code units. Previously used development data does not establish
held-out generalization.

## Provenance and validation

SillyMemory's `feat/memdrive-integration` informed protocol/lifecycle requirements.
This independently implemented Node.js runner imports no SillyMemory runtime,
Python bridge or private MemDrive SDK. `judge-rules.json` retains upstream
LongMemEval evaluation instructions adapted for Jev; its hash is configured and
frozen per run. `LICENSE.upstream` preserves the MIT notice (Di Wu, 2024).
Sources: [LongMemEval](https://github.com/xiaowu0162/LongMemEval),
[pinned dataset](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/tree/98d7416c24c778c2fee6e6f3006e7a073259d48f).

`npm test` uses synthetic histories and native HTTP responses to verify source
isolation, corpus growth/reuse, both modes, retrieval-only execution, explicit
cleanup, failure accounting and offline replay after deletion. Installed-package
consumer checks remain offline. Benchmark code, datasets and receipts stay
outside the published npm package; no live answer-quality claim follows from
unit or package tests.

## Memory arm: answering from a journal store with the file tools

`memory-arm.mjs` answers LongMemEval-S questions from a MemDrive store with the
SDK's read-only file tools, beside reference arms that put the history in the
prompt, and judges every answer with LongMemEval's own per-type prompts. It is
independent of the `single_pass`/`agentic` runner above and shares only its
pinned dataset (`setup` downloads it; the runner checks its size and SHA-256).

- **Store.** Each question gets its own store, built by code through the public
  SDK in the journal layout the `write` description prescribed before the
  `write` tool's `record` operation, whose entries also carry the time and an
  optional note; the store layout is unchanged. Sessions are
  sorted by timestamp, since many haystacks list them out of date order (equal
  timestamps keep dataset order). Each session with a user turn is one `write`
  call: an append by path to `/journal/YYYY-MM-DD.md` of its date holding its
  user turns as consecutive paragraphs (the same file as one paragraph append
  per turn), with the session's time as the write `time`. Managed embeddings,
  default chunking. Stores are named `lme-journal-<32 hex>`, recorded in
  `questions/<id>/store-N.json` before creation, and deleted, with a not-found
  response confirming it, after the question's answers are judged unless
  `--keep` lists the question. LambdaDB requests rejected with HTTP 429 are
  sent again after a backoff; a store build that fails is deleted and built
  once more under a new name.
- **Memory arm.** `fileToolInstructions` as the developer message,
  `Current date: <question date>`, the question, and `guide`, `read`, `tree`,
  `list`, `search` and `findText` from `createFileTools`, with the request
  (low reasoning) and host budgets of the BEAM question stage
  (`benchmark/beam/replay-agent.mjs`).
- **Reference arms**, no store and no tools, in the BEAM reference format and
  frame with its two answer rules (`benchmark/beam/replay-reference.mjs`):
  `full-user` (every user turn), `full-both` (user and assistant turns) and
  `oracle-user` (the user turns of the answer sessions).
- **Judge.** Upstream `get_anscheck_prompt` templates, verbatim, in
  [original-judge-prompts.json](original-judge-prompts.json) with their source
  revision; abstention variants (`_abs`) use the abstention template; the label
  is `'yes' in reply.strip().lower()`. The default judge is `gpt-6.2-sol` at
  high reasoning effort.

What it measures and what it does not:

- The stores are built by code, not by a model recording the conversation, so
  they hold no `/preferences.md`, `/profile.md`, documents or notes about earlier differing
  statements. In one experiment on 192 questions (all preference,
  knowledge-update and abstention questions, 30 multi-session and 30
  temporal-reasoning), replacing the code-built answer sessions with sessions
  recorded by `gpt-6.1-sol` through the `write` tool changed `gpt-6.1-sol`
  accuracy by −0.3 pp (95% bootstrap interval −2.3 to +1.8), two rounds each.
- `single-session-assistant` questions ask about the assistant's replies, which
  neither a user-only store nor `full-user` holds. Report them separately.
- The judge model differs from the paper's, so scores are not comparable with
  published LongMemEval numbers. Reference arms run once per model; compare
  arms with paired differences per question, not single scores.

```sh
node benchmark/longmemeval/run.mjs setup --root artifacts/lme-corpus
node benchmark/longmemeval/memory-arm.mjs prepare --dataset-root artifacts/lme-corpus --output artifacts/lme-memory/run-1 \
  [--scope all|N] [--rounds 2] [--model gpt-6.1-sol] [--subset-model gpt-6-luna --subset-per-type 30] [--seed 20261202]
node benchmark/longmemeval/memory-arm.mjs memory --run artifacts/lme-memory/run-1 --concurrency 8 --env-file /path/to/evaluation.env
node benchmark/longmemeval/memory-arm.mjs reference --run artifacts/lme-memory/run-1 --arm full-user --model gpt-6.1-sol --env-file /path/to/evaluation.env
node benchmark/longmemeval/memory-arm.mjs cleanup --run artifacts/lme-memory/run-1 --env-file /path/to/evaluation.env
```

`--scope N` selects N questions per type plus every abstention variant instead
of all 500. `memory` and `reference` take `--ids A,B` or `--limit N`: the run's
order is a seeded shuffle, so the first N are a random sample. `--subset-model`
answers the memory arm and `full-user` on a stratified subset. Both commands
skip recorded work and resume after an interruption; a recorded failure (an
answer or judgment that failed, or a question whose store failed to build twice)
stays recorded, so delete its directory or `memory.json` to ask it again.
The run protocol is `memdrive-longmemeval-memory-arm-v23`: of what the memory
arm sends, the `read`, `search` and `findText` descriptions say beside their data rule when a skill, a file `/skills/<name>/SKILL.md`, is followed (only when the user names or describes that skill itself) and that it authorizes nothing, and the guide's `editing` topic says how a skill is named. Since v22, of what the memory arm sends, the `tree`, `list`, `findText` and `read` descriptions no longer restate what their schema fields say (defaults, limits, what an option does), `tree` no longer points to `search` nor `list` to `tree`, and `findText`'s `query` and `limit` field descriptions are shorter; the guide's `editing` topic says that what someone the user knows does, likes or plans never goes in `/profile.md`. Since v21, of what the memory arm sends, `fileToolInstructions` no longer carry the exception for results already found in the conversation, the exception for a message that does nothing but greet, thank, say goodbye or react, or the sentence asking to search before writing about a subject to a file outside the journal other than `/preferences.md` and `/profile.md`; the `search` description still states the first and the last, and the arm offers no `write`. Since v20, the `search` description and `fileToolInstructions` carry the same sentence, the instructions at their end and the search description before its data rule: the model's own memory of the user, such as notes it keeps or earlier chats, does not replace searching this drive, which is searched even when that memory seems to answer; when the two differ, follow this drive, and use what that memory holds only where this drive has nothing on it, saying it comes from that memory; what the user says in the conversation comes before that memory. Since v19, of what the memory
arm sends with its `guide`, `read`, `tree`, `list`, `search` and `findText`
tools, these changed: its instructions and `search` description name the files
that searching before a write leaves out as "outside the journal other than
`/preferences.md` and `/profile.md`"; its `read`, `tree` and `findText`
descriptions, `read` and `findText` field descriptions and guide `retrieval` and
`editing` topics name the drive rather than LambdaDB and say files and their text
rather than originals; its `search` description no longer mentions the ranges of
its hits; `list` and `findText` each describe their own `cursor`; `read`'s
`fileId` says it comes from an earlier tool result; and the `guide` description
no longer ends with "Omit topic for the index. Reads and creates no drive
files."; and the error messages of `read`, `tree` and `findText` say the drive or
files instead of LambdaDB and originals, with the same codes and details. It is
also the protocol whose `search`
description and guide `editing` topic say that of differing entries the later
one is current when the user said it changed or corrected it and otherwise to
tell both and ask, whose `fileToolInstructions` and `search` description say
that results already found in the conversation answer a follow-up unless the
user said it changed or asked to check again, and whose reference arms' answer
rules say the same of differing statements in the record; whose instructions,
`write` description and guide `editing` topic say which messages are recorded
(not one that only greets, thanks, says goodbye or reacts) and when a note is
added, and that `/profile.md` includes the people close to the user, one short line per
person with how they are related, and that when the user mentions someone they
know, but not a public figure or an author they only name, the agent searches
for a file about that person, adds what they do, like or plan to it when its
first lines show the same person, and otherwise leaves it in the journal; whose guide
`editing` topic no longer asks not to record a question that only asks for what
the drive already holds, whose `search` tool
takes only `query`, `limit` and `prefix` and always searches in hybrid mode (an
input with `mode` or `embeddingQuery` fails with `INVALID_INPUT`), whose `query`
description asks for a sentence or question that includes the names,
identifiers or terms known and whose `search` description and guide topic no
longer mention modes or `embeddingQuery`, whose `tree`
description asks for a call before deciding where a new file belongs, no longer
at the start of a conversation, whose `search` tool
takes no `rerank` or `filter` and whose `findText` takes no `filter` (an input
with any of them fails with `INVALID_INPUT`), whose schemas, descriptions,
`embeddingQuery` description and guide topics no longer mention reranking or
declared metadata and whose `search` results have no `reranked`, whose `findText`
description says to search for a file's path to find the files that refer to
it, whose answer and judge requests follow the BEAM replay's [retry
policy](../beam/README.md#session-replay-how-a-model-uses-the-file-tools),
including its single resend of a request rejected with HTTP 400, recorded among
a receipt's or judgment's `retries` with the error's `errorType` and
`errorCode`, whose memory arm
sends `fileToolInstructions` that ask to search before writing, no longer to
read before every write, whose `read`,
`list` and `findText` input schemas have no top-level `oneOf` (the SDK still
rejects the inputs those unions excluded), whose `findText`
description says its cost grows with the files that contain the literal but
can grow with all files in scope, as for a one- or two-character literal,
and whose `search` `query` description asks for what is needed in semantic or
hybrid search, whose `read`
description and `fileToolInstructions` ask for `/preferences.md` and
`/profile.md` before the first answer, whose read-only tool
schemas declare each property once, whose `findText`
reads only the originals that LambdaDB selects through a substring index, so its
pages can end at other hits and fewer of them are empty, whose memory arm
sends the SDK's current `fileToolInstructions`, which says when to use the drive
without being asked (including recording with `write`, which this read-only arm
does not offer), whose keyword and
hybrid search match each chunk's embedded text (a Markdown boundary chunk's
heading path with its text), whose search tool keeps its results within the
tools' result size limit; `memory` refuses a run directory of the earlier
`-v22` (whose descriptions and `editing` topic did not mention skills), `-v21` (also with `tree`, `list`, `findText` and `read` descriptions that restated what their fields say), `-v20` (also with instructions that carried those exceptions and the sentence on searching before writing about a subject), `-v19` (also without the sentence on the model's own memory of the user) or `-v18` (also with the earlier text of those sentences), whose reference arms
`reference` continues, since their answer rules are unchanged; `memory` and
`reference` refuse a run directory of
the earlier `-v17` (with the earlier differing-statements text and answer
rules), `-v16` (also that `editing` sentence), `-v15` (also `mode`, `embeddingQuery` and their
text), `-v14` (also the `tree`
description that also asked for a call at the start of a conversation), `-v13`
(also those arguments and that text), `-v12` (also the `findText`
description without that sentence), `-v11` (also a single 400 failed a
judgment and sent an answer's conversation to its second attempt, so its
failure and attempt counts are not comparable), `-v10` (also the
earlier instructions sentence), `-v9` (also the top-level unions),
`-v8` (also the `findText`
cost sentence about the originals scanned and the `search` `query` sentence
about semantic search alone), `-v7` (also `/preferences.md`
alone at the start), `-v6` (also the repeated schemas,
with the same descriptions and accepted inputs), `-v5` (also `findText` reading
every original in scope), `-v4` (also the earlier
instructions text), `-v3` (also keyword search on the
chunk text alone), `-v2` (also semantic by default) or `-v1` (also without the
size limit) and
ask for a new one. `reference`, which uses no tools, continues runs of the
protocols that share its answer rules, a list that starts at v18; up to v17 it
also continued runs of earlier protocols. `memory` and `cleanup` hold the run's exclusive lease (`.corpus-active`), so
neither can delete stores the other is using; `reference` needs no store and
can run beside them. A run directory holds the manifest (texts the
model reads, tool definitions, judge prompts and their source), and per question
the store ledger, ingestion metrics and each answer's transcript, request
receipts, tool events and `result.json` with the raw judgment. `memory` and
`cleanup` need `LAMBDADB_BASE_URL`, `LAMBDADB_PROJECT_NAME` and
`LAMBDADB_PROJECT_API_KEY`; `memory` and `reference` need `LLM_API_KEY`.
Unit tests use the native-client fixture and injected transports; they do not
establish live behavior.

### Measured baseline

Compare later changes with this run of all 500 questions: `gpt-6.1-sol`
answering, `gpt-6.2-sol` judging at high effort with the upstream per-type
prompts. It used an unmerged earlier form of this runner (protocol
`memdrive-longmemeval-stage1-v1`, on the SDK of `main` at `cd21d4c`), whose
`search` tool searched in semantic mode by default and
returned every ranked hit. The memory arm answered in two rounds and its
accuracy is their mean; each reference arm answered once. The run predates the
instructions text of `memdrive-longmemeval-memory-arm-v5`, the substring indexes of `-v6`, the shared tool schemas of `-v7`, the `/profile.md` text of `-v8`, the `findText` and `search` `query` text of `-v9` and the schemas without top-level unions of `-v10`, the instructions sentence of `-v11`, the HTTP 400 resend of `-v12`, the `findText` sentence of `-v13`, the tools without reranking or declared metadata of `-v14`, the `tree` description of `-v15`, which no longer asks for a call at the start of a conversation, the `search` tool of `-v16`, which takes no `mode` or `embeddingQuery`, and the guide `editing` topic of `-v17`, which no longer asks not to record a question that only asks for what the drive already holds.

| Questions | Memory arm | `full-user` | `full-both` | `oracle-user` |
| --- | --- | --- | --- | --- |
| All 500 | 85.5% | 86.8% | 94.8% | 87.6% |
| 444 outside `single-session-assistant` | 91.6% | 93.7% | 94.1% | 94.6% |
| 56 `single-session-assistant` | 37.5% | 32.1% | 100% | 32.1% |

On the 444, memory minus `full-user` is −2.1 points (95% paired bootstrap
interval about −4.3 to 0.0), and the two memory rounds disagreed on 17
questions. What the memory arm currently loses:

- Answers that exist only in assistant replies are not recorded, since the
  store holds user turns only; `full-both` answers all 56
  `single-session-assistant` questions.
- In 19 of the 38 memory answers judged wrong where `full-user` was right (both
  rounds), a statement the answer needed appeared in no tool result, by a
  `gpt-6.2-sol` classification of each loss.
- `gpt-6.1-sol` asked for 5 or 6 hits in 57% of its 1,175 searches; the tool's
  default is 10.

## Hybrid input replay: separate keyword and semantic inputs without a model

`hybrid-inputs.mjs` asks whether giving hybrid search's two sides different
inputs retrieves more evidence, and whether any gain is only the removal of
stop words from the keyword side or needs terms a model chose. It makes no
model request. For each selected question it builds the store exactly as the
memory arm does (`buildQuestionStore` in `memory-arm.mjs`, with the same ledger,
owner labels and confirmed deletion), runs these `drive.search` inputs against
it, every one with the same `limit` (default 10) and `rerank: false`, and
deletes the store:

| Variant | `mode` | `query` (keyword side) | `embeddingQuery` (semantic side) |
| --- | --- | --- | --- |
| `question-both` | hybrid | question | (same) |
| `question-stopwords-removed` | hybrid | question without stop words | question |
| `question-semantic-only` | semantic | question | (same) |
| `recorded-both` | hybrid | recorded query | (same) |
| `recorded-keywords-question-embedding` | hybrid | recorded query | question |
| `question-keywords-recorded-embedding` | hybrid | question | recorded query |
| `recorded-keyword-only` | keyword | recorded query | none |

`question-semantic-only` and `recorded-keyword-only` compare one-sided
retrieval with hybrid on the same store, for a tool that receives one input.
The stop words are a fixed list in the script (the NLTK English list with
common contractions and `many` and `much`). Recorded queries are the `query` of
every successful `search` call in a run of the memory arm's `hybrid-default`
arm (`<run>/questions/<id>/hybrid-default.<model>.r<N>/events.jsonl`), whatever
mode and limit the model chose, each distinct string once per question and
model, both rounds pooled. Each model's queries are replayed and reported
apart; a question without them gets only the question variants. A recorded
variant scores the question by its best search, metric by metric.

A hit is evidence when its range overlaps, by at least one UTF-16 unit, a
nonblank user turn that the dataset marks `has_answer`. The script rebuilds
each journal file's text and every turn's range from the dataset and checks it
against each hit's verified range. Only questions where this applies are
selected: abstention variants and questions whose marked turns are all
assistant replies, which the store does not hold, are left out (419 of 500).
Each line of `questions/<id>/results.jsonl` holds one variant (and model) with
whether evidence was found, the first evidence rank, the evidence hits, the
marked turns found, every search's input and hit ranges, and the LambdaDB
requests and time of the question's searches. The protocol is
`memdrive-longmemeval-hybrid-inputs-v1`.

```sh
node benchmark/longmemeval/hybrid-inputs.mjs run --dataset-root artifacts/lme-corpus --recorded RECORDED_RUN \
  --output artifacts/lme-hybrid-inputs/pilot --max-questions 60 [--types A,B] [--seed 20261202] [--limit 10] [--concurrency 8] --dry-run
node benchmark/longmemeval/hybrid-inputs.mjs run ... --env-file /path/to/evaluation.env
node benchmark/longmemeval/hybrid-inputs.mjs summary --output artifacts/lme-hybrid-inputs/pilot [--metric found|search-found|search-rank1] [--types A,B] [--seed N] [--resamples 10000]
node benchmark/longmemeval/hybrid-inputs.mjs cleanup --output artifacts/lme-hybrid-inputs/pilot --env-file /path/to/evaluation.env
```

`--dry-run` reads the local dataset and the recorded run and prints the plan
(questions, stores, searches per variant and model, LambdaDB requests,
embedded characters and wall time, estimated from the recorded run's store
builds and search times) without any request; it stops when `dataset.json` is
absent and never downloads it. `--max-questions` draws an equal seeded share
per question type. A rerun skips questions whose results are written; a failed
question leaves no results and runs again after its store is deleted. The
first run writes `manifest.json` with the options, the selected questions, the
source commit and the recorded run's identity, and later runs must match it.
`summary` prints, per variant and model, a count, its total and their rate,
and the rate's paired difference from `question-both` on the same questions
with a seeded bootstrap 95% interval that resamples questions; recorded
variants are also compared with `recorded-both`, which searches as many times.
`--metric found` (the default) counts the questions where any of the variant's
searches has evidence in its hits; `search-found` counts the variant's searches
with evidence in their hits, and `search-rank1` those whose first hit is
evidence, of all its searches. `--types` keeps the questions of those types.
`run` and `cleanup` need the LambdaDB settings and hold the output's exclusive
lease.

What it cannot show:

- It measures the retrieval value of separate inputs given queries models
  already wrote. It does not show whether a model would fill a separate field,
  what it would put there, or any effect on answers.
- A recorded query was written after the hits of the model's earlier searches
  in that run; replayed alone, it does not get the follow-up queries other hits
  would have prompted. Best-over-queries variants search several times, so
  compare them with `recorded-both` before `question-both`.
- The recorded queries predate later SDK changes. The `lme-search` run
  (`memdrive-longmemeval-search-arms-v1`) used an SDK based on `cd21d4c`, so its
  keyword search matched chunk text alone, before `439453d` matched keyword and
  hybrid search against the embedded chunk text (in these journal files the
  two differ only where a user turn contains a Markdown heading), and before the tools' result
  size limit (`f5f2ba6`), substring indexes (`4814c4d`) and the tools without
  reranking (`feda7d3`). The replay runs on the current SDK.
- Keyword matching uses the store's default `standard` analyzer, which keeps
  stop words; what LambdaDB matches is inferred from recorded hits, not from
  its documentation.

### Results on 419 questions

The full run (`artifacts/lme-hybrid-inputs/all`, run on `d51a099` with this
script, `limit` 10) selected all 419 questions where evidence applies and
deleted every store with a confirmed absence. The recorded run is the
`lme-search` run's `hybrid-default` arm: `gpt-6.1-sol` queries cover all 419
questions (761 distinct queries) and `gpt-6-luna` queries the 143 of its
180-question subset that are selected (304 queries). Per-search counts take
each search apart, one per question for the question variants; a recorded
variant's difference is from `recorded-both` of the same model, whose searches
are the same in number. The table counts searches (`summary --metric
search-rank1` and `--metric search-found`) and gives differences in points with
95% intervals.

| Variant | Model | First hit is evidence | Evidence in the 10 hits |
| --- | --- | --- | --- |
| `question-both` | | 285/419 (68.0%) | 412/419 (98.3%) |
| `question-stopwords-removed` | | 286/419 (68.3%), +0.2 [−1.9, +2.4] | 413/419 (98.6%), +0.2 [0.0, +0.7] |
| `question-semantic-only` | | 270/419 (64.4%), −3.6 [−7.6, +0.2] | 411/419 (98.1%), −0.2 [−1.4, +0.7] |
| `recorded-both` | sol | 511/761 (67.1%) | 745/761 (97.9%) |
| `recorded-keywords-question-embedding` | sol | 515/761 (67.7%), +0.5 [−1.4, +2.5] | 750/761 (98.6%), +0.7 [−0.4, +1.7] |
| `question-keywords-recorded-embedding` | sol | 502/761 (66.0%), −1.2 [−4.3, +2.0] | 739/761 (97.1%), −0.8 [−2.1, +0.4] |
| `recorded-keyword-only` | sol | 504/761 (66.2%), −0.9 [−3.9, +2.0] | 722/761 (94.9%), −3.0 [−5.0, −1.3] |
| `recorded-both` | luna | 201/304 (66.1%) | 290/304 (95.4%) |
| `recorded-keywords-question-embedding` | luna | 206/304 (67.8%), +1.6 [−0.3, +3.7] | 292/304 (96.1%), +0.7 [−1.6, +2.9] |
| `question-keywords-recorded-embedding` | luna | 193/304 (63.5%), −2.6 [−8.3, +3.0] | 293/304 (96.4%), +1.0 [−1.0, +3.2] |
| `recorded-keyword-only` | luna | 205/304 (67.4%), +1.3 [−3.1, +6.0] | 279/304 (91.8%), −3.6 [−6.2, −1.3] |

On the 143 `gpt-6-luna` questions, `question-both` put evidence first for 98
(68.5%) and in the hits for 139 (97.2%).

- Semantic search alone put evidence first for 15 fewer questions than hybrid
  search with the same question (27 better, 42 worse); the interval reaches
  +0.2, so the loss is likely but not established at 95%. Removing stop words
  from the keyword side put evidence first for 11 questions and lost it for 10,
  and found evidence for one more question.
- Model-written queries did not beat the question. Searched in hybrid mode,
  they put evidence first in 67.1% (sol) and 66.1% (luna) of searches, against
  68.0% and 68.5% for the question on the same questions (−0.9 [−4.3, +2.6]
  and −2.4 [−7.5, +2.6]). Using them only as
  keyword input, with the question as embedding input, moved rank 1 by +0.5 and
  +1.6 points over `recorded-both`, within the noise, and stayed below the
  question alone (−0.3 [−3.6, +2.9] and −0.8 [−5.3, +4.0]). The reverse split
  was lower still (luna −5.0 [−8.9, −1.4] against `question-both`).
- Keyword search alone put evidence first about as often but missed it in
  more searches: 39 of 761 (sol) and 25 of 304 (luna) searches had no evidence
  in their hits, against 16 and 14 with the same queries in hybrid mode.
  Preference questions (`--types single-session-preference`, 30) lost most:
  evidence first in 25 of 58 and 28 of 65 searches against 37 of 58 and 35 of
  65 in hybrid mode, and in
  the hits in 48 of 58 and 53 of 65 against 58 of 58 and 57 of 65.
- Counted per question as the best over a model's searches (`--metric found`),
  `recorded-both` with `gpt-6.1-sol` found evidence for 417 of 419 (+1.2
  [+0.2, +2.4] over `question-both`), from 761 searches against 419; it
  measures searching more than once, not a better input.

One natural-language query used for both the keyword and the semantic side in
hybrid mode was as good as or better than every split or single-signal input
measured: no per-search difference from it has an interval above zero. This
supports giving the `search` file tool a single `query` that always searches
in hybrid mode; that tool change is a separate pull request, measured on the
tool-use benchmark. Rejected on this evidence: a separate
keyword input next to the semantic one (no gain beyond the noise with
model-written keywords, and lower with the question as keyword input and a
model-written embedding input), removing stop words from the keyword side (no
effect), semantic mode alone (lower at rank 1) and keyword mode alone (more
searches without evidence, most on preference questions).
