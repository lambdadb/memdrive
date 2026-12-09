import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getFileToolDefinitions } from '@functional-systems/memdrive';
import { runAgent, serverInstructions } from '../benchmark/tool-use/agent.mjs';
import { formatEvaluationSummary, readEvaluationReport } from '../benchmark/tool-use/report.mjs';
import { runEvaluation, summarize } from '../benchmark/tool-use/run.mjs';
import { scriptedAgent } from '../benchmark/tool-use/scripted.mjs';
import { scenarios } from '../benchmark/tool-use/scenarios.mjs';

const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 20, cache_read_input_tokens: 30 };

/**
 * A stand-in Anthropic SDK client that plays the scripted agent of one scenario and guide: it hands the
 * script the tool results of the Messages request, and whether its tool choice allows parallel tool calls,
 * and answers with a thinking block and the script's calls or answer as Messages API blocks. It keeps every request body, and for a request to the beta
 * endpoint the betas it named.
 */
function scriptedClaude(scenario, guide) {
    const script = scriptedAgent(scenarios.find(item => item.id === scenario), guide), bodies = [], betas = [];
    const create = async body => {
        bodies.push(structuredClone(body));
        const input = body.messages.flatMap(message => message.role === 'user' ? message.content.filter(block => block.type === 'tool_result')
            .map(block => ({ type: 'function_call_output', call_id: block.tool_use_id, output: block.content })) : []);
        const { output } = await script({ model: body.model, tools: body.tools ?? [], input, parallel_tool_calls: body.tool_choice?.disable_parallel_tool_use !== true });
        const content = [{ type: 'thinking', thinking: '', signature: `SIG-${bodies.length}` }, ...output.map(item => item.type === 'function_call'
            ? { type: 'tool_use', id: item.call_id, name: item.name, input: JSON.parse(item.arguments) } : { type: 'text', text: item.content[0].text })];
        return { id: 'msg_test', type: 'message', role: 'assistant', model: body.model, content, stop_reason: content.at(-1).type === 'tool_use' ? 'tool_use' : 'end_turn',
            stop_sequence: null, stop_details: null, usage };
    };
    return { bodies, betas, messages: { create }, beta: { messages: { create: async ({ betas: named, ...body }) => { betas.push(named); return create(body); } } } };
}

async function withDirectory(prefix, body) {
    const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
    try { return await body(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

test('the default provider sends the requests it sent before the provider option, and records them', () => withDirectory('tool-openai-', async directory => {
    const requests = [];
    const run = await runEvaluation({ output: path.join(directory, 'run'), mode: 'model', guide: 'resource', scenario: 'recall',
        askFactory: (scenario, guide) => {
            const script = scriptedAgent(scenario, guide);
            return async (request, options) => { requests.push(structuredClone(request)); return script(request, options); };
        } });
    assert.equal(run.summary.passed, 1);
    // The exact fields and their order, as the requests of earlier runs record them.
    for (const request of requests) {
        assert(JSON.stringify(request).startsWith('{"model":"gpt-6.1-sol","reasoning":{"effort":"low"},"store":false,"include":["reasoning.encrypted_content"],'
            + '"parallel_tool_calls":false,"max_output_tokens":8192,"tools":[{"type":"function","name":"read",'));
        assert.deepEqual(Object.keys(request), ['model', 'reasoning', 'store', 'include', 'parallel_tool_calls', 'max_output_tokens', 'tools', 'input']);
    }
    // The resource channel puts the host-read guide resources between the server instructions and the task.
    const roles = requests[0].input.map(item => item.role);
    assert.deepEqual([roles[0], roles.at(-1), roles.length > 2 && roles.slice(1, -1).every(role => role === 'developer')], ['developer', 'user', true]);
    assert.deepEqual([run.manifest.provider, run.manifest.transport, run.manifest.request, Object.hasOwn(run.manifest, 'modelSdk'), run.summary.provider],
        ['openai', 'injected-test', { reasoning: { effort: 'low' }, store: false, include: ['reasoning.encrypted_content'], parallel_tool_calls: false }, false, 'openai']);
    const scripted = await runEvaluation({ output: path.join(directory, 'scripted'), mode: 'scripted', guide: 'none', scenario: 'recall' });
    assert.deepEqual([scripted.manifest.provider, Object.hasOwn(scripted.manifest, 'request'), scripted.summary.modelTasksPassed], [null, false, null]);
}));

test('with --provider anthropic each guide channel and a multi-turn conversation run through the Messages API translation', () => withDirectory('tool-claude-', async directory => {
    const settings = { effort: 'high', tool_choice: { type: 'auto', disable_parallel_tool_use: true }, cache_control: { type: 'ephemeral' }, thinking: 'omitted',
        toolSchemas: 'unchanged; a tool with a top-level oneOf, anyOf or allOf fails the request' };
    for (const guide of ['none', 'tool', 'resource']) {
        const client = scriptedClaude('recall', guide);
        const run = await runEvaluation({ output: path.join(directory, `recall-${guide}`), mode: 'model', provider: 'anthropic', effort: 'high', guide, scenario: 'recall',
            anthropicClient: client });
        assert(run.summary.passed === 1 && client.bodies.length >= 2, guide);
        const [first, second] = client.bodies;
        // The resource channel's guide resources follow the server instructions as system blocks; the tool channel offers the guide tool.
        assert.equal(first.system[0].text, serverInstructions);
        assert.equal(first.system.length > 1, guide === 'resource');
        assert(first.system.every(block => block.type === 'text' && block.text.length > 0));
        assert.equal(first.tools.some(tool => tool.name === 'guide'), guide === 'tool');
        // The SDK's definitions go unchanged: no top-level combinator, which the Messages API rejects, and no added text.
        assert(first.tools.every(tool => ['oneOf', 'anyOf', 'allOf'].every(key => !Object.hasOwn(tool.input_schema, key))));
        assert.equal(first.tools.find(tool => tool.name === 'read').description, getFileToolDefinitions({ tools: ['read'] })[0].description);
        assert.deepEqual([first.model, first.max_tokens, first.output_config, first.tool_choice, first.cache_control, Object.hasOwn(first, 'thinking')],
            ['claude-opus-5-5', 8192, { effort: 'high' }, settings.tool_choice, settings.cache_control, false]);
        // The second round replays the first answer's blocks unchanged, then the tool result.
        assert.deepEqual(second.messages.map(message => [message.role, message.content.map(block => block.type)]),
            [['user', ['text']], ['assistant', ['thinking', 'tool_use']], ['user', ['tool_result']]]);
        assert.equal(second.messages[1].content[0].signature, 'SIG-1');
        assert.deepEqual([run.manifest.provider, run.manifest.transport, run.manifest.model, run.manifest.effort, run.manifest.request, run.manifest.modelSdk],
            ['anthropic', 'injected-test', 'claude-opus-5-5', 'high', settings, { package: '@anthropic-ai/sdk', version: '1.11.0' }]);
        const receipt = JSON.parse(await readFile(path.join(directory, `recall-${guide}`, run.manifest.plan[0].id, 'request-0.json'), 'utf8'));
        assert.deepEqual([receipt.response.usage.input_tokens, receipt.response.output.map(item => item.anthropicBlock.type)], [60, ['thinking', 'tool_use']]);
    }
    // Later user turns follow the model's final answer of the earlier turn.
    const client = scriptedClaude('routing', 'none');
    const routing = await runEvaluation({ output: path.join(directory, 'routing'), mode: 'model', provider: 'anthropic', guide: 'none', scenario: 'routing',
        anthropicClient: client });
    assert.equal(routing.summary.passed, 1);
    const roles = client.bodies.at(-1).messages.map(message => message.role);
    assert.deepEqual(roles.filter((role, index) => role === 'user' && roles[index - 1] === 'assistant'
        && client.bodies.at(-1).messages[index].content[0].type === 'text').length, scenarios.find(item => item.id === 'routing').turns.length - 1);
    assert.equal(routing.manifest.request.effort, 'low');
}));

test('deferred tool loading runs through the Messages API translation and the scripted transport, and runs record and report it', () => withDirectory('tool-deferred-', async directory => {
    // Claude: the tool list grows as the script loads tools and starts again with load_tools alone in the later conversation,
    // while every earlier block is replayed unchanged.
    const client = scriptedClaude('recommended', 'none');
    const run = await runEvaluation({ output: path.join(directory, 'claude'), mode: 'model', provider: 'anthropic', guide: 'none', scenario: 'recommended', tools: 'deferred',
        anthropicClient: client });
    assert.equal(run.summary.passed, 1);
    assert.deepEqual(client.bodies.map(body => body.tools.map(tool => tool.name)),
        [['load_tools'], ['load_tools', 'write'], ['load_tools', 'write'], ['load_tools'], ['load_tools', 'search'], ['load_tools', 'search'],
            ['load_tools', 'search', 'write'], ['load_tools', 'search', 'write']]);
    assert.deepEqual(client.bodies[2].messages.flatMap(message => message.content.filter(block => block.type === 'thinking').map(block => block.signature)), ['SIG-1', 'SIG-2']);
    // A thinking block is bound to the tool list of its request, so every request asks the API to drop one it no longer matches.
    const thinking = { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } }, betas = ['thinking-binding-controls-2026-08-01'];
    assert.deepEqual([client.bodies.map(body => body.thinking), client.betas], [client.bodies.map(() => thinking), client.bodies.map(() => betas)]);
    assert.deepEqual([run.manifest.request.thinking, run.manifest.request.betas], [thinking, betas]);
    assert.deepEqual([run.manifest.tools, run.summary.tools], ['deferred', 'deferred']);
    // The scripted transport, eager and deferred: the report and the formatted summary name the condition.
    for (const tools of ['eager', 'deferred']) {
        const output = path.join(directory, tools);
        const scripted = await runEvaluation({ output, mode: 'scripted', guide: 'none', scenario: 'recommended', ...(tools === 'eager' ? {} : { tools }) });
        assert.deepEqual([scripted.summary.passed, scripted.manifest.tools, scripted.summary.tools], [1, tools, tools]);
        const report = await readEvaluationReport(output);
        const [exported] = report.cases;
        assert.equal(report.manifest.tools, tools);
        assert.deepEqual(exported.evaluation.behavior.toolLoading, tools === 'eager' ? undefined
            : { loadCalls: 3, rejectedLoadCalls: 0, unloadedCalls: 0, loadedByTurn: [['write'], ['search', 'write']],
                neverLoaded: [['read', 'tree', 'list', 'search', 'findText'], ['read', 'tree', 'list', 'findText']] });
        assert.equal(exported.offered[0].tools.join(), tools === 'eager' ? 'read,tree,list,search,findText,write' : 'load_tools');
        assert.match(formatEvaluationSummary(report), new RegExp(`Tool definitions: \`${tools}\``));
    }
    // A manifest from before the option offered every definition up front; an unknown condition is refused before any artifact.
    assert.equal(summarize({ mode: 'scripted', transport: 'scripted', plan: [], instruction: 'server' }, []).tools, 'eager');
    await assert.rejects(runEvaluation({ output: path.join(directory, 'refused'), mode: 'scripted', scenario: 'recall', guide: 'none', tools: 'lazy' }), /--tools eager or deferred/);
    await assert.rejects(readFile(path.join(directory, 'refused', 'manifest.json')), { code: 'ENOENT' });
}));

test('with --parallel both providers allow parallel tool calls, two calls of one response return together, and runs record and report the condition', () => withDirectory('tool-parallel-', async directory => {
    // OpenAI: the same fields in the same order, with parallel_tool_calls true.
    const requests = [];
    const openai = await runEvaluation({ output: path.join(directory, 'openai'), mode: 'model', guide: 'none', scenario: 'profile-read', parallelToolCalls: true,
        askFactory: (scenario, guide) => {
            const script = scriptedAgent(scenario, guide);
            return async request => { requests.push(structuredClone(request)); return script(request); };
        } });
    assert.equal(openai.summary.passed, 1);
    for (const request of requests) {
        assert(JSON.stringify(request).startsWith('{"model":"gpt-6.1-sol","reasoning":{"effort":"low"},"store":false,"include":["reasoning.encrypted_content"],'
            + '"parallel_tool_calls":true,"max_output_tokens":8192,"tools":[{"type":"function","name":"read",'));
    }
    assert.deepEqual([openai.manifest.request, openai.manifest.parallelToolCalls, openai.summary.parallelToolCalls],
        [{ reasoning: { effort: 'low' }, store: false, include: ['reasoning.encrypted_content'], parallel_tool_calls: true }, true, true]);
    // Claude: auto tool choice without disable_parallel_tool_use; the two tool_use blocks of one response and their two
    // tool_result blocks, in the same order, each in one message.
    const client = scriptedClaude('profile-read', 'none');
    const claude = await runEvaluation({ output: path.join(directory, 'claude'), mode: 'model', provider: 'anthropic', guide: 'none', scenario: 'profile-read',
        parallelToolCalls: true, anthropicClient: client });
    assert.equal(claude.summary.passed, 1);
    assert(client.bodies.every(body => JSON.stringify(body.tool_choice) === '{"type":"auto"}'));
    assert.deepEqual(claude.manifest.request.tool_choice, { type: 'auto' });
    const [, second] = client.bodies;
    assert.deepEqual(second.messages.map(message => [message.role, message.content.map(block => block.type === 'tool_use' ? block.name : block.tool_use_id ?? block.type)]),
        [['user', ['text']], ['assistant', ['thinking', 'read', 'write']], ['user', ['script-1', 'script-2']]]);
    // The report and the formatted summary name the condition; without the option it is off, as in runs before it.
    const report = await readEvaluationReport(path.join(directory, 'claude'));
    assert.deepEqual([report.manifest.parallelToolCalls, report.summary.parallelToolCalls], [true, true]);
    assert.match(formatEvaluationSummary(report), /Parallel tool calls: on\./);
    const off = await runEvaluation({ output: path.join(directory, 'off'), mode: 'scripted', guide: 'none', scenario: 'profile-read' });
    const offReport = await readEvaluationReport(path.join(directory, 'off'));
    assert.deepEqual([off.manifest.parallelToolCalls, off.summary.parallelToolCalls, offReport.manifest.parallelToolCalls], [false, false, false]);
    assert.match(formatEvaluationSummary(offReport), /Parallel tool calls: off\./);
    assert.equal(summarize({ mode: 'scripted', transport: 'scripted', plan: [], instruction: 'server' }, []).parallelToolCalls, false);
    await assert.rejects(runEvaluation({ output: path.join(directory, 'refused'), mode: 'scripted', scenario: 'recall', guide: 'none', parallelToolCalls: 'yes' }), /boolean/);
}));

test('--concurrent needs --parallel, and a concurrent run records and reports the condition and each call\'s times', () => withDirectory('tool-concurrent-', async directory => {
    const message = '--concurrent runs the tool calls of one response together and needs --parallel, which lets a response hold several.';
    // The command line names the missing option and creates nothing; the runner and the agent refuse it too.
    const cli = spawnSync(process.execPath, [fileURLToPath(new URL('../benchmark/tool-use/run.mjs', import.meta.url)), '--concurrent', '--mode', 'scripted', '--output',
        path.join(directory, 'cli')], { encoding: 'utf8' });
    assert.deepEqual([cli.status, cli.stderr.trim(), existsSync(path.join(directory, 'cli'))], [1, message, false]);
    await assert.rejects(runEvaluation({ output: path.join(directory, 'refused'), mode: 'scripted', scenario: 'profile-read', guide: 'none', concurrentToolCalls: true }),
        { message });
    await assert.rejects(runAgent({ host: null, scenario: null, guide: 'none', ask: null, concurrentToolCalls: true }), /parallel tool calls/);
    await assert.rejects(runEvaluation({ output: path.join(directory, 'refused'), mode: 'scripted', scenario: 'profile-read', guide: 'none', parallelToolCalls: true,
        concurrentToolCalls: 'yes' }), /boolean/);
    assert.equal(existsSync(path.join(directory, 'refused')), false);
    // profile-read sends its read and its record in one response; with --concurrent they start together and the case passes.
    const run = await runEvaluation({ output: path.join(directory, 'on'), mode: 'scripted', guide: 'none', scenario: 'profile-read', parallelToolCalls: true,
        concurrentToolCalls: true });
    const [result] = run.results;
    assert.deepEqual([result.status, run.manifest.concurrentToolCalls, run.summary.concurrentToolCalls], ['passed', true, true]);
    assert.deepEqual(result.events.map(event => [event.name, event.round, event.position]), [['read', 0, 0], ['write', 0, 1]]);
    assert(result.events.every(event => Number.isFinite(event.startMs) && event.startMs <= event.endMs));
    assert.match(run.summary.limitations.join(' '), /start together and run concurrently/);
    const report = await readEvaluationReport(path.join(directory, 'on'));
    assert.deepEqual([report.manifest.concurrentToolCalls, report.summary.concurrentToolCalls], [true, true]);
    assert.match(formatEvaluationSummary(report), /Parallel tool calls: on\. A response may hold several tool calls, which the host starts together and runs concurrently\./);
    // Without it, and in runs before it, calls run one after another.
    const off = await runEvaluation({ output: path.join(directory, 'off'), mode: 'scripted', guide: 'none', scenario: 'profile-read', parallelToolCalls: true });
    const offReport = await readEvaluationReport(path.join(directory, 'off'));
    assert.deepEqual([off.manifest.concurrentToolCalls, off.summary.concurrentToolCalls, offReport.manifest.concurrentToolCalls], [false, false, false]);
    assert.match(formatEvaluationSummary(offReport), /which the host runs one after another/);
    assert.equal(summarize({ mode: 'scripted', transport: 'scripted', plan: [], instruction: 'server', parallelToolCalls: true }, []).concurrentToolCalls, false);
}));

test('the Anthropic transport is a model measurement, and the provider options are refused before anything is contacted', () => withDirectory('tool-provider-', async directory => {
    const manifest = { mode: 'model', provider: 'anthropic', transport: 'anthropic-messages', plan: [{}], instruction: 'server' };
    const result = { guide: 'none', scenario: 'recall', status: 'passed', receipts: [{ status: 'completed', response: { usage: { input_tokens: 60, output_tokens: 5 } } }], events: [] };
    const summary = summarize(manifest, [result]);
    assert.deepEqual([summary.provider, summary.modelTasksPassed, summary.groups.none.modelResponses], ['anthropic', 1, 1]);
    assert.match(formatEvaluationSummary({ manifest: { ...manifest, model: 'claude-opus-5-5', plan: [{ guide: 'none', scenario: 'recall' }], readOnlyScenarios: [] },
        summary: { ...summary, interrupted: 0 } }), /Claude Messages API model evaluation using `claude-opus-5-5`\./);

    let asked = false;
    const askFactory = () => async () => { asked = true; };
    for (const [options, reason] of [[{ effort: 'high' }, /applies only to --provider anthropic/], [{ provider: 'anthropic', effort: 'minimal' }, /--effort takes low/],
        [{ provider: 'gemini' }, /Use --provider openai or anthropic/], [{ mode: 'scripted', provider: 'anthropic' }, /apply only to model mode/]])
        await assert.rejects(runEvaluation({ output: path.join(directory, 'refused'), mode: 'model', scenario: 'recall', guide: 'none', askFactory, ...options }), reason);
    assert.equal(asked, false);
    await assert.rejects(readFile(path.join(directory, 'refused', 'manifest.json')), { code: 'ENOENT' });
    // Without an injected transport, OpenAI still needs its key; Anthropic does not need LLM_API_KEY.
    await assert.rejects(runEvaluation({ output: path.join(directory, 'missing-key'), mode: 'model', scenario: 'recall', guide: 'none' }), /LLM_API_KEY/);
    const report = await readEvaluationReport(directory);
    assert.equal(report.manifest, null);
}));
