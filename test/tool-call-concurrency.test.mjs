import assert from 'node:assert/strict';
import test from 'node:test';
import { create, createFileTools, fileToolError, open } from '@functional-systems/memdrive';
// Internal test hook of the same module instance the package root loads; not part of the public API.
import { queueSizes } from '../dist/esm/branch-queue.js';
import { fileClient, nativeError } from './helpers/file-client.mjs';

// MCP clients can send the tool calls of one model response to the server at once. These tests overlap file tool calls
// on one store, from one tool instance or from two as two sessions of one host have, and compare the outcome with the
// same calls run one after another.
const name = 'tool-concurrency-store';
const allowed = ['read', 'tree', 'list', 'search', 'findText', 'write'];
const tick = () => new Promise(resolve => setImmediate(resolve));

test.afterEach(() => assert.deepEqual(queueSizes(), []));

/**
 * A new store, a second drive object of it as a second session of the host opens one, and file tools over either. All
 * tools of one setup read one clock that advances a minute per reading, so two runs of the same calls date them alike.
 */
async function setup() {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name });
    const other = await open({ client: fixture.client, name });
    let time = Date.parse('2026-03-02T10:00:00Z');
    const now = () => new Date(time += 60_000);
    const tools = (session = drive, options = {}) => createFileTools({ drive: session, tools: allowed, timeZone: 'UTC', agentName: 'Assistant', now, ...options });
    return { fixture, drive, other, tools };
}

/** A call's result, or its error as a host's tool transport reports it. */
const outcome = promise => promise.then(result => ({ result }), fileToolError);

/**
 * Hold the next request that reaches one of the fixture's `hooks` and that `when` accepts, until `release` is called.
 * `arrived` resolves once the request is held.
 */
function hold(fixture, hooks, when = () => true) {
    let arrive, release;
    const arrived = new Promise(resolve => { arrive = resolve; }), released = new Promise(resolve => { release = resolve; });
    const handler = async request => {
        if (!when(request)) return;
        for (const hook of hooks) fixture[hook] = undefined;
        arrive();
        await released;
    };
    for (const hook of hooks) fixture[hook] = handler;
    return { arrived, release };
}

/** Wait until `count` writes are pending in the store's queue: one holding its turn and the others waiting behind it. */
async function queued(count) {
    for (let turn = 0; turn < 1000 && queueSizes()[0] !== count; turn++) await tick();
    assert.deepEqual(queueSizes(), [count]);
}

/**
 * Run write calls so that they overlap: the first is held in its first storage mutation while the others start, and
 * `queuing` of them (by default all) are pending in the store's queue at once before it is released.
 */
async function overlapped(fixture, calls, queuing = calls.length) {
    const { arrived, release } = hold(fixture, ['beforeUpsert', 'beforeDelete']);
    const first = outcome(calls[0]());
    await arrived;
    const rest = calls.slice(1).map(call => outcome(call()));
    await queued(queuing);
    release();
    return Promise.all([first, ...rest]);
}

/** Run calls one after another, in call order. */
async function inOrder(_fixture, calls) {
    const outcomes = [];
    for (const call of calls) outcomes.push(await outcome(call()));
    return outcomes;
}

/** Every file of main, or of the view `at`, as its path and content, in path order. */
async function stored(drive, at) {
    const { files } = await drive.list({ ...(at ? { at } : {}) });
    return Promise.all(files.map(async ({ path }) => [path, (await drive.read({ ...(at ? { at } : {}), path })).content]));
}

/** File IDs and versions, which differ between stores, named by their order of appearance. */
function named(value) {
    const names = new Map();
    return JSON.parse(JSON.stringify(value, (key, item) => {
        if ((key !== 'fileId' && key !== 'version') || typeof item !== 'string') return item;
        if (!names.has(item)) names.set(item, `${key}-${names.size}`);
        return names.get(item);
    }));
}

/**
 * Run a scenario on two new stores, its calls overlapping on one and one after another in call order on the other,
 * assert that both runs observe the same outcomes and files, and return them.
 */
async function againstSequential(scenario, queuing) {
    const runs = [];
    for (const run of [overlapped, inOrder]) {
        const context = await setup();
        const calls = await scenario(context);
        const outcomes = await run(context.fixture, calls, queuing);
        runs.push(named({ outcomes, files: await stored(context.drive) }));
    }
    assert.deepEqual(runs[0], runs[1]);
    return runs[0];
}

test('two records of one day, from one session or two, are both kept once in one journal file with their own times', async () => {
    for (const sessions of [1, 2]) {
        const { outcomes, files } = await againstSequential(async ({ other, tools }) => {
            const first = tools(), second = sessions === 1 ? first : tools(other);
            return [() => first.execute('write', { op: 'record', said: 'First.' }),
                () => second.execute('write', { op: 'record', said: 'Second.', note: 'Answered.' })];
        });
        // The first record creates the day's file; the second looks up its path only after that and appends to it.
        assert.deepEqual(files, [['/journal/2026-03-02.md', '- 10:01 First.\n\n- 10:02 Second.\n  - Assistant → Answered.\n']], `${sessions}`);
        assert.deepEqual(outcomes.map(({ result }) => [result.fileId, result.path, result.createdAt, result.modifiedAt]), [
            ['fileId-0', '/journal/2026-03-02.md', '2026-03-02T10:01:00.000Z', '2026-03-02T10:01:00.000Z'],
            ['fileId-0', '/journal/2026-03-02.md', '2026-03-02T10:01:00.000Z', '2026-03-02T10:02:00.000Z']], `${sessions}`);
    }
});

test('a record overlapping a create of a document or an append to another file leaves both as one after the other would', async () => {
    const record = { op: 'record', said: 'Start a plan for the trip.', note: 'Started /projects/trip.md.' };
    for (const change of [{ op: 'create', path: '/projects/trip.md', content: 'Trip.' }, { op: 'append', path: '/projects/plan.md', content: 'More.' }])
        for (const recordFirst of [true, false]) {
            const { outcomes, files } = await againstSequential(async ({ tools }) => {
                const tool = tools();
                await tool.execute('write', { op: 'create', path: '/projects/plan.md', content: 'Plan.' });
                const calls = [() => tool.execute('write', record), () => tool.execute('write', change)];
                return recordFirst ? calls : calls.reverse();
            });
            const label = `${change.op}, record ${recordFirst ? 'first' : 'second'}`;
            assert(outcomes.every(({ result }) => result), label);
            assert.deepEqual(files.map(([path]) => path), ['/journal/2026-03-02.md', '/projects/plan.md', ...change.op === 'create' ? ['/projects/trip.md'] : []], label);
        }
});

test('two creates of one path, from one session or two, create one file and the later fails with PATH_EXISTS', async () => {
    for (const sessions of [1, 2]) {
        const { outcomes, files } = await againstSequential(async ({ other, tools }) => {
            const first = tools(), second = sessions === 1 ? first : tools(other);
            return [() => first.execute('write', { op: 'create', path: '/notes/a.md', content: 'One.' }),
                () => second.execute('write', { op: 'create', path: '/notes/a.md', content: 'Two.' })];
        });
        assert.deepEqual([outcomes[0].result?.path, outcomes[1].error?.code], ['/notes/a.md', 'PATH_EXISTS'], `${sessions}`);
        assert.deepEqual(files, [['/notes/a.md', 'One.']], `${sessions}`);
    }
});

test('versioned updates and deletes overlapping other changes succeed or fail as they would one after the other', async () => {
    // Two full-content updates read at one version: the first replaces the content and the second fails with FILE_CHANGED.
    const replaced = await againstSequential(async ({ tools }) => {
        const tool = tools();
        await tool.execute('write', { op: 'create', path: '/plan.md', content: 'Friday.' });
        const { files: [{ fileId, version }] } = await tool.execute('read', { paths: ['/plan.md'] });
        return ['Monday.', 'Tuesday.'].map(content => () => tool.execute('write', { op: 'update', fileId, version, content }));
    });
    assert.equal(typeof replaced.outcomes[0].result?.version, 'string');
    assert.deepEqual([replaced.outcomes[1].error?.code, replaced.outcomes[1].error?.details.fileId], ['FILE_CHANGED', 'fileId-0']);
    assert.deepEqual(replaced.files, [['/plan.md', 'Monday.']]);

    for (const editFirst of [true, false]) {
        // An exact edit and an append, in either order, both apply.
        const edited = await againstSequential(async ({ tools }) => {
            const tool = tools();
            const { fileId } = await tool.execute('write', { op: 'create', path: '/plan.md', content: 'Meet on Friday.' });
            const calls = [() => tool.execute('write', { op: 'update', fileId, edits: [{ oldText: 'Friday', newText: 'Monday' }] }),
                () => tool.execute('write', { op: 'append', fileId, content: 'Bring the slides.' })];
            return editFirst ? calls : calls.reverse();
        });
        assert(edited.outcomes.every(({ result }) => result), `edit ${editFirst ? 'first' : 'second'}`);
        assert.deepEqual(edited.files, [['/plan.md', 'Meet on Monday.\n\nBring the slides.\n']]);

        // A delete with the version of a whole read and an edit: whichever comes second fails.
        const deleted = await againstSequential(async ({ tools }) => {
            const tool = tools();
            await tool.execute('write', { op: 'create', path: '/plan.md', content: 'Meet on Friday.' });
            const { files: [{ fileId, version }] } = await tool.execute('read', { paths: ['/plan.md'] });
            const calls = [() => tool.execute('write', { op: 'update', fileId, edits: [{ oldText: 'Friday', newText: 'Monday' }] }),
                () => tool.execute('write', { op: 'delete', fileId, version })];
            return editFirst ? calls : calls.reverse();
        });
        assert.deepEqual(deleted.outcomes.map(({ result, error }) => result ? 'ok' : error.code), editFirst ? ['ok', 'FILE_CHANGED'] : ['ok', 'FILE_NOT_FOUND']);
        assert.deepEqual(deleted.files, editFirst ? [['/plan.md', 'Meet on Monday.']] : []);
    }
});

/** The read tools' results for a store holding /a.md and /b.md, with /c.md read when it exists. */
const readAll = tool => Promise.all([tool.execute('read', { paths: ['/a.md', '/b.md', '/c.md'] }), tool.execute('list', {}), tool.execute('tree', {}),
    tool.execute('search', { query: 'text' }), tool.execute('findText', { query: 'text' })]);
const readNames = ['read', 'list', 'tree', 'search', 'findText'];

test('read tools overlapping a write return what they return after it on main, and before it on the latest checkpoint', async () => {
    const writes = [
        // A created file is stored in one request, which the write then confirms.
        { hook: 'afterUpsert', input: () => ({ op: 'create', path: '/c.md', content: 'Gamma text.' }) },
        // An edited file's new original and chunks are stored before its old chunks are removed.
        { hook: 'afterUpsert', stale: true, input: ({ a }) => ({ op: 'update', fileId: a, edits: [{ oldText: 'Alpha', newText: 'Changed alpha' }] }) },
        // A deleted file's original is removed before its chunks.
        { hook: 'afterDelete', stale: true, input: ({ b }) => ({ op: 'delete', fileId: b }) },
    ];
    for (const checkpointed of [false, true]) for (const { hook, stale, input } of writes) {
        const { fixture, tools } = await setup();
        let turn = 0;
        const tool = tools(undefined, checkpointed ? { checkpoint: () => ({ name: `turn-${++turn}` }) } : {});
        const [a, b] = await tool.execute('write', { operations: [{ op: 'create', path: '/a.md', content: 'Alpha text.' }, { op: 'create', path: '/b.md', content: 'Beta text.' }] });
        const before = await readAll(tool);
        const { arrived, release } = hold(fixture, [hook]);
        let settled = false;
        const write = tool.execute('write', input({ a: a.fileId, b: b.fileId })).finally(() => { settled = true; });
        await arrived;
        // Main now holds chunks that no original uses: a search that returned them would show text of another version
        // or of no file.
        const docs = fixture.collections.get(name).branches.get('main').docs;
        assert.equal([...docs.values()].some(doc => doc.kind === 'chunk' && docs.get(`file:${doc.fileId}`)?.revision !== doc.revision), stale === true);
        const during = await readAll(tool);
        assert.equal(settled, false, 'the reads ran while the write was in progress');
        release();
        await write;
        const after = await readAll(tool);
        const expected = checkpointed ? before : after;
        readNames.forEach((label, index) => assert.deepEqual(during[index], expected[index], `${label} during ${hook}${checkpointed ? ' with checkpoints' : ''}`));
    }
});

test('a search or findText with a write between its storage requests returns no hit without its file or from another version', async () => {
    const reads = {
        // search reads chunks, then the originals of the files they belong to.
        search: { hooks: ['beforeFetch'], when: () => true, call: tool => tool.execute('search', { query: 'text' }) },
        // findText reads the last original ID of the scan, then the originals with their text.
        findText: { hooks: ['beforeRead'], when: request => request.fields?.include?.includes('body'), call: tool => tool.execute('findText', { query: 'text' }) },
    };
    for (const [label, { hooks, when, call }] of Object.entries(reads)) for (const change of ['edit', 'delete']) {
        const { fixture, tools } = await setup();
        const tool = tools();
        const [a, b] = await tool.execute('write', { operations: [{ op: 'create', path: '/a.md', content: 'Alpha text.' }, { op: 'create', path: '/b.md', content: 'Beta text.' }] });
        const before = await call(tool);
        const { arrived, release } = hold(fixture, hooks, when);
        const read = call(tool);
        await arrived;
        await tool.execute('write', change === 'edit' ? { op: 'update', fileId: a.fileId, edits: [{ oldText: 'Alpha', newText: 'Changed alpha' }] }
            : { op: 'delete', fileId: b.fileId });
        release();
        const { hits } = await read;
        const after = await call(tool);
        // Every hit is one the same read returns after the write; search can leave out a hit of a file the write changed
        // between its two requests.
        assert(hits.every(hit => after.hits.some(other => JSON.stringify(other) === JSON.stringify(hit))), `${label} after ${change}`);
        assert.notDeepEqual(hits, before.hits, `${label} after ${change}`);
        if (label === 'findText' || change === 'delete') assert.deepEqual(hits, after.hits, `${label} after ${change}`);
    }
});

test('with a checkpoint hook, overlapping writes name one checkpoint each in the order they are applied and return once it is the latest', async () => {
    for (const sessions of [1, 2]) {
        const { fixture, drive, other, tools } = await setup();
        const names = [];
        const checkpoint = () => {
            names.push(`turn-${names.length + 1}`);
            return { name: names.at(-1) };
        };
        const first = tools(drive, { checkpoint }), second = sessions === 1 ? first : tools(other, { checkpoint });
        await first.execute('write', { op: 'create', path: '/a.md', content: 'A.' });
        // Hold the first write's move of the latest checkpoint: its files and its checkpoint's tag are stored by then.
        const { arrived, release } = hold(fixture, ['beforeAliasRetarget']);
        let acknowledged = false;
        const one = first.execute('write', { op: 'create', path: '/b.md', content: 'B.' }).finally(() => { acknowledged = true; });
        await arrived;
        const two = second.execute('write', { op: 'record', said: 'Saved B.' });
        await queued(2);
        assert.equal(fixture.collections.get(name).tags.has('checkpoint-turn-2'), true);
        assert.equal(acknowledged, false, 'a write returns only once its checkpoint is the latest');
        release();
        await Promise.all([one, two]);
        assert.deepEqual(names, ['turn-1', 'turn-2', 'turn-3']);
        assert.deepEqual(fixture.calls.filter(call => call.kind === 'tag-create').map(call => call.request.tagName), names.map(label => `checkpoint-${label}`));
        assert.deepEqual((await drive.describe()).latestCheckpoint, { at: { kind: 'checkpoint', name: 'turn-3' } });
        // Each checkpoint holds its own write and the writes applied before it.
        const paths = async label => (await stored(drive, { kind: 'checkpoint', name: label })).map(([path]) => path);
        assert.deepEqual(await paths('turn-2'), ['/a.md', '/b.md'], `${sessions}`);
        assert.deepEqual(await paths('turn-3'), ['/a.md', '/b.md', '/journal/2026-03-02.md'], `${sessions}`);
    }
});

/**
 * Tools whose checkpoint hook waits on its first call until `release` is called; `called` resolves once it waits. Every
 * call names the checkpoint by the order the hook was called in.
 */
async function slowFirstHook() {
    const context = await setup();
    let call, release, turn = 0;
    const called = new Promise(resolve => { call = resolve; }), released = new Promise(resolve => { release = resolve; });
    const tool = context.tools(undefined, { checkpoint: async () => {
        const name = `turn-${++turn}`;
        if (turn === 1) { call(); await released; }
        return { name };
    } });
    return { ...context, tool, called, release };
}

test('overlapping records whose checkpoint hook answers out of order are dated in the order they are applied', async () => {
    const { drive, tool, called, release } = await slowFirstHook();
    let settled = false;
    const first = tool.execute('write', { op: 'record', said: 'First.' }).finally(() => { settled = true; });
    await called;
    const second = await tool.execute('write', { op: 'record', said: 'Second.' });
    assert.equal(settled, false, 'the second call finished while the first waited for its checkpoint name');
    release();
    const result = await first;
    // As if the second call had run first: each entry's minute, and its file's modifiedAt, come from a clock reading
    // taken in the order the writes were applied, so the journal reads in time order.
    assert.equal((await drive.read({ path: '/journal/2026-03-02.md' })).content, '- 10:01 Second.\n\n- 10:02 First.\n');
    assert.deepEqual([second.modifiedAt, result.modifiedAt], ['2026-03-02T10:01:00.000Z', '2026-03-02T10:02:00.000Z']);
});

// The tools await the host's checkpoint hook before the write enters the store's queue, so when write calls overlap and
// the hook answers a later call sooner, that call's write and checkpoint go first. Each checkpoint still follows its own
// write in the queue; only the order the names were handed out differs from the order of the changes they capture.
test('a checkpoint follows its own write when the hook answers overlapping calls out of order', async () => {
    const { fixture, tool, called, release } = await slowFirstHook();
    const first = tool.execute('write', { op: 'create', path: '/first.md', content: 'First.' });
    await called;
    await tool.execute('write', { op: 'create', path: '/second.md', content: 'Second.' });
    release();
    await first;
    const steps = fixture.calls.filter(call => call.kind === 'upsert' || call.kind === 'tag-create')
        .map(call => call.kind === 'upsert' ? call.request.docs[0].path : call.request.tagName);
    assert.deepEqual(steps, ['/second.md', 'checkpoint-turn-2', '/first.md', 'checkpoint-turn-1']);
});

test('a checkpoint that fails for one of two overlapping writes leaves the other write as it would be alone', async () => {
    const cases = [
        // The first write's tag creation fails: it is restored to the checkpoint before it, and the second runs after.
        { label: 'first tag', tag: 'checkpoint-turn-2', codes: ['CHECKPOINT_WRITE_FAILED', 'ok'], paths: ['/journal/2026-03-02.md', '/kept.md'] },
        { label: 'second tag', tag: 'checkpoint-turn-3', codes: ['ok', 'CHECKPOINT_WRITE_FAILED'], paths: ['/first.md', '/kept.md'] },
        // The hook throws for the second call, which then fails before any storage request.
        { label: 'second hook', hook: 3, codes: ['ok', 'TOOL_EXECUTION_FAILED'], paths: ['/first.md', '/kept.md'] },
    ];
    for (const { label, tag, hook, codes, paths } of cases) {
        const { outcomes, files } = await againstSequential(async ({ fixture, tools }) => {
            let turn = 0;
            const tool = tools(undefined, { checkpoint: () => {
                if (++turn === hook) throw new Error('The host could not name a checkpoint.');
                return { name: `turn-${turn}` };
            } });
            await tool.execute('write', { op: 'create', path: '/kept.md', content: 'Kept.' });
            fixture.beforeTagCreate = tagName => { if (tagName === tag) throw nativeError(503, 'Unavailable'); };
            return [() => tool.execute('write', { op: 'create', path: '/first.md', content: 'First.' }),
                () => tool.execute('write', { op: 'record', said: 'Second.' })];
        }, hook === undefined ? 2 : 1);
        assert.deepEqual(outcomes.map(({ result, error }) => result ? 'ok' : error.code), codes, label);
        assert.deepEqual(files.map(([path]) => path), paths, label);
        for (const { error } of outcomes) if (error?.code === 'CHECKPOINT_WRITE_FAILED') assert.equal(error.details.restored, true, label);
    }
});

test('results over the result limit stay whole for writes and restart for reads that a write overlaps', async () => {
    // The limit bounds read and search results; a write result is never cut, also beside another write.
    const { outcomes } = await againstSequential(async ({ tools }) => {
        const tool = tools(undefined, { resultLimit: 100 });
        return [() => tool.execute('write', { operations: ['/a.md', '/b.md', '/c.md'].map(path => ({ op: 'create', path, content: path })) }),
            () => tool.execute('write', { op: 'record', said: 'Saved three files.' })];
    });
    assert.deepEqual(outcomes[0].result.map(file => file.path), ['/a.md', '/b.md', '/c.md']);
    assert(JSON.stringify(outcomes[0].result).length > 100);

    // A read cut by the limit while a write is in progress shows the file before it; its next request then restarts.
    const { fixture, tools } = await setup();
    const tool = tools(undefined, { resultLimit: 400 });
    const content = Array.from({ length: 40 }, (_, line) => `Line ${line + 1}.`).join('\n');
    const { fileId } = await tool.execute('write', { op: 'create', path: '/long.md', content });
    const { arrived, release } = hold(fixture, ['beforeUpsert']);
    const append = tool.execute('write', { op: 'append', fileId, content: 'Added.' });
    await arrived;
    const page = await tool.execute('read', { path: '/long.md' });
    assert(page.next !== undefined && content.startsWith(page.content) && page.content.length < content.length);
    release();
    await append;
    assert.equal((await tool.execute('read', page.next).catch(fileToolError)).error.code, 'READ_VERSION_CHANGED');
});
