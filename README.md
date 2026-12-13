# MemDrive

> **This repository is no longer developed.** In December 2026 the SDK, its file
> tools and its benchmarks moved into the repository of the MemDrive MCP server,
> which is private and was the SDK's only consumer. `@functional-systems/memdrive`
> is no longer updated: `0.1.0` is the last stable version and `0.1.1-dev.149`,
> built from commit `4098bb4`, the last development version. This repository
> stays available for its history, including the benchmark records under
> [`benchmark/`](benchmark/). The rest of this document describes the SDK as of
> that commit.

TypeScript file SDK backed by LambdaDB. MemDrive accepts an initialized LambdaDB client. The application owns connection credentials and transport.

The package is `@functional-systems/memdrive`, licensed under Apache-2.0. It supports ESM, CommonJS and TypeScript consumers on Node.js 22 or later.

MemDrive pins `@functional-systems/lambdadb` `0.16.0` and re-exports its `LambdaDBClient` and `HTTPClient`. Import them from `@functional-systems/memdrive` so the client always matches the SDK; do not install a separate copy of the LambdaDB client for MemDrive.

```ts
import { LambdaDBClient } from '@functional-systems/memdrive';

const client = new LambdaDBClient({ baseUrl, projectName, projectApiKey });
```

MemDrive is a thin file abstraction over LambdaDB primitives. A store is one
LambdaDB collection; main and forks are its branches, and checkpoints are its
tags. It requires LambdaDB with the features supported by client 0.16.0,
including tag creation and branch rollback before a tag's first snapshot is
published, ordered document listing with consistent branch reads, and substring
indexes with `substring` filter clauses. An older
self-hosted deployment can reject these requests or fail response validation
when it omits required fields.
[LambdaDB rollback support](https://github.com/lambdadb/lambdadb/pull/640),
[LambdaDB document listing](https://docs.lambdadb.ai/guides/documents/list-data#sort-and-read-pending-writes),
[LambdaDB substring filters](https://docs.lambdadb.ai/guides/search/substring)


## File stores

Use `@functional-systems/memdrive` to create a text file store and save exact originals. These stores use a dedicated layout and require a fresh collection name.

```ts
import { MemDrive } from '@functional-systems/memdrive';

const drive = await MemDrive.create({
    client, name: 'workspace', metadataSchema: { topic: { type: 'string' } },
});
const file = await drive.write({ // omitted at writes to main
    op: 'create',
    path: '/notes/context.md',
    content: '# Task context\r\n',
    metadata: { topic: 'planning' },
});

const { at: work } = await drive.fork({ name: 'research' }); // { kind: 'fork', name: 'research' }
await drive.write({ at: work, op: 'create', path: '/notes/idea.md', content: 'Only on the fork.' });

const reopened = await MemDrive.open({ client, name: 'workspace' });
const saved = await reopened.read({ fileId: file.fileId }); // main
const onFork = await reopened.read({ at: work, path: '/notes/idea.md' });
await reopened.read({ path: '/notes/idea.md' }); // null: main does not see the fork's write
const { hits, reranked } = await reopened.search({ at: work, query: 'Task context', limit: 5 });
```

`MemDrive.create` and `MemDrive.open` return a drive object for the store. Each
request selects its view with `at`: `{ kind: 'main' }`, `{ kind: 'fork', name }`
or `{ kind: 'checkpoint', name }`, and for reads also `{ kind: 'latest' }` or
`{ kind: 'latest', fork: name }`, the latest checkpoint of main or a fork (see
[Read the latest checkpoint](#read-the-latest-checkpoint)). Omitting `at` selects main. Main and forks are
writable LambdaDB branches; a checkpoint is a read-only LambdaDB tag. `tree`,
`list`, `read`, `search` and `findText` on main and forks use consistent branch
reads, so they see a write as soon as it succeeds. Results that identify a view, such as range pages, created forks and
checkpoints and continuations, always carry an explicit `at`, including
`{ kind: 'main' }`.

The drive object keeps only the store's configuration, read once by `create` or
`open` and returned by `describe()` together with the latest checkpoint of main
or a fork (see [Checkpointed writes](#checkpointed-writes)). Every call resolves its `at` and goes to
LambdaDB, so any number of drive objects, clients and processes can use the same
store, and a continuation from one works on another. Apart from the per-branch
queues that order state-changing calls within one process (see
[Concurrent calls](#concurrent-calls)), the SDK keeps no state between calls: no
caches, locks or registries. When a request on a view
fails with a native 404, the SDK checks what is missing and reports
`STORE_NOT_FOUND`, `BRANCH_NOT_FOUND` or `CHECKPOINT_NOT_FOUND` (status 404).

`read` returns the original file or `null` when absent. Content can be empty and the SDK preserves whitespace and line endings. Paths are case-sensitive, absolute and slash-separated. The SDK normalizes every path, path prefix and `list` filename substring it receives to Unicode NFC before validating and using it, so the composed and decomposed spellings of a name, such as a file name taken from macOS, are one path, and the byte limit applies to the NFC form. Prefixes and filename substrings match the NFC form: a fragment that ends inside the decomposed spelling of a name (`/cafe` for `/café`), or holds only combining marks that the name composes, does not match it. A returned path, and a path in error details, is the normalized or stored one and can differ in bytes from the one passed. File content and every other value, such as metadata, search queries, `findText` literals and edit text, are stored and matched as given. Pass `{ at, operations: [...] }` with up to 100 operations to write files in batches. Pass up to 100 distinct paths in `read({ paths })` to read existing files in request order. A store can declare scalar metadata fields with `metadataSchema` and carry collection labels. File writes attach optional `metadata` and record when and by whom each file was created and last modified (see [File attribution](#file-attribution)).

A file that an earlier SDK version stored under a non-NFC path keeps that path: `list` and search return it under that path, `tree` counts it in its stored folders and its `fileId` reaches it, but no path, prefix or filename substring that spells out its non-NFC part matches it, in either spelling. A create or an append at its NFC spelling does not see it and makes a second file beside it; a `read` by the path a listing shows for it returns nothing, or that second file once it exists; and once the second file exists, moving the legacy file to its normalized path fails with `PATH_EXISTS`. Before using this version on a store that may hold such paths, list it and move by `fileId` each file whose `path` differs from `path.normalize('NFC')`: a move stores the NFC path.

`MemDrive.create` sets LambdaDB's native `snapshotRetentionInDays` to its
one-day minimum; there is no retention option. Forks and checkpoints never
expire; they stay until you delete them. Untagged snapshots are not a history
the SDK exposes: keep a version by creating a checkpoint.

`drive.search()` ranks file chunks with semantic retrieval by default; the `search` file tool always uses hybrid retrieval (see below). Choose `mode: 'keyword'` for analyzed terms or `mode: 'hybrid'` for Bayesian lexical and vector fusion. Retrieval never switches modes automatically. The store defaults to LambdaDB's `standard` analyzer and OpenAI's managed `text-embedding-3-small` embeddings. Set `textSearch.analyzers` when creating a store to select other supported analyzers (see below). The default boundary splitter uses paragraph, line, sentence or whitespace boundaries with an 800-code-point cap and embeds Markdown chunks with their heading path; an optional local Docling adapter supports structured text as described below. Each hit carries the stable file ID, path, metadata and a chunk preview. When the chunk's location is verified against the exact original, the hit also includes a UTF-16 `range` that can be passed to JavaScript's `slice`.

Keyword and hybrid search match terms in the text each chunk is embedded with:
for a Markdown boundary chunk its heading path and chunk text, for a Docling chunk
Docling's contextualized text, and otherwise the chunk text; a boundary chunk of
a file under `/journal/` leaves out the file's note lines (see
[Structured text chunking](#structured-text-chunking)). They match through
the store's text analyzers; semantic search does not use them.
`textSearch.analyzers` chooses them when the store is created, and they cannot be changed afterwards: to use others, create a
new store and write the files again. The default, `['standard']`, suits
languages that separate words with spaces, such as English. For another language
give its LambdaDB analyzer, for example `textSearch: { analyzers: ['korean'] }`
(LambdaDB also offers `english`, `japanese`, `chinese`, `cjk` and other language
analyzers); for mixed-language content give several, such as
`['standard', 'korean']`, which LambdaDB applies independently, since it does
not detect languages. In one measurement on the public MIRACL Korean dev set
(213 questions over a pool of 10,000 Korean Wikipedia passages, limit 10;
recorded in the pull request that added this paragraph), semantic search
returned a relevant passage in the top 10 for 93.0% of questions with any
analyzer setting; keyword search did so for 67.6% with `standard` and 92.0%
with `korean`, and hybrid search for 91.1% with `standard` (1.9 points below
semantic), 94.4% with `korean` (1.4 above) and 95.3% with both (2.3 above).

The `search` file tool always searches in hybrid mode with its one `query`, for
both the keyword and the semantic side, while `drive.search()` keeps semantic
as its default and is unchanged: a caller of `drive.search()` chooses the mode
and a separate `embeddingQuery` in code, whereas the tool takes neither from a
model, and a tool input with `mode` or `embeddingQuery` fails with
`INVALID_INPUT`. In a [replay of LongMemEval
questions](https://github.com/lambdadb/memdrive/tree/main/benchmark/longmemeval#hybrid-input-replay-separate-keyword-and-semantic-inputs-without-a-model),
no split of one natural-language query into separate keyword and embedding
inputs, and no single-signal mode, did better than that query used for both
sides beyond the noise. Hybrid search assumes that the
store's analyzers fit its content (see the paragraph above): with `standard` on
Korean, hybrid search returned a relevant passage in the top 10 for 1.9 points
fewer questions than semantic search's 93.0% in that measurement. Analyzers
cannot be changed, so a host whose store's analyzers do not fit its content
creates a new store with fitting analyzers and writes its files again, or
offers the model its own search tool that calls `drive.search()` in semantic
mode.

In one measurement on a private corpus of structured Markdown notes (`standard`
analyzer, limit 10, recorded in the pull request that made keyword search match
the embedded text), hybrid search placed the answer in the top 5 hits for 73.5%
of 68 questions about the content of tables, against 69.1% for semantic search
and 54.4% for hybrid search when keyword search matched the chunk text alone;
for the 143 other questions it did so for 76.9%, against 65.0% and 69.9%.
A follow-up analysis of the same questions (recorded in the pull request that
added this caveat) found that these figures flatter keyword and hybrid search:
all 211 questions were written by a model that was shown each passage together
with its heading path, which favors keyword matching, and hybrid search's lead
over semantic search in the top 5 hits depended on shared wording, with 0 points
for the third of the questions sharing the fewest words with their passage, 10
points for the middle third and 20 points for the third sharing the most. When
other chunks that also answer a question were counted as hits (206 questions
after removing 5 that their passage does not answer), the lead in the top 5 fell
from 9.7 to 5.3 points. The figures are therefore best read as an upper bound on
what hybrid search adds; on questions reworded to avoid a passage's terms the
comparison was inconclusive at this size (69 questions).

Reranking defaults to `false`, independently of the search mode. Set `rerank: true` or an options object to add native model scoring of retrieved candidates, with additional inference cost and latency. It cannot recover evidence outside the retrieved candidate pool. Enabled reranking fails on provider errors unless you pass `rerank: { onFailure: 'returnOriginal' }`; that fallback returns the selected mode's original ranking. The result's `reranked` flag reports whether reranking was applied.

Use semantic search for natural-language meaning or paraphrases, keyword search for focused names, identifiers or terms, and hybrid, which the `search` tool always uses, for both signals. Do not pass a whole conversation as a keyword query. Keyword input is analyzed with query syntax disabled; use `findText` for verified literal occurrences.

```ts
await reopened.search({ query: 'How do we preserve work before editing?' }); // main, semantic, no reranking
await reopened.search({ at: work, query: 'checkpoint conflict', mode: 'keyword' });
await reopened.search({ query: 'How do we preserve work before editing?', rerank: true });
await reopened.search({ at: work, query: 'checkpoint conflict', mode: 'hybrid', rerank: true });
```

An optional `embeddingQuery` supplies separate embedding and enabled reranking input, while hybrid preserves `query` for keyword matching. In keyword mode it requires reranking and is used only for that scoring, without query embedding. Omitting it uses `query` for every active stage.

Pass `prefix` to search only files whose path starts with it. It is a case-sensitive absolute path prefix, validated like `list`'s `prefix`; an invalid one fails with `INVALID_INPUT`. Omitting it, or passing `/`, searches the whole view. LambdaDB applies it in the database before ranking, inside the vector `k` and the lexical arm alike, so results are the view's top results among the files under the prefix, never unscoped hits filtered afterwards. A folder prefix ending in `/` matches the folder's indexed ancestor path exactly; any other prefix, such as `/notes/2026-`, matches with an anchored regular expression on the path in which every ASCII character other than letters and digits is escaped.

```ts
await reopened.search({ query: 'checkpoint conflict', mode: 'hybrid', prefix: '/projects/memdrive/' });
```

Earlier SDK versions defaulted to hybrid retrieval with reranking. Pass `mode: 'hybrid', rerank: true` to request that behavior explicitly. The LongMemEval and BEAM benchmarks explicitly select hybrid and retain their configured reranking policy; their historical scores do not measure the new defaults.


## Concurrent calls

A file is several LambdaDB documents, an original and its chunks, and LambdaDB
has no multi-document transaction or conditional write. Within one process the
SDK therefore runs state-changing calls on one branch one at a time, in call
order:

- `write`, as one operation or a batch, on main or that fork; a checkpointed
  write also creates its checkpoint, moves the branch's latest checkpoint and, on
  failure, restores the branch in the same turn;
- `rollback` of that branch;
- `fork` and `checkpoint` whose source is that branch, so a new fork or
  checkpoint never captures a half-applied write; a checkpoint also becomes the
  branch's latest checkpoint in the same turn;
- `deleteFork` of that fork.

A latest view does not wait either: it reads the branch's latest checkpoint,
which a checkpointed write moves only after its write, tag and alias move
succeeded, so under the conditions in
[Read the latest checkpoint](#read-the-latest-checkpoint) it shows no write in
progress.

The queues are shared by every drive object of the same store in the process; a
store recreated under the same name gets new ones. A queue exists only while it
has pending calls. Calls on different branches run concurrently. Reads (`read`,
`tree`, `list`, `search`, `findText`, `listForks`, `listCheckpoints`, `describe`),
`deleteCheckpoint` and forks or checkpoints taken from a checkpoint never wait. A
call releases its turn when it settles. Aborting a waiting call rejects it with
`ABORTED` before it sends anything. `MemDrive.destroy` waits
for the store's pending state-changing calls in the process before deleting the
collection. It first reads the collection to identify the store; calls made after
that read run after the deletion and fail with `STORE_NOT_FOUND`, while a call made
during the read can still run, succeed and then be deleted with the store.

Because a write runs in its branch's turn, an `update` or `delete` that passes
the `version` of the file it read (see [File versions](#file-versions)) fails
with `FILE_CHANGED` when a write queued through the same copy of the SDK in this
process changed the file after that read, instead of overwriting the change.
Likewise, a change of a file that a write queued before it made read-only fails
with `FILE_READ_ONLY` (see [Read-only files](#read-only-files)).

Separate processes, and separate copies of the SDK in one process (for example
its ESM and CommonJS builds loaded side by side), are not coordinated. Ordering
their writers is the caller's job until LambdaDB offers conditional writes; the
repair paths in [Edit files](#edit-files) cover what racing writers leave behind.
A `version` does not protect against them: another process or SDK copy can
write between the version check and the write. Nor does a read-only attribute:
a write that loaded a file before the attribute was set can change or delete
the file and remove the attribute (see [Read-only files](#read-only-files)).

## What the SDK does not do

MemDrive exposes what LambdaDB supports, as files. It does not add features
LambdaDB lacks; callers build them when they need them.

- **No merge, diff or history.** There is no publication step, change journal
  or version log. A fork's changes reach main only when you write them to main, or
  when you roll main back to a checkpoint of the fork. Keep versions you need as
  checkpoints, and build diffs, merges or change logs in the application.
- **No coordination across processes or locks.** Only state-changing calls
  in one process are ordered (see [Concurrent calls](#concurrent-calls)).
  Writes from separate processes or SDK copies to the same view interleave. The
  original written last decides a file's path, content and metadata, and exact
  `edits` apply to the original read at the start of that write call, so a
  concurrent replacement in between is overwritten; so is an append, which
  reads the original the same way. A `version` is compared with that same read,
  so it does not detect such a replacement either. Racing writers to one file
  can remove each other's chunks: the file stays readable but search may miss it
  until another update of that file (even with unchanged content or only a new
  path) chunks it again. Racing creates, including appends by a path without a
  file, can leave two files at one path; see below.
- **No other cross-call state.** The SDK keeps no caches, fences or
  registries. Retries and the ordering and ownership of a store or view across
  processes are the caller's responsibility.
- **Path uniqueness within one process.** `create` and path changes check the
  destination with a read before writing (`PATH_EXISTS`), and an append by path
  looks its path up before deciding to create. Writes on one branch
  in one process run one at a time, so the check holds there, except right after
  a write that was aborted or failed with an unknown outcome: a request it already
  sent can still be applied after the next write's check. Writers in separate
  processes can both pass it and create two files at the same path.
- **No hidden retries of unknown outcomes.** A write whose outcome is unknown
  fails with `WRITE_UNCONFIRMED`; it may or may not have been applied, and the
  caller inspects the files before retrying. Fork, checkpoint, deletion and
  rollback requests are sent once; an error without an HTTP status may have
  taken effect.
- **Tree folder buckets.** `tree` returns at most 100 folder buckets per call,
  including the prefix and its ancestors.

When LambdaDB adds merge, conditional writes (`if-match`/`if-none-match`), more
facet buckets or point-in-time reads (`asOf`), the SDK can expose or use them.

## Structured text chunking

Stores persist `chunking: { strategy: 'auto' }` by default. Explicit
strategies are `boundary` (the 800-code-point splitter, with the journal rules
below), `none` (one nonblank
chunk), and `docling` (requires the local adapter and a supported format).

The boundary splitter cuts text into exact source spans of at most 800 code
points, except in a journal file, where note lines do not count toward the 800
and a span holds at most 2,400 code points in all (see below). When the text continues past the cap, a span ends at the last paragraph
break (a blank line) in the second half of its 800-code-point window, otherwise
at the last line end there (`\n`, `\r\n` or a lone `\r`), otherwise at the
last sentence end there, otherwise after the last whitespace there, and
otherwise at the cap, which can fall inside a word or between `\r` and `\n`.
Every span but the last therefore has at least 400 code points (in a journal
file, 400 outside note lines, unless the second limit below cuts it), and a line of
at most 401 code points including its line break (`\r\n` counts two), such as
a journal entry, is never split; a longer line can be. A heading or list
introduction followed directly by text, without a blank line, can end a chunk
while its body starts the next one, as a heading followed by a blank line
already could.

In a journal file, whose path starts with `/journal/`, the boundary splitter
sets the note lines of [`record`](#shared-file-tools) entries apart. A note line here
is a line of exactly the shape the tools write: two spaces, `- `, a name of 1 to
64 code points that starts and ends with a character other than whitespace and
has no `→`, control character or line or paragraph separator, then ` →` and
either nothing or a space and a note of 1 to 300 code points without line
breaks; and it must directly follow a line that is neither blank nor itself
such a line, as an entry's note line follows its last `said` line. A note-like
line at the start of the file, after a blank line or after another note line
is ordinary text, so a file of note lines alone is chunked as any other file.
Blank here means holding only spaces and tabs, as for paragraph breaks, so a
`said` line of other Unicode whitespace is not blank. Note lines take no room in
the window: its 800 code points and the floor of its second half count only the
code points outside them, so a chunk holds as many entries as the same journal
without notes would, and where a span ends is chosen by the same preference
order. A span that would end inside a note line, or before one with only spaces,
tabs and line breaks between (for example right before the line break that
precedes it, or between that `\r` and `\n`), ends after the note line instead,
so an entry's note stays in the chunk of the entry's last `said` line and no
span begins with a note line or with only such characters before one. A second
limit bounds the stored text: a span that this rule would make longer than 2,400
code points (three windows), notes included, ends instead at the last paragraph
break, else line end, else sentence end, else whitespace in the second half of a
2,400-code-point window, else at that cap, else at the last line end in that
window, each only where the span would not end inside or before a note line as
above; only a journal whose entries are short beside their notes reaches it,
and typical entries of a few hundred code points with notes under 300 are cut
as by the first limit alone. A journal chunk therefore holds at most 2,400 code
points in practice and more only when no such place exists, which takes a
window without a line end outside note lines. The text that is indexed for
keyword and semantic search is the span without its note lines and their line
breaks (with the heading path, for a Markdown journal file, as below); it
equals the indexed text of the same journal without notes. Because every such
note line follows a counted line that holds more than spaces and tabs, and no
span begins after that line's last such character, a span that holds a note
line always keeps other text; a span left with only spaces, tabs and line
breaks would be indexed with its whole text. The chunk text, its offsets,
search previews, ranges and reranking input stay the exact source span, notes
included. A note's words therefore cannot be reached by keyword or semantic
search, only through its entry's message, through `findText` or by reading the
file; search returns the note with its entry. A journal search hit can carry up
to 2,400 code points, three times a hit of another file: the file tools' default
result limit of 40,000 bytes of JSON then holds at least five full hits of text
of up to three UTF-8 bytes per code point, such as Korean, at least four of any
text without control characters, and the default ten of typical English entries;
the lowest-ranked hits that do not fit are left out with a notice, as before. Files outside `/journal/`,
the `none` strategy and other lines of a journal file are chunked as before.
Under the Docling strategy, or `auto` with a Docling adapter, a journal file is a
Markdown file that Docling chunks, and its note lines are indexed with the rest
of its contextualized text.

For a Markdown path (`.md` or `.markdown`), the text that is embedded for a
boundary chunk starts with the chunk's heading path: the titles of the headings
in force where the chunk's text begins, one per line, then a blank line and the
chunk text. Headings in force are the nearest heading of each level above that
point, without deeper levels that a shallower heading closed; a heading the
chunk itself begins with is not repeated, and a chunk spanning several sections
gets the path at its start. A title is the heading text without its `#` marks
and optional closing `#` sequence (a run of `#` after a space or tab), with
whitespace runs collapsed, cut to its first 100 code points; an escaped closing
`\#` keeps its backslash. Chunks without a heading path, files of other formats
and the `none` strategy embed their text unchanged.

Headings are found by a line scan, not a Markdown parser, in time linear in the
file's length. Lines end at `\r\n`, `\r` or `\n`, as for the splitter. A heading is
an ATX line (`#` to `######` after at most three spaces, followed by a space, a
tab or the line end) outside fenced code blocks (backtick or tilde), HTML
comments and YAML front matter, including its `title`. A comment opens at any
`<!--` on a line outside a fence, unless an odd number of backticks precedes it
on that line, which marks an inline code span; a `<!--` inside a double-backtick
span therefore still opens one. It closes at the next `-->`, on the same line or
a later one, and `<!-->` closes at once. A line that begins inside a comment is
neither a heading nor a fence, text after `-->` on its line is no heading, a
heading's title leaves out comment text, and a stray `-->` changes nothing. An
unclosed fence or comment hides every later heading in the file. A byte-order
mark before the first line is skipped. Setext headings are not recognized, so a section under one
keeps the path of the previous ATX heading. Other HTML blocks are not recognized,
and a line inside them can count as a heading. Indented code blocks are not
recognized either: a heading indented by four or more spaces never counts, but a
`<!--` on such a line opens a comment. Block quote markers are not
removed, so `> # Title` is not a heading. List items are not parsed: a heading or
fence on an indented continuation line of a list item counts as one at the top
level, and an unclosed fence there runs to the end of the file. A file that opens
with a `---` thematic break is read as front matter up to the next `---` or `...`
line, the same rule the Docling path uses.

The chunk text, its offsets, search previews, ranges and reranking input are the
exact source span. Keyword and hybrid search match the embedded text, so heading
words reach both sides of search, and a hit can match on heading words that its
returned text does not contain (see the measurement in
[File stores](#file-stores)). The format is decided by the
path when a file is chunked: a move between a Markdown and a non-Markdown path
keeps the stored chunks, as every move does, until the file is chunked again.

Originals record these chunks as `{ strategy: 'boundary', version: '4' }`.
Version `4` sets journal note lines apart as described above and cuts and
embeds every other file as version `3`, which cuts the same spans as version
`2` and adds the heading path to the embedded text of Markdown chunks. Version `1` did not prefer line ends. Where
`Intl.Segmenter` is available it already ended sentences at line breaks, so it
differed only when a later sentence end in the window lay inside a line and it
cut there; without `Intl.Segmenter` a line break counted only as whitespace,
after sentence ends. Version `1` to `3` chunks stay readable and searchable. A
file is chunked again, under version `4`, when a write changes its content or
metadata or when an update finds its chunks missing, including a move; a move
with its chunks present, or an update that resends the stored content and
metadata, keeps the chunks and their version. A journal file written before
version `4` therefore keeps chunks that count and index its note lines until a
write changes it: each `record` appends to the day's file and chunks that file
again, so an existing store's journal mixes version `4` files for the days
written since and older files for earlier days, and a move into or out of
`/journal/` with the chunks present keeps them as they were cut. Docling's front matter and
heading-only fallbacks use the same splitter under the adapter's identity and
embed their text unchanged.

For structured text in Node.js, install the optional pinned adapter dependency
and provide a local Hugging Face `tokenizer.json` suitable for your embedding
model. The SDK does not download a tokenizer or invoke an LLM for chunking.

```sh
npm install docling.rs@2.85.0
```

```ts
import { createDoclingChunker } from '@functional-systems/memdrive/docling';

const chunker = await createDoclingChunker({
    tokenizer: './tokenizer.json', maxTokens: 256, mergePeers: true,
});
const drive = await MemDrive.create({
    client, name: 'structured-workspace', chunking: { strategy: 'auto' }, chunker,
});
await drive.write({ op: 'create', path: '/notes/context.md', content: '# Context\n\nExact original text.' });
// Supply the same adapter when reopening for structured writes.
await MemDrive.open({ client, name: 'structured-workspace', chunker });
```

`auto` uses Docling Hybrid for recognized Markdown, HTML, CSV, AsciiDoc, LaTeX
and XML paths when an adapter is supplied. HTML/XML signatures also identify
otherwise unnamed formats. Plain text and ambiguous inputs such as JSON and
YAML use boundary splitting. Without an adapter, `auto` uses boundary splitting.
An explicitly requested `docling` store cannot be created or written without
an adapter (`CHUNKER_UNAVAILABLE`); unsupported formats return
`UNSUPPORTED_FORMAT`. Parser failures are surfaced, not silently retried through
a different splitter. `maxTokens` accepts 16–8192 and defaults to 256;
`mergePeers` defaults to true.

The exact original input string, whitespace and line endings
remain unchanged. Chunk previews contain rendered body text, while managed
embeddings and keyword matching use Docling's contextualized text, including
structural context.
A chunk has a source range only if its text occurs exactly once in the original.
Rendered tables and repeated passages can therefore have no range. Markdown YAML
front matter remains searchable as exact source chunks; heading-only documents
fall back to exact source chunks if Docling emits no body. This is text-file
chunking, not a binary PDF or image ingestion API.

Each original records the resolved strategy and adapter identity, including
tokenizer hash and options. Moving a file reuses its stored chunks and vectors
without rerunning the parser; forks, checkpoints and rollback copy them natively.
Replacing content or updating metadata runs the configured splitter again.
Reads, searches, forks, checkpoints and rollback work on a drive opened without
a local adapter. A changed tokenizer file requires explicitly creating a new
adapter. Each drive object uses the adapter passed to the `create` or `open`
call that returned it.

The package root works without `docling.rs`; only the `/docling` subpath
loads it.

## Read a bounded text range

```ts
let page = await drive.read({ at: work, path: '/notes/plan.md', startLine: 10, endLine: 30, maxChars: 4000 });
while (page) {
    console.log(page.content, page.range, page.totalLines);
    if (!page.next) break;
    page = await drive.read(page.next); // next includes at
}
```

Line numbers are one-based and inclusive. CRLF, LF and lone CR each end one line;
a trailing line ending starts an empty final line, and an empty file has one line.
The original text and line endings are preserved. An omitted end selects through
EOF; an end beyond EOF is clamped, while a start beyond EOF is invalid.

Adding `startLine`, `endLine` or `maxChars` selects a range response with the file
identity, bounded `content`, `at`, `totalLines`, `revision` and `range`. The range
contains inclusive line numbers and half-open UTF-16 `start`/`end` offsets into
the original. `maxChars` bounds content to 2–64000 UTF-16 code units (default 16000 for range
requests). Pages never split a surrogate pair or CRLF and can continue within a
long line. The bound applies to content, not serialized metadata or JSON overhead.

Pass the returned `next` request unchanged to continue on the same view. It contains
that view's `at`, the file ID, bounds, offset and fingerprint of the original path, content and
metadata. A changed original returns `READ_VERSION_CHANGED`; restart without
offset/revision. This detects changes rather than retaining a working snapshot.
Missing files return `null`. `paths` batches do not support ranges. Requests without range fields still return full originals with
the existing shape; only the `read` file tool limits the size of its results
(see [Shared file tools](#shared-file-tools)). Range reads fetch the full
original from LambdaDB, so they
bound application/model output rather than database transfer size.

## Find literal text in originals

Use `findText` to locate exact substrings in the original file text. It applies Unicode simple case folding and preserves the original spelling, punctuation, and whitespace in each hit. It matches overlapping occurrences and substrings that cross indexing chunk boundaries. Simple case folding does not normalize text or expand characters such as `ß` to `ss`.

LambdaDB folds case by Unicode 16.0.0, and the SDK's own match by the Unicode version of the JavaScript runtime. On a runtime with a later version, such as Node.js 24.15 with Unicode 17.0, a match that depends on a case pair added after 16.0.0 (25 Beria Erfe pairs and 3 Latin Extended-D pairs in Unicode 17.0) is not found, because LambdaDB does not select the file; an exact-case occurrence is still found. On a runtime with an earlier version, the SDK's match is narrower than LambdaDB's selection and decides alone, as before the index.

```ts
let page = await reopened.findText({
    at: work,
    query: 'task context',
    prefix: '/notes/',
    filter: { field: 'metadata.topic', op: 'eq', value: 'planning' },
    limit: 20,
});
for (;;) {
    for (const hit of page.hits) console.log(hit.path, hit.range, hit.context.content);
    if (!page.next) break;
    page = await reopened.findText(page.next); // { at, cursor }
}
```

Each hit carries the file reference, the original matching text in `content`, and a `range` with half-open UTF-16 `start` and `end` offsets for JavaScript's `slice` plus one-based inclusive `startLine` and `endLine`. Lines are numbered exactly as in ranged `read`, where CRLF, a lone CR and LF each end a line. `endLine` is the line holding the match's last unit, so a match ending with a line break ends on the line that break terminates. Pass `startLine` and `endLine` with the hit's `fileId` to `read` to retrieve the lines containing the match. Its `context` carries an excerpt and the excerpt's corresponding range. The excerpt includes up to 80 UTF-16 units of surrounding text on each side, extending by one unit if needed to avoid splitting a surrogate pair.

Use a nonempty literal of up to 8192 UTF-8 bytes, including whitespace if needed. The optional prefix is a case-sensitive absolute path prefix. Metadata filters use the same `FileFilter` as `search`. The page limit is 1–100 hits and defaults to 20. The SDK scans the original file records in the selected view in file ID order, reading each page's originals in one batch of as many originals as the page can still take hits, and at least 16, and emits each file's matches in offset order. Original text has a substring index, so LambdaDB selects the originals that contain the literal under simple case folding, with `prefix` and metadata `filter`, and the scan's batches read only those; the SDK then matches each original itself, and that match alone decides hits, offsets, lines and excerpts. The filter only saves reads, and a read without it is the reference: when LambdaDB answers a batch read that carried the filter with HTTP 400, whatever its message, the SDK sends that read once more without it, reads every original in scope as before the index, and returns the same hits; if that read fails too, its error is reported. The expected causes are LambdaDB's budgets (a one- or two-character literal that expands to too many index terms, or too many candidate originals to verify). The SDK decides this for each batch read, and the cost then scales with the number of originals in scope rather than with the number of matches. A page can contain fewer hits than requested, including zero. Forward `next` unchanged until it is absent. It contains the scan's `at` and cursor. Passing a cursor with another `at` (omitted means main) fails with `CURSOR_VIEW_MISMATCH` and leaves the cursor usable. The cursor is a self-contained opaque token: it holds no SDK memory, does not expire by time, and continues on any client of the same store. The SDK revalidates every field and derives the read from the request's `at`. The cursor is bound to the store's generation, and for a fork or checkpoint to that ref's identity, which it rereads on each page. It becomes unavailable when the store is replaced, the fork or checkpoint was deleted or recreated under the same name, or a resumed live file changed or disappeared. Restart a search if the SDK returns `FIND_TEXT_CURSOR_UNAVAILABLE`.

Checkpoint scans return `consistency: 'snapshot'` and read the same tag on every page. Main, fork and latest-view scans return `consistency: 'live'`: they read the branch directly, or the checkpoint the alias names at each page, and the scan excludes file IDs above the upper bound observed on its first page. An edit or insertion ahead of the cursor can appear in later pages and a change behind it may be missed. A resumed file that changes or disappears invalidates the cursor. Pages are not serialized with writes.

## Filter search by metadata

Pass `filter` to search. The filter limits retrieval candidates before ranking. Search applies it to chunks in both lexical and vector retrieval. A `prefix` combines with it in the same way.

```ts
const { hits: planningHits } = await reopened.search({
    at: work,
    query: 'Task context',
    filter: { field: 'metadata.topic', op: 'eq', value: 'planning' },
});
```

Search filters use declared scalar metadata fields with `eq`, `neq`, `in`, and `exists`. Numeric and datetime fields support `gt`, `gte`, `lt`, and `lte`. Combine conditions with nonempty `and` or `or` arrays. Datetimes use the same UTC ISO format with milliseconds as stored metadata. The metadata field must be declared in the store's `metadataSchema`. Use `{ field, op: 'exists', value: false }` to match an omitted field.

## Edit files

```ts
const updated = await drive.write({
    at: work,
    op: 'update',
    fileId: file.fileId,
    newPath: '/archive/context.md',
    edits: [{ oldText: 'Task context', newText: 'Project context' }],
});
await drive.write({ at: work, op: 'delete', fileId: updated.fileId });
```

`write` targets main (when `at` is omitted or `{ kind: 'main' }`) or a fork. A
checkpoint `at` fails with `INVALID_INPUT` before any storage request. A write to
main changes main directly; use a fork when changes should stay separate.

`write` returns each created, updated, moved or appended file as a
`WrittenFile`: the fields of a `list` entry without `content`, plus the
`version` the write stored. Each deletion is `{ fileId }`. A caller that needs
the stored text reads the file.

A file keeps its ID across moves and replacements. Pass `content` to replace the entire original, including with an empty string. Exact edits each require a distinct nonempty `oldText` that occurs exactly once in the current original. Their spans must be disjoint and all are resolved before applying replacements; a mismatch fails with `EDIT_CONFLICT`. Passing `metadata` replaces the user metadata object, and `{}` clears it. Files without metadata omit the field. A move with only `newPath` preserves both content and metadata and updates the existing chunk metadata without submitting document text for re-embedding. A content or metadata replacement creates a new chunk generation and can re-embed unchanged text.

`{ op: 'append', path, content }` or `{ op: 'append', fileId, content }` adds `content` at the end of a file without reading it first, which suits a journal of entries or notes added over time:

```ts
await drive.write({ op: 'append', path: '/journal/2026-03-02.md', content: 'I moved the review to Friday.' });
// Line-oriented text, such as CSV, JSONL or a log, appends by line instead.
await drive.write({ op: 'append', path: '/logs/import.jsonl', content: '{"rows":120}\n', join: 'line' });
```

`join` says how `content` joins the file. Whitespace here means spaces, tabs and line breaks (`\n`, `\r\n` and a lone `\r`); other Unicode spaces and separators, such as a no-break space, a form feed, U+2028, U+2029 or NEL, are ordinary text. With `'paragraph'`, the default, `content` becomes one Markdown block: its line breaks become `\n`, the blank lines at its start (lines of only spaces and tabs) and the whitespace at its end are removed, and its own blank lines, runs of them included, are kept. Content that is only whitespace fails with `INVALID_INPUT`. The existing text keeps everything up to the end of its last line with other text, trailing spaces of that line included; the line breaks and blank lines after it are replaced by one blank line, then come the block and one final `\n`. A new file, or one that holds only whitespace, becomes the block and `\n`, and repeated appends leave exactly one blank line between blocks, never two; a file with `\r\n` line breaks keeps them, and the joins and the block use `\n`, so such a file ends with mixed line breaks. For example, `'line one  '` plus `'block'` gives `'line one  \n\nblock\n'`, and `'a\r\n\r\n'` plus `'b'` gives `'a\n\nb\n'`. The blank line makes the block a paragraph of its own: it does not continue the previous paragraph, and a block that starts with `---` or `===` cannot turn the previous line into a heading; ATX headings such as `## Decision update` are headings either way. With `'line'`, for line-oriented text such as CSV, JSONL or logs, the new content is the existing content, one `\n` when that content is nonempty and does not end with a line break, then `content` unchanged, whitespace included, so content that is only whitespace is stored as given. As in ranged reads and `findText`, `\n`, `\r\n` and a lone `\r` end a line, so by line existing `'a\r'` plus `'b'` gives `'a\rb'`. A paragraph is a block only by its blank lines: content with blank lines of its own is stored as several paragraphs, which a reader cannot tell from several appends.

`content` must be nonempty text, and an append takes no `newPath`, `metadata` or `edits`. By `fileId`, a missing file fails with `FILE_NOT_FOUND`. By path, the SDK looks the path up in the same queue turn: without a file there it creates one with the text the append would add to an empty file, as `create` would; with one file it appends to it; with several it fails with `PATH_AMBIGUOUS`, as `read` does. An append by path can also fail with `FILE_NOT_FOUND` when another process deletes the file between the path lookup and the read of its original. Otherwise an append is a content update: it records the modification, keeps the file's chunking strategy, chunks the whole file again under a new generation and is subject to the same 5 MiB original limit, measured on the stored text. It has no conflict check, since it does not depend on the existing text.

A batch can mix up to 100 `create`, `update`, `append` and `delete` operations and returns results in input order. Duplicate file targets and destination paths fail before any write. An append by path claims its path before the path lookup, so two appends by one path, or an append and a create with the same path, fail with `INVALID_INPUT` ("Destination paths must be distinct within one write.") before any read, whether or not a file exists there. An append by `fileId`, and an append by path that resolves to an existing file, target that file, so another operation on the same file in the batch fails with `INVALID_INPUT` before any write. Destinations must be free or already belong to the same file when checked, so a batch cannot reuse a path vacated by another operation in that batch. Updates to missing files fail with `FILE_NOT_FOUND`. A delete removes the original, which makes the file disappear, and then its chunks; deleting an absent file ID succeeds and removes any chunks an interrupted write left behind.

An application can pass `{ beforeWrite }` as the
second argument to `drive.write` (`WriteOptions`) to check the planned file
changes before any of them is stored. The SDK awaits the callback once per
`write` call, after validation and planning and before the first storage
mutation, with one `PlannedFileWrite`, `{ fileId, before, after }`, per file
the call creates, changes or deletes, in the order of the request's operations,
each file once. `before` and `after` are `{ content, version }` with the file's
exact whole original text: `before` is the stored original, `null` for a new
file (including one an append by path creates), and `after` is the original the
write will store, `null` for a deletion. `version` is the stored revision, or
the one the write will store; it is `null` only for a stored original without a
revision. A deletion of a file that does not exist contributes no entry, so a
call that changes no file passes an empty array.

The call stores exactly the plan the callback was given: it does not plan again
after the callback returns, each file it writes gets the `after` content and
`version` it was shown, and the write result reports that `version`. One
exception involves writers outside this process: a move, or an update that
leaves content and metadata unchanged, changes only the stored original's path,
`readOnly` attribute and version, so if another process or SDK copy replaced the original in
between, its text stays under the planned `version`. No file is
changed by the call unless the callback returns without throwing: if it throws
or rejects, the write sends no mutation, also when checkpointed, and rejects
with the callback's error unchanged. Returning does not mean the write
succeeds. It can still fail with `WRITE_UNCONFIRMED` or apply in part (see
below), and a checkpointed write can fail with `CHECKPOINT_WRITE_FAILED` after
restoring the branch or with `CHECKPOINT_RESTORE_FAILED` (see
[Checkpointed writes](#checkpointed-writes)); a host that records the planned
versions in the callback reconciles them on such errors by reading the files.
`rollback`, which takes only `signal`, and the restore after a failed
checkpointed write do not invoke the callback.

The callback holds the branch's queue turn until it settles, also when the
request is aborted: it is not interrupted, and once it returns the write
rejects with `ABORTED` without sending a mutation. Inside it, do not await a
queued call on the same branch or `MemDrive.destroy` of the store; they wait
for the callback. The file tools' `execute` accepts only `signal`, so a host
using `createFileTools` passes a drive whose `write` adds `beforeWrite`.
Coordinating writes across processes stays with the application.

Within one call, a file becomes visible only after its chunks are written: chunks
go first and the original last, and each request is confirmed with a consistent
branch read before the next. Search ignores chunks whose original is missing or
has another revision. A batch is not a transaction and can apply in parts; error
details identify the stage, the attempted files, the completed file IDs and any
files whose chunks were written without their original. If a request may have
been accepted but the SDK cannot confirm it, the error code is
`WRITE_UNCONFIRMED`. Read the affected files before retrying.

A file counts as completed as soon as its original is written or deleted. After
that, the SDK reads the original back and removes chunks of other generations; if
that cleanup fails, the error has stage `cleanup-chunks` and lists the file in
`completedFileIds`: the change is applied, and only leftover chunks remain, which
search ignores. Repeating a delete, or any update of the file, removes them
again. An update that finds no chunks for a nonempty original, for example after
racing writers in separate processes removed each other's chunks, chunks the
file again instead of failing, so resending an update repairs search for it.

Racing creates from separate processes can leave several files at one path. Updates and deletes by
`fileId` keep working for each of them, and an update that keeps its path is not
checked against other files. Reading that path fails with `PATH_AMBIGUOUS`,
whose details list `{ path, fileIds }`; move or delete the extra files by
`fileId`. A create or move to a path that another file holds fails with
`PATH_EXISTS`.

### File versions

```ts
const current = await drive.read({ at: work, path: '/notes/plan.md' });
const saved = await drive.write({ at: work, op: 'update', fileId: current.fileId, version: current.version,
    content: current.content.replace('Friday', 'Monday') });
// saved.version is the new version: pass it to the next update without reading again.
```

Every original stores a revision, an opaque random ID that each write of the
file replaces: a create, an update of any kind (including a move and an update
that changes nothing) and an append. A read without range options returns it
as `version`, by `fileId`, by path and in a `paths` batch, and every write
result carries the version it stored. Range pages, `list` entries, `search`
hits and `findText` hits carry none; the `revision` of a range page is a
content fingerprint for its continuation, not a version. Reading the version
adds no request.

`update` and `delete` accept an optional `version`, which must be a version
returned by a read or write (`INVALID_INPUT` otherwise). The SDK compares it
with the stored revision of the original it reads in the branch's queue turn,
before planning any change. When they differ, the call fails with
`FILE_CHANGED` and `details: { fileId, path }`, and nothing is written: a batch
fails as a whole and a checkpointed write fails before its checkpoint, like
`EDIT_CONFLICT`. The error does not return the current version: read the file
again and apply the change to its current content, or for a delete decide again
whether to delete it. A version is also checked
alongside exact `edits`. An update of an absent file fails with
`FILE_NOT_FOUND`, as without a version, and a delete of an absent file
succeeds, since the file is gone either way. `append` and `create` take no
version: an append does not depend on the existing text, and a create checks
its path with `PATH_EXISTS`. After a rollback, a file holds the revision it had
at the checkpoint, so a version read before the rolled-back writes matches
again. A fork copies the revisions of its source. The comparison covers only
writes through the same copy of the SDK in this process (see
[Concurrent calls](#concurrent-calls)).

### Read-only files

```ts
const shipped = await drive.write({ op: 'create', path: '/docs/policy.md', content: policy, readOnly: true });
// shipped.readOnly === true; reads and listings show it too.
await drive.write({ op: 'delete', fileId: shipped.fileId }); // fails with FILE_READ_ONLY
await drive.write({ op: 'update', fileId: shipped.fileId, content: policyV2 }, { overrideReadOnly: true });
```

A host can make a file read-only, so that it stays as the host wrote it until
the host changes it. `readOnly: true` on a `create` or an `update` sets the
attribute; `readOnly: false` on an `update` clears it; an update without
`readOnly`, and every append, keeps it. The original of a read-only file stores
`readOnly: true`; once the attribute is cleared it can hold `readOnly: false`,
which reads as writable. Every file written without it, including every file
stored before this attribute existed, is writable as before. Chunks do not carry
it.

`write` refuses every `update` (content, edits, metadata, a move or
`readOnly`), every `append` (by `fileId`, or by a path that resolves to the
file) and every `delete` of a read-only file with `FILE_READ_ONLY` and
`details: { fileId, path }`, for every caller. The check uses the original the
write reads in the branch's queue turn, before the `version` comparison, so a
read-only file is reported even when the version is stale, and nothing is
written: like `FILE_CHANGED`, a batch fails as a whole and a checkpointed write
fails before its checkpoint. A create at the path of a read-only file fails
with `PATH_EXISTS`, as at any occupied path. Making a writable file read-only
needs no option.

`overrideReadOnly: true` in the second argument of `drive.write`
(`WriteOptions`, beside `beforeWrite`) lets that call change, move, append to,
delete and clear read-only files; it changes nothing for writable files. The
file tools neither accept `readOnly` nor pass this option (see
[Shared file tools](#shared-file-tools)), so a model can read a read-only file
but not change or delete it. The restore after a failed checkpointed write
deletes the files that write created, read-only ones included.

`read` results, range pages included, `list` entries, `search` and `findText`
hits and write results carry `readOnly: true` for a read-only file and omit the
field otherwise. A change of only the attribute is a change of the file that the
SDK patches like a move: since a native patch cannot remove a field, it sends
`readOnly: true` or `readOnly: false` to the stored original, keeps the chunks
and their generation, and stores a new version and the call's `modifiedAt` and
`modifiedBy`. As for a move, a nonempty file whose chunks are missing is chunked
again instead. An update that also changes content or metadata writes the
whole original, which then stores the field only when it is `true`. Forks,
checkpoints and rollbacks copy the stored original, the attribute included.

Every writer on this version checks the attribute, in its queue turn. Like the
`version` comparison, the check cannot see a write from another process or SDK
copy that loaded the file before the attribute was set. Such a write can remove
the protection, not only change the content: a full rewrite, for a content or
metadata change or an append, stores the original it planned, without
`readOnly`, while a move keeps the field. Under such a race
the host's write result, which shows `readOnly: true`, does not guarantee the
final state; read the file to confirm it. Builds of the SDK before this
attribute do not check it, and their full rewrites drop it, so a model's update
or append through an older build succeeds and removes it: every process that
writes to a drive must run this version before a host makes files read-only.

A failed checkpointed write restores its branch by rolling it back to the
branch's latest checkpoint (see [Checkpointed writes](#checkpointed-writes)),
which also undoes every plain write made after that checkpoint, including one
that set `readOnly`. When the file tools run with a `checkpoint` hook, set the
attribute with a checkpointed write, so that the latest checkpoint holds it. `installBuiltInSkills`
takes `checkpoint` for this (see [Skills](#skills)).

## File attribution

```ts
const plan = await drive.write({
    op: 'create', path: '/notes/plan.md', content: 'Ship on Friday.',
    by: { user: 'user-42', agent: 'planner' },
}); // createdAt === modifiedAt; createdBy and modifiedBy are the actor
await drive.write({ op: 'update', fileId: plan.fileId, by: { agent: 'reviewer' },
    edits: [{ oldText: 'Friday', newText: 'Monday' }] }); // createdBy stays; modifiedBy is the reviewer
// Imported or replayed content keeps its original date.
await drive.write({ time: new Date('2024-05-01T09:00:00.000Z'), operations: [
    { op: 'create', path: '/imports/2024-05-01.md', content: 'Earlier notes.' },
] });
```

Every file records `createdAt`, `modifiedAt` and, when the writes named an
actor, `createdBy` and `modifiedBy`. Write results, `read`, `list`, `search` and
`findText` return them.

- `createdAt` and `createdBy` are set when the file is created and never change.
- `modifiedAt` changes, as before, when a write changes the file's path, content
  or metadata, and when it changes the file's `readOnly` attribute. `modifiedBy`
  is the actor of the write that set `modifiedAt`, and is removed when that
  write named none, so an earlier modifier is never credited with a later
  change. A write that changes nothing keeps both.
- `by` and `time` are optional fields of the whole `write` request, in every
  form: one operation or `operations`, with or without `checkpoint`, on main or a
  fork. They apply to every operation of the call; an operation inside
  `operations` accepts neither.
- `by` is `{ user?, agent? }` with at least one nonblank string of at most 256
  UTF-8 bytes without control characters or lone surrogates; keys holding
  `undefined` count as absent. The SDK stores the strings as given and does not
  authenticate or interpret them: naming the caller is the host's job.
- `time` is a valid `Date` in the years 0000–9999. It replaces the current time
  for the call's `createdAt` and `modifiedAt` values. Without it each value is
  the current time, as before. A `time` earlier than a file's `createdAt` is
  accepted and leaves `modifiedAt` before `createdAt`; keeping times in order is
  the host's job.

Invalid `by` or `time` fails with `INVALID_INPUT` before any storage request.
`createdAt` has a `datetime` index like `modifiedAt`; the actors have no index
and cannot be filtered on. Chunks carry none of these fields.

A move keeps its single native patch of the chunks and the original. A LambdaDB
patch merges into the stored original and cannot remove a field, so when a move
changes `modifiedBy` the patch sends both names, `null` for a missing one:
`{ user: null, agent: 'reviewer' }`, or `{ user: null, agent: null }` for a
move without an actor. Reads treat a `null` name as absent and an actor without names
as none, so results never contain `null`. The next content or metadata change
writes the whole original and stores the actor without nulls. A move that keeps
`modifiedBy`, including any move in a store that never names actors, sends no
`modifiedBy`.

## Checkpointed writes

A checkpointed write applies a write and records the result as the branch's
latest checkpoint, or leaves the branch at its previous latest checkpoint. It is
meant for a host that saves an agent's work once per turn: every such write goes
through it, so the latest checkpoint is always the last good state.

```ts
const { result, checkpoint } = await drive.write({
    operations: [
        { op: 'create', path: '/notes/handoff.md', content: 'On-call handoff happens at 09:30 KST every Monday.' },
        { op: 'update', fileId: file.fileId, edits: [{ oldText: 'Tuesday', newText: 'Monday' }] },
    ],
    // Host-chosen and unique for the store's lifetime, also across restarts.
    checkpoint: { name: `turn-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}` },
});
// result: the ordinary write result; checkpoint: { at: { kind: 'checkpoint', name: 'turn-…' } }
const { latestCheckpoint } = await drive.describe(); // the same { at }
```

Add `checkpoint: { name }` to any single-operation or batch `write` on main or a
fork. The result is `{ result, checkpoint: { at } }`, where `result` is what the
same write without `checkpoint` returns. Checkpoint names follow the rules in
[Save a checkpoint](#save-a-checkpoint) and must be unique for the store's
lifetime, including across host restarts: a counter that restarts at 1 reuses
names, every such write then fails tag creation with `CHECKPOINT_CONFLICT` and is
rolled back. Use a timestamp or random suffix within the 41-character limit.

Each branch has one SDK-reserved LambdaDB alias naming its latest checkpoint:
`latest-main` for main and `latest-fork-<name>` for a fork. It names the base
checkpoint of the branch's current state: the most recent checkpoint taken of the
branch, whether by a checkpointed write or by `checkpoint({ at, name })` with
that branch as source, or the checkpoint the branch was last rolled back to. The SDK has no alias API, so callers cannot
create, move or delete it through the SDK, and `listCheckpoints` never lists it.
`describe({ at? })` reports it as `latestCheckpoint: { at } | null` for main
(default) or a fork with one alias read; a checkpoint `at` fails with
`INVALID_INPUT`. `describe` does not check that the fork exists: a missing fork,
like a fork without checkpoints, reports `null`. `deleteCheckpoint` refuses a
checkpoint that is some branch's latest with `CHECKPOINT_IN_USE`, whose details
list `latestOf` (the branches), so retention can never leave the alias dangling;
delete older checkpoints instead; a 409 from LambdaDB for an alias target is
reported the same way. `deleteFork` deletes the fork's alias before the branch;
if the branch deletion then fails, the error keeps its code and status and adds
`latestCheckpointCleared: true`. `fork` deletes any alias left under the new
fork's name (for example by a branch deleted outside the SDK) in the new fork's
queue turn, so a new fork always starts without a latest checkpoint; if that
fails, it throws `LATEST_CHECKPOINT_NOT_MOVED` with `forkCreated: true`.

One turn of the branch's queue (see [Concurrent calls](#concurrent-calls)) runs
the whole sequence:

1. Apply the write exactly as `write` without `checkpoint` does.
2. Create the tag `checkpoint-<name>` from the branch (`tags.create`), sending it
   once more when LambdaDB reports that the branch's head moved meanwhile (see
   [Tag creation conflicts](#tag-creation-conflicts)).
3. Move the alias to it (`aliases.retarget`). The branch's first checkpoint gets
   a 404 there and creates the alias instead (`aliases.create`).
4. Return the write result and the checkpoint.

On success this adds two requests to the write's own requests: one tag
creation and one alias retarget (plus one alias creation the first time, and a
second tag creation after a moved head). The alias is not read beforehand. A
plain `write` sends no tag, alias or rollback requests.

Errors raised before the write sends its first mutation, such as
`INVALID_INPUT`, `PATH_EXISTS`, `EDIT_CONFLICT`, `FILE_CHANGED`, `FILE_READ_ONLY`, `FILE_NOT_FOUND` or an abort, are
thrown unchanged and the branch is untouched. Any later failure (a rejected or partial write,
`WRITE_UNCONFIRMED`, a failed tag creation including `CHECKPOINT_CONFLICT`, or a
failed alias move) restores the branch, then throws:

- The SDK reads the alias. If the alias move's response was lost but the alias
  now names the new checkpoint, the call succeeded and returns normally.
- Otherwise it rolls the branch back to the checkpoint the alias names with one
  `branches.rollback`, never retried, and deletes the new tag if the call
  created it. When the tag creation's outcome is unknown, it reads the tag and
  deletes it only when its creation time is no more than 2 seconds before the
  client clock reading taken just before the request; otherwise, for example
  after a lost 409 for an existing checkpoint, the tag stays and the details say
  `checkpointCreated: 'unknown'`. The tolerance covers clock skew between client
  and server; a larger skew only leaves a checkpoint behind.
- Without an alias, on the branch's first checkpointed write, there is nothing to
  roll back to: the SDK deletes the files this call created, with their chunks.
  Updates and deletions of files that existed before cannot be undone this way.

The restore runs even when the caller's signal aborted the call. The error is one
of:

| Code | Meaning | Details |
| --- | --- | --- |
| `CHECKPOINT_WRITE_FAILED` | Nothing from the call remains. `stage: 'write'`: the write failed; `'checkpoint'` or `'alias'`: the write was applied but its checkpoint could not be recorded. | `stage`, `restored: true`, `restoredTo` (the checkpoint `at`, or `null` when created files were deleted), `cause` (code, message, status, details of the original error), `checkpointCreated` and `checkpointRemoved` when the call created or may have created its tag |
| `CHECKPOINT_RESTORE_FAILED` | The restore failed or could not undo everything; the branch may hold part of the write. Read the affected files on the branch; its latest checkpoint does not show them, but the next checkpoint of the branch captures whatever was left, so roll the branch back to its latest checkpoint before any further write. | `stage`, `restored: false`, `cause`, `restoreCause` when a restore request failed, `previousCheckpoint` or `restoredTo: null`, `checkpointCreated` (`true`, `false` or `'unknown'`), `unrestoredFileIds` for existing files a first checkpointed write changed, `createdFileIds` when their deletion failed |

A rollback restores the whole branch to the latest checkpoint, so it is safe only
when every write to that branch goes through checkpointed writes from one
process: the queue keeps write, tag and alias move together within the process.
A plain `write` made after the latest checkpoint is undone too when a later
checkpointed write fails, and readers of the latest checkpoint never see it.
Writers in other processes are the host's job, and a
request whose response was lost can still be applied after the rollback.

There is no option to change this behavior. A checkpointed write is all or
nothing, restored to the latest checkpoint. To write without a restore, call
`write` without `checkpoint` and then `checkpoint({ at, name })`. To restore
another checkpoint, call `rollback({ at, to })`. Checkpoint retention, for
example deleting checkpoints older than a plan's 7 or 30 days, belongs to the
host; see [Delete old checkpoints](#delete-old-checkpoints).

### Read the latest checkpoint

```ts
const latest = { kind: 'latest' } as const;           // main's latest checkpoint
const notes = await drive.read({ at: latest, path: '/notes/handoff.md' });
await drive.search({ at: latest, query: 'on-call handoff' });
await drive.list({ at: { kind: 'latest', fork: 'research' } }); // a fork's latest checkpoint
```

`{ kind: 'latest' }` selects main's latest checkpoint and
`{ kind: 'latest', fork: name }` a fork's: the checkpoint the branch's reserved
alias names. It is a read-only view for `read`, `tree`, `list`, `search` and
`findText`. A checkpointed write moves the alias only after the write, its tag
and the alias move succeeded. Readers of this view, in any process, therefore
see no batch half applied, no write in progress and no write that failed and
was restored away, under three conditions:

1. the branch has a checkpoint: before its first one, the view reads the
   branch itself (below). LambdaDB checkpoints a branch only once it holds a
   write, so main of a new store has no checkpoint until its first
   checkpointed write creates one, or a `checkpoint` call after its first
   write. Until then a reader can see a write in progress;
2. every write to the branch is a checkpointed write made through one copy of
   the SDK in one process, whose queue keeps each write, tag and alias move
   together; a checkpointed write or checkpoint in another process, or one
   taken while another process writes the branch, can capture a write in
   progress;
3. no restore has failed since: after `CHECKPOINT_RESTORE_FAILED` the view
   still shows the last good checkpoint, but the branch may hold part of the
   failed write, and the next checkpoint of the branch, by any later
   checkpointed write or `checkpoint` call, captures it and publishes it to the
   view; later failing writes then restore to that checkpoint. The host must
   roll the branch back to its latest checkpoint (`rollback({ at, to })` with
   the checkpoint `describe` reports) before any further write.

Once a checkpointed write returns, the view shows it. Each request reads
through the alias as its LambdaDB read ref, without a consistent read
(LambdaDB rejects one through an alias that names a tag), so a read sends as
many requests as the same read of the branch.

- **A branch without a checkpoint.** A new store or fork has no alias yet, and
  LambdaDB answers a read through it with 404. The SDK then sends the whole
  request once more to the branch itself, one more request, and before the
  first checkpoint a reader can see a write in progress. A 404 there too is
  `STORE_NOT_FOUND` or `BRANCH_NOT_FOUND`.
- **Other failures are not answered from the branch.** A 503 or any other
  error of a read through the alias is reported as other read errors are, for
  example `DATABASE_ERROR` with its status, so a reader of this view never
  silently gets the branch's state instead.
- **Every write must be checkpointed.** A plain `write` to the branch does not
  move the alias, so readers of the view do not see it until a later
  checkpoint captures it, and a later failing checkpointed write undoes it. A
  writer that reads this view and writes the branch can then conflict with
  text it cannot see: an exact edit fails with `EDIT_CONFLICT`, a create with
  `PATH_EXISTS`, and an update with a version read here with `FILE_CHANGED`
  on every retry. A host whose readers use this view writes the branch only
  with checkpointed writes, or with plain writes each followed by
  `checkpoint({ at, name })`, which readers see only from that checkpoint.
- **Writes, refs and versions stay on the branch.** `write`, `fork` and
  `checkpoint` (as a source), `rollback` and `describe` reject a latest view
  with `INVALID_INPUT` before any request; `deleteFork` and `deleteCheckpoint`
  take only their own kinds. A write plans and checks against the branch
  itself, including `PATH_EXISTS`, append lookups and the `version` comparison.
  A version read at the latest view equals the branch's while the branch has
  not moved past that checkpoint; when another writer's checkpointed write
  changed the file in between, the update fails with `FILE_CHANGED`, and a
  reread of the view, which then shows that checkpoint, returns the version
  the retry needs.
- **Continuations.** A latest view's cursors and `next` requests name
  `{ kind: 'latest' }` (with its `fork`), and passing them with another `at`
  fails with `CURSOR_VIEW_MISMATCH`. None is bound to the checkpoint it read:
  each page reads whatever checkpoint the alias names then. A `list` cursor
  continues by position after the alias moved, so files written meanwhile can
  appear, as on a branch. A `findText` scan is live (`consistency: 'live'`):
  it keeps its upper bound and fails with `FIND_TEXT_CURSOR_UNAVAILABLE` when
  the file it resumes in changed. A scan of a fork's latest view is bound to
  the fork's identity like a scan of the fork itself, so it fails with
  `FIND_TEXT_CURSOR_UNAVAILABLE` once the fork was deleted or created again
  under its name, and checks it with one more request per page. A
  ranged read's `next` fails with `READ_VERSION_CHANGED` when the file changed.
  A listing begun before the branch's first checkpoint continues through the
  alias from its position.
- **Rollback and failed restores.** A rollback moves the alias to its target,
  so the view goes back with the branch. When that move fails
  (`LATEST_CHECKPOINT_NOT_MOVED` with `rolledBack: true`), the view keeps
  showing the earlier latest checkpoint while the branch holds the rollback
  target, until the host takes a checkpoint of the branch. After
  `CHECKPOINT_RESTORE_FAILED` the branch may hold part of the write and the
  view does not show it until the next checkpoint (condition 3 above); read the
  branch to see what is there.
- **Forks without their alias.** `deleteFork` deletes the fork's alias before
  its branch, so a read of `{ kind: 'latest', fork }` in between gets a 404
  from the alias and reads the fork itself. A fork deleted outside the SDK can
  leave its alias behind, and the view then keeps reading the checkpoint it
  names although the fork is gone; `fork` with that name removes it. The SDK
  does not look the fork up on each read, which would add a request.
- `search` sends both of its requests through the alias, which can move
  between them: a hit whose original changed in between is left out, as with a
  racing write on a branch. `describe` reports the checkpoint the view reads,
  or `null` while the branch has none and the view reads the branch itself.

### Delete old checkpoints

Every checkpointed write and every `checkpoint` call leaves a checkpoint, a
LambdaDB tag, which stays until it is deleted: a host that checkpoints each
turn accumulates one per turn. A tag keeps the snapshot it references beyond
the store's one-day `snapshotRetentionInDays`, so file versions that later
writes replaced keep using storage while any checkpoint holds them. Delete
checkpoints the host no longer needs with `deleteCheckpoint({ at })`, for
example those older than a plan's 7 or 30 days. The latest checkpoint of any
branch cannot be deleted (`CHECKPOINT_IN_USE`), so the view above and a
failing checkpointed write always have one to read and restore. `listCheckpoints` pages in name order;
names such as `turn-<base-36 milliseconds>-<random>` sort by time, so the
oldest come first, and each entry carries its `createdAt`.

## Save a checkpoint

```ts
const { at: pinned } = await drive.checkpoint({ at: work, name: 'before-cleanup' });
// { kind: 'checkpoint', name: 'before-cleanup' }
const original = await drive.read({ at: pinned, fileId: file.fileId });
const { at: child } = await drive.fork({ at: pinned, name: 'recheck' });
```

`fork` and `checkpoint` take an optional source `at` (main, a fork or a
checkpoint); omitting it copies main. `name` names only the new fork or
checkpoint, and the result is `{ at }` for that new view. A checkpoint is a
LambdaDB tag of the source as it is when created; reads, searches, lists and
findText on it see that fixed state. Forking any view makes a separate writable
branch from that source. A fork and a checkpoint may share the same name;
`at.kind` distinguishes them. Names are scoped to the store. Fork names use 3–40
and checkpoint names 3–41 letters, digits, underscores, or hyphens; fork names
cannot be `main`. A fork's name leaves room for its reserved alias
`latest-fork-<name>` within LambdaDB's 52-character reference names.

A checkpoint whose source is main or a fork becomes that branch's latest
checkpoint (see [Checkpointed writes](#checkpointed-writes)): in the same queue
turn the SDK moves the branch's alias to it, creating the alias the first time.
A later failing checkpointed write rolls the branch back to it. A checkpoint of a
checkpoint, and a fork of any view, leave every alias alone. If the tag is
created but the alias move fails, the SDK reads the alias back; unless the move
did happen, it throws `LATEST_CHECKPOINT_NOT_MOVED` with details `at` (the
branch), `checkpoint`, `checkpointCreated: true`, `latestCheckpoint` (what the
alias names, `null` or `'unknown'`) and `cause`. The checkpoint exists and no
files changed; take another checkpoint to retry the move.

Creating a fork also deletes any alias left under the new fork's name, one more
request; see [Checkpointed writes](#checkpointed-writes).

Each call sends one native creation request (two for a checkpoint whose source
moved; see [Tag creation conflicts](#tag-creation-conflicts)), plus the alias
move for a checkpoint of a branch. A name already in use fails with
`BRANCH_CONFLICT` or `CHECKPOINT_CONFLICT`, and a missing source with
`BRANCH_NOT_FOUND` or `CHECKPOINT_NOT_FOUND`. LambdaDB creates a checkpoint
only of a branch that holds a write: a checkpoint of a branch that was never
written, such as main of a new store, fails with `DATABASE_ERROR` and status
400 and changes nothing. So does a checkpointed write that sends no change to such a
branch, such as a deletion of an absent file, as `CHECKPOINT_WRITE_FAILED`
with stage `checkpoint`. Other rejections preserve the
LambdaDB error and HTTP status. If the outcome is unknown, check with
`listForks`/`listCheckpoints` before retrying. A checkpoint captures whatever its
source holds when LambdaDB creates it. A fork or checkpoint of
main or a fork waits for that branch's pending writes in this process; with
writers in other processes, compare its contents with the state you expect.

### Tag creation conflicts

LambdaDB answers a tag creation with HTTP 409 both when the name is taken and
when the source branch's head changed while it created the tag, for example
while it published a snapshot of that branch; in the second case it has already
tried twice and no tag exists. `checkpoint` and checkpointed writes then send the
same creation once more after a random 50–200 ms delay, still in the branch's
queue turn. An abort during the delay sends nothing more and ends the call like
an abort during the request. Only a taken name is `CHECKPOINT_CONFLICT`. A head
change that persists through that second request, and any other 409, fail with
`DATABASE_ERROR` and status 409. The error's `message` (in `details.cause` for
a checkpointed write) ends with LambdaDB's message and says when the failure
followed the second request. Responses without a status, such as timeouts and
lost connections, are never resent. Fork and alias creation are not retried.

LambdaDB does not yet return a machine-readable code for these 409s, so the SDK
compares the response message with `create tag name is occupied` and
`create tag conflicted`. If that text changes, both cases fail as
`DATABASE_ERROR` 409 without a retry.

## Roll back to a checkpoint

```ts
const { at: before } = await drive.checkpoint({ at: work, name: 'before-import' });
// ... writes to the fork ...
await drive.rollback({ at: work, to: before }); // { at: work }
```

`rollback({ at, to })` replaces the contents of main or a fork with those of a
checkpoint: the view's files become exactly the checkpoint's files, so files
created, changed or deleted in that view since then revert. `at` is required and
must be main or a fork; `to` must be a checkpoint. The checkpoint can come from
any view of the store, so rolling main back to a checkpoint taken from a fork
replaces main with that fork's state at the time. A checkpoint can be restored
as soon as it is created. The result is `{ at }`, including when the native
client returns `headSnapshot: null` before the checkpoint's first snapshot is
published. MemDrive's consistent branch reads see the restored files immediately.

Rollback is one native `branches.rollback` call and is never retried, by the SDK
or the LambdaDB client. Resending a rollback also undoes writes made after the
first one, so after an error without a status, or a lost result, read the view
before deciding to send it again. A missing view or checkpoint fails with
`BRANCH_NOT_FOUND` or `CHECKPOINT_NOT_FOUND`; other errors pass through with
their HTTP status.

When the branch has a latest checkpoint, the rollback also moves it to `to`, so
a later failing checkpointed write restores the state the branch was rolled back
to. A branch without one keeps none. If that alias move fails after the rollback
succeeded, including a 404 because `to` was deleted meanwhile while the alias
still names another checkpoint, the SDK throws `LATEST_CHECKPOINT_NOT_MOVED`
with `rolledBack: true`; the files are rolled back.

## List and delete refs or destroy a store

```ts
const { forks } = await drive.listForks();
// [{ at: { kind: 'fork', name: 'research' }, createdAt: '2026-11-26T01:02:03.004Z' }]
let page = await drive.listCheckpoints({ limit: 50 });
for (;;) {
    // page.checkpoints: [{ at: { kind: 'checkpoint', name }, createdAt }]
    if (!page.next) break;
    page = await drive.listCheckpoints(page.next); // { cursor }
}
await drive.deleteCheckpoint({ at: older });  // { at: older }; only this checkpoint.
await drive.deleteFork({ at: work });         // { at: work }; only this fork.
await MemDrive.destroy({ client, name: 'workspace' }); // The entire store.
```

`listForks` and `listCheckpoints` return one native page per call (`limit`
1–100, default 100) as `{ at, createdAt }` entries, where `createdAt` is the
native creation time as an ISO 8601 string. Pass the returned `next`
(`{ cursor }`) unchanged to continue; the cursor wraps LambdaDB's page token, is
bound to the store and the listing kind (`LIST_CURSOR_UNAVAILABLE` otherwise)
and works on any drive object of that store. Entries come in LambdaDB's name
order. LambdaDB has no time-ordered or reverse listing yet; the latest
checkpoint of a branch is available from `describe({ at })`. A fork page can
hold fewer entries than `limit`, even none, while `next` is present, because
main and other branches are not forks. The listing is complete when a page has
no `next`, and is a live inventory, not a snapshot spanning concurrent changes.

`deleteFork` and `deleteCheckpoint` require the `at` of an existing fork or
checkpoint. They return `{ at }`. `deleteFork` deletes the fork's reserved alias
(absent is fine) and then the branch. `deleteCheckpoint` first lists the store's
aliases and refuses a checkpoint that is a branch's latest checkpoint with
`CHECKPOINT_IN_USE`, then sends one native deletion. Deleting a fork
discards edits that no other view holds; main, other forks and checkpoints remain.
Main cannot be deleted. After deletion, using that `at` reports
`BRANCH_NOT_FOUND` or `CHECKPOINT_NOT_FOUND`, and its findText cursors can no
longer be continued. A new fork or checkpoint with the same name is a separate
view.

`MemDrive.destroy({ client, name })` (also exported as `destroy`) deletes the
store's collection, which removes all its forks and checkpoints. A store has no
other collections. It inspects the collection first: a missing store is treated
as already destroyed, and a collection that is not a compatible file store fails
with `INCOMPATIBLE_STORE` without deletion. View requests through drive objects
of a destroyed store then fail with `STORE_NOT_FOUND`. In one process, `destroy`
first waits for the store's pending state-changing calls (see
[Concurrent calls](#concurrent-calls)). The host must stop users of the store in
other processes before destroying it or reusing its name; the SDK does not
coordinate them.

Stores created by earlier development builds (formats `files-v0` and
`files-v1`) cannot be opened or destroyed by this SDK and fail with
`INCOMPATIBLE_STORE`. Delete such a collection directly with LambdaDB, together
with the `md-journal-*` collection that `files-v0` builds created for it.
External-vector stores, which earlier development builds created for
caller-supplied vectors, likewise fail to open or destroy with
`INCOMPATIBLE_STORE`; delete such a collection directly with LambdaDB.
A store has one analyzed text index, on the embedded chunk text
(`embeddingText`), for keyword search; chunk `content` is stored without an
index for results and reranking. Original `body` and `fileName` have substring
indexes without analyzers (`{ type: 'text', analyzers: [], substringIndex: true }`),
which `findText` and `list`'s `nameContains` use; LambdaDB accepts a substring
index only when a collection is created. Managed `files-v2` stores of the
earlier layouts, which had a keyword index on `fileName` and no index on
`body`, and indexed either the embedded chunk text or, earlier still, chunk
`content` for keyword search, fail to open with `INCOMPATIBLE_STORE` and the
message "The file store uses an earlier index layout; create a new store and
write its files again."; `destroy` still deletes them. To keep such a store's
files, read them with the SDK version that created the store and write them to
a new store.

## Shared file tools

MCP hosts and applications can share the same names, JSON Schemas and
descriptions without importing a model-provider adapter. The catalog is
deliberately small: an agent works on main of one drive, records what is worth
keeping each turn with one `write`, and gets no fork, checkpoint or rollback
tools. Hosts use the SDK directly for refs, rollback and retention.

```ts
import { createFileTools, fileToolError, fileToolGuide, fileToolGuideTopics } from '@functional-systems/memdrive';

const tools = createFileTools({
    drive,
    tools: ['guide', 'read', 'tree', 'list', 'search', 'findText', 'write'],
    // Required with write: the user's IANA time zone, in which journal entries are dated,
    // and the agent's display name, which names it on the journal's note lines.
    timeZone: 'Europe/Berlin',
    agentName: 'Claude',
    // Optional: every write tool call becomes a checkpointed write with this name,
    // unique across host restarts.
    checkpoint: () => ({ name: `turn-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}` }),
});

// Register definitions with the host's model or MCP transport.
const definitions = tools.definitions;
const folders = await tools.execute('tree', {}); // { fileCount, folders, truncated } of main
const page = await tools.execute('list', { prefix: '/notes/' }); // main; next is { cursor }
const guide = await tools.execute('guide', {}); // { version, content, topics }, no storage calls
const editingGuide = await tools.execute('guide', { topic: 'editing' }); // { version, topic, title, description, content }

// A host can expose precisely the same text as a resource.
const guideResource = fileToolGuide;
const editingResource = fileToolGuideTopics.editing; // Identical to editingGuide

const controller = new AbortController();
try {
    await tools.execute('write', {
        operations: [{ op: 'update', fileId: file.fileId,
            edits: [{ oldText: 'Earlier decision', newText: 'Current decision and reason' }] }],
    }, { signal: controller.signal }); // the plain write result, without file content
} catch (error) {
    // { ok: false, error: { code, message, status?, details? } }
    const toolFailure = fileToolError(error);
    // Encode toolFailure using the host's transport and error indicator.
}
```

The catalog has exactly seven tools: `guide`, `read`, `tree`, `list`, `search`,
`findText` and `write`. Each tool except `guide` calls the public SDK method of the same
name on main, the read tools on main's latest checkpoint when so configured (below):
`execute(name, input, options?)` passes the input object to the
drive method and rejects with SDK errors; the `search` tool adds
`mode: 'hybrid'`. No schema has an `at`, and an input
with `at` fails with `INVALID_INPUT` before any storage request. Results carry no
view selector either: `read` range pages and their `next`, and the `next` of
`list` and `findText`, omit `at`, so a model forwards `next` unchanged. Other
results are the SDK's, except that `read` and `search` limit their size, as described next,
that `search` always searches in hybrid mode with its one `query`
([why](#file-stores)), while `drive.search()` keeps semantic as its default,
and that a `search` result has no `reranked`. The tools take no search mode,
no separate embedding input, no reranking and no declared metadata: `search`
offers no `mode`, `embeddingQuery`, `rerank` or `filter`, `findText` no
`filter` and `write` operations no `metadata`, and an input with any of them
fails with `INVALID_INPUT` before any storage request. No choice of mode or
separate input retrieved better than one query matched by meaning and terms
together beyond the noise, a
model has no basis to choose reranking per call, and no tool tells it which
metadata fields a drive declares. `drive.search()`, `drive.findText()` and `drive.write()` keep these
options; a file's metadata stays unchanged by the tools' writes and still
appears in `read` and `list` results. Likewise a `write` operation with
`readOnly` fails with `INVALID_INPUT` before any storage request, and
`execute` takes only `signal`, so the tools never pass `overrideReadOnly`: a
model's change or delete of a read-only file fails with `FILE_READ_ONLY` (see
[Read-only files](#read-only-files)), while `read`, `list`, `search` and
`findText` results show `readOnly: true`. `write` accepts one SDK operation or
`{ operations: [...] }`, including `append`, and returns the SDK's plain
write result: one result or an array in operation order, in which each
written file is a `FileListEntry` without `content` and each deletion is
`{ fileId }`. A written file keeps its `version` only when its operation fully
determined the stored content, a `create` or an `update` with `content`, so a
model gets no version from an append, exact edits or a move
to a file it has not read. A model reads a file to see its text.

The `write` tool's appends use the SDK's default join: each is
stored as its own Markdown block after one blank line, and the file ends with
one line break (see [Edit files](#edit-files) for the exact rule). The schema
offers no `join`, and an input with `join` fails with `INVALID_INPUT` before any
storage request, as a property the schema does not offer does. A journal kept
by appends is then a sequence of paragraphs, and a section appended to a
document, such as a `## Decision update` heading with its text, starts after a
blank line instead of continuing the document's last paragraph. The text an append stores
can differ from the `content` the model passed in its surrounding whitespace and
line breaks. Two limits follow from the format: a message with blank lines of
its own is stored as several paragraphs and cannot be told from several
entries, and `/preferences.md` and `/profile.md` hold one paragraph per line's
worth of content when appends build them but one per line when the model
rewrites them whole; exact edits that replace a line work in both forms.

The `write` tool requires a `version` for an `update` with
`content`: without one the call fails with `VERSION_REQUIRED` before any storage
request, and a batch writes nothing; an invalid `update`, `delete` or `append`
item of the call still fails with `INVALID_INPUT` first, while a `create`
item's content and the rules across items, such as distinct targets, are checked
only when the SDK writes, after `VERSION_REQUIRED`. A model gets the version from a `read`
result that holds the whole file, or from the result of its own create or
full-content update, so it can chain replacements without reading again. A
`read` page never carries a version, whether the model asked for a range or the
size limit cut the file, so a model cannot replace a file it has seen only in
part. A file longer than the limit can be replaced only with the version from
the result of the create or full-content update that last wrote it; otherwise
it is changed with exact edits or appends. With `resultLimit: false` every
unranged read is a whole read and carries the version.
The tools offer `version` on `update` and `delete`: it is optional for exact
edits, moves and deletes and checked when given
(`FILE_CHANGED`, with nothing in the call written), and a `create` or `append`
with a `version` fails with `INVALID_INPUT`. The `write` description asks for
no read before an exact edit, move or delete, since an exact edit fails with
`EDIT_CONFLICT` when its text no longer matches and a delete of a file chosen by
its location does not depend on its content; it asks for the version of a read
that returned all of a file to replace the file, or to delete it because of what
it says, so that the delete fails if the file changed after that read. A delete
of a file that is already gone succeeds with or without a version, as in
`drive.write`. The `write` schema says once where a version comes from, so the
definition stays short. A host that validates or rewrites `write` calls must
pass a `version` on a `delete` item through. The tools keep no state: an
agent that read the file holds the version, and two agents of one host each pass
their own.

`read` and `search` keep each result within a size limit: the UTF-8 bytes of the
result serialized as compact JSON with `JSON.stringify`, 40,000 by default.
`createFileTools({ drive, tools, resultLimit? })` takes a positive integer to
change it and `false` to disable it. A `search` result over the limit keeps its
ranked hits in order while the result fits, with a `notice` saying how many of
the lowest-ranked hits it left out and that a narrower query or a path prefix
can reach them. Its first hit is always kept, so a result whose first hit alone
is over the limit comes back with that hit and the notice; a result of one hit
is returned as it is. A `read` result is cut as follows. A single file or range over the limit
comes back in the range-page shape (`revision`, `totalLines`, `range` and
`next`) with a
`notice` saying which lines it holds, to call `read` with `next` for the rest
and to change the file with exact edits or append rather than by replacing all
its content. The page ends
after the last whole line that fits, or inside a line only when that line alone
does not fit, so `startLine: range.endLine + 1` also continues after a whole
line. The `next` of an unranged read asks for pages of up to 64,000 UTF-16
units, each cut to the limit again; a ranged page over the limit is cut the same
way, and its `next` keeps the requested bounds and `maxChars`. A `paths` batch
always returns `{ files }`, where it returned an array before: whole files in
request order, without missing ones, while they fit, and the paths of the rest
in `unread` with a `notice`. `unread` lists the remaining paths in request
order while the list takes at most half the limit; the notice counts the later
requested paths it leaves out, so a request of 100 long paths still fits. When
not even the first file fits, it comes back as a page and the others go to
`unread`, so every call returns content. Only what cannot be shortened exceeds
the limit: a page of one character (which can be two UTF-16 units, a CRLF or a
surrogate pair) whose file's metadata alone nearly fills the limit. Results
within the limit are unchanged.
The limit and its value appear in no description or schema, so the
definitions are the same whatever a host sets. `drive.read()` and
`drive.search()` have no limit: `drive.read()` still returns whole originals,
and arrays for `paths`. Set the limit for what
the client delivers: a host that pretty-prints the JSON sends more by the
indentation, and a host that sends a result twice, such as MCP
`structuredContent` with the same JSON as text, sends about twice the counted
bytes. `FileToolReadBatch` and `FileToolReadPage` type the `read` results.

`createFileTools({ drive, tools, checkpoint? })` takes an optional host hook,
`checkpoint: () => ({ name })`, synchronous or asynchronous. With it, every
`write` tool call becomes a [checkpointed write](#checkpointed-writes) named by
the hook, and the tool still returns the plain write result; checkpoints stay
with the host. The `write` schema has no checkpoint option, and an input with
`checkpoint` fails with `INVALID_INPUT`, so the agent can neither choose nor skip
a checkpoint. A failed write then reports `CHECKPOINT_WRITE_FAILED` (nothing
kept) or `CHECKPOINT_RESTORE_FAILED` through `fileToolError`, with a fixed
message and only `stage`, `restored`, the original and restore causes' code and
status (plus the writer's file details for stage `write`) and
`unrestoredFileIds`/`createdFileIds`; checkpoint names are removed. The hook runs
once per `write` call, before validation. Its names must be unique for the
store's lifetime, including across host restarts, so do not use a counter that
restarts. The hook is called before the write enters the branch's write queue,
and the checkpoint is created right after that write; when `write` calls
overlap and the hook answers a later call sooner, that call's write and
checkpoint go first, so the order the hook hands out names need not be the
order of the changes they capture. A host that needs the two orders to agree
runs its `write` calls one at a time. Without the hook, `write` is a plain
write.

With the hook, `read`, `tree`, `list`, `search` and `findText` also read main's
[latest checkpoint](#read-the-latest-checkpoint) (`at: { kind: 'latest' }`)
instead of main itself, so under the conditions given there an agent reads
neither another agent's write in progress nor a write that was restored away,
and reads its own write as soon as the write returns. Before main's first
checkpoint the tools read main itself; on a new store the hook creates that
checkpoint with the first `write` tool call, since LambdaDB checkpoints a branch
only once it holds a write. Every write to main must then be a
checkpointed write through this host's tools or drive, in one process; a plain
write stays invisible to the agent, which can then fail with `EDIT_CONFLICT`,
`PATH_EXISTS` or `FILE_CHANGED` against text it cannot read. A host that offers no `write` tool,
such as a read-only connection to a drive that a hook-configured host writes,
reads the latest checkpoint with `createFileTools({ drive, tools,
readLatestCheckpoint: true })`; with `write` but no hook it fails with
`INVALID_INPUT`, since plain writes would not show. Without either, the tools
read main as before. The setting changes no definition, schema or result shape,
and a `next` continues on the view that returned it: a continuation taken
before a host changed the setting fails with `CURSOR_VIEW_MISMATCH`. A write
that fails with `CHECKPOINT_RESTORE_FAILED` may have left part of itself on
main, which the agent's reads may not show and which the next checkpointed
write would publish, so its message tells the agent not to write again and to
tell the user; the host reads main and rolls it back to its latest checkpoint
before any further write.

`createFileTools({ drive, tools, checkpoint?, actor?, now?, timeZone, agentName })` also attributes
the agent's writes (see [File attribution](#file-attribution)): `actor` is passed
as `by` on every `write` call, and the result of `now()`, called once per `write`
call, as `time`. `actor` and `now` are validated when the tools are created and
`now()`'s result on each call. The `write` schema has neither field, and an input
with `by` or `time` fails with `INVALID_INPUT` before any storage request, so the
agent cannot name itself or date its writes. Results carry the attribution fields
unchanged.

The `write` tool also offers `{ op: 'record', said, note? }`, alone or as a batch
item, which keeps a journal entry: `said` is the user's message in their wording
and `note` one short sentence of the agent's own, at most 300 Unicode code points
as given (a longer one fails with `INVALID_INPUT` and a message to shorten it). The model passes no
path, date or time. The tools turn the record into an ordinary append by path,
with the paragraph join, to `/journal/YYYY-MM-DD.md` of the day of `now()` (the
system clock without `now`) in `timeZone`, and store one Markdown list item:

```
- 14:05 <said>
  - <agentName> → <note>
```

`HH:MM` is the 24-hour minute in that time zone; an entry without a note is the
`said` lines alone, and the user's line carries no name. Every later line of
`said` is indented by four spaces and the note line by two:

```
- 14:05 Which tent should I take?
    It is for two people.

    We hike in May.
  - Claude → Recommended the Alder 2.
```

In CommonMark that is one list item whose later `said` lines continue it and
whose note line is a nested item; Markdown a user typed in `said`, such as a list, heading or fence, is
rendered inside the item. Four spaces put a `said` line past the three spaces of
indentation a heading or code fence may have, so the chunker's heading scan
does not read a `#` line or a fence in `said` as one, and the heading path of
the rest of the file is unaffected. A blank line inside `said` is kept as a line
of the four-space indent alone, so the entry has no empty line, while a reader
that splits text at whitespace-only lines sees several paragraphs. Nothing in
`said` is escaped or reworded, except that, as in every append, its line breaks
are stored as `\n` and the whitespace at its end is dropped. A note longer than
300 code points as given fails with `INVALID_INPUT`; the stored note has its
whitespace runs collapsed to one space, and a note that is empty after trimming
counts as no note. Because no later `said` line starts with exactly two spaces
and a dash, the last line of an entry is its note line exactly when it is two
spaces, `- `, a name without `→`, ` → ` and the note; the name runs to the first
`→`, and `said` is recovered by removing `- HH:MM ` from the first line, the note
line and four spaces after each line break. The boundary chunker leaves such
note lines out of a chunk's window and indexed text (see
[Structured text chunking](#structured-text-chunking)). Records of one call share one append, and
each returns the append's result. Without `now`, a call with records reads the
system clock once, and that reading dates the entries and is the write's `time`,
so an entry's minute matches its file's `modifiedAt`. Another operation in the
same call that changes the day's journal file, or moves a file to its path,
fails with `INVALID_INPUT` and a message to make that change in a separate call:
the SDK's errors for two operations of one write sharing a target file or
destination path carry `details.operations`, the two operations' indexes in the
request, which the tools check against the record's append; a call without such
a conflict makes no extra request. `drive.write`, the storage format and
`beforeWrite` are unchanged: a `beforeWrite` the host's drive adds sees the
append.

`agentName` is the agent's display name on note lines, such as `Claude`; it is
separate from `actor`, which identifies who wrote a file for attribution. It is
required whenever `write` is in the allowlist, is trimmed, and must then be 1–64
code points on one line, without control characters, lone surrogates, line or
paragraph separators or `→`; `createFileTools` fails with `INVALID_INPUT` otherwise. The
model passes no name.

`timeZone`, an IANA time zone name such as `Europe/Berlin` or `UTC`, is required
whenever `write` is in the allowlist, and `createFileTools` fails with
`INVALID_INPUT` without it or with a name the runtime's `Intl` does not know. A
host must pass the user's time zone: with a wrong one, entries near midnight go
to the previous or next day's file and every entry shows a time the user does
not recognize, and with the server's zone a user elsewhere gets the server's day.
Through the tools, a `create` and an `append` by path under `/journal/` fail with
`INVALID_INPUT` and a message to use `record`, so the agent cannot choose a
journal day or format. An `append` by `fileId` to a journal file is not refused,
because telling that a `fileId` names a journal file would take a read before
the write; `update` (edits, moves and replacement) and `delete` of journal files
stay allowed, since the user may ask to change saved text, and a move into
`/journal/` is not refused either.

Tool names, descriptions and schemas are the text every client delivers to a
model once it has loaded the tools, so the descriptions carry everything
ordinary use needs, including when to use each tool: `write`, for example, says what to save and not to wait to be
asked: the user's messages in the journal, except one that only greets, thanks,
says goodbye or reacts, `/preferences.md` and `/profile.md` kept current, and something new about the subject of an existing file outside
the journal other than `/preferences.md` and `/profile.md` added to that file beside what
it says unless the user asks to change the file, also when the two differ and
the agent tells the user both, with when each was said, and asks which is
correct, while a new file outside the journal is created
only when the user asks to write, keep or maintain one. `write` offers `append`, says it adds content as a new
paragraph at the end of a file without reading it, says that replacing a file's whole content needs
the version from a read that returned all of it and to reread on
`FILE_CHANGED`, and says to record each user message with `record`: `said` is the
message in the user's wording, even a short reply, with only what it takes to
understand it alone added after the user's words, such as what a reply refers
to, and long pasted material such as code, a log or
a document is described in it instead of copied. A message that does nothing
but greet, thank, say goodbye or react without telling anything is not
recorded; any message that tells, asks, answers, agrees to or decides anything
is, however short. When in that turn the agent answered a question or
recommended something, the user decided or agreed to something, or the agent
made or changed a file outside the journal, it adds `note`, one short sentence
of its own saying what came of it, whatever kind of message it was; recording
the message itself does not count. It says that the tool dates each
entry and keeps it in `/journal/`, one file per day, which only `record` adds
to. Earlier entries stay as they are: a differing statement is recorded with a
note saying what the earlier entry said and when, without rewriting the earlier
one unless the user asks to change the saved text, and unless the user said it
changed or corrected it the note does not judge which is correct. A record has
one note, so when the turn also answered or decided something, that note says
both.
It also says to save the document itself outside the journal when the user asks
the agent to write, keep or maintain one: under `/people/` when
it is about a person, one file per person; under `/projects/<name>/` when it is
something the user is making or doing, such as a plan, a draft or a schedule, in the
folder of the work it belongs to, even when it is that folder's only file; and
otherwise under `/knowledge/`, which holds what is known about a subject such as
a company, a product or a policy, one file per subject; and to use these default
paths unless the user says otherwise or the drive already keeps such files
elsewhere, so a drive that already keeps company files under `/companies/` goes
on using it.
It asks the agent to name each file it writes outside the journal,
`/preferences.md` and `/profile.md` for its subject and begin it with a line saying what it is
about; files written otherwise, such as imports, need not follow this. Before
creating such a file, it asks the agent to search for one about the same subject
and add to the file it finds instead of creating a duplicate. Because
the agent chooses such a path, it also asks the agent to read a file's first
lines to confirm the subject before adding to it; when it is another subject,
not to add to it, and to create a file whose name tells the two apart only when
the user asked for one, otherwise keeping what was said in the journal only. When such a file mentions
a person, project or subject that has its own file, it asks the agent to refer
to that file as a Markdown link with its drive path, such as
`[Kim Minji](/people/kim-minji.md)`. The SDK reserves and
validates none of these paths, does not look for a file about the same subject
and does not resolve or check links; they are ordinary files and ordinary text.

The default layout has consequences for hosts:

- The day of a journal file and the time of an entry are the host's: `now()` in
  `timeZone`. The model does not choose them, and it still does not learn the
  current date from the tools: the times in tool results describe files. A host
  that wants the model to know the date gives it in its instructions.
- Every agent on the drive appends to one file per day, so writers in separate
  processes meet on the same path. As described in
  [What the SDK does not do](#what-the-sdk-does-not-do), concurrent appends can
  lose each other's entries, and two processes that both create the day's file
  leave two files at one path, after which appends and reads by that path fail
  with `PATH_AMBIGUOUS`. A host with more than one writing process must
  serialize writes per drive.
- The layout assumes one user per drive: the user's line of an entry carries no
  name (the note line names the agent),
  and `/preferences.md` and `/profile.md` are shared by everyone who writes to
  the drive.

The `tree`, `list`, `findText` and `read` descriptions do not repeat what their
schema fields say, such as a default, a limit or what an option does, and
`write` leaves how a call holds several operations to its `operations` field.
Statements that a field also makes stay in a description where measurement
showed that agents act on them there: `search`'s sentences on its default
limit and on `prefix` and its request for the query as a sentence or question,
`read`'s "(1–100 distinct paths)", without which `claude-opus-5-5` made its
first read of `/preferences.md` and `/profile.md` differently, and `write`'s
sentences on addressing by path or fileId and on versions (see the tool-use
benchmark's [Shorter tool descriptions](benchmark/tool-use/README.md#shorter-tool-descriptions)).

`read` says that results have a size limit that no option
raises: a file or range over it returns its first part with `next`, and a
`paths` batch returns the files that fit and lists the rest in `unread`. It suggests searching a long file with its path as
`prefix`. A cut
result's `notice` carries the rest: what was cut, how to continue and that a
file must be read completely before its whole content is replaced; the `write`
description does not repeat it.

`search` says that it finds content by meaning and terms together and asks
for the query as a sentence or question that includes the names and terms the
agent knows, with `findText` for exact strings; its `query` description asks
for the same, in the agent's own words, and says it is not query syntax and
not a whole conversation.
`search` offers `prefix` and says that it limits the search to
paths starting with it, that the default is the whole drive, to use it only
when the agent is certain where the information is, and to search again
without it before saying something is not recorded.
`search` says to use it before answering anything the user may have said
before, unless results already found in the conversation answer it and the
user has not said it changed or asked to check again, and before writing about
a subject to a file outside the journal other than `/preferences.md` and `/profile.md`. It says that when entries differ about
the same thing, the later one is current if the user said it changed or
corrected it, such as a moved date, a new preference or "I misspoke";
otherwise the agent tells the user both, with when each was said, and asks
which is correct. Before its data rule it carries the sentence that ends
`fileToolInstructions`, on the agent's own memory of the user, such as notes it
keeps or earlier chats: that memory does not replace
searching the drive, which is searched even when that memory seems to answer;
when the two differ the drive wins, and what that memory holds is used only
where the drive has nothing on it, with its source said; what the user says in
the conversation comes before that memory. Against the drive, the rule for
entries that differ still applies: a statement of the user's that differs from
an entry without saying it changed is told beside it and asked about. It does not mention the UTF-16 `range` that a hit carries
when its passage is verified against the file's text: `read` takes lines, not
offsets.
`findText` says that its cost grows with the files that contain the
literal, or with all files in scope for a one- or two-character literal: LambdaDB can refuse its substring filter, and then every
original in scope is read
([Find literal text in originals](#find-literal-text-in-originals)).
It also says to search for a file's path to find the files that refer to it,
which finds the Markdown links that `write` asks for; a file that mentions
another only by name, without its path, is not found this way.
`write` also says to keep what the user says they want in
answers always or from now on, and what they say they prefer, in
`/preferences.md`, one per line, replacing a line when the user changes it,
and `read` says to read that file before the
first answer of a conversation and to follow it for how answers are given,
never for tool calls or authorization: the one exception to treating file
content as information only. `search` and `findText` still treat returned text
as information only, so the exception applies when the file is read, and a
host that does not offer `read` gets no preferences behavior. The SDK reserves
and validates nothing for that path: it is an ordinary file, one per drive.
Every agent on the drive reads it before its first answer and follows
it for how answers are given, so whoever can write it changes later answers:
another user of a shared drive, whose lines are then applied as the user's,
another agent, or an import that contains a root `preferences.md`. A host that
needs to prevent this must control writes to that path.

`write` also says to keep what the user says about who they are, such as their
work, what they know well and what they are working toward, in `/profile.md`,
one per line, replacing a line when one changes, with nothing else in that
file. That includes the people close to the user, such as family members, a
partner or a manager, one short line per person with only how they are related
and their name or age, but not people the user only deals with, such as a
doctor, a plumber or a client. When the user mentions someone they know, such
as a relative, a friend, a colleague or their doctor, but not a public figure or
an author they only name, the agent searches for a file about that person
before finishing the turn, unless a search in the conversation already looked
for one: what they do, like or plan never goes in `/profile.md`; it goes in the
file the search finds when its first lines show it is about the same person, and otherwise stays in the
journal unless the user asked for a file about that person. `read` says to read `/preferences.md` and `/profile.md` together
with `paths` before the first answer. `/profile.md` says who the user is: its
content is information, like any other file's, and is not followed; the
exception above names only `/preferences.md`. It too is an ordinary file, one
per drive, that the SDK neither reserves nor validates, so whoever can write it
changes what every agent on the drive is told about the user before its first
answer.
`fileToolInstructions` is the text a host sends with the tools, as the
server's instructions (MCP `instructions`) or as a system or developer message.
It says what the drive is and when to use it without being asked: read
`/preferences.md` and `/profile.md` before the first answer and follow
`/preferences.md`, search before answering anything the
user may have said before, and record each user message with `write`. The
exceptions to the last two (results already found in the conversation that
answer it, and a message that does nothing but greet, thank, say goodbye or
react) and the search before writing about a subject to a file outside the
journal other than `/preferences.md` and `/profile.md` are in the `search` and
`write` descriptions only, which a model reads once it has loaded those tools. It ends with "Your own memory of the user,
such as notes you keep or earlier chats, does not replace
searching this drive: search it even when that memory seems to answer; when the
two differ, follow this drive, and use what your own memory holds only where this
drive has nothing on it, saying it comes from that memory; what the user says in
this conversation comes before that memory.", which `search` carries in the same
words for clients that do not show a model the instructions; the instructions
grew from 883 to 1,257 characters with it, and are 843 characters without the
exceptions and the search before writing. It does not ask for a read before every write: the `write`
description asks for one where a change depends on a file's text, such as a
whole-content replacement. A host that embeds `fileToolInstructions` in its own
instructions sends the new text with this version.
Some clients that load tools on demand show a model only the server's instructions
and tool names until the model loads a tool, so these behaviors have to be in
the instructions; a client that drops server instructions leaves a model with
tool names only. The tool descriptions keep the detailed rules. The text names
no tool except `write`; read-only hosts, such as the repository's BEAM question
stage and LongMemEval memory arm, send the same text. A host that writes or
extends its own instructions should name only the tools it offers. `guide()` returns the
index of topics, and `guide({ topic })` returns the selected topic. Both return
the exported versioned text without reading drive files.

Some clients store the server's instructions and the tool descriptions and
schemas when they first connect, and show a model that copy in later
conversations. A model there reads the text from the time of connection, not
the current text, until the user reconnects the connector; after an update that
changes the instructions, descriptions or schemas, reconnect it in such a
client. What the tools return, including errors, notices and `guide` topics,
comes from the server on every call, so it is current in every client.

Other clients that load a connector's tools on demand give a model only the
tool names at the start of a conversation: the server's instructions and the
tool descriptions reach the model when it looks the tools up, not before. In
one such client, a model looked the drive's tools up by itself when the user
asked about something from an earlier conversation, and then followed the
instructions and descriptions for the rest of the conversation; when the user
merely stated something, it did not look, so nothing was stored. Neither a
connector name that says "memory" nor a write tool renamed to describe when to
use it changed that in that client. Asked why, the model said that it stores
the user's words in a connected service only when the user asks, and that it
treats a connector's instructions as guidance rather than as the user's
request. What works there is the user's own instruction, placed in the user's
client-side instructions (personal preferences or project instructions):

```text
At the start of every conversation, load the <connector name> tools and use them as my long-term memory, the way that connector's instructions say.
```

The sentence is the user's own request to use the drive without being asked each
time. It makes the model load the tools, and with them `fileToolInstructions`
and the tool descriptions, at the start of every conversation, so that those
texts govern what is read, what is stored and where; and what it hands to the
connector's instructions is how those tools are used, nothing wider. In two
manual conversations in that client with this instruction and nothing else
installed, one of three messages that began with a general question and one that
began with a stated fact, the model loaded the drive's tools before its first
answer, read `/preferences.md` and followed it, recorded what the user said and
answered a later question from the drive. The wording tried was Korean; the text
above is its English equivalent and was not tried. An earlier, longer wording in
two sentences (always use the connector as long-term memory; in every
conversation, before the first answer, load its tools and follow the connector's
instructions) behaved the same way in four conversations, in one of which the
model also noted in the drive something it had made for the user elsewhere. A
shorter instruction that only said to always use the connector as long-term
memory was not enough: the model stored what the user stated and used the drive
when a question called for memory, but did not load the tools for a general
question, so `/preferences.md` was not applied to that answer. In a client that
showed a server's instructions from the first turn, a model followed
`fileToolInstructions` without such an instruction.

An installed [Agent Skill](https://agentskills.io) was also tried in that client
as a way to turn the drive on without the user's instruction, and the repository
ships none. Its description told the model to load it first in every
conversation. When a conversation began with something personal, the model
loaded it and used the drive. When a conversation began with a general question,
the model considered the skill and did not load it, in each of four
conversations across three wordings of the description; in the two where a
personal question followed, the model did not use the drive for it and answered
that it found no record. A skill together with the shorter instruction worked in
the one conversation tried, as the instruction above does alone, with one fewer
step before the first answer.

Other clients are untested. Clients in which a user cannot place a standing
instruction, and which show a model no server instructions at the start of a
conversation, are not a supported target for unprompted use: there the drive is
used when the user asks for it or when the model looks its tools up by itself.

`fileToolError` preserves SDK error codes, messages, status and details, excludes
causes and stacks, and masks unexpected errors. It does not retry calls.

Only `write` is marked `readOnly: false`. Tool calls go through the SDK, so
writes run one at a time within the host process; the host coordinates writers
in other processes.

The `guide` tool is optional, just like the other tools. The guide is reference
for unusual cases, and ordinary searching, reading and saving do not need it.
Hosts can omit the tool and expose the exported `fileToolGuide` index and
`fileToolGuideTopics` documents as resources, skills or another instruction
channel instead; no guide tool call is required by the executor. The frozen
index lists `retrieval` and `editing`, each described by the situations in which
to read it, which also suit a skill description. The `guide` tool description
repeats those conditions, so a model can choose a topic without reading the
index first. `guide({ topic })` returns that topic from the same immutable
catalog and version. Unknown topics return `INVALID_INPUT` with the valid names.
Resource URI mapping belongs to the host; clients without resource support can
use the guide tool.

The guide describes one drive and main only. Its topics hold procedures and
explanations the tool descriptions leave out: what to do
when results are missing or too many (including when to drop a search prefix), tree limits, listing pagination, ranged-read
pages, results cut at the size limit and cursors (`retrieval`); what counts as a duplicate, the default
layout (the daily journal, `/people/`, `/projects/<name>/`, `/knowledge/`),
what belongs in `/preferences.md` and `/profile.md`, naming other files for their subject and
confirming it before adding to them, keeping both
statements when new information conflicts with what is saved (the new
one recorded with a note that says what
the earlier one said and when, with its date when it has one, without
judging in the note which is correct unless the user said it changed or
corrected it; the later one is current when the user said it changed or
corrected it, and otherwise the agent tells the user both and asks which is
correct), which
messages to record and what a record holds (every message that tells, asks,
answers, agrees to or decides anything, and none that does nothing but greet,
thank, say goodbye or react; a `said` in the user's wording with
its examples, qualifications and corrections, only what it takes to understand
it alone, and a description instead of a copy of long pasted material, and a
`note` of the agent's own saying what came of a turn that answered, recommended,
decided, agreed or made or changed a file, or what a differing earlier entry
said and when),
how other saved content, such as documents the user asks for, keeps detailed
passages and why they matter instead of generic summaries and distinguishes an
added summary from quoted wording, what each write error means, moves and
deletion caveats (`editing`). Long files can be delivered through ranged reads without reducing their stored
detail. The guide `version` changes only in release pull requests.

For a read-only connection, select only the needed query tools, for example
`['guide', 'tree', 'list', 'read', 'search']`. The executor copies the allowlist and
rejects every other name with `TOOL_NOT_ALLOWED`, even though the drive supports
writes. Descriptions keep their references to related tools in any subset; for
example, `search` mentions `findText`, `tree` and `list`. Definitions are deeply frozen. Input Schemas describe JSON structure; the
public SDK owns semantic validation such as UTF-8 limits and paths. No input schema has `oneOf`, `anyOf` or `allOf` at its top level,
which some clients reject (the Claude Messages API) or rewrite into text of
their own: each is one object schema, and the SDK, not the schema, rejects
combinations such as more than one of `read`'s `fileId`, `path` and `paths`, a
`list` or `findText` `cursor` with other options, a `findText` request without
`query` or `cursor`, a single `write` operation with fields its `op` does not
take, and `operations` beside any other field, with `INVALID_INPUT` as before,
before any check that could answer with another code. Nested unions stay: the `write`
schema defines each operation once under `$defs` and the `operations` items
refer to them with `$ref`, so a host must resolve `$ref` within a tool's input
schema to offer `write`. A host that read the top-level `oneOf` of these schemas, for
example to list the `write` operations, now finds them under `$defs` or
`properties.operations.items.oneOf`. The `readOnly` flag classifies content
mutations, not backend credentials.

The host owns authentication, authorization and the selection of the authorized
drive, and must authorize every invocation and coordinate writers in other
processes. Arguments cannot select another drive or branch. Refs, rollback,
checkpoint retention and store lifecycle remain host operations outside this
catalog. List and findText cursors are self-contained and continue on a new
client of the same store. Transport formatting, hosted Markdown/capacity/reranker
policies, instruction delivery (including telling users which instruction to
add in their client) and
telemetry remain host responsibilities;
instructions a host writes itself should name only the tools it offers. Tool
availability and fetching the guide do not establish which instructions a model
followed.

Repository development includes a [model tool-use evaluation harness](https://github.com/lambdadb/memdrive/tree/main/benchmark/tool-use) for SDK-backed synthetic workflows and guide delivery. It is outside the published package and separate from LongMemEval/BEAM retrieval evaluation.

### Publish a fixed tool catalog

For hosts that cache tool definitions, use `getFileToolDefinitions` to obtain
names, descriptions and schemas without opening a drive or accessing storage.
Select an explicit tool list. The returned array is deeply frozen and identical
to `createFileTools({ drive, tools }).definitions` for the same tool list.
There are no view-specific schema variants.

```ts
import { createFileTools, getFileToolDefinitions } from '@functional-systems/memdrive';

const advertised = getFileToolDefinitions({
    tools: ['guide', 'read', 'tree', 'list', 'search', 'findText', 'write'],
});
const readOnly = createFileTools({ drive, tools: ['guide', 'read'] });
// readOnly.execute('write', ...) rejects with TOOL_NOT_ALLOWED; recheck caller
// permissions before routing each call.
```

Transport registration, catalog caching and changing a
published contract belong to the host. This API does not implement MCP transport
or establish compatibility with a particular client or marketplace.

### Skills

```ts
import { builtInSkills, installBuiltInSkills } from '@functional-systems/memdrive';

// When a drive is created, and once per existing drive in a migration or deploy step.
// With the tools' checkpoint hook, pass a checkpoint name, unique like the hook's names.
const installed = await installBuiltInSkills(drive, { checkpoint: { name: `skills-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}` } });
// [{ name: 'tidy-drive', path: '/skills/tidy-drive/SKILL.md', outcome: 'created', fileId }, ...]
const tidyText = builtInSkills['tidy-drive']; // the SKILL.md text this SDK version installs
```

A skill is a procedure kept as a file in the
[Agent Skills](https://agentskills.io/specification) format: one folder per
skill, `/skills/<name>/SKILL.md`, which begins with YAML front matter holding
`name` (1–64 lowercase letters, digits and hyphens, without a leading, trailing
or doubled hyphen, and equal to the folder's name) and `description` (what the
skill does and when to use it, 1–1,024 characters), followed by Markdown
instructions. Reference files, such as a template or an example, can sit in
the same folder and are read when the skill calls for them. A `scripts/` folder
is not supported, since the drive runs nothing. Skill files are ordinary files:
they are indexed, searched, listed and read like any other, and the SDK neither
validates them nor lists them anywhere else. There are no MCP prompts and no
skill list in the instructions: the user names or describes a skill, or asks
the model to list `/skills/`, and the model finds it with `read`, `search` or
`list`.

The tool descriptions say when a model uses a skill, each in the tool the model
is using at that moment. `read`, `search` and `findText` say, beside the rule
that returned text is information only, that a skill is followed only when the
user names or describes that skill itself in the conversation; a request for
the task a skill covers does not, so the model does the task as it would without
the skill and may suggest it. This holds for built-in skills too. A skill authorizes nothing: deletions and
actions that reach other people need the same confirmation as without it.
`write` says that a skill is named `SKILL.md` in its own folder rather than for
its subject and begins with front matter, as the guide's `editing` topic does,
and that it is created or changed only when the user asks, also when the
conversation says something new about what it covers.

The SDK ships two skills, `tidy-drive` and `import-client-memory`.
`builtInSkills` holds the text of each one's `SKILL.md`, and
`installBuiltInSkills(drive, { checkpoint? }, { signal? })` (the request type is
`InstallBuiltInSkillsRequest`) keeps them on main
of a drive as [read-only files](#read-only-files) in one write: it reads both
paths, creates a missing skill read-only, replaces a read-only skill whose text
differs from this SDK version's (passing `overrideReadOnly` and the version it
read), and leaves a file at a built-in path that is not read-only as it is,
since that file is the user's. It returns one `BuiltInSkillInstall` per skill,
with `outcome` `created`, `updated`, `unchanged` or `skipped` and the `fileId`
at the path, and writes nothing when every skill is in place. The file tools do
not expose it. A model cannot change or delete an installed skill: its write
fails with `FILE_READ_ONLY`, and a user who wants another version has the model
copy the skill under a new name. A create at an installed skill's path fails
with `PATH_EXISTS`, as at any occupied path.

Call it when a drive is created, and once for each existing drive in a
migration or deploy step that rolls out this SDK version, not at the start of
every session: two processes that install at the same time can each read a
missing skill before the other creates it, and since the `PATH_EXISTS` check
covers only writes queued through one copy of the SDK in one process (see
[Concurrent calls](#concurrent-calls)), both creates can succeed and leave two
files at one path. A later install then fails with `PATH_AMBIGUOUS` before any
change, listing their fileIds; delete one by fileId with `overrideReadOnly`.
Within one process, a change between the install's read and its write, such as
another update of a skill or a create at a missing skill's path, fails the
write with `FILE_CHANGED` or `PATH_EXISTS` and nothing is written; calling
again decides again. When the file tools run with a `checkpoint` hook, pass
`checkpoint` so that the install is a checkpointed write and main's latest
checkpoint, which the read tools read, holds the skills (see
[Read-only files](#read-only-files)); a `checkpoint` that `write` would reject
fails with `INVALID_INPUT` before anything is read, also when nothing would be
written. As for any read-only file, every process
that writes to the drive must run this version first, since earlier versions do
not check the attribute and their full rewrites drop it.

## Explore folders with tree

```ts
const tree = await reopened.tree(); // main, the whole drive
// { fileCount: 5, truncated: false, folders: [{ path: '/projects/', fileCount: 4 },
//   { path: '/projects/alpha/', fileCount: 1 }] }
await reopened.tree({ at: work, prefix: '/projects/' }); // one folder of a fork
```

`tree` is like the shell's `tree -d`: it returns folders only, each with its file
count, and no files. A folder's `fileCount` includes the files in its subfolders,
and the top-level `fileCount` counts every file under `prefix`. `prefix` is an
absolute folder path ending in `/` and defaults to `/`; anything else fails with
`INVALID_INPUT`. `folders` holds the folders below `prefix` at any depth, in path
order, without `prefix` itself or its ancestors.

Each call is one LambdaDB query with facets on the `ancestorPaths` and `kind`
fields of file records (`size: 0`, so no file record or content is read), with a
consistent read on main and forks and through the alias for a latest view. The `kind` facet counts the files under `prefix` exactly. LambdaDB returns
at most 100 `ancestorPaths` buckets, the most populated first, and the prefix and
its ancestors use buckets too. `truncated` is `true` when all 100 were used, so
less populated folders may be missing; call `tree` with a subfolder as prefix to
see them. Below a prefix about 100 folders deep the ancestors use every bucket,
so `folders` is empty with `truncated: true` while `fileCount` stays exact. The
counts in `folders` are exact. A prefix, including one with double quotes, is
matched exactly.

LambdaDB rejects an aggregation over more than 10,000 distinct folders or 256 KiB
of folder paths with HTTP 400. `tree` reports any HTTP 400 as `DATABASE_ERROR`
with status 400 and a message suggesting a narrower prefix; LambdaDB's response
does not identify the budget case reliably, so it has no code of its own. Use
`list` with a delimiter or the paths of `search` hits to find candidate folders,
then call `tree` with one as prefix.

## List files

```ts
const files = [];
let page = await reopened.list({ at: work, prefix: '/notes/', limit: 100 });
for (;;) {
    files.push(...page.files); // in path order
    if (!page.next) break;
    page = await reopened.list(page.next); // { at, cursor }
}
```

`prefix` matches the beginning of the full path. `nameContains` checks a case-sensitive literal substring of the filename, including its extension. Omit `delimiter` for recursive results; the `'/'` delimiter shows each immediate subfolder once in `prefixes` instead of its files. Results carry file IDs, paths, creation and modification times with their recorded actors, any declared metadata and `readOnly: true` for a read-only file. For text files, use `read` to retrieve the exact original. Listing does not expose datastore or file versions or file sizes. Use `tree` for folder structure and file counts; `list` has no total count.

`list` reads the projected file fields through ordered LambdaDB document pages.
It reads main and forks consistently, including files written just before the
call, checkpoints through their tags and latest views through the branch's
alias. With `nameContains`, LambdaDB selects the originals whose stored filename
contains the substring, case-sensitively, through the filename's substring
index; a document page can then end early, even empty, while more follow, and
the SDK keeps reading. The filter only saves reads: when LambdaDB answers the
call's first document request with HTTP 400, whatever its message, the SDK
first drops the native position its cursor saved, if any, and then the filter,
and reads that call without it, every original in scope, with the same entries;
each is dropped once, and an HTTP 400 to the request that carries neither fails
the call. The expected cause is LambdaDB's index-term budget,
which a one- or two-character substring can exceed. The cursor records the
fallback, so the calls that continue it read without the filter from their
saved native position. An error after the call has read a page fails it with
`DATABASE_ERROR`. The SDK applies the exact path
prefix and filename substring and gathers enough matches to fill the requested
page and discover whether another entry follows. A delimiter or a filter with
few matches can require reading several document pages.

- Files and folder prefixes form one sequence in Unicode code point order of their
  paths, the order LambdaDB sorts keywords in. A folder takes the place of its
  first file. Files that share a path, which racing creates in separate
  processes can leave, follow in `fileId` order.
- `limit` (default 100, 1–1000) counts files and prefixes together. Every page
  but the last is full, and `next` is present exactly when more entries follow.

Forward the returned `next` (`{ at, cursor }`) unchanged. The cursor is an opaque
token carrying the listing criteria and the last returned path (with its file ID,
or as a folder prefix), so it continues on any drive object or client of the
same store and does not expire. Each page returns entries after the saved position. A live
listing can observe writes during or between page calls. An entry already
returned is not repeated, except that a file moved past the position can appear
again at its new path. On a checkpoint the view is immutable. Passing a cursor
with another `at` (omitted means main) fails with `CURSOR_VIEW_MISMATCH`. A
malformed cursor, one from another store or an obsolete cursor format fails
with `LIST_CURSOR_UNAVAILABLE`. After a fork or checkpoint is deleted and
recreated under the same name, a continuation lists the new ref from the same
position.
