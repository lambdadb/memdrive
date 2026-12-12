import { resolvedChunking, type TextChunker } from './text-chunks.js';
import { isObject, keysOnly, metadataValues } from './config.js';
import { MemDriveError, requireInput } from './errors.js';
import { validFileId, validPath, validText, normalizedPath, requirePath, decodeFile, fileOriginal, fileRecords, metadataKey, updatedFields,
    type WriteChange } from './records.js';
import type { AppendFileRequest, DeleteFileRequest, MetadataSchema, TextEdit, UpdateFileRequest } from './types.js';

type EditRequest = UpdateFileRequest | DeleteFileRequest;
type AppendJoin = NonNullable<AppendFileRequest['join']>;
/** A validated append: its join resolved and, for a paragraph, its content as the block it adds. */
type ParsedAppend = AppendFileRequest & { join: AppendJoin };
type AppendById = Extract<ParsedAppend, { fileId: string }>;

/** Validate an update, delete or append; an append by path is resolved by the writer. */
export function editRequest(request: unknown, schema: MetadataSchema): EditRequest | ParsedAppend {
    if (isObject(request) && request.op === 'append') {
        requireInput(keysOnly(request, ['op', 'fileId', 'path', 'content', 'join']) && (request.fileId === undefined) !== (request.path === undefined),
            'Append requires exactly one of fileId or path, and content.');
        requireInput(request.fileId === undefined || validFileId(request.fileId), 'Provide a fileId returned by MemDrive.');
        const path = request.path === undefined ? undefined : requirePath(request.path);
        requireInput(request.join === undefined || request.join === 'paragraph' || request.join === 'line', 'Append join must be paragraph or line.');
        requireInput(validText(request.content) && request.content.length > 0, 'Append requires nonempty UTF-8 content.');
        const join: AppendJoin = request.join ?? 'paragraph';
        const content = join === 'paragraph' ? paragraphBlock(request.content) : request.content;
        requireInput(content.length > 0, 'Append content must contain text other than spaces, tabs and line breaks.');
        return request.fileId === undefined ? { op: 'append', path: path as string, content, join }
            : { op: 'append', fileId: request.fileId, content, join };
    }
    requireInput(keysOnly(request, ['op', 'fileId', 'version', 'newPath', 'metadata', 'content', 'edits', 'readOnly']) && validFileId(request.fileId),
        'Update and delete require a fileId returned by MemDrive.');
    // A version is a stored revision: a random UUID like a fileId.
    requireInput(request.version === undefined || validFileId(request.version), 'Provide a version returned by a read or write.');
    const version = request.version === undefined ? {} : { version: request.version };
    if (request.op === 'delete') {
        requireInput(keysOnly(request, ['op', 'fileId', 'version']), 'Delete accepts only a fileId and a version.');
        return { op: 'delete', fileId: request.fileId, ...version };
    }
    const newPath = normalizedPath(request.newPath);
    requireInput(request.op === 'update' && (newPath === undefined || validPath(newPath)), 'Update requires a valid file path.');
    const base = { op: 'update' as const, fileId: request.fileId, ...version, ...(newPath === undefined ? {} : { newPath }) };
    requireInput((request.content === undefined || validText(request.content))
        && !(request.edits !== undefined && request.content !== undefined)
        && [request.newPath, request.content, request.edits, request.metadata, request.readOnly].some(value => value !== undefined),
    'Update requires a valid path, metadata or exactly one content replacement or edits array.');
    const metadata = metadataValues(request.metadata, schema);
    requireInput(request.readOnly === undefined || typeof request.readOnly === 'boolean', 'readOnly must be a boolean.');
    const textBase = { ...base, ...(request.metadata === undefined ? {} : { metadata: metadata ?? {} }),
        ...(request.readOnly === undefined ? {} : { readOnly: request.readOnly }) };
    if (request.edits === undefined) return { ...textBase, ...(request.content === undefined ? {} : { content: request.content }) };
    requireInput(Array.isArray(request.edits) && request.edits.length > 0, 'Edits require a nonempty array.');
    const edits: TextEdit[] = [...request.edits].map(edit => {
        requireInput(keysOnly(edit, ['oldText', 'newText']) && validText(edit.oldText) && edit.oldText.length > 0 && validText(edit.newText),
            'An edit requires nonempty oldText and UTF-8 newText.');
        return { oldText: edit.oldText, newText: edit.newText };
    });
    requireInput(new Set(edits.map(edit => edit.oldText)).size === edits.length, 'Edits must specify distinct oldText values.');
    return { ...textBase, edits };
}

function replaceExact(source: string, edits: TextEdit[]): string {
    const spans = edits.map(({ oldText, newText }, index) => {
        const start = source.indexOf(oldText);
        if (start < 0 || source.indexOf(oldText, start + 1) >= 0)
            throw new MemDriveError('EDIT_CONFLICT', 'Each oldText must match exactly once in the file\'s current text.', { details: { editIndex: index } });
        return { start, end: start + oldText.length, newText };
    }).sort((a, b) => a.start - b.start);
    const text: string[] = [];
    let from = 0;
    for (const span of spans) {
        if (span.start < from) throw new MemDriveError('EDIT_CONFLICT', 'Exact edits overlap in the file\'s current text.');
        text.push(source.slice(from, span.start), span.newText);
        from = span.end;
    }
    text.push(source.slice(from));
    return text.join('');
}

// Whitespace for appends: spaces, tabs and line breaks. Other Unicode spaces and separators are text.
const space = (char: string | undefined) => char === ' ' || char === '\t';
const whitespace = (char: string | undefined) => space(char) || char === '\n' || char === '\r';
/** The end of `text` without the spaces, tabs and line breaks at its end, not before `start`: a linear scan. */
export function textEnd(text: string, start = 0) {
    let end = text.length;
    while (end > start && whitespace(text[end - 1])) end--;
    return end;
}

/**
 * Content as the block a paragraph append adds: line breaks as `\n`, without the blank lines at its start (lines of
 * only spaces and tabs) and the whitespace at its end. Empty when the content is only whitespace. Linear scans.
 */
function paragraphBlock(content: string) {
    const text = content.replace(/\r\n?/g, '\n');
    let start = 0;
    for (let at = 0; ; at++) {
        if (text[at] === '\n') start = at + 1;
        else if (!space(text[at])) break;
    }
    return text.slice(start, textEnd(text, start));
}

/**
 * The text of a file after an append; `existing` is empty for a file the append creates. By paragraph, the existing
 * text keeps everything up to the end of its last line with text other than whitespace, trailing spaces of that line
 * included; the line breaks and blank lines after it are replaced by one blank line, and the block ends with one `\n`.
 * Existing text that is only whitespace is replaced. By line, one `\n` separates the content from existing text that
 * is nonempty and does not end with a line break; like ranged reads and findText, `\n`, `\r\n` and a lone `\r` end a line.
 */
export function appended(existing: string, content: string, join: AppendJoin) {
    if (join === 'line') return existing === '' || /[\n\r]$/.test(existing) ? existing + content : `${existing}\n${content}`;
    let end = textEnd(existing);
    if (end === 0) return `${content}\n`;
    while (space(existing[end])) end++;
    return `${existing.slice(0, end)}\n\n${content}\n`;
}

/**
 * Plan an update, delete or append of the file whose stored original is `doc`. A read-only file fails with
 * `FILE_READ_ONLY` before its version is compared, unless `overrideReadOnly` is set.
 */
export async function planEdit(edit: EditRequest | AppendById, doc: Record<string, unknown> | undefined, change: WriteChange,
    schema: MetadataSchema, chunker: TextChunker, { signal, overrideReadOnly }: { signal?: AbortSignal | undefined; overrideReadOnly?: boolean | undefined } = {}) {
    const { fileId } = edit;
    const current = doc?.kind === 'file' ? decodeFile(doc, schema) : undefined;
    if (current?.readOnly && !overrideReadOnly)
        throw new MemDriveError('FILE_READ_ONLY', 'The file is read-only and cannot be changed or deleted.', { details: { fileId, path: current.path } });
    // An absent file has no version to compare: deleting it succeeds and updating it fails as without one.
    if (current && edit.op !== 'append' && edit.version !== undefined && edit.version !== doc?.revision)
        throw new MemDriveError('FILE_CHANGED', edit.op === 'delete' ? 'The file changed after the version you read. Read it again and decide again whether to delete it.'
            : 'The file changed after the version you read. Read it again and apply your change to its current content.', { details: { fileId, path: current.path } });
    // Deleting an absent file still removes any chunks left by an interrupted write or delete.
    if (edit.op === 'delete') return { op: 'delete' as const, fileId, path: current?.path, removeOriginal: !!current };
    if (!current) throw new MemDriveError('FILE_NOT_FOUND', 'No current file with this ID exists in this view.', { details: { fileId } });
    // An append is an update that replaces the content with the appended text.
    const request: UpdateFileRequest = edit.op === 'append'
        ? { op: 'update', fileId, content: appended(current.content, edit.content, edit.join) } : edit;
    const path = request.newPath ?? current.path;
    const metadata = request.metadata === undefined ? current.metadata : metadataValues(request.metadata, schema);
    const readOnly = request.readOnly ?? current.readOnly === true;
    const settings = { path, ...(metadata === undefined ? {} : { metadata }), ...(readOnly ? { readOnly: true as const } : {}) };
    const revision = globalThis.crypto.randomUUID();
    const content = request.edits ? replaceExact(current.content, request.edits)
        : request.content ?? current.content;
    const generationValue = doc?.generation;
    if (generationValue !== undefined && !validFileId(generationValue))
        throw new MemDriveError('INVALID_RESULT', 'Read returned invalid file generation data.');
    const replace = content !== current.content || JSON.stringify(metadataKey(metadata)) !== JSON.stringify(metadataKey(current.metadata));
    // Chunks do not carry the read-only attribute, so changing only it patches the original like a move.
    const newReadOnly = readOnly !== (current.readOnly === true);
    const generation = replace ? revision : generationValue;
    const { fields, newModifier } = updatedFields(current, change, replace || path !== current.path || newReadOnly);
    const file = { ...fields, ...settings, content };
    const tracking = { revision, generation, chunking: resolvedChunking(doc?.chunking) };
    const base = { op: 'update' as const, file, generation };
    return replace
        ? { ...base, moveOnly: false as const, records: await fileRecords(file, tracking, chunker, { signal }) }
        : { ...base, moveOnly: true as const, newModifier, newReadOnly, original: fileOriginal(file, tracking) };
}
