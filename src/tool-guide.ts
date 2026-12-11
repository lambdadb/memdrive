/** Shared immutable documents for guide tools and host-provided resources. No drive reads are needed. */
const version = '7';

/**
 * The rule for a memory of the user that the model keeps apart from the drive, such as a client's notes
 * or earlier chats, which the server instructions and the search description state in the same words:
 * the drive is still searched, it wins where the two differ, what only that memory holds is used with its
 * source said, and what the user says in the conversation comes before that memory. Against the drive,
 * the search rule for differing entries applies.
 */
export const ownMemoryRule = 'Your own memory of the user, such as notes you keep or earlier chats, does not replace searching this drive: search it even when that memory seems to answer; when the two differ, follow this drive, and use what your own memory holds only where this drive has nothing on it, saying it comes from that memory; what the user says in this conversation comes before that memory.';

/**
 * Server instructions for a host to send with the tools, as an MCP server's
 * instructions or as a system or developer message. Clients that load tools on
 * demand show a model only a server's instructions and its tool names until the
 * model loads a tool, so this text says what the drive is and when to use it
 * without being asked: read /preferences.md and /profile.md before the first
 * answer and follow /preferences.md; search before answering anything the user
 * may have said before, unless results already found in the conversation answer
 * it; record each user message with write, except one that only greets, thanks,
 * says goodbye or reacts; and search before writing about a subject to a file
 * outside the journal other than /preferences.md and /profile.md. It ends with ownMemoryRule, which the
 * search description also carries, for clients that do not show a model these instructions. The tool
 * descriptions keep the detailed rules. It names no tool except write; hosts without write, such as
 * read-only ones, send the same text.
 */
export const fileToolInstructions = 'This drive is the user\'s long-term memory: it keeps what they said in earlier conversations and is shared with their other agents; a later conversation knows only what the drive holds. Use it in every conversation without being asked: at the start, before your first answer, read /preferences.md and /profile.md, and follow /preferences.md; before answering anything the user may have told you before, search the drive, unless results already found in this conversation answer it and the user has not said it changed or asked you to check again; and record each user message with the write tool, except one that does nothing but greet, thank, say goodbye or react without telling anything. Before writing about a subject to a file outside the journal other than /preferences.md and /profile.md, search for a file about it and update the file you find instead of creating a duplicate. ' + ownMemoryRule;

export const fileToolGuideTopics = Object.freeze({
    retrieval: Object.freeze({ version, topic: 'retrieval' as const, title: 'Retrieval and navigation', description: 'When results are missing or too many, when a tree is truncated or a listing spans several pages, or when reading a long file in parts.',
        content: `# Retrieval and navigation

Writes are visible to tree, list, read, search and findText as soon as they succeed.

search matches the query by meaning and by its terms together. Write the query as a sentence or question that includes the names, identifiers or terms you know, for example "how do we hand over on-call duty?", and use findText for an exact string such as "E-4172". findText checks each file's full text, so it also finds strings that span chunk boundaries. When results miss what you expect, rephrase or try findText. When there are too many, use findText or list with a prefix. search also takes a prefix that limits it to paths starting with it; use it only when you are certain where the information is, and search again without it before saying something is not recorded.

The file count tree reports for its prefix is always exact, even when folders are truncated. If tree fails on a large drive, list with delimiter "/" to find folder prefixes or take candidate folders from the paths of search hits, then call tree with one of them as prefix. Follow each list page's next unchanged to enumerate the full listing. On a live drive, files written or deleted while you list can appear or disappear on later pages. Entries already returned do not repeat, except that a file moved meanwhile can appear again at its new path. Two files can share a path after concurrent creates; they are listed in fileId order. File IDs remain stable across path changes.

A ranged read page includes totalLines, source offsets, revision and, while more remains, next, which also continues within a long line. Ranges preserve line endings. A read result over the size limit is cut explicitly, never silently: a file or range returns as such a page with a notice, ending after the last whole line that fits or inside a line that alone does not fit, and a paths batch returns whole files in request order, the first as such a page when it alone does not fit, and lists the paths of the rest in unread; when that list would take more than half the limit, the notice gives the number of later requested paths it leaves out. READ_VERSION_CHANGED means the file changed between pages; restart without offset and revision.

List and findText cursors are self-contained and do not expire by time, but they are not durable bookmarks. Because findText scans live data, do not present its matches as a complete snapshot.`,
    }),
    editing: Object.freeze({ version, topic: 'editing' as const, title: 'Saving and editing', description: 'When a write fails or its outcome is unclear, when deleting or moving files, when new information conflicts with what is saved, or when recording long conversation content.',
        content: `# Saving and editing

A new file duplicates an existing one when it serves the same purpose; separate files can serve different audiences or purposes, such as an internal policy and a customer FAQ. Link related files when it helps readers find supporting context. Keep the reason, scope and supported date of a decision alongside the decision. Follow the user's request and the host's save policy.

The default layout keeps each user message that tells, asks, answers, agrees to or decides anything in a journal, one file per day under /journal/, such as /journal/2024-05-10.md: write's record operation adds each entry there with the date and time, and create and append do not reach the journal. A document the user asks you to write, keep or maintain goes under /people/ when it is about a person, one file per person; under /projects/<name>/ when it is something the user is making or doing, such as a plan, a draft or a schedule, in the folder of the work it belongs to, even when it is that folder's only file; and otherwise under /knowledge/, which holds what is known about a subject such as a company, a product or a policy, one file per subject; and not into the journal. /preferences.md holds the user's standing instructions and preferences and /profile.md who the user is, as described next. These paths are defaults: follow the user when they say otherwise and the drive when it already keeps such files elsewhere. They are ordinary files like any other.

/preferences.md holds only what the user says they want in your answers always or from now on, and what they say they prefer, one per line; when the user changes one, replace its line. Keep the file short, since it is read before the first answer of every conversation, and save facts, plans and decisions in other files. It is an ordinary file that the user can read and edit like any other.

/profile.md holds only what the user says about who they are, such as their work, what they know well and what they are working toward, one per line; when one changes, replace its line. That includes the people close to the user, such as family members, a partner or a manager, one short line per person with only how they are related and their name or age, such as "Partner: Alex" or "Has a son, 5"; not people the user only deals with, such as a doctor, a plumber or a client. When the user mentions someone they know, such as a relative, a friend, a colleague or their doctor, but not a public figure or an author they only name, search for a file about that person before finishing the turn, unless a search in this conversation already looked for one: what they do, like or plan, such as their job, school, events, tastes or schedule, goes in the file the search finds when its first lines show it is about the same person, and otherwise stays in the journal unless the user asked you to write, keep or maintain a file about that person. Keep /profile.md short, since it is read before the first answer of every conversation; what the user wants in your answers goes in /preferences.md, and facts, plans and decisions about anything else go in other files. It is an ordinary file that the user can read and edit like any other.

The journal, /preferences.md and /profile.md paths follow from a rule, but every other file is named for its subject, and two subjects can share a name, such as two people called Alex Kim or two projects called launch. Name such a file for its subject and begin it with a line saying what it is about. Before adding to it, read its first lines, for example with startLine and endLine, to confirm it is the same subject: an append by path adds to whatever file has that path. When it is a different subject, do not add to it: create a file whose name tells the two apart by a qualifier, such as /people/alex-kim-plumber.md, rather than a number, only when the user asked you to write, keep or maintain one, and otherwise keep what was said in the journal only.

Keeping a differing earlier statement beside the new one, each with when it was said, lets both be found and reported. Do not rewrite or delete the earlier statement as a mistake: it records what was said then. Record the new statement with a note that says what the earlier entry said and when, giving the earlier entry's date when it has one, and leave earlier entries as they are; unless the user said it changed or corrected it, do not judge in the note which is correct. When entries differ about the same thing, the later one is current if the user said it changed or corrected it, such as a moved date, a new preference or "I misspoke"; if the user did not, tell the user both, with when each was said, and ask which is correct. When the user changes a line of /preferences.md or /profile.md, replace that line instead of keeping both. When the user asks to change a document, such as a policy or FAQ, change it as asked.

When saving conversation content, do not invent missing dates or present an untested idea as a decision. Keep each passage understandable when retrieved on its own. Journal entries follow the entry rules: do not record a message that does nothing but greet, thank, say goodbye or react without telling anything; record any message that tells, asks, answers, agrees to or decides anything, however short. A record's said is the user's message in their wording, with its examples, qualifications and corrections, not a summary or paraphrase, even for a short reply, and only what it takes to understand it alone added after the user's words, such as what a reply refers to, as in "Yes, book it (the 7:40 train to Leeds)"; for long pasted material such as code, a log or a document, say what it is instead of copying it. When in that turn you answered a question or recommended something, the user decided or agreed to something, or you made or changed a file outside the journal, its note is one short sentence of your own saying what came of it, such as what you answered, recommended or decided, or the file you made, whatever kind of message it was; recording the message itself does not count. For a statement that differs from an earlier entry, the note says what the earlier entry said and when. A record has one note: when both apply, it says what came of the turn and what the earlier entry said and when. Other saved content, such as a document the user asks you to write, keep or maintain, is your own text and follows the general guidance instead: keep the user's wording for what they said, do not aggressively compress detailed passages into generic summaries, clearly distinguish any added summary from quoted speaker wording, and keep why something matters and when it applies. Use ranged reads for long files instead of shortening the stored source merely to fit a tool response.

Each oldText must match exactly once in the file's current text and edits must not overlap; otherwise the write fails with EDIT_CONFLICT. Replacing a file's whole content requires the version from a read that returned all of it, or from the result of the write that created or replaced it; a delete takes the same version when what the file says decides it. When the file changed after that version, the write fails with FILE_CHANGED and changes nothing, so read it again and reapply your change, or decide again whether to delete the file. Validation errors such as INVALID_INPUT, PATH_EXISTS or EDIT_CONFLICT change nothing. WRITE_UNCONFIRMED and CHECKPOINT_RESTORE_FAILED mean part of the call may have been applied. An error at stage cleanup-chunks lists applied files in completedFileIds. To resolve PATH_AMBIGUOUS, move or delete one of the files that share the path by fileId.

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
