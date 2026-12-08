/**
 * The journal: the folder the file tools add entries to only through `record`, and the note line of an entry, the one
 * grammar that the tools write and that the boundary chunker leaves out of its window and of the indexed text.
 */
export const journalFolder = '/journal/';
/** The longest agent name on a note line, in Unicode code points. */
export const agentNameLimit = 64;
/** The longest `record` note, in Unicode code points as given, as the write schema's maxLength counts them. */
export const noteLimit = 300;

// A name of 1 to 64 code points without `→`, control characters or line and paragraph separators, starting and
// ending with a character other than whitespace: a host's agent name as the tools accept it, trimmed.
const agentName = `[^\\s\\p{Cc}→](?:[^\\p{Cc}\\u2028\\u2029→]{0,${agentNameLimit - 2}}[^\\s\\p{Cc}→])?`;
const agentNamePattern = new RegExp(`^${agentName}$`, 'u');
// Two spaces, `- `, the name, ` →`, then a space and a note of 1 to 300 code points without line breaks, or nothing.
const noteLinePattern = new RegExp(`^ {2}- ${agentName} →(?: [^\\r\\n\\u2028\\u2029]{1,${noteLimit}})?$`, 'u');

/** Whether `name`, already trimmed, can name the writer on a note line. */
export const isNoteAgentName = (name: string) => agentNamePattern.test(name);

/** The note line of a journal entry: two spaces, `- `, the agent's name, ` → ` and the note, which has no line breaks. */
export const noteLine = (agent: string, note: string) => `  - ${agent} → ${note}`;

/** Whether one line, without its line break, has the grammar of a note line. */
export const isNoteLine = (line: string) => noteLinePattern.test(line);
