// Ask a finished replay's BEAM probing questions against the LambdaDB store it kept, and
// judge each answer with upstream BEAM's per-rubric-item prompt. This stage is the only
// reader of the evaluation annotations. It offers the model read tools only, and the
// harness itself only reads: nothing writes or deletes in the store.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { MemDrive, fileToolInstructions, getFileToolDefinitions } from '@functional-systems/memdrive';
import { amendmentSettings, amendmentsDirectory, amendmentsFor, loadSplitAmendments, withAmended } from './replay-amendments.mjs';
import { createToolHost, failureCodes, limits, openAI, readableProtocols, ReplayFailure, runSession, withGuide } from './replay-agent.mjs';
import { toolUse, toolUseTotals } from './replay-metrics.mjs';
import { fingerprint, groupSessions, hash } from './replay-sessions.mjs';
import { assertOwner, lambdadbConnection, ledgerFile, observeStore, readLedger, runStoreName } from './replay-store.mjs';
import { modelRetry, requestFailure } from '../openai.mjs';

// v33: of what the stage sends, the SDK's read, search and findText descriptions say beside their data rule when a skill,
// a file /skills/<name>/SKILL.md, is followed (only when the user names or describes that skill itself) and that it
// authorizes nothing; the guide's editing topic says how a skill is named. The instructions, the other descriptions and
// tool behavior are unchanged.
// v32: of what the stage sends, the SDK's tree, list, findText and read descriptions no longer restate what their schema
// fields say (defaults, limits, what an option does), tree no longer points to search nor list to tree, and findText's
// query and limit fields are shorter; the guide's editing topic says that what someone the user knows does, likes or plans
// never goes in /profile.md. The instructions, the search and guide descriptions and tool behavior are unchanged.
// v31: of what the stage sends, the SDK's fileToolInstructions no longer carry the exception for results already found in
// the conversation, the exception for a message that does nothing but greet, thank, say goodbye or react, or the sentence
// asking to search before writing about a subject to a file outside the journal other than /preferences.md and
// /profile.md; the search description still states the first and the last, and the stage offers no write. Tool behavior is
// unchanged.
// v30: of what the stage sends, the SDK's fileToolInstructions and the search description carry the same sentence, the
// instructions at their end and the search description before its data rule: the model's own memory of the user, such
// as notes it keeps or earlier chats, does not replace searching this drive, which is searched even when that memory
// seems to answer; when the two differ, follow this drive, and use what that memory holds only where this drive has
// nothing on it, saying it comes from that memory; what the user says in the conversation comes before that memory.
// Tool behavior is unchanged.
// v29: the stage offers guide, read, tree, list, search and findText, and of what it sends these changed: the instructions
// and the search description name the files that searching before a write leaves out as "outside the journal other than
// /preferences.md and /profile.md"; the read, tree and findText descriptions, the read and findText field descriptions
// and the guide's retrieval and editing topics name the drive rather than LambdaDB and say files and their text rather
// than originals; the search description no longer mentions the ranges of its hits; list and findText each describe
// their own cursor; read's fileId says it comes from an earlier tool result; and the guide description no longer ends
// with "Omit topic for the index. Reads and creates no drive files.". Error messages of read, tree and findText say the
// drive or files instead of LambdaDB and originals, with the same codes and details. Tool behavior is unchanged.
// v28: the search description and the guide's editing topic say that of differing entries the later one is current when
// the user said it changed or corrected it, and otherwise to tell both and ask; the SDK's fileToolInstructions and the
// search description say that results found earlier in the conversation answer a follow-up unless the user said it
// changed or asked to check again; the instructions and the guide's editing topic say which messages are recorded and
// when a note is added; and the write description and the guide's editing topic say that /profile.md includes the people
// close to the user and that the agent searches for a file about someone the user knows. Tool behavior is unchanged.
// v27: the guide's editing topic no longer asks not to record a question that only asks for what the drive already
// holds; tool behavior is unchanged.
// v26: the search tool takes only query, limit and prefix and always searches in hybrid mode; an input with mode or
// embeddingQuery fails with INVALID_INPUT. The query description asks for a sentence or question that includes the names,
// identifiers or terms known, and the search description and the guide's retrieval topic no longer mention modes or
// embeddingQuery.
// v25: the tree description asks for a call before deciding where a new file belongs, no longer at the start of a
// conversation; tool behavior is unchanged.
// v24: the search tool takes no rerank or filter and findText no filter; an input with any of them fails with
// INVALID_INPUT. Their schemas and descriptions, the embeddingQuery description and the guide's retrieval and editing
// topics no longer mention reranking or declared metadata, and search results have no reranked.
// v23: the findText description says to search for a file's path to find the files that refer to it; tool behavior is
// unchanged.
// v22: an answer or judge request rejected with HTTP 400 is sent again once, unchanged, apart from the retries after HTTP
// 429, 5xx and failed connections, and its retries record it with the error's type and code; a request that fails with
// an HTTP status records the error's type and code too.
// v21: with --answer-policy-file and a run that had the SDK instructions, the answers' developer message starts with the
// current fileToolInstructions, which now ask to search before writing, no longer to read before every write; without a
// policy file the stage sends the run's saved instructions, as before.
// v20: the read, list and findText input schemas have no top-level oneOf; which properties go together is left to the
// SDK, which rejects the same inputs.
// v19: the findText description says its cost grows with the originals that contain the literal but can grow with all
// originals in scope, as for a one- or two-character literal, and the search query description asks for what is needed
// in semantic or hybrid search instead of semantic search; tool behavior is unchanged.
// v18: the read description asks for /preferences.md and /profile.md with paths before the first answer and says that
// /profile.md says who the user is; with --answer-policy-file the current SDK instructions ask for both files too.
// v17: the read-only tools' input schemas define the read, list and findText unions by which properties go together
// instead of repeating each property; descriptions and accepted inputs are unchanged.
// v16: LambdaDB selects the originals that findText reads, and the files that list reads for nameContains, through
// substring indexes, so findText pages can end at other hits and fewer of them are empty; hits and list results are
// unchanged.
// v15: with --answer-policy-file and a run that had the SDK instructions, the answers' developer message starts with the
// current SDK instructions, which now say when to use the drive without being asked; without a policy file the stage
// sends the run's saved instructions, as before.
// v14: keyword and hybrid search match each chunk's embedded text, a Markdown chunk's heading path with its text,
// instead of the chunk text alone.
// v13: in text mode the search tool searches in hybrid mode when the model gives no mode, and its description and
// schema say so.
// v12: each search tool result keeps its ranked hits within the tools' result size limit (40,000 bytes of JSON), with a
// notice counting the lowest-ranked hits left out; the tool definitions are unchanged.
// v11: whole read results carry the file's version; v10: the read tool limits each result to 40,000 bytes of JSON, cutting a long file into pages with next and
// listing the files of a paths batch that did not fit in unread, and its description says so; v9: an answer or judge request whose connection failed before a response is also retried, retries
// record the connection error's code and a failed request its cause; v8: amendments on reads the reviewed file of the run's split, benchmark/beam/amendments/<split>.json,
// and refuses a split without one, where v7 read benchmark/beam/amendments.json, which was for 100K only;
// v7: an answer or judge request the service rejected with HTTP 429 or 5xx is retried, and the
// retries are recorded; v6: `search` offers a path `prefix` and its description says when to use it; v5: the text-mode
// search description says to tell the user both of two entries that contradict
// each other and ask which is correct; v4 also judges amended rubric items (`--amendments`); v3
// asked with the SDK's read-only main tools including `tree`; v2 had no `tree` and an unordered,
// eventual `list`; v1 offered 9 tools with an `at` view selector.
export const questionsProtocol = 'memdrive-beam-replay-questions-v33';
// Rejudging reads only stored answers and original judgments, whose format every version shares.
const judgeableProtocols = ['memdrive-beam-replay-questions-v1', 'memdrive-beam-replay-questions-v2', 'memdrive-beam-replay-questions-v3',
    'memdrive-beam-replay-questions-v4', 'memdrive-beam-replay-questions-v5', 'memdrive-beam-replay-questions-v6', 'memdrive-beam-replay-questions-v7',
    'memdrive-beam-replay-questions-v8', 'memdrive-beam-replay-questions-v9', 'memdrive-beam-replay-questions-v10',
    'memdrive-beam-replay-questions-v11', 'memdrive-beam-replay-questions-v12', 'memdrive-beam-replay-questions-v13',
    'memdrive-beam-replay-questions-v14', 'memdrive-beam-replay-questions-v15', 'memdrive-beam-replay-questions-v16',
    'memdrive-beam-replay-questions-v17', 'memdrive-beam-replay-questions-v18', 'memdrive-beam-replay-questions-v19', 'memdrive-beam-replay-questions-v20',
    'memdrive-beam-replay-questions-v21', 'memdrive-beam-replay-questions-v22', 'memdrive-beam-replay-questions-v23',
    'memdrive-beam-replay-questions-v24', 'memdrive-beam-replay-questions-v25', 'memdrive-beam-replay-questions-v26', 'memdrive-beam-replay-questions-v27',
    'memdrive-beam-replay-questions-v28', 'memdrive-beam-replay-questions-v29', 'memdrive-beam-replay-questions-v30', 'memdrive-beam-replay-questions-v31',
    'memdrive-beam-replay-questions-v32', questionsProtocol,
    // The reference stage (replay-reference.mjs) stores answers and judgments in the same format.
    'memdrive-beam-replay-reference-v1', 'memdrive-beam-replay-reference-v2', 'memdrive-beam-replay-reference-v3'];
// v6 also sends a judge request rejected with HTTP 400 again once and records it among the retries with the error's type
// and code; v5 also retries judge requests whose connection failed and records the code; v4 applies the amendments of the prepared manifest's split, as stage v8 does; v3 retries judge requests
// the service rejected with HTTP 429 or 5xx and records the retries; v2 adds amended judgments.
export const rejudgeProtocol = 'memdrive-beam-replay-rejudge-v6';
/** The read-only catalog; `--guide off` leaves out `guide`. */
export const readToolNames = Object.freeze(['guide', 'read', 'tree', 'list', 'search', 'findText']);
export const defaultJudgeModel = 'gpt-4.1-mini-2025-04-14';
// `unresolved` questions cite a message ID the conversation lacks and are never asked.
const scopes = { replayed: ['user_replayed', 'no_sources'], all: ['user_replayed', 'no_sources', 'needs_assistant', 'not_replayed'] };
const retrievalTools = new Set(['search', 'read', 'findText']);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const json = value => JSON.stringify(value, null, 2) + '\n';
const privateFile = { mode: 0o600 };
const readJSON = async file => JSON.parse(await readFile(file, 'utf8'));
const tally = (items, key) => {
    const result = {};
    for (const item of items) result[key(item)] = (result[key(item)] ?? 0) + 1;
    return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
};
const sumMaps = maps => {
    const result = {};
    for (const map of maps) for (const [key, value] of Object.entries(map)) result[key] = (result[key] ?? 0) + value;
    return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
};
const sum = (items, value) => items.reduce((total, item) => total + value(item), 0);

// The judge prompt is upstream `unified_llm_judge_base_prompt`, copied byte for byte from
// `src/prompts.py` at the pinned revision; its text hash is pinned here.
const config = await readJSON(new URL('./original-config.json', import.meta.url));
const judgeSource = await readJSON(new URL('./original-judge-prompt.json', import.meta.url));
export const judgePromptSha256 = '593373c642a288a7b590577d8a8fc92c3f9a2b70e2f64ad6e59a040a6c56b7f5';
export const judgePrompt = judgeSource.unified_llm_judge_base_prompt;
assert.equal(judgeSource.upstreamRevision, config.upstream.revision, 'Judge prompt revision differs from the pinned upstream');
assert.equal(judgeSource.upstreamFileSha256, config.upstream.files[judgeSource.upstreamFile], 'Judge prompt source file is not pinned');
assert.equal(hash(judgePrompt), judgePromptSha256, 'The stored judge prompt changed');
/** What a stage manifest records about the judge prompt. */
export const judgePromptRecord = Object.freeze({ file: 'benchmark/beam/original-judge-prompt.json', name: 'unified_llm_judge_base_prompt',
    sha256: judgePromptSha256, upstreamRevision: judgeSource.upstreamRevision, upstreamFile: judgeSource.upstreamFile, upstreamFileSha256: judgeSource.upstreamFileSha256 });

/** Every number or string inside nested arrays and objects, in order, as turn IDs. */
export function flattenSourceIds(value) {
    if (value === undefined) return [];
    if (Array.isArray(value)) return value.flatMap(flattenSourceIds);
    if (value !== null && typeof value === 'object') return Object.values(value).flatMap(flattenSourceIds);
    assert(Number.isSafeInteger(value) || (typeof value === 'string' && value !== ''), 'Unsupported source_chat_ids value');
    return [String(value)];
}

/** Turn IDs of the user utterances a run sent: in completed sessions only, up to the utterances it reported. */
export function sentTurnIds(sessions, plan, results) {
    const sent = new Set();
    for (const entry of plan) {
        const result = results.find(session => session.id === entry.id);
        if (result?.status !== 'completed') continue;
        for (const turn of sessions[entry.index].turns.slice(0, Math.min(entry.plannedTurns, result.metrics.userTurns))) sent.add(turn.turnId);
    }
    return sent;
}

/**
 * Classify every question by its evidence messages (`annotation.source_chat_ids`, matched to
 * runtime `turnId`s): `no_sources`, `unresolved` (an ID matching no message or several),
 * `needs_assistant` (a dataset assistant message, never sent by the replay), `not_replayed`
 * (a user message the run did not send) or `user_replayed`.
 */
export function classifyQuestions(messages, evaluation, sent) {
    const byTurn = new Map();
    for (const message of messages) byTurn.set(message.turnId, [...(byTurn.get(message.turnId) ?? []), message]);
    return evaluation.map(({ id, category, annotation }) => {
        const sources = flattenSourceIds(annotation?.source_chat_ids).map(turnId => {
            const found = byTurn.get(turnId) ?? [];
            return found.length === 1 ? { turnId, sourceId: found[0].sourceId, role: found[0].author.role, sent: sent.has(turnId) }
                : { turnId, sourceId: null, role: null, sent: false };
        });
        const kind = !sources.length ? 'no_sources' : sources.some(source => source.sourceId === null) ? 'unresolved'
            : sources.some(source => source.role === 'assistant') ? 'needs_assistant'
                : sources.every(source => source.sent) ? 'user_replayed' : 'not_replayed';
        return { id, category, class: kind, sources };
    });
}

/** The questions a scope asks, in dataset order, optionally only the first `limit`. */
export function selectQuestions(classified, scope = 'replayed', limit) {
    assert(Object.hasOwn(scopes, scope), 'Use --scope replayed or all');
    assert(limit === undefined || (Number.isSafeInteger(limit) && limit >= 1), 'limit must be a positive integer');
    return classified.filter(question => scopes[scope].includes(question.class)).slice(0, limit);
}

/** Upstream's substitution order: the rubric item, then the response. The QUESTION is never substituted upstream. */
export const judgeEfforts = Object.freeze(['low', 'medium', 'high']);
export const validEffort = effort => effort === undefined || judgeEfforts.includes(effort);
/** Upstream sends temperature 0. Reasoning models reject it: with `effort` the request sets `reasoning_effort` and no temperature. */
export const judgeSettings = effort => effort === undefined ? { temperature: 0 } : { reasoning_effort: effort };
export const judgeRequest = (model, item, answer, effort) => ({ model, ...judgeSettings(effort), messages: [{ role: 'user',
    content: judgePrompt.replaceAll('<rubric_item>', () => item).replaceAll('<llm_response>', () => answer) }] });

/**
 * Upstream `parse_json_response`: an optional code fence, then the whole text as JSON, then
 * the first embedded object or array. Upstream's `json_repair` fallback is not applied: any
 * other text, or a score other than exactly 1, 0.5 or 0, is invalid (null).
 */
export function parseJudgeOutput(text) {
    let body = text.trim();
    if (body.startsWith('```')) {
        const fenced = /```(?:json)?\s*(\[[\s\S]*\]|\{[\s\S]*\})\s*```/.exec(body);
        if (fenced) body = fenced[1].trim();
    }
    let value;
    try { value = JSON.parse(body); } catch {
        const embedded = /(\{[\s\S]*?\}|\[[\s\S]*?\])/.exec(body);
        if (!embedded) return null;
        try { value = JSON.parse(embedded[1]); } catch { return null; }
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value) || ![1, 0.5, 0].includes(value.score)) return null;
    return { score: value.score, reason: typeof value.reason === 'string' ? value.reason : null };
}

/**
 * One Chat Completions judge request for one rubric item. Only an attempt that got no response,
 * rejected with HTTP 429 or 5xx or failed at the connection, or the first one rejected with HTTP
 * 400, is sent again, and `retries` lists their statuses and connection error codes, a resent 400
 * with its error's type and code; a judgment that returned a response is never repeated. A failed
 * request records its HTTP status, with the error's type and code when the service gave them, or
 * its cause, never a message or body.
 */
export async function judgeItem({ judge, model, item, answer, effort, clock = () => performance.now() }) {
    const started = clock(), retries = [];
    let response;
    try { response = await judge(judgeRequest(model, item, answer, effort), { onRetry: status => retries.push(status) }); } catch (error) {
        const { status, cause, errorType, errorCode } = requestFailure(error);
        return { status: 'failed', code: 'JUDGE_REQUEST_FAILED', elapsedMs: clock() - started, retries,
            ...(status === undefined ? {} : { httpStatus: status }), ...(cause === undefined ? {} : { cause }),
            ...(errorType === undefined ? {} : { errorType }), ...(errorCode === undefined ? {} : { errorCode }) };
    }
    const elapsedMs = clock() - started;
    const usage = response?.usage ?? null, content = response?.choices?.[0]?.message?.content;
    const outcome = { model: response?.model ?? null, usage, content: typeof content === 'string' ? content : null, elapsedMs, retries };
    const fail = code => ({ status: 'failed', code, ...outcome });
    if (response?.model !== model) return fail('JUDGE_IDENTITY_MISMATCH');
    if (!['prompt_tokens', 'completion_tokens'].every(key => Number.isSafeInteger(usage?.[key]) && usage[key] >= 0)) return fail('JUDGE_USAGE_INVALID');
    if (!Array.isArray(response.choices) || response.choices.length !== 1 || response.choices[0].finish_reason !== 'stop'
        || typeof content !== 'string') return fail('JUDGE_RESPONSE_INVALID');
    const parsed = parseJudgeOutput(content);
    return parsed ? { status: 'scored', ...parsed, ...outcome } : fail('JUDGE_OUTPUT_INVALID');
}

/** The mean over a question's rubric items, or null unless every item was scored. */
export const questionScore = items => items.length && items.every(item => item.status === 'scored')
    ? sum(items, item => item.score) / items.length : null;

function scoreStats(records) {
    const judged = records.filter(record => record.score !== null);
    const failed = records.filter(record => record.status === 'failed').length;
    return { asked: records.length, answered: records.length - failed, failed, judged: judged.length, unjudged: records.length - judged.length,
        meanOverJudged: judged.length ? sum(judged, record => record.score) / judged.length : null };
}

/**
 * Judge scores of the asked questions, overall, per class and per category. Each mean is over
 * judged questions only; `failed` (not answered) and `unjudged` (failed or with a failed
 * judge request) give what it leaves out. `records`: { class, category, status, score }.
 */
export function scoreSummary(records) {
    const group = key => Object.fromEntries([...new Set(records.map(record => record[key]))].sort()
        .map(value => [value, scoreStats(records.filter(record => record[key] === value))]));
    return { overall: scoreStats(records), byClass: group('class'), byCategory: group('category') };
}

/**
 * Scores with amendments: excluded questions left out, and each question's `amendedScore`
 * in place of its `score` where it has amended items.
 */
export const amendedScoreSummary = results => scoreSummary(results.filter(result => !Object.hasOwn(result, 'excluded'))
    .map(result => Object.hasOwn(result, 'amendedScore') ? { ...result, score: result.amendedScore } : result));

/** A stage is a usable measurement only when every selected question was asked, answered and judged, amended items included. */
export const questionsSucceeded = summary => summary.questions.complete && summary.scores.overall.unjudged === 0
    && (summary.amendedScores === undefined || summary.amendedScores.overall.unjudged === 0);

/** Class counts of every question, overall and per category. */
export function classCounts(classified) {
    const categories = [...new Set(classified.map(question => question.category))].sort();
    return { total: classified.length, byClass: tally(classified, question => question.class),
        byCategory: Object.fromEntries(categories.map(category => [category,
            tally(classified.filter(question => question.category === category), question => question.class)])) };
}

const validUsage = usage => ['input_tokens', 'output_tokens'].every(key => Number.isSafeInteger(usage?.[key]) && usage[key] >= 0);
export function answerMetrics({ requests, events }) {
    return { modelRequests: requests.length, modelRequestRetries: sum(requests, request => request.retries?.length ?? 0), inputTokens: sum(requests, request => validUsage(request.usage) ? request.usage.input_tokens : 0),
        outputTokens: sum(requests, request => validUsage(request.usage) ? request.usage.output_tokens : 0),
        unknownUsageRequests: requests.filter(request => !validUsage(request.usage)).length,
        toolCalls: events.length, toolCallsByName: tally(events, event => event.name),
        toolErrorsByCode: tally(events.filter(event => !event.ok), event => event.error?.code ?? 'UNKNOWN'),
        retrievalCall: events.some(event => retrievalTools.has(event.name)), toolUse: toolUse(events) };
}

/** The final assistant text: every output_text part of the last response, in order. */
export const finalText = response => response.output.filter(item => item.type === 'message' && item.role === 'assistant')
    .flatMap(item => item.content.map(part => part.text)).join('\n\n');

export const judgeTokens = items => {
    const usage = items.filter(item => ['prompt_tokens', 'completion_tokens'].every(key => Number.isSafeInteger(item.usage?.[key])));
    return { requests: items.length, failedRequests: items.filter(item => item.status === 'failed').length,
        retries: sum(items, item => item.retries?.length ?? 0),
        prompt: sum(usage, item => item.usage.prompt_tokens), completion: sum(usage, item => item.usage.completion_tokens),
        unknownUsageRequests: items.length - usage.length };
};

/**
 * Judge an asked question's result in place: every rubric item once, in order, logged to
 * `judge.jsonl`, then each amended item of `change` with its replacement text, logged to
 * `amended-judge.jsonl`. Sets `judge` and `score` (null when unanswered) and, for a question with
 * amended items, `amendedJudge` and `amendedScore` (null when unanswered). `append(file)` returns
 * the logger of one file.
 */
export async function judgeResult({ result, rubric, change, judge, model, effort, clock, append }) {
    result.judge = null;
    result.score = null;
    if (result.status === 'answered') {
        const outcomes = [], logJudge = append('judge.jsonl');
        for (const [index, item] of rubric.entries()) {
            const outcome = { index, rubricItem: item, ...await judgeItem({ judge, model, item, answer: result.answer, effort, clock }) };
            outcomes.push(outcome);
            await logJudge(outcome);
        }
        result.score = questionScore(outcomes);
        result.judge = { status: result.score === null ? 'failed' : 'judged',
            items: outcomes.map(({ index, status, score, code, usage, retries }) => ({ index, status, ...(status === 'scored' ? { score } : { code }), usage: usage ?? null,
                retries })) };
        if (change?.items) {
            // Each amended item is judged once more with its replacement text, apart from the original judgments.
            const amended = [], logAmended = append('amended-judge.jsonl');
            for (const { index, replacement, ...amendment } of change.items) {
                const outcome = { index, rubricItem: replacement, amendment,
                    ...await judgeItem({ judge, model, item: replacement, answer: result.answer, effort, clock }) };
                amended.push(outcome);
                await logAmended(outcome);
            }
            result.amendedScore = questionScore(withAmended(outcomes, amended));
            result.amendedJudge = { status: amended.every(outcome => outcome.status === 'scored') ? 'judged' : 'failed',
                items: amended.map(({ index, rubricItem, amendment, status, score, code, usage, retries }) => ({ index, rubricItem, amendment, status,
                    ...(status === 'scored' ? { score } : { code }), usage: usage ?? null, retries })) };
        }
    }
    // A question with amended items that was not answered has no amended score either.
    if (change?.items && !Object.hasOwn(result, 'amendedScore')) Object.assign(result, { amendedScore: null, amendedJudge: null });
}

/** Amendment counts over judged or asked questions: those with amended items, their amended items, and excluded ones. */
export const amendmentCounts = (results, applied) => ({ amendedQuestions: results.filter(result => applied[result.id]?.items).length,
    amendedItems: sum(results, result => applied[result.id]?.items?.length ?? 0),
    excludedQuestions: results.filter(result => applied[result.id]?.excluded).length });

export function summarizeQuestions(manifest, results, store = null) {
    const amended = manifest.amendments.setting === 'on';
    const measured = manifest.transport === 'openai-responses' && manifest.judgeTransport === 'openai-chat-completions';
    return { protocol: questionsProtocol, transport: manifest.transport, judgeTransport: manifest.judgeTransport, measured,
        conversationId: manifest.source.conversationId, run: manifest.run.directory, scope: manifest.scope, limit: manifest.limit,
        model: manifest.model, judgeModel: manifest.judgeModel, guide: manifest.guide,
        amendments: amended ? { setting: 'on', sha256: manifest.amendments.sha256, ...amendmentCounts(results, manifest.amendments.questions) }
            : manifest.amendments,
        questions: { ...classCounts(manifest.classification), selected: manifest.selected.length, asked: results.length,
            complete: results.length === manifest.selected.length },
        scores: scoreSummary(results),
        ...(amended ? { amendedScores: amendedScoreSummary(results) } : {}),
        retrieval: { questionsWithRetrievalCall: results.filter(result => result.metrics.retrievalCall).length,
            toolCallsByName: sumMaps(results.map(result => result.metrics.toolCallsByName)),
            toolUse: toolUseTotals(results.map(result => result.metrics.toolUse)) },
        tokens: { answer: { input: sum(results, result => result.metrics.inputTokens), output: sum(results, result => result.metrics.outputTokens),
            unknownUsageRequests: sum(results, result => result.metrics.unknownUsageRequests), retries: sum(results, result => result.metrics.modelRequestRetries) },
        judge: judgeTokens(results.flatMap(result => result.judge?.items ?? [])),
        ...(amended ? { amendedJudge: judgeTokens(results.flatMap(result => result.amendedJudge?.items ?? [])) } : {}) },
        timing: Object.fromEntries(['wallMs', 'modelRequestMs', 'toolMs', 'judgeMs'].map(key => [key, sum(results, result => result.timing[key])])),
        store: { name: manifest.store.name, ...(store ?? {}) },
        questionResults: results.map(result => ({ id: result.id, category: result.category, class: result.class,
            ...(Object.hasOwn(result, 'excluded') ? { excluded: result.excluded } : {}), status: result.status,
            ...(result.error ? { error: result.error.code } : {}), score: result.score, judge: result.judge?.status ?? null,
            ...(Object.hasOwn(result, 'amendedScore') ? { amendedScore: result.amendedScore, amendedJudge: result.amendedJudge?.status ?? null } : {}),
            retrievalCall: result.metrics.retrievalCall, toolCallsByName: result.metrics.toolCallsByName })),
        limitations: ['Rubric judge only: one judgment per rubric item with upstream BEAM\'s unified judge prompt and one run; only a request that got no response was sent again (after HTTP 429 or 5xx or a failed connection, or once after HTTP 400). Not a reproduction of the BEAM paper\'s scores.',
            ...(amended ? [`amendedScores judge amended rubric items with their replacement text and leave out excluded questions (benchmark/beam/amendments/${manifest.source.split}.json); scores are the original dataset's.`] : []),
            'event_ordering reports only the rubric judge score; upstream\'s headline event-ordering metric (Kendall tau-b times F1 after an LLM alignment) is not computed.',
            'The answering model has the run\'s instructions, read-only file tools and its own general knowledge; nothing restricts its answer to the drive.',
            ...(manifest.store.restore ? ['The store was rebuilt from the run\'s recorded writes (--restore) and chunked by the SDK build that restored it: file IDs, revisions and chunks are new, so search hits and findText order can differ from the original store.'] : []),
            ...(manifest.instructions.sameAsRun ? [] : ['The answers used a policy text that differs from the one the run saved with; a deployment has one text for both.']),
            ...(manifest.guide === manifest.run.guide ? [] : [`The answers were asked with the guide tool ${manifest.guide} while the run saved with it ${manifest.run.guide}.`]),
            'needs_assistant and not_replayed questions cite messages the replay never sent; scores are reported per class and must not be pooled across classes.',
            ...(measured ? [] : ['Injected test transports exercise the harness; they are not model or judge measurements.'])] };
}

/**
 * What a stage records about amendments: the setting, the SHA-256 of the split's file and, when
 * on, what applies to this conversation by question ID. Loading checks the file against the evaluation.
 */
export async function amendmentRecord(setting, directory, prepared, conversationId, evaluation) {
    if (setting === 'off') return { setting, sha256: null };
    const { sha256, amendments } = await loadSplitAmendments(prepared.split, directory);
    return { setting, sha256, questions: Object.fromEntries(amendmentsFor(amendments, prepared, conversationId, evaluation)) };
}

/**
 * Ask the selected questions of one finished LambdaDB replay run, each in a fresh model
 * conversation with the run's instructions and the read-only catalog, then judge every
 * rubric item of each answered question. Everything is validated before `output` exists.
 */
export async function runQuestions({ run, manifest: manifestFile, output, scope = 'replayed', model, judgeModel = defaultJudgeModel, judgeEffort, limit, answerPolicyFile,
    guide = 'on', amendments = 'on', amendmentsDirectory: amendmentsFrom = amendmentsDirectory, key, env = {}, connect = lambdadbConnection, ask, judge, budget = limits,
    clock = () => performance.now() }) {
    assert(typeof run === 'string' && run && typeof manifestFile === 'string' && manifestFile, 'Provide --run RUN_DIR and --manifest FILE');
    assert(typeof output === 'string' && output, 'Provide a new output directory');
    selectQuestions([], scope, limit);
    for (const value of [model, judgeModel]) assert(value === undefined || (typeof value === 'string' && value.length > 0 && value.length <= 100), 'Invalid model');
    assert(validEffort(judgeEffort), 'Use --judge-effort low, medium or high');
    assert(amendmentSettings.includes(amendments), 'Use --amendments on or off');
    const tools = withGuide(readToolNames, guide);
    // Credentials first: no run, store or output is touched without them.
    const answerTransport = ask ?? openAI({ key }), judgeTransport = judge ?? openAI({ key, endpoint: 'chat/completions' });
    const connection = connect(env);

    const runDirectory = path.resolve(run);
    const runManifestBytes = await readFile(path.join(runDirectory, 'manifest.json'));
    const runManifest = JSON.parse(runManifestBytes);
    assert(typeof runManifest.protocol === 'string' && runManifest.protocol.startsWith('memdrive-beam-session-replay-'), 'Use a BEAM session replay run');
    assert(readableProtocols.includes(runManifest.protocol), `The run used ${runManifest.protocol}; the question stage reads only `
        + `${readableProtocols.slice(0, -1).join(', ')} and ${readableProtocols.at(-1)} runs, whose store layout it knows`);
    assert(runManifest.backend === 'lambdadb' && runManifest.store?.ledger === ledgerFile, 'Use a LambdaDB replay run; a fixture run keeps no store');
    const runSummary = await readJSON(path.join(runDirectory, 'summary.json'));
    assert(runSummary.protocol === runManifest.protocol && runSummary.cleanup === 'retained' && runSummary.store?.name === runManifest.store.name,
        'The replay run is unfinished or did not retain its store');
    const ledger = await readLedger(runDirectory, connection);
    // A restored store has a new name; the ledger keeps the run's own store as its first record.
    assert(runStoreName(ledger) === runManifest.store.name && ledger.status === 'ready', 'The run\'s store is not ready or was cleaned up');
    const { text: runInstructions, sha256: instructionsSha256 } = runManifest.instructions;
    assert(runInstructions === null ? instructionsSha256 === null : hash(runInstructions) === instructionsSha256, 'Run instruction text changed');
    // Rules for answering can be tried on a finished drive without replaying: the file replaces the
    // run's policy text, after the SDK instructions when the run had them.
    const answerPolicy = answerPolicyFile === undefined ? null : await readFile(answerPolicyFile, 'utf8');
    assert(answerPolicy === null || answerPolicy.trim(), 'The answer policy file is empty');
    const instructions = answerPolicy === null ? runInstructions
        : [...(runManifest.instructions.source === 'sdk' ? [fileToolInstructions] : []), answerPolicy].join('\n\n');
    model ??= runManifest.model;

    // The prepared data must be the bytes the run recorded.
    const source = runManifest.source, id = source.conversationId;
    const manifestBytes = await readFile(manifestFile);
    assert.equal(hash(manifestBytes), source.manifestSha256, 'Prepared manifest differs from the run');
    const prepared = JSON.parse(manifestBytes), entries = prepared.conversations.filter(entry => entry.id === id);
    assert(entries.length === 1 && entries[0].runtime === `conversations/${id}.json` && entries[0].evaluation === `evaluation/${id}.json`,
        'Unexpected prepared conversation entry');
    const [entry] = entries, base = path.dirname(manifestFile);
    const runtimeBytes = await readFile(path.join(base, entry.runtime)), evaluationBytes = await readFile(path.join(base, entry.evaluation));
    assert(hash(runtimeBytes) === entry.runtimeSha256 && hash(runtimeBytes) === source.runtimeSha256, 'Prepared runtime differs from the run');
    assert.equal(hash(evaluationBytes), entry.evaluationSha256, 'Prepared evaluation checksum changed');
    const runtime = JSON.parse(runtimeBytes), evaluation = JSON.parse(evaluationBytes);
    const sessions = groupSessions(runtime);
    for (const planned of runManifest.plan)
        assert(sessions[planned.index]?.id === planned.id && sessions[planned.index].turns.length === planned.userTurns, 'Run plan differs from the conversation');
    assert(Array.isArray(evaluation) && evaluation.length === runtime.questions.length && evaluation.every((item, index) =>
        item.id === runtime.questions[index].id && item.question === runtime.questions[index].text && typeof item.category === 'string'
        && Array.isArray(item.rubric) && item.rubric.length > 0 && item.rubric.every(rubric => typeof rubric === 'string')),
    'Evaluation questions differ from the runtime questions');
    const applied = await amendmentRecord(amendments, amendmentsFrom, prepared, id, evaluation);
    const classification = classifyQuestions(runtime.messages, evaluation, sentTurnIds(sessions, runManifest.plan, runSummary.sessions));
    // A run that told each session its date asks every question on the date of its last completed session.
    const completed = runManifest.plan.filter(planned => runSummary.sessions.find(session => session.id === planned.id)?.status === 'completed');
    const date = runManifest.context?.currentDate === 'session-date' ? completed.at(-1)?.date ?? null : null;
    const selected = selectQuestions(classification, scope, limit);

    // Read-only from here: open only reads the configuration, and the model gets read tools only.
    const { client } = connection;
    const { collection } = await client.collection(ledger.name).get();
    assert.equal(collection.collectionName, ledger.name, 'Unexpected replay store name');
    assertOwner(collection, ledger);
    const drive = await MemDrive.open({ client, name: ledger.name });

    const definitions = getFileToolDefinitions({ tools });
    const manifest = { protocol: questionsProtocol, transport: ask ? 'injected-test' : 'openai-responses',
        judgeTransport: judge ? 'injected-test' : 'openai-chat-completions', startedAt: new Date().toISOString(), node: process.version,
        package: (await readJSON(path.join(root, 'package.json'))).version,
        sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
        sources: { ...Object.fromEntries(await Promise.all(['replay.mjs', 'replay-questions.mjs', 'replay-amendments.mjs', 'replay-agent.mjs', 'replay-metrics.mjs',
            'replay-sessions.mjs', 'replay-store.mjs', 'original-config.json', 'original-judge-prompt.json']
            .map(async name => [`benchmark/beam/${name}`, hash(await readFile(path.join(root, 'benchmark/beam', name)))]))),
        'benchmark/openai.mjs': hash(await readFile(path.join(root, 'benchmark/openai.mjs'))),
        ...await fingerprint(path.join(root, 'dist/esm'), root), 'package-lock.json': hash(await readFile(path.join(root, 'package-lock.json'))) },
        // The stage reads runs of several replay protocols; stages that omit it read v3 runs, the only ones accepted before.
        run: { directory: path.relative(root, runDirectory) || '.', manifestSha256: hash(runManifestBytes), protocol: runManifest.protocol, transport: runManifest.transport,
            model: runManifest.model, guide: runManifest.guide, complete: runSummary.complete },
        store: { name: ledger.name, ...(ledger.restore ? { restore: { runStore: runManifest.store.name, verifiedAt: ledger.restore.verifiedAt,
            package: ledger.restore.package, sourceCommit: ledger.restore.sourceCommit, chunking: ledger.restore.chunking } } : {}) },
        source: { split: source.split, conversationId: id, manifestSha256: source.manifestSha256, runtimeSha256: source.runtimeSha256,
            evaluationSha256: entry.evaluationSha256 },
        scope, limit: limit ?? null, model, judgeModel, limits: budget,
        instructions: { source: runManifest.instructions.source, sha256: instructions === null ? null : hash(instructions), runSha256: instructionsSha256,
            sameAsRun: answerPolicy === null, ...(answerPolicy === null ? {} : { answerPolicySha256: hash(answerPolicy), text: instructions }) }, currentDate: date,
        request: { reasoning: { effort: 'low' }, store: false, include: ['reasoning.encrypted_content'], parallel_tool_calls: false },
        // Answer and judge requests: which rejected ones are sent again, and after how long.
        retry: modelRetry,
        judgeRequest: { ...judgeSettings(judgeEffort), perRubricItem: true, retries: modelRetry.delaysMs.length },
        guide, tools, toolDefinitions: definitions, toolDefinitionsSha256: hash(JSON.stringify(definitions)),
        judgePrompt: judgePromptRecord,
        amendments: applied, classification, selected: selected.map(question => question.id) };

    output = path.resolve(output);
    await mkdir(path.dirname(output), { recursive: true });
    await mkdir(output); // Existing results cannot be overwritten.
    await writeFile(path.join(output, 'manifest.json'), json(manifest), privateFile);
    const results = [];
    const writeSummary = store => writeFile(path.join(output, 'summary.json'), json(summarizeQuestions(manifest, results, store)), privateFile);
    await writeSummary();
    const before = await observeStore(drive);
    const call = createToolHost({ drive, resultBytes: budget.resultBytes, tools });
    const texts = new Map(runtime.questions.map(question => [question.id, question.text]));
    const items = new Map(evaluation.map(item => [item.id, item]));
    for (const [ordinal, question] of selected.entries()) {
        const directory = path.join(output, `question-${String(ordinal + 1).padStart(3, '0')}-${question.id}`);
        await mkdir(directory);
        const append = file => value => appendFile(path.join(directory, file), JSON.stringify(value) + '\n', privateFile);
        const state = { input: [], requests: [], events: [], userTurns: 0 };
        const change = applied.questions?.[question.id];
        const result = { id: question.id, category: question.category, class: question.class, ...(change?.excluded ? { excluded: change.excluded } : {}), status: 'failed' };
        const started = clock();
        try {
            await runSession({ session: { index: ordinal, turns: [{ content: texts.get(question.id) }] }, turns: 1, call, ask: answerTransport,
                model, instructions, definitions, budget, signal: AbortSignal.timeout(budget.sessionSeconds * 1000), state, clock, date,
                hooks: { item: append('transcript.jsonl'), receipt: append('requests.jsonl'), event: append('events.jsonl') } });
            result.status = 'answered';
            result.answer = finalText(state.requests.at(-1).response);
        } catch (error) {
            result.error = { code: error instanceof ReplayFailure && failureCodes.includes(error.code) ? error.code : 'REPLAY_ERROR',
                message: 'Inspect the request receipts and tool events; only model requests that got no response were sent again (after HTTP 429 or 5xx or a failed connection, or once after HTTP 400). Not judged.' };
        }
        const answeredAt = clock();
        result.metrics = answerMetrics(state);
        await judgeResult({ result, rubric: items.get(question.id).rubric, change, judge: judgeTransport, model: judgeModel, effort: judgeEffort, clock, append });
        result.timing = { wallMs: clock() - started, modelRequestMs: sum(state.requests, receipt => receipt.elapsedMs ?? 0),
            toolMs: sum(state.events, event => event.elapsedMs), judgeMs: clock() - answeredAt };
        await writeFile(path.join(directory, 'result.json'), json(result), privateFile);
        results.push(result);
        await writeSummary();
    }
    // Checkpoint, tree, and file IDs, paths, modification times and lengths; the read-only catalog is what
    // keeps file contents unchanged. A failed observation step leaves the comparison unknown (null).
    const after = await observeStore(drive);
    const store = { before, after, unchanged: before.errors.length || after.errors.length ? null : JSON.stringify(before) === JSON.stringify(after) };
    await writeSummary(store);
    return { manifest, results, summary: summarizeQuestions(manifest, results, store) };
}

/**
 * How repeated judgments of the same answers agree with each other and with the original
 * ones. `items`: { original, scores } per rubric item, one score per repeat; null is a
 * failed judgment. An item is `stable` when every repeat scored and gave the same score,
 * and `sameAsOriginal` when the original also scored and equals all of them.
 */
export function judgeAgreement(items) {
    const scored = items.filter(item => item.scores.every(score => score !== null));
    const stable = scored.filter(item => new Set(item.scores).size === 1);
    const comparable = stable.filter(item => item.original !== null);
    return { items: items.length, scored: scored.length, stable: stable.length, unstable: scored.length - stable.length,
        comparable: comparable.length, sameAsOriginal: comparable.filter(item => item.scores[0] === item.original).length };
}

const meanOf = values => { const known = values.filter(value => value !== null); return { questions: known.length, mean: known.length ? sum(known, value => value) / known.length : null }; };

/**
 * Judge the stored answers of one question-stage output again, `repeats` times per rubric
 * item, with any judge model. Nothing is asked again and no store is used; the answers and
 * the original judgments are read from `answers`, the rubric from the prepared evaluation
 * file the original stage recorded. With amendments on, each amended item is also judged
 * `repeats` times with its replacement text, whatever the stage's own setting was.
 */
export async function runRejudge({ answers, manifest: manifestFile, output, judgeModel = defaultJudgeModel, judgeEffort, repeats = 1, amendments = 'on',
    amendmentsDirectory: amendmentsFrom = amendmentsDirectory, key, judge, clock = () => performance.now() }) {
    assert(typeof answers === 'string' && answers && typeof manifestFile === 'string' && manifestFile, 'Provide --answers QUESTIONS_DIR and --manifest FILE');
    assert(typeof output === 'string' && output, 'Provide a new output directory');
    assert(typeof judgeModel === 'string' && judgeModel.length > 0 && judgeModel.length <= 100, 'Invalid model');
    assert(Number.isSafeInteger(repeats) && repeats >= 1 && repeats <= 10, 'repeats must be an integer from 1 to 10');
    assert(validEffort(judgeEffort), 'Use --judge-effort low, medium or high');
    assert(amendmentSettings.includes(amendments), 'Use --amendments on or off');
    const judgeTransport = judge ?? openAI({ key, endpoint: 'chat/completions' });

    const directory = path.resolve(answers);
    const stageBytes = await readFile(path.join(directory, 'manifest.json'));
    const stage = JSON.parse(stageBytes);
    assert(judgeableProtocols.includes(stage.protocol), 'Use a question-stage output directory');
    const source = stage.source, id = source.conversationId;
    const manifestBytes = await readFile(manifestFile);
    assert.equal(hash(manifestBytes), source.manifestSha256, 'Prepared manifest differs from the question stage');
    const prepared = JSON.parse(manifestBytes), entries = prepared.conversations.filter(entry => entry.id === id);
    assert(entries.length === 1 && entries[0].evaluation === `evaluation/${id}.json`, 'Unexpected prepared conversation entry');
    const evaluationBytes = await readFile(path.join(path.dirname(manifestFile), entries[0].evaluation));
    assert.equal(hash(evaluationBytes), source.evaluationSha256, 'Prepared evaluation differs from the question stage');
    const evaluation = JSON.parse(evaluationBytes);
    const rubrics = new Map(evaluation.map(item => [item.id, item.rubric]));
    const applied = await amendmentRecord(amendments, amendmentsFrom, prepared, id, evaluation);

    // Only answered questions have an answer to judge; a question that was never reached has no directory.
    const names = new Set(await readdir(directory)), stored = [];
    for (const [ordinal, question] of stage.selected.entries()) {
        const name = `question-${String(ordinal + 1).padStart(3, '0')}-${question}`;
        if (!names.has(name)) continue;
        const result = await readJSON(path.join(directory, name, 'result.json'));
        assert(result.id === question && rubrics.has(question), 'Stored answer differs from the selected question');
        if (result.status !== 'answered') continue;
        assert(typeof result.answer === 'string' && result.judge?.items.length === rubrics.get(question).length, 'Stored judgment differs from the rubric');
        stored.push({ name, result });
    }

    const manifest = { protocol: rejudgeProtocol, judgeTransport: judge ? 'injected-test' : 'openai-chat-completions',
        startedAt: new Date().toISOString(), node: process.version,
        sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
        // The stage protocol tells apart outputs whose files look alike, such as v4 and v5 answers.
        answers: { directory: path.relative(root, directory) || '.', manifestSha256: hash(stageBytes), protocol: stage.protocol, judgeModel: stage.judgeModel,
            measured: stage.transport === 'openai-responses' },
        source, judgeModel, repeats, retry: modelRetry, judgeRequest: { ...judgeSettings(judgeEffort), perRubricItem: true, retries: modelRetry.delaysMs.length },
        judgePrompt: { file: 'benchmark/beam/original-judge-prompt.json', sha256: hash(judgePrompt), sameAsAnswers: stage.judgePrompt.sha256 === hash(judgePrompt) },
        amendments: applied, questions: stored.map(({ result }) => result.id) };
    output = path.resolve(output);
    await mkdir(path.dirname(output), { recursive: true });
    await mkdir(output); // Existing results cannot be overwritten.
    await writeFile(path.join(output, 'manifest.json'), json(manifest), privateFile);

    const amended = applied.setting === 'on';
    const results = [];
    const tokens = outcomes => {
        const usage = outcomes.filter(outcome => ['prompt_tokens', 'completion_tokens'].every(key => Number.isSafeInteger(outcome.usage?.[key])));
        return { requests: outcomes.length, failedRequests: outcomes.filter(outcome => outcome.status === 'failed').length,
            retries: sum(outcomes, outcome => outcome.retries.length),
            prompt: sum(usage, outcome => outcome.usage.prompt_tokens), completion: sum(usage, outcome => outcome.usage.completion_tokens) };
    };
    const summarize = () => {
        const included = results.filter(result => !Object.hasOwn(result, 'excluded'));
        return { protocol: rejudgeProtocol, judgeTransport: manifest.judgeTransport, measured: manifest.judgeTransport === 'openai-chat-completions',
            conversationId: id, answers: manifest.answers.directory, originalJudgeModel: stage.judgeModel, judgeModel, judgeRequest: manifest.judgeRequest, repeats,
            amendments: amended ? { setting: 'on', sha256: applied.sha256, ...amendmentCounts(results, applied.questions) } : applied,
            questions: { stored: stored.length, judged: results.length, complete: results.length === stored.length },
            agreement: judgeAgreement(results.flatMap(result => result.items)),
            // The original of an amended item is the stage's amended judgment of the same replacement text, if it made one.
            ...(amended ? { amendedAgreement: judgeAgreement(results.flatMap(result => result.amendedItems ?? [])) } : {}),
            scores: { original: meanOf(results.map(result => result.originalScore)),
                repeats: Array.from({ length: repeats }, (_, repeat) => meanOf(results.map(result => result.scores[repeat]))) },
            // Without excluded questions, and with amended items judged with their replacement text.
            ...(amended ? { amendedScores: { repeats: Array.from({ length: repeats }, (_, repeat) => meanOf(included.map(result =>
                Object.hasOwn(result, 'amendedScores') ? result.amendedScores[repeat] : result.scores[repeat]))) } } : {}),
            // Every rubric item whose repeats disagree with each other or with the original judgment.
            differing: results.flatMap(result => result.items.filter(item => new Set([item.original, ...item.scores]).size > 1)
                .map(item => ({ id: result.id, index: item.index, rubricItem: item.rubricItem, original: item.original, scores: item.scores }))),
            tokens: tokens(results.flatMap(result => result.outcomes)),
            ...(amended ? { amendedTokens: tokens(results.flatMap(result => result.amendedOutcomes ?? [])) } : {}),
            questionResults: results.map(result => ({ id: result.id, category: result.category, class: result.class,
                ...(Object.hasOwn(result, 'excluded') ? { excluded: result.excluded } : {}), originalScore: result.originalScore, scores: result.scores,
                ...(Object.hasOwn(result, 'amendedScores') ? { amendedScores: result.amendedScores } : {}) })) };
    };
    const writeSummary = () => writeFile(path.join(output, 'summary.json'), json(summarize()), privateFile);
    await writeSummary();
    for (const { name, result } of stored) {
        await mkdir(path.join(output, name));
        const change = applied.questions?.[result.id];
        const rubric = rubrics.get(result.id), rounds = [], outcomes = [], amendedRounds = [];
        const judged = async (file, outcome) => {
            await appendFile(path.join(output, name, file), JSON.stringify(outcome) + '\n', privateFile);
            return outcome;
        };
        for (let repeat = 0; repeat < repeats; repeat++) {
            const round = [], amendedRound = [];
            for (const [index, item] of rubric.entries())
                round.push(await judged('judge.jsonl', { repeat, index, rubricItem: item,
                    ...await judgeItem({ judge: judgeTransport, model: judgeModel, item, answer: result.answer, effort: judgeEffort, clock }) }));
            for (const { index, replacement, ...amendment } of change?.items ?? [])
                amendedRound.push(await judged('amended-judge.jsonl', { repeat, index, rubricItem: replacement, amendment,
                    ...await judgeItem({ judge: judgeTransport, model: judgeModel, item: replacement, answer: result.answer, effort: judgeEffort, clock }) }));
            rounds.push(round);
            amendedRounds.push(amendedRound);
            outcomes.push(...round);
        }
        const scoreOf = outcome => outcome.status === 'scored' ? outcome.score : null;
        const original = result.judge.items.map(scoreOf);
        const summarized = list => list.map(({ repeat, index, status, code, usage, retries }) => ({ repeat, index, status, ...(code ? { code } : {}), usage: usage ?? null,
            retries }));
        const stageAmended = new Map((result.amendedJudge?.items ?? []).map(item => [item.index, item]));
        const record = { id: result.id, category: result.category, class: result.class, ...(change?.excluded ? { excluded: change.excluded } : {}),
            originalScore: result.score, scores: rounds.map(questionScore),
            ...(change?.items ? { amendedScores: rounds.map((round, repeat) => questionScore(withAmended(round, amendedRounds[repeat]))) } : {}),
            items: rubric.map((item, index) => ({ index, rubricItem: item, original: original[index], scores: rounds.map(round => scoreOf(round[index])) })),
            ...(change?.items ? { amendedItems: change.items.map(({ index, replacement, ...amendment }, position) => ({ index, rubricItem: replacement, amendment,
                original: stageAmended.get(index)?.rubricItem === replacement ? scoreOf(stageAmended.get(index)) : null,
                scores: amendedRounds.map(round => scoreOf(round[position])) })) } : {}),
            outcomes: summarized(outcomes), ...(change?.items ? { amendedOutcomes: summarized(amendedRounds.flat()) } : {}) };
        await writeFile(path.join(output, name, 'result.json'), json(record), privateFile);
        results.push(record);
        await writeSummary();
    }
    return { manifest, results, summary: summarize() };
}
