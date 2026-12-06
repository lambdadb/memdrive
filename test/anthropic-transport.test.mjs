import assert from 'node:assert/strict';
import test from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { getFileToolDefinitions } from '@functional-systems/memdrive';
import { anthropic, messagesRequest, messagesTool } from '../benchmark/anthropic.mjs';
import { delay, requestFailure } from '../benchmark/openai.mjs';
import { ReplayFailure, runSession } from '../benchmark/beam/replay-agent.mjs';

const usage = (input = 10, output = 5, written = 0, read = 0) => ({ input_tokens: input, output_tokens: output, cache_creation_input_tokens: written,
    cache_read_input_tokens: read, cache_creation: null, inference_geo: null, output_tokens_details: null, server_tool_use: null, service_tier: 'standard', speed: null });
const message = (content, stopReason = 'end_turn', extra = {}) => ({ id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content,
    stop_reason: stopReason, stop_sequence: null, stop_details: null, container: null, diagnostics: null, usage: usage(), ...extra });
const text = value => ({ type: 'text', text: value, citations: null });
const thinking = signature => ({ type: 'thinking', thinking: '', signature });
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input, caller: { type: 'direct' } });

/** A stand-in SDK client: answers with `replies` in order (a reply that is an Error is thrown) and keeps every call. */
function fakeClient(replies) {
    const calls = [];
    return { calls, messages: { create: async (body, options) => {
        calls.push({ body: structuredClone(body), options });
        const reply = replies.shift();
        if (reply instanceof Error) throw reply;
        return structuredClone(reply);
    } } };
}
const transport = (client, options = {}) => anthropic({ client, requestSeconds: 180, ...options });
const statusError = status => Anthropic.APIError.generate(status, { type: 'error', error: { type: 'api_error', message: 'SERVICE-BODY-MARKER' } }, undefined, new Headers());
const connectionError = code => new Anthropic.APIConnectionError({ cause: Object.assign(new TypeError('fetch failed'), { cause: { code } }) });

const tools = [{ type: 'function', name: 'notion-fetch', description: 'Fetch.', parameters: { type: 'object', properties: { id: { anyOf: [{ type: 'string' }] } }, additionalProperties: {} },
    strict: false }, { type: 'function', name: 'notion-update-page', parameters: { type: 'object' }, strict: false }];
const request = (input, overrides = {}) => ({ model: 'claude-opus-5-5', reasoning: { effort: 'low' }, store: false, include: ['reasoning.encrypted_content'],
    parallel_tool_calls: false, max_output_tokens: 8192, tools, input, ...overrides });

test('a Responses-shaped request becomes a Messages request: system blocks, verbatim tools, auto tool choice, caching and effort', () => {
    const body = messagesRequest(request([{ role: 'developer', content: 'SERVER' }, { role: 'developer', content: 'Current date: 2024-03-01' },
        { role: 'user', content: 'Policy.' }, { role: 'user', content: 'Hello.' }]));
    assert.deepEqual(body, { model: 'claude-opus-5-5', max_tokens: 8192,
        system: [{ type: 'text', text: 'SERVER' }, { type: 'text', text: 'Current date: 2024-03-01' }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Policy.' }, { type: 'text', text: 'Hello.' }] }],
        tools: [{ name: 'notion-fetch', description: 'Fetch.', input_schema: tools[0].parameters }, { name: 'notion-update-page', input_schema: { type: 'object' } }],
        tool_choice: { type: 'auto', disable_parallel_tool_use: true }, output_config: { effort: 'low' }, cache_control: { type: 'ephemeral' } });
    assert.equal(JSON.stringify(body.tools[0].input_schema), JSON.stringify(tools[0].parameters));
    assert.deepEqual(messagesRequest(request([{ role: 'user', content: 'Hi.' }]), 'xhigh').output_config, { effort: 'xhigh' });
    assert.throws(() => messagesRequest(request([{ role: 'user', content: 'Hi.' }, { role: 'developer', content: 'Late.' }])), /must precede the conversation/);
    assert.throws(() => messagesRequest(request([{ role: 'user', content: 'Hi.' }, { type: 'function_call', call_id: 'x', name: 'n', arguments: '{}' }])), /lacks the Messages API block/);
    assert.throws(() => anthropic({ client: fakeClient([]), requestSeconds: 180, effort: 'minimal' }), /Use --effort/);
});

test('a tool conversation replays thinking, text and tool_use blocks verbatim and in order, with its tool results in one user message', async () => {
    const first = [thinking('SIG-1'), text('Let me check.'), toolUse('toolu_1', 'notion-fetch', { id: 'memory' }), toolUse('toolu_2', 'notion-update-page', { page_id: 'p' })];
    const second = [thinking('SIG-2'), text('Done.')];
    const client = fakeClient([message(first, 'tool_use'), message(second), message([text('Second answer.')])]);
    const events = [];
    const call = async (name, raw) => {
        events.push(name);
        return { event: { name, args: JSON.parse(raw), ok: true, result: {} }, output: `${name} output` };
    };
    const state = await runSession({ session: { index: 0, turns: [{ content: 'First.' }, { content: 'Second.' }] }, call, ask: transport(client), model: 'claude-opus-5-5',
        instructions: 'SERVER', definitions: tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters })), date: '2024-03-01' });
    assert.deepEqual(events, ['notion-fetch', 'notion-update-page']);
    assert.deepEqual(client.calls[1].body.messages, [
        { role: 'user', content: [{ type: 'text', text: 'First.' }] },
        { role: 'assistant', content: first },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'notion-fetch output' },
            { type: 'tool_result', tool_use_id: 'toolu_2', content: 'notion-update-page output' }] }]);
    assert.deepEqual(client.calls[2].body.messages.slice(3), [{ role: 'assistant', content: second }, { role: 'user', content: [{ type: 'text', text: 'Second.' }] }]);
    assert(client.calls.every(({ body, options }) => body.system.length === 2 && options.maxRetries === 0 && options.timeout === 180000));
    assert.deepEqual(state.input.filter(item => item.type).map(item => item.type), ['reasoning', 'message', 'function_call', 'function_call', 'function_call_output',
        'function_call_output', 'reasoning', 'message', 'message']);
});

test('responses map their stop reason, blocks and usage, and an unsupported block or a refusal stops the session', async () => {
    const answer = async reply => transport(fakeClient([reply]))(request([{ role: 'user', content: 'Hi.' }]));
    for (const stop of ['end_turn', 'tool_use', 'stop_sequence']) assert.equal((await answer(message([text('ok')], stop))).status, 'completed');
    for (const stop of ['max_tokens', 'pause_turn', 'model_context_window_exceeded']) {
        const response = await answer(message([text('cut')], stop));
        assert.deepEqual([response.status, response.incomplete_details, response.stop_details], ['incomplete', { reason: stop }, undefined]);
    }
    const refusal = await answer(message([], 'refusal', { stop_details: { type: 'refusal', category: 'cyber', explanation: 'EXPLANATION-MARKER' } }));
    assert.deepEqual([refusal.status, refusal.incomplete_details, refusal.stop_details], ['incomplete', { reason: 'refusal' }, { category: 'cyber' }]);
    assert(!JSON.stringify(refusal).includes('EXPLANATION-MARKER'));

    const response = await answer(message([thinking('SIG'), { type: 'redacted_thinking', data: 'OPAQUE' }, text('Hi.'), toolUse('toolu_9', 'notion-fetch', { id: 'x' })],
        'tool_use', { usage: usage(10, 5, 20, 30) }));
    assert.deepEqual(response.output.map(item => [item.type, item.anthropicBlock.type]), [['reasoning', 'thinking'], ['reasoning', 'redacted_thinking'], ['message', 'text'],
        ['function_call', 'tool_use']]);
    assert.deepEqual([response.output[2].content, response.output[3].call_id, response.output[3].arguments], [[{ type: 'output_text', text: 'Hi.' }], 'toolu_9', '{"id":"x"}']);
    assert.deepEqual({ ...response.usage, anthropic: undefined }, { input_tokens: 60, output_tokens: 5, input_tokens_details: { cached_tokens: 30, cache_creation_tokens: 20 },
        anthropic: undefined });
    assert.equal(response.usage.anthropic.cache_read_input_tokens, 30);
    const nulls = await answer(message([text('ok')], 'end_turn', { usage: { ...usage(7, 1), cache_creation_input_tokens: null, cache_read_input_tokens: null } }));
    assert.deepEqual([nulls.usage.input_tokens, nulls.usage.input_tokens_details], [7, { cached_tokens: 0, cache_creation_tokens: 0 }]);

    const session = reply => runSession({ session: { index: 0, turns: [{ content: 'Hi.' }] }, call: undefined, ask: transport(fakeClient([reply])), model: 'claude-opus-5-5',
        definitions: [] });
    await assert.rejects(session(message([{ type: 'server_tool_use', id: 'srv', name: 'web_search', input: {} }])),
        error => error instanceof ReplayFailure && error.code === 'MODEL_OUTPUT_UNSUPPORTED');
    await assert.rejects(session(message([], 'refusal')), error => error instanceof ReplayFailure && error.code === 'MODEL_RESPONSE_INCOMPLETE');
    await assert.rejects(session(message([text('ok')], 'end_turn', { model: 'claude-sonnet-5-5' })), error => error instanceof ReplayFailure && error.code === 'MODEL_IDENTITY_MISMATCH');
});

test('the retry policy is the OpenAI transport\'s: 429, 5xx and failed connections only, recorded without service text', async () => {
    const run = async (replies, options = {}) => {
        const client = fakeClient(replies), retries = [], waits = [];
        const ask = transport(client, { wait: async ms => { waits.push(ms); }, ...options });
        let outcome;
        try { outcome = { response: await ask(request([{ role: 'user', content: 'Hi.' }]), { onRetry: entry => retries.push(entry) }) }; } catch (error) { outcome = { error }; }
        return { ...outcome, retries, waits, calls: client.calls.length };
    };
    const healed = await run([statusError(429), statusError(529), connectionError('ECONNRESET'), message([text('ok')])]);
    assert.deepEqual([healed.response.status, healed.retries, healed.waits, healed.calls], ['completed', [429, 529, 'ECONNRESET'], [5000, 15000, 45000], 4]);
    const rejected = await run([statusError(400)]);
    assert.deepEqual([requestFailure(rejected.error), rejected.retries, rejected.calls], [{ code: 'MODEL_HTTP_ERROR', status: 400 }, [], 1]);
    assert(!String(rejected.error.message).includes('SERVICE-BODY-MARKER'));
    const spent = await run(Array.from({ length: 5 }, () => statusError(503)));
    assert.deepEqual([requestFailure(spent.error), spent.retries, spent.calls], [{ code: 'MODEL_HTTP_ERROR', status: 503 }, [503, 503, 503, 503], 5]);
    const unnamed = await run([new Anthropic.APIConnectionError({ cause: new TypeError('fetch failed') }), message([text('ok')])]);
    assert.deepEqual(unnamed.retries, ['FETCH_FAILED']);
    const timedOut = await run([new Anthropic.APIConnectionTimeoutError()]);
    assert.deepEqual([requestFailure(timedOut.error), timedOut.calls], [{ code: 'REQUEST_FAILED', cause: 'REQUEST_TIMEOUT' }, 1]);

    // The session's deadline ends a wait for a retry, without another request.
    const deadline = new AbortController(), client = fakeClient([statusError(500), message([text('never')])]);
    const ask = transport(client, { wait: (ms, signal) => { deadline.abort(new Error('deadline')); return delay(ms, signal); } });
    await assert.rejects(ask(request([{ role: 'user', content: 'Hi.' }]), { signal: deadline.signal }), /deadline/);
    assert.equal(client.calls.length, 1);
    const aborted = await run([new Anthropic.APIUserAbortError()]);
    assert.deepEqual([aborted.error instanceof Anthropic.APIUserAbortError, aborted.calls], [true, 1]);
});

test('tool schemas with a top-level combinator are sent as one object schema with the constraint first in the description', () => {
    const definitions = getFileToolDefinitions({ tools: ['guide', 'read', 'tree', 'list', 'search', 'findText', 'write'] });
    const sent = Object.fromEntries(definitions.map(tool => [tool.name, messagesTool({ name: tool.name, description: tool.description, parameters: tool.inputSchema })]));
    const original = Object.fromEntries(definitions.map(tool => [tool.name, tool]));
    // When the SDK's schemas change, these say how the Claude model now reads them.
    const constraints = {
        read: 'Input constraint: Provide parameters for exactly one of: (fileId) or (path) or (paths).',
        list: 'Input constraint: Provide parameters for exactly one of: (without cursor) or (cursor and nothing else).',
        findText: 'Input constraint: Provide parameters for exactly one of: (query, without cursor) or (cursor and nothing else).',
        write: 'Input constraint: Provide parameters for exactly one of: (op, path, content) or (op, fileId) or (op, content) or (operations and nothing else).',
    };
    for (const [name, tool] of Object.entries(sent)) {
        assert(['oneOf', 'anyOf', 'allOf'].every(key => !Object.hasOwn(tool.input_schema, key)), name);
        if (!Object.hasOwn(constraints, name)) {
            // Without a top-level combinator, a tool goes as it is.
            assert.equal(JSON.stringify(tool), JSON.stringify({ name, description: original[name].description, input_schema: original[name].inputSchema }), name);
            continue;
        }
        assert.equal(tool.description, `${constraints[name]}\n\n${original[name].description}`, name);
        assert.deepEqual([Object.keys(tool.input_schema.properties), tool.input_schema.required, tool.input_schema.additionalProperties],
            [Object.keys(original[name].inputSchema.properties), [], false], name);
        const { oneOf: _dropped, ...rest } = original[name].inputSchema;
        assert.deepEqual(tool.input_schema, rest, name);
    }
    assert.deepEqual(sent.write.input_schema.properties.operations.items.oneOf, original.write.inputSchema.properties.operations.items.oneOf);
    assert.deepEqual([sent.read.input_schema.dependencies, sent.search.input_schema.if, sent.search.input_schema.then, sent.write.input_schema.$defs],
        [original.read.inputSchema.dependencies, original.search.inputSchema.if, original.search.inputSchema.then, original.write.inputSchema.$defs]);
    // The read-only allowlists get the same definitions, and a request sends the flattened tools.
    const readOnly = getFileToolDefinitions({ tools: ['read', 'tree', 'list', 'search', 'findText'] });
    const body = messagesRequest(request([{ role: 'user', content: 'Hi.' }], { tools: readOnly.map(tool => ({ type: 'function', name: tool.name, description: tool.description,
        parameters: tool.inputSchema, strict: false })) }));
    assert.deepEqual(body.tools, readOnly.map(tool => sent[tool.name]));

    const object = extra => ({ type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['b'], ...extra });
    const flat = (parameters, description = 'Original.') => messagesTool({ name: 't', description, parameters });
    assert.deepEqual(flat(object({ anyOf: [{ required: ['a'] }, { required: ['a', 'b'] }] })), { name: 't',
        description: 'Input constraint: Provide parameters for at least one of: (a) or (a, b).\n\nOriginal.', input_schema: object({ required: ['b', 'a'] }) });
    assert.deepEqual(flat(object({ allOf: [{ required: ['a'] }] })), { name: 't', description: 'Original.', input_schema: object({ required: ['b', 'a'] }) });
    for (const [branch, reason] of [[{ const: 1 }, /branch with const/], [{ $ref: '#/$defs/missing' }, /resolve the combinator branch reference/],
        [{ not: { properties: {} } }, /not other than not: \{ required \}/], [{ required: ['a'], maxProperties: 2 }, /maxProperties other than 1/],
        [{ required: ['c'] }, /names a property the schema lacks: c/]])
        assert.throws(() => flat(object({ oneOf: [{ required: ['a'] }, branch] })), reason);
    assert.throws(() => flat(object({ oneOf: [{ required: ['a'] }], anyOf: [{ required: ['b'] }] })), /more than one top-level combinator/);
});
