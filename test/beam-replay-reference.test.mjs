import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getFileToolDefinitions } from '@functional-systems/memdrive';
import { answerRuleSources, answerRules, referenceFrames, referenceProtocol, runReference } from '../benchmark/beam/replay-reference.mjs';
import { runQuestions, runRejudge } from '../benchmark/beam/replay-questions.mjs';
import { runReplay } from '../benchmark/beam/replay.mjs';
import { hash } from '../benchmark/beam/replay-sessions.mjs';
import { fileClient } from './helpers/file-client.mjs';

const config = JSON.parse(await readFile(new URL('../benchmark/beam/original-config.json', import.meta.url)));
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const exists = file => access(file).then(() => true, () => false);

// Three sessions with 2, 1 and 2 user turns, each followed by a dataset reply. Turn IDs are
// the ordinals as strings; some user turns end with a generation marker.
const userTurns = [2, 1, 2];
function conversation() {
    const messages = [];
    for (const [session, count] of userTurns.entries()) for (let turn = 0; turn < count * 2; turn++) {
        const user = turn % 2 === 0, n = (turn - (user ? 0 : 1)) / 2;
        messages.push({ sourceId: `7_s${String(session).padStart(3, '0')}_t${String(turn).padStart(4, '0')}`, turnId: String(messages.length),
            ordinal: messages.length, content: user ? `User says ${session}.${n}${n === 0 ? ' ->-> 1,2' : ''}` : `DATASET-ASSISTANT ${session}.${n}`,
            author: user ? { role: 'user', name: 'Test User' } : { role: 'assistant', name: 'Assistant' },
            timestamp: turn === 0 ? `2024-03-0${session + 1}T12:00:00.000Z` : null });
    }
    return messages;
}
// Messages: 0 user 0.0, 1 reply, 2 user 0.1, 3 reply, 4 user 1.0, 5 reply, 6 user 2.0, 7 reply, 8 user 2.1, 9 reply.
const annotations = [
    ['information_extraction', 2, [4, 0]],
    ['summarization', 1, [0, 1]],
    ['abstention', 1, undefined],
    ['contradiction_resolution', 2, { first_statement: [2], second_statement: ['8'] }],
    ['multi_session_reasoning', 1, [0, 999]],
];
const ids = annotations.map(([category]) => `7_${category}_0`);

async function prepared(t, { split = '100k', amendments = {} } = {}) {
    const root = await mkdtemp(path.join(tmpdir(), 'beam-reference-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, 'conversations'));
    await mkdir(path.join(root, 'evaluation'));
    const questions = annotations.map(([category], index) => ({ id: ids[index], text: `Question ${index} about ${category}?` }));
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
    const amendmentsDirectory = path.join(root, 'amendments');
    await mkdir(amendmentsDirectory);
    await writeFile(path.join(amendmentsDirectory, `${split}.json`), JSON.stringify({ protocol: 'memdrive-beam-amendments-v1', split,
        datasetRevision: cohort.datasetRevision, rules: [], questions: {}, ...amendments }));
    return { root, manifest, questions, amendmentsDirectory };
}

const answer = (request, text = 'answer') => ({ model: request.model, status: 'completed', usage: { input_tokens: 3, output_tokens: 2, input_tokens_details: { cached_tokens: 1 } },
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] });
const scored = score => request => ({ model: request.model, usage: { prompt_tokens: 10, completion_tokens: 5 },
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ score, reason: `scored ${score}` }) } }] });

/** Runs the reference on the fixture and keeps every answer and judge request. */
function reference(files, options = {}) {
    const requests = { ask: [], judge: [] };
    const run = runReference({ manifest: files.manifest, conversation: '7', model: 'test-model', amendmentsDirectory: files.amendmentsDirectory,
        output: path.join(files.root, options.name ?? 'reference'),
        ask: async request => { requests.ask.push(request); return answer(request); },
        judge: async request => { requests.judge.push(request); return scored(1)(request); }, ...options });
    return { run, requests };
}

const session = (number, date, turns) => `<session number="${number}">\nCurrent date: ${date}\n\n${turns.map(([role, text]) => `<${role}>\n${text}\n</${role}>`).join('\n')}\n</session>`;
const developer = (frame, sessions) => `${frame} ${answerRules}\n\n<conversation_history>\n${sessions.map(block => `${block}\n`).join('\n')}</conversation_history>`;

test('the answer rules are the SDK search description\'s, reworded for a record', () => {
    const [search] = getFileToolDefinitions({ tools: ['search'] });
    // When this fails, the SDK changed how its answerer is told to treat missing and differing
    // entries: review answerRules in replay-reference.mjs and the protocol with it.
    for (const sentence of answerRuleSources) assert(search.description.includes(sentence), sentence);
    assert.equal(answerRules, 'If the record does not hold something, treat it as not recorded and say so instead of reconstructing or inferring it. '
        + 'When statements in the record differ about the same thing, the later one is current if the user said it changed or corrected it, such as a moved date, '
        + 'a new preference or "I misspoke"; otherwise tell the user both, with when each was said, and ask which is correct.');
});

test('the user variant shows every user turn in order under its session date, and no annotation reaches the answer', async t => {
    const files = await prepared(t);
    const { run, requests } = reference(files);
    const { manifest, results, summary } = await run;
    assert.equal(manifest.protocol, referenceProtocol);
    // The replayed scope of a whole conversation: every turn counts as sent.
    assert.deepEqual(manifest.selected, [ids[0], ids[2], ids[3]]);
    const expected = developer(referenceFrames.user, [session(1, '2024-03-01', [['user', 'User says 0.0'], ['user', 'User says 0.1']]),
        session(2, '2024-03-02', [['user', 'User says 1.0']]), session(3, '2024-03-03', [['user', 'User says 2.0'], ['user', 'User says 2.1']])]);
    assert.equal(requests.ask.length, 3);
    for (const [index, request] of requests.ask.entries()) {
        assert.deepEqual(request.input, [{ role: 'developer', content: expected }, { role: 'developer', content: 'Current date: 2024-03-03' },
            { role: 'user', content: files.questions[[0, 2, 3][index]].text }]);
        assert(!('tools' in request) && !('parallel_tool_calls' in request));
        assert.deepEqual([request.model, request.reasoning, request.store, request.max_output_tokens], ['test-model', { effort: 'low' }, false, 8192]);
        const text = JSON.stringify(request);
        for (const hidden of ['RUBRIC-MARKER', 'ANSWER-MARKER', 'DATASET-ASSISTANT', '7_s000', '->->', 'source_chat_ids']) assert(!text.includes(hidden), hidden);
    }
    // Only the judge sees the rubric.
    assert.equal(requests.judge.length, 2 + 1 + 2);
    assert(requests.judge.every(request => request.messages[0].content.includes('RUBRIC-MARKER')));
    assert.equal(await readFile(path.join(files.root, 'reference/record.txt'), 'utf8'), expected);
    assert.equal(manifest.prompt.recordSha256, hash(expected));
    const directory = path.join(files.root, 'reference/question-001-7_information_extraction_0');
    const transcript = (await readFile(path.join(directory, 'transcript.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(transcript[0], { role: 'developer', recordSha256: hash(expected) });
    assert.deepEqual(results.map(result => [result.status, result.score, result.answer, result.metrics.toolCalls, result.metrics.cachedInputTokens]),
        [['answered', 1, 'answer', 0, 1], ['answered', 1, 'answer', 0, 1], ['answered', 1, 'answer', 0, 1]]);
    assert.deepEqual([summary.questions.complete, summary.scores.overall.meanOverJudged, summary.tokens.answer.input, summary.measured], [true, 1, 9, false]);
});

test('the cited variant shows only the cited turns, user turns by default and either role on request', async t => {
    const files = await prepared(t);
    const user = reference(files, { variant: 'cited', scope: 'all', name: 'cited-user' });
    const { manifest, results } = await user.run;
    // `all` adds the question citing an assistant reply; the unresolved one is never asked.
    assert.deepEqual(manifest.selected, [ids[0], ids[1], ids[2], ids[3]]);
    const records = user.requests.ask.map(request => request.input[0].content);
    assert.deepEqual(records, [
        developer(referenceFrames.citedUser, [session(1, '2024-03-01', [['user', 'User says 0.0']]), session(2, '2024-03-02', [['user', 'User says 1.0']])]),
        developer(referenceFrames.citedUser, [session(1, '2024-03-01', [['user', 'User says 0.0']])]),
        `${referenceFrames.citedUser} ${answerRules}\n\n<conversation_history>\n</conversation_history>`,
        developer(referenceFrames.citedUser, [session(1, '2024-03-01', [['user', 'User says 0.1']]), session(3, '2024-03-03', [['user', 'User says 2.1']])]),
    ]);
    assert.deepEqual(results.map(result => result.record), [{ cited: 2, user: 2, assistant: 0 }, { cited: 2, user: 1, assistant: 0 },
        { cited: 0, user: 0, assistant: 0 }, { cited: 2, user: 2, assistant: 0 }]);
    assert.equal(await readFile(path.join(files.root, 'cited-user/question-002-7_summarization_0/record.txt'), 'utf8'), records[1]);

    const all = reference(files, { variant: 'cited', citedRoles: 'all', scope: 'all', name: 'cited-all' });
    await all.run;
    assert.equal(all.requests.ask[1].input[0].content, developer(referenceFrames.citedAll,
        [session(1, '2024-03-01', [['user', 'User says 0.0'], ['assistant', 'DATASET-ASSISTANT 0.0']])]));
    for (const request of [...user.requests.ask, ...all.requests.ask])
        for (const hidden of ['RUBRIC-MARKER', 'ANSWER-MARKER', '7_s0']) assert(!JSON.stringify(request).includes(hidden), hidden);
    await assert.rejects(reference(files, { citedRoles: 'all', name: 'bad' }).run, /--cited-roles applies only to --variant cited/);
});

test('amendments amend and exclude as in the question stage, and a split without a file needs them off', async t => {
    const files = await prepared(t, { amendments: {
        rules: [{ id: 'rule', category: 'contradiction_resolution', original: 'RUBRIC-MARKER 3.1', replacement: 'AMENDED-ITEM', reason: 'test' }],
        questions: { [ids[0]]: { exclude: 'test exclusion' } } } });
    const judged = [];
    const { results, summary } = await reference(files, { judge: async request => { judged.push(request.messages[0].content);
        return scored(request.messages[0].content.includes('RUBRIC-MARKER 3.1') ? 0 : 1)(request); } }).run;
    const byId = Object.fromEntries(results.map(result => [result.id, result]));
    assert.equal(byId[ids[0]].excluded, 'test exclusion');
    assert.deepEqual([byId[ids[3]].score, byId[ids[3]].amendedScore, byId[ids[3]].amendedJudge.items[0].rubricItem], [0.5, 1, 'AMENDED-ITEM']);
    assert(judged.some(text => text.includes('AMENDED-ITEM')));
    assert.deepEqual([summary.amendments.excludedQuestions, summary.amendments.amendedItems, summary.amendedScores.overall.asked, summary.amendedScores.overall.meanOverJudged],
        [1, 1, 2, 1]);
    assert.equal(await exists(path.join(files.root, 'reference/question-003-7_contradiction_resolution_0/amended-judge.jsonl')), true);

    const off = await reference(files, { amendments: 'off', name: 'off' }).run;
    assert.deepEqual(off.manifest.amendments, { setting: 'off', sha256: null });
    assert(off.results.every(result => !Object.hasOwn(result, 'amendedScore') && !Object.hasOwn(result, 'excluded')));
    const other = await prepared(t, { split: '500k' });
    await rm(path.join(other.amendmentsDirectory, '500k.json'));
    await assert.rejects(reference(other).run, /has no reviewed amendments/);
});

test('with a run, the question set and date are the question stage\'s, and rejudge reads the output', async t => {
    const files = await prepared(t);
    const fixture = fileClient(), endpoint = 'https://lambdadb.example', project = 'reference-test';
    const runDirectory = path.join(files.root, 'run');
    // Session 0 sends both its turns, session 1 fails: only messages 0 and 2 are sent.
    await runReplay({ manifest: files.manifest, conversation: '7', output: runDirectory, backend: 'lambdadb', mode: 'model', sessions: 2,
        connect: () => ({ client: fixture.client, endpoint, project }),
        askFactory: () => async (request, { session: index }) => { if (index === 1) throw new Error('offline'); return answer(request, 'ok'); } });
    const connect = () => ({ client: { ...fixture.client }, endpoint, project });
    for (const scope of ['replayed', 'all']) {
        const stage = await runQuestions({ run: runDirectory, manifest: files.manifest, output: path.join(files.root, `questions-${scope}`), scope, connect,
            amendmentsDirectory: files.amendmentsDirectory, ask: async request => answer(request), judge: async request => scored(1)(request) });
        const { manifest } = await reference(files, { run: runDirectory, conversation: undefined, model: undefined, scope, name: `reference-${scope}` }).run;
        assert.deepEqual([manifest.selected, manifest.classification, manifest.currentDate, manifest.model],
            [stage.manifest.selected, stage.manifest.classification, stage.manifest.currentDate, stage.manifest.model]);
        assert.equal(manifest.run.protocol, stage.manifest.run.protocol);
    }
    const { manifest } = await reference(files, { run: runDirectory, conversation: undefined, model: undefined, name: 'reference' }).run;
    // Messages 4 (session 1) and 8 (session 2) were not sent: only the question citing nothing is asked.
    assert.deepEqual(manifest.selected, [ids[2]]);
    assert.equal(manifest.currentDate, '2024-03-01');
    const rejudged = await runRejudge({ answers: path.join(files.root, 'reference'), manifest: files.manifest, output: path.join(files.root, 'rejudged'),
        amendmentsDirectory: files.amendmentsDirectory, judge: async request => scored(0.5)(request) });
    assert.deepEqual([rejudged.summary.questions, rejudged.manifest.answers.protocol, rejudged.summary.scores.repeats[0].mean],
        [{ stored: 1, judged: 1, complete: true }, referenceProtocol, 0.5]);
    await assert.rejects(reference(files, { run: runDirectory, name: 'both' }).run, /exactly one of --run RUN_DIR and --conversation ID/);
});

test('a request above the context budget is refused before anything is asked or written', async t => {
    const files = await prepared(t);
    const { run, requests } = reference(files, { contextTokens: 8300 });
    await assert.rejects(run, /exceeds --context-tokens 8300/);
    assert.deepEqual([requests.ask.length, requests.judge.length, await exists(path.join(files.root, 'reference'))], [0, 0, false]);
    await assert.rejects(reference(files, { contextTokens: 100 }).run, /above the output budget/);
    await assert.rejects(reference(files, { model: undefined }).run, /Provide --model/);
});
