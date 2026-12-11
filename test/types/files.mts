import type { AppendFileRequest, CheckpointedWriteResult, FileReadPage, FileVersion, LambdaDBClient, LatestAt, RollbackResult, WritableAt, WrittenFile } from '@functional-systems/memdrive';
import { create, open, type DriveFile, type FileListEntry, type WriteFileResult, type FileActor, type FileAt, type ForkAt, type CheckpointAt, type FileFilter, type FindTextResult, type DeleteFileResult,
    type SearchFilesResult, type ListFilesResult, type TreeFolder, type TreeRequest, type TreeResult, type FileDrive, type OpenFileStoreOptions, type FileRef,
    type PlannedFileContent, type PlannedFileWrite, type WriteOptions } from '@functional-systems/memdrive';

export async function nativeRollbackConsumer(client: LambdaDBClient) {
    const { headSnapshot } = await client.collection('workspace').branches.rollback('main', { tag: 'checkpoint-saved' });
    // @ts-expect-error A rollback to an unpublished tag can return a null snapshot head.
    void headSnapshot.snapshotId;
    const snapshotId: string | undefined = headSnapshot?.snapshotId;
    return snapshotId;
}

export async function fileConsumer(client: LambdaDBClient, options: OpenFileStoreOptions) {
    const drive: FileDrive = await create({ client, name: 'workspace', metadataSchema: { topic: { type: 'string' } } });
    const { at }: FileRef<ForkAt> = await drive.fork({ name: 'research' });
    const optionsForWrite: WriteOptions = { beforeWrite(files) {
        const file: PlannedFileWrite | undefined = files[0];
        const next: PlannedFileContent | null | undefined = file?.after;
        const version: string | null | undefined = next?.version;
        void version;
    } };
    // @ts-expect-error open selects no embedding mode.
    await open({ client, name: 'workspace', mode: 'managed' });
    // @ts-expect-error create configures no embedding.
    await create({ client, name: 'workspace', embedding: { mode: 'managed' } });
    const created = await drive.write({ at, op: 'create', path: '/notes/context.md', content: '' }, optionsForWrite);
    // @ts-expect-error Write results identify files without content; read the file for its text.
    void created.content;
    // @ts-expect-error A write result is not a whole file.
    const whole: DriveFile = await drive.write({ at, op: 'create', path: '/notes/whole.md', content: '' });
    void whole;
    const reopened: FileDrive = await open({ client, name: 'workspace' });
    const file: DriveFile | null = await reopened.read({ at, fileId: created.fileId });
    const stored: string | undefined = file?.content;
    void stored;
    const published: DriveFile | null = await reopened.read({ fileId: created.fileId });
    const batch = await reopened.write({ at, operations: [{ op: 'create', path: '/batch.txt', content: 'Batch' }] });
    // @ts-expect-error Batch results identify files without content.
    void batch[0]?.content;
    await reopened.read({ at, paths: batch.map(item => item.path) });
    const update: FileListEntry = await reopened.write({ at, op: 'update', fileId: created.fileId, newPath: '/renamed.md',
        edits: [{ oldText: 'before', newText: 'after' }] });
    const deleted: DeleteFileResult = await reopened.write({ at, op: 'delete', fileId: update.fileId });
    const mixed = await reopened.write({ at, operations: [{ op: 'update', fileId: deleted.fileId, content: '' }, { op: 'delete', fileId: deleted.fileId }] });
    const mixedResults: WriteFileResult[] = mixed;
    const written = mixed[0];
    if (written && 'path' in written) {
        // @ts-expect-error A written file in a batch with deletions has no content either.
        void written.content;
    }
    void mixedResults;
    // @ts-expect-error Choose a full replacement or exact edits.
    await reopened.write({ at, op: 'update', fileId: update.fileId, content: '', edits: [] });
    // Append adds text by path, creating a missing file, or by fileId; the result identifies the file without content.
    const appended: FileListEntry = await reopened.write({ at, op: 'append', path: '/log.md', content: 'Entry.' });
    const appendedBatch: FileListEntry[] = await reopened.write({ at, operations: [{ op: 'append', fileId: appended.fileId, content: 'Entry.' }] });
    const appendSaved = await reopened.write({ op: 'append', path: '/log.md', content: 'Entry.', checkpoint: { name: 'turn-0' } });
    // @ts-expect-error A checkpointed write result identifies the file without content.
    void appendSaved.result.content;
    const appendRequest: AppendFileRequest = { op: 'append', fileId: appendSaved.result.fileId, content: 'Another entry.' };
    const entries: FileListEntry[] = [created, ...batch, appendSaved.result, ...appendedBatch];
    void entries;
    await reopened.write({ operations: [appendRequest, { op: 'delete', fileId: appended.fileId }] });
    // @ts-expect-error Append takes exactly one of path or fileId.
    await reopened.write({ op: 'append', path: '/log.md', fileId: appended.fileId, content: 'Entry.' });
    await reopened.write({ op: 'append', path: '/log.md', content: 'Entry.', join: 'paragraph' });
    await reopened.write({ op: 'append', path: '/rows.csv', content: 'a,1\n', join: 'line' });
    // @ts-expect-error An append joins by line or by paragraph.
    await reopened.write({ op: 'append', path: '/log.md', content: 'Entry.', join: 'section' });
    // @ts-expect-error Append takes path or fileId.
    await reopened.write({ op: 'append', content: 'Entry.' });
    // @ts-expect-error Append does not move files or change metadata.
    await reopened.write({ op: 'append', fileId: appended.fileId, content: 'Entry.', newPath: '/moved.md' });
    // Whole reads and write results carry the stored version; update and delete accept it, append and create do not.
    const version: string = created.version;
    const read: (DriveFile & FileVersion) | null = await reopened.read({ at, fileId: created.fileId });
    const readVersions: string[] = (await reopened.read({ at, paths: ['/a.md'] })).map(item => item.version);
    const range = await reopened.read({ at, fileId: created.fileId, maxChars: 100 });
    // @ts-expect-error A range page carries no version.
    void range?.version;
    const rangePage: FileReadPage | null = range;
    const rewritten: WrittenFile = await reopened.write({ at, op: 'update', fileId: created.fileId, version, content: 'x' });
    await reopened.write({ at, operations: [{ op: 'update', fileId: rewritten.fileId, version: rewritten.version, edits: [{ oldText: 'x', newText: 'y' }] },
        { op: 'delete', fileId: created.fileId, version }] });
    // @ts-expect-error Append is read-free and takes no version.
    await reopened.write({ op: 'append', fileId: created.fileId, version, content: 'Entry.' });
    // @ts-expect-error Create takes no version.
    await reopened.write({ op: 'create', path: '/v.md', version, content: '' });
    // @ts-expect-error Listings carry no version.
    void (await reopened.list({ at })).files[0]?.version;
    void read; void readVersions; void rangePage;
    // Create or update sets readOnly; reads and listings show it as true or absent; overrideReadOnly is a write option.
    const shipped = await reopened.write({ op: 'create', path: '/shipped.md', content: 'Shipped.', readOnly: true });
    const shippedReadOnly: true | undefined = shipped.readOnly;
    const listedReadOnly: true | undefined = (await reopened.list()).files[0]?.readOnly;
    const readReadOnly: true | undefined = (await reopened.read({ fileId: shipped.fileId }))?.readOnly;
    await reopened.write({ op: 'update', fileId: shipped.fileId, readOnly: false }, { overrideReadOnly: true });
    await reopened.write({ op: 'delete', fileId: shipped.fileId }, { overrideReadOnly: true, beforeWrite() {} });
    // @ts-expect-error An append keeps the file's read-only attribute.
    await reopened.write({ op: 'append', fileId: shipped.fileId, content: 'Entry.', readOnly: true });
    // @ts-expect-error overrideReadOnly is an option of the call, not of an operation.
    await reopened.write({ op: 'delete', fileId: shipped.fileId, overrideReadOnly: true });
    // @ts-expect-error Reads take only signal.
    await reopened.read({ fileId: shipped.fileId }, { overrideReadOnly: true });
    void shippedReadOnly; void listedReadOnly; void readReadOnly;
    // Omitted at writes to main.
    const onMain: FileListEntry = await reopened.write({ op: 'create', path: '/main.md', content: '' });
    await reopened.write({ at: { kind: 'main' }, operations: [{ op: 'delete', fileId: onMain.fileId }] });
    // @ts-expect-error Checkpoints are read-only.
    await reopened.write({ at: { kind: 'checkpoint', name: 'saved' }, op: 'delete', fileId: created.fileId });
    // A checkpointed write returns the ordinary result and its checkpoint.
    const saved: CheckpointedWriteResult<FileListEntry> = await reopened.write({ op: 'create', path: '/turn.md', content: '', checkpoint: { name: 'turn-1' } });
    const savedAt: CheckpointAt = saved.checkpoint.at;
    const savedBatch: CheckpointedWriteResult<(FileListEntry | DeleteFileResult)[]> = await reopened.write({ at,
        operations: [{ op: 'delete', fileId: saved.result.fileId }], checkpoint: { name: 'turn-2' } });
    void savedAt; void savedBatch;
    // @ts-expect-error A checkpoint is named by an object.
    await reopened.write({ op: 'create', path: '/turn.md', content: '', checkpoint: 'turn-3' });
    // Every request form names the call's actor and time; results carry the attribution.
    const by: FileActor = { user: 'user-1', agent: 'planner' };
    const authored: FileListEntry = await reopened.write({ op: 'create', path: '/authored.md', content: '', by, time: new Date() });
    const createdAt: string = authored.createdAt;
    const createdBy: FileActor | undefined = authored.createdBy;
    const modifiedBy: FileActor | undefined = authored.modifiedBy;
    void createdAt; void createdBy; void modifiedBy;
    await reopened.write({ at, by: { agent: 'reviewer' }, time: new Date(), operations: [{ op: 'delete', fileId: authored.fileId }] });
    await reopened.write({ by, time: new Date(), operations: [{ op: 'delete', fileId: authored.fileId }], checkpoint: { name: 'turn-4' } });
    const savedFiles = await reopened.write({ operations: [{ op: 'create', path: '/turn-5.md', content: '' }, { op: 'update', fileId: authored.fileId, content: 'x' }],
        checkpoint: { name: 'turn-5' } });
    // @ts-expect-error A checkpointed batch of creates and updates returns files without content.
    void savedFiles.result[0]?.content;
    // @ts-expect-error Operations of a batch take no actor; by applies to the whole call.
    await reopened.write({ operations: [{ op: 'delete', fileId: authored.fileId, by }] });
    // @ts-expect-error An actor names a user or an agent.
    await reopened.write({ op: 'delete', fileId: authored.fileId, by: { role: 'admin' } });
    // @ts-expect-error An actor names at least one of a user and an agent.
    await reopened.write({ op: 'delete', fileId: authored.fileId, by: {} });
    const agentOnly: FileActor = { agent: 'reviewer' };
    void agentOnly;
    // @ts-expect-error time is a Date.
    await reopened.write({ op: 'delete', fileId: authored.fileId, time: '2026-01-01T00:00:00.000Z' });
    const listedAuthor: FileActor | undefined = (await reopened.list()).files[0]?.modifiedBy;
    void listedAuthor;
    // @ts-expect-error Batches are an operations array with at, not a bare array.
    await reopened.write([{ op: 'create', path: '/batch.txt', content: 'Batch' }]);
    const listed: ListFilesResult = await reopened.list({ at, prefix: '/notes/', delimiter: '/', limit: 2 });
    if (listed.next) {
        const nextAt: FileAt = listed.next.at;
        await reopened.list(listed.next);
        void nextAt;
    }
    await reopened.list({ cursor: 'opaque' });
    // @ts-expect-error A continuation inherits its original options.
    await reopened.list({ at, cursor: 'opaque', prefix: '/other/' });
    // @ts-expect-error Listing returns file metadata without original content.
    listed.files[0]?.content;
    // @ts-expect-error Continuations are returned as next, not a bare cursor.
    listed.cursor;
    // @ts-expect-error Listings are path-ordered and consistent on branches; there is no consistency marker.
    listed.consistency;
    const treeRequest: TreeRequest = { at, prefix: '/notes/' };
    const tree: TreeResult = await reopened.tree(treeRequest);
    const folder: TreeFolder | undefined = tree.folders[0];
    const counted: number = tree.fileCount + (folder?.fileCount ?? 0);
    const truncated: boolean = tree.truncated;
    void counted; void truncated;
    await reopened.tree();
    await reopened.tree({ at: { kind: 'checkpoint', name: 'saved' } });
    // @ts-expect-error A tree is one call; it has no limit or cursor.
    await reopened.tree({ prefix: '/', limit: 10 });
    // @ts-expect-error A tree folder carries no files.
    folder?.files;
    const ranked: SearchFilesResult = await reopened.search({ at, query: 'Task context', filter: topicFilter, rerank: { onFailure: 'returnOriginal' } });
    ranked.hits[0]?.range?.start;
    for (const mode of ['semantic', 'keyword', 'hybrid'] as const) {
        await reopened.search({ query: 'checkpoint', mode });
        await reopened.search({ at, query: 'checkpoint', mode, rerank: true, embeddingQuery: 'preserve work' });
    }
    // @ts-expect-error Search modes are explicit; there is no automatic routing mode.
    await reopened.search({ query: 'checkpoint', mode: 'auto' });
    await reopened.search({ at, query: 'checkpoint', mode: 'hybrid', prefix: '/notes/' });
    // @ts-expect-error A search prefix is a path string.
    await reopened.search({ query: 'checkpoint', prefix: ['/notes/'] });
    const exact: FindTextResult = await reopened.findText({ at, query: 'Task context', prefix: '/notes/', filter: topicFilter });
    exact.hits[0]?.context.range.start;
    const hit = exact.hits[0];
    if (hit) {
        // Hit lines feed a bounded read of the lines containing the match.
        const { startLine, endLine }: { startLine: number; endLine: number } = hit.range;
        await reopened.read({ at, fileId: hit.fileId, startLine, endLine });
        // @ts-expect-error Context excerpts keep offsets only.
        hit.context.range.startLine;
    }
    if (exact.next) await reopened.findText(exact.next);
    // @ts-expect-error A continuation inherits its original options.
    await reopened.findText({ cursor: 'opaque', filter: topicFilter });
    // @ts-expect-error Merge, diff, status, history and configure are removed.
    await reopened.merge({ at, summary: 'Save the research' });
    // @ts-expect-error Merge, diff, status, history and configure are removed.
    await reopened.diff({ at });
    // @ts-expect-error Merge, diff, status, history and configure are removed.
    await reopened.status();
    // @ts-expect-error Merge, diff, status, history and configure are removed.
    await reopened.history();
    // @ts-expect-error Merge, diff, status, history and configure are removed.
    await reopened.configure({ retentionInDays: 7 });
    // @ts-expect-error Retention is not an SDK option.
    await create({ client, name: 'workspace', retentionInDays: 7 });
    // @ts-expect-error Refs are created from the current state of a view; there is no version.
    await drive.fork({ name: 'past', version: 'v1' });
    // @ts-expect-error Views are selected per request, not when opening.
    await open({ client, name: 'workspace', at: { kind: 'fork', name: 'research' } });
    const checkpoint: FileRef<CheckpointAt> = await reopened.checkpoint({ at, name: 'saved' });
    await reopened.read({ at: checkpoint.at, fileId: created.fileId });
    await reopened.findText({ at: checkpoint.at, query: 'saved' });
    await drive.findText({ query: 'saved' });
    await drive.fork({ at: checkpoint.at, name: 'from-saved' });
    await drive.fork({ at, name: 'nested' });
    // @ts-expect-error A view is identified by one kind.
    await drive.read({ at: { kind: 'fork', fork: 'research' }, fileId: created.fileId });
    const restored: RollbackResult = await drive.rollback({ at, to: checkpoint.at }, { signal: new AbortController().signal });
    const restoredAt: WritableAt = restored.at;
    await drive.rollback({ at: { kind: 'main' }, to: checkpoint.at });
    // @ts-expect-error Rollback requires an explicit target.
    await drive.rollback({ to: checkpoint.at });
    // @ts-expect-error A checkpoint cannot be rolled back.
    await drive.rollback({ at: checkpoint.at, to: checkpoint.at });
    // @ts-expect-error Rollback restores from a checkpoint only.
    await drive.rollback({ at, to: { kind: 'main' } });
    // The latest checkpoint of main or a fork is a read-only view; its results and continuations name it.
    const latest: LatestAt = { kind: 'latest' };
    const latestOfFork: FileAt = { kind: 'latest', fork: 'research' };
    const latestFile: (DriveFile & FileVersion) | null = await drive.read({ at: latest, fileId: created.fileId });
    const latestPage: FileReadPage | null = await drive.read({ at: latestOfFork, fileId: created.fileId, maxChars: 100 });
    const latestList = await drive.list({ at: latest });
    if (latestList.next) await drive.list(latestList.next);
    await drive.search({ at: latest, query: 'saved' });
    await drive.findText({ at: latestOfFork, query: 'saved' });
    await drive.tree({ at: latest });
    void latestFile; void latestPage;
    // @ts-expect-error A latest view is read-only.
    await drive.write({ at: latest, op: 'create', path: '/x.md', content: '' });
    // @ts-expect-error A latest view is not a fork or checkpoint source.
    await drive.fork({ at: latest, name: 'copy' });
    // @ts-expect-error A latest view is not a checkpoint source either.
    await drive.checkpoint({ at: latestOfFork, name: 'copy' });
    // @ts-expect-error Rollback restores main or a fork.
    await drive.rollback({ at: latest, to: checkpoint.at });
    // @ts-expect-error describe reports the latest checkpoint of main or a fork.
    await drive.describe({ at: latest });
    // @ts-expect-error A latest view names its fork with fork.
    await drive.read({ at: { kind: 'latest', name: 'research' }, fileId: created.fileId });
    const selected: FileDrive = await open(options);
    // @ts-expect-error Path and ID selectors are mutually exclusive.
    await selected.read({ fileId: created.fileId, path: created.path });
    // @ts-expect-error View handles are removed.
    selected.at;
    return { file, published, restoredAt };
}

const topicFilter: FileFilter = { field: 'metadata.topic', op: 'eq', value: 'local' };

// @ts-expect-error The embedding mode type is removed.
export type RemovedEmbeddingMode = import('@functional-systems/memdrive').EmbeddingMode;
// @ts-expect-error Stores take no caller-supplied embedding.
export type RemovedExternalEmbedding = import('@functional-systems/memdrive').ExternalEmbedding;
// @ts-expect-error Stores take no caller-supplied embedding.
export type RemovedExternalStoreOptions = import('@functional-systems/memdrive').CreateExternalFileStoreOptions;
// @ts-expect-error File content is text.
export type RemovedExternalCreate = import('@functional-systems/memdrive').CreateExternalFileRequest;
// @ts-expect-error File content is text.
export type RemovedExternalUpdate = import('@functional-systems/memdrive').UpdateExternalFileRequest;
// @ts-expect-error Search queries are text.
export type RemovedExternalSearch = import('@functional-systems/memdrive').SearchExternalFilesRequest;
// @ts-expect-error Search queries are text.
export type RemovedExternalSearchResult = import('@functional-systems/memdrive').SearchExternalFilesResult;
// @ts-expect-error A drive has no embedding mode parameter.
export type RemovedDriveMode = FileDrive<'managed'>;
