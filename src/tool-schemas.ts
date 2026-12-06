import { fileToolGuideTopics } from './tool-guide.js';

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
// The properties are declared once at the top level; the branches only say which may appear together:
// a new request without cursor, or cursor alone.
const continuation = (properties: Record<string, Schema>, required: string[] = []) => ({
    ...object({ ...properties, cursor: cursorValue }),
    oneOf: [{ ...(required.length ? { required } : {}), not: { required: ['cursor'] } }, { required: ['cursor'], maxProperties: 1 }],
});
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
    // Only update takes a version in the tools. The property list of a single operation says where it comes from;
    // the update operation schema, shared by the single and batch forms, says only when it is required.
    const version = described(string, 'Update only: from a whole read or the result of your create or replacement. Required with content.');
    const updateVersion = described(string, 'Required with content.');
    const create = object({ op: { type: 'string', const: 'create', description: 'Create a new file by path.' }, path, content, metadata }, ['op', 'path', 'content']);
    const updateProperties = { op: { type: 'string', const: 'update', description: 'Update, move or edit an existing file by stable fileId.' }, fileId, version: updateVersion, newPath: described(path, 'New absolute path for an existing file; its fileId remains stable.'), content, metadata,
        edits: described(array(object({ oldText: { type: 'string', minLength: 1, description: 'Exact nonempty text that must occur once in the current original.' }, newText: described(string, 'Replacement text; use an empty string to remove the match.') }, ['oldText', 'newText'])), 'Exact nonoverlapping text replacements. Cannot accompany content; reread on EDIT_CONFLICT.') };
    const update = { ...object(updateProperties, ['op', 'fileId']),
        anyOf: ['newPath', 'content', 'metadata', 'edits'].map(key => ({ required: [key] })),
        not: { required: ['content', 'edits'] } };
    const remove = object({ op: { type: 'string', const: 'delete', description: 'Delete a file and its chunks by stable fileId.' }, fileId }, ['op', 'fileId']);
    const append = { ...object({ op: { type: 'string', const: 'append', description: 'Add content as a new paragraph at the end of a file by exactly one of path or stable fileId, without reading it. By path, creates the file when the path has none.' },
        fileId, path, content: { ...content, minLength: 1 } }, ['op', 'content']), oneOf: [{ required: ['fileId'] }, { required: ['path'] }] };
    // Each operation schema is defined once in $defs and referenced by the single and batch forms. Inlined, every
    // operation appeared three times (in the batch items, in the single-operation union and in that union's batch
    // branch), which made the write definition that every request carries about 75% larger without changing what it
    // accepts. The single form's branches also repeat their operation's required list beside the reference: a client
    // can drop a top-level oneOf and describe it to the model as alternative sets of required parameters taken from
    // each branch's own required list, without resolving the reference.
    const operationDefs = { create, update, append, delete: remove };
    const singleOperations = Object.entries(operationDefs).map(([name, schema]) => ({ $ref: `#/$defs/${name}`, required: schema.required }));
    const operation = { type: 'object', oneOf: singleOperations.map(({ $ref }) => ({ $ref })) };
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
        guide: object({ topic: { type: 'string', enum: Object.keys(fileToolGuideTopics), description: 'Detailed guide topic. Omit for the index.', examples: ['editing'] } }),
        // Exactly one of fileId, path or paths; a paths batch takes no other property.
        read: { ...object({ fileId, path, paths: { ...array(path, 100), uniqueItems: true, description: 'One to 100 distinct absolute paths. Missing files are omitted; range options are unavailable for batches.' }, ...ranges }),
            oneOf: [{ required: ['fileId'] }, { required: ['path'] }, { required: ['paths'] }],
            dependencies: { offset: ['revision'], paths: { maxProperties: 1 } } },
        tree: object({ prefix: described(string, 'Folder to describe: an absolute path ending in /. Defaults to /, the whole drive.', ['/projects/']) }),
        list: continuation({ prefix: described(string, 'Absolute path prefix, usually a folder ending in /.', ['/notes/']), nameContains: described(string, 'Case-sensitive literal substring of the filename including its extension, not the directory path.', ['decision.md']), delimiter: { type: 'string', const: '/', description: 'Show each immediate subfolder once as a prefix, in path order with the files, instead of listing its files. Omit for every file below the prefix.' }, limit: { ...limit(1000), description: 'Maximum files and prefixes per page, 1–1000; defaults to 100.' } }),
        search: withFilter({ ...object(searchProperties, ['query']),
            if: { properties: { mode: { const: 'keyword' } }, required: ['mode', 'embeddingQuery'] },
            then: { properties: { rerank: { not: { const: false } } }, required: ['rerank'] },
        }),
        findText: withFilter(continuation({ query: { type: 'string', minLength: 1, description: 'Nonempty literal string to find case-insensitively in originals.', examples: ['E-4172'] }, prefix: described(string, 'Absolute path prefix to narrow the literal scan.', ['/notes/']),
            filter: { type: 'object', $ref: '#/$defs/filter', description: 'Optional declared-metadata filter; use metadata.<field> names.' }, limit: { ...limit(100), description: 'Maximum literal matches per page, 1–100; defaults to 20. An empty page may still return next.' } }, ['query'])),
        write: { ...object({ ...create.properties, ...updateProperties, version, op: { type: 'string', enum: ['create', 'update', 'append', 'delete'], description: 'Single write operation. Omit when using operations for a batch.' },
            fileId, operations }),
        oneOf: [...singleOperations, { required: ['operations'], maxProperties: 1 }],
        $defs: operationDefs },
    };
}
