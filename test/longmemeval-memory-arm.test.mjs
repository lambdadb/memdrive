import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemDrive, fileToolInstructions } from '@functional-systems/memdrive';
import { answerRules, referenceFrames } from '../benchmark/beam/replay-reference.mjs';
import { readToolNames } from '../benchmark/beam/replay-questions.mjs';
import { answerQuestion, buildStore, countingFetcher, databaseRetryDelaysMs, fullBothFrame, judgeAnswer, judgePrompt, judgeSource, judgeTemplateKey, journalWrites, normalizeQuestion,
    paragraphBlock, prepareRun, referenceRecord, runMemoryArm, runReferenceArm, storeLabels, stratifiedSample } from '../benchmark/longmemeval/memory-arm.mjs';
import { hash } from '../benchmark/longmemeval/protocol.mjs';
import { fileClient } from './helpers/file-client.mjs';

const exists = file => access(file).then(() => true, () => false);
const json = async file => JSON.parse(await readFile(file, 'utf8'));

// Three sessions listed out of date order; the 2023/05/20 sessions share a journal file.
function row(overrides = {}) {
    return {
        question_id: 'q1', question_type: 'knowledge-update', question: 'Where do I live now?', answer: 'Lisbon',
        question_date: '2023/05/30 (Tue) 23:40', answer_session_ids: ['answer_b'],
        haystack_dates: ['2023/05/21 (Sun) 09:00', '2023/05/20 (Sat) 08:00', '2023/05/20 (Sat) 10:30'],
        haystack_session_ids: ['answer_b', 'filler_a', 'filler_c'],
        haystack_sessions: [
            [{ role: 'user', content: 'I moved to Lisbon.', has_answer: true }, { role: 'assistant', content: 'ASSISTANT-B' }],
            [{ role: 'user', content: '\r\n  \nI live in Porto.  \r\n' }, { role: 'assistant', content: 'ASSISTANT-A' }, { role: 'user', content: '   ' },
                { role: 'user', content: 'Line one\n\nline two' }],
            [{ role: 'assistant', content: 'ASSISTANT-C only' }],
        ],
        ...overrides,
    };
}

test('the loader orders sessions by date, drops blank turns and keeps evaluation fields apart', () => {
    const question = normalizeQuestion(row());
    assert.deepEqual(question.sessions.map(session => [session.number, session.id, session.date, session.answer, session.turns.length]),
        [[1, 'filler_a', '2023-05-20', false, 3], [2, 'filler_c', '2023-05-20', false, 1], [3, 'answer_b', '2023-05-21', true, 2]]);
    assert.equal(question.sessions[0].timestamp, '2023-05-20T08:00:00.000Z');
    assert.equal(question.date, '2023-05-30');
    assert.equal(question.abstention, false);
    assert.equal(normalizeQuestion(row({ question_id: 'q1_abs' })).abstention, true);
    assert.equal(normalizeQuestion(row({ answer: 3 })).answer, '3');
    // Ties keep dataset order.
    const tied = normalizeQuestion(row({ haystack_dates: ['2023/05/20 (Sat) 08:00', '2023/05/20 (Sat) 08:00', '2023/05/20 (Sat) 08:00'] }));
    assert.deepEqual(tied.sessions.map(session => session.id), ['answer_b', 'filler_a', 'filler_c']);
    assert.throws(() => normalizeQuestion(row({ question_type: 'other' })), /Unknown question type/);
    assert.throws(() => normalizeQuestion(row({ answer_session_ids: ['missing'] })), /Answer sessions/);
    assert.throws(() => normalizeQuestion(row({ haystack_dates: ['2023/05/21 (Sun) 09:00'] })), /align/);
});

test('stratified samples are reproducible, per type and can add every abstention variant', () => {
    const rows = [];
    for (const type of ['single-session-user', 'multi-session']) for (let index = 0; index < 6; index++)
        rows.push(row({ question_id: `${type}-${index}${index === 5 ? '_abs' : ''}`, question_type: type }));
    const questions = rows.map(normalizeQuestion);
    const first = stratifiedSample(questions, { perType: 2, seed: 7 });
    assert.equal(first.length, 4);
    assert.deepEqual(stratifiedSample(questions, { perType: 2, seed: 7 }), first);
    assert.equal(first.filter(id => id.startsWith('multi-session')).length, 2);
    const withAbstention = stratifiedSample(questions, { perType: 2, seed: 7, abstention: 'all' });
    assert(withAbstention.includes('single-session-user-5_abs') && withAbstention.includes('multi-session-5_abs'));
});

test('the store builder writes each user turn as a journal entry of its session date with the session time', async () => {
    const question = normalizeQuestion(row());
    const writes = journalWrites(question);
    // One call per session with a user turn; the assistant-only session writes nothing.
    assert.deepEqual(writes.map(write => [write.session, write.entries, write.operations[0].path, write.time.toISOString()]),
        [[1, 2, '/journal/2023-05-20.md', '2023-05-20T08:00:00.000Z'], [3, 1, '/journal/2023-05-21.md', '2023-05-21T09:00:00.000Z']]);
    assert(writes.every(write => write.operations.length === 1 && write.operations[0].op === 'append' && !('join' in write.operations[0])));

    const fixture = fileClient();
    const { drive, metrics } = await buildStore({ client: fixture.client, name: 'lme-journal-test', labels: storeLabels('owner'), question });
    assert.deepEqual({ writeCalls: metrics.writeCalls, entries: metrics.entries, files: metrics.files }, { writeCalls: 2, entries: 3, files: 2 });
    const listed = (await drive.list({})).files;
    assert.deepEqual(listed.map(file => [file.path, file.modifiedAt]),
        [['/journal/2023-05-20.md', '2023-05-20T08:00:00.000Z'], ['/journal/2023-05-21.md', '2023-05-21T09:00:00.000Z']]);
    const day = (await drive.read({ path: '/journal/2023-05-20.md' })).content;
    assert.equal(day, 'I live in Porto.\n\nLine one\n\nline two\n');
    assert(!day.includes('ASSISTANT'));
    assert.equal(paragraphBlock('\n \t\nText \n\n'), 'Text');

    // The same file as appending each turn by itself, the way an agent records one entry per call.
    const separate = await MemDrive.create({ client: fileClient().client, name: 'lme-journal-separate' });
    for (const session of question.sessions) for (const turn of session.turns.filter(turn => turn.role === 'user'))
        await separate.write({ operations: [{ op: 'append', path: `/journal/${session.date}.md`, content: turn.content }] });
    for (const file of listed) assert.equal((await separate.read({ path: file.path })).content, (await drive.read({ path: file.path })).content);
});

test('reference records show the turns of their arm under dated sessions with the BEAM frame and rules', () => {
    const question = normalizeQuestion(row());
    const user = referenceRecord(question, 'full-user');
    assert(user.startsWith(`${referenceFrames.user} ${answerRules}\n\n<conversation_history>\n`));
    assert(user.includes('<session number="1">\nCurrent date: 2023-05-20\n\n<user>\n\r\n  \nI live in Porto.  \r\n\n</user>'));
    assert(user.includes('<session number="3">\nCurrent date: 2023-05-21'));
    assert(!user.includes('ASSISTANT') && !user.includes('<session number="2">'));

    const both = referenceRecord(question, 'full-both');
    assert(both.startsWith(`${fullBothFrame} ${answerRules}`));
    assert(both.includes('<assistant>\nASSISTANT-C only\n</assistant>') && both.includes('<session number="2">'));
    assert(both.indexOf('ASSISTANT-A') < both.indexOf('ASSISTANT-B'));

    const oracle = referenceRecord(question, 'oracle-user');
    assert(oracle.startsWith(`${referenceFrames.citedUser} ${answerRules}`));
    assert(oracle.includes('I moved to Lisbon.') && !oracle.includes('Porto') && !oracle.includes('ASSISTANT'));
    assert(!user.includes('Lisbon"') && !user.includes('has_answer'));
});

const message = (request, text) => ({ model: request.model, status: 'completed', usage: { input_tokens: 3, output_tokens: 2 },
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] });
const toolCall = (request, id, name, args) => ({ model: request.model, status: 'completed', usage: { input_tokens: 3, output_tokens: 2 },
    output: [{ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) }] });
const verdict = (request, content) => ({ model: request.model, usage: { prompt_tokens: 10, completion_tokens: 5 },
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }] });

test('the memory arm asks with the SDK instructions, the question date and the read-only tools; references ask without tools', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'lme-memory-arm-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const question = normalizeQuestion(row());
    const { drive } = await buildStore({ client: fileClient().client, name: 'lme-journal-answer', labels: storeLabels('owner'), question });
    const requests = [];
    const ask = async request => {
        requests.push(request);
        return requests.length === 1 ? toolCall(request, 'c1', 'search', { query: 'live' }) : message(request, 'You live in Lisbon.');
    };
    const memory = await answerQuestion({ arm: 'memory', question, model: 'model-x', ask, drive, output: path.join(root, 'memory') });
    assert.equal(memory.status, 'answered');
    assert.equal(memory.answer, 'You live in Lisbon.');
    assert.deepEqual(requests[0].input.slice(0, 3), [{ role: 'developer', content: fileToolInstructions }, { role: 'developer', content: 'Current date: 2023-05-30' },
        { role: 'user', content: question.question }]);
    assert.deepEqual(requests[0].tools.map(tool => tool.name), readToolNames);
    assert.deepEqual(requests[0].reasoning, { effort: 'low' });
    assert.equal(memory.attempts[0].metrics.toolCallsByName.search, 1);

    requests.length = 0;
    const reference = await answerQuestion({ arm: 'full-both', question, model: 'model-x', ask: async request => (requests.push(request), message(request, 'Lisbon.')),
        output: path.join(root, 'both') });
    assert.equal(reference.status, 'answered');
    assert(!('tools' in requests[0]) && !('parallel_tool_calls' in requests[0]));
    assert.equal(requests[0].input[0].content, referenceRecord(question, 'full-both'));
    const transcript = (await readFile(path.join(root, 'both', 'transcript.jsonl'), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.deepEqual(transcript[0], { role: 'developer', recordSha256: reference.recordSha256 });

    // A request without a response is retried once in a fresh conversation; budget failures are not.
    let calls = 0;
    const flaky = await answerQuestion({ arm: 'full-user', question, model: 'model-x', output: path.join(root, 'flaky'),
        ask: async request => { if (calls++ === 0) throw Object.assign(new Error('x'), { code: 'MODEL_HTTP_ERROR', status: 500 }); return message(request, 'ok'); } });
    assert.deepEqual(flaky.attempts.map(attempt => attempt.status), ['failed', 'answered']);
    assert(await exists(path.join(root, 'flaky', 'attempt-1', 'requests.jsonl')));
    const tooLarge = await answerQuestion({ arm: 'full-user', question, model: 'model-x', output: path.join(root, 'large'), ask: async () => assert.fail('not sent'),
        budget: { roundsPerTurn: 2, toolCallsPerTurn: 2, contextTokens: 8200, sessionTokens: 100000, outputTokens: 8192, resultBytes: 1000, requestSeconds: 10, sessionSeconds: 10 } });
    assert.deepEqual([tooLarge.status, tooLarge.error, tooLarge.attempts.length], ['failed', 'CONTEXT_BUDGET_EXHAUSTED', 1]);
});

test('judge prompts are upstream templates chosen by type and abstention, labelled by upstream\'s yes rule', async () => {
    const base = normalizeQuestion(row());
    const of = (type, id = 'q1') => normalizeQuestion(row({ question_type: type, question_id: id }));
    assert.equal(judgeTemplateKey(of('single-session-user')), 'default');
    assert.equal(judgeTemplateKey(of('single-session-assistant')), 'default');
    assert.equal(judgeTemplateKey(of('multi-session')), 'default');
    assert.equal(judgeTemplateKey(of('temporal-reasoning')), 'temporal-reasoning');
    assert.equal(judgeTemplateKey(of('knowledge-update')), 'knowledge-update');
    assert.equal(judgeTemplateKey(of('single-session-preference')), 'single-session-preference');
    assert.equal(judgeTemplateKey(of('temporal-reasoning', 'q1_abs')), 'abstention');
    const prompt = judgePrompt(base, 'It is $& {} Lisbon.');
    assert.equal(prompt, judgeSource.templates['knowledge-update'].replace('{}', base.question).replace('{}', base.answer).replace('{}', () => 'It is $& {} Lisbon.'));
    assert(prompt.includes('\n\nQuestion: Where do I live now?\n\nCorrect Answer: Lisbon\n\nModel Response: It is $& {} Lisbon.\n\nIs the model response correct? Answer yes or no only.'));

    const requests = [];
    const judged = await judgeAnswer({ judge: async request => (requests.push(request), verdict(request, ' Yes.')), model: 'judge-x', effort: 'high', question: base, answer: 'Lisbon' });
    assert.deepEqual([judged.status, judged.correct, judged.template], ['judged', true, 'knowledge-update']);
    assert.deepEqual(requests[0], { model: 'judge-x', reasoning_effort: 'high', messages: [{ role: 'user', content: judgePrompt(base, 'Lisbon') }] });
    assert.equal((await judgeAnswer({ judge: async request => verdict(request, 'no'), model: 'judge-x', effort: 'high', question: base, answer: 'Porto' })).correct, false);
    assert.equal((await judgeAnswer({ judge: async request => ({ ...verdict(request, 'yes'), model: 'other' }), model: 'judge-x', effort: 'high', question: base, answer: 'x' })).status, 'failed');
});

test('a run builds, answers, judges and deletes each question\'s store, and references answer without one', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'lme-memory-arm-run-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const bytes = JSON.stringify([row(), row({ question_id: 'q2_abs', question_type: 'multi-session' })]);
    await writeFile(path.join(root, 'dataset.json'), bytes);
    // The runner checks the dataset against a profile; this one describes the synthetic file.
    const profile = { bytes: Buffer.byteLength(bytes), sha256: hash(bytes), questions: 2 };
    await assert.rejects(prepareRun({ datasetRoot: root, output: path.join(root, 'pinned') }), /Dataset byte count differs/);
    const run = path.join(root, 'run');
    const manifest = await prepareRun({ datasetRoot: root, output: run, seed: 1, model: 'sol-x', subsetModel: 'luna-x', subsetPerType: 1, judgeModel: 'judge-x', profile });
    assert.deepEqual(manifest.jobs['sol-x'].ids, ['q1', 'q2_abs']);
    assert.equal(manifest.jobs['luna-x'].ids.length, 2);

    const fixture = fileClient(), endpoint = 'https://lambdadb.example', project = 'memory-arm-test';
    const connect = () => ({ client: fixture.client, endpoint, project });
    const ask = async request => message(request, `Answer from ${request.model}.`);
    const judge = async request => verdict(request, request.messages[0].content.includes('unanswerable') ? 'no' : 'yes');
    const summary = await runMemoryArm({ run, connect, ask, judge, keep: ['q2_abs'], profile });
    assert.deepEqual(summary, { selected: 2, errors: [] });
    const q1 = await json(path.join(run, 'questions', 'q1', 'memory.json'));
    assert.deepEqual(q1.jobs.map(job => [job.job, job.correct]), [['memory.sol-x.r1', true], ['memory.sol-x.r2', true], ['memory.luna-x.r1', true], ['memory.luna-x.r2', true]]);
    const ledger = await json(path.join(run, 'questions', 'q1', 'store-1.json'));
    assert.equal(ledger.status, 'cleaned');
    assert(!fixture.collections.has(ledger.name));
    // A kept store stays, and its ledger says ready.
    const kept = await json(path.join(run, 'questions', 'q2_abs', 'store-1.json'));
    assert.equal(kept.status, 'ready');
    assert(fixture.collections.has(kept.name));
    const abstained = await json(path.join(run, 'questions', 'q2_abs', 'memory.sol-x.r1', 'result.json'));
    assert.deepEqual([abstained.correct, abstained.judge.template], [false, 'abstention']);
    // A second invocation skips finished questions.
    assert.deepEqual(await runMemoryArm({ run, connect, ask: async () => assert.fail('asked again'), judge, profile }), { selected: 2, errors: [] });

    await runReferenceArm({ run, arm: 'oracle-user', model: 'sol-x', ask, judge, profile });
    const oracle = await json(path.join(run, 'questions', 'q1', 'oracle-user.sol-x.r1', 'result.json'));
    assert.deepEqual([oracle.status, oracle.correct, oracle.recordSha256.length], ['answered', true, 64]);
    await assert.rejects(runReferenceArm({ run, arm: 'full-both', model: 'luna-x', ask, judge, profile }), /does not plan full-both/);
    // A run of an earlier protocol, whose search description, guide editing topic and reference answer rules said to ask
    // which of two contradicting statements is correct whether or not the user said it changed (v17), whose guide editing
    // topic also asked not to record a question that only asks for what the
    // drive already holds (v16), whose search tool also took mode and embeddingQuery (v15), whose tree description also asked
    // for a call at the start of a conversation (v14), whose
    // search and findText tools also took rerank and declared-metadata filters (v13), whose
    // findText description also did not say to search for a file's path to find the files that refer to it (v12), whose transport also failed a request on a single HTTP 400 (v11), whose instructions asked to
    // read before every write (v10), whose read, list and findText
    // schemas also had a top-level oneOf (v9), whose findText cost and
    // search query descriptions also spoke of the originals scanned and of semantic search alone (v8), whose read description and instructions also asked only for /preferences.md at the start (v7),
    // whose read, list and findText schemas also repeated each property in their unions (v6), whose findText also read every original in scope (v5), whose instructions also did not say when to use the drive
    // (v4), whose keyword search also matched chunk text alone (v3), whose search tool also searched semantically by
    // default (v2) and returned every hit (v1), answers neither the memory arm nor, since their answer rules changed at
    // v18, the reference arms.
    const manifestFile = path.join(run, 'manifest.json'), current = await json(manifestFile);
    for (const [protocol, arm] of [['memdrive-longmemeval-memory-arm-v1', 'full-user'], ['memdrive-longmemeval-memory-arm-v2', 'full-both'],
        ['memdrive-longmemeval-memory-arm-v3', 'oracle-user'], ['memdrive-longmemeval-memory-arm-v4', 'full-user'],
        ['memdrive-longmemeval-memory-arm-v5', 'full-both'], ['memdrive-longmemeval-memory-arm-v6', 'oracle-user'],
        ['memdrive-longmemeval-memory-arm-v7', 'full-user'], ['memdrive-longmemeval-memory-arm-v8', 'full-both'],
        ['memdrive-longmemeval-memory-arm-v9', 'oracle-user'], ['memdrive-longmemeval-memory-arm-v10', 'full-user'],
        ['memdrive-longmemeval-memory-arm-v11', 'full-both'], ['memdrive-longmemeval-memory-arm-v12', 'oracle-user'],
        ['memdrive-longmemeval-memory-arm-v13', 'full-user'], ['memdrive-longmemeval-memory-arm-v14', 'full-both'],
        ['memdrive-longmemeval-memory-arm-v15', 'oracle-user'], ['memdrive-longmemeval-memory-arm-v16', 'full-user'],
        ['memdrive-longmemeval-memory-arm-v17', 'full-both']]) {
        await writeFile(manifestFile, JSON.stringify({ ...current, protocol }));
        const earlier = new RegExp(`made with ${protocol}, an earlier protocol .* prepare a new run directory`);
        await assert.rejects(runMemoryArm({ run, connect, ask, judge, profile, ids: ['q1'] }), earlier);
        await assert.rejects(runReferenceArm({ run, arm, model: 'sol-x', ask, judge, profile }), earlier);
    }
    // A v18 run, whose tool text named the files that searching before a write leaves out as "outside the journal", answers
    // no memory arm; its reference arms continue, since their answer rules are unchanged.
    await writeFile(manifestFile, JSON.stringify({ ...current, protocol: 'memdrive-longmemeval-memory-arm-v18' }));
    await assert.rejects(runMemoryArm({ run, connect, ask, judge, profile, ids: ['q1'] }),
        /made with memdrive-longmemeval-memory-arm-v18, an earlier protocol .* prepare a new run directory/);
    await runReferenceArm({ run, arm: 'oracle-user', model: 'sol-x', ask: async () => assert.fail('asked again'), judge, profile });
    // A v19 run, whose instructions and search description lacked the sentence on the model's own memory of the user, likewise.
    await writeFile(manifestFile, JSON.stringify({ ...current, protocol: 'memdrive-longmemeval-memory-arm-v19' }));
    await assert.rejects(runMemoryArm({ run, connect, ask, judge, profile, ids: ['q1'] }),
        /made with memdrive-longmemeval-memory-arm-v19, an earlier protocol .* prepare a new run directory/);
    await runReferenceArm({ run, arm: 'oracle-user', model: 'sol-x', ask: async () => assert.fail('asked again'), judge, profile });
    // A v20 run, whose instructions also carried the exceptions that the search description states, likewise.
    await writeFile(manifestFile, JSON.stringify({ ...current, protocol: 'memdrive-longmemeval-memory-arm-v20' }));
    await assert.rejects(runMemoryArm({ run, connect, ask, judge, profile, ids: ['q1'] }),
        /made with memdrive-longmemeval-memory-arm-v20, an earlier protocol .* prepare a new run directory/);
    await runReferenceArm({ run, arm: 'oracle-user', model: 'sol-x', ask: async () => assert.fail('asked again'), judge, profile });
    // A v21 run, whose tree, list, findText and read descriptions also restated what their schema fields say, likewise.
    await writeFile(manifestFile, JSON.stringify({ ...current, protocol: 'memdrive-longmemeval-memory-arm-v21' }));
    await assert.rejects(runMemoryArm({ run, connect, ask, judge, profile, ids: ['q1'] }),
        /made with memdrive-longmemeval-memory-arm-v21, an earlier protocol .* prepare a new run directory/);
    await runReferenceArm({ run, arm: 'oracle-user', model: 'sol-x', ask: async () => assert.fail('asked again'), judge, profile });
    // A v22 run, whose descriptions and editing topic did not mention skills, likewise.
    await writeFile(manifestFile, JSON.stringify({ ...current, protocol: 'memdrive-longmemeval-memory-arm-v22' }));
    await assert.rejects(runMemoryArm({ run, connect, ask, judge, profile, ids: ['q1'] }),
        /made with memdrive-longmemeval-memory-arm-v22, an earlier protocol .* prepare a new run directory/);
    await runReferenceArm({ run, arm: 'oracle-user', model: 'sol-x', ask: async () => assert.fail('asked again'), judge, profile });
});

test('database requests rejected with HTTP 429 are sent again with their body; other statuses pass through', async () => {
    const bodies = [], statuses = [429, 429, 200, 500], waits = [];
    const counts = { requests: 0, rateLimited: 0 };
    const fetcher = countingFetcher(counts, { delays: [1, 2], wait: async ms => { waits.push(ms); },
        fetcher: async request => { bodies.push(await request.text()); return new Response('{}', { status: statuses.shift() }); } });
    const request = () => new Request('https://lambdadb.example/projects/p/collections/c/query', { method: 'POST', body: '{"q":1}' });
    assert.equal((await fetcher(request())).status, 200);
    assert.deepEqual([bodies, waits, counts], [['{"q":1}', '{"q":1}', '{"q":1}'], [1, 2], { requests: 3, rateLimited: 2 }]);
    assert.equal((await fetcher(request())).status, 500);
    statuses.push(429, 429, 429);
    assert.equal((await fetcher(request())).status, 429);
    assert.equal(counts.rateLimited, 4);
    // The default waits fit in the connection's 30-second deadline, and a deadline that fires during a wait ends the request.
    assert(databaseRetryDelaysMs.reduce((total, ms) => total + ms, 0) < 20000);
    const deadline = new AbortController();
    const limited = countingFetcher({ requests: 0, rateLimited: 0 }, { fetcher: async () => { deadline.abort(new Error('deadline')); return new Response('{}', { status: 429 }); } });
    await assert.rejects(limited(request(), { signal: deadline.signal }), /deadline/);
});

test('a failed judge request keeps its own status and code and records the HTTP status apart', async () => {
    const question = normalizeQuestion(row());
    const failed = await judgeAnswer({ judge: async () => { throw Object.assign(new Error('x'), { code: 'MODEL_HTTP_ERROR', status: 500 }); },
        model: 'judge-x', effort: 'high', question, answer: 'Lisbon' });
    assert.deepEqual([failed.status, failed.code, failed.httpStatus], ['failed', 'JUDGE_REQUEST_FAILED', 500]);
    const unmetered = await judgeAnswer({ judge: async request => ({ ...verdict(request, 'yes'), usage: {} }), model: 'judge-x', effort: 'high', question, answer: 'x' });
    assert.deepEqual([unmetered.status, unmetered.code], ['failed', 'JUDGE_USAGE_INVALID']);
});

test('an answer that fails twice for want of a response is recorded as failed with both attempts', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'lme-memory-arm-fail-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const failed = await answerQuestion({ arm: 'full-user', question: normalizeQuestion(row()), model: 'model-x', output: root,
        ask: async () => { throw Object.assign(new Error('x'), { code: 'MODEL_HTTP_ERROR', status: 503 }); } });
    assert.deepEqual([failed.status, failed.error, failed.attempts.length], ['failed', 'MODEL_REQUEST_FAILED', 2]);
    assert(await exists(path.join(root, 'attempt-1', 'requests.jsonl')) && await exists(path.join(root, 'attempt-2', 'requests.jsonl')));
});

test('store ownership: leftovers are deleted on resume, a failed build is rebuilt, a foreign store and a held lease are refused', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'lme-memory-arm-own-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const bytes = JSON.stringify([row(), row({ question_id: 'q2' })]);
    await writeFile(path.join(root, 'dataset.json'), bytes);
    const profile = { bytes: Buffer.byteLength(bytes), sha256: hash(bytes), questions: 2 };
    const run = path.join(root, 'run');
    await prepareRun({ datasetRoot: root, output: run, rounds: 1, model: 'sol-x', judgeModel: 'judge-x', profile });
    const fixture = fileClient(), endpoint = 'https://lambdadb.example', project = 'memory-arm-test';
    const ask = async request => message(request, 'Lisbon.'), judge = async request => verdict(request, 'yes');
    // A store an interrupted invocation left ready, and the first create of q1's next build fails.
    const owner = '2b0a6a4e-8c38-4b8c-9d5e-3f6f0c2a1b7d', leftover = { protocol: 'memdrive-longmemeval-journal-store-v1', questionId: 'q1',
        name: 'lme-journal-0123456789abcdef0123456789abcdef', endpoint, project, labels: storeLabels(owner), status: 'ready' };
    await MemDrive.create({ client: fixture.client, name: leftover.name, labels: leftover.labels });
    await mkdir(path.join(run, 'questions', 'q1'), { recursive: true });
    await writeFile(path.join(run, 'questions', 'q1', 'store-1.json'), JSON.stringify(leftover));
    let creates = 0;
    const client = { ...fixture.client, createCollection: async request => {
        if (creates++ === 0) throw Object.assign(new Error('unavailable'), { statusCode: 503 });
        return fixture.client.createCollection(request);
    } };
    const connect = () => ({ client, endpoint, project });
    await mkdir(path.join(run, '.corpus-active'));
    await assert.rejects(runMemoryArm({ run, connect, ask, judge, profile, ids: ['q1'] }), /EEXIST/);
    await rm(path.join(run, '.corpus-active'), { recursive: true });
    assert.deepEqual(await runMemoryArm({ run, connect, ask, judge, profile, ids: ['q1'] }), { selected: 1, errors: [] });
    const ledgers = await Promise.all([1, 2, 3].map(n => json(path.join(run, 'questions', 'q1', `store-${n}.json`))));
    assert.deepEqual(ledgers.map(ledger => [ledger.status, ledger.existedAtCleanup]), [['cleaned', true], ['cleaned', false], ['cleaned', true]]);
    const ingest = await json(path.join(run, 'questions', 'q1', 'ingest.json'));
    assert.deepEqual(ingest.map(build => [build.attempt, build.status]), [[2, 'failed'], [3, 'ready']]);
    assert.equal(fixture.collections.size, 0);
    // A ledger whose owner differs from the store's labels is refused, and the store is left alone.
    const foreign = { ...leftover, questionId: 'q2', name: 'lme-journal-fedcba9876543210fedcba9876543210', labels: storeLabels(owner) };
    await MemDrive.create({ client: fixture.client, name: foreign.name, labels: storeLabels('7c9e6679-7425-40de-944b-e07fc1f90ae7') });
    await mkdir(path.join(run, 'questions', 'q2'), { recursive: true });
    await writeFile(path.join(run, 'questions', 'q2', 'store-1.json'), JSON.stringify(foreign));
    const refused = await runMemoryArm({ run, connect, ask, judge, profile, ids: ['q2'] });
    assert.equal(refused.errors.length, 1);
    assert(fixture.collections.has(foreign.name));
});
