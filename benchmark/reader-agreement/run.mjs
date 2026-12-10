#!/usr/bin/env node
// Reader agreement: several reader models are given the SDK's model-read text, and optionally a wording
// candidate applied to it, with a conversation situation, and asked what the text requires there. How
// far their answers agree shows whether the text reads one way. See README.md.
import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { anthropic, anthropicSettings } from '../anthropic.mjs';
import { modelRetry, openAI, requestFailure } from '../openai.mjs';
import { parseCases, parseReply, userPrompt } from './cases.mjs';
import { formatSummary, summarize } from './summary.mjs';
import { applyCandidate, modelText, parseCandidate, systemPrompt } from './text.mjs';

export const protocol = 'memdrive-reader-agreement-v1';
/** Readers from both providers and three model sizes, so that agreement is not one model family's reading. */
const defaultReaders = Object.freeze(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'gpt-6.1-sol', 'gpt-6-luna']);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const here = path.dirname(fileURLToPath(import.meta.url));
const requestSeconds = 300;
const maxOutputTokens = 16000;
/** Readers named `claude-*` use the Anthropic transport, every other reader the OpenAI Responses transport. */
export const providerOf = reader => reader.startsWith('claude-') ? 'anthropic' : 'openai';
const hash = text => createHash('sha256').update(text).digest('hex');

/** The transport for each provider the readers use, created up front so that a missing credential fails before any call. */
function readerTransports(readers, env) {
    const providers = new Set(readers.map(providerOf));
    return { ...(providers.has('openai') ? { openai: openAI({ key: env.LLM_API_KEY, requestSeconds }) } : {}),
        ...(providers.has('anthropic') ? { anthropic: anthropic({ key: env.ANTHROPIC_API_KEY, requestSeconds }) } : {}) };
}

/**
 * Ask every reader `samples` times per case and arm, at most `concurrency` requests at a time, into the new
 * directory `output`: `manifest.json`, the exact system prompt of each arm (`prompt-<arm>.txt`), one row per
 * call in `answers.jsonl` as it completes, and `summary.json` and `summary.md`. The arms are `current`, the
 * installed package's text, and with `candidate` replacements also `candidate`; requests alternate
 * between readers and arms so that both arms are asked over the same period.
 */
export async function runReaders({ output, cases, readers = defaultReaders, samples = 3, candidate = null, concurrency = 8, transports, sources = {} }) {
    assert(Array.isArray(readers) && readers.length > 0 && readers.every(reader => typeof reader === 'string' && reader) && new Set(readers).size === readers.length,
        'Name one or more distinct readers');
    assert(Number.isSafeInteger(samples) && samples > 0 && Number.isSafeInteger(concurrency) && concurrency > 0, 'Samples and concurrency are positive integers');
    for (const provider of new Set(readers.map(providerOf))) assert(transports?.[provider], `No ${provider} transport`);
    const current = modelText();
    const prompts = { current: systemPrompt(current), ...(candidate ? { candidate: systemPrompt(applyCandidate(current, candidate)) } : {}) };
    const arms = Object.keys(prompts);
    const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
    const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    const manifest = { protocol, readers, samples, concurrency, arms, cases, candidate, sources,
        request: { maxOutputTokens, requestSeconds, openai: { store: false, reasoning: 'model default' },
            anthropic: { effort: anthropicSettings().effort, cache_control: anthropicSettings().cache_control,
                modelSdk: lock.packages['node_modules/@anthropic-ai/sdk']?.version ?? null } },
        retry: modelRetry, prompts: Object.fromEntries(arms.map(arm => [arm, { file: `prompt-${arm}.txt`, sha256: hash(prompts[arm]) }])),
        package: { name: pkg.name, version: pkg.version }, sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
        node: process.version, startedAt: new Date().toISOString() };
    output = path.resolve(output);
    await mkdir(path.dirname(output), { recursive: true });
    await mkdir(output); // An existing run is never overwritten or extended.
    for (const arm of arms) await writeFile(path.join(output, `prompt-${arm}.txt`), prompts[arm]);
    await writeFile(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

    const jobs = [];
    for (const testCase of cases) for (let sample = 0; sample < samples; sample++) for (const reader of readers) for (const arm of arms) jobs.push({ testCase, sample, reader, arm });
    const rows = [], answers = path.join(output, 'answers.jsonl');
    const ask = async ({ testCase, sample, reader, arm }) => {
        const provider = providerOf(reader), started = Date.now();
        const request = { model: reader, input: [{ role: 'developer', content: prompts[arm] }, { role: 'user', content: userPrompt(testCase) }],
            max_output_tokens: maxOutputTokens, ...(provider === 'openai' ? { store: false } : {}) };
        const row = { arm, caseId: testCase.id, reader, sample };
        try {
            const response = await transports[provider](request, {});
            const { message, answer, reason } = parseReply(response.output, testCase.answers);
            Object.assign(row, { model: response.model ?? null, status: response.status ?? null, answer, reason, message,
                usage: { input: response.usage?.input_tokens ?? null, output: response.usage?.output_tokens ?? null, cached: response.usage?.input_tokens_details?.cached_tokens ?? 0 } });
        } catch (error) {
            Object.assign(row, { answer: null, error: requestFailure(error) });
        }
        row.ms = Date.now() - started;
        const done = rows.push(row);
        if (done % 25 === 0 || done === jobs.length) console.error(`${done}/${jobs.length} calls`);
        await appendFile(answers, JSON.stringify(row) + '\n');
    };
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => { while (next < jobs.length) await ask(jobs[next++]); }));

    const summary = summarize(cases, arms, rows);
    manifest.finishedAt = new Date().toISOString();
    await writeFile(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    await writeFile(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
    await writeFile(path.join(output, 'summary.md'), formatSummary(manifest, summary));
    return { manifest, summary };
}

const help = `Usage: npm run benchmark:reader-agreement -- [options]

  --cases <file>        Cases JSON (default: benchmark/reader-agreement/example-cases.json)
  --candidate <file>    Replacements JSON; adds a candidate arm beside the current text
  --readers <a,b,...>   Reader models (default: ${defaultReaders.join(',')})
  --samples <n>         Answers per reader, case and arm (default: 3)
  --concurrency <n>     Requests in flight at once (default: 8)
  --output <dir>        New output directory (default: artifacts/reader-agreement/<time>)
  --env-file <file>     Read LLM_API_KEY and ANTHROPIC_API_KEY from this file

Makes paid model requests: readers x samples x cases x arms.`;

async function main() {
    const { values } = parseArgs({ options: { ...Object.fromEntries(['cases', 'candidate', 'readers', 'samples', 'concurrency', 'output', 'env-file']
        .map(key => [key, { type: 'string' }])), help: { type: 'boolean' } } });
    if (values.help) { console.log(help); return; }
    const env = { ...process.env, ...(values['env-file'] ? parseEnv(await readFile(values['env-file'], 'utf8')) : {}) };
    const casesFile = values.cases ?? path.join(here, 'example-cases.json');
    const casesText = await readFile(casesFile, 'utf8');
    const candidateText = values.candidate ? await readFile(values.candidate, 'utf8') : null;
    const readers = values.readers ? values.readers.split(',') : [...defaultReaders];
    const { summary } = await runReaders({ cases: parseCases(JSON.parse(casesText)), readers,
        samples: Number(values.samples ?? 3), concurrency: Number(values.concurrency ?? 8), candidate: candidateText ? parseCandidate(JSON.parse(candidateText)) : null,
        output: values.output ?? path.join(root, 'artifacts/reader-agreement', new Date().toISOString().replace(/[:.]/g, '-')),
        transports: readerTransports(readers, env),
        sources: { cases: { file: path.basename(casesFile), sha256: hash(casesText) },
            ...(candidateText ? { candidate: { file: path.basename(values.candidate), sha256: hash(candidateText) } } : {}) } });
    console.log(JSON.stringify(summary.totals, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
    main().catch(error => {
        console.error(error?.name === 'AssertionError' ? error.message.split('\n')[0]
            : 'Reader agreement could not complete. Check the arguments, the cases and candidate files, and the readers\' credentials (LLM_API_KEY for OpenAI readers; ANTHROPIC_API_KEY or an ant auth login profile for Claude readers).');
        process.exitCode = 1;
    });
