// The model-read text a reader is given: the SDK's server instructions, the definitions of its whole tool
// catalog and what its guide tool returns, all from the public package API, optionally with a wording
// candidate applied as exact replacements before it is in src/.
import assert from 'node:assert/strict';
import { fileToolGuide, fileToolGuideTopics, fileToolInstructions, getFileToolDefinitions } from '@functional-systems/memdrive';
import { toolNames } from '../beam/replay-agent.mjs';

/**
 * The model-read text of the installed package: `instructions`, `tools` (name, description and input
 * schema, as a model provider receives them), and the guide's `index` and `topics` contents. Result
 * notices and error messages are not included: the package does not export them.
 */
export function modelText() {
    return structuredClone({ instructions: fileToolInstructions,
        tools: getFileToolDefinitions({ tools: toolNames }).map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema })),
        guide: { index: fileToolGuide.content, topics: Object.fromEntries(Object.entries(fileToolGuideTopics).map(([topic, document]) => [topic, document.content])) } });
}

/** Count the occurrences of `from` in every string of `value`, replacing each with `to` when `to` is given. */
function replaceStrings(value, from, to) {
    let count = 0;
    const visit = item => {
        if (typeof item === 'string') {
            const parts = item.split(from);
            count += parts.length - 1;
            return to === undefined ? item : parts.join(to);
        }
        if (Array.isArray(item)) return item.map(visit);
        if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, visit(entry)]));
        return item;
    };
    const result = visit(value);
    return { count, result };
}

/**
 * Validate a candidate file's content: `{ replacements: [{ in, from, to }] }`, where `in` names one
 * surface: `instructions`, `guide` (the index), `guide:<topic>`, `tool:<name>` (a tool description) or
 * `schema:<name>` (every string of a tool's input schema, such as its field descriptions).
 */
export function parseCandidate(value) {
    assert(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => key === 'replacements'),
        'A candidate file is an object with only replacements');
    assert(Array.isArray(value.replacements) && value.replacements.length > 0, 'A candidate needs at least one replacement');
    for (const entry of value.replacements) {
        assert(entry && typeof entry === 'object' && Object.keys(entry).sort().join() === 'from,in,to', 'Each replacement has exactly in, from and to');
        assert(typeof entry.in === 'string' && typeof entry.from === 'string' && entry.from && typeof entry.to === 'string', 'Replacement in, from and to are strings and from is not empty');
    }
    return value.replacements;
}

/** `text` with each replacement applied in order; each `from` must occur exactly once in its surface at that point. */
export function applyCandidate(text, replacements) {
    const next = structuredClone(text);
    for (const { in: where, from, to } of replacements) {
        const [kind, name] = where.split(/:(.*)/s);
        const tool = name === undefined ? undefined : next.tools.find(item => item.name === name);
        const surface = where === 'instructions' ? { get: () => next.instructions, set: value => { next.instructions = value; } }
            : where === 'guide' ? { get: () => next.guide.index, set: value => { next.guide.index = value; } }
                : kind === 'guide' && Object.hasOwn(next.guide.topics, name) ? { get: () => next.guide.topics[name], set: value => { next.guide.topics[name] = value; } }
                    : kind === 'tool' && tool ? { get: () => tool.description, set: value => { tool.description = value; } }
                        : kind === 'schema' && tool ? { get: () => tool.input_schema, set: value => { tool.input_schema = value; } } : null;
        assert(surface, `Unknown replacement target ${where}; use instructions, guide, guide:<topic>, tool:<name> or schema:<name>`);
        const { count, result } = replaceStrings(surface.get(), from, to);
        assert(count === 1, `Expected the replaced text once in ${where}, found it ${count} times`);
        surface.set(result);
    }
    return next;
}

/**
 * The reader's system prompt: a review framing around the exact text the assistant is given. The reader
 * is told it has no tools and is asked what the text requires, not what it would think best.
 */
export function systemPrompt(text) {
    return 'You are reviewing the instructions that an AI assistant receives when a host connects it to the user\'s memory drive. '
        + 'Everything between <assistant-context> and </assistant-context> is exactly what that assistant is given: its server instructions, '
        + 'sent to it as a system message, its tool definitions (name, description and JSON input schema) and what its guide tool returns. You are not that assistant, '
        + 'you have no tools and you take no action. For the scenario you are given, state what these instructions require the assistant to do, '
        + 'judging from the instructions as written, not from what you think would be best. Reply with one JSON object only.\n\n'
        + '<assistant-context>\nServer instructions:\n' + text.instructions + '\n\nTools:\n' + JSON.stringify(text.tools, null, 1)
        + '\n\nGuide index (returned by the guide tool without a topic):\n' + text.guide.index
        + '\n\nGuide topics (returned by the guide tool with a topic):\n' + Object.values(text.guide.topics).join('\n\n---\n\n') + '\n</assistant-context>';
}
