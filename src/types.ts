import type { LambdaDBClient } from '@functional-systems/lambdadb';

export interface ConnectionOptions {
    client: LambdaDBClient;
    name: string;
}

export interface RequestOptions {
    signal?: AbortSignal | undefined;
}

/**
 * A file's exact whole original text and its version: the stored revision, or
 * the revision the write will store. `version` is null only for a stored
 * original that has no revision.
 */
export interface PlannedFileContent {
    readonly content: string;
    readonly version: string | null;
}

/**
 * One file a managed-text `write` will create, change or delete, as passed to
 * `beforeWrite`: `before` is the stored original (null for a new file), `after`
 * the original the write will store (null for a deletion).
 */
export interface PlannedFileWrite {
    readonly fileId: string;
    readonly before: PlannedFileContent | null;
    readonly after: PlannedFileContent | null;
}

/** Options of `write`: the request signal and, on managed-text drives, `beforeWrite`. */
export interface WriteOptions extends RequestOptions {
    /**
     * Managed-text drives only; external-vector drives reject it with
     * `INVALID_INPUT`. Awaited once per `write` call, in the branch's queue
     * turn after validation and planning and before the first storage
     * mutation, with one entry per file in the order of the request's
     * operations; a deletion of a file that does not exist has no entry. The
     * call then stores exactly that plan, and its result reports the planned
     * versions; only a move, or an update that keeps content and metadata,
     * patches the stored original's path and version and so keeps text that
     * another process wrote in between. If the callback throws or rejects, no
     * file is changed and its error is thrown unchanged. Returning does not
     * mean the write will succeed: it can still fail, for example with
     * `WRITE_UNCONFIRMED` or `CHECKPOINT_WRITE_FAILED`. The callback holds the
     * branch's queue turn until it settles, also after an abort; `rollback`
     * and the restore after a failed checkpointed write do not invoke it.
     */
    beforeWrite?: ((files: readonly PlannedFileWrite[]) => void | Promise<void>) | undefined;
}

export interface ChunkingOptions { strategy: 'auto' | 'boundary' | 'none' | 'docling' }
/** Runtime-local optional backend; native modules are never imported by the browser entry point. */
export interface DoclingChunker {
    readonly id: string;
    chunk(file: { path: string; content: string; format: string }, options?: RequestOptions): Promise<Array<{ text: string; contextualized: string }>>;
}

/** The store's main branch. Omitting `at` selects it. */
export type MainAt = { kind: 'main' };
/** A named fork: a writable branch created from another view. */
export type ForkAt = { kind: 'fork'; name: string };
/** A named read-only checkpoint: a tag of a view at the time it was created. */
export type CheckpointAt = { kind: 'checkpoint'; name: string };
/**
 * The latest checkpoint of main, or of the fork named by `fork`: a read-only view
 * read through the branch's reserved alias, so it moves when a checkpointed write,
 * a checkpoint of the branch or a rollback moves that alias. While the branch has
 * no checkpoint it reads the branch itself.
 */
export type LatestAt = { kind: 'latest'; fork?: string | undefined };
/** A writable view: main or a fork. */
export type WritableAt = MainAt | ForkAt;
/** One serializable view identity shared by requests, results and continuations. */
export type FileAt = MainAt | ForkAt | CheckpointAt | LatestAt;

/** Select a source view; omission selects main. */
export interface FileAtRequest {
    at?: FileAt | undefined;
}

export type EmbeddingMode = 'managed' | 'external';

export type OpenFileStoreOptions<Mode extends EmbeddingMode = 'managed'> = ConnectionOptions & ModeOption<Mode> & {
    chunker?: DoclingChunker | undefined;
};

type ModeOption<Mode extends EmbeddingMode> = Mode extends 'external' ? { mode: 'external' } : { mode?: 'managed' | undefined };

/**
 * Who made a change, as named by the host: at least one of a user and an agent.
 * The SDK stores the strings as given and never interprets them.
 */
export type FileActor = { user: string; agent?: string | undefined } | { user?: string | undefined; agent: string };

export interface FileListEntry {
    fileId: string;
    /** When the file was created; never changed afterwards. */
    createdAt: string;
    /** The actor that created the file, when the creating write named one. */
    createdBy?: FileActor | undefined;
    /** When the file's path, content or metadata last changed. */
    modifiedAt: string;
    /** The actor of the write that set `modifiedAt`; absent when that write named none. */
    modifiedBy?: FileActor | undefined;
    /**
     * The absolute path the file is stored under. The SDK normalizes every path,
     * path prefix and filename substring it receives to Unicode NFC, so this is the
     * NFC form of the path written and can differ in bytes from it. A file stored by
     * an earlier SDK version under a non-NFC path keeps that path until it is moved.
     */
    path: string;
    metadata?: Metadata | undefined;
}

export interface DriveFile extends FileListEntry {
    content: string;
}

/**
 * The stored version of a file's original, returned by whole reads and by
 * writes. It is opaque and new for every write of the file, including appends,
 * moves and updates that change nothing. Pass it as `version` on `update` or
 * `delete` to apply them only while the file is still that version.
 */
export interface FileVersion {
    version: string;
}

export type ListFilesRequest = FileAtRequest & ({
    /** Normalized to Unicode NFC (see `FileListEntry.path`). */
    prefix?: string | undefined;
    /** Normalized to Unicode NFC (see `FileListEntry.path`). */
    nameContains?: string | undefined;
    delimiter?: '/' | undefined;
    limit?: number | undefined;
    cursor?: never;
} | {
    cursor: string;
    prefix?: never;
    nameContains?: never;
    delimiter?: never;
    limit?: never;
});

/** Continue a list or findText scan on the view that issued the cursor. Forward it unchanged. */
export interface FileCursorRequest {
    at: FileAt;
    cursor: string;
}

/**
 * One page of a path-ordered listing. Files and, with the `'/'` delimiter, folder
 * prefixes form one sequence in Unicode code point order of their paths (files
 * that share a path follow in fileId order); a folder takes the place of its
 * first file. A page holds the next `limit` entries of that sequence, counting
 * files and prefixes together, so only the last page is shorter. `next` is
 * present exactly when more entries follow. Each page reflects the view at the
 * time of that call: entries already returned are not repeated, but a file moved
 * meanwhile can appear again at its new path.
 */
export interface ListFilesResult {
    files: FileListEntry[];
    prefixes: string[];
    next?: FileCursorRequest | undefined;
}

/** Describe the folders under `prefix` (an absolute folder path ending in `/`, default `/`, normalized to Unicode NFC as `FileListEntry.path` describes). */
export interface TreeRequest extends FileAtRequest {
    prefix?: string | undefined;
}

/** A folder below the tree's prefix and the number of files in it, including its subfolders. */
export interface TreeFolder {
    /** Absolute folder path ending in `/`. */
    path: string;
    fileCount: number;
}

/**
 * Folders below the prefix at any depth, in path order, without the prefix
 * itself or its ancestors. LambdaDB returns at most 100 folder buckets per call,
 * the most populated first, and the prefix and its ancestors use buckets too;
 * `truncated` is true when all of them were used, so less populated folders may
 * be missing. Below a very deep prefix the ancestors can use every bucket, and
 * `folders` is then empty with `truncated: true`.
 */
export interface TreeResult {
    /** Files under the prefix at any depth, counted exactly whatever `truncated` says. */
    fileCount: number;
    folders: TreeFolder[];
    truncated: boolean;
}

/** Read one file by `fileId` or by `path`, which is normalized to Unicode NFC (see `FileListEntry.path`). */
export type ReadFileRequest = FileAtRequest & ({ fileId: string; path?: never } | { path: string; fileId?: never });
export interface ReadFilesRequest extends FileAtRequest {
    /** Distinct after normalization to Unicode NFC (see `FileListEntry.path`). */
    paths: string[];
}
export interface ReadFileRangeOptions {
    startLine?: number | undefined;
    endLine?: number | undefined;
    maxChars?: number | undefined;
    offset?: number | undefined;
    revision?: string | undefined;
}
export type ReadFileRangeRequest = ReadFileRequest & ReadFileRangeOptions & (
    { startLine: number } | { endLine: number } | { maxChars: number } | { offset: number; revision: string } | { revision: string }
);
export interface FileReadPage extends DriveFile {
    at: FileAt;
    /** Fingerprint of the original path, content and metadata, checked on continuation. */
    revision: string;
    totalLines: number;
    /** One-based inclusive line numbers and half-open UTF-16 offsets in the original. */
    range: { startLine: number; endLine: number; start: number; end: number };
    /** Forward unchanged to continue on the same view. */
    next?: (ReadFileRangeRequest & { at: FileAt }) | undefined;
}
export interface CreateFileRequest {
    op: 'create';
    /** Normalized to Unicode NFC (see `FileListEntry.path`). */
    path: string;
    content: string;
    metadata?: Metadata | undefined;
}

export interface TextEdit {
    oldText: string;
    newText: string;
}

export type UpdateFileRequest = {
    op: 'update';
    fileId: string;
    /**
     * Apply the update only while the file is still this version, from a whole
     * read or a write result. The SDK compares it in the branch's queue turn and
     * otherwise fails with `FILE_CHANGED` before any change. Only writes through
     * this copy of the SDK in this process are covered, not other processes or SDK copies.
     */
    version?: string | undefined;
    /** Normalized to Unicode NFC (see `FileListEntry.path`). */
    newPath?: string | undefined;
    metadata?: Metadata | undefined;
} & (
    { content?: string | undefined; edits?: never }
    | { content?: never; edits: TextEdit[] }
);

/**
 * Add text at the end of a text file without reading it. By path, which is
 * normalized to Unicode NFC (see `FileListEntry.path`), a missing file
 * is created with the text the append would add to an empty file, and several
 * files at the path fail with `PATH_AMBIGUOUS`. Whitespace means spaces, tabs and
 * line breaks (`\n`, `\r\n`, `\r`); other Unicode spaces and separators are text.
 * With `join: 'paragraph'` (the default), `content` becomes one Markdown block:
 * its line breaks are written as `\n`, the blank lines at its start and the
 * whitespace at its end are removed, its own blank lines are kept, and content
 * that is only whitespace fails with `INVALID_INPUT`. The existing text keeps
 * everything up to the end of its last line with other text, trailing spaces
 * included; the line breaks and blank lines after it are replaced by one blank
 * line before the block (a file that is new or holds only whitespace becomes the
 * block), and the file ends with one `\n`. Existing `\r\n` line breaks are kept,
 * so such a file ends with mixed line breaks. With `join: 'line'`, for
 * line-oriented text such as CSV, JSONL or logs, `content` is stored as given,
 * including content that is only whitespace, after one `\n` when the existing
 * text is nonempty and does not end with a line break (`\n` or `\r`). In a batch,
 * an append by path claims its path before any read: two appends by one path, or
 * an append and a create at one path, fail with `INVALID_INPUT`; an append also
 * targets the file it resolves to, which no other operation may target.
 */
export type AppendFileRequest = {
    op: 'append';
    /** Nonempty text to add. */
    content: string;
    /** How the content joins the file: `paragraph` (default) or `line`. */
    join?: 'paragraph' | 'line' | undefined;
} & ({ fileId: string; path?: never } | { path: string; fileId?: never });

export interface DeleteFileRequest {
    op: 'delete';
    fileId: string;
    /** Delete only while the file is still this version; see `UpdateFileRequest`. An absent file is deleted already. */
    version?: string | undefined;
}
export interface DeleteFileResult {
    fileId: string;
}
export type WriteFileRequest = CreateFileRequest | UpdateFileRequest | AppendFileRequest | DeleteFileRequest;
/**
 * A created, updated, moved or appended file as a write returns it: its `list`
 * entry, without content, and the version the write stored.
 */
export type WrittenFile = FileListEntry & FileVersion;
/**
 * The result of one write operation in either embedding mode: a written file, or
 * a deletion's `{ fileId }`. Read the file for its stored text.
 */
export type WriteFileResult = WrittenFile | DeleteFileResult;

export interface CreateExternalFileRequest {
    op: 'create';
    /** Normalized to Unicode NFC (see `FileListEntry.path`). */
    path: string;
    content: readonly number[];
    metadata?: Metadata | undefined;
}

export interface UpdateExternalFileRequest {
    op: 'update';
    fileId: string;
    /** Update only while the file is still this version; see `UpdateFileRequest`. */
    version?: string | undefined;
    /** Normalized to Unicode NFC (see `FileListEntry.path`). */
    newPath?: string | undefined;
    metadata?: Metadata | undefined;
    content?: readonly number[] | undefined;
    edits?: never;
}

type FileMutation<Mode extends EmbeddingMode> = Mode extends 'external'
    ? CreateExternalFileRequest | UpdateExternalFileRequest
    : CreateFileRequest | UpdateFileRequest | AppendFileRequest;
type ViewFile<Mode extends EmbeddingMode> = (Mode extends 'external' ? FileListEntry : DriveFile) & FileVersion;
type ViewSearch<Mode extends EmbeddingMode> = Mode extends 'external' ? SearchExternalFilesRequest : SearchFilesRequest;
type ViewSearchResult<Mode extends EmbeddingMode> = Mode extends 'external' ? SearchExternalFilesResult : SearchFilesResult;

/** Create a named fork or checkpoint from a source view; omission selects main. */
export interface CreateFileRefRequest {
    at?: WritableAt | CheckpointAt | undefined;
    name: string;
}

/** Serializable identity of an existing fork or checkpoint. */
export interface FileRef<At extends ForkAt | CheckpointAt = ForkAt | CheckpointAt> {
    at: At;
}

/** A listed fork or checkpoint with its native creation time (ISO 8601). */
export interface FileRefEntry<At extends ForkAt | CheckpointAt = ForkAt | CheckpointAt> extends FileRef<At> {
    createdAt: string;
}

/**
 * One page of forks or checkpoints in LambdaDB's name order. A page can hold
 * fewer than `limit` entries while `next` is present. The listing is complete
 * only when a page has no `next`.
 */
export interface ForkList {
    forks: FileRefEntry<ForkAt>[];
    next?: { cursor: string } | undefined;
}

/** One page of checkpoints in name order; see {@link ForkList}. */
export interface CheckpointList {
    checkpoints: FileRefEntry<CheckpointAt>[];
    next?: { cursor: string } | undefined;
}

/** Start a fork or checkpoint listing with an optional page size (1–100, default 100), or continue one with its cursor. */
export type ListFileRefsRequest = { limit?: number | undefined; cursor?: never } | { cursor: string; limit?: never };

/** Select a writable view (omission selects main) and attribute the whole write call. */
export interface WriteTargetRequest {
    at?: WritableAt | undefined;
    /** The actor recorded as `createdBy` of created files and `modifiedBy` of changed files. */
    by?: FileActor | undefined;
    /** Used instead of the current time for `createdAt` and `modifiedAt`. */
    time?: Date | undefined;
}

/** Make a write a checkpointed write: the call also creates `checkpoint-<name>` and makes it the branch's latest checkpoint. */
export interface CheckpointedWriteRequest {
    checkpoint: { name: string };
}

/** A plain write: no checkpoint is created. */
interface PlainWriteRequest {
    checkpoint?: undefined;
}

/** The ordinary write result plus the checkpoint that now holds it. */
export interface CheckpointedWriteResult<Result> {
    result: Result;
    checkpoint: FileRef<CheckpointAt>;
}

export type WriteFileOperation<Mode extends EmbeddingMode = 'managed'> = FileMutation<Mode> | DeleteFileRequest;
export interface WriteFilesRequest<Operation> extends WriteTargetRequest {
    operations: Operation[];
}

/** Restore main or a fork to the contents of a checkpoint. */
export interface RollbackRequest {
    at: WritableAt;
    to: CheckpointAt;
}

export interface RollbackResult {
    at: WritableAt;
}

/** Select the branch whose latest checkpoint `describe` reports; omission selects main. */
export interface DescribeRequest {
    at?: WritableAt | undefined;
}

/** The store's configuration and the selected branch's latest checkpoint, or null when it has none. */
export type FileDriveDescription<Mode extends EmbeddingMode = 'managed'> = FileStoreDescription<Mode> & {
    latestCheckpoint: FileRef<CheckpointAt> | null;
};

/** The options `write` accepts: external-vector drives take no `beforeWrite`. */
type WriteOptionsFor<Mode extends EmbeddingMode> = Mode extends 'external'
    ? RequestOptions & { beforeWrite?: never }
    : WriteOptions;

/**
 * One store object. Each request selects its view with `at`; omission selects main.
 * State-changing calls on one branch run one at a time within this process (see
 * README "Concurrent calls"); ordering across processes and SDK copies belongs to
 * the caller.
 */
export interface FileDrive<Mode extends EmbeddingMode = 'managed'> {
    readonly name: string;
    describe(request?: DescribeRequest, options?: RequestOptions): Promise<FileDriveDescription<Mode>>;
    tree(request?: TreeRequest, options?: RequestOptions): Promise<TreeResult>;
    list(request?: ListFilesRequest, options?: RequestOptions): Promise<ListFilesResult>;
    read(request: Mode extends 'external' ? never : ReadFileRangeRequest, options?: RequestOptions): Promise<FileReadPage | null>;
    read(request: ReadFileRequest, options?: RequestOptions): Promise<ViewFile<Mode> | null>;
    read(request: ReadFilesRequest, options?: RequestOptions): Promise<ViewFile<Mode>[]>;
    search(request: ViewSearch<Mode>, options?: RequestOptions): Promise<ViewSearchResult<Mode>>;
    readonly findText: Mode extends 'external' ? undefined
        : (request: FindTextRequest, options?: RequestOptions) => Promise<FindTextResult>;
    fork(request: CreateFileRefRequest, options?: RequestOptions): Promise<FileRef<ForkAt>>;
    checkpoint(request: CreateFileRefRequest, options?: RequestOptions): Promise<FileRef<CheckpointAt>>;
    listForks(request?: ListFileRefsRequest, options?: RequestOptions): Promise<ForkList>;
    listCheckpoints(request?: ListFileRefsRequest, options?: RequestOptions): Promise<CheckpointList>;
    deleteFork(request: { at: ForkAt }, options?: RequestOptions): Promise<FileRef<ForkAt>>;
    deleteCheckpoint(request: { at: CheckpointAt }, options?: RequestOptions): Promise<FileRef<CheckpointAt>>;
    write(request: WriteTargetRequest & FileMutation<Mode> & CheckpointedWriteRequest, options?: WriteOptionsFor<Mode>): Promise<CheckpointedWriteResult<WrittenFile>>;
    write(request: WriteTargetRequest & DeleteFileRequest & CheckpointedWriteRequest, options?: WriteOptionsFor<Mode>): Promise<CheckpointedWriteResult<DeleteFileResult>>;
    write(request: WriteTargetRequest & WriteFileOperation<Mode> & CheckpointedWriteRequest, options?: WriteOptionsFor<Mode>): Promise<CheckpointedWriteResult<WriteFileResult>>;
    write(request: WriteFilesRequest<FileMutation<Mode>> & CheckpointedWriteRequest, options?: WriteOptionsFor<Mode>): Promise<CheckpointedWriteResult<WrittenFile[]>>;
    write(request: WriteFilesRequest<WriteFileOperation<Mode>> & CheckpointedWriteRequest, options?: WriteOptionsFor<Mode>): Promise<CheckpointedWriteResult<WriteFileResult[]>>;
    write(request: WriteTargetRequest & FileMutation<Mode> & PlainWriteRequest, options?: WriteOptionsFor<Mode>): Promise<WrittenFile>;
    write(request: WriteTargetRequest & DeleteFileRequest & PlainWriteRequest, options?: WriteOptionsFor<Mode>): Promise<DeleteFileResult>;
    write(request: WriteTargetRequest & WriteFileOperation<Mode> & PlainWriteRequest, options?: WriteOptionsFor<Mode>): Promise<WriteFileResult>;
    write(request: WriteFilesRequest<FileMutation<Mode>> & PlainWriteRequest, options?: WriteOptionsFor<Mode>): Promise<WrittenFile[]>;
    write(request: WriteFilesRequest<WriteFileOperation<Mode>> & PlainWriteRequest, options?: WriteOptionsFor<Mode>): Promise<WriteFileResult[]>;
    rollback(request: RollbackRequest, options?: RequestOptions): Promise<RollbackResult>;
}

export type MetadataType = 'string' | 'number' | 'boolean' | 'datetime';
export type Metadata = Record<string, string | number | boolean>;
export type MetadataSchema = Record<string, { type: MetadataType; description?: string | undefined }>;

export interface ExternalEmbedding {
    mode: 'external';
    dimensions: number;
    similarity: 'cosine';
    identity: string;
}

type StoreOptions = ConnectionOptions & {
    labels?: Record<string, string> | undefined;
    metadataSchema?: MetadataSchema | undefined;
};

export type CreateFileStoreOptions = StoreOptions & {
    embedding?: { mode: 'managed' } | undefined;
    /**
     * LambdaDB text analyzers of the text index on each chunk's embedded text (default `['standard']`). Keyword and
     * hybrid search, hybrid being the `search` file tool's default mode, match terms through them; they cannot be changed
     * after the store is created.
     */
    textSearch?: { analyzers: string[] } | undefined;
    chunking?: ChunkingOptions | undefined;
    chunker?: DoclingChunker | undefined;
};

export type CreateExternalFileStoreOptions = StoreOptions & {
    embedding: ExternalEmbedding;
    textSearch?: never;
    chunking?: never;
    chunker?: never;
};

interface StoreDescription {
    name: string;
    labels: Record<string, string>;
    metadataSchema: MetadataSchema;
}

export type FileStoreDescription<Mode extends EmbeddingMode = 'managed'> = StoreDescription & (
    Mode extends 'external' ? { embedding: ExternalEmbedding; textSearch?: never } : {
        chunking: ChunkingOptions;
        textSearch: { analyzers: string[] };
        embedding: {
            mode: 'managed';
            provider: 'openai';
            model: 'text-embedding-3-small';
            dimensions: 1536;
            similarity: 'cosine';
        };
    }
);

export type FileFilter =
    | { and: FileFilter[]; or?: never }
    | { or: FileFilter[]; and?: never }
    | { field: `metadata.${string}`; op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'; value: string | number | boolean }
    | { field: `metadata.${string}`; op: 'in'; value: (string | number | boolean)[] }
    | { field: `metadata.${string}`; op: 'exists'; value: boolean };

interface SearchOptions extends FileAtRequest {
    limit?: number | undefined;
    filter?: FileFilter | undefined;
    /**
     * Search only files whose path starts with this case-sensitive absolute path
     * prefix, validated like `list`'s prefix and normalized to Unicode NFC (see
     * `FileListEntry.path`). Omitted or `/` searches the whole view.
     */
    prefix?: string | undefined;
}

export interface SearchExternalFilesRequest extends SearchOptions {
    query: readonly number[];
}

export interface SearchExternalFilesResult {
    hits: FileListEntry[];
    reranked: false;
}

export interface SearchFilesRequest extends SearchOptions {
    /** Natural-language retrieval intent, or focused terms for keyword matching. */
    query: string;
    /** Candidate retrieval method. Defaults to semantic; never switches automatically. */
    mode?: 'semantic' | 'keyword' | 'hybrid' | undefined;
    /** Overrides embedding and enabled reranking input. Keyword mode requires reranking to use it. */
    embeddingQuery?: string | undefined;
    /** Independently rerank retrieved candidates in any mode. Defaults to false. */
    rerank?: boolean | {
        fields?: string[] | undefined;
        onFailure?: 'error' | 'returnOriginal' | undefined;
    } | undefined;
}

export interface FileSearchHit extends DriveFile {
    /** Verified UTF-16 offsets into the file's original text. */
    range?: { start: number; end: number } | undefined;
}
export interface SearchFilesResult {
    hits: FileSearchHit[];
    reranked: boolean;
}

export type FindTextRequest = FileAtRequest & ({
    query: string;
    /** Normalized to Unicode NFC (see `FileListEntry.path`). */
    prefix?: string | undefined;
    filter?: FileFilter | undefined;
    limit?: number | undefined;
    cursor?: never;
} | {
    cursor: string;
    query?: never;
    prefix?: never;
    filter?: never;
    limit?: never;
});

export interface FileTextHit extends DriveFile {
    /**
     * Verified half-open UTF-16 offsets into the file's original text, and the
     * one-based inclusive lines of its first and last units, numbered like ranged
     * `read`. Pass the lines to `read` to retrieve the lines containing the match.
     */
    range: { startLine: number; endLine: number; start: number; end: number };
    /** An original text excerpt containing the match, with its own UTF-16 offsets. */
    context: { content: string; range: { start: number; end: number } };
}

export interface FindTextResult {
    hits: FileTextHit[];
    consistency: 'snapshot' | 'live';
    /** Forward unchanged even when the current page has no hits. */
    next?: FileCursorRequest | undefined;
}
