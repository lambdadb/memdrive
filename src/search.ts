import { MemDriveError, requireInput } from './errors.js';
import { embeddingTextField, keysOnly, vectorValues } from './config.js';
import { compileFilter } from './filter.js';
import { prefixAncestor, validPathPrefix } from './list.js';
import { normalizedPath, validPath } from './records.js';
import { pathPrefixFilter } from './storage-reads.js';
import type { ConnectionOptions, FileFilter, MetadataSchema, SearchExternalFilesRequest, SearchFilesRequest } from './types.js';

type NativeQuery = ReturnType<ConnectionOptions['client']['collection']>['query'];
type QueryCollectionInput = Parameters<NativeQuery>[0];
type QueryCollectionResponse = Awaited<ReturnType<NativeQuery>>;

const encoder = new TextEncoder();
const reranker = { provider: 'typesafe', model: 'jev-1.13.0' } as const;
const usableQuery = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
    && !/\p{Surrogate}/u.test(value) && encoder.encode(value).length <= 8192;

/** Validate a search prefix like a list prefix, in NFC; an empty prefix or `/` adds no clause. */
function prefixClauses(given: unknown = '') {
    const prefix = normalizedPath(given);
    requireInput(validPathPrefix(prefix), 'Search prefix must be an absolute path prefix of at most 4096 UTF-8 bytes.');
    const ancestor = prefixAncestor(prefix);
    requireInput(ancestor.length <= 1 || validPath(ancestor.slice(0, -1)), 'Search prefix contains an invalid directory component.');
    return pathPrefixFilter(prefix);
}

function recordFilters(kind: 'chunk' | 'file', filter: FileFilter | undefined, schema: MetadataSchema, prefix: unknown) {
    const recordKind = { queryString: { query: JSON.stringify(kind), defaultField: 'kind' } };
    const clauses = [
        { ...recordKind, occur: 'filter' },
        ...(filter === undefined ? [] : [{ ...compileFilter(filter, schema), occur: 'filter' }]),
        ...prefixClauses(prefix),
    ];
    return { knn: clauses.length === 1 ? recordKind : { bool: clauses }, clauses };
}

export function searchQuery(request: SearchFilesRequest | SearchExternalFilesRequest, schema: MetadataSchema): QueryCollectionInput {
    requireInput(keysOnly(request, ['query', 'mode', 'embeddingQuery', 'limit', 'rerank', 'filter', 'prefix']) && usableQuery(request.query),
        'Search requires a nonblank query of at most 8192 UTF-8 bytes.');
    const { query, mode = 'semantic', embeddingQuery = query, limit = 10, rerank = false, filter } = request;
    requireInput(mode === 'semantic' || mode === 'keyword' || mode === 'hybrid', 'Search mode must be semantic, keyword or hybrid.');
    requireInput(usableQuery(embeddingQuery), 'Embedding query must be nonblank text of at most 8192 UTF-8 bytes.');
    requireInput(Number.isSafeInteger(limit) && limit >= 1 && limit <= 1000, 'Search limit must be 1–1000.');
    requireInput(typeof rerank === 'boolean' || keysOnly(rerank, ['fields', 'onFailure']), 'Invalid reranking options.');
    requireInput(mode !== 'keyword' || rerank !== false || request.embeddingQuery === undefined,
        'Keyword search uses embeddingQuery only for reranking. Omit embeddingQuery or enable rerank.');
    const fields = typeof rerank === 'boolean' ? ['content'] : rerank.fields === undefined ? ['content'] : rerank.fields;
    const onFailure = typeof rerank === 'boolean' ? 'error' : rerank.onFailure === undefined ? 'error' : rerank.onFailure;
    requireInput(Array.isArray(fields) && fields.length >= 1 && fields.length <= 8 && new Set(fields).size === fields.length
        && [...fields].every(field => field === 'content' || (typeof field === 'string' && field.startsWith('metadata.')
            && Object.hasOwn(schema, field.slice(9)) && schema[field.slice(9)]?.type === 'string')),
    'Reranking fields must be distinct content or declared string metadata paths.');
    requireInput(onFailure === 'error' || onFailure === 'returnOriginal', 'Invalid reranking failure policy.');
    const candidates = Math.max(200, limit);
    const filters = recordFilters('chunk', filter, schema, request.prefix);
    const semantic = { knn: { field: 'embedding', queryText: embeddingQuery, k: candidates, filter: filters.knn } };
    const keyword = { bool: [
        ...filters.clauses,
        { queryString: { query, defaultField: embeddingTextField, skipSyntax: true }, occur: 'must' },
    ] };
    return {
        size: limit,
        query: mode === 'semantic' ? semantic : mode === 'keyword' ? keyword : { bayesian: [semantic, keyword] },
        ...(rerank === false ? mode === 'hybrid' ? { candidateSize: candidates } : {}
            : { rerank: { ...reranker, queryText: embeddingQuery, fields: [...fields], candidateSize: candidates, onFailure } }),
    };
}

export function vectorSearchQuery(request: SearchExternalFilesRequest | SearchFilesRequest, schema: MetadataSchema,
    dimensions: number): QueryCollectionInput {
    requireInput(keysOnly(request, ['query', 'limit', 'filter', 'prefix']),
        'External search accepts a vector query and optional limit, filter or prefix.');
    const { limit = 10, filter } = request;
    requireInput(Number.isSafeInteger(limit) && limit >= 1 && limit <= 1000, 'Search limit must be 1–1000.');
    const queryVector = vectorValues(request.query, dimensions);
    const filters = recordFilters('file', filter, schema, request.prefix);
    return { size: limit, query: { knn: { field: 'embedding', queryVector, k: limit, filter: filters.knn } } };
}

export function validateReranking(response: QueryCollectionResponse, body: QueryCollectionInput): boolean {
    if (!body.rerank) return false;
    const result = response.rerank;
    if (result?.provider !== reranker.provider || result.model !== reranker.model)
        throw new MemDriveError('RERANK_FAILED', 'Native reranking was not confirmed.');
    const validCount = Number.isSafeInteger(result.candidateCount) && result.candidateCount >= response.docs.length
        && result.candidateCount <= body.rerank.candidateSize!;
    if (result.status === 'applied' && validCount && result.candidateCount === result.scoredCount
        && response.docs.every(hit => typeof hit?.score === 'number' && Number.isFinite(hit.score) && hit.score >= 0 && hit.score <= 1)) return true;
    if (result.status === 'skipped' && result.reason === 'noCandidates' && result.candidateCount === 0
        && result.scoredCount === 0 && response.docs.length === 0) return false;
    if (body.rerank.onFailure === 'returnOriginal' && result.status === 'fallback' && validCount && result.scoredCount === 0) return false;
    throw new MemDriveError('RERANK_FAILED', 'Native reranking was not confirmed.');
}
