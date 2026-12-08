import { fileToolGuideTopics, fileToolSkills } from './tool-guide.js';
import { noteLimit } from './journal.js';

// Provider-independent JSON Schema. Public SDK methods remain the authority for
// semantic checks such as declared metadata, UTF-8 limits and valid file IDs.
type Schema = Record<string, unknown>;
const string = { type: 'string' };
const described = (schema: Schema, description: string, examples?: unknown[]): Schema =>
    ({ ...schema, description, ...(examples === undefined ? {} : { examples }) });
const scalar = { type: ['string', 'number', 'boolean'] };
const array = (items: Schema, maxItems?: number): Schema => ({ type: 'array', items, minItems: 1,
    ...(maxItems === undefined ? {} : { maxItems }) });
const object = (properties: Record<string, Schema> = {}, required: string[] = []) =>
    ({ type: 'object' as const, properties, additionalProperties: false, required });
const limit = (maximum: number) => ({ type: 'integer', minimum: 1, maximum });
const cursorValue = described(string, 'Opaque cursor from the previous result\'s next. Forward next unchanged. A findText cursor becomes unavailable when the file it resumes inside changes or is deleted.');
// A new request, or cursor alone to continue one. No input schema has a top-level oneOf, anyOf or allOf, which some
// clients reject (the Claude Messages API) or rewrite: which properties go together, here cursor alone, and which ones
// a request requires are left to the SDK, which rejects any other combination with INVALID_INPUT.
const continuation = (properties: Record<string, Schema>) => object({ ...properties, cursor: cursorValue });
const filter: Schema = { type: 'object', description: 'Filter declared metadata fields with comparisons or nested and/or groups.', oneOf: [
    object({ and: described(array({ $ref: '#/$defs/filter' }), 'Require all child filters to match.') }, ['and']),
    object({ or: described(array({ $ref: '#/$defs/filter' }), 'Require at least one child filter to match.') }, ['or']),
    object({ field: { type: 'string', pattern: '^metadata\\..+', description: 'Declared metadata field prefixed with metadata.', examples: ['metadata.project'] },
        op: { type: 'string', enum: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'], description: 'Equality, inequality or ordered comparison.' }, value: described(scalar, 'Comparison value matching the declared metadata field type.') }, ['field', 'op', 'value']),
    object({ field: { type: 'string', pattern: '^metadata\\..+', description: 'Declared metadata field prefixed with metadata.', examples: ['metadata.project'] }, op: { type: 'string', const: 'in', description: 'Match any of the supplied values.' }, value: described(array(scalar), 'Nonempty allowed values matching the field type.') }, ['field', 'op', 'value']),
    object({ field: { type: 'string', pattern: '^metadata\\..+', description: 'Declared metadata field prefixed with metadata.', examples: ['metadata.project'] }, op: { type: 'string', const: 'exists', description: 'Test whether the metadata field exists.' }, value: { type: 'boolean', description: 'true requires the field; false requires its absence.' } }, ['field', 'op', 'value']),
] };
const metadata = { type: 'object', additionalProperties: scalar, description: 'Declared metadata fields and scalar values. On update, replaces the entire metadata map; omitted metadata stays unchanged.' };
const fileId = { type: 'string', description: 'A stable fileId returned by MemDrive.' };
const path = { type: 'string', description: 'An absolute file path in the drive.', examples: ['/notes/decisions.md'] };

/** Tool input schemas. Every tool works on the drive's main branch, so no schema has a view selector. */
export function fileToolSchemas() {
    const withFilter = <T extends Schema>(schema: T) => ({ ...schema, $defs: { filter } });
    const content = described(string, 'Original text to store. On update, replaces the full content; prefer exact edits for partial changes. On append, the text to add as a new paragraph at the end, after a blank line when the file has text.');
    // Update and delete take a version in the tools. The top-level property list of a single operation says where it
    // comes from; the update and delete operation schemas, referenced by the batch items, say only when it is used.
    const version = described(string, 'Update or delete: from a whole read or the result of your create or replacement. Required with content.');
    const updateVersion = described(string, 'Required with content.');
    const deleteVersion = described(string, 'Optional, from a whole read: the delete then fails with FILE_CHANGED if the file changed after it.');
    const create = object({ op: { type: 'string', const: 'create', description: 'Create a new file by path.' }, path, content, metadata }, ['op', 'path', 'content']);
    const updateProperties = { op: { type: 'string', const: 'update', description: 'Update, move or edit an existing file by stable fileId.' }, fileId, version: updateVersion, newPath: described(path, 'New absolute path for an existing file; its fileId remains stable.'), content, metadata,
        edits: described(array(object({ oldText: { type: 'string', minLength: 1, description: 'Exact nonempty text that must occur once in the current original.' }, newText: described(string, 'Replacement text; use an empty string to remove the match.') }, ['oldText', 'newText'])), 'Exact nonoverlapping text replacements. Cannot accompany content; reread on EDIT_CONFLICT.') };
    const update = { ...object(updateProperties, ['op', 'fileId']),
        anyOf: ['newPath', 'content', 'metadata', 'edits'].map(key => ({ required: [key] })),
        not: { required: ['content', 'edits'] } };
    const remove = object({ op: { type: 'string', const: 'delete', description: 'Delete a file and its chunks by stable fileId.' }, fileId, version: deleteVersion }, ['op', 'fileId']);
    const append = { ...object({ op: { type: 'string', const: 'append', description: 'Add content as a new paragraph at the end of a file by exactly one of path or stable fileId, without reading it. By path, creates the file when the path has none.' },
        fileId, path, content: { ...content, minLength: 1 } }, ['op', 'content']), oneOf: [{ required: ['fileId'] }, { required: ['path'] }] };
    const said = { type: 'string', minLength: 1, description: 'The user\'s message in their wording.' };
    const note = { type: 'string', maxLength: noteLimit, description: `Optional: one short sentence of your own, at most ${noteLimit} characters.` };
    const record = object({ op: { type: 'string', const: 'record', description: 'Add a journal entry of the user\'s message; the tool adds the date and time.' }, said, note }, ['op', 'said']);
    // Each operation schema is defined once in $defs and referenced by the batch items. The single form is one object
    // with every operation's properties and no top-level union, so which of them a single operation takes is left to
    // the SDK, which rejects any other combination, as it does for the batch items behind a client that ignores them.
    const operationDefs = { create, update, append, delete: remove, record };
    const operation = { type: 'object', oneOf: Object.keys(operationDefs).map(name => ({ $ref: `#/$defs/${name}` })) };
    const operations = described(array(operation, 100), 'One to 100 write operations. Not transactional; a failure can leave partial work.');
    const searchProperties = { query: { type: 'string', minLength: 1,
        description: 'Describe what you need for semantic or hybrid search. For keyword search, supply focused names, identifiers or terms; not a whole conversation. Keyword input is analyzed, not query syntax or an exact-match guarantee.' },
        filter: { type: 'object', $ref: '#/$defs/filter', description: 'Optional declared-metadata filter; use metadata.<field> names.' }, limit: { ...limit(1000), default: 10, description: 'Maximum ranked hits, 1–1000; defaults to 10. Multiple text hits can refer to the same file.' },
        prefix: described(string, 'Absolute path prefix: search only files whose path starts with it. Defaults to /, the whole drive.', ['/notes/']),
        mode: { type: 'string', enum: ['semantic', 'keyword', 'hybrid'], default: 'hybrid',
            description: 'semantic: meaning and paraphrases. keyword: known terms. hybrid: combine both signals (default). No automatic mode switching.' },
        embeddingQuery: { type: 'string', minLength: 1,
            description: 'Optional separate input for embeddings and enabled reranking; defaults to query. Hybrid keeps query for keyword matching. Keyword mode permits this only with rerank enabled and does not embed it.' },
        rerank: { type: ['boolean', 'object'], default: false,
            description: 'Optional additional model scoring of retrieved candidates, independent of mode. Defaults to false. true or an options object enables it, adding inference cost and latency; it cannot recover evidence outside the retrieved candidate pool.', oneOf: [
            { type: 'boolean' }, object({ fields: { ...array(string, 8), uniqueItems: true, description: 'One to eight distinct fields: content or declared string metadata paths such as metadata.project. Defaults to content.' },
                onFailure: { type: 'string', enum: ['error', 'returnOriginal'], default: 'error', description: 'Fail on reranking errors, or explicitly return the original candidates with reranked: false.' } }),
        ] } };
    const ranges = { startLine: { type: 'integer', minimum: 1, description: 'First line to read, one-based and inclusive; defaults to the first line.' },
        endLine: { type: 'integer', minimum: 1, description: 'Last line to read, one-based and inclusive; defaults to the last line.' },
        maxChars: { type: 'integer', minimum: 2, maximum: 64000, description: 'Maximum UTF-16 units per range page, 2–64000; defaults to 16000 for ranged reads. Omit all range options for a full original within the size limit.' },
        offset: { type: 'integer', minimum: 0, description: 'Continuation offset from read.next; forward next unchanged with its revision.' },
        revision: { type: 'string', pattern: '^[0-9a-f]{64}$', description: 'Original revision from read.next. Restart without offset and revision on READ_VERSION_CHANGED.' } };
    return {
        guide: object({ topic: { type: 'string', enum: [...Object.keys(fileToolGuideTopics), ...Object.keys(fileToolSkills)], description: 'Detailed guide topic. Omit for the index.', examples: ['editing'] } }),
        // A paths batch takes no other property; exactly one of fileId, path or paths is left to the SDK.
        read: { ...object({ fileId, path, paths: { ...array(path, 100), uniqueItems: true, description: 'One to 100 distinct absolute paths. Missing files are omitted; range options are unavailable for batches.' }, ...ranges }),
            dependencies: { offset: ['revision'], paths: { maxProperties: 1 } } },
        tree: object({ prefix: described(string, 'Folder to describe: an absolute path ending in /. Defaults to /, the whole drive.', ['/projects/']) }),
        list: continuation({ prefix: described(string, 'Absolute path prefix, usually a folder ending in /.', ['/notes/']), nameContains: described(string, 'Case-sensitive literal substring of the filename including its extension, not the directory path.', ['decision.md']), delimiter: { type: 'string', const: '/', description: 'Show each immediate subfolder once as a prefix, in path order with the files, instead of listing its files. Omit for every file below the prefix.' }, limit: { ...limit(1000), description: 'Maximum files and prefixes per page, 1–1000; defaults to 100.' } }),
        search: withFilter({ ...object(searchProperties, ['query']),
            if: { properties: { mode: { const: 'keyword' } }, required: ['mode', 'embeddingQuery'] },
            then: { properties: { rerank: { not: { const: false } } }, required: ['rerank'] },
        }),
        findText: withFilter(continuation({ query: { type: 'string', minLength: 1, description: 'Nonempty literal string to find case-insensitively in originals.', examples: ['E-4172'] }, prefix: described(string, 'Absolute path prefix to narrow the literal scan.', ['/notes/']),
            filter: { type: 'object', $ref: '#/$defs/filter', description: 'Optional declared-metadata filter; use metadata.<field> names.' }, limit: { ...limit(100), description: 'Maximum literal matches per page, 1–100; defaults to 20. An empty page may still return next.' } })),
        write: { ...object({ ...create.properties, ...updateProperties, version, said, note, op: { type: 'string', enum: ['create', 'update', 'append', 'delete', 'record'], description: 'Single write operation, with the fields of one operations item. Omit when using operations for a batch.' },
            fileId, operations }),
        $defs: operationDefs },
    };
}
