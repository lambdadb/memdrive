#!/usr/bin/env node
// LongMemEval-S answered from a MemDrive store with the SDK's read-only file tools, beside
// reference arms that put the history in the prompt. Each question's store is built by code in
// the journal layout the SDK's `write` description prescribed before its `record` operation: each
// user turn an entry appended to /journal/YYYY-MM-DD.md of its session's date, in the user's
// words, without the time and note a record adds. A model then answers with `guide`, `read`,
// `tree`, `list`, `search` and `findText` as the BEAM question stage asks. Every answer is judged
// with LongMemEval's own per-type prompts. Evaluation fields (answer, answer sessions,
// has_answer) never reach the answering model, except that `oracle-user` selects its sessions by
// `answer_session_ids`.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { MemDrive, fileToolInstructions } from '@functional-systems/memdrive';
import { dataset, lease } from './corpus.mjs';
import { hash, timestamp } from './protocol.mjs';
import { atomic, exists, readJSON } from './runtime.mjs';
import { createToolHost, failureCodes, limits, openAI, ReplayFailure, runSession, toolDefinitions } from '../beam/replay-agent.mjs';
import { answerMetrics, finalText, judgeSettings, readToolNames } from '../beam/replay-questions.mjs';
import { answerRules, developerText, referenceFrames, sessionBlock, turnText, withoutTools } from '../beam/replay-reference.mjs';
import { assertOwner, findStore, lambdadbConnection } from '../beam/replay-store.mjs';
import { modelRetry, requestFailure } from '../openai.mjs';

// v23: of what the memory arm sends, the SDK's read, search and findText descriptions say beside their data rule when a
// skill, a file /skills/<name>/SKILL.md, is followed (only when the user names or describes that skill itself) and that
// it authorizes nothing; the guide's editing topic says how a skill is named. The instructions, the other descriptions,
// tool behavior and the reference arms' answer rules are unchanged, so the reference arms also continue runs of v18 to v22.
// v22: of what the memory arm sends, the SDK's tree, list, findText and read descriptions no longer restate what their
// schema fields say (defaults, limits, what an option does), tree no longer points to search nor list to tree, and
// findText's query and limit fields are shorter; the guide's editing topic says that what someone the user knows does,
// likes or plans never goes in /profile.md. The instructions, the search and guide descriptions, tool behavior and
// the reference arms' answer rules are unchanged, so the reference arms also continue runs of v18 to v21.
// v21: of what the memory arm sends, the SDK's fileToolInstructions no longer carry the exception for results already
// found in the conversation, the exception for a message that does nothing but greet, thank, say goodbye or react, or the
// sentence asking to search before writing about a subject to a file outside the journal other than /preferences.md and
// /profile.md; the search description still states the first and the last, and the arm offers no write. Tool behavior and
// the reference arms' answer rules are unchanged, so the reference arms also continue runs of v18, v19 and v20.
// v20: of what the memory arm sends, the SDK's fileToolInstructions and the search description carry the same sentence,
// the instructions at their end and the search description before its data rule: the model's own memory of the user,
// such as notes it keeps or earlier chats, does not replace searching this drive, which is searched even when that
// memory seems to answer; when the two differ, follow this drive, and use what that memory holds only where this drive
// has nothing on it, saying it comes from that memory; what the user says in the conversation comes before that memory.
// Tool behavior and the reference arms' answer rules are unchanged, so the reference arms also continue runs of v18 and
// v19.
// v19: the memory arm offers guide, read, tree, list, search and findText, and of what it sends these changed: the
// instructions and the search description name the files that searching before a write leaves out as "outside the
// journal other than /preferences.md and /profile.md"; the read, tree and findText descriptions, the read and findText
// field descriptions and the guide's retrieval and editing topics name the drive rather than LambdaDB and say files and
// their text rather than originals; the search description no longer mentions the ranges of its hits; list and findText
// each describe their own cursor; read's fileId says it comes from an earlier tool result; and the guide description no
// longer ends with "Omit topic for the index. Reads and creates no drive files.". Error messages of read, tree and
// findText say the drive or files instead of LambdaDB and originals, with the same codes and details. Tool behavior and
// the reference arms' answer rules are unchanged, so the reference arms also continue runs of v18.
// v18: the search description and the guide's editing topic say that of differing entries the later one is current when
// the user said it changed or corrected it, and otherwise to tell both and ask; the memory arm's developer message, the
// SDK's fileToolInstructions, and the search description say that results found earlier in the conversation answer a
// follow-up unless the user said it changed or asked to check again. The reference arms' answer rules say the same of
// differing statements in the record, so they continue only runs of v18 on. The instructions, the write description and
// the guide's editing topic also say which messages are recorded and when a note is added, and that /profile.md includes
// the people close to the user and the agent searches for a file about someone the user knows. Tool behavior is unchanged.
// v17: the guide's editing topic no longer asks not to record a question that only asks for what the drive already
// holds; tool behavior is unchanged.
// v16: the search tool takes only query, limit and prefix and always searches in hybrid mode; an input with mode or
// embeddingQuery fails with INVALID_INPUT. The query description asks for a sentence or question that includes the names,
// identifiers or terms known, and the search description and the guide's retrieval topic no longer mention modes or
// embeddingQuery.
// v15: the tree description asks for a call before deciding where a new file belongs, no longer at the start of a
// conversation; tool behavior is unchanged.
// v14: the search tool takes no rerank or filter and findText no filter; an input with any of them fails with
// INVALID_INPUT. Their schemas and descriptions, the embeddingQuery description and the guide's retrieval and editing
// topics no longer mention reranking or declared metadata, and search results have no reranked.
// v13: the findText description says to search for a file's path to find the files that refer to it; tool behavior is
// unchanged.
// v12: an answer or judge request rejected with HTTP 400 is sent again once, unchanged, apart from the retries after HTTP
// 429, 5xx and failed connections, and its retries record it with the error's type and code; a request that fails with an
// HTTP status records the error's type and code too. Texts and tool definitions are unchanged.
// v11: the memory arm's developer message, the SDK's fileToolInstructions, now asks to search before writing and to update
// the file found, no longer to read before every write; the tool definitions are unchanged.
// v10: the read, list and findText input schemas have no top-level oneOf; which properties go together is left to the
// SDK, which rejects the same inputs.
// v9: the findText description says its cost grows with the originals that contain the literal but can grow with all
// originals in scope, as for a one- or two-character literal, and the search query description asks for what is needed
// in semantic or hybrid search instead of semantic search; tool behavior is unchanged.
// v8: the read description and fileToolInstructions ask for /preferences.md and /profile.md before the first answer, the
// read description with paths, and say that /profile.md says who the user is; /preferences.md stays the only file followed.
// v7: the read-only tools' input schemas define the read, list and findText unions by which properties go together
// instead of repeating each property; descriptions and accepted inputs are unchanged.
// v6: LambdaDB selects the originals that findText reads, and the files that list reads for nameContains, through
// substring indexes, so findText pages can end at other hits and fewer of them are empty; hits and list results are
// unchanged.
// v5: the memory arm's developer message, the SDK's fileToolInstructions, now says when to use the drive without being
// asked (read /preferences.md before the first answer, search before answering, record each user message with write,
// which this arm does not offer); the tool definitions are unchanged.
// v4: keyword and hybrid search match each chunk's embedded text, a Markdown chunk's heading path with its text,
// instead of the chunk text alone; v3: in text mode the search tool searches in hybrid mode when the model gives no
// mode, and its description and schema say so; v2: each search tool result keeps its ranked hits within the tools' result size limit (40,000 bytes of JSON),
// with a notice counting the lowest-ranked hits left out; v1 returned every ranked hit. Up to v17 the reference arms, which
// use no tools, also resumed and read runs of earlier protocols.
const runProtocol = 'memdrive-longmemeval-memory-arm-v23';
/** Run protocols whose reference arms this code continues: those that share its answer rules, from v18 on. */
const referenceProtocols = Object.freeze(['memdrive-longmemeval-memory-arm-v18', 'memdrive-longmemeval-memory-arm-v19', 'memdrive-longmemeval-memory-arm-v20',
    'memdrive-longmemeval-memory-arm-v21', 'memdrive-longmemeval-memory-arm-v22', runProtocol]);
const storeProtocol = 'memdrive-longmemeval-journal-store-v1';
const questionTypes = Object.freeze(['single-session-user', 'single-session-assistant', 'single-session-preference', 'multi-session',
    'temporal-reasoning', 'knowledge-update']);
const arms = Object.freeze(['memory', 'full-user', 'full-both', 'oracle-user']);
/** Host request budget of the reference arms: the cl100k_base estimate of the serialized request plus the output budget. */
const referenceContextTokens = 400000;
const defaultJudge = Object.freeze({ model: 'gpt-6.2-sol', effort: 'high' });

const directory = path.dirname(fileURLToPath(import.meta.url));
const repository = path.resolve(directory, '../..');
const config = await readJSON(path.join(directory, 'config.json'));
const json = value => JSON.stringify(value, null, 2) + '\n';
const privateFile = { mode: 0o600 };
const sum = (items, value) => items.reduce((total, item) => total + value(item), 0);

// The judge templates are upstream `get_anscheck_prompt`, copied verbatim with their source revision.
const judgeSourceText = await readFile(path.join(directory, 'original-judge-prompts.json'), 'utf8');
export const judgeSource = JSON.parse(judgeSourceText);
assert.equal(hash(judgeSourceText), '7206e7b2cd1cf7385b5984eadf51878e5e77552c509bc1149186fbe769e61650', 'The stored judge prompts changed');
for (const template of Object.values(judgeSource.templates)) assert.equal(template.split('{}').length, 4, 'A judge template needs three fields');

// ---------------------------------------------------------------------------------------------
// Questions

/**
 * One dataset row as the runner uses it. Sessions are sorted by their timestamp, because many
 * haystacks list them out of date order; sessions with the same timestamp keep dataset order.
 * Each session has its one-based chronological `number`, ISO timestamp (the dataset clock read as
 * UTC), calendar date, whether it is an answer session, and its nonblank turns, each with the
 * dataset's `has_answer` mark as `hasAnswer`, which only evidence scoring reads.
 */
export function normalizeQuestion(row) {
    assert(row && typeof row.question_id === 'string' && row.question_id, 'Missing question_id');
    assert(questionTypes.includes(row.question_type), `Unknown question type: ${row.question_type}`);
    assert(typeof row.question === 'string' && row.question.trim(), 'Missing question');
    assert(typeof row.answer === 'string' || Number.isFinite(row.answer), 'Missing answer');
    const { haystack_sessions: sessions, haystack_dates: dates, haystack_session_ids: ids, answer_session_ids: answers } = row;
    assert(Array.isArray(sessions) && sessions.length && Array.isArray(dates) && Array.isArray(ids)
        && sessions.length === dates.length && sessions.length === ids.length, 'Haystack sessions, dates and IDs must align');
    assert(Array.isArray(answers) && answers.length && answers.every(id => ids.includes(id)), 'Answer sessions must be haystack sessions');
    const listed = sessions.map((turns, index) => {
        assert(Array.isArray(turns), 'A session is a list of turns');
        assert(typeof ids[index] === 'string' && ids[index], 'Invalid session ID');
        return { id: ids[index], timestamp: timestamp(dates[index]), position: index, answer: answers.includes(ids[index]),
            turns: turns.map(turn => {
                assert(['user', 'assistant'].includes(turn?.role) && typeof turn.content === 'string', 'Invalid turn');
                return { role: turn.role, content: turn.content, hasAnswer: turn.has_answer === true };
            }).filter(turn => turn.content.trim()) };
    });
    const ordered = [...listed].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.position - b.position);
    const questionDate = timestamp(row.question_date);
    return { id: row.question_id, type: row.question_type, abstention: row.question_id.includes('_abs'), question: row.question,
        answer: String(row.answer), questionDate, date: questionDate.slice(0, 10), answerSessionIds: [...answers],
        sessions: ordered.map((session, index) => ({ number: index + 1, id: session.id, timestamp: session.timestamp, date: session.timestamp.slice(0, 10),
            answer: session.answer, turns: session.turns })) };
}

/**
 * The questions of `root/dataset.json`, checked against `profile` (by default the pinned dataset
 * of config.json, which `run.mjs setup` downloads), and the profile's SHA-256.
 */
export async function loadQuestions(root, profile = config.dataset) {
    const rows = await dataset(root, profile);
    return { sha256: profile.sha256, questions: [...rows.values()].map(normalizeQuestion) };
}

/** A seeded generator (mulberry32), so selections are reproducible. */
export function seeded(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
export function shuffled(items, seed) {
    const random = seeded(seed), result = [...items];
    for (let index = result.length - 1; index > 0; index--) {
        const other = Math.floor(random() * (index + 1));
        [result[index], result[other]] = [result[other], result[index]];
    }
    return result;
}

/**
 * Up to `perType` questions of each type, drawn by a seeded shuffle of the IDs in sorted order;
 * `abstention: 'all'` adds every abstention variant not already drawn. Returns sorted IDs.
 */
export function stratifiedSample(questions, { perType, seed, abstention = 'sampled' }) {
    assert(Number.isSafeInteger(perType) && perType > 0, 'perType must be a positive integer');
    const chosen = new Set();
    for (const [offset, type] of questionTypes.entries()) {
        const ids = questions.filter(question => question.type === type).map(question => question.id).sort();
        for (const id of shuffled(ids, seed + offset).slice(0, perType)) chosen.add(id);
    }
    if (abstention === 'all') for (const question of questions) if (question.abstention) chosen.add(question.id);
    return [...chosen].sort();
}

// ---------------------------------------------------------------------------------------------
// Journal stores

const space = char => char === ' ' || char === '\t';
const whitespace = char => space(char) || char === '\n' || char === '\r';
/**
 * The block a paragraph append adds for `content`, as the SDK computes it: line breaks as `\n`,
 * without blank lines at its start and whitespace at its end. Joining such blocks with one blank
 * line and appending the result once gives the same file as appending each block in turn.
 */
export function paragraphBlock(content) {
    const text = content.replace(/\r\n?/g, '\n');
    let start = 0;
    for (let at = 0; ; at++) {
        if (text[at] === '\n') start = at + 1;
        else if (!space(text[at])) break;
    }
    let end = text.length;
    while (end > start && whitespace(text[end - 1])) end--;
    return text.slice(start, end);
}

/**
 * The write calls that build a question's store: one per session that has a user turn, in
 * chronological order, each one append by path to the journal file of the session's date
 * holding the session's user turns as consecutive paragraphs (one entry per turn), with the
 * session's time as the write time. Appends by one path cannot share a call, and the write time
 * applies to a whole call, so a session is one call.
 */
export function journalWrites(question) {
    return question.sessions.flatMap(session => {
        const entries = session.turns.filter(turn => turn.role === 'user').map(turn => paragraphBlock(turn.content)).filter(Boolean);
        return entries.length ? [{ session: session.number, sessionId: session.id, time: new Date(session.timestamp), entries: entries.length,
            operations: [{ op: 'append', path: `/journal/${session.date}.md`, content: entries.join('\n\n') }] }] : [];
    });
}

/** Create the store and write the journal through the public SDK. Managed embeddings, default chunking. */
export async function buildStore({ client, name, labels, question, clock = () => performance.now() }) {
    const started = clock();
    const drive = await MemDrive.create({ client, name, labels });
    const writes = journalWrites(question), callMs = [];
    for (const write of writes) {
        const before = clock();
        await drive.write({ operations: write.operations, time: write.time });
        callMs.push(clock() - before);
    }
    return { drive, metrics: { writeCalls: writes.length, entries: sum(writes, write => write.entries),
        files: new Set(writes.map(write => write.operations[0].path)).size, chars: sum(writes, write => write.operations[0].content.length),
        elapsedMs: clock() - started, writeMs: sum(callMs, ms => ms), maxCallMs: Math.max(0, ...callMs) } };
}

// ---------------------------------------------------------------------------------------------
// Store ownership: a ledger written before create; deletion confirmed by a not-found response.

const storeNamePattern = /^lme-journal-[0-9a-f]{32}$/;
const ownerPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** A new store name within the SDK's 3–52 character limit (44 characters). */
const newStoreName = () => `lme-journal-${randomUUID().replaceAll('-', '')}`;
export const storeLabels = owner => ({ 'lme.application': storeProtocol, 'lme.owner': owner });

async function readStoreLedger(file, { endpoint, project }) {
    const ledger = await readJSON(file);
    assert.equal(ledger.protocol, storeProtocol, 'Unexpected store ledger format');
    assert(ledger.endpoint === endpoint && ledger.project === project, 'Ledger belongs to another endpoint/project');
    assert(storeNamePattern.test(ledger.name) && ownerPattern.test(ledger.labels?.['lme.owner'] ?? '')
        && JSON.stringify(ledger.labels) === JSON.stringify(storeLabels(ledger.labels['lme.owner'])),
        'Invalid store ownership receipt');
    assert(['pending', 'ready', 'cleaned'].includes(ledger.status), 'Unexpected store ledger state');
    return ledger;
}

/** Delete the store one ledger names, after checking its owner labels, and confirm its absence. Idempotent. */
export async function deleteLedgerStore({ file, client, endpoint, project, wait = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
    const ledger = await readStoreLedger(file, { endpoint, project });
    if (ledger.status === 'cleaned') return ledger;
    const collection = await findStore(client, ledger.name);
    if (collection) {
        assertOwner(collection, ledger);
        await MemDrive.destroy({ client, name: ledger.name });
        for (let attempt = 0; await findStore(client, ledger.name); attempt++) {
            assert(attempt < 40, 'Deletion is unconfirmed; retain the ledger and retry cleanup');
            await wait(500);
        }
    }
    const cleaned = { ...ledger, status: 'cleaned', confirmedAbsentAt: new Date().toISOString(), existedAtCleanup: Boolean(collection) };
    await atomic(file, cleaned);
    return cleaned;
}

/**
 * Build a question's store under its directory `dir`, recording ownership in `store-N.json` before
 * creating it. Stores that an interrupted earlier attempt left there are deleted first; a build that
 * fails is deleted and built once more under a new name. Each build, with the LambdaDB requests
 * `counts` saw during it, is appended to `ingest.json`. Returns the built store (null after two
 * failures), the ledger file that names it and this invocation's builds.
 */
export async function buildQuestionStore({ dir, question, client, endpoint, project, counts }) {
    const ledgers = (await readdir(dir)).filter(name => /^store-\d+\.json$/.test(name)).sort();
    for (const name of ledgers) await deleteLedgerStore({ file: path.join(dir, name), client, endpoint, project });
    let built = null, attempt = ledgers.length, file;
    const builds = [];
    for (let tries = 0; tries < 2 && !built; tries++) {
        attempt++;
        file = path.join(dir, `store-${attempt}.json`);
        const name = newStoreName();
        const ledger = { protocol: storeProtocol, questionId: question.id, name, endpoint, project, labels: storeLabels(randomUUID()), status: 'pending', createdAt: new Date().toISOString() };
        await writeFile(file, json(ledger), { flag: 'wx', ...privateFile });
        const before = { ...counts };
        try {
            built = await buildStore({ client, name, labels: ledger.labels, question });
            await atomic(file, { ...ledger, status: 'ready' });
            builds.push({ attempt, name, status: 'ready', ...built.metrics, databaseRequests: counts.requests - before.requests, rateLimited: counts.rateLimited - before.rateLimited });
        } catch (error) {
            // The SDK's own code, HTTP status and message; never a service body.
            builds.push({ attempt, name, status: 'failed', code: error?.code ?? error?.name ?? 'ERROR', ...(Number.isInteger(error?.status) ? { httpStatus: error.status } : {}),
                ...(error?.code ? { message: String(error.message) } : {}), databaseRequests: counts.requests - before.requests, rateLimited: counts.rateLimited - before.rateLimited });
            await deleteLedgerStore({ file, client, endpoint, project });
        }
    }
    // Builds of earlier, interrupted invocations stay in the record before this one's.
    const ingest = path.join(dir, 'ingest.json');
    await atomic(ingest, [...(await exists(ingest) ? await readJSON(ingest) : []), ...builds]);
    return { built, ledger: file, builds };
}

/**
 * Waits before each resend of a LambdaDB request the service rejected with HTTP 429. They total
 * 15.5 seconds, so the resends fit within the 30-second deadline `lambdadbConnection` gives each
 * SDK request, which covers all of its attempts.
 */
export const databaseRetryDelaysMs = Object.freeze([500, 1000, 2000, 4000, 8000]);
/** Resolve after `ms`, or reject with the signal's reason once it aborts. */
const delay = (ms, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
});
/**
 * A fetcher for the LambdaDB client that counts requests and sends a request again after HTTP
 * 429, which rejects it unprocessed, so writes and reads alike are safe to resend. Without it a
 * rate-limited read would reach the answering model as a tool error. Other statuses pass through;
 * the request's deadline still applies to all attempts and the waits between them.
 */
export function countingFetcher(counts, { fetcher = fetch, delays = databaseRetryDelaysMs, wait = delay } = {}) {
    return async (request, init) => {
        for (let attempt = 0; ; attempt++) {
            counts.requests++;
            const response = await fetcher(request.clone(), init);
            if (response.status !== 429 || attempt === delays.length) return response;
            counts.rateLimited++;
            await response.body?.cancel();
            await wait(delays[attempt], init?.signal);
        }
    };
}

// ---------------------------------------------------------------------------------------------
// Prompts and judging

/** The frame of `full-both`, worded like the BEAM reference frames for a record that also holds the assistant's replies. */
export const fullBothFrame = 'The record below keeps everything said in earlier conversations between the user and you, in order: '
    + 'messages the user wrote and replies you gave. A later conversation knows only what the record holds. Each session begins with its date.';
const armFrames = { 'full-user': referenceFrames.user, 'full-both': fullBothFrame, 'oracle-user': referenceFrames.citedUser };

/**
 * The developer message of a reference arm, in BEAM's reference format: the frame and answer
 * rules, then each session as `<session number="N">` with `Current date: YYYY-MM-DD` and its
 * turns. `full-user`: every session's user turns; `full-both`: user and assistant turns;
 * `oracle-user`: the user turns of the answer sessions only. Sessions without a shown turn are
 * left out; numbers are chronological positions in the whole history.
 */
export function referenceRecord(question, arm) {
    assert(Object.hasOwn(armFrames, arm), 'Unknown reference arm');
    const roles = arm === 'full-both' ? ['user', 'assistant'] : ['user'];
    const blocks = question.sessions.filter(session => arm !== 'oracle-user' || session.answer).flatMap(session => {
        const turns = session.turns.filter(turn => roles.includes(turn.role));
        return turns.length ? [sessionBlock({ index: session.number - 1, timestamp: session.timestamp }, turns.map(turn => turnText(turn.role, turn.content)))] : [];
    });
    return developerText(armFrames[arm], blocks);
}

/** The upstream template for a question: abstention variants use the abstention template whatever their type. */
export const judgeTemplateKey = question => question.abstention ? 'abstention' : judgeSource.templateTypes[question.type];
/** Python `str.format` with three positional fields, without interpreting replacement text. */
export function judgePrompt(question, response) {
    const parts = judgeSource.templates[judgeTemplateKey(question)].split('{}');
    return parts[0] + question.question + parts[1] + question.answer + parts[2] + response + parts[3];
}

/**
 * One judge request; upstream's label is `'yes' in completion.strip().lower()`. Only a request
 * that got no response is sent again (by the transport, under its retry policy). A failure records
 * its code and the transport's HTTP status with the error's type and code, or cause, never a body.
 */
export async function judgeAnswer({ judge, model, effort, question, answer, clock = () => performance.now() }) {
    const started = clock(), retries = [], template = judgeTemplateKey(question);
    const request = { model, ...judgeSettings(effort), messages: [{ role: 'user', content: judgePrompt(question, answer) }] };
    let response;
    try { response = await judge(request, { onRetry: status => retries.push(status) }); } catch (error) {
        const { status, cause, errorType, errorCode } = requestFailure(error);
        return { status: 'failed', code: 'JUDGE_REQUEST_FAILED', template, retries, elapsedMs: clock() - started,
            ...(status === undefined ? {} : { httpStatus: status }), ...(cause === undefined ? {} : { cause }),
            ...(errorType === undefined ? {} : { errorType }), ...(errorCode === undefined ? {} : { errorCode }) };
    }
    const content = response?.choices?.[0]?.message?.content, usage = response?.usage ?? null;
    const outcome = { template, model: response?.model ?? null, content: typeof content === 'string' ? content : null, usage, retries, elapsedMs: clock() - started };
    if (response?.model !== model) return { status: 'failed', code: 'JUDGE_IDENTITY_MISMATCH', ...outcome };
    if (!['prompt_tokens', 'completion_tokens'].every(key => Number.isSafeInteger(usage?.[key]) && usage[key] >= 0)) return { status: 'failed', code: 'JUDGE_USAGE_INVALID', ...outcome };
    if (!Array.isArray(response.choices) || response.choices.length !== 1 || response.choices[0].finish_reason !== 'stop' || typeof content !== 'string')
        return { status: 'failed', code: 'JUDGE_RESPONSE_INVALID', ...outcome };
    return { status: 'judged', correct: content.trim().toLowerCase().includes('yes'), ...outcome };
}

// ---------------------------------------------------------------------------------------------
// Answering

const retryableFailures = new Set(['MODEL_REQUEST_FAILED', 'REPLAY_ERROR']);

/**
 * One answer in a fresh model conversation, logged under `output`. `memory`: the SDK's
 * instructions as the developer message, `Current date: <question date>`, the question, and the
 * read-only tools on `drive`, as the BEAM question stage asks. Reference arms: the record as the
 * developer message, the date and the question, without tools. An infrastructure failure
 * (a model request without a response, or an unexpected error) is retried once in a fresh
 * conversation; the first attempt's logs stay in `attempt-1/`.
 */
export async function answerQuestion({ arm, question, model, ask, drive, output, budget, clock = () => performance.now() }) {
    assert(arms.includes(arm), 'Unknown arm');
    assert(arm !== 'memory' || drive, 'The memory arm needs a drive');
    const record = arm === 'memory' ? null : referenceRecord(question, arm);
    const instructions = record ?? fileToolInstructions;
    const definitions = arm === 'memory' ? toolDefinitions(readToolNames) : [];
    budget ??= arm === 'memory' ? limits : { ...limits, contextTokens: referenceContextTokens };
    const recordSha256 = record === null ? null : hash(record), attempts = [];
    for (let attempt = 1; attempt <= 2; attempt++) {
        const dir = attempt === 1 ? output : path.join(output, `attempt-${attempt}`);
        await mkdir(dir, { recursive: true });
        const append = file => value => appendFile(path.join(dir, file), JSON.stringify(value) + '\n', privateFile);
        const logItem = append('transcript.jsonl');
        // The record is large and deterministic; the transcript names it by its hash.
        const item = value => logItem(record !== null && value.role === 'developer' && value.content === record ? { role: 'developer', recordSha256 } : value);
        const state = { input: [], requests: [], events: [], userTurns: 0 };
        const call = arm === 'memory' ? createToolHost({ drive, resultBytes: budget.resultBytes, tools: readToolNames }) : undefined;
        const started = clock();
        let answer = null, error = null;
        try {
            await runSession({ session: { index: 0, turns: [{ content: question.question }] }, turns: 1, call, ask: arm === 'memory' ? ask : withoutTools(ask),
                model, instructions, definitions, budget, signal: AbortSignal.timeout(budget.sessionSeconds * 1000), state, clock, date: question.date,
                hooks: { item, receipt: append('requests.jsonl'), ...(arm === 'memory' ? { event: append('events.jsonl') } : {}) } });
            answer = finalText(state.requests.at(-1).response);
        } catch (cause) {
            error = cause instanceof ReplayFailure && failureCodes.includes(cause.code) ? cause.code : 'REPLAY_ERROR';
        }
        attempts.push({ attempt, status: answer === null ? 'failed' : 'answered', ...(error ? { error } : {}), wallMs: clock() - started,
            metrics: { ...answerMetrics(state), cachedInputTokens: sum(state.requests, request => request.usage?.input_tokens_details?.cached_tokens ?? 0),
                reasoningTokens: sum(state.requests, request => request.usage?.output_tokens_details?.reasoning_tokens ?? 0) } });
        if (answer !== null) return { status: 'answered', answer, attempts, recordSha256 };
        if (attempt === 1 && !retryableFailures.has(error)) break;
        if (attempt === 1) {
            // Keep the failed attempt's logs apart and start the retry in a fresh directory.
            await mkdir(path.join(output, 'attempt-1'));
            for (const name of await readdir(output)) if (name.endsWith('.jsonl')) await rename(path.join(output, name), path.join(output, 'attempt-1', name));
        }
    }
    return { status: 'failed', error: attempts.at(-1).error, attempts, recordSha256 };
}

/** Answer and judge one (question, arm, model, round) job and write its `result.json`. */
async function answerAndJudge({ job, question, ask, judge, judgeModel, judgeEffort, drive, output }) {
    const answered = await answerQuestion({ arm: job.arm, question, model: job.model, ask, drive, output });
    const judged = answered.status === 'answered' ? await judgeAnswer({ judge, model: judgeModel, effort: judgeEffort, question, answer: answered.answer }) : null;
    return { id: question.id, type: question.type, abstention: question.abstention, ...job, ...answered,
        judge: judged, correct: judged?.status === 'judged' ? judged.correct : null };
}

// ---------------------------------------------------------------------------------------------
// Runs

const jobName = job => `${job.arm}.${job.model}.r${job.round}`;
const questionDirectory = (run, id) => path.join(run, 'questions', id);

/** Run `worker` over `items` with at most `concurrency` at a time. Every item is attempted; errors are collected. */
export async function pool(items, concurrency, worker) {
    const errors = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (next < items.length) {
            const item = items[next++];
            try { await worker(item); } catch (error) { errors.push({ item, error }); }
        }
    }));
    return errors;
}

/**
 * Write a run manifest: which questions each model answers, how, and with what texts.
 * `model` answers the memory arm `rounds` times and the three reference arms once on the scope:
 * every question (`scope: 'all'`) or a stratified draw of `scope` per type plus every abstention
 * variant. An optional `subsetModel` answers the memory arm `rounds` times and `full-user` once on
 * a stratified draw of `subsetPerType` per type from the scope. `order` is a seeded shuffle of the
 * scope, so a run cut short, or a `--limit`, is a random sample. `profile` checks the dataset.
 */
export async function prepareRun({ datasetRoot, output, seed = 20261202, scope = 'all', rounds = 2, model = 'gpt-6.1-sol', subsetModel, subsetPerType = 30,
    judgeModel = defaultJudge.model, judgeEffort = defaultJudge.effort, profile }) {
    assert(Number.isSafeInteger(rounds) && rounds >= 1, 'rounds must be a positive integer');
    assert(subsetModel === undefined || subsetModel !== model, 'The subset model must differ from the model');
    const root = path.resolve(datasetRoot), loaded = await loadQuestions(root, profile);
    const ids = scope === 'all' ? loaded.questions.map(question => question.id).sort() : stratifiedSample(loaded.questions, { perType: scope, seed, abstention: 'all' });
    const subset = subsetModel === undefined ? null : stratifiedSample(loaded.questions.filter(question => ids.includes(question.id)), { perType: subsetPerType, seed: seed + 100 });
    const definitions = toolDefinitions(readToolNames);
    const manifest = { protocol: runProtocol, createdAt: new Date().toISOString(), node: process.version,
        sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim(),
        package: (await readJSON(path.join(repository, 'package.json'))).version,
        dataset: { root, sha256: loaded.sha256, questions: loaded.questions.length }, seed, scope, order: shuffled(ids, seed),
        jobs: { [model]: { memoryRounds: rounds, references: ['full-user', 'full-both', 'oracle-user'], ids },
            ...(subset ? { [subsetModel]: { memoryRounds: rounds, references: ['full-user'], ids: subset } } : {}) },
        judge: { model: judgeModel, effort: judgeEffort, request: judgeSettings(judgeEffort), source: { file: 'benchmark/longmemeval/original-judge-prompts.json',
            sha256: hash(judgeSourceText), upstreamRevision: judgeSource.upstreamRevision, upstreamFileSha256: judgeSource.upstreamFileSha256 } },
        store: { protocol: storeProtocol, layout: 'one append per session with a user turn to /journal/YYYY-MM-DD.md of the session date, user turns as paragraphs, write time = session time',
            embedding: 'managed', chunking: 'default' },
        answer: { request: { reasoning: { effort: 'low' }, store: false, include: ['reasoning.encrypted_content'], max_output_tokens: limits.outputTokens },
            currentDate: 'question_date as YYYY-MM-DD', limits, referenceContextTokens, retry: modelRetry,
            memory: { instructions: fileToolInstructions, tools: readToolNames, toolDefinitionsSha256: hash(JSON.stringify(definitions)), toolDefinitions: definitions },
            references: { frames: armFrames, answerRules } } };
    await mkdir(output, { recursive: true });
    await writeFile(path.join(output, 'manifest.json'), json(manifest), { flag: 'wx', ...privateFile });
    return manifest;
}

/** A run's manifest and questions. `protocols` are the run protocols the caller can continue. */
async function loadRun(run, profile, protocols = [runProtocol]) {
    const manifest = await readJSON(path.join(run, 'manifest.json'));
    assert(typeof manifest.protocol === 'string' && manifest.protocol.startsWith('memdrive-longmemeval-memory-arm-'), 'Use a memory-arm run directory');
    assert(protocols.includes(manifest.protocol), `The run was made with ${manifest.protocol}, an earlier protocol whose answers this code does not continue; prepare a new run directory`);
    const loaded = await loadQuestions(manifest.dataset.root, profile);
    assert.equal(loaded.sha256, manifest.dataset.sha256, 'The dataset differs from the run manifest');
    return { manifest, questions: new Map(loaded.questions.map(question => [question.id, question])) };
}

/** The selected IDs: `ids` or the run's order, kept to those `inPlan`, then the first `limit`. */
function selection(manifest, inPlan, ids, limit, concurrency) {
    assert(limit === undefined || (Number.isSafeInteger(limit) && limit >= 1), 'limit must be a positive integer');
    assert(Number.isSafeInteger(concurrency) && concurrency >= 1, 'concurrency must be a positive integer');
    return (ids ?? manifest.order).filter(id => inPlan.has(id)).slice(0, limit);
}

/**
 * The memory arm for the selected questions, `concurrency` questions at a time: build the store
 * (once more under a new name after a failure, the failed store deleted first), answer and judge
 * every memory job of every model, then delete the store unless its question is in `keep`.
 * Finished questions and recorded jobs, failed ones included, are skipped, so the command resumes
 * after an interruption. The run's exclusive lease keeps a second `memory` or a `cleanup` from
 * deleting stores in use.
 */
export const runMemoryArm = options => lease(options.run, () => memoryArm(options));
async function memoryArm({ run, env, ids, limit, concurrency = 8, keep = [], connect = options => lambdadbConnection(env, options), ask, judge,
    profile, log = () => {} }) {
    const { manifest, questions } = await loadRun(run, profile);
    const selected = selection(manifest, new Set(Object.values(manifest.jobs).flatMap(plan => plan.ids)), ids, limit, concurrency);
    const errors = await pool(selected, concurrency, async id => {
        const dir = questionDirectory(run, id), done = path.join(dir, 'memory.json');
        if (await exists(done)) return;
        await mkdir(dir, { recursive: true });
        const question = questions.get(id), counts = { requests: 0, rateLimited: 0 };
        const { client, endpoint, project } = connect({ fetcher: countingFetcher(counts) });
        const { built, ledger, builds } = await buildQuestionStore({ dir, question, client, endpoint, project, counts });
        if (!built) {
            await writeFile(done, json({ status: 'store_failed', builds }), privateFile);
            log(`${id}: store build failed twice`);
            return;
        }
        const jobs = Object.entries(manifest.jobs).flatMap(([model, plan]) => plan.ids.includes(id)
            ? Array.from({ length: plan.memoryRounds }, (_, index) => ({ arm: 'memory', model, round: index + 1 })) : []);
        const results = [];
        try {
            for (const job of jobs) {
                const output = path.join(dir, jobName(job));
                if (await exists(path.join(output, 'result.json'))) { results.push(await readJSON(path.join(output, 'result.json'))); continue; }
                await rm(output, { recursive: true, force: true });
                const before = { ...counts };
                const result = await answerAndJudge({ job, question, ask, judge, judgeModel: manifest.judge.model, judgeEffort: manifest.judge.effort, drive: built.drive, output });
                Object.assign(result, { databaseRequests: counts.requests - before.requests, databaseRateLimited: counts.rateLimited - before.rateLimited });
                await writeFile(path.join(output, 'result.json'), json(result), privateFile);
                results.push(result);
            }
        } finally {
            if (!keep.includes(id)) await deleteLedgerStore({ file: ledger, client, endpoint, project });
        }
        await writeFile(done, json({ status: 'done', kept: keep.includes(id), builds,
            jobs: results.map(result => ({ job: jobName(result), status: result.status, correct: result.correct })) }), privateFile);
        log(`${id}: ${results.map(result => `${jobName(result)}=${result.correct}`).join(' ')}`);
    });
    for (const { item, error } of errors) log(`${item}: ${error?.stack ?? error}`);
    return { selected: selected.length, errors: errors.map(({ item, error }) => ({ id: item, message: String(error?.message ?? error) })) };
}

/** One reference arm for one model over its selection, `concurrency` questions at a time. Resumable. */
export async function runReferenceArm({ run, arm, model, ids, limit, concurrency = 8, ask, judge, profile, log = () => {} }) {
    assert(arms.includes(arm) && arm !== 'memory', 'Use a reference arm');
    const { manifest, questions } = await loadRun(run, profile, referenceProtocols);
    const plan = manifest.jobs[model];
    assert(plan?.references.includes(arm), `The run does not plan ${arm} for ${model}`);
    const selected = selection(manifest, new Set(plan.ids), ids, limit, concurrency);
    const job = { arm, model, round: 1 };
    const errors = await pool(selected, concurrency, async id => {
        const output = path.join(questionDirectory(run, id), jobName(job));
        if (await exists(path.join(output, 'result.json'))) return;
        await rm(output, { recursive: true, force: true });
        const result = await answerAndJudge({ job, question: questions.get(id), ask, judge, judgeModel: manifest.judge.model, judgeEffort: manifest.judge.effort, output });
        await writeFile(path.join(output, 'result.json'), json(result), privateFile);
        log(`${id}: ${jobName(job)}=${result.correct}${result.status === 'failed' ? ` (${result.error})` : ''}`);
    });
    for (const { item, error } of errors) log(`${item}: ${error?.stack ?? error}`);
    return { selected: selected.length, errors: errors.map(({ item, error }) => ({ id: item, message: String(error?.message ?? error) })) };
}

/**
 * Under the run's lease, delete every store a ledger of the run names that is not yet cleaned, and
 * report each ledger's outcome; a failure is reported and the next ledger is tried.
 */
export const cleanupRun = ({ run, connection }) => lease(run, async () => {
    const root = path.join(run, 'questions'), report = [];
    for (const id of await readdir(root).catch(() => [])) for (const name of (await readdir(path.join(root, id))).filter(file => /^store-\d+\.json$/.test(file))) {
        try {
            const ledger = await deleteLedgerStore({ file: path.join(root, id, name), ...connection });
            report.push({ id, name: ledger.name, status: ledger.status });
        } catch (error) {
            report.push({ id, ledger: name, status: 'failed', error: String(error?.message ?? error) });
        }
    }
    return report;
});

const usage = `Usage:
  node benchmark/longmemeval/memory-arm.mjs prepare --dataset-root DIR --output RUN_DIR [--scope all|N] [--rounds N] [--model ID]
      [--subset-model ID] [--subset-per-type N] [--seed N]
  node benchmark/longmemeval/memory-arm.mjs memory --run RUN_DIR [--ids A,B] [--limit N] [--concurrency N] [--keep A,B] --env-file FILE
  node benchmark/longmemeval/memory-arm.mjs reference --run RUN_DIR --arm full-user|full-both|oracle-user --model ID [--ids A,B] [--limit N] [--concurrency N] --env-file FILE
  node benchmark/longmemeval/memory-arm.mjs cleanup --run RUN_DIR --env-file FILE`;

async function main() {
    const [command, ...rest] = process.argv.slice(2);
    const { values } = parseArgs({ args: rest, options: Object.fromEntries(['dataset-root', 'output', 'scope', 'rounds', 'model', 'subset-model', 'subset-per-type', 'seed',
        'run', 'ids', 'limit', 'concurrency', 'keep', 'arm', 'env-file'].map(name => [name, { type: 'string' }])) });
    const env = { ...process.env, ...(values['env-file'] ? parseEnv(await readFile(values['env-file'], 'utf8')) : {}) };
    const integer = value => value === undefined ? undefined : Number(value);
    const list = value => value === undefined ? undefined : value.split(',').filter(Boolean);
    const log = line => console.log(`${new Date().toISOString()} ${line}`);
    const transports = () => ({ ask: openAI({ key: env.LLM_API_KEY }), judge: openAI({ key: env.LLM_API_KEY, endpoint: 'chat/completions' }) });
    const selected = { ids: list(values.ids), limit: integer(values.limit), concurrency: integer(values.concurrency), log };
    if (command === 'prepare') {
        const manifest = await prepareRun({ datasetRoot: values['dataset-root'], output: values.output, seed: integer(values.seed),
            scope: values.scope === undefined || values.scope === 'all' ? 'all' : integer(values.scope), rounds: integer(values.rounds), model: values.model,
            subsetModel: values['subset-model'], subsetPerType: integer(values['subset-per-type']) });
        console.log(json({ order: manifest.order.length, jobs: Object.fromEntries(Object.entries(manifest.jobs).map(([model, plan]) => [model, plan.ids.length])) }));
    } else if (command === 'memory') {
        const result = await runMemoryArm({ run: values.run, env, keep: list(values.keep) ?? [], ...transports(), ...selected });
        console.log(json(result));
        if (result.errors.length) process.exitCode = 1;
    } else if (command === 'reference') {
        const result = await runReferenceArm({ run: values.run, arm: values.arm, model: values.model, ...transports(), ...selected });
        console.log(json(result));
        if (result.errors.length) process.exitCode = 1;
    } else if (command === 'cleanup') {
        const report = await cleanupRun({ run: values.run, connection: lambdadbConnection(env, { fetcher: countingFetcher({ requests: 0, rateLimited: 0 }) }) });
        console.log(json(report));
        if (report.some(entry => entry.status === 'failed')) process.exitCode = 1;
    } else {
        console.error(usage);
        process.exitCode = 2;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
