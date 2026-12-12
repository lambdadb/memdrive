// Rebuild the LambdaDB store of a finished session replay from the run's own records, without
// any model request. Every operation of every write call that succeeded is applied again, in
// order, as its own write with the modification time its recorded result carries, so files keep
// their paths, contents, metadata and creation and modification times. The operations are first
// rehearsed on the in-memory fixture and checked against every session's recorded observation;
// the new store is then checked against the run's final observation and the rehearsal's contents
// before the ledger marks it ready. A store that fails a check is deleted.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { MemDrive, createFileTools } from '@functional-systems/memdrive';
import { fileClient } from '../../test/helpers/file-client.mjs';
import { fingerprint, hash } from './replay-sessions.mjs';
import { cleanupStore, findStore, lambdadbConnection, ledgerFile, newStoreName, observeStore, readLedger, runStoreName, storeLabels, storeProtocol,
    writeLedger } from './replay-store.mjs';

const restoreProtocol = 'memdrive-beam-session-replay-restore-v1';
// Their write events share one format: the model's arguments and, per operation in order, a result
// naming the file with its path and times (v3 results also carry the content, and v9 arguments and
// results a file version, which are not used). Kept apart from the protocols the question stage
// reads: a later protocol can change that format.
const restorableProtocols = Object.freeze(['memdrive-beam-session-replay-v3', 'memdrive-beam-session-replay-v4', 'memdrive-beam-session-replay-v5',
    'memdrive-beam-session-replay-v6', 'memdrive-beam-session-replay-v7', 'memdrive-beam-session-replay-v8', 'memdrive-beam-session-replay-v9',
    'memdrive-beam-session-replay-v11', 'memdrive-beam-session-replay-v12', 'memdrive-beam-session-replay-v13', 'memdrive-beam-session-replay-v14',
    'memdrive-beam-session-replay-v15', 'memdrive-beam-session-replay-v16', 'memdrive-beam-session-replay-v17', 'memdrive-beam-session-replay-v18',
    'memdrive-beam-session-replay-v19', 'memdrive-beam-session-replay-v20', 'memdrive-beam-session-replay-v21',
    'memdrive-beam-session-replay-v22', 'memdrive-beam-session-replay-v23', 'memdrive-beam-session-replay-v24',
    'memdrive-beam-session-replay-v25', 'memdrive-beam-session-replay-v26', 'memdrive-beam-session-replay-v27',
    'memdrive-beam-session-replay-v28', 'memdrive-beam-session-replay-v29', 'memdrive-beam-session-replay-v30',
    'memdrive-beam-session-replay-v31', 'memdrive-beam-session-replay-v32', 'memdrive-beam-session-replay-v33',
    'memdrive-beam-session-replay-v34', 'memdrive-beam-session-replay-v35', 'memdrive-beam-session-replay-v36',
    'memdrive-beam-session-replay-v37', 'memdrive-beam-session-replay-v38', 'memdrive-beam-session-replay-v39',
    'memdrive-beam-session-replay-v40', 'memdrive-beam-session-replay-v41']);
// From v12 on, appends added their content as a new paragraph, the SDK's default join. Earlier runs appended by line,
// so their appends are applied with join: 'line'. The recorded arguments of either never hold a join.
const paragraphAppendProtocols = Object.freeze(['memdrive-beam-session-replay-v12', 'memdrive-beam-session-replay-v13', 'memdrive-beam-session-replay-v14',
    'memdrive-beam-session-replay-v15', 'memdrive-beam-session-replay-v16', 'memdrive-beam-session-replay-v17', 'memdrive-beam-session-replay-v18',
    'memdrive-beam-session-replay-v19', 'memdrive-beam-session-replay-v20', 'memdrive-beam-session-replay-v21',
    'memdrive-beam-session-replay-v22', 'memdrive-beam-session-replay-v23', 'memdrive-beam-session-replay-v24',
    'memdrive-beam-session-replay-v25', 'memdrive-beam-session-replay-v26', 'memdrive-beam-session-replay-v27',
    'memdrive-beam-session-replay-v28', 'memdrive-beam-session-replay-v29', 'memdrive-beam-session-replay-v30',
    'memdrive-beam-session-replay-v31', 'memdrive-beam-session-replay-v32', 'memdrive-beam-session-replay-v33',
    'memdrive-beam-session-replay-v34', 'memdrive-beam-session-replay-v35', 'memdrive-beam-session-replay-v36',
    'memdrive-beam-session-replay-v37', 'memdrive-beam-session-replay-v38', 'memdrive-beam-session-replay-v39',
    'memdrive-beam-session-replay-v40', 'memdrive-beam-session-replay-v41']);
// Under the replay's checkpoint hook a write that failed after its first mutation was undone
// (CHECKPOINT_WRITE_FAILED) or could not be fully undone (CHECKPOINT_RESTORE_FAILED), and every other
// SDK error is raised before any mutation. These codes leave unknown what the write left behind.
const undeterminedFailures = new Set(['CHECKPOINT_RESTORE_FAILED', 'WRITE_UNCONFIRMED', 'TOOL_EXECUTION_FAILED']);
// Present while a restore runs: a second restore of the same run could replace the ledger of a store the first created.
const activeGuard = '.restore-active';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const readJSON = async file => JSON.parse(await readFile(file, 'utf8'));
const sorted = map => Object.fromEntries(Object.entries(map).sort(([a], [b]) => a.localeCompare(b)));

/** The run's manifest and, per attempted session, its tool events and observation. Refuses runs the restore cannot read. */
async function readRun(directory) {
    const manifest = await readJSON(path.join(directory, 'manifest.json'));
    assert(typeof manifest.protocol === 'string' && manifest.protocol.startsWith('memdrive-beam-session-replay-'), 'Use a BEAM session replay run');
    assert(restorableProtocols.includes(manifest.protocol), `The run used ${manifest.protocol}; restore reads only `
        + `${restorableProtocols.slice(0, -1).join(', ')} and ${restorableProtocols.at(-1)} runs, whose write records it knows`);
    assert(manifest.backend === 'lambdadb' && manifest.store?.ledger === ledgerFile, 'Use a LambdaDB replay run; a fixture run keeps no store');
    assert(manifest.writes?.checkpointed === true, 'The run did not checkpoint its writes, so its records do not show what a failed write left');
    const summary = await readJSON(path.join(directory, 'summary.json'));
    assert(summary.protocol === manifest.protocol && summary.cleanup === 'retained' && summary.store?.name === manifest.store.name,
        'The replay run is unfinished or did not retain its store');
    assert(Array.isArray(summary.sessions) && summary.sessions.length > 0 && summary.sessions.length === summary.attempted, 'The run attempted no session');
    const folders = summary.sessions.map(({ id, index }) => `session-${String(index + 1).padStart(3, '0')}-${id}`);
    // A session whose writes reached the store but whose records failed is missing from the summary.
    assert.deepEqual((await readdir(directory)).filter(name => name.startsWith('session-')).sort(), [...folders].sort(),
        'The run has session records its summary does not list, so its records do not determine what the store held');
    const sessions = [];
    for (const [position, { id, metrics }] of summary.sessions.entries()) {
        const folder = path.join(directory, folders[position]);
        // A session without tool calls has no events file.
        const events = await readFile(path.join(folder, 'events.jsonl'), 'utf8').then(text => text.split('\n').filter(Boolean).map(line => JSON.parse(line)),
            error => { if (error.code === 'ENOENT') return []; throw error; });
        assert.equal(events.length, metrics?.toolCalls, `The tool events of session ${id} are incomplete`);
        sessions.push({ id, events, observation: await readJSON(path.join(folder, 'observation.json')) });
    }
    const final = sessions.at(-1).observation;
    assert(!final.errors.length && Array.isArray(final.inventory) && final.tree, 'The run\'s final observation failed, so a rebuilt store cannot be checked against it');
    return { manifest, sessions };
}

/**
 * The operations to apply again, per session: every operation of every successful write call,
 * with its recorded result. A failed call is skipped by its code; a code that leaves the drive
 * unknown refuses the run. Each session must have ended at the checkpoint of the last successful
 * write so far, which confirms that the skipped calls left nothing behind.
 */
function writePlan(sessions) {
    const skipped = {};
    let calls = 0, applied = 0, operations = 0, latest = null;
    const planned = sessions.map(({ id, events, observation }) => {
        const steps = [];
        for (const event of events.filter(event => event.name === 'write')) {
            calls++;
            if (!event.ok) {
                const code = event.error?.code;
                assert(typeof code === 'string' && !undeterminedFailures.has(code), `A write of session ${id} failed with ${code ?? 'no code'}, `
                    + 'which can leave part of it in the store; the records do not determine what the store held');
                skipped[code] = (skipped[code] ?? 0) + 1;
                continue;
            }
            const batch = Array.isArray(event.args?.operations) ? event.args.operations : [event.args];
            const results = Array.isArray(event.result) ? event.result : [event.result];
            assert(typeof event.checkpoint === 'string' && results.length === batch.length && results.every(result => typeof result?.fileId === 'string'),
                `A write record of session ${id} is incomplete`);
            steps.push(...batch.map((operation, index) => ({ operation, result: results[index] })));
            applied++;
            operations += batch.length;
            latest = event.checkpoint;
        }
        // A skipped call that had kept its write would have moved the latest checkpoint.
        if (!observation.errors.some(error => error.step === 'describe'))
            assert.equal(observation.latestCheckpointAfter, latest, `Session ${id} ended at another checkpoint than its last successful write; `
                + 'the records do not determine what the store held');
        return { id, steps, observation };
    });
    return { sessions: planned, writes: { calls, applied, operations, skipped: sorted(skipped) } };
}

/** What a write result says about a file besides its ID: path, times, actors and metadata. */
const attributes = file => JSON.stringify(['path', 'createdAt', 'createdBy', 'modifiedAt', 'modifiedBy', 'metadata'].map(key => file?.[key] ?? null));

/**
 * Apply the planned operations in order, each as its own write with the time of its recorded
 * result, and check that each result names the recorded file. Returns the map from the run's
 * file IDs to the new store's. Each append joins its file as the run's appends did: `appendJoin`.
 * `afterSession` runs after each session's operations.
 */
async function apply(drive, { sessions, appendJoin }, afterSession = async () => {}) {
    const ids = new Map(), assigned = new Set();
    for (const session of sessions) {
        for (const { operation, result } of session.steps) {
            const mapped = operation?.fileId === undefined ? {} : { fileId: ids.get(operation.fileId) };
            assert(operation?.fileId === undefined || mapped.fileId, `A write of session ${session.id} names a file the run did not create`);
            // A recorded version names a revision of the original store; the operations run in their recorded order instead.
            const replayed = { ...operation };
            delete replayed.version;
            if (replayed.op === 'append') replayed.join = appendJoin;
            // A record (v26 and later) is turned into its journal append by the file tools, as in the run: in UTC, with the run's agent
            // name, and dated by the recorded modification time, which is the clock reading the run's tools dated the entry with.
            const written = replayed.op === 'record'
                ? await createFileTools({ drive, tools: ['write'], timeZone: 'UTC', agentName: 'Assistant', now: () => new Date(result.modifiedAt) }).execute('write', replayed)
                : await drive.write({ ...replayed, ...mapped, ...(result.modifiedAt === undefined ? {} : { time: new Date(result.modifiedAt) }) });
            const same = attributes(written) === attributes(result) && (ids.has(result.fileId) ? written.fileId === ids.get(result.fileId) : !assigned.has(written.fileId));
            assert(same, `A write of session ${session.id}, applied again, returned another file than the run recorded`);
            ids.set(result.fileId, written.fileId);
            assigned.add(written.fileId);
        }
        await afterSession(session, ids);
    }
    return ids;
}

/** An inventory as comparable text: file ID (through `id`), path, modification time and length, independent of order. */
const inventoryKey = (files, id = fileId => fileId) => files.map(file => JSON.stringify([id(file.fileId) ?? null, file.path, file.modifiedAt, file.chars]))
    .sort().join('\n');
const treeKey = tree => JSON.stringify([tree.fileCount, tree.truncated, [...tree.folders].sort((a, b) => a.path.localeCompare(b.path))]);

/** Each listed file as a reader sees it, in listing order: every field but its ID, with the content as a SHA-256. */
async function fileStates(drive, files) {
    const states = [];
    for (const { fileId } of files) {
        const { content, ...file } = await drive.read({ fileId });
        // A version is new in every store, like a file ID.
        delete file.fileId;
        delete file.version;
        states.push({ ...file, contentSha256: hash(content) });
    }
    return states;
}

/**
 * Apply the plan to a new in-memory fixture store. After each session the store must hold the
 * inventory and folder tree that session's observation recorded, where it recorded them. Returns
 * the files the run's writes reconstruct and the chunking the SDK recorded for them.
 */
async function rehearse(plan) {
    const fixture = fileClient(), name = 'beam-replay-rehearsal';
    const drive = await MemDrive.create({ client: fixture.client, name });
    await apply(drive, plan, async ({ id, observation }, ids) => {
        const { files, tree } = await observeStore(drive);
        assert(observation.inventory === null || inventoryKey(observation.inventory, fileId => ids.get(fileId)) === inventoryKey(files),
            `The writes up to session ${id}, applied again, do not leave the inventory the run recorded`);
        assert(observation.tree === null || treeKey(observation.tree) === treeKey(tree), `The writes up to session ${id}, applied again, do not leave the folders the run recorded`);
    });
    const states = await fileStates(drive, (await observeStore(drive)).files);
    // Each original records the chunking that produced its chunks: this SDK build's, not the original store's.
    const chunking = {};
    for (const doc of fixture.collections.get(name).branches.get('main').docs.values())
        if (doc.kind === 'file') chunking[JSON.stringify(doc.chunking)] = (chunking[JSON.stringify(doc.chunking)] ?? 0) + 1;
    return { states, chunking: Object.entries(sorted(chunking)).map(([resolved, files]) => ({ ...JSON.parse(resolved), files })) };
}

/**
 * Rebuild the store of a finished LambdaDB replay run whose store is gone, from the run's records,
 * and make the run's ledger name it. Makes no model request. Everything is checked before a store
 * exists: the run, its ledger, that the ledger's current store no longer exists, and a rehearsal
 * on the in-memory fixture. The ledger then records the new store as pending before its create,
 * keeping every earlier store's record under `previous`, and marks it ready only after the store
 * equals the run's final inventory and the rehearsal's contents. Requests are not retried: on any
 * failure after the create request the store is deleted and the ledger marked cleaned, and the
 * restore can be run again.
 */
export async function runRestore({ run, env = {}, connect = lambdadbConnection, clock = () => performance.now() }) {
    assert(typeof run === 'string' && run, 'Provide --run RUN_DIR');
    // Credentials first: nothing is read or written without them.
    const connection = connect(env);
    const { client, endpoint, project } = connection;
    const directory = path.resolve(run);
    const { manifest, sessions } = await readRun(directory);
    const { protocol } = await readJSON(path.join(directory, ledgerFile));
    assert.equal(protocol, storeProtocol, `The run's ledger is of ${protocol}; restore reads only ${storeProtocol} ledgers`);
    const plan = { ...writePlan(sessions), appendJoin: paragraphAppendProtocols.includes(manifest.protocol) ? 'paragraph' : 'line' };
    const guard = path.join(directory, activeGuard);
    try { await mkdir(guard); } catch (error) {
        assert(error.code !== 'EEXIST', `Another restore of this run is running; once no restore process remains, remove ${activeGuard} in the run directory`);
        throw error;
    }
    try {
        // Read inside the guard, so that no other restore can have replaced it since.
        const ledger = await readLedger(directory, connection);
        assert.equal(runStoreName(ledger), manifest.store.name, 'The ledger names another store than the run created');
        assert(!await findStore(client, ledger.name), 'The ledger\'s current store still exists; use it, or delete it with --cleanup before restoring');
        const absentAt = new Date().toISOString();
        const started = clock();
        const rehearsal = await rehearse(plan);
        const rehearsalMs = clock() - started;
        const { previous = [], ...current } = ledger;
        const restore = { protocol: restoreProtocol, startedAt: new Date().toISOString(), node: process.version,
            package: (await readJSON(path.join(root, 'package.json'))).version,
            sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
            // The SHA-256 of the built SDK's file hashes, which also tells apart builds of an uncommitted change.
            buildSha256: hash(JSON.stringify(await fingerprint(path.join(root, 'dist/esm'), root))),
            // The SDK build that made the original store and chunked its files.
            run: { protocol: manifest.protocol, package: manifest.package, sourceCommit: manifest.sourceCommit },
            chunking: rehearsal.chunking, writes: plan.writes, checkpoints: 'none' };
        const pending = { protocol: storeProtocol, name: newStoreName(), endpoint, project, labels: storeLabels(randomUUID()), status: 'pending', restore,
            previous: [...previous, { ...current, absentAt }] };
        await writeLedger(directory, pending);
        const building = clock();
        try {
            const drive = await MemDrive.create({ client, name: pending.name, labels: pending.labels });
            const ids = await apply(drive, plan);
            const { inventory, tree } = sessions.at(-1).observation, observed = await observeStore(drive);
            assert(!observed.errors.length && inventoryKey(inventory, fileId => ids.get(fileId)) === inventoryKey(observed.files) && treeKey(tree) === treeKey(observed.tree),
                'The rebuilt store differs from the run\'s final inventory');
            const states = await fileStates(drive, observed.files);
            assert(JSON.stringify(states) === JSON.stringify(rehearsal.states), 'The rebuilt contents differ from those the run\'s writes reconstruct');
            const timing = { rehearsalMs, storeMs: clock() - building };
            const ready = { ...pending, status: 'ready', restore: { ...restore, verifiedAt: new Date().toISOString(), files: states.length,
                verification: { inventory: 'equal', tree: 'equal', contentSha256: hash(JSON.stringify(states)) }, timing } };
            await writeLedger(directory, ready);
            return { status: 'ready', name: ready.name, previous: ready.previous.map(entry => entry.name), writes: plan.writes, files: states.length, timing };
        } catch (error) {
            // Nothing half-built is kept. If the deletion fails too, the pending ledger stays for --cleanup.
            await writeLedger(directory, { ...pending, restore: { ...restore, failedAt: new Date().toISOString() } });
            await cleanupStore({ output: directory, ...connection }).catch(() => {});
            throw error;
        }
    } finally { await rm(guard, { recursive: true, force: true }); }
}
