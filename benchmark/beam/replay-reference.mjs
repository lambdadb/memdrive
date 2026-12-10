// A no-memory reference for the question stage: the same BEAM questions answered with the
// conversation in the prompt instead of a drive, by the same transport, and judged the same way.
// There is no store and no tool. Evaluation annotations select which turns the `cited` variant
// shows and are judged against, but never reach the answering model as text.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { amendmentSettings, amendmentsDirectory } from './replay-amendments.mjs';
import { failureCodes, limits, openAI, readableProtocols, ReplayFailure, runSession } from './replay-agent.mjs';
import { amendedScoreSummary, amendmentCounts, amendmentRecord, answerMetrics, classCounts, classifyQuestions, defaultJudgeModel, finalText, judgePromptRecord,
    judgeResult, judgeSettings, judgeTokens, scoreSummary, selectQuestions, sentTurnIds, validEffort } from './replay-questions.mjs';
import { dateOf, hash, loadSessions, stripMarker } from './replay-sessions.mjs';
import { modelRetry } from '../openai.mjs';

// v3: the rule for differing statements follows the SDK's search description: the later one is current when the user
// said it changed or corrected it, and otherwise both are told with when each was said and the user is asked which is
// correct; v2 told both and asked for any two statements that contradict each other.
// v2: an answer or judge request rejected with HTTP 400 is sent again once, unchanged, apart from the retries after HTTP
// 429, 5xx and failed connections, as in the question stage; v1 sent it once.
export const referenceProtocol = 'memdrive-beam-replay-reference-v3';
/** `user`: every user turn of the conversation; `cited`: only the turns a question's annotation cites. */
export const referenceVariants = Object.freeze(['user', 'cited']);
/** Which cited turns the `cited` variant shows: the user's only, or the dataset assistant's as well. */
export const citedRoleSettings = Object.freeze(['user', 'all']);

/**
 * The answering rules that the memory path's answerer reads in the SDK's managed-mode `search`
 * description (`answerRuleSources`, verbatim), reworded from drive entries and searches to the
 * record. They are kept here rather than read at run time so that the reference text stays fixed
 * while the SDK's wording evolves; a unit test fails when a source sentence leaves the SDK, so the
 * two are reviewed together.
 */
export const answerRuleSources = Object.freeze([
    'If rephrased searches and findText do not find it, treat it as not recorded and say so instead of reconstructing or inferring it.',
    'When entries differ about the same thing, the later one is current if the user said it changed or corrected it, such as a moved date, a new preference or "I misspoke"; '
        + 'otherwise tell the user both, with when each was said, and ask which is correct.',
]);
export const answerRules = 'If the record does not hold something, treat it as not recorded and say so instead of reconstructing or inferring it. '
    + 'When statements in the record differ about the same thing, the later one is current if the user said it changed or corrected it, such as a moved date, '
    + 'a new preference or "I misspoke"; otherwise tell the user both, with when each was said, and ask which is correct.';

/** What the developer message says about the record, before the answer rules. */
export const referenceFrames = Object.freeze({
    user: 'The record below keeps everything the user said in earlier conversations with you, in order; your replies are not included. '
        + 'A later conversation knows only what the record holds. Each session begins with its date.',
    citedUser: 'The record below holds excerpts of what the user said in earlier conversations with you, in order; the rest of those conversations, '
        + 'including your replies, is not included. A later conversation knows only what the record holds. Each session begins with its date.',
    citedAll: 'The record below holds excerpts of your earlier conversations with the user, in order: messages the user wrote and replies you gave; '
        + 'the rest of those conversations is not included. A later conversation knows only what the record holds. Each session begins with its date.',
});

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const json = value => JSON.stringify(value, null, 2) + '\n';
const privateFile = { mode: 0o600 };
const readJSON = async file => JSON.parse(await readFile(file, 'utf8'));
const sum = (items, value) => items.reduce((total, item) => total + value(item), 0);

/** One session of the record: its number, the date the replay told its model, then its turns. */
export const sessionBlock = (session, turns) => `<session number="${session.index + 1}">\nCurrent date: ${dateOf(session.timestamp)}\n\n${turns.join('\n')}\n</session>`;
export const turnText = (role, content) => `<${role}>\n${content}\n</${role}>`;
export const developerText = (frame, blocks) => `${frame} ${answerRules}\n\n<conversation_history>\n${blocks.map(block => `${block}\n`).join('\n')}</conversation_history>`;

/**
 * The developer message of the `user` variant: every session in order, each with its date and
 * its user turns as the replay sends them (trailing generation markers stripped).
 */
export function userRecord(sessions) {
    return developerText(referenceFrames.user, sessions.map(session => sessionBlock(session, session.turns.map(turn => turnText('user', turn.content)))));
}

/**
 * The developer message of the `cited` variant for one classified question: only the messages its
 * annotation cites, in conversation order and grouped under their sessions, user turns stripped
 * of their marker as in the replay and assistant messages verbatim; `roles: 'user'` leaves out
 * cited assistant messages. A question citing nothing gets an empty record under the same frame.
 */
export function citedRecord(runtime, sessions, question, roles = 'user') {
    assert(citedRoleSettings.includes(roles), 'Use --cited-roles user or all');
    const prefix = `${runtime.id}_`;
    const cited = new Set(question.sources.filter(source => source.sourceId !== null).map(source => source.sourceId));
    const messages = runtime.messages.filter(message => cited.has(message.sourceId) && (roles === 'all' || message.author.role === 'user'));
    const bySession = new Map();
    for (const message of messages) {
        const session = sessions.find(candidate => candidate.id === message.sourceId.slice(prefix.length, prefix.length + 4));
        assert(session, 'A cited message belongs to no session');
        if (!bySession.has(session)) bySession.set(session, []);
        bySession.get(session).push(turnText(message.author.role, message.author.role === 'user' ? stripMarker(message.content) : message.content));
    }
    const frame = roles === 'all' ? referenceFrames.citedAll : referenceFrames.citedUser;
    return { text: developerText(frame, [...bySession].map(([session, turns]) => sessionBlock(session, turns))),
        turns: { cited: cited.size, user: messages.filter(message => message.author.role === 'user').length,
            assistant: messages.filter(message => message.author.role === 'assistant').length } };
}

/** The prepared conversation, checked against its manifest, cohort and evaluation hashes. */
async function loadConversation(manifestFile, id) {
    const loaded = await loadSessions(manifestFile, id);
    const prepared = JSON.parse(await readFile(manifestFile));
    const [entry] = prepared.conversations.filter(item => item.id === id);
    assert.equal(entry.evaluation, `evaluation/${id}.json`, 'Unexpected prepared evaluation path');
    const base = path.dirname(manifestFile);
    const runtimeBytes = await readFile(path.join(base, entry.runtime));
    assert.equal(hash(runtimeBytes), loaded.runtimeSha256, 'Prepared runtime changed while loading');
    const runtime = JSON.parse(runtimeBytes);
    const evaluationBytes = await readFile(path.join(base, entry.evaluation));
    assert.equal(hash(evaluationBytes), entry.evaluationSha256, 'Prepared evaluation checksum changed');
    const evaluation = JSON.parse(evaluationBytes);
    assert(Array.isArray(evaluation) && evaluation.length === runtime.questions.length && evaluation.every((item, index) =>
        item.id === runtime.questions[index].id && item.question === runtime.questions[index].text && typeof item.category === 'string'
        && Array.isArray(item.rubric) && item.rubric.length > 0 && item.rubric.every(rubric => typeof rubric === 'string')),
    'Evaluation questions differ from the runtime questions');
    for (const session of loaded.sessions) assert(dateOf(session.timestamp), 'Every session needs a batch date for its record');
    return { ...loaded, prepared, runtime, evaluation, evaluationSha256: entry.evaluationSha256 };
}

/**
 * The questions to ask and their date. With a run: the questions the question stage would select
 * for that run (its sent turns decide `user_replayed`) on the date of its last completed session
 * when the run told sessions their date. Without one: every turn of the conversation counts as
 * sent, and the date is that of its last session.
 */
async function questionSet({ run, manifestFile, conversation, scope, limit }) {
    if (run === undefined) {
        const loaded = await loadConversation(manifestFile, conversation);
        const sent = new Set(loaded.sessions.flatMap(session => session.turns.map(turn => turn.turnId)));
        const classification = classifyQuestions(loaded.runtime.messages, loaded.evaluation, sent);
        return { loaded, run: null, classification, selected: selectQuestions(classification, scope, limit), date: dateOf(loaded.sessions.at(-1).timestamp) };
    }
    const directory = path.resolve(run);
    const manifestBytes = await readFile(path.join(directory, 'manifest.json'));
    const runManifest = JSON.parse(manifestBytes);
    assert(readableProtocols.includes(runManifest.protocol), `Use a BEAM session replay run of ${readableProtocols.join(', ')}`);
    const runSummary = await readJSON(path.join(directory, 'summary.json'));
    // Every replay rewrites its summary after each session and records how it ended only at the end.
    assert(runSummary.protocol === runManifest.protocol && runSummary.cleanup !== 'not_started', 'The replay run is unfinished');
    const loaded = await loadConversation(manifestFile, runManifest.source.conversationId);
    assert(loaded.manifestSha256 === runManifest.source.manifestSha256 && loaded.runtimeSha256 === runManifest.source.runtimeSha256,
        'Prepared data differs from the run');
    for (const planned of runManifest.plan)
        assert(loaded.sessions[planned.index]?.id === planned.id && loaded.sessions[planned.index].turns.length === planned.userTurns, 'Run plan differs from the conversation');
    const classification = classifyQuestions(loaded.runtime.messages, loaded.evaluation, sentTurnIds(loaded.sessions, runManifest.plan, runSummary.sessions));
    const completed = runManifest.plan.filter(planned => runSummary.sessions.find(session => session.id === planned.id)?.status === 'completed');
    const date = runManifest.context?.currentDate === 'session-date' ? completed.at(-1)?.date ?? null : null;
    return { loaded, classification, selected: selectQuestions(classification, scope, limit), date,
        run: { directory: path.relative(root, directory) || '.', manifestSha256: hash(manifestBytes), protocol: runManifest.protocol, model: runManifest.model,
            complete: runSummary.complete } };
}

/** The answer request has no tools: the transport gets the request without its empty tool list and tool-call setting. */
export const withoutTools = ask => (request, options) => {
    assert(Array.isArray(request.tools) && request.tools.length === 0, 'The reference answer request offers no tools');
    const rest = { ...request };
    delete rest.tools;
    delete rest.parallel_tool_calls;
    return ask(rest, options);
};

/** Whether one question's request fits the host budget, measured by `runSession` itself before it would send anything. */
async function fits(prompt, model, budget) {
    try {
        await runSession({ session: { index: 0, turns: [{ content: prompt.question }] }, turns: 1, call: undefined, model, instructions: prompt.instructions,
            definitions: [], budget, date: prompt.date, ask: async () => { throw new Error('size check only'); } });
    } catch (error) {
        return !(error instanceof ReplayFailure && error.code === 'CONTEXT_BUDGET_EXHAUSTED');
    }
    return true;
}

export function summarizeReference(manifest, results) {
    const amended = manifest.amendments.setting === 'on';
    const measured = manifest.transport === 'openai-responses' && manifest.judgeTransport === 'openai-chat-completions';
    return { protocol: referenceProtocol, variant: manifest.variant, ...(manifest.variant === 'cited' ? { citedRoles: manifest.citedRoles } : {}),
        transport: manifest.transport, judgeTransport: manifest.judgeTransport, measured, conversationId: manifest.source.conversationId,
        run: manifest.run?.directory ?? null, scope: manifest.scope, limit: manifest.limit, model: manifest.model, judgeModel: manifest.judgeModel,
        amendments: amended ? { setting: 'on', sha256: manifest.amendments.sha256, ...amendmentCounts(results, manifest.amendments.questions) } : manifest.amendments,
        questions: { ...classCounts(manifest.classification), selected: manifest.selected.length, asked: results.length, complete: results.length === manifest.selected.length },
        scores: scoreSummary(results),
        ...(amended ? { amendedScores: amendedScoreSummary(results) } : {}),
        tokens: { answer: { input: sum(results, result => result.metrics.inputTokens), cachedInput: sum(results, result => result.metrics.cachedInputTokens),
            output: sum(results, result => result.metrics.outputTokens), unknownUsageRequests: sum(results, result => result.metrics.unknownUsageRequests),
            retries: sum(results, result => result.metrics.modelRequestRetries) },
        judge: judgeTokens(results.flatMap(result => result.judge?.items ?? [])),
        ...(amended ? { amendedJudge: judgeTokens(results.flatMap(result => result.amendedJudge?.items ?? [])) } : {}) },
        timing: Object.fromEntries(['wallMs', 'modelRequestMs', 'judgeMs'].map(key => [key, sum(results, result => result.timing[key])])),
        questionResults: results.map(result => ({ id: result.id, category: result.category, class: result.class,
            ...(Object.hasOwn(result, 'excluded') ? { excluded: result.excluded } : {}), status: result.status,
            ...(result.error ? { error: result.error.code } : {}), score: result.score, judge: result.judge?.status ?? null,
            ...(Object.hasOwn(result, 'amendedScore') ? { amendedScore: result.amendedScore, amendedJudge: result.amendedJudge?.status ?? null } : {}),
            ...(result.record ? { record: result.record } : {}) })),
        limitations: ['A comparison point for the memory path, not an upper bound: the model still has to find what matters in what it is given, and single runs vary by a few points.',
            'Rubric judge only: one judgment per rubric item with upstream BEAM\'s unified judge prompt and one run; only a request that got no response was sent again (after HTTP 429 or 5xx or a failed connection, or once after HTTP 400). Not a reproduction of the BEAM paper\'s scores.',
            ...(amended ? [`amendedScores judge amended rubric items with their replacement text and leave out excluded questions (benchmark/beam/amendments/${manifest.source.split}.json); scores are the original dataset's.`] : []),
            ...(manifest.variant === 'cited' ? ['The cited variant shows the turns the annotation names as evidence; for some question types those IDs are incomplete, so a low score can mean missing evidence rather than a wrong answer.'] : []),
            'needs_assistant and not_replayed questions cite messages the memory path never received; scores are reported per class and must not be pooled across classes.',
            ...(measured ? [] : ['Injected test transports exercise the harness; they are not model or judge measurements.'])] };
}

/**
 * Ask the questions of a run directory (`run`) or of a whole conversation (`conversation`) with the
 * conversation in the developer message and no tools, then judge them as the question stage does.
 * Every question's request is checked against `contextTokens` before `output` exists.
 */
export async function runReference({ run, manifest: manifestFile, conversation, output, variant = 'user', citedRoles = 'user', scope = 'replayed', limit, model,
    judgeModel = defaultJudgeModel, judgeEffort, amendments = 'on', amendmentsDirectory: amendmentsFrom = amendmentsDirectory, contextTokens = limits.contextTokens,
    key, ask, judge, clock = () => performance.now() }) {
    assert(typeof manifestFile === 'string' && manifestFile && (run === undefined) !== (conversation === undefined),
        'Provide --manifest FILE and exactly one of --run RUN_DIR and --conversation ID');
    assert(typeof output === 'string' && output, 'Provide a new output directory');
    assert(referenceVariants.includes(variant), 'Use --variant user or cited');
    assert(citedRoleSettings.includes(citedRoles), 'Use --cited-roles user or all');
    assert(variant === 'cited' || citedRoles === 'user', '--cited-roles applies only to --variant cited');
    selectQuestions([], scope, limit);
    for (const value of [model, judgeModel]) assert(value === undefined || (typeof value === 'string' && value.length > 0 && value.length <= 100), 'Invalid model');
    assert(run !== undefined || model !== undefined, 'Provide --model when asking a conversation without a run');
    assert(validEffort(judgeEffort), 'Use --judge-effort low, medium or high');
    assert(amendmentSettings.includes(amendments), 'Use --amendments on or off');
    assert(Number.isSafeInteger(contextTokens) && contextTokens > limits.outputTokens, 'context-tokens must be an integer above the output budget');
    // Credentials first: nothing is read or written without them.
    const answerTransport = withoutTools(ask ?? openAI({ key })), judgeTransport = judge ?? openAI({ key, endpoint: 'chat/completions' });

    const set = await questionSet({ run, manifestFile, conversation, scope, limit });
    const { loaded } = set, id = loaded.id;
    model ??= set.run.model;
    const applied = await amendmentRecord(amendments, amendmentsFrom, loaded.prepared, id, loaded.evaluation);
    const texts = new Map(loaded.runtime.questions.map(question => [question.id, question.text]));
    const record = variant === 'user' ? userRecord(loaded.sessions) : null;
    const prompts = set.selected.map(question => {
        const cited = variant === 'cited' ? citedRecord(loaded.runtime, loaded.sessions, question, citedRoles) : null;
        return { question: texts.get(question.id), instructions: cited?.text ?? record, date: set.date, turns: cited?.turns ?? null };
    });
    const budget = { ...limits, contextTokens };
    for (const [index, prompt] of prompts.entries())
        assert(await fits(prompt, model, budget), `The request for ${set.selected[index].id} exceeds --context-tokens ${contextTokens} (cl100k_base estimate with the output budget); nothing was asked`);

    const manifest = { protocol: referenceProtocol, variant, ...(variant === 'cited' ? { citedRoles } : {}), transport: ask ? 'injected-test' : 'openai-responses',
        judgeTransport: judge ? 'injected-test' : 'openai-chat-completions', startedAt: new Date().toISOString(), node: process.version,
        package: (await readJSON(path.join(root, 'package.json'))).version,
        sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
        sources: { ...Object.fromEntries(await Promise.all(['replay.mjs', 'replay-reference.mjs', 'replay-questions.mjs', 'replay-amendments.mjs', 'replay-agent.mjs',
            'replay-sessions.mjs', 'original-config.json', 'original-judge-prompt.json']
            .map(async name => [`benchmark/beam/${name}`, hash(await readFile(path.join(root, 'benchmark/beam', name)))]))),
        'benchmark/openai.mjs': hash(await readFile(path.join(root, 'benchmark/openai.mjs'))), 'package-lock.json': hash(await readFile(path.join(root, 'package-lock.json'))) },
        run: set.run,
        source: { split: loaded.split, conversationId: id, manifestSha256: loaded.manifestSha256, runtimeSha256: loaded.runtimeSha256, evaluationSha256: loaded.evaluationSha256 },
        scope, limit: limit ?? null, model, judgeModel, limits: budget, currentDate: set.date,
        prompt: { frame: variant === 'user' ? referenceFrames.user : citedRoles === 'all' ? referenceFrames.citedAll : referenceFrames.citedUser, answerRules, answerRuleSources,
            ...(record === null ? {} : { recordSha256: hash(record) }) },
        request: { reasoning: { effort: 'low' }, store: false, include: ['reasoning.encrypted_content'], max_output_tokens: budget.outputTokens, tools: 'none' },
        retry: modelRetry, judgeRequest: { ...judgeSettings(judgeEffort), perRubricItem: true, retries: modelRetry.delaysMs.length },
        judgePrompt: judgePromptRecord, amendments: applied, classification: set.classification, selected: set.selected.map(question => question.id) };

    output = path.resolve(output);
    await mkdir(path.dirname(output), { recursive: true });
    await mkdir(output); // Existing results cannot be overwritten.
    await writeFile(path.join(output, 'manifest.json'), json(manifest), privateFile);
    if (record !== null) await writeFile(path.join(output, 'record.txt'), record, privateFile);
    const results = [];
    const writeSummary = () => writeFile(path.join(output, 'summary.json'), json(summarizeReference(manifest, results)), privateFile);
    await writeSummary();
    const rubrics = new Map(loaded.evaluation.map(item => [item.id, item.rubric]));
    for (const [ordinal, question] of set.selected.entries()) {
        const prompt = prompts[ordinal];
        const directory = path.join(output, `question-${String(ordinal + 1).padStart(3, '0')}-${question.id}`);
        await mkdir(directory);
        const append = file => value => appendFile(path.join(directory, file), JSON.stringify(value) + '\n', privateFile);
        if (record === null) await writeFile(path.join(directory, 'record.txt'), prompt.instructions, privateFile);
        // The transcript names the record by its hash; the record itself is in record.txt.
        const logItem = append('transcript.jsonl');
        const item = value => logItem(value.role === 'developer' && value.content === prompt.instructions ? { role: 'developer', recordSha256: hash(prompt.instructions) } : value);
        const state = { input: [], requests: [], events: [], userTurns: 0 };
        const change = applied.questions?.[question.id];
        const result = { id: question.id, category: question.category, class: question.class, ...(change?.excluded ? { excluded: change.excluded } : {}),
            ...(prompt.turns ? { record: prompt.turns } : {}), status: 'failed' };
        const started = clock();
        try {
            await runSession({ session: { index: ordinal, turns: [{ content: prompt.question }] }, turns: 1, call: undefined, ask: answerTransport, model,
                instructions: prompt.instructions, definitions: [], budget, signal: AbortSignal.timeout(budget.sessionSeconds * 1000), state, clock, date: prompt.date,
                hooks: { item, receipt: append('requests.jsonl') } });
            result.status = 'answered';
            result.answer = finalText(state.requests.at(-1).response);
        } catch (error) {
            result.error = { code: error instanceof ReplayFailure && failureCodes.includes(error.code) ? error.code : 'REPLAY_ERROR',
                message: 'Inspect the request receipts; only model requests that got no response were sent again (after HTTP 429 or 5xx or a failed connection, or once after HTTP 400). Not judged.' };
        }
        const answeredAt = clock();
        result.metrics = { ...answerMetrics(state),
            cachedInputTokens: sum(state.requests, request => Number.isSafeInteger(request.usage?.input_tokens_details?.cached_tokens) ? request.usage.input_tokens_details.cached_tokens : 0) };
        await judgeResult({ result, rubric: rubrics.get(question.id), change, judge: judgeTransport, model: judgeModel, effort: judgeEffort, clock, append });
        result.timing = { wallMs: clock() - started, modelRequestMs: sum(state.requests, receipt => receipt.elapsedMs ?? 0), toolMs: 0, judgeMs: clock() - answeredAt };
        await writeFile(path.join(directory, 'result.json'), json(result), privateFile);
        results.push(result);
        await writeSummary();
    }
    return { manifest, results, summary: summarizeReference(manifest, results) };
}
