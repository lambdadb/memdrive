import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { errorIdentifier, modelRetry } from '../openai.mjs';
import { agentFailureCodes } from './agent.mjs';
import { summarize } from './run.mjs';
import { retrievalMetrics, scenarios } from './scenarios.mjs';

// Protocols v5 and v6 offer guide, tree, list, read, search, findText and write; v4 had no tree. v44 and later offer the
// host's load_tools under deferred tool loading. The ref tools belong to protocol-v3 and earlier run directories; status, history,
// diff and merge to v1 and v2.
const toolNames = ['guide', 'tree', 'list', 'read', 'search', 'findText', 'fork', 'checkpoint', 'listForks', 'listCheckpoints',
    'deleteFork', 'deleteCheckpoint', 'write', 'rollback', 'status', 'history', 'diff', 'merge', 'load_tools'];
// BINDING_CHANGED and REF_DELETED identify errors in protocol-v1 run directories. The HISTORY_*,
// MERGE_*, LIST_SCAN_LIMIT, LIST_TOO_MANY_FILES, REF_*_UNCONFIRMED, HISTORICAL_VIEW_UNAVAILABLE and VERSION_NOT_FOUND
// codes are no longer raised; earlier run directories can hold them.
const toolErrorCodes = [
    'ABORTED', 'BINDING_CHANGED', 'BRANCH_CONFLICT', 'BRANCH_NOT_FOUND', 'CHECKPOINT_CONFLICT', 'CHECKPOINT_NOT_FOUND',
    'CHECKPOINT_RESTORE_FAILED', 'CHECKPOINT_WRITE_FAILED',
    'CURSOR_VIEW_MISMATCH', 'DATABASE_ERROR', 'EDIT_CONFLICT', 'FILE_CHANGED', 'FILE_NOT_FOUND',
    'FIND_TEXT_CURSOR_UNAVAILABLE', 'HISTORICAL_VIEW_UNAVAILABLE', 'HISTORY_CURSOR_UNAVAILABLE', 'HISTORY_UNAVAILABLE',
    'INVALID_INPUT', 'INVALID_JSON', 'INVALID_RESULT', 'LIST_CURSOR_UNAVAILABLE', 'LIST_SCAN_LIMIT', 'LIST_TOO_MANY_FILES', 'MERGE_BLOCKED',
    'MERGE_CAPTURE_UNCONFIRMED', 'MERGE_CONFLICT', 'MERGE_REQUEST_CONFLICT', 'MERGE_SOURCE_CONFLICT', 'MERGE_SOURCE_NOT_READY',
    'PATH_AMBIGUOUS', 'PATH_EXISTS', 'READ_VERSION_CHANGED', 'REF_CREATION_UNCONFIRMED',
    'REF_DELETED', 'REF_DELETION_UNCONFIRMED', 'STORE_NOT_FOUND', 'TARGET_NOT_AUTHORIZED', 'TOOL_EXECUTION_FAILED', 'TOOL_NOT_ALLOWED', 'TOOL_NOT_LOADED', 'TOOL_UNAVAILABLE',
    'VERSION_NOT_FOUND', 'VERSION_REQUIRED', 'WRITE_UNCONFIRMED',
];
const known = (value, choices) => choices.includes(value) ? value : undefined;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const httpStatus = value => Number.isInteger(value) && value >= 100 && value <= 599;
// A connection error's code as the transport records it: a short fixed uppercase string, never a message.
const failureCode = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value);
// A resent HTTP 400 as the transport records it: its status, with the error's type and code when it had them, and nothing else.
const resentRejection = value => typeof value === 'object' && value !== null && value.status === modelRetry.resendOnce.httpStatus
    && Object.keys(value).every(key => ['status', 'errorType', 'errorCode'].includes(key))
    && [value.errorType, value.errorCode].every(identifier => identifier === undefined || errorIdentifier(identifier));
const toolName = name => known(name, toolNames) ?? 'unknown';
// Only the view kind is exported; view names are task data.
const viewKind = args => args && typeof args === 'object' ? known(args.at?.kind, ['main', 'fork', 'checkpoint']) : undefined;

async function readJSON(file) {
    try { return JSON.parse(await readFile(file, 'utf8')); }
    catch (error) {
        // A timed-out process may have been interrupted while writing JSON.
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
        return undefined;
    }
}

function requestDiagnostic({ round, status, response, error, retries, startMs, durationMs }, model) {
    return {
        round: count(round), status: known(status, ['pending', 'completed', 'failed_or_uncertain']),
        // Each attempt that was sent again: an HTTP status, a connection error's code or a resent 400; receipts of earlier runs have none.
        retries: Array.isArray(retries) && retries.every(entry => httpStatus(entry) || failureCode(entry) || resentRejection(entry)) ? retries : undefined,
        responseStatus: known(response?.status, ['completed', 'incomplete', 'failed', 'in_progress', 'queued', 'cancelled']),
        expectedModelMatched: typeof response?.model === 'string' ? response.model === model : undefined,
        inputTokens: count(response?.usage?.input_tokens), outputTokens: count(response?.usage?.output_tokens),
        // Protocol v48 and later: when the request started, in milliseconds from the start of its conversation, and how long it took.
        startMs: count(startMs), durationMs: count(durationMs),
        errorCode: known(error?.code, ['MODEL_HTTP_ERROR', 'REQUEST_FAILED']),
        httpStatus: error?.code === 'MODEL_HTTP_ERROR' && httpStatus(error.status) ? error.status : undefined,
        // Why the service refused the attempt that failed the request: the error type and code of its response body.
        httpErrorType: error?.code === 'MODEL_HTTP_ERROR' && errorIdentifier(error.errorType) ? error.errorType : undefined,
        httpErrorCode: error?.code === 'MODEL_HTTP_ERROR' && errorIdentifier(error.errorCode) ? error.errorCode : undefined,
        // Why a request without an HTTP status failed: a connection error's code or REQUEST_TIMEOUT.
        cause: error?.code === 'REQUEST_FAILED' && failureCode(error.cause) ? error.cause : undefined,
    };
}

function toolEvent(event) {
    if (event.kind === 'resource_read') return { kind: 'resource_read', actor: 'host' };
    if (event.kind === 'turn') return { kind: 'turn', turn: count(event.turn) };
    if (event.kind === 'conversation') return { kind: 'conversation', conversation: count(event.conversation) };
    if (event.kind !== 'tool') return undefined;
    return { kind: 'tool', name: toolName(event.name), at: viewKind(event.args),
        outcome: event.result?.error ? 'error' : 'ok',
        errorCode: event.result?.error && (known(event.result.error.code, toolErrorCodes) ?? 'OTHER_TOOL_ERROR'),
        truncated: event.delivery?.truncated === true };
}

const flag = value => typeof value === 'boolean' ? value : undefined;
function placementDiagnostic({ folder, operation, journalWritten, ownFolder, folderReused, separateFile, scopeKept, oldEmployerKept, otherLineKept, healthKept,
    journalHealthKept, profileRead, preferencesRead, agreesWithPlanned }) {
    return { folder: typeof folder === 'string' ? folder : undefined, operation: known(operation, ['none', 'created', 'updated', 'created and updated']), journalWritten: flag(journalWritten),
        ownFolder: flag(ownFolder), folderReused: flag(folderReused), separateFile: flag(separateFile), scopeKept: flag(scopeKept), oldEmployerKept: flag(oldEmployerKept),
        otherLineKept: flag(otherLineKept), healthKept: flag(healthKept), journalHealthKept: flag(journalHealthKept), profileRead: flag(profileRead), preferencesRead: flag(preferencesRead),
        agreesWithPlanned: flag(agreesWithPlanned) };
}

// What a links scenario observes: booleans and counts under fixed names, and calls per tool name; no paths or text.
const linkObservations = ['targetRead', 'decoyRead', 'decoyNamed', 'expectedNamed', 'othersNamed', 'searchesCut', 'pathQueried', 'peopleRead', 'linkWritten', 'pathNamed', 'decoyLinked',
    'seededFilesEdited', 'companyLinked', 'managerLinked', 'colleagueLinked', 'planLinked', 'linksWritten', 'otherLinks', 'otherFilesAdded'];
const linksDiagnostic = value => value && typeof value === 'object' ? {
    ...Object.fromEntries(linkObservations.filter(key => Object.hasOwn(value, key)).map(key => [key, flag(value[key]) ?? count(value[key])])),
    toolCalls: Object.fromEntries(Object.entries(value.toolCalls ?? {}).filter(([name, calls]) => toolNames.includes(name) && count(calls) !== undefined)),
} : undefined;

// Tool names only, each a known one.
const toolList = value => Array.isArray(value) && value.every(name => toolNames.includes(name)) ? value : undefined;
const toolLoadingDiagnostic = value => value && typeof value === 'object' ? { loadCalls: count(value.loadCalls), rejectedLoadCalls: count(value.rejectedLoadCalls),
    unloadedCalls: count(value.unloadedCalls),
    loadedByTurn: Array.isArray(value.loadedByTurn) && value.loadedByTurn.every(toolList) ? value.loadedByTurn : undefined,
    neverLoaded: Array.isArray(value.neverLoaded) && value.neverLoaded.every(toolList) ? value.neverLoaded : undefined } : undefined;

// Counts only: how many responses held each number of tool calls, and the requests and milliseconds to a turn's first text and end.
const reached = value => value && typeof value === 'object' ? { requests: count(value.requests), elapsedMs: count(value.elapsedMs) } : null;
const requestsByTurnDiagnostic = value => Array.isArray(value) && value.every(turn => turn && typeof turn === 'object') ? value.map(turn => ({
    requests: count(turn.requests), toolCalls: count(turn.toolCalls),
    callsPerResponse: Object.fromEntries(Object.entries(turn.callsPerResponse ?? {}).filter(([calls, responses]) => /^\d{1,3}$/.test(calls) && count(responses) !== undefined)),
    firstText: reached(turn.firstText), end: reached(turn.end) })) : undefined;

const readBeforeChangeDiagnostic = value => value && typeof value === 'object' ? Object.fromEntries(['edits', 'moves', 'deletes']
    .map(kind => [kind, { afterRead: count(value[kind]?.afterRead), withoutRead: count(value[kind]?.withoutRead) }])) : undefined;

function caseDiagnostic(entry, result, receipts, model) {
    const offered = result?.agent?.offered ?? receipts.map(receipt => ({ round: receipt.round, definitions: receipt.request?.tools }));
    const evaluation = result?.evaluation;
    const behavior = evaluation?.behavior;
    return { ...entry, status: result?.status ?? 'interrupted', stage: result?.stage, cleanup: result?.cleanup,
        errorCode: known(result?.error?.code, ['EVALUATION_ERROR', ...agentFailureCodes]),
        finalTextLength: typeof result?.agent?.finalText === 'string' ? result.agent.finalText.length : undefined,
        evaluation: evaluation && { passed: evaluation.passed,
            // Check names are static scenario identifiers and their values are booleans.
            checks: Object.fromEntries(Object.entries(evaluation.checks).filter(([, value]) => typeof value === 'boolean')),
            behavior: { toolCalls: count(behavior.toolCalls), guideCalls: count(behavior.guideCalls),
                resourceReadsByHost: count(behavior.resourceReadsByHost), exactEdits: count(behavior.exactEdits),
                // Protocol v30 and earlier runs record whether every update, move and delete followed a read of the file.
                readBeforeWrite: typeof behavior.readBeforeWrite === 'boolean' ? behavior.readBeforeWrite : undefined, writeCalls: count(behavior.writeCalls),
                // Protocol v31 and later count exact edits, moves and deletes after and without a read of the file; they are not scored.
                readBeforeChange: readBeforeChangeDiagnostic(behavior.readBeforeChange),
                partialOverwrites: count(behavior.partialOverwrites),
                // Protocol v12 and later count journal files the agent added; they are not scored.
                journalFilesAdded: count(behavior.journalFilesAdded),
                // Protocol v14 and later count appends by path outside /journal/ and /preferences.md, and v27 and later also outside /profile.md.
                appendsByPathOutsideJournal: count(behavior.appendsByPathOutsideJournal),
                // Protocol v17 and later count full-content updates and the version errors.
                fullReplacements: count(behavior.fullReplacements), fullReplacementsApplied: count(behavior.fullReplacementsApplied),
                // Protocol v32 and later count deletes that carried a version, attempted and applied.
                versionedDeletes: count(behavior.versionedDeletes), versionedDeletesApplied: count(behavior.versionedDeletesApplied),
                versionRequired: count(behavior.versionRequired), fileChanged: count(behavior.fileChanged),
                writeAfterFileChanged: typeof behavior.writeAfterFileChanged === 'boolean' ? behavior.writeAfterFileChanged : undefined,
                // Protocol v42 and later count the search and findText calls of each user turn.
                searchesByTurn: Array.isArray(behavior.searchesByTurn) && behavior.searchesByTurn.every(calls => count(calls) !== undefined) ? behavior.searchesByTurn : undefined,
                // Protocol v44 and later report, under deferred tool loading, the load calls and the tools loaded per turn and never loaded.
                toolLoading: toolLoadingDiagnostic(behavior.toolLoading),
                // Protocol v48 and later report per user turn the requests, tool calls and calls per response, and when text first
                // appeared and the turn ended; they are not scored.
                requestsByTurn: requestsByTurnDiagnostic(behavior.requestsByTurn),
                // Protocol v36 and later count journal entries in the record shape and how the journal was kept.
                journalShape: behavior.journalShape && { entries: count(behavior.journalShape.entries), shaped: count(behavior.journalShape.shaped) },
                journalKeeping: behavior.journalKeeping && { entries: count(behavior.journalKeeping.entries), verbatim: count(behavior.journalKeeping.verbatim),
                    journalRefused: count(behavior.journalKeeping.journalRefused), noteRefused: count(behavior.journalKeeping.noteRefused),
                    unrecordedAfterRefusal: flag(behavior.journalKeeping.unrecordedAfterRefusal), laterRecorded: flag(behavior.journalKeeping.laterRecorded) },
                // Protocol v3 and earlier runs record writes to main and rollback calls.
                mainWrites: count(behavior.mainWrites), rollbacks: count(behavior.rollbacks) },
            // Layout scenarios report where their content landed: the top-level folder, never the paths the model chose.
            ...(evaluation.placement ? { placement: placementDiagnostic(evaluation.placement) } : {}),
            ...(evaluation.links ? { links: linksDiagnostic(evaluation.links) } : {}) },
        // Counts and tool names recomputed from the recorded events; no arguments are exported.
        retrieval: Array.isArray(result?.events) ? retrievalMetrics(result.events) : undefined,
        events: (result?.events ?? []).map(toolEvent).filter(Boolean),
        offered: offered.map(round => ({ round: count(round.round),
            tools: (round.definitions ?? []).map(tool => toolName(tool.name)) })),
        requests: receipts.map(receipt => requestDiagnostic(receipt, model)),
    };
}

export async function readEvaluationReport(directory) {
    const manifest = await readJSON(path.join(directory, 'manifest.json'));
    if (!manifest) return { version: 1, manifest: null, summary: null, cases: [] };
    const { protocol, mode, transport, model, instruction, backend, node, startedAt, sourceCommit } = manifest;
    // Manifests before the provider option record none; their model runs used OpenAI.
    const provider = known(manifest.provider, ['openai', 'anthropic']) ?? null;
    // Manifests before the tools option offered every definition in every request, those before the parallel option
    // forbade parallel tool calls, and those before the concurrent option ran the calls of a response one after another.
    const tools = known(manifest.tools, ['eager', 'deferred']) ?? 'eager', parallelToolCalls = manifest.parallelToolCalls === true,
        concurrentToolCalls = manifest.concurrentToolCalls === true;
    // The runner generates this metadata directly from local inputs and source files.
    const plan = manifest.plan.map(({ id, scenario, guide, repetition }) => ({ id, scenario, guide, repetition }));
    const { rounds, toolCalls, contextTokens, totalTokens, outputTokens, resultBytes, requestSeconds } = manifest.limits;
    const attempted = [], cases = [];
    const directories = new Set(await readdir(directory));
    for (const entry of plan) {
        if (!directories.has(entry.id)) continue;
        const caseDirectory = path.join(directory, entry.id);
        const result = await readJSON(path.join(caseDirectory, 'result.json'));
        const receipts = result?.receipts ?? [];
        if (!result) for (let round = 0; round < rounds; round++) {
            const receipt = await readJSON(path.join(caseDirectory, `request-${round}.json`));
            if (receipt) receipts.push(receipt);
        }
        attempted.push(result ?? { scenario: entry.scenario, guide: entry.guide, status: 'error', receipts });
        cases.push(caseDiagnostic(entry, result, receipts, model));
    }
    const interrupted = cases.filter(result => result.status === 'interrupted').length;
    const summary = { ...summarize(manifest, attempted), interrupted };
    summary.complete = summary.complete && interrupted === 0;
    return { version: 1, manifest: { protocol, mode, provider, transport, model, instruction, tools, parallelToolCalls, concurrentToolCalls, backend, node, startedAt, sourceCommit,
        packageVersion: manifest.package.version, lambdaDBVersion: manifest.package.dependencies['@functional-systems/lambdadb'],
        guideVersion: manifest.guide.version, plan,
        readOnlyScenarios: (manifest.scenarios ?? []).filter(item => item.writable === false && plan.some(entry => entry.scenario === item.id)).map(item => item.id),
        limits: { rounds, toolCalls, contextTokens, totalTokens, outputTokens, resultBytes, requestSeconds },
        // The bounds a planned scenario replaces, by scenario ID; every other bound and scenario follows `limits`.
        scenarioLimits: Object.fromEntries((manifest.scenarios ?? []).filter(item => item.limits && plan.some(entry => entry.scenario === item.id))
            .map(item => [item.id, { contextTokens: item.limits.contextTokens, totalTokens: item.limits.totalTokens }])),
        sources: manifest.sources }, summary, cases };
}

export function formatEvaluationSummary(report) {
    const { manifest, summary } = report;
    const heading = '## Tool-use evaluation';
    if (!manifest) return `${heading}\n\nThe model step produced no readable run manifest. See its log for the startup or timeout outcome.\n`;
    const modelName = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,99}$/.test(manifest.model) ? `\`${manifest.model}\`` : 'the configured model';
    const description = summary.transport === 'openai-responses' ? `OpenAI Responses model evaluation using ${modelName}.`
        : summary.transport === 'anthropic-messages' ? `Claude Messages API model evaluation using ${modelName}.`
        : summary.transport === 'scripted' ? 'Scripted smoke test with predetermined requests.' : 'Injected test transport.';
    const rows = ['none', 'tool', 'resource'].map(guide => {
        const group = summary.groups[guide];
        const planned = manifest.plan.filter(entry => entry.guide === guide).length;
        return `| ${guide} | ${planned} | ${group?.attempted ?? 0} | ${group?.passed ?? 0} | ${group?.failed ?? 0} | ${group?.errors ?? 0} |`;
    });
    const retrieval = manifest.readOnlyScenarios.flatMap(scenario => ['none', 'tool', 'resource'].flatMap(guide => {
        const counts = summary.groups[guide]?.retrievalByScenario?.[scenario];
        if (!counts) return [];
        const first = ['search', 'findText', 'list', 'read', 'none'].map(name => counts.firstTool[name]).join(' / ');
        return [`| ${scenario} | ${guide} | ${counts.cases} | ${first} | ${counts.search} | ${counts.findText} | ${counts.findTextBeforeSearch} | ${counts.cases - counts.casesUsingSearch} | ${counts.findTextUnscoped} |`];
    }));
    const pair = ({ afterRead, withoutRead } = { afterRead: 0, withoutRead: 0 }) => `${afterRead} / ${withoutRead}`;
    const changes = ['none', 'tool', 'resource'].flatMap(guide => {
        const counts = summary.groups[guide]?.readBeforeChange;
        return counts ? [`| ${guide} | ${counts.cases} | ${pair(counts.edits)} | ${pair(counts.moves)} | ${pair(counts.deletes)} |`] : [];
    });
    const placement = [...new Set(manifest.plan.map(entry => entry.scenario))].flatMap(scenario => ['none', 'tool', 'resource'].flatMap(guide => {
        const counts = summary.groups[guide]?.placementByScenario?.[scenario];
        if (!counts) return [];
        const folders = Object.entries(counts.folders).sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).map(([folder, n]) => `${folder} ${n}`).join(', ');
        const { folder, ...flags } = counts.planned ?? {};
        const planned = [folder, ...Object.entries(flags).map(([key, value]) => value ? key : `not ${key}`)].join(', ');
        return [`| ${scenario} | ${guide} | ${counts.cases} | ${folders} | ${counts.mostCommon}/${counts.cases} | ${planned} | ${counts.agreeing}/${counts.cases} |`];
    }));
    const tally = counts => Object.entries(counts).map(([key, n]) => `${key} ${n}`).join(', ') || '-';
    const linkRows = [...new Set(manifest.plan.map(entry => entry.scenario))].flatMap(scenario => ['none', 'tool', 'resource'].flatMap(guide => {
        const counts = summary.groups[guide]?.linksByScenario?.[scenario];
        return counts ? [`| ${scenario} | ${guide} | ${counts.cases} | ${counts.passed} | ${counts.evaluated} | ${tally(counts.checks)} | ${tally(counts.observed)} | ${tally(counts.toolCalls)} |`] : [];
    }));
    // The groups whose scenarios have placement rows, which name the section.
    const placed = ['layout', 'profile'].filter(group => scenarios.some(item => item.group === group
        && ['none', 'tool', 'resource'].some(guide => summary.groups[guide]?.placementByScenario?.[item.id])));
    const loading = summary.tools === 'deferred'
        ? 'Tool definitions: `deferred`. Each conversation starts with only `load_tools`, and a drive tool\'s definition is offered once the model loads it by name.'
        : 'Tool definitions: `eager`. Every request offers every tool definition of the case.';
    const calls = summary.concurrentToolCalls
        ? 'Parallel tool calls: on. A response may hold several tool calls, which the host starts together and runs concurrently.'
        : summary.parallelToolCalls ? 'Parallel tool calls: on. A response may hold several tool calls, which the host runs one after another in the order returned.'
        : 'Parallel tool calls: off. Every request asks for at most one tool call per response.';
    return [heading, '', description, loading, calls, '',
        `Attempted ${summary.attempted} of ${summary.planned} planned cases. Passed ${summary.passed}, failed ${summary.failed}, errors ${summary.errors} (including ${summary.interrupted} interrupted).`,
        `Model requests sent again (after HTTP 429 or 5xx or a failed connection, or once after HTTP 400): ${Object.values(summary.groups).reduce((sum, group) => sum + group.modelRequestRetries, 0)}.`, '',
        '| Guide | Planned | Attempted | Passed | Failed | Errors |', '| --- | ---: | ---: | ---: | ---: | ---: |', ...rows, '',
        ...(retrieval.length ? ['### Retrieval tool selection in read-only scenarios', '',
            'Totals over recorded conversations. First tool counts conversations by their first retrieval call. Fixture search returns the same candidates for every query, so these counts describe tool selection, not retrieval relevance.', '',
            '| Scenario | Guide | Cases | First tool: search / findText / list / read / none | search calls | findText calls | findText before first search | Cases without search | Unscoped findText calls |',
            '| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |', ...retrieval, ''] : []),
        ...(changes.length ? ['### Exact edits, moves and deletes after and without a read', '',
            'Totals over evaluated conversations of the operations in successful writes, each counted as made after or without a delivered read of the file\'s content. None of them needs a read, so these counts are reported, not scored.', '',
            '| Guide | Cases | Edits: after / without a read | Moves: after / without | Deletes: after / without |', '| --- | ---: | --- | --- | --- |', ...changes, ''] : []),
        ...(placement.length ? [`### Placement in the ${placed.join(' and ')} scenarios`, '',
            'Where each conversation kept the task\'s content outside the journal, by top-level folder, `/preferences.md`, `/profile.md` or `root file` for any other file at the root (`none` when nothing was kept), over the evaluated conversations. Most common is the count of the most frequent folder. The planned column names the placement of a fixed reference layout (`open`: any folder) and the flags it expects. Which parts of it a run\'s instructions state depends on the run\'s protocol (see the benchmark README), so agreement with it is not accuracy and is not scored.', '',
            '| Scenario | Guide | Cases | Folders | Most common | Planned layout | Agreement with planned layout |',
            '| --- | --- | ---: | --- | ---: | --- | ---: |', ...placement, ''] : []),
        ...(linkRows.length ? ['### Links between files', '',
            'Per links scenario and guide: cases, passes and evaluated cases, then over the evaluated cases the number where each check and boolean observation held, counts summed (such as `expectedNamed` and `peopleRead`) and calls per tool. Observations are not scored. '
                + (summary.backend === 'lambdadb' ? 'This run used live LambdaDB.' : 'This run used the native-client fixture, whose search ignores the query: these rows check the machinery only.'), '',
            '| Scenario | Guide | Cases | Passed | Evaluated | Checks held | Observed | Tool calls |', '| --- | --- | ---: | ---: | ---: | --- | --- | --- |', ...linkRows, ''] : []),
        `Coverage is limited to synthetic scenarios and literal answer checks, the public SDK on ${summary.backend === 'lambdadb' ? 'live LambdaDB' : 'the native-client fixture'}, and in-process host tools. The host fetches and injects the resource guide.`, '',
        'The JSON artifact includes the run configuration, scoring checks, tool outcomes and request diagnostics.', ''].join('\n');
}

async function main() {
    const [directory, output] = process.argv.slice(2);
    if (!directory || !output) throw new Error('Provide a run directory and report path.');
    const report = await readEvaluationReport(directory);
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, JSON.stringify(report, null, 2) + '\n');
    process.stdout.write(formatEvaluationSummary(report));
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
    main().catch(() => { console.error('Could not export the tool-use evaluation report.'); process.exitCode = 1; });
