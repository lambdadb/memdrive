import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemDrive } from '@functional-systems/memdrive';
import { runQuestions } from '../benchmark/beam/replay-questions.mjs';
import { runReplay } from '../benchmark/beam/replay.mjs';
import { runRestore } from '../benchmark/beam/replay-restore.mjs';
import { hash } from '../benchmark/beam/replay-sessions.mjs';
import { cleanupStore } from '../benchmark/beam/replay-store.mjs';
import { fileClient } from './helpers/file-client.mjs';

const config = JSON.parse(await readFile(new URL('../benchmark/beam/original-config.json', import.meta.url)));
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const exists = file => access(file).then(() => true, () => false);
// The path of the journal file the scripted run's record wrote, among a store's files.
const journalPath = files => files.map(file => file.path).find(path => path.startsWith('/journal/'));
const endpoint = 'https://lambdadb.example', project = 'replay-test';

// Two sessions of user utterances, each followed by a dataset reply, and one question.
async function prepared(t) {
    const root = await mkdtemp(path.join(tmpdir(), 'beam-restore-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const messages = [];
    for (const [session, count] of [3, 2].entries()) for (let turn = 0; turn < count * 2; turn++) {
        const user = turn % 2 === 0;
        messages.push({ sourceId: `7_s${String(session).padStart(3, '0')}_t${String(turn).padStart(4, '0')}`, turnId: String(messages.length),
            ordinal: messages.length, content: user ? `User says ${session}.${turn / 2}` : `Assistant ${session}.${(turn - 1) / 2}`,
            author: user ? { role: 'user', name: 'Test User' } : { role: 'assistant', name: 'Assistant' },
            timestamp: turn === 0 ? `2024-03-0${session + 1}T12:00:00.000Z` : null });
    }
    const questions = [{ id: '7_information_extraction_0', text: 'What was saved?' }];
    const evaluation = [{ id: questions[0].id, category: 'information_extraction', question: questions[0].text, rubric: ['Mentions the note'],
        annotation: { source_chat_ids: [0] } }];
    const runtime = JSON.stringify({ protocol: 'beam-original-v1', id: '7', userIdentity: 'user-7', userTraits: {}, messages, questions });
    const evaluationBytes = JSON.stringify(evaluation);
    for (const folder of ['conversations', 'evaluation', 'amendments']) await mkdir(path.join(root, folder));
    await writeFile(path.join(root, 'conversations/7.json'), runtime);
    await writeFile(path.join(root, 'evaluation/7.json'), evaluationBytes);
    const cohort = config.cohorts['100k'], manifest = path.join(root, 'manifest.json');
    await writeFile(manifest, JSON.stringify({ protocol: 'beam-original-v1', split: '100k', questionPosition: 'after_complete_conversation',
        datasetRevision: cohort.datasetRevision, sourceFiles: Object.fromEntries(cohort.files.map(file => [file.name, file.sha256])),
        conversations: [{ id: '7', runtime: 'conversations/7.json', runtimeSha256: hash(runtime), questions: 1, evaluation: 'evaluation/7.json',
            evaluationSha256: hash(evaluationBytes) }] }));
    await writeFile(path.join(root, 'amendments/100k.json'), JSON.stringify({ protocol: 'memdrive-beam-amendments-v1', split: '100k',
        datasetRevision: cohort.datasetRevision, rules: [], questions: {} }));
    return { root, manifest, amendments: path.join(root, 'amendments') };
}

/** Everything the read tools can show about each file except its ID and version, in path order. */
async function observable(drive) {
    const { files } = await drive.list({ limit: 1000 });
    const read = await Promise.all(files.map(async ({ fileId }) => {
        const { fileId: _fileId, version: _version, ...file } = await drive.read({ fileId });
        return file;
    }));
    const hits = (await drive.findText({ query: 'e' })).hits.map(({ fileId: _fileId, ...hit }) => hit);
    return { files: read, tree: await drive.tree(), findText: hits.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) };
}

/**
 * A finished scripted LambdaDB replay on the in-memory fixture: creates, an exact edit, a failed
 * create (PATH_EXISTS), a checkpointed write whose checkpoint failed and was undone, a deletion
 * and appends by path in one batch. The run's store is then lost, as in a service recovery.
 */
async function lostRun(t, { failedTag = 3 } = {}) {
    const files = await prepared(t);
    const fixture = fileClient();
    const connect = () => ({ client: fixture.client, endpoint, project });
    // The third checkpoint (session 1's first create) fails, so the SDK restores main to the second one.
    let tags = 0;
    fixture.beforeTagCreate = () => { if (++tags === failedTag) throw Object.assign(new Error('tag unavailable'), { statusCode: 503 }); };
    const run = path.join(files.root, 'run');
    const replay = await runReplay({ manifest: files.manifest, conversation: '7', output: run, backend: 'lambdadb', mode: 'scripted', connect });
    delete fixture.beforeTagCreate;
    assert.equal(replay.summary.complete, true);
    const original = await observable(await MemDrive.open({ client: fixture.client, name: replay.manifest.store.name }));
    const ledger = await json(path.join(run, 'store.json'));
    fixture.collections.delete(ledger.name);
    return { ...files, fixture, connect, run, replay, original, ledger };
}

test('a restored store holds what the original store held, from the recorded writes alone', async t => {
    const files = await lostRun(t);
    // The scripted run wrote paths, contents and times this test can recognize, and a record the tools dated in UTC.
    const [journal, ...notes] = files.original.files;
    assert.deepEqual(notes.map(file => [file.path, file.content]), [['/notes/log.md', 'First log entry.\n'], ['/notes/unsearched.md', 'An entry appended later.\n']]);
    assert.equal(journal.path, `/journal/${journal.modifiedAt.slice(0, 10)}.md`);
    assert.equal(journal.content, `- ${journal.modifiedAt.slice(11, 16)} A scripted message.\n  - Assistant → Logged it.\n`);
    const result = await runRestore({ run: files.run, connect: files.connect });
    assert.deepEqual([result.status, result.previous, result.files], ['ready', [files.ledger.name], 3]);
    // Six write calls: one failed before any change and one was undone after its checkpoint failed.
    assert.deepEqual(result.writes, { calls: 6, applied: 4, operations: 6, skipped: { CHECKPOINT_WRITE_FAILED: 1, PATH_EXISTS: 1 } });
    const ledger = await json(path.join(files.run, 'store.json'));
    assert.notEqual(ledger.name, files.ledger.name);
    assert.match(ledger.name, /^beam-replay-[0-9a-f]{32}$/);
    assert.notEqual(ledger.labels['beam.owner'], files.ledger.labels['beam.owner']);
    assert.deepEqual([ledger.status, ledger.endpoint, ledger.project, ledger.protocol], ['ready', endpoint, project, files.ledger.protocol]);
    // The run's own store record is kept whole, with the time its absence was confirmed.
    const { absentAt, ...previous } = ledger.previous[0];
    assert.deepEqual([previous, ledger.previous.length, typeof absentAt], [files.ledger, 1, 'string']);
    const { restore } = ledger;
    assert.deepEqual([restore.protocol, restore.checkpoints, restore.files, restore.writes, restore.chunking, restore.verification.inventory, restore.verification.tree],
        ['memdrive-beam-session-replay-restore-v1', 'none', 3, result.writes, [{ strategy: 'boundary', version: '4', files: 3 }], 'equal', 'equal']);
    assert.deepEqual(restore.run, { protocol: files.replay.manifest.protocol, package: files.replay.manifest.package, sourceCommit: files.replay.manifest.sourceCommit });
    assert.match(restore.verification.contentSha256, /^[0-9a-f]{64}$/);
    assert(!JSON.stringify(ledger).includes('key'));
    assert.equal(await exists(path.join(files.run, '.restore-active')), false);

    // Paths, contents, creation and modification times, tree and literal matches are the original's; checkpoints are not recreated.
    const drive = await MemDrive.open({ client: files.fixture.client, name: ledger.name });
    assert.deepEqual(await observable(drive), files.original);
    assert.equal((await drive.describe()).latestCheckpoint, null);
    assert.deepEqual([...files.fixture.collections.keys()], [ledger.name]);
    // The run's own records are untouched.
    assert.deepEqual(await json(path.join(files.run, 'manifest.json')), files.replay.manifest);
});

test('a version recorded on an update names the original store\'s revision and is not sent again', async t => {
    const files = await lostRun(t);
    // The run's exact edit, as a model that passed the version of its read would have recorded it.
    let edited = 0;
    for (const folder of (await readdir(files.run)).filter(name => name.startsWith('session-'))) {
        const file = path.join(files.run, folder, 'events.jsonl');
        const lines = (await readFile(file, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
        for (const event of lines) if (event.name === 'write' && event.ok && event.args?.op === 'update') {
            event.args.version = '00000000-0000-4000-8000-000000000000';
            edited++;
        }
        await writeFile(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
    }
    assert.equal(edited, 1);
    const result = await runRestore({ run: files.run, connect: files.connect });
    assert.equal(result.status, 'ready');
    const ledger = await json(path.join(files.run, 'store.json'));
    assert.deepEqual(await observable(await MemDrive.open({ client: files.fixture.client, name: ledger.name })), files.original);
});

test('the question stage, cleanup and a second restore work on a restored run with ownership checks intact', async t => {
    const files = await lostRun(t);
    const stage = (name, options = {}) => runQuestions({ run: files.run, manifest: files.manifest, output: path.join(files.root, name), connect: files.connect,
        amendmentsDirectory: files.amendments, ask: async request => ({ model: request.model, status: 'completed', usage: { input_tokens: 3, output_tokens: 2 },
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] }] }),
        judge: async request => ({ model: request.model, usage: { prompt_tokens: 1, completion_tokens: 1 },
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '{"score": 1, "reason": "ok"}' } }] }), ...options });
    // Before the restore the stage refuses: the ledger's store is gone.
    await assert.rejects(stage('lost'), /Collection missing/);
    await runRestore({ run: files.run, connect: files.connect });
    const ledger = await json(path.join(files.run, 'store.json'));
    const { manifest, summary } = await stage('questions');
    assert.deepEqual([manifest.store.name, manifest.store.restore.runStore, manifest.store.restore.sourceCommit, manifest.store.restore.chunking],
        [ledger.name, files.ledger.name, ledger.restore.sourceCommit, ledger.restore.chunking]);
    assert.deepEqual([summary.questions.asked, summary.store.unchanged, summary.store.before.files.map(file => file.path)],
        [1, true, [journalPath(summary.store.before.files), '/notes/log.md', '/notes/unsearched.md']]);
    assert(summary.limitations.some(text => text.includes('rebuilt from the run\'s recorded writes')));
    // Ownership checks still apply to the restored store.
    files.fixture.collections.get(ledger.name).metadata.tags['beam.owner'] = '00000000-0000-4000-8000-000000000000';
    await assert.rejects(stage('other-owner'), /owner differs/);
    await assert.rejects(cleanupStore({ output: files.run, ...files.connect() }), /owner differs/);
    files.fixture.collections.get(ledger.name).metadata.tags['beam.owner'] = ledger.labels['beam.owner'];
    // A restore refuses while the ledger's current store exists, without writing anything.
    const calls = files.fixture.calls.length;
    await assert.rejects(runRestore({ run: files.run, connect: files.connect }), /current store still exists/);
    assert.deepEqual([await json(path.join(files.run, 'store.json')), files.fixture.calls.length, files.fixture.collections.size], [ledger, calls, 1]);
    // Cleanup deletes only the restored store and keeps the history; a later restore adds to it.
    assert.deepEqual(await cleanupStore({ output: files.run, ...files.connect() }), { status: 'cleaned', name: ledger.name });
    const cleaned = await json(path.join(files.run, 'store.json'));
    assert.deepEqual([cleaned.status, cleaned.previous, files.fixture.collections.size], ['cleaned', ledger.previous, 0]);
    await assert.rejects(stage('cleaned'), /not ready or was cleaned up/);
    const again = await runRestore({ run: files.run, connect: files.connect });
    const history = (await json(path.join(files.run, 'store.json'))).previous;
    assert.deepEqual([again.previous, history[1].restore.verifiedAt, history[1].status], [[files.ledger.name, ledger.name], ledger.restore.verifiedAt, 'cleaned']);
    assert.equal((await stage('again')).manifest.store.name, again.name);
});

test('runs whose records do not determine the store, or that the restore cannot read, are refused before any store exists', async t => {
    const files = await lostRun(t);
    const ledgerBytes = await readFile(path.join(files.run, 'store.json'), 'utf8');
    const rejected = async pattern => {
        const calls = files.fixture.calls.length;
        await assert.rejects(runRestore({ run: files.run, connect: files.connect }), pattern);
        assert.deepEqual([await readFile(path.join(files.run, 'store.json'), 'utf8'), files.fixture.calls.length, files.fixture.collections.size],
            [ledgerBytes, calls, 0]);
    };
    const edit = async (file, change) => {
        const original = await readFile(file, 'utf8');
        await writeFile(file, change(original));
        return () => writeFile(file, original);
    };
    const manifestFile = path.join(files.run, 'manifest.json'), summaryFile = path.join(files.run, 'summary.json');
    const events = path.join(files.run, 'session-002-s001', 'events.jsonl');
    const cases = [
        [manifestFile, text => JSON.stringify({ ...JSON.parse(text), protocol: 'memdrive-beam-session-replay-v2' }),
            /used memdrive-beam-session-replay-v2; restore reads only memdrive-beam-session-replay-v3, .*, memdrive-beam-session-replay-v36, memdrive-beam-session-replay-v37 and memdrive-beam-session-replay-v38 runs/],
        [manifestFile, text => JSON.stringify({ ...JSON.parse(text), protocol: 'memdrive-beam-session-replay-v99' }), /used memdrive-beam-session-replay-v99/],
        [manifestFile, text => JSON.stringify({ ...JSON.parse(text), backend: 'native-client-fixture' }), /fixture run keeps no store/],
        [manifestFile, text => JSON.stringify({ ...JSON.parse(text), writes: undefined }), /did not checkpoint its writes/],
        [summaryFile, text => JSON.stringify({ ...JSON.parse(text), cleanup: 'not_started' }), /unfinished or did not retain its store/],
        // A failed write that may have left part of itself, and a lost tool event.
        [events, text => text.replace('"CHECKPOINT_WRITE_FAILED"', '"CHECKPOINT_RESTORE_FAILED"'), /failed with CHECKPOINT_RESTORE_FAILED.*do not determine/],
        [events, text => text.split('\n').slice(1).join('\n'), /tool events of session s001 are incomplete/],
        // A session that ended at another checkpoint than its last successful write: a skipped write may have changed the store.
        [path.join(files.run, 'session-002-s001', 'observation.json'), text => JSON.stringify({ ...JSON.parse(text), latestCheckpointAfter: 'turn-other' }),
            /Session s001 ended at another checkpoint/],
        // A recorded result that the write, applied again, does not reproduce.
        [events, text => text.trim().split('\n').map((line, index, lines) => index === lines.length - 1
            ? line.replace(/"createdAt":"[^"]+"/, '"createdAt":"2001-01-01T00:00:00.000Z"') : line).join('\n'), /returned another file than the run recorded/],
        // Records that do not reproduce the recorded inventory are refused by the rehearsal.
        [events, text => text.replace('First log entry.', 'First log entry, edited.'), /do not leave the inventory the run recorded/],
        [path.join(files.run, 'store.json'), text => JSON.stringify({ ...JSON.parse(text), endpoint: 'https://other.example' }), /another endpoint\/project/],
        [path.join(files.run, 'store.json'), text => JSON.stringify({ ...JSON.parse(text), previous: [] }), /Invalid replay store ledger history/],
        [path.join(files.run, 'store.json'), text => JSON.stringify({ ...JSON.parse(text), protocol: 'memdrive-beam-session-replay-store-v2' }),
            /ledger is of memdrive-beam-session-replay-store-v2; restore reads only memdrive-beam-session-replay-store-v3 ledgers/],
        [path.join(files.run, 'store.json'), text => JSON.stringify({ ...JSON.parse(text), name: `beam-replay-${'0'.repeat(32)}` }), /names another store than the run created/],
    ];
    for (const [file, change, pattern] of cases) {
        const undo = await edit(file, change);
        if (file.endsWith('store.json')) {
            const calls = files.fixture.calls.length;
            await assert.rejects(runRestore({ run: files.run, connect: files.connect }), pattern);
            assert.equal(files.fixture.calls.length, calls);
        } else await rejected(pattern);
        await undo();
    }
    // Session records the summary does not list: their writes may have reached the store.
    await mkdir(path.join(files.run, 'session-003-s002'));
    await rejected(/session records its summary does not list/);
    await rm(path.join(files.run, 'session-003-s002'), { recursive: true });
    // One restore at a time per run.
    await mkdir(path.join(files.run, '.restore-active'));
    await rejected(/Another restore of this run is running/);
    await rm(path.join(files.run, '.restore-active'), { recursive: true });
    await assert.rejects(runRestore({ run: files.run, connect: undefined, env: {} }), /Missing LambdaDB configuration/);
    assert.equal((await runRestore({ run: files.run, connect: files.connect })).status, 'ready');
});

test('appends are applied with the join of the run\'s protocol: a new paragraph from v12 on, by line before', async t => {
    // Without the failed checkpoint, session 1's create of /notes/unsearched.md is kept and the later append adds a paragraph to it.
    const files = await lostRun(t, { failedTag: 0 });
    assert.deepEqual(files.original.files.find(file => file.path === '/notes/unsearched.md').content, 'Saved without looking first.\n\nAn entry appended later.\n');
    // Labelled as an earlier protocol, the same records are applied by line and do not reproduce the recorded inventory.
    const earlier = text => JSON.stringify({ ...JSON.parse(text), protocol: 'memdrive-beam-session-replay-v11' });
    const originals = await Promise.all(['manifest.json', 'summary.json'].map(name => readFile(path.join(files.run, name), 'utf8')));
    for (const [index, name] of ['manifest.json', 'summary.json'].entries()) await writeFile(path.join(files.run, name), earlier(originals[index]));
    await assert.rejects(runRestore({ run: files.run, connect: files.connect }), /do not leave the inventory the run recorded/);
    for (const [index, name] of ['manifest.json', 'summary.json'].entries()) await writeFile(path.join(files.run, name), originals[index]);
    assert.equal((await runRestore({ run: files.run, connect: files.connect })).status, 'ready');
    const restored = await MemDrive.open({ client: files.fixture.client, name: (await json(path.join(files.run, 'store.json'))).name });
    assert.deepEqual(await observable(restored), files.original);
});

test('each operation of a batch keeps its own recorded time', async t => {
    const files = await lostRun(t);
    // Shift one operation of the run's last batch by a few milliseconds in its result and in the observation, as when its operations straddle a millisecond.
    const later = time => new Date(Date.parse(time) + 7).toISOString();
    const events = path.join(files.run, 'session-002-s001', 'events.jsonl'), observationFile = path.join(files.run, 'session-002-s001', 'observation.json');
    const lines = (await readFile(events, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const batch = lines.at(-1), log = batch.result.find(file => file.path === '/notes/log.md');
    assert.deepEqual([batch.args.operations.length, log.createdAt], [3, log.modifiedAt]);
    const shifted = later(log.modifiedAt);
    Object.assign(log, { createdAt: shifted, modifiedAt: shifted });
    await writeFile(events, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
    const observation = await json(observationFile);
    observation.inventory.find(file => file.path === '/notes/log.md').modifiedAt = shifted;
    await writeFile(observationFile, JSON.stringify(observation));
    await runRestore({ run: files.run, connect: files.connect });
    const drive = await MemDrive.open({ client: files.fixture.client, name: (await json(path.join(files.run, 'store.json'))).name });
    const restored = await drive.read({ path: '/notes/log.md' });
    assert.deepEqual([restored.createdAt, restored.modifiedAt], [shifted, shifted]);
    assert.notEqual((await drive.read({ path: '/notes/unsearched.md' })).modifiedAt, shifted);
});

test('a session that failed midway keeps the writes it made before the failure', async t => {
    const files = await prepared(t);
    const fixture = fileClient();
    const connect = () => ({ client: fixture.client, endpoint, project });
    const reply = (request, output) => ({ model: request.model, status: 'completed', usage: { input_tokens: 3, output_tokens: 2 }, output });
    const run = path.join(files.root, 'run');
    const replay = await runReplay({ manifest: files.manifest, conversation: '7', output: run, backend: 'lambdadb', mode: 'model', instructions: 'none', connect,
        askFactory: () => async (request, { session, turn, round }) => {
            if (turn > 0) throw new Error('offline');
            if (round > 0) return reply(request, [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }]);
            const args = session === 0 ? { op: 'create', path: '/notes.md', content: 'Saved first.\n' } : { op: 'append', path: '/notes.md', content: 'Saved before the failure.\n' };
            return reply(request, [{ type: 'function_call', call_id: `call-${session}`, name: 'write', arguments: JSON.stringify(args) }]);
        } });
    // The first session fails at its second utterance, after its write; the run ends there.
    assert.deepEqual(replay.summary.sessions.map(session => [session.status, session.metrics.writeCalls]), [['failed', 1]]);
    fixture.collections.delete(replay.manifest.store.name);
    assert.equal((await runRestore({ run, connect })).files, 1);
    const drive = await MemDrive.open({ client: fixture.client, name: (await json(path.join(run, 'store.json'))).name });
    assert.equal((await drive.read({ path: '/notes.md' })).content, 'Saved first.\n');
});

test('a store that differs from the run\'s records after the writes is deleted and the ledger marked cleaned', async t => {
    const files = await lostRun(t);
    // A changed text of the same length passes the inventory and fails the content check.
    files.fixture.afterUpsert = (request, docs) => {
        for (const doc of request.docs) if (doc.kind === 'file' && doc.path === '/notes/log.md') docs.set(doc.id, { ...docs.get(doc.id), body: doc.body.toUpperCase() });
    };
    await assert.rejects(runRestore({ run: files.run, connect: files.connect }), /rebuilt contents differ from those the run's writes reconstruct/);
    assert.deepEqual([(await json(path.join(files.run, 'store.json'))).status, files.fixture.collections.size], ['cleaned', 0]);
    // The service keeps a different original for one file than the restore wrote.
    files.fixture.afterUpsert = (request, docs) => {
        for (const doc of request.docs) if (doc.kind === 'file' && doc.path === '/notes/log.md') docs.set(doc.id, { ...docs.get(doc.id), body: 'Changed.\n' });
    };
    const first = (await json(path.join(files.run, 'store.json'))).name;
    // A different length fails the inventory check.
    files.fixture.afterUpsert = (request, docs) => {
        for (const doc of request.docs) if (doc.kind === 'file' && doc.path === '/notes/log.md') docs.set(doc.id, { ...docs.get(doc.id), body: 'Changed.\n' });
    };
    await assert.rejects(runRestore({ run: files.run, connect: files.connect }), /differs from the run's final inventory/);
    const ledger = await json(path.join(files.run, 'store.json'));
    assert.deepEqual([ledger.status, typeof ledger.restore.failedAt, ledger.restore.verifiedAt, ledger.previous.map(entry => entry.name), files.fixture.collections.size],
        ['cleaned', 'string', undefined, [files.ledger.name, first], 0]);
    // The run can be restored again once the service behaves.
    delete files.fixture.afterUpsert;
    const restored = await runRestore({ run: files.run, connect: files.connect });
    assert.deepEqual(restored.previous, [files.ledger.name, first, ledger.name]);
});
