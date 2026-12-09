#!/usr/bin/env node
// Retrieval replay of hybrid search inputs on LongMemEval-S journal stores, without any model request. Each
// selected question's store is built as the memory arm builds it, searched with a fixed set of `drive.search`
// inputs that differ only in what reaches the keyword side (`query`) and the semantic side (`embeddingQuery`),
// or in leaving one side out, and deleted. Each search is scored by whether its hits overlap a user turn the
// dataset marks `has_answer`. Recorded inputs are the `search` queries models wrote in an earlier run of the
// memory arm, read from that run's events.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { lambdadbConnection } from '../beam/replay-store.mjs';
import { lease } from './corpus.mjs';
import { buildQuestionStore, cleanupRun, countingFetcher, deleteLedgerStore, journalWrites, loadQuestions, paragraphBlock, pool, seeded, shuffled,
    stratifiedSample } from './memory-arm.mjs';
import { hash } from './protocol.mjs';
import { exists, readJSON } from './runtime.mjs';

const protocol = 'memdrive-longmemeval-hybrid-inputs-v1';
/** Variants searched once per question with the question text. */
const questionVariants = Object.freeze(['question-both', 'question-stopwords-removed', 'question-semantic-only']);
/** Variants searched once per recorded query of a model, kept apart by model. */
const recordedVariants = Object.freeze(['recorded-both', 'recorded-keywords-question-embedding', 'question-keywords-recorded-embedding',
    'recorded-keyword-only']);
/** The arm of the recorded run whose search queries are replayed: `search` defaulted to hybrid mode there. */
const recordedArm = 'hybrid-default';
/** Requests that deleting a store takes with a confirmed absence: two collection reads, the delete and a read that finds nothing. */
const deleteRequests = 4;
/** Requests of one search with hits: the query and the fetch of the hit files' originals (`search` in src/index.ts). */
const requestsPerSearch = 2;

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const json = value => JSON.stringify(value, null, 2) + '\n';
const privateFile = { mode: 0o600 };
const sum = (items, value) => items.reduce((total, item) => total + value(item), 0);
const median = values => values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] : null;

// ---------------------------------------------------------------------------------------------
// Search inputs

/**
 * English function words left out of the keyword side by `question-stopwords-removed`: pronouns, articles,
 * auxiliaries, prepositions, conjunctions and question words, after the NLTK English list, with common
 * contractions and `many` and `much` of "how many" and "how much" questions. Fixed for the protocol.
 */
const stopWords = Object.freeze(['a', 'about', 'above', 'after', 'again', 'all', 'also', 'am', 'an', 'and', 'any', 'are', 'as', 'at',
    'be', 'been', 'before', 'being', 'both', 'but', 'by', 'can', 'could', 'did', "didn't", 'do', 'does', "doesn't", 'doing', "don't", 'down',
    'during', 'each', 'few', 'for', 'from', 'had', 'has', 'have', 'having', 'he', 'her', 'here', 'hers', 'herself', 'him', 'himself', 'his',
    'how', 'i', "i'd", "i'll", "i'm", "i've", 'if', 'in', 'into', 'is', 'it', "it's", 'its', 'itself', 'just', 'many', 'me', 'more', 'most',
    'much', 'my', 'myself', 'no', 'nor', 'not', 'now', 'of', 'off', 'on', 'once', 'only', 'or', 'other', 'our', 'ours', 'ourselves', 'out',
    'over', 'own', 'same', 'she', 'should', 'so', 'some', 'such', 'than', 'that', "that's", 'the', 'their', 'theirs', 'them', 'themselves',
    'then', 'there', 'these', 'they', 'this', 'those', 'through', 'to', 'too', 'under', 'until', 'up', 'very', 'was', 'we', 'were', 'what',
    "what's", 'when', 'where', 'which', 'while', 'who', 'whom', 'why', 'will', 'with', 'would', 'you', 'your', 'yours', 'yourself']);
const stopWordSet = new Set(stopWords);

/**
 * `text` without stop words: whitespace-separated tokens whose lowercase form, with `’` as `'` and without
 * leading and trailing characters other than letters and digits, is a stop word or empty are dropped; the
 * others are kept as written, joined by single spaces. Text of stop words alone is returned unchanged.
 */
export function withoutStopWords(text) {
    const kept = text.split(/\s+/).filter(token => {
        const core = token.toLowerCase().replaceAll('’', "'").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
        return core && !stopWordSet.has(core);
    });
    return kept.length ? kept.join(' ') : text;
}

/**
 * The `drive.search` inputs of every variant for one question, no reranking, `limit` hits each.
 * `recorded` maps a model to the queries it wrote for this question; a model without queries, or a
 * question without any, gets no recorded variant.
 */
export function variantSearches(question, recorded, limit) {
    const text = question.question, hybrid = (query, embeddingQuery) => ({ query, ...(embeddingQuery === undefined ? {} : { embeddingQuery }), mode: 'hybrid', limit, rerank: false });
    const searches = [
        { variant: 'question-both', model: null, inputs: [hybrid(text)] },
        { variant: 'question-stopwords-removed', model: null, inputs: [hybrid(withoutStopWords(text), text)] },
        { variant: 'question-semantic-only', model: null, inputs: [{ query: text, mode: 'semantic', limit, rerank: false }] },
    ];
    for (const [model, queries] of Object.entries(recorded)) if (queries.length) searches.push(
        { variant: 'recorded-both', model, inputs: queries.map(query => hybrid(query)) },
        { variant: 'recorded-keywords-question-embedding', model, inputs: queries.map(query => hybrid(query, text)) },
        { variant: 'question-keywords-recorded-embedding', model, inputs: queries.map(query => hybrid(text, query)) },
        { variant: 'recorded-keyword-only', model, inputs: queries.map(query => ({ query, mode: 'keyword', limit, rerank: false })) });
    return searches;
}

// ---------------------------------------------------------------------------------------------
// Evidence

/**
 * The text of each journal file of a question's store and where each user turn lies in it, as the memory
 * arm's journal writes produce it: per session date, the paragraph blocks of the user turns in chronological
 * order, separated by one blank line, ending with a line break. Each entry has its UTF-16 range, the turn's
 * key (`<session number>.<turn index>`) and the dataset's `has_answer` mark.
 */
export function journalLayout(question) {
    const files = new Map();
    for (const session of question.sessions) for (const [index, turn] of session.turns.entries()) {
        const block = turn.role === 'user' ? paragraphBlock(turn.content) : '';
        if (!block) continue;
        const file = `/journal/${session.date}.md`;
        if (!files.has(file)) files.set(file, { text: '', entries: [] });
        const entry = files.get(file);
        if (entry.text) entry.text += '\n\n';
        entry.entries.push({ key: `${session.number}.${index}`, start: entry.text.length, end: entry.text.length + block.length, hasAnswer: turn.hasAnswer });
        entry.text += block;
    }
    for (const file of files.values()) file.text += '\n';
    return files;
}

/** The keys of the user turns in the store that the dataset marks `has_answer`. */
export const annotatedTurns = layout => [...layout.values()].flatMap(file => file.entries.filter(entry => entry.hasAnswer).map(entry => entry.key));

/** Whether evidence recall applies: not an abstention variant, and at least one marked user turn is in the store. */
export const evaluable = question => !question.abstention && annotatedTurns(journalLayout(question)).length > 0;

/**
 * Score one search's ranked hits. A hit is evidence when its range overlaps a marked user turn of its file by
 * at least one UTF-16 unit. A hit's range is the SDK's verified range, checked against the reconstructed
 * text; without one, the hit's text is placed where it occurs exactly once in the file, else it stays
 * unattributed and is not evidence.
 */
export function scoreHits(hits, layout) {
    const scored = hits.map(hit => {
        const file = layout.get(hit.path);
        assert(file, `A hit names a file the journal layout does not have: ${hit.path}`);
        let range = hit.range ?? null;
        if (range) assert.equal(file.text.slice(range.start, range.end), hit.content, `The reconstructed text of ${hit.path} differs from the store`);
        else {
            const at = file.text.indexOf(hit.content);
            if (at >= 0 && file.text.indexOf(hit.content, at + 1) < 0) range = { start: at, end: at + hit.content.length };
        }
        const turns = range ? file.entries.filter(entry => entry.hasAnswer && entry.start < range.end && range.start < entry.end).map(entry => entry.key) : [];
        return { path: hit.path, ...(range ? { start: range.start, end: range.end } : { attributed: false }), turns };
    });
    const firstEvidence = scored.findIndex(hit => hit.turns.length);
    return { hits: scored, evidenceHits: scored.filter(hit => hit.turns.length).length, firstEvidenceRank: firstEvidence < 0 ? null : firstEvidence + 1,
        turnsFound: [...new Set(scored.flatMap(hit => hit.turns))], unattributedHits: scored.filter(hit => hit.attributed === false).length };
}

/**
 * A variant's result for the question: the best over its searches, metric by metric. Found when any search
 * has an evidence hit; the lowest first-evidence rank; the most evidence hits and marked turns of one search.
 */
export function bestOverQueries(searches) {
    const ranks = searches.map(search => search.firstEvidenceRank).filter(rank => rank !== null);
    return { found: ranks.length > 0, firstEvidenceRank: ranks.length ? Math.min(...ranks) : null,
        evidenceHits: Math.max(...searches.map(search => search.evidenceHits)), turnsFound: Math.max(...searches.map(search => search.turnsFound.length)) };
}

// ---------------------------------------------------------------------------------------------
// Recorded queries

/**
 * The search queries a run of the memory arm recorded under `recordedArm`, from
 * `<run>/questions/<id>/<arm>.<model>.r<round>/events.jsonl`: per question and model, the `query` of each
 * successful `search` call, whatever its mode, in round and call order, each distinct string once. Also the
 * run's identity, its recorded search times and, per question, its recorded store build
 * (`ingest.json`), which the dry run's estimate uses.
 */
export async function readRecorded(run) {
    const root = path.resolve(run), manifestText = await readFile(path.join(root, 'manifest.json'), 'utf8'), manifest = JSON.parse(manifestText);
    const queries = new Map(), builds = new Map(), searchMs = [], counts = {};
    const pattern = new RegExp(`^${recordedArm}\\.(.+)\\.r(\\d+)$`);
    for (const id of (await readdir(path.join(root, 'questions'))).sort()) {
        const dir = path.join(root, 'questions', id), byModel = {};
        for (const name of (await readdir(dir)).sort()) {
            const match = pattern.exec(name), events = path.join(dir, name, 'events.jsonl');
            if (!match || !await exists(events)) continue;
            const model = match[1], written = byModel[model] ??= [];
            counts[model] ??= { questions: new Set(), searches: 0, queries: 0 };
            for (const line of (await readFile(events, 'utf8')).split('\n').filter(Boolean)) {
                const event = JSON.parse(line), query = event.args?.query;
                if (event.name !== 'search' || event.ok !== true || typeof query !== 'string' || !query.trim()) continue;
                counts[model].questions.add(id);
                counts[model].searches++;
                if (Number.isFinite(event.elapsedMs)) searchMs.push(event.elapsedMs);
                if (!written.includes(query)) written.push(query);
            }
        }
        for (const [model, written] of Object.entries(byModel)) {
            if (written.length) counts[model].queries += written.length;
            else delete byModel[model];
        }
        if (Object.keys(byModel).length) queries.set(id, byModel);
        const ingest = path.join(dir, 'ingest.json');
        if (await exists(ingest)) {
            // Runs of the memory arm list builds; the earlier experiment runner kept one object.
            const recorded = await readJSON(ingest), build = Array.isArray(recorded) ? recorded.findLast(item => item.status === 'ready') : recorded;
            if (Number.isFinite(build?.databaseRequests) && Number.isFinite(build?.elapsedMs)) builds.set(id, { databaseRequests: build.databaseRequests, elapsedMs: build.elapsedMs });
        }
    }
    const identity = { directory: root, arm: recordedArm, manifestSha256: hash(manifestText), protocol: manifest.protocol ?? null, sourceCommit: manifest.sourceCommit ?? null,
        datasetSha256: manifest.dataset?.sha256 ?? null, queriesSha256: hash(JSON.stringify([...queries])),
        models: Object.fromEntries(Object.entries(counts).sort().map(([model, count]) => [model, { questions: count.questions.size, searches: count.searches, queries: count.queries }])) };
    return { identity, queries, builds, searchMs: median(searchMs) };
}

// ---------------------------------------------------------------------------------------------
// Selection and plan

/**
 * The evaluable questions of `types` (default all), as sorted IDs. With `maxQuestions`, a stratified
 * sample: an equal share per type present (all of a type with fewer), drawn by `seed`, cut to
 * `maxQuestions` by a seeded shuffle when the shares overshoot.
 */
export function selectQuestions(questions, { types, maxQuestions, seed }) {
    if (types) assert(types.every(type => questions.some(question => question.type === type)), 'Unknown or absent question type');
    const eligible = questions.filter(question => (!types || types.includes(question.type)) && evaluable(question));
    if (maxQuestions === undefined) return eligible.map(question => question.id).sort();
    assert(Number.isSafeInteger(maxQuestions) && maxQuestions >= 1, 'max-questions must be a positive integer');
    const ids = stratifiedSample(eligible, { perType: Math.ceil(maxQuestions / new Set(eligible.map(question => question.type)).size), seed });
    return ids.length <= maxQuestions ? ids : shuffled(ids, seed).slice(0, maxQuestions).sort();
}

/**
 * The searches, requests, embedded characters and time a run of `ids` takes, without any request. Store
 * builds take the requests and time the recorded run measured for the same question's store (the mean over
 * recorded builds for a question without one). Embedded characters count each journal file's whole text
 * after each append, since an append chunks and embeds its file again, plus the text each search embeds
 * for its semantic side. Searches with the same input within a question are sent once.
 */
function plan({ questions, ids, recorded, limit, concurrency }) {
    const known = [...recorded.builds.values()];
    const fallback = known.length ? { databaseRequests: sum(known, build => build.databaseRequests) / known.length, elapsedMs: sum(known, build => build.elapsedMs) / known.length } : null;
    const perVariant = {}, totals = { stores: ids.length, searches: 0, requests: 0, buildChars: 0, queryChars: 0, ms: 0 };
    for (const id of ids) {
        const question = questions.get(id), lengths = new Map();
        for (const write of journalWrites(question)) {
            const { path: file, content } = write.operations[0], before = lengths.get(file);
            // A new file is the block and a line break; an append adds a blank line and the block before that line break.
            lengths.set(file, before === undefined ? content.length + 1 : before + 2 + content.length);
            totals.buildChars += lengths.get(file);
        }
        const unique = new Map();
        for (const { variant, model, inputs } of variantSearches(question, recorded.queries.get(id) ?? {}, limit)) {
            const key = model === null ? variant : `${variant} ${model}`;
            perVariant[key] = (perVariant[key] ?? 0) + inputs.length;
            for (const input of inputs) unique.set(JSON.stringify(input), input);
        }
        const build = recorded.builds.get(id) ?? fallback;
        totals.searches += unique.size;
        totals.queryChars += sum([...unique.values()].filter(input => input.mode !== 'keyword'), input => (input.embeddingQuery ?? input.query).length);
        totals.requests += (build?.databaseRequests ?? NaN) + unique.size * requestsPerSearch + deleteRequests;
        totals.ms += (build?.elapsedMs ?? NaN) + unique.size * (recorded.searchMs ?? NaN);
    }
    const round = value => Number.isFinite(value) ? Math.round(value) : null;
    return { questions: ids.length, byType: Object.fromEntries([...Map.groupBy(ids, id => questions.get(id).type)].map(([type, list]) => [type, list.length]).sort()),
        withRecordedQueries: Object.fromEntries(Object.keys(recorded.identity.models).map(model => [model, ids.filter(id => recorded.queries.get(id)?.[model]).length])),
        searchesPerVariant: perVariant, uniqueSearches: totals.searches,
        estimate: { lambdadbRequests: round(totals.requests), perStore: { lambdadbRequests: round(totals.requests / ids.length), embeddedChars: round((totals.buildChars + totals.queryChars) / ids.length) },
            embeddedChars: { storeBuilds: totals.buildChars, searchQueries: totals.queryChars },
            wallMinutes: round(totals.ms / Math.max(1, concurrency) / 60000), concurrency,
            basis: `store builds: the recorded run's ingest.json per question (${recorded.builds.size} recorded); searches: ${requestsPerSearch} requests each and the recorded median `
                + `search time (${round(recorded.searchMs)} ms); deletion: ${deleteRequests} requests, no time; no allowance for HTTP 429 resends` } };
}

// ---------------------------------------------------------------------------------------------
// Runs

const resultsFile = (output, id) => path.join(output, 'questions', id, 'results.jsonl');

/**
 * Plan or run the experiment. A dry run reads the local dataset and the recorded run and returns the plan;
 * it makes no request and writes nothing. Otherwise, under the output's exclusive lease, the first
 * invocation writes the manifest and later ones must match it; each question not yet written is built,
 * searched and deleted, `concurrency` at a time, and its variants written to `questions/<id>/results.jsonl`.
 * A failure leaves no results, so the question runs again on the next invocation, after its leftover store
 * is deleted.
 */
export async function runExperiment({ datasetRoot, recordedRun, output, types, maxQuestions, seed = 20261202, limit = 10, concurrency = 8, dryRun = false,
    env, connect = options => lambdadbConnection(env, options), profile, log = () => {} }) {
    assert(Number.isSafeInteger(limit) && limit >= 1 && limit <= 1000, 'limit must be 1–1000');
    assert(Number.isSafeInteger(concurrency) && concurrency >= 1, 'concurrency must be a positive integer');
    const root = path.resolve(datasetRoot);
    if (!await exists(path.join(root, 'dataset.json')))
        return { dataset: { root, present: false }, message: `No dataset.json in ${root}. Pass --dataset-root of an existing copy, or run setup, which downloads it.` };
    const loaded = await loadQuestions(root, profile), recorded = await readRecorded(recordedRun);
    assert(recorded.identity.datasetSha256 === null || recorded.identity.datasetSha256 === loaded.sha256, 'The recorded run used another dataset');
    const questions = new Map(loaded.questions.map(question => [question.id, question]));
    const ids = selectQuestions(loaded.questions, { types, maxQuestions, seed });
    if (dryRun) return { protocol, dataset: { root, present: true, sha256: loaded.sha256 }, recorded: recorded.identity, options: { types: types ?? null, maxQuestions: maxQuestions ?? null, seed, limit },
        alreadyWritten: output ? (await Promise.all(ids.map(id => exists(resultsFile(output, id))))).filter(Boolean).length : 0,
        ...plan({ questions, ids, recorded, limit, concurrency }) };
    assert(output, 'An output directory is required');
    await mkdir(output, { recursive: true });
    return lease(output, async () => {
        const manifest = { protocol, createdAt: new Date().toISOString(), node: process.version,
            sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim(),
            package: (await readJSON(path.join(repository, 'package.json'))).version, dataset: { root, sha256: loaded.sha256, questions: loaded.questions.length },
            recorded: recorded.identity, options: { types: types ?? null, maxQuestions: maxQuestions ?? null, seed, limit }, stopWords, variants: [...questionVariants, ...recordedVariants],
            evidence: 'a hit overlaps a nonblank user turn the dataset marks has_answer; abstention variants and questions without such a turn are not selected',
            ids, order: shuffled(ids, seed) };
        const file = path.join(output, 'manifest.json');
        if (await exists(file)) {
            const existing = await readJSON(file);
            assert.equal(existing.protocol, protocol, 'The output directory belongs to another protocol');
            for (const key of ['options', 'ids']) assert.deepEqual(existing[key], manifest[key], `The output directory was made with other ${key}`);
            assert.equal(existing.dataset.sha256, loaded.sha256, 'The output directory was made with another dataset');
            assert.equal(existing.recorded.queriesSha256, recorded.identity.queriesSha256, 'The output directory was made with other recorded queries');
        } else await writeFile(file, json(manifest), { flag: 'wx', ...privateFile });
        const errors = await pool(manifest.order, concurrency, async id => {
            const results = resultsFile(output, id), dir = path.dirname(results);
            if (await exists(results)) return;
            await mkdir(dir, { recursive: true });
            const question = questions.get(id), layout = journalLayout(question), counts = { requests: 0, rateLimited: 0 };
            const { client, endpoint, project } = connect({ fetcher: countingFetcher(counts) });
            const { built, ledger } = await buildQuestionStore({ dir, question, client, endpoint, project, counts });
            assert(built, 'The store build failed twice');
            const lines = [], before = { ...counts }, started = performance.now();
            try {
                const sent = new Map();
                for (const { variant, model, inputs } of variantSearches(question, recorded.queries.get(id) ?? {}, limit)) {
                    const searches = [];
                    for (const input of inputs) {
                        const key = JSON.stringify(input);
                        if (!sent.has(key)) sent.set(key, scoreHits((await built.drive.search(input)).hits, layout));
                        searches.push({ input, ...sent.get(key) });
                    }
                    lines.push({ id, type: question.type, variant, model, limit, annotatedTurns: annotatedTurns(layout).length, ...bestOverQueries(searches), searches });
                }
            } finally {
                await deleteLedgerStore({ file: ledger, client, endpoint, project });
            }
            const searchPhase = { databaseRequests: counts.requests - before.requests, rateLimited: counts.rateLimited - before.rateLimited, elapsedMs: performance.now() - started };
            await writeFile(`${results}.tmp`, lines.map(line => JSON.stringify({ ...line, searchPhase })).join('\n') + '\n', privateFile);
            await rename(`${results}.tmp`, results);
            log(`${id}: ${lines.map(line => `${line.variant}${line.model ? `.${line.model}` : ''}=${line.found}`).join(' ')}`);
        });
        for (const { item, error } of errors) log(`${item}: ${error?.stack ?? error}`);
        return { selected: ids.length, errors: errors.map(({ item, error }) => ({ id: item, message: String(error?.message ?? error) })) };
    });
}

// ---------------------------------------------------------------------------------------------
// Summary

/**
 * A paired percentile bootstrap, by question, of the difference between two rates: the sum of `a` over the sum of
 * `aTotals` minus the sum of `b` over the sum of `bTotals`, where index `i` is one question (totals default to one
 * each, so each rate is a mean). `resamples` draws of the questions with replacement by a generator seeded with
 * `seed`, and the 2.5th and 97.5th percentiles of their differences.
 */
export function pairedBootstrap(a, b, { seed, resamples, aTotals = a.map(() => 1), bTotals = b.map(() => 1) }) {
    assert(a.length > 0 && [b, aTotals, bTotals].every(list => list.length === a.length), 'Paired samples must be nonempty and of equal length');
    const random = seeded(seed), differences = [];
    for (let draw = 0; draw < resamples; draw++) {
        let countA = 0, totalA = 0, countB = 0, totalB = 0;
        for (let index = 0; index < a.length; index++) {
            const pick = Math.floor(random() * a.length);
            countA += a[pick]; totalA += aTotals[pick]; countB += b[pick]; totalB += bTotals[pick];
        }
        differences.push(countA / totalA - countB / totalB);
    }
    differences.sort((x, y) => x - y);
    return [differences[Math.floor(0.025 * (resamples - 1))], differences[Math.ceil(0.975 * (resamples - 1))]];
}

/**
 * How `summarize` counts one variant's result for one question, as a count out of a total. `found`: whether
 * any of its searches has evidence among its hits, one per question; `search-found`: its searches with evidence
 * among their hits, of its searches; `search-rank1`: its searches whose first hit is evidence, of its searches.
 */
const metrics = Object.freeze({
    found: record => [record.found ? 1 : 0, 1],
    'search-found': record => [record.searches.filter(search => search.firstEvidenceRank !== null).length, record.searches.length],
    'search-rank1': record => [record.searches.filter(search => search.firstEvidenceRank === 1).length, record.searches.length],
});

/**
 * Per variant and model whose queries it used, the `metric` over the questions of `types` (default all): its
 * count, total and rate, and the rate's paired difference from `question-both` on the same questions, with a
 * bootstrap interval by question. Recorded variants other than `recorded-both` are also compared with
 * `recorded-both` of the same model, which sends as many searches. Offline and deterministic given `seed`.
 */
export async function summarize({ output, metric = 'found', types, seed = 20261202, resamples = 10000 }) {
    assert(Object.hasOwn(metrics, metric), `metric must be one of ${Object.keys(metrics).join(', ')}`);
    const groups = new Map();
    for (const id of (await readdir(path.join(output, 'questions'))).sort()) {
        const file = resultsFile(output, id);
        if (!await exists(file)) continue;
        for (const line of (await readFile(file, 'utf8')).split('\n').filter(Boolean)) {
            const record = JSON.parse(line), key = `${record.variant}\t${record.model ?? ''}`;
            if (types && !types.includes(record.type)) continue;
            if (!groups.has(key)) groups.set(key, { variant: record.variant, model: record.model, results: new Map() });
            groups.get(key).results.set(record.id, metrics[metric](record));
        }
    }
    const baseline = groups.get('question-both\t')?.results ?? new Map(), order = [...questionVariants, ...recordedVariants], rows = [];
    const compare = (group, against, name) => {
        const ids = [...group.results.keys()].filter(id => against.has(id)), a = ids.map(id => group.results.get(id)), b = ids.map(id => against.get(id));
        const count = sum(a, ([value]) => value), total = sum(a, ([, value]) => value), baselineCount = sum(b, ([value]) => value), baselineTotal = sum(b, ([, value]) => value);
        rows.push({ variant: group.variant, model: group.model, baseline: name, questions: ids.length, count, total, rate: total ? count / total : null,
            baselineCount, baselineTotal, baselineRate: baselineTotal ? baselineCount / baselineTotal : null,
            difference: name && total && baselineTotal ? count / total - baselineCount / baselineTotal : null,
            interval: name && total && baselineTotal ? pairedBootstrap(a.map(([value]) => value), b.map(([value]) => value),
                { seed, resamples, aTotals: a.map(([, value]) => value), bTotals: b.map(([, value]) => value) }) : null });
    };
    for (const group of [...groups.values()].sort((x, y) => order.indexOf(x.variant) - order.indexOf(y.variant) || String(x.model).localeCompare(String(y.model)))) {
        if (group.variant === 'question-both') { compare(group, group.results, null); continue; }
        compare(group, baseline, 'question-both');
        const recordedBoth = groups.get(`recorded-both\t${group.model}`);
        if (group.model !== null && group.variant !== 'recorded-both' && recordedBoth) compare(group, recordedBoth.results, 'recorded-both');
    }
    return rows;
}

const percent = value => value === null ? '-' : `${(100 * value).toFixed(1)}`;
const usage = `Usage:
  node benchmark/longmemeval/hybrid-inputs.mjs run --dataset-root DIR --recorded RUN_DIR --output OUT [--types A,B] [--max-questions N] [--seed N]
      [--limit N] [--concurrency N] [--dry-run] --env-file FILE
  node benchmark/longmemeval/hybrid-inputs.mjs summary --output OUT [--metric found|search-found|search-rank1] [--types A,B] [--seed N] [--resamples N]
  node benchmark/longmemeval/hybrid-inputs.mjs cleanup --output OUT --env-file FILE`;

async function main() {
    const [command, ...rest] = process.argv.slice(2);
    const { values } = parseArgs({ args: rest, options: { ...Object.fromEntries(['dataset-root', 'recorded', 'output', 'types', 'max-questions', 'seed', 'limit',
        'concurrency', 'resamples', 'metric', 'env-file'].map(name => [name, { type: 'string' }])), 'dry-run': { type: 'boolean' } } });
    const integer = value => value === undefined ? undefined : Number(value);
    const env = { ...process.env, ...(values['env-file'] ? parseEnv(await readFile(values['env-file'], 'utf8')) : {}) };
    if (command === 'run') {
        const result = await runExperiment({ datasetRoot: values['dataset-root'], recordedRun: values.recorded, output: values.output,
            types: values.types?.split(',').filter(Boolean), maxQuestions: integer(values['max-questions']), seed: integer(values.seed), limit: integer(values.limit),
            concurrency: integer(values.concurrency), dryRun: values['dry-run'] === true, env, log: line => console.log(`${new Date().toISOString()} ${line}`) });
        console.log(json(result));
        if (result.dataset?.present === false || result.errors?.length) process.exitCode = 1;
    } else if (command === 'summary') {
        const rows = await summarize({ output: values.output, metric: values.metric, types: values.types?.split(',').filter(Boolean), seed: integer(values.seed),
            resamples: integer(values.resamples) });
        console.log(['variant', 'model', 'baseline', 'questions', 'count/total', '%', 'baseline count/total', 'baseline %', 'diff pp', '95% CI pp'].join('\t'));
        for (const row of rows) console.log([row.variant, row.model ?? '-', row.baseline ?? '-', row.questions, `${row.count}/${row.total}`, percent(row.rate),
            `${row.baselineCount}/${row.baselineTotal}`, percent(row.baselineRate), row.baseline ? percent(row.difference) : '-',
            row.interval ? `${percent(row.interval[0])} to ${percent(row.interval[1])}` : '-'].join('\t'));
    } else if (command === 'cleanup') {
        const report = await cleanupRun({ run: values.output, connection: lambdadbConnection(env, { fetcher: countingFetcher({ requests: 0, rateLimited: 0 }) }) });
        console.log(json(report));
        if (report.some(entry => entry.status === 'failed')) process.exitCode = 1;
    } else {
        console.error(usage);
        process.exitCode = 2;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
