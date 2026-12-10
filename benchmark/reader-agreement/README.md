# Reader agreement

A cheap pre-check of text that a model reads. Several reader models are given
the SDK's model-read text and a conversation situation and asked what the text
requires the assistant to do there. When the readers give different answers,
the text can be read more than one way; when they agree on an answer other than
the one intended, the text says something other than what was meant. A wording
candidate can be checked against the current text before it is in `src/`.

This does not decide a change. The side-by-side agent measurement of the
[model tool-use harness](../tool-use/README.md), as
[CONTRIBUTING.md](../../CONTRIBUTING.md#text-that-a-model-reads) describes,
remains the gate.

## What it detects and what it does not

It detects reading ambiguity: a rule whose boundary readers place differently,
a category with no stated inside and outside, and two rules that a reader asked
about the situation weighs differently. With an intended answer it also shows
text that readers agree to read against intent.

It does not show what an agent does. A reader sees the whole text at once,
including the guide topics, is asked one question that points it at the rule,
and takes no action; an agent sees the instructions and tool definitions,
reads guide topics only when it calls `guide`, and must notice a rule while
doing something else. Two rules that each read clearly can still conflict when
an agent acts, and an agent can ignore a rule every reader agrees on. Result
notices and error messages are not part of the text, since the package does
not export them. Agreement among readers is not correctness, and agreement on
a few cases says nothing about situations no case covers.

## Run

Use Node 22+ and run `npm ci` first. Each run writes to a new directory;
runs belong under ignored `artifacts/`.

```sh
# The example cases with the default readers and samples: 60 calls.
npm run benchmark:reader-agreement -- --env-file .env.local

# Two readers, one sample, with a wording candidate beside the current text:
# 16 calls on the example cases.
npm run benchmark:reader-agreement -- --env-file .env.local \
  --readers claude-haiku-5-5,gpt-6-luna --samples 1 \
  --candidate artifacts/my-candidate.json --output artifacts/reader-agreement/my-check

# Your own cases with the default readers and a candidate.
npm run benchmark:reader-agreement -- --env-file .env.local \
  --cases artifacts/my-cases.json --candidate artifacts/my-candidate.json
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--cases` | [example-cases.json](example-cases.json) | Cases file. |
| `--candidate` | none | Replacements file; adds a `candidate` arm beside `current`. |
| `--readers` | `claude-opus-5-5,claude-sonnet-5-5,claude-haiku-5-5,gpt-6.1-sol,gpt-6-luna` | Reader models; `claude-*` go to the Anthropic Messages API, others to the OpenAI Responses API. |
| `--samples` | `3` | Answers per reader, case and arm. |
| `--concurrency` | `8` | Requests in flight at once. |
| `--output` | `artifacts/reader-agreement/<time>` | New output directory. |
| `--env-file` | none | File to read `LLM_API_KEY` (OpenAI) and `ANTHROPIC_API_KEY` from; Claude readers can also use an `ant auth login` profile. |

The current text is that of the built package (`npm run benchmark:reader-agreement`
builds it first), so uncommitted changes in `src/` are part of it. The manifest
records the source commit and the SHA-256 of each arm's prompt, and the prompt
itself is saved next to it.

### Cases

A cases file is `{ "cases": [...] }`. Each case has:

- `id`: unique.
- `conversation`: the steps before the new message (default none). A step is
  `{ "user": "..." }`, `{ "assistant": "..." }` or
  `{ "call": "<tool>", "args": {...}, "result": ... }`.
- `message`: the new user message.
- `turn`: the steps already taken in the current turn (default none).
- `question`: one question about what the text requires next.
- `answers`: the answers a reader chooses from (default `["yes", "no"]`). Replies
  are matched ignoring case and surrounding space, so no two answers may differ
  only in those.
- `intended`: optional, the answer the product rule intends; it must be one of
  `answers`. Without it a case reports agreement only.

Unknown keys are refused. Write cases from synthetic content, never from
personal memory. Ask about one rule per question and phrase the question in
neutral terms, since a reader takes its terms as a hint. The
[example cases](example-cases.json) show the form; a real check needs cases on
both sides of the boundary a change moves.

### Candidates

A candidate file is `{ "replacements": [{ "in": ..., "from": ..., "to": ... }] }`,
applied in order to the current text. `in` names one surface: `instructions`,
`guide` (the guide index), `guide:<topic>`, `tool:<name>` (a tool description)
or `schema:<name>` (every string in a tool's input schema, such as its field
descriptions). Each `from` must occur exactly once in its surface, so a
candidate written against other text fails instead of changing nothing.

## Output

- `manifest.json`: protocol, readers, samples, arms, cases, replacements,
  request settings, retry policy, package version, source commit, the prompts'
  file names and SHA-256, and the start and finish times.
- `prompt-<arm>.txt`: the exact system prompt of each arm.
- `answers.jsonl`: one row per call as it completes: arm, case, reader, sample,
  the model the provider returned, the answer (null when the reply has none of
  the case's answers), the reader's one-sentence reason and reply, token usage
  and time. A failed request keeps only its HTTP status and error identifiers or
  its connection cause.
- `summary.json` and `summary.md`: per case and arm, the answer counts overall
  and per reader, agreement, accuracy and verdict; per arm, calls, failures,
  unparsed replies, tokens, verdict counts and mean accuracy.

## Protocol

This is protocol `memdrive-reader-agreement-v1`.

- The text is `fileToolInstructions`, the definitions of all seven tools from
  `getFileToolDefinitions` (name, description and input schema), the guide
  index and every guide topic, from the public package API.
- The system prompt frames that text as what an assistant is given and asks the
  reader to state what it requires, as written, not what would be best. The
  user prompt renders the conversation, the new message, the current turn, the
  question and the answers, and asks for one JSON object with a one-sentence
  `reason` and an `answer`.
- Requests have no tools and at most 16,000 output tokens; OpenAI requests set
  `store: false` and use the model's default reasoning, Claude requests use the
  Anthropic transport's default `low` effort. Both use the shared retry policy
  of [openai.mjs](../openai.mjs) and a 300-second limit per attempt.
- Requests alternate between readers and arms, so both arms are asked over the
  same period.
- Agreement is the share of a case's parsed answers that give its most common
  answer, and accuracy the share that give the intended one. A case is `split`
  below 80% agreement; otherwise it is `agreed` without an intended answer,
  `as intended`, or `against intent`.

A change to the text assembly, the prompts, the request settings or these
definitions changes the protocol version. Earlier one-off rounds of this method
for the rules wording of the tool-use benchmark asked several questions per
case and some left out the guide topics; their numbers are not comparable with
this protocol's.

## Cost

Each call sends the whole text: on the text of `457326c`, about 11,000 input
tokens to a Claude reader and 7,800 to an OpenAI reader, and replies of 80 to
250 output tokens. A run makes readers × samples × cases × arms calls: 15 per
case and arm with the defaults, 60 for the example cases and 120 with a
candidate. A check of a wording change with 20 cases makes 600 calls with the
defaults, about 5.8 million input tokens.

## Tests

[test/reader-agreement.test.mjs](../../test/reader-agreement.test.mjs) runs in
`npm test` without network or credentials. It checks text assembly from the
public API, candidate replacement, case validation, reply parsing, agreement
and verdicts, and a run with injected transports, including failed requests and
the output files. It does not establish any reader's behavior.
