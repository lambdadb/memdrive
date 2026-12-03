import assert from 'node:assert/strict';
import test from 'node:test';
import { MemDrive, createFileTools } from '@functional-systems/memdrive';
import { fileClient } from './helpers/file-client.mjs';

// Paths are normalized to Unicode NFC; content and every other value are kept as given.
// Two fixed names: a Hangul word and a Latin letter with a combining accent.
const nfc = text => text.normalize('NFC');
const nfd = text => text.normalize('NFD');
const meeting = '/회의/café.md';
const notes = '/회의/notes.md';
for (const path of [meeting, notes]) assert.notEqual(nfd(path), nfc(path), 'the fixed names must differ in NFD and NFC');
const metadataSchema = { topic: { type: 'string' } };
const embedding = { mode: 'external', dimensions: 64, similarity: 'cosine', identity: 'caller-model-v1' };
const vector = (head = 0.5) => [head, ...Array(63).fill(0)];
const decoded = cursor => JSON.parse(Buffer.from(cursor.slice(3), 'base64url').toString());

async function managed() {
    const fixture = fileClient();
    const drive = await MemDrive.create({ client: fixture.client, name: 'nfc-paths', metadataSchema });
    return { fixture, drive };
}

/** The original and chunk documents that upserts stored for one file. */
const storedDocs = (calls, fileId) => calls.filter(call => call.kind === 'upsert').flatMap(call => call.request.docs)
    .filter(doc => doc.fileId === fileId);

/** Rewrite a stored file's original and chunks as an earlier version stored a path it was sent unnormalized. */
function storeAs(fixture, fileId, path) {
    const parts = path.slice(1).split('/');
    const fileName = parts.pop();
    const ancestorPaths = parts.reduce((list, part) => [...list, `${list.at(-1)}${part}/`], ['/']);
    for (const doc of fixture.collections.get('nfc-paths').branches.get('main').docs.values())
        if (doc.fileId === fileId) Object.assign(doc, { path, fileName, ancestorPaths });
}

test('a decomposed path is stored, derived and returned in NFC, and a read by either form finds the file', async () => {
    const { fixture, drive } = await managed();
    const file = await drive.write({ op: 'create', path: nfd(meeting), content: 'Agenda.' });
    assert.equal(file.path, nfc(meeting));
    const docs = storedDocs(fixture.calls, file.fileId);
    assert.deepEqual(docs.map(doc => doc.kind), ['chunk', 'file']);
    for (const doc of docs)
        assert.deepEqual([doc.path, doc.fileName, doc.ancestorPaths], [nfc(meeting), nfc('café.md'), ['/', nfc('/회의/')]], doc.kind);
    for (const path of [nfc(meeting), nfd(meeting)]) {
        assert.deepEqual(await drive.read({ path }), { ...file, content: 'Agenda.' });
        assert.deepEqual((await drive.read({ paths: [path] })).map(entry => entry.fileId), [file.fileId]);
        // Ranged reads take the path through the same lookup.
        assert.equal((await drive.read({ path, maxChars: 3 })).content, 'Age');
    }
});

test('validation applies to the normalized value: the byte limit can admit or reject what the given form would not', async () => {
    const { drive } = await managed();
    const bytes = text => new TextEncoder().encode(text).length;
    // Decomposed, each Hangul syllable here takes 9 UTF-8 bytes; composed, 3.
    const shrunk = nfd(`/${String.fromCodePoint(0xD55C).repeat(1365)}`);
    // U+0958 is excluded from composition: NFC turns its 3 UTF-8 bytes into 6.
    const grown = `/${String.fromCodePoint(0x958).repeat(1365)}`;
    assert(bytes(shrunk) > 4096 && bytes(nfc(shrunk)) <= 4096 && bytes(grown) <= 4096 && bytes(nfc(grown)) > 4096);
    const invalid = { code: 'INVALID_INPUT' };
    // File paths: create, append, move and read.
    const file = await drive.write({ op: 'create', path: shrunk, content: '' });
    assert.equal(file.path, nfc(shrunk));
    assert.equal((await drive.write({ op: 'append', path: shrunk, content: 'x' })).fileId, file.fileId);
    const moved = await drive.write({ op: 'update', fileId: file.fileId, newPath: shrunk });
    assert.equal(moved.path, nfc(shrunk));
    for (const operation of [{ op: 'create', path: grown, content: '' }, { op: 'append', path: grown, content: 'x' },
        { op: 'update', fileId: file.fileId, newPath: grown }]) await assert.rejects(drive.write(operation), invalid, operation.op);
    await assert.rejects(drive.read({ path: grown }), invalid);
    // Prefixes and the filename substring.
    const { version: _version, ...entry } = moved;
    assert.deepEqual(await drive.list({ prefix: shrunk }), { files: [entry], prefixes: [] });
    assert.deepEqual(await drive.list({ nameContains: shrunk.slice(1) }), { files: [entry], prefixes: [] });
    assert.equal((await drive.tree({ prefix: `${shrunk}/` })).fileCount, 0);
    assert.deepEqual((await drive.search({ query: 'x', prefix: shrunk })).hits.map(hit => hit.fileId), [file.fileId]);
    assert.deepEqual((await drive.findText({ query: 'x', prefix: shrunk })).hits.map(hit => hit.fileId), [file.fileId]);
    for (const request of [{ prefix: grown }, { nameContains: grown.slice(1) }]) await assert.rejects(drive.list(request), invalid);
    await assert.rejects(drive.tree({ prefix: `${grown}/` }), invalid);
    await assert.rejects(drive.search({ query: 'x', prefix: grown }), invalid);
    await assert.rejects(drive.findText({ query: 'x', prefix: grown }), invalid);
});

test('within one request the NFC and NFD forms of a name are one path', async () => {
    const { fixture, drive } = await managed();
    const distinct = { code: 'INVALID_INPUT', message: 'Destination paths must be distinct within one write.' };
    for (const operations of [
        [{ op: 'create', path: nfd(meeting), content: '' }, { op: 'create', path: nfc(meeting), content: '' }],
        [{ op: 'create', path: nfc(meeting), content: '' }, { op: 'append', path: nfd(meeting), content: 'x' }],
        [{ op: 'append', path: nfd(meeting), content: 'x' }, { op: 'append', path: nfc(meeting), content: 'y' }],
    ]) await assert.rejects(drive.write({ operations }), distinct);
    await assert.rejects(drive.read({ paths: [nfc(meeting), nfd(meeting)] }), { code: 'INVALID_INPUT', message: 'Provide 1–100 distinct valid absolute file paths.' });
    assert.equal(fixture.calls.filter(call => call.kind === 'upsert').length, 0);

    const [file, other] = await drive.write({ operations: [
        { op: 'create', path: nfc(meeting), content: 'First.' }, { op: 'create', path: '/other.md', content: '' }] });
    // The destination lookup finds the file under the other form.
    for (const operation of [{ op: 'create', path: nfd(meeting), content: '' }, { op: 'update', fileId: other.fileId, newPath: nfd(meeting) }])
        await assert.rejects(drive.write(operation), { code: 'PATH_EXISTS', details: { paths: [nfc(meeting)] } });
    // An append by the other form appends to that file.
    const appended = await drive.write({ op: 'append', path: nfd(meeting), content: 'Second.' });
    assert.deepEqual([appended.fileId, appended.path], [file.fileId, nfc(meeting)]);
    assert.equal((await drive.read({ fileId: file.fileId })).content, 'First.\n\nSecond.\n');
    // Moving a file to the other form of its own path keeps it where it is.
    const kept = await drive.write({ op: 'update', fileId: file.fileId, newPath: nfd(meeting) });
    assert.deepEqual([kept.path, kept.modifiedAt], [nfc(meeting), appended.modifiedAt]);
    // A move to a decomposed path stores it in NFC, with the derived fields of its chunks.
    const moved = await drive.write({ op: 'update', fileId: file.fileId, newPath: nfd(notes) });
    assert.equal(moved.path, nfc(notes));
    const patched = fixture.calls.filter(call => call.kind === 'update').at(-1).request.docs;
    assert.deepEqual(patched.map(doc => [doc.kind, doc.path, doc.fileName, doc.ancestorPaths]),
        patched.map(doc => [doc.kind, nfc(notes), 'notes.md', ['/', nfc('/회의/')]]));
    assert.equal(await drive.read({ path: nfd(meeting) }), null);
    assert.equal((await drive.read({ path: nfd(notes) })).fileId, file.fileId);
});

test('content, edits, search queries, literals, metadata and actors keep their decomposed characters', async () => {
    const { fixture, drive } = await managed();
    const word = nfd('한글 café');
    const content = `Decomposed: ${word}\n`;
    const by = { user: nfd('사용자') };
    const file = await drive.write({ op: 'create', path: '/plain.txt', content, metadata: { topic: word }, by });
    const [chunk, original] = storedDocs(fixture.calls, file.fileId);
    assert.deepEqual([original.body, chunk.content, chunk.embeddingText, original.metadata.topic, original.createdBy.user],
        [content, content, content, word, by.user]);
    const read = await drive.read({ fileId: file.fileId });
    assert.deepEqual([read.content, read.metadata, read.createdBy], [content, { topic: word }, by]);
    // An edit's oldText matches only its own form, and newText is stored as given.
    await assert.rejects(drive.write({ op: 'update', fileId: file.fileId, edits: [{ oldText: nfc(word), newText: 'x' }] }), { code: 'EDIT_CONFLICT' });
    await drive.write({ op: 'update', fileId: file.fileId, edits: [{ oldText: word, newText: nfd('é') }] });
    assert.equal((await drive.read({ fileId: file.fileId })).content, `Decomposed: ${nfd('é')}\n`);
    // A search query and findText's literal reach LambdaDB and the scan as given.
    await drive.search({ query: word, mode: 'hybrid', embeddingQuery: nfd('é') });
    const { query } = fixture.calls.filter(call => call.kind === 'query').at(-1).request;
    assert.deepEqual([query.bayesian[0].knn.queryText, query.bayesian[1].bool.at(-1).queryString.query], [nfd('é'), word]);
    assert.equal((await drive.findText({ query: nfd('é') })).hits.length, 1);
    assert.equal((await drive.findText({ query: nfc('é') })).hits.length, 0);
});

test('list, tree, search and findText prefixes and list name substrings match across forms, and cursors continue', async () => {
    const { drive } = await managed();
    const [first, second] = await drive.write({ operations: [
        { op: 'create', path: nfd(meeting), content: 'Shared marker one.' },
        { op: 'create', path: nfc(notes), content: 'Shared marker two.' },
        { op: 'create', path: '/elsewhere.md', content: 'Shared marker three.' },
    ] });
    const paths = result => result.files.map(file => file.path);
    for (const form of [nfc, nfd]) {
        assert.deepEqual(paths(await drive.list({ prefix: form('/회의/') })), [nfc(meeting), nfc(notes)], form.name);
        assert.deepEqual(paths(await drive.list({ prefix: form('/회의/café') })), [nfc(meeting)], form.name);
        assert.deepEqual(paths(await drive.list({ nameContains: form('café') })), [nfc(meeting)], form.name);
        assert.deepEqual(await drive.list({ delimiter: '/', nameContains: form('é') }), { files: [], prefixes: [nfc('/회의/')] }, form.name);
        assert.deepEqual(await drive.tree({ prefix: form('/회의/') }), { fileCount: 2, folders: [], truncated: false }, form.name);
        const hits = async prefix => (await drive.search({ query: 'shared marker', prefix })).hits.map(hit => hit.path).sort();
        assert.deepEqual(await hits(form('/회의/')), [nfc(meeting), nfc(notes)], form.name);
        assert.deepEqual(await hits(form('/회의/café')), [nfc(meeting)], form.name);
        const found = await drive.findText({ query: 'marker', prefix: form('/회의/') });
        assert.deepEqual(found.hits.map(hit => hit.path).sort(), [nfc(meeting), nfc(notes)], form.name);
        assert.deepEqual((await drive.findText({ query: 'marker', prefix: form('/회의/café') })).hits.map(hit => hit.fileId), [first.fileId]);
    }
    assert.deepEqual((await drive.tree()).folders, [{ path: nfc('/회의/'), fileCount: 2 }]);
    // Prefixes and substrings match the NFC form: a fragment that ends inside the decomposed
    // spelling of a name, or holds only a combining mark that the name composes, does not match it.
    assert.deepEqual((await drive.list({ prefix: '/회의/cafe' })).files, []);
    assert.deepEqual((await drive.list({ nameContains: String.fromCodePoint(0x301) })).files, []);
    assert.deepEqual((await drive.search({ query: 'shared marker', prefix: '/회의/cafe' })).hits, []);
    // Cursors carry the normalized criteria and continue the listing and the scan.
    const page = await drive.list({ prefix: nfd('/회의/'), nameContains: nfd('.md'), limit: 1 });
    assert.deepEqual([paths(page), decoded(page.next.cursor).p], [[nfc(meeting)], nfc('/회의/')]);
    assert.deepEqual(paths(await drive.list(page.next)), [nfc(notes)]);
    const scan = await drive.findText({ query: 'marker', prefix: nfd('/회의/'), limit: 1 });
    assert.equal(decoded(scan.next.cursor).p, nfc('/회의/'));
    const rest = [];
    for (let next = scan.next; next; ) {
        const result = await drive.findText(next);
        rest.push(...result.hits.map(hit => hit.fileId));
        next = result.next;
    }
    assert.deepEqual([scan.hits[0].fileId, ...rest].sort(), [first.fileId, second.fileId].sort());
});

test('a file an earlier version stored under a decomposed path keeps it until a move, and is reached by fileId only', async () => {
    const { fixture, drive } = await managed();
    // Stored as an earlier version stored what it was sent: the original and its chunks
    // carry the decomposed path, file name and ancestors.
    const legacy = await drive.write({ op: 'create', path: meeting, content: 'Legacy marker.' });
    storeAs(fixture, legacy.fileId, nfd(meeting));
    assert.deepEqual((await drive.list({ prefix: '/' })).files.map(file => file.path), [nfd(meeting)]);
    assert.deepEqual((await drive.tree()).folders, [{ path: nfd('/회의/'), fileCount: 1 }]);
    assert.deepEqual((await drive.search({ query: 'legacy marker' })).hits.map(hit => hit.path), [nfd(meeting)]);
    assert.equal((await drive.read({ fileId: legacy.fileId })).path, nfd(meeting));
    // Lookups normalize what they are given, so neither form matches the stored bytes.
    for (const path of [nfc(meeting), nfd(meeting)]) assert.equal(await drive.read({ path }), null);
    assert.deepEqual((await drive.list({ prefix: nfd('/회의/') })).files, []);
    // A move, even to the decomposed spelling it has, stores the normalized path.
    const moved = await drive.write({ op: 'update', fileId: legacy.fileId, newPath: nfd(meeting) });
    assert.equal(moved.path, nfc(meeting));
    assert.equal((await drive.read({ path: nfd(meeting) })).fileId, legacy.fileId);
    assert.deepEqual((await drive.tree()).folders, [{ path: nfc('/회의/'), fileCount: 1 }]);
    // Search returns a hit only when its chunk's path matches the original's, so the chunks moved too.
    assert.deepEqual((await drive.search({ query: 'legacy marker' })).hits.map(hit => hit.path), [nfc(meeting)]);
});

test('a create or append at the NFC spelling of a legacy decomposed path makes a second file, which then blocks its move', async () => {
    const { fixture, drive } = await managed();
    const legacy = await drive.write({ op: 'create', path: meeting, content: 'Legacy.' });
    storeAs(fixture, legacy.fileId, nfd(meeting));
    // An append by the path a listing shows does not find the legacy file and creates a second one.
    const listed = (await drive.list()).files[0].path;
    assert.equal(listed, nfd(meeting));
    const second = await drive.write({ op: 'append', path: listed, content: 'New.' });
    assert.notEqual(second.fileId, legacy.fileId);
    assert.equal(second.path, nfc(meeting));
    assert.equal((await drive.read({ path: listed })).fileId, second.fileId);
    await assert.rejects(drive.write({ op: 'create', path: nfc(meeting), content: '' }), { code: 'PATH_EXISTS', details: { paths: [nfc(meeting)] } });
    await assert.rejects(drive.write({ op: 'update', fileId: legacy.fileId, newPath: listed }), { code: 'PATH_EXISTS', details: { paths: [nfc(meeting)] } });
    assert.deepEqual((await drive.list()).files.map(file => file.fileId), [legacy.fileId, second.fileId]);
});

test('list walks one entry per page over composed names and legacy decomposed files and folders, each entry once in listing order', async () => {
    const { fixture, drive } = await managed();
    // Code point order: e.md, the legacy decomposed é.md, z.md, the composed é.md, then the legacy
    // decomposed folder before the composed one. A cursor that normalized its position would skip entries.
    const created = await drive.write({ operations: ['/w/e.md', '/w/legacy.md', '/w/z.md', nfc('/w/é.md'), '/w/legacy/a.md', nfc('/w/회의/b.md')]
        .map(path => ({ op: 'create', path, content: '' })) });
    storeAs(fixture, created[1].fileId, nfd('/w/é.md'));
    storeAs(fixture, created[4].fileId, nfd('/w/회의/a.md'));
    for (const delimiter of [undefined, '/']) {
        const whole = await drive.list({ prefix: '/w/', ...(delimiter ? { delimiter } : {}) });
        assert.equal(whole.files.length + whole.prefixes.length, 6);
        const walked = { files: [], prefixes: [] };
        let page = await drive.list({ prefix: '/w/', limit: 1, ...(delimiter ? { delimiter } : {}) });
        for (;;) {
            assert.equal(page.files.length + page.prefixes.length, 1);
            walked.files.push(...page.files);
            walked.prefixes.push(...page.prefixes);
            if (!page.next) break;
            page = await drive.list(page.next);
        }
        assert.deepEqual(walked, whole, String(delimiter));
    }
    assert.deepEqual((await drive.list({ prefix: '/w/', delimiter: '/' })).prefixes, [nfd('/w/회의/'), nfc('/w/회의/')]);
    assert.deepEqual((await drive.list({ prefix: '/w/' })).files.map(file => file.path),
        ['/w/e.md', nfd('/w/é.md'), '/w/z.md', nfc('/w/é.md'), nfd('/w/회의/a.md'), nfc('/w/회의/b.md')]);
});

test('external-vector stores normalize paths on write, read, list, tree, search prefix and move', async () => {
    const fixture = fileClient();
    const drive = await MemDrive.create({ client: fixture.client, name: 'nfc-vectors', embedding });
    const file = await drive.write({ op: 'create', path: nfd(meeting), content: vector() });
    assert.equal(file.path, nfc(meeting));
    const [original] = storedDocs(fixture.calls, file.fileId);
    assert.deepEqual([original.path, original.fileName, original.ancestorPaths], [nfc(meeting), nfc('café.md'), ['/', nfc('/회의/')]]);
    await assert.rejects(drive.write({ op: 'create', path: nfc(meeting), content: vector() }), { code: 'PATH_EXISTS' });
    assert.equal((await drive.read({ path: nfd(meeting) })).fileId, file.fileId);
    assert.deepEqual((await drive.list({ prefix: nfd('/회의/'), nameContains: nfd('é') })).files.map(entry => entry.fileId), [file.fileId]);
    assert.equal((await drive.tree({ prefix: nfd('/회의/') })).fileCount, 1);
    assert.deepEqual((await drive.search({ query: vector(), prefix: nfd('/회의/café') })).hits.map(hit => hit.fileId), [file.fileId]);
    const moved = await drive.write({ op: 'update', fileId: file.fileId, newPath: nfd(notes) });
    assert.equal(moved.path, nfc(notes));
    assert.equal((await drive.read({ paths: [nfd(notes)] }))[0].fileId, file.fileId);
});

test('the file tools pass paths through the same normalization', async () => {
    const { drive } = await managed();
    const tools = createFileTools({ drive, tools: ['read', 'tree', 'list', 'search', 'findText', 'write'] });
    const file = await tools.execute('write', { op: 'create', path: nfd(meeting), content: 'Tool text.' });
    assert.equal(file.path, nfc(meeting));
    await assert.rejects(tools.execute('write', { op: 'create', path: nfc(meeting), content: '' }), { code: 'PATH_EXISTS' });
    const appended = await tools.execute('write', { op: 'append', path: nfc(meeting), content: 'More.' });
    assert.equal(appended.fileId, file.fileId);
    assert.equal((await tools.execute('read', { path: nfd(meeting) })).content, 'Tool text.\n\nMore.\n');
    assert.deepEqual((await tools.execute('read', { paths: [nfd(meeting)] })).files.map(entry => entry.path), [nfc(meeting)]);
    assert.equal((await tools.execute('read', { path: nfd(meeting), startLine: 3 })).content, 'More.\n');
    assert.deepEqual((await tools.execute('list', { nameContains: nfd('café') })).files.map(entry => entry.fileId), [file.fileId]);
    assert.equal((await tools.execute('tree', { prefix: nfd('/회의/') })).fileCount, 1);
    assert.deepEqual((await tools.execute('search', { query: 'tool text', prefix: nfd('/회의/') })).hits.map(hit => hit.path), [nfc(meeting)]);
    assert.equal((await tools.execute('findText', { query: 'more', prefix: nfd('/회의/') })).hits.length, 1);
    const moved = await tools.execute('write', { op: 'update', fileId: file.fileId, newPath: nfd(notes) });
    assert.equal(moved.path, nfc(notes));
});
