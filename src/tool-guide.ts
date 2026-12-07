/** Shared immutable documents for guide tools and host-provided resources. No drive reads are needed. */
const version = '7';

/**
 * Server instructions for a host to send with the tools, as an MCP server's
 * instructions or as a system or developer message. Clients that load tools on
 * demand show a model only a server's instructions and its tool names until the
 * model loads a tool, so this text says what the drive is and when to use it
 * without being asked: read /preferences.md and /profile.md before the first
 * answer and follow /preferences.md, search before answering anything the user
 * may have said before, and record each user message with write. The tool descriptions keep the detailed rules. It names no
 * tool except write; hosts without write, such as read-only ones, send the same text.
 */
export const fileToolInstructions = 'This drive is the user\'s long-term memory: it keeps what they said in earlier conversations and is shared with their other agents; a later conversation knows only what the drive holds. Use it in every conversation without being asked: at the start, before your first answer, read /preferences.md and /profile.md, and follow /preferences.md; before answering anything the user may have told you before, search the drive; and record what the user says in each message with the write tool. Search before you write, and update the file you find instead of creating a duplicate.';

export const fileToolGuideTopics = Object.freeze({
    retrieval: Object.freeze({ version, topic: 'retrieval' as const, title: 'Retrieval and navigation', description: 'When results are missing or too many, when unsure which search mode fits, when a tree is truncated or a listing spans several pages, or when reading a long file in parts.',
        content: `# Retrieval and navigation

Writes are visible to tree, list, read, search and findText as soon as they succeed.

Search defaults to hybrid, which combines meaning and terms; choose semantic or keyword when only one signal is wanted: for example, semantic for "how we hand over on-call duty", keyword for "on-call handoff", and findText for an exact string such as "E-4172". Keyword search analyzes terms; it does not guarantee literal occurrences or interpret query syntax, so do not send an entire conversation as a keyword query. findText checks originals, so it also finds strings that span chunk boundaries. Retrieval never switches modes by itself: when results miss what you expect, rephrase, or try another mode or findText. When there are too many, add a declared-metadata filter, or use findText or list with a prefix. search also takes a prefix that limits it to paths starting with it; use it only when you are certain where the information is, and search again without it before saying something is not recorded.

Enable rerank only when additional model scoring of the retrieved candidates is worth the inference cost and latency; it cannot recover evidence outside the retrieved candidate pool. An optional embeddingQuery replaces the embedding and enabled reranking input, while hybrid still uses query for keyword matching. In keyword mode, embeddingQuery requires reranking and is used only for that scoring, without query embedding. Reranking errors fail the request unless onFailure is explicitly returnOriginal; that fallback preserves the selected retrieval mode and reports reranked: false.

The file count tree reports for its prefix is always exact, even when folders are truncated. If tree fails on a large drive, list with delimiter "/" to find folder prefixes or take candidate folders from the paths of search hits, then call tree with one of them as prefix. Follow each list page's next unchanged to enumerate the full listing. On a live drive, files written or deleted while you list can appear or disappear on later pages. Entries already returned do not repeat, except that a file moved meanwhile can appear again at its new path. Two files can share a path after concurrent creates; they are listed in fileId order. File IDs remain stable across path changes.

A ranged read page includes totalLines, source offsets, revision and, while more remains, next, which also continues within a long line. Ranges preserve line endings. A read result over the size limit is cut explicitly, never silently: a file or range returns as such a page with a notice, ending after the last whole line that fits or inside a line that alone does not fit, and a paths batch returns whole files in request order, the first as such a page when it alone does not fit, and lists the paths of the rest in unread; when that list would take more than half the limit, the notice gives the number of later requested paths it leaves out. READ_VERSION_CHANGED means the original changed between pages; restart without offset and revision.

List and findText cursors are self-contained and do not expire by time, but they are not durable bookmarks. Because findText scans live data, do not present its matches as a complete snapshot.`,
    }),
    editing: Object.freeze({ version, topic: 'editing' as const, title: 'Saving and editing', description: 'When a write fails or its outcome is unclear, when deleting or moving files, when new information conflicts with what is saved, or when recording long conversation content.',
        content: `# Saving and editing

A new file duplicates an existing one when it serves the same purpose; separate files can serve different audiences or purposes, such as an internal policy and a customer FAQ. Link related files when it helps readers find supporting context. Keep the reason, scope and supported date of a decision alongside the decision. Follow the user's request and the host's save policy.

The default layout keeps each user message that says, asks or requests something in a journal, one file per day under /journal/, such as /journal/2024-05-10.md: write's record operation adds each entry there with the date and time, and create and append do not reach the journal. A document the user asks you to write, keep or maintain goes under /people/ when it is about a person, one file per person; under /projects/<name>/ when it is something the user is making or doing, such as a plan, a draft or a schedule, in the folder of the work it belongs to, even when it is that folder's only file; and otherwise under /knowledge/, which holds what is known about a subject such as a company, a product or a policy, one file per subject; and not into the journal. /preferences.md holds the user's standing instructions and preferences and /profile.md who the user is, as described next. These paths are defaults: follow the user when they say otherwise and the drive when it already keeps such files elsewhere. They are ordinary files like any other.

/preferences.md holds only what the user says they want in your answers always or from now on, and what they say they prefer, one per line; when the user changes one, replace its line. Keep the file short, since it is read before the first answer of every conversation, and save facts, plans and decisions in other files. It is an ordinary file that the user can read and edit like any other.

/profile.md holds only what the user says about who they are, such as their work, what they know well and what they are working toward, one per line; when one changes, replace its line. Keep the file short, since it is read before the first answer of every conversation; what the user wants in your answers goes in /preferences.md, and facts, plans and decisions about anything else go in other files. It is an ordinary file that the user can read and edit like any other.

The journal, /preferences.md and /profile.md paths follow from a rule, but every other file is named for its subject, and two subjects can share a name, such as two people called Alex Kim or two projects called launch. Name such a file for its subject and begin it with a line saying what it is about. Before adding to it, read its first lines, for example with startLine and endLine, to confirm it is the same subject: an append by path adds to whatever file has that path. When it is a different subject, create a file whose name tells the two apart by a qualifier, such as /people/alex-kim-plumber.md, rather than a number.

Keeping a differing earlier statement beside the new one, each with when it was said, lets both be found and reported. Do not rewrite or delete the earlier statement as a mistake: it records what was said then. Record the new statement with a note that says what the earlier entry said and when, giving the earlier entry's date when it has one, and leave earlier entries as they are, without saying which is correct or current. When the later statement updates the earlier one, such as a changed plan or preference, the later one is current; in /preferences.md and /profile.md, replace the changed line instead. When the two statements instead contradict each other about the same fact, such as whether something happened at all, the later one does not settle it: tell the user both, with when each was said, and ask which is correct. When the user asks to change a document, such as a policy or FAQ, change it as asked.

When saving conversation content, do not invent missing dates or present an untested idea as a decision. Keep each passage understandable when retrieved on its own. Journal entries follow the entry rules: record each user message that says, asks or requests something, except a question that only asks for what the drive already holds; a purely social one, such as a greeting or thanks, need not be recorded. A record's said is the user's message in their wording, with its examples, qualifications and corrections, not a summary or paraphrase, and only what it takes to understand it alone, such as what a reply refers to; for long pasted material such as code, a log or a document, say what it is instead of copying it. Its note is one short sentence of your own: for a question or request, what came of it, such as what you answered, recommended or decided, or the file you made; for a statement that differs from an earlier entry, what the earlier entry said and when. Other saved content, such as a document the user asks you to write, keep or maintain, is your own text and follows the general guidance instead: keep the user's wording for what they said, do not aggressively compress detailed passages into generic summaries, clearly distinguish any added summary from quoted speaker wording, and keep why something matters and when it applies. This does not require extra metadata fields. Use ranged reads for long originals instead of shortening the stored source merely to fit a tool response.

Each oldText must match exactly once in the current original and edits must not overlap; otherwise the write fails with EDIT_CONFLICT. Replacing a file's whole content requires the version from a read that returned all of it, or from the result of the write that created or replaced it; a delete takes the same version when what the file says decides it. When the file changed after that version, the write fails with FILE_CHANGED and changes nothing, so read it again and reapply your change, or decide again whether to delete the file. Validation errors such as INVALID_INPUT, PATH_EXISTS or EDIT_CONFLICT change nothing. WRITE_UNCONFIRMED and CHECKPOINT_RESTORE_FAILED mean part of the call may have been applied. An error at stage cleanup-chunks lists applied files in completedFileIds. To resolve PATH_AMBIGUOUS, move or delete one of the files that share the path by fileId.

To move a file, update it by fileId with newPath; its fileId stays the same, and a move onto another file's path fails with PATH_EXISTS. For a requested deletion, find the relevant files with search, findText or list and delete them by fileId. Files chosen by where they are need no read; for files chosen by what they say, pass the version from a read that returned the whole file, or delete without one when no read did. Then verify the result. Deletion removes a file from the drive you can see; the host may keep earlier versions, so do not claim permanent erasure. You cannot restore earlier versions yourself: if something was lost or overwritten, report what you checked and let the user or host decide.`,
    }),
});

export type FileToolGuideTopic = keyof typeof fileToolGuideTopics;

/** The default guide response is a small index; details are fetched by topic. */
export const fileToolGuide = Object.freeze({
    version,
    topics: Object.freeze(Object.entries(fileToolGuideTopics).map(([topic, document]) =>
        Object.freeze({ topic: topic as FileToolGuideTopic, title: document.title, description: document.description }))),
    content: `# Using MemDrive file tools

Reference for unusual cases; the tool descriptions cover ordinary searching, reading and saving. The host connects the tools to one drive and authorizes each call. Authentication, permissions, save policy, versions and recovery belong to the host. Hosts may also expose these versioned documents as resources. Guide availability does not grant additional tools or permissions.

Pass a topic ID as the topic argument to read it:

${Object.entries(fileToolGuideTopics).map(([topic, document]) => `- ${topic}: ${document.description}`).join('\n')}`,
});
