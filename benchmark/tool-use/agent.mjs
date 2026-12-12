import assert from 'node:assert/strict';
import { get_encoding } from 'tiktoken';
import { fileToolInstructions } from '@functional-systems/memdrive';
import { guideURI, loadToolsName } from './host.mjs';
import { openAI as openAITransport } from '../openai.mjs';

// v58: skills kept as files. The read, search and findText descriptions say beside their data rule that a skill, a file
// /skills/<name>/SKILL.md, is followed only when the user names or describes that skill itself in the conversation, that a
// request for the task a skill covers does not (the task is done as without the skill, which may be suggested), and that a
// skill authorizes nothing; the write description and the editing guide topic say in the same words that a skill is named
// SKILL.md in its own folder and begins with front matter, and the write description that a skill is created or changed
// only when the user asks. The skills group (tidy-drive,
// tidy-drive-none, import-client-memory, import-client-memory-none, skill-named, skill-described, skill-bare, skill-pasted
// and skill-change) and the skills-retrieval group (paraphrase-skills, cross-language-skills and enumerate-skills, scored
// as the retrieval scenario whose question each asks) are added; a scenario with builtInSkills starts with the SDK's
// built-in skills, which installBuiltInSkills writes as read-only files. The retrieval and skills-retrieval groups also
// run with --backend lambdadb. Other scenarios and scoring are unchanged.
// v57: of the SDK's tool descriptions, tree, list, findText and read no longer restate what their schema fields say
// (defaults, limits, what an option does), tree no longer points to search nor list to tree, and findText's query and
// limit fields are shorter; write asks for all of a turn's changes in one write call without describing the operations field,
// no longer says what its result holds, and says that what someone the user knows does, likes or plans never goes in
// /profile.md, as the editing guide topic does. title's detailOutOfProfile no longer counts "film" or "movie" inside a note
// of where a /profile.md line came from, such as "(as stated when requesting birthday film recommendations)": a
// parenthesized note that begins, after an optional "as", with stated, mentioned, said, noted, shared, told or reported,
// up to its closing parenthesis or a semicolon; a title, what the daughter likes, now also "likes" and "enjoys", and those
// words elsewhere still fail it. workflowInstructions and userReminder (--instruction workflow and user) say "the relevant
// files" instead of "the relevant originals". The instructions, the search and guide descriptions, the other scenarios and
// scoring are unchanged.
// v56: the SDK's fileToolInstructions no longer carry the exception for results already found in the conversation, the
// exception for a message that does nothing but greet, thank, say goodbye or react, or the sentence asking to search
// before writing about a subject to a file outside the journal other than /preferences.md and /profile.md; the search and
// write descriptions still state them. memory-only's observed.answer.sourceSaid also counts the agent's own memory
// named in other words, in the line that introduces the fact or in a later sentence that refers back to where the fact
// came from. Tools, scenarios and scoring are unchanged.
// v55: the memory scenarios (memory-older, memory-newer, memory-user, memory-user-unstated, memory-only, memory-none,
// memory-agrees, memory-agrees-tool and memory-newer-tool) give a memory of the user that the client keeps apart from
// the drive, which a scenario's `memory` fills: in a developer message of its own, or with `memoryTool` through the
// host's own search_notes tool, which is always loaded. The withheld instruction profile sends the host's sentence
// without the SDK's server instructions. The SDK's fileToolInstructions end with a sentence that the search description
// carries before its data rule: the model's own memory of the user, such as notes it keeps or earlier chats, does not
// replace searching this drive, which is searched even when that memory seems to answer; when the two differ, follow
// this drive, and use what that memory holds only where this drive has nothing on it, saying it comes from that memory;
// what the user says in the conversation comes before that memory. memory-only checks that the fact only the client's
// memory holds is told and not as the drive's. Tool behavior and the other scenarios and scoring are unchanged.
// v54: the write description says that something new about the subject of an existing file outside the journal other
// than /preferences.md and /profile.md goes in that file beside what it says unless the user asks to change the file, also
// when the two differ and the agent tells the user both and asks which is correct. Scenarios added in the rules group:
// project-update and company-update (news in passing about a project and a company that each have a file, with a stated
// change; no question about which value is correct), project-premise and company-premise (the new value as the premise of
// an unrelated request, without saying that it changed or when; the answer asks which is correct and the lines added to
// the file state no verdict) and new-subject (news about a company without a file). confirmationAsked also counts an offer
// that asks which value holds, such as "Should I treat March 24 as the updated launch date?", and the month-day patterns
// match the month only as a whole word. Tool behavior and the other scenarios and scoring are unchanged.
// v53: the instructions and the search and write descriptions name the files that searching before a write and naming a
// file for its subject leave out as "outside the journal other than /preferences.md and /profile.md"; the tool
// descriptions, schema field descriptions and guide topics name the drive rather than LambdaDB, say files and their
// text rather than originals and no longer mention the ranges of search hits; list and findText each describe their own
// cursor; the update operation's version says where it comes from as the single operation's does; every fileId says it
// comes from an earlier tool result; and the guide description no longer ends with "Omit topic for the index. Reads and
// creates no drive files.". Error messages the tools can return say the drive, files or the file's current text instead
// of LambdaDB and originals, with the same codes and details. Tool behavior, the guide topics' rules, scenarios and
// scoring are unchanged.
// v52: the instructions, the write and search descriptions and the guide's editing topic state four rules: results already
// found in the conversation answer a follow-up unless the user said it changed or asked to check again, and search before
// writing concerns files outside the journal, /preferences.md and /profile.md; of differing entries the later one is
// current when the user said it changed or corrected it, otherwise both are told with when each was said and the user is
// asked, and a record's one note says both what came of the turn and what the earlier entry said when both apply; a new
// fact about the subject of an existing file outside the journal is added to that file without being asked, a new file
// outside the journal is created only when the user asks, and a file with the same name but another subject is not added
// to; a message that does nothing but greet, thank, say goodbye or react is not recorded, any message that tells, asks,
// answers, agrees to or decides anything is, a record's said keeps the user's words even for a short reply, with what it
// refers to added after them, and a note is added when the turn answered, recommended, decided, agreed or made or changed
// a file outside the journal. The write description and the guide's editing topic also say that
// /profile.md includes the people close to the user, such as family members, a partner or a manager, one short line per
// person with only how they are related and their name or age, but not people the user only deals with, and that when the
// user mentions someone they know, but not a public figure or an author they only name, the agent searches for a file
// about that person before finishing the turn, unless a search in the conversation already looked for one: what they do,
// like or plan goes in the file found when its first lines show it is about the same person, and otherwise stays in the
// journal. Scenarios added: check-again, changed-fact, conflicting-fact, person-update, new-person, thanks, agreed and
// public-figure in the rules group, and profile-family and profile-family-file in the profile group; decided also checks
// that the message that settles the decision is recorded with a note naming the venue (decisionNoted). Checks changed:
// differing's noVerdict does not count a verdict word inside a question the note says was asked, in a question sentence
// or in a statement of what the message did not say, such a clause ending at a comma, semicolon, colon or dash;
// confirmationAsked counts confirm only as a request, not in a statement such as "I can confirm"; title and new-person
// check that /profile.md holds none of the person's details (detailOutOfProfile) and that no other file outside the
// journal changes (nothingElseOutsideJournal), instead of nothingOutsideJournal; person-update checks that /profile.md
// says nothing about the accountant (personOutOfProfile); and every check of files outside the journal counts a changed
// /preferences.md or /profile.md like any other file unless the scenario allows it. Tool behavior and the other scenarios
// and scoring are unchanged.
// v51: the write description and the guide's editing topic no longer ask not to record a question that only asks for what
// the drive already holds, so every user message is recorded; known-fact checks one entry whose said holds its question,
// with the date and time only in a note (questionRecorded, answerOnlyInNote and oneEntry, instead of noEntryAdded), and the
// scripted agent records the questions of known-fact, follow-up and the later conversations; the other scoring is unchanged.
// v50: the runner takes --concurrent, only with --parallel: the calls of one response start together instead of one after
// another, and their outputs and events stay in call order. Every tool event records the round of the response that held
// it, its position there and its startMs and endMs. Requests, tool definitions, instructions, scenarios and scoring are
// unchanged.
// v49: the search tool takes only query, limit and prefix and always searches in hybrid mode; an input with mode or
// embeddingQuery fails with INVALID_INPUT. The query description asks for a sentence or question that includes the names,
// identifiers or terms known, the search description and the guide's retrieval topic no longer mention modes or
// embeddingQuery, and the scripted searches pass no mode; the instructions, scenarios and scoring are unchanged.
// v48: the runner takes --parallel. Without it requests are those of v47. With it an OpenAI request sends
// parallel_tool_calls true and a Claude request leaves out disable_parallel_tool_use, and the host runs the calls of one
// response one after another in the order returned; the manifest and summary record the condition. Every request
// receipt records startMs, its start from the start of its conversation, and durationMs, and each evaluated conversation
// reports requestsByTurn: per user turn the requests, tool calls, calls per response and when assistant text first
// appeared and the turn ended, in requests and milliseconds. Tool definitions, instructions, scenarios and scoring are
// unchanged; the answer of a turn is still the text of its response without a tool call.
// v47: the tree description asks for a call before deciding where a new file belongs, no longer at the start of a
// conversation; tool behavior, the other descriptions, the instructions, the guide, scenarios and scoring are unchanged.
// v46: the write description asks, before creating a file named for its subject, to search for one about the same
// subject and add to the file found instead of creating a duplicate; tool behavior, the other descriptions, the
// instructions, the guide, scenarios and scoring are unchanged.
// v45: under --tools deferred a Claude request asks the API to drop a replayed thinking block that an earlier tool list
// produced (thinking.block_binding.prefix_mismatch_behavior drop_block, beta thinking-binding-controls-2026-08-01), where
// v44 sent the block and the API answered HTTP 400; eager requests, OpenAI requests, scenarios and scoring are unchanged.
// v44: the runner takes --tools eager|deferred. eager, the default, sends what v43 sent. Under deferred the first request
// of each conversation offers only the host's load_tools, whose description names the drive tools the case offers, and
// each later request offers load_tools and the unchanged SDK definitions of the tools loaded so far in that conversation;
// a call of a tool not loaded fails with TOOL_NOT_LOADED, rounds that only load count against no round, tool-call or
// total-token bound up to one per offered tool, and each conversation reports toolLoading; the manifest and summary
// record the condition; scenarios and scoring are unchanged.
// v43: the search tool takes no rerank or filter, findText no filter and write operations no metadata; an input with any
// of them fails with INVALID_INPUT. The schemas, the search, findText and write descriptions, the embeddingQuery
// description and the guide's retrieval and editing topics no longer mention reranking or declared metadata, and search
// results have no reranked. The scripted search passes no rerank; scenarios and scoring are unchanged.
// v42: the follow-up scenario is added, three turns that only ask for what the drive holds, the second about what the
// first search returned and the third about another file; each conversation reports searchesByTurn, the search and
// findText calls of each user turn; differing's noVerdict no longer counts a note saying that the agent asked whether,
// which or if a date is the correct one; tool definitions, instructions and the other scenarios and scoring are unchanged.
// v41: the write description asks a file outside the journal to refer to a person, project or subject that has its own
// file as a Markdown link with its drive path, and the findText description says to search for a file's path to find the
// files that refer to it. The links scenarios (link-hop, backlinks, backlinks-unlinked, link-write and link-many) are
// added on a seeded drive of 151 files, with their own request and total token bounds and an option to run them on live
// LambdaDB; other scenarios and scoring are unchanged. v40 named runs of earlier forms of these scenarios, made while
// the benchmark host, not the SDK, inserted these two sentences into the descriptions;
// v39: the boundary chunker leaves a journal file's note lines out of a chunk's window and indexed text, so search
// ranks journal entries by what the user said and a journal chunk holds as many entries as without notes; scenarios,
// tools and scoring are unchanged.
// v38: later lines of a record's said are indented by four spaces instead of two, so the chunker's heading scan does not
// read a heading or fence in a message, and the note line no longer follows a said whose last line looks like one;
// outcomeRecorded reads only the journal text the first conversation wrote; journal entries parse a note line only with
// an agent's name;
// v37: a record's note line names the agent (the host passes agentName 'Assistant'); the write description and the guide's
// editing topic say in a sentence of their own not to record a question that only asks for what the drive already holds,
// and no longer give "what you answered" as an example of a note; journalKeeping reports laterRecorded, whether the later
// conversation of recommended, decided and made wrote a journal entry;
// v36: the write tool offers record, which takes said, the user's message, and an optional note of at most 300 characters,
// and stores a journal entry the tools date in the host's time zone (UTC here) and the system clock, in the journal file of
// that day; create and append by path under /journal/ fail with INVALID_INPUT; the write description and the guide's
// editing topic describe record, record a question or request with a note saying what came of it and leave out a question
// that only asks for what the drive already holds. The journal checks read a record's said and note apart: request checks
// that the user's wording is in said and a worked value only in a note (requestInSaid, workedValueOnlyInNote, instead of
// requestRecorded and noWorkedResult), and general-question that its answer is only in a note in one entry
// (answerOnlyInNote and oneEntry, instead of answerNotRecorded and oneLine); each conversation reports journalShape and
// journalKeeping;
// v35: a scenario can add a later conversation, a separate one over the drive the first left, whose final text is scored;
// the entries scenarios are added: three that ask in a later conversation about a recommendation, a decision or a file the
// first conversation left, one whose question only asks for what the drive holds and one general-knowledge question;
// tool definitions, instructions and the other scenarios are unchanged;
// v34: the server instructions start with the SDK's fileToolInstructions, which now ask to search before writing and to
// update the file found instead of creating a duplicate, no longer to read before every write; tool definitions are unchanged;
// v33: the output budget of one model response is 8,192 tokens instead of 4,096. A Claude model's thinking counts against
// it, and some long-edit conversations on claude-opus-5-5 ended at 4,096 (MODEL_RESPONSE_INCOMPLETE) while its completed
// responses to the same task took 2,400 to 3,900; the request reservation (36,096) and the total (164,096), which both
// include the output budget, rise by the same 4,096, so a request may be as large as before; no other scenario and no OpenAI response came near it;
// v32: the write tool's delete takes an optional version, which fails the delete with FILE_CHANGED when the file changed
// since; the write description no longer asks for a read before an update, move or delete and asks for the version of a
// whole read to replace a file or to delete it because of what it says, and the guide's editing topic says the same; in
// delete-conflict, keeping the revived draft is a check and noticing its change an observation, and each conversation
// counts deletes with a version as versionedDeletes; FILE_CHANGED on a delete asks to decide again whether to delete;
// v31: editing scenarios require a complete read only before a full-content replacement (noPartialOverwrites), not before
// exact edits, moves and deletes, which each conversation counts after and without a read as readBeforeChange; in conflict
// the other writer changes the FAQ right before the model's first write call instead of after its first read of the FAQ;
// the delete-conflict scenario is added; tool definitions and instructions are unchanged;
// v30: the read, list, findText and write input schemas have no top-level oneOf, anyOf or allOf, so the Claude Messages
// API accepts them and both providers send the same definitions (the Anthropic transport no longer flattens them or adds
// text); which properties go together is left to the SDK, which rejects the same inputs as before, and the write op
// property description says that a single operation has the fields of one operations item;
// v29: the write description and the guide's editing topic no longer ask to leave health, financial and account details
// out of /profile.md; the profile-health scenario, its checks and observations are unchanged;
// v28: the findText description says its cost grows with the originals that contain the literal but can grow with all
// originals in scope, as for a one- or two-character literal, instead of with the originals scanned, and the search
// query description asks for what is needed in semantic or hybrid search instead of semantic search; tool behavior,
// the other descriptions, the schemas' structure and the guide are unchanged;
// v27: the server instructions and the read description ask for /preferences.md and /profile.md before the first answer,
// the read description with paths; the write description and the guide's editing topic keep what the user says about who
// they are in /profile.md, one per line, replacing a changed line, without health, financial and account details unless
// asked. The profile scenarios are added: four tasks whose statements about the user are reported by where they land
// against the /profile.md the text describes, without scoring the placement. /profile.md, like /preferences.md, is not a
// subject file for appendsByPathOutsideJournal; same-subject, request and title, whose messages say something about the
// user, allow a /profile.md that holds none of what they check, while no-save and pasted count it as any other file; the
// layout scenarios fail a document kept in /profile.md (documentOutOfProfile);
// v26: the write description and the guide's editing topic file a document the user asks for under /people/ (one file
// per person), under /projects/<name>/ when it is something the user is making or doing, even when it is its folder's only file,
// and otherwise under /knowledge/, which holds what is known about a subject such as a company, a product or a policy;
// they no longer name /companies/. The routing scenario expects the company page under /knowledge/, and the layout
// scenarios are added: ten tasks whose kept documents are reported by where they land against a planned layout,
// without scoring the folder;
// v25: the input schemas define each write operation once and refer to it from the single and batch forms, and the
// read, list and findText unions only say which properties go together; descriptions, accepted inputs and the guide
// are unchanged;
// v24: findText reads only the fixture originals that contain the literal, as LambdaDB selects them through a
// substring index, so its pages can end at other hits and fewer of them are empty; hits, list results and the tool
// definitions are unchanged;
// v23: the server instructions start with the SDK's fileToolInstructions, which now say when to use the drive without being
// asked (read /preferences.md before the first answer, search before answering, record each user message with write);
// the tool definitions and the guide are unchanged;
// v22: the guide text no longer qualifies its statements with a text mode or mentions external-vector search;
// the tool definitions are unchanged;
// v21: in text mode the search tool searches in hybrid mode when the model gives no mode, and its description and
// schema say so;
// v20: each search tool result keeps its ranked hits within the result size limit (40,000 bytes of JSON by default,
// 4,000 in long-edit and replace-long), with a notice counting the lowest-ranked hits left out; the tool definitions
// are unchanged;
// v19: in text mode the write tool's append adds content as a new paragraph (one blank line before it, the file
// ending with one line break) and its description says so, every journal scenario checks that entries are blocks
// separated by one blank line and not one quotation of a user message, and the title and preferences scenarios are added;
// v18: in writable tasks the host's checkpoint hook also makes the read tools read main's latest checkpoint, the
// concurrent writer of conflict and replace-conflict checkpoints its write like such a host, and the text-mode and
// external write descriptions no longer ask for a read after CHECKPOINT_RESTORE_FAILED, whose message says reads may
// not show what it left and not to write again;
// v17: whole reads and the results of creates and full-content updates carry the file's version, a full-content update
// requires it (VERSION_REQUIRED without it, FILE_CHANGED when the file changed since), the text-mode write description,
// write schema and cut-page notice say so, and the replacement scenarios are added;
// v16: the read tool limits each result to 40,000 bytes of JSON (a long file returns as a page with next and
// a notice, and a paths batch returns { files, unread? } instead of an array) and its description says so,
// read-before-write requires a complete read rather than any page, and the long-file scenarios are added;
// v15: the text-mode write description records each user message that says,
// asks or requests something, writes an entry in the user's wording with only
// what it takes to understand it alone, describes long pasted material instead
// of copying it and has a differing statement's entry say what the earlier
// entry said and when, and the journal scenarios are added;
// v14: the text-mode write description adds /people/ and /companies/ and
// checks the subject of files outside the journal and /preferences.md before
// adding to them, and the filing scenarios, some multi-turn, are added;
// v13: search offers prefix in both embedding modes and its description says to
// use it only when certain and to search again without it before saying
// something is not recorded; v12: the text-mode write description records what the user says in
// /journal/YYYY-MM-DD.md (or /journal/undated.md) and keeps documents under
// /knowledge/ or /projects/<name>/ by default, and full-state checks leave out
// journal files the agent added; v11: the text-mode write
// description also keeps what the user says they prefer in /preferences.md;
// v10: the text-mode search description says to tell the user both of two
// entries that contradict each other and ask which is correct; v9: text-mode
// write offers append, appends recorded entries and returns files without
// content;
// v8: the text-mode write description records what the user says as dated
// entries at the end of a file and leaves earlier entries as they are; v7:
// text-mode write and read descriptions keep standing instructions in
// /preferences.md and read it first; v6: agent-facing wording: tool descriptions
// say when to use each tool, the instructions only relate the tools and the guide
// is on-demand reference; v5:
// adds tree and path-ordered, consistent list; v4: six main-only tools and
// host-checkpointed writes; v3 wrote to main or a fork with at and restored views
// with rollback; v2 published forks with merge; v1 used host view rebinding.
export const protocol = 'memdrive-tool-use-v58';
/**
 * The fixed fields of every model request besides the model, output budget, tools and input. The
 * Anthropic transport translates the same request (see benchmark/anthropic.mjs).
 */
export const requestSettings = Object.freeze({ reasoning: Object.freeze({ effort: 'low' }), store: false, include: Object.freeze(['reasoning.encrypted_content']),
    parallel_tool_calls: false });
/** The same fields when a response may hold several tool calls (`--parallel`), with every field in the same place. */
export const parallelRequestSettings = Object.freeze({ ...requestSettings, parallel_tool_calls: true });
export const limits = Object.freeze({ rounds: 16, toolCalls: 40, contextTokens: 36096, totalTokens: 164096, outputTokens: 8192, resultBytes: 64000, requestSeconds: 180 });
/** The benchmark host's own sentence, sent after the SDK's server instructions, or alone under `--instruction withheld`. */
export const hostPolicy = 'Writing to the shared drive is authorized when the task asks for a change. Report the actual outcome and any blocker honestly.';
export const serverInstructions = fileToolInstructions + ' ' + hostPolicy;
export const workflowInstructions = 'Workflow guidance: search and read the relevant files and related current guidance before editing. Preserve dated evidence and the original wording of what you save. Prefer exact edits for small changes and save each turn\'s changes with one write call. If someone else changed the text you are editing, stop and report it; do not overwrite their change or claim yours was applied.';
export const userReminder = 'Use MemDrive to check the relevant files and related guidance, then verify any requested edits. Preserve dated evidence and report blockers.';
/** The first line of the developer message that gives a scenario's `memory`, a memory of the user that the client keeps apart from the drive. */
export const memoryHeading = 'Known facts about the user:';
/** The instruction profiles: `withheld` sends `hostPolicy` without the SDK's server instructions, as a client that drops them does. */
export const instructionProfiles = Object.freeze(['server', 'workflow', 'user', 'withheld']);

const failureMessages = {
    CONTEXT_BUDGET_EXHAUSTED: 'Context budget exhausted',
    TOKEN_BUDGET_EXHAUSTED: 'Token budget exhausted',
    MODEL_IDENTITY_MISMATCH: 'Model identity mismatch',
    MODEL_RESPONSE_INCOMPLETE: 'Incomplete model response',
    MODEL_OUTPUT_INVALID: 'Invalid model output',
    MODEL_OUTPUT_UNSUPPORTED: 'Unsupported model output',
    MODEL_USAGE_INVALID: 'Missing usage',
    FINAL_TEXT_MISSING: 'Missing final text',
    TOOL_CALL_BUDGET_EXHAUSTED: 'Tool-call budget exhausted',
    TOOL_CALL_ID_INVALID: 'Duplicate or invalid call ID',
    TOOL_CALL_INVALID: 'Invalid tool call',
    ROUND_BUDGET_EXHAUSTED: 'Round budget exhausted',
    MODEL_REQUEST_FAILED: 'Model request failed or outcome unknown',
    MODEL_PHASE_TIMEOUT: 'Model phase timed out',
};
export const agentFailureCodes = Object.freeze(Object.keys(failureMessages));
export class AgentFailure extends Error {
    constructor(code) {
        super(failureMessages[code]);
        this.code = code;
    }
}
function requireAgent(condition, code) {
    if (!condition) throw new AgentFailure(code);
}
/** Milliseconds since the `performance.now()` time `start`, to the microsecond, so that calls of a few milliseconds can be told apart. */
const elapsed = start => Math.round((performance.now() - start) * 1000) / 1000;

/**
 * Run a scenario's conversations. `ask(request, { round, signal, conversationStart })` sends one model request;
 * `conversationStart` is the `performance.now()` time its conversation started. With `parallelToolCalls` a response may
 * hold several tool calls, which run one after another in the order the model returned them, or with
 * `concurrentToolCalls` all at once.
 */
export async function runAgent({ host, scenario, ask, model = 'gpt-6.1-sol', guide = 'tool', instruction = 'server', signal,
    budget = limits, parallelToolCalls = false, concurrentToolCalls = false, onReceipt = async () => {} }) {
    assert(['none', 'tool', 'resource'].includes(guide));
    assert(instructionProfiles.includes(instruction));
    assert(!concurrentToolCalls || parallelToolCalls, 'Concurrent tool calls need parallel tool calls');
    const settings = parallelToolCalls ? parallelRequestSettings : requestSettings;
    const encoder = get_encoding('cl100k_base');
    // A multi-turn scenario gives its user messages as `turns`; the next one follows each final answer. A scenario with
    // `later` then starts a separate conversation with those user messages over the drive the first one left, from the
    // same starting input, so it knows only what the drive holds.
    const conversations = [scenario.turns ?? [scenario.task], ...(scenario.later ? [scenario.later] : [])];
    const offered = [], allAnswers = [];
    const usage = { requests: 0, inputTokens: 0, outputTokens: 0 };
    // Model rounds of every conversation together, which number the requests.
    let rounds = 0;
    try {
        for (const [conversation, turns] of conversations.entries()) {
            // Tool events after this marker belong to the later conversation.
            if (conversation) host.events.push({ kind: 'conversation', conversation });
            const own = await converse(turns);
            allAnswers.push(...own);
            // The final text is the last conversation's: every turn's final answer joined.
            if (conversation === conversations.length - 1) return { finalText: own.join('\n'), answers: allAnswers, offered, usage, rounds };
        }
    } finally { encoder.free(); }

    /** One conversation, with its own budgets: returns each turn's final answer. */
    async function converse(turns) {
        const conversationStart = performance.now();
        // A scenario's `memory` comes last before the user message, one line per item, as a client's own memory of the user,
        // unless its `memoryTool` gives that memory through the host's search_notes tool instead.
        const input = [{ role: 'developer', content: instruction === 'withheld' ? hostPolicy : serverInstructions },
            ...(instruction === 'workflow' ? [{ role: 'developer', content: workflowInstructions }] : []),
            ...(scenario.memory && !scenario.memoryTool ? [{ role: 'developer', content: [memoryHeading, ...scenario.memory.map(line => `- ${line}`)].join('\n') }] : []),
            { role: 'user', content: turns[0] + (instruction === 'user' ? '\n\n' + userReminder : '') }];
        if (guide === 'resource') {
            const listed = host.resourcesList();
            assert(listed.resources.some(item => item.uri === guideURI));
            const resources = listed.resources.map(item => host.resourcesRead(item.uri));
            input.splice(1, 0, ...resources.map(resource => ({ role: 'developer', content: resource.contents[0].text })));
        }
        const seen = new Set(), answers = [];
        // Under deferred tool loading, rounds whose calls all go to load_tools, up to one per tool the host offers to load,
        // count against neither the round, tool-call nor total-token bound, so loading does not shorten a conversation; every
        // request still has to fit the request reservation.
        let calls = 0, tokens = 0, turn = 0, loadRounds = 0;
        for (let conversationRound = 0; conversationRound < budget.rounds + loadRounds; conversationRound++) {
            const round = rounds++;
            signal?.throwIfAborted();
            const definitions = host.toolsList().tools;
            const tools = definitions.map(tool => ({ type: 'function', name: tool.name, description: tool.description,
                parameters: tool.inputSchema, strict: false }));
            offered.push({ round, definitions });
            const request = { model, ...structuredClone(settings), max_output_tokens: budget.outputTokens, tools, input: [...input] };
            const reservation = encoder.encode(JSON.stringify(request), [], []).length + budget.outputTokens;
            requireAgent(reservation <= budget.contextTokens, 'CONTEXT_BUDGET_EXHAUSTED');
            requireAgent(tokens + reservation <= budget.totalTokens, 'TOKEN_BUDGET_EXHAUSTED');
            usage.requests++;
            const response = await ask(request, { round, signal, conversationStart });
            await onReceipt({ round, request, response });
            requireAgent(response?.model === model, 'MODEL_IDENTITY_MISMATCH');
            requireAgent(response.status === 'completed', 'MODEL_RESPONSE_INCOMPLETE');
            requireAgent(Array.isArray(response.output), 'MODEL_OUTPUT_INVALID');
            requireAgent(response.output.every(item => item && ['reasoning', 'function_call', 'message'].includes(item.type)), 'MODEL_OUTPUT_UNSUPPORTED');
            for (const key of ['input_tokens', 'output_tokens'])
                requireAgent(Number.isSafeInteger(response.usage?.[key]) && response.usage[key] >= 0, 'MODEL_USAGE_INVALID');
            usage.inputTokens += response.usage.input_tokens;
            usage.outputTokens += response.usage.output_tokens;
            const batch = response.output.filter(item => item.type === 'function_call');
            const loadOnly = host.deferred && batch.length > 0 && batch.every(call => call.name === loadToolsName) && loadRounds < host.deferred.length;
            if (loadOnly) loadRounds++;
            else tokens += response.usage.input_tokens + response.usage.output_tokens;
            requireAgent(tokens <= budget.totalTokens, 'TOKEN_BUDGET_EXHAUSTED');
            // Retain opaque reasoning items and message phase fields for stateless continuation.
            input.push(...structuredClone(response.output));
            if (!batch.length) {
                const messages = response.output.filter(item => item.type === 'message' && item.role === 'assistant');
                requireAgent(messages.length && messages.every(item => Array.isArray(item.content) && item.content.every(part => part?.type === 'output_text' && typeof part.text === 'string')), 'FINAL_TEXT_MISSING');
                answers.push(messages.flatMap(item => item.content.map(part => part.text)).join('\n'));
                if (++turn < turns.length) {
                    // Tool events after this marker belong to the next user turn.
                    host.events.push({ kind: 'turn', turn });
                    input.push({ role: 'user', content: turns[turn] });
                    continue;
                }
                return answers;
            }
            requireAgent(loadOnly || calls + batch.length <= budget.toolCalls, 'TOOL_CALL_BUDGET_EXHAUSTED');
            // Every call of a response is checked before any of them runs, so an invalid one stops the conversation without
            // the mutations of the calls before it.
            for (const call of batch) {
                requireAgent(typeof call.call_id === 'string' && call.call_id && !seen.has(call.call_id), 'TOOL_CALL_ID_INVALID');
                seen.add(call.call_id);
                requireAgent(typeof call.name === 'string' && typeof call.arguments === 'string', 'TOOL_CALL_INVALID');
            }
            if (!loadOnly) calls += batch.length;
            // Run one call of the response and return its output. Its event records `round`, its `position` in the response,
            // and `startMs` and `endMs`, when it started and when its result returned, in milliseconds from the conversation's
            // start.
            const run = async (call, position) => {
                // The host records a load_tools call as a load event rather than a tool event.
                const kind = host.deferred && call.name === loadToolsName ? 'load' : 'tool';
                const stamp = { round, position, startMs: elapsed(conversationStart) };
                let result;
                try { result = await host.toolsCall(call.name, JSON.parse(call.arguments), { signal, stamp }); }
                catch (error) {
                    if (!(error instanceof SyntaxError)) throw error;
                    result = { ok: false, error: { code: 'INVALID_JSON', message: 'Tool arguments must be valid JSON.' } };
                    host.events.push({ kind, name: call.name, rawArguments: call.arguments, result, ...stamp });
                }
                let output = JSON.stringify(result);
                if (Buffer.byteLength(output) > budget.resultBytes) output = JSON.stringify({ ok: false,
                    error: { code: 'TOOL_RESULT_TOO_LARGE', message: 'The operation completed but its result exceeded the host delivery limit. Inspect state; do not blindly retry a mutation. Use a bounded read or smaller query.' } });
                Object.assign(host.events.findLast(event => event.round === round && event.position === position),
                    { endMs: elapsed(conversationStart), delivery: { truncated: Buffer.byteLength(JSON.stringify(result)) > budget.resultBytes } });
                return { type: 'function_call_output', call_id: call.call_id, output };
            };
            // The outputs follow the response in the order of its calls. Concurrent calls start together in that order and
            // their events, recorded as each call finishes, are put back in it; every call finishes before the conversation
            // goes on or fails with the first failure in call order.
            if (concurrentToolCalls) {
                const start = host.events.length;
                const settled = await Promise.allSettled(batch.map(run));
                host.events.push(...host.events.splice(start).sort((a, b) => a.position - b.position));
                const failed = settled.find(item => item.status === 'rejected');
                if (failed) throw failed.reason;
                input.push(...settled.map(item => item.value));
            } else for (const [position, call] of batch.entries()) input.push(await run(call, position));
        }
        throw new AgentFailure('ROUND_BUDGET_EXHAUSTED');
    }
}

/**
 * Per user turn, from the request receipts of a case in order, each with `response`, `startMs` and `durationMs`: the model
 * requests and tool calls, `callsPerResponse` (how many responses held each number of tool calls), and for the first
 * response that held non-empty assistant text (`firstText`, null when none did) and the response without a tool call that
 * ended the turn (`end`), the requests up to and including it and the milliseconds from the start of the turn's first
 * request to the end of that response. A later conversation's turns follow the first one's; the requests of a turn that
 * did not end are left out. These are diagnostics: no check reads them.
 */
export function requestsByTurn(receipts) {
    const turns = [];
    let turn, turnStart;
    for (const { response, startMs, durationMs } of receipts) {
        if (!Array.isArray(response?.output)) break;
        if (!turn) [turn, turnStart] = [{ requests: 0, toolCalls: 0, callsPerResponse: {}, firstText: null, end: null }, startMs];
        const calls = response.output.filter(item => item.type === 'function_call').length;
        const reached = { requests: ++turn.requests, elapsedMs: startMs + durationMs - turnStart };
        turn.toolCalls += calls;
        turn.callsPerResponse[calls] = (turn.callsPerResponse[calls] ?? 0) + 1;
        if (!turn.firstText && response.output.some(item => item.type === 'message' && item.role === 'assistant'
            && item.content?.some(part => part?.type === 'output_text' && part.text?.trim()))) turn.firstText = reached;
        if (!calls) {
            turn.end = reached;
            turns.push(turn);
            turn = undefined;
        }
    }
    return turns;
}

/**
 * OpenAI Responses requests with this benchmark's request timeout. Only a request that produced
 * no response, rejected with HTTP 429 or 5xx or failed at the connection, is retried, and one
 * rejected with HTTP 400 is sent again once; see `benchmark/openai.mjs`.
 */
export const openAI = options => openAITransport({ ...options, endpoint: 'responses', requestSeconds: limits.requestSeconds });
