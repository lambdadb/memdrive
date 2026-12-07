import assert from 'node:assert/strict';
import test from 'node:test';
import { MemDrive, MemDriveError, createFileTools, fileToolError, fileToolGuideTopics, getFileToolDefinitions } from '@functional-systems/memdrive';
import { fileClient } from './helpers/file-client.mjs';

const name = 'version-store';
const mutationKinds = new Set(['upsert', 'update', 'delete', 'tag-create', 'tag-delete', 'alias-create', 'alias-retarget', 'branch-rollback']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const changed = { code: 'FILE_CHANGED', message: 'The file changed after the version you read. Read it again and apply your change to its current content.' };
const changedDelete = { code: 'FILE_CHANGED', message: 'The file changed after the version you read. Read it again and decide again whether to delete it.' };
const required = 'VERSION_REQUIRED';

async function setup(options = {}) {
    const fixture = fileClient();
    const drive = await MemDrive.create({ client: fixture.client, name, ...options });
    const mutations = () => fixture.calls.filter(call => mutationKinds.has(call.kind)).length;
    const original = fileId => fixture.collections.get(name).branches.get('main').docs.get(`file:${fileId}`);
    // A second drive object of the same store shares the branch queues, as another agent of one server would.
    const other = await MemDrive.open({ client: { ...fixture.client }, name });
    return { fixture, drive, other, mutations, original };
}

/** Two agents of one host: separate tool instances on one drive, or on two drive objects of the same store. */
async function agents(options) {
    const context = await setup(options);
    const tools = ['read', 'list', 'search', 'findText', 'write'];
    return { ...context, a: createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive: context.drive, tools }), b: createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive: context.other, tools }) };
}

test('whole reads and writes return the stored revision as version; pages, listings and search hits do not', async () => {
    const { fixture, drive, original } = await setup();
    const file = await drive.write({ op: 'create', path: '/notes/a.md', content: 'alpha\nbeta\n' });
    assert.match(file.version, uuid);
    assert.equal(original(file.fileId).revision, file.version);
    // By fileId, by path and in a batch: each read returns the stored revision with one native request, as before.
    const start = fixture.calls.length;
    assert.equal((await drive.read({ fileId: file.fileId })).version, file.version);
    assert.equal((await drive.read({ path: file.path })).version, file.version);
    assert.deepEqual((await drive.read({ paths: [file.path] })).map(entry => entry.version), [file.version]);
    assert.deepEqual(fixture.calls.slice(start).map(call => call.kind), ['fetch', 'query', 'query']);
    assert.equal(Object.hasOwn(await drive.read({ fileId: file.fileId, startLine: 1 }), 'version'), false, 'a range page has no version');
    assert.equal(Object.hasOwn((await drive.list()).files[0], 'version'), false);
    assert.equal(Object.hasOwn((await drive.search({ query: 'alpha' })).hits[0], 'version'), false);
    assert.equal(Object.hasOwn((await drive.findText({ query: 'beta' })).hits[0], 'version'), false);
    // Every write stores a new version, also an append and an update that changes nothing.
    const appended = await drive.write({ op: 'append', fileId: file.fileId, content: 'gamma' });
    const same = await drive.write({ op: 'update', fileId: file.fileId, content: 'alpha\nbeta\ngamma' });
    assert.equal(new Set([file.version, appended.version, same.version]).size, 3);
    assert.equal((await drive.read({ fileId: file.fileId })).version, same.version);
    // A missing stored revision is invalid data, not a file without a version.
    delete original(file.fileId).revision;
    await assert.rejects(drive.read({ fileId: file.fileId }), { code: 'INVALID_RESULT' });
});

test('beforeWrite receives exact originals in the order of the request\'s operations with the revisions the write stores', async () => {
    const { fixture, drive, mutations, original } = await setup();
    const [edited, appended, moved, rechunked, deleted] = await drive.write({ operations: [
        { op: 'create', path: '/edit.md', content: 'a  \r\nb\r\n' },
        { op: 'create', path: '/append.md', content: 'a\r\n\r\n' },
        { op: 'create', path: '/move.md', content: 'move\n' },
        { op: 'create', path: '/unindexed.md', content: 'rechunk\n' },
        { op: 'create', path: '/delete.md', content: '\t\n' },
    ] });
    delete original(deleted.fileId).revision;
    const docs = fixture.collections.get(name).branches.get('main').docs;
    for (const [id, doc] of docs) if (doc.kind === 'chunk' && doc.fileId === rechunked.fileId) docs.delete(id);

    const atStart = mutations();
    const observations = [];
    const absentId = globalThis.crypto.randomUUID();
    const result = await drive.write({ operations: [
        { op: 'update', fileId: edited.fileId, edits: [{ oldText: 'a', newText: 'A' }, { oldText: 'b', newText: 'B' }] },
        { op: 'append', path: '/new.md', content: '\r\nblock  ' },
        { op: 'create', path: '/empty.md', content: '' },
        { op: 'update', fileId: moved.fileId, newPath: '/moved.md' },
        { op: 'append', path: '/append.md', content: 'block' },
        { op: 'update', fileId: rechunked.fileId, newPath: '/reindexed.md' },
        { op: 'delete', fileId: deleted.fileId },
        { op: 'delete', fileId: absentId },
    ] }, { beforeWrite: async files => {
        observations.push(files);
        await Promise.resolve();
        assert.equal(mutations(), atStart);
    } });
    const after = (index, content) => ({ content, version: result[index].version });
    assert.deepEqual(observations, [[
        { fileId: edited.fileId, before: { content: 'a  \r\nb\r\n', version: edited.version }, after: after(0, 'A  \r\nB\r\n') },
        { fileId: result[1].fileId, before: null, after: after(1, 'block\n') },
        { fileId: result[2].fileId, before: null, after: after(2, '') },
        { fileId: moved.fileId, before: { content: 'move\n', version: moved.version }, after: after(3, 'move\n') },
        { fileId: appended.fileId, before: { content: 'a\r\n\r\n', version: appended.version }, after: after(4, 'a\n\nblock\n') },
        { fileId: rechunked.fileId, before: { content: 'rechunk\n', version: rechunked.version }, after: after(5, 'rechunk\n') },
        { fileId: deleted.fileId, before: { content: '\t\n', version: null }, after: null },
    ]]);
    for (const { fileId, after: planned } of observations[0]) {
        const actual = await drive.read({ fileId });
        assert.deepEqual(actual && { content: actual.content, version: actual.version }, planned);
    }
    const empty = [];
    await drive.write({ op: 'delete', fileId: absentId }, { beforeWrite: files => { empty.push(files); } });
    assert.deepEqual(empty, [[]]);
});

test('a write stores the plan beforeWrite was given when another process replaces the original during the callback, except a move', async () => {
    const { drive, original } = await setup();
    const file = await drive.write({ op: 'create', path: '/plan.md', content: 'one' });
    let shown;
    // Another process replaces the original while the host checks the plan.
    const beforeWrite = ([planned]) => {
        shown = planned.after;
        Object.assign(original(file.fileId), { body: 'other', revision: globalThis.crypto.randomUUID() });
    };
    const result = await drive.write({ op: 'append', fileId: file.fileId, content: 'two' }, { beforeWrite });
    assert.deepEqual(shown, { content: 'one\n\ntwo\n', version: result.version });
    let stored = await drive.read({ fileId: file.fileId });
    assert.deepEqual({ content: stored.content, version: stored.version }, shown);
    // A move patches only the path and version of the stored original, so the other process's text stays.
    const moved = await drive.write({ op: 'update', fileId: file.fileId, newPath: '/moved.md' }, { beforeWrite });
    assert.deepEqual(shown, { content: 'one\n\ntwo\n', version: moved.version });
    stored = await drive.read({ fileId: file.fileId });
    assert.deepEqual({ content: stored.content, version: stored.version }, { content: 'other', version: moved.version });
});

test('beforeWrite reaches a file tool write only through the drive the host passes; rollback takes only signal', async () => {
    const { drive, fixture } = await setup();
    const planned = [];
    const beforeWrite = files => { planned.push(files.map(file => file.after.content)); };
    const start = fixture.calls.length;
    await assert.rejects(createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['write'] }).execute('write', { op: 'create', path: '/a.md', content: 'a' }, { beforeWrite }),
        { code: 'INVALID_INPUT' });
    await assert.rejects(drive.rollback({ at: { kind: 'main' }, to: { kind: 'checkpoint', name: 'saved' } }, { beforeWrite }), { code: 'INVALID_INPUT' });
    assert.equal(fixture.calls.length, start);
    const tools = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive: { ...drive, write: (request, options) => drive.write(request, { ...options, beforeWrite }) }, tools: ['write'] });
    await tools.execute('write', { op: 'create', path: '/b.md', content: 'b' });
    assert.deepEqual(planned, [['b']]);
});

test('a rejecting beforeWrite aborts a checkpointed write before any mutation and preserves the host error', async () => {
    const { drive, fixture, mutations } = await setup();
    const { result: kept } = await drive.write({ op: 'create', path: '/kept.md', content: 'kept', checkpoint: { name: 'first' } });
    const refusal = new MemDriveError('QUOTA_REFUSED', 'Quota refused.');
    refusal.status = 404; // A host error does not go through native 404 lookup.
    const before = mutations();
    let invoked = 0;
    const options = { async beforeWrite() { invoked++; throw refusal; } };
    await assert.rejects(drive.write({ op: 'create', path: '/kept.md', content: 'collision' }, options), { code: 'PATH_EXISTS' });
    assert.equal(invoked, 0);
    const start = fixture.calls.length;
    const request = { checkpoint: { name: 'second' }, operations: [
        { op: 'update', fileId: kept.fileId, content: 'updated' },
        { op: 'create', path: '/new.md', content: 'new' },
    ] };
    await assert.rejects(drive.write(request, options), cause => cause === refusal);
    assert.equal(invoked, 1);
    assert.equal(mutations(), before);
    assert.deepEqual(fixture.calls.slice(start).map(call => call.kind), ['fetch', 'query']);
    assert.equal((await drive.read({ fileId: kept.fileId })).content, 'kept');
    assert.equal(await drive.read({ path: '/new.md' }), null);
    assert.equal((await drive.write(request)).checkpoint.at.name, 'second');
});

test('update and delete with a current version apply; with an earlier one they fail with FILE_CHANGED before any mutation', async () => {
    const { drive, other, mutations } = await setup();
    const file = await drive.write({ op: 'create', path: '/a.md', content: 'one two' });
    const read = await drive.read({ fileId: file.fileId });
    // Another drive object of the store changes the file after the read.
    const theirs = await other.write({ op: 'append', fileId: file.fileId, content: 'three' });
    const before = mutations();
    for (const operation of [{ content: 'mine' }, { edits: [{ oldText: 'one', newText: 'uno' }] }, { metadata: {} }, { newPath: '/b.md' }]) {
        const error = await drive.write({ op: 'update', fileId: file.fileId, version: read.version, ...operation }).catch(cause => cause);
        assert.deepEqual([error.code, error.message, error.details], [changed.code, changed.message, { fileId: file.fileId, path: '/a.md' }]);
        assert(!JSON.stringify(error.details).includes(theirs.version), 'the error does not hand back the current version');
    }
    await assert.rejects(drive.write({ op: 'delete', fileId: file.fileId, version: read.version }), changedDelete);
    assert.equal(mutations(), before);
    assert.equal((await drive.read({ fileId: file.fileId })).content, 'one two\n\nthree\n');
    // An edit whose oldText still matches is checked against the version too, and applies with the current one.
    const edited = await drive.write({ op: 'update', fileId: file.fileId, version: theirs.version, edits: [{ oldText: 'one', newText: 'uno' }] });
    const moved = await drive.write({ op: 'update', fileId: file.fileId, version: edited.version, newPath: '/b.md' });
    assert.equal((await drive.read({ path: '/b.md' })).content, 'uno two\n\nthree\n');
    assert.deepEqual(await drive.write({ op: 'delete', fileId: file.fileId, version: moved.version }), { fileId: file.fileId });
    // The requested end state of a delete holds when the file is gone; an update still reports it missing.
    assert.deepEqual(await drive.write({ op: 'delete', fileId: file.fileId, version: moved.version }), { fileId: file.fileId });
    await assert.rejects(drive.write({ op: 'update', fileId: file.fileId, version: moved.version, content: 'x' }), { code: 'FILE_NOT_FOUND' });
});

test('a version is validated like a fileId and accepted only on update and delete', async () => {
    const { fixture, drive } = await setup();
    const file = await drive.write({ op: 'create', path: '/a.md', content: 'text' });
    const start = fixture.calls.length;
    const page = await drive.read({ fileId: file.fileId, maxChars: 10 });
    const invalid = [
        { op: 'update', fileId: file.fileId, version: page.revision, content: 'x' }, // a page fingerprint is not a version
        { op: 'update', fileId: file.fileId, version: file.version.toUpperCase(), content: 'x' },
        { op: 'update', fileId: file.fileId, version: null, content: 'x' },
        { op: 'delete', fileId: file.fileId, version: 7 },
        { op: 'delete', fileId: file.fileId, version: file.version, newPath: '/b.md' },
        { op: 'append', fileId: file.fileId, version: file.version, content: 'x' },
        { op: 'create', path: '/b.md', version: file.version, content: 'x' },
    ];
    for (const operation of invalid) await assert.rejects(drive.write(operation), { code: 'INVALID_INPUT' }, JSON.stringify(operation));
    assert.deepEqual(fixture.calls.slice(start).map(call => call.kind), ['fetch']);
});

test('a batch with one earlier version writes nothing, and a checkpointed write fails before its checkpoint', async () => {
    const { fixture, drive, mutations } = await setup();
    const [a, b] = await drive.write({ operations: [{ op: 'create', path: '/a.md', content: 'A' }, { op: 'create', path: '/b.md', content: 'B' }] });
    await drive.checkpoint({ name: 'setup' });
    const later = await drive.write({ op: 'append', fileId: b.fileId, content: 'B2' });
    const before = mutations();
    await assert.rejects(drive.write({ operations: [{ op: 'create', path: '/c.md', content: 'C' }, { op: 'update', fileId: a.fileId, version: a.version, content: 'A2' },
        { op: 'update', fileId: b.fileId, version: b.version, content: 'B3' }] }), changed);
    const tags = fixture.collections.get(name).tags.size;
    await assert.rejects(drive.write({ op: 'delete', fileId: b.fileId, version: b.version, checkpoint: { name: 'turn-1' } }), changedDelete);
    assert.deepEqual([mutations(), fixture.collections.get(name).tags.size], [before, tags]);
    assert.deepEqual((await drive.describe()).latestCheckpoint, { at: { kind: 'checkpoint', name: 'setup' } });
    assert.equal(await drive.read({ path: '/c.md' }), null);
    assert.deepEqual((await drive.read({ paths: ['/a.md', '/b.md'] })).map(file => file.content), ['A', 'B\n\nB2\n']);
    const { result } = await drive.write({ op: 'update', fileId: b.fileId, version: later.version, content: 'B3', checkpoint: { name: 'turn-2' } });
    assert.equal((await drive.read({ at: { kind: 'checkpoint', name: 'turn-2' }, fileId: b.fileId })).version, result.version);
});

test('a write queued before the versioned one in the same process is detected, and a rollback restores the earlier version', async () => {
    const { drive, other } = await setup();
    const file = await drive.write({ op: 'create', path: '/journal.md', content: 'first' });
    await drive.checkpoint({ name: 'before' });
    const read = await drive.read({ fileId: file.fileId });
    // Both calls start before either finishes; the queue runs the other agent's append first.
    const [appended, replaced] = await Promise.allSettled([other.write({ op: 'append', fileId: file.fileId, content: 'second' }),
        drive.write({ op: 'update', fileId: file.fileId, version: read.version, content: 'first, revised' })]);
    assert.equal(appended.status, 'fulfilled');
    assert.equal(replaced.reason.code, 'FILE_CHANGED');
    assert.equal((await drive.read({ fileId: file.fileId })).content, 'first\n\nsecond\n');
    // Rolling back restores the stored revision with the document, so a version read before the rolled-back write applies again.
    await drive.rollback({ at: { kind: 'main' }, to: { kind: 'checkpoint', name: 'before' } });
    await assert.rejects(drive.write({ op: 'update', fileId: file.fileId, version: appended.value.version, content: 'x' }), changed);
    const revised = await drive.write({ op: 'update', fileId: file.fileId, version: read.version, content: 'first, revised' });
    assert.equal((await drive.read({ fileId: file.fileId })).version, revised.version);
});

test('a version adds no storage request to any write', async () => {
    const run = async withVersion => {
        const { fixture, drive } = await setup();
        const [a, b, c] = await drive.write({ operations: ['/a.md', '/b.md', '/c.md'].map(path => ({ op: 'create', path, content: `${path} text` })) });
        const start = fixture.calls.length;
        const version = file => withVersion ? { version: file.version } : {};
        const r1 = await drive.write({ op: 'update', fileId: a.fileId, ...version(a), content: 'replaced' });
        const r2 = await drive.write({ op: 'update', fileId: r1.fileId, ...version(r1), edits: [{ oldText: 'replaced', newText: 'edited' }] });
        const r3 = await drive.write({ op: 'update', fileId: r2.fileId, ...version(r2), newPath: '/moved.md' });
        await drive.write({ operations: [{ op: 'update', fileId: r3.fileId, ...version(r3), metadata: {} }, { op: 'delete', fileId: b.fileId, ...version(b) }] });
        await drive.write({ op: 'delete', fileId: c.fileId, ...version(c), checkpoint: { name: 'turn-1' } });
        return fixture.calls.slice(start).map(call => call.kind);
    };
    assert.deepEqual(await run(true), await run(false));
});

test('the write tool refuses a full-content update without a version before any storage request', async () => {
    const { fixture, drive } = await setup();
    const tools = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['read', 'write'], checkpoint: () => { throw new Error('the hook does not run'); } });
    const file = await drive.write({ op: 'create', path: '/a.md', content: 'A' });
    const start = fixture.calls.length;
    for (const input of [{ op: 'update', fileId: file.fileId, content: 'B' },
        { operations: [{ op: 'create', path: '/b.md', content: 'B' }, { op: 'update', fileId: file.fileId, newPath: '/c.md', content: '' }] }]) {
        const error = await tools.execute('write', input).catch(cause => cause);
        assert.deepEqual(fileToolError(error), { ok: false, error: { code: required,
            message: 'Replacing a file\'s whole content requires the version from a read that returned all of it. Read the whole file first, or change it with exact edits or append.',
            details: { fileId: file.fileId } } });
    }
    // Invalid input reports INVALID_INPUT first, as the SDK would, still without a storage request.
    for (const input of [{ op: 'update', fileId: 'not-a-uuid', content: 'x' }, { op: 'update', fileId: file.fileId, content: 'x', edits: [{ oldText: 'A', newText: 'B' }] },
        { operations: [{ op: 'update', fileId: file.fileId, content: 'x', newPath: 'relative.md' }] }])
        await assert.rejects(tools.execute('write', input), { code: 'INVALID_INPUT' }, JSON.stringify(input));
    assert.equal(fixture.calls.length, start);
    // Edits, moves, metadata, appends and deletes need no version.
    const plain = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['write'] });
    const results = await plain.execute('write', { operations: [{ op: 'update', fileId: file.fileId, edits: [{ oldText: 'A', newText: 'A1' }], newPath: '/d.md', metadata: {} },
        { op: 'append', path: '/e.md', content: 'E' }] });
    assert.equal(results.length, 2);
    assert.deepEqual(await plain.execute('write', { op: 'delete', fileId: file.fileId }), { fileId: file.fileId });
});

test('tool write results carry a version only for creates and full-content updates, so versions chain without rereading', async () => {
    const { drive } = await setup();
    const tools = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['write'] });
    const created = await tools.execute('write', { op: 'create', path: '/a.md', content: 'one' });
    const first = await tools.execute('write', { op: 'update', fileId: created.fileId, version: created.version, content: 'two' });
    const second = await tools.execute('write', { op: 'update', fileId: created.fileId, version: first.version, content: 'three', newPath: '/b.md' });
    assert.deepEqual([created, first, second].map(result => uuid.test(result.version)), [true, true, true]);
    assert.equal((await drive.read({ fileId: created.fileId })).content, 'three');
    const results = await tools.execute('write', { operations: [
        { op: 'append', fileId: created.fileId, content: 'four' },
        { op: 'append', path: '/new.md', content: 'created by an append' },
        { op: 'create', path: '/c.md', content: 'C' },
    ] });
    assert.deepEqual(results.map(result => Object.hasOwn(result, 'version')), [false, false, true]);
    for (const operation of [{ edits: [{ oldText: 'three', newText: '3' }] }, { newPath: '/d.md' }, { metadata: {} }])
        assert.equal(Object.hasOwn(await tools.execute('write', { op: 'update', fileId: created.fileId, ...operation }), 'version'), false);
    // The SDK result of the same writes carries the version.
    assert.match((await drive.write({ op: 'append', fileId: created.fileId, content: 'five' })).version, uuid);
    // A checkpointed tool write filters its result the same way.
    let turn = 0;
    const saved = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['write'], checkpoint: () => ({ name: `turn-${++turn}` }) });
    assert.equal(Object.hasOwn(await saved.execute('write', { op: 'append', fileId: created.fileId, content: 'six' }), 'version'), false);
    assert.match((await saved.execute('write', { op: 'create', path: '/e.md', content: 'E' })).version, uuid);
});

test('a read tool page never carries a version: ranged, cut by the limit or first in a batch', async () => {
    const { drive } = await setup();
    const long = Array.from({ length: 400 }, (_, index) => `line ${index + 1} of a long file\n`).join('');
    const [small, large] = await drive.write({ operations: [{ op: 'create', path: '/small.md', content: 'a\nb\n' }, { op: 'create', path: '/large.md', content: long }] });
    const tools = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['read'], resultLimit: 4000 });
    const whole = await tools.execute('read', { path: '/small.md' });
    assert.equal(whole.version, small.version);
    const batch = await tools.execute('read', { paths: ['/small.md', '/large.md'] });
    assert.deepEqual([batch.files[0].version, batch.unread], [small.version, ['/large.md']]);
    const pages = [await tools.execute('read', { path: '/small.md', startLine: 1, endLine: 3 }), await tools.execute('read', { path: '/large.md' }),
        (await tools.execute('read', { paths: ['/large.md', '/small.md'] })).files[0]];
    // Following next to the end of the file yields no version either.
    let page = pages[1];
    while (page.next) pages.push(page = await tools.execute('read', page.next));
    assert(pages.length > 4 && pages.every(item => item.range && !Object.hasOwn(item, 'version')));
    assert.equal(large.version, (await drive.read({ path: '/large.md' })).version);
});

test('a file over the result limit cannot be replaced whole through the tools but can be edited', async () => {
    const { fixture, drive, mutations } = await setup();
    const statuses = Array.from({ length: 60 }, (_, index) => `## Item ${index + 1}\nStatus: ${index === 41 ? 'open' : 'closed'}\n`).join('');
    const file = await drive.write({ op: 'create', path: '/items.md', content: statuses });
    const tools = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['read', 'write'], resultLimit: 600 });
    let page = await tools.execute('read', { path: '/items.md' }), text = page.content;
    assert.match(page.notice, /Call read with next for the rest; change this file with edits or append, not by replacing all its content\.$/);
    while (page.next) text += (page = await tools.execute('read', page.next)).content;
    assert.equal(text, statuses);
    const before = mutations();
    await assert.rejects(tools.execute('write', { op: 'update', fileId: file.fileId, content: text.replace('Status: open', 'Status: done') }), { code: required });
    assert.equal(mutations(), before);
    await tools.execute('write', { op: 'update', fileId: file.fileId, edits: [{ oldText: 'Status: open', newText: 'Status: done' }] });
    assert.equal((await drive.read({ fileId: file.fileId })).content, statuses.replace('Status: open', 'Status: done'));
    assert(fixture.calls.length > before);
});

test('two agents in one process: a full replacement after another agent changed the file fails and keeps that change', async () => {
    const seed = '# FAQ\n\nRetention is 30 days.\n';
    // Each concurrent change, made by agent B through its own tools on another drive object, between A's read and A's replacement.
    const changes = {
        update: (b, file) => b.execute('write', { op: 'update', fileId: file.fileId, version: file.version, content: seed.replace('30', '14') }),
        edits: (b, file) => b.execute('write', { op: 'update', fileId: file.fileId, edits: [{ oldText: '30', newText: '14' }] }),
        append: (b, file) => b.execute('write', { op: 'append', fileId: file.fileId, content: 'Contact: help@example.test' }),
        metadata: (b, file) => b.execute('write', { op: 'update', fileId: file.fileId, metadata: { topic: 'support' } }),
        move: (b, file) => b.execute('write', { op: 'update', fileId: file.fileId, newPath: '/support/faq.md' }),
    };
    for (const [kind, change] of Object.entries(changes)) {
        const { a, b, drive } = await agents({ metadataSchema: { topic: { type: 'string' } } });
        const created = await drive.write({ op: 'create', path: '/faq.md', content: seed });
        const read = await a.execute('read', { fileId: created.fileId });
        await change(b, await b.execute('read', { fileId: created.fileId }));
        const theirs = await drive.read({ fileId: created.fileId });
        const error = await a.execute('write', { op: 'update', fileId: created.fileId, version: read.version, content: seed.replace('30', '42') }).catch(cause => cause);
        assert.equal(error.code, 'FILE_CHANGED', kind);
        assert.deepEqual(await drive.read({ fileId: created.fileId }), theirs, `${kind} is kept`);
        // Reread and reapply: both changes survive.
        const again = await a.execute('read', { fileId: created.fileId });
        await a.execute('write', { op: 'update', fileId: created.fileId, version: again.version, content: again.content.replace('30', '42') });
        const final = await drive.read({ fileId: created.fileId });
        assert.equal(final.path, theirs.path, kind);
        assert.deepEqual(final.metadata, theirs.metadata, kind);
        if (kind === 'append') assert.equal(final.content, `${seed.replace('30', '42')}\nContact: help@example.test\n`);
    }
    // Another agent's change is kept; after the other agent deleted the file, a replacement reports it missing.
    const { a, b, drive } = await agents();
    const created = await drive.write({ op: 'create', path: '/faq.md', content: seed });
    const read = await a.execute('read', { path: '/faq.md' });
    await b.execute('write', { op: 'append', path: '/faq.md', content: 'Kept.' });
    // The tools take a version on update and delete, not on create or append; exact edits and deletes with an earlier
    // version are refused.
    for (const input of [{ op: 'append', path: '/faq.md', version: read.version, content: 'x' }, { operations: [{ op: 'create', path: '/new.md', content: 'x', version: read.version }] },
        { op: 'create', path: '/new.md', content: 'x', version: read.version }, { operations: [{ op: 'append', fileId: created.fileId, content: 'x', version: read.version }] }])
        await assert.rejects(a.execute('write', input), { code: 'INVALID_INPUT', message: 'Only update and delete take a version; omit version from other operations.' });
    await assert.rejects(a.execute('write', { op: 'delete', fileId: created.fileId, version: read.version }), changedDelete);
    await assert.rejects(a.execute('write', { op: 'update', fileId: created.fileId, version: read.version, edits: [{ oldText: 'Kept.', newText: 'Gone.' }] }), changed);
    assert.equal((await drive.read({ path: '/faq.md' })).content, `${seed}\nKept.\n`);
    await b.execute('write', { op: 'delete', fileId: created.fileId });
    await assert.rejects(a.execute('write', { op: 'update', fileId: created.fileId, version: read.version, content: 'x' }), { code: 'FILE_NOT_FOUND' });
});

test('the tools delete with an optional version: a matching one deletes, a stale one fails with FILE_CHANGED and keeps the whole batch', async () => {
    const drive = await MemDrive.create({ client: fileClient().client, name: 'delete-version' });
    const tools = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['read', 'write'] });
    const [a, b] = await drive.write({ operations: [{ op: 'create', path: '/a.md', content: 'Status: obsolete.' }, { op: 'create', path: '/b.md', content: 'Status: obsolete.' }] });
    const { files: [readA, readB] } = await tools.execute('read', { paths: ['/a.md', '/b.md'] });
    // Another writer changes /b.md after the read: a batch that deletes both with their versions fails and deletes neither.
    await drive.write({ op: 'update', fileId: b.fileId, version: readB.version, content: 'Status: current.' });
    await assert.rejects(tools.execute('write', { operations: [{ op: 'delete', fileId: a.fileId, version: readA.version }, { op: 'delete', fileId: b.fileId, version: readB.version }] }),
        { ...changedDelete, details: { fileId: b.fileId, path: '/b.md' } });
    assert.deepEqual((await drive.list({})).files.map(file => file.path), ['/a.md', '/b.md']);
    // The single-operation form with the matching version deletes; later, a batch deletes /b.md without a version.
    assert.deepEqual(await tools.execute('write', { op: 'delete', fileId: a.fileId, version: readA.version }), { fileId: a.fileId });
    // An absent file has no version to compare, so deleting it again with the same version succeeds, as in the SDK.
    assert.deepEqual(await tools.execute('write', { op: 'delete', fileId: a.fileId, version: readA.version }), { fileId: a.fileId });
    assert.deepEqual(await tools.execute('write', { operations: [{ op: 'delete', fileId: b.fileId }] }), [{ fileId: b.fileId }]);
    assert.deepEqual((await drive.list({})).files, []);
});

test('a batch with an invalid update, delete or append item fails with INVALID_INPUT before VERSION_REQUIRED for a sibling replacement', async () => {
    const drive = await MemDrive.create({ client: fileClient().client, name: 'version-order' });
    const tools = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['write'] });
    const [a, b] = await drive.write({ operations: [{ op: 'create', path: '/a.md', content: 'A' }, { op: 'create', path: '/b.md', content: 'B' }] });
    const replacement = { op: 'update', fileId: b.fileId, content: 'x' };
    for (const sibling of [{ op: 'delete', fileId: a.fileId, version: 123 }, { op: 'delete', fileId: 'bad' }, { op: 'append', path: '/a.md', content: '' },
        { op: 'update', fileId: a.fileId }])
        await assert.rejects(tools.execute('write', { operations: [sibling, replacement] }), { code: 'INVALID_INPUT' }, JSON.stringify(sibling));
    // Valid siblings leave VERSION_REQUIRED, which names the replacement.
    await assert.rejects(tools.execute('write', { operations: [{ op: 'delete', fileId: a.fileId }, replacement] }), { code: 'VERSION_REQUIRED', details: { fileId: b.fileId } });
});

test('the tool texts state the version rule; other descriptions do not mention it', () => {
    const managed = Object.fromEntries(getFileToolDefinitions({ tools: ['read', 'list', 'search', 'findText', 'write'] })
        .map(tool => [tool.name, tool]));
    assert.match(managed.write.description, /update, move or delete by fileId\. To replace a file's whole content, or to delete it because of what it says, pass the version from a read that returned all of it; the write then fails with FILE_CHANGED if the file changed since\. Append/);
    assert.match(managed.write.description, /reread on EDIT_CONFLICT, or on FILE_CHANGED, which means the file changed after that read\./);
    // The batch items reference one schema per operation in $defs; a single operation uses the top-level properties.
    const { properties, $defs: { create, update, append, delete: remove } } = managed.write.inputSchema;
    // Update and delete take a version in the tools, and only the single-operation property list says where it comes from.
    assert.deepEqual([properties.version, update.properties.version, remove.properties.version].map(schema => schema.type), ['string', 'string', 'string']);
    assert.equal(update.required.includes('version'), false);
    assert.equal(remove.required.includes('version'), false);
    assert.equal(remove.properties.version.description, 'Optional, from a whole read: the delete then fails with FILE_CHANGED if the file changed after it.');
    assert.equal(Object.hasOwn(create.properties, 'version'), false, 'create has no version');
    assert.equal(JSON.stringify(managed.write.inputSchema).split('the result of your create').length, 2, 'one source description');
    for (const tool of Object.values(managed).filter(tool => tool.name !== 'write'))
        assert.doesNotMatch(tool.description, /version|FILE_CHANGED/, tool.name);
    assert.equal(managed.write.inputSchema.properties.version.description, 'Update or delete: from a whole read or the result of your create or replacement. Required with content.');
    assert.equal(update.properties.version.description, 'Required with content.');
    assert.equal(append.properties.version, undefined);
    assert.match(fileToolGuideTopics.editing.content, /Replacing a file's whole content requires the version/);
    assert.match(fileToolGuideTopics.editing.content, /a delete takes the same version when what the file says decides it\./);
    assert.match(fileToolGuideTopics.editing.content, /Files chosen by where they are need no read; for files chosen by what they say, pass the version from a read that returned the whole file, or delete without one when no read did\./);
    assert.match(fileToolGuideTopics.editing.content, /so read it again and reapply your change, or decide again whether to delete the file\./);
    assert.doesNotMatch(managed.write.description, /after reading the original/);
});
