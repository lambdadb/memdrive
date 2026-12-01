import { checkAbort, databaseError, MemDriveError, nativeOptions, nativeRequest } from './errors.js';
import { originalId, resultDocs, validFileId, validPath } from './records.js';
import type { ConnectionOptions } from './types.js';

export type Handle = ReturnType<ConnectionOptions['client']['collection']>;
/** A view-local request after the store has resolved its `at`. */
export type WithoutAt<T> = T extends unknown ? Omit<T, 'at'> : never;

/** A native read ref: main and forks are branches, checkpoints are tags, and a latest view is the branch's reserved alias. */
export type ViewRef = { kind: 'branch'; name: string } | { kind: 'tag'; name: string } | { kind: 'alias'; name: string };
export const branchRef = (name: string) => ({ kind: 'branch' as const, name });

/**
 * Branch reads are consistent. A tag is an immutable snapshot that already
 * includes the writes it captured, and so is the tag an alias names; LambdaDB
 * rejects consistent reads of both.
 */
export function viewRead(ref: ViewRef, includeVectors = false) {
    // One object per ref kind, so each matches the client's request type for that kind.
    if (ref.kind === 'branch') return { ref, consistentRead: true as const, includeVectors };
    return ref.kind === 'tag' ? { ref, consistentRead: false as const, includeVectors } : { ref, consistentRead: false as const, includeVectors };
}
export const branchRead = (branch: string) => viewRead(branchRef(branch));

const kindClause = { queryString: { query: '"file"', defaultField: 'kind' }, occur: 'filter' };
export function pathQuery(paths: string[], { literal = false } = {}) {
    const pathClause = (path: string) => ({ queryString: { defaultField: 'path',
        ...(literal ? { query: path, skipSyntax: true } : { query: JSON.stringify(path) }),
    } });
    return { bool: [
        kindClause,
        paths.length === 1 ? { ...pathClause(paths[0]!), occur: 'filter' }
            : { bool: paths.map(path => ({ ...pathClause(path), occur: 'should' })), occur: 'filter' },
    ] };
}

/**
 * Match files below an ancestor folder exactly. Paths hold no backslashes or
 * control characters, so JSON quoting escapes only embedded double quotes, which
 * LambdaDB matches exactly inside a phrase (checked on the live service).
 */
export function ancestorFilter(ancestor: string) {
    return ancestor.length <= 1 ? [] : [{
        queryString: { query: JSON.stringify(ancestor), defaultField: 'ancestorPaths' }, occur: 'filter',
    }];
}

/** Escape every printable ASCII character except letters and digits, so a LambdaDB regular expression matches it literally. */
export const regexLiteral = (text: string) => text.replace(/[\x20-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/g, '\\$&');

/**
 * Match files whose path starts with a validated prefix. A folder prefix uses
 * the exact ancestor term; any other prefix an anchored regular expression on
 * `path`. Both match case-sensitively, including punctuation, quotes, spaces and
 * non-ASCII text, as verified on the live service (see the live integration
 * tests). An empty prefix or `/` matches every file.
 */
export function pathPrefixFilter(prefix: string) {
    return prefix === '' || prefix.endsWith('/') ? ancestorFilter(prefix) : [{
        queryString: { query: `/${regexLiteral(prefix)}.*/`, defaultField: 'path' }, occur: 'filter',
    }];
}

// Use only IDs already validated against the SDK's generated ASCII format.
export const afterId = (id: string | undefined) => id === undefined ? [] : [
    { queryString: { query: `{${id} TO *}`, defaultField: 'id' }, occur: 'filter' },
];

export async function fetchOriginals(handle: Handle, name: string, ref: ViewRef, fileIds: string[], signal?: AbortSignal, includeVectors = false) {
    if (!fileIds.length) return new Map<string, Record<string, unknown>>();
    let response;
    try {
        response = await nativeRequest(() => handle.docs.fetch({ ids: fileIds.map(originalId), ...viewRead(ref, includeVectors) }, nativeOptions(signal)), signal);
    } catch (cause) {
        throw databaseError(cause, 'Could not read file originals.');
    }
    checkAbort(signal);
    const originals = new Map<string, Record<string, unknown>>();
    const expected = new Set(fileIds);
    const docs = resultDocs(response, name, fileIds.length);
    if (response.isDocsInline !== true || response.total !== docs.length)
        throw new MemDriveError('INVALID_RESULT', 'Read did not confirm the original document count.');
    for (const doc of docs) {
        if (!validFileId(doc.fileId) || doc.id !== originalId(doc.fileId) || doc.kind !== 'file'
            || !validPath(doc.path) || !expected.has(doc.fileId) || originals.has(doc.fileId))
            throw new MemDriveError('INVALID_RESULT', 'Read returned unexpected or duplicate file originals.');
        originals.set(doc.fileId, doc);
    }
    return originals;
}
