#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { fileToolGuide, fileToolGuideTopics } from '@functional-systems/memdrive';
import { createHost } from './host.mjs';
import { prepareScenario, scenarios, selectScenarios, evaluate, retrievalMetrics, aggregateRetrieval, aggregatePlacement, aggregateReadBeforeChange } from './scenarios.mjs';
import { runAgent, openAI, AgentFailure, agentFailureCodes, protocol, limits, requestSettings, serverInstructions, workflowInstructions, userReminder } from './agent.mjs';
import { anthropic, anthropicEfforts, anthropicSettings } from '../anthropic.mjs';
import { modelRetry, requestFailure } from '../openai.mjs';
import { scriptedAgent } from './scripted.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hash = value => createHash('sha256').update(value).digest('hex');
const writeJSON = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
/** The model providers of model mode, with each one's default model and the transport a manifest names. */
const providers = Object.freeze({ openai: Object.freeze({ model: 'gpt-6.1-sol', transport: 'openai-responses' }),
    anthropic: Object.freeze({ model: 'claude-opus-5-5', transport: 'anthropic-messages' }) });
/** Transports whose requests reach a model provider: their results are model measurements. */
const measuredTransports = new Set(Object.values(providers).map(provider => provider.transport));
async function fingerprint(directory) {
    const result = {};
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) Object.assign(result, await fingerprint(file));
        else result[path.relative(root, file)] = hash(await readFile(file));
    }
    return result;
}
export function summarize(manifest, cases) {
    const groups = {};
    for (const result of cases) {
        const group = groups[result.guide] ??= { attempted: 0, passed: 0, failed: 0, errors: 0, modelResponses: 0, modelRequestRetries: 0, unknownUsageRequests: 0,
            inputTokens: 0, outputTokens: 0 };
        group.attempted++;
        group[result.status === 'passed' ? 'passed' : result.status === 'failed' ? 'failed' : 'errors']++;
        group.modelResponses += measuredTransports.has(manifest.transport) ? result.receipts.filter(item => item.status === 'completed').length : 0;
        for (const receipt of result.receipts) {
            // A rejected attempt has no usage; receipts of earlier runs record no retries.
            group.modelRequestRetries += Array.isArray(receipt.retries) ? receipt.retries.length : 0;
            const usage = receipt.response?.usage;
            if (!Number.isSafeInteger(usage?.input_tokens) || usage.input_tokens < 0 || !Number.isSafeInteger(usage?.output_tokens) || usage.output_tokens < 0) group.unknownUsageRequests++;
            else { group.inputTokens += usage.input_tokens; group.outputTokens += usage.output_tokens; }
        }
    }
    // Interrupted cases have no recorded events and stay out of the retrieval counts.
    const recorded = cases.filter(result => Array.isArray(result.events));
    for (const [guide, group] of Object.entries(groups)) {
        const own = recorded.filter(result => result.guide === guide);
        group.retrieval = aggregateRetrieval(own.map(result => retrievalMetrics(result.events)));
        group.retrievalByScenario = Object.fromEntries([...new Set(own.map(result => result.scenario))].map(scenario =>
            [scenario, aggregateRetrieval(own.filter(result => result.scenario === scenario).map(result => retrievalMetrics(result.events)))]));
        // Evaluated conversations of protocol v31 and later count their exact edits, moves and deletes after and without a read.
        const counted = own.filter(result => result.evaluation?.behavior?.readBeforeChange);
        if (counted.length) {
            group.readBeforeChange = aggregateReadBeforeChange(counted.map(result => result.evaluation.behavior.readBeforeChange));
            group.readBeforeChangeByScenario = Object.fromEntries([...new Set(counted.map(result => result.scenario))].map(scenario =>
                [scenario, aggregateReadBeforeChange(counted.filter(result => result.scenario === scenario).map(result => result.evaluation.behavior.readBeforeChange))]));
        }
        // Only evaluated layout conversations carry a placement; a guide condition without any has no placement field.
        const placed = own.filter(result => result.evaluation?.placement);
        if (placed.length) group.placementByScenario = Object.fromEntries([...new Set(placed.map(result => result.scenario))].map(scenario =>
            [scenario, aggregatePlacement(placed.filter(result => result.scenario === scenario).map(result => result.evaluation.placement))]));
    }
    const passed = cases.filter(item => item.status === 'passed').length;
    return { protocol, mode: manifest.mode, provider: manifest.provider ?? null, transport: manifest.transport, backend: 'native-client-fixture', instruction: manifest.instruction,
        planned: manifest.plan.length, attempted: cases.length, complete: cases.length === manifest.plan.length,
        passed, failed: cases.filter(item => item.status === 'failed').length, errors: cases.filter(item => item.status === 'error').length,
        modelTasksPassed: measuredTransports.has(manifest.transport) ? passed : null,
        scriptedSmokePassed: manifest.mode === 'scripted' ? passed : null, groups,
        limitations: ['Synthetic scenario task checks with literal final-answer checks, not general model quality or a semantic judge.',
            'Real public SDK on an immediate-visibility native-client fixture; not live LambdaDB retrieval or consistency.',
            'Fixture search returns the same candidates for every query and mode; retrieval counts describe tool selection, not retrieval relevance.',
            'Resource content is fetched and injected by the host, not autonomously fetched by the model.',
            'No MCP wire server/client compatibility, bundled-skill discovery, separate writer processes or automatic conflict resolution is tested; the conflict scenario injects one concurrent write between tool calls.'] };
}

/**
 * Run the planned conversations into the new directory `output`. In model mode `provider` picks the
 * transport: `openai` (OpenAI Responses with `key`) or `anthropic` (the Claude Messages API with
 * `anthropicKey` when given, else the Anthropic SDK's own credentials, and an optional `effort`);
 * tests inject `askFactory`, or an Anthropic SDK `anthropicClient` behind the real translation.
 */
export async function runEvaluation({ output, mode = 'model', provider = 'openai', guide = 'all', instruction = 'server', scenario = 'all', repeats = 1,
    model, effort, key, anthropicKey, anthropicClient, askFactory, prepare = prepareScenario }) {
    assert(['model', 'scripted'].includes(mode), 'Invalid mode');
    assert(Object.hasOwn(providers, provider), 'Use --provider openai or anthropic');
    assert(effort === undefined || (provider === 'anthropic' && anthropicEfforts.includes(effort)),
        '--effort takes low, medium, high, xhigh or max and applies only to --provider anthropic');
    assert(mode === 'model' || (provider === 'openai' && effort === undefined), '--provider and --effort apply only to model mode');
    model ??= providers[provider].model;
    assert(['all', 'none', 'tool', 'resource'].includes(guide), 'Invalid guide delivery');
    assert(['server', 'workflow', 'user'].includes(instruction), 'Invalid instruction profile');
    assert(Number.isInteger(repeats) && repeats >= 1 && repeats <= 5, 'repeats must be 1..5');
    assert(typeof model === 'string' && model.length > 0 && model.length <= 100, 'Invalid model');
    const selected = selectScenarios(scenario);
    // Validate credentials before creating an artifact directory or any SDK state.
    const claude = mode === 'model' && provider === 'anthropic';
    const modelAsk = mode !== 'model' || askFactory ? undefined
        : claude ? anthropic({ client: anthropicClient, key: anthropicKey, effort, requestSeconds: limits.requestSeconds }) : openAI({ key });
    const guides = guide === 'all' ? ['none', 'tool', 'resource'] : [guide];
    const plan = [];
    for (let repetition = 0; repetition < repeats; repetition++) for (const item of selected) for (const delivery of guides)
        plan.push({ id: `${String(plan.length + 1).padStart(3, '0')}-${item.id}-${delivery}`, scenario: item.id, guide: delivery, repetition });
    const sources = { ...await fingerprint(path.join(root, 'benchmark/tool-use')), 'benchmark/openai.mjs': hash(await readFile(path.join(root, 'benchmark/openai.mjs'))),
        'benchmark/anthropic.mjs': hash(await readFile(path.join(root, 'benchmark/anthropic.mjs'))),
        ...await fingerprint(path.join(root, 'dist/esm')),
        'test/helpers/file-client.mjs': hash(await readFile(path.join(root, 'test/helpers/file-client.mjs'))),
        'package-lock.json': hash(await readFile(path.join(root, 'package-lock.json'))) };
    const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
    const manifest = { protocol, mode, provider: mode === 'model' ? provider : null,
        transport: askFactory || (claude && anthropicClient) ? 'injected-test' : mode === 'model' ? providers[provider].transport : 'scripted', model, instruction,
        // What the transport sends besides model, output budget, tools and input; an Anthropic request translates the same request.
        ...(mode === 'model' ? { request: claude ? anthropicSettings(effort, requestSettings.reasoning.effort) : requestSettings } : {}),
        ...(claude ? { effort: effort ?? null, modelSdk: { package: '@anthropic-ai/sdk', version: lock.packages['node_modules/@anthropic-ai/sdk']?.version ?? null } } : {}),
        plan, limits, retry: modelRetry, startedAt: new Date().toISOString(),
        node: process.version, backend: 'native-client-fixture', package: JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')),
        sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
        sources, guide: fileToolGuide, guideTopics: fileToolGuideTopics, prompts: { serverInstructions, workflowInstructions, userReminder }, scenarios };
    output = path.resolve(output);
    await mkdir(path.dirname(output), { recursive: true });
    await mkdir(output); // Existing runs cannot be overwritten or replayed as fresh measurements.
    await writeJSON(path.join(output, 'manifest.json'), manifest);
    const results = [];
    for (const entry of plan) {
        const directory = path.join(output, entry.id);
        await mkdir(directory);
        const result = { ...entry, status: 'error', stage: 'prepare', receipts: [], cleanup: 'not_started' };
        let context, host, signal;
        try {
            context = await prepare(entry.scenario);
            result.initial = context.initial;
            host = createHost({ drive: context.drive, writable: context.scenario.writable, guide: entry.guide, beforeCall: context.beforeCall, afterCall: context.afterCall,
                resultLimit: context.scenario.resultLimit });
            const transport = askFactory ? askFactory(context.scenario, entry.guide)
                : mode === 'scripted' ? scriptedAgent(context.scenario, entry.guide) : modelAsk;
            signal = AbortSignal.timeout(900_000);
            const ask = async (request, options) => {
                const receipt = { round: options.round, status: 'pending', request };
                const file = path.join(directory, `request-${options.round}.json`);
                result.receipts.push(receipt);
                await writeJSON(file, receipt);
                // Each attempt the transport sent again: its HTTP status, or its connection error's code, or a resent HTTP 400
                // with its error's type and code.
                const retries = [];
                try {
                    receipt.response = await transport(request, { ...options, onRetry: status => retries.push(status) });
                    receipt.status = 'completed';
                } catch (error) {
                    receipt.status = 'failed_or_uncertain';
                    receipt.error = requestFailure(error);
                    throw new AgentFailure(signal.aborted ? 'MODEL_PHASE_TIMEOUT' : 'MODEL_REQUEST_FAILED');
                } finally {
                    receipt.retries = retries;
                    await writeJSON(file, receipt);
                }
                return receipt.response;
            };
            result.stage = 'agent';
            result.agent = await runAgent({ host, scenario: context.scenario, ask, model, guide: entry.guide, instruction,
                signal });
            result.stage = 'evaluate';
            result.evaluation = await evaluate(context, host, result.agent.finalText, result.agent.answers);
            result.status = result.evaluation.passed ? 'passed' : 'failed';
        } catch (error) {
            let code = 'EVALUATION_ERROR';
            if (error instanceof AgentFailure && agentFailureCodes.includes(error.code)) code = error.code;
            else if (signal?.aborted && error === signal.reason) code = 'MODEL_PHASE_TIMEOUT';
            result.error = { code, message: 'Inspect the stage, request receipts and tool events; only model requests that got no response were sent again (after HTTP 429 or 5xx or a failed connection, or once after HTTP 400).' };
        } finally {
            result.events = host?.events ?? [];
            result.retrieval = retrievalMetrics(result.events);
            if (context) {
                try { await context.cleanup(); result.cleanup = 'completed'; }
                catch { result.cleanup = 'failed'; result.status = 'error'; }
            }
            await writeJSON(path.join(directory, 'result.json'), result);
            results.push(result);
            await writeJSON(path.join(output, 'summary.json'), summarize(manifest, results));
        }
    }
    return { manifest, results, summary: summarize(manifest, results) };
}

async function main() {
    const { values } = parseArgs({ options: Object.fromEntries(['output', 'mode', 'provider', 'effort', 'guide', 'instruction', 'scenario', 'repeats', 'model']
        .map(key => [key, { type: 'string' }])) });
    assert(values.output, 'Pass --output artifacts/tool-use/<new-run>');
    let local = {};
    try { local = parseEnv(await readFile(path.join(root, '.env.local'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const env = { ...local, ...process.env };
    const { summary } = await runEvaluation({ ...values, repeats: values.repeats === undefined ? 1 : Number(values.repeats), key: env.LLM_API_KEY,
        anthropicKey: env.ANTHROPIC_API_KEY });
    console.log(JSON.stringify(summary, null, 2));
    if (summary.failed || summary.errors) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
    main().catch(() => { console.error('Tool-use evaluation could not complete. Check arguments, the provider\'s credentials (LLM_API_KEY for openai; ANTHROPIC_API_KEY or an ant auth login profile for anthropic) and run receipts; use a new output directory.'); process.exitCode = 1; });
