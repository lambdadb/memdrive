import assert from 'node:assert/strict';
import test from 'node:test';
import { MemDrive, createFileTools, fileToolError } from '@functional-systems/memdrive';
import { fileClient } from './helpers/file-client.mjs';

const name = 'read-only-store';
const mutationKinds = new Set(['upsert', 'update', 'delete', 'tag-create', 'tag-delete', 'alias-create', 'alias-retarget', 'branch-rollback']);
const message = 'The file is read-only and cannot be changed or deleted.';
const readOnlyError = (fileId, path) => ({ code: 'FILE_READ_ONLY', message, details: { fileId, path } });
const override = { overrideReadOnly: true };

async function setup() {
    const fixture = fileClient();
    const drive = await MemDrive.create({ client: fixture.client, name, metadataSchema: { topic: { type: 'string' } } });
    // A second drive object of the same store shares the branch queues.
    const other = await MemDrive.open({ client: { ...fixture.client }, name });
    const docs = (branch = 'main') => fixture.collections.get(name).branches.get(branch).docs;
    const original = (fileId, branch) => docs(branch).get(`file:${fileId}`);
    const mutations = () => fixture.calls.filter(call => mutationKinds.has(call.kind)).length;
    const [locked, plain] = await drive.write({ operations: [
        { op: 'create', path: '/locked.md', content: 'Locked text.', readOnly: true },
        { op: 'create', path: '/plain.md', content: 'Plain text.' },
    ] });
    return { fixture, drive, other, docs, original, mutations, locked, plain };
}

test('create stores readOnly on the original only; write results, reads, list entries and search and findText hits show it', async () => {
    const { drive, docs, original, locked, plain } = await setup();
    assert.equal(locked.readOnly, true);
    assert.equal(Object.hasOwn(plain, 'readOnly'), false);
    assert.equal(original(locked.fileId).readOnly, true);
    assert.equal(Object.hasOwn(original(plain.fileId), 'readOnly'), false);
    const chunks = [...docs().values()].filter(doc => doc.kind === 'chunk' && doc.fileId === locked.fileId);
    assert(chunks.length > 0 && chunks.every(doc => !Object.hasOwn(doc, 'readOnly')), 'chunks carry no readOnly');
    // A create with readOnly: false makes an ordinary file.
    const unlocked = await drive.write({ op: 'create', path: '/unlocked.md', content: 'Text.', readOnly: false });
    assert.equal(Object.hasOwn(original(unlocked.fileId), 'readOnly'), false);

    const reads = [await drive.read({ fileId: locked.fileId }), await drive.read({ path: '/locked.md' }),
        (await drive.read({ paths: ['/locked.md'] }))[0], await drive.read({ fileId: locked.fileId, maxChars: 4 })];
    assert.deepEqual(reads.map(file => file.readOnly), [true, true, true, true]);
    assert.equal(Object.hasOwn(await drive.read({ fileId: plain.fileId }), 'readOnly'), false);
    const listed = (await drive.list()).files;
    assert.deepEqual(listed.map(file => [file.path, file.readOnly]), [['/locked.md', true], ['/plain.md', undefined], ['/unlocked.md', undefined]]);
    assert.equal(Object.hasOwn(listed[1], 'readOnly'), false);
    const { content: _content, ...entry } = reads[0];
    assert.deepEqual(listed[0], (({ version: _version, ...rest }) => rest)(entry));

    const hits = (await drive.search({ query: 'text' })).hits;
    assert.deepEqual(new Set(hits.map(hit => `${hit.path} ${hit.readOnly}`)), new Set(['/locked.md true', '/plain.md undefined', '/unlocked.md undefined']));
    assert(hits.every(hit => hit.readOnly === true || !Object.hasOwn(hit, 'readOnly')));
    const found = (await drive.findText({ query: 'text' })).hits;
    assert.deepEqual(new Set(found.map(hit => `${hit.path} ${hit.readOnly}`)), new Set(['/locked.md true', '/plain.md undefined', '/unlocked.md undefined']));
    assert(found.every(hit => hit.readOnly === true || !Object.hasOwn(hit, 'readOnly')));
    // A stored false, which a patch that cleared the attribute leaves, reads as writable without the field.
    original(locked.fileId).readOnly = false;
    for (const file of [await drive.read({ fileId: locked.fileId }), (await drive.list()).files[0], (await drive.search({ query: 'Locked text' })).hits[0]])
        assert.equal(Object.hasOwn(file, 'readOnly'), false);
    await drive.write({ op: 'append', fileId: locked.fileId, content: 'Writable.' });
    // A stored value other than a boolean is invalid data.
    original(locked.fileId).readOnly = 'yes';
    await assert.rejects(drive.read({ fileId: locked.fileId }), { code: 'INVALID_RESULT' });
});

test('every update, move, append and delete of a read-only file fails with FILE_READ_ONLY before any change, whatever version it passes', async () => {
    const { fixture, drive, original, mutations, locked } = await setup();
    const stored = structuredClone(original(locked.fileId));
    const before = mutations();
    const stale = globalThis.crypto.randomUUID();
    for (const operation of [
        { op: 'update', fileId: locked.fileId, content: 'Changed.' },
        { op: 'update', fileId: locked.fileId, version: locked.version, edits: [{ oldText: 'Locked', newText: 'Open' }] },
        { op: 'update', fileId: locked.fileId, metadata: { topic: 'x' } },
        { op: 'update', fileId: locked.fileId, newPath: '/moved.md' },
        { op: 'update', fileId: locked.fileId, readOnly: false },
        { op: 'update', fileId: locked.fileId, readOnly: true },
        // A stale version still reports the read-only file, since no version makes the change possible.
        { op: 'update', fileId: locked.fileId, version: stale, content: 'Changed.' },
        { op: 'append', fileId: locked.fileId, content: 'More.' },
        { op: 'append', path: '/locked.md', content: 'More.' },
        { op: 'delete', fileId: locked.fileId },
        { op: 'delete', fileId: locked.fileId, version: stale },
    ]) {
        const error = await drive.write(operation).catch(cause => cause);
        assert.deepEqual({ code: error.code, message: error.message, details: error.details }, readOnlyError(locked.fileId, '/locked.md'), JSON.stringify(operation));
    }
    // An edit whose text does not match also fails as read-only first.
    await assert.rejects(drive.write({ op: 'update', fileId: locked.fileId, edits: [{ oldText: 'absent', newText: 'x' }] }), { code: 'FILE_READ_ONLY' });
    assert.equal(mutations(), before);
    assert.deepEqual(original(locked.fileId), stored);
    // A checkpointed write fails before its checkpoint and creates none.
    await assert.rejects(drive.write({ op: 'delete', fileId: locked.fileId, checkpoint: { name: 'turn-1' } }), { code: 'FILE_READ_ONLY' });
    assert.equal(fixture.collections.get(name).tags.size, 0);
    assert.equal(mutations(), before);
});

test('a batch that targets a read-only file writes nothing, like FILE_CHANGED, wherever the operation stands', async () => {
    const { drive, original, mutations, locked, plain } = await setup();
    const before = mutations();
    for (const operations of [
        [{ op: 'create', path: '/new.md', content: 'New.' }, { op: 'update', fileId: plain.fileId, content: 'Changed.' }, { op: 'delete', fileId: locked.fileId }],
        [{ op: 'append', path: '/locked.md', content: 'More.' }, { op: 'append', path: '/other.md', content: 'Other.' }],
        [{ op: 'update', fileId: locked.fileId, newPath: '/elsewhere.md' }, { op: 'update', fileId: plain.fileId, newPath: '/locked.md' }],
    ]) await assert.rejects(drive.write({ operations }), readOnlyError(locked.fileId, '/locked.md'));
    // A version mismatch earlier in the request is reported first, as each operation is planned in request order.
    await assert.rejects(drive.write({ operations: [{ op: 'update', fileId: plain.fileId, version: globalThis.crypto.randomUUID(), content: 'x' },
        { op: 'delete', fileId: locked.fileId }] }), { code: 'FILE_CHANGED' });
    assert.equal(mutations(), before);
    assert.equal(await drive.read({ path: '/new.md' }), null);
    assert.equal(await drive.read({ path: '/other.md' }), null);
    assert.equal((await drive.read({ fileId: plain.fileId })).content, 'Plain text.');
    assert.equal(original(locked.fileId).body, 'Locked text.');
});

test('overrideReadOnly lets a host change, move, append to, clear and delete a read-only file; readOnly is kept unless set to false', async () => {
    const { fixture, drive, original, locked, plain } = await setup();
    const replaced = await drive.write({ op: 'update', fileId: locked.fileId, content: 'Shipped text v2.' }, override);
    assert.equal(replaced.readOnly, true);
    assert.equal(original(locked.fileId).readOnly, true);
    // A move patches the original, which keeps its readOnly field.
    let start = fixture.calls.length;
    const moved = await drive.write({ op: 'update', fileId: locked.fileId, newPath: '/skills/locked.md' }, override);
    assert(fixture.calls.slice(start).some(call => call.kind === 'update'), 'a move is a patch');
    assert.equal(moved.readOnly, true);
    assert.equal(original(locked.fileId).readOnly, true);
    const appended = await drive.write({ op: 'append', path: '/skills/locked.md', content: 'Appended.' }, override);
    assert.equal(appended.readOnly, true);
    assert.equal((await drive.read({ fileId: locked.fileId })).content, 'Shipped text v2.\n\nAppended.\n');
    // Setting readOnly: true again changes nothing, so modifiedAt stays even with a later time.
    const later = time => new Date(Date.parse(appended.modifiedAt) + time).toISOString();
    const same = await drive.write({ op: 'update', fileId: locked.fileId, readOnly: true, time: new Date(later(60_000)) }, override);
    assert.equal(same.modifiedAt, appended.modifiedAt);
    assert.notEqual(same.version, appended.version);
    // Clearing the attribute is a change of the file, patched like a move: the original stores readOnly: false.
    start = fixture.calls.length;
    const cleared = await drive.write({ op: 'update', fileId: locked.fileId, readOnly: false, by: { agent: 'host' }, time: new Date(later(120_000)) }, override);
    assert(fixture.calls.slice(start).some(call => call.kind === 'update'), 'clearing is a patch');
    assert.equal(Object.hasOwn(cleared, 'readOnly'), false);
    assert.equal(original(locked.fileId).readOnly, false);
    assert.deepEqual(cleared.modifiedBy, { agent: 'host' });
    // The call's time, which the write passes explicitly so the assertion does not depend on the clock.
    assert.equal(cleared.modifiedAt, later(120_000));
    assert.notEqual(cleared.version, same.version);
    assert.equal((await drive.write({ op: 'append', fileId: locked.fileId, content: 'Now writable.' })).readOnly, undefined);
    // A full rewrite stores the field only when it is true.
    assert.equal(Object.hasOwn(original(locked.fileId), 'readOnly'), false);
    // An update makes a writable file read-only without the override, and the override deletes it.
    const made = await drive.write({ op: 'update', fileId: plain.fileId, readOnly: true });
    assert.equal(made.readOnly, true);
    assert.equal((await drive.read({ fileId: plain.fileId })).content, 'Plain text.');
    await assert.rejects(drive.write({ op: 'delete', fileId: plain.fileId }), { code: 'FILE_READ_ONLY' });
    assert.deepEqual(await drive.write({ op: 'delete', fileId: plain.fileId }, override), { fileId: plain.fileId });
    assert.equal(await drive.read({ fileId: plain.fileId }), null);
    // The override changes nothing for writable files or a batch of them.
    const results = await drive.write({ operations: [{ op: 'create', path: '/a.md', content: 'A' }, { op: 'update', fileId: locked.fileId, content: 'B' }] }, override);
    assert.equal(results.length, 2);
});

test('setting or clearing only readOnly keeps the chunk IDs and generation, and still sets a new version', async () => {
    const { fixture, drive, docs, original, plain } = await setup();
    const chunkIds = () => [...docs().values()].filter(doc => doc.kind === 'chunk' && doc.fileId === plain.fileId).map(doc => doc.id).sort();
    const ids = chunkIds(), generation = original(plain.fileId).generation;
    assert(ids.length > 0);
    let version = plain.version;
    for (const [readOnly, options] of [[true, {}], [false, override], [true, {}]]) {
        const start = fixture.calls.length;
        const result = await drive.write({ op: 'update', fileId: plain.fileId, readOnly }, options);
        assert(!fixture.calls.slice(start).some(call => call.kind === 'upsert'), 'no chunk or original is rewritten');
        assert.deepEqual([chunkIds(), original(plain.fileId).generation, original(plain.fileId).readOnly], [ids, generation, readOnly]);
        assert.notEqual(result.version, version);
        version = result.version;
        assert.equal((await drive.read({ fileId: plain.fileId })).readOnly, readOnly || undefined);
    }
});

test('a read-only file whose chunks are missing is chunked again on a move and keeps readOnly', async () => {
    const { drive, docs, original, locked } = await setup();
    for (const [id, doc] of docs()) if (doc.kind === 'chunk' && doc.fileId === locked.fileId) docs().delete(id);
    const moved = await drive.write({ op: 'update', fileId: locked.fileId, newPath: '/moved.md' }, override);
    assert.equal(moved.readOnly, true);
    assert.equal(original(locked.fileId).readOnly, true);
    assert([...docs().values()].some(doc => doc.kind === 'chunk' && doc.fileId === locked.fileId));
});

test('readOnly and overrideReadOnly are validated before any storage request', async () => {
    const { fixture, drive, locked } = await setup();
    const start = fixture.calls.length;
    for (const [request, options] of [
        [{ op: 'create', path: '/x.md', content: 'x', readOnly: 'true' }],
        [{ op: 'create', path: '/x.md', content: 'x', readOnly: null }],
        [{ op: 'update', fileId: locked.fileId, readOnly: 1 }],
        [{ op: 'append', fileId: locked.fileId, content: 'x', readOnly: true }],
        [{ op: 'append', path: '/x.md', content: 'x', readOnly: true }],
        [{ op: 'delete', fileId: locked.fileId, readOnly: false }],
        [{ op: 'delete', fileId: locked.fileId }, { overrideReadOnly: 'yes' }],
        [{ op: 'delete', fileId: locked.fileId }, { overrideReadOnly: true, force: true }],
        [{ op: 'delete', fileId: locked.fileId, overrideReadOnly: true }],
    ]) await assert.rejects(drive.write(request, options), { code: 'INVALID_INPUT' }, JSON.stringify([request, options]));
    // Other calls take no overrideReadOnly.
    await assert.rejects(drive.read({ fileId: locked.fileId }, override), { code: 'INVALID_INPUT' });
    await assert.rejects(drive.rollback({ at: { kind: 'main' }, to: { kind: 'checkpoint', name: 'saved' } }, override), { code: 'INVALID_INPUT' });
    assert.equal(fixture.calls.length, start);
});

test('the file tools take no readOnly or override, report FILE_READ_ONLY, and show readOnly in read, list, search and findText results', async () => {
    const { fixture, drive, locked, plain } = await setup();
    const tools = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['read', 'list', 'search', 'findText', 'write'] });
    const start = fixture.calls.length;
    for (const input of [{ op: 'create', path: '/x.md', content: 'x', readOnly: true }, { op: 'create', path: '/x.md', content: 'x', readOnly: false },
        { op: 'update', fileId: plain.fileId, edits: [{ oldText: 'Plain', newText: 'P' }], readOnly: true },
        { operations: [{ op: 'append', path: '/x.md', content: 'x' }, { op: 'update', fileId: locked.fileId, newPath: '/y.md', readOnly: false }] }])
        await assert.rejects(tools.execute('write', input), { code: 'INVALID_INPUT', message: 'Write operations take no readOnly; omit it.' }, JSON.stringify(input));
    await assert.rejects(tools.execute('write', { op: 'delete', fileId: locked.fileId }, override), { code: 'INVALID_INPUT' });
    assert.equal(fixture.calls.length, start);
    for (const input of [{ op: 'update', fileId: locked.fileId, edits: [{ oldText: 'Locked', newText: 'Open' }] }, { op: 'delete', fileId: locked.fileId },
        { operations: [{ op: 'append', path: '/locked.md', content: 'More.' }, { op: 'create', path: '/z.md', content: 'z' }] }]) {
        const error = await tools.execute('write', input).catch(cause => cause);
        assert.deepEqual(fileToolError(error), { ok: false, error: readOnlyError(locked.fileId, '/locked.md') });
    }
    assert.equal(await drive.read({ path: '/z.md' }), null);
    assert.equal((await tools.execute('read', { fileId: locked.fileId })).readOnly, true);
    assert.equal((await tools.execute('read', { paths: ['/locked.md'] })).files[0].readOnly, true);
    assert.equal((await tools.execute('list', {})).files.find(file => file.fileId === locked.fileId).readOnly, true);
    assert((await tools.execute('search', { query: 'Locked text' })).hits.some(hit => hit.fileId === locked.fileId && hit.readOnly === true));
    assert((await tools.execute('findText', { query: 'locked' })).hits.every(hit => hit.fileId === locked.fileId && hit.readOnly === true));
    // A record adds to the day's journal file by path; if a host made that file read-only, the whole call fails.
    const time = new Date('2026-03-02T10:00:00.000Z');
    await drive.write({ op: 'create', path: '/journal/2026-03-02.md', content: '- 09:00 Earlier.\n', readOnly: true });
    const journal = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['write'], now: () => time });
    await assert.rejects(journal.execute('write', { operations: [{ op: 'record', said: 'Hello there, I moved.' }, { op: 'create', path: '/n.md', content: 'n' }] }),
        { code: 'FILE_READ_ONLY' });
    assert.equal(await drive.read({ path: '/n.md' }), null);
});

test('forks and checkpoints keep readOnly, and a rollback restores it', async () => {
    const { drive, locked } = await setup();
    await drive.checkpoint({ name: 'shipped' });
    await drive.fork({ name: 'draft' });
    const fork = { kind: 'fork', name: 'draft' };
    assert.equal((await drive.read({ at: fork, fileId: locked.fileId })).readOnly, true);
    assert.equal((await drive.read({ at: { kind: 'checkpoint', name: 'shipped' }, fileId: locked.fileId })).readOnly, true);
    assert.equal((await drive.list({ at: fork })).files.find(file => file.fileId === locked.fileId).readOnly, true);
    await assert.rejects(drive.write({ at: fork, op: 'delete', fileId: locked.fileId }), { code: 'FILE_READ_ONLY' });
    // Clearing it on main leaves the fork and the checkpoint read-only, and a rollback restores it on main.
    await drive.write({ op: 'update', fileId: locked.fileId, readOnly: false }, override);
    assert.equal((await drive.read({ fileId: locked.fileId })).readOnly, undefined);
    assert.equal((await drive.read({ at: fork, fileId: locked.fileId })).readOnly, true);
    await drive.rollback({ at: { kind: 'main' }, to: { kind: 'checkpoint', name: 'shipped' } });
    assert.equal((await drive.read({ fileId: locked.fileId })).readOnly, true);
});

test('writes queued in one process see a readOnly that an earlier queued write set', async () => {
    const { drive, other, locked, plain } = await setup();
    // Both calls start before either finishes; the queue runs the host's write first, then the other drive object's append.
    const [made, appended] = await Promise.allSettled([drive.write({ op: 'update', fileId: plain.fileId, readOnly: true }),
        other.write({ op: 'append', fileId: plain.fileId, content: 'Late.' })]);
    assert.equal(made.status, 'fulfilled');
    assert.equal(appended.reason?.code, 'FILE_READ_ONLY');
    assert.equal((await drive.read({ fileId: plain.fileId })).content, 'Plain text.');
    // An append queued before the host clears the attribute still finds the file read-only.
    const [first, cleared] = await Promise.allSettled([other.write({ op: 'append', fileId: locked.fileId, content: 'Early.' }),
        drive.write({ op: 'update', fileId: locked.fileId, readOnly: false }, override)]);
    assert.equal(first.reason?.code, 'FILE_READ_ONLY');
    assert.equal(cleared.status, 'fulfilled');
    // In the other order the append runs first and the file then becomes read-only with the appended text.
    const [appendedFirst, locking] = await Promise.allSettled([other.write({ op: 'append', fileId: locked.fileId, content: 'Early.' }),
        drive.write({ op: 'update', fileId: locked.fileId, readOnly: true })]);
    assert.deepEqual([appendedFirst.status, locking.status], ['fulfilled', 'fulfilled']);
    const file = await drive.read({ fileId: locked.fileId });
    assert.deepEqual([file.content, file.readOnly], ['Locked text.\n\nEarly.\n', true]);
});

test('the restore after a failed first checkpointed write deletes the read-only files it created', async () => {
    const fixture = fileClient();
    const drive = await MemDrive.create({ client: fixture.client, name });
    // The upsert is applied, then its response is lost.
    fixture.afterUpsert = () => { throw new Error('Connection reset'); };
    const error = await drive.write({ op: 'create', path: '/locked.md', content: 'Locked.', readOnly: true, checkpoint: { name: 'one' } }).catch(cause => cause);
    fixture.afterUpsert = undefined;
    assert.equal(error.code, 'CHECKPOINT_WRITE_FAILED');
    assert.deepEqual([error.details.restored, error.details.restoredTo], [true, null]);
    assert.equal(await drive.read({ path: '/locked.md' }), null);
});

test('a docling store clears readOnly on a file whose format it can no longer chunk, since only the original is patched', async () => {
    const fixture = fileClient();
    const chunker = { id: 'synthetic-docling-v1', async chunk() { return [{ text: 'Shipped.', contextualized: 'Heading\nShipped.' }]; } };
    const drive = await MemDrive.create({ client: fixture.client, name, chunking: { strategy: 'docling' }, chunker });
    const file = await drive.write({ op: 'create', path: '/skills/guide.md', content: '# Heading\n\nShipped.\n', readOnly: true });
    // A move keeps the chunks, so a .txt path that Docling cannot chunk is accepted.
    await drive.write({ op: 'update', fileId: file.fileId, newPath: '/skills/guide.txt' }, override);
    await assert.rejects(drive.write({ op: 'update', fileId: file.fileId, content: 'Changed.' }, override), { code: 'UNSUPPORTED_FORMAT' });
    const cleared = await drive.write({ op: 'update', fileId: file.fileId, readOnly: false }, override);
    assert.equal(Object.hasOwn(cleared, 'readOnly'), false);
    const set = await drive.write({ op: 'update', fileId: file.fileId, readOnly: true });
    assert.equal(set.readOnly, true);
});
