import assert from 'node:assert/strict';
import test from 'node:test';
import Ajv from 'ajv';
import { MemDrive, createFileTools, getFileToolDefinitions } from '@functional-systems/memdrive';
import { fileClient } from './helpers/file-client.mjs';

const names = ['guide', 'read', 'tree', 'list', 'search', 'findText', 'write'];
const fork = { kind: 'fork', name: 'draft' };

test('advertised tool schemas accept main-only SDK inputs and reject view selectors and checkpoints', () => {
    const ajv = new Ajv({ strict: true, strictRequired: false, allowUnionTypes: true });
    const definitions = getFileToolDefinitions({ tools: names });
    const validators = Object.fromEntries(definitions.map(tool => [tool.name, ajv.compile(tool.inputSchema)]));
    const content = 'Original';
    const valid = [
        ['guide', {}], ['guide', { topic: 'editing' }], ['guide', { topic: 'retrieval' }], ['tree', {}], ['tree', { prefix: '/projects/' }], ['list', {}],
        ['list', { prefix: '/notes/', nameContains: 'plan', delimiter: '/', limit: 1000 }], ['list', { cursor: 'opaque' }],
        ['read', { path: '/plan' }], ['read', { fileId: 'returned-id' }], ['read', { paths: ['/one', '/two'] }],
        ['search', { query: content, limit: 10, filter: { and: [
            { field: 'metadata.topic', op: 'in', value: ['plan', 'travel'] },
            { or: [{ field: 'metadata.year', op: 'gte', value: 2026 }, { field: 'metadata.enabled', op: 'exists', value: true }] },
        ] } }],
        ['search', { query: content, prefix: '/notes/' }], ['search', { query: content, prefix: '/notes/plan' }],
        ['write', { op: 'create', path: '/plan', content, metadata: { topic: 'plan' } }],
        ['write', { op: 'update', fileId: 'returned-id', content }],
        ['write', { op: 'update', fileId: 'returned-id', newPath: '/moved', metadata: {} }],
        ['write', { op: 'delete', fileId: 'returned-id' }],
        ['write', { operations: [{ op: 'create', path: '/plan', content }, { op: 'delete', fileId: 'returned-id' }] }],
        ['read', { path: '/plan', startLine: 2, endLine: 4, maxChars: 200 }],
        ['read', { fileId: 'id', offset: 200, revision: 'a'.repeat(64), maxChars: 200 }],
        ...['semantic', 'keyword', 'hybrid'].flatMap(mode => [
            ['search', { query: 'handoff', mode }],
            ['search', { query: 'handoff', mode, rerank: true, embeddingQuery: 'preserve work' }],
        ]),
        ['search', { query: 'plan', embeddingQuery: 'travel plan', rerank: { fields: ['content'], onFailure: 'returnOriginal' } }],
        ['write', { op: 'update', fileId: 'returned-id', edits: [{ oldText: 'Original', newText: '' }] }],
        ['write', { op: 'append', path: '/log', content: 'Entry.' }], ['write', { op: 'append', fileId: 'returned-id', content: 'Entry.' }],
        ['write', { operations: [{ op: 'append', path: '/log', content: 'Entry.' }, { op: 'create', path: '/plan', content }] }],
        ['findText', { query: 'a.b', prefix: '/notes/', filter: { field: 'metadata.topic', op: 'eq', value: 'plan' } }],
        ['findText', { cursor: 'opaque' }],
    ];
    for (const [name, input] of valid)
        assert(validators[name](input), `${name}: ${JSON.stringify(validators[name].errors)}`);
    const invalid = [
        ['guide', { topic: 'unknown' }], ['guide', { topic: 'references' }], ['guide', { topic: null }], ['guide', { topic: 'editing', version: '6' }],
        ['tree', { at: { kind: 'main' } }], ['tree', { prefix: '/', limit: 10 }], ['tree', { cursor: 'opaque' }], ['tree', { prefix: 1 }],
        ['list', { recover: true }], ['list', { at: { kind: 'main' } }], ['list', { at: fork }], ['list', { at: fork, cursor: 'opaque' }],
        ['read', { path: '/one', fileId: 'id' }], ['read', {}], ['read', { at: fork, path: '/one' }], ['read', { at: { kind: 'main' }, path: '/one' }],
        ['read', { paths: ['/one'], maxChars: 20 }], ['read', { path: '/one', offset: 0 }],
        ['read', { paths: [] }], ['read', { paths: ['/one', '/one'] }],
        ['list', { cursor: 'opaque', prefix: '/' }], ['list', { cursor: 'opaque', limit: 1 }], ['list', { delimiter: '-' }],
        ['search', { query: content, at: fork }],
        ['search', { query: content, filter: { and: [] } }],
        ['search', { query: content, filter: { field: 'metadata.topic', op: 'exists', value: 'yes' } }],
        ['search', { query: content, prefix: 1 }],
        ['write', { at: fork, op: 'delete', fileId: 'id' }], ['write', { at: { kind: 'main' }, operations: [{ op: 'delete', fileId: 'id' }] }],
        ['write', { op: 'delete', fileId: 'id', checkpoint: { name: 'turn-1' } }],
        ['write', { operations: [{ op: 'delete', fileId: 'id' }], checkpoint: { name: 'turn-1' } }],
        ['write', { op: 'update', fileId: 'id' }], ['write', { op: 'delete', fileId: 'id', content }],
        ['write', { operations: [] }], ['write', { operations: [{ op: 'create', path: '/one' }] }],
        ['write', { operations: [], op: 'delete', fileId: 'id' }],
        ['write', { operations: [{ at: fork, op: 'delete', fileId: 'id' }] }],
        ['write', { op: 'create', path: '/one', content: [1] }],
        ['search', { query: 'plan', mode: 'auto' }],
        ['search', { query: 'plan', mode: 'keyword', embeddingQuery: 'unused' }],
        ['search', { query: 'plan', mode: 'keyword', rerank: false, embeddingQuery: 'unused' }],
        ['findText', { query: '' }], ['findText', { cursor: 'opaque', query: 'a' }], ['findText', { query: 'a', at: fork }],
        ['write', { op: 'update', fileId: 'id', content: '', edits: [{ oldText: 'a', newText: 'b' }] }],
        ['write', { op: 'append', content: 'Entry.' }], ['write', { op: 'append', path: '/log', fileId: 'id', content: 'Entry.' }],
        ['write', { op: 'append', path: '/log', content: '' }], ['write', { op: 'append', path: '/log' }],
        ['write', { op: 'append', fileId: 'id', content: 'Entry.', newPath: '/moved' }],
        ['write', { operations: [{ op: 'append', path: '/log', content: 'Entry.', metadata: {} }] }],
    ];
    for (const [name, input] of invalid) assert.equal(validators[name](input), false, `${name}: ${JSON.stringify(input)}`);
    for (const definition of definitions) {
        assert.equal(validators[definition.name]({ drive: 'other' }), false);
        assert(!JSON.stringify(definition.inputSchema).includes('"at"'), `${definition.name} has no view selector`);
        assert(!JSON.stringify(definition.inputSchema).includes('checkpoint'), `${definition.name} has no checkpoint option`);
    }
});

test('every catalog schema compiles under strict Ajv', () => {
    const ajv = new Ajv({ strict: true, strictRequired: false, allowUnionTypes: true });
    for (const { inputSchema } of getFileToolDefinitions({ tools: names })) ajv.compile(inputSchema);
});

test('write defines each operation schema once and the single and batch forms resolve to the same operations', () => {
    const [write, read, list, findText] = getFileToolDefinitions({ tools: ['write', 'read', 'list', 'findText'] }).map(tool => tool.inputSchema);
    const text = JSON.stringify(write);
    // One schema per operation: its op const appears once in the whole schema.
    for (const op of ['create', 'update', 'append', 'delete'])
        assert.equal(text.split(`"const":"${op}"`).length, 2, `one ${op} schema`);
    const resolve = branch => {
        assert.match(branch.$ref, /^#\/\$defs\/[a-z]+$/);
        return write.$defs[branch.$ref.slice('#/$defs/'.length)];
    };
    const single = write.oneOf.filter(branch => branch.$ref), batch = write.properties.operations.items.oneOf;
    assert.deepEqual(single.map(resolve), batch.map(resolve), 'both forms offer the same operations in the same order');
    assert.deepEqual(single.map(resolve), Object.values(write.$defs));
    // The single form repeats each operation's required list beside its reference, and its last branch is the batch.
    assert.deepEqual(single.map(branch => branch.required), single.map(branch => resolve(branch).required));
    assert.deepEqual(write.oneOf.at(-1), { required: ['operations'], maxProperties: 1 });
    assert.equal(write.oneOf.length, single.length + 1);
    // The read, list and findText unions declare no properties of their own: the top-level properties hold them once.
    for (const [name, schema] of [['read', read], ['list', list], ['findText', findText]])
        for (const branch of schema.oneOf) assert.equal(branch.properties, undefined, name);
});

test('static and drive-bound definitions are identical for every selection', async () => {
    const fixture = fileClient();
    const drive = await MemDrive.create({ client: fixture.client, name: 'schema-fixture' });
    for (const selection of [names, ['write', 'read'], ['guide'], []])
        assert.deepEqual(createFileTools({ drive, tools: selection }).definitions, getFileToolDefinitions({ tools: selection }));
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
