// A Claude Messages API transport with the call contract of `openAI(...)` in openai.mjs: it takes
// the Responses-shaped request the BEAM replay builds and resolves to a Responses-shaped response,
// so the replay's session loop stays provider-neutral. It uses the official Anthropic SDK, a
// development dependency that the SDK package under src/ never imports, with the SDK's own retries
// off and openai.mjs's `modelRetry` policy instead. It records nothing itself.
import assert from 'node:assert/strict';
import Anthropic from '@anthropic-ai/sdk';
import { connectionCode, delay, failed, httpFailure, retryable, withRetry } from './openai.mjs';

/** The effort levels of `output_config.effort` on current Claude models. */
export const anthropicEfforts = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
/** Stop reasons after which the response is complete; any other is reported as `incomplete`. */
const completeStops = new Set(['end_turn', 'tool_use', 'stop_sequence']);
/** Response blocks that become Responses output items; any other type makes the response unsupported. */
const reasoningBlocks = new Set(['thinking', 'redacted_thinking']);
/** The output-item field that carries the Messages API block an item came from, replayed verbatim. */
const carried = 'anthropicBlock';

/**
 * The request settings the transport adds or derives, in the form a manifest records them:
 * the effort (the override, else the request's reasoning effort), the tool choice for a request
 * that forbids parallel tool calls, automatic prompt caching, the thinking setting, which is left
 * out because current Claude models always think and reject turning it off, and how tool input
 * schemas with a top-level combinator are sent (see `messagesTool`).
 */
export const anthropicSettings = (effort, requestEffort = 'low') => ({ effort: effort ?? requestEffort,
    tool_choice: { type: 'auto', disable_parallel_tool_use: true }, cache_control: { type: 'ephemeral' }, thinking: 'omitted',
    toolSchemas: 'a top-level oneOf, anyOf or allOf is flattened into one object schema, and the constraint is stated at the start of the description' });

const combinators = ['oneOf', 'anyOf', 'allOf'];
const leads = { oneOf: 'exactly one of', anyOf: 'at least one of' };

/**
 * One branch of a top-level combinator as the description states it and the names it requires.
 * Only the branch forms the SDK's file tools use are accepted; anything else fails rather than
 * dropping a constraint unnoticed: `required`; `not: { required }` (stated as "without <names>");
 * `maxProperties: 1` (stated as "and nothing else"); and a `$ref` into the schema's own `$defs`,
 * whose definition contributes its `required` names. A referenced definition narrows properties
 * the top level already defines more broadly (the `write` operations each fix `op` to one value
 * and require one of their fields): the flat schema keeps the top level's definitions and the
 * SDK still validates every input, as it does behind a Claude MCP client, which presents these
 * tools the same way.
 */
function branch(entry, schema) {
    assert(entry && typeof entry === 'object' && !Array.isArray(entry), 'A combinator branch must be an object schema');
    const unknown = Object.keys(entry).filter(key => !['required', 'not', 'maxProperties', '$ref'].includes(key));
    assert.equal(unknown.length, 0, `Cannot state a combinator branch with ${unknown.join(', ')} in a tool description`);
    const required = [...(entry.required ?? [])];
    if (entry.$ref !== undefined) {
        const name = /^#\/\$defs\/([^/]+)$/.exec(entry.$ref)?.[1];
        const definition = name && schema.$defs?.[name];
        assert(definition && typeof definition === 'object', `Cannot resolve the combinator branch reference ${entry.$ref}`);
        for (const property of Object.keys(definition.properties ?? {}))
            assert(Object.hasOwn(schema.properties ?? {}, property), `The definition ${name} has a property the top level lacks: ${property}`);
        required.push(...(definition.required ?? []).filter(property => !required.includes(property)));
    }
    const excluded = entry.not === undefined ? [] : entry.not.required;
    assert(entry.not === undefined || (Object.keys(entry.not).length === 1 && Array.isArray(excluded)), 'Cannot state a combinator branch with a not other than not: { required }');
    assert(entry.maxProperties === undefined || entry.maxProperties === 1, 'Cannot state a combinator branch with a maxProperties other than 1');
    for (const property of [...required, ...excluded])
        assert(Object.hasOwn(schema.properties ?? {}, property), `A combinator branch names a property the schema lacks: ${property}`);
    const named = [...required, ...(excluded.length ? [`without ${excluded.join(', ')}`] : [])].join(', ');
    return { text: `(${entry.maxProperties === 1 ? `${named || 'nothing'} and nothing else` : named})`, required };
}

/**
 * A Responses function tool as a Messages API tool: name, description and input schema unchanged,
 * except that the Messages API rejects `oneOf`, `anyOf` and `allOf` at the top level of an input
 * schema. Such a schema is sent as one object schema, as Claude's own MCP client presents these
 * tools: the top-level properties (where the SDK already defines every branch's properties),
 * `required` as the top level's plus the names every branch requires (any branch, for `allOf`),
 * every other top-level keyword kept and nested combinators untouched; the description then begins
 * with the constraint, `Input constraint: Provide parameters for exactly one of: (a, b) or (c).`
 * (`at least one of` for `anyOf`, nothing for `allOf`), listing each distinct branch once.
 */
export function messagesTool(tool) {
    const schema = tool.parameters, kinds = combinators.filter(key => Object.hasOwn(schema ?? {}, key));
    const plain = { name: tool.name, ...(tool.description === undefined ? {} : { description: tool.description }) };
    if (!kinds.length) return { ...plain, input_schema: schema };
    assert.equal(kinds.length, 1, `Cannot flatten more than one top-level combinator in ${tool.name}`);
    const [kind] = kinds;
    assert(schema.type === 'object' && Array.isArray(schema[kind]) && schema[kind].length > 0, `Cannot flatten the top-level ${kind} of ${tool.name}`);
    const branches = schema[kind].map(entry => branch(entry, schema));
    const shared = kind === 'allOf' ? [...new Set(branches.flatMap(item => item.required))]
        : branches[0].required.filter(property => branches.every(item => item.required.includes(property)));
    const flat = { ...schema, required: [...new Set([...(schema.required ?? []), ...shared])] };
    delete flat[kind];
    const sentence = kind === 'allOf' ? null
        : `Input constraint: Provide parameters for ${leads[kind]}: ${[...new Set(branches.map(item => item.text))].join(' or ')}.`;
    return { ...plain, ...(sentence === null ? {} : { description: tool.description === undefined ? sentence : `${sentence}\n\n${tool.description}` }), input_schema: flat };
}

/**
 * The Messages API body for a Responses-shaped request. Developer items become `system` text
 * blocks in order and must all come before the conversation; user items and tool outputs become
 * user content (`tool_result` blocks for outputs) and consecutive items of one role share one
 * message; items this transport returned earlier replay their carried Messages API blocks
 * unchanged and in order, signatures included. `store` and `include` have no equivalent.
 */
export function messagesRequest(request, effort) {
    const system = [], messages = [];
    const add = (role, block) => {
        if (messages.at(-1)?.role === role) messages.at(-1).content.push(block);
        else messages.push({ role, content: [block] });
    };
    for (const item of request.input) {
        if (item.role === 'developer') {
            assert(messages.length === 0, 'Developer messages must precede the conversation for the Anthropic transport');
            system.push({ type: 'text', text: item.content });
        } else if (item.role === 'user') add('user', { type: 'text', text: item.content });
        else if (item.type === 'function_call_output') add('user', { type: 'tool_result', tool_use_id: item.call_id, content: item.output });
        else if (['reasoning', 'function_call', 'message'].includes(item.type)) {
            // Only this transport's own output can be replayed; a block is never reconstructed.
            assert(item[carried] && typeof item[carried].type === 'string', 'An assistant item lacks the Messages API block it came from');
            add('assistant', structuredClone(item[carried]));
        } else assert.fail('Unsupported input item for the Anthropic transport');
    }
    const settings = anthropicSettings(effort, request.reasoning?.effort);
    const tools = request.tools ?? [];
    return { model: request.model, max_tokens: request.max_output_tokens, ...(system.length ? { system } : {}), messages,
        ...(tools.length ? { tools: tools.map(messagesTool),
        tool_choice: request.parallel_tool_calls === false ? settings.tool_choice : { type: 'auto' } } : {}),
        ...(settings.effort === undefined ? {} : { output_config: { effort: settings.effort } }), cache_control: settings.cache_control };
}

/**
 * The Responses-shaped form of a Messages API response that the replay validates: `status` is
 * `completed` after `end_turn`, `tool_use` or `stop_sequence` and `incomplete` with the stop reason
 * otherwise (a refusal adds its category, never its explanation); one output item per content block
 * in order, each carrying its block; `usage.input_tokens` counts the whole prompt, cached or not.
 */
function responsesResponse(message) {
    const output = message.content.map(block => {
        const source = { [carried]: structuredClone(block) };
        if (reasoningBlocks.has(block.type)) return { type: 'reasoning', ...source };
        if (block.type === 'text') return { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: block.text }], ...source };
        if (block.type === 'tool_use') return { type: 'function_call', call_id: block.id, name: block.name, arguments: JSON.stringify(block.input), ...source };
        // A type the replay rejects as unsupported output, rather than a dropped block.
        return { type: `anthropic_${block.type}`, ...source };
    });
    const complete = completeStops.has(message.stop_reason), usage = message.usage;
    const read = usage?.cache_read_input_tokens ?? 0, written = usage?.cache_creation_input_tokens ?? 0;
    return { id: message.id, model: message.model, status: complete ? 'completed' : 'incomplete', stop_reason: message.stop_reason,
        ...(complete ? {} : { incomplete_details: { reason: message.stop_reason } }),
        ...(message.stop_reason === 'refusal' ? { stop_details: { category: message.stop_details?.category ?? null } } : {}),
        output,
        usage: { ...(Number.isSafeInteger(usage?.input_tokens) ? { input_tokens: usage.input_tokens + read + written } : {}),
            ...(Number.isSafeInteger(usage?.output_tokens) ? { output_tokens: usage.output_tokens } : {}),
            input_tokens_details: { cached_tokens: read, cache_creation_tokens: written }, anthropic: usage ?? null } };
}

/**
 * One Messages API request per call, each attempt bounded by `requestSeconds`, with `modelRetry`:
 * only HTTP 429 and 5xx and connections that failed before a response are sent again; the
 * session's abort and the request timeout are not. `client` defaults to a zero-argument SDK client
 * (credentials from `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or an `ant auth login` profile), or
 * one with `key`. Failures carry only what `requestFailure` records: an HTTP status or a cause code.
 */
export function anthropic({ client, key, effort, requestSeconds, wait = delay }) {
    assert(Number.isSafeInteger(requestSeconds) && requestSeconds > 0, 'Invalid request timeout');
    assert(effort === undefined || anthropicEfforts.includes(effort), 'Use --effort low, medium, high, xhigh or max');
    client ??= new Anthropic({ ...(key ? { apiKey: key } : {}), maxRetries: 0 });
    return async (request, { signal, onRetry } = {}) => {
        const body = messagesRequest(request, effort);
        return withRetry(async () => {
            let message;
            try {
                message = await client.messages.create(body, { signal, timeout: requestSeconds * 1000, maxRetries: 0 });
            } catch (error) {
                // Most specific first: the timeout is a connection error, and every one of these is an APIError.
                if (error instanceof Anthropic.APIUserAbortError) throw error;
                if (error instanceof Anthropic.APIConnectionTimeoutError) throw failed('REQUEST_TIMEOUT');
                if (error instanceof Anthropic.APIConnectionError) {
                    const code = connectionCode(error.cause);
                    return { retry: code, error: failed(code) };
                }
                if (error instanceof Anthropic.APIError && Number.isInteger(error.status)) {
                    if (!retryable(error.status)) throw httpFailure(error.status);
                    return { retry: error.status, error: httpFailure(error.status) };
                }
                throw error;
            }
            const response = responsesResponse(message);
            assert(!key || !JSON.stringify(response).includes(key), 'Response contained a credential');
            return { value: response };
        }, { signal, onRetry, wait });
    };
}
