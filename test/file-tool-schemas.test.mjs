import assert from 'node:assert/strict';
import test from 'node:test';
import Ajv from 'ajv';
import { MemDrive, createFileTools, getFileToolDefinitions } from '@functional-systems/memdrive';
import { fileClient } from './helpers/file-client.mjs';

const names = ['guide', 'read', 'tree', 'list', 'search', 'findText', 'write'];
const fork = { kind: 'fork', name: 'draft' };

// Inputs the SDK accepts and rejects through the tools; `id` stands for a fileId the drive returned.
const cases = id => {
    const content = 'Original';
    const valid = [
            ['guide', {}], ['guide', { topic: 'editing' }], ['guide', { topic: 'retrieval' }], ['guide', { topic: 'tidy-drive' }], ['guide', { topic: 'import-client-memory' }], ['tree', {}], ['tree', { prefix: '/projects/' }], ['list', {}],
            ['list', { prefix: '/notes/', nameContains: 'plan', delimiter: '/', limit: 1000 }], ['list', { cursor: 'opaque' }],
            ['read', { path: '/plan' }], ['read', { fileId: id }], ['read', { paths: ['/one', '/two'] }],
            ['search', { query: content, limit: 10, filter: { and: [
                { field: 'metadata.topic', op: 'in', value: ['plan', 'travel'] },
                { or: [{ field: 'metadata.year', op: 'gte', value: 2026 }, { field: 'metadata.enabled', op: 'exists', value: true }] },
            ] } }],
            ['search', { query: content, prefix: '/notes/' }], ['search', { query: content, prefix: '/notes/plan' }],
            ['write', { op: 'create', path: '/plan', content, metadata: { topic: 'plan' } }],
            ['write', { op: 'update', fileId: id, content }],
            ['write', { op: 'update', fileId: id, newPath: '/moved', metadata: {} }],
            ['write', { op: 'delete', fileId: id }],
            ['write', { operations: [{ op: 'create', path: '/plan', content }, { op: 'delete', fileId: id }] }],
            ['read', { path: '/plan', startLine: 2, endLine: 4, maxChars: 200 }],
            ['read', { fileId: id, offset: 200, revision: 'a'.repeat(64), maxChars: 200 }],
            ...['semantic', 'keyword', 'hybrid'].flatMap(mode => [
                ['search', { query: 'handoff', mode }],
                ['search', { query: 'handoff', mode, rerank: true, embeddingQuery: 'preserve work' }],
            ]),
            ['search', { query: 'plan', embeddingQuery: 'travel plan', rerank: { fields: ['content'], onFailure: 'returnOriginal' } }],
            ['write', { op: 'update', fileId: id, edits: [{ oldText: 'Original', newText: '' }] }],
            ['write', { op: 'append', path: '/log', content: 'Entry.' }], ['write', { op: 'append', fileId: id, content: 'Entry.' }],
            ['write', { operations: [{ op: 'append', path: '/log', content: 'Entry.' }, { op: 'create', path: '/plan', content }] }],
            ['write', { op: 'record', said: 'I moved the review to Friday.' }], ['write', { op: 'record', said: 'Which tent?', note: 'Recommended the Alder 2.' }],
            ['write', { operations: [{ op: 'record', said: 'Keep the plan.' }, { op: 'create', path: '/plan', content }] }],
            ['findText', { query: 'a.b', prefix: '/notes/', filter: { field: 'metadata.topic', op: 'eq', value: 'plan' } }],
            ['findText', { cursor: 'opaque' }],
        ];
    const invalid = [
            ['guide', { topic: 'unknown' }], ['guide', { topic: 'references' }], ['guide', { topic: null }], ['guide', { topic: 'editing', version: '6' }],
            ['tree', { at: { kind: 'main' } }], ['tree', { prefix: '/', limit: 10 }], ['tree', { cursor: 'opaque' }], ['tree', { prefix: 1 }],
            ['list', { recover: true }], ['list', { at: { kind: 'main' } }], ['list', { at: fork }], ['list', { at: fork, cursor: 'opaque' }],
            ['read', { path: '/one', fileId: id }], ['read', {}], ['read', { at: fork, path: '/one' }], ['read', { at: { kind: 'main' }, path: '/one' }],
            ['read', { paths: ['/one'], maxChars: 20 }], ['read', { path: '/one', offset: 0 }],
            ['read', { paths: [] }], ['read', { paths: ['/one', '/one'] }],
            ['list', { cursor: 'opaque', prefix: '/' }], ['list', { cursor: 'opaque', limit: 1 }], ['list', { delimiter: '-' }],
            ['search', { query: content, at: fork }],
            ['search', { query: content, filter: { and: [] } }],
            ['search', { query: content, filter: { field: 'metadata.topic', op: 'exists', value: 'yes' } }],
            ['search', { query: content, prefix: 1 }],
            ['write', { at: fork, op: 'delete', fileId: id }], ['write', { at: { kind: 'main' }, operations: [{ op: 'delete', fileId: id }] }],
            ['write', { op: 'delete', fileId: id, checkpoint: { name: 'turn-1' } }],
            ['write', { operations: [{ op: 'delete', fileId: id }], checkpoint: { name: 'turn-1' } }],
            ['write', { op: 'update', fileId: id }], ['write', { op: 'delete', fileId: id, content }],
            ['write', { operations: [] }], ['write', { operations: [{ op: 'create', path: '/one' }] }],
            ['write', { operations: [], op: 'delete', fileId: id }],
            ['write', { operations: [{ at: fork, op: 'delete', fileId: id }] }],
            ['write', { op: 'create', path: '/one', content: [1] }],
            ['search', { query: 'plan', mode: 'auto' }],
            ['search', { query: 'plan', mode: 'keyword', embeddingQuery: 'unused' }],
            ['search', { query: 'plan', mode: 'keyword', rerank: false, embeddingQuery: 'unused' }],
            ['findText', { query: '' }], ['findText', { cursor: 'opaque', query: 'a' }], ['findText', { query: 'a', at: fork }],
            ['write', { op: 'update', fileId: id, content: '', edits: [{ oldText: 'a', newText: 'b' }] }],
            ['write', { op: 'append', content: 'Entry.' }], ['write', { op: 'append', path: '/log', fileId: id, content: 'Entry.' }],
            ['write', { op: 'append', path: '/log', content: '' }], ['write', { op: 'append', path: '/log' }],
            ['write', { op: 'append', fileId: id, content: 'Entry.', newPath: '/moved' }],
            ['write', { operations: [{ op: 'append', path: '/log', content: 'Entry.', metadata: {} }] }],
            ['write', { op: 'record' }], ['write', { op: 'record', said: '' }], ['write', { op: 'record', said: 'Entry.', note: 'x'.repeat(301) }],
            ['write', { operations: [{ op: 'record', said: 'Entry.', path: '/journal/2026-01-01.md' }] }], ['write', { op: 'record', said: 'Entry.', note: 1 }],
            // Combinations the schemas leave to the SDK: exactly one of fileId, path or paths; cursor alone; a query
            // without cursor; one operation's fields, or operations alone.
            ['read', { fileId: id, paths: ['/one'] }], ['read', { path: '/one', paths: ['/two'] }], ['read', { startLine: 1 }],
            ['list', { cursor: 'opaque', delimiter: '/' }], ['findText', {}], ['findText', { prefix: '/notes/' }],
            ['write', {}], ['write', { op: 'create', path: '/one' }], ['write', { op: 'create', path: '/one', content, fileId: id }],
            ['write', { op: 'create', path: '/one', content, newPath: '/two' }], ['write', { op: 'delete' }],
            ['write', { path: '/one', content }],
            ['write', { op: 'delete', fileId: id, operations: [{ op: 'delete', fileId: id }] }],
        ];
    return { valid, invalid };
};
const ajvOptions = { strict: true, strictRequired: false, allowUnionTypes: true };
/**
 * Test-only reference of which properties go together, as the read, list, findText and write schemas stated it at
 * their top level before leaving it to the SDK so that no schema has a top-level oneOf, anyOf or allOf: exactly one of
 * fileId, path or paths; a new request without cursor (with query for findText) or cursor alone; and one write
 * operation's fields or operations alone. The read, list and findText shapes say only which properties go together and
 * are checked beside the tool's own schema, whose properties did not change; the write shape is complete, a single
 * operation by its definition under $defs or the batch alone, so it does not depend on the flat top-level properties.
 */
const shapeValidators = definitions => {
    const write = definitions.find(tool => tool.name === 'write')?.inputSchema;
    const shapes = {
        read: { type: 'object', oneOf: [{ required: ['fileId'] }, { required: ['path'] }, { required: ['paths'] }] },
        list: { type: 'object', oneOf: [{ not: { required: ['cursor'] } }, { required: ['cursor'], maxProperties: 1 }] },
        findText: { type: 'object', oneOf: [{ required: ['query'], not: { required: ['cursor'] } }, { required: ['cursor'], maxProperties: 1 }] },
        ...(write ? { write: { type: 'object', $defs: write.$defs,
            oneOf: [...Object.keys(write.$defs).map(name => ({ $ref: `#/$defs/${name}` })),
                { required: ['operations'], maxProperties: 1, properties: { operations: write.properties.operations } }] } } : {}),
    };
    const ajv = new Ajv(ajvOptions);
    return Object.fromEntries(Object.entries(shapes).map(([name, schema]) => [name, ajv.compile(schema)]));
};

test('advertised tool schemas accept main-only SDK inputs and reject view selectors, checkpoints and malformed fields', () => {
    const ajv = new Ajv(ajvOptions);
    const definitions = getFileToolDefinitions({ tools: names });
    const validators = Object.fromEntries(definitions.map(tool => [tool.name, ajv.compile(tool.inputSchema)]));
    const { valid, invalid } = cases('returned-id');
    for (const [name, input] of valid)
        assert(validators[name](input), `${name}: ${JSON.stringify(validators[name].errors)}`);
    // An invalid input the tool's own schema accepts breaks a combination the reference shape states, left to the SDK.
    const shape = shapeValidators(definitions);
    for (const [name, input] of invalid) assert(!validators[name](input) || shape[name]?.(input) === false, `${name}: ${JSON.stringify(input)}`);
    for (const definition of definitions) {
        assert.equal(validators[definition.name]({ drive: 'other' }), false);
        assert(!JSON.stringify(definition.inputSchema).includes('"at"'), `${definition.name} has no view selector`);
        assert(!JSON.stringify(definition.inputSchema).includes('checkpoint'), `${definition.name} has no checkpoint option`);
    }
});

test('the tools accept every named valid input and reject every named invalid one with INVALID_INPUT', async () => {
    const drive = await MemDrive.create({ client: fileClient().client, name: 'schema-cases',
        metadataSchema: { topic: { type: 'string' }, year: { type: 'number' }, enabled: { type: 'boolean' } } });
    const [{ fileId }] = await drive.write({ operations: [{ op: 'create', path: '/seed.md', content: 'Original' },
        { op: 'create', path: '/plan', content: 'one\ntwo\nthree\nfour\n' }] });
    const tools = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: names });
    const outcome = async (name, input) => {
        try { await tools.execute(name, structuredClone(input)); return 'ok'; } catch (error) { return error.code; }
    };
    const { valid, invalid } = cases(fileId);
    // A valid input may still fail on the drive's state, such as a missing path or an opaque cursor, but not as invalid input.
    for (const [name, input] of valid) assert.notEqual(await outcome(name, input), 'INVALID_INPUT', `${name}: ${JSON.stringify(input)}`);
    for (const [name, input] of invalid) assert.equal(await outcome(name, input), 'INVALID_INPUT', `${name}: ${JSON.stringify(input)}`);
});

// Every subset of a tool's properties, each with every one of its representative values, for read, list, findText and
// write; a write also takes each op or none, and a few batch items mix the fields of two operations or carry a version.
function generated({ id, other, version }) {
    const product = (values, keys = Object.keys(values)) => Array.from({ length: 2 ** keys.length }, (_, mask) => keys.filter((_, index) => mask & (1 << index)))
        .flatMap(subset => subset.reduce((inputs, key) => inputs.flatMap(input => values[key].map(value => ({ ...input, [key]: value }))), [{}]));
    const read = product({ fileId: [id], path: ['/seed.md'], paths: [['/seed.md']], startLine: [1], endLine: [1], maxChars: [20], offset: [0], revision: ['a'.repeat(64)] });
    const list = product({ prefix: ['/'], nameContains: ['seed'], delimiter: ['/'], limit: [5], cursor: ['opaque'] });
    const findText = product({ query: ['Orig'], prefix: ['/'], filter: [{ field: 'metadata.topic', op: 'eq', value: 'x' }], limit: [5], cursor: ['opaque'] });
    const fields = product({ path: ['/new.md'], content: ['New', ''], metadata: [{ topic: 'plan' }], fileId: [id], version: [version], newPath: ['/moved.md'],
        edits: [[{ oldText: 'Original', newText: 'Changed' }]],
        operations: [[{ op: 'delete', fileId: other }], [{ op: 'update', fileId: other, content: 'x' }], [{ op: 'append', path: '/log.md', content: 'e' }]] });
    const write = [undefined, 'create', 'update', 'append', 'delete', 'record'].flatMap(op => fields.map(input => op === undefined ? input : { op, ...input }));
    const items = [{ op: 'create', path: '/b.md', content: 'x', fileId: other }, { op: 'append', path: '/b.md', content: '' }, { op: 'update', fileId: other },
        { op: 'delete', fileId: other, path: '/x' }, { op: 'update', fileId: other, path: '/x', newPath: '/y' },
        { op: 'delete', fileId: other, version }, { op: 'append', path: '/b.md', content: 'x', version },
        { op: 'record', said: 'x' }, { op: 'record', said: 'x', note: 'y', path: '/b.md' }, { op: 'record', said: 'x', version }];
    return [...read.map(input => ['read', input]), ...list.map(input => ['list', input]), ...findText.map(input => ['findText', input]),
        ...write.map(input => ['write', input]), ...items.map(item => ['write', { operations: [item] }])];
}

test('generated inputs: the schemas reject nothing the reference shape accepts, and the tools reject every input it rejects with INVALID_INPUT and no change', async () => {
    const definitions = getFileToolDefinitions({ tools: names });
    const ajv = new Ajv(ajvOptions);
    const schema = Object.fromEntries(definitions.map(tool => [tool.name, ajv.compile(tool.inputSchema)]));
    const shape = shapeValidators(definitions);
    const setup = async checkpointed => {
        const fixture = fileClient();
        const drive = await MemDrive.create({ client: fixture.client, name: 'generated-inputs', metadataSchema: { topic: { type: 'string' } } });
        const [seed, other] = await drive.write({ operations: [{ op: 'create', path: '/seed.md', content: 'Original' }, { op: 'create', path: '/other.md', content: 'Other' }] });
        if (checkpointed) await drive.checkpoint({ name: 'setup' });
        let turn = 0;
        const tools = createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: names, ...(checkpointed ? { checkpoint: () => ({ name: `turn-${++turn}` }) } : {}) });
        const state = () => JSON.stringify([...fixture.collections], (_, value) => value instanceof Map ? [...value] : value instanceof Set ? [...value] : value);
        return { tools, state, id: seed.fileId, other: other.fileId, version: (await drive.read({ fileId: seed.fileId })).version };
    };
    const outcome = async (tools, name, input) => {
        try { await tools.execute(name, structuredClone(input)); return 'ok'; } catch (error) { return error.code; }
    };
    const counts = {};
    // The host's checkpoint hook makes reads use the latest checkpoint and every write a checkpointed write.
    for (const checkpointed of [false, true]) {
        const shared = await setup(checkpointed);
        const inputs = generated(shared);
        for (const [name, input] of inputs) {
            const label = `${checkpointed ? 'checkpointed ' : ''}${name}: ${JSON.stringify(input)}`;
            const own = schema[name](input), reference = name === 'write' ? shape.write(input) : own && shape[name](input);
            counts[name] = (counts[name] ?? 0) + 1;
            // (a) The tool's schema accepts every input the reference accepts: for write, the flat top-level properties take
            // every single operation that its definition takes.
            assert(!reference || own, label);
            if (!own) continue;
            if (!reference) {
                // (b) Left to the SDK: invalid input, with nothing stored.
                const before = shared.state();
                assert.equal(await outcome(shared.tools, name, input), 'INVALID_INPUT', label);
                assert.equal(shared.state(), before, label);
            } else if (name === 'write') {
                // (c) A valid shape is not invalid input; a write runs on a fresh drive, so earlier writes cannot change its outcome.
                const fresh = await setup(checkpointed);
                const json = JSON.stringify(input).replaceAll(shared.id, fresh.id).replaceAll(shared.other, fresh.other).replaceAll(shared.version, fresh.version);
                assert.notEqual(await outcome(fresh.tools, name, JSON.parse(json)), 'INVALID_INPUT', label);
            } else assert.notEqual(await outcome(shared.tools, name, input), 'INVALID_INPUT', label);
        }
    }
    assert.deepEqual(counts, { read: 512, list: 64, findText: 64, write: 9236 });
});

test('every catalog schema compiles under strict Ajv', () => {
    const ajv = new Ajv(ajvOptions);
    for (const { inputSchema } of getFileToolDefinitions({ tools: names })) ajv.compile(inputSchema);
});

test('no input schema has a top-level oneOf, anyOf or allOf for any allowlist, while nested unions stay', () => {
    // Every subset of the catalog, as a host can offer any of them.
    for (let mask = 0; mask < 2 ** names.length; mask++)
        for (const { name, inputSchema } of getFileToolDefinitions({ tools: names.filter((_, index) => mask & (1 << index)) }))
            for (const key of ['oneOf', 'anyOf', 'allOf']) assert(!Object.hasOwn(inputSchema, key), `${name} has a top-level ${key}`);
    const [write, search, findText] = getFileToolDefinitions({ tools: ['write', 'search', 'findText'] }).map(tool => tool.inputSchema);
    assert.deepEqual(write.properties.operations.items.oneOf, Object.keys(write.$defs).map(name => ({ $ref: `#/$defs/${name}` })));
    for (const schema of [search, findText]) assert(Array.isArray(schema.$defs.filter.oneOf));
    assert(search.if && search.then, 'search keeps its conditional');
});

test('write defines each operation schema once, referenced by the batch items', () => {
    const [write] = getFileToolDefinitions({ tools: ['write'] }).map(tool => tool.inputSchema);
    const text = JSON.stringify(write);
    // One schema per operation: its op const appears once in the whole schema.
    for (const op of ['create', 'update', 'append', 'delete', 'record'])
        assert.equal(text.split(`"const":"${op}"`).length, 2, `one ${op} schema`);
    assert.deepEqual(Object.keys(write.$defs), ['create', 'update', 'append', 'delete', 'record']);
    // The single form declares every operation's properties at the top level.
    for (const definition of Object.values(write.$defs))
        for (const property of Object.keys(definition.properties)) assert(Object.hasOwn(write.properties, property), property);
});

test('static and drive-bound definitions are identical for every selection', async () => {
    const fixture = fileClient();
    const drive = await MemDrive.create({ client: fixture.client, name: 'schema-fixture' });
    for (const selection of [names, ['write', 'read'], ['guide'], []])
        assert.deepEqual(createFileTools({ timeZone: 'UTC', agentName: 'Assistant', drive, tools: selection }).definitions, getFileToolDefinitions({ tools: selection }));
});

test('advertised input properties carry types and descriptions through nested operation and filter schemas', () => {
    function inspect(schema) {
        for (const [name, property] of Object.entries(schema.properties ?? {})) {
            assert(property.type, `Missing type for ${name}`);
            assert.equal(typeof property.description, 'string', `Missing description for ${name}`);
            assert(property.description.length > 0);
            inspect(property);
        }
        for (const branch of [...(schema.oneOf ?? []), ...(schema.anyOf ?? [])]) inspect(branch);
        for (const definition of Object.values(schema.$defs ?? {})) inspect(definition);
        if (schema.items) inspect(schema.items);
    }
    for (const definition of getFileToolDefinitions({ tools: names })) inspect(definition.inputSchema);
});
