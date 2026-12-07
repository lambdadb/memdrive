import assert from 'node:assert/strict';
import test from 'node:test';
import { MemDrive, createFileTools, fileToolError } from '@functional-systems/memdrive';
import { fileClient, nativeError } from './helpers/file-client.mjs';

const name = 'latest-store';
const main = { kind: 'main' };
const latest = { kind: 'latest' };
const draft = { kind: 'fork', name: 'draft' };
const latestDraft = { kind: 'latest', fork: 'draft' };
const create = (path, content = `Text of ${path}.`) => ({ op: 'create', path, content });
const readTools = ['read', 'tree', 'list', 'search', 'findText'];
const readKinds = ['query', 'fetch', 'docs-list'];
/** The ref and consistency of each native read in `calls`. */
const reads = calls => calls.filter(call => readKinds.includes(call.kind)).map(({ request: { ref, consistentRead } }) => [ref.kind, ref.name, consistentRead]);
const decoded = cursor => JSON.parse(Buffer.from(cursor.slice(3), 'base64url').toString());

async function setup() {
    const fixture = fileClient();
    const drive = await MemDrive.create({ client: fixture.client, name });
    const since = start => fixture.calls.slice(start);
    return { fixture, drive, since };
}

/** A store whose main holds /a.md and /b.md at "v1" in its latest checkpoint `one`. */
async function withCheckpoint() {
    const context = await setup();
    const { result: files } = await context.drive.write({ operations: [create('/a.md', 'a v1'), create('/b.md', 'b v1')], checkpoint: { name: 'one' } });
    return { ...context, files, ids: files.map(file => file.fileId) };
}

const contents = files => files.map(file => file.content);
const readBoth = drive => drive.read({ at: latest, paths: ['/a.md', '/b.md'] }).then(contents);

/** Every read kind once, at the given view. */
const everyRead = (drive, at, fileId) => [
    () => drive.read({ at, fileId }),
    () => drive.read({ at, path: '/a.md' }),
    () => drive.read({ at, paths: ['/a.md', '/b.md'] }),
    () => drive.read({ at, fileId, maxChars: 2 }),
    () => drive.search({ at, query: 'v1', mode: 'keyword' }),
    () => drive.search({ at, query: 'version one' }),
    () => drive.list({ at, limit: 1 }),
    () => drive.tree({ at }),
    () => drive.findText({ at, query: 'v1' }),
];

test('each read kind at the latest view sends the same number of requests as main, to the alias without consistentRead', async () => {
    const { fixture, drive, since, ids } = await withCheckpoint();
    for (const [index, [atMain, atLatest]] of everyRead(drive, main, ids[0]).map((read, index) => [read, everyRead(drive, latest, ids[0])[index]]).entries()) {
        let start = fixture.calls.length;
        const head = await atMain();
        const headReads = reads(since(start));
        start = fixture.calls.length;
        const viewed = await atLatest();
        const latestReads = reads(since(start));
        assert.equal(latestReads.length, headReads.length, `read kind ${index}`);
        assert(headReads.every(ref => ref.join() === 'branch,main,true'), `read kind ${index} on main`);
        assert(latestReads.every(ref => ref.join() === 'alias,latest-main,false'), `read kind ${index} at latest`);
        // Main equals its latest checkpoint here, so the results match except for the view they name.
        const viewless = value => JSON.parse(JSON.stringify(value, (key, item) => key === 'at' || key === 'cursor' ? undefined : item));
        assert.deepEqual(viewless(viewed), viewless(head), `read kind ${index} result`);
    }
    // Results that identify a view name the latest view.
    assert.deepEqual((await drive.read({ at: latest, fileId: ids[0], maxChars: 2 })).at, latest);
    assert.deepEqual((await drive.list({ at: latest, limit: 1 })).next.at, latest);
});

test('a branch without a checkpoint is read at its head after one 404 from the alias; a missing store or fork is named', async () => {
    const { fixture, drive, since } = await setup();
    const file = await drive.write(create('/a.md', 'plain'));
    let start = fixture.calls.length;
    assert.equal((await drive.read({ at: latest, fileId: file.fileId })).content, 'plain');
    assert.deepEqual(reads(since(start)), [['alias', 'latest-main', false], ['branch', 'main', true]]);
    // A whole search falls back once, not per request.
    start = fixture.calls.length;
    assert.equal((await drive.search({ at: latest, query: 'plain', mode: 'keyword' })).hits.length, 1);
    assert.deepEqual(reads(since(start)), [['alias', 'latest-main', false], ['branch', 'main', true], ['branch', 'main', true]]);
    // A fork without a checkpoint reads the fork.
    await drive.fork({ name: 'draft' });
    await drive.write({ at: draft, ...create('/draft.md', 'on the fork') });
    assert.deepEqual(contents(await drive.read({ at: latestDraft, paths: ['/a.md', '/draft.md'] })), ['plain', 'on the fork']);
    await assert.rejects(drive.read({ at: { kind: 'latest', fork: 'missing' }, path: '/a.md' }), { code: 'BRANCH_NOT_FOUND', status: 404 });
    await MemDrive.destroy({ client: fixture.client, name });
    await assert.rejects(drive.read({ at: latest, path: '/a.md' }), { code: 'STORE_NOT_FOUND', status: 404 });
});

test('a failing alias read is reported as it is, never answered from the head', async () => {
    const { fixture, drive, since, ids } = await withCheckpoint();
    for (const status of [503, 500, 429, 400]) {
        fixture.beforeRead = request => { if (request.ref.kind === 'alias') throw nativeError(status, 'Injected'); };
        for (const read of everyRead(drive, latest, ids[0])) {
            const start = fixture.calls.length;
            await assert.rejects(read(), { code: 'DATABASE_ERROR', status });
            assert(reads(since(start)).every(([kind]) => kind === 'alias'), 'no head read after a failed alias read');
        }
    }
    // A dangling alias, which LambdaDB answers with 400, is not a missing checkpoint either.
    fixture.beforeRead = undefined;
    fixture.collections.get(name).aliases.get('latest-main').targetName = 'checkpoint-gone';
    await assert.rejects(drive.read({ at: latest, path: '/a.md' }), { code: 'DATABASE_ERROR', status: 400 });
});

test('a reader at the latest view never sees a batch half applied or between its write, tag and alias stages', async () => {
    const { fixture, drive, ids } = await withCheckpoint();
    const seen = [], head = [];
    const observe = async () => {
        seen.push(await readBoth(drive));
        seen.push((await drive.search({ at: latest, query: 'v', mode: 'keyword' })).hits.map(hit => hit.content));
        seen.push((await drive.findText({ at: latest, query: 'v' })).hits.map(hit => hit.context.content));
        head.push(contents(await drive.read({ paths: ['/a.md', '/b.md'] })));
    };
    // The batch writes each file with its own request, so the hook runs between the two.
    fixture.afterUpsert = observe;
    fixture.beforeTagCreate = observe;
    fixture.beforeAliasRetarget = observe;
    await drive.write({ operations: ids.map((fileId, index) => ({ op: 'update', fileId, content: `${'ab'[index]} v2` })), checkpoint: { name: 'two' } });
    fixture.afterUpsert = fixture.beforeTagCreate = fixture.beforeAliasRetarget = undefined;
    // Main itself showed the batch half applied; the latest view only ever showed checkpoint one.
    assert.deepEqual(head[0], ['a v2', 'b v1']);
    assert.equal(seen.length, 12);
    assert(seen.every(view => !view.join().includes('v2')), JSON.stringify(seen));
    assert.deepEqual(seen[0], ['a v1', 'b v1']);
    // Read-your-writes: once the checkpointed write returns, the latest view shows it.
    assert.deepEqual(await readBoth(drive), ['a v2', 'b v2']);
    assert.deepEqual((await drive.list({ at: latest })).files.map(file => file.path), ['/a.md', '/b.md']);
});

test('a checkpointed write that fails at any stage and is restored is never visible at the latest view', async () => {
    const injected = {
        write: fixture => { let count = 0; fixture.beforeUpsert = () => { if (count++ === 1) throw nativeError(400, 'Rejected'); }; },
        checkpoint: fixture => { fixture.beforeTagCreate = () => { throw nativeError(400, 'Rejected'); }; },
        alias: fixture => { fixture.beforeAliasRetarget = () => { throw nativeError(503, 'Unavailable'); }; },
    };
    for (const [stage, inject] of Object.entries(injected)) {
        const { fixture, drive, ids } = await withCheckpoint();
        const seen = [];
        const observe = async () => { seen.push(await readBoth(drive), (await drive.list({ at: latest })).files.map(file => file.path)); };
        fixture.afterUpsert = observe;
        inject(fixture);
        const error = await drive.write({ operations: [...ids.map((fileId, index) => ({ op: 'update', fileId, content: `${'ab'[index]} v2` })), create('/c.md', 'c v2')],
            checkpoint: { name: 'two' } }).catch(cause => cause);
        fixture.afterUpsert = fixture.beforeUpsert = fixture.beforeTagCreate = fixture.beforeAliasRetarget = undefined;
        assert.deepEqual([error.code, error.details.stage, error.details.restored], ['CHECKPOINT_WRITE_FAILED', stage, true]);
        seen.push(await readBoth(drive), (await drive.list({ at: latest })).files.map(file => file.path));
        assert(seen.every(view => !view.join().includes('v2') && !view.includes('/c.md')), `${stage}: ${JSON.stringify(seen)}`);
    }
});

test('a restore that fails leaves the latest view at the last good checkpoint while main may hold part of the write', async () => {
    const { fixture, drive, ids } = await withCheckpoint();
    fixture.beforeAliasRetarget = () => { throw nativeError(503, 'Unavailable'); };
    fixture.beforeRollback = () => { throw nativeError(503, 'Unavailable'); };
    const error = await drive.write({ op: 'update', fileId: ids[0], content: 'a v2', checkpoint: { name: 'two' } }).catch(cause => cause);
    fixture.beforeAliasRetarget = fixture.beforeRollback = undefined;
    assert.equal(error.code, 'CHECKPOINT_RESTORE_FAILED');
    assert.match(error.message, /Read the affected files on the branch, not its latest checkpoint/);
    assert.deepEqual(await readBoth(drive), ['a v1', 'b v1']);
    assert.equal((await drive.read({ fileId: ids[0] })).content, 'a v2');
    // The file tools read the latest view and their message says that reads may not show it.
    let turn = 0;
    const tools = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['read', 'write'], checkpoint: () => ({ name: `turn-${++turn}` }) });
    fixture.beforeAliasRetarget = () => { throw nativeError(503, 'Unavailable'); };
    fixture.beforeRollback = () => { throw nativeError(503, 'Unavailable'); };
    const failure = await tools.execute('write', create('/c.md', 'c v2')).catch(fileToolError);
    fixture.beforeAliasRetarget = fixture.beforeRollback = undefined;
    assert.deepEqual([failure.error.code, failure.error.message], ['CHECKPOINT_RESTORE_FAILED',
        'The write failed and could not be fully undone; the drive may hold part of it, which reads may not show. Do not write again; tell the user.']);
    assert.equal(await tools.execute('read', { path: '/c.md' }), null);
    assert.equal((await drive.read({ path: '/c.md' })).content, 'c v2');
});

test('write planning and the version check read main; a version from the latest view converges after a reread', async () => {
    const { fixture, drive, since, ids } = await withCheckpoint();
    let turn = 0;
    const hook = () => ({ name: `turn-${++turn}` });
    const agent = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['read', 'write'], checkpoint: hook });
    const other = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['read', 'write'], checkpoint: hook });
    const seen = await agent.execute('read', { path: '/a.md' });
    // Another agent of the host changes the file in a checkpointed write.
    const changed = await other.execute('read', { path: '/a.md' });
    await other.execute('write', { op: 'update', fileId: changed.fileId, version: changed.version, content: 'a by other' });
    const start = fixture.calls.length;
    const stale = await agent.execute('write', { op: 'update', fileId: seen.fileId, version: seen.version, content: 'a by agent' }).catch(fileToolError);
    assert.equal(stale.error.code, 'FILE_CHANGED');
    // The write's own reads go to main with consistent reads.
    assert(reads(since(start)).length && reads(since(start)).every(ref => ref.join() === 'branch,main,true'));
    const reread = await agent.execute('read', { path: '/a.md' });
    assert.equal(reread.content, 'a by other');
    await agent.execute('write', { op: 'update', fileId: reread.fileId, version: reread.version, content: 'a by agent' });
    assert.equal((await agent.execute('read', { path: '/a.md' })).content, 'a by agent');
    // A version is compared with main, not with the latest view: a plain write main holds but no checkpoint shows still fails it.
    const before = await drive.read({ at: latest, fileId: ids[1] });
    await drive.write({ op: 'update', fileId: ids[1], content: 'b plain' });
    assert.equal((await drive.read({ at: latest, fileId: ids[1] })).version, before.version);
    await assert.rejects(drive.write({ op: 'update', fileId: ids[1], version: before.version, content: 'b lost', checkpoint: { name: 'stale' } }), { code: 'FILE_CHANGED' });
    await drive.checkpoint({ name: 'caught-up' });
    const current = await drive.read({ at: latest, fileId: ids[1] });
    assert.equal(current.content, 'b plain');
    await drive.write({ op: 'update', fileId: ids[1], version: current.version, content: 'b next', checkpoint: { name: 'next' } });
    assert.equal((await drive.read({ at: latest, fileId: ids[1] })).content, 'b next');
});

test('a rollback moves the latest view backward, and a failed alias move leaves it at the earlier checkpoint', async () => {
    const { fixture, drive, ids } = await withCheckpoint();
    await drive.write({ op: 'update', fileId: ids[0], content: 'a v2', checkpoint: { name: 'two' } });
    await drive.rollback({ at: main, to: { kind: 'checkpoint', name: 'one' } });
    assert.deepEqual(await readBoth(drive), ['a v1', 'b v1']);
    await drive.write({ op: 'update', fileId: ids[0], content: 'a v3', checkpoint: { name: 'three' } });
    fixture.beforeAliasRetarget = () => { throw nativeError(503, 'Unavailable'); };
    const error = await drive.rollback({ at: main, to: { kind: 'checkpoint', name: 'two' } }).catch(cause => cause);
    fixture.beforeAliasRetarget = undefined;
    assert.deepEqual([error.code, error.details.rolledBack], ['LATEST_CHECKPOINT_NOT_MOVED', true]);
    // Main holds checkpoint two; the latest view still shows checkpoint three until the host takes a checkpoint.
    assert.equal((await drive.read({ fileId: ids[0] })).content, 'a v2');
    assert.deepEqual(await readBoth(drive), ['a v3', 'b v1']);
    await drive.checkpoint({ name: 'four' });
    assert.deepEqual(await readBoth(drive), ['a v2', 'b v1']);
});

test('the latest view of a fork follows the fork\'s alias, and latest views are read-only and never a ref source', async () => {
    const { fixture, drive, ids } = await withCheckpoint();
    await drive.fork({ name: 'draft' });
    await drive.write({ at: draft, op: 'update', fileId: ids[0], content: 'a on draft', checkpoint: { name: 'draft-one' } });
    await drive.write({ at: draft, op: 'update', fileId: ids[0], content: 'a draft plain' });
    assert.equal((await drive.read({ at: latestDraft, fileId: ids[0] })).content, 'a on draft');
    assert.equal((await drive.read({ at: latest, fileId: ids[0] })).content, 'a v1');
    const start = fixture.calls.length;
    for (const at of [latest, latestDraft]) {
        await assert.rejects(drive.write({ at, ...create('/x.md') }), { code: 'INVALID_INPUT', message: 'A latest view is read-only. Write to main or a fork.' });
        await assert.rejects(drive.write({ at, ...create('/x.md'), checkpoint: { name: 'nope' } }), { code: 'INVALID_INPUT' });
        await assert.rejects(drive.fork({ at, name: 'copy' }), { code: 'INVALID_INPUT', message: 'fork copies main, a fork or a checkpoint; a latest view cannot be its source.' });
        await assert.rejects(drive.checkpoint({ at, name: 'copy' }), { code: 'INVALID_INPUT' });
        await assert.rejects(drive.rollback({ at, to: { kind: 'checkpoint', name: 'one' } }), { code: 'INVALID_INPUT' });
        await assert.rejects(drive.rollback({ at: main, to: at }), { code: 'INVALID_INPUT' });
        await assert.rejects(drive.describe({ at }), { code: 'INVALID_INPUT' });
        await assert.rejects(drive.deleteFork({ at }), { code: 'INVALID_INPUT' });
    }
    for (const at of [{ kind: 'latest', name: 'draft' }, { kind: 'latest', fork: 'main' }, { kind: 'latest', fork: 'x' }, { kind: 'latest', fork: 7 }])
        await assert.rejects(drive.read({ at, path: '/a.md' }), { code: 'INVALID_INPUT' });
    assert.equal(fixture.calls.length, start, 'rejected before any storage request');
    assert.equal((await drive.read({ at: { kind: 'latest', fork: undefined }, path: '/a.md' })).content, 'a v1');
    // After deleteFork removes the alias and the branch, the view's fork is reported missing.
    await drive.deleteFork({ at: draft });
    await assert.rejects(drive.read({ at: latestDraft, path: '/a.md' }), { code: 'BRANCH_NOT_FOUND' });
});

test('cursors at the latest view continue across an alias move by position and fail only when their file changed', async () => {
    const { drive, ids } = await withCheckpoint();
    // A listing continues by position: a file written meanwhile appears, nothing repeats.
    await drive.write({ ...create('/d.md'), checkpoint: { name: 'two' } });
    const first = await drive.list({ at: latest, limit: 1 });
    assert.deepEqual([first.files.map(file => file.path), first.next.at], [['/a.md'], latest]);
    await drive.write({ ...create('/c.md'), checkpoint: { name: 'three' } });
    const second = await drive.list(first.next);
    const third = await drive.list(second.next);
    assert.deepEqual([...second.files, ...third.files].map(file => file.path), ['/b.md', '/c.md']);
    for (const at of [main, latestDraft, { kind: 'checkpoint', name: 'one' }])
        await assert.rejects(drive.list({ at, cursor: first.next.cursor }), { code: 'CURSOR_VIEW_MISMATCH' });
    await assert.rejects(drive.list({ at: latest, cursor: (await drive.list({ limit: 1 })).next.cursor }), { code: 'CURSOR_VIEW_MISMATCH' });
    // A findText cursor that stopped inside a file is not bound to a ref: it continues while that file is unchanged.
    await drive.write({ op: 'update', fileId: ids[0], content: 'z z z', checkpoint: { name: 'four' } });
    const page = await drive.findText({ at: latest, query: 'z', limit: 1 });
    assert.equal(page.consistency, 'live');
    assert.equal(Object.hasOwn(decoded(page.next.cursor), 'i'), false);
    await drive.write({ ...create('/e.md', 'no match'), checkpoint: { name: 'five' } });
    const resumed = await drive.findText(page.next);
    assert.deepEqual(resumed.hits.map(hit => hit.range.start), [2]);
    await drive.write({ op: 'update', fileId: ids[0], content: 'z y z', checkpoint: { name: 'six' } });
    await assert.rejects(drive.findText(resumed.next), { code: 'FIND_TEXT_CURSOR_UNAVAILABLE' });
    await assert.rejects(drive.findText({ at: main, cursor: page.next.cursor }), { code: 'CURSOR_VIEW_MISMATCH' });
    // A ranged read continues while its file is unchanged and fails with READ_VERSION_CHANGED once a checkpoint changed it.
    await drive.write({ op: 'update', fileId: ids[1], content: 'b 123456', checkpoint: { name: 'long' } });
    const range = await drive.read({ at: latest, fileId: ids[1], maxChars: 2 });
    assert.deepEqual(range.next.at, latest);
    await drive.write({ ...create('/f.md'), checkpoint: { name: 'seven' } });
    const more = await drive.read(range.next);
    await drive.write({ op: 'update', fileId: ids[1], content: 'b v9', checkpoint: { name: 'eight' } });
    await assert.rejects(drive.read(more.next), { code: 'READ_VERSION_CHANGED' });
});

test('a findText scan of a fork\'s latest view is bound to the fork, like a scan of the fork itself; main\'s latest view is not', async () => {
    const { fixture, drive, since } = await setup();
    await drive.write({ operations: Array.from({ length: 20 }, (_, index) => create(`/f${String(index).padStart(2, '0')}.md`, `needle ${index}`)),
        checkpoint: { name: 'one' } });
    await drive.fork({ name: 'draft' });
    await drive.checkpoint({ at: draft, name: 'draft-one' });
    const forkPage = await drive.findText({ at: draft, query: 'needle', limit: 3 });
    const start = fixture.calls.length;
    const page = await drive.findText({ at: latestDraft, query: 'needle', limit: 3 });
    assert.equal(typeof decoded(page.next.cursor).i, 'string');
    // Two reads like the fork's own scan, the upper bound and one batch, after the fork lookup the fixture does not record.
    assert.deepEqual(reads(since(start)).map(([kind, ref]) => [kind, ref]), [['alias', 'latest-fork-draft'], ['alias', 'latest-fork-draft']]);
    assert.equal((await drive.findText(page.next)).hits.length, 3);
    // A fork deleted and created again under the same name is another fork: neither scan continues into it.
    await drive.deleteFork({ at: draft });
    await drive.fork({ name: 'draft' });
    await drive.checkpoint({ at: draft, name: 'draft-two' });
    await assert.rejects(drive.findText(forkPage.next), { code: 'FIND_TEXT_CURSOR_UNAVAILABLE' });
    await assert.rejects(drive.findText(page.next), { code: 'FIND_TEXT_CURSOR_UNAVAILABLE' });
    assert.equal(Object.hasOwn(decoded((await drive.findText({ at: latest, query: 'needle', limit: 3 })).next.cursor), 'i'), false);
});

test('a listing begun before the first checkpoint continues through the alias, bypassing the head\'s native page token', async () => {
    const { fixture, drive, since } = await setup();
    await drive.write({ operations: ['/a.md', '/b.md', '/c.md'].map(path => create(path)) });
    // One file per native page, so the cursor carries the head's native page token.
    fixture.listPageSize = 1;
    const first = await drive.list({ at: latest, limit: 2 });
    assert.equal(typeof decoded(first.next.cursor).t, 'string');
    await drive.checkpoint({ name: 'one' });
    const start = fixture.calls.length;
    const rest = await drive.list(first.next);
    assert.deepEqual(rest.files.map(file => file.path), ['/c.md']);
    // The listing continues from its position through the alias.
    assert(since(start).filter(call => call.kind === 'docs-list').every(call => call.request.ref.kind === 'alias'));
});

test('search through the latest view drops a hit whose original moved to a new checkpoint between its two requests', async () => {
    const { fixture, drive, ids } = await withCheckpoint();
    let moved = false;
    fixture.beforeRead = async request => {
        // Between the chunk query and the fetch of the originals.
        if (moved || request.ref.kind !== 'alias' || !request.ids) return;
        moved = true;
        await drive.write({ op: 'update', fileId: ids[0], content: 'a v2', checkpoint: { name: 'two' } });
    };
    const { hits } = await drive.search({ at: latest, query: 'v1', mode: 'keyword' });
    assert(moved);
    // The chunk of a v1 came from checkpoint one; its original is now a v2, so the stale chunk is not returned.
    assert.deepEqual(hits.map(hit => hit.content), ['b v1']);
});

test('file tools read the latest checkpoint with the hook or the read-only opt-in, main otherwise, and their definitions do not change', async () => {
    const { fixture, drive, since, ids } = await withCheckpoint();
    let turn = 0;
    const hosts = {
        hook: createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: [...readTools, 'write'], checkpoint: () => ({ name: `turn-${++turn}` }) }),
        optIn: createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: readTools, readLatestCheckpoint: true }),
        plain: createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: [...readTools, 'write'] }),
    };
    const inputs = { read: { fileId: ids[0] }, tree: {}, list: { limit: 1 }, search: { query: 'v1', mode: 'keyword' }, findText: { query: 'v1' } };
    for (const [host, tools] of Object.entries(hosts)) for (const [tool, input] of Object.entries(inputs)) {
        const start = fixture.calls.length;
        const result = await tools.execute(tool, input);
        assert.equal(JSON.stringify(result).includes('"at"'), false);
        const expected = host === 'plain' ? 'branch,main,true' : 'alias,latest-main,false';
        assert(reads(since(start)).length >= 1 && reads(since(start)).every(ref => ref.join() === expected), `${host} ${tool}`);
    }
    // A forwarded next continues on the same view.
    const page = await hosts.hook.execute('list', { limit: 1 });
    assert.deepEqual((await hosts.hook.execute('list', page.next)).files.map(file => file.path), ['/b.md']);
    await assert.rejects(hosts.plain.execute('list', page.next), { code: 'CURSOR_VIEW_MISMATCH' });
    const definitions = Object.values(hosts).map(tools => tools.definitions.filter(definition => definition.name !== 'write'));
    assert.deepEqual(definitions[0], definitions[1]);
    assert.deepEqual(definitions[1], definitions[2]);
    assert.deepEqual(hosts.hook.definitions, hosts.plain.definitions);
    // The opt-in is for hosts without a write tool or with the hook; it takes only true.
    assert.throws(() => createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['read', 'write'], readLatestCheckpoint: true }), { code: 'INVALID_INPUT' });
    assert.throws(() => createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['read'], readLatestCheckpoint: false }), { code: 'INVALID_INPUT' });
    createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['read', 'write'], readLatestCheckpoint: true, checkpoint: () => ({ name: 'unused' }) });
    // With the hook, the agent reads what its write left once the write returns.
    const written = await hosts.hook.execute('write', create('/new.md', 'fresh'));
    assert.equal((await hosts.hook.execute('read', { fileId: written.fileId })).content, 'fresh');
});

test('the read tool\'s size limit and a resent tag creation compose with latest reads', async t => {
    const { fixture, drive, since } = await withCheckpoint();
    let turn = 0;
    const tools = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: ['read', 'write'], checkpoint: () => ({ name: `turn-${++turn}` }), resultLimit: 1000 });
    const long = Array.from({ length: 100 }, (_, index) => `line ${index}`).join('\n');
    const written = await tools.execute('write', create('/long.md', long));
    let start = fixture.calls.length;
    const page = await tools.execute('read', { fileId: written.fileId });
    assert.equal(typeof page.notice, 'string');
    assert(page.range.end < long.length && JSON.stringify(page).length <= 1000);
    const next = await tools.execute('read', page.next);
    assert.equal(next.range.start, page.range.end);
    assert(reads(since(start)).every(ref => ref.join() === 'alias,latest-main,false'));
    // A tag creation whose source moved is sent again in the same queue turn; readers meanwhile see the earlier checkpoint.
    t.mock.method(Math, 'random', () => 0);
    const seen = [];
    let attempts = 0;
    fixture.beforeTagCreate = async () => {
        seen.push((await tools.execute('read', { path: '/new.md' })));
        if (attempts++ === 0) throw nativeError(409, 'create tag conflicted');
    };
    start = fixture.calls.length;
    await tools.execute('write', create('/new.md', 'after retry'));
    fixture.beforeTagCreate = undefined;
    assert.deepEqual(since(start).filter(call => call.kind === 'tag-create').length, 2);
    assert.deepEqual(seen, [null, null]);
    assert.equal((await tools.execute('read', { path: '/new.md' })).content, 'after retry');
});
