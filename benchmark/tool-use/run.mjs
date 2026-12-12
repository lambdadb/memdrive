#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { MemDrive, builtInSkills, fileToolGuide, fileToolGuideTopics } from '@functional-systems/memdrive';
import { createHost } from './host.mjs';
import { prepareScenario, scenarios, selectScenarios, evaluate, retrievalMetrics, aggregateRetrieval, aggregatePlacement, aggregateReadBeforeChange, aggregateLinks,
    linkSeeds, liveGroups, newStoreName } from './scenarios.mjs';
import { runAgent, openAI, AgentFailure, agentFailureCodes, protocol, limits, requestSettings, parallelRequestSettings, requestsByTurn, serverInstructions, workflowInstructions,
    userReminder, hostPolicy, memoryHeading, instructionProfiles } from './agent.mjs';
import { anthropic, anthropicEfforts, anthropicSettings } from '../anthropic.mjs';
import { modelRetry, requestFailure } from '../openai.mjs';
import { scriptedAgent } from './scripted.mjs';
import { assertOwner, findStore, lambdadbConnection, ledgerFile, writeLedger } from '../beam/replay-store.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hash = value => createHash('sha256').update(value).digest('hex');
const writeJSON = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
/** The model providers of model mode, with each one's default model and the transport a manifest names. */
const providers = Object.freeze({ openai: Object.freeze({ model: 'gpt-6.1-sol', transport: 'openai-responses' }),
    anthropic: Object.freeze({ model: 'claude-opus-5-5', transport: 'anthropic-messages' }) });
/** Transports whose requests reach a model provider: their results are model measurements. */
const measuredTransports = new Set(Object.values(providers).map(provider => provider.transport));
/** The store backends: the in-process native-client fixture, or live LambdaDB for the links and retrieval scenarios. */
const backends = Object.freeze({ fixture: 'native-client-fixture', lambdadb: 'lambdadb' });
/** Ownership labels of a live conversation store: the protocol that made it and an owner ID its ledger also records. */
const storeLabels = owner => ({ 'tool-eval.application': protocol, 'tool-eval.owner': owner });
/** The error of --concurrent without --parallel, which the command line prints as it is. */
const concurrentRequiresParallel = '--concurrent runs the tool calls of one response together and needs --parallel, which lets a response hold several.';
/** Whether a scenario ID names a scenario of the links group. */
const linksScenario = id => scenarios.find(item => item.id === id)?.group === 'links';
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
        // Links conversations, errors and interrupted ones included, per scenario.
        const linked = cases.filter(result => result.guide === guide && linksScenario(result.scenario));
        if (linked.length) group.linksByScenario = Object.fromEntries([...new Set(linked.map(result => result.scenario))].map(scenario =>
            [scenario, aggregateLinks(linked.filter(result => result.scenario === scenario))]));
    }
    const passed = cases.filter(item => item.status === 'passed').length;
    // Manifests before the backend option name only the fixture.
    const live = manifest.backend === backends.lambdadb;
    const linksPlanned = manifest.plan.some(entry => linksScenario(entry.scenario));
    // Manifests before the tools option offered every definition in every request, those before the parallel option
    // forbade parallel tool calls, and those before the concurrent option ran the calls of a response one after another.
    const tools = manifest.tools ?? 'eager', parallelToolCalls = manifest.parallelToolCalls ?? false, concurrentToolCalls = manifest.concurrentToolCalls ?? false;
    return { protocol, mode: manifest.mode, provider: manifest.provider ?? null, transport: manifest.transport, backend: manifest.backend ?? backends.fixture, instruction: manifest.instruction, tools,
        parallelToolCalls, concurrentToolCalls,
        planned: manifest.plan.length, attempted: cases.length, complete: cases.length === manifest.plan.length,
        passed, failed: cases.filter(item => item.status === 'failed').length, errors: cases.filter(item => item.status === 'error').length,
        modelTasksPassed: measuredTransports.has(manifest.transport) ? passed : null,
        scriptedSmokePassed: manifest.mode === 'scripted' ? passed : null, groups,
        limitations: ['Synthetic scenario task checks with literal final-answer checks, not general model quality or a semantic judge.',
            ...(live ? ['Real public SDK on live LambdaDB, one new store per conversation; only the links, retrieval and skills-retrieval scenarios run on it.']
                : ['Real public SDK on an immediate-visibility native-client fixture; not live LambdaDB retrieval or consistency.',
                    'Fixture search returns the same candidates for every query; retrieval counts describe tool selection, not retrieval relevance.',
                    ...(linksPlanned ? ['In the links scenarios fixture search ignores the query, so a fixture run checks their machinery only, not how a model finds or follows references between files.'] : [])]),
            'Resource content is fetched and injected by the host, not autonomously fetched by the model.',
            ...(tools === 'deferred' ? ['Deferred tools are loaded by name through the benchmark host\'s load_tools, not through a provider\'s or client\'s own tool search or loading.'] : []),
            ...(parallelToolCalls ? [concurrentToolCalls
                ? 'The tool calls of one response start together and run concurrently on one tools instance, and their events stay in call order; request and tool times are of this harness, not of a client.'
                : 'The tool calls of one response run one after another in the order the model returned them, not concurrently; request times are of this harness\'s requests, not of a client.'] : []),
            'No MCP wire server/client compatibility, bundled-skill discovery, separate writer processes or automatic conflict resolution is tested; the conflict scenario injects one concurrent write '
                + (concurrentToolCalls ? 'at a tool call, alongside the other calls of its response.' : 'between tool calls.')] };
}

/**
 * Destroy one conversation's live store after checking its ownership labels, confirm that LambdaDB reports it absent and
 * mark its ledger cleaned. A store that was never created is only marked cleaned.
 */
async function removeStore(directory, ledger, client) {
    const collection = await findStore(client, ledger.name);
    if (collection) {
        assertOwner(collection, ledger);
        await MemDrive.destroy({ client, name: ledger.name });
        for (let attempt = 0; await findStore(client, ledger.name); attempt++) {
            assert(attempt < 8, 'Deletion is unconfirmed; retain the ledger and delete the store');
            await new Promise(resolve => setTimeout(resolve, 250));
        }
    }
    await writeLedger(directory, { ...ledger, status: 'cleaned' });
}

/**
 * Run the planned conversations into the new directory `output`. In model mode `provider` picks the
 * transport: `openai` (OpenAI Responses with `key`) or `anthropic` (the Claude Messages API with
 * `anthropicKey` when given, else the Anthropic SDK's own credentials, and an optional `effort`);
 * tests inject `askFactory`, or an Anthropic SDK `anthropicClient` behind the real translation.
 * `backend` `lambdadb` runs each conversation, of links, retrieval and skills-retrieval scenarios only, on a new store of the LambdaDB project that
 * `connect(env)` gives; tests inject `connect`.
 * `tools` `deferred` makes the host offer only `load_tools` until the model loads drive tools by name (see host.mjs).
 * `parallelToolCalls` lets a model response hold several tool calls, and with it `concurrentToolCalls` starts the calls of
 * one response together instead of one after another.
 */
export async function runEvaluation({ output, mode = 'model', provider = 'openai', guide = 'all', instruction = 'server', tools = 'eager', parallelToolCalls = false,
    concurrentToolCalls = false, scenario = 'all', repeats = 1,
    backend = 'fixture', env = {}, connect = lambdadbConnection,
    model, effort, key, anthropicKey, anthropicClient, askFactory, prepare = prepareScenario }) {
    assert(['model', 'scripted'].includes(mode), 'Invalid mode');
    assert(Object.hasOwn(providers, provider), 'Use --provider openai or anthropic');
    assert(effort === undefined || (provider === 'anthropic' && anthropicEfforts.includes(effort)),
        '--effort takes low, medium, high, xhigh or max and applies only to --provider anthropic');
    assert(mode === 'model' || (provider === 'openai' && effort === undefined), '--provider and --effort apply only to model mode');
    model ??= providers[provider].model;
    assert(['all', 'none', 'tool', 'resource'].includes(guide), 'Invalid guide delivery');
    assert(instructionProfiles.includes(instruction), 'Invalid instruction profile');
    assert(['eager', 'deferred'].includes(tools), 'Use --tools eager or deferred');
    assert(typeof parallelToolCalls === 'boolean', 'parallelToolCalls must be a boolean');
    assert(typeof concurrentToolCalls === 'boolean', 'concurrentToolCalls must be a boolean');
    assert(!concurrentToolCalls || parallelToolCalls, concurrentRequiresParallel);
    assert(Number.isInteger(repeats) && repeats >= 1 && repeats <= 5, 'repeats must be 1..5');
    assert(typeof model === 'string' && model.length > 0 && model.length <= 100, 'Invalid model');
    assert(Object.hasOwn(backends, backend), 'Use --backend fixture or lambdadb');
    // A model run of `all` leaves the links scenarios out: on the fixture, whose search ignores the query, their results say
    // nothing about the model, and their token bounds are four times the others'. Select them on their own to run them.
    const selected = selectScenarios(scenario).filter(item => !(mode === 'model' && scenario === 'all' && item.group === 'links'));
    // The other scenarios rely on fixture hooks: a query-independent search order, concurrent writers between tool calls.
    assert(backend === 'fixture' || selected.every(item => liveGroups.includes(item.group)),
        '--backend lambdadb runs only the links, retrieval and skills-retrieval scenarios; select one of those groups with --scenario');
    // Validate credentials before creating an artifact directory or any SDK state.
    const claude = mode === 'model' && provider === 'anthropic';
    const modelAsk = mode !== 'model' || askFactory ? undefined
        : claude ? anthropic({ client: anthropicClient, key: anthropicKey, effort, requestSeconds: limits.requestSeconds, dropUnboundThinking: tools === 'deferred' }) : openAI({ key });
    const connection = backend === 'lambdadb' ? connect(env) : null;
    const guides = guide === 'all' ? ['none', 'tool', 'resource'] : [guide];
    const plan = [];
    for (let repetition = 0; repetition < repeats; repetition++) for (const item of selected) for (const delivery of guides)
        plan.push({ id: `${String(plan.length + 1).padStart(3, '0')}-${item.id}-${delivery}`, scenario: item.id, guide: delivery, repetition });
    const sources = { ...await fingerprint(path.join(root, 'benchmark/tool-use')), 'benchmark/openai.mjs': hash(await readFile(path.join(root, 'benchmark/openai.mjs'))),
        'benchmark/anthropic.mjs': hash(await readFile(path.join(root, 'benchmark/anthropic.mjs'))),
        'benchmark/beam/replay-store.mjs': hash(await readFile(path.join(root, 'benchmark/beam/replay-store.mjs'))),
        ...await fingerprint(path.join(root, 'dist/esm')),
        'test/helpers/file-client.mjs': hash(await readFile(path.join(root, 'test/helpers/file-client.mjs'))),
        'package-lock.json': hash(await readFile(path.join(root, 'package-lock.json'))) };
    const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
    const manifest = { protocol, mode, provider: mode === 'model' ? provider : null,
        transport: askFactory || (claude && anthropicClient) ? 'injected-test' : mode === 'model' ? providers[provider].transport : 'scripted', model, instruction, tools,
        parallelToolCalls, concurrentToolCalls,
        // What the transport sends besides model, output budget, tools and input; an Anthropic request translates the same request.
        ...(mode === 'model' ? { request: claude ? anthropicSettings(effort, requestSettings.reasoning.effort, tools === 'deferred', parallelToolCalls)
            : parallelToolCalls ? parallelRequestSettings : requestSettings } : {}),
        ...(claude ? { effort: effort ?? null, modelSdk: { package: '@anthropic-ai/sdk', version: lock.packages['node_modules/@anthropic-ai/sdk']?.version ?? null } } : {}),
        plan, limits, retry: modelRetry, startedAt: new Date().toISOString(),
        node: process.version, backend: backends[backend], store: connection ? { endpoint: connection.endpoint, project: connection.project, ledger: ledgerFile } : null,
        // The files the links scenarios start from, in both renderings, when the plan holds one of them.
        linkSeeds: selected.some(item => item.group === 'links') ? linkSeeds : null,
        package: JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')),
        sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
        sources, guide: fileToolGuide, guideTopics: fileToolGuideTopics, builtInSkills, prompts: { serverInstructions, workflowInstructions, userReminder, hostPolicy, memoryHeading }, scenarios };
    output = path.resolve(output);
    await mkdir(path.dirname(output), { recursive: true });
    await mkdir(output); // Existing runs cannot be overwritten or replayed as fresh measurements.
    await writeJSON(path.join(output, 'manifest.json'), manifest);
    const results = [];
    for (const entry of plan) {
        const directory = path.join(output, entry.id);
        await mkdir(directory);
        const result = { ...entry, backend: backends[backend], status: 'error', stage: 'prepare', receipts: [], cleanup: 'not_started' };
        let context, host, signal, ledger;
        try {
            // A live create can succeed even when its response is lost: record ownership first.
            if (connection) {
                ledger = { name: newStoreName(), endpoint: connection.endpoint, project: connection.project, labels: storeLabels(randomUUID()), status: 'pending' };
                await writeLedger(directory, ledger, { create: true });
                result.store = { name: ledger.name, ledger: ledgerFile };
            }
            context = await prepare(entry.scenario, ledger ? { client: connection.client, name: ledger.name, labels: ledger.labels } : {});
            result.initial = context.initial;
            host = createHost({ drive: context.drive, writable: context.scenario.writable, guide: entry.guide, beforeCall: context.beforeCall, afterCall: context.afterCall,
                resultLimit: context.scenario.resultLimit, tools, notes: context.scenario.memoryTool ? context.scenario.memory : undefined });
            const transport = askFactory ? askFactory(context.scenario, entry.guide)
                : mode === 'scripted' ? scriptedAgent(context.scenario, entry.guide) : modelAsk;
            signal = AbortSignal.timeout(900_000);
            const ask = async (request, { conversationStart, ...options }) => {
                const receipt = { round: options.round, status: 'pending', request };
                const file = path.join(directory, `request-${options.round}.json`);
                result.receipts.push(receipt);
                await writeJSON(file, receipt);
                // Each attempt the transport sent again: its HTTP status, or its connection error's code, or a resent HTTP 400
                // with its error's type and code.
                const retries = [];
                const sent = performance.now();
                try {
                    receipt.response = await transport(request, { ...options, onRetry: status => retries.push(status) });
                    receipt.status = 'completed';
                } catch (error) {
                    receipt.status = 'failed_or_uncertain';
                    receipt.error = requestFailure(error);
                    throw new AgentFailure(signal.aborted ? 'MODEL_PHASE_TIMEOUT' : 'MODEL_REQUEST_FAILED');
                } finally {
                    receipt.retries = retries;
                    // Wall-clock milliseconds: when the transport was called, from the start of the conversation, and how long it
                    // took, every attempt and wait for a retry included.
                    receipt.startMs = Math.round(sent - conversationStart);
                    receipt.durationMs = Math.round(performance.now() - sent);
                    await writeJSON(file, receipt);
                }
                return receipt.response;
            };
            result.stage = 'agent';
            // A scenario's own `limits` replace the default ones they name.
            result.agent = await runAgent({ host, scenario: context.scenario, ask, model, guide: entry.guide, instruction,
                budget: { ...limits, ...context.scenario.limits }, parallelToolCalls, concurrentToolCalls, signal });
            result.stage = 'evaluate';
            result.evaluation = await evaluate(context, host, result.agent.finalText, result.agent.answers);
            // Requests, calls and times per user turn come from the receipts, which scoring never reads.
            result.evaluation.behavior.requestsByTurn = requestsByTurn(result.receipts);
            result.status = result.evaluation.passed ? 'passed' : 'failed';
        } catch (error) {
            let code = 'EVALUATION_ERROR';
            if (error instanceof AgentFailure && agentFailureCodes.includes(error.code)) code = error.code;
            else if (signal?.aborted && error === signal.reason) code = 'MODEL_PHASE_TIMEOUT';
            result.error = { code, message: 'Inspect the stage, request receipts and tool events; only model requests that got no response were sent again (after HTTP 429 or 5xx or a failed connection, or once after HTTP 400).' };
        } finally {
            result.events = host?.events ?? [];
            result.retrieval = retrievalMetrics(result.events);
            // A live store is removed whether or not the scenario was prepared; a failed removal leaves its ledger pending.
            if (ledger || context) {
                try { await (ledger ? removeStore(directory, ledger, connection.client) : context.cleanup()); result.cleanup = 'completed'; }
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
    const { values: { parallel, concurrent, ...values } } = parseArgs({ options: { ...Object.fromEntries(['output', 'mode', 'provider', 'effort', 'guide', 'instruction', 'tools', 'scenario',
        'repeats', 'model', 'backend'].map(key => [key, { type: 'string' }])), parallel: { type: 'boolean', default: false }, concurrent: { type: 'boolean', default: false } } });
    // Argument errors below are reported only generically; this one names the missing option.
    if (concurrent && !parallel) { console.error(concurrentRequiresParallel); process.exitCode = 1; return; }
    assert(values.output, 'Pass --output artifacts/tool-use/<new-run>');
    let local = {};
    try { local = parseEnv(await readFile(path.join(root, '.env.local'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const env = { ...local, ...process.env };
    const { summary } = await runEvaluation({ ...values, parallelToolCalls: parallel, concurrentToolCalls: concurrent, repeats: values.repeats === undefined ? 1 : Number(values.repeats), key: env.LLM_API_KEY,
        anthropicKey: env.ANTHROPIC_API_KEY, env });
    console.log(JSON.stringify(summary, null, 2));
    if (summary.failed || summary.errors) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
    main().catch(() => { console.error('Tool-use evaluation could not complete. Check arguments, the provider\'s credentials (LLM_API_KEY for openai; ANTHROPIC_API_KEY or an ant auth login profile for anthropic), the LambdaDB settings with --backend lambdadb and run receipts; use a new output directory.'); process.exitCode = 1; });
