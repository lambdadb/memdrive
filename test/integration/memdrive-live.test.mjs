import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { HTTPClient, LambdaDBClient, MemDrive, MemDriveError } from '@functional-systems/memdrive';

const enabled = process.env.MEMDRIVE_RUN_LIVE_TESTS === '1';
const verifyCheckpoints = process.env.MEMDRIVE_RUN_LIVE_CHECKPOINT_TESTS === '1';
const required = ['LAMBDADB_BASE_URL', 'LAMBDADB_PROJECT_NAME', 'LAMBDADB_PROJECT_API_KEY'];
const options = () => ({ signal: AbortSignal.timeout(60_000) });
const statusOf = error => error?.status ?? error?.statusCode;
/** A write result identifies the file without content; this is the file a read of it returns. */
const stored = (entry, content) => {
    assert.equal(Object.hasOwn(entry, 'content'), false);
    return { ...entry, content };
};
/** A search hit of a stored file: its fields without the version, which only reads and writes carry. */
const hit = ({ version: _version, ...file }, range) => ({ ...file, range });
const safeFailure = (phase, error) => {
    // Assertions inspect only the synthetic fixtures, never native requests.
    const detail = error instanceof assert.AssertionError ? ` ${error.message}` : '';
    return new Error(`${phase} failed (${error?.code ?? error?.name ?? 'Error'}${statusOf(error) ? `, status ${statusOf(error)}` : ''}).${detail}`);
};

test('live file store writes main and forks, searches, lists, checkpoints and rolls back with verified cleanup', {
    skip: enabled ? false : 'Set MEMDRIVE_RUN_LIVE_TESTS=1 to permit live resources.',
    timeout: 600_000,
}, async t => {
    for (const key of required) assert(process.env[key]?.trim(), `Missing live configuration: ${key}`);
    assert(!/[\r\n]/.test(process.env.LAMBDADB_PROJECT_API_KEY.trim()), 'Expected a single project API key.');
    const httpClient = new HTTPClient();
    let collectionCreations = 0, queries = 0, listings = 0;
    /** The number of documents each native list response returned, in request order. */
    const listedDocuments = [];
    httpClient.addHook('response', (response, request) => {
        const { pathname } = new URL(request.url);
        if (request.method === 'POST' && pathname.endsWith('/collections')) collectionCreations++;
        if (request.method === 'POST' && pathname.endsWith('/query')) queries++;
        if (request.method === 'POST' && pathname.endsWith('/docs/list')) {
            listings++;
            listedDocuments.push(response.ok ? response.clone().json().then(body => body.docs?.length) : undefined);
        }
        // Log only the failing operation, without hostname, query, headers or body.
        if (!response.ok && response.status !== 404)
            t.diagnostic(`${request.method} ${pathname} -> HTTP ${response.status}`);
    });
    const connection = { httpClient, baseUrl: process.env.LAMBDADB_BASE_URL,
        projectName: process.env.LAMBDADB_PROJECT_NAME, projectApiKey: process.env.LAMBDADB_PROJECT_API_KEY,
        timeoutMs: 60_000, retryConfig: { strategy: 'none' },
        debugLogger: { log() {}, group() {}, groupEnd() {} } };
    const client = new LambdaDBClient(connection);
    const name = `memdrive-smoke-files-${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    let failure, collision = false;
    // Follow every next: pages continue the path-ordered sequence without repeats.
    const listAll = async (drive, request) => {
        const files = [], prefixes = [];
        for (let page = await drive.list(request, options()); ; page = await drive.list(page.next, options())) {
            files.push(...page.files);
            prefixes.push(...page.prefixes);
            if (!page.next) break;
        }
        assert.equal(new Set(files.map(file => file.fileId)).size, files.length, 'A listing repeated a file.');
        return { files, prefixes };
    };
    try {
        const main = await MemDrive.create({ client, name, metadataSchema: { topic: { type: 'string' } } }, options());
        // One collection per store: no internal journal or companion collection.
        assert.equal(collectionCreations, 1);
        assert.equal((await client.collection(name).get(options())).collection.snapshotRetentionInDays, 1);
        assert.equal(Object.hasOwn(await main.describe({}, options()), 'retentionInDays'), false);
        assert.equal((await main.describe({}, options())).latestCheckpoint, null);
        await assert.rejects(main.read({ at: { kind: 'checkpoint', name: 'never-created' }, path: '/x' }, options()),
            { code: 'CHECKPOINT_NOT_FOUND', status: 404 });
        // Checkpoints are read-only; the SDK rejects the target before any storage call.
        await assert.rejects(main.write({ at: { kind: 'checkpoint', name: 'never-created' }, op: 'create', path: '/x', content: '' }, options()),
            { code: 'INVALID_INPUT' });
        assert.deepEqual(await main.list({}, options()), { files: [], prefixes: [] });
        assert.deepEqual(await main.tree({}, options()), { fileCount: 0, folders: [], truncated: false });
        const research = { kind: 'fork', name: 'research' };
        assert.deepEqual(await main.fork({ name: 'research' }, options()), { at: research });
        const at = research;
        assert.deepEqual((await main.listForks({}, options())).forks.map(entry => entry.at), [research]);
        assert.deepEqual(await main.listCheckpoints({}, options()), { checkpoints: [] });

        // Omitted at writes to main directly; the fork created before it stays isolated.
        const mainFile = stored(await main.write({ op: 'create', path: '/main.txt', content: 'Main synthetic text.' }, options()), 'Main synthetic text.');
        assert.deepEqual(await main.read({ path: '/main.txt' }, options()), mainFile);
        assert.deepEqual(await main.read({ at: { kind: 'main' }, fileId: mainFile.fileId }, options()), mainFile);
        assert.equal(await main.read({ at, fileId: mainFile.fileId }, options()), null);

        const path = '/notes/한글 "draft":*?.md';
        const content = '# Synthetic note\r\n Trailing space \n';
        const [original, empty, nested] = (await main.write({ at, operations: [
            { op: 'create', path, content, metadata: { topic: 'synthetic' } },
            { op: 'create', path: '/empty.txt', content: '' },
            { op: 'create', path: '/notes/sub/also "draft":*?.txt', content: '' },
        ] }, options())).map((file, index) => stored(file, [content, '', ''][index]));
        // A separate drive object needs no prior state: every call resolves its at.
        const reopened = await MemDrive.open({ client: new LambdaDBClient(connection), name }, options());
        const firstRange = await reopened.read({ at, fileId: original.fileId, maxChars: 5 }, options());
        assert.equal(firstRange.content, content.slice(0, firstRange.range.end));
        assert.deepEqual(firstRange.at, at);
        assert.deepEqual(firstRange.next?.at, at);
        const nextRange = await reopened.read(firstRange.next, options());
        assert.equal(nextRange.content, content.slice(nextRange.range.start, nextRange.range.end));
        assert.equal(nextRange.revision, firstRange.revision);
        const reference = ({ fileId, path, createdAt, modifiedAt, metadata }) => ({
            fileId, path, createdAt, modifiedAt, ...(metadata === undefined ? {} : { metadata }),
        });
        // Listings are consistent branch reads in Unicode code point order: 's' sorts before '한'.
        const expected = [reference(nested), reference(original)];
        assert.deepEqual(await listAll(reopened, { at, prefix: '/notes/' }), { files: expected, prefixes: [] });
        assert.equal((await listAll(main, { prefix: '/notes/' })).files.length, 0);
        // A cursor from the drive returned by create continues on a drive returned by
        // open: both derive the store identity from the same collection creation time.
        const firstPage = await main.list({ at, limit: 1 }, options());
        assert.deepEqual(firstPage.files, [reference(empty)]);
        assert.deepEqual(firstPage.next?.at, at);
        await assert.rejects(reopened.list({ cursor: firstPage.next.cursor }, options()), { code: 'CURSOR_VIEW_MISMATCH' });
        const secondPage = await reopened.list(firstPage.next, options());
        assert.deepEqual(secondPage.files, [reference(nested)]);
        assert(secondPage.next);
        assert.deepEqual(await reopened.list(secondPage.next, options()), { files: [reference(original)], prefixes: [] });
        // With a delimiter a folder takes one entry; limit 1 puts the file and the folder on separate pages.
        const grouped = await listAll(reopened, { at, prefix: '/notes/', delimiter: '/', limit: 1 });
        assert.deepEqual(grouped, { files: [reference(original)], prefixes: ['/notes/sub/'] });
        assert.deepEqual((await listAll(reopened, { at, prefix: '/notes/', nameContains: 'also' })).files, [reference(nested)]);
        // LambdaDB matches the whole substring through the filename's substring index, punctuation included.
        assert.deepEqual(await listAll(reopened, { at, prefix: '/notes/', nameContains: '"draft":*?', delimiter: '/', limit: 1 }),
            { files: [reference(original)], prefixes: ['/notes/sub/'] });
        assert.deepEqual((await listAll(reopened, { at, nameContains: '"draft":*?.md' })).files, [reference(original)]);
        assert.deepEqual(await reopened.tree({ at }, options()), { fileCount: 3, truncated: false,
            folders: [{ path: '/notes/', fileCount: 2 }, { path: '/notes/sub/', fileCount: 1 }] });

        // Files written into two folders are counted and listed by the very next calls.
        await main.write({ operations: [
            { op: 'create', path: '/projects/b.md', content: 'Second project note.' },
            { op: 'create', path: '/people/c.md', content: 'A person note.' },
            { op: 'create', path: '/people/"q"/d.md', content: 'A note in a quoted folder.' },
            { op: 'create', path: '/projects/a.md', content: 'First project note.' },
        ] }, options());
        let startedAt = Date.now();
        const tree = await main.tree({}, options());
        t.diagnostic(`tree answered ${Date.now() - startedAt} ms after the write returned.`);
        assert.deepEqual(tree, { fileCount: 5, truncated: false, folders: [{ path: '/people/', fileCount: 2 },
            { path: '/people/"q"/', fileCount: 1 }, { path: '/projects/', fileCount: 2 }] });
        startedAt = Date.now();
        const listedMain = await main.list({}, options());
        t.diagnostic(`list answered ${Date.now() - startedAt} ms after tree.`);
        assert.deepEqual(listedMain.files.map(file => file.path), ['/main.txt', '/people/"q"/d.md', '/people/c.md', '/projects/a.md', '/projects/b.md']);
        assert.deepEqual((await main.list({ delimiter: '/' }, options())), { files: [reference(mainFile)], prefixes: ['/people/', '/projects/'] });
        assert.deepEqual((await main.tree({ prefix: '/projects/' }, options())), { fileCount: 2, folders: [], truncated: false });
        // A folder name with double quotes is matched exactly, not widened to its parent.
        assert.deepEqual((await main.tree({ prefix: '/people/"q"/' }, options())), { fileCount: 1, folders: [], truncated: false });
        assert.deepEqual((await main.list({ prefix: '/people/"q"/' }, options())).files.map(file => file.path), ['/people/"q"/d.md']);

        assert.deepEqual(await reopened.read({ at, path }, options()), original);
        assert.deepEqual(original.metadata, { topic: 'synthetic' });
        assert.deepEqual(await reopened.read({ at, fileId: original.fileId }, options()), original);
        assert.deepEqual(await reopened.read({ at, path: '/empty.txt' }, options()), empty);
        await assert.rejects(reopened.write({ at, op: 'create', path, content: 'Duplicate' }, options()), { code: 'PATH_EXISTS' });
        assert.equal(await main.read({ fileId: original.fileId }, options()), null);
        const semantic = await reopened.search({ at, query: 'synthetic note', limit: 4 }, options());
        assert.equal(semantic.reranked, false);
        assert.deepEqual(semantic.hits, [hit(original, { start: 0, end: content.length })]);
        for (const mode of ['semantic', 'keyword', 'hybrid']) {
            for (const rerank of [false, true]) {
                const result = await reopened.search({ at, query: 'synthetic note', mode, rerank, limit: 4 }, options());
                assert.equal(result.reranked, rerank);
                assert.deepEqual(result.hits, semantic.hits);
            }
        }
        // Hybrid, the search tool's default mode, also answers queries whose keyword side finds nothing: only stop words
        // or only punctuation. The vector side still ranks the one file.
        for (const query of ['the of and', '?!...'])
            assert.deepEqual((await reopened.search({ at, query, mode: 'hybrid', limit: 4 }, options())).hits, semantic.hits, query);

        const topic = value => ({ field: 'metadata.topic', op: 'eq', value });
        const distractor = await reopened.write({ at,
            op: 'create', path: '/unmatched.txt', content, metadata: { topic: 'unmatched' },
        }, options());
        const filtered = await reopened.search({ at, query: 'synthetic note', mode: 'keyword', rerank: true, embeddingQuery: 'synthetic note', filter: topic('synthetic'), limit: 1 }, options());
        assert.equal(filtered.reranked, true);
        assert.deepEqual(filtered.hits, semantic.hits);
        const unmatched = await reopened.search({ at,
            query: 'synthetic note', filter: topic('unmatched'), rerank: false,
        }, options());
        assert.deepEqual(unmatched.hits.map(hit => hit.fileId), [distractor.fileId]);
        await reopened.write({ at, op: 'delete', fileId: distractor.fileId }, options());

        const native = client.collection(name);
        const branchRead = { ref: { kind: 'branch', name: 'fork-research' }, consistentRead: true };
        const chunkIds = async () => (await native.query({ ...branchRead, size: 10, fields: { include: ['id'] },
            query: { queryString: { query: '"chunk"', defaultField: 'kind' } } }, options())).docs.map(hit => hit.doc.id);
        const oldIds = await chunkIds();
        assert.equal(oldIds.length, 1);
        const moved = stored(await reopened.write({ at, op: 'update', fileId: original.fileId, newPath: '/archive/synthetic.md' }, options()), content);
        assert.deepEqual(moved.metadata, original.metadata);
        assert.equal(await reopened.read({ at, path }, options()), null);
        assert.deepEqual(await reopened.read({ at, path: moved.path }, options()), moved);
        assert.deepEqual(await chunkIds(), oldIds);
        const renamedTopic = stored(await reopened.write({ at,
            op: 'update', fileId: moved.fileId, metadata: { topic: 'updated' },
        }, options()), content);
        assert.deepEqual(await reopened.read({ at, fileId: moved.fileId }, options()), renamedTopic);
        assert.deepEqual((await reopened.search({ at,
            query: 'synthetic note', filter: topic('updated'), rerank: false,
        }, options())).hits.map(hit => hit.fileId), [moved.fileId]);
        assert.deepEqual((await reopened.search({ at,
            query: 'synthetic note', filter: topic('synthetic'), rerank: false,
        }, options())).hits, []);
        const changed = stored(await reopened.write({ at, op: 'update', fileId: moved.fileId, metadata: {},
            edits: [{ oldText: 'Synthetic note', newText: 'Updated fixture' }] }, options()), content.replace('Synthetic note', 'Updated fixture'));
        assert.equal(Object.hasOwn(changed, 'metadata'), false);
        assert.deepEqual(await reopened.read({ at, fileId: changed.fileId }, options()), changed);
        assert.equal((await native.docs.fetch({ ...branchRead, ids: oldIds }, options())).docs.length, 0);
        const newIds = await chunkIds();
        assert.equal(newIds.length, 1);
        assert.notDeepEqual(newIds, oldIds);
        const changedResults = await reopened.search({ at, query: 'Updated fixture', rerank: false }, options());
        assert.deepEqual(changedResults.hits, [hit(changed, { start: 0, end: changed.content.length })]);
        const absentTopic = { field: 'metadata.topic', op: 'exists', value: false };
        assert.deepEqual((await reopened.search({ at,
            query: 'Updated fixture', filter: absentTopic, rerank: false,
        }, options())).hits, changedResults.hits);
        assert.deepEqual((await reopened.search({ at,
            query: 'Updated fixture', filter: topic('updated'), rerank: false,
        }, options())).hits, []);
        t.diagnostic('Managed search scoped candidates to matching chunk metadata after replacement and clear.');
        // Delete removes the original and its chunks; no tombstone remains.
        assert.deepEqual(await reopened.write({ at, op: 'delete', fileId: changed.fileId }, options()), { fileId: changed.fileId });
        assert.equal(await reopened.read({ at, fileId: changed.fileId }, options()), null);
        assert.equal(await reopened.read({ at, path: changed.path }, options()), null);
        assert.equal((await native.docs.fetch({ ...branchRead, ids: [...newIds, `file:${changed.fileId}`] }, options())).docs.length, 0);
        assert.deepEqual(await reopened.write({ at, op: 'delete', fileId: changed.fileId }, options()), { fileId: changed.fileId });

        if (verifyCheckpoints) {
            const sample = stored(await reopened.write({ at,
                op: 'create', path: '/checkpoint.txt', content: 'Synthetic reference retained in the checkpoint.',
            }, options()), 'Synthetic reference retained in the checkpoint.');
            await reopened.write({ at, op: 'delete', fileId: nested.fileId }, options());

            const listed = await listAll(reopened, { at });
            assert(listed.files.some(file => file.fileId === sample.fileId) && !listed.files.some(file => file.fileId === nested.fileId));
            const retained = { kind: 'checkpoint', name: 'retained' };
            assert.deepEqual(await reopened.checkpoint({ at, name: 'retained' }, options()), { at: retained });
            await assert.rejects(reopened.checkpoint({ at, name: 'retained' }, options()), { code: 'CHECKPOINT_CONFLICT' });
            await assert.rejects(reopened.write({ at: retained, op: 'delete', fileId: sample.fileId }, options()), { code: 'INVALID_INPUT' });
            const fromWorking = { kind: 'fork', name: 'from-working' };
            assert.deepEqual(await reopened.fork({ at, name: 'from-working' }, options()), { at: fromWorking });
            assert.deepEqual(await reopened.read({ at: fromWorking, fileId: sample.fileId }, options()), sample);
            assert.equal(await reopened.read({ at: fromWorking, fileId: nested.fileId }, options()), null);
            const movedSource = await reopened.write({ at, op: 'update', fileId: sample.fileId, newPath: '/after-checkpoint.txt' }, options());
            assert.deepEqual(await reopened.read({ at: retained, paths: [sample.path, movedSource.path] }, options()), [sample]);
            assert.deepEqual(await reopened.deleteFork({ at }, options()), { at });
            await assert.rejects(native.branches.get('fork-research', options()), error => statusOf(error) === 404);
            await assert.rejects(reopened.read({ at, fileId: sample.fileId }, options()), { code: 'BRANCH_NOT_FOUND', status: 404 });
            await assert.rejects(reopened.write({ at, op: 'delete', fileId: sample.fileId }, options()), { code: 'BRANCH_NOT_FOUND' });
            t.diagnostic('Working source deletion verified before reopening and forking the checkpoint.');

            const pinned = await MemDrive.open({ client: new LambdaDBClient(connection), name }, options());
            assert.deepEqual(await pinned.read({ at: retained, fileId: sample.fileId }, options()), sample);
            assert.deepEqual((await pinned.list({ at: retained }, options())).files.map(file => file.fileId), [sample.fileId, empty.fileId]);
            assert.equal((await pinned.tree({ at: retained }, options())).fileCount, 2);
            const child = (await pinned.fork({ at: retained, name: 'from-checkpoint' }, options())).at;
            assert.deepEqual(child, { kind: 'fork', name: 'from-checkpoint' });
            assert.deepEqual(await pinned.read({ at: child, fileId: sample.fileId }, options()), sample);
            assert.deepEqual(stored(await pinned.write({ at: child, op: 'update', fileId: sample.fileId, newPath: '/child-only.txt' }, options()), sample.content),
                await pinned.read({ at: child, path: '/child-only.txt' }, options()));
            assert.deepEqual(await pinned.read({ at: retained, fileId: sample.fileId }, options()), sample);
            assert.equal(await pinned.read({ at: retained, fileId: nested.fileId }, options()), null);
            assert.equal(await pinned.read({ at: child, fileId: nested.fileId }, options()), null);
            const rankedPin = await pinned.search({ at: retained, query: 'Synthetic reference', rerank: false }, options());
            assert.deepEqual(rankedPin.hits, [hit(sample, { start: 0, end: sample.content.length })]);
            // Roll the child fork back to the checkpoint: its move is undone.
            assert.deepEqual(await pinned.rollback({ at: child, to: retained }, options()), { at: child });
            assert.deepEqual(await pinned.read({ at: child, fileId: sample.fileId }, options()), sample);
            assert.equal(await pinned.read({ at: child, path: '/child-only.txt' }, options()), null);
            const copied = (await pinned.checkpoint({ at: retained, name: 'copied' }, options())).at;
            assert.deepEqual(await pinned.read({ at: copied, fileId: sample.fileId }, options()), sample);
            assert.deepEqual((await main.listCheckpoints({}, options())).checkpoints.map(entry => entry.at), [copied, retained]);
            assert.deepEqual(await pinned.deleteCheckpoint({ at: copied }, options()), { at: copied });
            assert.deepEqual(await pinned.deleteCheckpoint({ at: retained }, options()), { at: retained });
            await assert.rejects(pinned.read({ at: retained, fileId: sample.fileId }, options()), { code: 'CHECKPOINT_NOT_FOUND', status: 404 });
            assert.deepEqual(await main.listCheckpoints({}, options()), { checkpoints: [] });
            assert.deepEqual((await main.listForks({}, options())).forks.map(entry => entry.at), [child, fromWorking]);
        } else {
            t.diagnostic('Checkpoint capture, fork and rollback validation are opt-in through MEMDRIVE_RUN_LIVE_CHECKPOINT_TESTS=1.');
            assert.deepEqual(await reopened.deleteFork({ at }, options()), { at });
            assert.deepEqual(await main.listForks({}, options()), { forks: [] });
            await assert.rejects(reopened.read({ at, path }, options()), { code: 'BRANCH_NOT_FOUND' });
        }
        // A move by another actor keeps the creation fields and patches the modifier with an
        // explicit null; a move without an actor then patches both names to null.
        const writer = { user: 'live-user', agent: 'writer' };
        const authored = await main.write({ op: 'create', path: '/authored.txt', content: 'Authored synthetic text.', by: writer }, options());
        const attributed = async () => {
            const hit = (await main.search({ query: 'Authored synthetic text', rerank: false, limit: 10 }, options())).hits
                .find(item => item.fileId === authored.fileId);
            const entries = [await reopened.read({ fileId: authored.fileId }, options()),
                (await main.list({ prefix: '/authored' }, options())).files[0], hit];
            for (const entry of entries) assert.deepEqual([entry?.createdAt, entry?.createdBy], [authored.createdAt, writer]);
            return entries.map(entry => entry.modifiedBy);
        };
        const storedModifier = async () => (await native.docs.fetch({ ids: [`file:${authored.fileId}`], ref: { kind: 'branch', name: 'main' },
            consistentRead: true, fields: { include: ['modifiedBy'] } }, options())).docs[0]?.doc.modifiedBy;
        const shape = value => JSON.stringify(value && Object.fromEntries(Object.entries(value).map(([key, item]) => [key, item === null ? 'null' : typeof item])));
        await main.write({ op: 'update', fileId: authored.fileId, newPath: '/authored-moved.txt', by: { agent: 'reviewer' } }, options());
        t.diagnostic(`Stored modifiedBy after the agent-only move: ${shape(await storedModifier())}.`);
        assert.deepEqual(await attributed(), [{ agent: 'reviewer' }, { agent: 'reviewer' }, { agent: 'reviewer' }]);
        await main.write({ op: 'update', fileId: authored.fileId, newPath: '/authored-again.txt' }, options());
        t.diagnostic(`Stored modifiedBy after the move without an actor: ${shape(await storedModifier())}.`);
        assert.deepEqual(await attributed(), [undefined, undefined, undefined]);

        // An append by path creates the file, a second one adds a paragraph after one blank line (the default
        // join), the file ends with one line break, and search and findText see the appended text.
        const log = await main.write({ op: 'append', path: '/log/entries.md', content: 'First synthetic entry.' }, options());
        assert.deepEqual(await reopened.read({ fileId: log.fileId }, options()), stored(log, 'First synthetic entry.\n'));
        assert.equal(log.createdAt, log.modifiedAt);
        const appended = await main.write({ op: 'append', path: '/log/entries.md', content: 'Second entry about zephyrine lanterns.' }, options());
        assert.deepEqual([appended.fileId, appended.createdAt], [log.fileId, log.createdAt]);
        assert.equal((await reopened.read({ path: '/log/entries.md' }, options())).content, 'First synthetic entry.\n\nSecond entry about zephyrine lanterns.\n');
        const appendHits = (await main.search({ query: 'zephyrine lanterns', mode: 'keyword', rerank: false, limit: 10 }, options())).hits
            .filter(hit => hit.fileId === log.fileId);
        assert(appendHits.length > 0 && appendHits.every(hit => hit.content.includes('zephyrine lanterns')), 'search finds the appended text');
        assert.deepEqual((await main.findText({ query: 'zephyrine' }, options())).hits.map(hit => [hit.fileId, hit.range.startLine]), [[log.fileId, 3]]);
        t.diagnostic('Appends by path created a file, extended it and were found by search and findText.');

        // Paths are stored in NFC: a decomposed path creates the composed file, which a read by the composed
        // path and a decomposed filename substring find, and creating the composed path fails with PATH_EXISTS.
        const composed = '/unicode/회의 café.md'.normalize('NFC'), decomposed = composed.normalize('NFD');
        assert.notEqual(decomposed, composed);
        const unicode = await main.write({ op: 'create', path: decomposed, content: 'Unicode path text.' }, options());
        assert.equal(unicode.path, composed);
        assert.equal((await native.docs.fetch({ ids: [`file:${unicode.fileId}`], ref: { kind: 'branch', name: 'main' }, consistentRead: true,
            fields: { include: ['path'] } }, options())).docs[0]?.doc.path, composed);
        assert.deepEqual(await reopened.read({ path: composed }, options()), stored(unicode, 'Unicode path text.'));
        assert.deepEqual((await main.list({ nameContains: '회의 café'.normalize('NFD') }, options())).files.map(file => file.fileId), [unicode.fileId]);
        await assert.rejects(main.write({ op: 'create', path: composed, content: '' }, options()), { code: 'PATH_EXISTS' });
        await main.write({ op: 'delete', fileId: unicode.fileId }, options());
        assert.deepEqual(await main.list({ prefix: '/unicode/' }, options()), { files: [], prefixes: [] });
        t.diagnostic('A decomposed path was stored in NFC and found by the composed path and a decomposed filename substring.');

        // beforeWrite receives the plan before anything is stored, and the write stores that plan. Reads do not
        // wait on the branch queue, so the callback reads the branch as it still is.
        const guardPaths = ['/guard/edit.md', '/guard/append.md', '/guard/move.md', '/guard/delete.md'];
        await main.write({ operations: guardPaths.map(path => ({ op: 'create', path, content: `Guarded text in ${path}` })) }, options());
        const prior = await main.read({ paths: guardPaths }, options());
        const [editPrior, appendPrior, movePrior, deletePrior] = prior;
        const planOf = file => ({ content: file.content, version: file.version });
        const plans = [];
        const written = await main.write({ operations: [
            { op: 'create', path: '/guard/new.md', content: 'A file the guarded batch creates.' },
            { op: 'update', fileId: editPrior.fileId, edits: [{ oldText: 'Guarded text', newText: 'Edited text' }] },
            { op: 'append', path: '/guard/append.md', content: 'An appended guarded paragraph.' },
            { op: 'update', fileId: movePrior.fileId, newPath: '/guard/moved.md' },
            { op: 'delete', fileId: deletePrior.fileId },
        ] }, { ...options(), beforeWrite: async files => {
            plans.push(files);
            // Every target keeps its content and version, the file to delete is present and neither new path exists.
            assert.deepEqual(await main.read({ paths: [...guardPaths, '/guard/new.md', '/guard/moved.md'] }, options()), prior);
        } });
        assert.equal(plans.length, 1);
        const [planned] = plans;
        assert.deepEqual(planned.map(file => file.fileId), [written[0].fileId, ...prior.map(file => file.fileId)]);
        assert.deepEqual(planned.map(file => file.before), [null, ...prior.map(planOf)]);
        assert.deepEqual(planned.map(file => file.after?.content ?? null), ['A file the guarded batch creates.',
            'Edited text in /guard/edit.md', 'Guarded text in /guard/append.md\n\nAn appended guarded paragraph.\n', movePrior.content, null]);
        // The stored files and the versions the write reports are the plan's after; the deleted file is gone.
        const afterPaths = ['/guard/new.md', '/guard/edit.md', '/guard/append.md', '/guard/move.md', '/guard/moved.md', '/guard/delete.md'];
        const guarded = await main.read({ paths: afterPaths }, options());
        assert.deepEqual(guarded.map(file => file.fileId), planned.slice(0, 4).map(file => file.fileId));
        assert.deepEqual(guarded.map(planOf), planned.slice(0, 4).map(file => file.after));
        assert.deepEqual(written.slice(0, 4).map(file => file.version), planned.slice(0, 4).map(file => file.after.version));
        assert.deepEqual(written[4], { fileId: deletePrior.fileId });
        assert.equal(await main.read({ fileId: deletePrior.fileId }, options()), null);

        // A throwing callback rejects the write with its own error object, and no targeted file changes.
        const hostError = new Error('Synthetic host rejection.');
        const rejection = await main.write({ operations: [
            { op: 'create', path: '/guard/rejected.md', content: 'Never stored.' },
            { op: 'update', fileId: guarded[1].fileId, edits: [{ oldText: 'Edited text', newText: 'Never stored' }] },
            { op: 'append', fileId: guarded[2].fileId, content: 'Never appended.' },
            { op: 'update', fileId: guarded[3].fileId, newPath: '/guard/never.md' },
            { op: 'delete', fileId: guarded[0].fileId },
        ] }, { ...options(), beforeWrite: async () => { throw hostError; } }).catch(cause => cause);
        assert.equal(rejection, hostError);
        assert.deepEqual(await main.read({ paths: [...afterPaths, '/guard/rejected.md', '/guard/never.md'] }, options()), guarded);
        // A host MemDriveError with status 404 comes back as it is, not as a missing store or file.
        const hostNotFound = Object.assign(new MemDriveError('FILE_NOT_FOUND', 'Synthetic host not-found.'), { status: 404 });
        assert.equal(await main.write({ op: 'delete', fileId: guarded[0].fileId },
            { ...options(), beforeWrite: () => { throw hostNotFound; } }).catch(cause => cause), hostNotFound);
        assert.deepEqual(await main.read({ fileId: guarded[0].fileId }, options()), guarded[0]);
        // Deleting a file that does not exist changes no file, so the callback receives an empty plan.
        const absentPlans = [];
        assert.deepEqual(await main.write({ op: 'delete', fileId: deletePrior.fileId },
            { ...options(), beforeWrite: files => { absentPlans.push(files); } }), { fileId: deletePrior.fileId });
        assert.deepEqual(absentPlans, [[]]);
        await main.write({ operations: guarded.map(file => ({ op: 'delete', fileId: file.fileId })) }, options());
        assert.deepEqual(await main.list({ prefix: '/guard/' }, options()), { files: [], prefixes: [] });
        t.diagnostic('beforeWrite saw the unchanged branch and the plan that was stored; rejections stored nothing.');

        // A search prefix is a case-sensitive path prefix applied by LambdaDB in every mode: the
        // ancestor term for a folder, an escaped anchored regular expression otherwise.
        const scoped = ['/scope/notes/a.md', '/scope/notes/b.md', '/scope/notesx.md', '/scope/Notes/c.md', '/scope/q"x y/회의.md'];
        await main.write({ operations: scoped.map((path, index) => ({ op: 'create', path, content: `Quillwort marsh survey ${index}.` })) }, options());
        for (const mode of ['semantic', 'keyword', 'hybrid']) {
            for (const [prefix, expected] of [
                ['/scope/notes/', ['/scope/notes/a.md', '/scope/notes/b.md']],
                ['/scope/notes', ['/scope/notes/a.md', '/scope/notes/b.md', '/scope/notesx.md']],
                ['/scope/Notes', ['/scope/Notes/c.md']],
                ['/scope/q"x y/회', ['/scope/q"x y/회의.md']],
                // 4096 UTF-8 bytes, every character escaped.
                ['/' + '*'.repeat(4095), []],
            ]) {
                const { hits } = await main.search({ query: 'quillwort marsh survey', mode, prefix, rerank: false, limit: 20 }, options());
                assert.deepEqual([...new Set(hits.map(hit => hit.path))].sort(), expected, `${mode} ${prefix.slice(0, 20)}`);
            }
        }
        t.diagnostic('Search prefixes scoped all three modes to folders and partial paths, case-sensitively, with escaping.');

        // Keyword and hybrid search match the embedded text: a heading word that a Markdown chunk's text does not
        // contain finds it on main, on a fork and on a checkpoint, which share the store's index configuration.
        // The embedded text holds the store's only analyzed text index; chunk content is stored unindexed for results and
        // reranking, and original bodies and filenames have substring indexes alone.
        const { indexConfigs } = (await client.collection(name).get(options())).collection;
        const substringOnly = { type: 'text', analyzers: [], substringIndex: true };
        assert.deepEqual([indexConfigs.embeddingText, Object.hasOwn(indexConfigs, 'content'), indexConfigs.body, indexConfigs.fileName],
            [{ type: 'text', analyzers: ['standard'] }, false, substringOnly, substringOnly]);
        const tableText = `| month | tally |\n|---|---|\n${'| May | 12 |\n'.repeat(30)}`;
        const headed = `# Brimstone ledger\n\n${'Opening synthetic remarks. '.repeat(20)}\n\n${tableText}`;
        const ledger = await main.write({ op: 'create', path: '/headings/ledger.md', content: headed }, options());
        const tableRange = { start: headed.indexOf('| month'), end: headed.length };
        const headings = { kind: 'fork', name: 'headings' }, headingsKept = { kind: 'checkpoint', name: 'headings-kept' };
        assert.deepEqual(await main.fork({ name: 'headings' }, options()), { at: headings });
        assert.deepEqual(await main.checkpoint({ at: headings, name: 'headings-kept' }, options()), { at: headingsKept });
        for (const view of [{}, { at: headings }, { at: headingsKept }]) {
            for (const mode of ['keyword', 'hybrid']) {
                const { hits } = await main.search({ ...view, query: 'brimstone', mode, rerank: false, limit: 10 }, options());
                const table = hits.find(hit => hit.fileId === ledger.fileId && hit.content === tableText);
                assert.deepEqual(table?.range, tableRange, `${mode} ${view.at?.kind ?? 'main'}`);
            }
        }
        // Delete the refs this block created: the fork, with its latest-checkpoint alias, before its checkpoint.
        assert.deepEqual(await main.deleteFork({ at: headings }, options()), { at: headings });
        assert.deepEqual(await main.deleteCheckpoint({ at: headingsKept }, options()), { at: headingsKept });
        t.diagnostic('A heading word found a Markdown chunk without it by keyword and hybrid search on main, a fork and a checkpoint.');

        // LambdaDB selects the files whose name contains a list's nameContains, case-sensitively, through the
        // filename's substring index, on main, a fork, a checkpoint and the fork's latest checkpoint, including
        // after a move changed a name.
        const named = await main.write({ operations: ['/names/plan-회의록.md', '/names/Plan.md', '/names/회의.txt', '/names/agenda.md']
            .map(path => ({ op: 'create', path, content: '' })) }, options());
        const names = { kind: 'fork', name: 'names' }, namesKept = { kind: 'checkpoint', name: 'names-kept' };
        assert.deepEqual(await main.fork({ name: 'names' }, options()), { at: names });
        await main.write({ at: names, op: 'update', fileId: named[3].fileId, newPath: '/names/회의-agenda.md' }, options());
        assert.deepEqual(await main.checkpoint({ at: names, name: 'names-kept' }, options()), { at: namesKept });
        const listed = async (view, nameContains) => (await listAll(main, { ...view, prefix: '/names/', nameContains, limit: 1 })).files.map(file => file.path);
        for (const view of [{}, { at: names }, { at: namesKept }, { at: { kind: 'latest', fork: 'names' } }]) {
            const moved = view.at !== undefined;
            const label = view.at?.kind ?? 'main';
            assert.deepEqual(await listed(view, 'plan'), ['/names/plan-회의록.md'], label);
            assert.deepEqual(await listed(view, 'Plan'), ['/names/Plan.md'], label);
            assert.deepEqual(await listed(view, '회의'), ['/names/plan-회의록.md', ...(moved ? ['/names/회의-agenda.md'] : []), '/names/회의.txt'], label);
            assert.deepEqual(await listed(view, 'agenda'), [moved ? '/names/회의-agenda.md' : '/names/agenda.md'], label);
            assert.deepEqual(await listed(view, '.md'), moved ? ['/names/Plan.md', '/names/plan-회의록.md', '/names/회의-agenda.md']
                : ['/names/Plan.md', '/names/agenda.md', '/names/plan-회의록.md'], label);
        }
        assert.deepEqual(await main.deleteFork({ at: names }, options()), { at: names });
        assert.deepEqual(await main.deleteCheckpoint({ at: namesKept }, options()), { at: namesKept });
        t.diagnostic('nameContains found ASCII and Korean filename substrings case-sensitively on main, a fork, a checkpoint and a latest view.');

        // LambdaDB accepts the substring filters: with 20 originals in scope and a limit of 16, whose batch reads 16
        // originals, the one that contains a literal comes back in a single page without next only when LambdaDB
        // selected it (reading every original would end the first page after 16 of them, with next). The scan is the upper bound
        // and one batch, without a retry. list sends one request, and LambdaDB answers it with the one matching
        // original: without its selection the page would hold all 20, which the SDK's own comparison would hide.
        const selection = await main.write({ operations: Array.from({ length: 20 }, (_, index) => ({ op: 'create',
            path: `/selection/${index === 13 ? 'periwinkle' : 'plain'}-${index}.md`, content: index === 13 ? 'A periwinkle-4471 marker.' : `Plain note ${index}.` })) }, options());
        let sent = queries;
        const selected = await main.findText({ query: 'PERIWINKLE-4471', prefix: '/selection/', limit: 16 }, options());
        assert.deepEqual([selected.hits.map(hit => [hit.fileId, hit.content]), selected.next, queries - sent],
            [[[selection[13].fileId, 'periwinkle-4471']], undefined, 2]);
        sent = listings;
        assert.deepEqual((await main.list({ prefix: '/selection/', nameContains: 'periwinkle' }, options())).files.map(file => file.fileId),
            [selection[13].fileId]);
        assert.deepEqual(await Promise.all(listedDocuments.slice(sent)), [1]);
        t.diagnostic('LambdaDB selected the one matching original of 20 for findText and the one matching filename for list.');

        await MemDrive.destroy({ client, name }, options());
        await assert.rejects(main.read({ path: '/main.txt' }, options()), { code: 'STORE_NOT_FOUND', status: 404 });
        await assert.rejects(client.collection(name).get(options()), error => statusOf(error) === 404);
        // Destroying a missing store is a no-op.
        await MemDrive.destroy({ client, name }, options());
        t.diagnostic('Public ref deletion and store destruction confirmed.');
    } catch (error) {
        collision = error?.code === 'STORE_EXISTS';
        failure = safeFailure('File store smoke', error);
    } finally {
        if (!collision) {
            try {
                await client.collection(name).delete(options());
            } catch (error) {
                if (statusOf(error) !== 404) {
                    const cleanup = safeFailure(`Cleanup of ${name}`, error);
                    failure = failure ? new AggregateError([failure, cleanup], 'Smoke and cleanup failed.') : cleanup;
                }
            }
            try {
                await assert.rejects(client.collection(name).get(options()), error => statusOf(error) === 404);
                t.diagnostic(`Temporary collection ${name} deletion verified with HTTP 404.`);
            } catch (error) {
                const cleanup = safeFailure(`Deletion verification for ${name}`, error);
                failure = failure ? new AggregateError([failure, cleanup], 'Smoke or cleanup verification failed.') : cleanup;
            }
        }
    }
    if (failure) throw failure;
});

test('live read-only files refuse plain updates, keep the attribute through an override, a checkpoint and a fork, and clearing patches only the original', {
    skip: enabled ? false : 'Set MEMDRIVE_RUN_LIVE_TESTS=1 to permit live resources.',
    timeout: 600_000,
}, async t => {
    for (const key of required) assert(process.env[key]?.trim(), `Missing live configuration: ${key}`);
    const httpClient = new HTTPClient();
    httpClient.addHook('response', (response, request) => {
        const { pathname } = new URL(request.url);
        if (!response.ok && response.status !== 404) t.diagnostic(`${request.method} ${pathname} -> HTTP ${response.status}`);
    });
    const client = new LambdaDBClient({ httpClient, baseUrl: process.env.LAMBDADB_BASE_URL,
        projectName: process.env.LAMBDADB_PROJECT_NAME, projectApiKey: process.env.LAMBDADB_PROJECT_API_KEY,
        timeoutMs: 60_000, retryConfig: { strategy: 'none' }, debugLogger: { log() {}, group() {}, groupEnd() {} } });
    const name = `memdrive-smoke-readonly-${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const override = () => ({ ...options(), overrideReadOnly: true });
    const shipped = { kind: 'checkpoint', name: 'shipped' };
    const copy = { kind: 'fork', name: 'copy' };
    let failure, collision = false, phase = 'create the store';
    try {
        const drive = await MemDrive.create({ client, name }, options());
        // The stored original on main, read natively and whole, so a missing field is seen as missing.
        const storedOriginal = async fileId => (await client.collection(name).docs.fetch({ ids: [`file:${fileId}`],
            ref: { kind: 'branch', name: 'main' }, consistentRead: true }, options())).docs[0]?.doc;
        // The store holds one file, so these are its chunks on main.
        const chunkIds = async () => (await client.collection(name).query({ ref: { kind: 'branch', name: 'main' }, consistentRead: true, size: 100,
            fields: { include: ['id'] }, query: { queryString: { query: '"chunk"', defaultField: 'kind' } } }, options())).docs.map(hit => hit.doc.id).sort();

        phase = 'create a read-only file';
        const created = await drive.write({ op: 'create', path: '/shipped/policy.md', content: 'Shipped policy v1.', readOnly: true }, options());
        const { fileId } = created;
        assert.equal(created.readOnly, true);
        assert.equal((await storedOriginal(fileId))?.readOnly, true);
        assert.equal((await drive.read({ fileId }, options()))?.readOnly, true);
        assert.equal((await drive.read({ path: '/shipped/policy.md' }, options()))?.readOnly, true);
        assert.deepEqual((await drive.list({ prefix: '/shipped/' }, options())).files.map(file => [file.fileId, file.readOnly]), [[fileId, true]]);

        phase = 'refuse a plain update';
        await assert.rejects(drive.write({ op: 'update', fileId, content: 'Changed.' }, options()),
            { code: 'FILE_READ_ONLY', details: { fileId, path: '/shipped/policy.md' } });
        assert.equal((await drive.read({ fileId }, options()))?.content, 'Shipped policy v1.');

        phase = 'keep the attribute in a checkpoint and a fork';
        assert.deepEqual(await drive.checkpoint({ name: 'shipped' }, options()), { at: shipped });
        assert.deepEqual(await drive.fork({ name: 'copy' }, options()), { at: copy });
        assert.equal((await drive.read({ at: shipped, fileId }, options()))?.readOnly, true);
        assert.equal((await drive.read({ at: copy, fileId }, options()))?.readOnly, true);

        phase = 'replace the content with the override';
        const replaced = await drive.write({ op: 'update', fileId, content: 'Shipped policy v2.' }, override());
        assert.equal(replaced.readOnly, true);
        const read = await drive.read({ fileId }, options());
        assert.deepEqual([read?.content, read?.readOnly], ['Shipped policy v2.', true]);
        assert.equal((await storedOriginal(fileId))?.readOnly, true);

        phase = 'clear the attribute with the override';
        const before = { generation: (await storedOriginal(fileId))?.generation, chunks: await chunkIds() };
        assert(before.chunks.length > 0);
        const cleared = await drive.write({ op: 'update', fileId, readOnly: false }, override());
        assert.equal(Object.hasOwn(cleared, 'readOnly'), false);
        assert.equal(Object.hasOwn(await drive.read({ fileId }, options()), 'readOnly'), false);
        assert.equal(Object.hasOwn((await drive.list({ prefix: '/shipped/' }, options())).files[0], 'readOnly'), false);
        // Clearing patches only the original: it stores readOnly: false, and the generation and chunks stay.
        const original = await storedOriginal(fileId);
        assert.deepEqual([original?.body, original?.readOnly, original?.generation, await chunkIds()],
            ['Shipped policy v2.', false, before.generation, before.chunks]);
        // The fork keeps its own copy of the read-only original, and main is writable again.
        assert.equal((await drive.read({ at: copy, fileId }, options()))?.readOnly, true);
        await drive.write({ op: 'append', fileId, content: 'Appended after clearing.' }, options());
        assert.equal((await drive.read({ fileId }, options()))?.content, 'Shipped policy v2.\n\nAppended after clearing.\n');
        t.diagnostic('A read-only file was refused, overridden, kept by a checkpoint and a fork, and cleared from the stored original.');

        phase = 'destroy the store';
        await MemDrive.destroy({ client, name }, options());
        await assert.rejects(client.collection(name).get(options()), cause => statusOf(cause) === 404);
    } catch (error) {
        collision = error?.code === 'STORE_EXISTS';
        failure = safeFailure(`Read-only file smoke (${phase})`, error);
    } finally {
        if (!collision) {
            try { await client.collection(name).delete(options()); }
            catch (error) {
                if (statusOf(error) !== 404) {
                    const cleanup = safeFailure(`Cleanup of ${name}`, error);
                    failure = failure ? new AggregateError([failure, cleanup], 'Smoke and cleanup failed.') : cleanup;
                }
            }
            try {
                await assert.rejects(client.collection(name).get(options()), error => statusOf(error) === 404);
                t.diagnostic(`Temporary collection ${name} deletion verified with HTTP 404.`);
            } catch (error) {
                const cleanup = safeFailure(`Deletion verification for ${name}`, error);
                failure = failure ? new AggregateError([failure, cleanup], 'Smoke or cleanup verification failed.') : cleanup;
            }
        }
    }
    if (failure) throw failure;
});

test('live checkpointed writes record the latest checkpoint and restore it after an injected failure', {
    skip: !enabled ? 'Set MEMDRIVE_RUN_LIVE_TESTS=1 to permit live resources.'
        : !verifyCheckpoints ? 'Checkpointed writes are opt-in through MEMDRIVE_RUN_LIVE_CHECKPOINT_TESTS=1.' : false,
    timeout: 600_000,
}, async t => {
    for (const key of required) assert(process.env[key]?.trim(), `Missing live configuration: ${key}`);
    const httpClient = new HTTPClient();
    const rollbacks = [];
    httpClient.addHook('response', async (response, request) => {
        const { pathname } = new URL(request.url);
        if (request.method === 'POST' && pathname.endsWith('/branches/main/rollback')) {
            const headSnapshot = response.ok ? (await response.clone().json()).headSnapshot : undefined;
            rollbacks.push({ status: response.status, unpublished: headSnapshot === null });
        }
        if (!response.ok && response.status !== 404) t.diagnostic(`${request.method} ${pathname} -> HTTP ${response.status}`);
    });
    const client = new LambdaDBClient({ httpClient, baseUrl: process.env.LAMBDADB_BASE_URL,
        projectName: process.env.LAMBDADB_PROJECT_NAME, projectApiKey: process.env.LAMBDADB_PROJECT_API_KEY,
        timeoutMs: 60_000, retryConfig: { strategy: 'none' }, debugLogger: { log() {}, group() {}, groupEnd() {} } });
    const name = `memdrive-smoke-latest-${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const turn = label => ({ kind: 'checkpoint', name: label });
    let failure, collision = false, phase = 'create the store';
    try {
        const drive = await MemDrive.create({ client, name }, options());
        const native = client.collection(name);
        assert.equal((await drive.describe({}, options())).latestCheckpoint, null);

        phase = 'first checkpointed write';
        const first = await drive.write({ op: 'create', path: '/turn.md', content: 'First turn wording.', checkpoint: { name: 'turn-1' } }, options());
        assert.deepEqual(first.checkpoint, { at: turn('turn-1') });
        const firstFile = stored(first.result, 'First turn wording.');
        assert.deepEqual(await drive.read({ fileId: first.result.fileId }, options()), firstFile);
        assert.deepEqual((await drive.describe({}, options())).latestCheckpoint, { at: turn('turn-1') });
        assert.equal((await native.aliases.get('latest-main', options())).alias.targetName, 'checkpoint-turn-1');

        phase = 'second checkpointed write with an injected alias failure';
        // The same client, except that moving the alias fails with a definite 503.
        const failing = { collection(collection) {
            const handle = client.collection(collection), aliases = handle.aliases;
            return Object.assign(Object.create(handle), { aliases: { get: aliases.get.bind(aliases), create: aliases.create.bind(aliases),
                delete: aliases.delete.bind(aliases), listPage: aliases.listPage.bind(aliases),
                retarget: async () => { throw Object.assign(new Error('Injected alias failure'), { statusCode: 503 }); } } });
        } };
        const injected = await MemDrive.open({ client: failing, name }, options());
        const error = await injected.write({ operations: [{ op: 'create', path: '/second.md', content: 'Second turn wording.' },
            { op: 'update', fileId: first.result.fileId, content: 'Overwritten by the second turn.' }],
        checkpoint: { name: 'turn-2' } }, options()).catch(cause => cause);
        assert.equal(error?.code, 'CHECKPOINT_WRITE_FAILED', `Unexpected outcome ${error?.code} ${JSON.stringify(error?.details?.restoreCause ?? null)}`);
        assert.deepEqual([error.details.stage, error.details.restored, error.details.restoredTo, error.details.checkpointRemoved],
            ['alias', true, turn('turn-1'), true]);
        assert.deepEqual(rollbacks.map(({ status }) => status), [200]);
        t.diagnostic(`The restore sent one rollback. Its target was ${rollbacks[0].unpublished ? 'unpublished' : 'published'}.`);
        assert.deepEqual(await drive.read({ fileId: first.result.fileId }, options()), firstFile);
        assert.equal(await drive.read({ path: '/second.md' }, options()), null);
        await assert.rejects(native.tags.get('checkpoint-turn-2', options()), cause => statusOf(cause) === 404);
        assert.deepEqual((await drive.describe({}, options())).latestCheckpoint, { at: turn('turn-1') });

        phase = 'third checkpointed write and paged checkpoint listing';
        const third = await drive.write({ op: 'create', path: '/third.md', content: 'Third turn wording.', checkpoint: { name: 'turn-3' } }, options());
        assert.deepEqual((await drive.describe({}, options())).latestCheckpoint, third.checkpoint);
        const listed = [];
        for (let page = await drive.listCheckpoints({ limit: 1 }, options()); ; page = await drive.listCheckpoints(page.next, options())) {
            assert(page.checkpoints.length <= 1);
            listed.push(...page.checkpoints);
            if (!page.next) break;
        }
        assert.deepEqual(listed.map(entry => entry.at), [turn('turn-1'), turn('turn-3')]);
        assert(listed.every(entry => !Number.isNaN(Date.parse(entry.createdAt)) && new Date(entry.createdAt).toISOString() === entry.createdAt));
        assert(listed[0].createdAt <= listed[1].createdAt);
        await assert.rejects(drive.deleteCheckpoint({ at: turn('turn-3') }, options()), { code: 'CHECKPOINT_IN_USE' });
        assert.deepEqual(await drive.deleteCheckpoint({ at: turn('turn-1') }, options()), { at: turn('turn-1') });

        phase = 'checkpointed write rejected by beforeWrite';
        const thirdFile = await drive.read({ fileId: third.result.fileId }, options());
        const hostError = new Error('Synthetic host rejection.');
        const refused = await drive.write({ operations: [{ op: 'create', path: '/refused.md', content: 'Never stored.' },
            { op: 'update', fileId: thirdFile.fileId, content: 'Never stored.' }], checkpoint: { name: 'refused' } },
        { ...options(), beforeWrite: async () => { throw hostError; } }).catch(cause => cause);
        assert.equal(refused, hostError);
        // No checkpoint, no file change and no restore: the write sent no mutation.
        await assert.rejects(native.tags.get('checkpoint-refused', options()), cause => statusOf(cause) === 404);
        assert.deepEqual((await drive.describe({}, options())).latestCheckpoint, third.checkpoint);
        assert.deepEqual(await drive.read({ fileId: thirdFile.fileId }, options()), thirdFile);
        assert.equal(await drive.read({ path: '/refused.md' }, options()), null);
        assert.equal(rollbacks.length, 1);

        phase = 'checkpointed write accepted by beforeWrite';
        const plans = [];
        const accepted = await drive.write({ op: 'update', fileId: thirdFile.fileId, content: 'Guarded turn wording.', checkpoint: { name: 'accepted' } },
            { ...options(), beforeWrite: async files => {
                plans.push(files);
                // Before the mutation: the file is unchanged, the checkpoint does not exist and the latest one is unmoved.
                assert.deepEqual(await drive.read({ fileId: thirdFile.fileId }, options()), thirdFile);
                await assert.rejects(native.tags.get('checkpoint-accepted', options()), cause => statusOf(cause) === 404);
                assert.deepEqual((await drive.describe({}, options())).latestCheckpoint, third.checkpoint);
            } });
        assert.deepEqual(accepted.checkpoint, { at: turn('accepted') });
        assert.deepEqual(plans, [[{ fileId: thirdFile.fileId, before: { content: thirdFile.content, version: thirdFile.version },
            after: { content: 'Guarded turn wording.', version: accepted.result.version } }]]);
        const acceptedFile = stored(accepted.result, 'Guarded turn wording.');
        assert.deepEqual(await drive.read({ fileId: thirdFile.fileId }, options()), acceptedFile);
        assert.deepEqual(await drive.read({ at: turn('accepted'), fileId: thirdFile.fileId }, options()), acceptedFile);
        assert.deepEqual((await drive.describe({}, options())).latestCheckpoint, accepted.checkpoint);

        phase = 'destroy the store';
        await MemDrive.destroy({ client, name }, options());
        await assert.rejects(native.get(options()), cause => statusOf(cause) === 404);
    } catch (error) {
        collision = error?.code === 'STORE_EXISTS';
        failure = safeFailure(`Checkpointed write smoke (${phase})`, error);
    } finally {
        if (!collision) {
            try { await client.collection(name).delete(options()); }
            catch (error) {
                if (statusOf(error) !== 404) {
                    const cleanup = safeFailure(`Cleanup of ${name}`, error);
                    failure = failure ? new AggregateError([failure, cleanup], 'Smoke and cleanup failed.') : cleanup;
                }
            }
            try {
                await assert.rejects(client.collection(name).get(options()), error => statusOf(error) === 404);
                t.diagnostic(`Temporary collection ${name} deletion verified with HTTP 404.`);
            } catch (error) {
                const cleanup = safeFailure(`Deletion verification for ${name}`, error);
                failure = failure ? new AggregateError([failure, cleanup], 'Smoke or cleanup verification failed.') : cleanup;
            }
        }
    }
    if (failure) throw failure;
});

test('live latest checkpoint view reads the head before a checkpoint, then only completed checkpointed writes', {
    skip: !enabled ? 'Set MEMDRIVE_RUN_LIVE_TESTS=1 to permit live resources.'
        : !verifyCheckpoints ? 'Checkpointed writes are opt-in through MEMDRIVE_RUN_LIVE_CHECKPOINT_TESTS=1.' : false,
    timeout: 600_000,
}, async t => {
    for (const key of required) assert(process.env[key]?.trim(), `Missing live configuration: ${key}`);
    // The ref kind and status of each read, without hostname, headers or bodies.
    const reads = [];
    const httpClient = new HTTPClient({ async fetcher(request) {
        const { pathname } = new URL(request.url);
        const read = request.method === 'POST' && /\/(query|docs\/fetch|docs\/list)$/.test(pathname);
        const ref = read ? JSON.parse(await request.clone().text()).ref?.kind : undefined;
        const response = await fetch(request);
        if (read) reads.push({ ref, status: response.status });
        if (!response.ok && response.status !== 404) t.diagnostic(`${request.method} ${pathname} -> HTTP ${response.status}`);
        return response;
    } });
    const client = new LambdaDBClient({ httpClient, baseUrl: process.env.LAMBDADB_BASE_URL,
        projectName: process.env.LAMBDADB_PROJECT_NAME, projectApiKey: process.env.LAMBDADB_PROJECT_API_KEY,
        timeoutMs: 60_000, retryConfig: { strategy: 'none' }, debugLogger: { log() {}, group() {}, groupEnd() {} } });
    const name = `memdrive-smoke-view-${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const latest = { kind: 'latest' };
    const both = async (drive, at) => (await drive.read({ at, paths: ['/a.md', '/b.md'] }, options())).map(file => file.content);
    let failure, collision = false, phase = 'create the store';
    try {
        const drive = await MemDrive.create({ client, name }, options());

        phase = 'read the view before the first checkpoint';
        await drive.write({ operations: [{ op: 'create', path: '/a.md', content: 'a plain' }, { op: 'create', path: '/b.md', content: 'b plain' }] }, options());
        reads.length = 0;
        assert.deepEqual(await both(drive, latest), ['a plain', 'b plain']);
        assert.deepEqual(reads, [{ ref: 'alias', status: 404 }, { ref: 'branch', status: 200 }]);

        phase = 'read your writes through the view';
        const token = `zq${randomUUID().replaceAll('-', '').slice(0, 10)}`;
        const ids = (await drive.read({ paths: ['/a.md', '/b.md'] }, options())).map(file => file.fileId);
        await drive.write({ operations: [{ op: 'update', fileId: ids[0], content: `a one ${token}` }, { op: 'update', fileId: ids[1], content: `b one ${token}` }],
            checkpoint: { name: 'one' } }, options());
        reads.length = 0;
        assert.deepEqual(await both(drive, latest), [`a one ${token}`, `b one ${token}`]);
        assert((await drive.search({ at: latest, query: token, mode: 'keyword' }, options())).hits.some(hit => hit.fileId === ids[0]));
        assert.equal((await drive.findText({ at: latest, query: token }, options())).hits.length, 2);
        assert.deepEqual((await drive.list({ at: latest }, options())).files.map(file => file.path), ['/a.md', '/b.md']);
        assert(reads.every(read => read.ref === 'alias' && read.status === 200), JSON.stringify(reads));

        phase = 'read during a checkpointed write and after its restore';
        // The same client, except that each tag creation and alias move first reads the view and main, and the second alias move fails.
        // Each observation is labeled with its step: LambdaDB answers a tag creation with a 409 when main's head moved meanwhile,
        // and the SDK then sends it once more, so a tag step can be observed twice.
        const observations = [];
        let moves = 0;
        const observe = async step => { observations.push([step, await both(drive, latest), await both(drive, { kind: 'main' })]); };
        const observed = { collection(collection) {
            const handle = client.collection(collection);
            return Object.assign(Object.create(handle), {
                tags: Object.assign(Object.create(handle.tags), { create: async (...args) => {
                    await observe(`tag ${args[0].tagName}`);
                    return handle.tags.create(...args);
                } }),
                aliases: Object.assign(Object.create(handle.aliases), { retarget: async (...args) => {
                    await observe(`alias ${args[1].target.name}`);
                    if (++moves === 2) throw Object.assign(new Error('Injected alias failure'), { statusCode: 503 });
                    return handle.aliases.retarget(...args);
                } }),
            });
        } };
        const writer = await MemDrive.open({ client: observed, name }, options());
        await writer.write({ operations: [{ op: 'update', fileId: ids[0], content: 'a two' }, { op: 'update', fileId: ids[1], content: 'b two' }],
            checkpoint: { name: 'two' } }, options());
        assert.deepEqual(await both(drive, latest), ['a two', 'b two']);
        const error = await writer.write({ operations: [{ op: 'update', fileId: ids[0], content: 'a lost' }, { op: 'update', fileId: ids[1], content: 'b lost' }],
            checkpoint: { name: 'three' } }, options()).catch(cause => cause);
        assert.deepEqual([error?.code, error?.details?.stage, error?.details?.restored], ['CHECKPOINT_WRITE_FAILED', 'alias', true]);
        assert.deepEqual(await both(drive, latest), ['a two', 'b two']);
        // Main held each write before its checkpoint; the view showed only completed checkpoints, on every attempt of each step.
        const one = [`a one ${token}`, `b one ${token}`], two = ['a two', 'b two'], lost = ['a lost', 'b lost'];
        const expected = { 'tag checkpoint-two': [one, two], 'alias checkpoint-two': [one, two], 'tag checkpoint-three': [two, lost], 'alias checkpoint-three': [two, lost] };
        // Each step once, in order; only a tag step may repeat, right after its first attempt.
        const steps = observations.map(([step]) => step);
        assert.deepEqual(steps.filter((step, i) => step !== steps[i - 1]), Object.keys(expected));
        assert(steps.every((step, i) => step !== steps[i - 1] || step.startsWith('tag ')), steps.join(', '));
        assert.deepEqual(observations, observations.map(([step]) => [step, ...expected[step]]));

        phase = 'destroy the store';
        await MemDrive.destroy({ client, name }, options());
        await assert.rejects(client.collection(name).get(options()), cause => statusOf(cause) === 404);
    } catch (error) {
        collision = error?.code === 'STORE_EXISTS';
        failure = safeFailure(`Latest checkpoint view smoke (${phase})`, error);
    } finally {
        if (!collision) {
            try { await client.collection(name).delete(options()); }
            catch (error) {
                if (statusOf(error) !== 404) {
                    const cleanup = safeFailure(`Cleanup of ${name}`, error);
                    failure = failure ? new AggregateError([failure, cleanup], 'Smoke and cleanup failed.') : cleanup;
                }
            }
            try {
                await assert.rejects(client.collection(name).get(options()), error => statusOf(error) === 404);
                t.diagnostic(`Temporary collection ${name} deletion verified with HTTP 404.`);
            } catch (error) {
                const cleanup = safeFailure(`Deletion verification for ${name}`, error);
                failure = failure ? new AggregateError([failure, cleanup], 'Smoke or cleanup verification failed.') : cleanup;
            }
        }
    }
    if (failure) throw failure;
});
