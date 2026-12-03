import assert from 'node:assert/strict';
import test from 'node:test';
import { MemDrive } from '@functional-systems/memdrive';
import { fileClient, nativeError } from './helpers/file-client.mjs';

const name = 'checkpointed-store';
const main = { kind: 'main' };
const draft = { kind: 'fork', name: 'draft' };
const checkpointAt = label => ({ kind: 'checkpoint', name: label });
const create = (path, content = `Text of ${path}.`) => ({ op: 'create', path, content });
const refKinds = ['tag-create', 'tag-get', 'tag-delete', 'alias-create', 'alias-retarget', 'alias-get', 'alias-delete', 'alias-list', 'branch-rollback'];
const failure = (statusCode, message = 'Injected failure') => Object.assign(new Error(message), statusCode === undefined ? {} : { statusCode });

async function setup() {
    const fixture = fileClient();
    const drive = await MemDrive.create({ client: fixture.client, name });
    const state = () => fixture.collections.get(name);
    const docs = (branch = 'main') => [...state().branches.get(branch).docs].sort(([a], [b]) => a < b ? -1 : 1);
    const tagDocs = label => [...state().tags.get(`checkpoint-${label}`).docs].sort(([a], [b]) => a < b ? -1 : 1);
    const since = start => fixture.calls.slice(start).map(call => call.kind);
    return { fixture, drive, state, docs, tagDocs, since };
}

/** A store whose main has one checkpointed write `one` holding /kept.md. */
async function withLatest() {
    const context = await setup();
    const { result: kept } = await context.drive.write({ ...create('/kept.md', 'Kept.'), checkpoint: { name: 'one' } });
    return { ...context, kept, start: context.fixture.calls.length };
}

test('a plain write sends no checkpoint, alias or rollback requests', async () => {
    const { drive, since } = await setup();
    const file = await drive.write(create('/plain.md'));
    // The same requests as before checkpointed writes existed: destination check, upsert, confirmation.
    assert.deepEqual(since(0).slice(-3), ['query', 'upsert', 'fetch']);
    const start = since(0).length;
    await drive.write({ operations: [{ op: 'update', fileId: file.fileId, content: 'Changed.' }, create('/second.md')] });
    await drive.write({ op: 'delete', fileId: file.fileId });
    assert(!since(start).some(kind => refKinds.includes(kind)));
    assert.equal((await drive.describe()).latestCheckpoint, null);
});

test('a checkpointed write sends the write, one tag creation and one alias retarget, creating the alias only on the first', async () => {
    const { fixture, drive, state, docs, tagDocs, since } = await setup();
    const plainStart = fixture.calls.length;
    await drive.write(create('/plain.md'));
    const plain = since(plainStart);
    let start = fixture.calls.length;
    const first = await drive.write({ ...create('/one.md'), checkpoint: { name: 'one' } });
    assert.deepEqual(since(start), [...plain, 'tag-create', 'alias-retarget', 'alias-create']);
    const { content, ...entry } = await drive.read({ path: '/one.md' });
    assert.equal(content, 'Text of /one.md.');
    assert.deepEqual(first, { result: entry, checkpoint: { at: checkpointAt('one') } });
    start = fixture.calls.length;
    const second = await drive.write({ operations: [create('/two.md'), { op: 'update', fileId: first.result.fileId, content: 'Changed.' }],
        checkpoint: { name: 'two' } });
    assert.equal(second.result.length, 2);
    assert.deepEqual(second.checkpoint, { at: checkpointAt('two') });
    const kinds = since(start);
    assert.deepEqual(kinds.slice(-2), ['tag-create', 'alias-retarget']);
    assert(!kinds.slice(0, -2).some(kind => refKinds.includes(kind)), 'no alias read or other ref request on success');
    const refCalls = fixture.calls.slice(start).filter(call => refKinds.includes(call.kind));
    assert.deepEqual(refCalls, [
        { kind: 'tag-create', request: { tagName: 'checkpoint-two', source: { kind: 'branch', name: 'main' } }, retries: { strategy: 'none' } },
        { kind: 'alias-retarget', name: 'latest-main', target: { kind: 'tag', name: 'checkpoint-two' }, retries: { strategy: 'none' } },
    ]);
    assert.deepEqual(tagDocs('two'), docs());
    assert.equal(state().aliases.get('latest-main').targetName, 'checkpoint-two');
    // describe reads the alias once.
    start = fixture.calls.length;
    assert.deepEqual((await drive.describe()).latestCheckpoint, { at: checkpointAt('two') });
    assert.deepEqual(since(start), ['alias-get']);
    // The alias is not a checkpoint.
    assert.deepEqual((await drive.listCheckpoints()).checkpoints.map(entry => entry.at), [checkpointAt('one'), checkpointAt('two')]);
});

test('checkpointed writes on forks use the fork\'s own alias and describe reports it', async () => {
    const { fixture, drive, state } = await setup();
    await drive.fork({ name: 'draft' });
    await drive.write({ ...create('/main.md'), checkpoint: { name: 'main-one' } });
    await drive.write({ at: draft, ...create('/fork.md'), checkpoint: { name: 'fork-one' } });
    assert.deepEqual([...state().aliases.keys()].sort(), ['latest-fork-draft', 'latest-main']);
    assert.deepEqual((await drive.describe({ at: draft })).latestCheckpoint, { at: checkpointAt('fork-one') });
    assert.deepEqual((await drive.describe({ at: main })).latestCheckpoint, { at: checkpointAt('main-one') });
    // One alias read either way: a fork without checkpointed writes, or a missing fork, reports null.
    await drive.fork({ name: 'other' });
    const start = fixture.calls.length;
    assert.equal((await drive.describe({ at: { kind: 'fork', name: 'other' } })).latestCheckpoint, null);
    assert.equal((await drive.describe({ at: { kind: 'fork', name: 'missing' } })).latestCheckpoint, null);
    assert.deepEqual(fixture.calls.slice(start).map(call => call.kind), ['alias-get', 'alias-get']);
    for (const request of [{ at: checkpointAt('main-one') }, { signal: AbortSignal.abort() }, { at: main, extra: true }, null])
        await assert.rejects(drive.describe(request), { code: 'INVALID_INPUT' });
    // Fork names leave room for the reserved alias within LambdaDB's 52-character ref names.
    await drive.fork({ name: 'x'.repeat(40) });
    await assert.rejects(drive.fork({ name: 'x'.repeat(41) }), { code: 'INVALID_INPUT' });
    await drive.write({ at: { kind: 'fork', name: 'x'.repeat(40) }, ...create('/long.md'), checkpoint: { name: 'long-one' } });
    assert(state().aliases.has(`latest-fork-${'x'.repeat(40)}`));
});

test('invalid checkpointed writes and errors raised before any change send nothing beyond the plain write checks', async () => {
    const { fixture, drive, kept, start } = await withLatest();
    for (const request of [{ at: checkpointAt('one'), ...create('/x.md'), checkpoint: { name: 'cp' } }, { ...create('/x.md'), checkpoint: 'cp-1' },
        { ...create('/x.md'), checkpoint: { name: 'ab' } }, { ...create('/x.md'), checkpoint: { name: 'cp-1', at: main } },
        { operations: [create('/x.md')], checkpoint: { name: 'bad/name' } }])
        await assert.rejects(drive.write(request), { code: 'INVALID_INPUT' });
    assert.equal(fixture.calls.length, start);
    // PATH_EXISTS and EDIT_CONFLICT are raised before the first mutation and are thrown unchanged.
    await assert.rejects(drive.write({ ...create('/kept.md'), checkpoint: { name: 'two' } }), { code: 'PATH_EXISTS' });
    await assert.rejects(drive.write({ op: 'update', fileId: kept.fileId, edits: [{ oldText: 'absent', newText: 'x' }], checkpoint: { name: 'two' } }),
        { code: 'EDIT_CONFLICT' });
    assert(!fixture.calls.slice(start).some(call => refKinds.includes(call.kind)));
});

test('a failed or partial write restores the branch to its latest checkpoint', async () => {
    for (const inject of ['rejected', 'unconfirmed', 'partial']) {
        const { fixture, drive, kept, docs, tagDocs, state, start } = await withLatest();
        let upserts = 0;
        if (inject === 'rejected') fixture.beforeUpsert = () => { throw failure(400); };
        if (inject === 'unconfirmed') fixture.afterUpsert = () => { throw failure(undefined, 'Connection reset'); };
        if (inject === 'partial') fixture.beforeUpsert = () => { if (++upserts === 2) throw failure(503); };
        const error = await drive.write({ operations: [create('/new.md'), { op: 'update', fileId: kept.fileId, content: 'Overwritten.' },
            create('/later.md')], checkpoint: { name: 'two' } }).catch(cause => cause);
        fixture.beforeUpsert = fixture.afterUpsert = undefined;
        assert.equal(error.code, 'CHECKPOINT_WRITE_FAILED', inject);
        assert.equal(error.details.stage, 'write');
        assert.equal(error.details.restored, true);
        assert.deepEqual(error.details.restoredTo, checkpointAt('one'));
        assert.equal(error.details.cause.code, inject === 'rejected' ? 'DATABASE_ERROR' : 'WRITE_UNCONFIRMED');
        if (inject === 'partial') assert.deepEqual(error.details.cause.details.completedFileIds.length, 1);
        assert.deepEqual(docs(), tagDocs('one'));
        assert.equal(state().tags.has('checkpoint-two'), false);
        assert.equal(state().aliases.get('latest-main').targetName, 'checkpoint-one');
        // Restore: one alias read and one rollback; no tag was created, so none is deleted.
        assert.deepEqual(fixture.calls.slice(start).filter(call => refKinds.includes(call.kind)).map(call => call.kind), ['alias-get', 'branch-rollback']);
        assert.equal((await drive.read({ fileId: kept.fileId })).content, 'Kept.');
    }
});

test('an applied write whose checkpoint or alias move fails is rolled back and the new checkpoint removed', async () => {
    const cases = {
        'tag rejected': { hook: 'beforeTagCreate', error: failure(400), stage: 'checkpoint', refs: ['tag-create', 'alias-get', 'branch-rollback'] },
        // An unknown creation outcome is resolved by reading the tag: absent, or created by this call.
        'tag unknown, absent': { hook: 'beforeTagCreate', error: failure(503), stage: 'checkpoint', refs: ['tag-create', 'alias-get', 'branch-rollback', 'tag-get'] },
        'tag unknown, created': { hook: 'afterTagCreate', error: failure(undefined, 'Lost response'), stage: 'checkpoint', refs: ['tag-create', 'alias-get', 'branch-rollback', 'tag-get', 'tag-delete'] },
        'alias rejected': { hook: 'beforeAliasRetarget', error: failure(400), stage: 'alias', refs: ['tag-create', 'alias-retarget', 'alias-get', 'branch-rollback', 'tag-delete'] },
        'alias unknown, not moved': { hook: 'beforeAliasRetarget', error: failure(undefined, 'Lost response'), stage: 'alias', refs: ['tag-create', 'alias-retarget', 'alias-get', 'branch-rollback', 'tag-delete'] },
    };
    for (const [label, { hook, error: injected, stage, refs }] of Object.entries(cases)) {
        const { fixture, drive, docs, tagDocs, state, start } = await withLatest();
        fixture[hook] = () => { throw injected; };
        const error = await drive.write({ ...create('/new.md'), checkpoint: { name: 'two' } }).catch(cause => cause);
        fixture[hook] = undefined;
        assert.equal(error.code, 'CHECKPOINT_WRITE_FAILED', label);
        assert.equal(error.details.stage, stage, label);
        assert.equal(error.details.restored, true);
        assert.deepEqual(error.details.restoredTo, checkpointAt('one'));
        assert.equal(error.cause.cause, injected);
        assert.deepEqual(docs(), tagDocs('one'), label);
        assert.equal(state().tags.has('checkpoint-two'), false, label);
        assert.equal(state().aliases.get('latest-main').targetName, 'checkpoint-one');
        assert.deepEqual(fixture.calls.slice(start).filter(call => refKinds.includes(call.kind)).map(call => call.kind), refs, label);
        assert.equal(error.details.checkpointRemoved, refs.includes('tag-delete') ? true : undefined, label);
        if (label === 'tag unknown, absent') assert.equal(error.details.checkpointCreated, false);
    }
});

test('an alias move with a lost response that did happen completes the checkpointed write', async () => {
    const { fixture, drive, state, start } = await withLatest();
    fixture.afterAliasRetarget = () => { throw failure(undefined, 'Lost response'); };
    const written = await drive.write({ ...create('/new.md'), checkpoint: { name: 'two' } });
    assert.deepEqual(written.checkpoint, { at: checkpointAt('two') });
    assert.deepEqual(await drive.read({ path: '/new.md' }), { ...written.result, content: 'Text of /new.md.' });
    assert.equal(state().aliases.get('latest-main').targetName, 'checkpoint-two');
    assert.deepEqual(fixture.calls.slice(start).filter(call => refKinds.includes(call.kind)).map(call => call.kind),
        ['tag-create', 'alias-retarget', 'alias-get']);
});

test('a checkpoint name already in use restores the branch without deleting that checkpoint', async () => {
    const { drive, docs, tagDocs, state } = await withLatest();
    // A checkpoint taken from a checkpoint does not touch main's alias.
    await drive.checkpoint({ at: checkpointAt('one'), name: 'taken' });
    const taken = tagDocs('taken');
    const error = await drive.write({ ...create('/new.md'), checkpoint: { name: 'taken' } }).catch(cause => cause);
    assert.equal(error.code, 'CHECKPOINT_WRITE_FAILED');
    assert.equal(error.details.cause.code, 'CHECKPOINT_CONFLICT');
    assert.equal(error.details.checkpointRemoved, undefined);
    assert.deepEqual(docs(), tagDocs('one'));
    assert.deepEqual(tagDocs('taken'), taken);
    assert.equal(state().aliases.get('latest-main').targetName, 'checkpoint-one');
});

test('an explicit checkpoint of a branch becomes its latest checkpoint, and a failing checkpointed write rolls back to it', async () => {
    const { fixture, drive, docs, tagDocs, state } = await withLatest();
    await drive.fork({ name: 'draft' });
    // Forks and checkpoints of checkpoints leave every alias alone.
    await drive.fork({ at: checkpointAt('one'), name: 'copy' });
    await drive.checkpoint({ at: checkpointAt('one'), name: 'copy-of-one' });
    assert.deepEqual([...state().aliases.keys()], ['latest-main']);
    // A plain write, then an explicit checkpoint: one queue turn creates the tag and moves the alias.
    await drive.write(create('/plain.md', 'Plain.'));
    let start = fixture.calls.length;
    assert.deepEqual(await drive.checkpoint({ name: 'manual' }), { at: checkpointAt('manual') });
    assert.deepEqual(fixture.calls.slice(start).map(call => call.kind), ['tag-create', 'alias-retarget']);
    assert.deepEqual((await drive.describe()).latestCheckpoint, { at: checkpointAt('manual') });
    // A branch's first explicit checkpoint creates its alias.
    start = fixture.calls.length;
    await drive.checkpoint({ at: draft, name: 'draft-one' });
    assert.deepEqual(fixture.calls.slice(start).map(call => call.kind), ['tag-create', 'alias-retarget', 'alias-create']);
    assert.deepEqual((await drive.describe({ at: draft })).latestCheckpoint, { at: checkpointAt('draft-one') });
    // A failing checkpointed write restores the explicit checkpoint, which kept the plain write.
    fixture.beforeAliasRetarget = () => { throw failure(503); };
    const error = await drive.write({ ...create('/new.md'), checkpoint: { name: 'two' } }).catch(cause => cause);
    fixture.beforeAliasRetarget = undefined;
    assert.deepEqual(error.details.restoredTo, checkpointAt('manual'));
    assert.deepEqual(docs(), tagDocs('manual'));
    assert.equal((await drive.read({ path: '/plain.md' })).content, 'Plain.');
    // A plain write after the latest checkpoint is undone by the next failing checkpointed write.
    await drive.write(create('/unprotected.md', 'Unprotected.'));
    fixture.beforeTagCreate = () => { throw failure(400); };
    await assert.rejects(drive.write({ ...create('/new.md'), checkpoint: { name: 'two' } }), { code: 'CHECKPOINT_WRITE_FAILED' });
    fixture.beforeTagCreate = undefined;
    assert.equal(await drive.read({ path: '/unprotected.md' }), null);
});

test('an explicit checkpoint whose alias move fails keeps the checkpoint, changes no files and reports it', async () => {
    const { fixture, drive, docs, state } = await withLatest();
    const before = docs();
    fixture.beforeAliasRetarget = () => { throw failure(503); };
    const start = fixture.calls.length;
    const error = await drive.checkpoint({ name: 'manual' }).catch(cause => cause);
    fixture.beforeAliasRetarget = undefined;
    assert.equal(error.code, 'LATEST_CHECKPOINT_NOT_MOVED');
    assert.deepEqual(error.details.at, main);
    assert.deepEqual(error.details.checkpoint, checkpointAt('manual'));
    assert.deepEqual(error.details.latestCheckpoint, checkpointAt('one'));
    assert.equal(error.details.checkpointCreated, true);
    assert.equal(error.details.cause.status, 503);
    assert(state().tags.has('checkpoint-manual'));
    assert.deepEqual(docs(), before);
    assert.deepEqual(fixture.calls.slice(start).map(call => call.kind), ['tag-create', 'alias-retarget', 'alias-get']);
    // A lost response of a move that happened is resolved by reading the alias back.
    fixture.afterAliasRetarget = () => { throw failure(undefined, 'Lost response'); };
    assert.deepEqual(await drive.checkpoint({ name: 'second' }), { at: checkpointAt('second') });
    fixture.afterAliasRetarget = undefined;
    assert.deepEqual((await drive.describe()).latestCheckpoint, { at: checkpointAt('second') });
});

test('a failed restore is reported once with what is known and is never retried', async () => {
    const { fixture, drive, state, start } = await withLatest();
    fixture.beforeAliasRetarget = () => { throw failure(503); };
    fixture.beforeRollback = () => { throw failure(400, 'Rollback rejected'); };
    const error = await drive.write({ ...create('/new.md'), checkpoint: { name: 'two' } }).catch(cause => cause);
    assert.equal(error.code, 'CHECKPOINT_RESTORE_FAILED');
    assert.equal(error.details.stage, 'alias');
    assert.equal(error.details.restored, false);
    assert.deepEqual(error.details.previousCheckpoint, checkpointAt('one'));
    assert.equal(error.details.checkpointCreated, true);
    assert.equal(error.details.restoreCause.status, 400);
    assert.equal(error.details.cause.status, 503);
    assert.equal(fixture.calls.slice(start).filter(call => call.kind === 'branch-rollback').length, 1);
    // The branch keeps the write; the new tag stays for inspection.
    assert.notEqual(await drive.read({ path: '/new.md' }), null);
    assert(state().tags.has('checkpoint-two'));
    // An unreadable alias is also a restore failure.
    fixture.beforeRollback = undefined;
    fixture.beforeAliasGet = () => { throw failure(503); };
    const unread = await drive.write({ ...create('/other.md'), checkpoint: { name: 'three' } }).catch(cause => cause);
    fixture.beforeAliasGet = fixture.beforeAliasRetarget = undefined;
    assert.equal(unread.code, 'CHECKPOINT_RESTORE_FAILED');
    assert.equal(unread.details.checkpointCreated, true);
});

test('without an earlier checkpoint the files the write created are removed, and other changes are reported', async () => {
    const { fixture, drive, state, docs } = await setup();
    const existing = await drive.write(create('/existing.md', 'Existing.'));
    const before = docs();
    fixture.beforeAliasCreate = () => { throw failure(503); };
    const error = await drive.write({ operations: [create('/a.md'), create('/b.md')], checkpoint: { name: 'one' } }).catch(cause => cause);
    assert.equal(error.code, 'CHECKPOINT_WRITE_FAILED');
    assert.equal(error.details.stage, 'alias');
    assert.equal(error.details.restored, true);
    assert.equal(error.details.restoredTo, null);
    assert.equal(error.details.checkpointRemoved, true);
    assert.deepEqual(docs(), before, 'created originals and chunks are gone');
    assert.equal(state().tags.size, 0);
    assert.equal(state().aliases.size, 0);
    // A first checkpointed write that changed an existing file cannot undo that change.
    const mixed = await drive.write({ operations: [create('/c.md'), { op: 'update', fileId: existing.fileId, content: 'Changed.' }],
        checkpoint: { name: 'one' } }).catch(cause => cause);
    fixture.beforeAliasCreate = undefined;
    assert.equal(mixed.code, 'CHECKPOINT_RESTORE_FAILED');
    assert.equal(mixed.details.restored, false);
    assert.equal(mixed.details.restoredTo, null);
    assert.deepEqual(mixed.details.unrestoredFileIds, [existing.fileId]);
    assert.equal(await drive.read({ path: '/c.md' }), null);
    assert.equal((await drive.read({ fileId: existing.fileId })).content, 'Changed.');
    // A failed first write only reports the existing files it reached.
    fixture.beforeUpsert = () => { throw failure(400); };
    const rejected = await drive.write({ operations: [create('/d.md'), { op: 'update', fileId: existing.fileId, content: 'Again.' }],
        checkpoint: { name: 'one' } }).catch(cause => cause);
    fixture.beforeUpsert = undefined;
    assert.equal(rejected.code, 'CHECKPOINT_WRITE_FAILED');
    assert.equal(rejected.details.restoredTo, null);
});

test('the restore after a failed checkpointed write does not invoke beforeWrite again', async () => {
    for (const latest of [true, false]) {
        const { fixture, drive } = latest ? await withLatest() : await setup();
        const planned = [];
        // The upsert is applied, then its response is lost.
        fixture.afterUpsert = () => { throw failure(undefined, 'Connection reset'); };
        const error = await drive.write({ ...create('/new.md'), checkpoint: { name: 'two' } },
            { beforeWrite: files => { planned.push(files.map(file => file.after?.content)); } }).catch(cause => cause);
        fixture.afterUpsert = undefined;
        assert.equal(error.code, 'CHECKPOINT_WRITE_FAILED');
        assert.deepEqual(error.details.restoredTo, latest ? checkpointAt('one') : null, 'a rollback, or a deletion of the created file');
        assert.deepEqual(planned, [['Text of /new.md.']]);
        assert.equal(await drive.read({ path: '/new.md' }), null);
    }
});

test('an abort after the write still restores the branch', async () => {
    const { fixture, drive, docs, tagDocs, state } = await withLatest();
    const controller = new AbortController();
    // The caller aborts while the checkpoint is being created.
    fixture.beforeTagCreate = () => { controller.abort(); throw Object.assign(new Error('Aborted'), { name: 'AbortError' }); };
    const error = await drive.write({ ...create('/new.md'), checkpoint: { name: 'two' } }, { signal: controller.signal }).catch(cause => cause);
    fixture.beforeTagCreate = undefined;
    assert.equal(error.code, 'CHECKPOINT_WRITE_FAILED');
    assert.equal(error.details.stage, 'checkpoint');
    assert.equal(error.details.cause.code, 'ABORTED');
    assert.deepEqual(docs(), tagDocs('one'));
    assert.equal(state().tags.has('checkpoint-two'), false);
});

test('the latest checkpoint cannot be deleted, rollback moves it and deleting a fork removes its alias', async () => {
    const { fixture, drive, state, docs, tagDocs } = await withLatest();
    await drive.write({ ...create('/two.md'), checkpoint: { name: 'two' } });
    await drive.fork({ name: 'draft' });
    await drive.write({ at: draft, ...create('/fork.md'), checkpoint: { name: 'fork-one' } });
    const start = fixture.calls.length;
    const error = await drive.deleteCheckpoint({ at: checkpointAt('two') }).catch(cause => cause);
    assert.equal(error.code, 'CHECKPOINT_IN_USE');
    assert.deepEqual(error.details.latestOf, [main]);
    assert.deepEqual(fixture.calls.slice(start).map(call => call.kind), ['alias-list']);
    await assert.rejects(drive.deleteCheckpoint({ at: checkpointAt('fork-one') }), error => error.code === 'CHECKPOINT_IN_USE'
        && JSON.stringify(error.details.latestOf) === JSON.stringify([draft]));
    // Rolling main back to `one` makes `one` its latest checkpoint, so `two` can go.
    await drive.rollback({ at: main, to: checkpointAt('one') });
    assert.deepEqual(docs(), tagDocs('one'));
    assert.deepEqual((await drive.describe()).latestCheckpoint, { at: checkpointAt('one') });
    assert.deepEqual(await drive.deleteCheckpoint({ at: checkpointAt('two') }), { at: checkpointAt('two') });
    await assert.rejects(drive.deleteCheckpoint({ at: checkpointAt('one') }), { code: 'CHECKPOINT_IN_USE' });
    // A failed alias move after a successful rollback is reported with the rollback applied.
    await drive.checkpoint({ name: 'manual' });
    fixture.beforeAliasRetarget = () => { throw failure(503); };
    await assert.rejects(drive.rollback({ at: main, to: checkpointAt('one') }), error => error.code === 'LATEST_CHECKPOINT_NOT_MOVED'
        && error.details.rolledBack === true && error.details.latestCheckpoint.name === 'manual');
    fixture.beforeAliasRetarget = undefined;
    assert.deepEqual(docs(), tagDocs('one'));
    // Deleting the fork removes its alias first; a recreated fork starts without a latest checkpoint.
    await drive.deleteFork({ at: draft });
    assert.equal(state().aliases.has('latest-fork-draft'), false);
    assert.deepEqual(await drive.deleteCheckpoint({ at: checkpointAt('fork-one') }), { at: checkpointAt('fork-one') });
    await drive.fork({ name: 'draft' });
    assert.equal((await drive.describe({ at: draft })).latestCheckpoint, null);
});

test('a lost 409 on tag creation never deletes the existing checkpoint with that name', async () => {
    const { fixture, drive, docs, tagDocs, state, start } = await withLatest();
    // A checkpoint of a checkpoint leaves main's alias alone; make it clearly older than this call.
    await drive.checkpoint({ at: checkpointAt('one'), name: 'taken' });
    state().tags.get('checkpoint-taken').tag.createdAt = new Date(Date.now() - 60_000);
    const taken = tagDocs('taken');
    // LambdaDB answered 409, but the response was lost.
    fixture.beforeTagCreate = tagName => { if (state().tags.has(tagName)) throw failure(undefined, 'Lost response'); };
    const error = await drive.write({ ...create('/new.md'), checkpoint: { name: 'taken' } }).catch(cause => cause);
    fixture.beforeTagCreate = undefined;
    assert.equal(error.code, 'CHECKPOINT_WRITE_FAILED');
    assert.equal(error.details.checkpointCreated, 'unknown');
    assert.equal(error.details.checkpointRemoved, undefined);
    assert.deepEqual(tagDocs('taken'), taken);
    assert.deepEqual(docs(), tagDocs('one'));
    assert(!fixture.calls.slice(start).some(call => call.kind === 'tag-delete'));
});

test('a recreated fork never inherits a latest checkpoint left by an earlier fork with its name', async () => {
    const { fixture, drive, state } = await setup();
    await drive.write(create('/main.md', 'Main.'));
    await drive.fork({ name: 'draft' });
    await drive.write({ at: draft, ...create('/old-fork.md', 'Old fork.'), checkpoint: { name: 'old-fork' } });
    // The branch is deleted outside deleteFork, so its alias survives.
    await fixture.client.collection(name).branches.delete('fork-draft');
    assert(state().aliases.has('latest-fork-draft'));
    const start = fixture.calls.length;
    await drive.fork({ name: 'draft' });
    assert.deepEqual(fixture.calls.slice(start).map(call => call.kind), ['branch-create', 'alias-delete']);
    assert.equal(state().aliases.has('latest-fork-draft'), false);
    assert.equal((await drive.describe({ at: draft })).latestCheckpoint, null);
    // A failing first checkpointed write on the new fork removes its own files and restores nothing else.
    fixture.beforeAliasCreate = () => { throw failure(503); };
    const error = await drive.write({ at: draft, ...create('/new.md'), checkpoint: { name: 'new-fork' } }).catch(cause => cause);
    fixture.beforeAliasCreate = undefined;
    assert.equal(error.code, 'CHECKPOINT_WRITE_FAILED');
    assert.equal(error.details.restoredTo, null);
    assert.equal(await drive.read({ at: draft, path: '/old-fork.md' }), null);
    assert.equal(await drive.read({ at: draft, path: '/new.md' }), null);
    assert.equal((await drive.read({ at: draft, path: '/main.md' })).content, 'Main.');
    // If the stale alias cannot be removed, the new fork is reported and the alias named.
    await drive.write({ at: draft, ...create('/again.md'), checkpoint: { name: 'draft-again' } });
    await fixture.client.collection(name).branches.delete('fork-draft');
    fixture.beforeAliasDelete = () => { throw failure(503); };
    const stale = await drive.fork({ name: 'draft' }).catch(cause => cause);
    fixture.beforeAliasDelete = undefined;
    assert.equal(stale.code, 'LATEST_CHECKPOINT_NOT_MOVED');
    assert.deepEqual([stale.details.forkCreated, stale.details.checkpoint, stale.details.latestCheckpoint], [true, null, checkpointAt('draft-again')]);
    assert(state().branches.has('fork-draft'));
});

test('a rollback whose target disappears before the alias move reports the alias left behind', async () => {
    const { fixture, drive, docs, tagDocs } = await withLatest();
    await drive.write(create('/later.md'));
    await drive.checkpoint({ at: checkpointAt('one'), name: 'copy' });
    // The retarget finds no target: copy was deleted between the rollback and the move.
    fixture.beforeAliasRetarget = () => { throw failure(404, 'Reference not found'); };
    const error = await drive.rollback({ at: main, to: checkpointAt('copy') }).catch(cause => cause);
    fixture.beforeAliasRetarget = undefined;
    assert.equal(error.code, 'LATEST_CHECKPOINT_NOT_MOVED');
    assert.equal(error.details.rolledBack, true);
    assert.deepEqual(error.details.latestCheckpoint, checkpointAt('one'));
    assert.deepEqual(docs(), tagDocs('copy'));
    // A branch without a latest checkpoint keeps none.
    await drive.fork({ name: 'draft' });
    assert.deepEqual(await drive.rollback({ at: draft, to: checkpointAt('copy') }), { at: draft });
    assert.equal((await drive.describe({ at: draft })).latestCheckpoint, null);
});

test('fork deletion that removed the alias but not the branch says so, and a server 409 on a latest checkpoint is CHECKPOINT_IN_USE', async () => {
    const { fixture, drive } = await setup();
    await drive.fork({ name: 'draft' });
    await drive.write({ at: draft, ...create('/fork.md'), checkpoint: { name: 'fork-one' } });
    fixture.beforeRefDelete = kind => { if (kind === 'fork') throw failure(503); };
    const error = await drive.deleteFork({ at: draft }).catch(cause => cause);
    fixture.beforeRefDelete = undefined;
    assert.equal(error.status, 503);
    assert.equal(error.details.latestCheckpointCleared, true);
    assert.match(error.message, /the fork itself remains/);
    // Another process moved an alias to the checkpoint after the SDK's alias check.
    await drive.write(create('/main.md'));
    await drive.checkpoint({ name: 'main-one' });
    await drive.checkpoint({ name: 'main-two' });
    fixture.beforeRefDelete = (kind, tagName) => {
        if (tagName === 'checkpoint-main-one') fixture.collections.get(name).aliases.get('latest-main').targetName = tagName;
    };
    await assert.rejects(drive.deleteCheckpoint({ at: checkpointAt('main-one') }), { code: 'CHECKPOINT_IN_USE', status: 409 });
    fixture.beforeRefDelete = undefined;
});

test('an abort before the write sends anything leaves the branch untouched without a restore', async () => {
    const { fixture, drive, start } = await withLatest();
    const controller = new AbortController();
    // The abort arrives during the destination check, before any mutation.
    fixture.pathLookup = () => { controller.abort(); return undefined; };
    await assert.rejects(drive.write({ ...create('/new.md'), checkpoint: { name: 'two' } }, { signal: controller.signal }), { code: 'ABORTED' });
    fixture.pathLookup = undefined;
    assert(!fixture.calls.slice(start).some(call => [...refKinds, 'upsert', 'update', 'delete'].includes(call.kind)));
});

// LambdaDB answers 409 `create tag conflicted` when the source branch's head changed while the tag
// was being created; no tag was created and the SDK sends the creation once more after a delay.
const sourceMoved = () => nativeError(409, 'create tag conflicted');
/** Answer the next `count` tag creations with a moved-source 409. */
const moveSource = (fixture, count) => { fixture.beforeTagCreate = () => { if (count-- > 0) throw sourceMoved(); }; };
const kindsSince = (fixture, start) => fixture.calls.slice(start).map(call => call.kind).filter(kind => refKinds.includes(kind));
/**
 * Mock setTimeout for this test and record the timers the SDK registers; the tests using it set a
 * timeout so that a delay that never starts fails instead of waiting forever. `registered(count)`
 * resolves once that many timers exist, so a test advances the clock or aborts only while the
 * retry delay is pending, however many event-loop turns the write needed to get there (its
 * content hashing completes on another thread).
 */
function retryTimers(t) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fake = globalThis.setTimeout, waiting = [];
    let count = 0;
    const setTimer = t.mock.method(globalThis, 'setTimeout', (...args) => {
        const timer = fake(...args);
        count++;
        for (const wake of waiting.splice(0)) wake();
        return timer;
    });
    const registered = expected => new Promise(function check(resolve) {
        if (count >= expected) resolve();
        else waiting.push(() => check(resolve));
    });
    return { setTimer, registered };
}
/** Run a call through its one retry delay: advance the mocked clock once `delay` reports it pending. */
async function throughDelay(t, delay, promise) {
    const outcome = promise.then(value => ({ value }), error => ({ error }));
    // A call that ends without a delay is reported by its own assertions instead of hanging here.
    await Promise.race([delay, outcome]);
    t.mock.timers.tick(200);
    return outcome;
}

test('a tag creation whose source moved is sent once more after a 50–200 ms delay, and the checkpointed write is kept', { timeout: 10_000 }, async t => {
    const { setTimer, registered } = retryTimers(t);
    t.mock.method(Math, 'random', () => 0);
    const { fixture, drive, docs, tagDocs, state, start } = await withLatest();
    moveSource(fixture, 1);
    const pending = drive.write({ ...create('/new.md'), checkpoint: { name: 'two' } });
    await registered(1);
    assert.deepEqual(kindsSince(fixture, start), ['tag-create']);
    // The shortest delay is 50 ms.
    assert.equal(setTimer.mock.calls[0].arguments[1], 50);
    t.mock.timers.tick(50);
    const written = await pending;
    assert.deepEqual(written.checkpoint, { at: checkpointAt('two') });
    assert.deepEqual(kindsSince(fixture, start), ['tag-create', 'tag-create', 'alias-retarget']);
    const [first, second] = fixture.calls.slice(start).filter(call => call.kind === 'tag-create');
    assert.deepEqual(second, first);
    assert.deepEqual(first, { kind: 'tag-create', request: { tagName: 'checkpoint-two', source: { kind: 'branch', name: 'main' } }, retries: { strategy: 'none' } });
    assert.deepEqual(tagDocs('two'), docs());
    assert.equal((await drive.read({ path: '/new.md' })).content, 'Text of /new.md.');
    assert.equal(state().aliases.get('latest-main').targetName, 'checkpoint-two');
});

test('a resent tag creation that fails again is restored and reported by what LambdaDB answered the second time', { timeout: 10_000 }, async t => {
    const { registered } = retryTimers(t);
    const timeout = () => Object.assign(new Error('Request timed out'), { name: 'RequestTimeoutError' });
    const lost = () => Object.assign(new Error('Unable to make request'), { name: 'ConnectionError' });
    const restoredRefs = ['tag-create', 'tag-create', 'alias-get', 'branch-rollback'];
    // Each case answers the second tag creation; the first is always a moved-source 409.
    const cases = {
        'source moved again': { before: () => { throw sourceMoved(); }, refs: restoredRefs, tag: false,
            cause: { code: 'DATABASE_ERROR', status: 409, message: 'Could not create the checkpoint after one retry: create tag conflicted' } },
        // Another call took the name meanwhile; its checkpoint stays.
        'name taken meanwhile': { before: state => state().tags.set('checkpoint-two', { tag: { name: 'checkpoint-two', createdAt: new Date(Date.now() - 60_000) }, docs: new Map() }),
            refs: restoredRefs, tag: true,
            cause: { code: 'CHECKPOINT_CONFLICT', status: 409, message: 'Could not create the checkpoint after one retry: create tag name is occupied' } },
        // A 409 whose body is not JSON carries no message; the pinned client throws a status-only error.
        'text/plain 409': { before: () => { throw Object.assign(new Error('API error occurred: Status 409 Content-Type text/plain'), { statusCode: 409 }); },
            refs: restoredRefs, tag: false, cause: { code: 'DATABASE_ERROR', status: 409, message: 'Could not create the checkpoint after one retry.' } },
        // Without a response the tag may exist: the restore reads it and removes it only when this call created it.
        'timeout, not committed': { before: () => { throw timeout(); }, refs: [...restoredRefs, 'tag-get'], tag: false,
            cause: { code: 'DATABASE_ERROR', message: 'Could not create the checkpoint after one retry.' }, details: { checkpointCreated: false } },
        'lost connection, committed': { after: () => { throw lost(); }, refs: [...restoredRefs, 'tag-get', 'tag-delete'], tag: false,
            cause: { code: 'DATABASE_ERROR', message: 'Could not create the checkpoint after one retry.' }, details: { checkpointCreated: true, checkpointRemoved: true } },
    };
    let delays = 0;
    for (const [label, { before, after, refs, tag, cause, details = {} }] of Object.entries(cases)) {
        const { fixture, drive, docs, tagDocs, state, start } = await withLatest();
        const pending = ++delays;
        let sent = 0;
        fixture.beforeTagCreate = () => { if (++sent === 1) throw sourceMoved(); return before?.(state); };
        fixture.afterTagCreate = () => after?.();
        const { error } = await throughDelay(t, registered(pending), drive.write({ ...create('/new.md'), checkpoint: { name: 'two' } }));
        fixture.beforeTagCreate = fixture.afterTagCreate = undefined;
        assert.equal(error.code, 'CHECKPOINT_WRITE_FAILED', label);
        assert.equal(error.details.stage, 'checkpoint', label);
        assert.equal(error.details.restored, true, label);
        assert.deepEqual(error.details.restoredTo, checkpointAt('one'), label);
        assert.deepEqual(error.details.cause, cause, label);
        for (const [key, value] of Object.entries(details)) assert.equal(error.details[key], value, `${label}: ${key}`);
        assert.deepEqual(kindsSince(fixture, start), refs, label);
        assert.deepEqual(docs(), tagDocs('one'), label);
        assert.equal(state().tags.has('checkpoint-two'), tag, label);
        assert.equal(state().aliases.get('latest-main').targetName, 'checkpoint-one', label);
    }
});

test('other tag creation failures are not resent: a taken name is CHECKPOINT_CONFLICT and unknown outcomes are confirmed as before', async () => {
    const timeout = Object.assign(new Error('Request timed out'), { name: 'RequestTimeoutError' });
    const cases = {
        'name taken': { error: nativeError(409, 'create tag name is occupied'),
            cause: { code: 'CHECKPOINT_CONFLICT', status: 409, message: 'Could not create the checkpoint: create tag name is occupied' },
            refs: ['tag-create', 'alias-get', 'branch-rollback'] },
        // Only the exact message is a moved source.
        'moved-source message with a period': { error: nativeError(409, 'create tag conflicted.'),
            cause: { code: 'DATABASE_ERROR', status: 409, message: 'Could not create the checkpoint: create tag conflicted.' },
            refs: ['tag-create', 'alias-get', 'branch-rollback'] },
        'moved-source message capitalized': { error: nativeError(409, 'Create tag conflicted'),
            cause: { code: 'DATABASE_ERROR', status: 409, message: 'Could not create the checkpoint: Create tag conflicted' },
            refs: ['tag-create', 'alias-get', 'branch-rollback'] },
        'other 409': { error: nativeError(409, 'create tag failed for another reason'),
            cause: { code: 'DATABASE_ERROR', status: 409, message: 'Could not create the checkpoint: create tag failed for another reason' },
            refs: ['tag-create', 'alias-get', 'branch-rollback'] },
        '409 without a message': { error: Object.assign(new Error('API error occurred'), { statusCode: 409 }),
            cause: { code: 'DATABASE_ERROR', status: 409, message: 'Could not create the checkpoint.' }, refs: ['tag-create', 'alias-get', 'branch-rollback'] },
        // The tag may exist: the restore reads it instead of resending the creation.
        timeout: { error: timeout, cause: { code: 'DATABASE_ERROR', message: 'Could not create the checkpoint.' },
            refs: ['tag-create', 'alias-get', 'branch-rollback', 'tag-get'] },
    };
    for (const [label, { error: injected, cause, refs }] of Object.entries(cases)) {
        const { fixture, drive, docs, tagDocs, start } = await withLatest();
        fixture.beforeTagCreate = () => { throw injected; };
        const error = await drive.write({ ...create('/new.md'), checkpoint: { name: 'two' } }).catch(failure => failure);
        fixture.beforeTagCreate = undefined;
        assert.equal(error.code, 'CHECKPOINT_WRITE_FAILED', label);
        assert.equal(error.details.stage, 'checkpoint', label);
        assert.deepEqual(error.details.cause, cause, label);
        assert.equal(error.cause.cause, injected, label);
        assert.deepEqual(kindsSince(fixture, start), refs, label);
        assert.deepEqual(docs(), tagDocs('one'), label);
    }
});

test('drive.checkpoint resends a tag creation whose source moved once and reports other 409s like a checkpointed write', { timeout: 10_000 }, async t => {
    const { setTimer, registered } = retryTimers(t);
    // The longest delay is just under 200 ms.
    t.mock.method(Math, 'random', () => 1 - Number.EPSILON);
    const { fixture, drive, state, start } = await withLatest();
    moveSource(fixture, 1);
    const pending = drive.checkpoint({ name: 'manual' });
    await registered(1);
    assert.deepEqual(kindsSince(fixture, start), ['tag-create']);
    const delay = setTimer.mock.calls[0].arguments[1];
    assert(delay > 199.99 && delay < 200, `delay ${delay}`);
    t.mock.timers.tick(200);
    assert.deepEqual(await pending, { at: checkpointAt('manual') });
    assert.deepEqual(kindsSince(fixture, start), ['tag-create', 'tag-create', 'alias-retarget']);
    assert.equal(state().aliases.get('latest-main').targetName, 'checkpoint-manual');

    let mark = fixture.calls.length;
    moveSource(fixture, 2);
    const { error: again } = await throughDelay(t, registered(2), drive.checkpoint({ name: 'again' }));
    assert.equal(again.code, 'DATABASE_ERROR');
    assert.equal(again.status, 409);
    assert.equal(again.message, 'Could not create the checkpoint after one retry: create tag conflicted');
    assert.deepEqual(kindsSince(fixture, mark), ['tag-create', 'tag-create']);
    assert.equal(state().tags.has('checkpoint-again'), false);
    assert.equal(state().aliases.get('latest-main').targetName, 'checkpoint-manual');

    mark = fixture.calls.length;
    fixture.beforeTagCreate = undefined;
    await assert.rejects(drive.checkpoint({ name: 'manual' }), { code: 'CHECKPOINT_CONFLICT', status: 409 });
    fixture.beforeTagCreate = () => { throw nativeError(409, 'create tag failed for another reason'); };
    await assert.rejects(drive.checkpoint({ name: 'other' }), { code: 'DATABASE_ERROR', status: 409,
        message: 'Could not create the checkpoint: create tag failed for another reason' });
    fixture.beforeTagCreate = undefined;
    assert.deepEqual(kindsSince(fixture, mark), ['tag-create', 'tag-create']);
});

test('an abort during the retry delay clears its timer, sends no second tag creation and restores like any abort after the write', { timeout: 10_000 }, async t => {
    const { setTimer, registered } = retryTimers(t);
    const clearTimer = t.mock.method(globalThis, 'clearTimeout');
    const { fixture, drive, docs, tagDocs, state, start } = await withLatest();
    moveSource(fixture, 1);
    const controller = new AbortController();
    const pending = drive.write({ ...create('/new.md'), checkpoint: { name: 'two' } }, { signal: controller.signal }).catch(cause => cause);
    await registered(1);
    controller.abort();
    const error = await pending;
    assert.equal(error.code, 'CHECKPOINT_WRITE_FAILED');
    assert.equal(error.details.stage, 'checkpoint');
    assert.equal(error.details.cause.code, 'ABORTED');
    assert.equal(error.details.restored, true);
    assert.equal(error.details.checkpointCreated, false);
    // Without a status the outcome is confirmed by reading the tag, as for an abort during the request.
    assert.deepEqual(kindsSince(fixture, start), ['tag-create', 'alias-get', 'branch-rollback', 'tag-get']);
    assert.deepEqual(docs(), tagDocs('one'));
    assert.equal(state().tags.has('checkpoint-two'), false);
    assert.equal(setTimer.mock.callCount(), 1);
    assert.deepEqual(clearTimer.mock.calls.map(call => call.arguments[0]), [setTimer.mock.calls[0].result]);
    // drive.checkpoint throws the abort.
    const mark = fixture.calls.length;
    moveSource(fixture, 1);
    const checkpointAbort = new AbortController();
    const checkpoint = drive.checkpoint({ name: 'manual' }, { signal: checkpointAbort.signal }).catch(cause => cause);
    await registered(2);
    checkpointAbort.abort();
    assert.equal((await checkpoint).code, 'ABORTED');
    assert.deepEqual(clearTimer.mock.calls.map(call => call.arguments[0]), setTimer.mock.calls.map(call => call.result));
    assert.deepEqual(kindsSince(fixture, mark), ['tag-create']);
    assert.equal(state().tags.has('checkpoint-manual'), false);
});

test('calls queued behind a checkpointed write wait through its retry delay and run after it in order', { timeout: 10_000 }, async t => {
    const { registered } = retryTimers(t);
    const { fixture, drive, state, start } = await withLatest();
    moveSource(fixture, 1);
    const order = [];
    const first = drive.write({ ...create('/first.md'), checkpoint: { name: 'two' } }).then(() => order.push('first'));
    const second = drive.write(create('/second.md')).then(() => order.push('second'));
    const manual = drive.checkpoint({ name: 'manual' }).then(() => order.push('manual'));
    const delay = registered(1);
    await delay;
    // Only the first write's tag creation has been sent; the others wait in the queue.
    assert.deepEqual(fixture.calls.slice(start).filter(call => ['upsert', 'tag-create'].includes(call.kind)).map(call => call.kind),
        ['upsert', 'tag-create']);
    const { error } = await throughDelay(t, delay, Promise.all([first, second, manual]));
    assert.equal(error, undefined);
    assert.deepEqual(order, ['first', 'second', 'manual']);
    const kinds = fixture.calls.slice(start).map(call => call.kind).filter(kind => ['upsert', ...refKinds].includes(kind));
    assert.deepEqual(kinds, ['upsert', 'tag-create', 'tag-create', 'alias-retarget', 'upsert', 'tag-create', 'alias-retarget']);
    assert.deepEqual(state().tags.get('checkpoint-manual').docs, state().branches.get('main').docs);
    assert.equal(state().aliases.get('latest-main').targetName, 'checkpoint-manual');
});

test('a branch that holds no write cannot be checkpointed, as LambdaDB answers, while its first checkpointed write can', async () => {
    const { fixture, drive, state, since } = await setup();
    const start = fixture.calls.length;
    await assert.rejects(drive.checkpoint({ name: 'empty' }), { code: 'DATABASE_ERROR', status: 400 });
    assert.deepEqual(since(start), ['tag-create']);
    assert.equal((await drive.describe()).latestCheckpoint, null);
    // A checkpointed write that sends no change, such as deleting an absent file, has nothing to capture either.
    const absent = await drive.write({ op: 'delete', fileId: globalThis.crypto.randomUUID(), checkpoint: { name: 'noop' } }).catch(cause => cause);
    assert.deepEqual([absent.code, absent.details.stage, absent.details.cause.status], ['CHECKPOINT_WRITE_FAILED', 'checkpoint', 400]);
    assert.equal(state().tags.size, 0);
    const { checkpoint } = await drive.write({ ...create('/first.md'), checkpoint: { name: 'first' } });
    assert.deepEqual((await drive.describe()).latestCheckpoint, checkpoint);
});
