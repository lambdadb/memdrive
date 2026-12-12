import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileToolInstructions, getFileToolDefinitions, MemDrive } from '@functional-systems/memdrive';
import { classCounts, defaultJudgeModel, flattenSourceIds, judgeAgreement, judgeItem, judgePrompt, judgePromptSha256, parseJudgeOutput, questionScore,
    questionsSucceeded, readToolNames, runQuestions, runRejudge, scoreSummary } from '../benchmark/beam/replay-questions.mjs';
import { openAI } from '../benchmark/beam/replay-agent.mjs';
import { runReplay } from '../benchmark/beam/replay.mjs';
import { hash } from '../benchmark/beam/replay-sessions.mjs';
import { fileClient } from './helpers/file-client.mjs';

const config = JSON.parse(await readFile(new URL('../benchmark/beam/original-config.json', import.meta.url)));
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const jsonl = async file => (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
const exists = file => access(file).then(() => true, () => false);

// Each session lists its user utterance count; every utterance is followed by a dataset
// reply. Turn IDs are the ordinals as strings, like BEAM's numeric message IDs.
function conversation(userTurns = [3, 1, 2, 2]) {
    const messages = [];
    for (const [session, count] of userTurns.entries()) for (let turn = 0; turn < count * 2; turn++) {
        const user = turn % 2 === 0;
        messages.push({ sourceId: `7_s${String(session).padStart(3, '0')}_t${String(turn).padStart(4, '0')}`, turnId: String(messages.length),
            ordinal: messages.length, content: user ? `User says ${session}.${turn / 2}` : `DATASET-ASSISTANT ${session}.${(turn - 1) / 2}`,
            author: user ? { role: 'user', name: 'Test User' } : { role: 'assistant', name: 'Assistant' },
            timestamp: turn === 0 ? `2024-03-0${session + 1}T12:00:00.000Z` : null });
    }
    return messages;
}

// With `--sessions 2 --turns 2` and a failing second session, the run sends only user
// messages 0 and 2: message 4 is beyond plannedTurns, 6 is in the failed session and 8
// in a session outside the plan. Odd messages are dataset assistant replies.
const annotations = [
    ['information_extraction', 3, [0]],
    ['contradiction_resolution', 2, { first_statement: [0], second_statement: ['2'] }],
    ['event_ordering', 1, [[0], [2, [4]]]],
    ['knowledge_update', 1, { original_info: [0], updated_info: [6] }],
    ['temporal_reasoning', 1, { first_event: [8], second_event: [] }],
    ['summarization', 1, [0, 1]],
    ['abstention', 1, undefined],
    ['preference_following', 1, []],
    ['multi_session_reasoning', 1, [0, 999]],
    ['instruction_following', 1, { a: [], b: { c: [] } }],
];
const expectedClasses = ['user_replayed', 'user_replayed', 'not_replayed', 'not_replayed', 'not_replayed', 'needs_assistant', 'no_sources',
    'no_sources', 'unresolved', 'no_sources'];
const ids = annotations.map(([category]) => `7_${category}_0`);

async function prepared(t, split = '100k') {
    const root = await mkdtemp(path.join(tmpdir(), 'beam-questions-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, 'conversations'));
    await mkdir(path.join(root, 'evaluation'));
    const questions = annotations.map(([category], index) => ({ id: ids[index], text: `Question ${index} about ${category.length} things?` }));
    const evaluation = annotations.map(([category, items, sources], index) => ({ id: ids[index], category, question: questions[index].text,
        rubric: Array.from({ length: items }, (_, item) => `RUBRIC-MARKER ${index}.${item}`),
        annotation: { question: questions[index].text, answer: 'ANSWER-MARKER', rubric: [], ...(sources === undefined ? {} : { source_chat_ids: sources }) } }));
    const runtime = JSON.stringify({ protocol: 'beam-original-v1', id: '7', userIdentity: 'user-7', userTraits: {}, messages: conversation(), questions });
    const evaluationBytes = JSON.stringify(evaluation);
    await writeFile(path.join(root, 'conversations/7.json'), runtime);
    await writeFile(path.join(root, 'evaluation/7.json'), evaluationBytes);
    const cohort = config.cohorts[split], manifest = path.join(root, 'manifest.json');
    await writeFile(manifest, JSON.stringify({ protocol: 'beam-original-v1', split, questionPosition: 'after_complete_conversation',
        datasetRevision: cohort.datasetRevision, sourceFiles: Object.fromEntries(cohort.files.map(file => [file.name, file.sha256])),
        conversations: [{ id: '7', runtime: 'conversations/7.json', runtimeSha256: hash(runtime), questions: questions.length,
            evaluation: 'evaluation/7.json', evaluationSha256: hash(evaluationBytes) }] }));
    // Synthetic amendments of the split, so that the committed files' entries never meet the fixture's question IDs.
    const amendments = path.join(root, 'amendments');
    await mkdir(amendments);
    await writeFile(path.join(amendments, `${split}.json`), JSON.stringify(amendmentData({ split })));
    return { root, manifest, questions, evaluation, amendments };
}

const amendmentData = ({ split = '100k', rules = [], questions = {} }) => ({ protocol: 'memdrive-beam-amendments-v1', split,
    datasetRevision: config.cohorts[split].datasetRevision, rules, questions });

const endpoint = 'https://lambdadb.example', project = 'replay-test';
const message = (request, text) => ({ model: request.model, status: 'completed', usage: { input_tokens: 3, output_tokens: 2 },
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] });
const toolCall = (request, id, name, args) => ({ model: request.model, status: 'completed', usage: { input_tokens: 3, output_tokens: 2 },
    output: [{ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) }] });
const verdict = (request, content, overrides = {}) => ({ model: request.model, usage: { prompt_tokens: 10, completion_tokens: 5 },
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }], ...overrides });
const scored = score => request => verdict(request, JSON.stringify({ score, reason: `scored ${score}` }));

/** A finished LambdaDB replay on the in-memory fixture: session 0 saves a note, session 1 fails. */
async function replayed(t, split) {
    const files = await prepared(t, split);
    const fixture = fileClient();
    const run = path.join(files.root, 'run');
    const script = [['search', { query: 'note' }], ['write', { op: 'create', path: '/notes.md', content: 'Synthetic note.\n' }]];
    const replay = await runReplay({ manifest: files.manifest, conversation: '7', output: run, backend: 'lambdadb', mode: 'model', instructions: 'sdk',
        sessions: 2, turns: 2, connect: () => ({ client: fixture.client, endpoint, project }),
        askFactory: () => async (request, { session, turn, round }) => {
            if (session === 1) throw new Error('offline');
            return turn === 0 && round < script.length ? toolCall(request, `call-${round}`, ...script[round]) : message(request, 'ok');
        } });
    assert.deepEqual(replay.summary.sessions.map(session => [session.id, session.status, session.metrics.userTurns]), [['s000', 'completed', 2], ['s001', 'failed', 1]]);
    // A new client object, as in a separate process: the stage opens the store cold.
    const connect = () => ({ client: { ...fixture.client }, endpoint, project });
    const counts = { ask: 0, judge: 0 };
    const stage = (name, options = {}) => runQuestions({ run, manifest: files.manifest, output: path.join(files.root, name), connect, amendmentsDirectory: files.amendments,
        ask: async request => { counts.ask++; return message(request, 'answer'); },
        judge: async request => { counts.judge++; return scored(1)(request); }, ...options });
    return { ...files, fixture, run, replay, connect, stage, counts };
}

test('source IDs flatten generically and every question is classified against what the run sent', async t => {
    assert.deepEqual(flattenSourceIds({ a: [1, [2, { b: '3' }]], c: [] }), ['1', '2', '3']);
    assert.deepEqual(flattenSourceIds(undefined), []);
    for (const invalid of [[null], [1.5], [''], [true]]) assert.throws(() => flattenSourceIds(invalid), /Unsupported source_chat_ids/);

    const { stage, counts } = await replayed(t);
    const { manifest, summary } = await stage('replayed');
    assert.deepEqual(manifest.classification.map(question => question.class), expectedClasses);
    assert.deepEqual(manifest.classification.map(question => question.id), ids);
    const sources = Object.fromEntries(manifest.classification.map(question => [question.id, question.sources]));
    assert.deepEqual(sources['7_event_ordering_0'], [{ turnId: '0', sourceId: '7_s000_t0000', role: 'user', sent: true },
        { turnId: '2', sourceId: '7_s000_t0002', role: 'user', sent: true }, { turnId: '4', sourceId: '7_s000_t0004', role: 'user', sent: false }]);
    assert.deepEqual(sources['7_knowledge_update_0'][1], { turnId: '6', sourceId: '7_s001_t0000', role: 'user', sent: false });
    assert.deepEqual(sources['7_multi_session_reasoning_0'][1], { turnId: '999', sourceId: null, role: null, sent: false });
    assert.deepEqual(sources['7_abstention_0'], []);
    assert.deepEqual(summary.questions.byClass, { needs_assistant: 1, no_sources: 3, not_replayed: 3, unresolved: 1, user_replayed: 2 });
    assert.deepEqual(summary.questions.byCategory.event_ordering, { not_replayed: 1 });
    assert.equal(summary.questions.total, 10);

    // replayed (default) asks user_replayed and no_sources; all adds the other answerable classes.
    const byIndex = indexes => indexes.map(index => ids[index]);
    assert.deepEqual(manifest.selected, byIndex([0, 1, 6, 7, 9]));
    assert.equal(counts.ask, 5);
    assert.deepEqual((await stage('all', { scope: 'all' })).manifest.selected, byIndex([0, 1, 2, 3, 4, 5, 6, 7, 9]));
    const limited = await stage('limited', { limit: 2 });
    assert.deepEqual([limited.manifest.selected, limited.manifest.limit, limited.results.length], [byIndex([0, 1]), 2, 2]);
    await assert.rejects(stage('scope', { scope: 'unresolved' }), /--scope replayed or all/);
    await assert.rejects(stage('limit', { limit: 0 }), /positive integer/);
});

test('each question is a fresh read-only conversation with the run instructions and the verbatim question only', async t => {
    const files = await replayed(t);
    const requests = [];
    const { manifest, results, summary } = await files.stage('requests', { ask: async (request, context) => {
        requests.push({ request: structuredClone(request), context });
        // The first question searches once before answering.
        return context.session === 0 && context.round === 0 ? toolCall(request, 'search-1', 'search', { query: 'note' }) : message(request, `Answer ${context.session}`);
    } });
    const definitions = getFileToolDefinitions({ tools: readToolNames });
    assert.deepEqual([[...readToolNames], manifest.protocol], [['guide', 'read', 'tree', 'list', 'search', 'findText'], 'memdrive-beam-replay-questions-v33']);
    assert.deepEqual([manifest.tools, manifest.toolDefinitions, manifest.model, manifest.judgeModel], [readToolNames, definitions, 'gpt-6.1-sol', defaultJudgeModel]);
    assert.deepEqual([manifest.guide, manifest.run.guide, summary.guide], ['on', 'on', 'on']);
    assert.equal(manifest.instructions.sha256, hash(fileToolInstructions));
    assert.equal(files.replay.manifest.instructions.text, fileToolInstructions);
    const texts = Object.fromEntries(files.questions.map(question => [question.id, question.text]));
    assert.deepEqual(requests.map(({ context }) => [context.session, context.turn, context.round]), [[0, 0, 0], [0, 0, 1], [1, 0, 0], [2, 0, 0], [3, 0, 0], [4, 0, 0]]);
    for (const { request, context } of requests) {
        assert.deepEqual(Object.keys(request), ['model', 'reasoning', 'store', 'include', 'parallel_tool_calls', 'max_output_tokens', 'tools', 'input']);
        assert.deepEqual(request.tools, definitions.map(tool => ({ type: 'function', name: tool.name, description: tool.description,
            parameters: tool.inputSchema, strict: false })));
        // The date of the run's last completed session follows the run's instructions.
        assert.deepEqual(request.input.slice(0, 3), [{ role: 'developer', content: fileToolInstructions }, { role: 'developer', content: 'Current date: 2024-03-01' },
            { role: 'user', content: texts[manifest.selected[context.session]] }]);
        const body = JSON.stringify(request);
        for (const hidden of ['RUBRIC-MARKER', 'ANSWER-MARKER', 'source_chat_ids', 'DATASET-ASSISTANT', 'User says']) assert(!body.includes(hidden), hidden);
    }
    assert.equal(requests[0].request.input.length, 3);
    assert.equal(manifest.currentDate, '2024-03-01');
    assert.equal(requests[1].request.input.at(-1).type, 'function_call_output');
    assert.deepEqual(results.map(result => result.answer), ['Answer 0', 'Answer 1', 'Answer 2', 'Answer 3', 'Answer 4']);
    assert.deepEqual([results[0].metrics.toolCallsByName, results[0].metrics.retrievalCall, results[1].metrics.retrievalCall], [{ search: 1 }, true, false]);
    assert.deepEqual([results[0].metrics.toolUse.firstTool, results[1].metrics.toolUse.firstTool], ['search', 'none']);
    // The same tool-use vocabulary as the replay, over one conversation per question.
    const { toolUse, ...retrieval } = summary.retrieval;
    assert.deepEqual([retrieval, summary.measured], [{ questionsWithRetrievalCall: 1, toolCallsByName: { search: 1 } }, false]);
    assert.deepEqual([toolUse.conversations, toolUse.firstTool, toolUse.firstNonGuideTool, toolUse.search, toolUse.withoutSearchOrFindText],
        [5, { none: 4, search: 1 }, { none: 4, search: 1 }, { calls: 1, mean: 0.2, max: 1 }, 4]);
    const directory = path.join(files.root, 'requests', `question-001-${ids[0]}`);
    assert.deepEqual((await jsonl(path.join(directory, 'events.jsonl'))).map(event => [event.name, event.ok, typeof event.elapsedMs]), [['search', true, 'number']]);
    assert.deepEqual(await jsonl(path.join(directory, 'transcript.jsonl')), requests[1].request.input.concat(message(requests[1].request, 'Answer 0').output));
    assert.equal((await jsonl(path.join(directory, 'requests.jsonl'))).length, 4);

    assert.deepEqual(manifest.instructions, { source: 'sdk', sha256: hash(fileToolInstructions), runSha256: hash(fileToolInstructions), sameAsRun: true });
    // An answer policy replaces the run's policy text after the SDK instructions, for the answers only.
    const policyFile = path.join(files.root, 'answer-policy.txt'), policy = 'Synthetic answering rule.\n', policed = [];
    await writeFile(policyFile, policy);
    const answered = await files.stage('policy', { limit: 1, answerPolicyFile: policyFile, ask: async request => { policed.push(request.input); return message(request, 'a'); } });
    const combined = fileToolInstructions + '\n\n' + policy;
    assert.deepEqual(policed[0][0], { role: 'developer', content: combined });
    assert.deepEqual(answered.manifest.instructions, { source: 'sdk', sha256: hash(combined), runSha256: hash(fileToolInstructions), sameAsRun: false,
        answerPolicySha256: hash(policy), text: combined });
    assert(answered.summary.limitations.some(text => text.includes('differs from the one the run saved with')));
    // Without the guide tool the catalog drops it; the SDK instruction text stays as the run had it.
    const unguidedRequests = [];
    const unguided = await files.stage('unguided', { limit: 1, guide: 'off', ask: async request => { unguidedRequests.push(request); return message(request, 'a'); } });
    assert.deepEqual([unguided.manifest.tools, unguided.manifest.toolDefinitions, unguided.manifest.guide],
        [['read', 'tree', 'list', 'search', 'findText'], getFileToolDefinitions({ tools: ['read', 'tree', 'list', 'search', 'findText'] }), 'off']);
    assert.deepEqual([unguidedRequests[0].tools.map(tool => tool.name), unguidedRequests[0].input[0]],
        [['read', 'tree', 'list', 'search', 'findText'], { role: 'developer', content: fileToolInstructions }]);
    assert(unguided.summary.limitations.some(text => text.includes('guide tool off while the run saved with it on')));
    await assert.rejects(files.stage('bad-guide', { guide: 'maybe' }), /--guide on or off/);
    assert.equal(await exists(path.join(files.root, 'bad-guide')), false);

    await writeFile(policyFile, ' \n');
    await assert.rejects(files.stage('empty-policy', { answerPolicyFile: policyFile }), /answer policy file is empty/);
    assert.equal(await exists(path.join(files.root, 'empty-policy')), false);

    // A run without instructions asks with the question alone.
    const none = { ...files.replay.manifest.instructions, source: 'none', text: null, sha256: null };
    const runManifest = await json(path.join(files.run, 'manifest.json'));
    await writeFile(path.join(files.run, 'manifest.json'), JSON.stringify({ ...runManifest, instructions: none }));
    const bare = [];
    await files.stage('bare', { limit: 1, ask: async request => { bare.push(request.input); return message(request, 'a'); } });
    assert.deepEqual(bare, [[{ role: 'developer', content: 'Current date: 2024-03-01' }, { role: 'user', content: files.questions[0].text }]]);
    // A run recorded before sessions were told their date asks without one.
    const { context, ...earlier } = runManifest;
    assert.deepEqual(context, { currentDate: 'session-date', trailingMarkers: 'stripped' });
    await writeFile(path.join(files.run, 'manifest.json'), JSON.stringify({ ...earlier, instructions: none }));
    const undated = [];
    await files.stage('undated', { limit: 1, ask: async request => { undated.push(request.input); return message(request, 'a'); } });
    assert.deepEqual(undated, [[{ role: 'user', content: files.questions[0].text }]]);
});

const filesAndCheckpoints = async drive => {
    const checkpoints = [];
    for (let page = await drive.listCheckpoints(); ; page = await drive.listCheckpoints(page.next)) {
        checkpoints.push(...page.checkpoints.map(entry => entry.at.name));
        if (!page.next) break;
    }
    return JSON.stringify({ latest: (await drive.describe()).latestCheckpoint, checkpoints, files: (await drive.list({})).files,
        note: await drive.read({ path: '/notes.md' }) });
};

test('the stage leaves the store byte-for-byte unchanged, also when the model calls a tool it was not offered', async t => {
    const files = await replayed(t);
    const drive = await MemDrive.open({ client: files.fixture.client, name: files.replay.manifest.store.name });
    const state = () => JSON.stringify([...files.fixture.collections], (key, value) => value instanceof Map ? [...value] : value);
    const before = { state: state(), sdk: await filesAndCheckpoints(drive), calls: files.fixture.calls.length };
    assert(JSON.parse(before.sdk).note.content.includes('Synthetic note.'));
    assert.equal(JSON.parse(before.sdk).checkpoints.length, 1, 'The run checkpointed its one write');
    const script = [['write', { op: 'create', path: '/x.md', content: 'x' }], ['merge', {}], ['fork', { name: 'other' }], ['checkpoint', { name: 'c' }],
        ['rollback', {}], ['tree', {}], ['list', {}], ['read', { path: '/notes.md' }], ['findText', { query: 'note' }], ['search', { query: 'note' }], ['guide', {}]];
    const outputs = [];
    const { results, summary } = await files.stage('unchanged', { limit: 1, ask: async (request, { round }) => {
        const last = request.input.at(-1);
        if (last.type === 'function_call_output') outputs.push(JSON.parse(last.output));
        return round < script.length ? toolCall(request, `call-${round}`, ...script[round]) : message(request, 'done');
    } });
    assert.deepEqual(outputs.slice(0, 5).map(output => output.error?.code), Array(5).fill('TOOL_NOT_ALLOWED'));
    assert.deepEqual(results[0].metrics.toolErrorsByCode, { TOOL_NOT_ALLOWED: 5 });
    assert.equal(results[0].metrics.retrievalCall, true);
    assert.equal(state(), before.state);
    assert.equal(await filesAndCheckpoints(drive), before.sdk);
    const writes = new Set(['collection-update', 'collection-delete', 'branch-create', 'branch-delete', 'branch-rollback', 'tag-create', 'tag-delete',
        'alias-create', 'alias-retarget', 'alias-delete', 'upsert', 'update', 'delete']);
    assert.deepEqual(files.fixture.calls.slice(before.calls).filter(call => writes.has(call.kind)), []);
    assert(files.fixture.calls.length > before.calls, 'The stage did read the store');
    assert.equal(summary.store.unchanged, true);
    assert.deepEqual([summary.store.before.files.map(file => [file.path, file.chars]), summary.store.before.latestCheckpoint, summary.store.before.tree,
        summary.store.before.errors], [[['/notes.md', 'Synthetic note.\n'.length]], JSON.parse(before.sdk).latest.at.name,
        { fileCount: 1, folders: [], truncated: false }, []]);
    // The inventory comparison includes files from every page of a large drive.
    files.fixture.seedFiles(files.replay.manifest.store.name, 'main', Array.from({ length: 1001 }, (_, index) => `/archive/${index}.md`));
    const crowded = await files.stage('crowded', { limit: 1 });
    assert.deepEqual([crowded.summary.store.unchanged, crowded.summary.store.before.files.length,
        crowded.summary.store.before.errors, crowded.summary.store.after.tree.fileCount], [true, 1002, [], 1002]);
});

test('judging follows the upstream per-rubric-item prompt and reports means with their counts', async t => {
    const files = await replayed(t);
    // Responses per dataset question index and rubric item. Question 7 fails before judging.
    const responses = { 0: [scored(1), scored(0.5), scored(0)],
        1: [scored(1), request => verdict(request, '{"score": 1, "reason": "trailing comma",}')],
        6: [request => ({ ...scored(1)(request), model: 'gpt-4.1-mini' })],
        9: [request => verdict(request, '```json\n{"score": 1.0, "reason": "fenced"}\n```')] };
    const seen = [];
    const { results, summary } = await files.stage('judged', {
        ask: async (request, { session, onRetry }) => {
            if (session === 3) throw new Error('offline');
            // The transport reports a rejected attempt it sent again.
            if (session === 0) onRetry(429);
            return message(request, `Answer ${session} $& <rubric_item>`);
        },
        judge: async (request, { onRetry }) => {
            const [, question, item] = /RUBRIC-MARKER (\d+)\.(\d+)/.exec(request.messages[0].content).map(Number);
            seen.push({ request, question, item });
            if (question === 0 && item === 0) { onRetry(503); onRetry(520); }
            return responses[question][item](request);
        } });
    assert.deepEqual(seen.map(({ question, item }) => [question, item]), [[0, 0], [0, 1], [0, 2], [1, 0], [1, 1], [6, 0], [9, 0]]);
    for (const { request, question, item } of seen) {
        const answer = `Answer ${[0, 1, 6, 7, 9].indexOf(question)} $& <rubric_item>`;
        // Python's chained str.replace: the rubric item first, then the response; QUESTION stays as written.
        const content = judgePrompt.split('<rubric_item>').join(`RUBRIC-MARKER ${question}.${item}`).split('<llm_response>').join(answer);
        assert.deepEqual(request, { model: defaultJudgeModel, temperature: 0, messages: [{ role: 'user', content }] });
        assert(content.includes('the QUESTION') && !content.includes(files.questions[question].text));
    }
    assert.deepEqual(results.map(result => [result.id, result.status, result.error?.code, result.judge?.status ?? null, result.score]), [
        [ids[0], 'answered', undefined, 'judged', 0.5],
        [ids[1], 'answered', undefined, 'failed', null],
        [ids[6], 'answered', undefined, 'failed', null],
        [ids[7], 'failed', 'MODEL_REQUEST_FAILED', null, null],
        [ids[9], 'answered', undefined, 'judged', 1]]);
    assert.deepEqual(results[1].judge.items.map(item => [item.status, item.score, item.code]), [['scored', 1, undefined], ['failed', undefined, 'JUDGE_OUTPUT_INVALID']]);
    assert.equal(results[2].judge.items[0].code, 'JUDGE_IDENTITY_MISMATCH');
    const log = await jsonl(path.join(files.root, 'judged', `question-001-${ids[0]}`, 'judge.jsonl'));
    assert.deepEqual(log.map(entry => [entry.index, entry.rubricItem, entry.status, entry.score, entry.reason, entry.usage.prompt_tokens, typeof entry.elapsedMs]),
        [[0, 'RUBRIC-MARKER 0.0', 'scored', 1, 'scored 1', 10, 'number'], [1, 'RUBRIC-MARKER 0.1', 'scored', 0.5, 'scored 0.5', 10, 'number'],
            [2, 'RUBRIC-MARKER 0.2', 'scored', 0, 'scored 0', 10, 'number']]);
    assert.equal(await exists(path.join(files.root, 'judged', `question-004-${ids[7]}`, 'judge.jsonl')), false, 'A failed question is not judged');

    const stats = (asked, failed, judged, meanOverJudged) => ({ asked, answered: asked - failed, failed, judged, unjudged: asked - judged, meanOverJudged });
    assert.deepEqual(summary.scores, { overall: stats(5, 1, 2, 0.75),
        byClass: { no_sources: stats(3, 1, 1, 1), user_replayed: stats(2, 0, 1, 0.5) },
        byCategory: { abstention: stats(1, 0, 0, null), contradiction_resolution: stats(1, 0, 0, null), information_extraction: stats(1, 0, 1, 0.5),
            instruction_following: stats(1, 0, 1, 1), preference_following: stats(1, 1, 0, null) } });
    assert.deepEqual(summary.tokens.judge, { requests: 7, failedRequests: 2, retries: 2, prompt: 70, completion: 35, unknownUsageRequests: 0 });
    // Retries are recorded per request and totaled; usage is counted once per request.
    assert.deepEqual([log[0].retries, log[1].retries, results[0].judge.items.map(item => item.retries)], [[503, 520], [], [[503, 520], [], []]]);
    assert.deepEqual([summary.tokens.answer, results[0].metrics.modelRequestRetries, results[1].metrics.modelRequestRetries],
        [{ input: 12, output: 8, unknownUsageRequests: 1, retries: 1 }, 1, 0]);
    const receipts = await jsonl(path.join(files.root, 'judged', `question-001-${ids[0]}`, 'requests.jsonl'));
    assert.deepEqual(receipts.map(receipt => [receipt.status, receipt.retries]), [['pending', undefined], ['completed', [429]]]);
    assert.deepEqual(files.replay.manifest.retry, (await json(path.join(files.root, 'judged', 'manifest.json'))).retry);
    assert.deepEqual([summary.questions.selected, summary.questions.asked, summary.questions.complete], [5, 5, true]);
    // Every question was attempted, but one was not answered and two were not judged: not a successful measurement.
    assert.deepEqual([summary.scores.overall.unjudged, questionsSucceeded(summary)], [3, false]);
    assert(summary.limitations.some(text => text.includes('event_ordering') && text.includes('Kendall')));
    assert.deepEqual(await json(path.join(files.root, 'judged', 'summary.json')), JSON.parse(JSON.stringify(summary)));
});

test('the judge parser follows upstream without repairing JSON, and scores need every rubric item', async () => {
    assert.deepEqual(parseJudgeOutput(' {"score": 0.5, "reason": "partly"} '), { score: 0.5, reason: 'partly' });
    assert.deepEqual(parseJudgeOutput('```\n{"score": 0.0}\n```'), { score: 0, reason: null });
    assert.deepEqual(parseJudgeOutput('Verdict: {"score": 1, "reason": "embedded"} done'), { score: 1, reason: 'embedded' });
    for (const invalid of ['{"score": 1,}', '{"score": "1.0"}', '{"score": 0.7}', '[{"score": 1}]', 'score: 1', '', '{"reason": "none"}'])
        assert.equal(parseJudgeOutput(invalid), null, invalid);
    assert.equal(questionScore([]), null);
    assert.equal(questionScore([{ status: 'scored', score: 1 }, { status: 'scored', score: 0 }]), 0.5);
    assert.equal(questionScore([{ status: 'scored', score: 1 }, { status: 'failed' }]), null);
    const records = [{ class: 'a', category: 'x', status: 'answered', score: 1 }, { class: 'a', category: 'y', status: 'answered', score: 0 },
        { class: 'b', category: 'x', status: 'answered', score: null }, { class: 'b', category: 'x', status: 'failed', score: null }];
    assert.deepEqual(scoreSummary(records), {
        overall: { asked: 4, answered: 3, failed: 1, judged: 2, unjudged: 2, meanOverJudged: 0.5 },
        byClass: { a: { asked: 2, answered: 2, failed: 0, judged: 2, unjudged: 0, meanOverJudged: 0.5 },
            b: { asked: 2, answered: 1, failed: 1, judged: 0, unjudged: 2, meanOverJudged: null } },
        byCategory: { x: { asked: 3, answered: 2, failed: 1, judged: 1, unjudged: 2, meanOverJudged: 1 },
            y: { asked: 1, answered: 1, failed: 0, judged: 1, unjudged: 0, meanOverJudged: 0 } } });
    assert.deepEqual(classCounts([{ class: 'a', category: 'x' }, { class: 'b', category: 'x' }, { class: 'a', category: 'y' }]),
        { total: 3, byClass: { a: 2, b: 1 }, byCategory: { x: { a: 1, b: 1 }, y: { a: 1 } } });

    // Transport and response failures are recorded per item without bodies; a response is never judged again.
    let calls = 0;
    const judge = respond => judgeItem({ judge: async request => { calls++; return respond(request); }, model: defaultJudgeModel, item: 'i', answer: 'a', clock: () => 0 });
    assert.deepEqual(await judge(() => { throw Object.assign(new Error('secret body'), { code: 'MODEL_HTTP_ERROR', status: 429 }); }),
        { status: 'failed', code: 'JUDGE_REQUEST_FAILED', elapsedMs: 0, retries: [], httpStatus: 429 });
    // The error's type and code go with the status, each only when the transport kept it.
    assert.deepEqual(await judge(() => { throw Object.assign(new Error('secret body'), { code: 'MODEL_HTTP_ERROR', status: 422, errorType: 'invalid_request_error',
        errorCode: 'secret Code' }); }), { status: 'failed', code: 'JUDGE_REQUEST_FAILED', elapsedMs: 0, retries: [], httpStatus: 422, errorType: 'invalid_request_error' });
    assert.equal((await judge(request => ({ ...scored(1)(request), usage: {} }))).code, 'JUDGE_USAGE_INVALID');
    assert.equal((await judge(request => verdict(request, '{"score": 1}', { choices: [{ finish_reason: 'length', message: { content: '{"score": 1}' } }] }))).code,
        'JUDGE_RESPONSE_INVALID');
    assert.deepEqual(await judge(scored(0.5)), { status: 'scored', score: 0.5, reason: 'scored 0.5', model: defaultJudgeModel,
        usage: { prompt_tokens: 10, completion_tokens: 5 }, content: '{"score":0.5,"reason":"scored 0.5"}', elapsedMs: 0, retries: [] });
    assert.equal(calls, 5);

    // Through the Chat Completions transport: a 429 is sent again, an unparsable 200 is not.
    const http = (statuses, content) => {
        const seen = [];
        const transport = openAI({ key: 'synthetic-key', endpoint: 'chat/completions', wait: async () => {}, fetcher: async (url, options) => {
            seen.push(url);
            const status = statuses[seen.length - 1];
            // A string is a failed connection with that code, as Node's fetch reports it.
            if (typeof status === 'string') throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: status }) });
            return status === 200 ? new Response(JSON.stringify(verdict(JSON.parse(options.body), content))) : new Response('detail', { status });
        } });
        return { seen, outcome: () => judgeItem({ judge: transport, model: defaultJudgeModel, item: 'i', answer: 'a', clock: () => 0 }) };
    };
    const limited = http([429, 200], '{"score": 1}');
    assert.deepEqual(await limited.outcome(), { status: 'scored', score: 1, reason: null, model: defaultJudgeModel,
        usage: { prompt_tokens: 10, completion_tokens: 5 }, content: '{"score": 1}', elapsedMs: 0, retries: [429] });
    assert.deepEqual(limited.seen, ['https://api.openai.com/v1/chat/completions', 'https://api.openai.com/v1/chat/completions']);
    const unparsable = http([200, 200], 'not json');
    assert.deepEqual([(await unparsable.outcome()).code, unparsable.seen.length], ['JUDGE_OUTPUT_INVALID', 1]);
    const exhausted = http([500, 500, 500, 500, 500, 200], '{"score": 1}');
    assert.deepEqual(await exhausted.outcome(), { status: 'failed', code: 'JUDGE_REQUEST_FAILED', elapsedMs: 0, retries: [500, 500, 500, 500], httpStatus: 500 });
    assert.equal(exhausted.seen.length, 5);
    // A failed connection is sent again; when the connection keeps failing, the item records the last code as its cause.
    assert.deepEqual((await http([503, 'ECONNRESET', 200], '{"score": 0}').outcome()).retries, [503, 'ECONNRESET']);
    assert.deepEqual(await http(Array(5).fill('ECONNRESET'), '').outcome(), { status: 'failed', code: 'JUDGE_REQUEST_FAILED', elapsedMs: 0,
        retries: Array(4).fill('ECONNRESET'), cause: 'ECONNRESET' });
});

test('stored answers are judged again without asking, and agreement is counted per rubric item', async t => {
    const files = await replayed(t);
    // The original stage: question 0 scores [1, 0.5, 0], every other item 1; question 7 is never answered.
    const original = { 0: [1, 0.5, 0] };
    const marker = request => /RUBRIC-MARKER (\d+)\.(\d+)/.exec(request.messages[0].content).slice(1).map(Number);
    const first = await files.stage('first', {
        ask: async (request, { session }) => { if (session === 3) throw new Error('offline'); return message(request, `Stored answer ${session}`); },
        judge: async request => { const [question, item] = marker(request); return scored(original[question]?.[item] ?? 1)(request); } });
    assert.deepEqual(first.results.map(result => result.status), ['answered', 'answered', 'answered', 'failed', 'answered']);
    assert.equal(questionsSucceeded(first.summary), false);
    assert.equal(questionsSucceeded((await files.stage('clean')).summary), true);
    const asked = files.counts.ask;

    // Repeat 0 agrees with the original; repeat 1 changes item 0.1 and fails on item 1.0.
    const calls = new Map(), requests = [];
    const again = await runRejudge({ answers: path.join(files.root, 'first'), manifest: files.manifest, output: path.join(files.root, 'again'),
        amendmentsDirectory: files.amendments, judgeModel: 'stronger-judge', repeats: 2, judge: async request => {
            requests.push(request);
            const [question, item] = marker(request), key = `${question}.${item}`, repeat = calls.get(key) ?? 0;
            calls.set(key, repeat + 1);
            if (repeat === 1 && key === '1.0') return verdict(request, 'not json');
            return scored(repeat === 1 && key === '0.1' ? 1 : original[question]?.[item] ?? 1)(request);
        } });
    assert.equal(files.counts.ask, asked, 'Rejudging asks nothing');
    assert(requests.every(request => request.model === 'stronger-judge' && request.temperature === 0 && !('reasoning_effort' in request)
        && /Stored answer \d/.test(request.messages[0].content)));
    assert.deepEqual(again.results.map(result => [result.id, result.originalScore, result.scores]), [
        [ids[0], 0.5, [0.5, 2 / 3]], [ids[1], 1, [1, null]], [ids[6], 1, [1, 1]], [ids[9], 1, [1, 1]]]);
    const summary = await json(path.join(files.root, 'again', 'summary.json'));
    assert.deepEqual(summary, JSON.parse(JSON.stringify(again.summary)));
    // The manifest names the protocol of the stage output it read.
    assert.deepEqual([again.manifest.answers.protocol, (await json(path.join(files.root, 'again', 'manifest.json'))).answers.protocol],
        ['memdrive-beam-replay-questions-v33', 'memdrive-beam-replay-questions-v33']);
    // Seven rubric items: one failed in a repeat, one changed between repeats, five stable and equal to the original.
    assert.deepEqual(summary.agreement, { items: 7, scored: 6, stable: 5, unstable: 1, comparable: 5, sameAsOriginal: 5 });
    assert.deepEqual([summary.measured, summary.originalJudgeModel, summary.judgeModel, summary.repeats, summary.questions],
        [false, defaultJudgeModel, 'stronger-judge', 2, { stored: 4, judged: 4, complete: true }]);
    assert.deepEqual(summary.scores, { original: { questions: 4, mean: 0.875 },
        repeats: [{ questions: 4, mean: 0.875 }, { questions: 3, mean: (2 / 3 + 2) / 3 }] });
    assert.deepEqual(summary.differing.map(item => [item.id, item.index, item.original, item.scores]), [[ids[0], 1, 0.5, [0.5, 1]], [ids[1], 0, 1, [1, null]]]);
    assert.deepEqual([summary.tokens.requests, summary.tokens.failedRequests], [14, 1]);
    assert.deepEqual((await jsonl(path.join(files.root, 'again', `question-001-${ids[0]}`, 'judge.jsonl'))).map(item => [item.repeat, item.index, item.score]),
        [[0, 0, 1], [0, 1, 0.5], [0, 2, 0], [1, 0, 1], [1, 1, 1], [1, 2, 0]]);

    assert.deepEqual(judgeAgreement([{ original: null, scores: [1, 1] }, { original: 0, scores: [1, 1] }, { original: 1, scores: [null] }]),
        { items: 3, scored: 2, stable: 2, unstable: 0, comparable: 1, sameAsOriginal: 0 });
    const reject = (options, message) => assert.rejects(runRejudge({ answers: path.join(files.root, 'first'), manifest: files.manifest,
        output: path.join(files.root, 'rejected'), judge: scored(1), amendmentsDirectory: files.amendments, ...options }), message);
    await reject({ answers: files.run }, /question-stage output/);
    await reject({ repeats: 0 }, /repeats/);
    await reject({ judgeEffort: 'extreme' }, /judge-effort/);
    // A reasoning judge rejects temperature 0: the effort replaces it and is recorded.
    const efforts = [];
    const reasoned = await runRejudge({ answers: path.join(files.root, 'first'), manifest: files.manifest, output: path.join(files.root, 'reasoned'),
        amendmentsDirectory: files.amendments, judgeModel: 'reasoning-judge', judgeEffort: 'high', judge: async request => { efforts.push(request); return scored(1)(request); } });
    assert(efforts.length === 7 && efforts.every(request => request.reasoning_effort === 'high' && !('temperature' in request)));
    assert.deepEqual([reasoned.manifest.judgeRequest, reasoned.summary.judgeRequest],
        [{ reasoning_effort: 'high', perRubricItem: true, retries: 4 }, { reasoning_effort: 'high', perRubricItem: true, retries: 4 }]);
    await reject({ output: path.join(files.root, 'again') }, { code: 'EEXIST' });
    // Stored answers of the earlier question protocols share this format and are judged the same way.
    const stage = await json(path.join(files.root, 'first', 'manifest.json'));
    assert.equal(stage.protocol, 'memdrive-beam-replay-questions-v33');
    for (const protocol of ['memdrive-beam-replay-questions-v1', 'memdrive-beam-replay-questions-v2', 'memdrive-beam-replay-questions-v3',
        'memdrive-beam-replay-questions-v4', 'memdrive-beam-replay-questions-v5', 'memdrive-beam-replay-questions-v6', 'memdrive-beam-replay-questions-v7',
        'memdrive-beam-replay-questions-v8', 'memdrive-beam-replay-questions-v9', 'memdrive-beam-replay-questions-v10',
        'memdrive-beam-replay-questions-v11', 'memdrive-beam-replay-questions-v12', 'memdrive-beam-replay-questions-v13',
        'memdrive-beam-replay-questions-v14', 'memdrive-beam-replay-questions-v15', 'memdrive-beam-replay-questions-v16',
        'memdrive-beam-replay-questions-v17', 'memdrive-beam-replay-questions-v18', 'memdrive-beam-replay-questions-v19',
        'memdrive-beam-replay-questions-v20', 'memdrive-beam-replay-questions-v21', 'memdrive-beam-replay-questions-v22',
        'memdrive-beam-replay-questions-v23', 'memdrive-beam-replay-questions-v24', 'memdrive-beam-replay-questions-v25', 'memdrive-beam-replay-questions-v26',
        'memdrive-beam-replay-questions-v27', 'memdrive-beam-replay-questions-v28', 'memdrive-beam-replay-questions-v29', 'memdrive-beam-replay-questions-v30', 'memdrive-beam-replay-questions-v31', 'memdrive-beam-replay-questions-v32', 'memdrive-beam-replay-reference-v1', 'memdrive-beam-replay-reference-v2']) {
        await writeFile(path.join(files.root, 'first', 'manifest.json'), JSON.stringify({ ...stage, protocol }));
        const earlier = await runRejudge({ answers: path.join(files.root, 'first'), manifest: files.manifest, output: path.join(files.root, protocol), judge: scored(1),
            amendmentsDirectory: files.amendments });
        assert.deepEqual([earlier.summary.questions, earlier.manifest.answers.protocol], [{ stored: 4, judged: 4, complete: true }, protocol]);
    }
    await writeFile(path.join(files.root, 'first', 'manifest.json'), JSON.stringify({ ...stage, protocol: 'memdrive-beam-replay-questions-v0' }));
    await reject({}, /question-stage output/);
    await writeFile(path.join(files.root, 'first', 'manifest.json'), JSON.stringify(stage));
    await writeFile(path.join(files.root, 'evaluation', '7.json'), '[]');
    await reject({}, /Prepared evaluation differs/);
    assert.equal(await exists(path.join(files.root, 'rejected')), false);
});

// A rule amends the contradiction question's item 1.1, a question entry item 0.2, question 9 is
// excluded, and an entry for another conversation does not apply.
async function amended(t) {
    const files = await replayed(t);
    const directory = path.join(files.root, 'amended'), file = path.join(directory, '100k.json');
    await mkdir(directory);
    await writeFile(file, JSON.stringify(amendmentData({
        rules: [{ id: 'r1', category: 'contradiction_resolution', original: 'RUBRIC-MARKER 1.1', replacement: 'AMENDED-RUBRIC 1.1', reason: 'Read both ways' }],
        questions: { [ids[0]]: { rubric: [{ index: 2, original: 'RUBRIC-MARKER 0.2', replacement: 'AMENDED-RUBRIC 0.2', reason: 'Contradicts the answer' }] },
            [ids[9]]: { exclude: 'The premise does not hold' }, '8_abstention_0': { exclude: 'Another conversation' } } })));
    // Original items score [1, 0.5, 0] for question 0, [1, 0] for question 1 and 1 elsewhere; amended items score 1 unless `amendedScore` gives another response.
    const original = { 0: [1, 0.5, 0], 1: [1, 0] };
    const item = request => /(RUBRIC-MARKER|AMENDED-RUBRIC) (\d+)\.(\d+)/.exec(request.messages[0].content);
    const judge = (seen, amendedScore = () => scored(1)) => async request => {
        const [marker, kind, question, index] = item(request);
        seen.push(marker);
        return kind === 'AMENDED-RUBRIC' ? amendedScore(marker)(request) : scored(original[question]?.[index] ?? 1)(request);
    };
    return { ...files, directory, file, sha256: hash(await readFile(file)), judge };
}

test('amended items are judged apart from the original rubric, which keeps its requests and scores', async t => {
    const files = await amended(t);
    const onRequests = [], offRequests = [];
    const on = await files.stage('on', { amendmentsDirectory: files.directory, judge: files.judge(onRequests) });
    const off = await files.stage('off', { amendmentsDirectory: files.directory, amendments: 'off', judge: files.judge(offRequests) });
    // One more request per amended item, after the question's original items; the original requests are unchanged.
    assert.deepEqual(onRequests, ['RUBRIC-MARKER 0.0', 'RUBRIC-MARKER 0.1', 'RUBRIC-MARKER 0.2', 'AMENDED-RUBRIC 0.2', 'RUBRIC-MARKER 1.0', 'RUBRIC-MARKER 1.1',
        'AMENDED-RUBRIC 1.1', 'RUBRIC-MARKER 6.0', 'RUBRIC-MARKER 7.0', 'RUBRIC-MARKER 9.0']);
    assert.deepEqual(offRequests, onRequests.filter(marker => marker.startsWith('RUBRIC-MARKER')));
    assert.deepEqual(on.results.map(result => result.judge), off.results.map(result => result.judge));

    // The amended score uses the amended judgment where an item is amended and the original elsewhere.
    assert.deepEqual(on.results.map(result => [result.id, result.excluded, result.score, result.amendedScore]), [[ids[0], undefined, 0.5, 2.5 / 3],
        [ids[1], undefined, 0.5, 1], [ids[6], undefined, 1, undefined], [ids[7], undefined, 1, undefined], [ids[9], 'The premise does not hold', 1, undefined]]);
    const usage = { prompt_tokens: 10, completion_tokens: 5 };
    assert.deepEqual([on.results[0].amendedJudge, on.results[1].amendedJudge], [
        { status: 'judged', items: [{ index: 2, rubricItem: 'AMENDED-RUBRIC 0.2', amendment: { reason: 'Contradicts the answer' }, status: 'scored', score: 1, usage, retries: [] }] },
        { status: 'judged', items: [{ index: 1, rubricItem: 'AMENDED-RUBRIC 1.1', amendment: { rule: 'r1' }, status: 'scored', score: 1, usage, retries: [] }] }]);
    const log = await jsonl(path.join(files.root, 'on', `question-001-${ids[0]}`, 'amended-judge.jsonl'));
    assert.deepEqual(log.map(entry => [entry.index, entry.rubricItem, entry.amendment, entry.score, entry.reason]),
        [[2, 'AMENDED-RUBRIC 0.2', { reason: 'Contradicts the answer' }, 1, 'scored 1']]);
    assert.equal(await exists(path.join(files.root, 'on', `question-003-${ids[6]}`, 'amended-judge.jsonl')), false);
    assert(off.results.every(result => !['excluded', 'amendedScore', 'amendedJudge'].some(key => key in result)));

    const stats = (asked, judged, meanOverJudged) => ({ asked, answered: asked, failed: 0, judged, unjudged: asked - judged, meanOverJudged });
    // Excluded questions stay in the original scores and leave the amended ones.
    assert.deepEqual(on.summary.scores.overall, stats(5, 5, (0.5 + 0.5 + 1 + 1 + 1) / 5));
    assert.deepEqual(on.summary.amendedScores.overall, stats(4, 4, (2.5 / 3 + 1 + 1 + 1) / 4));
    assert.deepEqual(Object.keys(on.summary.amendedScores.byCategory), ['abstention', 'contradiction_resolution', 'information_extraction', 'preference_following']);
    assert.deepEqual(on.summary.amendedScores.byCategory.contradiction_resolution, stats(1, 1, 1));
    assert.deepEqual(on.summary.amendments, { setting: 'on', sha256: files.sha256, amendedQuestions: 2, amendedItems: 2, excludedQuestions: 1 });
    assert.deepEqual(on.manifest.amendments, { setting: 'on', sha256: files.sha256, questions: {
        [ids[0]]: { items: [{ index: 2, replacement: 'AMENDED-RUBRIC 0.2', reason: 'Contradicts the answer' }] },
        [ids[1]]: { items: [{ index: 1, replacement: 'AMENDED-RUBRIC 1.1', rule: 'r1' }] }, [ids[9]]: { excluded: 'The premise does not hold' } } });
    assert.deepEqual(on.summary.tokens.amendedJudge, { requests: 2, failedRequests: 0, retries: 0, prompt: 20, completion: 10, unknownUsageRequests: 0 });
    assert.deepEqual([on.summary.questionResults[0].amendedScore, on.summary.questionResults[0].amendedJudge, on.summary.questionResults[4].excluded],
        [2.5 / 3, 'judged', 'The premise does not hold']);
    assert.deepEqual([questionsSucceeded(on.summary), questionsSucceeded(off.summary)], [true, true]);
    assert.deepEqual(await json(path.join(files.root, 'on', 'summary.json')), JSON.parse(JSON.stringify(on.summary)));

    // Off records only its setting and has the summary fields of the stage before amendments.
    assert.deepEqual([off.manifest.amendments, off.summary.amendments], [{ setting: 'off', sha256: null }, { setting: 'off', sha256: null }]);
    assert.deepEqual(Object.keys(off.summary), ['protocol', 'transport', 'judgeTransport', 'measured', 'conversationId', 'run', 'scope', 'limit', 'model', 'judgeModel',
        'guide', 'amendments', 'questions', 'scores', 'retrieval', 'tokens', 'timing', 'store', 'questionResults', 'limitations']);
    const unamended = ({ amendments, amendedScores, timing, tokens: { amendedJudge, ...tokens }, questionResults, limitations, ...rest }) => ({ ...rest, tokens,
        questionResults: questionResults.map(({ excluded, amendedScore, amendedJudge: status, ...result }) => result),
        limitations: limitations.filter(text => !text.startsWith('amendedScores')) });
    assert.deepEqual(unamended(on.summary), unamended(off.summary));
    assert.equal(off.summary.limitations.length, on.summary.limitations.length - 1);

    // Amended judgments must be complete for a successful stage; an unanswered question has no amended score.
    const failing = await files.stage('failing', { amendmentsDirectory: files.directory, limit: 2,
        ask: async (request, { session }) => { if (session === 0) throw new Error('offline'); return message(request, 'answer'); },
        judge: files.judge([], () => request => verdict(request, 'not json')) });
    assert.deepEqual(failing.results.map(result => [result.status, result.score, result.amendedScore, result.amendedJudge?.status ?? null]),
        [['failed', null, null, null], ['answered', 0.5, null, 'failed']]);
    assert.deepEqual(failing.results[1].amendedJudge.items.map(item => [item.status, item.code]), [['failed', 'JUDGE_OUTPUT_INVALID']]);
    assert.deepEqual([failing.summary.amendedScores.overall.unjudged, failing.summary.tokens.amendedJudge.failedRequests], [2, 1]);
    const answeredOnly = await files.stage('answered-only', { amendmentsDirectory: files.directory, limit: 2, judge: files.judge([], () => request => verdict(request, 'not json')) });
    assert.deepEqual([answeredOnly.summary.scores.overall.unjudged, answeredOnly.summary.amendedScores.overall.unjudged, questionsSucceeded(answeredOnly.summary)], [0, 2, false]);
});

test('amendments that do not fit the conversation are refused before any model request', async t => {
    const files = await amended(t);
    const rejected = async (name, data, pattern) => {
        await writeFile(files.file, JSON.stringify(amendmentData(data)));
        await assert.rejects(files.stage(name, { amendmentsDirectory: files.directory }), pattern);
        assert.equal(await exists(path.join(files.root, name)), false, name);
    };
    await rejected('missing-question', { questions: { '7_abstention_9': { exclude: 'x' } } }, /7_abstention_9: conversation 7 has no such question/);
    await rejected('changed-text', { questions: { [ids[0]]: { rubric: [{ index: 0, original: 'RUBRIC-MARKER 0.9', replacement: 'r', reason: 'r' }] } } },
        /rubric item 0 is not the quoted original text/);
    await rejected('out-of-range', { questions: { [ids[0]]: { rubric: [{ index: 3, original: 'RUBRIC-MARKER 0.2', replacement: 'r', reason: 'r' }] } } },
        /rubric item 3 does not exist/);
    await writeFile(files.file, JSON.stringify({ ...amendmentData({}), split: '1m' }));
    await assert.rejects(files.stage('other-split', { amendmentsDirectory: files.directory }), /for split 1m/);
    await assert.rejects(runRejudge({ answers: files.run, manifest: files.manifest, output: path.join(files.root, 'rejudge-split'), judge: scored(1),
        amendmentsDirectory: files.directory }), /question-stage output/);
    assert.deepEqual(files.counts, { ask: 0, judge: 0 });
    // With amendments off the file is not read.
    const off = await files.stage('off', { amendmentsDirectory: files.directory, amendments: 'off', limit: 1 });
    assert.equal(off.manifest.amendments.setting, 'off');
    await assert.rejects(files.stage('bad-setting', { amendments: 'maybe' }), /--amendments on or off/);
});

test('the stage and rejudge read the amendments of the run\'s split and refuse a split without them', async t => {
    const files = await replayed(t, '500k');
    // Each split's file excludes another question; only the 500k one applies to this 500k run.
    const own = amendmentData({ split: '500k', questions: { [ids[0]]: { exclude: 'Recorded for 500k' } } });
    await writeFile(path.join(files.amendments, '500k.json'), JSON.stringify(own));
    await writeFile(path.join(files.amendments, '100k.json'), JSON.stringify(amendmentData({ questions: { [ids[1]]: { exclude: 'Recorded for 100k' } } })));
    const on = await files.stage('on');
    assert.deepEqual([on.manifest.source.split, on.manifest.amendments],
        ['500k', { setting: 'on', sha256: hash(JSON.stringify(own)), questions: { [ids[0]]: { excluded: 'Recorded for 500k' } } }]);
    assert(on.summary.limitations.some(text => text.includes('(benchmark/beam/amendments/500k.json)')));
    const rejudge = name => runRejudge({ answers: path.join(files.root, 'on'), manifest: files.manifest, output: path.join(files.root, name),
        judge: scored(1), amendmentsDirectory: files.amendments });
    assert.deepEqual((await rejudge('rejudged')).manifest.amendments, on.manifest.amendments);

    // Without the split's file, amendments on is refused before any request or output, and off does not read it.
    await rm(path.join(files.amendments, '500k.json'));
    const asked = { ...files.counts }, missing = /Split 500k has no reviewed amendments \(.*500k\.json does not exist\); use --amendments off/;
    await assert.rejects(files.stage('missing'), missing);
    await assert.rejects(rejudge('missing-rejudge'), missing);
    assert.deepEqual(files.counts, asked);
    assert.deepEqual([await exists(path.join(files.root, 'missing')), await exists(path.join(files.root, 'missing-rejudge'))], [false, false]);
    assert.deepEqual((await files.stage('off', { amendments: 'off', limit: 1 })).manifest.amendments, { setting: 'off', sha256: null });
});

test('stored answers from before amendments are judged again under them, with agreement and means kept apart', async t => {
    const files = await amended(t);
    await files.stage('off', { amendmentsDirectory: files.directory, amendments: 'off', judge: files.judge([]) });
    await files.stage('on', { amendmentsDirectory: files.directory, judge: files.judge([]) });
    // A stage directory as the earlier protocol wrote it: no amendments in the manifest or the results.
    const stageFile = path.join(files.root, 'off', 'manifest.json');
    const { amendments, ...earlier } = await json(stageFile);
    assert.deepEqual(amendments, { setting: 'off', sha256: null });
    await writeFile(stageFile, JSON.stringify({ ...earlier, protocol: 'memdrive-beam-replay-questions-v3' }));
    const rejudge = (name, answers, options) => runRejudge({ answers: path.join(files.root, answers), manifest: files.manifest, output: path.join(files.root, name),
        amendmentsDirectory: files.directory, ...options });

    // Amended item 0.2 scores 1 and then 0.5; amended item 1.1 scores 1 twice.
    const calls = new Map(), seen = [];
    const again = await rejudge('again', 'off', { repeats: 2, judge: files.judge(seen, marker => {
        const repeat = calls.get(marker) ?? 0;
        calls.set(marker, repeat + 1);
        return scored(marker === 'AMENDED-RUBRIC 0.2' && repeat === 1 ? 0.5 : 1);
    }) });
    assert.equal(again.manifest.protocol, 'memdrive-beam-replay-rejudge-v6');
    assert.deepEqual(seen.filter(marker => marker.startsWith('AMENDED')), ['AMENDED-RUBRIC 0.2', 'AMENDED-RUBRIC 0.2', 'AMENDED-RUBRIC 1.1', 'AMENDED-RUBRIC 1.1']);
    assert.deepEqual(again.results.map(result => [result.id, result.excluded, result.scores, result.amendedScores]), [
        [ids[0], undefined, [0.5, 0.5], [2.5 / 3, 2 / 3]], [ids[1], undefined, [0.5, 0.5], [1, 1]], [ids[6], undefined, [1, 1], undefined],
        [ids[7], undefined, [1, 1], undefined], [ids[9], 'The premise does not hold', [1, 1], undefined]]);
    assert.deepEqual(again.results[0].amendedItems, [{ index: 2, rubricItem: 'AMENDED-RUBRIC 0.2', amendment: { reason: 'Contradicts the answer' }, original: null,
        scores: [1, 0.5] }]);
    assert.deepEqual((await jsonl(path.join(files.root, 'again', `question-001-${ids[0]}`, 'amended-judge.jsonl'))).map(entry => [entry.repeat, entry.index, entry.score]),
        [[0, 2, 1], [1, 2, 0.5]]);
    const { summary } = again;
    assert.deepEqual(summary, JSON.parse(JSON.stringify(await json(path.join(files.root, 'again', 'summary.json')))));
    assert.deepEqual(summary.agreement, { items: 8, scored: 8, stable: 8, unstable: 0, comparable: 8, sameAsOriginal: 8 });
    // The earlier stage made no amended judgments to compare with.
    assert.deepEqual(summary.amendedAgreement, { items: 2, scored: 2, stable: 1, unstable: 1, comparable: 0, sameAsOriginal: 0 });
    assert.deepEqual(summary.scores, { original: { questions: 5, mean: 0.8 }, repeats: [{ questions: 5, mean: 0.8 }, { questions: 5, mean: 0.8 }] });
    assert.deepEqual(summary.amendedScores, { repeats: [{ questions: 4, mean: (2.5 / 3 + 1 + 1 + 1) / 4 }, { questions: 4, mean: (2 / 3 + 1 + 1 + 1) / 4 }] });
    assert.deepEqual(summary.amendments, { setting: 'on', sha256: files.sha256, amendedQuestions: 2, amendedItems: 2, excludedQuestions: 1 });
    assert.deepEqual([summary.tokens, summary.amendedTokens], [{ requests: 16, failedRequests: 0, retries: 0, prompt: 160, completion: 80 },
        { requests: 4, failedRequests: 0, retries: 0, prompt: 40, completion: 20 }]);
    assert.deepEqual(summary.questionResults.map(result => [result.excluded, result.amendedScores]), [[undefined, [2.5 / 3, 2 / 3]], [undefined, [1, 1]],
        [undefined, undefined], [undefined, undefined], ['The premise does not hold', undefined]]);

    // A stage that judged with the same amendments is the original for the amended agreement.
    const later = await rejudge('later', 'on', { judge: files.judge([]) });
    assert.deepEqual(later.summary.amendedAgreement, { items: 2, scored: 2, stable: 2, unstable: 0, comparable: 2, sameAsOriginal: 2 });
    // Off judges the original rubric only.
    const plain = [];
    const unamended = await rejudge('plain', 'on', { amendments: 'off', judge: files.judge(plain) });
    assert.deepEqual([plain.length, unamended.summary.amendments, 'amendedScores' in unamended.summary, 'amendedAgreement' in unamended.summary,
        'amendedItems' in unamended.results[0]], [8, { setting: 'off', sha256: null }, false, false, false]);
});

test('the stored judge prompt is the pinned upstream text with two placeholders', async () => {
    const stored = JSON.parse(await readFile(new URL('../benchmark/beam/original-judge-prompt.json', import.meta.url), 'utf8'));
    assert.deepEqual(Object.keys(stored), ['upstreamRevision', 'upstreamFile', 'upstreamFileSha256', 'unified_llm_judge_base_prompt']);
    assert.deepEqual([stored.upstreamRevision, stored.upstreamFileSha256], [config.upstream.revision, config.upstream.files['src/prompts.py']]);
    // Pinned when the prompt was copied from upstream src/prompts.py at that revision.
    assert.equal(hash(stored.unified_llm_judge_base_prompt), '593373c642a288a7b590577d8a8fc92c3f9a2b70e2f64ad6e59a040a6c56b7f5');
    assert.equal(judgePromptSha256, '593373c642a288a7b590577d8a8fc92c3f9a2b70e2f64ad6e59a040a6c56b7f5');
    assert.equal(judgePrompt, stored.unified_llm_judge_base_prompt);
    assert.deepEqual(['<rubric_item>', '<llm_response>', '<question>'].map(marker => judgePrompt.split(marker).length - 1), [1, 1, 0]);
});

test('runs without a retained store, ledgers from elsewhere and existing outputs are rejected before any model request', async t => {
    const files = await replayed(t);
    const rejected = async (name, options, pattern) => {
        await assert.rejects(files.stage(name, options), pattern);
        assert.equal(await exists(path.join(files.root, name)), false, name);
    };
    const fixtureRun = path.join(files.root, 'fixture-run');
    await runReplay({ manifest: files.manifest, conversation: '7', output: fixtureRun, mode: 'scripted', instructions: 'none', sessions: 1 });
    await rejected('from-fixture', { run: fixtureRun }, /fixture run keeps no store/);
    await rejected('other-endpoint', { connect: () => ({ ...files.connect(), endpoint: 'https://other.example' }) }, /another endpoint\/project/);
    await rejected('other-project', { connect: () => ({ ...files.connect(), project: 'other' }) }, /another endpoint\/project/);
    await rejected('no-key', { ask: undefined }, /Missing LLM_API_KEY/);
    await rejected('no-judge-key', { judge: undefined }, /Missing LLM_API_KEY/);
    await rejected('no-lambdadb', { connect: undefined, env: {} }, /Missing LambdaDB configuration/);
    const existing = path.join(files.root, 'existing');
    await mkdir(existing);
    await assert.rejects(files.stage('existing'), { code: 'EEXIST' });

    // Prepared data must be the bytes the run recorded, and the store must still be owned.
    const manifest = await readFile(files.manifest, 'utf8');
    await writeFile(files.manifest, manifest + '\n');
    await rejected('changed-manifest', {}, /Prepared manifest differs from the run/);
    await writeFile(files.manifest, manifest);
    const ledger = await json(path.join(files.run, 'store.json'));
    files.fixture.collections.get(ledger.name).metadata.tags['beam.owner'] = '00000000-0000-4000-8000-000000000000';
    await rejected('other-owner', {}, /owner differs/);
    files.fixture.collections.get(ledger.name).metadata.tags['beam.owner'] = ledger.labels['beam.owner'];
    await writeFile(path.join(files.run, 'store.json'), JSON.stringify({ ...ledger, status: 'cleaned' }));
    await rejected('cleaned', {}, /not ready or was cleaned up/);
    // Runs of earlier protocols used another store layout or tool catalog: they are refused by name.
    const runManifest = await json(path.join(files.run, 'manifest.json'));
    for (const earlier of ['memdrive-beam-session-replay-v1', 'memdrive-beam-session-replay-v2']) {
        await writeFile(path.join(files.run, 'manifest.json'), JSON.stringify({ ...runManifest, protocol: earlier }));
        await rejected('old-run', {}, new RegExp(`used ${earlier}; the question stage reads only memdrive-beam-session-replay-v3, memdrive-beam-session-replay-v4, memdrive-beam-session-replay-v5, memdrive-beam-session-replay-v6, memdrive-beam-session-replay-v7, memdrive-beam-session-replay-v8, memdrive-beam-session-replay-v9, memdrive-beam-session-replay-v11, memdrive-beam-session-replay-v12, memdrive-beam-session-replay-v13, memdrive-beam-session-replay-v14, memdrive-beam-session-replay-v15, memdrive-beam-session-replay-v16, memdrive-beam-session-replay-v17, memdrive-beam-session-replay-v18, memdrive-beam-session-replay-v19, memdrive-beam-session-replay-v20, memdrive-beam-session-replay-v21, memdrive-beam-session-replay-v22, memdrive-beam-session-replay-v23, memdrive-beam-session-replay-v24, memdrive-beam-session-replay-v25, memdrive-beam-session-replay-v26, memdrive-beam-session-replay-v27, memdrive-beam-session-replay-v28, memdrive-beam-session-replay-v29, memdrive-beam-session-replay-v30, memdrive-beam-session-replay-v31, memdrive-beam-session-replay-v32, memdrive-beam-session-replay-v33, memdrive-beam-session-replay-v34, memdrive-beam-session-replay-v35, memdrive-beam-session-replay-v36, memdrive-beam-session-replay-v37, memdrive-beam-session-replay-v38, memdrive-beam-session-replay-v39, memdrive-beam-session-replay-v40 and memdrive-beam-session-replay-v41 runs`));
    }
    await writeFile(path.join(files.run, 'manifest.json'), JSON.stringify({ ...runManifest, protocol: 'memdrive-tool-use-v4' }));
    await rejected('other-run', {}, /Use a BEAM session replay run/);
    // The run's summary must carry the protocol of its manifest.
    const runSummary = await json(path.join(files.run, 'summary.json'));
    await writeFile(path.join(files.run, 'manifest.json'), JSON.stringify({ ...runManifest, protocol: 'memdrive-beam-session-replay-v3' }));
    await rejected('mixed-run', {}, /unfinished or did not retain its store/);
    assert.deepEqual(files.counts, { ask: 0, judge: 0 });
    // A v3 run, whose write tool had no append and returned content, has the same store layout and is still asked.
    await writeFile(path.join(files.run, 'store.json'), JSON.stringify(ledger));
    await writeFile(path.join(files.run, 'summary.json'), JSON.stringify({ ...runSummary, protocol: 'memdrive-beam-session-replay-v3' }));
    const earlier = await files.stage('v3-run');
    assert.deepEqual([runManifest.protocol, earlier.manifest.run.manifestSha256 === hash(JSON.stringify({ ...runManifest, protocol: 'memdrive-beam-session-replay-v3' })),
        earlier.manifest.run.protocol, earlier.summary.questions.complete, earlier.summary.store.unchanged],
    ['memdrive-beam-session-replay-v41', true, 'memdrive-beam-session-replay-v3', true, true]);
    // The stage manifest records the replay protocol of the run it read.
    await writeFile(path.join(files.run, 'manifest.json'), JSON.stringify(runManifest));
    await writeFile(path.join(files.run, 'summary.json'), JSON.stringify(runSummary));
    assert.equal((await files.stage('v41-run')).manifest.run.protocol, 'memdrive-beam-session-replay-v41');
});
