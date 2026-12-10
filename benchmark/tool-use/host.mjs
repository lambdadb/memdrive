import { createFileTools, fileToolError, fileToolGuide, fileToolGuideTopics } from '@functional-systems/memdrive';

export const guideURI = 'memdrive://docs/file-tools';
const guideResources = [
    { uri: guideURI, name: 'MemDrive file tool guide', document: fileToolGuide },
    ...Object.entries(fileToolGuideTopics).map(([topic, document]) =>
        ({ uri: `memdrive://docs/${topic}`, name: document.title, document })),
];
const reads = ['read', 'tree', 'list', 'search', 'findText'];
/** The benchmark host's own tool under `tools: 'deferred'`, which loads the drive's tools by name. */
export const loadToolsName = 'load_tools';
/** The definition of `load_tools` for the drive tools `names`: the only definition that names them before they are loaded. */
const loadToolsDefinition = names => ({ name: loadToolsName,
    description: `The drive's tools must be loaded by name before they can be called. Tools to load: ${names.join(', ')}.`,
    inputSchema: { type: 'object', properties: { names: { type: 'array', items: { type: 'string', enum: [...names] }, minItems: 1, uniqueItems: true,
        description: 'Names of the tools to load.' } }, required: ['names'], additionalProperties: false } });

/**
 * The tool that gives the model its own notes about the user, which a scenario's `memory` fills when its `memoryTool` is
 * set: a client's own memory search beside the drive's tools. It returns every note, whatever the query.
 */
export const notesToolName = 'search_notes';
const notesToolDefinition = { name: notesToolName,
    description: 'Search the notes you keep yourself about the user, apart from any connected drive. Returns your notes about the user.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'What to look for in your notes.' } }, required: ['query'], additionalProperties: false } };

// A protocol-shaped, in-process host. It is not an MCP server or wire implementation.
// It connects main of one authorized drive with a fixed allowlist. In writable
// tasks the host, not the model, makes every write a checkpointed write named
// turn-<n>, so a failed write leaves main at its latest checkpoint. A counter is
// unique here only because every conversation gets a fresh store; a real host
// needs names unique across restarts. `beforeCall` and `afterCall`
// let a scenario act as a concurrent writer between tool calls: right before a call
// runs, or right after its result is recorded. `resultLimit`, when a
// scenario sets it, replaces the SDK's default limit of a read or search result.
// With `tools: 'deferred'` the host lists `load_tools` and the SDK definitions of the drive tools loaded so far in the
// conversation, in catalog order, instead of every definition: a `load_tools` call is recorded as a `load` event, and a
// call of a drive tool not loaded yet fails with TOOL_NOT_LOADED without reaching the SDK or `beforeCall`. Loading is
// read from the events since the last `conversation` marker, so a later conversation starts with nothing loaded.
// A call's `stamp` holds fields the caller records on the call's event; the agent passes the round of the response that
// held the call, its position there and when it started. With `notes` the host also offers `search_notes`, last in every
// list and always loaded, as a client's own tool is: a call of it is a `tool` event that returns `{ notes }`.
export function createHost({ drive, writable, guide, beforeCall, afterCall, resultLimit, tools: loading = 'eager', notes }) {
    const events = [];
    let turn = 0;
    const tools = createFileTools({ drive, tools: [...(guide === 'tool' ? ['guide'] : []), ...reads, ...(writable ? ['write'] : [])], timeZone: 'UTC', agentName: 'Assistant',
        ...(writable ? { checkpoint: () => ({ name: `turn-${++turn}` }) } : {}), ...(resultLimit === undefined ? {} : { resultLimit }) });
    const deferred = loading === 'deferred' ? tools.definitions.map(tool => tool.name) : null;
    const loaded = () => events.slice(events.findLastIndex(event => event.kind === 'conversation') + 1)
        .findLast(event => event.kind === 'load' && !event.result.error)?.result.loaded ?? [];
    return {
        events,
        // The drive tools a conversation loads by name with load_tools, or null when every definition is listed up front.
        deferred,
        toolsList() {
            const own = notes ? [structuredClone(notesToolDefinition)] : [];
            if (!deferred) return { tools: [...structuredClone(tools.definitions), ...own] };
            const now = loaded();
            return { tools: [loadToolsDefinition(deferred), ...structuredClone(tools.definitions.filter(tool => now.includes(tool.name))), ...own] };
        },
        resourcesList() { return { resources: guide === 'resource'
            ? guideResources.map(({ uri, name }) => ({ uri, name, mimeType: 'text/markdown' })) : [] }; },
        resourcesRead(uri) {
            const resource = guideResources.find(item => item.uri === uri);
            if (guide !== 'resource' || !resource) throw new Error('Resource unavailable');
            const { document } = resource;
            events.push({ kind: 'resource_read', actor: 'host', uri, version: document.version });
            return { contents: [{ uri, mimeType: 'text/markdown', text: document.content }], version: document.version };
        },
        async toolsCall(name, args, { signal, stamp } = {}) {
            let result;
            if (notes && name === notesToolName) {
                result = typeof args?.query === 'string' ? { notes: [...notes] } : { ok: false, error: { code: 'INVALID_INPUT', message: 'Pass query, a string.' } };
                events.push({ kind: 'tool', name, args: structuredClone(args), result: structuredClone(result), ...stamp });
                return result;
            }
            if (deferred && name === loadToolsName) {
                // Names the model may load: a non-empty list of distinct offered names and nothing else. An invalid call loads nothing.
                const names = args?.names;
                const valid = args && typeof args === 'object' && Object.keys(args).length === 1 && Array.isArray(names) && names.length > 0
                    && names.every(item => deferred.includes(item)) && new Set(names).size === names.length;
                const now = loaded();
                result = valid ? { loaded: deferred.filter(item => now.includes(item) || names.includes(item)) }
                    : { ok: false, error: { code: 'INVALID_INPUT', message: `Pass names, a non-empty list of distinct tool names, each one of: ${deferred.join(', ')}.` } };
                events.push({ kind: 'load', name, args: structuredClone(args), result: structuredClone(result), ...stamp });
                return result;
            }
            if (deferred?.includes(name) && !loaded().includes(name)) {
                result = { ok: false, error: { code: 'TOOL_NOT_LOADED', message: `Load this tool with ${loadToolsName} before calling it.` } };
                events.push({ kind: 'tool', name, args: structuredClone(args), result: structuredClone(result), ...stamp });
                return result;
            }
            await beforeCall?.(name, args);
            try { result = await tools.execute(name, args, { signal }); }
            catch (error) { result = fileToolError(error); }
            const event = { kind: 'tool', name, args: structuredClone(args), result: structuredClone(result), ...stamp };
            events.push(event);
            await afterCall?.(event);
            return result;
        },
    };
}
