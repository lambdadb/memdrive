import assert from 'node:assert/strict';
import test from 'node:test';
import { MemDrive, createFileTools, getFileToolDefinitions } from '@functional-systems/memdrive';
import { fileClient } from './helpers/file-client.mjs';

const draft = { kind: 'fork', name: 'draft' };
async function setup(content) {
    const fixture = fileClient();
    const drive = await MemDrive.create({ client: fixture.client, name: 'range-store' });
    await drive.fork({ name: 'draft' });
    const file = await drive.write({ at: draft, op: 'create', path: '/original.txt', content });
    return { ...fixture, drive, file };
}

test('ranged reads preserve mixed line endings and full reads remain unchanged', async () => {
    const { drive, file } = await setup('first\r\nsecond\rthird\nfourth\n');
    assert.deepEqual(await drive.read({ at: draft, fileId: file.fileId }), { ...file, content: 'first\r\nsecond\rthird\nfourth\n' });
    const page = await drive.read({ at: draft, path: file.path, startLine: 2, endLine: 3 });
    assert.equal(page.content, 'second\rthird\n');
    assert.deepEqual(page.range, { startLine: 2, endLine: 3, start: 7, end: 20 });
    assert.equal(page.totalLines, 5);
    assert.deepEqual(page.at, draft);
    assert.equal(page.next, undefined);
    assert.equal((await drive.read({ at: draft, fileId: file.fileId, startLine: 5 })).content, '');
    assert.equal(await drive.read({ at: draft, path: '/absent', maxChars: 2 }), null);
});

test('bounded continuation reconstructs long lines without splitting surrogate pairs or CRLF', async () => {
    const content = 'a😀b\r\nc'.repeat(40);
    const { drive, file } = await setup(content);
    let request = { at: draft, path: file.path, maxChars: 3 }, reconstructed = '', count = 0;
    while (request) {
        const page = await drive.read(request);
        assert(page.content.length <= 3);
        assert(!/\p{Surrogate}/u.test(page.content));
        assert.equal(page.content, content.slice(page.range.start, page.range.end));
        assert.equal(page.range.start, reconstructed.length);
        assert(page.content.length > 0);
        reconstructed += page.content;
        request = page.next;
        if (request) assert.deepEqual(request.at, draft);
        assert(++count < 200);
    }
    assert.equal(reconstructed, content);
    const bounded = await drive.read({ at: draft, fileId: file.fileId, startLine: 2, endLine: 2, maxChars: 2 });
    let selected = bounded.content, next = bounded.next;
    while (next) { const page = await drive.read(next); selected += page.content; next = page.next; }
    assert.equal(selected, 'ca😀b\r\n');
});

test('range next carries its view and continues there rather than on main', async () => {
    const { drive, file } = await setup('abcdef');
    const page = await drive.read({ at: draft, fileId: file.fileId, maxChars: 2 });
    assert.deepEqual(page.next, { at: draft, fileId: file.fileId, startLine: 1, endLine: 1, maxChars: 2, offset: 2, revision: page.revision });
    assert.equal((await drive.read(page.next)).content, 'cd');
    const { at, ...withoutAt } = page.next;
    assert.deepEqual(at, draft);
    // Omitted at selects main, where the unpublished file is absent.
    assert.equal(await drive.read(withoutAt), null);
});

test('continuation rejects a changed original while a checkpoint remains readable', async () => {
    const { drive, file } = await setup('abcdef');
    const { at: before } = await drive.checkpoint({ at: draft, name: 'before' });
    const page = await drive.read({ at: draft, fileId: file.fileId, maxChars: 2 });
    const pinned = await drive.read({ at: before, fileId: file.fileId, maxChars: 2 });
    assert.equal(Object.hasOwn(pinned, 'version'), false);
    assert.deepEqual(pinned.next.at, before);
    await drive.write({ at: draft, op: 'update', fileId: file.fileId, content: 'changed' });
    await assert.rejects(drive.read(page.next), { code: 'READ_VERSION_CHANGED' });
    assert.equal((await drive.read(pinned.next)).content, 'cd');
});

test('empty files and invalid bounds have explicit behavior', async () => {
    const { drive, file, calls } = await setup('');
    const page = await drive.read({ at: draft, fileId: file.fileId, startLine: 1 });
    assert.equal(page.totalLines, 1);
    assert.equal(page.content, '');
    assert.equal(page.next, undefined);
    const before = calls.length;
    for (const options of [{ startLine: 0 }, { startLine: 2, endLine: 1 }, { maxChars: 1 }, { maxChars: 64001 },
        { offset: 0 }, { revision: 'invalid' }, { startLine: 1.5 }])
        await assert.rejects(drive.read({ at: draft, fileId: file.fileId, ...options }), { code: 'INVALID_INPUT' });
    await assert.rejects(drive.read({ at: draft, paths: [file.path], maxChars: 2 }), { code: 'INVALID_INPUT' });
    assert.equal(calls.length, before);
    await assert.rejects(drive.read({ at: draft, fileId: file.fileId, startLine: 2 }), { code: 'INVALID_INPUT' });
});

test('the common tool returns SDK range pages on main without view selectors and external mode rejects range fields', async () => {
    const { drive, client } = await setup('one\ntwo\nthree');
    const file = await drive.write({ op: 'create', path: '/main.txt', content: 'one\ntwo\nthree' });
    const tools = createFileTools({ drive, tools: ['read'] });
    const request = { fileId: file.fileId, startLine: 2, maxChars: 3 };
    const { at, next: { at: nextAt, ...next }, ...page } = await drive.read(request);
    assert.deepEqual([at, nextAt], [{ kind: 'main' }, { kind: 'main' }]);
    const delivered = await tools.execute('read', request);
    assert.deepEqual(delivered, { ...page, next });
    assert.equal((await tools.execute('read', delivered.next)).content, (await drive.read({ ...delivered.next, at: { kind: 'main' } })).content);
    await assert.rejects(tools.execute('read', { ...request, at: { kind: 'main' } }), { code: 'INVALID_INPUT' });
    const external = await MemDrive.create({ client, name: 'external-range',
        embedding: { mode: 'external', dimensions: 64, similarity: 'cosine', identity: 'fixture' } });
    await assert.rejects(external.read({ path: '/file', maxChars: 20 }), { code: 'INVALID_INPUT' });
});

const bytes = value => Buffer.byteLength(JSON.stringify(value));
async function limited(files, resultLimit) {
    const { drive } = await setup('');
    const written = await drive.write({ operations: Object.entries(files).map(([path, content]) => ({ op: 'create', path, content })) });
    return { drive, written, tools: createFileTools({ drive, tools: ['read'], ...(resultLimit === undefined ? {} : { resultLimit }) }) };
}
/** Follow next from a first page to the end, checking that each page fits and starts where the previous one stopped. */
async function rest(tools, page, limit) {
    let text = page.content, count = 1;
    while (page.next) {
        assert.match(page.notice, / in this result\. Call read with next for the rest; change this file with edits or append, not by replacing all its content\.$/);
        const following = await tools.execute('read', page.next);
        assert(bytes(following) <= limit, `page ${count} fits`);
        assert.equal(following.range.start, page.range.end);
        assert(following.content.length > 0);
        text += following.content;
        page = following;
        assert(++count < 1000);
    }
    return text;
}

test('read results within the limit are unchanged, and a paths batch is always an object of files', async () => {
    const { drive, written, tools } = await limited({ '/a.md': 'alpha\n', '/b.md': 'beta\n' });
    const [a, b] = await Promise.all(written.map(file => drive.read({ fileId: file.fileId })));
    assert.deepEqual(await tools.execute('read', { path: '/a.md' }), a);
    assert.deepEqual(await tools.execute('read', { paths: ['/b.md', '/missing.md', '/a.md'] }), { files: [b, a] });
    assert.deepEqual(await tools.execute('read', { paths: ['/missing.md'] }), { files: [] });
    assert.equal(await tools.execute('read', { path: '/missing.md' }), null);
});

test('a batch over the limit returns whole files in request order and lists the remaining paths in unread', async () => {
    const files = Object.fromEntries(['/1.md', '/2.md', '/3.md', '/4.md'].map((path, index) => [path, `# ${index + 1}\n${'line of text\n'.repeat(250)}`]));
    const { drive, tools } = await limited(files, 8000);
    const result = await tools.execute('read', { paths: ['/3.md', '/1.md', '/missing.md', '/2.md', '/4.md'] });
    assert.deepEqual(Object.keys(result), ['notice', 'unread', 'files']);
    assert.deepEqual(result.files.map(file => file.path), ['/3.md', '/1.md']);
    assert.deepEqual(result.files, await Promise.all(['/3.md', '/1.md'].map(path => drive.read({ path }))));
    assert.deepEqual(result.unread, ['/2.md', '/4.md']);
    assert.equal(result.notice, '2 files did not fit the size limit. Read the paths in unread to get them.');
    assert(bytes(result) <= 8000);
    assert(bytes({ ...result, files: [...result.files, await drive.read({ path: '/2.md' })], unread: ['/4.md'] }) > 8000, 'the next file would not fit');
    assert.deepEqual(await tools.execute('read', { paths: result.unread }), { files: await Promise.all(result.unread.map(path => drive.read({ path }))) });
    // A batch exactly at the limit is whole.
    const all = { files: await Promise.all(['/1.md', '/2.md'].map(path => drive.read({ path }))) };
    const exact = createFileTools({ drive, tools: ['read'], resultLimit: bytes(all) });
    assert.deepEqual(await exact.execute('read', { paths: ['/1.md', '/2.md'] }), all);
    assert.deepEqual((await exact.execute('read', { paths: ['/1.md', '/2.md', '/3.md'] })).unread, ['/2.md', '/3.md']);
});

test('a first file that does not fit alone comes back as a page whose continuation reaches its end without gap or overlap', async () => {
    // Korean text costs three UTF-8 bytes per character, so cuts fall inside multi-byte text.
    const korean = Array.from({ length: 400 }, (_, index) => `${index + 1}번째 줄: 회의록을 정리하고 다음 단계를 기록합니다. 😀\n`).join('');
    const { drive, tools } = await limited({ '/journal/2026-01-01.md': korean, '/journal/2026-01-02.md': 'short\n' }, 6000);
    const result = await tools.execute('read', { paths: ['/journal/2026-01-01.md', '/journal/2026-01-02.md'] });
    assert(bytes(result) <= 6000);
    assert.deepEqual(result.unread, ['/journal/2026-01-02.md']);
    assert.equal(result.notice, '1 file did not fit the size limit. Read the path in unread to get it.');
    const [page] = result.files;
    assert.equal(page.range.start, 0);
    assert.match(page.content, /\n$/, 'cut at a line break');
    assert.equal(page.range.endLine, page.content.split('\n').length - 1);
    assert.equal(page.totalLines, 401);
    assert.match(page.notice, new RegExp(`^Only lines 1–${page.range.endLine} of 401 are in this result\\.`));
    assert.deepEqual(Object.keys(page.next), ['fileId', 'startLine', 'endLine', 'maxChars', 'offset', 'revision']);
    assert.equal(await rest(tools, page, 6000), korean);
    assert.equal((await drive.read({ path: '/journal/2026-01-01.md' })).content, korean, 'drive.read still returns the whole original');
    assert(Array.isArray(await drive.read({ paths: ['/journal/2026-01-01.md'] })));
});

test('a single file over the limit, unranged or ranged, returns pages cut to fit and continued by next or by startLine', async () => {
    const content = Array.from({ length: 3000 }, (_, index) => `Entry ${index + 1}: "quoted" \\ tab\there and ünïcödé.\r\n`).join('');
    const { drive, tools } = await limited({ '/log.md': content });
    const page = await tools.execute('read', { path: '/log.md' });
    assert(bytes(page) <= 40000 && bytes(page) > 39000, 'the default limit is 40,000 bytes and is used nearly fully');
    assert.equal(page.at, undefined);
    assert.equal(page.next.at, undefined);
    assert.match(page.content, /\r\n$/);
    assert.equal(page.next.maxChars, 64000);
    assert.equal(await rest(tools, page, 40000), content);
    // startLine after the last whole line is the plain alternative to next.
    const fromLine = await tools.execute('read', { path: '/log.md', startLine: page.range.endLine + 1 });
    assert.equal(fromLine.range.start, page.range.end);
    // A ranged page larger than the limit is cut too, and its next keeps the requested bounds and page size.
    const ranged = await tools.execute('read', { path: '/log.md', startLine: 10, endLine: 2000, maxChars: 64000 });
    assert(bytes(ranged) <= 40000);
    assert.deepEqual([ranged.next.startLine, ranged.next.endLine, ranged.next.maxChars], [10, 2000, 64000]);
    const lines = content.split(/(?<=\r\n)/);
    assert.equal(await rest(tools, ranged, 40000), lines.slice(9, 2000).join(''));
    // A ranged page within the limit is the SDK page as before, with no notice.
    const { at: _at, next: { at: _nextAt, ...next }, ...small } = await drive.read({ path: '/log.md', maxChars: 100 });
    assert.deepEqual(await tools.execute('read', { path: '/log.md', maxChars: 100 }), { ...small, next });
});

test('a batch lists unread paths only within half the limit, counts the rest, and following it reaches every file', async () => {
    const paths = Array.from({ length: 100 }, (_, index) => `/notes/${String(index).padStart(3, '0')}-${'p'.repeat(28)}.md`);
    const { drive, tools } = await limited(Object.fromEntries(paths.map(path => [path, `# ${path}\n${'body line\n'.repeat(20)}`])), 4000);
    const first = await tools.execute('read', { paths });
    assert(bytes(first) <= 4000, 'within the limit although 100 paths do not fit');
    assert(bytes(first.unread) <= 2000);
    const listed = first.unread.length, omitted = paths.length - first.files.length - listed;
    assert(listed > 0 && omitted > 0);
    assert.deepEqual(first.unread, paths.slice(first.files.length, first.files.length + listed), 'the next paths in request order');
    assert.equal(first.notice, `${paths.length - first.files.length} files did not fit the size limit. Read the paths in unread to get them, `
        + `then the ${omitted} paths after those in your request, which are not listed.`);
    // A model that rereads what it has not received, in request order, gets every file in a bounded number of calls.
    const received = new Map();
    let remaining = paths, calls = 0;
    while (remaining.length) {
        assert(++calls <= 100);
        const result = await tools.execute('read', { paths: remaining });
        assert(bytes(result) <= 4000);
        for (const file of result.files) if (!file.next) received.set(file.path, file.content);
        remaining = remaining.filter(path => !received.has(path));
    }
    for (const path of paths) assert.equal(received.get(path), (await drive.read({ path })).content);
    // When even the first unread path takes more than half the limit, no path is listed and the notice counts them.
    const long = `/${'q'.repeat(800)}.md`;
    const { tools: narrow } = await limited({ '/a.md': 'a\n'.repeat(800), [long]: 'b\n' }, 1500);
    const result = await narrow.execute('read', { paths: ['/a.md', long] });
    assert.deepEqual([result.unread, result.notice, bytes(result) <= 1500],
        [[], '1 file did not fit the size limit. Read the path after the returned files in your request to get it.', true]);
    assert(result.files[0].next, 'the first file came back as a page');
});

test('page notices say which lines the result holds, including lines in part', async () => {
    // 1,000-character lines: a 64,000-unit page under a large limit ends inside a line.
    const content = Array.from({ length: 150 }, (_, index) => `${String(index + 1).padStart(3, '0')}${'z'.repeat(997)}\n`).join('');
    const { tools } = await limited({ '/wide.md': content }, 100000);
    const page = await tools.execute('read', { path: '/wide.md' });
    assert.equal(page.notice, 'Only lines 1–64 of 151, line 64 in part, are in this result. '
        + 'Call read with next for the rest; change this file with edits or append, not by replacing all its content.');
    const { tools: small } = await limited({ '/two.md': `${'a'.repeat(1500)}\n${'b'.repeat(1500)}\n` }, 2500);
    assert.match((await small.execute('read', { path: '/two.md' })).notice, /^Only line 1 of 3 is in this result\./);
});

test('a line longer than the limit is cut inside the line and continues there', async () => {
    const content = `${'x'.repeat(10)}\n${'é'.repeat(5000)}😀${'y'.repeat(3000)}\nend\n`;
    const { tools } = await limited({ '/wide.txt': content }, 3000);
    const first = await tools.execute('read', { path: '/wide.txt' });
    assert.equal(first.content, `${'x'.repeat(10)}\n`, 'a line that fits is not split');
    const second = await tools.execute('read', first.next);
    assert.match(second.notice, /^Only part of line 2 of 4 is in this result\./);
    assert(bytes(second) <= 3000 && !second.content.includes('\n'));
    assert.equal(await rest(tools, first, 3000), content);
});

test('resultLimit changes or disables the limit without changing the tool definitions', async () => {
    const content = 'word '.repeat(20000);
    const { drive, written: [file], tools } = await limited({ '/big.txt': content }, false);
    const whole = await drive.read({ fileId: file.fileId });
    assert.deepEqual(await tools.execute('read', { fileId: file.fileId }), whole);
    assert.deepEqual(await tools.execute('read', { paths: ['/big.txt'] }), { files: [whole] });
    const large = createFileTools({ drive, tools: ['read'], resultLimit: 150000 });
    assert.deepEqual(await large.execute('read', { fileId: file.fileId }), whole);
    // A larger limit still pages a longer file by the largest ranged-read size.
    const wide = createFileTools({ drive, tools: ['read'], resultLimit: 90000 });
    const widePage = await wide.execute('read', { fileId: file.fileId });
    assert.deepEqual([widePage.content.length, widePage.notice.startsWith('Only part of line 1 of 1 is in this result.')], [64000, true]);
    assert.equal(await rest(wide, widePage, 90000), content);
    const small = createFileTools({ drive, tools: ['read'], resultLimit: 1000 });
    const page = await small.execute('read', { fileId: file.fileId });
    assert(bytes(page) <= 1000);
    assert.equal(await rest(small, page, 1000), content);
    for (const resultLimit of [0, -1, 1.5, '40000', true, null, Infinity])
        assert.throws(() => createFileTools({ drive, tools: ['read'], resultLimit }), { code: 'INVALID_INPUT' });
    assert.deepEqual(large.definitions, small.definitions);
    assert.deepEqual(tools.definitions, getFileToolDefinitions({ embeddingMode: 'managed', tools: ['read'] }));
});
