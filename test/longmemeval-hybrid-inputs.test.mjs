import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { annotatedTurns, bestOverQueries, evaluable, journalLayout, pairedBootstrap, readRecorded, runExperiment, scoreHits, selectQuestions, summarize,
    variantSearches, withoutStopWords } from '../benchmark/longmemeval/hybrid-inputs.mjs';
import { buildStore, normalizeQuestion, storeLabels } from '../benchmark/longmemeval/memory-arm.mjs';
import { hash } from '../benchmark/longmemeval/protocol.mjs';
import { fileClient } from './helpers/file-client.mjs';

const exists = file => access(file).then(() => true, () => false);
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const lines = async file => (await readFile(file, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));

// Two journal days: 2023-05-20 holds two unmarked turns of one session, 2023-05-21 the marked answer turn.
function row(overrides = {}) {
    return {
        question_id: 'q1', question_type: 'knowledge-update', question: 'Where do I live now?', answer: 'Lisbon',
        question_date: '2023/05/30 (Tue) 23:40', answer_session_ids: ['answer_b'],
        haystack_dates: ['2023/05/21 (Sun) 09:00', '2023/05/20 (Sat) 08:00'],
        haystack_session_ids: ['answer_b', 'filler_a'],
        haystack_sessions: [
            [{ role: 'user', content: 'I moved to Lisbon.', has_answer: true }, { role: 'assistant', content: 'Congratulations.', has_answer: true }],
            [{ role: 'user', content: '\r\n  \nI live in Porto.  \r\n' }, { role: 'assistant', content: 'Nice.' }, { role: 'user', content: '   ' },
                { role: 'user', content: 'Line one\n\nline two' }],
        ],
        ...overrides,
    };
}

test('stop-word removal keeps content words as written and leaves text of stop words alone unchanged', () => {
    assert.equal(withoutStopWords('How many days did I spend in Japan last year?'), 'days spend Japan last year?');
    assert.equal(withoutStopWords('What’s my sister\'s  name, and where does she live?'), 'sister\'s name, live?');
    assert.equal(withoutStopWords('I\'ve been to the 3 cafés — which?'), '3 cafés');
    assert.equal(withoutStopWords('What did I do?'), 'What did I do?');
});

test('each variant sends its exact search input, recorded variants once per recorded query of each model', () => {
    const question = normalizeQuestion(row({ question: 'Where do I live now?' }));
    assert.deepEqual(variantSearches(question, { 'sol-x': ['live city', 'moved'], 'luna-x': [] }, 5), [
        { variant: 'question-both', model: null, inputs: [{ query: 'Where do I live now?', mode: 'hybrid', limit: 5, rerank: false }] },
        { variant: 'question-stopwords-removed', model: null,
            inputs: [{ query: 'live', embeddingQuery: 'Where do I live now?', mode: 'hybrid', limit: 5, rerank: false }] },
        { variant: 'question-semantic-only', model: null, inputs: [{ query: 'Where do I live now?', mode: 'semantic', limit: 5, rerank: false }] },
        { variant: 'recorded-both', model: 'sol-x', inputs: [{ query: 'live city', mode: 'hybrid', limit: 5, rerank: false },
            { query: 'moved', mode: 'hybrid', limit: 5, rerank: false }] },
        { variant: 'recorded-keywords-question-embedding', model: 'sol-x', inputs: [
            { query: 'live city', embeddingQuery: 'Where do I live now?', mode: 'hybrid', limit: 5, rerank: false },
            { query: 'moved', embeddingQuery: 'Where do I live now?', mode: 'hybrid', limit: 5, rerank: false }] },
        { variant: 'question-keywords-recorded-embedding', model: 'sol-x', inputs: [
            { query: 'Where do I live now?', embeddingQuery: 'live city', mode: 'hybrid', limit: 5, rerank: false },
            { query: 'Where do I live now?', embeddingQuery: 'moved', mode: 'hybrid', limit: 5, rerank: false }] },
        { variant: 'recorded-keyword-only', model: 'sol-x', inputs: [{ query: 'live city', mode: 'keyword', limit: 5, rerank: false },
            { query: 'moved', mode: 'keyword', limit: 5, rerank: false }] },
    ]);
    // Without recorded queries, only the question variants.
    assert.deepEqual(variantSearches(question, {}, 5).map(search => search.variant), ['question-both', 'question-stopwords-removed', 'question-semantic-only']);
});

test('the journal layout reproduces the store\'s files and places each user turn; evidence is a hit overlapping a marked turn', async () => {
    const question = normalizeQuestion(row()), layout = journalLayout(question);
    assert.deepEqual([...layout].map(([file, { text, entries }]) => [file, text, entries]), [
        ['/journal/2023-05-20.md', 'I live in Porto.\n\nLine one\n\nline two\n',
            [{ key: '1.0', start: 0, end: 16, hasAnswer: false }, { key: '1.2', start: 18, end: 36, hasAnswer: false }]],
        ['/journal/2023-05-21.md', 'I moved to Lisbon.\n', [{ key: '2.0', start: 0, end: 18, hasAnswer: true }]],
    ]);
    // The marked assistant turn is not in the store and does not count.
    assert.deepEqual(annotatedTurns(layout), ['2.0']);
    const { drive } = await buildStore({ client: fileClient().client, name: 'lme-journal-layout', labels: storeLabels('owner'), question });
    for (const [file, { text }] of layout) assert.equal((await drive.read({ path: file })).content, text);

    const hits = (await drive.search({ query: 'Lisbon', mode: 'hybrid', limit: 10, rerank: false })).hits;
    assert.equal(hits.length, 2);
    const scored = scoreHits(hits, layout);
    const rank = hits.findIndex(hit => hit.path === '/journal/2023-05-21.md') + 1;
    assert.deepEqual([scored.evidenceHits, scored.firstEvidenceRank, scored.turnsFound, scored.unattributedHits], [1, rank, ['2.0'], 0]);

    // A hit without a range is placed where its text occurs once; text occurring twice stays unattributed.
    const day = '/journal/2023-05-20.md', answer = '/journal/2023-05-21.md';
    const placed = scoreHits([{ path: day, content: 'line two' }, { path: answer, content: 'Lisbon' }, { path: day, content: 'in' },
        { path: answer, content: '\n', range: { start: 18, end: 19 } }], layout);
    assert.deepEqual(placed.hits, [{ path: day, start: 28, end: 36, turns: [] }, { path: answer, start: 11, end: 17, turns: ['2.0'] },
        { path: day, attributed: false, turns: [] }, { path: answer, start: 18, end: 19, turns: [] }]);
    assert.deepEqual([placed.evidenceHits, placed.firstEvidenceRank, placed.unattributedHits], [1, 2, 1]);
    assert.throws(() => scoreHits([{ path: answer, content: 'other', range: { start: 0, end: 5 } }], layout), /reconstructed text/);
    assert.throws(() => scoreHits([{ path: '/notes.md', content: 'x' }], layout), /journal layout/);
});

test('a variant scores the best over its queries, and only answerable questions with a marked user turn are selected', () => {
    const search = (firstEvidenceRank, evidenceHits, turnsFound) => ({ firstEvidenceRank, evidenceHits, turnsFound });
    assert.deepEqual(bestOverQueries([search(null, 0, []), search(4, 1, ['1.0']), search(2, 1, ['1.0']), search(7, 3, ['1.0', '2.0'])]),
        { found: true, firstEvidenceRank: 2, evidenceHits: 3, turnsFound: 2 });
    assert.deepEqual(bestOverQueries([search(null, 0, [])]), { found: false, firstEvidenceRank: null, evidenceHits: 0, turnsFound: 0 });

    const assistantOnly = row({ question_id: 'q3', haystack_sessions: [[{ role: 'user', content: 'Hi.' }, { role: 'assistant', content: 'Lisbon.', has_answer: true }],
        [{ role: 'user', content: 'Porto.' }]] });
    const questions = [row(), row({ question_id: 'q1_abs' }), assistantOnly, row({ question_id: 'q4', question_type: 'multi-session' })].map(normalizeQuestion);
    assert.deepEqual(questions.map(evaluable), [true, false, false, true]);
    assert.deepEqual(selectQuestions(questions, {}), ['q1', 'q4']);
    assert.deepEqual(selectQuestions(questions, { types: ['multi-session'] }), ['q4']);
    assert.equal(selectQuestions(questions, { maxQuestions: 1, seed: 3 }).length, 1);
    assert.throws(() => selectQuestions(questions, { types: ['temporal-reasoning'] }), /Unknown or absent question type/);
});

/** A dataset of two answerable questions and a recorded run in which one model searched for q1 twice with one query. */
async function setup(root) {
    const bytes = JSON.stringify([row(), row({ question_id: 'q2', question_type: 'multi-session' })]);
    await writeFile(path.join(root, 'dataset.json'), bytes);
    const profile = { bytes: Buffer.byteLength(bytes), sha256: hash(bytes), questions: 2 };
    const recorded = path.join(root, 'recorded'), events = path.join(recorded, 'questions', 'q1', 'hybrid-default.sol-x.r1');
    await mkdir(events, { recursive: true });
    await mkdir(path.join(recorded, 'questions', 'q2', 'control.sol-x.r1'), { recursive: true });
    await writeFile(path.join(recorded, 'manifest.json'), JSON.stringify({ protocol: 'recorded-x', sourceCommit: 'abc', dataset: { sha256: profile.sha256 } }));
    const search = (query, ok = true) => JSON.stringify({ name: 'search', args: { query, mode: 'semantic', limit: 3 }, ok, elapsedMs: 100 });
    await writeFile(path.join(events, 'events.jsonl'), [JSON.stringify({ name: 'read', args: { path: '/preferences.md' }, ok: true }),
        search('moved Lisbon'), search('moved Lisbon'), search('refused', false)].join('\n') + '\n');
    // The control arm's queries are not replayed.
    await writeFile(path.join(recorded, 'questions', 'q2', 'control.sol-x.r1', 'events.jsonl'), search('not replayed') + '\n');
    await writeFile(path.join(recorded, 'questions', 'q1', 'ingest.json'), JSON.stringify({ databaseRequests: 30, elapsedMs: 2000 }));
    return { profile, recorded };
}

test('recorded queries come from the hybrid-default arm, once each, with the run\'s identity', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'lme-hybrid-recorded-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { recorded } = await setup(root);
    const read = await readRecorded(recorded);
    assert.deepEqual([...read.queries], [['q1', { 'sol-x': ['moved Lisbon'] }]]);
    assert.deepEqual(read.identity.models, { 'sol-x': { questions: 1, searches: 2, queries: 1 } });
    assert.deepEqual([read.identity.protocol, read.identity.sourceCommit, read.searchMs, read.builds.get('q1')], ['recorded-x', 'abc', 100, { databaseRequests: 30, elapsedMs: 2000 }]);
});

test('a dry run reads the dataset and recorded run and makes no client call; a missing dataset stops it', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'lme-hybrid-dry-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { profile, recorded } = await setup(root);
    const output = path.join(root, 'out');
    const connect = () => assert.fail('connected');
    const outline = await runExperiment({ datasetRoot: root, recordedRun: recorded, output, dryRun: true, limit: 4, concurrency: 2, connect, profile });
    assert.deepEqual([outline.questions, outline.uniqueSearches, outline.withRecordedQueries], [2, 3 * 2 + 4, { 'sol-x': 1 }]);
    assert.equal(outline.searchesPerVariant['recorded-keyword-only sol-x'], 1);
    // q1: its recorded build and 7 searches; q2: q1's build as the mean and 3 searches; 4 deletion requests each.
    assert.equal(outline.estimate.lambdadbRequests, 30 + 7 * 2 + 4 + 30 + 3 * 2 + 4);
    assert.deepEqual(outline.estimate.embeddedChars, { storeBuilds: 2 * ('I live in Porto.\n\nLine one\n\nline two\n'.length + 'I moved to Lisbon.\n'.length),
        // Semantic sides: q1's three question variants, recorded-both and both mixed variants; q2's three question variants.
        searchQueries: 7 * 'Where do I live now?'.length + 2 * 'moved Lisbon'.length });
    assert(!await exists(output));
    const missing = await runExperiment({ datasetRoot: path.join(root, 'nowhere'), recordedRun: recorded, dryRun: true, connect, profile });
    assert.equal(missing.dataset.present, false);
    assert.match(missing.message, /No dataset\.json/);
});

test('a run writes one line per question and variant, deletes each store and skips written questions; a failure deletes its store and runs again', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'lme-hybrid-run-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { profile, recorded } = await setup(root);
    const output = path.join(root, 'out'), fixture = fileClient(), endpoint = 'https://lambdadb.example', project = 'hybrid-test';
    // The first search of the first question fails; the other question succeeds.
    let failures = 1;
    fixture.beforeRead = request => {
        if (request.query?.bayesian && failures-- > 0) throw Object.assign(new Error('unavailable'), { statusCode: 503 });
    };
    const connect = () => ({ client: fixture.client, endpoint, project });
    const first = await runExperiment({ datasetRoot: root, recordedRun: recorded, output, limit: 4, concurrency: 1, connect, profile });
    const failed = first.errors.map(error => error.id);
    assert.equal(failed.length, 1);
    const manifest = await json(path.join(output, 'manifest.json'));
    assert.deepEqual([manifest.protocol, manifest.options, manifest.ids, manifest.recorded.models], ['memdrive-longmemeval-hybrid-inputs-v1',
        { types: null, maxQuestions: null, seed: 20261202, limit: 4 }, ['q1', 'q2'], { 'sol-x': { questions: 1, searches: 2, queries: 1 } }]);
    // The failed question left no results, and its store is deleted with a confirmed absence.
    assert(!await exists(path.join(output, 'questions', failed[0], 'results.jsonl')));
    assert.equal((await json(path.join(output, 'questions', failed[0], 'store-1.json'))).status, 'cleaned');
    assert.equal(fixture.collections.size, 0);

    const again = await runExperiment({ datasetRoot: root, recordedRun: recorded, output, limit: 4, concurrency: 1, connect, profile });
    assert.deepEqual(again, { selected: 2, errors: [] });
    assert.deepEqual(await readdir(path.join(output, 'questions', failed[0])), ['ingest.json', 'results.jsonl', 'store-1.json', 'store-2.json']);
    assert.equal((await json(path.join(output, 'questions', failed[0], 'store-2.json'))).status, 'cleaned');
    assert.equal(fixture.collections.size, 0);
    const q1 = await lines(path.join(output, 'questions', 'q1', 'results.jsonl'));
    assert.deepEqual(q1.map(line => [line.variant, line.model, line.searches.length]), [['question-both', null, 1], ['question-stopwords-removed', null, 1],
        ['question-semantic-only', null, 1], ['recorded-both', 'sol-x', 1], ['recorded-keywords-question-embedding', 'sol-x', 1],
        ['question-keywords-recorded-embedding', 'sol-x', 1], ['recorded-keyword-only', 'sol-x', 1]]);
    // The fixture returns every chunk of the two-file store, so each variant finds the answer file.
    assert(q1.every(line => line.annotatedTurns === 1 && line.limit === 4 && line.found && Number.isFinite(line.searchPhase.elapsedMs)));
    assert.deepEqual(q1[0].searches[0].input, { query: 'Where do I live now?', mode: 'hybrid', limit: 4, rerank: false });
    assert.equal((await lines(path.join(output, 'questions', 'q2', 'results.jsonl'))).length, 3);

    // A third run skips both questions; a changed option is refused.
    assert.deepEqual(await runExperiment({ datasetRoot: root, recordedRun: recorded, output, limit: 4, connect: () => assert.fail('connected'), profile }), { selected: 2, errors: [] });
    await assert.rejects(runExperiment({ datasetRoot: root, recordedRun: recorded, output, limit: 5, connect, profile }), /other options/);
});

test('the summary compares each variant with question-both, and recorded variants with recorded-both, with a seeded paired bootstrap', async t => {
    const output = await mkdtemp(path.join(tmpdir(), 'lme-hybrid-summary-'));
    t.after(() => rm(output, { recursive: true, force: true }));
    // Each variant's first evidence rank per search; null when its hits hold no evidence.
    const ranks = { q1: { 'question-both': [1], 'question-semantic-only': [null], 'recorded-both': [3, 1], 'recorded-keyword-only': [null, 1] },
        q2: { 'question-both': [null], 'question-semantic-only': [null] }, q3: { 'question-both': [2], 'question-semantic-only': [1] } };
    for (const [id, variants] of Object.entries(ranks)) {
        await mkdir(path.join(output, 'questions', id), { recursive: true });
        await writeFile(path.join(output, 'questions', id, 'results.jsonl'), Object.entries(variants).map(([variant, list]) =>
            JSON.stringify({ id, type: id === 'q3' ? 'multi-session' : 'knowledge-update', variant, model: variant.startsWith('recorded') ? 'sol-x' : null,
                ...bestOverQueries(list.map(firstEvidenceRank => ({ firstEvidenceRank, evidenceHits: firstEvidenceRank ? 1 : 0, turnsFound: [] }))),
                searches: list.map(firstEvidenceRank => ({ firstEvidenceRank })) })).join('\n') + '\n');
    }
    const row = ({ variant, model, baseline, questions, count, total, baselineCount, baselineTotal }) => [variant, model, baseline, questions, count, total, baselineCount, baselineTotal];
    const rows = await summarize({ output, seed: 5, resamples: 200 });
    assert.deepEqual(rows.map(row), [
        ['question-both', null, null, 3, 2, 3, 2, 3],
        ['question-semantic-only', null, 'question-both', 3, 1, 3, 2, 3],
        ['recorded-both', 'sol-x', 'question-both', 1, 1, 1, 1, 1],
        ['recorded-keyword-only', 'sol-x', 'question-both', 1, 1, 1, 1, 1],
        ['recorded-keyword-only', 'sol-x', 'recorded-both', 1, 1, 1, 1, 1],
    ]);
    assert.deepEqual(rows.map(row => [row.rate, row.difference]), [[2 / 3, null], [1 / 3, -1 / 3], [1, 0], [1, 0], [1, 0]]);
    assert.deepEqual(rows.map(row => row.interval), [null, pairedBootstrap([0, 0, 1], [1, 0, 1], { seed: 5, resamples: 200 }), [0, 0], [0, 0], [0, 0]]);
    assert.deepEqual(await summarize({ output, seed: 5, resamples: 200 }), rows);
    const [low, high] = pairedBootstrap([0, 0, 1], [1, 0, 1], { seed: 5, resamples: 200 });
    assert(low >= -1 && low <= -1 / 3 && high <= 0 && high >= -1 / 3);

    // Per search, a variant's searches count apart: rates are counts over searches, resampled by question.
    const first = await summarize({ output, metric: 'search-rank1', types: ['knowledge-update'], seed: 5, resamples: 200 });
    assert.deepEqual(first.map(row), [
        ['question-both', null, null, 2, 1, 2, 1, 2],
        ['question-semantic-only', null, 'question-both', 2, 0, 2, 1, 2],
        ['recorded-both', 'sol-x', 'question-both', 1, 1, 2, 1, 1],
        ['recorded-keyword-only', 'sol-x', 'question-both', 1, 1, 2, 1, 1],
        ['recorded-keyword-only', 'sol-x', 'recorded-both', 1, 1, 2, 1, 2],
    ]);
    assert.deepEqual(first.map(row => row.interval), [null, pairedBootstrap([0, 0], [1, 0], { seed: 5, resamples: 200 }), [-0.5, -0.5], [-0.5, -0.5], [0, 0]]);
    assert.deepEqual((await summarize({ output, metric: 'search-found', seed: 5, resamples: 200 })).map(row => [row.count, row.total]),
        [[2, 3], [1, 3], [2, 2], [1, 2], [1, 2]]);
    await assert.rejects(summarize({ output, metric: 'rank' }), /metric must be one of/);
});
