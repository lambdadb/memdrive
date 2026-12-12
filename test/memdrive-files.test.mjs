import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { create, createFileTools, destroy, fileToolError, open } from '@functional-systems/memdrive';
import { fileClient, nativeError } from './helpers/file-client.mjs';

// The CommonJS build is a separate SDK copy with its own branch queues, so it
// races this module's writers the way another process would.
const separateCopy = createRequire(import.meta.url)('@functional-systems/memdrive');
// If both imports ever shared one module instance, the race tests below would wait forever.
assert.notEqual(separateCopy.open, open, 'the CommonJS build must be a separate module instance');

const request = (path, content = '') => ({ op: 'create', path, content });
const fork = name => ({ kind: 'fork', name });
const checkpoint = name => ({ kind: 'checkpoint', name });
const research = fork('research');

test('file stores round-trip exact text and empty originals by path and stable ID', async () => {
    const fixture = fileClient();
    const { client, calls } = fixture;
    const drive = await create({ client, name: 'workspace' });
    assert.deepEqual(await drive.fork({ name: 'research' }), { at: research });
    const path = '/notes/한글 "draft":*?.md';
    const content = '﻿# Task\r\n  café\t😀\n\u0000\n';
    const file = await drive.write({ at: research, ...request(path, content) });
    const empty = await drive.write({ at: research, ...request('/empty.txt') });
    assert.notEqual(empty.fileId, file.fileId);
    assert.notEqual(file.fileId, path);
    assert.deepEqual(file, { fileId: file.fileId, createdAt: file.createdAt, modifiedAt: file.modifiedAt, path, version: file.version });

    const otherClient = { ...client };
    const reopened = await open({ client: otherClient, name: 'workspace' });
    assert.notStrictEqual(reopened, drive);
    assert.deepEqual(await reopened.read({ at: research, path }), { ...file, content });
    assert.deepEqual(await reopened.read({ at: research, fileId: file.fileId }), { ...file, content });
    assert.deepEqual(await reopened.read({ at: research, path: empty.path }), { ...empty, content: '' });
    assert.equal(await drive.read({ fileId: file.fileId }), null);
    assert.equal(await drive.read({ at: { kind: 'main' }, fileId: file.fileId }), null);
    const { at: alternate } = await drive.fork({ name: 'alternate' });
    assert.equal(await drive.read({ at: alternate, path }), null);
    assert.notEqual((await drive.write({ at: alternate, ...request(path) })).fileId, file.fileId);

    const writes = calls.filter(call => call.kind === 'upsert');
    assert.deepEqual(writes.map(call => call.request.branch), ['fork-research', 'fork-research', 'fork-alternate']);
    const [chunk, original] = writes[0].request.docs;
    const { revision, chunking, ...storedOriginal } = original;
    // The version a write returns and a read by path or fileId carries is the original's stored revision.
    assert.equal(revision, file.version);
    assert.deepEqual(chunking, { strategy: 'boundary', version: '4' });
    assert.deepEqual(storedOriginal, {
        id: `file:${file.fileId}`, kind: 'file', fileId: file.fileId, path, body: content, createdAt: file.createdAt, modifiedAt: file.modifiedAt,
        fileName: '한글 "draft":*?.md', ancestorPaths: ['/', '/notes/'],
    });
    assert.equal(chunk.kind, 'chunk');
    assert.equal(chunk.content, content);
    assert.equal(chunk.start, 0);
    assert.equal(chunk.end, content.length);
    assert.deepEqual(writes[1].request.docs[0].ancestorPaths, ['/']);
    assert.equal(calls.filter(call => call.kind === 'fetch').every(call => call.request.consistentRead), true);
    const lookup = calls.find(call => call.kind === 'query').request;
    assert.deepEqual(lookup, {
        // Large enough to see every file at a destination, including ones that share it.
        size: 1000, ref: { kind: 'branch', name: 'fork-research' }, consistentRead: true, includeVectors: false,
        fields: { include: ['id', 'kind', 'fileId', 'path'] },
        query: { bool: [
            { queryString: { query: '"file"', defaultField: 'kind' }, occur: 'filter' },
            { queryString: { query: JSON.stringify(path), defaultField: 'path' }, occur: 'filter' },
        ] },
    });
});

test('omitted at reads and writes the main branch directly, isolated from forks', async () => {
    const fixture = fileClient();
    const { calls } = fixture;
    const drive = await create({ client: fixture.client, name: 'workspace' });
    const file = await drive.write(request('/main.txt', 'on main'));
    assert.deepEqual(calls.filter(call => call.kind === 'upsert').map(call => call.request.branch), ['main']);
    assert.deepEqual(await drive.read({ at: { kind: 'main' }, fileId: file.fileId }), await drive.read({ fileId: file.fileId }));
    assert.equal((await drive.read({ path: '/main.txt' })).content, 'on main');
    // Main reads are consistent branch reads; there is no published tag.
    assert.deepEqual(calls.filter(call => call.kind === 'fetch').map(call => [call.request.ref, call.request.consistentRead]).at(-1),
        [{ kind: 'branch', name: 'main' }, true]);
    assert.equal(calls.some(call => call.kind === 'tag-create' || call.kind === 'branch-create'), false);

    await drive.fork({ name: 'research' });
    await drive.write({ at: research, op: 'update', fileId: file.fileId, content: 'fork edit' });
    const added = await drive.write({ at: { kind: 'main' }, operations: [request('/later.txt', 'main only')] });
    assert.equal((await drive.read({ fileId: file.fileId })).content, 'on main');
    assert.equal((await drive.read({ at: research, fileId: file.fileId })).content, 'fork edit');
    assert.equal(await drive.read({ at: research, fileId: added[0].fileId }), null);
    assert.deepEqual(await drive.list(), await drive.list({ at: { kind: 'main' } }));
    assert.deepEqual((await drive.write({ op: 'delete', fileId: file.fileId })), { fileId: file.fileId });
    assert.equal(await drive.read({ fileId: file.fileId }), null);
    assert.equal((await drive.read({ at: research, fileId: file.fileId })).content, 'fork edit');
});

test('checkpoints reject writes before storage access', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    await drive.write(request('/kept.txt'));
    await drive.checkpoint({ name: 'saved' });
    const before = fixture.calls.length;
    await assert.rejects(drive.write({ at: checkpoint('saved'), ...request('/x.txt') }), { code: 'INVALID_INPUT', message: /read-only/ });
    await assert.rejects(drive.write({ at: checkpoint('saved'), operations: [request('/x.txt')] }), { code: 'INVALID_INPUT' });
    await assert.rejects(drive.write({ at: research, operations: [request('/x.txt')], op: 'create' }), { code: 'INVALID_INPUT' });
    for (const removed of ['diff', 'merge', 'status', 'history', 'configure']) assert.equal(drive[removed], undefined);
    assert.equal(fixture.calls.length, before);
});

test('invalid at shapes are rejected before storage access', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    await drive.fork({ name: 'research' });
    const before = fixture.calls.length;
    for (const at of [null, 'main', [], {}, { kind: 'main', name: 'main' }, { kind: 'fork' }, { kind: 'fork', name: 'main' },
        { kind: 'fork', name: 'ab' }, { kind: 'fork', name: 'x'.repeat(48) }, { kind: 'fork', name: 'bad/name' },
        { kind: 'checkpoint', name: 'x'.repeat(42) }, { kind: 'fork', name: 'research', extra: true },
        { fork: 'research' }, { kind: 'branch', name: 'research' }]) {
        await assert.rejects(drive.read({ at, path: '/a' }), { code: 'INVALID_INPUT' }, JSON.stringify(at));
        await assert.rejects(drive.list({ at }), { code: 'INVALID_INPUT' });
        await assert.rejects(drive.write({ at, ...request('/a') }), { code: 'INVALID_INPUT' });
    }
    assert.equal(fixture.calls.length, before);
});

test('path uniqueness is checked before writing but is best effort across separate SDK copies', async () => {
    const fixture = fileClient();
    const { client, calls } = fixture;
    const drive = await create({ client, name: 'workspace' });
    await drive.write(request('/a.txt', 'first'));
    await assert.rejects(drive.write(request('/a.txt', 'second')), { code: 'PATH_EXISTS', details: { paths: ['/a.txt'] } });
    assert.equal(calls.filter(call => call.kind === 'upsert').length, 1);
    // Writers in separate SDK copies or processes both pass the read-then-write check; nothing orders them.
    const reopened = await separateCopy.open({ client, name: 'workspace' });
    let arrived = 0, release;
    const bothChecked = new Promise(resolve => { release = resolve; });
    fixture.beforeUpsert = async () => { if (++arrived === 2) release(); await bothChecked; };
    const raced = await Promise.all([drive.write(request('/b.txt', 'one')), reopened.write(request('/b.txt', 'two'))]);
    assert.notEqual(raced[0].fileId, raced[1].fileId);
});

test('an uncertain write is reported with its targets and does not block later writes', async () => {
    const fixture = fileClient();
    const { client, calls } = fixture;
    const drive = await create({ client, name: 'workspace' });
    await drive.fork({ name: 'research' });
    fixture.beforeUpsert = body => {
        if (body.docs[0].path === '/a.txt') throw new Error('Connection lost');
    };
    let details;
    await assert.rejects(drive.write({ at: research, ...request('/a.txt', 'exact') }), error => {
        assert.equal(error.code, 'WRITE_UNCONFIRMED');
        assert.equal(error.status, undefined);
        details = error.details;
        assert.equal(details.path, '/a.txt');
        assert.equal(details.stage, 'write-original');
        return true;
    });
    // No fence: the caller inspects and decides. A retry is an ordinary new write.
    fixture.beforeUpsert = undefined;
    assert.equal(await drive.read({ at: research, fileId: details.fileId }), null);
    const retried = await drive.write({ at: research, ...request('/a.txt', 'retried') });
    assert.equal((await drive.read({ at: research, fileId: retried.fileId })).content, 'retried');
    assert.equal(calls.filter(call => call.kind === 'upsert').length, 2);
    // A definite rejection keeps its status and is not reported as uncertain.
    fixture.beforeUpsert = () => { throw Object.assign(new Error('Too large'), { statusCode: 413 }); };
    await assert.rejects(drive.write({ at: research, ...request('/b.txt') }), { code: 'DATABASE_ERROR', status: 413 });
});

test('invalid paths, unsupported targets and legacy collections fail without writes', async () => {
    const { client, calls } = fileClient();
    await client.createCollection({ collectionName: 'legacy', indexConfigs: { memId: { type: 'keyword' } },
        tags: { 'memory.format': 'mems-v0' } });
    await assert.rejects(open({ client, name: 'legacy' }), { code: 'INCOMPATIBLE_STORE' });
    await assert.rejects(open({ client, name: 'absent' }), { code: 'STORE_NOT_FOUND' });
    const drive = await create({ client, name: 'workspace' });
    await assert.rejects(open({ client, name: 'workspace', at: research }), { code: 'INVALID_INPUT' });
    await assert.rejects(drive.read({ at: fork('absent'), path: '/a' }), { code: 'BRANCH_NOT_FOUND', status: 404 });
    await assert.rejects(drive.write({ at: fork('absent'), ...request('/a') }), { code: 'BRANCH_NOT_FOUND', status: 404 });
    await assert.rejects(drive.read({ at: checkpoint('absent'), path: '/a' }), { code: 'CHECKPOINT_NOT_FOUND', status: 404 });
    await assert.rejects(drive.fork({ name: 'main' }), { code: 'INVALID_INPUT' });
    await drive.fork({ name: 'research' });
    for (const path of ['relative', '/', '/a//b', '/a/../b', '/a/./b', '/a/', '/a\\b', '/a\n']) {
        await assert.rejects(drive.write({ at: research, ...request(path) }), { code: 'INVALID_INPUT' });
    }
    await assert.rejects(drive.write({ at: research, ...request('/bad', '\uD800') }), { code: 'INVALID_INPUT' });
    await assert.rejects(drive.read({ at: research, path: '/a', fileId: 'invalid' }), { code: 'INVALID_INPUT' });
    const stop = new AbortController();
    stop.abort();
    await assert.rejects(drive.write({ at: research, ...request('/valid') }, { signal: stop.signal }), { code: 'ABORTED' });
    assert.equal(calls.some(call => call.kind === 'upsert'), false);
});

test('batched writes and reads share requests, propagate metadata, and validate before dispatch', async () => {
    const fixture = fileClient();
    const { client, calls } = fixture;
    const metadataSchema = { topic: { type: 'string', description: 'Original topic.' }, ordinal: { type: 'number' } };
    const labels = { 'eval.owner': 'test', 'eval.scope': 'synthetic' };
    const drive = await create({ client, name: 'workspace', labels, metadataSchema, textSearch: { analyzers: ['english'] } });
    await drive.fork({ name: 'research' });
    const before = calls.length;
    const [first, second] = await drive.write({ at: research, operations: [
        { ...request('/first', 'Original content.'), metadata: { topic: 'math', ordinal: 2 } },
        request('/second', '   \n'),
    ] });
    assert.deepEqual(calls.slice(before).map(call => call.kind), ['query', 'upsert', 'fetch']);
    assert.deepEqual(first.metadata, { topic: 'math', ordinal: 2 });
    assert.equal(second.path, '/second');
    const docs = calls.find(call => call.kind === 'upsert').request.docs;
    assert.equal(docs.length, 3);
    assert.deepEqual(docs[0].metadata, first.metadata);
    assert.equal(docs[2].kind, 'file');

    const reopened = await open({ client: { ...client }, name: 'workspace' });
    const description = await reopened.describe();
    assert.deepEqual(description.labels, labels);
    assert.deepEqual(description.metadataSchema, metadataSchema);
    assert.deepEqual(description.textSearch, { analyzers: ['english'] });
    assert.deepEqual(fixture.collections.get('workspace').metadata.indexConfigs.embedding.embedding.sources, [{ field: 'embeddingText', type: 'text' }]);
    assert.deepEqual(await reopened.read({ at: research, paths: ['/second', '/missing', '/first'] }),
        [{ ...second, content: '   \n' }, { ...first, content: 'Original content.' }]);

    await assert.rejects(reopened.write({ at: research, operations: [request('/untouched'), request('/first')] }), { code: 'PATH_EXISTS' });
    await assert.rejects(reopened.write({ at: research, operations: [request('/untouched'), request('/untouched')] }), { code: 'INVALID_INPUT' });
    await assert.rejects(reopened.write({ at: research, ...request('/invalid'), metadata: { ordinal: '2' } }), { code: 'INVALID_INPUT' });
    assert.equal(await reopened.read({ at: research, path: '/untouched' }), null);
    assert.equal(calls.filter(call => call.kind === 'upsert').length, 1);
});

test('write results are the list entries of the written files with their stored version, without content, in every request form', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace', metadataSchema: { topic: { type: 'string' } } });
    await drive.fork({ name: 'research' });
    const by = { user: 'user-1', agent: 'agent-1' };
    /**
     * Each written file equals its list entry on the written view with the version a read of it returns; each of the
     * `deleted` IDs is { fileId }.
     */
    const listed = async (result, at, deleted = []) => {
        const entries = new Map((await drive.list({ at })).files.map(file => [file.fileId, file]));
        for (const file of [result].flat()) {
            assert.equal(Object.hasOwn(file, 'content'), false);
            assert.deepEqual(file, deleted.includes(file.fileId) ? { fileId: file.fileId }
                : { ...entries.get(file.fileId), version: (await drive.read({ at, fileId: file.fileId })).version });
        }
        return result;
    };
    for (const at of [{ kind: 'main' }, research]) {
        const created = await listed(await drive.write({ at, by, ...request('/a.md', 'Alpha.'), metadata: { topic: 'x' } }), at);
        await listed(await drive.write({ at, op: 'update', fileId: created.fileId, edits: [{ oldText: 'Alpha', newText: 'Beta' }] }), at);
        await listed(await drive.write({ at, by, op: 'update', fileId: created.fileId, content: 'Gamma.' }), at);
        await listed(await drive.write({ at, op: 'update', fileId: created.fileId, newPath: '/moved/a.md' }), at);
        await listed(await drive.write({ at, op: 'update', fileId: created.fileId, metadata: {} }), at);
        await listed(await drive.write({ at, op: 'append', fileId: created.fileId, content: 'By ID.' }), at);
        await listed(await drive.write({ at, op: 'append', path: '/moved/a.md', content: 'By path.' }), at);
        await listed(await drive.write({ at, by, op: 'append', path: '/journal/day.md', content: 'New file.' }), at);
        const doomed = await listed(await drive.write({ at, ...request('/doomed.md') }), at);
        const batch = await listed(await drive.write({ at, operations: [request('/b.md', 'B.'), { op: 'append', path: '/journal/day.md', content: 'Again.' },
            { op: 'update', fileId: created.fileId, newPath: '/c.md' }, { op: 'delete', fileId: doomed.fileId }] }), at, [doomed.fileId]);
        assert.deepEqual(batch.map(file => file.path), ['/b.md', '/journal/day.md', '/c.md', undefined]);
        assert.deepEqual(batch[3], { fileId: doomed.fileId });
        const saved = await drive.write({ at, op: 'append', path: '/journal/day.md', content: 'Saved.', checkpoint: { name: `one-${at.kind}` } });
        await listed(saved.result, at);
        const savedBatch = await drive.write({ at, operations: [{ op: 'update', fileId: batch[0].fileId, content: 'B2.' }, request('/d.md', 'D.')],
            checkpoint: { name: `two-${at.kind}` } });
        await listed(savedBatch.result, at);
        // The stored text is read, not returned.
        assert.equal((await drive.read({ at, fileId: created.fileId })).content, 'Gamma.\n\nBy ID.\n\nBy path.\n');
        assert.equal((await drive.read({ at, path: '/journal/day.md' })).content, 'New file.\n\nAgain.\n\nSaved.\n');
    }
});

test('managed stores analyze only the embedded chunk text, index original bodies and filenames for substrings alone, and reject other index shapes', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace', textSearch: { analyzers: ['english'] } });
    const configs = () => fixture.collections.get('workspace').metadata.indexConfigs;
    const substringOnly = { type: 'text', analyzers: [], substringIndex: true };
    assert.deepEqual([configs().body, configs().fileName], [substringOnly, substringOnly]);
    assert.equal(Object.hasOwn(configs(), 'content'), false);
    assert.deepEqual(configs().embeddingText, { type: 'text', analyzers: ['english'] });
    // Originals round-trip and serve literal scans and filename filters, including Korean text.
    await drive.fork({ name: 'research' });
    const content = '회의록: 한글 검색과 한글 원문';
    const file = await drive.write({ at: research, ...request('/notes/회의.md', content) });
    assert.equal((await drive.read({ at: research, fileId: file.fileId })).content, content);
    assert.deepEqual((await drive.findText({ at: research, query: '한글' })).hits.map(hit => hit.range.start), [5, 12]);
    assert.deepEqual(paths(await drive.list({ at: research, nameContains: '회의' })), ['/notes/회의.md']);
    const original = structuredClone(configs());
    for (const change of [
        indexes => { indexes.body = { type: 'text', analyzers: ['english'] }; },
        indexes => { indexes.body = { type: 'keyword' }; },
        indexes => { delete indexes.body; },
        indexes => { indexes.body = { ...substringOnly, analyzers: ['standard'] }; },
        indexes => { indexes.fileName = { type: 'keyword' }; },
        indexes => { indexes.fileName = { type: 'text', analyzers: ['standard'] }; },
        indexes => { delete indexes.fileName; },
        indexes => { indexes.content = { type: 'text', analyzers: ['english'] }; },
        indexes => { indexes.content = { type: 'keyword' }; },
        indexes => { indexes.embeddingText = { type: 'keyword' }; },
        indexes => { delete indexes.embeddingText; },
    ]) {
        change(configs());
        await assert.rejects(open({ client: { ...fixture.client }, name: 'workspace' }),
            { code: 'INCOMPATIBLE_STORE', message: 'The collection is not a compatible MemDrive file store.' });
        fixture.collections.get('workspace').metadata.indexConfigs = structuredClone(original);
    }
    assert.deepEqual((await open({ client: { ...fixture.client }, name: 'workspace' }).then(store => store.describe())).textSearch, { analyzers: ['english'] });
});

test('managed stores of both earlier index layouts fail to open, and destroy still deletes them', async () => {
    const fixture = fileClient();
    const { client } = fixture;
    await create({ client, name: 'current' });
    const { embeddingText, body, fileName, ...unindexed } = fixture.collections.get('current').metadata.indexConfigs;
    assert.deepEqual(embeddingText, { type: 'text', analyzers: ['standard'] });
    const layout = (collectionName, indexConfigs) => client.createCollection({ ...fixture.collections.get('current').metadata, collectionName, indexConfigs });
    // Earlier stores indexed fileName as a keyword and left original bodies unindexed. The
    // earliest also indexed chunk content for keyword search and left the embedded text unindexed.
    const earlierOriginals = { ...unindexed, fileName: { type: 'keyword' } };
    await layout('earlier', { ...earlierOriginals, embeddingText });
    await layout('earliest', { ...earlierOriginals, content: { type: 'text', analyzers: ['standard'] } });
    const earlier = { code: 'INCOMPATIBLE_STORE', message: 'The file store uses an earlier index layout; create a new store and write its files again.' };
    for (const name of ['earlier', 'earliest']) {
        await assert.rejects(open({ client, name }), earlier, name);
        await assert.rejects(separateCopy.open({ client, name }), earlier, name);
    }
    // Destroy accepts only those layouts; both chunk indexes, neither, or any other difference is still refused.
    const generic = { code: 'INCOMPATIBLE_STORE', message: 'The collection is not a compatible MemDrive file store.' };
    await layout('both', { ...earlierOriginals, embeddingText, content: { type: 'text', analyzers: ['standard'] } });
    await layout('neither', earlierOriginals);
    await layout('foreign', { ...earlierOriginals, content: { type: 'text', analyzers: ['standard'] }, body: { type: 'keyword' } });
    // Current originals with the earliest chunk indexes never existed.
    await layout('mixed', { ...unindexed, body, fileName, content: { type: 'text', analyzers: ['standard'] } });
    for (const name of ['both', 'neither', 'foreign', 'mixed']) {
        await assert.rejects(open({ client, name }), generic);
        await assert.rejects(destroy({ client, name }), generic);
        assert(fixture.collections.has(name));
    }
    for (const name of ['earlier', 'earliest']) {
        await destroy({ client, name });
        assert.equal(fixture.collections.has(name), false);
    }
});

test('keyword and hybrid search match the embedded text: heading words find a Markdown chunk on main, forks and checkpoints, through the drive and the tool', async () => {
    const fixture = fileClient();
    fixture.matchTerms = true;
    const drive = await create({ client: fixture.client, name: 'headings' });
    // The second chunk begins at the table, below a heading it does not contain.
    const intro = 'Opening remarks. '.repeat(30);
    const text = `# Quarterly figures\n\n${intro}\n\n| month | sales |\n|---|---|\n${'| May | 12 |\n'.repeat(30)}`;
    const table = text.slice(text.indexOf('| month'));
    const notes = await drive.write(request('/notes/sales.md', text));
    await drive.write(request('/notes/plain.txt', 'Northern lights were visible.'));
    const chunks = [...fixture.collections.get('headings').branches.get('main').docs.values()].filter(doc => doc.kind === 'chunk');
    assert.deepEqual(chunks.find(doc => doc.content === table).embeddingText, `Quarterly figures\n\n${table}`);
    assert.equal(chunks.find(doc => doc.path === '/notes/plain.txt').embeddingText, 'Northern lights were visible.');
    const { version: _version, ...entry } = notes;
    const tableHit = { ...entry, content: table, range: { start: text.indexOf('| month'), end: text.length } };
    await drive.fork({ name: 'research' });
    await drive.checkpoint({ name: 'kept' });
    for (const at of [undefined, research, checkpoint('kept')]) {
        const view = at ? { at } : {};
        // The heading word reaches the table chunk; content and range stay the exact source span.
        const keyword = await drive.search({ ...view, query: 'quarterly', mode: 'keyword' });
        assert.deepEqual(keyword.hits.map(hit => hit.path), ['/notes/sales.md', '/notes/sales.md']);
        assert.deepEqual(keyword.hits.find(hit => hit.content === table), tableHit);
        const hybrid = await drive.search({ ...view, query: 'quarterly', mode: 'hybrid' });
        assert.deepEqual(hybrid.hits.slice(0, 2).map(hit => hit.path), ['/notes/sales.md', '/notes/sales.md']);
        // A file of another format is matched on its own text only.
        assert.deepEqual((await drive.search({ ...view, query: 'lights', mode: 'keyword' })).hits.map(hit => hit.path), ['/notes/plain.txt']);
    }
    const tool = await createFileTools({ drive, tools: ['search'] }).execute('search', { query: 'quarterly' });
    assert.deepEqual(tool.hits.find(hit => hit.content === table).range, tableHit.range);
    const searches = fixture.calls.filter(call => call.kind === 'query' && call.request.query.bool?.some(clause => clause.occur === 'must'));
    assert(searches.length && searches.every(call => call.request.query.bool.at(-1).queryString.defaultField === 'embeddingText'));
    // Reranking still scores the returned chunk text.
    await drive.search({ query: 'quarterly', mode: 'hybrid', rerank: true });
    assert.deepEqual(fixture.calls.findLast(call => call.kind === 'query' && call.request.rerank).request.rerank.fields, ['content']);
});

test('ranked hybrid search verifies UTF-16 ranges and omits orphan chunks', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace', metadataSchema: { topic: { type: 'string' } } });
    const at = fork('research');
    await drive.fork({ name: 'research' });
    const text = '😀'.repeat(800) + 'A short final fragment.';
    const file = await drive.write({ at, ...request('/notes', text), metadata: { topic: 'fixture' } });
    fixture.rank = docs => [...docs].reverse();

    const result = await drive.search({ at, query: 'literal:*?', mode: 'hybrid', embeddingQuery: 'Semantic context', limit: 3,
        rerank: { fields: ['content', 'metadata.topic'], onFailure: 'returnOriginal' } });
    assert.equal(result.reranked, true);
    assert.equal(result.hits.length, 2);
    // Search hits carry no version: only whole reads and writes do.
    const { version: _version, ...entry } = file;
    assert.deepEqual(result.hits[0], { ...entry, content: 'A short final fragment.', range: { start: 1600, end: text.length } });
    assert.deepEqual(result.hits[1].range, { start: 0, end: 1600 });
    const lookup = fixture.calls.find(call => call.kind === 'query' && call.request.query.bayesian).request;
    assert.deepEqual(lookup.query.bayesian[0], { knn: { field: 'embedding', queryText: 'Semantic context', k: 200,
        filter: { queryString: { query: '"chunk"', defaultField: 'kind' } } } });
    assert.deepEqual(lookup.query.bayesian[1].bool[1].queryString,
        { query: 'literal:*?', defaultField: 'embeddingText', skipSyntax: true });
    assert.deepEqual(lookup.rerank.fields, ['content', 'metadata.topic']);
    assert.equal(lookup.consistentRead, true);
    assert.equal(lookup.ref.name, 'fork-research');

    const filter = { and: [
        { field: 'metadata.topic', op: 'eq', value: 'fixture' },
        { field: 'metadata.topic', op: 'exists', value: true },
    ] };
    await drive.search({ at, query: 'notes', mode: 'hybrid', rerank: true, filter });
    const filtered = fixture.calls.findLast(call => call.kind === 'query' && call.request.query.bayesian).request;
    const [knn, lexical] = filtered.query.bayesian;
    assert.deepEqual(knn.knn.filter, { bool: [
        { queryString: { query: '"chunk"', defaultField: 'kind' }, occur: 'filter' },
        { bool: [
            { queryString: { query: '"fixture"', defaultField: 'metadata.topic' }, occur: 'filter' },
            { queryString: { query: '[* TO *]', defaultField: 'metadata.topic' }, occur: 'filter' },
        ], occur: 'filter' },
    ] });
    assert.deepEqual(lexical.bool, [
        ...knn.knn.filter.bool,
        { queryString: { query: 'notes', defaultField: 'embeddingText', skipSyntax: true }, occur: 'must' },
    ]);
    assert.equal(filtered.rerank.candidateSize, lookup.rerank.candidateSize);
    const calls = fixture.calls.length;
    for (const invalid of [null, { field: 'metadata.notDeclared', op: 'exists', value: false },
        { field: 'metadata.topic', op: 'eq', value: null }]) {
        await assert.rejects(drive.search({ at, query: 'notes', filter: invalid }), { code: 'INVALID_INPUT' });
    }
    assert.equal(fixture.calls.length, calls);

    const branch = fixture.collections.get('workspace').branches.get('fork-research');
    const firstChunk = [...branch.docs.values()].find(doc => doc.kind === 'chunk' && doc.start === 0);
    firstChunk.end++;
    const unverified = await drive.search({ at, query: 'notes', rerank: false });
    assert.equal(unverified.reranked, false);
    assert.equal(unverified.hits[1].range, undefined);

    fixture.rerank = { status: 'fallback', scoredCount: 0 };
    assert.equal((await drive.search({ at, query: 'notes', rerank: { onFailure: 'returnOriginal' } })).reranked, false);
    await assert.rejects(drive.search({ at, query: 'notes', rerank: true }), { code: 'RERANK_FAILED' });

    branch.docs.delete(`file:${file.fileId}`);
    assert.deepEqual(await drive.search({ at, query: 'notes', rerank: false }), { hits: [], reranked: false });
    fixture.rerank = undefined;
    assert.deepEqual(await drive.search({ query: 'notes', rerank: true }), { hits: [], reranked: false });
});

test('text search defaults to semantic retrieval and keeps mode, reranking and filters independent', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'search-modes', metadataSchema: { topic: { type: 'string' } } });
    const at = fork('draft');
    await drive.fork({ name: 'draft' });
    const content = 'Preserve the draft before editing.';
    const { version: _version, ...file } = await drive.write({ at, ...request('/note', content), metadata: { topic: 'checkpoint' } });
    const defaultResult = await drive.search({ at, query: 'preserve work' });
    assert.equal(defaultResult.reranked, false);
    assert.deepEqual(defaultResult.hits, [{ ...file, content, range: { start: 0, end: content.length } }]);
    const initial = fixture.calls.findLast(call => call.kind === 'query').request;
    assert.deepEqual(initial.query, { knn: { field: 'embedding', queryText: 'preserve work', k: 200,
        filter: { queryString: { query: '"chunk"', defaultField: 'kind' } } } });
    assert.equal(initial.size, 10);
    assert.equal(initial.rerank, undefined);
    assert.equal(initial.candidateSize, undefined);

    const filter = { field: 'metadata.topic', op: 'eq', value: 'checkpoint' };
    const clauses = [
        { queryString: { query: '"chunk"', defaultField: 'kind' }, occur: 'filter' },
        { queryString: { query: '"checkpoint"', defaultField: 'metadata.topic' }, occur: 'filter' },
    ];
    const semantic = { knn: { field: 'embedding', queryText: 'Preserve work before editing', k: 201,
        filter: { bool: clauses } } };
    const keyword = { bool: [...clauses,
        { queryString: { query: 'checkpoint:*?', defaultField: 'embeddingText', skipSyntax: true }, occur: 'must' }] };
    for (const mode of ['semantic', 'keyword', 'hybrid']) {
        for (const rerank of [false, true, { fields: ['content', 'metadata.topic'], onFailure: 'returnOriginal' }]) {
            const before = fixture.calls.length;
            const result = await drive.search({ at, query: 'checkpoint:*?', mode, limit: 201, filter, rerank,
                ...(mode !== 'keyword' || rerank !== false ? { embeddingQuery: 'Preserve work before editing' } : {}) });
            assert.deepEqual(result.hits, defaultResult.hits);
            assert.equal(result.reranked, rerank !== false);
            const searches = fixture.calls.slice(before).filter(call => call.kind === 'query');
            assert.equal(searches.length, 1, 'Each search performs one retrieval without automatic fallback');
            const actual = searches[0].request;
            assert.deepEqual(actual.query, mode === 'semantic' ? semantic : mode === 'keyword' ? keyword : { bayesian: [semantic, keyword] });
            assert.equal(actual.size, 201);
            assert.deepEqual(actual.ref, { kind: 'branch', name: 'fork-draft' });
            assert.equal(actual.consistentRead, true);
            assert.equal(actual.candidateSize, mode === 'hybrid' && rerank === false ? 201 : undefined);
            if (rerank === false) assert.equal(actual.rerank, undefined);
            else assert.deepEqual(actual.rerank, { provider: 'typesafe', model: 'jev-1.13.0',
                queryText: 'Preserve work before editing', candidateSize: 201,
                fields: typeof rerank === 'object' ? ['content', 'metadata.topic'] : ['content'],
                onFailure: typeof rerank === 'object' ? 'returnOriginal' : 'error' });
        }
    }
});

test('invalid search modes and unused keyword context fail before database calls', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'invalid-search' });
    const at = fork('draft');
    await drive.fork({ name: 'draft' });
    const before = fixture.calls.length;
    for (const options of [
        { mode: 'auto' }, { mode: null }, { mode: 1 },
        { mode: 'keyword', embeddingQuery: 'unused' },
        { mode: 'keyword', rerank: false, embeddingQuery: 'unused' },
        { mode: 'semantic', embeddingQuery: '' }, { mode: 'hybrid', limit: 1001 },
        { mode: 'keyword', rerank: { fields: ['metadata.undeclared'] } },
    ]) await assert.rejects(drive.search({ at, query: 'checkpoint', ...options }), { code: 'INVALID_INPUT' });
    assert.equal(fixture.calls.length, before);
});

test('a search prefix adds one path filter in every mode: the ancestor term for a folder, an escaped anchored regex otherwise', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'search-prefix', metadataSchema: { topic: { type: 'string' } } });
    for (const path of ['/notes/a.md', '/notes/sub/b.md', '/notesx/c.md', '/Notes/d.md', '/other/e.md'])
        await drive.write({ ...request(path, `Content of ${path}`), metadata: { topic: 'all' } });
    fixture.rank = docs => [...docs].sort((a, b) => a.path < b.path ? -1 : 1);
    const kind = { queryString: { query: '"chunk"', defaultField: 'kind' }, occur: 'filter' };
    const topic = { queryString: { query: '"all"', defaultField: 'metadata.topic' }, occur: 'filter' };
    const content = { queryString: { query: 'content', defaultField: 'embeddingText', skipSyntax: true }, occur: 'must' };
    const folder = { queryString: { query: '"/notes/"', defaultField: 'ancestorPaths' }, occur: 'filter' };
    const partial = { queryString: { query: String.raw`/\/notes.*/`, defaultField: 'path' }, occur: 'filter' };
    const knn = filter => ({ knn: { field: 'embedding', queryText: 'content', k: 200, filter } });
    for (const [prefix, clause, paths] of [
        ['/notes/', folder, ['/notes/a.md', '/notes/sub/b.md']],
        ['/notes', partial, ['/notes/a.md', '/notes/sub/b.md', '/notesx/c.md']],
    ]) for (const filter of [undefined, { field: 'metadata.topic', op: 'eq', value: 'all' }]) {
        const clauses = [kind, ...(filter ? [topic] : []), clause];
        const semantic = knn({ bool: clauses }), keyword = { bool: [...clauses, content] };
        for (const [mode, expected] of [['semantic', semantic], ['keyword', keyword], ['hybrid', { bayesian: [semantic, keyword] }]]) {
            const result = await drive.search({ query: 'content', mode, prefix, ...(filter ? { filter } : {}) });
            assert.deepEqual(result.hits.map(hit => hit.path), paths, `${mode} ${prefix}`);
            assert.deepEqual(fixture.calls.findLast(call => call.kind === 'query').request.query, expected, `${mode} ${prefix}`);
        }
    }
    // Omitted, undefined, empty and root prefixes search the whole view with the request built before prefixes existed.
    for (const prefix of [undefined, '', '/']) {
        const result = await drive.search({ query: 'content', ...(prefix === undefined ? {} : { prefix }) });
        assert.equal(result.hits.length, 5);
        assert.deepEqual(fixture.calls.findLast(call => call.kind === 'query').request.query, knn({ queryString: kind.queryString }));
    }
});

test('a non-folder search prefix escapes every ASCII character except letters and digits', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'search-prefix-escape' });
    for (const [prefix, expected] of [
        ['/a b', String.raw`/\/a\ b.*/`],
        ['/q"x\'', String.raw`/\/q\"x\'.*/`],
        ['/*?#@~', String.raw`/\/\*\?\#\@\~.*/`],
        ['/[x]{y}(z)<>', String.raw`/\/\[x\]\{y\}\(z\)\<\>.*/`],
        ['/MiXed-9_z.md+&|!^$', String.raw`/\/MiXed\-9\_z\.md\+\&\|\!\^\$.*/`],
        ['/회의 😀/메모', String.raw`/\/회의\ 😀\/메모.*/`],
    ]) {
        await drive.search({ query: 'notes', mode: 'keyword', prefix });
        assert.deepEqual(fixture.calls.findLast(call => call.kind === 'query').request.query.bool[1],
            { queryString: { query: expected, defaultField: 'path' }, occur: 'filter' }, prefix);
    }
});

test('search rejects an invalid prefix as list does, before database calls', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'search-prefix-invalid' });
    const before = fixture.calls.length;
    for (const prefix of [null, 1, 'notes/', '/a\\b', '/a\u0000', '/a//b', '/' + 'a'.repeat(4096)]) {
        await assert.rejects(drive.search({ query: 'notes', prefix }), { name: 'MemDriveError', code: 'INVALID_INPUT' }, String(prefix));
        await assert.rejects(drive.list({ prefix }), { name: 'MemDriveError', code: 'INVALID_INPUT' }, String(prefix));
    }
    assert.equal(fixture.calls.length, before);
});

test('a large file publishes its original only after all chunk requests succeed', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    const at = fork('research');
    await drive.fork({ name: 'research' });
    const content = 'a'.repeat(310_000);
    let attempts = 0;
    fixture.beforeUpsert = () => {
        if (++attempts === 2) throw Object.assign(new Error('Embedding request rejected'), { statusCode: 400 });
    };
    await assert.rejects(drive.write({ at, ...request('/large.txt', content) }), error =>
        error.status === 400 && error.details.incompleteTargets[0].path === '/large.txt');
    const batches = fixture.calls.filter(call => call.kind === 'upsert');
    assert.equal(batches.length, 2);
    assert(batches[0].request.docs.every(doc => doc.kind === 'chunk'));
    assert(batches[1].request.docs.some(doc => doc.kind === 'file'));
    assert.equal(await drive.read({ at, path: '/large.txt' }), null);
    assert.deepEqual(await drive.search({ at, query: 'large', rerank: false }), { hits: [], reranked: false });

    const retried = await drive.write({ at, ...request('/large.txt', content) });
    assert.equal((await drive.read({ at, fileId: retried.fileId })).content, content);
});

const queries = calls => calls.filter(call => call.kind === 'query');
const listings = calls => calls.filter(call => call.kind === 'docs-list');
const paths = page => page.files.map(file => file.path);

test('list returns files and folders in one path-ordered sequence with consistent branch reads', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace', metadataSchema: { topic: { type: 'string' } } });
    await drive.fork({ name: 'research' });
    const { at: alternate } = await drive.fork({ name: 'alternate' });
    const [root, direct] = await drive.write({ at: research, operations: [
        request('/Root.txt', 'include no body'),
        { ...request('/notes/B [x]*?.md'), metadata: { topic: 'synthetic' } },
        request('/notes/archive/alpha.txt'),
        request('/notes/archive/"quoted"/sample.txt'),
        request('/notes/Alpha.txt'),
        request('/notes/archive/B [x]*?.txt'),
        request('/notesish/B [x]*?.txt'),
        request('/notes.md'),
    ] });
    await drive.write({ at: alternate, ...request('/alternate.txt') });
    assert.deepEqual(await drive.list(), { files: [], prefixes: [] });
    // A file written immediately before is listed: branch listings are consistent reads.
    const written = await drive.write(request('/just-written.txt'));
    assert.deepEqual((await drive.list()).files, [{ fileId: written.fileId, path: written.path, createdAt: written.createdAt, modifiedAt: written.modifiedAt }]);
    // Unicode code point order, not UTF-16 order: U+FF5E sorts before U+1F600, a surrogate pair.
    await drive.write({ at: alternate, operations: [request('/\u{1F600}.md'), request('/\uFF5E.md')] });
    assert.deepEqual(paths(await drive.list({ at: alternate })), ['/alternate.txt', '/\uFF5E.md', '/\u{1F600}.md']);

    // Code point order: '.' < '/' < uppercase < lowercase. Each folder appears once, in
    // place of its first file, although its files are spread over many records.
    const before = listings(fixture.calls).length;
    const pages = [];
    for (let page = await drive.list({ at: research, delimiter: '/', limit: 3 }); ; page = await drive.list(page.next)) {
        pages.push(page);
        if (!page.next) break;
        assert.deepEqual(Object.keys(page.next), ['at', 'cursor']);
        assert.deepEqual(page.next.at, research);
    }
    assert.deepEqual(pages.map(page => [paths(page), page.prefixes]), [
        [['/Root.txt', '/notes.md'], ['/notes/']],
        [[], ['/notesish/']],
    ]);
    assert.deepEqual(pages[0].files[0], { fileId: root.fileId, path: root.path, createdAt: root.createdAt, modifiedAt: root.modifiedAt });
    // These results fit in one native list request per page.
    assert.equal(listings(fixture.calls).length - before, pages.length);
    assert.deepEqual(paths(await drive.list({ at: research, prefix: '/notes/' })), [
        '/notes/Alpha.txt', '/notes/B [x]*?.md', '/notes/archive/"quoted"/sample.txt', '/notes/archive/B [x]*?.txt', '/notes/archive/alpha.txt',
    ]);
    const grouped = await drive.list({ at: research, prefix: '/notes/', delimiter: '/' });
    assert.deepEqual([paths(grouped), grouped.prefixes], [['/notes/Alpha.txt', '/notes/B [x]*?.md'], ['/notes/archive/']]);

    const filtered = await drive.list({ at: research, prefix: '/notes/', nameContains: 'B [x]*?', delimiter: '/' });
    assert.deepEqual(filtered, { files: [{ fileId: direct.fileId, path: direct.path, createdAt: direct.createdAt, modifiedAt: direct.modifiedAt,
        metadata: { topic: 'synthetic' } }], prefixes: ['/notes/archive/'] });
    assert.deepEqual(paths(await drive.list({ at: research, prefix: '/notes/Al', nameContains: 'txt' })), ['/notes/Alpha.txt']);
    assert.deepEqual(paths(await drive.list({ at: research, prefix: '/notes/archive/"quoted"/' })), ['/notes/archive/"quoted"/sample.txt']);
    // Folder filters are exact, also for names with double quotes.
    assert.equal(listings(fixture.calls).at(-1).request.filter.bool[1].queryString.query, '"/notes/archive/\\"quoted\\"/"');
    assert.deepEqual((await drive.list({ at: research, prefix: '/notes/arch', nameContains: 'archive' })).files, []);
    assert.deepEqual(paths(await drive.list({ at: research, prefix: '/notes/', nameContains: 'alpha' })), ['/notes/archive/alpha.txt']);
    assert.deepEqual(listings(fixture.calls).at(-1).request.filter.bool[2], { substring: { field: 'fileName', value: 'alpha' }, occur: 'filter' });
    // LambdaDB matches the whole substring literally and case-sensitively, punctuation included.
    assert.deepEqual(paths(await drive.list({ at: research, nameContains: '[x]*?.' })),
        ['/notes/B [x]*?.md', '/notes/archive/B [x]*?.txt', '/notesish/B [x]*?.txt']);
    assert.deepEqual(listings(fixture.calls).at(-1).request.filter.bool[1], { substring: { field: 'fileName', value: '[x]*?.' }, occur: 'filter' });

    for (const { request } of listings(fixture.calls).slice(before)) {
        const { size, filter, ...native } = request;
        assert([100, 101].includes(size));
        assert.deepEqual(native, { ref: { kind: 'branch', name: 'fork-research' }, consistentRead: true,
            includeVectors: false, sort: [{ path: 'asc' }],
            fields: { include: ['id', 'kind', 'fileId', 'path', 'createdAt', 'createdBy', 'modifiedAt', 'modifiedBy', 'metadata', 'readOnly'] } });
        assert.deepEqual(filter.bool[0], { queryString: { query: '"file"', defaultField: 'kind' }, occur: 'filter' });
    }
});

test('list pages continue from their position: changes between pages never repeat returned entries', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    const [, , c] = await drive.write({ operations: ['/a.txt', '/b.txt', '/c.txt', '/d.txt'].map(path => request(path)) });
    const first = await drive.list({ limit: 2 });
    assert.deepEqual(paths(first), ['/a.txt', '/b.txt']);
    // Behind the cursor (/aa.txt) is not seen; ahead of it (/bb.txt) is; a deleted file is gone.
    await drive.write({ operations: [request('/aa.txt'), request('/bb.txt'), { op: 'delete', fileId: c.fileId }] });
    const second = await drive.list(first.next);
    assert.deepEqual([paths(second), second.next], [['/bb.txt', '/d.txt'], undefined]);
    // Deleting the last returned file does not move the position back.
    const resumed = await drive.list({ limit: 1 });
    await drive.write({ op: 'delete', fileId: resumed.files[0].fileId });
    assert.deepEqual(paths(await drive.list(resumed.next)), ['/aa.txt']);

    // A folder position: a file added to a returned folder does not bring it back.
    await drive.write({ operations: [request('/dir/one.txt'), request('/dir/two.txt'), request('/dz.txt'), request('/e.txt')] });
    const folders = await drive.list({ prefix: '/d', delimiter: '/', limit: 1 });
    assert.deepEqual([paths(folders), folders.prefixes], [['/d.txt'], []]);
    const folder = await drive.list(folders.next);
    assert.deepEqual([paths(folder), folder.prefixes], [[], ['/dir/']]);
    await drive.write(request('/dir/zero.txt'));
    const rest = await drive.list(folder.next);
    assert.deepEqual([paths(rest), rest.prefixes, rest.next], [['/dz.txt'], [], undefined]);

    // Files sharing a path, as racing creates in separate processes leave them, follow in fileId order.
    const twins = fixture.seedFiles('workspace', 'main', ['/twin.txt', '/twin.txt']).sort((x, y) => x.fileId < y.fileId ? -1 : 1);
    const one = await drive.list({ prefix: '/twin', limit: 1 });
    assert.deepEqual(one.files.map(file => file.fileId), [twins[0].fileId]);
    assert.deepEqual((await drive.list(one.next)).files.map(file => file.fileId), [twins[1].fileId]);
});

test('list fills pages across more than 1000 originals, including filtered and grouped listings', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    const names = Array.from({ length: 1000 }, (_, index) => `/notes/sub/file-${String(index).padStart(4, '0')}.md`);
    const tagged = '/notes/sub/[x]*?.md';
    const direct = '/notes/top/[x]*?.md';
    const other = '/notesish/[x]*?.md';
    fixture.seedFiles('workspace', 'main', [...names, tagged, direct, other]);
    const first = await drive.list({ limit: 1000 });
    assert.deepEqual(paths(first), [tagged, ...names.slice(0, -1)]);
    assert(first.next);
    const last = await drive.list(first.next);
    assert.deepEqual([paths(last), last.next], [[names.at(-1), direct, other], undefined]);

    // Native pages may contain fewer records than requested while more remain. LambdaDB
    // refuses the substring clause here, so the listing reads every original in scope.
    fixture.listPageSize = 64;
    fixture.substringBudget = () => 'terms';
    const before = listings(fixture.calls).length;
    const grouped = await drive.list({ prefix: '/notes/', nameContains: '*?', delimiter: '/', limit: 1 });
    assert.deepEqual([paths(grouped), grouped.prefixes], [[], ['/notes/sub/']]);
    assert(grouped.next);
    assert(listings(fixture.calls).length > before + 1, 'A full page and its lookahead scan multiple native pages');
    const continued = await drive.list(grouped.next);
    assert.deepEqual([paths(continued), continued.prefixes, continued.next], [[], ['/notes/top/'], undefined]);
    assert(listings(fixture.calls).at(-1).request.pageToken, 'The continuation resumes within the listing');
    const start = listings(fixture.calls).length;
    assert.deepEqual(paths(await drive.list({ prefix: '/notes/to', limit: 1 })), [direct]);
    assert(listings(fixture.calls).slice(start).every(({ request }) => request.size === 100));
});

test('an anchored continuation sees later entries inserted before the lookahead and accepts old l2 cursors', async () => {
    const fixture = fileClient();
    const { client, calls } = fixture;
    const drive = await create({ client, name: 'workspace' });
    const [, , , d, e] = fixture.seedFiles('workspace', 'main', ['/a', '/b', '/c', '/d', '/e', '/f']);
    const first = await drive.list({ limit: 2 });
    const second = await drive.list(first.next);
    assert.deepEqual(paths(second), ['/c', '/d']);
    const { at, cursor } = second.next;
    const { t, ...legacy } = JSON.parse(Buffer.from(cursor.slice(3), 'base64url'));
    assert.equal(typeof t, 'string');
    const encode = value => `l2.${Buffer.from(JSON.stringify(value)).toString('base64url')}`;
    const fresh = await open({ client: { ...client }, name: 'workspace' });
    await drive.write({ operations: [request('/cc'), request('/da'),
        { op: 'delete', fileId: d.fileId }, { op: 'delete', fileId: e.fileId }] });
    const before = listings(calls).length;
    const third = await fresh.list(second.next);
    assert.deepEqual([paths(third), third.next], [['/da', '/f'], undefined]);
    assert.equal(listings(calls)[before].request.pageToken, t);
    assert.deepEqual(await fresh.list({ at, cursor: encode(legacy) }), third);
    assert.deepEqual(await fresh.list({ at, cursor: encode({ ...legacy, t: 'unusable-anchor' }) }), third);
    await assert.rejects(fresh.list({ at, cursor: encode({ ...legacy, t: 10 }) }), { code: 'LIST_CURSOR_UNAVAILABLE' });
});

test('a move between native reads cannot fill a public page with the same file twice', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    const [moving] = fixture.seedFiles('workspace', 'main', ['/a', '/c', '/d']);
    const stored = fixture.collections.get('workspace').branches.get('main').docs;
    fixture.listPageSize = 1;
    fixture.listDocs = ({ pageToken }) => {
        if (pageToken === undefined) return;
        const doc = stored.get(`file:${moving.fileId}`);
        doc.path = '/b';
        doc.fileName = 'b';
    };
    const page = await drive.list({ limit: 2 });
    assert.deepEqual(paths(page), ['/a', '/c']);
    assert.deepEqual(await drive.list(page.next).then(paths), ['/d']);
});

test('a native token for a maximum-length path can anchor a continuation', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    const path = `/${'😀'.repeat(1023)}aaa`;
    const [first, second] = fixture.seedFiles('workspace', 'main', [path, '/😁.txt']);
    const row = file => ({ collection: 'workspace', doc: { ...file, kind: 'file', id: `file:${file.fileId}` } });
    // The service can encode supplementary characters as JSON surrogate escapes.
    const pageToken = 'A'.repeat(16_558);
    fixture.listDocs = request => {
        if (request.pageToken === undefined) return { isDocsInline: true, total: 1, docs: [row(first)], nextPageToken: pageToken };
        assert.equal(request.pageToken, pageToken);
        return { isDocsInline: true, total: 1, docs: [row(second)] };
    };
    const page = await drive.list({ limit: 1 });
    assert.deepEqual(paths(page), [path]);
    assert.deepEqual(await drive.list(page.next), { files: [second], prefixes: [] });
});

test('list narrows by a case-sensitive filename substring, non-ASCII included, and follows native pages that end early', async () => {
    const fixture = fileClient();
    const { client, calls } = fixture;
    const drive = await create({ client, name: 'workspace' });
    const names = ['/a/회의록-1.md', '/a/plan.md', '/a/회의-2.md', '/b/notes.md', '/b/회의록.txt', '/c/Plan.md', '/c/일정.md', '/d/회 의.md'];
    fixture.seedFiles('workspace', 'main', names);
    const all = async request => {
        const pages = [];
        for (let page = await drive.list(request); ; page = await drive.list(page.next)) {
            pages.push(...paths(page));
            if (!page.next) return pages;
        }
    };
    const korean = ['/a/회의-2.md', '/a/회의록-1.md', '/b/회의록.txt'];
    assert.deepEqual(await all({ nameContains: '회의' }), korean);
    assert.deepEqual(listings(calls).at(-1).request.filter.bool, [
        { queryString: { query: '"file"', defaultField: 'kind' }, occur: 'filter' },
        { substring: { field: 'fileName', value: '회의' }, occur: 'filter' },
    ]);
    assert.deepEqual(await all({ nameContains: 'plan' }), ['/a/plan.md']);
    // Without a filename substring, requests carry no substring clause.
    await drive.list();
    assert.equal(listings(calls).at(-1).request.filter.bool.some(clause => clause.substring), false);

    // LambdaDB checks two candidates per page here, so pages end early, some empty, with a token.
    fixture.substringChecks = 2;
    for (const limit of [1, 2, 100]) {
        const before = listings(calls).length;
        assert.deepEqual(await all({ nameContains: '회의', limit }), korean, `limit ${limit}`);
        assert.deepEqual(await all({ prefix: '/a/', nameContains: '회의', delimiter: '/', limit }), korean.slice(0, 2), `limit ${limit}`);
        assert(listings(calls).slice(before).some(({ request }) => request.pageToken !== undefined), `limit ${limit}`);
    }
    const empty = await drive.list({ nameContains: '일정' });
    assert.deepEqual(paths(empty), ['/c/일정.md']);
    // A native page without documents but with a token is followed only for a substring listing.
    fixture.substringChecks = undefined;
    fixture.listDocs = ({ pageToken }) => ({ isDocsInline: true, total: 0, docs: [], ...(pageToken === undefined ? { nextPageToken: 'checked' } : {}) });
    await assert.rejects(drive.list(), { code: 'INVALID_RESULT', message: 'Native file listing did not make progress.' });
    const before = listings(calls).length;
    assert.deepEqual(await drive.list({ nameContains: '회의' }), { files: [], prefixes: [] });
    assert.deepEqual(listings(calls).slice(before).map(({ request }) => request.pageToken), [undefined, 'checked']);
    // A repeated token still fails.
    fixture.listDocs = ({ pageToken }) => ({ isDocsInline: true, total: 0, docs: [], nextPageToken: pageToken ?? 'checked' });
    await assert.rejects(drive.list({ nameContains: '회의' }), { code: 'INVALID_RESULT', message: 'Native file listing did not make progress.' });
});

test('list reads without the substring clause when LambdaDB answers its first request with HTTP 400, whatever the message, and fails on a later page', async () => {
    const fixture = fileClient();
    const { client, calls } = fixture;
    const drive = await create({ client, name: 'workspace' });
    fixture.seedFiles('workspace', 'main', ['/a-plan.md', '/b.md', '/c-plan.md', '/d.md', '/e-plan.md']);
    const narrowed = call => call.request.filter.bool.some(clause => clause.substring);
    const sent = before => listings(calls).slice(before).map(call => [narrowed(call) ? 'substring' : 'all', call.request.pageToken === undefined ? 'start' : 'token']);
    const reference = await drive.list({ nameContains: 'plan' });
    assert.deepEqual(paths(reference), ['/a-plan.md', '/c-plan.md', '/e-plan.md']);
    // LambdaDB refuses a listing's substring filter for its index-term budget; it sends a listing the
    // verification message only while a substring delete is pending, which the SDK never issues, and
    // the SDK recognizes that message too.
    for (const budget of ['terms', 'documents']) {
        fixture.substringBudget = () => budget;
        const before = listings(calls).length;
        assert.deepEqual(await drive.list({ nameContains: 'plan' }), reference, budget);
        assert.deepEqual(sent(before), [['substring', 'start'], ['all', 'start']], budget);
    }
    fixture.substringBudget = undefined;
    // The fallback does not depend on the message: a 400 with an unknown one falls back alike.
    let before = listings(calls).length;
    fixture.beforeRead = request => { if (request.filter.bool.some(clause => clause.substring)) throw nativeError(400, 'A reworded refusal'); };
    assert.deepEqual(await drive.list({ nameContains: 'plan' }), reference);
    assert.deepEqual(sent(before), [['substring', 'start'], ['all', 'start']]);
    // When the request without the clause fails too, its error is reported.
    fixture.beforeRead = request => {
        throw request.filter.bool.some(clause => clause.substring) ? nativeError(400, 'First refusal') : nativeError(400, 'Second refusal');
    };
    const failed = await drive.list({ nameContains: 'plan' }).catch(error => error);
    assert.deepEqual([failed.code, failed.status, failed.cause?.message], ['DATABASE_ERROR', 400, 'Second refusal']);
    // Any other status fails at once, and a listing without a filename substring sends no clause to drop.
    before = listings(calls).length;
    fixture.beforeRead = () => { throw nativeError(503, 'Unavailable'); };
    await assert.rejects(drive.list({ nameContains: 'plan' }), { code: 'DATABASE_ERROR', status: 503 });
    fixture.beforeRead = () => { throw nativeError(400, 'Invalid filter'); };
    await assert.rejects(drive.list(), { code: 'DATABASE_ERROR', status: 400 });
    assert.equal(listings(calls).length - before, 2);
    fixture.beforeRead = undefined;

    // After a native page was read, a budget refusal fails the call.
    fixture.listPageSize = 1;
    fixture.substringBudget = request => request.pageToken === undefined ? undefined : 'terms';
    await assert.rejects(drive.list({ nameContains: 'plan' }), { code: 'DATABASE_ERROR', status: 400 });
    fixture.substringBudget = undefined;

    // On the first request of a continuation, a 400 drops the anchor first, then the clause,
    // and a third 400 fails the call.
    const first = await drive.list({ nameContains: 'plan', limit: 1 });
    const second = await drive.list(first.next);
    assert.deepEqual(paths(second), ['/c-plan.md']);
    const { t: anchor } = JSON.parse(Buffer.from(second.next.cursor.slice(3), 'base64url'));
    assert.equal(typeof anchor, 'string');
    fixture.substringBudget = () => 'terms';
    before = listings(calls).length;
    assert.deepEqual(paths(await drive.list(second.next)), ['/e-plan.md']);
    assert.deepEqual(sent(before).slice(0, 3), [['substring', 'token'], ['substring', 'start'], ['all', 'start']]);
    const encode = value => `l2.${Buffer.from(JSON.stringify(value)).toString('base64url')}`;
    const rejected = { ...second.next, cursor: encode({ ...JSON.parse(Buffer.from(second.next.cursor.slice(3), 'base64url')), t: 'unusable-anchor' }) };
    before = listings(calls).length;
    assert.deepEqual(paths(await drive.list(rejected)), ['/e-plan.md']);
    assert.deepEqual(sent(before).slice(0, 3), [['substring', 'token'], ['substring', 'start'], ['all', 'start']]);
    fixture.substringBudget = undefined;
    // A rejected anchor alone costs one request, and the clause stays.
    before = listings(calls).length;
    assert.deepEqual(paths(await drive.list(rejected)), ['/e-plan.md']);
    assert.deepEqual(sent(before).slice(0, 2), [['substring', 'token'], ['substring', 'start']]);
    before = listings(calls).length;
    fixture.beforeRead = () => { throw nativeError(400, 'Refused'); };
    await assert.rejects(drive.list(second.next), { code: 'DATABASE_ERROR', status: 400 });
    fixture.beforeRead = undefined;
    assert.deepEqual(sent(before), [['substring', 'token'], ['substring', 'start'], ['all', 'start']]);
});

test('a listing that fell back continues without the substring clause from its anchor in later calls', async () => {
    const fixture = fileClient();
    const { client, calls } = fixture;
    const drive = await create({ client, name: 'workspace' });
    const names = Array.from({ length: 40 }, (_, index) => `/n/${String(index).padStart(2, '0')}${index % 3 ? '' : '-plan'}.md`);
    fixture.seedFiles('workspace', 'main', names);
    fixture.listPageSize = 4;
    const decode = cursor => JSON.parse(Buffer.from(cursor.slice(3), 'base64url'));
    const narrowed = call => call.request.filter.bool.some(clause => clause.substring);
    // LambdaDB refuses the clause on every request, as for a filename substring over the index-term budget.
    fixture.substringBudget = () => 'terms';
    const files = [];
    let page = await drive.list({ nameContains: 'plan', limit: 2 });
    let anchored = 0;
    for (;;) {
        files.push(...paths(page));
        if (!page.next) break;
        const cursor = decode(page.next.cursor);
        assert.equal(cursor.w, true);
        const before = listings(calls).length;
        page = await drive.list(page.next);
        const sent = listings(calls).slice(before);
        // A continuation makes no clause attempt and starts from its anchor, not from the start of the scope.
        assert.equal(sent.some(narrowed), false);
        assert.equal(sent[0].request.pageToken, cursor.t);
        if (cursor.t !== undefined) anchored++;
    }
    assert.deepEqual(files, names.filter(path => path.includes('plan')));
    assert(anchored >= 4, `${anchored} anchored continuations`);
    // Reading from the anchors, the whole listing stays close to one pass over the native pages.
    assert(listings(calls).filter(call => !narrowed(call)).length <= 2 * Math.ceil(names.length / 4), `${listings(calls).length} native reads`);
    fixture.substringBudget = undefined;

    // A fallback mark is valid only as true and only with a filename substring.
    const first = await drive.list({ nameContains: 'plan', limit: 2 });
    const encode = value => ({ at: first.next.at, cursor: `l2.${Buffer.from(JSON.stringify(value)).toString('base64url')}` });
    for (const value of [{ ...decode(first.next.cursor), n: '', w: true }, { ...decode(first.next.cursor), w: false }, { ...decode(first.next.cursor), w: 1 }])
        await assert.rejects(drive.list(encode(value)), { code: 'LIST_CURSOR_UNAVAILABLE' }, JSON.stringify(value));
    // A cursor of a listing that read with the clause carries no mark.
    assert.equal(Object.hasOwn(decode(first.next.cursor), 'w'), false);
});

test('a substring listing anchors its cursor where no file it checked can be skipped', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    fixture.seedFiles('workspace', 'main', ['/a-plan.md', '/b.md', '/c.md', '/d-plan.md']);
    // The first native page ends after checking /b.md; its token continues after it.
    fixture.substringChecks = 2;
    const first = await drive.list({ nameContains: 'plan', limit: 1 });
    assert.deepEqual(paths(first), ['/a-plan.md']);
    // A file created between the returned entry and that token is still listed next.
    fixture.seedFiles('workspace', 'main', ['/aa-plan.md']);
    assert.deepEqual(paths(await drive.list(first.next)), ['/aa-plan.md']);
});

test('list cursors are stateless tokens that continue on a fresh drive object and stay bound to their view, store and criteria', async t => {
    const fixture = fileClient();
    const { client, calls } = fixture;
    const drive = await create({ client, name: 'workspace', metadataSchema: { note: { type: 'string' } } });
    await drive.fork({ name: 'research' });
    await drive.write({ at: research, operations: [
        { ...request('/a.txt'), metadata: { note: 'a' } }, request('/b.txt'), request('/c.txt'),
    ] });
    const page = await drive.list({ at: research, limit: 1 });
    assert.deepEqual(paths(page), ['/a.txt']);
    // No time-based expiry and no process state: a new client continues the same cursor.
    t.mock.method(Date, 'now', () => Date.UTC(2100, 0, 1));
    const fresh = await open({ client: { ...client }, name: 'workspace' });
    const second = await fresh.list(page.next);
    assert.deepEqual(paths(second), ['/b.txt']);
    assert.deepEqual(await drive.list(page.next), second);
    assert.deepEqual(paths(await fresh.list(second.next)), ['/c.txt']);

    const { cursor } = page.next;
    const decoded = JSON.parse(Buffer.from(cursor.slice(3), 'base64url'));
    const encode = value => `l2.${Buffer.from(JSON.stringify(value)).toString('base64url')}`;
    await assert.rejects(drive.list({ ...page.next, limit: 2 }), { code: 'INVALID_INPUT' });
    await assert.rejects(drive.list({ cursor }), { code: 'CURSOR_VIEW_MISMATCH' });
    await assert.rejects(drive.list({ at: { kind: 'main' }, cursor }), { code: 'CURSOR_VIEW_MISMATCH' });
    await assert.rejects(drive.list({ at: checkpoint('research'), cursor }), { code: 'CURSOR_VIEW_MISMATCH' });
    await assert.rejects(drive.list({ at: research, cursor: 'invalid' }), { code: 'LIST_CURSOR_UNAVAILABLE' });
    // Changed criteria or positions, and cursors of the earlier native-page format, are refused.
    for (const value of [{ ...decoded, l: 5000 }, { ...decoded, p: 'relative' }, { ...decoded, i: undefined }, { ...decoded, k: 'a.txt' },
        { ...decoded, i: 'file:other' }, { ...decoded, dl: '/', i: undefined, k: '/a.txt' }, { ...decoded, i: undefined, k: '/a/' },
        { ...decoded, extra: 1 }])
        await assert.rejects(drive.list({ at: research, cursor: encode(value) }), { code: 'LIST_CURSOR_UNAVAILABLE' }, JSON.stringify(value));
    await assert.rejects(drive.list({ at: research, cursor: `l1.${cursor.slice(3)}` }), { code: 'LIST_CURSOR_UNAVAILABLE' });
    const other = await create({ client, name: 'other-store' });
    await other.fork({ name: 'research' });
    await assert.rejects(other.list(page.next), { code: 'LIST_CURSOR_UNAVAILABLE' });

    // Checkpoints list their tag snapshot with the same cursors, without consistent reads.
    const { at: saved } = await drive.checkpoint({ at: research, name: 'saved' });
    await drive.write({ at: research, ...request('/d.txt') });
    const first = await drive.list({ at: saved, limit: 2 });
    assert.deepEqual([listings(calls).at(-1).request.ref, listings(calls).at(-1).request.consistentRead],
        [{ kind: 'tag', name: 'checkpoint-saved' }, false]);
    assert.deepEqual([...paths(first), ...paths(await drive.list(first.next))], ['/a.txt', '/b.txt', '/c.txt']);
});

test('listing fails closed for invalid input, aborts and malformed native pages', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    await drive.fork({ name: 'research' });
    const [file] = await drive.write({ at: research, operations: [request('/foo/a.txt')] });
    const before = listings(fixture.calls).length;
    for (const options of [{ prefix: 'relative' }, { prefix: '/foo//bar' }, { prefix: '/foo/../bar' },
        { nameContains: '\uD800' }, { delimiter: '!' }, { limit: 0 }, { limit: 1001 }]) {
        await assert.rejects(drive.list({ at: research, ...options }), { code: 'INVALID_INPUT' });
    }
    await assert.rejects(drive.list({ at: research, cursor: 'invalid' }), { code: 'LIST_CURSOR_UNAVAILABLE' });
    const ctrl = new AbortController();
    ctrl.abort();
    await assert.rejects(drive.list({ at: research }, { signal: ctrl.signal }), { code: 'ABORTED' });
    assert.equal(listings(fixture.calls).length, before);

    const row = { collection: 'workspace', doc: { ...file, kind: 'file', id: `file:${file.fileId}` } };
    const [later] = fixture.seedFiles('workspace', 'fork-research', ['/foo/b.txt']);
    const laterRow = { collection: 'workspace', doc: { ...later, kind: 'file', id: `file:${later.fileId}` } };
    const rows = [row];
    for (const result of [
        { isDocsInline: false, total: 1, docs: rows },
        { isDocsInline: true, total: 2, docs: rows },
        { isDocsInline: true, total: 2, docs: [row, row] },
        { isDocsInline: true, total: 2, docs: [laterRow, row] },
        { isDocsInline: true, total: 1, docs: rows, nextPageToken: '' },
        { isDocsInline: true, total: 0, docs: [], nextPageToken: 'nonempty' },
    ]) {
        fixture.listDocs = () => result;
        await assert.rejects(drive.list({ at: research }), { code: 'INVALID_RESULT' }, JSON.stringify(result));
    }
    fixture.listDocs = ({ pageToken }) => ({ isDocsInline: true, total: 1, docs: rows, nextPageToken: pageToken ?? 'first' });
    await assert.rejects(drive.list({ at: research }), { code: 'INVALID_RESULT' });
    fixture.listDocs = ({ pageToken }) => pageToken === undefined
        ? { isDocsInline: true, total: 1, docs: [laterRow], nextPageToken: 'after-later' }
        : { isDocsInline: true, total: 1, docs: rows };
    await assert.rejects(drive.list({ at: research }), { code: 'INVALID_RESULT' });
    fixture.listDocs = () => ({ isDocsInline: true, total: 1, docs: rows });
    assert.deepEqual((await drive.list({ at: research })).files.map(item => item.fileId), [file.fileId]);

    const background = new AbortController();
    fixture.listDocs = () => {
        background.abort();
        return { isDocsInline: true, total: 0, docs: [] };
    };
    await assert.rejects(drive.list({ at: research }, { signal: background.signal }), { code: 'ABORTED' });
});

test('tree counts files per folder at any depth with one facet query, in path order', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    await drive.write({ operations: ['/preferences.md', '/projects/a.md', '/projects/b.md', '/projects/alpha/c.md',
        '/projects/alpha/deep/d.md', '/archive/x.md'].map(path => request(path)) });
    const before = queries(fixture.calls).length;
    assert.deepEqual(await drive.tree(), { fileCount: 6, truncated: false, folders: [
        { path: '/archive/', fileCount: 1 }, { path: '/projects/', fileCount: 4 },
        { path: '/projects/alpha/', fileCount: 2 }, { path: '/projects/alpha/deep/', fileCount: 1 },
    ] });
    assert.deepEqual(queries(fixture.calls).slice(before).map(call => call.request), [{
        ref: { kind: 'branch', name: 'main' }, consistentRead: true, includeVectors: false, size: 0,
        query: { bool: [{ queryString: { query: '"file"', defaultField: 'kind' }, occur: 'filter' }] },
        facets: { ancestorPaths: { size: 100 }, kind: { size: 1 } },
    }]);
    // A prefix excludes itself and its ancestors, which the facet counts too.
    assert.deepEqual(await drive.tree({ prefix: '/projects/' }), { fileCount: 4, truncated: false,
        folders: [{ path: '/projects/alpha/', fileCount: 2 }, { path: '/projects/alpha/deep/', fileCount: 1 }] });
    assert.deepEqual(queries(fixture.calls).at(-1).request.query.bool[1],
        { queryString: { query: '"/projects/"', defaultField: 'ancestorPaths' }, occur: 'filter' });
    assert.deepEqual(await drive.tree({ at: { kind: 'main' }, prefix: '/projects/alpha/deep/' }), { fileCount: 1, folders: [], truncated: false });
    assert.deepEqual(await drive.tree({ prefix: '/missing/' }), { fileCount: 0, folders: [], truncated: false });
    assert.equal(queries(fixture.calls).length - before, 4);

    const calls = fixture.calls.length;
    for (const invalid of [{ prefix: '/projects' }, { prefix: 'projects/' }, { prefix: '' }, { prefix: '//' }, { prefix: '/a//' },
        { prefix: '/a/../' }, { prefix: 1 }, { limit: 1 }, { cursor: 'x' }]) {
        await assert.rejects(drive.tree(invalid), { code: 'INVALID_INPUT' }, JSON.stringify(invalid));
    }
    await assert.rejects(drive.tree({}, { signal: AbortSignal.abort() }), { code: 'ABORTED' });
    assert.equal(fixture.calls.length, calls);
});

test('tree reports truncation at the bucket limit, reads checkpoints, and passes budget failures through', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    // "/" and 101 folders: LambdaDB returns the 100 largest buckets, "/" first, then folders by path.
    fixture.seedFiles('workspace', 'main', Array.from({ length: 101 }, (_, index) => `/f${String(index).padStart(3, '0')}/x.md`));
    const wide = await drive.tree();
    assert.deepEqual([wide.fileCount, wide.folders.length, wide.truncated, wide.folders.at(-1).path], [101, 99, true, '/f098/']);

    const small = await create({ client: fixture.client, name: 'small' });
    await small.write({ operations: [request('/kept/a.md'), request('/kept/b.md')] });
    const { at: saved } = await small.checkpoint({ name: 'saved' });
    await small.write(request('/later/c.md'));
    assert.deepEqual(await small.tree({ at: saved }), { fileCount: 2, folders: [{ path: '/kept/', fileCount: 2 }], truncated: false });
    assert.deepEqual([queries(fixture.calls).at(-1).request.ref, queries(fixture.calls).at(-1).request.consistentRead],
        [{ kind: 'tag', name: 'checkpoint-saved' }, false]);
    assert.equal((await small.tree()).fileCount, 3);
    await assert.rejects(small.tree({ at: checkpoint('absent') }), { code: 'CHECKPOINT_NOT_FOUND', status: 404 });

    // LambdaDB rejects an aggregation over too many distinct folders with HTTP 400.
    fixture.facetBudget = { buckets: 2 };
    const error = await small.tree().catch(cause => cause);
    assert.deepEqual([error.code, error.status], ['DATABASE_ERROR', 400]);
    assert.match(fileToolError(error).error.message, /^The drive rejected the tree request\. If the drive has very many or very deep folders, pass a narrower prefix; folders of search hit paths are candidates\.$/);
    // List counts with a single kind bucket, so the folder budget does not affect it.
    assert.equal((await small.list()).files.length, 3);
    fixture.facetBudget = undefined;

    fixture.facetQuery = () => ({ isDocsInline: true, total: 0, docs: [], facets: { ancestorPaths: { buckets: [{ value: '/', count: 0 }] } } });
    await assert.rejects(small.tree(), { code: 'INVALID_RESULT' });
});

test('tree counts the prefix exactly when its own bucket does not fit, below quoted and very deep prefixes', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    // 120 sibling folders with more files than the quoted folder.
    fixture.seedFiles('workspace', 'main', Array.from({ length: 120 }, (_, index) => [1, 2, 3].map(file => `/a/s${index}/${file}.md`)).flat());
    fixture.seedFiles('workspace', 'main', ['/a/"q"/one.md', '/a/"q"/sub/two.md']);
    assert.deepEqual(await drive.tree({ prefix: '/a/"q"/' }), { fileCount: 2, folders: [{ path: '/a/"q"/sub/', fileCount: 1 }], truncated: false });
    assert.equal(queries(fixture.calls).at(-1).request.query.bool[1].queryString.query, JSON.stringify('/a/"q"/'));
    // 100 folders deep: "/" and the ancestors use every bucket, so folders is empty while the count stays exact.
    const deep = `/${'d/'.repeat(100)}`;
    fixture.seedFiles('workspace', 'main', [`${deep}x.md`, `${deep}y.md`]);
    assert.deepEqual(await drive.tree({ prefix: deep }), { fileCount: 2, folders: [], truncated: true });
    assert.deepEqual(await drive.tree({ prefix: deep.slice(0, -2) }), { fileCount: 2, folders: [], truncated: true });
    // Folders in Unicode code point order: U+FF5E before U+1F600, a surrogate pair.
    const small = await create({ client: fixture.client, name: 'small' });
    await small.write({ operations: [request('/\u{1F600}/a.md'), request('/\uFF5E/b.md')] });
    assert.deepEqual((await small.tree()).folders.map(folder => folder.path), ['/\uFF5E/', '/\u{1F600}/']);
});

test('tree rejects folder counts that exceed the bucket limit, repeat a folder or lack the file count', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    const result = (buckets, kind = [{ value: 'file', count: 3 }]) => ({ isDocsInline: true, total: 0, docs: [],
        facets: { ancestorPaths: { buckets }, kind: { buckets: kind } } });
    fixture.facetQuery = () => result([{ value: '/', count: 3 }, { value: '/a/', count: 2 }]);
    assert.deepEqual(await drive.tree(), { fileCount: 3, folders: [{ path: '/a/', fileCount: 2 }], truncated: false });
    for (const invalid of [
        result(Array.from({ length: 101 }, (_, index) => ({ value: `/f${index}/`, count: 1 }))),
        result([{ value: '/', count: 3 }, { value: '/a/', count: 2 }, { value: '/a/', count: 1 }]),
        result([{ value: '/', count: 3 }], []), result([{ value: '/', count: 3 }], [{ value: 'chunk', count: 3 }]),
        { ...result([{ value: '/', count: 3 }]), facets: { ancestorPaths: { buckets: [] } } },
        result([{ value: 'a/', count: 1 }]), result([{ value: '/', count: 0 }]), result([{ value: '/', count: 4 }]),
    ]) {
        fixture.facetQuery = () => invalid;
        await assert.rejects(drive.tree(), { code: 'INVALID_RESULT' }, JSON.stringify(invalid.facets));
    }
});

test('working edits preserve identity, resolve substitutions against the original, and replace metadata', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace', metadataSchema: { topic: { type: 'string' } } });
    await drive.fork({ name: 'research' });
    const text = 'The 😀 sky is gray. The sea is blue.\r\n', edited = 'The 😀 sky is blue. The sea is navy.\r\n';
    const first = await drive.write({ at: research, ...request('/notes/a.txt', text), metadata: { topic: 'test' } });
    const docs = fixture.collections.get('workspace').branches.get('fork-research').docs;
    const originalChunkIds = [...docs.values()].filter(doc => doc.kind === 'chunk').map(doc => doc.id);

    const moved = await drive.write({ at: research, op: 'update', fileId: first.fileId, newPath: '/archive/"draft".txt' });
    assert.equal(moved.fileId, first.fileId);
    assert.deepEqual(moved.metadata, first.metadata);
    assert.equal(await drive.read({ at: research, path: first.path }), null);
    assert.deepEqual(await drive.read({ at: research, path: moved.path }), { ...moved, content: text });
    const move = fixture.calls.find(call => call.kind === 'update');
    assert(move.request.docs.every(doc => !Object.hasOwn(doc, 'body') && !Object.hasOwn(doc, 'content')));
    assert.deepEqual([...docs.values()].filter(doc => doc.kind === 'chunk').map(doc => doc.id), originalChunkIds);

    const changed = await drive.write({ at: research, op: 'update', fileId: first.fileId, metadata: {}, edits: [
        { oldText: 'blue', newText: 'navy' },
        { oldText: 'gray', newText: 'blue' },
    ] });
    assert.equal(Object.hasOwn(changed, 'metadata'), false);
    assert.deepEqual(await drive.read({ at: research, fileId: first.fileId }), { ...changed, content: edited });
    assert(originalChunkIds.every(id => !docs.has(id)));
    const ranked = await drive.search({ at: research, query: 'navy', rerank: false });
    const { version: _version, ...entry } = changed;
    assert.deepEqual(ranked.hits, [{ ...entry, content: edited, range: { start: 0, end: edited.length } }]);

    const empty = await drive.write({ at: research, op: 'update', fileId: first.fileId, content: '' });
    assert.deepEqual(await drive.read({ at: research, fileId: first.fileId }), { ...empty, content: '' });
    assert.equal([...docs.values()].filter(doc => doc.kind === 'chunk').length, 0);
    assert.deepEqual(await drive.write({ at: research, op: 'delete', fileId: first.fileId }), { fileId: first.fileId });
    assert.deepEqual(await drive.write({ at: research, op: 'delete', fileId: first.fileId }), { fileId: first.fileId });
    assert.equal(await drive.read({ at: research, fileId: first.fileId }), null);
    assert(fixture.calls.filter(call => ['upsert', 'update', 'delete'].includes(call.kind)).every(call =>
        call.request.branch === 'fork-research' && call.retries.strategy === 'none'));
});

test('edit conflicts and invalid operations fail before the first mutation of a mixed batch', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    await drive.fork({ name: 'research' });
    const [a, b] = await drive.write({ at: research, operations: [request('/a', 'aaa abcdef'), request('/b', 'source')] });
    const writes = () => fixture.calls.filter(call => ['upsert', 'update', 'delete'].includes(call.kind)).length;
    const before = writes();
    const edit = edits => ({ op: 'update', fileId: a.fileId, edits });
    await assert.rejects(drive.write({ at: research, operations: [request('/new'), edit([{ oldText: 'aa', newText: 'b' }])] }), { code: 'EDIT_CONFLICT' });
    await assert.rejects(drive.write({ at: research, ...edit([{ oldText: 'abc', newText: 'x' }, { oldText: 'cdef', newText: 'y' }]) }), { code: 'EDIT_CONFLICT' });
    await assert.rejects(drive.write({ at: research, ...edit([{ oldText: 'absent', newText: '' }]) }), { code: 'EDIT_CONFLICT' });
    await assert.rejects(drive.write({ at: research, ...edit([{ oldText: 'abc', newText: 'x' }, { oldText: 'abc', newText: 'y' }]) }), { code: 'INVALID_INPUT' });
    await assert.rejects(drive.write({ at: research, ...edit([{ oldText: 'abc', newText: 'x' }]), content: 'other' }), { code: 'INVALID_INPUT' });
    await assert.rejects(drive.write({ at: research, operations: [{ op: 'delete', fileId: a.fileId }, { op: 'update', fileId: a.fileId, content: 'new' }] }), { code: 'INVALID_INPUT' });
    await assert.rejects(drive.write({ at: research, operations: [{ op: 'delete', fileId: a.fileId }, { op: 'update', fileId: b.fileId, newPath: '/a' }] }), { code: 'PATH_EXISTS' });
    await assert.rejects(drive.write({ at: research, operations: [{ op: 'update', fileId: a.fileId, newPath: '/same' }, request('/same')] }), { code: 'INVALID_INPUT' });
    assert.equal(writes(), before);
    assert.equal(await drive.read({ at: research, path: '/new' }), null);
    assert.deepEqual(await drive.read({ at: research, fileId: a.fileId }), { ...a, content: 'aaa abcdef' });

    const [created, updated, deleted] = await drive.write({ at: research, operations: [
        request('/new', 'new'), { op: 'update', fileId: b.fileId, content: 'changed' }, { op: 'delete', fileId: a.fileId },
    ] });
    assert.equal(created.path, '/new');
    assert.deepEqual(await drive.read({ at: research, fileId: b.fileId }), { ...updated, content: 'changed' });
    assert.deepEqual(deleted, { fileId: a.fileId });
    await assert.rejects(drive.write({ at: research, op: 'update', fileId: a.fileId, content: 'later' }), { code: 'FILE_NOT_FOUND' });
});

test('a lost update acknowledgement is reported without fencing, and an identical retry converges', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    await drive.fork({ name: 'research' });
    const file = await drive.write({ at: research, ...request('/a', 'first') });
    const docs = fixture.collections.get('workspace').branches.get('fork-research').docs;
    fixture.beforeUpsert = request => {
        for (const doc of request.docs) docs.set(doc.id, doc);
        throw new Error('Response lost');
    };
    const update = { op: 'update', fileId: file.fileId, content: 'second' };
    await assert.rejects(drive.write({ at: research, ...update }), { code: 'WRITE_UNCONFIRMED' });
    fixture.beforeUpsert = undefined;
    // The write landed; the caller inspects, then an identical retry replaces it and cleans the old generation.
    assert.equal((await drive.read({ at: research, fileId: file.fileId })).content, 'second');
    const retried = await drive.write({ at: research, ...update });
    assert.deepEqual(await drive.read({ at: research, fileId: file.fileId }), { ...retried, content: 'second' });
    assert.equal([...docs.values()].filter(doc => doc.kind === 'chunk').length, 1);
});

test('an applied update or deletion resumes chunk cleanup after reopening', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    await drive.fork({ name: 'research' });
    const file = await drive.write({ at: research, ...request('/a', 'first') });
    const orig = fixture.collections.get('workspace').branches.get('fork-research').docs;
    const oldChunks = [...orig.values()].filter(doc => doc.kind === 'chunk').map(doc => doc.id);
    const reject = () => { throw Object.assign(new Error('Rejected'), { statusCode: 400 }); };
    fixture.beforeDelete = reject;
    await assert.rejects(drive.write({ at: research, op: 'update', fileId: file.fileId, content: 'second' }), error =>
        error.status === 400 && error.details.stage === 'cleanup-chunks' && error.details.targets[0].fileId === file.fileId
        // The original is written, so the update is reported as applied.
        && error.details.completedFileIds.includes(file.fileId));
    assert.equal((await drive.read({ at: research, fileId: file.fileId })).content, 'second');
    assert(oldChunks.every(id => orig.has(id)));
    assert.deepEqual((await drive.search({ at: research, query: 'first', rerank: false })).hits.map(hit => hit.content), ['second']);
    fixture.beforeDelete = undefined;
    const reopened = await open({ client: { ...fixture.client }, name: 'workspace' });
    const restored = await reopened.write({ at: research, op: 'update', fileId: file.fileId, content: 'second' });
    assert.deepEqual(await reopened.read({ at: research, fileId: file.fileId }), { ...restored, content: 'second' });
    assert(oldChunks.every(id => !orig.has(id)));

    // The original goes first; a rejected chunk cleanup leaves invisible orphans that a repeated delete removes.
    fixture.beforeDelete = request => request.ids.some(id => id.startsWith('chunk:')) && reject();
    await assert.rejects(reopened.write({ at: research, op: 'delete', fileId: file.fileId }), error =>
        error.status === 400 && error.details.stage === 'cleanup-chunks' && error.details.targets[0].fileId === file.fileId
        && error.details.completedFileIds.includes(file.fileId));
    assert.equal(await reopened.read({ at: research, fileId: file.fileId }), null);
    assert.equal((await reopened.search({ at: research, query: 'second', rerank: false })).hits.length, 0);
    fixture.beforeDelete = undefined;
    const retry = await open({ client: { ...fixture.client }, name: 'workspace' });
    await retry.write({ at: research, op: 'delete', fileId: file.fileId });
    assert.equal(orig.size, 0);
});

test('a lost cleanup request can be retried on the same live handle', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    await drive.fork({ name: 'research' });
    const file = await drive.write({ at: research, ...request('/a', 'first') });
    const docs = fixture.collections.get('workspace').branches.get('fork-research').docs;
    const oldId = [...docs.values()].find(doc => doc.kind === 'chunk').id;
    fixture.beforeDelete = () => { throw new Error('Lost before applying'); };
    const change = { op: 'update', fileId: file.fileId, content: 'second' };
    await assert.rejects(drive.write({ at: research, ...change }), error =>
        error.code === 'WRITE_UNCONFIRMED' && error.details.stage === 'cleanup-chunks');
    assert(docs.has(oldId));
    assert.equal((await drive.read({ at: research, fileId: file.fileId })).content, 'second');
    fixture.beforeDelete = undefined;
    const retried = await drive.write({ at: research, ...change });
    assert.deepEqual(await drive.read({ at: research, fileId: file.fileId }), { ...retried, content: 'second' });
    assert.equal(docs.has(oldId), false);
});

test('reintroducing identical text uses new chunk IDs even if an earlier delete is replayed', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    await drive.fork({ name: 'research' });
    const file = await drive.write({ at: research, ...request('/a', 'first') });
    await drive.write({ at: research, op: 'update', fileId: file.fileId, content: 'second' });
    const deletion = fixture.calls.find(call => call.kind === 'delete').request;
    await drive.write({ at: research, op: 'update', fileId: file.fileId, content: 'first' });
    await fixture.client.collection('workspace').docs.delete(deletion);
    const hits = (await drive.search({ at: research, query: 'first', rerank: false })).hits;
    assert.equal(hits.length, 1);
    assert.equal(hits[0].content, 'first');
});

test('chunk cleanup keeps the generation of the original it reads back, so a concurrent update keeps its chunks', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    const file = await drive.write(request('/a.txt', 'zero'));
    const other = await separateCopy.open({ client: { ...fixture.client }, name: 'workspace' });
    let originalFetches = 0;
    fixture.beforeFetch = async request => {
        if (request.fields || request.ids.length !== 1 || request.ids[0] !== `file:${file.fileId}`) return;
        // The second plain original fetch of the first update is its pre-cleanup read:
        // let another writer replace the file completely at that moment.
        if (++originalFetches === 2) await other.write({ op: 'update', fileId: file.fileId, content: 'second writer' });
    };
    await drive.write({ op: 'update', fileId: file.fileId, content: 'first writer' });
    fixture.beforeFetch = undefined;
    assert.equal((await drive.read({ fileId: file.fileId })).content, 'second writer');
    assert.deepEqual((await drive.search({ query: 'second writer', rerank: false })).hits.map(hit => hit.content), ['second writer']);
});

test('racing updates from separate SDK copies that remove each other\'s chunks are repaired by resending an update', async () => {
    const fixture = fileClient();
    const { collections } = fixture;
    const drive = await create({ client: fixture.client, name: 'workspace' });
    const file = await drive.write(request('/a.txt', 'zero'));
    const other = await separateCopy.open({ client: { ...fixture.client }, name: 'workspace' });
    const docs = collections.get('workspace').branches.get('main').docs;
    // The first update reads its own original back before cleanup; the second
    // update then completes entirely before the first deletes stale chunks.
    let originalFetches = 0;
    fixture.beforeFetch = async (request, current) => {
        if (request.fields || request.ids.length !== 1 || request.ids[0] !== `file:${file.fileId}` || ++originalFetches !== 2) return;
        const observed = { isDocsInline: true, total: 1, docs: [{ collection: 'workspace', doc: structuredClone(current.get(request.ids[0])) }] };
        await other.write({ op: 'update', fileId: file.fileId, content: 'second' });
        return observed;
    };
    await drive.write({ op: 'update', fileId: file.fileId, content: 'first' });
    fixture.beforeFetch = undefined;
    assert.equal((await drive.read({ fileId: file.fileId })).content, 'second');
    const chunks = () => [...docs.values()].filter(doc => doc.kind === 'chunk' && doc.fileId === file.fileId);
    // The first writer's cleanup read its own original and removed the second writer's chunks.
    assert.deepEqual(chunks(), []);
    assert.deepEqual((await drive.search({ query: 'second', rerank: false })).hits, []);
    // Resending the same content, or moving the file, chunks it again instead of failing.
    const repaired = await drive.write({ op: 'update', fileId: file.fileId, content: 'second' });
    assert.deepEqual(await drive.read({ fileId: file.fileId }), { ...repaired, content: 'second' });
    assert.equal(chunks().length, 1);
    assert.deepEqual((await drive.search({ query: 'second', rerank: false })).hits.map(hit => hit.content), ['second']);
    for (const doc of chunks()) docs.delete(doc.id);
    assert.equal((await drive.write({ op: 'update', fileId: file.fileId, newPath: '/moved.txt' })).path, '/moved.txt');
    assert.deepEqual((await drive.search({ query: 'second', rerank: false })).hits.map(hit => hit.path), ['/moved.txt']);
});

test('files sharing a path after racing creates in separate SDK copies stay readable and writable by fileId', async () => {
    const fixture = fileClient();
    const { client } = fixture;
    const drive = await create({ client, name: 'workspace' });
    const other = await separateCopy.open({ client: { ...client }, name: 'workspace' });
    let arrived = 0, release;
    const bothChecked = new Promise(resolve => { release = resolve; });
    fixture.beforeUpsert = async () => { if (++arrived === 2) release(); await bothChecked; };
    const [one, two] = await Promise.all([drive.write(request('/same.txt', 'one')), other.write(request('/same.txt', 'two'))]);
    fixture.beforeUpsert = undefined;
    const fileIds = [one.fileId, two.fileId].sort();
    // The read tool's description no longer says what this error carries; its message and details do.
    const ambiguous = { code: 'PATH_AMBIGUOUS', message: 'Several files share a requested path. Read or change them by fileId.',
        details: { paths: [{ path: '/same.txt', fileIds }] } };
    await assert.rejects(drive.read({ path: '/same.txt' }), ambiguous);
    await assert.rejects(drive.read({ paths: ['/same.txt', '/missing.txt'] }), ambiguous);
    await assert.rejects(drive.read({ path: '/same.txt', maxChars: 10 }), ambiguous);
    assert.equal((await drive.read({ fileId: one.fileId })).content, 'one');
    // Updates that keep the path, moves and deletes by fileId keep working.
    assert.equal((await drive.write({ op: 'update', fileId: one.fileId, content: 'one, edited' })).fileId, one.fileId);
    assert.equal((await drive.read({ fileId: one.fileId })).content, 'one, edited');
    assert.equal((await drive.write({ op: 'update', fileId: two.fileId, metadata: {} })).path, '/same.txt');
    await assert.rejects(drive.write(request('/same.txt', 'three')), { code: 'PATH_EXISTS', details: { paths: ['/same.txt'] } });
    assert.equal((await drive.write({ op: 'update', fileId: two.fileId, newPath: '/two.txt' })).path, '/two.txt');
    assert.equal((await drive.read({ path: '/same.txt' })).fileId, one.fileId);
    await assert.rejects(drive.write({ op: 'update', fileId: two.fileId, newPath: '/same.txt' }), { code: 'PATH_EXISTS' });
    assert.deepEqual(await drive.write({ op: 'delete', fileId: one.fileId }), { fileId: one.fileId });
    assert.equal(await drive.read({ path: '/same.txt' }), null);
});

test('delete removes the original before its chunks and leaves no tombstone', async () => {
    const fixture = fileClient();
    const { calls } = fixture;
    const drive = await create({ client: fixture.client, name: 'workspace', chunking: { strategy: 'boundary' } });
    const [file, kept] = await drive.write({ operations: [request('/a.md', '# A\n\nfirst part\n\n# B\n\nsecond part'), request('/b', 'kept')] });
    const docs = fixture.collections.get('workspace').branches.get('main').docs;
    const owned = id => id === `file:${file.fileId}` || id.startsWith(`chunk:${file.fileId}:`);
    assert([...docs.keys()].filter(owned).length > 1);
    const before = calls.length;
    assert.deepEqual(await drive.write({ op: 'delete', fileId: file.fileId }), { fileId: file.fileId });
    assert.deepEqual([...docs.keys()].filter(owned), []);
    assert([...docs.keys()].some(id => id === `file:${kept.fileId}`));
    const deletes = calls.slice(before).filter(call => call.kind === 'delete').map(call => call.request.ids);
    assert.deepEqual(deletes[0], [`file:${file.fileId}`]);
    assert(deletes.slice(1).flat().every(id => id.startsWith(`chunk:${file.fileId}:`)));
    assert.equal(await drive.read({ fileId: file.fileId }), null);
    // Deleting again is a no-op that only checks for leftover chunks.
    assert.deepEqual(await drive.write({ op: 'delete', fileId: file.fileId }), { fileId: file.fileId });
    await assert.rejects(drive.write({ op: 'update', fileId: file.fileId, content: 'again' }), { code: 'FILE_NOT_FOUND' });
});

test('edit preflight rejects an ambiguous identity and cancellation after dispatch leaves a recoverable revision', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    await drive.fork({ name: 'research' });
    const [file, other] = await drive.write({ at: research, operations: [request('/a', 'before'), request('/b', 'other')] });
    const update = { op: 'update', fileId: file.fileId, content: 'after' };
    fixture.beforeFetch = (_request, docs) => ({ isDocsInline: true, total: 1,
        docs: [{ collection: 'workspace', doc: docs.get(`file:${other.fileId}`) }] });
    await assert.rejects(drive.write({ at: research, ...update }), { code: 'INVALID_RESULT' });
    fixture.beforeFetch = undefined;
    const controller = new AbortController();
    fixture.afterUpsert = () => controller.abort();
    await assert.rejects(drive.write({ at: research, ...update }, { signal: controller.signal }), error =>
        error.code === 'WRITE_UNCONFIRMED' && error.details.stage === 'write-original');
    fixture.afterUpsert = undefined;
    const { version: before, ...recovered } = await drive.read({ at: research, fileId: file.fileId });
    // A retry writes the same file again under a new version.
    const { version: after, ...retried } = await drive.write({ at: research, ...update });
    assert.notEqual(after, before);
    assert.deepEqual(recovered, { ...retried, content: 'after' });
    assert.deepEqual(await drive.read({ at: research, fileId: file.fileId }), { ...recovered, version: after });
});

test('moves patch persisted chunks across fallback and segmented runtimes in both directions', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    await drive.fork({ name: 'research' });
    const text = 'a'.repeat(500) + ' Mr. ' + 'b'.repeat(160) + ' final ' + 'c'.repeat(500);
    const docs = fixture.collections.get('workspace').branches.get('fork-research').docs;
    const chunks = file => [...docs.values()].filter(doc => doc.kind === 'chunk' && doc.fileId === file.fileId);
    const segmenter = Intl.Segmenter;
    try {
        Intl.Segmenter = undefined;
        const fallback = await drive.write({ at: research, ...request('/fallback.txt', text) });
        const fallbackIds = chunks(fallback).map(doc => doc.id);
        Intl.Segmenter = segmenter;
        const segmented = await drive.write({ at: research, ...request('/segmented.txt', text) });
        const segmentedIds = chunks(segmented).map(doc => doc.id);
        assert.notDeepEqual(chunks(fallback).map(doc => doc.end), chunks(segmented).map(doc => doc.end));
        await drive.write({ at: research, op: 'update', fileId: fallback.fileId, newPath: '/fallback-moved.txt' });
        assert.deepEqual(chunks(fallback).map(doc => doc.id), fallbackIds);
        assert(chunks(fallback).every(doc => doc.path === '/fallback-moved.txt'));

        Intl.Segmenter = undefined;
        await drive.write({ at: research, op: 'update', fileId: segmented.fileId, newPath: '/segmented-moved.txt' });
        await drive.write({ at: research, op: 'update', fileId: segmented.fileId, content: text });
        assert.deepEqual(chunks(segmented).map(doc => doc.id), segmentedIds);
        assert(chunks(segmented).every(doc => doc.path === '/segmented-moved.txt'));
        assert.deepEqual(await drive.read({ at: research, fileId: segmented.fileId }).then(file => file.content), text);
        assert.equal(fixture.calls.filter(call => call.kind === 'upsert').length, 2);
    } finally {
        Intl.Segmenter = segmenter;
    }
});

test('move scans every page of persisted chunk IDs with the same hash and writes the original last', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'workspace' });
    await drive.fork({ name: 'research' });
    const file = await drive.write({ at: research, ...request('/old.txt', 'source') });
    const docs = fixture.collections.get('workspace').branches.get('fork-research').docs;
    const template = [...docs.values()].find(doc => doc.kind === 'chunk');
    const base = template.id.slice(0, -1);
    for (let i = 1000; i >= 1; i--) {
        const id = base + i;
        docs.set(id, { ...template, id });
    }
    await drive.write({ at: research, op: 'update', fileId: file.fileId, newPath: '/new.txt' });

    const query = fixture.calls.filter(call => call.kind === 'query' && call.request.sort);
    assert.equal(query.length, 2);
    assert.deepEqual(query[0].request.sort, [{ id: 'asc' }]);
    assert.equal(query[1].request.query.bool[2].queryString.query, `{${[...docs.keys()].filter(id => id.startsWith(base)).sort()[999]} TO *}`);
    assert(query.every(call => call.request.consistentRead && call.request.ref.name === 'fork-research'));
    const patches = fixture.calls.filter(call => call.kind === 'update').flatMap(call => call.request.docs);
    assert.equal(patches.length, 1002);
    assert.equal(patches.at(-1).id, `file:${file.fileId}`);
    assert.equal(new Set(patches.map(doc => doc.id)).size, 1002);
    assert([...docs.values()].every(doc => doc.path === '/new.txt'));
});

test('checkpoints are read-only tag views and forks copy independent state from fork and checkpoint sources', async () => {
    const fixture = fileClient();
    const { client, calls } = fixture;
    const drive = await create({ client, name: 'workspace' });
    const work = fork('saved');
    await drive.fork({ name: 'saved' });
    const [entry, deleted] = await drive.write({ at: work, operations: [request('/file.txt', 'before'), request('/removed.txt', 'remove')] });
    const file = { ...entry, content: 'before' };
    await drive.write({ at: work, op: 'delete', fileId: deleted.fileId });
    const created = await drive.checkpoint({ at: work, name: 'saved' });
    assert.deepEqual(created, { at: checkpoint('saved') });
    assert.deepEqual(JSON.parse(JSON.stringify(created)), created);
    // The returned at is a plain value; changing it cannot redirect the store.
    created.at.name = 'changed';
    const saved = checkpoint('saved');
    const reopened = await open({ client: { ...client }, name: 'workspace' });
    assert.equal(await reopened.read({ at: saved, fileId: deleted.fileId }), null);

    await drive.write({ at: work, op: 'update', fileId: file.fileId, content: 'after', newPath: '/after.txt' });
    assert.deepEqual(await reopened.read({ at: saved, fileId: file.fileId }), file);
    assert.deepEqual(await reopened.read({ at: saved, path: file.path }), file);
    assert.deepEqual(await reopened.read({ at: saved, paths: [file.path, '/after.txt'] }), [file]);
    assert.deepEqual((await reopened.list({ at: saved })).files.map(entry => entry.fileId), [file.fileId]);
    const { version: _version, ...hit } = file;
    assert.deepEqual((await reopened.search({ at: saved, query: 'before', rerank: false })).hits,
        [{ ...hit, range: { start: 0, end: file.content.length } }]);
    const tagReads = calls.filter(call => call.request?.ref?.kind === 'tag');
    assert(tagReads.some(call => call.kind === 'fetch' && call.request.consistentRead === false));
    assert(tagReads.some(call => call.kind === 'query' && call.request.consistentRead === false));
    assert(tagReads.every(call => call.request.ref.name === 'checkpoint-saved'));

    assert.deepEqual(await drive.checkpoint({ at: saved, name: 'copied' }), { at: checkpoint('copied') });
    assert.deepEqual(await drive.read({ at: checkpoint('copied'), fileId: file.fileId }), file);
    assert.deepEqual(await drive.fork({ at: saved, name: 'child' }), { at: fork('child') });
    assert.deepEqual(await drive.fork({ at: work, name: 'nested' }), { at: fork('nested') });
    const child = fork('child');
    assert.deepEqual(await drive.read({ at: child, fileId: file.fileId }), file);
    assert.equal(await drive.read({ at: child, fileId: deleted.fileId }), null);
    assert.equal((await drive.read({ at: fork('nested'), fileId: file.fileId })).content, 'after');
    await drive.write({ at: child, op: 'update', fileId: file.fileId, newPath: '/child.txt' });
    assert.equal((await drive.read({ at: work, fileId: file.fileId })).path, '/after.txt');
    assert.equal((await drive.read({ at: saved, fileId: file.fileId })).path, file.path);
    const creations = calls.filter(call => ['tag-create', 'branch-create'].includes(call.kind));
    assert(creations.every(call => call.retries.strategy === 'none'));
    // Main is a branch source; a checkpoint source is its tag. Each creation is one native call.
    assert.deepEqual(creations.map(call => [call.kind, call.request.source]), [
        ['branch-create', { kind: 'branch', name: 'main' }],
        ['tag-create', { kind: 'branch', name: 'fork-saved' }],
        ['tag-create', { kind: 'tag', name: 'checkpoint-saved' }],
        ['branch-create', { kind: 'tag', name: 'checkpoint-saved' }],
        ['branch-create', { kind: 'branch', name: 'fork-saved' }],
    ]);
});

test('ref creation validates locally, rejects version, and passes native outcomes through without fencing', async () => {
    const fixture = fileClient();
    const { client, calls } = fixture;
    const drive = await create({ client, name: 'workspace' });
    await drive.fork({ name: 'research' });
    await drive.write({ at: research, ...request('/file.txt') });
    const before = calls.length;
    for (const kind of ['fork', 'checkpoint']) {
        for (const input of [{}, { name: 'ab' }, { name: 'copy', version: 'v0' }, { name: 'copy', asOf: '2026-01-01T00:00:00.000Z' },
            { name: 'copy', at: { kind: 'fork' } }, { name: 'copy', at: research, extra: true }, { at: research }])
            await assert.rejects(drive[kind](input), { code: 'INVALID_INPUT' });
    }
    await assert.rejects(drive.fork({ name: 'main' }), { code: 'INVALID_INPUT' });
    assert.equal(calls.length, before);

    const nativeError = Object.assign(new Error('Source is temporarily unavailable'), { statusCode: 400 });
    fixture.beforeTagCreate = () => { throw nativeError; };
    await assert.rejects(drive.checkpoint({ at: research, name: 'saved' }), { code: 'DATABASE_ERROR', status: 400, cause: nativeError });
    fixture.beforeTagCreate = undefined;
    const saved = checkpoint('saved');
    await assert.rejects(drive.read({ at: saved, path: '/file.txt' }), { code: 'CHECKPOINT_NOT_FOUND', status: 404 });
    await assert.rejects(drive.checkpoint({ at: checkpoint('absent'), name: 'copy' }), { code: 'CHECKPOINT_NOT_FOUND' });
    await assert.rejects(drive.fork({ at: fork('absent'), name: 'copy' }), { code: 'BRANCH_NOT_FOUND' });
    assert.deepEqual(await drive.checkpoint({ at: research, name: 'saved' }), { at: saved });
    assert.equal((await drive.read({ at: saved, path: '/file.txt' })).path, '/file.txt');
    await assert.rejects(drive.checkpoint({ at: research, name: 'saved' }), { code: 'CHECKPOINT_CONFLICT', status: 409 });
    await assert.rejects(drive.fork({ at: saved, name: 'research' }), { code: 'BRANCH_CONFLICT', status: 409 });
    const another = await create({ client, name: 'another' });
    await assert.rejects(another.read({ at: saved, path: '/file.txt' }), { code: 'CHECKPOINT_NOT_FOUND' });

    // A lost reply is an ordinary error without a status; nothing is fenced and the caller inspects.
    fixture.afterTagCreate = () => { throw new Error('Response lost after acceptance'); };
    await assert.rejects(drive.checkpoint({ at: research, name: 'lost' }), error => error.code === 'DATABASE_ERROR' && error.status === undefined);
    fixture.afterTagCreate = undefined;
    assert.deepEqual((await drive.listCheckpoints()).checkpoints.map(entry => entry.at.name), ['lost', 'saved']);
    await drive.write({ at: research, ...request('/later.txt') });
    assert.equal(await drive.read({ at: checkpoint('lost'), path: '/later.txt' }), null);
    await assert.rejects(drive.checkpoint({ at: research, name: 'lost' }), { code: 'CHECKPOINT_CONFLICT' });
});

test('rollback sends one native rollback of main or a fork to a checkpoint tag and passes errors through', async () => {
    const fixture = fileClient();
    const { client, calls } = fixture;
    const drive = await create({ client, name: 'workspace' });
    const kept = await drive.write(request('/kept.txt', 'kept'));
    await drive.fork({ name: 'research' });
    const { at: saved } = await drive.checkpoint({ name: 'saved' });
    const later = await drive.write(request('/later.txt', 'later'));
    await drive.write({ op: 'update', fileId: kept.fileId, content: 'changed' });
    await drive.write({ at: research, ...request('/fork.txt', 'fork') });

    const before = calls.length;
    for (const input of [{}, { at: research }, { to: saved }, { at: saved, to: saved }, { at: research, to: research },
        { at: research, to: { kind: 'main' } }, { at: research, to: saved, extra: true }])
        await assert.rejects(drive.rollback(input), { code: 'INVALID_INPUT' });
    assert.equal(calls.length, before);

    assert.deepEqual(await drive.rollback({ at: { kind: 'main' }, to: saved }), { at: { kind: 'main' } });
    // The rollback, then a move of the branch's latest-checkpoint alias, absent here.
    assert.deepEqual(calls.slice(before), [{ kind: 'branch-rollback', name: 'main', tag: 'checkpoint-saved', retries: { strategy: 'none' } },
        { kind: 'alias-retarget', name: 'latest-main', target: { kind: 'tag', name: 'checkpoint-saved' }, retries: { strategy: 'none' } }]);
    assert.equal((await drive.read({ fileId: kept.fileId })).content, 'kept');
    assert.equal(await drive.read({ fileId: later.fileId }), null);
    // The fork is a separate branch: rolling back main leaves it alone, and the fork can roll back too.
    assert.equal((await drive.read({ at: research, path: '/fork.txt' })).content, 'fork');
    assert.deepEqual(await drive.rollback({ at: research, to: saved }), { at: research });
    assert.equal(await drive.read({ at: research, path: '/fork.txt' }), null);
    assert.equal(calls.filter(call => call.kind === 'branch-rollback').at(-1).name, 'fork-research');

    // A definite rejection keeps its status and is never retried by the SDK.
    const rejected = Object.assign(new Error('Rollback rejected'), { statusCode: 400 });
    fixture.beforeRollback = () => { throw rejected; };
    const rollbacks = () => calls.filter(call => call.kind === 'branch-rollback').length;
    const sent = rollbacks();
    await assert.rejects(drive.rollback({ at: research, to: saved }), { code: 'DATABASE_ERROR', status: 400, cause: rejected });
    fixture.beforeRollback = () => { throw new Error('Connection reset'); };
    await assert.rejects(drive.rollback({ at: research, to: saved }), error => error.code === 'DATABASE_ERROR' && error.status === undefined);
    assert.equal(rollbacks(), sent + 2);
    fixture.beforeRollback = undefined;
    await assert.rejects(drive.rollback({ at: research, to: checkpoint('absent') }), { code: 'CHECKPOINT_NOT_FOUND', status: 404 });
    await assert.rejects(drive.rollback({ at: fork('absent'), to: saved }), { code: 'BRANCH_NOT_FOUND', status: 404 });
});

test('deleted refs and stores report not found on later use', async () => {
    const fixture = fileClient();
    const { client } = fixture;
    const drive = await create({ client, name: 'workspace' });
    await drive.fork({ name: 'research' });
    await drive.write(request('/kept.txt'));
    await drive.checkpoint({ name: 'saved' });
    // The newer checkpoint becomes main's latest, so saved can be deleted.
    await drive.checkpoint({ name: 'newer' });
    assert.deepEqual(await drive.deleteFork({ at: research }), { at: research });
    assert.deepEqual(await drive.deleteCheckpoint({ at: checkpoint('saved') }), { at: checkpoint('saved') });
    await assert.rejects(drive.read({ at: research, path: '/a' }), { code: 'BRANCH_NOT_FOUND' });
    await assert.rejects(drive.write({ at: research, ...request('/a') }), { code: 'BRANCH_NOT_FOUND' });
    await assert.rejects(drive.list({ at: checkpoint('saved') }), { code: 'CHECKPOINT_NOT_FOUND' });
    await assert.rejects(drive.deleteFork({ at: research }), { code: 'BRANCH_NOT_FOUND', status: 404 });
    await assert.rejects(drive.deleteCheckpoint({ at: checkpoint('saved') }), { code: 'CHECKPOINT_NOT_FOUND', status: 404 });
    fixture.collections.delete('workspace');
    await assert.rejects(drive.read({ path: '/a' }), { code: 'STORE_NOT_FOUND', status: 404 });
    await assert.rejects(drive.read({ at: research, path: '/a' }), { code: 'STORE_NOT_FOUND', status: 404 });
});
