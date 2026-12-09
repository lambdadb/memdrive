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
/** The beta under which a request says what happens to a replayed thinking block that another request prefix produced. */
const bindingControls = 'thinking-binding-controls-2026-08-01';
/** Leaves such a block out of the request, where the API would otherwise reject the request with HTTP 400. */
const dropUnbound = Object.freeze({ type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } });

/**
 * The request settings the transport adds or derives, in the form a manifest records them:
 * the effort (the override, else the request's reasoning effort), the tool choice, which forbids
 * parallel tool calls unless `parallelToolCalls`, automatic prompt caching, the thinking setting, which is left
 * out because current Claude models always think and reject turning it off, and how tool input
 * schemas are sent (see `messagesTool`). A thinking block is bound to the system prompt, tool list
 * and messages of the request that produced it, so a caller whose tool list changes during a
 * conversation sets `dropUnboundThinking`: thinking is then sent as adaptive, which is what leaving
 * it out means, with the instruction to drop a block the request no longer matches, under a beta.
 */
export const anthropicSettings = (effort, requestEffort = 'low', dropUnboundThinking = false, parallelToolCalls = false) => ({ effort: effort ?? requestEffort,
    tool_choice: parallelToolCalls ? { type: 'auto' } : { type: 'auto', disable_parallel_tool_use: true }, cache_control: { type: 'ephemeral' },
    ...(dropUnboundThinking ? { thinking: dropUnbound, betas: [bindingControls] } : { thinking: 'omitted' }),
    toolSchemas: 'unchanged; a tool with a top-level oneOf, anyOf or allOf fails the request' });

/**
 * A Responses function tool as a Messages API tool, with its name, description and input schema
 * unchanged. The Messages API rejects `oneOf`, `anyOf` and `allOf` at the top level of an input
 * schema; the SDK's file tools have none, and a tool that has one fails here, naming the tool,
 * rather than being rewritten into text the OpenAI model does not read.
 */
export function messagesTool(tool) {
    for (const key of ['oneOf', 'anyOf', 'allOf'])
        assert(!Object.hasOwn(tool.parameters ?? {}, key), `The input schema of ${tool.name} has a top-level ${key}, which the Messages API rejects`);
    return { name: tool.name, ...(tool.description === undefined ? {} : { description: tool.description }), input_schema: tool.parameters };
}

/**
 * The Messages API body for a Responses-shaped request. Developer items become `system` text
 * blocks in order and must all come before the conversation; user items and tool outputs become
 * user content (`tool_result` blocks for outputs) and consecutive items of one role share one
 * message; items this transport returned earlier replay their carried Messages API blocks
 * unchanged and in order, signatures included. `store` and `include` have no equivalent.
 */
export function messagesRequest(request, effort, dropUnboundThinking = false) {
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
    // A request that does not set parallel_tool_calls to false allows parallel tool calls.
    const settings = anthropicSettings(effort, request.reasoning?.effort, dropUnboundThinking, request.parallel_tool_calls !== false);
    const tools = request.tools ?? [];
    return { model: request.model, max_tokens: request.max_output_tokens, ...(system.length ? { system } : {}), messages,
        ...(tools.length ? { tools: tools.map(messagesTool), tool_choice: settings.tool_choice } : {}),
        ...(settings.effort === undefined ? {} : { output_config: { effort: settings.effort } }), cache_control: settings.cache_control,
        ...(dropUnboundThinking ? { thinking: structuredClone(settings.thinking) } : {}) };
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
 * HTTP 429 and 5xx and connections that failed before a response are retried, an HTTP 400 is sent
 * again once, and nothing else is sent again, neither the session's abort nor the request timeout.
 * `client` defaults to a zero-argument SDK client
 * (credentials from `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or an `ant auth login` profile), or
 * one with `key`. Failures carry only what `requestFailure` records: an HTTP status, with the error's type and
 * code for a rejection that is not retried, or a cause code. With `dropUnboundThinking` (see
 * `anthropicSettings`) the request goes to the beta Messages endpoint with the beta it needs.
 */
export function anthropic({ client, key, effort, requestSeconds, dropUnboundThinking = false, wait = delay }) {
    assert(Number.isSafeInteger(requestSeconds) && requestSeconds > 0, 'Invalid request timeout');
    assert(effort === undefined || anthropicEfforts.includes(effort), 'Use --effort low, medium, high, xhigh or max');
    client ??= new Anthropic({ ...(key ? { apiKey: key } : {}), maxRetries: 0 });
    return async (request, { signal, onRetry } = {}) => {
        const body = messagesRequest(request, effort, dropUnboundThinking), options = { signal, timeout: requestSeconds * 1000, maxRetries: 0 };
        return withRetry(async () => {
            let message;
            try {
                message = dropUnboundThinking ? await client.beta.messages.create({ ...body, betas: [bindingControls] }, options)
                    : await client.messages.create(body, options);
            } catch (error) {
                // Most specific first: the timeout is a connection error, and every one of these is an APIError.
                if (error instanceof Anthropic.APIUserAbortError) throw error;
                if (error instanceof Anthropic.APIConnectionTimeoutError) throw failed('REQUEST_TIMEOUT');
                if (error instanceof Anthropic.APIConnectionError) {
                    const code = connectionCode(error.cause);
                    return { retry: code, error: failed(code) };
                }
                if (error instanceof Anthropic.APIError && Number.isInteger(error.status)) {
                    // `error.error` is the parsed error response body, when the body was JSON. `withRetry` sends a 400 again once.
                    if (!retryable(error.status)) throw httpFailure(error.status, error.error);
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
