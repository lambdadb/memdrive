import assert from 'node:assert/strict';
import test from 'node:test';
import { MemDrive } from '@functional-systems/memdrive';
import { fileClient, nativeError } from './helpers/file-client.mjs';

const at = { kind: 'fork', name: 'draft' };
const token = value => `t1.${Buffer.from(JSON.stringify(value)).toString('base64url')}`;
const decoded = cursor => JSON.parse(Buffer.from(cursor.slice(3), 'base64url').toString());
async function setup() {
    const fixture = fileClient();
    const name = 'literal-scan';
    const drive = await MemDrive.create({ client: fixture.client, name, metadataSchema: { topic: { type: 'string' } } });
    await drive.fork({ name: 'draft' });
    return { fixture, name, drive };
}

test('findText verifies original-case Unicode matches, overlaps and excerpt offsets across chunk boundaries', async () => {
    const { fixture, drive } = await setup();
    const content = 'a'.repeat(797) + '🙂A.*\r\nkelvin KELVIN\nBANANA\n';
    const path = '/notes/quote"/draft.md';
    const file = await drive.write({ at, op: 'create', path, content, metadata: { topic: 'keep' } });
    await drive.write({ at, operations: [
        { op: 'create', path: '/notes/quote"/filtered.md', content, metadata: { topic: 'exclude' } },
        { op: 'create', path: '/notes/outside.md', content, metadata: { topic: 'keep' } },
    ] });
    const { hits, next, consistency } = await drive.findText({
        at, query: '🙂a.*\r\n', prefix: '/notes/quote"/', filter: { field: 'metadata.topic', op: 'eq', value: 'keep' },
    });
    assert.equal(consistency, 'live');
    assert.equal(next, undefined);
    assert.deepEqual(hits, [{
        fileId: file.fileId, path, metadata: file.metadata, createdAt: file.createdAt, modifiedAt: file.modifiedAt,
        content: '🙂A.*\r\n', range: { startLine: 1, endLine: 1, start: 797, end: 804 },
        context: { content: content.slice(717), range: { start: 717, end: content.length } },
    }]);
    // Both candidates under the quoted prefix's native ancestor come from one batch, sized by
    // the default limit, which LambdaDB narrows to the originals containing the literal as
    // given, ignoring case.
    const candidates = fixture.calls.filter(call => call.kind === 'query' && call.request.fields?.include?.includes('body'));
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].request.size, 20);
    const { bool } = candidates[0].request.query;
    assert.deepEqual(bool.slice(0, -1).map(clause => clause.queryString.defaultField), ['kind', 'ancestorPaths', 'metadata.topic']);
    assert.deepEqual(bool.at(-1), { substring: { field: 'body', value: '🙂a.*\r\n', ignoreCase: true }, occur: 'filter' });

    const { at: saved } = await drive.checkpoint({ at, name: 'saved' });
    const overlap = await drive.findText({ at: saved, query: 'ana', prefix: path, limit: 1 });
    assert.equal(overlap.consistency, 'snapshot');
    assert.equal(overlap.hits[0].range.start, content.indexOf('BANANA') + 1);
    assert.deepEqual(overlap.next.at, saved);
    const continuation = await drive.findText(overlap.next);
    assert.equal(continuation.hits[0].range.start, overlap.hits[0].range.start + 2);
    assert.deepEqual((await drive.findText(overlap.next)).hits, continuation.hits);
    const unicode = await drive.findText({ at: saved, query: 'kelvin', prefix: path });
    assert.deepEqual(unicode.hits.map(hit => hit.content), ['kelvin', 'KELVIN']);
    assert.deepEqual((await drive.findText({ at: saved, query: '\r\n', prefix: path })).hits.map(hit => hit.content), ['\r\n']);
});

test('findText bounds each scan page and continues through files after an empty page', async () => {
    const { fixture, name, drive } = await setup();
    // Deterministic IDs put the only matching original after a full scan page.
    const originals = fixture.collections.get(name).branches.get('fork-draft').docs;
    const modifiedAt = '2026-01-01T00:00:00.000Z';
    for (let index = 1; index <= 18; index++) {
        const fileId = `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`;
        const id = `file:${fileId}`;
        originals.set(id, { id, kind: 'file', fileId, path: `/file-${index}`, createdAt: modifiedAt, modifiedAt, body: index === 18 ? 'Match Match' : '.',
            chunking: { strategy: 'boundary', version: '1' } });
    }
    const queries = async request => {
        const before = fixture.calls.length;
        const result = await drive.findText(request);
        return { result, queries: fixture.calls.slice(before).filter(call => call.kind === 'query').map(({ request }) => {
            const last = request.query.bool.at(-1);
            return [request.sort[0].id, request.size, request.fields.include.includes('body'), last.substring?.value ?? last.queryString.query];
        }) };
    };
    const id = index => `file:11111111-1111-4111-8111-${String(index).padStart(12, '0')}`;
    // A batch requests as many originals as the page can still take hits, and at least 16.
    const { result: whole, queries: wholeQueries } = await queries({ at, query: 'match', limit: 100 });
    assert.deepEqual([whole.hits.map(hit => [hit.path, hit.range.start]), whole.next], [[['/file-18', 0], ['/file-18', 6]], undefined]);
    assert.deepEqual(wholeQueries, [['desc', 1, false, '"file"'], ['asc', 100, true, 'match']]);
    // The upper bound is the last original in scope, read without the substring clause; the batch
    // selects only the matching original, and resuming inside it needs only its exact read.
    const { result: selected, queries: selectedQueries } = await queries({ at, query: 'match', limit: 1 });
    assert.deepEqual(selected.hits.map(hit => [hit.path, hit.range.start]), [['/file-18', 0]]);
    assert.deepEqual(selectedQueries, [['desc', 1, false, '"file"'], ['asc', 16, true, 'match']]);
    const { result: rest, queries: restQueries } = await queries(selected.next);
    assert.deepEqual([rest.hits.map(hit => [hit.path, hit.range.start]), rest.next], [[['/file-18', 6]], undefined]);
    assert.deepEqual(restQueries, [['asc', 1, true, id(18)]]);

    // When LambdaDB refuses the clause for a budget, the batch is sent again without it.
    // One upper-bound query and one batch of 16 originals, instead of one query per original:
    // a limit of 1 does not shrink the batch.
    fixture.substringBudget = () => 'documents';
    const effective = list => list.filter(([, , , last]) => last !== 'match');
    const { result: first, queries: firstQueries } = await queries({ at, query: 'match', limit: 1 });
    assert.deepEqual(first.hits, []);
    assert.deepEqual(first.next.at, at);
    assert.deepEqual(firstQueries, [['desc', 1, false, '"file"'], ['asc', 16, true, 'match'], ['asc', 16, true, '"file"']]);
    const addedId = '11111111-1111-4111-8111-999999999999';
    originals.set(`file:${addedId}`, { id: `file:${addedId}`, kind: 'file', fileId: addedId, path: '/late', createdAt: modifiedAt, modifiedAt, body: 'Match' });

    // The batch also returns the concurrent insert above the live upper bound, which ends the scan.
    const { result: second, queries: secondQueries } = await queries(first.next);
    assert.deepEqual(second.hits.map(hit => [hit.path, hit.range]), [['/file-18', { startLine: 1, endLine: 1, start: 0, end: 5 }]]);
    assert.deepEqual(effective(secondQueries), [['asc', 16, true, `{${id(16)} TO *}`]]);
    assert(second.next);
    // Resuming inside the upper-bound file needs only its exact read.
    const { result: last, queries: lastQueries } = await queries(second.next);
    assert.deepEqual(last.hits.map(hit => [hit.path, hit.range]), [['/file-18', { startLine: 1, endLine: 1, start: 6, end: 11 }]]);
    assert.deepEqual(lastQueries, [['asc', 1, true, id(18)]]);
    assert.equal(last.next, undefined);

    await drive.write({ at, op: 'update', fileId: last.hits[0].fileId, content: 'Match skipped Match' });
    await assert.rejects(drive.findText(second.next), { code: 'FIND_TEXT_CURSOR_UNAVAILABLE' });
});

/**
 * Reference pages of a scan that examines the given originals one at a time. A page
 * first finishes the file the previous page stopped inside, then examines at most
 * max(limit - hits so far, 16) further originals, and a page that examines fewer ends
 * the scan. Live scans end at their upper bound, the last original, without next;
 * snapshot scans end with a short, possibly empty, page.
 */
function referencePages(files, matchesOf, limit, live) {
    const pages = [];
    let index = 0, from = 0;
    /** Examine files[index] from match `from`: 'resume' or 'next' when the page stops, 'end' at the upper bound. */
    const examine = hits => {
        const matches = matchesOf(files[index]);
        for (let position = from; position < matches.length; position++) {
            hits.push(matches[position]);
            if (hits.length === limit && position < matches.length - 1) {
                from = position + 1;
                return 'resume';
            }
            if (hits.length === limit) break;
        }
        from = 0;
        index++;
        if (live && index === files.length) return 'end';
        return hits.length === limit ? 'next' : undefined;
    };
    for (;;) {
        const hits = [];
        let stop = from > 0 ? examine(hits) : undefined;
        if (stop === undefined) {
            const size = Math.max(limit - hits.length, 16);
            let examined = 0;
            while (stop === undefined && examined < size && index < files.length) {
                examined++;
                stop = examine(hits);
            }
            stop ??= examined < size ? 'end' : 'next';
        }
        pages.push(hits);
        if (stop === 'end') return pages;
    }
}

test('batched findText pages equal the one-original-per-query reference over the originals LambdaDB selects, with or without the substring clause', async () => {
    const { fixture, name, drive } = await setup();
    const modifiedAt = '2026-01-01T00:00:00.000Z';
    const files = [];
    for (let index = 1; index <= 41; index++) {
        const fileId = `22222222-2222-4222-8222-${String(index).padStart(12, '0')}`;
        const path = `${index % 4 === 0 ? '/out' : '/in'}/${index}.md`;
        // Zero to four occurrences, with mixed case, per original.
        const body = Array.from({ length: index % 5 }, (_, n) => `${'x'.repeat(n)}${n % 2 ? 'AB' : 'ab'}`).join(' ');
        files.push({ id: `file:${fileId}`, kind: 'file', fileId, path, ancestorPaths: ['/', path.slice(0, path.lastIndexOf('/') + 1)], createdAt: modifiedAt, modifiedAt,
            metadata: { topic: index % 3 === 0 ? 'drop' : 'keep' }, body });
    }
    // Stored directly, as a write would; LambdaDB checkpoints only a branch that holds a write.
    const fork = fixture.collections.get(name).branches.get('fork-draft');
    fork.written = true;
    for (const file of files) fork.docs.set(file.id, file);
    const { at: checkpoint } = await drive.checkpoint({ at, name: 'scan' });
    const matchesOf = prefix => file => {
        const found = [];
        if (!file.path.startsWith(prefix)) return found;
        for (let start = file.body.toLowerCase().indexOf('ab'); start !== -1; start = file.body.toLowerCase().indexOf('ab', start + 1))
            found.push([file.path, start]);
        return found;
    };
    const filtered = files.filter(file => file.path.startsWith('/in/') && file.metadata.topic === 'keep');
    const refused = read => read.request.query.bool.some(clause => clause.substring);
    // With the clause, LambdaDB selects only the originals containing the literal; when it
    // refuses the clause for a budget, every original in scope is read, as before the clause.
    for (const budget of [undefined, 'terms']) {
        fixture.substringBudget = () => budget;
        for (const [view, live] of [[at, true], [checkpoint, false]]) {
            for (const { scope, request, prefix } of [
                { scope: files, request: {}, prefix: '' },
                { scope: filtered, request: { prefix: '/in/', filter: { field: 'metadata.topic', op: 'eq', value: 'keep' } }, prefix: '/in/' },
            ]) {
                const selected = budget ? scope : scope.filter(file => matchesOf(prefix)(file).length);
                // A live scan ends at its upper bound, the last original in scope, without next. When
                // that original is not selected, the scan ends like a snapshot scan, with a short batch
                // or an empty page.
                const endsAtBound = live && selected.at(-1) === scope.at(-1);
                for (const limit of [1, 3, 7, 100]) {
                    const pages = [];
                    let request_ = { at: view, query: 'aB', limit, ...request };
                    for (;;) {
                        const before = fixture.calls.length;
                        const resumed = request_.cursor !== undefined && decoded(request_.cursor).r !== undefined;
                        const page = await drive.findText(request_);
                        const reads = fixture.calls.slice(before).filter(call => call.kind === 'query' && !(budget && refused(call)));
                        // One batch per page, plus the exact resumed original and the first live page's upper bound.
                        assert(reads.length <= 1 + (resumed ? 1 : 0) + (live && pages.length === 0 ? 1 : 0), `${reads.length} queries`);
                        assert(reads.filter(read => read.request.size > 1).length <= 1);
                        pages.push(page.hits.map(hit => [hit.path, hit.range.start]));
                        if (!page.next) break;
                        request_ = page.next;
                    }
                    assert.deepEqual(pages, referencePages(selected, matchesOf(prefix), limit, endsAtBound), `${budget} ${view.kind} ${prefix} ${limit}`);
                    assert.deepEqual(pages.flat(), scope.flatMap(matchesOf(prefix)), `${budget} ${view.kind} ${prefix} ${limit}`);
                }
            }
        }
    }
    // The 81 hits in the 33 of 41 originals that contain the literal take one batch of 100
    // originals on one page, where one query per original would take 41.
    fixture.substringBudget = undefined;
    const before = fixture.calls.length;
    let page = await drive.findText({ at: checkpoint, query: 'ab', limit: 100 });
    while (page.next) page = await drive.findText(page.next);
    assert.equal(page.hits.length, 81);
    assert.deepEqual(fixture.calls.slice(before).filter(call => call.kind === 'query').map(call => call.request.size), [100]);
});

test('findText reads a batch again without the substring clause when LambdaDB answers it with HTTP 400, whatever the message', async () => {
    const { fixture, drive } = await setup();
    const files = await drive.write({ at, operations: ['Needle needle', 'hay', 'NEEDLE'].map((content, index) =>
        ({ op: 'create', path: `/${index}.txt`, content })) });
    const reads = async (request, budget) => {
        fixture.substringBudget = budget;
        const before = fixture.calls.length;
        const result = await drive.findText(request);
        fixture.substringBudget = undefined;
        return { result, reads: fixture.calls.slice(before).filter(call => call.kind === 'query')
            .map(({ request: native }) => [native.sort[0].id, native.query.bool.some(clause => clause.substring) ? 'substring' : 'all']) };
    };
    const request = { at, query: 'needle', limit: 100 };
    const reference = await reads(request);
    // The upper bound never carries the clause.
    assert.deepEqual(reference.reads, [['desc', 'all'], ['asc', 'substring']]);
    assert.deepEqual(reference.result.hits.map(hit => [hit.fileId, hit.range.start]).sort(), [
        [files[0].fileId, 0], [files[0].fileId, 7], [files[2].fileId, 0]].sort());
    // LambdaDB's budget refusals, the expected causes, fall back.
    for (const budget of ['terms', 'documents']) {
        const batch = await reads(request, () => budget);
        assert.deepEqual(batch.reads, [['desc', 'all'], ['asc', 'substring'], ['asc', 'all']], budget);
        assert.deepEqual(batch.result, reference.result, budget);
    }
    // A checkpoint scan has no upper bound; its batch falls back alike.
    const { at: saved } = await drive.checkpoint({ at, name: 'saved' });
    const snapshot = await reads({ ...request, at: saved }, () => 'terms');
    assert.deepEqual(snapshot.reads, [['asc', 'substring'], ['asc', 'all']]);
    assert.deepEqual(snapshot.result.hits, reference.result.hits);
    // The fallback does not depend on the message: a 400 with an unknown one falls back alike.
    const filtered = native => native.query.bool.some(clause => clause.substring);
    fixture.beforeRead = native => { if (filtered(native)) throw nativeError(400, 'A reworded refusal'); };
    const reworded = await reads(request);
    assert.deepEqual([reworded.reads, reworded.result], [[['desc', 'all'], ['asc', 'substring'], ['asc', 'all']], reference.result]);
    // When the request without the clause fails too, its error is reported, a 400 or another status.
    for (const [status, message] of [[400, 'Second refusal'], [503, 'Unavailable']]) {
        fixture.beforeRead = native => {
            if (native.sort[0].id === 'asc') throw filtered(native) ? nativeError(400, 'First refusal') : nativeError(status, message);
        };
        const failed = await drive.findText(request).catch(error => error);
        assert.deepEqual([failed.code, failed.status, failed.cause?.message], ['DATABASE_ERROR', status, message]);
    }
    // Any other status of the request with the clause fails at once.
    let before = fixture.calls.length;
    fixture.beforeRead = native => { if (filtered(native)) throw nativeError(503, 'Unavailable'); };
    await assert.rejects(drive.findText(request), { code: 'DATABASE_ERROR', status: 503 });
    assert.deepEqual(fixture.calls.slice(before).filter(call => call.kind === 'query').map(call => filtered(call.request)), [false, true]);
    // A 400 of the upper bound, which carries no clause, fails at once as before.
    before = fixture.calls.length;
    fixture.beforeRead = native => { if (native.sort[0].id === 'desc') throw nativeError(400, 'Invalid query'); };
    await assert.rejects(drive.findText(request), { code: 'DATABASE_ERROR', status: 400 });
    assert.equal(fixture.calls.slice(before).filter(call => call.kind === 'query').length, 1);
    fixture.beforeRead = undefined;
});

test('a batched findText page validates its native batch and never resumes a deleted file', async () => {
    const { fixture, name, drive } = await setup();
    const branch = fixture.collections.get(name).branches.get('fork-draft').docs;
    const modifiedAt = '2026-01-01T00:00:00.000Z';
    const files = [1, 2, 3].map(index => {
        const fileId = `33333333-3333-4333-8333-${String(index).padStart(12, '0')}`;
        return { id: `file:${fileId}`, kind: 'file', fileId, path: `/${index}`, createdAt: modifiedAt, modifiedAt, body: 'hit hit' };
    });
    for (const file of files) branch.set(file.id, file);
    const envelope = (docs, extra = {}) => ({ isDocsInline: true, total: docs.length,
        docs: docs.map(doc => ({ collection: name, doc: structuredClone(doc) })), ...extra });
    const [a, b, c] = files;
    for (const [label, response] of [
        ['descending', envelope([b, a])], ['duplicate', envelope([a, a])], ['tombstone', envelope([a, { ...b, kind: 'tombstone' }])],
        // The default limit of 20 requests a batch of 20 originals.
        ['oversized', envelope(Array.from({ length: 21 }, () => a))], ['short total', envelope([a, b], { total: 3 })],
        ['offloaded', { isDocsInline: false, docsUrl: 'https://example.invalid/docs', total: 3, docs: [] }],
        ['offloaded without docs', { isDocsInline: false, total: 3 }],
    ]) {
        fixture.findTextQuery = request => request.size > 1 ? response : undefined;
        await assert.rejects(drive.findText({ at, query: 'hit' }), { code: 'INVALID_RESULT' }, label);
    }
    // A batch must start after the cursor's last examined original.
    fixture.findTextQuery = undefined;
    const first = await drive.findText({ at, query: 'hit', limit: 2 });
    fixture.findTextQuery = request => request.size > 1 ? envelope([a, b, c]) : undefined;
    await assert.rejects(drive.findText(first.next), { code: 'INVALID_RESULT' });

    // An abort after the batch arrives stops before examining it.
    const stop = new AbortController();
    fixture.findTextQuery = request => { if (request.size > 1) stop.abort(); };
    await assert.rejects(drive.findText({ at, query: 'hit' }, { signal: stop.signal }), { code: 'ABORTED' });
    fixture.findTextQuery = undefined;

    // A live continuation inside a deleted file is unavailable, never moved to the next original.
    const resumed = await drive.findText({ at, query: 'hit', limit: 3 });
    assert.equal(decoded(resumed.next.cursor).r.i, b.id);
    branch.delete(b.id);
    await assert.rejects(drive.findText(resumed.next), { code: 'FIND_TEXT_CURSOR_UNAVAILABLE' });
    // A resumed original that no longer matches the scan's filters is equally unavailable.
    branch.set(b.id, b);
    const scoped = await drive.findText({ at, query: 'hit', prefix: '/', limit: 1 });
    branch.set(a.id, { ...a, kind: 'tombstone' });
    await assert.rejects(drive.findText(scoped.next), { code: 'FIND_TEXT_CURSOR_UNAVAILABLE' });
});

/** Store originals with deterministic, ascending IDs on the draft fork, as a write would. */
function seed(fixture, name, bodies, group = '44444444-4444-4444-8444') {
    const fork = fixture.collections.get(name).branches.get('fork-draft');
    fork.written = true;
    const modifiedAt = '2026-01-01T00:00:00.000Z';
    return bodies.map((body, index) => {
        const fileId = `${group}-${String(index + 1).padStart(12, '0')}`;
        const doc = { id: `file:${fileId}`, kind: 'file', fileId, path: `/f/${String(index + 1).padStart(2, '0')}`, ancestorPaths: ['/', '/f/'],
            createdAt: modifiedAt, modifiedAt, body };
        fork.docs.set(doc.id, doc);
        return doc;
    });
}
const pathsAndStarts = pages => pages.flatMap(page => page.hits.map(hit => [hit.path, hit.range.start]));
async function scanAll(drive, request, between = () => {}) {
    const pages = [];
    for (let page = await drive.findText(request); ; page = await drive.findText(page.next)) {
        pages.push(page);
        if (!page.next) return pages;
        await between(pages.length);
    }
}

test('a live findText scan finds a file that gains the literal during the scan, up to the last original in scope', async () => {
    const { fixture, name, drive } = await setup();
    // Only the third of 20 originals contains the literal when the scan starts.
    const docs = seed(fixture, name, Array.from({ length: 20 }, (_, index) => index === 2 ? 'match match' : 'hay'));
    const before = fixture.calls.length;
    const pages = await scanAll(drive, { at, query: 'match', limit: 1 }, count => {
        // After the first page, originals above the last initially matching one gain the literal, the last one in scope
        // included; an original created now with a higher ID is above the scan's bound and is not read.
        if (count !== 1) return;
        docs[9].body = 'a match';
        docs[19].body = 'match';
        seed(fixture, name, ['match'], '99999999-9999-4999-8999');
    });
    assert.deepEqual(pathsAndStarts(pages), [['/f/03', 0], ['/f/03', 6], ['/f/10', 2], ['/f/20', 0]]);
    // The bound was read without the substring clause.
    const upper = fixture.calls.slice(before).find(call => call.kind === 'query' && call.request.sort[0].id === 'desc');
    assert.equal(upper.request.query.bool.some(clause => clause.substring), false);
    assert.equal(upper.request.size, 1);
});

test('a live findText scan that starts without a match finds one that appears before its batch read', async () => {
    const { fixture, name, drive } = await setup();
    const docs = seed(fixture, name, Array.from({ length: 5 }, () => 'hay'));
    // The bound is read first, then the literal appears in the second original before the batch is read.
    fixture.beforeRead = request => { if (request.sort?.[0]?.id === 'asc' && request.fields?.include?.includes('body')) docs[1].body = 'new match'; };
    const pages = await scanAll(drive, { at, query: 'match' });
    fixture.beforeRead = undefined;
    assert.deepEqual(pathsAndStarts(pages), [['/f/02', 4]]);
    // With no match at all, a scan reads its bound and one batch and ends.
    docs[1].body = 'hay';
    assert.deepEqual(await scanAll(drive, { at, query: 'match' }).then(pathsAndStarts), []);
});

test('a findText scan continues across pages read with and without the substring clause with the hits of an unfiltered scan', async () => {
    const { fixture, name, drive } = await setup();
    // 40 originals, 1 to 4 occurrences in every third one, so pages stop inside and between files.
    seed(fixture, name, Array.from({ length: 40 }, (_, index) => index % 3 ? 'hay' : Array.from({ length: 1 + index % 4 }, () => 'Needle').join(' ')));
    const { at: saved } = await drive.checkpoint({ at, name: 'mixed' });
    for (const view of [at, saved]) {
        fixture.substringBudget = () => 'terms';
        const reference = pathsAndStarts(await scanAll(drive, { at: view, query: 'needle', limit: 2 }));
        assert.equal(reference.length, 35);
        // Alternate the pages that LambdaDB refuses the clause for, starting either way.
        for (const first of [0, 1]) {
            let page = 0;
            fixture.substringBudget = () => (page + first) % 2 ? 'terms' : undefined;
            const pages = await scanAll(drive, { at: view, query: 'needle', limit: 2 }, count => { page = count; });
            assert.deepEqual(pathsAndStarts(pages), reference, `${view.kind} ${first}`);
        }
    }
    fixture.substringBudget = undefined;
});

/** Scan to the end and record the size of every ascending original read: batches and resumed files. */
async function scanSizes(fixture, drive, request) {
    const before = fixture.calls.length;
    const pages = await scanAll(drive, request);
    return { pages, sizes: fixture.calls.slice(before).filter(call => call.kind === 'query' && call.request.sort[0].id === 'asc')
        .map(call => call.request.size) };
}

test('a findText page takes up to its limit of hits from as many matching originals', async () => {
    const { fixture, name, drive } = await setup();
    // 49 of 99 originals mention the path once; the last original in scope does not.
    const docs = seed(fixture, name, Array.from({ length: 99 }, (_, index) => index % 2 ? 'See /notes/plan.md.' : 'hay'));
    const expected = docs.filter((_, index) => index % 2).map(doc => [doc.path, 4]);
    const { at: saved } = await drive.checkpoint({ at, name: 'paths' });
    for (const view of [at, saved]) {
        const whole = await scanSizes(fixture, drive, { at: view, query: '/notes/plan.md', limit: 100 });
        assert.equal(whole.pages.length, 1, view.kind);
        assert.deepEqual(pathsAndStarts(whole.pages), expected, view.kind);
        assert.deepEqual(whole.sizes, [100], view.kind);
        // The default limit pages the same hits in ID order, each file once, and the short last batch ends the scan.
        const paged = await scanSizes(fixture, drive, { at: view, query: '/notes/plan.md' });
        assert.deepEqual(paged.pages.map(page => page.hits.length), [20, 20, 9], view.kind);
        assert.deepEqual(pathsAndStarts(paged.pages), expected, view.kind);
        assert.deepEqual(paged.sizes, [20, 20, 20], view.kind);
    }
});

test('a findText page that stops inside a file resumes there and sizes its batch by the hits left', async () => {
    const { fixture, name, drive } = await setup();
    const docs = seed(fixture, name, Array.from({ length: 30 }, () => 'Needle needle NEEDLE'));
    const expected = docs.flatMap(doc => [0, 7, 14].map(start => [doc.path, start]));
    const { at: saved } = await drive.checkpoint({ at, name: 'resume' });
    for (const view of [at, saved]) {
        const { pages, sizes } = await scanSizes(fixture, drive, { at: view, query: 'needle', limit: 20 });
        assert.deepEqual(pages.map(page => page.hits.length), [20, 20, 20, 20, 10], view.kind);
        assert.deepEqual(pathsAndStarts(pages), expected, view.kind);
        // A resumed file is read alone; the batch after it requests the hits the page can still take.
        assert.deepEqual(sizes, [20, 1, 19, 1, 18, 20, 1, 19], view.kind);
    }
});

test('a findText batch read without the substring clause examines at least 16 originals for a small limit', async () => {
    const { fixture, name, drive } = await setup();
    seed(fixture, name, Array.from({ length: 40 }, (_, index) => index === 19 || index === 36 ? 'a match' : 'hay'));
    fixture.substringBudget = () => 'documents';
    const small = await scanSizes(fixture, drive, { at, query: 'match', limit: 1 });
    assert.deepEqual(small.pages.map(page => page.hits.map(hit => hit.path)), [[], ['/f/20'], [], ['/f/37'], []]);
    // Each refused batch is sent again without the clause, for the same 16 originals.
    assert.deepEqual(small.sizes, Array(10).fill(16));
    const whole = await scanSizes(fixture, drive, { at, query: 'match', limit: 100 });
    assert.deepEqual(whole.pages.map(page => page.hits.map(hit => hit.path)), [['/f/20', '/f/37']]);
    assert.deepEqual(whole.sizes, [100, 100]);
    fixture.substringBudget = undefined;
});

test('findText line numbers select ranged reads containing each match across LF, CRLF, lone CR and surrogate pairs', async () => {
    const { drive } = await setup();
    // Lines: 1 'alpha 🙂Needle\n', 2 'beta\r\n', 3 'needle gamma\r', 4 'delta NEEDLE\r\n', 5 'multi\n', 6 'line 🙂needle\n', 7 'end'.
    const content = 'alpha 🙂Needle\nbeta\r\nneedle gamma\rdelta NEEDLE\r\nmulti\nline 🙂needle\nend';
    const file = await drive.write({ at, op: 'create', path: '/lines.txt', content });
    const lines = async query => (await drive.findText({ at, query, prefix: '/lines.txt', limit: 100 })).hits
        .map(({ content: text, range }) => [text, range.startLine, range.endLine]);
    assert.deepEqual(await lines('needle'), [['Needle', 1, 1], ['needle', 3, 3], ['NEEDLE', 4, 4], ['needle', 6, 6]]);
    assert.deepEqual(await lines('🙂needle'), [['🙂Needle', 1, 1], ['🙂needle', 6, 6]]);
    // Multi-line literals cross LF, CRLF and a lone CR.
    assert.deepEqual(await lines('needle\nbeta\r\nneedle'), [['Needle\nbeta\r\nneedle', 1, 3]]);
    assert.deepEqual(await lines('gamma\rdelta'), [['gamma\rdelta', 3, 4]]);
    assert.deepEqual(await lines('multi\nline'), [['multi\nline', 5, 6]]);
    // A match ends on the line holding its last unit, so a trailing break stays on the
    // line it terminates, and a leading break starts on that line, exactly as in read.
    assert.deepEqual(await lines('beta\r\n'), [['beta\r\n', 2, 2]]);
    assert.deepEqual(await lines('gamma\r'), [['gamma\r', 3, 3]]);
    assert.deepEqual(await lines('\nend'), [['\nend', 6, 7]]);
    // Either half of a CRLF belongs to the line the pair terminates.
    assert.deepEqual(await lines('\r'), [['\r', 2, 2], ['\r', 3, 3], ['\r', 4, 4]]);
    assert.deepEqual(await lines('\n'), [['\n', 1, 1], ['\n', 2, 2], ['\n', 4, 4], ['\n', 5, 5], ['\n', 6, 6]]);

    for (const query of ['needle', '🙂needle', 'needle\nbeta\r\nneedle', 'gamma\rdelta', 'multi\nline', 'beta\r\n', 'gamma\r', '\nend', '\r', '\n', 'end']) {
        for (const hit of (await drive.findText({ at, query, prefix: '/lines.txt', limit: 100 })).hits) {
            const { startLine, endLine, start, end } = hit.range;
            const page = await drive.read({ at, fileId: file.fileId, startLine, endLine });
            assert.deepEqual([page.range.startLine, page.range.endLine], [startLine, endLine], JSON.stringify(query));
            assert(page.range.start <= start && end <= page.range.end, JSON.stringify(query));
            assert.equal(page.content.slice(start - page.range.start, end - page.range.start), hit.content);
        }
    }
});

test('findText validates requests, view-bound cursors, aborts and incomplete native pages', async () => {
    const { fixture, drive } = await setup();
    const file = await drive.write({ at, op: 'create', path: '/note', content: 'ok ok' });
    for (const request of [
        { query: '' }, { query: '\ud800' }, { query: 'é'.repeat(4097) }, { query: 'ok', limit: 101 },
        { query: 'ok', prefix: 'relative' }, { query: 'ok', prefix: '/a/../' },
        { query: 'ok', filter: { field: 'metadata.unindexed', op: 'eq', value: 'ok' } },
        { query: 'ok', cursor: 'tampered' }, { at: { kind: 'fork' }, query: 'ok' }, { at: { kind: 'main', name: 'x' }, query: 'ok' },
    ]) await assert.rejects(drive.findText({ at, ...request }), { code: 'INVALID_INPUT' });
    const { next } = await drive.findText({ at, query: 'ok', limit: 1 });
    assert.deepEqual(next.at, at);
    const { cursor } = next;
    // A cursor is bound to its view; a mismatch neither falls back nor consumes it.
    await assert.rejects(drive.findText({ cursor }), { code: 'CURSOR_VIEW_MISMATCH' });
    await assert.rejects(drive.findText({ at: { kind: 'main' }, cursor }), { code: 'CURSOR_VIEW_MISMATCH' });
    await assert.rejects(drive.findText({ at, cursor: cursor + 'a' }), { code: 'FIND_TEXT_CURSOR_UNAVAILABLE' });
    assert.equal((await drive.findText(next)).hits[0].range.start, 3);
    await assert.rejects(drive.findText({ at, query: 'ok' }, { signal: AbortSignal.abort() }), { code: 'ABORTED' });
    // Stateless cursors do not expire in SDK memory.
    const now = Date.now;
    try {
        Date.now = () => now() + 60 * 60 * 1000;
        assert.equal((await drive.findText(next)).hits[0].range.start, 3);
    } finally {
        Date.now = now;
    }
    fixture.findTextQuery = request => request.fields.include.includes('body')
        ? { total: 1, isDocsInline: true, docs: [] } : undefined;
    await assert.rejects(drive.findText({ at, query: 'ok' }), { code: 'INVALID_RESULT' });
    fixture.findTextQuery = undefined;
    await drive.write({ at, op: 'delete', fileId: file.fileId });
    assert.deepEqual(await drive.findText({ at, query: 'ok' }), { hits: [], consistency: 'live' });
});

test('findText reads a maximum-sized original and escapes literal syntax', async () => {
    const { fixture, name, drive } = await setup();
    const fileId = '11111111-1111-4111-8111-111111111111';
    const id = `file:${fileId}`;
    const original = { id, kind: 'file', fileId, path: '/large', createdAt: '2026-01-01T00:00:00.000Z', modifiedAt: '2026-01-01T00:00:00.000Z', body: '' };
    const literal = '[X].\\${Q}$^+?()|/';
    // Put a surrogate pair across each nominal context boundary.
    const tail = '🙂' + 'a'.repeat(79) + literal + 'a'.repeat(79) + '🙂';
    const size = 5 * 1024 * 1024;
    original.body = 'x'.repeat(size - Buffer.byteLength(JSON.stringify({ ...original, body: tail }))) + tail;
    assert.equal(Buffer.byteLength(JSON.stringify(original)), size);
    fixture.collections.get(name).branches.get('fork-draft').docs.set(id, original);
    const result = await drive.findText({ at, query: literal.toLowerCase() });
    const start = original.body.length - tail.length + 81;
    assert.equal(result.hits.length, 1);
    assert.deepEqual(result.hits[0].range, { startLine: 1, endLine: 1, start, end: start + literal.length });
    assert.equal(result.hits[0].context.content, tail);
    assert.deepEqual(result.hits[0].context.range, { start: start - 81, end: original.body.length });
});

test('main findText scans the main branch live and continues with or without explicit at', async () => {
    const { drive } = await setup();
    const file = await drive.write({ op: 'create', path: '/note', content: 'Old old old' });
    const first = await drive.findText({ query: 'old', limit: 1 });
    assert.equal(first.consistency, 'live');
    assert.equal(first.hits[0].content, 'Old');
    assert.deepEqual(first.next.at, { kind: 'main' });
    // Omitted at is main, so the main cursor continues with or without explicit at.
    assert.equal((await drive.findText({ cursor: first.next.cursor })).hits[0].content, 'old');
    assert.equal((await drive.findText(first.next)).hits[0].content, 'old');
    // Live main scans carry no ref incarnation, and a changed resumed file requires restarting.
    assert.equal(Object.hasOwn(decoded(first.next.cursor), 'i'), false);
    await assert.rejects(drive.findText({ cursor: token({ ...decoded(first.next.cursor), i: '0'.repeat(32) }) }), { code: 'FIND_TEXT_CURSOR_UNAVAILABLE' });
    await drive.write({ op: 'update', fileId: file.fileId, content: 'New old old' });
    await assert.rejects(drive.findText(first.next), { code: 'FIND_TEXT_CURSOR_UNAVAILABLE' });
});

test('findText cursors are stateless: they continue on another client and never take authority from their contents', async () => {
    const { fixture, name, drive } = await setup();
    const first = await drive.write({ at, op: 'create', path: '/a', content: 'ok ok' });
    const page = await drive.findText({ at, query: 'ok', limit: 1 });
    // A fresh client instance resumes the same live fork scan.
    const other = await MemDrive.open({ client: { ...fixture.client }, name });
    assert.notEqual(other, drive);
    const resumed = await other.findText(page.next);
    assert.deepEqual(resumed.hits.map(hit => [hit.path, hit.range.start]), [['/a', 3]]);
    assert.deepEqual((await drive.findText(page.next)).hits, resumed.hits);
    const state = decoded(page.next.cursor);
    assert.equal(state.r.h.length, 64);
    for (const cursor of ['t1.', 't1.!!', 'x1.' + page.next.cursor.slice(3), token([]),
        token({ ...state, d: 'another-store-id' }), token({ ...state, q: '' }), token({ ...state, l: 101 }),
        token({ ...state, p: 'relative' }), token({ ...state, f: { field: 'metadata.unknown', op: 'eq', value: 1 } }),
        token({ ...state, af: 'file:not-an-id' }), token({ ...state, u: '*' }), token({ ...state, r: { ...state.r, o: -1 } }),
        token({ ...state, r: { ...state.r, h: undefined } }), token({ ...state, r: { ...state.r, i: 'file:x' } }),
        token({ ...state, v: 'v1' }), token({ ...state, a: { kind: 'fork' } }), token({ ...state, extra: true }), token({ ...state, i: undefined })])
        await assert.rejects(drive.findText({ at, cursor }), { code: 'FIND_TEXT_CURSOR_UNAVAILABLE' }, cursor);
    // A well-formed token for another view is a mismatch, and its at never selects the read ref.
    await assert.rejects(drive.findText({ at, cursor: token({ ...state, a: { kind: 'fork', name: 'other' } }) }),
        { code: 'CURSOR_VIEW_MISMATCH' });
    // A changed resumed file invalidates a live continuation on every client.
    await drive.write({ at, op: 'update', fileId: first.fileId, content: 'ok ok changed' });
    await assert.rejects(other.findText(page.next), { code: 'FIND_TEXT_CURSOR_UNAVAILABLE' });
});

test('a checkpoint findText cursor survives the first publication of its tag snapshot', async () => {
    const { fixture, drive } = await setup();
    await drive.write({ at, op: 'create', path: '/note', content: 'saved saved' });
    // A tag created before its source's first snapshot reports a null snapshot
    // until that snapshot is published (LambdaDB PR #614).
    fixture.afterTagCreate = tag => { tag.snapshotId = null; tag.snapshotCommittedAt = null; };
    const { at: saved } = await drive.checkpoint({ at, name: 'saved' });
    const page = await drive.findText({ at: saved, query: 'saved', limit: 1 });
    assert(page.next);
    const tag = fixture.collections.get('literal-scan').tags.get('checkpoint-saved')?.tag;
    assert.equal(tag?.snapshotId, null);
    tag.snapshotId = 'published-later';
    tag.snapshotCommittedAt = new Date();
    assert.equal((await drive.findText(page.next)).hits[0].range.start, 6);
});

test('findText cursors never continue on a fork or checkpoint recreated under the same name', async () => {
    const { fixture, name, drive } = await setup();
    const file = await drive.write({ at, op: 'create', path: '/note', content: 'saved saved' });
    const { at: saved } = await drive.checkpoint({ at, name: 'saved' });
    const page = await drive.findText({ at: saved, query: 'saved', limit: 1 });
    assert.equal(page.consistency, 'snapshot');
    assert.equal(decoded(page.next.cursor).i.length, 32);
    // The original incarnation still continues, including on another client.
    const other = await MemDrive.open({ client: { ...fixture.client }, name });
    assert.equal((await other.findText(page.next)).hits[0].range.start, 6);
    // A newer checkpoint of the fork becomes its latest, so saved can be deleted.
    await drive.checkpoint({ at, name: 'newer' });
    await drive.deleteCheckpoint({ at: saved });
    await assert.rejects(other.findText(page.next), { code: 'FIND_TEXT_CURSOR_UNAVAILABLE' });
    await drive.write({ at, op: 'update', fileId: file.fileId, content: 'saved but replaced' });
    await drive.checkpoint({ at, name: 'saved' });
    await assert.rejects(drive.findText(page.next), { code: 'FIND_TEXT_CURSOR_UNAVAILABLE' });
    await assert.rejects(other.findText(page.next), { code: 'FIND_TEXT_CURSOR_UNAVAILABLE' });
    assert.equal((await drive.findText({ at: saved, query: 'saved' })).hits.length, 1);

    // A recreated fork is likewise a different view, even with unchanged files.
    await drive.write({ at, op: 'create', path: '/second', content: 'saved' });
    const { at: copy } = await drive.fork({ at, name: 'copy' });
    const copied = await drive.findText({ at: copy, query: 'saved', limit: 1 });
    await drive.deleteFork({ at: copy });
    await drive.fork({ at, name: 'copy' });
    assert(copied.next);
    await assert.rejects(drive.findText(copied.next), { code: 'FIND_TEXT_CURSOR_UNAVAILABLE' });
});
