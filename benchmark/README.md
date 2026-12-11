# Benchmarks

Repository-owned evaluations are Node.js development tools outside the
published npm archive. They consume the public file SDK and own their
source preparation, model requests and evaluation logic.

- [LongMemEval](longmemeval/README.md) uses reusable per-question file corpora for
  `single_pass` and `agentic` retrieval with optional answering and judging.
  Its [memory arm](longmemeval/README.md#memory-arm-answering-from-a-journal-store-with-the-file-tools)
  answers each question from a code-built journal store with the SDK's read-only
  file tools, beside full-history reference arms, and judges with LongMemEval's
  per-type prompts.
- [Original BEAM](beam/README.md) uses a reusable file corpus per conversation
  for single-pass retrieval and offline answer preparation.
- [BEAM session replay](beam/README.md#session-replay-how-a-model-uses-the-file-tools) feeds one conversation's user utterances, session by session, to a Responses model with the SDK's seven main-only tools, makes every write a host-checkpointed write, and counts tool calls, writes by kind, files created and updated, lookups before creates, the first tool of each session, `tree`, `list`, `search`, `findText` and `read` use, and the drive's tree and inventory after each session. It uses the native-client fixture or, optionally, a retained LambdaDB store, and reports process counts and timings for that model, not agent-application behavior. Its question stage asks the conversation's probing questions against a retained LambdaDB store with read-only tools and judges each rubric item with upstream BEAM's prompt.

- [Model tool use](tool-use/README.md) exposes the SDK tool catalog to a Responses model and evaluates seventy-four synthetic scenarios, guide delivery and instruction profiles. It uses the real SDK on a native-client fixture; scripted smoke, model measurements and live database validation are distinct.
- [Reader agreement](reader-agreement/README.md) gives several reader models the SDK's model-read text, optionally with a wording candidate applied, and a conversation situation, and measures how far their answers to a question about what the text requires agree. It is a pre-check for reading ambiguity, not a measurement of agent behavior.

Keep datasets, credentials, receipts and reports under ignored `artifacts/`.
Synthetic benchmark tests run with `npm test`; ordinary CI makes no live
database or model calls.
