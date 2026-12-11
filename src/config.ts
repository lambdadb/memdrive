import { Analyzer, type IndexConfigsUnion } from '@functional-systems/lambdadb/models/indexconfigsunion.js';
import type { ChunkingOptions, CreateFileStoreOptions, FileStoreDescription, Metadata, MetadataSchema } from './types.js';
import { MemDriveError, requireInput } from './errors.js';
import { chunkingOptions } from './text-chunks.js';

export const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'
    && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
export const keysOnly = (value: unknown, keys: string[]): value is Record<string, unknown> =>
    isObject(value) && Object.keys(value).every(key => keys.includes(key));
/** Whether a write request without its at, by, time and checkpoint is a batch alone or no batch, and its message. */
export const batchOnly = (body: Record<string, unknown>) => !('operations' in body) || keysOnly(body, ['operations']) && Array.isArray(body.operations);
export const batchOnlyMessage = 'A batch write accepts only at, by, time, checkpoint and an operations array.';
export const checkpointPrefix = 'checkpoint-';
// LambdaDB ref names have at most 52 characters, and a checkpoint's tag adds its prefix.
export const validName = (name: unknown, maxLength = 52): name is string =>
    typeof name === 'string' && name.length >= 3 && name.length <= maxLength && /^[A-Za-z0-9_-]+$/.test(name);
export const validCheckpointName = (name: unknown): name is string => validName(name, 52 - checkpointPrefix.length);
/** Whether a write's checkpoint is absent or `{ name }` with a valid checkpoint name, and its message. */
export const checkpointRequest = (checkpoint: unknown): checkpoint is { name: string } | undefined => checkpoint === undefined || keysOnly(checkpoint, ['name']) && validCheckpointName(checkpoint.name);
export const checkpointRequestMessage = 'checkpoint must be { name } with 3–41 letters, digits, underscores or hyphens.';

const formatTag = 'memdrive.format';
export const format = 'files-v2';
export const managedEmbedding = { mode: 'managed', provider: 'openai', model: 'text-embedding-3-small',
    dimensions: 1536, similarity: 'cosine' } as const;
/**
 * The chunk field holding the text that is embedded: the heading path and chunk text of a
 * Markdown boundary chunk, Docling's contextualized text, or else the chunk text. Managed
 * chunks embed it through the native `sources` form, and keyword search matches it. A
 * boundary chunk of a file under `/journal/` leaves out the file's note lines.
 */
export const embeddingTextField = 'embeddingText';
const embeddingSource = { field: embeddingTextField, type: 'text' } as const;
const fileIndexes = {
    kind: { type: 'keyword' },
    path: { type: 'keyword' },
    ancestorPaths: { type: 'keyword' },
    createdAt: { type: 'datetime' },
    modifiedAt: { type: 'datetime' },
} as const;
/**
 * A text index for substring filters alone, without analyzed terms: findText selects
 * originals by their `body` and list by their `fileName` with it.
 */
const substringOnly = (): IndexConfigsUnion => ({ type: 'text', analyzers: [], substringIndex: true });
const isSubstringOnly = (config: unknown) => keysOnly(config, ['type', 'analyzers', 'substringIndex']) && config.type === 'text'
    && Array.isArray(config.analyzers) && config.analyzers.length === 0 && config.substringIndex === true;
const indexTypes = { string: 'keyword', number: 'double', boolean: 'boolean', datetime: 'datetime' } as const;
const supportedAnalyzers: ReadonlySet<unknown> = new Set(Object.values(Analyzer));
/** New stores keep LambdaDB's native snapshot retention at its one-day minimum. */
export const snapshotRetentionInDays = 1;
const configurationPrefix = 'memdrive-config-v1:';
/** Serialize SDK store settings into the native collection description. */
const settingsDescription = (chunking: ChunkingOptions) => configurationPrefix + JSON.stringify({ chunking });

export const validDate = (value: unknown): value is string => typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
    && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;

// Match the native tag restrictions, including Java's definition of whitespace.
// eslint-disable-next-line no-control-regex
const blankTag = /^[\u0009-\u000d\u001c-\u0020\u1680\u2000-\u2006\u2008-\u200a\u2028\u2029\u205f\u3000]*$/u;
const validTagValue = (value: unknown): value is string => typeof value === 'string'
    && value.length <= 127 && !/[:#,]/.test(value) && !blankTag.test(value);

function labelEntries(value: unknown = {}): Record<string, string> {
    requireInput(isObject(value) && Object.keys(value).length <= 4 && Object.entries(value).every(([key, item]) =>
        /^[A-Za-z0-9_.-]{1,63}$/.test(key) && !key.startsWith('memdrive.') && validTagValue(item)),
    'Labels must use native-safe names and values. memdrive.* names are reserved.');
    return { ...value } as Record<string, string>;
}

function schemaEntries(value: unknown = {}): MetadataSchema {
    requireInput(isObject(value) && Object.entries(value).every(([key, entry]) =>
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !['id', 'constructor', 'prototype', '__proto__'].includes(key)
        && keysOnly(entry, ['type', 'description']) && typeof entry.type === 'string' && Object.hasOwn(indexTypes, entry.type)
        && (entry.description === undefined || (typeof entry.description === 'string' && entry.description.length <= 255))),
    'Metadata schema requires named scalar types and optional field descriptions.');
    return structuredClone(value) as MetadataSchema;
}

function textAnalyzers(value: unknown = { analyzers: ['standard'] }): Analyzer[] {
    requireInput(keysOnly(value, ['analyzers']) && Array.isArray(value.analyzers) && value.analyzers.length > 0
        && new Set(value.analyzers).size === value.analyzers.length && [...value.analyzers].every(item => supportedAnalyzers.has(item)),
    'Set a nonempty array of distinct supported text analyzers.');
    return [...value.analyzers] as Analyzer[];
}

export function metadataValues(value: unknown, schema: MetadataSchema): Metadata | undefined {
    if (value === undefined) return undefined;
    requireInput(isObject(value) && Object.entries(value).every(([key, item]) => {
        if (!Object.hasOwn(schema, key)) return false;
        switch (schema[key]!.type) {
            case 'string': return typeof item === 'string' && item.length <= 4096 && !/\p{Surrogate}/u.test(item);
            case 'number': return typeof item === 'number' && Number.isFinite(item);
            case 'boolean': return typeof item === 'boolean';
            case 'datetime': return validDate(item);
        }
    }), 'Metadata values must match their declared scalar types. Datetimes use ISO UTC with milliseconds.');
    return Object.keys(value).length ? { ...value } as Metadata : undefined;
}

export function storeConfiguration(options: CreateFileStoreOptions) {
    const { name } = options;
    const metadataSchema = schemaEntries(options.metadataSchema);
    const labels = labelEntries(options.labels);
    const tags: Record<string, string> = { ...labels, [formatTag]: format };
    const analyzers = textAnalyzers(options.textSearch);
    const chunking = chunkingOptions(options.chunking ?? { strategy: 'auto' });
    // The embedded chunk text is the only analyzed text: keyword search matches
    // it, so heading words reach both search sides. Original `body` and `fileName`
    // have substring indexes, which LambdaDB accepts only when the collection is
    // created. Chunk `content` is stored without an index, as a returned field that
    // search results and reranking read.
    const indexConfigs: Record<string, IndexConfigsUnion> = { ...fileIndexes,
        body: substringOnly(), fileName: substringOnly(),
        [embeddingTextField]: { type: 'text', analyzers },
        embedding: { type: 'vector', managedEmbedding: true, embedding: {
            provider: managedEmbedding.provider, model: managedEmbedding.model, dimensions: managedEmbedding.dimensions,
            similarity: managedEmbedding.similarity, sources: [{ ...embeddingSource }],
        } } };
    const description: FileStoreDescription = { name, labels, metadataSchema, textSearch: { analyzers }, embedding: { ...managedEmbedding }, chunking };
    if (Object.keys(metadataSchema).length) indexConfigs.metadata = { type: 'object', objectIndexConfigs:
        Object.fromEntries(Object.entries(metadataSchema).map(([key, value]) => [key, { ...value, type: indexTypes[value.type] }])) };
    return { indexConfigs, tags, description, collectionDescription: settingsDescription(chunking) };
}

/** Read the SDK settings stored in the native collection description. */
function storeSettings(collection: { description?: unknown }) {
    const configuration = typeof collection.description === 'string' && collection.description.startsWith(configurationPrefix)
        ? JSON.parse(collection.description.slice(configurationPrefix.length)) as unknown : undefined;
    requireInput(keysOnly(configuration, ['chunking']), 'Invalid file store configuration.');
    return { chunking: configuration.chunking === undefined ? undefined : chunkingOptions(configuration.chunking) };
}

/**
 * Opening a managed store of an earlier index layout fails with this message. Such stores have
 * a keyword index on `fileName` and no index on `body`, and index for keyword search either the
 * embedded chunk text or, in the earliest layout, chunk `content` instead.
 */
const earlierLayout = 'The file store uses an earlier index layout; create a new store and write its files again.';
/** The analyzers of a text index, or undefined when the field has no text index. */
const textIndexAnalyzers = (config: unknown) => isObject(config) && config.type === 'text'
    ? textAnalyzers({ analyzers: config.analyzers ?? ['standard'] }) : undefined;

/**
 * Validate a native collection as a file store and read its description. `destroy` passes
 * `forDestroy` so that a managed store of an earlier index layout, which otherwise matches the
 * current one, can still be deleted.
 */
export function parseStore(collection: unknown, name: string, { forDestroy = false } = {}): FileStoreDescription {
    let earlier = false;
    try {
        requireInput(isObject(collection) && collection.collectionName === name && collection.defaultBranchName === 'main'
            && isObject(collection.tags) && collection.tags[formatTag] === format && isObject(collection.indexConfigs),
        'Collection format or main branch is incompatible.');
        const { tags, indexConfigs } = collection;
        const { chunking } = storeSettings(collection);
        const labels = labelEntries(Object.fromEntries(Object.entries(tags).filter(([key]) => key !== formatTag)));
        requireInput(Object.entries(fileIndexes).every(([field, config]) => isObject(indexConfigs[field])
            && indexConfigs[field].type === config.type), 'Required file indexes are missing.');
        const { embedding, content, body, fileName, embeddingText, metadata } = indexConfigs;
        let metadataSchema: MetadataSchema = {};
        if (metadata !== undefined) {
            requireInput(isObject(metadata) && metadata.type === 'object' && isObject(metadata.objectIndexConfigs),
                'Metadata index is incompatible.');
            metadataSchema = schemaEntries(Object.fromEntries(Object.entries(metadata.objectIndexConfigs).map(([key, value]) => {
                requireInput(isObject(value), 'Invalid metadata field index.');
                return [key, { type: Object.entries(indexTypes).find(([, native]) => native === value.type)?.[0],
                    ...(value.description === undefined ? {} : { description: value.description }) }];
            })));
        }
        requireInput(chunking !== undefined, 'Managed file stores require a chunking configuration.');
        requireInput(isObject(embedding) && embedding.type === 'vector' && embedding.managedEmbedding !== false && isObject(embedding.embedding)
            && embedding.embedding.provider === managedEmbedding.provider && embedding.embedding.model === managedEmbedding.model
            && embedding.embedding.dimensions === managedEmbedding.dimensions && embedding.embedding.similarity === managedEmbedding.similarity
            && embedding.embedding.sourceField === undefined && Array.isArray(embedding.embedding.sources)
            && embedding.embedding.sources.length === 1 && keysOnly(embedding.embedding.sources[0], ['field', 'type'])
            && embedding.embedding.sources[0].field === embeddingSource.field && embedding.embedding.sources[0].type === embeddingSource.type,
        'Managed chunk embedding index is incompatible.');
        const earlierOriginals = body === undefined && isObject(fileName) && fileName.type === 'keyword';
        requireInput(earlierOriginals || (isSubstringOnly(body) && isSubstringOnly(fileName)),
            'File originals need substring indexes on body and fileName.');
        // Only the earliest layout indexes chunk content, and the embedded text instead of it.
        const contentAnalyzers = embeddingText === undefined ? textIndexAnalyzers(content) : undefined;
        requireInput(contentAnalyzers === undefined || earlierOriginals, 'Chunk content must not have an index.');
        const analyzers = contentAnalyzers ?? (content === undefined ? textIndexAnalyzers(embeddingText) : undefined);
        requireInput(analyzers !== undefined, 'Chunk embedding text needs a text index, and chunk content none.');
        earlier = earlierOriginals;
        requireInput(!earlier || forDestroy, earlierLayout);
        return { name, labels, metadataSchema, textSearch: { analyzers }, embedding: { ...managedEmbedding }, chunking };
    } catch (cause) {
        throw new MemDriveError('INCOMPATIBLE_STORE', earlier ? earlierLayout : 'The collection is not a compatible MemDrive file store.', { cause });
    }
}
