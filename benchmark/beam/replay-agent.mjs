// One replayed session: user utterances are sent in order to a Responses model
// that has the MemDrive file-tool catalog. The model sees only what an MCP
// deployment could deliver: the utterances, the SDK tool definitions and results,
// and optional server instructions. Nothing else is injected.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { get_encoding } from 'tiktoken';
import { createFileTools, fileToolError, getFileToolDefinitions } from '@functional-systems/memdrive';
import { openAI as openAITransport, requestFailure } from '../openai.mjs';

// v41: the SDK's read, search and findText descriptions say beside their data rule when a skill, a file
// /skills/<name>/SKILL.md, is followed (only when the user names or describes that skill itself) and that it authorizes
// nothing; the write description and the editing guide topic say how a skill is named, and the write description that a
// skill is created or changed only when the user asks. The instructions, the other descriptions, tool behavior and the
// store layout are unchanged.
// v40: of the SDK's tool descriptions, tree, list, findText and read no longer restate what their schema fields say
// (defaults, limits, what an option does), tree no longer points to search nor list to tree, and findText's query and
// limit fields are shorter; write asks for all of a turn's changes in one write call without describing the operations field,
// no longer says what its result holds, and says that what someone the user knows does, likes or plans never goes in
// /profile.md, as the editing guide topic does. The instructions, the search and guide descriptions, tool behavior and the
// store layout are unchanged.
// v39: the SDK's fileToolInstructions no longer carry the exception for results already found in the conversation, the
// exception for a message that does nothing but greet, thank, say goodbye or react, or the sentence asking to search
// before writing about a subject to a file outside the journal other than /preferences.md and /profile.md; the search and
// write descriptions still state them. Tool behavior and the store layout are unchanged.
// v38: the SDK's fileToolInstructions and the search description carry the same sentence, the instructions at their end
// and the search description before its data rule: the model's own memory of the user, such as notes it keeps or
// earlier chats, does not replace searching this drive, which is searched even when that memory seems to answer; when
// the two differ, follow this drive, and use what that memory holds only where this drive has nothing on it, saying it
// comes from that memory; what the user says in the conversation comes before that memory; tool behavior and the store
// layout are unchanged.
// v37: the write description says that something new about the subject of an existing file outside the journal other than
// /preferences.md and /profile.md goes in that file beside what it says unless the user asks to change the file, also when
// the two differ and the agent tells the user both and asks which is correct; tool behavior and the store layout are
// unchanged.
// v36: the instructions and the search and write descriptions name the files that searching before a write and naming a
// file for its subject leave out as "outside the journal other than /preferences.md and /profile.md"; the tool
// descriptions, schema field descriptions and guide topics name the drive rather than LambdaDB, say files and their
// text rather than originals and no longer mention the ranges of search hits; list and findText each describe their own
// cursor; the update operation's version says where it comes from as the single operation's does; every fileId says it
// comes from an earlier tool result; and the guide description no longer ends with "Omit topic for the index. Reads and
// creates no drive files.". Error messages the tools can return say the drive, files or the file's current text instead
// of LambdaDB and originals, with the same codes and details. Tool behavior and the store layout are unchanged.
// v35: the instructions, the write and search descriptions and the guide's editing topic change what is recorded and
// searched: a message that does nothing but greet, thank, say goodbye or react is not recorded; a note is added when the
// turn answered, recommended, decided, agreed or changed a file outside the journal; a new fact about the subject of an
// existing file outside the journal is added to it, and a new file outside the journal is created only when asked; results
// found earlier in the conversation answer a follow-up unless the user said it changed or asked to check again; and of
// differing entries the later one is current when the user said it changed or corrected it, otherwise both are told and
// the user is asked; and /profile.md includes the people close to the user, one short line per person, while for someone
// the user knows the agent searches for a file about that person and adds what they do, like or plan to it when it is
// the same person, otherwise leaving it in the journal. Tool behavior and the store layout are unchanged.
// v34: the write description and the guide's editing topic no longer ask not to record a question that only asks for what
// the drive already holds, so every user message is recorded; tool behavior and the store layout are unchanged.
// v33: the search tool takes only query, limit and prefix and always searches in hybrid mode; an input with mode or
// embeddingQuery fails with INVALID_INPUT. The query description asks for a sentence or question that includes the names,
// identifiers or terms known, and the search description and the guide's retrieval topic no longer mention modes or
// embeddingQuery; the store layout is unchanged.
// v32: the tree description asks for a call before deciding where a new file belongs, no longer at the start of a
// conversation; tool behavior and the store layout are unchanged.
// v31: the write description asks, before creating a file named for its subject, to search for one about the same
// subject and add to the file found instead of creating a duplicate; tool behavior and the store layout are unchanged.
// v30: the search tool takes no rerank or filter, findText no filter and write operations no metadata; an input with any
// of them fails with INVALID_INPUT. The schemas, the search, findText and write descriptions, the embeddingQuery
// description and the guide's retrieval and editing topics no longer mention reranking or declared metadata, and search
// results have no reranked. The store layout is unchanged.
// v29: the write description asks a file outside the journal to refer to a person, project or subject that has its own
// file as a Markdown link with its drive path, and the findText description says to search for a file's path to find the
// files that refer to it; tool behavior and the store layout are unchanged.
// v28: a model request rejected with HTTP 400 is sent again once, unchanged, apart from the retries after HTTP 429, 5xx
// and failed connections, and receipts record it among the retries with the error's type and code; a request that fails
// with an HTTP status records the error's type and code too. The tools and the store layout are unchanged.
// v27: the boundary chunker leaves a journal file's note lines out of a chunk's window and indexed text, so a chunk of
// /journal/ holds as many said lines as without notes and search ranks entries by what the user said; the tools, the
// store layout and what search returns are unchanged.
// v26: the write tool offers record, which takes the user's message and an optional note and stores a journal entry the
// tools format and date; create and append by path under /journal/ fail with INVALID_INPUT, and the write description and
// the guide's editing topic describe record. The tools' clock is the session's date at noon UTC, plus one millisecond per earlier session, the date the session's
// developer message gives, so every write of a session is dated then and a record goes to /journal/<session date>.md at
// 12:00 (a session without a date uses the system clock); a note line names the agent Assistant, the host's fixed name.
// The store layout is unchanged.
// v25: with --instructions sdk the SDK's fileToolInstructions ask to search before writing and to update the file found,
// no longer to read before every write; tool definitions and the store layout are unchanged.
// v24: the write tool's delete takes an optional version, the write description no longer asks for a read before an
// update, move or delete and asks for the version of a whole read to replace a file or to delete it because of what it
// says, and the guide's editing topic says the same; the store layout is unchanged.
// v23: the read, list, findText and write input schemas have no top-level oneOf, anyOf or allOf; which properties go
// together is left to the SDK, which rejects the same inputs, and the write op property description says that a single
// operation has the fields of one operations item; the store layout is unchanged.
// v22: the write description and the guide's editing topic no longer ask to leave health, financial and account details
// out of /profile.md; the store layout is unchanged.
// v21: the findText description says its cost grows with the originals that contain the literal but can grow with all
// originals in scope, as for a one- or two-character literal, and the search query description asks for what is needed
// in semantic or hybrid search instead of semantic search; tool behavior and the store layout are unchanged.
// v20: with --instructions sdk the SDK's fileToolInstructions, and the read description with paths, ask for
// /preferences.md and /profile.md before the first answer; the write description and the guide's editing topic keep what
// the user says about who they are in /profile.md, one per line, replacing a changed line, without health, financial
// and account details unless asked; the store layout is unchanged.
// v19: the write description files a document the user asks for under /people/ (one file per person), under
// /projects/<name>/ when it is something the user is making or doing, even when it is its folder's only file, and otherwise under
// /knowledge/, which holds what is known about a subject such as a company, a product or a policy; it no longer names
// /companies/. The guide's editing topic says the same; the store layout is unchanged.
// v18: the input schemas define each write operation once and refer to it from the single and batch forms, and the
// read, list and findText unions only say which properties go together; descriptions, accepted inputs and the store
// layout are unchanged.
// v17: LambdaDB selects the originals that findText reads, and the files that list reads for nameContains, through
// substring indexes, so findText pages can end at other hits and fewer of them are empty; hits and list results are
// unchanged. Stores of v16 and earlier have an earlier index layout, which the SDK no longer opens.
// v16: with --instructions sdk (the default), the SDK's fileToolInstructions says when to use the drive without being
// asked (read /preferences.md before the first answer, search before answering, record each user message with write);
// the tool definitions and the store layout are unchanged.
// v15: keyword and hybrid search match each chunk's embedded text, a Markdown chunk's heading path with its text, instead
// of the chunk text alone; stores of v14 and earlier have the earlier chunk index layout, which the SDK no longer opens.
// v14: in text mode the search tool searches in hybrid mode when the model gives no mode, and its description and
// schema say so.
// v13: each search tool result keeps its ranked hits within the tools' result size limit (40,000 bytes of JSON), with a
// notice counting the lowest-ranked hits left out; the tool definitions are unchanged.
// v12: an append the write tool sends adds its content as a new paragraph, and the write description says so.
// v11: as v10 without its checkpoint of the empty store before the first session, which LambdaDB rejects with HTTP 400,
// so no live v10 run got past it; reads before the first write read main itself. v10: with the host's checkpoint hook, read, tree, list, search and findText read main's latest checkpoint instead of
// main itself, so the model never reads a write in progress or one that was restored away. v9: whole reads and the results of creates and full-content updates carry the file's version, a full-content update
// requires it (VERSION_REQUIRED without it, FILE_CHANGED when the file changed since), and the text-mode write description,
// write schema and cut-page notice say so. v8: the read tool limits each result to 40,000 bytes of JSON: a long file returns as a page with next and a
// paths batch returns { files, unread? } instead of an array. v7: a model request whose connection failed before a response is also retried, retries record the
// connection error's code and a failed request's receipt its cause. v6: a model request the service
// rejected with HTTP 429 or 5xx is retried, and receipts record the retries. v5: `search` offers a path `prefix`. v4: text-mode `write` offers `append` and
// its results carry no file content. v3 offered the seven main-only tools, with `tree` and a path-ordered, consistent
// `list`, and returned each written file's content; v2 offered six tools without
// `tree` and an unordered, eventual `list`; v1 used 16 tools with an `at` view
// selector and published forks with merge. Their runs are not comparable.
export const protocol = 'memdrive-beam-session-replay-v41';
/**
 * Replay protocols whose retained stores the question stage reads: from v3 on, stores share one document layout. Stores
 * created under v16 and earlier have an earlier index layout and open only after cleanup and a restore.
 */
export const readableProtocols = Object.freeze(['memdrive-beam-session-replay-v3', 'memdrive-beam-session-replay-v4', 'memdrive-beam-session-replay-v5',
    'memdrive-beam-session-replay-v6', 'memdrive-beam-session-replay-v7', 'memdrive-beam-session-replay-v8', 'memdrive-beam-session-replay-v9', 'memdrive-beam-session-replay-v11',
    'memdrive-beam-session-replay-v12', 'memdrive-beam-session-replay-v13', 'memdrive-beam-session-replay-v14', 'memdrive-beam-session-replay-v15',
    'memdrive-beam-session-replay-v16', 'memdrive-beam-session-replay-v17', 'memdrive-beam-session-replay-v18', 'memdrive-beam-session-replay-v19',
    'memdrive-beam-session-replay-v20', 'memdrive-beam-session-replay-v21', 'memdrive-beam-session-replay-v22', 'memdrive-beam-session-replay-v23', 'memdrive-beam-session-replay-v24',
    'memdrive-beam-session-replay-v25', 'memdrive-beam-session-replay-v26', 'memdrive-beam-session-replay-v27', 'memdrive-beam-session-replay-v28',
    'memdrive-beam-session-replay-v29', 'memdrive-beam-session-replay-v30', 'memdrive-beam-session-replay-v31', 'memdrive-beam-session-replay-v32',
    'memdrive-beam-session-replay-v33', 'memdrive-beam-session-replay-v34', 'memdrive-beam-session-replay-v35',
    'memdrive-beam-session-replay-v36', 'memdrive-beam-session-replay-v37', 'memdrive-beam-session-replay-v38',
    'memdrive-beam-session-replay-v39', 'memdrive-beam-session-replay-v40', protocol]);
/** The SDK's whole agent catalog, in its documented order. `--guide off` leaves out `guide`. */
export const toolNames = Object.freeze(['guide', 'read', 'tree', 'list', 'search', 'findText', 'write']);
export const guideSettings = Object.freeze(['on', 'off']);
/** The tools offered with a guide setting, from a full allowlist. */
export const withGuide = (tools, guide) => {
    assert(guideSettings.includes(guide), 'Use --guide on or off');
    return Object.freeze(guide === 'on' ? [...tools] : tools.filter(name => name !== 'guide'));
};
/**
 * Checkpoint names for the host hook, as the SDK README advises: a time and a random
 * suffix, so they stay unique across sessions and across any later run on the same store.
 */
export const checkpointName = () => ({ name: `turn-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}` });
// Host budgets, not model limits. The token estimator is cl100k_base.
export const limits = Object.freeze({ roundsPerTurn: 16, toolCallsPerTurn: 40, contextTokens: 120000, sessionTokens: 4000000,
    outputTokens: 8192, resultBytes: 64000, requestSeconds: 180, sessionSeconds: 3600 });

const failureMessages = {
    CONTEXT_BUDGET_EXHAUSTED: 'Context budget exhausted',
    TOKEN_BUDGET_EXHAUSTED: 'Session token budget exhausted',
    MODEL_IDENTITY_MISMATCH: 'Model identity mismatch',
    MODEL_RESPONSE_INCOMPLETE: 'Incomplete model response',
    MODEL_OUTPUT_INVALID: 'Invalid model output',
    MODEL_OUTPUT_UNSUPPORTED: 'Unsupported model output',
    MODEL_USAGE_INVALID: 'Missing usage',
    FINAL_TEXT_MISSING: 'Missing final text',
    TOOL_CALL_BUDGET_EXHAUSTED: 'Tool-call budget exhausted',
    TOOL_CALL_ID_INVALID: 'Duplicate or invalid call ID',
    TOOL_CALL_INVALID: 'Invalid tool call',
    ROUND_BUDGET_EXHAUSTED: 'Round budget exhausted',
    MODEL_REQUEST_FAILED: 'Model request failed or outcome unknown',
    SESSION_TIMEOUT: 'Session timed out',
};
export const failureCodes = Object.freeze(Object.keys(failureMessages));
export class ReplayFailure extends Error {
    constructor(code) {
        super(failureMessages[code]);
        this.code = code;
    }
}
function requireReplay(condition, code) {
    if (!condition) throw new ReplayFailure(code);
}

/** The catalog advertised for the whole run, unchanged from the SDK. */
export const toolDefinitions = (tools = toolNames) => getFileToolDefinitions({ tools });

/**
 * Execute model tool calls against main of one drive. The model receives the SDK
 * result unchanged, the SDK's normalized error, or an explicit delivery-limit error;
 * never a truncated result. `tools` is the SDK allowlist; a call outside it gets the
 * SDK's `TOOL_NOT_ALLOWED`. With `checkpoint`, every `write` call is a checkpointed
 * write; the event records the name the hook gave it, which the model never sees.
 * `now`, when given, is the tools' clock: it dates every write and, in UTC, the
 * journal file and minute of every record.
 */
export function createToolHost({ drive, resultBytes = limits.resultBytes, tools: allowed = toolNames, checkpoint, now }) {
    let named;
    const tools = createFileTools({ drive, tools: allowed, timeZone: 'UTC', agentName: 'Assistant', ...(now ? { now } : {}),
        ...(checkpoint ? { checkpoint: () => (named = checkpoint().name, { name: named }) } : {}) });
    return async function call(name, rawArguments, { signal } = {}) {
        let event;
        try {
            const args = JSON.parse(rawArguments);
            named = undefined;
            try { event = { name, args, ok: true, result: await tools.execute(name, structuredClone(args), { signal }) }; }
            catch (error) { event = { name, args, ok: false, error: fileToolError(error).error }; }
            // The hook runs once per write call that reaches the SDK; its tag exists only after a success.
            if (named !== undefined) event.checkpoint = named;
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            event = { name, rawArguments, ok: false, error: { code: 'INVALID_JSON', message: 'Tool arguments must be valid JSON.' } };
        }
        event = structuredClone(event);
        let output = JSON.stringify(event.ok ? event.result : { ok: false, error: event.error });
        event.delivered = Buffer.byteLength(output) <= resultBytes;
        if (!event.delivered) output = JSON.stringify({ ok: false, error: { code: 'TOOL_RESULT_TOO_LARGE',
            message: 'The operation completed but its result exceeded the host delivery limit. Inspect state; do not blindly retry a mutation. Use a bounded read or smaller query.' } });
        return { event, output };
    };
}

/**
 * Replay `turns` user utterances of one session in a fresh model conversation.
 * `state` is filled as the session runs so a failure keeps everything observed:
 * input items, request receipts, tool events and the number of utterances sent.
 * Each settled receipt and each tool event carries `elapsedMs` measured with `clock`; a
 * receipt's time includes rejected attempts and the waits before their retries, and its
 * `retries` lists each attempt the transport sent again: its HTTP status, or its connection
 * error's code, or for a resent HTTP 400 its status with the error's type and code.
 */
export async function runSession({ session, turns = session.turns.length, call, ask, model, instructions = null, definitions,
    budget = limits, signal, state = { input: [], requests: [], events: [], userTurns: 0 }, hooks = {}, clock = () => performance.now(), date = null }) {
    const encoder = get_encoding('cl100k_base');
    const tools = definitions.map(tool => ({ type: 'function', name: tool.name, description: tool.description,
        parameters: tool.inputSchema, strict: false }));
    const push = async item => { state.input.push(item); await hooks.item?.(item); };
    const seen = new Set();
    let tokens = 0;
    try {
        if (instructions !== null) await push({ role: 'developer', content: instructions });
        // An agent application tells its model the date. It is not part of the server instructions.
        if (date !== null) await push({ role: 'developer', content: `Current date: ${date}` });
        for (let turn = 0; turn < turns; turn++) {
            await push({ role: 'user', content: session.turns[turn].content });
            state.userTurns = turn + 1;
            let calls = 0, answered = false;
            for (let round = 0; round < budget.roundsPerTurn && !answered; round++) {
                signal?.throwIfAborted();
                const request = { model, reasoning: { effort: 'low' }, store: false, include: ['reasoning.encrypted_content'],
                    parallel_tool_calls: false, max_output_tokens: budget.outputTokens, tools, input: [...state.input] };
                const reservation = encoder.encode(JSON.stringify(request), [], []).length + budget.outputTokens;
                requireReplay(reservation <= budget.contextTokens, 'CONTEXT_BUDGET_EXHAUSTED');
                requireReplay(tokens + reservation <= budget.sessionTokens, 'TOKEN_BUDGET_EXHAUSTED');
                // A request is the manifest's fixed fields plus the first `inputItems` transcript items.
                const receipt = { turn, round, inputItems: state.input.length, status: 'pending' };
                state.requests.push(receipt);
                await hooks.receipt?.(receipt);
                let response;
                const retries = [];
                const started = clock();
                try {
                    response = await ask(request, { session: session.index, turn, round, signal, onRetry: status => retries.push(status) });
                } catch (error) {
                    receipt.elapsedMs = clock() - started;
                    receipt.status = 'failed_or_uncertain';
                    receipt.retries = retries;
                    // Never record service error bodies, headers, credentials, messages or stacks.
                    receipt.error = requestFailure(error);
                    await hooks.receipt?.(receipt);
                    throw new ReplayFailure(signal?.aborted ? 'SESSION_TIMEOUT' : 'MODEL_REQUEST_FAILED');
                }
                receipt.elapsedMs = clock() - started;
                receipt.status = 'completed';
                receipt.retries = retries;
                receipt.response = response;
                receipt.usage = response?.usage;
                await hooks.receipt?.(receipt);
                requireReplay(response?.model === model, 'MODEL_IDENTITY_MISMATCH');
                requireReplay(response.status === 'completed', 'MODEL_RESPONSE_INCOMPLETE');
                requireReplay(Array.isArray(response.output), 'MODEL_OUTPUT_INVALID');
                requireReplay(response.output.every(item => item && ['reasoning', 'function_call', 'message'].includes(item.type)), 'MODEL_OUTPUT_UNSUPPORTED');
                for (const key of ['input_tokens', 'output_tokens'])
                    requireReplay(Number.isSafeInteger(response.usage?.[key]) && response.usage[key] >= 0, 'MODEL_USAGE_INVALID');
                tokens += response.usage.input_tokens + response.usage.output_tokens;
                requireReplay(tokens <= budget.sessionTokens, 'TOKEN_BUDGET_EXHAUSTED');
                // Retain opaque reasoning items and message phase fields for stateless continuation.
                for (const item of structuredClone(response.output)) await push(item);
                const batch = response.output.filter(item => item.type === 'function_call');
                if (!batch.length) {
                    const messages = response.output.filter(item => item.type === 'message' && item.role === 'assistant');
                    requireReplay(messages.length && messages.every(item => Array.isArray(item.content)
                        && item.content.every(part => part?.type === 'output_text' && typeof part.text === 'string')), 'FINAL_TEXT_MISSING');
                    answered = true;
                    break;
                }
                requireReplay(calls + batch.length <= budget.toolCallsPerTurn, 'TOOL_CALL_BUDGET_EXHAUSTED');
                for (const item of batch) {
                    requireReplay(typeof item.call_id === 'string' && item.call_id && !seen.has(item.call_id), 'TOOL_CALL_ID_INVALID');
                    seen.add(item.call_id);
                    calls++;
                    requireReplay(typeof item.name === 'string' && typeof item.arguments === 'string', 'TOOL_CALL_INVALID');
                    const started = clock();
                    const { event, output } = await call(item.name, item.arguments, { signal });
                    const recorded = { turn, round, ...event, elapsedMs: clock() - started };
                    state.events.push(recorded);
                    await hooks.event?.(recorded);
                    await push({ type: 'function_call_output', call_id: item.call_id, output });
                }
            }
            requireReplay(answered, 'ROUND_BUDGET_EXHAUSTED');
        }
        return state;
    } catch (error) {
        if (signal?.aborted && error === signal.reason) throw new ReplayFailure('SESSION_TIMEOUT');
        throw error;
    } finally { encoder.free(); }
}

/**
 * OpenAI `responses` or `chat/completions` requests with the replay's request timeout. Only a
 * request that produced no response, rejected with HTTP 429 or 5xx or failed at the
 * connection, is retried, and one rejected with HTTP 400 is sent again once; see
 * `benchmark/openai.mjs`.
 */
export const openAI = options => openAITransport({ ...options, requestSeconds: limits.requestSeconds });

/**
 * Deterministic transport and metrics smoke only; never evidence of model behavior.
 * Session 0 reads the guide, describes the whole drive with `tree`, searches, creates
 * a note and lists its folder by `prefix` in its first turn; in its second, when it
 * has one, it reads the note, edits it exactly and tries to create it again
 * (`PATH_EXISTS`, which changes nothing). Session 1 describes the note's folder with
 * `tree`, creates a file without a lookup (`tree` is none), finds the note literally
 * and deletes it, then appends by path to the file it created and to a new log, which
 * the append creates. Every other turn only replies. A step whose tool the run does not
 * offer (`guide` with `--guide off`) is skipped.
 */
export function scriptedTransport() {
    const note = '/notes/scripted.md';
    const steps = (session, turn) => {
        const list = [];
        const add = (name, args) => list.push({ name, args });
        if (session === 0 && turn === 0) {
            add('guide', {});
            add('guide', { topic: 'editing' });
            add('tree', {});
            add('search', { query: 'scripted note' });
            add('write', { op: 'create', path: note, content: 'Scripted note.\n' });
            add('list', { prefix: '/notes/' });
        } else if (session === 0 && turn === 1) {
            add('read', { path: note });
            add('write', previous => ({ op: 'update', fileId: previous.fileId, edits: [{ oldText: 'Scripted note.', newText: 'Scripted note, revised.' }] }));
            add('write', { op: 'create', path: note, content: 'A second note at the same path.\n' });
        } else if (session === 1 && turn === 0) {
            add('tree', { prefix: '/notes/' });
            add('write', { op: 'create', path: '/notes/unsearched.md', content: 'Saved without looking first.\n' });
            add('findText', { query: 'revised', prefix: '/notes/' });
            add('write', previous => ({ op: 'delete', fileId: previous.hits[0].fileId }));
            add('write', { operations: [{ op: 'append', path: '/notes/unsearched.md', content: 'An entry appended later.\n' },
                { op: 'append', path: '/notes/log.md', content: 'First log entry.\n' }, { op: 'record', said: 'A scripted message.', note: 'Logged it.' }] });
        }
        return list;
    };
    return async (request, { session, turn, round }) => {
        const offered = new Set(request.tools.map(tool => tool.name));
        const step = steps(session, turn).filter(item => offered.has(item.name))[round];
        const prior = request.input.filter(item => item.type === 'function_call_output').at(-1);
        const output = step
            ? [{ type: 'function_call', call_id: `scripted-${session}-${turn}-${round}`, name: step.name,
                arguments: JSON.stringify(typeof step.args === 'function' ? step.args(JSON.parse(prior.output)) : step.args) }]
            : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Scripted reply.' }] }];
        return { model: request.model, status: 'completed', usage: { input_tokens: 0, output_tokens: 0 }, output };
    };
}
