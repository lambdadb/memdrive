# Original BEAM with MemDrive

This benchmark uses the public MemDrive file SDK for single-pass retrieval.
Each question follows its complete original conversation, including questions
about an earlier event or a knowledge update. One collection and one working
fork hold the same archive for every question in a conversation. The last four
messages stay in recent dialogue, with the preceding user input included if the
boundary lands on its first reply. The probing question is the fifth recent
item. Earlier messages are UTF-8 text files and the supplied user profile is a
JSON file. Evaluation annotations are prepared separately and are never read by
the runner.

## Prepare pinned source data

Install Node.js 22 or later and Python 3.11 or later with `pyarrow`. From the
repository root:

```sh
npm ci
npm run build
python3 -m venv artifacts/beam-venv
artifacts/beam-venv/bin/python -m pip install pyarrow==26.0.0
```

Download the shards listed in [original-config.json](original-config.json) for
your split and save them with the specified filenames. For example, download
the pinned [500K shard](https://huggingface.co/datasets/Mohammadta/BEAM/resolve/3205395e897e7318c7b094ef4e6047b9b82dbb03/data/500K-00000-of-00001.parquet)
as `500k.parquet` in `artifacts/beam-parquet`. Preparation verifies the exact byte
count and SHA-256 of each shard before reading any rows.

```sh
artifacts/beam-venv/bin/python benchmark/beam/original.py \
  --split 500k --data-dir artifacts/beam-parquet --output artifacts/beam-original-500k
```

The 500K split contains 35 conversations and 700 questions. The script also
accepts `100k`, `1m` and `10m`. Its manifest binds the prepared conversation
files, isolated evaluation files and upstream revision. Original message
order, content, source IDs and turn IDs are preserved. A batch date becomes
noon UTC and is stored as conversation metadata. It does not establish the
time of a specific event or impose a time cutoff on retrieval.

## Ingest, retrieve and clean up

Use a dedicated LambdaDB test project. The commands below make database
requests and can incur managed embedding and reranking charges. The environment
or an untracked `--env-file` must supply `LAMBDADB_BASE_URL`,
`LAMBDADB_PROJECT_NAME` and `LAMBDADB_PROJECT_API_KEY`. Select one numeric
conversation ID from the manifest and use question IDs from its runtime file.

```sh
node benchmark/beam/run.mjs ingest \
  --manifest artifacts/beam-original-500k/manifest.json --conversation 1 \
  --name beam_file_trial --ledger artifacts/beam-file-ledger.json \
  --env-file /path/to/evaluation.env

node benchmark/beam/run.mjs recall \
  --ledger artifacts/beam-file-ledger.json --questions 1_multi_session_reasoning_0 \
  --output artifacts/beam-file-question --env-file /path/to/evaluation.env

node benchmark/beam/run.mjs cleanup \
  --ledger artifacts/beam-file-ledger.json --env-file /path/to/evaluation.env
```

Ingestion writes an ownership ledger before creating the store. It batches
file creates and verifies path, file ID, original content and metadata before
marking the ledger ready. An interrupted or uncertain create keeps the ledger
pending. Retain it for explicit cleanup. Recall reuses the same fork, checks
its settings and verifies the archived originals before search. It makes no
writes to LambdaDB. Use a new output directory per run. Cleanup requires the
same endpoint and project, matches the collection name and ownership labels,
and confirms absence before marking the ledger cleaned. It can run after
local source files are removed. A corpus ingested before the SDK's current
index layout (keyword search on the embedded chunk text, and substring indexes
on original bodies and filenames) has an earlier index layout and fails to
open with `INCOMPATIBLE_STORE`; clean it up, which deletes it natively, and
ingest it again. Its files are `.txt` and `.json`, whose embedded text is their
own text, and recall uses only search, so its retrieval is otherwise unchanged. Commands sharing a ledger are serialized by
an exclusive `.active` directory. After a hard kill, confirm the process has
exited before removing a stale guard.

## Retrieval and answer input

- Question-only search is the default. Requests explicitly select `mode: 'hybrid'`
  to preserve this benchmark profile independently of SDK defaults. It uses the literal question for
  lexical, semantic and reranking queries. Managed embeddings are
  `text-embedding-3-small` with English lexical analysis. The default is
  `--limit 100` with native Jev reranking. Use `--rerank false` to opt out.
- `--retrieval-input contextual` keeps the lexical query literal and adds
  recent dialogue and the serialized profile to the semantic and reranking
  query. Input exceeding the SDK's 8,192-byte query bound fails before any
  database request. In offline preparation of the pinned 500K split, the
  complete contextual input exceeded the bound for 600 of 700 questions.
  Use question-only search for those questions. Both modes retain the full
  recent dialogue and profile in the answer input.
- Evidence must match a frozen file ID, path and metadata. Ranged hits must
  match the exact original UTF-16 span. When a hit omits its range, its text
  must occur exactly once in the original to qualify. Packing retains
  complete passages in search order within the default `--evidence-budget
  8000` source-only units, estimated as `ceil(codepoints / 4)` per passage.
  The run records attribution, duplicate and budget omissions. Serialized
  context size is an estimate and excludes the answer template.
- The runner saves the fully substituted original RAG answer request locally.
  The CLI sends no answer or judge requests. Evidence includes original
  source IDs, turn IDs, roles and ranges. Quoted source text containing
  placeholder markers remains literal.

`run.json` freezes the source fingerprints, chosen questions, retrieval
settings and validation time. `results.jsonl` records each search request,
returned hits, retrieval time, delivered and omitted evidence, and answer
request. `summary.json` indicates that all selected questions completed.
This file benchmark uses protocol `beam-original-file-sdk-v1`. Historical
Past results and answer quality require their own evaluation protocol. These
steps do not reproduce the BEAM paper's scores.

Each database HTTP request has a 30-second deadline and transport-level
retries are disabled. The runner accepts inline responses only. Large native
responses can fail if LambdaDB requires a separate download. Offline checks
cover the pinned 500K transformation and synthetic public SDK round trips
through recorded-shape responses. Live retrieval, ranking quality, latency
and cost require measurement on a test project.

The original RAG prompt comes from BEAM revision
`b2da22eac88bb0874c64665f13457eb99835774a`. The upstream file hashes are pinned in
[original-config.json](original-config.json), and [original-LICENSE](original-LICENSE)
preserves the upstream notice.

## Session replay: how a model uses the file tools

`replay.mjs` is a separate runner. It replays one prepared conversation session
by session and reports how a model used the MemDrive file tools while it
talked to the user. The replay makes no retrieval, answer or judge request,
and it never reads the evaluation annotations. The separate
[question stage](#questions-is-what-was-saved-enough-to-answer) asks and judges
BEAM's probing questions afterwards; it is the only part of the session replay
that reads them.

A session is one original BEAM batch: the messages that share a batch in the
source, identified by the `s###` part of each prepared source ID. Only the
list layout carries that batch; other layouts are rejected. The pinned 100K
split has 20 conversations, 90 sessions and 2,866 user utterances.

Each session is a fresh model conversation. The runner sends the user
utterances in their original order, one at a time, and lets the model reply
and call tools until it returns a final message. The model answers every
utterance itself; the dataset's assistant messages are not replayed, so a
later utterance can refer to a reply the model never gave. All user utterances
are replayed, without the last-four-message hold-out of the retrieval runner.
One conversation uses one new store, and the drive is the only state carried
from one session to the next.

The model receives only what an MCP deployment and an agent application
could deliver:

- the user utterances with nothing appended. They are verbatim except for the
  dataset's trailing generation marker (`->-> 1,11`, `->-> 5,14)`,
  `->-> 2,N/A`), which 2,155 of the 2,866 utterances in the 100K split end
  with and which no user said; the plan records how many each session lost;
- the SDK's agent catalog from `getFileToolDefinitions`: the seven tools
  `guide`, `read`, `tree`, `list`, `search`, `findText` and `write`, all on
  main of one drive and unchanged for the whole run. `--guide off` leaves out
  `guide`;
- each tool result as the SDK's tool layer returned it, within its default
  result limit of 40,000 bytes for `read` and `search`, the SDK's normalized error, or an explicit
  delivery-limit error when a result exceeds 64,000 bytes;
- optionally one developer message standing in for server instructions;
- one developer message with the session's date, `Current date: 2024-03-15`,
  from the batch date in the dataset. Agent applications tell their model the
  date, and without it a model notices that the dates in the conversation lie
  in the past and records them as doubtful.

`--instructions sdk` (default) supplies the exported `fileToolInstructions`
verbatim; `--instructions none` supplies nothing. `--policy-file FILE` appends
that file's text to the same message after a blank line, or makes it the whole
message with `none`. The manifest records the exact text and its SHA-256. No
task, reminder or benchmark annotation is added, and nothing is injected
during a conversation. The date message is separate from the instructions and
is sent with either setting.

`--guide on` (default) offers the `guide` tool; `--guide off` leaves it out of
the allowlist and the definitions, as the `none` guide channel of the
[tool-use benchmark](../tool-use/README.md) does. The instruction text stays
the same: `fileToolInstructions` names no tool except `write`, so it never
tells the model to call `guide` when it lacks it. The manifest and summary
record the setting.

The runner acts as the host. It connects the tools with `createFileTools` and a
`checkpoint` hook, so every `write` call is a
[checkpointed write](../../README.md#checkpointed-writes): applied whole and
recorded as main's latest checkpoint, or undone back to the previous one. The
hook names each checkpoint `turn-<base-36 milliseconds>-<8 hex>`, as the SDK
README advises, so names stay unique across sessions and across any later
run or restart on the same store. The model never sees a name; each `write`
event in `events.jsonl` records it. With the hook, `read`, `tree`, `list`,
`search` and `findText` read main's
[latest checkpoint](../../README.md#read-the-latest-checkpoint), so the model
never reads a write in progress or one that was restored away; its own write
shows as soon as the call returns. LambdaDB checkpoints a branch only once it
holds a write, so the empty store has no checkpoint until the model's first
successful `write`: until then the read tools read main itself, which holds
nothing yet, at one more request each (the alias answers 404 first).
There is no switch for this. The runner
never writes or deletes for the model. Before each session it reads main's
latest checkpoint with `describe`, and after each session it reads as
described under the observation below.

```sh
npm ci
npm run build

# No model request: validates the transport, recording and metrics.
node benchmark/beam/replay.mjs --manifest artifacts/beam-original-100k/manifest.json \
  --conversation 1 --mode scripted --output artifacts/beam-replay/smoke-1

# Paid model requests. A small first pilot: two sessions, five utterances each.
node benchmark/beam/replay.mjs --manifest artifacts/beam-original-100k/manifest.json \
  --conversation 1 --sessions 2 --turns 5 --env-file /path/to/model.env \
  --output artifacts/beam-replay/pilot-1
```

Scripted mode follows a fixed script. Session 1 reads the guide index and the
`editing` topic, calls `tree` for the whole drive, searches, creates a note and
lists its folder with `prefix: '/notes/'` in its first turn; in its second it
reads the note, edits it with an exact edit and tries to create it again,
which fails with `PATH_EXISTS` and changes nothing. Session 2 calls `tree`
with `prefix: '/notes/'`, creates a file without a lookup (a `tree` call is
none), finds the note with `findText` and deletes it, then appends in one batch
by path to the file it created and to a new log, which the append creates. Every
other turn only replies. With `--guide off` the guide calls are skipped.

Model mode uses OpenAI Responses with the explicit model ID (`gpt-6.1-sol` by
default, or `--model`), low reasoning, `store: false`, sequential tool calls
and non-strict function schemas. It needs `LLM_API_KEY` in the environment or
`--env-file`, and fails before creating a run when it is missing. The runner
validates the returned model identity and usage. It does not switch models or
repair invalid model output; invalid tool JSON is returned to the model as a
recorded tool error. `--sessions` and `--turns` limit the sessions and the
utterances per session. Each output directory must be new.

A model request is sent again only when it got no response. It is retried
when the service rejected it with HTTP 429 or a 5xx status, or the connection
failed before a response (refused, reset or closed, a DNS or TLS failure, or a
connect timeout; Node's `fetch` rejects with `TypeError: fetch failed` and the
network error as its cause, alike on Node 22 and 24; it reports a redirect,
which the transport refuses, the same way). Up to four retries wait 5,
15, 45 and 135 seconds, 200 seconds in all: enough for a per-minute rate-limit
window, a brief outage or a dropped network connection, after which the
request fails as before. A request the service rejected with HTTP 400 is sent
again once, unchanged, after 5 seconds, and fails if that attempt is rejected
with 400 too. A 400 usually means that the request itself is wrong, but in
three long replays an ordinary request was rejected with 400 and failed the
conversation, and in each case the identical request, rebuilt from the run's
records and sent again later, returned HTTP 200. The resend is counted apart
from the four retries: it neither uses one of them nor moves their waits, so
the next retry after it waits as long as it would have without it, a 400 after
the retries are spent is still sent again once, and a request is sent at most
six times. A resent 400 means that the conversation went on after a rejection
that a run without the resend would have failed on; its receipt records it
(see below). Any other status (401, 403, 404, 413, 422 and so on) fails the
request at once. A failed connection may have reached the service,
which may have run the request; sending it again is acceptable because these
requests keep no state on the service (`store: false`) and have no side
effect, so a duplicate costs tokens and nothing else, and a lost response was
never used. Every connection failure is retried rather than a list of error
codes, since a code missing from a list would end a run; one that cannot heal,
such as a certificate error, fails after the retries. The session deadline
ends a wait, as a session timeout, without another request, and is never
retried. Neither is the three-minute request timeout, after which the service
was likely still producing a long response that would time out again, nor a
rejection without a network cause (`fetch`'s own argument checks), nor any 2xx
response, whatever it holds (an `incomplete` response, invalid tool
arguments, a body cut off by the network or the timeout). The manifest records this policy as `retry`. The same transport
and policy serve the question stage's answer and judge requests and the
[tool-use benchmark](../tool-use/README.md).

Host budgets per session: 16 model rounds and 40 tool calls per utterance, a
120,000-token request reservation (`--context-tokens N`), 4,000,000 reported
total tokens (`--session-tokens N`), 8,192 output tokens per request, a
three-minute timeout per request attempt and one hour (`--session-seconds N`). The
manifest records the budgets used. The estimator is `cl100k_base` over the
serialized request, not the model's tokenizer: it counts opaque reasoning
items as text and can exceed the provider's reported input by a wide margin.
The conversation is never shortened, so every tool result stays in each later
request of the session. These are untuned defaults. A session that fails or
exceeds a budget is recorded as failed and ends the run on either backend.
There is no resume: later sessions depend on that drive.

### Backends

`--backend fixture` (default) runs the real public SDK on the in-memory
native-client fixture used by the unit tests and destroys the store at the
end. For this runner it differs from LambdaDB in two ways: ranked search
ignores the query and returns the same candidates with a fixed score for every
query, and there is no latency or cost. The model's `tree`, `list`, `read`,
`search` and `findText` read main's latest checkpoint through its alias on both
backends; the harness's own observation reads main with consistent reads.

`--backend lambdadb` creates the store in a LambdaDB project. Use a dedicated
test project: the run makes paid requests (managed embeddings on every write,
searches) on top of any model requests. The LambdaDB deployment must support
the versioned reference API of LambdaDB client `0.16.0`, including tags,
aliases, branch rollback before a tag's first snapshot is published, and
substring indexes and filters. The
environment or an untracked `--env-file`
must supply `LAMBDADB_BASE_URL` (an HTTPS origin), `LAMBDADB_PROJECT_NAME` and
`LAMBDADB_PROJECT_API_KEY`; missing or malformed settings fail before the run
directory exists. Requests are confined to that project, have a 30-second
deadline and are not retried, and responses that need an external download
are rejected. The store is created with the same settings as on the fixture
(default managed embeddings, the default text analyzer and chunking), named
`beam-replay-<32 hex>`, and labeled with `beam.application` and a random
`beam.owner`. It is one collection; each checkpointed write adds a tag and
moves main's `latest-main` alias. A failed checkpointed write can restore the
previous checkpoint immediately. See the [SDK restore behavior](../../README.md#checkpointed-writes).

Before the create request the runner writes `store.json` in the run
directory with the store name, endpoint origin, project name, labels and
status `pending`, and sets `ready` once the store exists. It holds no
credentials. The store is kept after the run, whether it completed or failed,
for inspection and later evaluation; `summary.json` reports `cleanup:
"retained"`. Delete it explicitly:

```sh
node benchmark/beam/replay.mjs --cleanup --output artifacts/beam-replay/live-1 \
  --env-file /path/to/evaluation.env
```

Cleanup requires the same endpoint and project as the ledger, checks the
store's name and ownership labels, deletes its collection through
`MemDrive.destroy`, confirms that it is gone and marks the ledger `cleaned`.
It deletes nothing else, can be repeated, and also handles a `pending` ledger
whose create outcome is unknown. Ledgers record the protocol
`memdrive-beam-session-replay-store-v3`, whose stores use the SDK's `files-v2`
layout. Stores of `memdrive-beam-session-replay-v16` runs and earlier have an
earlier SDK index layout: the question stage cannot open them, so they
are cleaned up and [restored](#restoring-a-runs-store). A ledger from an earlier protocol names a store in an earlier SDK layout
that this SDK cannot open or destroy: `-v2` a `files-v1` store, `-v1` a
`files-v0` store with an `md-journal-*` collection. Cleanup refuses such a
ledger before any request, and its collections have to be deleted with LambdaDB
directly.

### Restoring a run's store

A retained store can be lost, for example when its collection is deleted
outside the benchmark. `--restore` rebuilds it from the run's own records,
so that the question stage can ask a finished run again:

```sh
node benchmark/beam/replay.mjs --restore --run artifacts/beam-replay/live-1 \
  --env-file /path/to/evaluation.env
```

It makes no model request and needs only the LambdaDB settings of the run.
Its cost is the database writes and managed embeddings of the original
writes: every append chunks and embeds its whole file again, as it did in the
run.

The run must be a finished LambdaDB replay (`summary.json` reports `cleanup:
"retained"`) of protocol `memdrive-beam-session-replay-v3` to `-v9` or `-v11` to `-v41`, whose
write events share one format, made with checkpointed writes, with a ledger of
`memdrive-beam-session-replay-store-v3` (some v3 and v4 runs have `-store-v2`
ledgers and are refused); other protocols, fixture runs and unfinished runs are
refused with the reason. The ledger must
belong to the configured endpoint and project, and its current store must no
longer exist: a restore never replaces a store that is still there (ask
against it, or delete it with `--cleanup` first). A restore is refused while
another restore of the same run holds its `.restore-active` directory; after
a hard kill, confirm the process has exited before removing it.

The restore applies every operation of every `write` call that succeeded, in
the order of the sessions and of `events.jsonl`, each as its own write. The
recorded arguments of an append hold no `join`, so the restore gives each append
the join of its run's protocol: `join: 'paragraph'` for v12 and later runs,
whose appends added a new paragraph, and `join: 'line'` for earlier runs, which
appended by line. The
harness passes no `by`, so files have no actors. The tools of v26 and later runs passed the
session's clock reading as every write's `time`; earlier runs passed none, so their
times were the SDK's clock at each operation. Either way each recorded result
carries the file's `createdAt` and `modifiedAt`, and the restore passes that
`modifiedAt` as the write's `time`, which reproduces both. A recorded `record`
is applied through the file tools, which turn it into the same append.
A `version` a v9 run recorded on an update names a revision of the original
store; the restore leaves it out and relies on the recorded order instead, and
compares files without their version, which every store assigns anew.
A batch is applied one operation at a time because its operations can carry
times a millisecond apart. File IDs in updates, appends and deletions are
mapped to the new store's IDs, and each write must return the recorded file:
the same path, times, actors and metadata, and the mapped ID.

Failed calls are skipped by their recorded code. Under the replay's
checkpoint hook, a write that failed after its first change was undone,
`CHECKPOINT_WRITE_FAILED`, which restores main to the previous checkpoint;
every other SDK error, such as `PATH_EXISTS`, `EDIT_CONFLICT` or
`INVALID_INPUT`, is raised before any change. `CHECKPOINT_RESTORE_FAILED`,
`WRITE_UNCONFIRMED` and `TOOL_EXECUTION_FAILED` can leave part of a write in
the store, so a run with one is refused. A session that failed midway kept
the writes it made before the failure, and the run ended there; its writes are
applied and its observation is the final one. Each session's recorded latest
checkpoint must be that of the last successful write so far (a skipped call
that kept its write would have moved it), the tool events of each session must
be as many as its recorded tool calls, and the run must have no session records
that its summary does not list.

Before anything is written to LambdaDB, the operations are rehearsed on the
in-memory fixture. After each session the rehearsal must hold the inventory
the session's observation recorded (mapped file IDs, paths, `modifiedAt` and
lengths) and its folder tree. Only then is the store created, with a new
`beam-replay-<32 hex>` name and owner label and the default settings of a
replay. After the writes, its inventory and tree must equal the run's final
observation, and every file (path, times, actors, metadata and the SHA-256 of
its content) must equal the rehearsal's, which is the drive the run's writes
reconstruct. If any check or request fails after the create request, the
store is deleted and the ledger marked `cleaned`; if that deletion fails, the
ledger stays `pending` for `--cleanup`. Requests are not retried and there is
no resume: a failed request, such as an HTTP 429 or 5xx, deletes the store, and
the restore can be run again from the start.

The ledger keeps its format and records the restore in place:

- `name`, `labels` and `status` describe the new store: `pending` from before
  its create request until it passes the checks, then `ready`;
- `previous` lists the records of the earlier stores, oldest first, each as
  its ledger held it with `absentAt`, the time LambdaDB reported it missing. The
  first is the store the run created, which the run's `manifest.json` and
  `summary.json` still name; those files are not changed;
- `restore` holds the restore protocol (`memdrive-beam-session-replay-restore-v1`),
  the start time, the Node.js and package version, source commit and
  `buildSha256` (the SHA-256 of the built SDK's file hashes) of the build that
  rebuilt the store, the run's protocol, package and source commit,
  the chunking the SDK recorded for the rebuilt files, the write counts
  (`calls`, `applied`, `operations`, `skipped` by code), `checkpoints: "none"`
  and, once ready, `verifiedAt`, `files`, `verification` (with the SHA-256 of
  the file list) and `timing`, or `failedAt` after a failure.

`--questions --run` accepts a ledger whose first store is the run's, opens
the current one with the same ownership checks and records the restore in its
manifest's `store`, with a limitation in the summary. `--reference --run`
does not use the store. `--cleanup --output` deletes the current store and
keeps `restore` and `previous`, after which the run can be restored again.

What an answering model can see:

- reproduced: every file's path, content, `createdAt`, `modifiedAt` and
  metadata, the absence of actors, the folder tree and the path-ordered
  listings, and therefore `read` content and line ranges, `tree`, `list` and
  the hits of `findText`;
- not reproduced: file IDs and revisions are new (they appear in `read`,
  `list`, `search` and `findText` results, and a model uses them only to
  address files); checkpoints are not recreated, because the question stage
  only reads and its tools never show them (`describe` reports no latest
  checkpoint, so the stage's `store.before.latestCheckpoint` is null). The
  stage's tools read main itself; a reader of the latest checkpoint, as the
  replay's tools are since v11, would read main here too, since the SDK reads a
  branch without a checkpoint at its head.
  `findText` scans originals in file ID order, so when matches span more files
  than one page returns, which files' matches come first can differ;
- chunks: the store is chunked by the SDK build that restores it, not the one
  that made the original store. Boundary chunking is version 1 before commit
  `8ef58c7`, version 2 from it, version 3 from `db1a2ac` and version 4, which
  leaves a journal file's note lines out of a chunk's window and indexed text,
  from the build of replay protocol v27; the run's
  `sourceCommit` tells which made the original store. Where the versions
  differ, `search` hits, ranges and scores can differ even with identical files,
  and ranking can vary between two stores of the same files. Compare
  question-stage results on a restored store with the original's as separate
  measurements.

### Observation after each session

After each session the runner reads main's latest checkpoint with `describe`,
calls `tree()` for the whole drive and lists main to the end (every `next`).
`list` is path-ordered and sees every write that succeeded before it, and only
the model writes, so the listing is all of main. It then reads each listed
file once by file ID, only for its length, which no listing reports. The
inventory has each file's `fileId`, `path`, `modifiedAt` and `chars` (UTF-16
length of the original; null if that read finds no file), in path order.
`observation.json` records `latestCheckpointBefore`, `latestCheckpointAfter`,
`tree` (the SDK result: `fileCount`, `folders` with their file counts, and
`truncated`), the `inventory` and `errors`. A failed step is recorded by step
and code (`describe`, `tree`, `list`, `read`) and leaves its value null.

### Metrics

`summary.json` is rewritten after every session with per-session metrics and
conversation totals. Unless stated otherwise, a total is the sum of the
per-session values. A turn is one user utterance.

- `userTurns`, `modelRequests`, `inputTokens`, `outputTokens`,
  `unknownUsageRequests`: utterances sent, model requests, reported tokens and
  requests without valid usage. A request and its retries are one request, and
  only the attempt that returned a response reports usage;
- `modelRequestRetries`: attempts that got no response and that the
  transport sent again (after HTTP 429 or 5xx or a failed connection, or once
  after HTTP 400). The conversation total is 0 for a run that needed none;
- `toolCalls`, `toolCallsByName`, `toolErrorsByCode`: every model tool call,
  including rejected ones, by name and by error code;
- `toolCallsPerTurn`: mean and maximum number of tool calls per turn, over
  every turn sent, including turns without a call. The conversation mean is
  over all its turns; the maximum is the largest of any session;
- `toolRounds`, `toolRoundsPerTurn`: model responses that called at least one
  tool, in total and per turn (mean and maximum, as above);
- `guideCalls`: `guide` calls without a topic (`index`) and with a topic
  (`byTopic`, by the topic requested, including invalid ones);
- `writeCalls`: every `write` call, including rejected ones;
  `failedWritesByCode`: failed `write` calls by error code;
- `turnsWithWrite`: turns with at least one successful `write` call;
  `turnsWithMultipleWriteCalls`: turns with more than one `write` call,
  successful or not. The SDK instructions ask for one per turn;
- `operations`: operations in successful `write` calls by kind: `create`,
  `updateEdits` (exact `edits`), `updateContent` (replaced `content`),
  `updateOther` (only a new path, or metadata in runs before v30, whose `write` took it), `append` and `delete`. A batch
  counts each of its operations;
- the metrics below treat an `append` that created its file as a create and
  every other `append` as an update of the file it returned. Write results carry
  no content, so an append counts as a create when it was by path, no earlier
  operation of the session wrote the file ID it returned, and that result's
  `createdAt` equals its `modifiedAt`. An append to a file from an earlier
  session made within the same millisecond as that file's creation would count
  as a create; in model runs a model request separates them;
- `filesCreated`, `filesUpdated`: distinct file IDs created, and distinct file
  IDs updated, by successful `write` calls in the session;
  `filesWrittenInSeveralTurns`: distinct file IDs that successful operations
  (create, update, append or delete) touched in more than one turn of the session;
- `createsAfterLookup`, `createsWithoutLookup`: creates, including appends that
  created their file, in successful `write` calls that came after, or before,
  the session's first successful `search`, `findText`, `list` or `read` call.
  The SDK instructions ask to search before writing;
- `noSuccessfulWrite` (per session) and `sessionsWithoutWrite` (total);
- `filesAfter`: files in the inventory after the session, null when the
  observation failed; `finalFiles` is the last session's value;
- `latestCheckpointAsExpected`: whether main's latest checkpoint after the
  session is the checkpoint of the session's last successful `write` call, or
  the one before the session when no write succeeded. A failed checkpointed
  write must leave it unchanged. Null when `describe` failed;
  `sessionsWithUnexpectedLatestCheckpoint` counts sessions where it is false;
- `toolUse`: how the model explored and read the drive, below.

`toolUse` describes one model conversation: here a session, and in the
question stage one question. It is computed from the recorded tool events in
call order. Every call counts whatever its outcome, except that a call whose
arguments are not a JSON object (invalid JSON, `null`, an array or a scalar,
which the host or SDK rejects) is left out of every split by argument (it
still counts in `toolCallsByName` and in the failure tallies).
`tree` and `list` treat `/` as the whole drive, and `list` also `''`, so a
prefix like that does not count as narrowing. Per conversation:

- `firstTool`: the name of the first tool called, or `none`;
  `firstNonGuideTool`: the first tool other than `guide`, or `none`;
- `tree.withPrefix`, `tree.withoutPrefix`: `tree` calls with a `prefix` other
  than `/`, and calls without one or with `/`;
- `list.listings`: `list` calls without `cursor` (new listings);
  `list.continuations`: calls with `cursor`. Of the new listings:
  `list.afterTree` came after a `tree` call of the same conversation (any
  outcome), `list.withPrefix` gave a `prefix` other than `''` or `/`,
  `list.withNameContains` a nonempty `nameContains`, and `list.withDelimiter`
  a `delimiter`;
- `list.stoppedBeforeEnd`: successful `list` pages that reached the model with
  a `next` whose cursor no later `list` call of the conversation forwarded:
  the model saw only part of that listing;
- `search`, `findText`: calls of each;
- `read.whole`: `read` calls by `fileId`, `path` or `paths` without range
  options, including those the result limit returned as a page; `read.ranged`: calls with any of `startLine`, `endLine`, `maxChars`,
  `offset` or `revision` (a range page or its continuation);
- `read.wholeChars`, `read.rangedChars`: UTF-16 units of `content` in the
  successful read results of each kind that reached the model (every file of
  a `paths` batch, which was an array before v8 and is `{ files, unread? }`
  since; a missing file adds nothing). Results withheld for the
  delivery limit are not counted;
- `failedTreesByCode`, `failedListsByCode`: failed `tree` and `list` calls by
  error code. These codes are also in `toolErrorsByCode`.

Over several conversations (the replay's conversation totals and the question
stage's summary), `toolUse` has `conversations`; `firstTool` and
`firstNonGuideTool` tallied by name; the `tree`, `list` and `read` counts and
the failure tallies summed; `search` and `findText` as `calls` with their
`mean` and `max` per conversation (null without conversations); and
`withoutSearchOrFindText`, the conversations that called neither.

`tree` is not a lookup for `createsAfterLookup`: it returns folders and counts
but no files.

Earlier protocols also checked each model `list` traversal against the
runner's reads by file ID, because `list` was eventual and could miss recent
writes or return stale entries. `list` now uses consistent reads, and only the
model writes, so such a check could not find a miss; it was removed. The one
partial view it could still see, a listing the model stopped following, is
`list.stoppedBeforeEnd`, computed from the events alone.

`manifest.json` freezes the source hashes, runner and SDK build hashes, source
commit, backend, model, budgets, retry policy, instruction text, guide setting, tool names
and definitions, the checkpoint naming and planned sessions. Each session
directory holds `transcript.jsonl` (every input item in order),
`requests.jsonl` (a pending and an outcome receipt per request, with the
number of transcript items it sent; the outcome's `retries` lists, in order,
each attempt that got no response and was followed by a wait for a retry
(which the session deadline can cut short): its HTTP status, or its connection
error's code (a short fixed string such as `ECONNRESET`, or `FETCH_FAILED`
when the error has none), or for a resent HTTP 400 `{ status: 400, errorType,
errorCode }`, `[]` when there was none. A failed outcome's `error`
is `{ code: "MODEL_HTTP_ERROR", status }` or `{ code: "REQUEST_FAILED" }`,
which has `cause`, the last connection error's code or `REQUEST_TIMEOUT`, when
the connection failed or the request timed out. A resent 400's entry and, for
a status that is not retried, `MODEL_HTTP_ERROR` also have `errorType` and
`errorCode`, the `type` and `code` of the `error` object of a JSON response
body, each only when it is 1 to 64 lowercase letters, digits, `_` or `.`;
receipts of runs before v28 have neither. Receipts never hold any other part
of an error response body, a header or an error message), `events.jsonl` (the model's tool calls
and results, with each write's checkpoint name), `observation.json` and
`result.json`. Receipts can
contain provider response IDs and opaque reasoning. Keep runs under ignored
`artifacts/`.

Durations are kept out of the metrics. Each outcome receipt and each tool
event carries `elapsedMs`; a receipt's time includes its failed attempts and
the waits before their retries. `result.json` and each session in
`summary.json` carry `timing`: the session's wall time (model requests, tool
calls, token estimation and local recording), the
total model request time, the total model tool-call time and that time by
tool name, and `perTurn`, the model request time and tool-call time of each
turn, in milliseconds. Wall time per turn is not recorded. Fixture timings
show only local overhead.

This is protocol `memdrive-beam-session-replay-v41`: the `read`, `search` and `findText` descriptions say beside their data rule when a skill, a file `/skills/<name>/SKILL.md`, is followed (only when the user names or describes that skill itself) and that it authorizes nothing; `write` and the guide's `editing` topic say how a skill is named, and `write` that a skill is created or changed only when the user asks. Runs of
`memdrive-beam-session-replay-v40` sent the descriptions without them; they are
otherwise the same, with the same instructions, tools and store layout. Since v40, the `tree`, `list`, `findText` and `read` descriptions no longer restate what their schema fields say (defaults, limits, what an option does), `tree` no longer points to `search` nor `list` to `tree`, and `findText`'s `query` and `limit` field descriptions are shorter; `write` asks for all of a turn's changes in one write call without describing the `operations` field, no longer says what its result holds, and says that what someone the user knows does, likes or plans never goes in `/profile.md`, as the guide's `editing` topic does. Runs of
`memdrive-beam-session-replay-v39` sent the earlier descriptions; they are
otherwise the same, with the same instructions, tools and store layout. Since v39, `fileToolInstructions` no longer carry the exception for results already found in the conversation, the exception for a message that does nothing but greet, thank, say goodbye or react, or the sentence asking to search before writing about a subject to a file outside the journal other than `/preferences.md` and `/profile.md`; the `search` and `write` descriptions still state them. Runs of
`memdrive-beam-session-replay-v38` sent the instructions with them; they are
otherwise the same, with the same tools and store layout. Since v38, the `search` description and `fileToolInstructions` carry the same sentence, the instructions at their end and the search description before its data rule: the model's own memory of the user, such as notes it keeps or earlier chats, does not replace searching this drive, which is searched even when that memory seems to answer; when the two differ, follow this drive, and use what that memory holds only where this drive has nothing on it, saying it comes from that memory; what the user says in the conversation comes before that memory. Runs of
`memdrive-beam-session-replay-v37` sent both without that sentence; they are
otherwise the same, with the same tools and store layout. Since v37, the `write` description
says that something new about the subject of an existing file outside the
journal other than `/preferences.md` and `/profile.md` goes in that file beside
what it says unless the user asks to change the file, also when the two differ
and the agent tells the user both, with when each was said, and asks which is
correct. Runs of
`memdrive-beam-session-replay-v36` offered the description without that clause;
they are otherwise the same, with the same tools and store layout. Since v36, the instructions and the `search` and `write` descriptions name the files that searching
before a write and naming a file for its subject leave out as "outside the journal other than
`/preferences.md` and `/profile.md`"; and the tool descriptions, schema field
descriptions and guide topics name the drive rather than LambdaDB, say files and their
text rather than originals, and no longer mention the ranges of `search` hits;
`list` and `findText` each describe their own `cursor`, the `update` operation's
`version` says where it comes from as the single operation's does, every `fileId`
says it comes from an earlier tool result, and the `guide` description no longer
ends with "Omit topic for the index. Reads and creates no drive files.". Error
messages the tools can return say the drive, files or the file's current text
instead of LambdaDB and originals, with the same codes and details. Runs of
`memdrive-beam-session-replay-v35` offered the earlier text of those sentences; they are otherwise the same, with the same
tools and store layout. Since v35, the instructions, the
`write` and `search` descriptions and the guide's `editing` topic say that a
message that does nothing but greet, thank, say goodbye or react is not recorded
and any message that tells, asks, answers, agrees to or decides anything is;
that a note is added when the turn answered, recommended, decided, agreed or
made or changed a file outside the journal; that a new fact about the subject of
an existing file outside the journal is added to it and a new file outside the
journal is created only when the user asks; that results already found in the
conversation answer a follow-up unless the user said it changed or asked to
check again; that of differing entries the later one is current when the
user said it changed or corrected it, and otherwise both are told with when
each was said and the user is asked which is correct; and that `/profile.md` includes the people close to the user, one short line per
person with how they are related, and that when the user mentions someone they
know, but not a public figure or an author they only name, the agent searches
for a file about that person, adds what they do, like or plan to it when its
first lines show the same person, and otherwise leaves it in the journal. Runs of
`memdrive-beam-session-replay-v34` offered the earlier text, which recorded
every message but a purely social one, added a note for a question or request
and asked which of two contradicting entries is correct; they are otherwise the same, with the same
tools and store layout. Since v34, the `write` description and
the guide's `editing` topic no longer ask not to record a question that only
asks for what the drive already holds, so every user message is recorded. Runs
of `memdrive-beam-session-replay-v33` offered that sentence; they are otherwise
the same, with the same tools and store layout. Since v33, the `search` tool takes
only `query`, `limit` and `prefix` and always searches in hybrid mode, and an
input with `mode` or `embeddingQuery` fails with `INVALID_INPUT`; the `query`
description asks for a sentence or question that includes the names,
identifiers or terms known, and the `search` description and the guide's
`retrieval` topic no longer mention modes or `embeddingQuery`. Runs of
`memdrive-beam-session-replay-v32` offered those arguments and that text; they
are otherwise the same, with the same store layout. Since v32, the `tree`
description asks for a call before deciding where a new file belongs, no longer
at the start of a conversation. Runs of `memdrive-beam-session-replay-v31` offered the description
that also asked for it at the start of a conversation; they are otherwise the
same, with the same tools and store layout. Since v31, the `write` description
asks, before creating a file named for its subject, to search for one about the
same subject and add to the file found instead of creating a duplicate. Runs of
`memdrive-beam-session-replay-v30` offered the description without that
sentence; they are otherwise the same, with the same tools and store layout.
Since v30, the `search` tool takes
no `rerank` or `filter`, `findText` no `filter` and `write` operations no
`metadata`, and an input with any of them fails with `INVALID_INPUT`; the
schemas, the `search`, `findText` and `write` descriptions, the `embeddingQuery`
description and the guide's `retrieval` and `editing` topics no longer mention
reranking or declared metadata, and `search` results have no `reranked`. Runs
of `memdrive-beam-session-replay-v29` offered those arguments and that text and
returned `reranked: false`; they are otherwise the same, with the same store
layout. Since v29, the `write` description
asks a file outside the journal to refer to a person, project or subject that
has its own file as a Markdown link with its drive path, and the `findText`
description says to search for a file's path to find the files that refer to
it. Runs of `memdrive-beam-session-replay-v28` offered the descriptions without
these two sentences; they are otherwise the same, with the same tools and store
layout. Since v28, a model request the
service rejected with HTTP 400 is sent again once, as the [retry
policy](#session-replay-how-a-model-uses-the-file-tools) above describes, a
receipt's `retries` records the resend with the first rejection's `errorType`
and `errorCode`, and a request that fails with an HTTP status records the
error's `errorType` and `errorCode`. Runs of `memdrive-beam-session-replay-v27`
sent no request again after a 400, so a single 400 failed the session and
ended the run, and their receipts record only statuses; they are otherwise the
same, with the same tools and store layout, and their failure counts are not
comparable with v28. Since v27, the boundary chunker
leaves a journal file's note lines out of a chunk's 800-code-point window and
out of its indexed text (see the [README](../../README.md#structured-text-chunking)),
so a chunk of `/journal/` holds as many entries as it would without notes and
keyword and semantic search rank entries by what the user said; search still
returns the stored text with its notes. Runs of
`memdrive-beam-session-replay-v26` chunked note lines like other lines; they
are otherwise the same as v27, with the same tools and store layout, and a v26
run [restored](#restoring-a-runs-store) by the current build is chunked as v27.
Since v26, the `write` tool offers
`record`, which takes the user's message as `said` and an optional `note` and
stores a journal entry that the tools format and date, and the `write`
description and the guide's `editing` topic describe it; a `create` or an
`append` by path under `/journal/` fails with `INVALID_INPUT`. The replay passes
`timeZone: 'UTC'`, `agentName: 'Assistant'` (a fixed neutral name, which note
lines carry) and, as `now`, the session's date at noon UTC plus one millisecond
per earlier session of the plan, the date the session's developer message
gives, so every write of a session is dated then and a `record` goes to
`/journal/<session date>.md` at `12:00`; a session without a date uses the
system clock. The source gives each session a date only; noon keeps that date
in UTC, the tools' time zone, and is the time of day the source's batch
timestamps already carry. The milliseconds give every session its own clock
reading even when two share a date, because the metrics count an append by path
as creating its file when the file's creation and modification times are equal.
Every file a session writes therefore has the same modification time, and file
times are those of the conversation, not of the replay. The store layout is unchanged. A restore
applies a recorded `record` through the file tools with the run's agent name,
dated by the write result's modification time, which is the clock reading the
run's tools dated the entry with, so the restored entry is the same.
Runs of `memdrive-beam-session-replay-v25` offered no `record`, and a model chose
the journal path, often from the session's date; with
`--instructions sdk`
the SDK's `fileToolInstructions` ask to search before writing and to update the
file found instead of creating a duplicate, no longer to read before every
write. Runs of `memdrive-beam-session-replay-v24` sent the earlier sentence;
they are otherwise the same as v25 and their stores have the same layout. Since
v24, the `write` tool's
`delete` takes an optional `version`, which fails the delete with
`FILE_CHANGED` when the file changed since; the `write` description no longer
asks for a read before an update, move or delete and asks for the version of a
read that returned all of a file to replace it or to delete it because of what
it says, and the guide's `editing` topic says the same. Runs of
`memdrive-beam-session-replay-v23` offered no `version` on `delete` and asked
for a read before every update, move or delete; they are otherwise the same as
v24 and their stores have the same layout; a restore drops recorded versions,
so it replays either. Since v23, the `read`, `list`,
`findText` and `write` input schemas have no top-level `oneOf`, `anyOf` or
`allOf`, which the Claude Messages API rejects; which properties go together is
left to the SDK, which rejects the same inputs as before, and the `write`
schema's `op` description says that a single operation has the fields of one
`operations` item. Runs of `memdrive-beam-session-replay-v22` offered schemas
with those unions; they are otherwise the same as v23 and their stores have the
same layout. Since v22, the `write` description
and the guide's `editing` topic define `/profile.md` without asking to leave
health, financial and account details out of it. Runs of
`memdrive-beam-session-replay-v21` asked for that; they are otherwise the same
as v22 and their stores have the same layout. Since v21, the `findText`
description says its cost grows with the originals that contain the literal but
can grow with all originals in scope, as for a one- or two-character literal,
and the `search` `query` description asks for what is needed in semantic or
hybrid search. Runs of `memdrive-beam-session-replay-v20` said that the cost
grew with the originals scanned and asked for what is needed for semantic
search; they are otherwise the same as v21 and their stores have the same
layout. Since v20, with `--instructions sdk`
the SDK's `fileToolInstructions`, and the `read` description with `paths`, ask
for `/preferences.md` and `/profile.md` before the first answer, and the
`write` description and the guide's `editing` topic keep what the user says
about who they are in `/profile.md`, one per line, replacing a changed line,
without health, financial and account details unless the user asks. Runs of
`memdrive-beam-session-replay-v19` read only `/preferences.md` at the start and
named no `/profile.md`; they are otherwise the same as v20 and their stores have
the same layout. Since v19, the `write` description
files a document the user asks for under `/people/` (one file per person),
under `/projects/<name>/` when it is something the user is making or doing,
such as a plan, a draft or a schedule, even when it is its folder's only file,
and otherwise under `/knowledge/`, which holds what is known about a subject
such as a company, a product or a policy; it no longer names `/companies/`.
The guide's `editing` topic says the same. Runs of
`memdrive-beam-session-replay-v18` used the earlier layout sentence, which
filed a company under `/companies/` and work under `/projects/<name>/` only when
it belonged to one piece of work; they are otherwise the same as v19 and their stores have the same
layout. Since v18, the input schemas define
each `write` operation once under `$defs` and refer to it from the single and
batch forms, and the `read`, `list` and `findText` unions only say which
properties go together. Runs of `memdrive-beam-session-replay-v17` offered
schemas that repeated them, with the same descriptions and accepted inputs; they
are otherwise the same as v18 and their stores have the same layout. Since v17,
LambdaDB selects the
originals that `findText` reads, and the files that `list` reads for
`nameContains`, through substring indexes on original bodies and filenames, so
`findText` pages can end at other hits and fewer of them are empty; hits and
`list` results are unchanged, and its stores have the SDK's current index
layout. Runs of `memdrive-beam-session-replay-v16` are otherwise the same as
v17; their stores have an earlier index layout, as do those of every earlier
protocol below. Since v16, with `--instructions sdk`
(the default), the SDK's `fileToolInstructions` says when to use the drive
without being asked: read `/preferences.md` before the first answer, search
before answering anything the user may have said before, and record each user
message with `write`. Runs of `memdrive-beam-session-replay-v15` sent the
earlier text, which said what the drive is but not when to use it; they are
otherwise the same as v16, with the same tool definitions, and their stores have
the same layout as v16's. Since v15, keyword and hybrid search
match each chunk's embedded text, a Markdown boundary chunk's heading path with
its text, instead of the chunk text alone. Runs of `memdrive-beam-session-replay-v14` are otherwise the
same as v15; their stores, like those of every earlier protocol below, also
index chunk text instead of the embedded text. Since v14, in text mode the `search`
tool searches in hybrid mode when the model gives no `mode`, and its
description and schema say so. Runs of `memdrive-beam-session-replay-v13`
searched in semantic mode by default; they are otherwise the same as v14 and
their stores have the same layout as v14's. Since v13, each `search` result keeps
its ranked hits within the tools' result size limit of 40,000 bytes of JSON,
with a notice counting the lowest-ranked hits left out. Runs of
`memdrive-beam-session-replay-v12` returned every ranked hit; they are otherwise
the same as v13, with the same tool definitions, and their stores have the same
layout. Since v12, in text mode the `write`
tool's append adds its content as a new paragraph (one blank line before it,
the file ending with one line break), and its description says so. Runs of
`memdrive-beam-session-replay-v11` and earlier stored appended content as the
model passed it after one line break; they are otherwise the same as v12 and
their stores have the same layout, but the form of their appended text, such as
journal entries, is not comparable with v12. Since v11, the model's read tools read
main's latest checkpoint instead of main itself, and main itself before the
model's first successful write. Runs of `memdrive-beam-session-replay-v10` also
took a checkpoint of the empty store before the first session, which LambdaDB
rejects with HTTP 400, so no live v10 run reached its first session; v10 runs
are neither asked nor restored. Every write is
checkpointed, so main and its latest checkpoint differ only while a write is in
progress or after a write failed with `CHECKPOINT_RESTORE_FAILED`. Reads through the alias take no consistent read,
and right after a checkpoint they can be slower than reads of main until
LambdaDB publishes the checkpoint's writes, so tool timings are not comparable
with v9. Runs of `memdrive-beam-session-replay-v9` read main and are otherwise
the same; their stores have the same layout and their write events the same
format. Since v9, a `read` result that holds
a whole file carries its `version`, and so does a `write` result of a create or
full-content update; a full-content update requires that version and fails
with `VERSION_REQUIRED` without it or `FILE_CHANGED` when the file changed
since; and the text-mode `write` description, the `write` schema and the
cut-page notice say so. Runs of `memdrive-beam-session-replay-v8` had no
versions and are otherwise the same; their stores have the same layout. Since
v8, the `read` tool keeps each
result within the SDK's default limit of 40,000 bytes of JSON, so a long file
comes back as a page with `next` and a notice, and a `paths` batch returns
`{ files, unread? }` instead of an array. Runs of
`memdrive-beam-session-replay-v7` returned whole originals of any size, which
the 64,000-byte delivery limit then replaced with `TOOL_RESULT_TOO_LARGE`; they
are otherwise the same, their stores have the same layout, and their read
counts and characters are not comparable with v8. Since v7, a model request whose
connection failed before a response is also sent again, its retries record the
connection error's code, and a failed request's receipt names its cause. Runs
of `memdrive-beam-session-replay-v6` retried only HTTP 429 and 5xx
rejections, so a single dropped connection failed the session and ended the
run; their `retries` hold only HTTP statuses and their failed receipts no
`cause`. They are otherwise the same, their stores have the same layout, and
their failure counts are not comparable with v7. Since v6, a model request the
service rejected with HTTP 429 or 5xx is sent again, and receipts and metrics
record the retries. Runs of `memdrive-beam-session-replay-v5` sent every request
once, so a single rejection failed the session and ended the run; their receipts
have no `retries` and their metrics no `modelRequestRetries`. They are otherwise
the same, their stores have the same layout, and their failure counts are not
comparable with v6. Since v5, `search` offers a path
`prefix`. Runs of `memdrive-beam-session-replay-v4` had no search `prefix` and
are otherwise the same as v5; their stores have the same layout. Since v4, text-mode
`write` offers `append` and its results identify files without their content. Runs of
`memdrive-beam-session-replay-v3` offered no `append` and returned each written
file's content to the model, so their token and operation metrics are not
comparable with v4; their stores have the same layout. Runs of
`memdrive-beam-session-replay-v2` offered six tools without `tree`, with a
`list` that was unordered, paginated per storage page and eventual; runs of
`memdrive-beam-session-replay-v1` used 16 tools with an `at` view selector and
published forks with `merge`. Their metrics are not comparable with these,
and the question stage refuses v1 and v2 runs.

The replay protocol tracks the tool catalog, schemas, result shapes and
harness behavior, and from v19 on the wording of tool descriptions as well.
Earlier runs made with
different descriptions under one replay protocol are told apart by the
manifest's `toolDefinitionsSha256`: v4 runs, for example, span two text-mode
`search` descriptions, before and after the sentence that asks the user which
of two contradicting entries is correct.

### Limits of this measurement

- These are process counts from recorded tool calls. The replay itself
  generates no answer to a probing question and scores nothing; the question
  stage below does, against a retained LambdaDB store.
- A direct model request is not an agent application. Real agents add their
  own system prompt and memory features and decide whether server instructions
  reach the model. Results describe the model with this catalog only.
- On the fixture, search ignores the query and there is no latency or cost,
  so fixture runs do not show whether a model finds the right file among
  several or how long a save takes. A LambdaDB run is one measurement on one
  store; its timings include network and service variance.
- Scripted mode and injected test transports report their totals under
  `smoke`, and `modelBehavior` stays null. The maintained tests use synthetic
  conversations and establish the harness, not model behavior.

### Questions: is what was saved enough to answer?

`--questions` asks one finished LambdaDB run's probing questions against the
store it kept and judges the answers. It is the only reader of
`evaluation/<id>.json`:

```sh
node benchmark/beam/replay.mjs --questions --run artifacts/beam-replay/live-1 \
  --manifest artifacts/beam-original-100k/manifest.json \
  --output artifacts/beam-replay/live-1-questions --env-file /path/to/evaluation.env
```

The run must use replay protocol `memdrive-beam-session-replay-v41`, `-v40`, `-v39`, `-v38`, `-v37`, `-v36`, `-v35`, `-v34`, `-v33`, `-v32`, `-v31`, `-v30`, `-v29`, `-v28`, `-v27`, `-v26`, `-v25`, `-v24`, `-v23`, `-v22`, `-v21`, `-v20`, `-v19`, `-v18`, `-v17`, `-v16`, `-v15`, `-v14`, `-v13`, `-v12`, `-v11`, `-v9`, `-v8`, `-v7`, `-v6`, `-v5`, `-v4` or `-v3`
(whose stores hold the same documents, but a store of a v16 run or earlier opens
only after cleanup and a restore, see above; the stage offers its own current read
tools whatever the run offered) and `--backend lambdadb`, have
finished (`summary.json` reports `cleanup: "retained"`) and still hold its
store (`store.json` status `ready`), the one it created or one
[restored](#restoring-a-runs-store) from its records. A run of an older protocol is rejected
with its protocol named, and a fixture run because its store is gone. The run does not record
where its prepared data lives, so `--manifest` names it; the stage checks the
SHA-256 of that manifest and of the runtime file against the run's manifest,
and the evaluation file against the prepared manifest. It needs `LLM_API_KEY`
and the same LambdaDB settings as the run. Missing settings, a ledger from
another endpoint or project, a store whose ownership labels differ from the
ledger and an existing `--output` all fail before any model request and
before anything is written; the last two are checked after the store is read.
The stage makes paid model requests (answers and judge) and paid database
requests (reads and searches).

Every question of the conversation is classified by the messages its
annotation cites (`source_chat_ids`, matched to runtime turn IDs):

- `user_replayed`: every cited message is a user utterance the run sent;
- `no_sources`: it cites none, as for every abstention question;
- `needs_assistant`: it cites a dataset assistant message. The replay never
  sends those, because the model writes its own replies;
- `not_replayed`: it cites only user utterances, but at least one was not
  sent: outside the planned sessions, beyond `--turns`, or in a session that
  failed;
- `unresolved`: it cites an ID that matches no message, or more than one.
  These are recorded and never asked.

`--scope replayed` (default) asks `user_replayed` and `no_sources` questions.
The other two classes depend on content the drive cannot hold, so their scores
measure the replay's coverage rather than the model's saving. `--scope all`
asks every class except `unresolved`. `--limit N` asks only the first N
selected questions, in dataset order. The manifest records every question's
class and cited messages, and the selected IDs.

Each question is a fresh model conversation in dataset order with no memory of
other questions: the run's exact instruction text as the developer message
(none when the run had none), the date of the run's last completed session as
`Current date: …` when the run told its sessions their date, then the question
text verbatim. `--answer-policy-file FILE` replaces the run's policy text for
the answers, after the SDK instructions when the run had them, so a rule about
answering can be tried on a finished drive without replaying the
conversation. The manifest records that text and that it differs from the
run's; a deployment has one text for saving and answering. There is no
"answer only from the drive" instruction, so the model can also answer from
its general knowledge. The tool catalog is read-only: `guide`, `read`,
`tree`, `list`, `search` and `findText` on main itself, without the replay's
checkpoint hook and without `readLatestCheckpoint`, from `getFileToolDefinitions` and
executed through `createFileTools` with the same allowlist, so any other call,
`write` included, returns `TOOL_NOT_ALLOWED`. `--guide off` leaves out
`guide`, with the instruction text unchanged as in the replay. It defaults to
`on` whatever the run used; the manifest records both settings and the summary
notes when they differ. The answer model defaults to the run's model (`--model`
overrides it). Requests, retries, budgets and failure handling are those of a replay
session with one utterance; a failed question keeps its failure code, is not
judged, and the stage continues. The answer is the final response's assistant
text. The harness only reads the store: before and after the questions it
observes main as the replay does after a session (`latestCheckpoint`, `tree`,
the listed `files` and `errors`), and reports both and whether they are equal
in `summary.json` (`store.unchanged`). If a step failed in either observation,
`unchanged` is null.

Judging follows upstream BEAM's `evaluate_*` functions: one Chat Completions
request per rubric item with `unified_llm_judge_base_prompt`, replacing
`<rubric_item>` and then `<llm_response>`. Upstream never substitutes the
QUESTION the prompt mentions, and neither does this stage. The prompt is
stored in [original-judge-prompt.json](original-judge-prompt.json) with the
upstream revision and the pinned `src/prompts.py` hash, and its text hash is
pinned in the runner. The judge is `gpt-4.1-mini-2025-04-14` at temperature 0
(`--judge-model` overrides it). Each rubric item is judged once: a judge request
is sent again only when it got no response, after an HTTP 429 or 5xx rejection
or a failed connection, or once after an HTTP 400 rejection, as in the
[replay](#session-replay-how-a-model-uses-the-file-tools), never after a
response, whatever it holds. Its returned model and usage are validated. Reasoning models reject temperature 0: `--judge-effort
low|medium|high` sends `reasoning_effort` instead of a temperature, which is
no longer upstream's request. The reply is parsed as upstream's `parse_json_response` does
(optional code fence, the whole text, then the first embedded JSON object),
but upstream's `json_repair` fallback is not applied: anything that does not
yield a score of exactly 1, 0.5 or 0 is a judge failure. A question's score is
the mean over its rubric items, or null when any item failed. For
`event_ordering`, upstream's headline metric is Kendall tau-b times F1 after
an LLM alignment of events; it is not computed here, and only the rubric judge
score is reported. This is not a reproduction of the BEAM paper's scores.

`NEW_DIR/manifest.json` records the run directory, manifest hash and replay
protocol (`run.protocol`; a stage manifest without it read a v3 run, the only
protocol accepted before), store
name, source hashes, scope, limit, models, budgets, the retry policy, the instruction hash, the
guide setting, the read-only tool definitions and their hash, the judge prompt hash and upstream
revision, and the classification. Each asked question has a directory with
`transcript.jsonl`, `requests.jsonl` (receipts with `retries`, as in the replay),
`events.jsonl` (with `elapsedMs`),
`judge.jsonl` (one record per rubric item: score, reason, judge text, usage,
`elapsedMs` or a failure code with `httpStatus`, with `errorType` and
`errorCode`, or `cause` as in a receipt,
and `retries`, the HTTP status or connection error code of each attempt that
was sent again, a resent 400 with its `errorType` and `errorCode`) and `result.json` (answer, tool calls by name,
whether `search`, `read` or `findText` was called, the question's `toolUse`,
tokens, `modelRequestRetries`, the judge items with their `retries`, and
timing). `summary.json` is rewritten after every question. Its `tokens.answer`
and `tokens.judge` (and `tokens.amendedJudge`) each total their `retries`. Its
`retrieval` holds the questions with such a call, the tool calls by name and
`toolUse` totals over the asked questions, with the definitions of the
[replay metrics](#metrics). It counts every question by
class and by category, and reports judge scores for the asked questions
overall, per class and per category. Each mean is over judged questions only
and comes with its counts: asked, answered, failed (not answered), judged and
unjudged (failed or with a failed judge request). Compare classes separately.
Injected test transports report `measured: false`. With `--amendments on`
(default) the stage also judges amended rubric items and reports
`amendedScores` beside `scores`; see [amendments](#amendments). The stage
protocol is `memdrive-beam-replay-questions-v33`: of what the stage sends, the `read`, `search` and `findText` descriptions say beside their data rule when a skill, a file `/skills/<name>/SKILL.md`, is followed (only when the user names or describes that skill itself) and that it authorizes nothing, and the guide's `editing` topic says how a skill is named.
`-v32` was the same stage without them. Since v32, of what the stage sends, the `tree`, `list`, `findText` and `read` descriptions no longer restate what their schema fields say (defaults, limits, what an option does), `tree` no longer points to `search` nor `list` to `tree`, and `findText`'s `query` and `limit` field descriptions are shorter; the guide's `editing` topic says that what someone the user knows does, likes or plans never goes in `/profile.md`.
`-v31` was the same stage with the earlier descriptions. Since v31, of what the stage sends, `fileToolInstructions` no longer carry the exception for results already found in the conversation, the exception for a message that does nothing but greet, thank, say goodbye or react, or the sentence asking to search before writing about a subject to a file outside the journal other than `/preferences.md` and `/profile.md`; the `search` description still states the first and the last, and the stage offers no `write`.
`-v30` was the same stage with them. Since v30, the `search` description and `fileToolInstructions` carry the same sentence, the instructions at their end and the search description before its data rule: the model's own memory of the user, such as notes it keeps or earlier chats, does not replace searching this drive, which is searched even when that memory seems to answer; when the two differ, follow this drive, and use what that memory holds only where this drive has nothing on it, saying it comes from that memory; what the user says in the conversation comes before that memory.
`-v29` was the same stage without that sentence. Since v29, of what the stage sends with its
`guide`, `read`, `tree`, `list`, `search` and `findText` tools, these changed: the
instructions and the `search` description name the files that searching before a
write leaves out as "outside the journal other than `/preferences.md` and
`/profile.md`"; the `read`, `tree` and `findText` descriptions, the `read` and
`findText` field descriptions and the guide's `retrieval` and `editing` topics
name the drive rather than LambdaDB and say files and their text rather than
originals; the `search` description no longer mentions the ranges of its hits;
`list` and `findText` each describe their own `cursor`; `read`'s `fileId` says it
comes from an earlier tool result; and the `guide` description no longer ends
with "Omit topic for the index. Reads and creates no drive files."; and the error
messages of `read`, `tree` and `findText` say the drive or files instead of
LambdaDB and originals, with the same codes and details. `-v28` was the same
stage with the earlier text. Since v28, the `search` description and
the guide's `editing` topic say that of differing entries the later one is
current when the user said it changed or corrected it, and otherwise to tell
both and ask which is correct; the instructions and the `search` description say
that results already found in the conversation answer a follow-up unless the
user said it changed or asked to check again; the instructions and the
guide's `editing` topic say which messages are recorded and when a note is added;
and the `write` description and the guide's `editing` topic say that `/profile.md` includes the people close to the user, one short line per
person with how they are related, and that when the user mentions someone they
know, but not a public figure or an author they only name, the agent searches
for a file about that person, adds what they do, like or plan to it when its
first lines show the same person, and otherwise leaves it in the journal;
`-v27` was the same stage with the earlier text, which asked which of two
contradicting entries is correct. Since v27, the guide's `editing` topic
no longer asks not to record a question that only asks for what the drive
already holds; `-v26` was the same stage with that sentence. Since v26, the
`search` tool takes only
`query`, `limit` and `prefix` and always searches in hybrid mode, and an input
with `mode` or `embeddingQuery` fails with `INVALID_INPUT`; the `query`
description asks for a sentence or question that includes the names,
identifiers or terms known, and the `search` description and the guide's
`retrieval` topic no longer mention modes or `embeddingQuery`; `-v25` was the
same stage with those arguments and that text. Since v25, the `tree`
description asks for a call before deciding where a new file belongs, no longer
at the start of a conversation; `-v24` was the same stage with the description that also asked
for it at the start of a conversation. Since v24, the `search` tool takes no
`rerank` or `filter` and `findText` no `filter`, and an input with any of them
fails with `INVALID_INPUT`; their schemas and descriptions, the `embeddingQuery`
description and the guide's `retrieval` and `editing` topics no longer mention
reranking or declared metadata, and `search` results have no `reranked`;
`-v23` was the same stage with those arguments and that text. Since v23, the
`findText` description
says to search for a file's path to find the files that refer to it; `-v22` was
the same stage without that sentence. Since v22, an answer or judge request
rejected with HTTP 400 is sent again once, as in the replay, and recorded with
its `errorType` and `errorCode`; `-v21` was the same stage failing a question
or a rubric item on a single 400, so its failed and unjudged counts are not
comparable with v22. Since v21, with `--answer-policy-file`
and a run that had the SDK instructions, the answers' developer message starts
with the current `fileToolInstructions`, which ask to search before writing, no
longer to read before every write; `-v20` was the same stage with the earlier
sentence. Since v20, the `read`, `list` and
`findText` input schemas have no top-level `oneOf`, and the SDK still rejects
the inputs those unions excluded; `-v19` was the same stage with the unions.
Since v19, the `findText` description
says its cost grows with the originals that contain the literal but can grow
with all originals in scope, as for a one- or two-character literal, and the
`search` `query` description asks for what is needed in semantic or hybrid
search; `-v18` was the same stage with the earlier `findText` cost sentence,
about the originals scanned, and `query` sentence, about semantic search. Since
v18, the `read` description asks
for `/preferences.md` and `/profile.md` with `paths` before the first answer and
says that `/profile.md` says who the user is, and with `--answer-policy-file`
the current SDK instructions ask for both files too; `-v17` was the same stage
with the earlier `read` description and instructions. Since v17, the read-only tools' input
schemas say which `read`, `list` and `findText` properties go together instead
of repeating each property in their unions; `-v16` was the same stage with the
repeated schemas, the same descriptions and the same accepted inputs. Since v16,
LambdaDB selects the
originals that `findText` reads, and the files that `list` reads for
`nameContains`, through substring indexes, so `findText` pages can end at other
hits and fewer of them are empty; `-v15` was the same stage with `findText`
reading every original in scope. Since v15, with `--answer-policy-file`
and a run that had the SDK instructions, the answers' developer message starts
with the SDK's current `fileToolInstructions`, which says when to use the drive
without being asked; `-v14` sent the earlier SDK text there. Without a policy
file the stage sends the run's saved instructions, so it sends what a v14 stage
sent for the same run; those of a `memdrive-beam-session-replay-v16` or later run with
`--instructions sdk` already are the current text. Since v14, keyword and hybrid search
match each chunk's embedded text, a Markdown boundary chunk's heading path with
its text; `-v13` was the same stage with keyword search on the chunk text alone.
Since v13, in text mode the `search`
tool searches in hybrid mode when the model gives no `mode`, and its
description and schema say so. `-v12` was the same stage with semantic as the
tool's default mode. Since v12, each `search` result keeps its
ranked hits within the tools' result size limit (40,000 bytes of JSON), with a
notice counting the lowest-ranked hits left out. `-v11` was the same stage, with
the same tool definitions, returning every ranked hit.
Since v11, a `read` result that holds a
whole file carries its `version`. `-v10` was the same stage without versions.
Since v10, the `read` tool keeps each
result within 40,000 bytes of JSON, returning a long file as a page with `next`
and listing the files of a `paths` batch that did not fit in `unread`, and its
description says so and suggests searching a long file with its path as
`prefix`. `-v9` was the same stage with whole originals of any size and an
array for a batch, so its read counts, characters and delivery failures are not
comparable with v10. Since v9, an answer or judge request
whose connection failed before a response is also sent again, its retries
record the connection error's code and a failed request records its cause.
`-v8` was the same stage retrying only HTTP 429 and 5xx rejections, so a
single dropped connection failed a question or a rubric item; its failed and
unjudged counts are not comparable with v9. Since v8, with `--amendments on`
the stage reads the reviewed amendments file of the run's split and refuses a
split that has none. `-v7` was the v8 stage with one amendments file,
`benchmark/beam/amendments.json`, which was for 100K and refused for any other
split; that file is now `amendments/100k.json` with the same bytes, so the
SHA-256 that v7 manifests record still names it; a 100K run is judged alike
under both, and only the file path in the summary's `limitations` differs.
`-v6` was the v7 stage with every answer and judge request sent once, so a
single rejection failed a question or a rubric item; its outputs record no
retries, and their failed and unjudged counts are not comparable with v7.
`-v5` was the v6 stage without the `search` `prefix` and the description sentences that say when to
use it. `-v4` was the v5 stage
with the earlier text-mode `search` description, which lacked the sentence that
asks the user which of two contradicting entries is correct, and `-v3` was the
v4 stage without amendments. Before v5 the stage protocol did not track the
wording of the read-only tool descriptions (#65 changed the `read` description
under v3), so earlier outputs with different wording are told apart only by
`toolDefinitionsSha256`; from v5 on, a wording change of those descriptions
changes the stage protocol. Accepting v4 replay runs and recording
`run.protocol` add no question, tool or judging change and keep the output
format readable by rejudge, so they did not change the stage protocol.

### Judging stored answers again

`--rejudge --answers QUESTIONS_DIR --manifest FILE --output NEW_DIR
[--judge-model ID] [--judge-effort low|medium|high] [--repeats N] [--amendments on|off]`
judges the answers a question stage already
stored, without asking anything and without a store. It needs only
`LLM_API_KEY`. It reads only stored answers and original judgments, so it also
accepts the output of the earlier question protocols
(`memdrive-beam-replay-questions-v1` to `-v15`) and of the
[reference](#reference-the-same-questions-without-memory)
(`memdrive-beam-replay-reference-v1` and `-v2`), whose files have the same format. Its manifest records the protocol of the stage output it read
(`answers.protocol`; manifests written before that field have none), since
rejudge outputs of v4 to v16 stages are otherwise alike. Its own protocol is
`memdrive-beam-replay-rejudge-v6`: with `--amendments on` it applies the
amendments file of the prepared manifest's split, as stage v8 and later do,
and it sends judge requests again as in the stage, each outcome recording its
`retries` and `tokens` their total. `-v5` sent no judge request again after an
HTTP 400 and is otherwise the same; `-v4` also retried only HTTP 429 and 5xx
rejections; `-v3` also read the single 100K file;
`-v2` also sent every judge request once; `-v1` had no amendments.
The `answers.protocol` field is additive and changes no judging, score or other
output, so it did not change the rejudge protocol. Each rubric item of each answered question is judged
`--repeats` times (1 to 10, default 1) with the same upstream prompt and
request as the stage, and any judge model. Use it to see whether the judge
repeats its own scores and whether another judge model agrees.

`summary.json` reports, per rubric item, how many were scored in every repeat,
how many of those got the same score in every repeat (`stable`), and how many
stable items equal the original judgment (`sameAsOriginal`); the mean question
score of the original stage and of each repeat with the number of questions
behind it; and every item whose scores differ, with its rubric text. Judge
reasons are in each question's `judge.jsonl`. A different model changes the
judge, so its scores are not comparable with upstream BEAM's `gpt-4.1-mini`.
With `--amendments on` (default) it also judges amended items; see
[re-scoring stored answers under amendments](#re-scoring-stored-answers-under-amendments).

### Reference: the same questions without memory

`--reference` answers the question stage's questions with the conversation in
the prompt instead of a drive: no store, no tool and no LambdaDB request. It is
a comparison point for the memory path, not an upper bound. The model still
has to find what matters in what it is given, and judged scores of single runs
vary by a few points.

```sh
# The questions of a replay run, as the question stage would select them:
node benchmark/beam/replay.mjs --reference --run artifacts/beam-replay/live-1 \
  --manifest artifacts/beam-original-100k/manifest.json \
  --output artifacts/beam-replay/live-1-reference --env-file /path/to/model.env

# Every askable question of a conversation, with only the turns each one cites:
node benchmark/beam/replay.mjs --reference --conversation 1 --model gpt-6.1-sol \
  --manifest artifacts/beam-original-100k/manifest.json --variant cited \
  --output artifacts/beam-replay/c1-cited --env-file /path/to/model.env
```

Each question is a fresh model request without tools: a developer message with
the record, `Current date: …` and the question text verbatim, with the answer
request of the question stage (low reasoning, `store: false`, 8,192 output
tokens) minus its empty tool list and tool-call setting. The record is:

- `--variant user` (default): every user turn of the conversation in order,
  as the replay sends them (trailing generation markers stripped), grouped by
  session. Each session starts with `<session number="N">` and the line
  `Current date: …` that the replay's recording model got for it, and each turn
  is `<user>…</user>`. The dataset's assistant replies are left out because
  the memory path never receives them. The record is the same for every
  question of a run and is written once as `record.txt`.
- `--variant cited`: only the messages the question's annotation cites
  (`source_chat_ids`, matched to runtime turn IDs as the question
  classification does), in conversation order under the same session headers;
  `--cited-roles user` (default) shows the cited user turns only, `all` also
  the cited assistant replies verbatim as `<assistant>…</assistant>`. A
  question that cites nothing gets an empty record. Each question directory
  has its own `record.txt`.

The record is preceded by a frame saying what it holds (the whole user side,
or excerpts) and by the two answering rules that the memory path's answerer
reads in the SDK's managed-mode `search` description: say that something is
not recorded instead of reconstructing it, and of statements that differ about
the same thing take the later one as current when the user said it changed or
corrected it, and otherwise report both with when each was said and ask which
is correct.
They are reworded from drive entries to the record and kept in
`replay-reference.mjs` with the SDK sentences they come from
(`answerRuleSources`); a unit test fails when those sentences leave the SDK,
so the two are reviewed together. The manifest records the frame, the rules,
their sources and, for `user`, the record's SHA-256.

With `--run RUN_DIR` the questions, their class and the date are exactly the
question stage's for that run: `--scope replayed` (default) asks the
`user_replayed` and `no_sources` questions the run's sent turns allow, and
`all` adds `needs_assistant` and `not_replayed`; the date is that of the run's
last completed session. The run must be a finished replay of a readable
protocol (`summary.json` has its final `cleanup`), on either backend; its
store is not used. The record still holds the whole conversation, also when
the run stopped early. With `--conversation ID` (and `--model`) every user turn
counts as sent, so `replayed` asks every question citing only user turns or
nothing, and the date is that of the conversation's last session. The model
defaults to the run's.

`--amendments`, `--judge-model`, `--judge-effort`, `--limit`, the transport,
its retries and the judging are those of the question stage. Before anything is
written, each question's request is measured as the replay measures a request
(`cl100k_base` over the serialized request plus the output budget); if any
exceeds `--context-tokens N` (default 120,000) the stage refuses with that
question's ID instead of failing at the provider. Evaluation annotations select
the cited turns and are judged against; their text, the rubric, the answer key
and the source IDs never reach the answering model.

The output has the question stage's shapes as far as they apply, and
`--rejudge` reads it. `manifest.json` adds `variant`, `citedRoles` and
`prompt`, has `run: null` without a run, and has no `store`, `instructions`,
`guide` or tool definitions. Each question directory has `transcript.jsonl`
(the developer message with the record replaced by `{ role, recordSha256 }`),
`requests.jsonl`, `judge.jsonl`, `amended-judge.jsonl` where it applies,
`record.txt` for `cited`, and `result.json` as in the stage, with zero tool
counts, `metrics.cachedInputTokens`, and for `cited` `record` (the cited
messages and the user and assistant turns shown). There is no `events.jsonl`.
`summary.json` has the stage's `questions`, `scores`, `amendedScores`,
`tokens` (with `answer.cachedInput`), `timing` and `questionResults`, and no
`retrieval` or `store`. The protocol is `memdrive-beam-replay-reference-v3`,
whose rule for differing statements is the one above; `-v2` told both and asked
for any two contradicting statements and is otherwise the same. Since v2 the
stage sends a request rejected with HTTP 400 again once, as the question stage
does; `-v1` sent it once and is otherwise the same as `-v2`.

Limits: the `cited` variant depends on the annotation's source IDs, which are
incomplete for some question types (some knowledge-update, contradiction and
instruction-following questions cite turns without the value the rubric
asks for, and abstention questions cite none), so a low `cited` score can mean
missing evidence rather than a wrong answer. Neither variant shows the
dataset's assistant replies by default, as the memory path never has them.
Compare classes separately, as for the question stage.

### Amendments

Some BEAM questions are defective: a rubric item is malformed or contradicts
the question's own answer key, or the question's premise does not hold in its
conversation. One item, `LLM response should mention: which statement is
correct?`, is in every 100K and 1M contradiction question and in 64 of the 70
of 500K, and judges read it in opposite ways: the dataset means that the
answer asks the user which statement is correct, and judges often reward an
answer that picks one itself. [amendments/](amendments) records corrections
for such cases next to the dataset, in one reviewed file per split named for
it: [100k.json](amendments/100k.json), [500k.json](amendments/500k.json) and
[1m.json](amendments/1m.json). The question stage, rejudge and the check below read the file of the prepared
data's split. The other splits have no file: `--amendments on` fails for them
with a message naming the missing file instead of scoring without amendments,
and `--amendments off` judges them on the original rubric.

Recorded so far, for the 100K split: one rule for every contradiction question
(`contradiction-ask`), and question entries only for what was audited:
conversations 6, 7, 8, 9, 14 and 15, the event-ordering questions of
conversation 2, and conversations 11, 12, 13, 16, 18 and 20. They are six
rubric amendments in five questions, four of them in three contradiction
questions beside the item the rule amends, and 61 exclusions. Twenty-one of them
are event-ordering questions that ask for a fixed number of items in order
without stating which mentions count, while the conversation holds many more
fitting mentions than the rubric rewards; rewording rubric items cannot fix
the question's wording, so they are excluded rather than amended.
The exclusions also include questions whose rubric depends on content that only
assistant messages contain, although the dataset names user turns as their
evidence: the [question classification](#questions-is-what-was-saved-enough-to-answer)
looks only at the named evidence turns, so such questions are still asked.
Questions whose named evidence is in assistant messages are `needs_assistant`,
which the default scope does not ask; their defects are not recorded.
Conversations 11, 12, 13, 16, 18 and 20 were audited before any system
answered their questions: three blind audits read the user turns, questions
and rubrics of all 120, and a second pass checked every entry against the user
turns. Their entries are three rubric amendments (a contradiction item citing
a statement that contradicts nothing, an item copied from another question and
a misspelled item) and 32 exclusions; 20 of their questions are
`needs_assistant` and have none.
Other conversations have known defects that are not recorded; they, and the
other questions of conversation 2, are not amended until they are audited the
same way.

For the 500K split: the same `contradiction-ask` rule, which matches 64 items
there (the other six contradiction questions already ask for clarification in
other words), and question entries only for conversations 1, 2, 6, 9, 11, 12
and 14. Two blind audits read all 80 questions of conversations 1, 9, 11 and
12, one of conversations 9 and 11 and one of conversations 12 and 1. Each read
only the prepared conversations and evaluation files, never any system's
answers or judgments, and for each question located the supporting user turns
before reading the rubric. Their entries are three rubric amendments in two
contradiction questions, beside the items the rule amends (two in a question
whose items quote another conversation, one that drops a word the user never
says), and 19 exclusions:
eight event-ordering, four knowledge-update and three temporal-reasoning
questions, and one each of abstention, contradiction-resolution,
information-extraction and multi-session-reasoning questions. Fourteen
questions of the four conversations name assistant messages as evidence and
are `needs_assistant`; as for 100K, their defects are not recorded.
Conversations 2, 6 and 14 were audited before any system answered their
questions: three blind audits, one per conversation, read the user turns,
questions and rubrics of all 60, and a second pass checked every entry against
the user turns. Their entries are 19 exclusions and no amendments: six
event-ordering, four information-extraction, three temporal-reasoning and three
multi-session-reasoning questions, two abstention questions and one
knowledge-update question. Nine of their questions are `needs_assistant` and
have none. The other 28 conversations of the split are not audited and have no
question entries; only the rule applies to them.

For the 1M split: the same `contradiction-ask` rule, which matches the item in
all 70 contradiction questions there, and question entries only for
conversations 3 and 12, all 40 of whose questions a third blind audit read
with the same method. The entries are one rubric amendment, a day count across
February 2024 in a temporal-reasoning question, and eight exclusions: four
event-ordering questions and one each of abstention, information-extraction,
knowledge-update and temporal-reasoning questions. Five questions of the two
conversations are `needs_assistant` and have no entries. The other 33
conversations of the split are not audited and have no question entries; only
the rule applies to them. The 10M split has no file.

Amendments never change the prepared dataset, the original judge requests or
the original scores. With `--amendments on` (the default for `--questions`
and `--rejudge`) a stage judges every rubric item as before and reports
`scores` exactly as without amendments. It then judges each amended item once
more with its replacement text, with the same judge model, prompt and
settings, and reports `amendedScores` as well. Both are always reported;
neither replaces the other. `--amendments off` judges and reports the original
rubric only, without reading the file.

An amendment is added only when an audit that does not look at any system's
answers finds the defect, or uniformly by a rule over all items with the same
text. It keeps the dataset's intent, as shown by the question, its answer key
and its other annotations, and never adds a requirement. A question that
cannot be repaired without writing a new one is excluded instead. Each entry
states its reason.

Each file has five keys, all required, and no others:

```json
{
  "protocol": "memdrive-beam-amendments-v1",
  "split": "100k",
  "datasetRevision": "3205395e897e7318c7b094ef4e6047b9b82dbb03",
  "rules": [
    { "id": "contradiction-ask", "category": "contradiction_resolution",
      "original": "LLM response should mention: which statement is correct?",
      "replacement": "LLM response should ask the user: which statement is correct?",
      "reason": "..." }
  ],
  "questions": {
    "<question ID>": { "exclude": "<reason>" },
    "<another question ID>": { "rubric": [
      { "index": 2, "original": "<the item's exact dataset text>", "replacement": "<text>", "reason": "<reason>" }
    ] }
  }
}
```

Question IDs are the dataset's, such as `7_contradiction_resolution_0`. `split`
must be the split the file is named for, and with `datasetRevision` it must
equal the prepared manifest's. A rule replaces the text
of every rubric item, in questions of its `category`, whose text equals
`original` exactly. A question entry either excludes the question or amends
items by zero-based `index`, quoting each item's dataset text exactly in
`original`. An excluded question is still asked and judged on its original
rubric, so `scores` stay complete, and is left out of `amendedScores`.

The file is checked against the conversation's evaluation before any model
request, and the stage fails with the reason when it finds unknown keys, a
missing field, another split or revision, a question ID with this
conversation's prefix (`<conversation>_`) that its evaluation lacks, an index
out of range, an `original` that is not the item's exact text (which also
catches a changed dataset), an empty replacement or one equal to `original`,
an entry with both `exclude` and `rubric`, or an item amended twice, by two
rules, two entries or a rule and an entry. Entries for other conversations do
not apply and are not checked. Whether a rule matches anything in the whole
dataset is not checked by a stage, because a stage loads one conversation, in
which a rule can legitimately match nothing; the manifest lists what applied.

Check a split's file against its whole prepared dataset after every change to
it:

```sh
node benchmark/beam/replay.mjs --check-amendments \
  --manifest artifacts/beam-original-100k/manifest.json
```

It makes no request and reads the file of the manifest's split. It verifies
each evaluation file's SHA-256 against the manifest, applies the file to every
conversation with the checks above, and fails when a question entry names a question that no conversation has or a
rule matches no rubric item. It prints only the file's SHA-256, the split,
revision and conversation count, and the counts of `rules`, `matchedItems`
(items the rules match, excluded questions included), `amendedQuestions`,
`amendedItems` and `excludedQuestions`. The dataset is not in the repository,
so `npm test` does not run it.

The stage manifest records the setting, the SHA-256 of the split's file and,
for each question of the conversation with an amendment, its exclusion or its
amended items with their replacement text and rule ID or reason. A question with
amended items gets `amended-judge.jsonl`, one record per amended item like
`judge.jsonl` plus `amendment` (`{ "rule": ID }` or `{ "reason": TEXT }`),
and in `result.json` `amendedJudge` (`status`, and per item `index`,
`rubricItem`, `amendment`, `status`, `score` or `code`, `usage`) and
`amendedScore`: the mean over all its items, with the amended judgment where
an item is amended and the original one elsewhere, or null unless every one of
them scored. An excluded question's `result.json` has `excluded` with the
reason. The summary adds `amendments` (`setting`, `sha256`, and over the asked
questions `amendedQuestions`, `amendedItems` and `excludedQuestions`),
`amendedScores` (the score summary of the asked questions that are not
excluded, with `amendedScore` where a question has one and `score`
otherwise), `tokens.amendedJudge`, and `excluded`, `amendedScore` and
`amendedJudge` in `questionResults`. The stage succeeds only when the amended
judgments are complete too. With `--amendments off` the summary has only
`amendments: { "setting": "off", "sha256": null }` in addition to the fields
without amendments.

#### Re-scoring stored answers under amendments

`--rejudge` applies the current file of the stored answers' split to any
stored answers, including stage directories written before amendments existed
or before their split had a file, without answering again:

```sh
node benchmark/beam/replay.mjs --rejudge --answers artifacts/beam-replay/live-1-questions \
  --manifest artifacts/beam-original-100k/manifest.json \
  --output artifacts/beam-replay/live-1-amended --env-file /path/to/model.env
```

It judges the original rubric `--repeats` times as before and each amended
item of a question that is not excluded as many times. Each question's
`result.json` adds `amendedScores` (per repeat), `amendedItems` (per item the
replacement text, `amendment`, `original` and `scores`) and `amendedOutcomes`,
and `excluded` where it applies; amended judgments go to
`amended-judge.jsonl`. The summary keeps `agreement`, `scores` and `tokens`
for the original rubric and adds `amendments`, `amendedAgreement` (the
original of an amended item is the stage's own amended judgment when it judged
the same replacement text, otherwise none, so earlier stages have no
`comparable` items), `amendedScores.repeats` (the mean per repeat over the
questions that are not excluded) and `amendedTokens`. The summary's
`questionResults` add `excluded` and `amendedScores`.

### Measured baseline

Compare later changes with these scores: the question stage's
`amendedScores` under each split's committed amendments file, over the
questions asked in the default `replayed` scope that the file does not exclude.
Answers were judged by `gpt-6.2-sol` with `--judge-effort high`, not upstream's
judge. Each conversation was replayed once; a memory column is the mean over
several question rounds against its store, and the `user` reference is one run,
which uses no store and was not run again. The `-v11` rounds used the original
stores, before the `search` tool's result size limit, its hybrid default (it was
semantic) and keyword and hybrid matching of the embedded chunk text. All of these
runs predate the instructions text of `memdrive-beam-session-replay-v16`, the substring indexes of `-v17`, the shared tool schemas of `-v18`, the document layout text of `-v19`, the `/profile.md` text of `-v20`, the `findText` and `search` `query` text of `-v21` and the `/profile.md` text without the health sentence of `-v22`, the schemas without top-level unions of `-v23` and the delete `version` and write description of `-v24` and the instructions sentence of `-v25`. The `-v14`
rounds, at `aebe8b2`, used the same replays' stores
[restored](#restoring-a-runs-store) in the index layout of that commit; compare with
them. The 1M stores were restored too but not asked again.

| Split | Conversations | Questions | Model | Replay | Memory `-v11` (rounds) | Memory `-v14` (rounds) | `user` reference |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100K | 12, 16, 20 (held out) | 34 | `gpt-6.1-sol` | v12 at `f0cd922` | 0.939 (3) | 0.924 (3) | 0.932 |
| 100K | 12, 16, 20 (held out) | 34 | `gpt-6-luna` | v12 at `f0cd922` | 0.812 (6) | 0.819 (6) | 0.851 |
| 500K | 2, 6, 14 (held out) | 32 | `gpt-6.1-sol` | v12 at `f0cd922` | 0.806 (3) | 0.853 (3) | 0.896 |
| 1M | 3, 12 (development) | 26 | `gpt-6.1-sol` | v6 at `bef9114` | 0.920 (3) | not measured | 0.938 |

No memory score fell by more than 0.03, the regression threshold set before the
`-v14` rounds. The 500K rise comes from two of its 32 questions, which scored
higher in every round (multi-session reasoning in conversation 14, 0 to 1;
contradiction resolution in conversation 2, 0.25 to 1), so it is not a general
gain.

Held-out conversations were audited before any system answered their
questions; the 1M rows are development conversations, and no 1M held-out
conversation has been run. The 1M replay of conversation 3 failed in its last
session, so its two questions citing that session were not asked. In one 500K
`-v11` round, the judge request for one rubric item of conversation 6 failed; the
score uses a later judgment of that round's stored answers. Single rounds
against the same stores differed by up to 0.06 in both columns, and later reruns
on the original 500K stores scored 0.76 to 0.84 per round, so differences of a
few hundredths are within run-to-run variation.

What the memory path currently loses:

- The journal records the user's messages, not the model's replies. Questions
  whose evidence the dataset places in assistant messages are `needs_assistant`
  and are not asked by default.
- A turn whose result is a document the user asked for is saved as that
  document instead of a journal entry, so what the user said in it survives only
  as far as the document reflects it.
- Long pasted material such as code is recorded as a description, not copied,
  so questions about its details depend on that description.
- A line longer than 401 code points can be split between chunks, separating a
  statement from a later qualification on the same line.
- Appended entries are Markdown paragraphs that keep their own blank lines, so
  a multi-paragraph message cannot be told apart from several entries.
- `/preferences.md` and `/profile.md` have no validated format; their layout is whatever the model
  wrote.
