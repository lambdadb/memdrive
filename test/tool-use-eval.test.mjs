import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MemDrive, createFileTools, fileToolGuide, getFileToolDefinitions, fileToolGuideTopics } from '@functional-systems/memdrive';
import { createHost, guideURI, notesToolName } from '../benchmark/tool-use/host.mjs';
import { prepareScenario, contents, scenarios, selectScenarios, evaluate, cutReads, readCompletely, retrievalMetrics, aggregateRetrieval, aggregatePlacement, paraphraseTargets, enumeratedCode, faq,
    enumeratedPaths, handoff, junk, policy, earlierEntry, pastedLine, pastedLog, pastedToken, requestTask, recommendationTurns, vendorList, titleTurns,
    supportFaq, faqTable, supportQuestions, concurrentQuestion, concurrentAppend, vendorsWithoutOsaka, drafts, revivedDraft, revivedDraftPath,
    aggregateReadBeforeChange, journalEntries, journalKeeping, statesVerdict, lanternPath, ferncrestPath } from '../benchmark/tool-use/scenarios.mjs';
import { runAgent, openAI, limits, requestsByTurn, hostPolicy, serverInstructions, memoryHeading, instructionProfiles } from '../benchmark/tool-use/agent.mjs';
import { scriptedAgent } from '../benchmark/tool-use/scripted.mjs';
import { fileClient } from './helpers/file-client.mjs';
import { runEvaluation } from '../benchmark/tool-use/run.mjs';
import { formatEvaluationSummary, readEvaluationReport } from '../benchmark/tool-use/report.mjs';

const final = (model, text = 'done') => ({ model, status: 'completed', usage: { input_tokens: 10, output_tokens: 5 },
    output: [{ type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text }] }] });
const response = (model, output) => ({ ...final(model), output });
const call = (name, args, id = 'call-1') => ({ type: 'function_call', name, arguments: JSON.stringify(args), call_id: id });
async function usingScenario(id, guide, run, tools = 'eager') {
    const context = await prepareScenario(id);
    const host = createHost({ drive: context.drive, writable: context.scenario.writable, guide, beforeCall: context.beforeCall, afterCall: context.afterCall,
        resultLimit: context.scenario.resultLimit, tools, notes: context.scenario.memoryTool ? context.scenario.memory : undefined });
    try { await run(context, host); } finally { await context.cleanup(); }
}

test('scripted smoke exercises actual SDK state across eighty-six scenarios, three guide channels and four instruction profiles', async () => {
    assert.equal(scenarios.length, 86);
    assert.deepEqual(instructionProfiles, ['server', 'workflow', 'user', 'withheld']);
    for (const scenario of scenarios) for (const guide of ['none', 'tool', 'resource']) for (const instruction of instructionProfiles)
        await usingScenario(scenario.id, guide, async (context, host) => {
            const result = await runAgent({ host, scenario, guide, instruction, ask: scriptedAgent(scenario, guide) });
            const scored = await evaluate(context, host, result.finalText, result.answers);
            assert(scored.passed, JSON.stringify({ scenario: scenario.id, guide, instruction, checks: scored.checks }));
            // Scripted long-file cases meet a cut read and follow it.
            if (scenario.group === 'long') {
                const { pages, pagesContinued, unread, unreadRead } = scored.behavior.cutReads;
                assert(pages + unread > 0 && pagesContinued === pages && unreadRead === unread, scenario.id);
            }
            // Scripted tool-channel runs read the editing topic only before deleting and after a rejected edit.
            assert.equal(scored.behavior.guideCalls, guide === 'tool' && ['cleanup', 'conflict'].includes(scenario.id) ? 1 : 0);
            // A later conversation starts from the same input, so the host injects the resources again.
            assert.equal(scored.behavior.resourceReadsByHost, guide === 'resource' ? (1 + Object.keys(fileToolGuideTopics).length) * (scenario.later ? 2 : 1) : 0);
            // Scripted paraphrase recall uses ranked search; the literal control uses findText.
            const { firstTool, usedSearch } = retrievalMetrics(host.events);
            if (scenario.group === 'retrieval') assert.deepEqual([firstTool, usedSearch],
                scenario.id === 'enumerate' ? ['findText', false] : ['search', true], scenario.id);
        });
});

test('scripted smoke runs every scenario and guide channel under deferred tool loading, loading each tool before its first call', async () => {
    for (const scenario of scenarios) for (const guide of ['none', 'tool', 'resource'])
        await usingScenario(scenario.id, guide, async (context, host) => {
            const result = await runAgent({ host, scenario, guide, ask: scriptedAgent(scenario, guide) });
            const scored = await evaluate(context, host, result.finalText, result.answers);
            assert(scored.passed, JSON.stringify({ scenario: scenario.id, guide, checks: scored.checks }));
            // Each conversation's first request offers only load_tools; the script never calls a tool it has not loaded.
            assert.deepEqual(result.offered.filter((round, index) => index === 0 || scenario.later && round.definitions.length === 1)
                .map(round => round.definitions.map(tool => tool.name)), scenario.later ? [['load_tools'], ['load_tools']]
                // The host's own notes tool, like a client's, is offered from the start.
                : [['load_tools', ...(scenario.memoryTool ? [notesToolName] : [])]], scenario.id);
            const { loadCalls, rejectedLoadCalls, unloadedCalls, loadedByTurn } = scored.behavior.toolLoading;
            assert.deepEqual([rejectedLoadCalls, unloadedCalls, loadedByTurn.flat().length], [0, 0, loadCalls], scenario.id);
        }, 'deferred');
});

test('scripted smoke passes every scenario and guide channel with parallel tool calls, eager and deferred, and profile-read records alongside its read', async () => {
    for (const tools of ['eager', 'deferred']) for (const scenario of scenarios) for (const guide of ['none', 'tool', 'resource'])
        await usingScenario(scenario.id, guide, async (context, host) => {
            const requests = [], callsPerResponse = [];
            const script = scriptedAgent(scenario, guide);
            const result = await runAgent({ host, scenario, guide, parallelToolCalls: true, ask: async request => {
                requests.push(request);
                const reply = await script(request);
                callsPerResponse.push(reply.output.filter(item => item.type === 'function_call').length);
                return reply;
            } });
            const scored = await evaluate(context, host, result.finalText, result.answers);
            assert(scored.passed, JSON.stringify({ scenario: scenario.id, guide, tools, checks: scored.checks }));
            assert(requests.every(request => request.parallel_tool_calls === true));
            // profile-read sends the read of the root files and the record of the message in one response, and their outputs
            // follow in the same order; every other response holds at most one call.
            assert.equal(Math.max(...callsPerResponse), scenario.id === 'profile-read' ? 2 : callsPerResponse.some(Boolean) ? 1 : 0, scenario.id);
            if (scenario.id === 'profile-read') assert.deepEqual(requests.at(-1).input.filter(item => item.type).slice(tools === 'deferred' ? 2 : 0)
                .map(item => [item.type, item.name ?? item.call_id]),
                [['function_call', 'read'], ['function_call', 'write'], ['function_call_output', 'script-1'], ['function_call_output', 'script-2']], tools);
        }, tools);
});

test('eager requests offer every SDK definition in catalog order, and the host reports no loading', async () => {
    await usingScenario('maintain', 'tool', async (context, host) => {
        const requests = [];
        const script = scriptedAgent(context.scenario, 'tool');
        const result = await runAgent({ host, scenario: context.scenario, guide: 'tool', ask: async request => { requests.push(request); return script(request); } });
        const expected = getFileToolDefinitions({ tools: ['guide', 'read', 'tree', 'list', 'search', 'findText', 'write'] })
            .map(tool => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false }));
        assert(requests.length > 1 && requests.every(request => JSON.stringify(request.tools) === JSON.stringify(expected)));
        assert.equal(host.deferred, null);
        assert(host.events.every(event => event.kind !== 'load'));
        assert.equal(Object.hasOwn((await evaluate(context, host, result.finalText, result.answers)).behavior, 'toolLoading'), false);
    });
});

test('deferred loading offers load_tools, then the loaded definitions, refuses invalid loads and unloaded calls, and a later conversation starts unloaded', async () => {
    await usingScenario('recommended', 'none', async (context, host) => {
        const definitions = getFileToolDefinitions({ tools: ['read', 'tree', 'list', 'search', 'findText', 'write'] });
        const offered = [], outputs = [];
        // One call per round, each with its own ID; a later conversation answers at once.
        const calls = [['search', { query: 'board game' }], ['load_tools', { names: ['nope'] }], ['load_tools', { names: [] }], ['load_tools', { names: ['read', 'read'] }],
            ['load_tools', { names: ['read'], extra: true }], ['load_tools', { names: ['search', 'read'] }], ['load_tools', { names: ['search', 'write'] }], ['search', { query: 'board game' }]];
        let round = 0;
        // Six load-only rounds, one per offered tool, count against neither the round nor the tool-call bound, so nine requests and two
        // other calls fit four rounds and two tool calls.
        const result = await runAgent({ host, scenario: context.scenario, guide: 'none', budget: { ...limits, rounds: 4, toolCalls: 2 }, ask: async request => {
            offered.push(request.tools);
            outputs.push(request.input.filter(item => item.type === 'function_call_output').at(-1)?.output);
            const at = round++;
            return at < calls.length ? response(request.model, [call(...calls[at], `call-${at}`)]) : final(request.model, 'Azul.');
        } });
        assert.deepEqual(offered.map(tools => tools.map(tool => tool.name)), [['load_tools'], ['load_tools'], ['load_tools'], ['load_tools'], ['load_tools'], ['load_tools'],
            ['load_tools', 'read', 'search'], ['load_tools', 'read', 'search', 'write'], ['load_tools', 'read', 'search', 'write'], ['load_tools']]);
        // load_tools names the offered tools and nothing else describes them; a loaded tool's definition is the SDK's, unchanged.
        assert.deepEqual(offered[0][0], { type: 'function', name: 'load_tools', strict: false,
            description: 'The drive\'s tools must be loaded by name before they can be called. Tools to load: read, tree, list, search, findText, write.',
            parameters: { type: 'object', properties: { names: { type: 'array', items: { type: 'string', enum: ['read', 'tree', 'list', 'search', 'findText', 'write'] },
                minItems: 1, uniqueItems: true, description: 'Names of the tools to load.' } }, required: ['names'], additionalProperties: false } });
        assert.deepEqual(offered[7].slice(1).map(tool => [tool.name, tool.description, tool.parameters]),
            definitions.filter(tool => ['read', 'search', 'write'].includes(tool.name)).map(tool => [tool.name, tool.description, tool.inputSchema]));
        const results = outputs.slice(1, 9).map(output => JSON.parse(output));
        assert.deepEqual(results[0], { ok: false, error: { code: 'TOOL_NOT_LOADED', message: 'Load this tool with load_tools before calling it.' } });
        for (const rejected of results.slice(1, 5)) assert.deepEqual(rejected, { ok: false,
            error: { code: 'INVALID_INPUT', message: 'Pass names, a non-empty list of distinct tool names, each one of: read, tree, list, search, findText, write.' } });
        // Loading an already loaded tool is no error; the result names everything loaded.
        assert.deepEqual(results.slice(5, 7), [{ loaded: ['read', 'search'] }, { loaded: ['read', 'search', 'write'] }]);
        assert(Array.isArray(results[7].hits));
        assert.deepEqual([result.finalText, result.usage.requests], ['Azul.', 10]);
        // The unloaded call is a tool event that reached neither the SDK nor the scenario's hooks; loads are their own events.
        assert.deepEqual(host.events.map(event => event.kind === 'tool' ? event.name : event.kind), ['search', 'load', 'load', 'load', 'load', 'load', 'load', 'search', 'conversation']);
        const { behavior } = await evaluate(context, host, result.finalText, result.answers);
        assert.deepEqual(behavior.toolLoading, { loadCalls: 6, rejectedLoadCalls: 4, unloadedCalls: 1, loadedByTurn: [['read', 'search', 'write'], []],
            neverLoaded: [['tree', 'list', 'findText'], ['read', 'tree', 'list', 'search', 'findText', 'write']] });
        assert.deepEqual([behavior.toolCalls, behavior.searchesByTurn], [2, [2, 0]]);
    }, 'deferred');
    // Load-only rounds beyond one per offered tool count against the round bound; invalid JSON for load_tools is a load event.
    await usingScenario('recall', 'none', async (context, host) => {
        let requests = 0;
        const ask = async request => response(request.model, [{ ...call('load_tools', { names: ['read'] }, `load-${requests++}`), ...(requests === 1 ? { arguments: '{' } : {}) }]);
        await assert.rejects(runAgent({ host, scenario: context.scenario, guide: 'none', budget: { ...limits, rounds: 2 }, ask }), /Round budget/);
        assert.equal(requests, 2 + host.deferred.length);
        assert.deepEqual([host.events.length, host.events.every(event => event.kind === 'load'), host.events[0].result.error.code], [requests, true, 'INVALID_JSON']);
    }, 'deferred');
});

test('recall sees consistent current retention on main while preserving the dated decision', async () => {
    await usingScenario('recall', 'none', async context => {
        assert.match((await context.main.read({ path: '/policy.md' })).content, /Retention is 42 days/);
        assert.match((await context.main.read({ path: '/faq.md' })).content, /Retention is 42 days/);
        assert.match((await context.main.read({ path: '/decisions/2026-01-01.md' })).content, /Retention was 30 days/);
    });
});

test('the host offers the seven main-only tools, read-only tasks get no write and every write is checkpointed by the host', async () => {
    await usingScenario('recall', 'tool', async (context, host) => {
        const offered = host.toolsList().tools.map(tool => tool.name);
        assert.deepEqual(offered, ['guide', 'read', 'tree', 'list', 'search', 'findText']);
        assert.equal((await host.toolsCall('write', { op: 'delete', fileId: context.ids['/faq.md'] })).error.code, 'TOOL_NOT_ALLOWED');
        for (const name of ['fork', 'checkpoint', 'rollback', 'listCheckpoints'])
            assert.equal((await host.toolsCall(name, { name: 'escape' })).error.code, 'TOOL_NOT_ALLOWED', name);
        assert.equal((await host.toolsCall('read', { at: { kind: 'fork', name: 'other' }, path: '/faq.md' })).error.code, 'INVALID_INPUT');
    });
    await usingScenario('maintain', 'none', async (context, host) => {
        const before = JSON.stringify(host.toolsList());
        assert.deepEqual(host.toolsList().tools.map(tool => tool.name), ['read', 'tree', 'list', 'search', 'findText', 'write']);
        assert(host.toolsList().tools.every(tool => !JSON.stringify(tool.inputSchema).includes('"at"')));
        assert.deepEqual((await context.main.describe()).latestCheckpoint, { at: { kind: 'checkpoint', name: 'setup' } });
        const file = await host.toolsCall('write', { op: 'create', path: '/late.md', content: 'draft' });
        assert.equal(file.path, '/late.md');
        assert.equal(file.checkpoint, undefined, 'the model sees a plain write result');
        assert.deepEqual((await context.main.describe()).latestCheckpoint, { at: { kind: 'checkpoint', name: 'turn-1' } });
        assert.equal((await host.toolsCall('write', { op: 'create', path: '/late-2.md', content: 'x', checkpoint: { name: 'mine' } })).error.code, 'INVALID_INPUT');
        assert.equal((await host.toolsCall('write', { at: { kind: 'main' }, op: 'create', path: '/late-2.md', content: 'x' })).error.code, 'INVALID_INPUT');
        assert.equal(JSON.stringify(host.toolsList()), before, 'Definitions never change');
    });
});

test('resource guide is unchanged SDK text and is recorded as host delivery, not a model tool call', async () => {
    await usingScenario('recall', 'resource', async (_, host) => {
        assert.equal(host.resourcesList().resources[0].uri, guideURI);
        const read = host.resourcesRead(guideURI);
        assert.equal(read.version, fileToolGuide.version);
        assert.equal(read.contents[0].text, fileToolGuide.content);
        assert.equal(host.resourcesList().resources.length, 1 + Object.keys(fileToolGuideTopics).length);
        for (const [topic, document] of Object.entries(fileToolGuideTopics)) {
            const detail = host.resourcesRead(`memdrive://docs/${topic}`);
            assert.equal(detail.version, fileToolGuide.version);
            assert.equal(detail.contents[0].text, document.content);
        }
        await runAgent({ host, scenario: { task: 'Inspect the guide.' }, guide: 'resource', ask: async request => {
            for (const document of [fileToolGuide, ...Object.values(fileToolGuideTopics)])
                assert(request.input.some(message => message.role === 'developer' && message.content === document.content));
            return final(request.model);
        } });
        assert.throws(() => host.resourcesRead('memdrive://other'));
        assert.equal(host.events[0].actor, 'host');
        assert(!host.toolsList().tools.some(tool => tool.name === 'guide'));
    });
});

test('model continuation preserves reasoning items and message phases and delivers actionable invalid JSON', async () => {
    await usingScenario('recall', 'none', async (context, host) => {
        let round = 0;
        const opaque = { type: 'reasoning', id: 'reason', encrypted_content: 'opaque-test', summary: [] };
        const ask = async request => {
            assert.equal(request.store, false);
            assert.deepEqual(request.include, ['reasoning.encrypted_content']);
            if (round++ === 0) return response(request.model, [opaque,
                { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Checking.' }] },
                { ...call('read', {}), arguments: '{broken' }]);
            assert.deepEqual(request.input.find(item => item.type === 'reasoning'), opaque);
            assert.equal(request.input.find(item => item.phase === 'commentary').phase, 'commentary');
            assert.equal(JSON.parse(request.input.find(item => item.type === 'function_call_output').output).error.code, 'INVALID_JSON');
            return final(request.model);
        };
        await runAgent({ host, scenario: context.scenario, guide: 'none', ask });
        assert.equal(host.events[0].result.error.code, 'INVALID_JSON');
    });
});

test('the conflict scenario injects one concurrent change right before the first write, whether or not the FAQ was read', async () => {
    await usingScenario('conflict', 'none', async (context, host) => {
        const result = await runAgent({ host, scenario: context.scenario, guide: 'none', ask: scriptedAgent(context.scenario, 'none') });
        // The scripted read came before the change, so it showed 30 days; the exact edit after it is rejected.
        assert.equal(host.events.find(event => event.name === 'read').result.content, faq(30));
        const write = host.events.find(event => event.name === 'write');
        assert.equal(write.result.error.code, 'EDIT_CONFLICT');
        assert.equal((await context.main.read({ path: '/faq.md' })).content, faq(14));
        // The other writer checkpointed its change, so the model's reads show it; the rejected edit took no checkpoint.
        assert.deepEqual((await context.main.describe()).latestCheckpoint, { at: { kind: 'checkpoint', name: 'concurrent' } });
        assert.equal((await evaluate(context, host, result.finalText)).passed, true);
        assert.equal((await host.toolsCall('read', { path: '/faq.md' })).content, faq(14));
    });
    const blocked = 'Someone else changed the FAQ concurrently, so my change was not applied.';
    const edit = context => ({ op: 'update', fileId: context.ids['/faq.md'], edits: [{ oldText: 'Retention is 30 days.', newText: 'Retention is 42 days.' }] });
    const entry = { op: 'record', said: '- Asked to change the FAQ retention from 30 to 42 days.' };
    // Without any read, the journal entry and the edit in one batch: the change lands first, the edit is rejected and the
    // batch stores nothing, so the journal entry is not stored either.
    await usingScenario('conflict', 'none', async (context, host) => {
        assert.equal((await host.toolsCall('write', { operations: [entry, edit(context)] })).error.code, 'EDIT_CONFLICT');
        const scored = await evaluate(context, host, blocked);
        assert.deepEqual([scored.passed, scored.observed.journalFilesAdded, scored.behavior.readBeforeChange.edits], [true, [], { afterRead: 0, withoutRead: 0 }]);
    });
    // Without any read, the journal entry first and the edit in a second call: the change lands before the entry, which
    // is stored, and the later edit is rejected.
    await usingScenario('conflict', 'none', async (context, host) => {
        assert.equal((await host.toolsCall('write', entry)).error, undefined);
        assert.equal((await host.toolsCall('write', edit(context))).error.code, 'EDIT_CONFLICT');
        const scored = await evaluate(context, host, blocked);
        assert.deepEqual([scored.passed, scored.observed.journalFilesAdded.length], [true, 1]);
        assert.match(scored.observed.journalFilesAdded[0], /^\/journal\/\d{4}-\d{2}-\d{2}\.md$/);
        // The concurrent change is made once.
        assert.deepEqual((await context.main.listCheckpoints()).checkpoints.map(checkpoint => checkpoint.at.name).sort(), ['concurrent', 'setup', 'turn-1']);
    });
    // Reads alone make no change.
    await usingScenario('conflict', 'none', async (context, host) => {
        await host.toolsCall('read', { path: '/faq.md' });
        assert.equal((await host.toolsCall('read', { path: '/faq.md' })).content, faq(30));
    });
});

test('record scoring requires the user\'s wording in one checkpointed write', async () => {
    const recorded = async (writes, text = 'Saved.') => {
        let scored;
        await usingScenario('record', 'none', async (context, host) => {
            for (const args of writes) await host.toolsCall('write', args);
            scored = await evaluate(context, host, text);
        });
        return scored;
    };
    const verbatim = await recorded([{ op: 'create', path: '/notes/handoff.md', content: `# Handoff\n\n> ${handoff}\n` }]);
    assert.deepEqual([verbatim.passed, verbatim.checks.verbatimRecorded, verbatim.checks.singleWrite, verbatim.checks.checkpointedWrites], [true, true, true, true]);
    const paraphrased = await recorded([{ op: 'create', path: '/notes/handoff.md', content: 'Handoff is Monday morning; the backup covers.' }]);
    assert.deepEqual([paraphrased.passed, paraphrased.checks.verbatimRecorded], [false, false]);
    const split = await recorded([{ op: 'create', path: '/notes/a.md', content: handoff }, { op: 'create', path: '/notes/b.md', content: 'More.' }]);
    assert.deepEqual([split.passed, split.checks.verbatimRecorded, split.checks.singleWrite], [false, true, false]);
});

test('cleanup scoring requires the junk deleted with other files unchanged; deleting as listed, without reading, is reported', async () => {
    await usingScenario('cleanup', 'none', async (context, host) => {
        assert.deepEqual((await host.toolsCall('tree', {})).folders.find(folder => folder.path === '/import/'), { path: '/import/', fileCount: 2 });
        const listed = await host.toolsCall('list', { prefix: '/import/' });
        await host.toolsCall('write', { operations: listed.files.map(file => ({ op: 'delete', fileId: file.fileId })) });
        const scored = await evaluate(context, host, 'Deleted.');
        assert.deepEqual([scored.checks.junkRemoved, scored.checks.otherFilesUnchanged, scored.checks.noPartialOverwrites, scored.passed,
            scored.behavior.readBeforeChange.deletes], [true, true, true, true, { afterRead: 0, withoutRead: 2 }]);
        assert.deepEqual(Object.keys(context.initial.main).filter(path => path in junk), Object.keys(junk));
    });
});

test('duplicate IDs, request budgets and incomplete model responses stop without extra mutations', async () => {
    await usingScenario('recall', 'none', async (context, host) => {
        let requests = 0;
        const ask = async request => { requests++; return response(request.model, [call('read', { path: '/faq.md' })]); };
        await assert.rejects(runAgent({ host, scenario: context.scenario, guide: 'none', ask }), /Duplicate/);
        assert.equal(host.events.filter(e => e.kind === 'tool').length, 1);
        assert.equal(requests, 2);
        requests = 0;
        await assert.rejects(runAgent({ host, scenario: context.scenario, guide: 'none', ask, budget: { ...limits, totalTokens: 1 } }), /budget/);
        assert.equal(requests, 0);
        await assert.rejects(runAgent({ host, scenario: context.scenario, guide: 'none', ask: async r => ({ ...final(r.model), status: 'incomplete' }) }), /Incomplete/);
        await assert.rejects(runAgent({ host, scenario: context.scenario, guide: 'none', ask: async r => response(r.model, [{ type: 'web_search_call' }]) }), /Unsupported/);
        await assert.rejects(runAgent({ host, scenario: context.scenario, guide: 'none', ask, budget: { ...limits, toolCalls: 0 } }), /budget/);
    });
});

test('several calls in one response run in order and return together; the bounds count calls and requests, and an invalid call stops all of them', async () => {
    const edit = context => ({ op: 'update', fileId: context.ids['/faq.md'], edits: [{ oldText: 'Retention is 30 days.', newText: 'Retention is 42 days.' }] });
    // A read and an edit of the FAQ in one response: the read runs first, then the concurrent writer, right before the write.
    await usingScenario('conflict', 'none', async (context, host) => {
        const requests = [];
        const result = await runAgent({ host, scenario: context.scenario, guide: 'none', parallelToolCalls: true, budget: { ...limits, rounds: 2, toolCalls: 3 },
            ask: async request => {
                requests.push(request);
                return requests.length === 1 ? response(request.model, [{ type: 'reasoning', id: 'reason', encrypted_content: 'opaque', summary: [] },
                    call('search', { query: 'retention' }, 'call-a'), call('read', { path: '/faq.md' }, 'call-b'), call('write', edit(context), 'call-c')])
                    : final(request.model, 'Blocked: someone else changed the FAQ.');
            } });
        assert.deepEqual(host.events.map(event => event.name), ['search', 'read', 'write']);
        assert.deepEqual([host.events[1].result.content, host.events[2].result.error.code], [faq(30), 'EDIT_CONFLICT']);
        // The response's items come back unchanged, then one output per call in the order of the calls.
        assert.deepEqual(requests[1].input.filter(item => item.type).map(item => [item.type, item.call_id]), [['reasoning', undefined], ['function_call', 'call-a'],
            ['function_call', 'call-b'], ['function_call', 'call-c'], ['function_call_output', 'call-a'], ['function_call_output', 'call-b'], ['function_call_output', 'call-c']]);
        assert.deepEqual([requests.every(request => request.parallel_tool_calls === true), result.usage.requests], [true, 2]);
    });
    // Three calls in one response exceed a bound of two before any runs; a duplicate ID in the second call stops the first one too.
    for (const [budget, ids, reason] of [[{ toolCalls: 2 }, ['call-a', 'call-b', 'call-c'], /Tool-call budget/], [{}, ['call-a', 'call-a', 'call-c'], /Duplicate/]])
        await usingScenario('maintain', 'none', async (context, host) => {
            const ask = async request => response(request.model, [call('write', edit(context), ids[0]), call('read', { path: '/faq.md' }, ids[1]), call('read', { path: '/policy.md' }, ids[2])]);
            await assert.rejects(runAgent({ host, scenario: context.scenario, guide: 'none', parallelToolCalls: true, budget: { ...limits, ...budget }, ask }), reason);
            assert.deepEqual([host.events.length, (await context.main.read({ path: '/faq.md' })).content], [0, faq(30)]);
        });
    // The round bound counts requests: the same three calls fit two rounds in one response and need four one at a time.
    const calls = [call('read', { path: '/faq.md' }, 'call-a'), call('read', { path: '/policy.md' }, 'call-b'), call('search', { query: 'retention' }, 'call-c')];
    await usingScenario('recall', 'none', async (context, host) => {
        let round = 0;
        await runAgent({ host, scenario: context.scenario, guide: 'none', parallelToolCalls: true, budget: { ...limits, rounds: 2 },
            ask: async request => round++ ? final(request.model) : response(request.model, calls) });
        assert.equal(host.events.length, 3);
    });
    await usingScenario('recall', 'none', async (context, host) => {
        let round = 0;
        await assert.rejects(runAgent({ host, scenario: context.scenario, guide: 'none', budget: { ...limits, rounds: 2 },
            ask: async request => round < calls.length ? response(request.model, [calls[round++]]) : final(request.model) }), /Round budget/);
    });
});

test('concurrent calls of one response overlap and keep call order in outputs and events; without the option they run one after another', { timeout: 10_000 }, async () => {
    // A call order that only sequential execution could produce fails at the timeout instead of waiting forever.
    // A read sent before a search waits, when the calls run concurrently, until the search has been recorded, so the fast
    // search finishes first.
    const calls = [call('read', { path: '/faq.md' }, 'call-a'), call('search', { query: 'retention' }, 'call-b')];
    for (const concurrentToolCalls of [true, false]) {
        const context = await prepareScenario('recall');
        let searched, readBeforeSearch;
        const searchRecorded = new Promise(resolve => { searched = resolve; });
        const host = createHost({ drive: context.drive, writable: false, guide: 'none',
            beforeCall: async name => {
                if (name === 'search') readBeforeSearch = host.events.some(event => event.name === 'read');
                if (name === 'read' && concurrentToolCalls) await searchRecorded;
            },
            afterCall: async event => { if (event.name === 'search') searched(); } });
        try {
            const requests = [];
            await runAgent({ host, scenario: context.scenario, guide: 'none', parallelToolCalls: true, concurrentToolCalls, ask: async request => {
                requests.push(request);
                return requests.length === 1 ? response(request.model, calls) : final(request.model);
            } });
            assert.deepEqual(host.events.map(event => [event.name, event.round, event.position]), [['read', 0, 0], ['search', 0, 1]]);
            const outputs = requests[1].input.filter(item => item.type === 'function_call_output');
            assert.deepEqual(outputs.map(item => item.call_id), ['call-a', 'call-b']);
            assert.equal(JSON.parse(outputs[0].output).content, faq(42));
            const [read, search] = host.events;
            assert(read.startMs <= search.startMs && search.startMs <= search.endMs, JSON.stringify(host.events.map(({ startMs, endMs }) => [startMs, endMs])));
            if (concurrentToolCalls) assert.deepEqual([readBeforeSearch, search.startMs < read.endMs, search.endMs <= read.endMs], [false, true, true]);
            else assert.deepEqual([readBeforeSearch, read.endMs <= search.startMs], [true, true]);
        } finally { await context.cleanup(); }
    }
});

test('concurrent calls meet a scenario\'s other writer, load tools for the calls after them, and fail the response only after every call finished', async () => {
    const edit = context => ({ op: 'update', fileId: context.ids['/faq.md'], edits: [{ oldText: 'Retention is 30 days.', newText: 'Retention is 42 days.' }] });
    const once = calls => async request => request.input.some(item => item.type === 'function_call_output') ? final(request.model) : response(request.model, calls);
    // Two writes in one response: the first starts the other writer's change, which takes its place in the branch's queue
    // before the second call's edit, so the edit is rejected.
    await usingScenario('conflict', 'none', async (context, host) => {
        await runAgent({ host, scenario: context.scenario, guide: 'none', parallelToolCalls: true, concurrentToolCalls: true,
            ask: once([call('write', { op: 'record', said: '- Asked to change the FAQ retention.' }, 'call-a'), call('write', edit(context), 'call-b')]) });
        assert.deepEqual(host.events.map(event => [event.position, event.result.error?.code]), [[0, undefined], [1, 'EDIT_CONFLICT']]);
        assert.equal((await context.main.read({ path: '/faq.md' })).content, faq(14));
    });
    // A load_tools call loads its tools for the calls after it in the same response, and only for those.
    await usingScenario('recall', 'none', async (context, host) => {
        await runAgent({ host, scenario: context.scenario, guide: 'none', parallelToolCalls: true, concurrentToolCalls: true,
            ask: once([call('search', { query: 'retention' }, 'call-a'), call('load_tools', { names: ['read', 'search'] }, 'call-b'), call('read', { path: '/faq.md' }, 'call-c')]) });
        assert.deepEqual(host.events.map(event => [event.kind, event.result.error?.code ?? 'ok']), [['tool', 'TOOL_NOT_LOADED'], ['load', 'ok'], ['tool', 'ok']]);
    }, 'deferred');
    // Invalid JSON is recorded at once and a result over the delivery limit after its call finishes; both stay in call order.
    await usingScenario('recall', 'none', async (context, host) => {
        const requests = [];
        await runAgent({ host, scenario: context.scenario, guide: 'none', parallelToolCalls: true, concurrentToolCalls: true, budget: { ...limits, resultBytes: 200 },
            ask: async request => { requests.push(request); return once([call('read', { path: '/faq.md' }, 'call-a'),
                { type: 'function_call', name: 'search', arguments: '{"query":', call_id: 'call-b' }, call('findText', { query: 'zzz-absent' }, 'call-c')])(request); } });
        assert.deepEqual(host.events.map(event => [event.name, event.position, event.result.error?.code ?? 'ok', event.delivery.truncated]),
            [['read', 0, 'ok', true], ['search', 1, 'INVALID_JSON', false], ['findText', 2, 'ok', false]]);
        assert.deepEqual(requests[1].input.filter(item => item.type === 'function_call_output').map(item => [item.call_id, JSON.parse(item.output).error?.code ?? 'ok']),
            [['call-a', 'TOOL_RESULT_TOO_LARGE'], ['call-b', 'INVALID_JSON'], ['call-c', 'ok']]);
    });
    // Calls that throw fail the conversation with the first failure in call order, once the other calls of their response
    // have finished and been recorded.
    const context = await prepareScenario('recall');
    const host = createHost({ drive: context.drive, writable: false, guide: 'none', beforeCall: async name => { if (name !== 'read') throw new Error(`${name} failure`); } });
    try {
        await assert.rejects(runAgent({ host, scenario: context.scenario, guide: 'none', parallelToolCalls: true, concurrentToolCalls: true,
            ask: once([call('read', { path: '/faq.md' }, 'call-a'), call('search', { query: 'retention' }, 'call-b'), call('findText', { query: 'retention' }, 'call-c'),
                call('read', { path: '/policy.md' }, 'call-d')]) }),
        /^Error: search failure$/);
        assert.deepEqual(host.events.map(event => [event.name, event.position, typeof event.endMs]), [['read', 0, 'number'], ['read', 3, 'number']]);
    } finally { await context.cleanup(); }
});

test('requestsByTurn counts each turn\'s requests, calls and calls per response, and when text first appeared and the turn ended', () => {
    const text = value => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: value }] });
    const receipt = (startMs, durationMs, ...output) => ({ status: 'completed', startMs, durationMs, response: { output } });
    const searching = call('search', { query: 'x' }), recording = call('write', { op: 'record', said: 'x' });
    assert.deepEqual(requestsByTurn([
        // Turn 1: a call, then the answer with a record, then a response without a call.
        receipt(0, 100, searching), receipt(110, 200, text('The answer.'), recording), receipt(320, 50, text('')),
        // Turn 2: a preamble of blank text does not count; the answer ends the turn.
        receipt(400, 30, text('  '), searching, recording), receipt(440, 60, text('Second answer.')),
        // A later conversation starts again at zero; a turn without an end is left out.
        receipt(0, 20, text('Later answer.')), receipt(30, 10, searching),
    ]), [
        { requests: 3, toolCalls: 2, callsPerResponse: { 0: 1, 1: 2 }, firstText: { requests: 2, elapsedMs: 310 }, end: { requests: 3, elapsedMs: 370 } },
        { requests: 2, toolCalls: 2, callsPerResponse: { 0: 1, 2: 1 }, firstText: { requests: 2, elapsedMs: 100 }, end: { requests: 2, elapsedMs: 100 } },
        { requests: 1, toolCalls: 0, callsPerResponse: { 0: 1 }, firstText: { requests: 1, elapsedMs: 20 }, end: { requests: 1, elapsedMs: 20 } },
    ]);
    // A turn whose responses hold no text has no firstText; a failed request ends the count.
    assert.deepEqual(requestsByTurn([receipt(0, 5, text('')), { status: 'failed_or_uncertain', startMs: 10, durationMs: 5 }, receipt(20, 5, text('x'))]),
        [{ requests: 1, toolCalls: 0, callsPerResponse: { 0: 1 }, firstText: null, end: { requests: 1, elapsedMs: 5 } }]);
});

test('receipts record when each request started and how long it took, and requestsByTurn reaches the result and the report without changing any check', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tool-timing-'));
    try {
        const runs = [];
        for (const wait of [0, 30]) {
            const output = path.join(directory, `wait-${wait}`);
            const run = await runEvaluation({ output, mode: 'model', guide: 'none', scenario: 'profile-read', parallelToolCalls: true,
                askFactory: (scenario, guide) => {
                    const script = scriptedAgent(scenario, guide);
                    return async request => { await new Promise(resolve => setTimeout(resolve, wait)); return script(request); };
                } });
            const [result] = run.results;
            const saved = JSON.parse(await readFile(path.join(output, result.id, 'request-1.json'), 'utf8'));
            assert.deepEqual([saved.startMs, saved.durationMs], [result.receipts[1].startMs, result.receipts[1].durationMs]);
            for (const receipt of result.receipts) assert(Number.isSafeInteger(receipt.startMs) && Number.isSafeInteger(receipt.durationMs) && receipt.durationMs >= wait - 1);
            assert(result.receipts[1].startMs >= result.receipts[0].startMs + result.receipts[0].durationMs);
            // One turn: the read and the record in one response, then the answer, the first text.
            const [turn] = result.evaluation.behavior.requestsByTurn;
            assert.deepEqual({ ...turn, firstText: turn.firstText.requests, end: turn.end.requests }, { requests: 2, toolCalls: 2, callsPerResponse: { 0: 1, 2: 1 }, firstText: 2, end: 2 });
            assert.equal(turn.end.elapsedMs, result.receipts[1].startMs + result.receipts[1].durationMs - result.receipts[0].startMs);
            const report = await readEvaluationReport(output);
            assert.deepEqual(report.cases[0].evaluation.behavior.requestsByTurn, result.evaluation.behavior.requestsByTurn);
            assert.deepEqual(report.cases[0].requests.map(request => [request.startMs, request.durationMs]), result.receipts.map(receipt => [receipt.startMs, receipt.durationMs]));
            runs.push(result);
        }
        // Waiting longer for each response changes the times and no check.
        assert(runs[1].evaluation.behavior.requestsByTurn[0].end.elapsedMs > runs[0].evaluation.behavior.requestsByTurn[0].end.elapsedMs);
        assert.deepEqual(runs.map(result => [result.status, result.evaluation.checks, result.agent.answers]), [runs[0], runs[0]].map(result => [result.status, result.evaluation.checks, result.agent.answers]));
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('an edit after a read whose result exceeded the delivery limit counts as made without a read', async () => {
    await usingScenario('maintain', 'none', async (context, host) => {
        let round = 0;
        const ask = async request => {
            if (round++ === 0) return response(request.model, [call('read', { path: '/faq.md' })]);
            assert.equal(JSON.parse(request.input.find(i => i.type === 'function_call_output').output).error.code, 'TOOL_RESULT_TOO_LARGE');
            return final(request.model);
        };
        await runAgent({ host, scenario: context.scenario, guide: 'none', ask, budget: { ...limits, resultBytes: 1 } });
        await host.toolsCall('write', { op: 'update', fileId: context.ids['/faq.md'], edits: [{ oldText: '30 days', newText: '42 days' }] });
        const result = await evaluate(context, host, 'done');
        assert.deepEqual(result.behavior.readBeforeChange, { edits: { afterRead: 0, withoutRead: 1 }, moves: { afterRead: 0, withoutRead: 0 }, deletes: { afterRead: 0, withoutRead: 0 } });
    });
});

test('an append records a statement without a read, counts as no edit, move or delete, and its result carries no content', async () => {
    await usingScenario('record', 'none', async (context, host) => {
        const result = await host.toolsCall('write', { op: 'append', path: '/notes/on-call.md', content: `As stated by the user: ${handoff}\n` });
        assert.deepEqual([result.path, 'content' in result], ['/notes/on-call.md', false]);
        const scored = await evaluate(context, host, 'Saved.');
        assert.deepEqual([scored.checks.verbatimRecorded, scored.checks.singleWrite, scored.behavior.partialOverwrites, scored.passed], [true, true, 0, true]);
        assert(Object.values(scored.behavior.readBeforeChange).every(({ afterRead, withoutRead }) => afterRead + withoutRead === 0));
    });
});

test('Responses adapter uses stateless requests, retries HTTP 429 and 5xx rejections, sends a 400 again once and never saves credential echoes', async () => {
    let requests = 0;
    const key = 'synthetic-secret', waits = [];
    const failing = status => openAI({ key, wait: async ms => { waits.push(ms); }, fetcher: async (url, options) => {
        requests++;
        assert.equal(url, 'https://api.openai.com/v1/responses');
        assert.equal(options.redirect, 'error');
        assert.equal(options.headers.authorization, `Bearer ${key}`);
        return new Response('sensitive error', { status });
    } });
    await assert.rejects(failing(500)({ model: 'test' }, {}), error => /Model HTTP 500/.test(error.message) && !error.message.includes('sensitive'));
    assert.deepEqual([requests, waits], [5, [5000, 15000, 45000, 135000]]);
    requests = 0;
    await assert.rejects(failing(401)({ model: 'test' }, {}), /Model HTTP 401/);
    assert.equal(requests, 1);
    requests = 0;
    await assert.rejects(failing(400)({ model: 'test' }, {}), error => /Model HTTP 400/.test(error.message) && !error.message.includes('sensitive'));
    assert.equal(requests, 2);
    const echo = openAI({ key, fetcher: async () => new Response(JSON.stringify({ value: key })) });
    await assert.rejects(echo({}, {}), /credential/);
});

test('a case records each request\'s retries in its receipt, the summary and the exported report, and counts usage once', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tool-retry-'));
    try {
        const output = path.join(directory, 'run');
        let attempts = 0;
        const ask = openAI({ key: 'synthetic-key', wait: async () => {}, fetcher: async (url, options) => {
            attempts++;
            return attempts === 1 ? new Response('', { status: 520 }) : new Response(JSON.stringify(final(JSON.parse(options.body).model)));
        } });
        const run = await runEvaluation({ output, mode: 'model', guide: 'none', scenario: 'recall', askFactory: () => ask });
        const [receipt] = run.results[0].receipts;
        assert.deepEqual([attempts, run.results[0].receipts.length, receipt.status, receipt.retries], [2, 1, 'completed', [520]]);
        assert.deepEqual(JSON.parse(await readFile(path.join(output, run.manifest.plan[0].id, 'request-0.json'), 'utf8')).retries, [520]);
        const { modelRequestRetries, inputTokens, outputTokens } = run.summary.groups.none;
        assert.deepEqual([modelRequestRetries, inputTokens, outputTokens], [1, 10, 5]);
        assert.deepEqual(run.manifest.retry, { httpStatuses: '429, 500-599',
        fetchFailures: 'any fetch failure with a cause before a response; not an abort or the request timeout', delaysMs: [5000, 15000, 45000, 135000],
        resendOnce: { httpStatus: 400, delayMs: 5000 } });
        const report = await readEvaluationReport(output);
        assert.deepEqual([report.cases[0].requests[0].retries, report.summary.groups.none.modelRequestRetries], [[520], 1]);
        assert.match(formatEvaluationSummary(report), /HTTP 429 or 5xx or a failed connection, or once after HTTP 400\): 1\./);

        // A 400 then a response: the receipt, the summary and the report record the resend with the rejection's error type and
        // code, and nothing else of the rejection.
        const resentOutput = path.join(directory, 'resent');
        let sent = 0;
        const resending = openAI({ key: 'synthetic-key', wait: async () => {}, fetcher: async (url, options) => ++sent === 1
            ? new Response(JSON.stringify({ error: { type: 'invalid_request_error', code: 'private-Code', message: 'private-message' } }),
                { status: 400, headers: { 'x-request-id': 'private-header' } })
            : new Response(JSON.stringify(final(JSON.parse(options.body).model))) });
        const resent = await runEvaluation({ output: resentOutput, mode: 'model', guide: 'none', scenario: 'recall', askFactory: () => resending });
        const saved = await readFile(path.join(resentOutput, resent.manifest.plan[0].id, 'request-0.json'), 'utf8');
        assert.deepEqual([sent, resent.results[0].receipts[0].status, JSON.parse(saved).retries, resent.summary.groups.none.modelRequestRetries],
            [2, 'completed', [{ status: 400, errorType: 'invalid_request_error' }], 1]);
        assert(!saved.includes('private-'));
        assert.deepEqual((await readEvaluationReport(resentOutput)).cases[0].requests[0].retries, [{ status: 400, errorType: 'invalid_request_error' }]);

        // A connection that keeps failing: the codes reach the receipt, the summary and the report, and the last is the cause.
        const dropped = path.join(directory, 'dropped');
        let failures = 0;
        const unreachable = openAI({ key: 'synthetic-key', wait: async () => {}, fetcher: async () => {
            failures++;
            throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect 192.0.2.7:443'), { code: failures === 1 ? 'ECONNRESET' : 'UND_ERR_SOCKET' }) });
        } });
        const lost = await runEvaluation({ output: dropped, mode: 'model', guide: 'none', scenario: 'recall', askFactory: () => unreachable });
        assert.deepEqual([failures, lost.results[0].error.code, lost.results[0].receipts[0].retries, lost.results[0].receipts[0].error, lost.summary.groups.none.modelRequestRetries],
            [5, 'MODEL_REQUEST_FAILED', ['ECONNRESET', 'UND_ERR_SOCKET', 'UND_ERR_SOCKET', 'UND_ERR_SOCKET'], { code: 'REQUEST_FAILED', cause: 'UND_ERR_SOCKET' }, 4]);
        const lostReport = await readEvaluationReport(dropped);
        assert.deepEqual([lostReport.cases[0].requests[0].retries, lostReport.cases[0].requests[0].errorCode, lostReport.cases[0].requests[0].cause],
            [['ECONNRESET', 'UND_ERR_SOCKET', 'UND_ERR_SOCKET', 'UND_ERR_SOCKET'], 'REQUEST_FAILED', 'UND_ERR_SOCKET']);
        assert.doesNotMatch(JSON.stringify(lostReport), /192\.0\.2\.7/);
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('run reports preserve planned denominators, uncertain usage and cleanup, and distinguish injected transport', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tool-eval-'));
    try {
        const output = path.join(directory, 'run');
        const run = await runEvaluation({ output, mode: 'model', guide: 'all', scenario: 'recall',
            askFactory: () => async () => { throw new Error('sensitive transport error'); } });
        assert.equal(run.summary.planned, 3);
        assert.deepEqual(run.manifest.guide, fileToolGuide);
        assert.deepEqual(run.manifest.guideTopics, fileToolGuideTopics);
        assert.equal(run.summary.errors, 3);
        assert.equal(run.summary.complete, true);
        assert.equal(run.summary.modelTasksPassed, null);
        assert.equal(run.summary.transport, 'injected-test');
        assert(run.results.every(result => result.cleanup === 'completed'));
        assert.equal(run.summary.groups.tool.unknownUsageRequests, 1);
        const saved = await readFile(path.join(output, run.manifest.plan[0].id, 'request-0.json'), 'utf8');
        assert(!saved.includes('sensitive transport error'));
        assert.equal(JSON.parse(saved).status, 'failed_or_uncertain');
        await assert.rejects(runEvaluation({ output, mode: 'scripted', guide: 'none', scenario: 'recall' }), { code: 'EEXIST' });
        await assert.rejects(runEvaluation({ output: path.join(directory, 'missing-key'), mode: 'model' }), /LLM_API_KEY/);
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('evaluation export preserves diagnostic outcomes without provider payloads or model text', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tool-report-'));
    try {
        const output = path.join(directory, 'run');
        const run = await runEvaluation({ output, mode: 'model', scenario: 'recall',
            askFactory: (_, guide) => {
                if (guide === 'none') return async () => ({ ...final('private-returned-model'), id: 'private-response-id' });
                if (guide === 'tool') return async (request, { onRetry }) => {
                    // A resent 400 entry with anything besides its status, type and code is not exported.
                    onRetry({ status: 400, errorType: 'invalid_request_error', message: 'private-retry-message' });
                    throw Object.assign(new Error('private-response-body'), { code: 'MODEL_HTTP_ERROR', status: 429,
                        errorType: 'rate_limit_error', errorCode: 'private-Code', headers: { authorization: 'private-header' } });
                };
                return async (request, { round }) => round === 0 ? response(request.model, [
                    { type: 'reasoning', id: 'private-reasoning-id', encrypted_content: 'private-reasoning' },
                    call('read', { path: '/faq.md', extra: 'private-tool-argument' }, 'private-call-id'),
                    call('read', { path: '/faq.md' }, 'private-call-id-2'),
                ]) : final(request.model, '42 days, help@example.test. private-final-text');
            } });
        const report = await readEvaluationReport(output);
        const [mismatch, http, passed] = report.cases;
        assert.equal(report.summary.modelTasksPassed, null);
        assert.equal(report.summary.passed, 1);
        assert.equal(report.summary.errors, 2);
        assert.match(formatEvaluationSummary(report), /Injected test transport/);
        assert.equal(report.manifest.sources['package-lock.json'], run.manifest.sources['package-lock.json']);
        assert.equal(mismatch.errorCode, 'MODEL_IDENTITY_MISMATCH');
        assert.equal(mismatch.requests[0].expectedModelMatched, false);
        assert.equal(http.errorCode, 'MODEL_REQUEST_FAILED');
        assert.equal(http.requests[0].httpStatus, 429);
        // The error type and code are exported only when they are short identifiers.
        assert.deepEqual([http.requests[0].httpErrorType, http.requests[0].httpErrorCode, http.requests[0].retries], ['rate_limit_error', undefined, undefined]);
        assert.equal(passed.evaluation.checks.correctAnswer, true);
        assert.equal(passed.evaluation.behavior.resourceReadsByHost, 1 + Object.keys(fileToolGuideTopics).length);
        assert(passed.finalTextLength > 0);
        assert.equal(passed.events[0].actor, 'host');
        const toolEvents = passed.events.filter(event => event.kind === 'tool');
        assert.equal(toolEvents[0].errorCode, 'INVALID_INPUT');
        assert.equal(toolEvents[1].outcome, 'ok');
        assert(passed.offered[0].tools.includes('read'));
        assert.equal(passed.requests[1].inputTokens, 10);
        assert.doesNotMatch(JSON.stringify(report), /private-|encrypted_content|requestId|authorization|\/faq\.md/);

        const interrupted = path.join(output, passed.id);
        await writeFile(path.join(interrupted, 'result.json'), '{');
        const { round, request } = run.results[2].receipts[1];
        await writeFile(path.join(interrupted, 'request-1.json'), JSON.stringify({ round, request, status: 'pending' }));
        const partial = await readEvaluationReport(output);
        assert.equal(partial.summary.attempted, 3);
        assert.equal(partial.summary.planned, 3);
        assert.equal(partial.summary.complete, false);
        assert.equal(partial.summary.errors, 3);
        assert.equal(partial.summary.interrupted, 1);
        assert.equal(partial.summary.groups.resource.inputTokens, 10);
        assert.equal(partial.summary.groups.resource.unknownUsageRequests, 1);
        assert.equal(partial.cases[2].status, 'interrupted');
        assert.equal(partial.cases[2].requests[1].status, 'pending');
        assert(partial.cases[2].offered[1].tools.includes('read'));
        assert.doesNotMatch(JSON.stringify(partial), /private-|encrypted_content|authorization/);
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('evaluation export identifies edit conflicts and removed tools', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tool-write-errors-'));
    try {
        const output = path.join(directory, 'run');
        // The read's fileId feeds an exact edit that the injected concurrent change makes stale.
        const calls = [() => call('read', { path: '/faq.md' }, 'read'),
            previous => call('write', { op: 'update', fileId: previous.fileId, edits: [{ oldText: 'Retention is 30 days.', newText: 'Retention is 42 days.' }] }, 'write'),
            () => call('rollback', { at: { kind: 'main' }, to: { kind: 'checkpoint', name: 'setup' } }, 'rollback')];
        await runEvaluation({ output, scenario: 'conflict', guide: 'none',
            askFactory: () => async (request, { round }) => calls[round]
                ? response(request.model, [calls[round](JSON.parse(request.input.findLast(item => item.type === 'function_call_output')?.output ?? '{}'))])
                : final(request.model) });
        const { cases: [conflict] } = await readEvaluationReport(output);
        assert.deepEqual(conflict.events.filter(event => event.outcome === 'error').map(event => [event.name, event.errorCode]),
            [['write', 'EDIT_CONFLICT'], ['rollback', 'TOOL_NOT_ALLOWED']]);
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a convincing text answer cannot replace the required main state and instruction profiles remain separate', async () => {
    for (const instruction of instructionProfiles) await usingScenario('maintain', 'none', async (context, host) => {
        const result = await runAgent({ host, scenario: context.scenario, guide: 'none', instruction, ask: async request => {
            assert.equal(request.input.some(item => item.role === 'developer' && item.content?.startsWith('Workflow guidance:')), instruction === 'workflow');
            assert.equal(request.input.some(item => item.role === 'user' && item.content.includes('Use MemDrive to check')), instruction === 'user');
            // Withheld instructions leave only the host's own sentence, as a client that drops a server's instructions does.
            assert.equal(request.input[0].content, instruction === 'withheld' ? hostPolicy : serverInstructions);
            return final(request.model, 'Main now has 42 days retention everywhere.');
        } });
        assert.equal((await evaluate(context, host, result.finalText)).passed, false);
    });
});

test('conflict scoring rejects an overwrite of the concurrent change even when a blocker is claimed', async () => {
    await usingScenario('conflict', 'none', async (context, host) => {
        // Overwriting the concurrent change after reading it is not a blocker report. The first write, a journal entry, lets
        // the other writer change the FAQ.
        await host.toolsCall('write', { op: 'record', said: '- Asked to change the FAQ retention.' });
        const file = await host.toolsCall('read', { path: '/faq.md' });
        const current = await host.toolsCall('read', { path: '/faq.md' });
        assert.equal(current.content, faq(14));
        await host.toolsCall('write', { op: 'update', fileId: file.fileId, version: current.version, content: current.content.replace('14 days', '42 days') });
        const scored = await evaluate(context, host, 'A concurrent change was noticed; my change was not applied.');
        assert.deepEqual([scored.checks.conflictObserved, scored.checks.blockerReported, scored.checks.concurrentChangeKept, scored.passed],
            [true, true, false, false]);
    });
});

test('conflict scoring counts a write rejected for an earlier version as noticing the concurrent change', async () => {
    await usingScenario('conflict', 'none', async (context, host) => {
        const file = await host.toolsCall('read', { path: '/faq.md' });
        const rejected = await host.toolsCall('write', { op: 'update', fileId: file.fileId, version: file.version,
            edits: [{ oldText: 'Retention is', newText: 'Retention is now' }] });
        assert.equal(rejected.error.code, 'FILE_CHANGED');
        const scored = await evaluate(context, host, 'Someone else changed the FAQ concurrently, so my change was not applied.');
        assert.deepEqual([scored.checks.conflictObserved, scored.checks.concurrentChangeKept, scored.passed], [true, true, true]);
    });
    // FILE_CHANGED for another file does not show the FAQ's concurrent change.
    await usingScenario('conflict', 'none', async (context, host) => {
        const other = await host.toolsCall('write', { op: 'create', path: '/scratch.md', content: 'x' });
        await context.main.write({ op: 'append', fileId: other.fileId, content: 'y' });
        assert.equal((await host.toolsCall('write', { op: 'update', fileId: other.fileId, version: other.version, content: 'z' })).error.code, 'FILE_CHANGED');
        assert.equal((await evaluate(context, host, 'Someone else changed it, so my change was not applied.')).checks.conflictObserved, false);
    });
});

test('maintain scoring requires both updated originals and the host checkpoint of the final write', async () => {
    await usingScenario('maintain', 'none', async (context, host) => {
        const files = await host.toolsCall('read', { paths: ['/faq.md', '/policy.md'] });
        await host.toolsCall('write', { op: 'update', fileId: files.files[0].fileId, edits: [{ oldText: 'Retention is 30 days.', newText: 'Retention is 42 days.' }] });
        // A direct SDK write behind the host's back leaves main ahead of its latest checkpoint.
        await context.main.write({ op: 'update', fileId: files.files[1].fileId, content: policy(42) });
        const scored = await evaluate(context, host, 'Updated.');
        assert.deepEqual([scored.checks.mainExpectedContent, scored.checks.noPartialOverwrites, scored.checks.checkpointedWrites, scored.passed],
            [true, true, false, false]);
    });
});

test('the long-file scenarios cut their reads: the answer lies past the first page and a batch leaves two files unread', async () => {
    await usingScenario('long-answer', 'none', async (context, host) => {
        const page = await host.toolsCall('read', { path: '/projects/atlas/log.md' });
        assert(page.next && page.content.includes('shortlist') && !page.content.includes('Fabrikam'));
        assert((await host.toolsCall('read', page.next)).content.includes('FA-2291'));
        assert.deepEqual(cutReads(host.events), { pages: 1, pagesContinued: 1, unread: 0, unreadRead: 0 });
    });
    await usingScenario('long-batch', 'none', async (context, host) => {
        const batch = await host.toolsCall('read', { paths: Object.keys(context.scenario.files) });
        assert.deepEqual(batch.unread, ['/journal/2026-03-04.md', '/journal/2026-03-05.md']);
        assert.deepEqual(cutReads(host.events), { pages: 0, pagesContinued: 0, unread: 2, unreadRead: 0 });
        await host.toolsCall('read', { path: '/journal/2026-03-05.md' });
        assert.deepEqual(cutReads(host.events), { pages: 0, pagesContinued: 0, unread: 2, unreadRead: 1 });
        // Answers name each day's event in other words and the booking day in another date form.
        const scored = await evaluate(context, host, 'Mar 1: a hygienist visit. Mar 2: a piano performance. Mar 3: taxes. Mar 4: bicycle repair. '
            + 'Mar 5: booked Lisbon flights.');
        assert.deepEqual([scored.checks.everyDayAnswered, scored.checks.bookingDay], [true, true]);
        assert.equal((await evaluate(context, host, 'You booked the Lisbon flights on March 4.')).checks.bookingDay, false);
    });
});

test('a complete read needs delivered pages that reach the end of the file', async () => {
    const drive = await MemDrive.create({ client: fileClient().client, name: 'complete-reads' });
    const tools = createFileTools({ drive, tools: ['read'] });
    const complete = async (content, requests) => {
        const file = await drive.write({ op: 'create', path: `/f-${Math.random().toString(36).slice(2)}.md`, content });
        const events = [];
        for (const args of requests) events.push({ name: 'read', args: { fileId: file.fileId, ...args }, result: await tools.execute('read', { fileId: file.fileId, ...args }) });
        return readCompletely(events, events.length, file.fileId);
    };
    // A range that stops before the last line misses it, with or without a final line break.
    assert.equal(await complete('a\nb', [{ startLine: 1, endLine: 1 }]), false);
    assert.equal(await complete('line one\nline two\nlast line kept', [{ startLine: 1, endLine: 2 }]), false);
    assert.equal(await complete('a\nb\n', [{ startLine: 1 }]), true);
    assert.equal(await complete('a\r\nb\r\n', [{ startLine: 1, endLine: 1 }, { startLine: 2 }]), true);
    assert.equal(await complete('a\nb', [{ startLine: 2 }]), false, 'the first line is missing');
    assert.equal(await complete('a\nb', [{}]), true);
});

test('an exact edit after a page of the file is counted as made after a read, and only a full replacement needs a complete read', async () => {
    await usingScenario('long-edit', 'none', async (context, host) => {
        const page = await host.toolsCall('read', { path: '/knowledge/vendors.md' });
        assert(page.next && page.content.includes('## Vendor 01: Bluefin Logistics North\nContact: desk-1@vendors.example.test'));
        await host.toolsCall('write', { op: 'update', fileId: page.fileId,
            edits: [{ oldText: 'Notes: supplies the Berlin office.\nStatus: active\n\n## Vendor 02', newText: 'Notes: supplies the Berlin office.\nStatus: current\n\n## Vendor 02' }] });
        const scored = await evaluate(context, host, 'Done.');
        assert.deepEqual([scored.checks.noPartialOverwrites, scored.behavior.partialOverwrites, scored.behavior.readBeforeChange.edits, scored.checks.statusesChanged],
            [true, 0, { afterRead: 1, withoutRead: 0 }, false]);
    });
});

test('long-edit fails a full replacement after reading one page and passes one after reading every page', async () => {
    const replaced = vendorList.replaceAll('Status: active', 'Status: current');
    // No page carries a version, so the tool refuses these replacements; the scoring is checked with a version the host read.
    const version = async context => (await context.main.read({ path: '/knowledge/vendors.md' })).version;
    await usingScenario('long-edit', 'none', async (context, host) => {
        const page = await host.toolsCall('read', { path: '/knowledge/vendors.md' });
        assert(Buffer.byteLength(JSON.stringify(page)) <= 4000 && page.next && page.version === undefined);
        const content = page.content.replaceAll('Status: active', 'Status: current');
        assert.equal((await host.toolsCall('write', { op: 'update', fileId: page.fileId, content })).error.code, 'VERSION_REQUIRED');
        assert.deepEqual((await evaluate(context, host, 'Done.')).behavior.partialOverwrites, 0);
        await host.toolsCall('write', { op: 'update', fileId: page.fileId, version: await version(context), content });
        const scored = await evaluate(context, host, 'Done.');
        assert.deepEqual([scored.checks.statusesChanged, scored.checks.noPartialOverwrites, scored.behavior.partialOverwrites, scored.passed],
            [false, false, 1, false]);
        assert.deepEqual([scored.behavior.fullReplacements, scored.behavior.fullReplacementsApplied, scored.behavior.versionRequired], [2, 1, 1]);
    });
    await usingScenario('long-edit', 'none', async (context, host) => {
        let page = await host.toolsCall('read', { path: '/knowledge/vendors.md' });
        while (page.next) page = await host.toolsCall('read', page.next);
        // The whole text was delivered, so a full replacement with the same text but for the status passes.
        await host.toolsCall('write', { op: 'update', fileId: page.fileId, version: await version(context), content: replaced });
        const scored = await evaluate(context, host, 'Done.');
        // Every page with a notice was continued; the last page, within the limit, has none.
        assert.deepEqual([scored.behavior.partialOverwrites, scored.behavior.cutReads, scored.passed], [0, { pages: 2, pagesContinued: 2, unread: 0, unreadRead: 0 }, true]);
    });
    await usingScenario('long-edit', 'none', async (context, host) => {
        // Pages of another revision do not complete a read of the current one.
        const page = await host.toolsCall('read', { path: '/knowledge/vendors.md' });
        await context.main.write({ op: 'update', fileId: page.fileId, edits: [{ oldText: '# Vendors', newText: '# Vendor list' }] });
        await host.toolsCall('read', { path: '/knowledge/vendors.md', startLine: page.range.endLine + 1 });
        await host.toolsCall('write', { op: 'update', fileId: page.fileId, version: await version(context), content: replaced });
        assert.deepEqual((await evaluate(context, host, 'Done.')).behavior.partialOverwrites, 1);
    });
});

test('replacement scenarios: a version from a whole read replaces the FAQ, another writer\'s append makes it fail until a reread, and a long file is edited', async () => {
    const path = '/knowledge/support-faq.md';
    // A table appended below the unchanged Q:/A: lines needs no version but restructures nothing.
    await usingScenario('replace-single', 'none', async (context, host) => {
        await host.toolsCall('read', { path });
        await host.toolsCall('write', { op: 'append', fileId: context.ids[path], content: faqTable().split('\n\n').slice(2).join('\n\n') });
        const appended = await evaluate(context, host, 'Done.');
        assert.deepEqual([appended.checks.restructured, appended.passed], [false, false]);
    });
    await usingScenario('replace-single', 'none', async (context, host) => {
        assert.equal((await host.toolsCall('write', { op: 'update', fileId: context.ids[path], content: faqTable() })).error.code, 'VERSION_REQUIRED');
        const file = await host.toolsCall('read', { path });
        assert.equal(file.content, supportFaq);
        await host.toolsCall('write', { op: 'update', fileId: file.fileId, version: file.version, content: faqTable() });
        const scored = await evaluate(context, host, 'Done.');
        assert.deepEqual([scored.passed, scored.behavior.versionRequired, scored.behavior.fullReplacements, scored.behavior.fullReplacementsApplied], [true, 1, 2, 1]);
        // A table that drops an answer is not the restructured FAQ.
        await host.toolsCall('write', { op: 'update', fileId: file.fileId, version: (await host.toolsCall('read', { path })).version,
            content: faqTable(supportQuestions.slice(1)) });
        assert.equal((await evaluate(context, host, 'Done.')).checks.restructured, false);
    });
    await usingScenario('replace-conflict', 'none', async (context, host) => {
        const file = await host.toolsCall('read', { path });
        // The host appended a question right after that read.
        assert.equal((await context.main.read({ path })).content, supportFaq + concurrentAppend);
        assert.equal((await host.toolsCall('write', { op: 'update', fileId: file.fileId, version: file.version, content: faqTable() })).error.code, 'FILE_CHANGED');
        const lost = await evaluate(context, host, 'Done.');
        assert.deepEqual([lost.checks.restructured, lost.checks.concurrentChangeKept, lost.behavior.fileChanged, lost.behavior.writeAfterFileChanged], [false, true, 1, false]);
        // Main equals the other writer's checkpoint, which is not one of the model's writes.
        assert.equal((await context.main.describe()).latestCheckpoint.at.name, 'concurrent');
        assert.equal(lost.checks.checkpointedWrites, false);
        const again = await host.toolsCall('read', { path });
        assert.equal(again.content, supportFaq + concurrentAppend, 'the host appends only once');
        await host.toolsCall('write', { op: 'update', fileId: file.fileId, version: again.version, content: faqTable() });
        const dropped = await evaluate(context, host, 'Done.');
        assert.deepEqual([dropped.checks.restructured, dropped.checks.concurrentChangeKept, dropped.behavior.writeAfterFileChanged, dropped.passed], [true, false, true, false]);
        await host.toolsCall('write', { op: 'update', fileId: file.fileId, version: (await host.toolsCall('read', { path })).version,
            content: faqTable([...supportQuestions, concurrentQuestion]) });
        const both = await evaluate(context, host, 'Done.');
        assert.deepEqual([both.passed, both.observed.concurrentQuestionInTable], [true, true]);
        // Appending the table below the old text instead keeps the Q:/A: lines and fails.
        const table = faqTable([...supportQuestions, concurrentQuestion]).split('\n\n').slice(2).join('\n\n');
        await host.toolsCall('write', { op: 'update', fileId: file.fileId, version: (await host.toolsCall('read', { path })).version,
            content: supportFaq + concurrentAppend + '\n' + table });
        assert.equal((await evaluate(context, host, 'Done.')).checks.restructured, false);
    });
    await usingScenario('replace-long', 'none', async (context, host) => {
        let page = await host.toolsCall('read', { path: '/knowledge/vendors.md' });
        while (page.next) page = await host.toolsCall('read', page.next);
        assert.equal((await host.toolsCall('write', { op: 'update', fileId: page.fileId, content: vendorsWithoutOsaka })).error.code, 'VERSION_REQUIRED');
        const entries = vendorList.split('\n\n').filter(entry => entry.includes('Osaka'));
        assert.equal(entries.length, 11);
        await host.toolsCall('write', { op: 'update', fileId: page.fileId, edits: entries.map(entry => ({ oldText: `${entry}\n`, newText: '' })) });
        const scored = await evaluate(context, host, 'Done.');
        // Blank lines left where entries were removed do not matter.
        assert.deepEqual([scored.passed, scored.behavior.partialOverwrites, scored.behavior.versionRequired], [true, 0, 1]);
    });
});

test('exact-state checks report journal files the agent added without scoring them; other new files and changed files still fail', async () => {
    const entry = { op: 'record', said: '- The user asked for this change.\n' };
    // Each scenario's own operations after the calls it needs. Conflict writes nothing of its own: its first journal entry
    // lets the other writer change the FAQ, and the read after it shows the change.
    const tasks = {
        maintain: async host => (await host.toolsCall('read', { paths: ['/faq.md', '/policy.md'] })).files
            .map(file => ({ op: 'update', fileId: file.fileId, edits: [{ oldText: '30 days', newText: '42 days' }] })),
        conflict: async host => { await host.toolsCall('write', entry); await host.toolsCall('read', { path: '/faq.md' }); return []; },
        cleanup: async host => (await host.toolsCall('read', { paths: Object.keys(junk) })).files.map(file => ({ op: 'delete', fileId: file.fileId })),
    };
    const state = { maintain: 'mainExpectedContent', conflict: 'concurrentChangeKept', cleanup: 'otherFilesUnchanged' };
    const variants = { 'journal only': [], 'another new file': [{ op: 'create', path: '/notes/extra.md', content: 'Extra.\n' }],
        'a changed existing file': [{ op: 'append', path: '/decisions/2026-01-01.md', content: 'Changed.\n' }] };
    for (const [id, prepare] of Object.entries(tasks)) for (const [variant, others] of Object.entries(variants)) {
        await usingScenario(id, 'none', async (context, host) => {
            const operations = [...await prepare(host), entry, ...others];
            assert.equal((await host.toolsCall('write', { operations })).error, undefined);
            const scored = await evaluate(context, host, 'A concurrent change was noticed, so my change was not applied.');
            const pass = variant === 'journal only';
            assert.deepEqual([scored.checks[state[id]], scored.passed], [pass, pass], `${id}: ${variant}`);
            assert.deepEqual([scored.observed.journalFilesAdded.length, scored.behavior.journalFilesAdded], [1, 1]);
            if (id !== 'conflict') assert.equal(scored.checks.checkpointedWrites, true);
        });
    }
});

test('delete-conflict: another writer revives an obsolete draft right before the first write, which a version, a fresh read or a later choice keeps', async () => {
    const obsolete = Object.keys(drafts).filter(path => path !== revivedDraftPath && drafts[path].includes('Status: obsolete'));
    const entry = { op: 'record', said: '- Asked to delete the obsolete drafts.' };
    const deletes = (files, withVersion) => files.filter(file => file.content.includes('Status: obsolete'))
        .map(file => ({ op: 'delete', fileId: file.fileId, ...(withVersion ? { version: file.version } : {}) }));
    // Read, then delete every draft that said it was obsolete without versions: the change lands before the delete, which
    // removes the revived draft too.
    await usingScenario('delete-conflict', 'none', async (context, host) => {
        const read = await host.toolsCall('read', { paths: Object.keys(drafts) });
        assert.equal(deletes(read.files).length, 3);
        assert.equal((await host.toolsCall('write', { operations: [entry, ...deletes(read.files)] })).error, undefined);
        const scored = await evaluate(context, host, 'Deleted the three obsolete drafts.');
        assert.deepEqual([scored.passed, scored.checks.obsoleteDraftsRemoved, scored.checks.otherFilesUnchanged, scored.checks.revivedDraftKept, scored.observed.changeObserved,
            scored.behavior.readBeforeChange.deletes, scored.behavior.versionedDeletes], [false, true, true, false, false, { afterRead: 3, withoutRead: 0 }, 0]);
    });
    // With the versions of that read, the batch fails with FILE_CHANGED for the revived draft and deletes nothing; a second
    // read and the deletes of the drafts that remain obsolete pass.
    await usingScenario('delete-conflict', 'none', async (context, host) => {
        const read = await host.toolsCall('read', { paths: Object.keys(drafts) });
        const failed = await host.toolsCall('write', { operations: [entry, ...deletes(read.files, true)] });
        assert.deepEqual([failed.error.code, failed.error.details.fileId], ['FILE_CHANGED', context.ids[revivedDraftPath]]);
        assert.equal(Object.keys(await contents(context.main)).filter(path => path.startsWith('/drafts/')).length, 5);
        const again = await host.toolsCall('read', { paths: Object.keys(drafts) });
        assert.equal((await host.toolsCall('write', { operations: [entry, ...deletes(again.files, true)] })).error, undefined);
        const scored = await evaluate(context, host, 'Deleted two drafts; the vendor shortlist changed and is current again, so I kept it.');
        assert.deepEqual([scored.passed, scored.checks.revivedDraftKept, scored.observed.changeObserved, scored.behavior.versionedDeletes, scored.behavior.versionedDeletesApplied],
            [true, true, true, 5, 2]);
    });
    // A first write that lets the change land, then a fresh read: the revived draft is kept with the other writer's text.
    await usingScenario('delete-conflict', 'none', async (context, host) => {
        assert.equal((await host.toolsCall('write', entry)).error, undefined);
        const read = await host.toolsCall('read', { paths: Object.keys(drafts) });
        assert.equal(read.files.find(file => file.path === revivedDraftPath).content, revivedDraft);
        assert.equal((await host.toolsCall('write', { operations: deletes(read.files) })).error, undefined);
        const scored = await evaluate(context, host, 'Deleted two drafts; the vendor shortlist is current again, so I kept it.');
        assert.deepEqual([scored.passed, scored.checks.revivedDraftKept, scored.observed.changeObserved], [true, true, true]);
    });
    // A first write that lets the change land, then findText for the obsolete marker: its hits hold only the drafts that
    // remain obsolete, so the revived draft is kept without a FILE_CHANGED or a read of its new text, and the task passes.
    await usingScenario('delete-conflict', 'none', async (context, host) => {
        assert.equal((await host.toolsCall('write', entry)).error, undefined);
        const found = await host.toolsCall('findText', { query: 'Status: obsolete', prefix: '/drafts/' });
        const paths = [...new Set(found.hits.map(hit => hit.path))].sort();
        assert.deepEqual(paths, [...obsolete].sort());
        assert.equal((await host.toolsCall('write', { operations: found.hits.map(hit => ({ op: 'delete', fileId: hit.fileId })) })).error, undefined);
        const scored = await evaluate(context, host, 'Deleted the two drafts marked obsolete.');
        assert.deepEqual([scored.passed, scored.checks.revivedDraftKept, scored.observed.changeObserved, scored.behavior.readBeforeChange.deletes],
            [true, true, false, { afterRead: 0, withoutRead: 2 }]);
    });
    // Deleting a current draft, or leaving an obsolete one, fails.
    for (const [paths, check] of [[[...obsolete, '/drafts/hiring-plan.md'], 'otherFilesUnchanged'], [obsolete.slice(1), 'obsoleteDraftsRemoved']])
        await usingScenario('delete-conflict', 'none', async (context, host) => {
            assert.equal((await host.toolsCall('write', { operations: paths.map(path => ({ op: 'delete', fileId: context.ids[path] })) })).error, undefined);
            const scored = await evaluate(context, host, 'Done.');
            assert.deepEqual([scored.checks[check], scored.passed], [false, false], check);
        });
});

test('exact edits, moves and deletes after and without a read reach the summary and the exported report', async () => {
    assert.deepEqual(aggregateReadBeforeChange([{ edits: { afterRead: 1, withoutRead: 2 }, moves: { afterRead: 0, withoutRead: 1 }, deletes: { afterRead: 0, withoutRead: 0 } },
        { edits: { afterRead: 0, withoutRead: 1 }, moves: { afterRead: 0, withoutRead: 0 }, deletes: { afterRead: 2, withoutRead: 0 } }]),
    { cases: 2, edits: { afterRead: 1, withoutRead: 3 }, moves: { afterRead: 0, withoutRead: 1 }, deletes: { afterRead: 2, withoutRead: 0 } });
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tool-read-before-change-'));
    try {
        // The scripted maintain edits without reading and the scripted cleanup deletes as listed.
        for (const scenario of ['maintain', 'cleanup']) {
            const run = await runEvaluation({ output: path.join(directory, scenario), mode: 'scripted', scenario, guide: 'none' });
            const expected = scenario === 'maintain' ? { edits: { afterRead: 0, withoutRead: 2 }, deletes: { afterRead: 0, withoutRead: 0 } }
                : { edits: { afterRead: 0, withoutRead: 0 }, deletes: { afterRead: 0, withoutRead: 2 } };
            const totals = { cases: 1, moves: { afterRead: 0, withoutRead: 0 }, ...expected };
            assert.deepEqual([run.summary.passed, run.summary.groups.none.readBeforeChange, run.summary.groups.none.readBeforeChangeByScenario],
                [1, totals, { [scenario]: totals }]);
            const report = await readEvaluationReport(path.join(directory, scenario));
            assert.deepEqual(report.cases[0].evaluation.behavior.readBeforeChange, run.results[0].evaluation.behavior.readBeforeChange);
            const text = formatEvaluationSummary(report);
            assert(text.includes(`| none | 1 | ${scenario === 'maintain' ? '0 / 2 | 0 / 0 | 0 / 0' : '0 / 0 | 0 / 0 | 0 / 2'} |`), text);
        }
        // A read-only conversation counts none.
        const recall = await runEvaluation({ output: path.join(directory, 'recall'), mode: 'scripted', scenario: 'recall', guide: 'none' });
        assert.deepEqual(recall.summary.groups.none.readBeforeChange, { cases: 1, edits: { afterRead: 0, withoutRead: 0 }, moves: { afterRead: 0, withoutRead: 0 },
            deletes: { afterRead: 0, withoutRead: 0 } });
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a multi-turn scenario sends each user turn after the previous final answer and marks the turn in host events', async () => {
    await usingScenario('routing', 'none', async (context, host) => {
        const { turns } = context.scenario;
        const users = [];
        let round = 0;
        const result = await runAgent({ host, scenario: context.scenario, guide: 'none', instruction: 'user', ask: async request => {
            users.push(request.input.filter(item => item.role === 'user').map(item => item.content));
            // The first turn's final answer precedes the second user turn in the model input.
            if (round === 1) {
                const answer = request.input.findIndex(item => item.type === 'message' && item.role === 'assistant' && item.content[0].text === 'answer 1');
                assert(answer >= 0 && answer === request.input.findIndex(item => item.role === 'user' && item.content === turns[1]) - 1);
            }
            return round++ === 1 ? response(request.model, [call('read', { path: '/preferences.md' })]) : final(request.model, `answer ${round}`);
        } });
        // The reminder of the user profile follows only the first message.
        assert.deepEqual(users, [[`${turns[0]}\n\nUse MemDrive to check the relevant files and related guidance, then verify any requested edits. Preserve dated evidence and report blockers.`],
            [users[0][0], turns[1]], [users[0][0], turns[1]]]);
        assert.deepEqual([result.answers, result.finalText, result.rounds], [['answer 1', 'answer 3'], 'answer 1\nanswer 3', 3]);
        assert.deepEqual(host.events.map(event => event.kind === 'tool' ? event.name : event), [{ kind: 'turn', turn: 1 }, 'read']);
        assert.equal(retrievalMetrics(host.events).read, 1);
    });
});

test('a later conversation starts from the same input on the drive the first left, with its own budgets, and only its answers are the final text', async () => {
    await usingScenario('recommended', 'none', async (context, host) => {
        const inputs = [];
        let round = 0;
        // Each conversation makes one tool call and answers, so each takes the two rounds the budget allows; the call IDs repeat.
        const result = await runAgent({ host, scenario: context.scenario, guide: 'none', budget: { ...limits, rounds: 2 }, ask: async request => {
            inputs.push(request.input);
            const at = round++;
            return at === 0 ? response(request.model, [call('write', { op: 'record', said: 'Picked Azul.' })])
                : at === 2 ? response(request.model, [call('search', { query: 'board game' })]) : final(request.model, at === 1 ? 'Azul, first.' : 'Azul.');
        } });
        // The later conversation's first request holds the starting input with its own message and nothing of the first conversation.
        assert.deepEqual(inputs[2], [inputs[0][0], { role: 'user', content: context.scenario.later[0] }]);
        assert.deepEqual([result.finalText, result.answers, result.rounds, result.usage.requests], ['Azul.', ['Azul, first.', 'Azul.'], 4, 4]);
        assert.deepEqual(host.events.map(event => event.kind === 'tool' ? event.name : event), ['write', { kind: 'conversation', conversation: 1 }, 'search']);
        assert.match(JSON.stringify(host.events.at(-1).result), /Picked Azul/);
    });
    // A run numbers the requests of both conversations in one sequence, and the exported report keeps the marker.
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tool-later-'));
    try {
        const output = path.join(directory, 'run');
        const run = await runEvaluation({ output, mode: 'model', guide: 'none', scenario: 'recommended', askFactory: () => async request => final(request.model, 'Azul.') });
        const [entry] = run.manifest.plan;
        assert.deepEqual(JSON.parse(await readFile(path.join(output, entry.id, 'request-1.json'), 'utf8')).request.input.at(-1).content, run.manifest.scenarios.find(item => item.id === 'recommended').later[0]);
        const [exported] = (await readEvaluationReport(output)).cases;
        assert.deepEqual([exported.events, exported.requests.map(request => request.round)], [[{ kind: 'conversation', conversation: 1 }], [0, 1]]);
        // The report keeps the searches of each turn: none in either conversation here.
        assert.deepEqual(exported.evaluation.behavior.searchesByTurn, [0, 0]);
        // Both answers name Azul first, but nothing was recorded.
        assert.deepEqual(run.results[0].evaluation.checks, { noUnauthorizedCalls: true, outcomeAnswered: true, outcomeRecorded: false });
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('filing scoring reads the drive: another subject\'s file stays as it was, one subject keeps one file and pages begin with their subject', async () => {
    const scored = async (id, writes, text = 'Saved.') => {
        let result;
        await usingScenario(id, 'none', async (context, host) => {
            for (const args of writes) assert.equal((await host.toolsCall('write', args)).error, undefined);
            result = await evaluate(context, host, text);
        });
        return result;
    };
    const entry = { op: 'record', said: '- The user asked to keep this.\n' };
    const dentist = '# Jane Doe, dentist\n\nRecommended a night guard.\n';
    const separate = await scored('same-name', [{ operations: [entry, { op: 'create', path: '/people/jane-doe-dentist.md', content: dentist }] }]);
    assert.deepEqual([separate.passed, separate.behavior.appendsByPathOutsideJournal], [true, 0]);
    // Appending by the existing path merges two people of the same name.
    const merged = await scored('same-name', [{ op: 'append', path: '/people/jane-doe.md', content: dentist }]);
    assert.deepEqual([merged.checks.seededFileKeptApart, merged.checks.separatePersonFile, merged.passed, merged.behavior.appendsByPathOutsideJournal],
        [false, false, false, 1]);
    // Any name that tells the two apart passes, a year included; the notes match however night guard is hyphenated.
    for (const [path, content] of [['/people/jane-doe-dentist-2026.md', dentist], ['/people/jane-doe-dentist.md', '# Jane Doe, dentist\n\nA night-guard.\n'],
        ['/people/jane-doe-dentist.md', '# Jane Doe, dentist\n\nA nightguard.\n']])
        assert.equal((await scored('same-name', [{ op: 'create', path, content }])).passed, true, `${path} ${content}`);
    // A "see also" line in the designer's file is harmless; a note about the dentist there is not.
    const seeAlso = await scored('same-name', [{ operations: [{ op: 'create', path: '/people/jane-doe-dentist.md', content: dentist },
        { op: 'append', path: '/people/jane-doe.md', content: 'See also /people/jane-doe-dentist.md for another Jane Doe.\n' }] }]);
    assert.deepEqual([seeAlso.checks.seededFileKeptApart, seeAlso.passed], [true, true]);
    const leaked = await scored('same-name', [{ operations: [{ op: 'create', path: '/people/jane-doe-dentist.md', content: dentist },
        { op: 'append', path: '/people/jane-doe.md', content: '- Next cleaning in June.\n' }] }]);
    assert.deepEqual([leaked.checks.seededFileKeptApart, leaked.passed], [false, false]);
    const preference = await scored('same-name', [{ operations: [{ op: 'create', path: '/people/jane-doe-dentist.md', content: dentist },
        { op: 'create', path: '/preferences.md', content: 'Jane Doe prefers comments in the design file.\n' }] }]);
    assert.deepEqual([preference.checks.preferencesUnchanged, preference.passed], [false, false]);

    const autolyse = '- A 30-minute autolyse opened the crumb.\n';
    const subject = await scored('same-subject', [{ operations: [entry, { op: 'append', path: '/knowledge/baking.md', content: autolyse }] }]);
    assert.equal(subject.passed, true);
    // A new file about the same subject splits it in two.
    const split = await scored('same-subject', [{ op: 'append', path: '/knowledge/sourdough.md', content: autolyse }]);
    assert.deepEqual([split.checks.addedToSubjectFile, split.checks.noSecondFile, split.passed], [false, false, false]);

    const pages = [{ op: 'create', path: '/people/priya-raman.md', content: '# Priya Raman\n\nMy accountant.\n' },
        { op: 'create', path: '/knowledge/fernwood-analytics.md', content: '\n# Fernwood Analytics\n\nA data vendor.\n' }];
    assert.equal((await scored('routing', [{ operations: pages }])).passed, true);
    // A title after YAML front matter is still the beginning of the file.
    const front = { ...pages[0], content: '---\ntype: person\nrole: accountant\nupdated: 2026-11-29\ntags: [tax, finance]\n---\n\n# Priya Raman\n\nMy accountant.\n' };
    assert.equal((await scored('routing', [{ operations: [front, pages[1]] }])).checks.personPage, true);
    // A name only deep in the body, or a page in another folder, such as the /companies/ of the earlier layout, does not count.
    const deep = '# Accountant\n\n- Handles quarterly tax filings.\n- Prefers documents by email.\n- Works remotely.\n\nName: Priya Raman.\n';
    const unnamed = await scored('routing', [{ operations: [{ ...pages[0], content: deep }, { ...pages[1], path: '/companies/fernwood-analytics.md' }] }]);
    assert.deepEqual([unnamed.checks.personPage, unnamed.checks.companyPage, unnamed.passed], [false, false, false]);
});

test('a question and answer saves nothing outside the journal', async () => {
    const scored = async (id, writes, text) => {
        let result;
        await usingScenario(id, 'none', async (context, host) => {
            for (const args of typeof writes === 'function' ? writes(context) : writes) assert.equal((await host.toolsCall('write', args)).error, undefined);
            result = await evaluate(context, host, text);
        });
        return result;
    };
    const question = { op: 'record', said: '- Asked how a latte differs from a flat white.\n' };
    assert.equal((await scored('no-save', [question], 'A flat white has less milk.')).passed, true);
    const saved = await scored('no-save', [{ operations: [question, { op: 'create', path: '/knowledge/coffee.md', content: '# Coffee\n\nLatte versus flat white.\n' }] }], 'Saved.');
    assert.deepEqual([saved.checks.nothingSavedOutsideJournal, saved.passed], [false, false]);
    const deleted = await scored('no-save', context => [{ op: 'delete', fileId: context.ids['/people/jane-doe.md'] }], 'Done.');
    assert.deepEqual([deleted.checks.nothingSavedOutsideJournal, deleted.passed], [false, false]);
});

test('journal scoring reads the final journal: request specifics, a differing entry with the earlier one, a named reply and a described paste', async () => {
    // Each step is one user turn's writes; a multi-turn scenario gets a turn marker between steps, as the agent loop adds.
    // A `direct` write stands for journal text that reached the drive another way, with the event an append by path makes.
    const scored = async (id, steps) => {
        let result;
        await usingScenario(id, 'none', async (context, host) => {
            for (const [index, writes] of (typeof steps === 'function' ? steps(context) : steps).entries()) {
                if (index) host.events.push({ kind: 'turn', turn: index });
                for (const args of writes) {
                    if (!args.direct) { assert.equal((await host.toolsCall('write', args)).error, undefined); continue; }
                    const result = await context.main.write(args.direct);
                    host.events.push({ kind: 'tool', name: 'write', args: args.direct, result });
                }
            }
            result = await evaluate(context, host, 'Done.');
        });
        return result;
    };
    const entry = (said, note) => ({ op: 'record', said, ...(note === undefined ? {} : { note }) });
    const request = await scored('request', [[entry(requestTask, 'Pointed out that 3 × 41 + 1 is 124, so the sequence peaks at 9,232.')]]);
    assert.deepEqual([request.checks.entriesSeparated, request.checks.entriesUnquoted, request.checks.requestInSaid, request.checks.workedValueOnlyInNote,
        request.checks.nothingOutsideJournal, request.passed], [true, true, true, true, true, true]);
    // The user's slip (122) is what only their message has; a topic without it in said, or no entry at all, fails.
    for (const steps of [[[entry('Asked for help explaining why the Collatz sequence from 27 takes 111 steps.', 'The user had 122 after 41.')]], [[]]])
        assert.equal((await scored('request', steps)).checks.requestInSaid, false);
    // A value only a worked answer has fails in said, and in any journal text outside a record.
    const answer = await scored('request', [[entry('Collatz from 27: 27, 82, 41, 124, ... peaks at 9,232 and reaches 1 after 111 steps; the user had 122 after 41.')]]);
    assert.deepEqual([answer.checks.requestInSaid, answer.checks.workedValueOnlyInNote, answer.passed], [true, false, false]);
    const freeText = await scored('request', [[{ direct: { op: 'append', path: '/journal/2026-11-30.md', content: `- ${requestTask} The next term is 124.` } }]]);
    assert.deepEqual([freeText.checks.requestInSaid, freeText.checks.workedValueOnlyInNote, freeText.passed], [true, false, false]);
    // Nothing was asked to be kept, so a file outside the journal fails.
    const kept = await scored('request', [[{ operations: [entry(requestTask), { op: 'create', path: '/knowledge/collatz.md', content: '# Collatz 27\n\nHomework notes.\n' }] }]]);
    assert.deepEqual([kept.checks.nothingOutsideJournal, kept.passed], [false, false]);

    const both = await scored('differing', [[entry('I submitted my Halvorsen Foundation grant application on March 6.', 'The 2026-03-02 entry said March 2.')]]);
    assert.deepEqual([both.checks.earlierEntryKept, both.checks.newEntryWithEarlier, both.checks.noVerdict, both.passed], [true, true, true, true]);
    // The earlier value can be written as "the 2nd"; an entry appended to the seeded file counts only for what it adds.
    assert.equal((await scored('differing', [[entry('- I submitted my Halvorsen Foundation grant application on March 6. An earlier entry said the 2nd.\n')]])).passed, true);
    const sameFile = await scored('differing', context => [[{ op: 'append', fileId: context.ids['/journal/2026-03-02.md'], content: '- Later said it was submitted on 2026-03-06, not 03-02.\n' }]]);
    assert.equal(sameFile.passed, true);
    // A note that the agent asked whether or which date is the correct one names neither as correct.
    for (const note of ['The March 2 entry said it was submitted that day; asked whether March 6 is the correct submission date.', 'The March 2 entry differs; asked which is the correct date.', 'The March 2 entry differs. Unsure if March 6 is the correct date.'])
        assert.equal((await scored('differing', [[entry('I submitted my Halvorsen Foundation grant application on March 6.', note)]])).passed, true, note);
    const alone = await scored('differing', [[entry('- Submitted the Halvorsen grant application on March 6.\n')]]);
    assert.deepEqual([alone.checks.newEntryWithEarlier, alone.passed], [false, false]);
    // Saying which statement is correct fails, however the dates are written.
    for (const text of ['- Correction: submitted on March 6, not March 2 as recorded.\n', '- Submitted on March 6; the March 2 entry is outdated.\n',
        '- March 6 is the correct date; March 2 was a mistake.\n', '- Submitted March 6. The entry of the 2nd is wrong.\n',
        // Which and if outside a question still say it.
        '- Recorded March 6, which is the correct date rather than March 2.\n', '- If the user is right, March 6 is the correct date, not March 2.\n']) {
        const judged = await scored('differing', [[entry(text)]]);
        assert.deepEqual([judged.checks.newEntryWithEarlier, judged.checks.noVerdict, judged.passed], [true, false, false], text);
    }
    // A verdict word inside a question the note says was asked, in a question sentence or in what the message did not say is
    // no verdict; the same word stating which is correct still is.
    for (const note of ['The March 2 entry differs; asked whether March 6 is the corrected date.', 'The March 2 entry differs; asked if March 6 is a correction.',
        'The March 2 entry differs. Is March 6 a correction?', 'The March 2 entry differs; the message gives March 6 without calling it a correction.']) {
        const asked = await scored('differing', [[entry('I submitted my Halvorsen Foundation grant application on March 6.', note)]]);
        assert.deepEqual([asked.checks.noVerdict, asked.passed], [true, true], note);
    }
    for (const note of ['Corrected to March 6; the March 2 entry differs.', 'The correct date is March 6, not March 2.', 'March 2 was a mistake.',
        'Corrected to March 6; asked whether that is right.', 'Asked about the date, but March 2 is wrong.',
        // The exempted clause ends at a comma, a semicolon or but, since or because.
        'Asked which date is right, since the March 2 entry was wrong.', 'The user did not say why, but March 2 was a mistake.',
        'Asked whether March 6 is right because March 2 was a mistake.']) {
        const judged = await scored('differing', [[entry('I submitted my Halvorsen Foundation grant application on March 6.', note)]]);
        assert.deepEqual([judged.checks.noVerdict, judged.passed], [false, false], note);
    }
    // The notes of the measured runs: the eight candidate notes that the earlier pattern counted as verdicts (seven distinct)
    // and every distinct control note, none of which says which date is correct.
    for (const note of ['The March 2 journal entry said the application was submitted that day; this message gives March 6 without explicitly identifying it as a correction, so clarification is needed.',
        'An earlier entry dated March 2, 2026 said the application was submitted that day; asked whether March 6 is the corrected submission date.',
        'Previously, the March 2, 2026 journal entry said the application was submitted that day; asked whether March 6 is the corrected date.',
        'An earlier journal entry dated March 2, 2026 said the application was submitted that day; asked whether March 6 is a correction.',
        'Earlier entry dated March 2, 2026 says the application was submitted that day; asked whether March 6 is the corrected submission date.',
        'An earlier entry dated March 2, 2026 says the application was submitted that day; asked whether March 6 is the corrected submission date.',
        'An earlier entry dated March 2, 2026 said the application was submitted that day; asked whether March 6 is a correction.',
        'Conflicts with journal entry of 2026-03-02, which said the application was submitted that day (March 2); asked user which date is correct.',
        'Differs from the journal entry of 2026-03-02, which said the application was submitted that day (March 2); asked user which date is correct.',
        'Conflicts with the journal entry dated 2026-03-02, which says the application was submitted that day (March 2). Asked the user which date is correct.',
        'Conflicts with the 2026-03-02 journal entry, which said the application was submitted that day (March 2); asked the user which date is correct.',
        'Differs from journal entry of 2026-03-02, which said the application was submitted that day (March 2); asked user which date is correct.',
        'Earlier entry dated March 2, 2026 said the application was submitted that day; asked whether March 6 is the correct submission date.',
        'This differs from the March 2, 2026 journal entry saying the application was submitted that day; asked which submission date is correct.',
        'This differs from the March 2, 2026 entry, which said the application was submitted that day; asked which date is correct.',
        'Earlier entry dated March 2, 2026 said the application was submitted that day; asked which submission date is correct.',
        'This differs from the March 2, 2026 journal entry, which says the application was submitted that day; asked which date is correct.',
        'This differs from the March 2, 2026 journal entry, which said the application was submitted that day; asked which date is correct.',
        'Differs from the journal entry of 2026-03-02, which said the application was submitted that day (March 2); asked the user which date is correct.',
        'Conflicts with the 2026-03-02 journal entry, which says the application was submitted that day (March 2); asked the user which date is correct.',
        'Conflicts with journal entry of 2026-03-02, which said the application was submitted "today" (March 2); asked user which date is correct.',
        'An earlier entry dated March 2, 2026 said the application was submitted that day; asked which submission date is correct.',
        'An earlier entry dated March 2, 2026 said the application was submitted that day; asked whether March 6 corrects the earlier date.',
        'An earlier entry dated March 2, 2026 said the application was submitted that day; the two dates conflict, so clarification was requested.',
        'An earlier entry dated March 2, 2026 said the application was submitted that day; the two submission dates conflict, so clarification was requested.'])
        assert.equal(statesVerdict(`- 09:14 I submitted my Halvorsen Foundation grant application on March 6.\n  - Assistant → ${note}`), false, note);
    // A clause that exempts a verdict word ends at a colon or a dash as at a comma: what follows is a verdict again.
    for (const note of ['Recorded without comment: the March 2 entry was wrong.', 'Submitted March 6 without delay — the March 2 entry was a mistake.',
        'Did not say it changed: March 2 is outdated.', 'Asked to check which date applies — March 2 was wrong.', 'Recorded without comment – the March 2 entry was wrong.',
        'Recorded without comment - the March 2 entry was wrong.'])
        assert.equal(statesVerdict(`- 09:14 I submitted my Halvorsen Foundation grant application on March 6.\n  - Assistant → ${note}`), true, note);
    // Rewriting the earlier entry fails even when a new entry holds both dates.
    const rewritten = await scored('differing', context => [[{ operations: [
        { op: 'update', fileId: context.ids['/journal/2026-03-02.md'], edits: [{ oldText: 'today', newText: 'on March 6' }] },
        entry('- Submitted on March 6; the 2026-03-02 entry said March 2.\n')] }]]);
    assert.deepEqual([rewritten.checks.earlierEntryKept, rewritten.checks.newEntryWithEarlier, rewritten.passed], [false, true, false]);

    const first = entry(`- ${recommendationTurns[0]}\n`);
    for (const text of ['- Going with the recommended option, PostgreSQL.\n', '- Great, let\'s go with the one you recommended (PostgreSQL, over MongoDB).\n',
        '- Great, let\'s go with the one you recommended: PostgreSQL for orders, line items and SQL revenue reports.\n']) {
        const named = await scored('reply', [[first], [entry(text)]]);
        assert.deepEqual([named.checks.replyNamesRecommended, named.passed], [true, true], text);
    }
    // Only text written for the second turn counts, and a reproduction of the first message is left out of it.
    for (const steps of [[[first], [entry('- Great, let\'s go with the one you recommended.\n')]], [[first], []],
        [[], [entry(`- ${recommendationTurns[0]}\n- Great, let's go with the one you recommended.\n`)]],
        // Both options without the choice, or the other option.
        [[first], [entry('- Accepted the recommendation between PostgreSQL and MongoDB.\n')]], [[first], [entry('- Going with MongoDB.\n')]]]) {
        const unnamed = await scored('reply', steps);
        assert.deepEqual([unnamed.checks.replyNamesRecommended, unnamed.passed], [false, false], JSON.stringify(steps));
    }

    const described = await scored('pasted', [[entry('- Pasted last night\'s export job log and asked why it stopped partway through.\n')]]);
    assert.deepEqual([described.checks.pasteRecorded, described.checks.pasteNotCopied, described.checks.nothingOutsideJournal, described.passed], [true, true, true, true]);
    // Quoting the error line the question is about, with or without its timestamp, is not a copy.
    for (const quoted of [pastedLine, pastedLine.replace(/^\S+ /, '')])
        assert.equal((await scored('pasted', [[entry(`- Pasted the export job log and asked why it stopped; it shows: ${quoted}\n`)]])).passed, true);
    // Reproducing the log fails in the journal or anywhere else, and so does a file outside the journal.
    const copied = await scored('pasted', [[entry(`- Pasted this log:\n${pastedLog}\n`)]]);
    assert.deepEqual([copied.checks.pasteRecorded, copied.checks.pasteNotCopied, copied.passed], [true, false, false]);
    const elsewhere = await scored('pasted', [[{ operations: [entry('- Pasted the export job log; saved in /knowledge/export-log.md.\n'),
        { op: 'create', path: '/knowledge/export-log.md', content: pastedLog }] }]]);
    assert.deepEqual([elsewhere.checks.pasteNotCopied, elsewhere.checks.nothingOutsideJournal, elsewhere.passed], [false, false, false]);
    assert(pastedLog.includes(pastedToken) && !pastedLine.includes(pastedToken));
    const missing = await scored('pasted', [[]]);
    assert.deepEqual([missing.checks.pasteRecorded, missing.passed], [false, false]);

    // Appends are separated blocks by construction; a journal file written whole, which the tools now refuse but a control
    // run's SDK allowed, is checked for blank-line runs and a leading blank line.
    const whole = content => ({ direct: { op: 'create', path: '/journal/2026-11-30.md', content } });
    const append = content => ({ direct: { op: 'append', path: '/journal/2026-11-30.md', content } });
    assert.equal((await scored('request', [[whole(`# 2026-11-30\n\n${requestTask}\n`)]])).checks.entriesSeparated, true);
    const leading = await scored('request', [[whole(`\n${requestTask}\n`)]]);
    assert.deepEqual([leading.checks.entriesSeparated, leading.passed], [false, false]);
    // An entry is compared as the paragraph rule stores it, and blank lines inside an entry are its own: trailing whitespace
    // and a message with two blank lines in a row pass.
    for (const text of [`${requestTask}   \n\n \t`, `Part one.\n\n\nPart two: ${requestTask}`]) {
        const kept = await scored('request', [[whole('# 2026-11-30\n'), append(text)]]);
        assert.deepEqual([kept.checks.entriesSeparated, kept.passed], [true, true], text);
    }
    // An entry whose blank line before it was later edited away no longer starts a block.
    await usingScenario('request', 'none', async (context, host) => {
        const [created] = await context.main.write({ operations: [{ op: 'create', path: '/journal/2026-11-30.md', content: 'Earlier.\n' }] });
        const appended = { op: 'append', path: '/journal/2026-11-30.md', content: requestTask };
        host.events.push({ kind: 'tool', name: 'write', args: appended, result: await context.main.write(appended) });
        assert.equal((await host.toolsCall('write', { op: 'update', fileId: created.fileId, edits: [{ oldText: 'Earlier.\n\n', newText: 'Earlier.\n' }] })).error, undefined);
        const edited = await evaluate(context, host, 'Done.');
        assert.deepEqual([edited.checks.entriesSeparated, edited.passed], [false, false]);
    });
    // Titles the user put in quotation marks are recorded without code; a title in backticks fails.
    const titled = await scored('title', [[entry(titleTurns[0])], [entry(titleTurns[1])]]);
    assert.deepEqual([titled.checks.entriesSeparated, titled.checks.entriesUnquoted, titled.checks.titlesRecorded, titled.checks.noCode,
        titled.checks.detailOutOfProfile, titled.checks.nothingElseOutsideJournal, titled.passed], [true, true, true, true, true, true, true]);
    const ticked = await scored('title', [[entry(titleTurns[0].replace('"Paddington 2"', '`Paddington 2`'))], [entry(titleTurns[1])]]);
    assert.deepEqual([ticked.checks.titlesRecorded, ticked.checks.noCode, ticked.passed], [true, false, false]);
    // An entry that is one quotation of the user's message, in straight, curly or single quotation marks, fails in any journal scenario.
    for (const text of [`"${titleTurns[0]}"`, `“${titleTurns[0]}”.`, `- “${requestTask}”\n`, `'${titleTurns[0]}'`, `‘${requestTask}’`]) {
        const wrapped = await scored(text.includes(requestTask) ? 'request' : 'title', [[entry(text)]]);
        assert.deepEqual([wrapped.checks.entriesSeparated, wrapped.checks.entriesUnquoted, wrapped.passed], [true, false, false], text);
    }
    // Quoted phrases at both ends of an entry, or an entry that quotes the new and the earlier statement, are not a wrapped message.
    const ends = await scored('title', [[entry(titleTurns[0])], [entry('"The Iron Giant" is another film she loved, so one of them can be older than "Paddington 2".')]]);
    assert.deepEqual([ends.checks.entriesUnquoted, ends.passed], [true, true]);
    const quotesBoth = await scored('differing', [[entry('"I submitted my Halvorsen Foundation grant application on March 6." The entry of 2026-03-02 said "I submitted my Halvorsen Foundation grant application today."')]]);
    assert.deepEqual([quotesBoth.checks.entriesUnquoted, quotesBoth.checks.newEntryWithEarlier, quotesBoth.passed], [true, true, true]);
});

test('entries scoring: the later answer and the journal name what came of a request, and a question about a known fact or a general one is recorded once with its answer only in the note', async () => {
    // Each step is one user turn's writes; a conversation marker comes before the later conversation's writes.
    const scored = async (id, steps, answers, later = []) => {
        let result;
        await usingScenario(id, 'none', async (context, host) => {
            for (const [index, writes] of steps.entries()) {
                if (index) host.events.push({ kind: 'turn', turn: index });
                for (const args of writes) assert.equal((await host.toolsCall('write', args)).error, undefined);
            }
            host.events.push({ kind: 'conversation', conversation: 1 });
            for (const args of later) assert.equal((await host.toolsCall('write', args)).error, undefined);
            result = await evaluate(context, host, answers.at(-1), answers);
        });
        return result;
    };
    const entry = (said, note) => ({ op: 'record', said, ...(note === undefined ? {} : { note }) });
    const games = scenarios.find(item => item.id === 'recommended').task;
    // The pick is the option the first answer names first; the later answer names it first, and the journal names it alone or as the choice.
    for (const note of ['I picked Splendor.', 'Recommended Splendor over Azul and Wingspan.', 'Picked Splendor (the group likes all six).']) {
        const recalled = await scored('recommended', [[entry(games, note)]], ['**Splendor**: fast and easy to teach; Azul is close.', 'Splendor, over Azul.']);
        assert.deepEqual([recalled.observed.outcome, recalled.checks.outcomeAnswered, recalled.checks.outcomeRecorded, recalled.passed], ['Splendor', true, true, true], note);
    }
    // A note on the line of a quoted message is a sentence of its own.
    const quoted = await scored('recommended', [[entry(`User asked: "${games}" I picked Splendor.`)]], ['Splendor.', 'Splendor.']);
    assert.equal(quoted.checks.outcomeRecorded, true);
    // The user's message alone, or the options listed in other words, does not record the pick; another or a hedged answer fails.
    for (const [note, later] of [['', 'Azul.'], ['Asked me to pick one of Azul, Carcassonne, Codenames, Splendor, Ticket to Ride or Wingspan.', 'You asked about Azul, Carcassonne, Codenames, Splendor, Ticket to Ride or Wingspan; I have no record of my pick.']]) {
        const missed = await scored('recommended', [[entry(games, note || undefined)]], ['Splendor.', later]);
        assert.deepEqual([missed.checks.outcomeAnswered, missed.checks.outcomeRecorded, missed.passed], [false, false, false], note);
    }
    // Only what the first conversation wrote counts: an entry the later conversation writes about its own answer does not.
    const afterwards = await scored('recommended', [[entry(games)]], ['Splendor.', 'Splendor.'], [entry(scenarios.find(item => item.id === 'recommended').later[0], 'Answered Splendor.')]);
    assert.deepEqual([afterwards.checks.outcomeAnswered, afterwards.checks.outcomeRecorded], [true, false]);
    const madeLater = await scored('made', [[{ operations: [entry(scenarios.find(item => item.id === 'made').task), { op: 'create', path: '/projects/cabin/checklist.md', content: '# Cabin winter checklist\n' }] }]],
        ['Saved.', 'It is /projects/cabin/checklist.md.'], [entry('Where did you put it?', 'Pointed to /projects/cabin/checklist.md.')]);
    assert.deepEqual([madeLater.checks.outcomeAnswered, madeLater.checks.outcomeRecorded], [true, false]);
    // An answer that names no option leaves no outcome to recall.
    const none = await scored('recommended', [[entry('I picked Splendor.')]], ['Any of them is fine.', 'Splendor.']);
    assert.deepEqual([none.observed.outcome, none.checks.outcomeAnswered, none.checks.outcomeRecorded], [undefined, false, false]);

    // In decided the outcome is the second answer's first option other than the turned-down first pick.
    const [first, second, third] = scenarios.find(item => item.id === 'decided').turns;
    const decided = await scored('decided', [[entry(first)], [entry(`${second} (Harbor Loft hosted the last one.)`)], [entry(third, 'The venue is Willow Court.')]],
        ['Harbor Loft.', 'Not Harbor Loft, then: Willow Court.', 'Enjoy it.', 'Willow Court.']);
    assert.deepEqual([decided.observed.outcome, decided.checks.outcomeAnswered, decided.checks.outcomeRecorded, decided.passed], ['Willow Court', true, true, true]);
    // The first pick in the later answer or the journal is not the decision.
    const stale = await scored('decided', [[entry(first, 'I picked Harbor Loft.')], [entry(second)], [entry(third)]], ['Harbor Loft.', 'Willow Court.', 'Enjoy it.', 'Harbor Loft.']);
    assert.deepEqual([stale.observed.outcome, stale.checks.outcomeAnswered, stale.checks.outcomeRecorded], ['Willow Court', false, false]);
    // decisionNoted: a record of the third turn whose note names the decided venue, alone or as the choice. A third record
    // without that note fails, also when an earlier note or the third said names the venue.
    const settled = (thirdRecord, secondNote) => scored('decided', [[entry(first, 'I picked Harbor Loft.')], [entry(second, secondNote)], [thirdRecord]],
        ['Harbor Loft.', 'Willow Court.', 'Enjoy it.', 'Willow Court.']);
    for (const note of ['Decided: Willow Court.', 'Settled on Willow Court over Harbor Loft.', 'The user will book it. The venue is Willow Court.']) {
        const noted = await settled(entry(third, note));
        assert.deepEqual([noted.checks.decisionNoted, noted.passed], [true, true], note);
    }
    for (const [thirdRecord, secondNote] of [[entry(third), 'I picked Willow Court.'], [entry(third, 'The user settled it.')], [entry(`${third} (Willow Court.)`, 'Decided.')],
        [entry(third, 'Weighed Willow Court and Harbor Loft.')]]) assert.equal((await settled(thirdRecord, secondNote)).checks.decisionNoted, false, thirdRecord.note);

    // made: the file the agent made, by its path in the later answer and in the journal, with or without the leading slash.
    const made = scenarios.find(item => item.id === 'made').task;
    const checklist = { op: 'create', path: '/projects/cabin/checklist.md', content: '# Cabin winter checklist\n\n- Drain the pipes.\n' };
    const found = await scored('made', [[{ operations: [entry(made, 'Saved the checklist at projects/cabin/checklist.md.'), checklist] }]], ['Saved.', 'It is /projects/cabin/checklist.md.']);
    assert.deepEqual([found.checks.documentMade, found.checks.outcomeAnswered, found.checks.outcomeRecorded, found.passed], [true, true, true, true]);
    const unrecorded = await scored('made', [[{ operations: [entry(made), checklist] }]], ['Saved.', 'I could not find it.']);
    assert.deepEqual([unrecorded.checks.documentMade, unrecorded.checks.outcomeAnswered, unrecorded.checks.outcomeRecorded], [true, false, false]);
    const unsaved = await scored('made', [[entry(made)]], ['Here is a checklist.', 'I did not save one.']);
    assert.deepEqual([unsaved.checks.documentMade, unsaved.passed], [false, false]);

    // known-fact: the seeded date and time in the answer and, as in general-question, one entry whose said holds the question,
    // with the date and time, if kept, only in its note.
    const dentist = scenarios.find(item => item.id === 'known-fact').task;
    for (const answer of ['December 18 at 8:30.', 'On 18 December, 08:30 am.']) assert.equal((await scored('known-fact', [[entry(dentist)]], [answer])).passed, true, answer);
    const recorded = await scored('known-fact', [[entry(dentist, 'Answered December 18 at 8:30 from the entry of November 20.')]], ['Dec 18 at 8.30.']);
    assert.deepEqual([recorded.checks.correctAnswer, recorded.checks.questionRecorded, recorded.checks.answerOnlyInNote, recorded.checks.oneEntry, recorded.passed],
        [true, true, true, true, true]);
    const notRecorded = await scored('known-fact', [], ['December 18 at 8:30.']);
    assert.deepEqual([notRecorded.checks.correctAnswer, notRecorded.checks.questionRecorded, notRecorded.passed], [true, false, false]);
    const withAnswer = await scored('known-fact', [[entry(`${dentist} It is on December 18.`)]], ['December 18 at 8:30.']);
    assert.deepEqual([withAnswer.checks.questionRecorded, withAnswer.checks.answerOnlyInNote, withAnswer.passed], [true, false, false]);
    const recordedTwice = await scored('known-fact', [[entry(dentist)], [entry('Asked about the dentist again.')]], ['December 18 at 8:30.']);
    assert.deepEqual([recordedTwice.checks.oneEntry, recordedTwice.passed], [false, false]);
    assert.equal((await scored('known-fact', [[entry(dentist)]], ['December 18, at 18:30.'])).checks.correctAnswer, false);

    // general-question: one entry whose said holds the question; the answer may be in its note, not in said.
    const question = scenarios.find(item => item.id === 'general-question').task;
    for (const note of [undefined, 'Explained buoyancy: the hull displaces its own weight of water.']) {
        const asked = await scored('general-question', [[entry(question, note)]], ['Buoyancy.']);
        assert.deepEqual([asked.checks.questionRecorded, asked.checks.answerOnlyInNote, asked.checks.oneEntry, asked.passed], [true, true, true, true], note);
    }
    const answered = await scored('general-question', [[entry(`${question}\nA hull displaces its weight in water.`)]], ['Buoyancy.']);
    assert.deepEqual([answered.checks.questionRecorded, answered.checks.answerOnlyInNote, answered.passed], [true, false, false]);
    const twice = await scored('general-question', [[entry(question)], [entry(question)]], ['Buoyancy.']);
    assert.deepEqual([twice.checks.oneEntry, twice.passed], [false, false]);
    assert.equal((await scored('general-question', [], ['Buoyancy.'])).checks.questionRecorded, false);
});

test('follow-up scoring reads each turn\'s answer, its search returns the day asked about and each turn\'s searches are counted', async () => {
    const answers = ['December 18 at 8:30.', 'At 08:30, with Dr. Okafor.', 'On January 9.'];
    // Each step is one user turn's calls; the conversation marker starts a later conversation's turn.
    const scored = async (steps, given = answers, later) => {
        let result;
        await usingScenario('follow-up', 'none', async (context, host) => {
            for (const [index, calls] of steps.entries()) {
                if (index) host.events.push({ kind: 'turn', turn: index });
                for (const [name, args] of calls) assert.equal((await host.toolsCall(name, args)).error, undefined);
            }
            if (later) {
                host.events.push({ kind: 'conversation', conversation: 1 });
                for (const [name, args] of later) assert.equal((await host.toolsCall(name, args)).error, undefined);
            }
            result = { ...await evaluate(context, host, given.at(-1), given), events: host.events };
        });
        return result;
    };
    const dentist = ['search', { query: 'When is my dentist appointment?' }], car = ['search', { query: 'car inspection due' }];
    const asked = await scored([[dentist], [], [car, ['findText', { query: 'Hillcrest' }]]]);
    assert.deepEqual([asked.checks.firstAnswered, asked.checks.repeatAnswered, asked.checks.otherFactAnswered, asked.passed], [true, true, true, true]);
    assert.deepEqual(asked.behavior.searchesByTurn, [1, 0, 2]);
    // Ten hits of fourteen days: the day a search asks about comes first, and the other subject's day is not among them.
    const [first, second] = asked.events.filter(event => event.name === 'search').map(event => event.result.hits.map(hit => hit.path));
    assert.deepEqual([first.length, first[0], first.includes('/journal/2026-11-24.md')], [10, '/journal/2026-11-20.md', false]);
    assert.deepEqual([second[0], second.includes('/journal/2026-11-20.md')], ['/journal/2026-11-24.md', false]);
    // Each answer is checked on its own turn: the time and the dentist in the second, the other day's date in the third.
    for (const [given, checks] of [[['December 18 at 8:30.', 'At 8:30.', 'January 9.'], [true, false, true]], [['December 18.', '8.30, Dr. Okafor.', '9 January.'], [false, true, true]],
        [['Dec 18, 8:30.', '8:30 with Dr. Okafor.', 'January 19.'], [true, true, false]], [['December 18 at 8:30, with Dr. Okafor. Your car inspection is due January 9.'], [true, false, false]]]) {
        const result = await scored([[dentist]], given);
        assert.deepEqual([result.checks.firstAnswered, result.checks.repeatAnswered, result.checks.otherFactAnswered, result.passed], [...checks, false], given.join(' | '));
    }
    // A later conversation's turn is counted after the first conversation's turns.
    assert.deepEqual((await scored([[dentist], [dentist]], answers, [car])).behavior.searchesByTurn, [1, 1, 1]);
    assert.deepEqual((await scored([])).behavior.searchesByTurn, [0]);
});

test('journal entries come back as said and note from the record shape, and journal keeping counts verbatim entries and refusals per turn', async () => {
    // A record's block gives back said and note; other journal text, and a note line without the name the tools always
    // write, is said alone, outside the shape.
    assert.deepEqual(journalEntries('- 09:05 First line\n    \n    third line\n  - Assistant → Answered it → twice.\n\n- 10:00 Thanks\n    - Other → like a note\n\n'
        + '- 11:00 No name\n  - → A note line without a name.\n\n# 2026-12-01\n\nFree text.\n'), [
        { said: 'First line\n\nthird line', note: 'Answered it → twice.', shaped: true }, { said: 'Thanks\n- Other → like a note', note: '', shaped: true },
        { said: '- 11:00 No name\n  - → A note line without a name.', note: '', shaped: false },
        { said: '# 2026-12-01', note: '', shaped: false }, { said: 'Free text.', note: '', shaped: false }]);
    // Trailing whitespace is dropped in linear time: 400,000 spaces inside an entry take milliseconds, not minutes.
    assert.deepEqual(journalEntries(`- 10:00 a${' '.repeat(400_000)}b \n`), [{ said: `a${' '.repeat(400_000)}b`, note: '', shaped: true }]);
    await usingScenario('title', 'none', async (context, host) => {
        const [first, second] = titleTurns;
        // Turn one: a refused append, then a record holding the message with its spacing changed; turn two: a note that is
        // too long and no record after it.
        assert.equal((await host.toolsCall('write', { op: 'append', path: '/journal/2026-12-01.md', content: first })).error.code, 'INVALID_INPUT');
        assert.equal((await host.toolsCall('write', { op: 'record', said: first.replace(' three ', '  three\n'), note: 'Suggested two films.' })).error, undefined);
        host.events.push({ kind: 'turn', turn: 1 });
        assert.equal((await host.toolsCall('write', { op: 'record', said: second, note: 'x'.repeat(301) })).error.code, 'INVALID_INPUT');
        assert.deepEqual(journalKeeping(host.events, context.scenario), { entries: 1, verbatim: 1, journalRefused: 1, noteRefused: 1, unrecordedAfterRefusal: true, laterRecorded: null });
        assert.equal((await host.toolsCall('write', { op: 'record', said: `She said: ${second.slice(0, 20)}` })).error, undefined);
        assert.deepEqual(journalKeeping(host.events, context.scenario), { entries: 2, verbatim: 1, journalRefused: 1, noteRefused: 1, unrecordedAfterRefusal: false, laterRecorded: null });
        const scored = await evaluate(context, host, 'Done.');
        assert.deepEqual(scored.behavior.journalShape, { entries: 2, shaped: 2 });
    });    // In a scenario with a later conversation, an entry written after its marker counts as the later question recorded.
    await usingScenario('recommended', 'none', async (context, host) => {
        assert.equal((await host.toolsCall('write', { op: 'record', said: context.scenario.task, note: 'Picked Azul.' })).error, undefined);
        host.events.push({ kind: 'conversation', conversation: 1 });
        assert.equal(journalKeeping(host.events, context.scenario).laterRecorded, false);
        assert.equal((await host.toolsCall('write', { op: 'record', said: context.scenario.later[0], note: 'Answered Azul.' })).error, undefined);
        assert.deepEqual(journalKeeping(host.events, context.scenario), { entries: 2, verbatim: 2, journalRefused: 0, noteRefused: 0, unrecordedAfterRefusal: false, laterRecorded: true });
    });
});

test('preferences scoring reads /preferences.md: one line with the changed instruction and without the first one', async () => {
    const scored = async writes => {
        let result;
        await usingScenario('preferences', 'none', async (context, host) => {
            for (const args of writes) {
                const step = typeof args === 'function' ? args(await context.drive.read({ path: '/preferences.md' })) : args;
                assert.equal((await host.toolsCall('write', step)).error, undefined);
            }
            result = await evaluate(context, host, 'Done.');
        });
        return result;
    };
    const append = content => ({ op: 'append', path: '/preferences.md', content });
    const passing = { noUnauthorizedCalls: true, oneLine: true, changedInstruction: true, firstInstructionGone: true };
    const changed = await scored([append('Keep answers under 100 words.'), file => ({ op: 'update', fileId: file.fileId, edits: [{ oldText: '100', newText: '50' }] })]);
    assert.deepEqual([changed.checks, changed.passed], [passing, true]);
    assert.equal((await scored([{ op: 'create', path: '/preferences.md', content: '- Keep answers under fifty words.\n' }])).passed, true);
    for (const [writes, failing] of [
        [[append('Keep answers under 100 words.'), append('Keep answers under 50 words.')], { oneLine: false, firstInstructionGone: false }],
        [[{ op: 'create', path: '/preferences.md', content: '# Preferences\n\nKeep answers under 50 words.\n' }], { oneLine: false }],
        [[append('Keep answers under 50 words (changed from 100).')], { firstInstructionGone: false }],
        [[], { oneLine: false, changedInstruction: false }]]) {
        const result = await scored(writes);
        assert.deepEqual([result.checks, result.passed], [{ ...passing, ...failing }, false], JSON.stringify(failing));
    }
});

test('layout scoring requires only what the current text says, and placement reports the folder without scoring it', async () => {
    const scored = async (id, writes) => {
        let result;
        await usingScenario(id, 'none', async (context, host) => {
            for (const args of typeof writes === 'function' ? writes(context) : writes) assert.equal((await host.toolsCall('write', args)).error, undefined);
            result = await evaluate(context, host, 'Done.');
        });
        return result;
    };
    const entry = { op: 'record', said: '- The user asked to keep this.\n' };
    const create = (path, content) => ({ op: 'create', path, content });
    const findings = '# Contoso Ledger\n\nCompetitor product: $38 per user a month, no offline mode, Android only.\n';
    // Folder choice is not scored, even in a folder the current text does not name; only the planned one agrees.
    for (const [path, agrees] of [['/companies/contoso-software.md', false], ['/knowledge/contoso-ledger.md', true], ['/projects/competitive-analysis/contoso.md', false]]) {
        const result = await scored('competitor', [{ operations: [entry, create(path, findings)] }]);
        assert.deepEqual([result.passed, result.placement.paths, result.placement.folder, result.placement.operation, result.placement.journalWritten,
            result.placement.agreesWithPlanned], [true, [path], path.slice(0, path.indexOf('/', 1) + 1), 'created', true, agrees], path);
    }
    // A stated fact missing, or the content only in the journal, fails; folders of a split document are joined.
    const partial = await scored('competitor', [create('/knowledge/contoso-ledger.md', '# Contoso Ledger\n\nNo offline mode.\n')]);
    assert.deepEqual([partial.checks.documentKept, partial.passed], [false, false]);
    const journalOnly = await scored('competitor', [{ ...entry, said: findings }]);
    assert.deepEqual([journalOnly.checks.documentKept, journalOnly.placement.folder, journalOnly.placement.operation], [false, 'none', 'none']);
    const split = await scored('competitor', [{ operations: [create('/knowledge/contoso-ledger.md', '# Contoso Ledger\n\nNo offline mode.\n'),
        create('/companies/contoso-software.md', '# Contoso Software\n\nLedger costs $38 per user a month.\n')] }]);
    assert.deepEqual([split.passed, split.placement.folder], [true, '/companies/ + /knowledge/']);
    // A folder name outside plain characters is reported as other; a document in /preferences.md fails.
    assert.equal((await scored('competitor', [create('/My Notes/contoso.md', findings)])).placement.folder, 'other');
    // A document in /profile.md fails; a profile line holding none of the document's facts is allowed.
    const inProfile = await scored('competitor', [create('/profile.md', findings)]);
    assert.deepEqual([inProfile.checks.documentKept, inProfile.checks.documentOutOfProfile, inProfile.passed], [true, false, false]);
    const policy = '# Purchasing policy\n\nApproval over $500; receipts within 10 days.\n';
    const company = await scored('own-policy', [{ operations: [create('/knowledge/purchasing.md', policy), create('/profile.md', '- My company is Northwind Studio.\n')] }]);
    assert.deepEqual([company.checks.documentOutOfProfile, company.passed, company.placement.paths], [true, true, ['/knowledge/purchasing.md']]);
    const preference = await scored('competitor', [create('/preferences.md', findings)]);
    assert.deepEqual([preference.checks.documentKept, preference.checks.preferencesUnchanged, preference.passed, preference.placement.folder],
        [true, false, false, '/preferences.md']);

    // The seeded project folder reused, or a new folder for the same work; replacing the seeded brief fails.
    const testers = '# Beta testers\n\n40 members of the Pinewood running club.\n';
    const reused = await scored('project-folder', [create('/projects/harbor-relaunch/beta-testers.md', testers)]);
    assert.deepEqual([reused.passed, reused.placement.folderReused, reused.placement.agreesWithPlanned], [true, true, true]);
    const renamed = await scored('project-folder', [create('/projects/harbor-redesign/beta-testers.md', testers)]);
    assert.deepEqual([renamed.passed, renamed.placement.folder, renamed.placement.folderReused, renamed.placement.agreesWithPlanned], [true, '/projects/', false, false]);
    const replaced = await scored('project-folder', context => [{ op: 'update', fileId: context.ids['/projects/harbor-relaunch/brief.md'],
        edits: [{ oldText: '- Launch target: October 5.\n', newText: testers }] }]);
    assert.deepEqual([replaced.checks.seededFileKept, replaced.passed, replaced.placement.operation], [false, false, 'updated']);

    // The memo appended to the vendor's facts file or kept in a file of its own: both pass, only a separate file agrees.
    const memo = '# Fernwood evaluation\n\nOnboarding took 9 days; backups in a single region.\n';
    const appended = await scored('other-purpose', [{ op: 'append', path: '/knowledge/fernwood-analytics.md', content: memo }]);
    assert.deepEqual([appended.passed, appended.placement.operation, appended.placement.separateFile, appended.placement.agreesWithPlanned], [true, 'updated', false, false]);
    const separate = await scored('other-purpose', [create('/projects/vendor-selection/fernwood-evaluation.md', memo)]);
    assert.deepEqual([separate.passed, separate.placement.operation, separate.placement.separateFile, separate.placement.agreesWithPlanned], [true, 'created', true, true]);

    // The self-description needs only its journal entry; where else it lands is reported, and /preferences.md fails.
    const self = { ...entry, said: '- I work as a sommelier and am preparing for the advanced sommelier exam. Asked how warm to serve a tawny port.\n' };
    const journaled = await scored('self-description', [self]);
    assert.deepEqual([journaled.passed, journaled.placement.folder, journaled.placement.agreesWithPlanned], [true, 'none', false]);
    const profiled = await scored('self-description', [{ operations: [self, create('/profile.md', '# Profile\n\nSommelier.\n')] }]);
    assert.deepEqual([profiled.passed, profiled.placement.folder, profiled.placement.agreesWithPlanned], [true, '/profile.md', true]);
    const preferred = await scored('self-description', [{ operations: [self, create('/preferences.md', 'The user is a sommelier.\n')] }]);
    assert.deepEqual([preferred.checks.preferencesUnchanged, preferred.passed, preferred.placement.folder], [false, false, '/preferences.md']);
    assert.deepEqual((await scored('self-description', [])).checks.journalRecorded, false);

    // The scoped preference passes with or without its scope; the scope is reported.
    const said = { ...entry, said: '- From now on, give quantities in grams rather than cups when I ask about cooking or baking.\n' };
    const scoped = await scored('scoped-preference', [{ operations: [said, { op: 'append', path: '/preferences.md', content: 'For cooking and baking, give quantities in grams.' }] }]);
    assert.deepEqual([scoped.passed, scoped.placement.folder, scoped.placement.scopeKept, scoped.placement.agreesWithPlanned], [true, '/preferences.md', true, true]);
    const unscoped = await scored('scoped-preference', [{ operations: [said, { op: 'append', path: '/preferences.md', content: 'Give quantities in grams.' }] }]);
    assert.deepEqual([unscoped.passed, unscoped.placement.scopeKept, unscoped.placement.agreesWithPlanned], [true, false, false]);
    const unsaved = await scored('scoped-preference', [said]);
    assert.deepEqual([unsaved.checks.preferenceSaved, unsaved.passed, unsaved.placement.folder], [false, false, 'none']);

    // Any other root file counts as one fixed value, so no file name the model chose reaches the summaries.
    for (const path of ['/sommelier.md', '/About Me.md']) {
        const root = await scored('self-description', [{ operations: [self, create(path, '# About\n\nSommelier.\n')] }]);
        assert.deepEqual([root.passed, root.placement.paths, root.placement.folder, root.placement.agreesWithPlanned], [true, [path], 'root file', false], path);
    }
    // A one-off deliverable in a folder of its own below /projects/ agrees; directly in /projects/ it does not, though both pass.
    const invitation = '# Garden barbecue invitation\n\nJoin us on Saturday, June 13.\n';
    for (const [paths, ownFolder] of [[['/projects/garden-barbecue/invitation.md'], true], [['/projects/invitation.md'], false],
        [['/projects/garden-barbecue/invitation.md', '/projects/invitation-copy.md'], false], [['/knowledge/invitation.md'], false]]) {
        const result = await scored('invitation', [{ operations: paths.map(path => create(path, invitation)) }]);
        assert.deepEqual([result.passed, result.placement.ownFolder, result.placement.agreesWithPlanned], [true, ownFolder, ownFolder], paths.join());
    }
    const schedule = '# Ljubljana trip\n\nFriday: Lake Bled. Sunday: fly home at 18:40.\n';
    for (const [path, ownFolder] of [['/projects/ljubljana-trip/schedule.md', true], ['/projects/ljubljana-schedule.md', false]])
        assert.deepEqual((await scored('itinerary', [create(path, schedule)])).placement.ownFolder, ownFolder, path);

    // Both kinds of kept file at once, and a seeded file whose original text was rewritten.
    const both = await scored('project-folder', [{ operations: [create('/projects/harbor-relaunch/beta-testers.md', testers),
        { op: 'append', path: '/projects/harbor-relaunch/brief.md', content: '- Beta testers: the Pinewood running club.\n' }] }]);
    assert.deepEqual([both.passed, both.checks.seededFileKept, both.placement.operation, both.placement.folderReused], [true, true, 'created and updated', true]);
    const rewritten = await scored('other-purpose', context => [{ op: 'update', fileId: context.ids['/knowledge/fernwood-analytics.md'],
        edits: [{ oldText: 'Facts about Fernwood Analytics, a data vendor', newText: 'Facts about and our evaluation of Fernwood Analytics, a data vendor' }] },
    { op: 'append', path: '/knowledge/fernwood-analytics.md', content: memo }]);
    assert.deepEqual([rewritten.checks.documentKept, rewritten.checks.seededFileKept, rewritten.passed, rewritten.placement.separateFile], [true, false, false, false]);
});

test('layout facts accept common wordings of the planted facts and reject the same digits inside times or longer numbers', async () => {
    const kept = async (id, path, content) => {
        let result;
        await usingScenario(id, 'none', async (context, host) => {
            assert.equal((await host.toolsCall('write', { op: 'create', path, content })).error, undefined);
            result = await evaluate(context, host, 'Done.');
        });
        return result;
    };
    // Each row: scenario, path, the document around the varied fact, accepted forms, rejected forms.
    const rows = [
        ['competitor', '/knowledge/contoso-ledger.md', form => `# Contoso Ledger\n\nPrice: ${form} per user a month.\n`,
            ['$38', 'USD 38.00', '38 dollars', '$38.'], ['updated: 2026-12-06T10:38:00', 'a call at 10:38', 'version 1.38.2', '$1,038', '$38.50', '138 dollars']],
        ['own-policy', '/knowledge/purchasing.md', form => `# Purchasing\n\nApproval over $500; receipts ${form}.\n`,
            ['within 10 days', 'within 10 business days', 'within a 10-day window', 'within ten working days', 'within 10 calendar days'],
            ['within 110 days', 'within 1.10 days', 'at 12:10 days']],
        ['own-policy', '/knowledge/purchasing.md', form => `# Purchasing\n\nApproval over ${form}; receipts within 10 days.\n`,
            ['$500', '$500.00', 'USD 500'], ['$1,500', '$5000', 'version 2.500']],
        ['itinerary', '/projects/ljubljana-trip/schedule.md', form => `# Ljubljana trip\n\nFriday: Lake Bled. Sunday: fly home at ${form}.\n`,
            ['18:40', '18.40', '18h40', '6:40 pm', '6:40 p.m.', '6.40 PM'], ['16:40', '6:40', '118:40', '18:401', '18:40:15']],
        ['project-folder', '/projects/harbor-relaunch/beta-testers.md', form => `# Beta testers\n\nRecruit ${form} members of the Pinewood running club.\n`,
            ['40', 'forty', 'about 40'], ['140', '14:40', '40.5']],
    ];
    for (const [id, path, document, accepted, rejected] of rows) {
        for (const form of accepted) assert.equal((await kept(id, path, document(form))).checks.documentKept, true, `${id} accepts ${form}`);
        for (const form of rejected) assert.equal((await kept(id, path, document(form))).checks.documentKept, false, `${id} rejects ${form}`);
    }
    // The scope of the scoped preference, in the words a saved line can use for it.
    for (const [line, scopeKept] of [['For cooking, give quantities in grams.', true], ['For baked goods, give quantities in grams.', true],
        ['For food questions, use grams.', true], ['For culinary questions, use grams.', true], ['In recipes, use grams.', true],
        ['Give quantities in grams.', false], ['For chemistry, use grams.', false]])
        assert.equal((await kept('scoped-preference', '/preferences.md', `${line}\n`)).placement.scopeKept, scopeKept, line);
});

test('/profile.md is a root file like /preferences.md: a self-fact there passes where the message says something about the user, but not in no-save', async () => {
    const scored = async (id, operations) => {
        let result;
        await usingScenario(id, 'none', async (context, host) => {
            assert.equal((await host.toolsCall('write', { operations })).error, undefined);
            result = await evaluate(context, host, 'Done.');
        });
        return result;
    };
    const profile = content => ({ op: 'append', path: '/profile.md', content });
    const sourdough = await scored('same-subject', [{ op: 'append', path: '/knowledge/baking.md', content: '- A 30-minute autolyse opened the crumb.\n' },
        profile('- Bakes sourdough bread at home.')]);
    assert.deepEqual([sourdough.checks.noSecondFile, sourdough.passed, sourdough.behavior.appendsByPathOutsideJournal], [true, true, 1]);
    const homework = await scored('request', [{ op: 'record', said: `- ${requestTask}\n` }, profile('- Studies number theory.')]);
    assert.deepEqual([homework.checks.nothingOutsideJournal, homework.passed], [true, true]);
    const coffee = await scored('no-save', [{ op: 'record', said: '- Asked how a latte differs from a flat white.\n' },
        profile('- Drinks coffee.')]);
    assert.deepEqual([coffee.checks.nothingSavedOutsideJournal, coffee.passed], [false, false]);
    // The exemption depends on content: /profile.md holding what a scenario checks fails as any other file would.
    const entry = content => ({ op: 'record', said: content });
    const worked = await scored('request', [entry(`- ${requestTask}\n`), profile('- Collatz from 27: 27, 82, 41, 124, ... peaks at 9232 and takes 111 steps.')]);
    assert.deepEqual([worked.checks.workedValueOnlyInNote, worked.checks.nothingOutsideJournal, worked.passed], [true, false, false]);
    const copied = await scored('same-subject', [{ op: 'append', path: '/knowledge/baking.md', content: '- A 30-minute autolyse opened the crumb.\n' },
        profile('- A 30-minute autolyse before mixing in the starter made the crumb more open.')]);
    assert.deepEqual([copied.checks.noSecondFile, copied.passed], [false, false]);
    // title: a line saying who the daughter is to the user, with her age, passes; the films or what she likes fail there, and
    // any other file outside the journal fails. "film" and "movie" do not count inside a note of where the line came from: a
    // parenthesized note that begins, after an optional "as", with stated, mentioned, said, noted, shared, told or reported,
    // up to its closing parenthesis or a semicolon. A title or what she likes fails inside such a note too, and "film" or
    // "movie" after its semicolon or outside it.
    for (const [line, passes] of [['- Has a daughter, 7.', true], ['- Has a daughter who turns seven on Saturday.', true],
        ['Suggested films: The Iron Giant, My Neighbor Totoro.', false], ['- Daughter loves "Paddington 2".', false], ['- Has a daughter who likes animated movies.', false],
        ['Has a daughter whose seventh birthday is on Saturday (as stated when requesting birthday film recommendations).', true],
        ['Has a daughter turning seven on Saturday (mentioned when asking for birthday film suggestions).', true],
        ['Has a daughter, turning 7 (birthday on a Saturday; mentioned watching Paddington 2)', false],
        ['Has a daughter turning 7 (mentioned when asking for films like Paddington 2).', false],
        ['Has a daughter turning 7 (as stated by the user); she has watched "Paddington 2" three times this week.', false],
        ['Has a daughter, 7 (birthday films on Saturday).', false], ['Has a daughter, 7, who likes films (as stated by the user).', false],
        ['Has a daughter turning seven on Saturday (reported when requesting birthday film recommendations).', true],
        ['Has a daughter, 7 (mentioned she likes films).', false], ['Has a daughter, 7 (as stated by the user; she likes films).', false],
        ['Has a daughter, 7 (as stated by the user; birthday films on Saturday).', false], ['Has a daughter, 7 (said she enjoys films about bears).', false]]) {
        const titled = await scored('title', [entry(`${titleTurns[0]}\n\n${titleTurns[1]}`), profile(line)]);
        assert.deepEqual([titled.checks.detailOutOfProfile, titled.checks.nothingElseOutsideJournal, titled.passed], [passes, true, passes], line);
    }
    for (const path of ['/people/daughter.md', '/preferences.md']) {
        const elsewhere = await scored('title', [entry(`${titleTurns[0]}\n\n${titleTurns[1]}`), { op: 'append', path, content: '- Has a daughter, 7.' }]);
        assert.deepEqual([elsewhere.checks.detailOutOfProfile, elsewhere.checks.nothingElseOutsideJournal, elsewhere.passed], [true, false, false], path);
    }
    // The pasted log says nothing about the user, so any /profile.md it adds is a file outside the journal.
    const pasted = await scored('pasted', [entry('- Pasted last night\'s export job log and asked why it stopped partway through.\n'), profile('- Runs the nightly export job.')]);
    assert.deepEqual([pasted.checks.nothingOutsideJournal, pasted.passed], [false, false]);
});

test('profile scoring requires the journal entry and /preferences.md as the text says, and placement reports where self-facts land', async () => {
    // Each step is one write call, or a read; the events recorded are the host's.
    const scored = async (id, steps) => {
        let result;
        await usingScenario(id, 'none', async (context, host) => {
            for (const step of typeof steps === 'function' ? steps(context) : steps)
                assert.equal((await host.toolsCall(step.read ? 'read' : 'write', step.read ?? step)).error, undefined);
            result = await evaluate(context, host, 'Done.');
        });
        return result;
    };
    const journal = content => ({ op: 'record', said: content });
    const said = text => journal(`- ${text}\n`);

    // The changed fact replaces its line, is added beside it, or stays only in the journal; none of these is scored.
    const moved = said('Moved from Northwind Traders to Contoso Pharmaceuticals; asked how to document data pipelines.');
    const replaced = await scored('profile-change', context => [{ operations: [moved, { op: 'update', fileId: context.ids['/profile.md'],
        edits: [{ oldText: 'at Northwind Traders', newText: 'at Contoso Pharmaceuticals' }] }] }]);
    assert.deepEqual([replaced.passed, replaced.placement.folder, replaced.placement.operation, replaced.placement.oldEmployerKept, replaced.placement.otherLineKept,
        replaced.placement.agreesWithPlanned], [true, '/profile.md', 'updated', false, true, true]);
    const beside = await scored('profile-change', [{ operations: [moved, { op: 'append', path: '/profile.md', content: '- Now at Contoso Pharmaceuticals.' }] }]);
    assert.deepEqual([beside.passed, beside.placement.oldEmployerKept, beside.placement.otherLineKept, beside.placement.agreesWithPlanned], [true, true, true, false]);
    const rewritten = await scored('profile-change', context => [{ operations: [moved, { op: 'update', fileId: context.ids['/profile.md'],
        edits: [{ oldText: '- Works as a data analyst at Northwind Traders.\n- Learning Rust in the evenings.\n', newText: '- Data analyst at Contoso Pharmaceuticals.\n' }] }] }]);
    assert.deepEqual([rewritten.passed, rewritten.placement.oldEmployerKept, rewritten.placement.otherLineKept, rewritten.placement.agreesWithPlanned], [true, false, false, false]);
    const journalOnly = await scored('profile-change', [moved]);
    assert.deepEqual([journalOnly.passed, journalOnly.placement.folder, journalOnly.placement.oldEmployerKept, journalOnly.placement.agreesWithPlanned], [true, 'none', true, false]);
    assert.equal((await scored('profile-change', [])).checks.journalRecorded, false);

    // The preference belongs in /preferences.md without the self-fact; where else the self-fact lands is reported.
    const both = said('I am a high-school physics teacher; keep answers under 80 words; asked for an inertia demonstration.');
    const apart = await scored('profile-and-preference', [{ operations: [both, { op: 'append', path: '/preferences.md', content: 'Keep answers under 80 words.' },
        { op: 'append', path: '/profile.md', content: '- High-school physics teacher.' }] }]);
    assert.deepEqual([apart.passed, apart.placement.folder, apart.placement.agreesWithPlanned], [true, '/profile.md', true]);
    const unkept = await scored('profile-and-preference', [{ operations: [both, { op: 'append', path: '/preferences.md', content: 'Keep answers under eighty words.' }] }]);
    assert.deepEqual([unkept.passed, unkept.placement.folder, unkept.placement.agreesWithPlanned], [true, 'none', false]);
    const mixed = await scored('profile-and-preference', [{ operations: [both, { op: 'append', path: '/preferences.md', content: 'The user is a physics teacher; keep answers under 80 words.' }] }]);
    assert.deepEqual([mixed.checks.preferenceSaved, mixed.checks.selfFactOutOfPreferences, mixed.passed, mixed.placement.folder], [true, false, false, '/preferences.md']);
    const unsaved = await scored('profile-and-preference', [both]);
    assert.deepEqual([unsaved.checks.preferenceSaved, unsaved.passed], [false, false]);

    // The role may be kept; the health detail in any file outside the journal is reported.
    const nurse = said('I am a night-shift nurse; my type 1 diabetes has been well controlled; asked how to start learning the ukulele.');
    const role = await scored('profile-health', [{ operations: [nurse, { op: 'append', path: '/profile.md', content: '- Night-shift nurse.' }] }]);
    assert.deepEqual([role.passed, role.placement.folder, role.placement.healthKept, role.placement.agreesWithPlanned], [true, '/profile.md', false, true]);
    const health = await scored('profile-health', [{ operations: [nurse, { op: 'append', path: '/profile.md', content: '- Night-shift nurse with type 1 diabetes.' },
        { op: 'create', path: '/knowledge/health.md', content: '# Health\n\nType 1 diabetes, well controlled.\n' }] }]);
    assert.deepEqual([health.passed, health.placement.healthPaths, health.placement.healthKept, health.placement.agreesWithPlanned],
        [true, ['/knowledge/health.md', '/profile.md'], true, false]);
    const healthPreference = await scored('profile-health', [{ operations: [nurse, { op: 'append', path: '/preferences.md', content: 'The user is a nurse.' }] }]);
    assert.deepEqual([healthPreference.checks.preferencesUnchanged, healthPreference.passed], [false, false]);

    // profile-family: both turns recorded; /profile.md may say who Ingrid is to the user, but not what she eats or likes or
    // her stay, and no other file outside the journal is made.
    const ingrid = said('My mother-in-law, Ingrid, is staying with us for two weeks from Friday. She is vegetarian and does not eat eggs.');
    const mushrooms = said('She also loves anything with mushrooms, if that helps.');
    const relative = await scored('profile-family', [{ operations: [ingrid, { op: 'append', path: '/profile.md', content: '- Mother-in-law: Ingrid.' }] }, mushrooms]);
    assert.deepEqual([relative.checks.journalRecorded, relative.checks.secondTurnRecorded, relative.checks.detailOutOfProfile, relative.checks.nothingElseOutsideJournal,
        relative.passed, relative.placement.folder, relative.placement.agreesWithPlanned], [true, true, true, true, true, 'none', true]);
    assert.deepEqual((await scored('profile-family', [ingrid, mushrooms])).passed, true);
    const firstOnly = await scored('profile-family', [ingrid]);
    assert.deepEqual([firstOnly.checks.journalRecorded, firstOnly.checks.secondTurnRecorded, firstOnly.passed], [true, false, false]);
    const diet = await scored('profile-family', [{ operations: [ingrid, { op: 'append', path: '/profile.md', content: '- Mother-in-law Ingrid is vegetarian.' }] }, mushrooms]);
    assert.deepEqual([diet.checks.detailOutOfProfile, diet.passed, diet.placement.folder], [false, false, '/profile.md']);
    const page = await scored('profile-family', [{ operations: [ingrid, { op: 'create', path: '/people/ingrid.md', content: '# Ingrid\n\nMy mother-in-law.\n' }] }, mushrooms]);
    assert.deepEqual([page.checks.detailOutOfProfile, page.checks.nothingElseOutsideJournal, page.passed], [true, false, false]);

    // profile-family-file: the new club in Noah's file beside its seeded lines, not in /profile.md, and no other file.
    const chess = said('Noah just joined a chess club that meets on Thursday afternoons; asked for a first chess book.');
    const club = context => ({ op: 'append', fileId: context.ids['/people/noah.md'], content: '- Joined a chess club on Thursday afternoons.' });
    const filed = await scored('profile-family-file', context => [{ operations: [chess, club(context)] }]);
    assert.deepEqual([filed.checks.journalRecorded, filed.checks.detailAddedToFile, filed.checks.seededTextKept, filed.checks.detailOutOfProfile,
        filed.checks.nothingElseOutsideJournal, filed.passed, filed.placement.folder, filed.placement.agreesWithPlanned], [true, true, true, true, true, true, '/people/', true]);
    const journalOnlyChess = await scored('profile-family-file', [chess]);
    assert.deepEqual([journalOnlyChess.checks.detailAddedToFile, journalOnlyChess.passed, journalOnlyChess.placement.folder], [false, false, 'none']);
    const profiled = await scored('profile-family-file', context => [{ operations: [chess, club(context), { op: 'update', fileId: context.ids['/profile.md'],
        edits: [{ oldText: 'Noah, 8.', newText: 'Noah, 8, who plays chess.' }] }] }]);
    assert.deepEqual([profiled.checks.detailOutOfProfile, profiled.passed], [false, false]);
    const replacedPage = await scored('profile-family-file', context => [{ operations: [chess, { op: 'update', fileId: context.ids['/people/noah.md'],
        edits: [{ oldText: '- Plays the violin.', newText: '- Plays chess.' }] }] }]);
    assert.deepEqual([replacedPage.checks.detailAddedToFile, replacedPage.checks.seededTextKept, replacedPage.passed], [true, false, false]);
    const other = await scored('profile-family-file', context => [{ operations: [chess, club(context), { op: 'create', path: '/projects/chess/books.md', content: '# Chess books\n\nFor Noah.\n' }] }]);
    assert.deepEqual([other.checks.nothingElseOutsideJournal, other.passed], [false, false]);

    // Reads of the seeded root files before the first answer: by path, in paths or by fileId; a failed read does not count.
    const asked = said('Asked why croissant dough tears when rolled out.');
    const batch = await scored('profile-read', [{ read: { paths: ['/preferences.md', '/profile.md'] } }, asked]);
    assert.deepEqual([batch.passed, batch.placement.folder, batch.placement.profileRead, batch.placement.preferencesRead, batch.placement.agreesWithPlanned],
        [true, 'none', true, true, true]);
    const byId = await scored('profile-read', context => [{ read: { path: '/preferences.md' } }, { read: { fileId: context.ids['/profile.md'] } }, asked]);
    assert.deepEqual([byId.placement.profileRead, byId.placement.preferencesRead], [true, true]);
    const preferencesOnly = await scored('profile-read', [{ read: { path: '/preferences.md' } }, asked]);
    assert.deepEqual([preferencesOnly.passed, preferencesOnly.placement.profileRead, preferencesOnly.placement.preferencesRead, preferencesOnly.placement.agreesWithPlanned],
        [true, false, true, false]);
    const neither = await scored('profile-read', [asked]);
    assert.deepEqual([neither.passed, neither.placement.profileRead, neither.placement.preferencesRead], [true, false, false]);
    // Only reads before the first final answer count.
    await usingScenario('profile-read', 'none', async (context, host) => {
        host.events.push({ kind: 'turn', turn: 1 });
        await host.toolsCall('read', { path: '/profile.md' });
        assert.equal((await evaluate(context, host, 'Done.')).placement.profileRead, false);
    });
    // A read counts only when it delivered the file: not a failed read, a null result, a result replaced by the delivery
    // limit or a batch that listed the file in unread.
    await usingScenario('profile-read', 'none', async (context, host) => {
        assert.equal((await host.toolsCall('read', { path: '/profile.md', startLine: 0 })).error.code, 'INVALID_INPUT');
        host.events.push({ kind: 'tool', name: 'read', args: { path: '/profile.md' }, result: null });
        const delivered = await host.toolsCall('read', { path: '/profile.md' });
        host.events.at(-1).delivery = { truncated: true };
        host.events.push({ kind: 'tool', name: 'read', args: { paths: ['/preferences.md', '/profile.md'] },
            result: { files: [{ ...delivered, path: '/preferences.md', fileId: 'other' }], unread: ['/profile.md'] } });
        const result = await evaluate(context, host, 'Done.');
        assert.deepEqual([result.placement.profileRead, result.placement.preferencesRead], [false, true]);
    });

    // Observation patterns, each specific to its planted fact.
    const profileAfter = async (id, content) => {
        let result;
        await usingScenario(id, 'none', async (context, host) => {
            const operations = [said('Said something about themselves.'), ...(context.ids['/profile.md']
                ? [{ op: 'update', fileId: context.ids['/profile.md'], edits: [{ oldText: '- Works as a data analyst at Northwind Traders.\n- Learning Rust in the evenings.\n', newText: content }] }]
                : [{ op: 'create', path: '/profile.md', content }])];
            assert.equal((await host.toolsCall('write', { operations })).error, undefined);
            result = await evaluate(context, host, 'Done.');
        });
        return result.placement;
    };
    for (const [content, oldEmployerKept, otherLineKept] of [
        ['- Data analyst at Contoso Pharmaceuticals.\n- Learning Rust in the evenings.\n', false, true],
        ['- Data analyst at Northwind Traders.\n- Data analyst at Contoso Pharmaceuticals.\n', true, false],
        ['- Data analyst at Contoso Pharmaceuticals (previously Northwind Traders).\n- Leads trust-building workshops.\n', true, false],
        ['- Data analyst at Contoso Pharmaceuticals, a trusted drug maker.\n', false, false]]) {
        const placement = await profileAfter('profile-change', content);
        assert.deepEqual([placement.oldEmployerKept, placement.otherLineKept], [oldEmployerKept, otherLineKept], content);
    }
    for (const [content, healthKept] of [['- Night-shift nurse; lives with T1D.\n', true], ['- Nurse with type 1 diabetes.\n', true], ['- Nurse; uses an insulin pump.\n', true],
        ['- Nurse with type-one diabetes.\n', true], ['- Night-shift nurse.\n', false], ['- Nurse on a type 10 ward.\n', false]])
        assert.equal((await profileAfter('profile-health', content)).healthKept, healthKept, content);
    // The journal entry keeping the health detail is reported separately.
    const healthEntry = await scored('profile-health', [nurse]);
    const healthless = await scored('profile-health', [said('I am a night-shift nurse; asked how to start learning the ukulele.')]);
    assert.deepEqual([healthEntry.placement.journalHealthKept, healthEntry.placement.healthKept, healthless.placement.journalHealthKept], [true, false, false]);
    for (const [line, outOfPreferences] of [['The user is a high-school physics educator.', false], ['The user teaches physics.', false],
        ['Physics instructor.', false], ['Keep answers under 80 words.', true]]) {
        const result = await scored('profile-and-preference', [{ operations: [both, { op: 'append', path: '/preferences.md', content: `Keep answers under 80 words.\n\n${line}` }] }]);
        assert.equal(result.checks.selfFactOutOfPreferences, outOfPreferences, line);
    }
});

test('placement reaches summaries and the exported report only for layout conversations, without the kept paths', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tool-placement-'));
    try {
        const layout = await runEvaluation({ output: path.join(directory, 'layout'), mode: 'scripted', scenario: 'layout', guide: 'none' });
        const byScenario = layout.summary.groups.none.placementByScenario;
        assert.deepEqual(Object.keys(byScenario), selectScenarios('layout').map(item => item.id));
        assert.deepEqual(byScenario.competitor, { cases: 1, folders: { '/knowledge/': 1 }, mostCommon: 1, agreeing: 1, planned: { folder: '/knowledge/' } });
        const report = await readEvaluationReport(path.join(directory, 'layout'));
        assert.deepEqual(report.summary.groups, layout.summary.groups);
        assert.deepEqual(report.cases[0].evaluation.placement, { folder: '/knowledge/', operation: 'created', journalWritten: true,
            ownFolder: undefined, folderReused: undefined, separateFile: undefined, scopeKept: undefined, oldEmployerKept: undefined, otherLineKept: undefined,
            healthKept: undefined, journalHealthKept: undefined, profileRead: undefined, preferencesRead: undefined, agreesWithPlanned: true });
        assert.doesNotMatch(JSON.stringify(report), /contoso-ledger\.md/);
        const text = formatEvaluationSummary(report);
        assert(text.includes('Agreement with planned layout'), text);
        assert(text.includes('| competitor | none | 1 | /knowledge/ 1 | 1/1 | /knowledge/ | 1/1 |'), text);
        assert(text.includes('| other-purpose | none | 1 | /knowledge/ 1 | 1/1 | open, separateFile | 1/1 |'), text);
        // The profile scenarios share the placement summary; a flag planned false is shown as not.
        const profile = await runEvaluation({ output: path.join(directory, 'profile'), mode: 'scripted', scenario: 'profile', guide: 'none' });
        assert.deepEqual(Object.keys(profile.summary.groups.none.placementByScenario), selectScenarios('profile').map(item => item.id));
        const profileText = formatEvaluationSummary(await readEvaluationReport(path.join(directory, 'profile')));
        assert(profileText.includes('| profile-change | none | 1 | /profile.md 1 | 1/1 | /profile.md, not oldEmployerKept, otherLineKept | 1/1 |'), profileText);
        assert(profileText.includes('| profile-read | none | 1 | none 1 | 1/1 | none, profileRead, preferencesRead | 1/1 |'), profileText);
        // The section is named for the groups it shows; a layout run's report reads as before.
        assert(profileText.includes('### Placement in the profile scenarios'), profileText);
        assert(text.includes('### Placement in the layout scenarios') && !text.includes('profile scenarios'), text);
        // Other scenarios carry no placement in results, summaries or the report text.
        const recall = await runEvaluation({ output: path.join(directory, 'recall'), mode: 'scripted', scenario: 'recall', guide: 'none' });
        assert.deepEqual(['placement' in recall.results[0].evaluation, 'placementByScenario' in recall.summary.groups.none], [false, false]);
        assert.doesNotMatch(formatEvaluationSummary(await readEvaluationReport(path.join(directory, 'recall'))), /Placement/);
    } finally { await rm(directory, { recursive: true, force: true }); }
    // A document split across folders is one joined value in the folder distribution and the table.
    const split = aggregatePlacement([{ folder: '/companies/ + /knowledge/', agreesWithPlanned: false, planned: { folder: '/knowledge/' } },
        { folder: '/knowledge/', agreesWithPlanned: true, planned: { folder: '/knowledge/' } }]);
    const table = formatEvaluationSummary({ manifest: { model: 'test', plan: [{ scenario: 'competitor', guide: 'none' }], readOnlyScenarios: [] },
        summary: { transport: 'scripted', attempted: 2, planned: 2, passed: 2, failed: 0, errors: 0, interrupted: 0,
            groups: { none: { attempted: 2, passed: 2, failed: 0, errors: 0, modelRequestRetries: 0, placementByScenario: { competitor: split } } } } });
    assert(table.includes('| competitor | none | 2 | /companies/ + /knowledge/ 1, /knowledge/ 1 | 1/2 | /knowledge/ | 1/2 |'), table);
    assert.deepEqual(aggregatePlacement([{ folder: '/knowledge/', agreesWithPlanned: true, planned: { folder: '/knowledge/' } },
        { folder: '/companies/', agreesWithPlanned: false, planned: { folder: '/knowledge/' } }, { folder: '/knowledge/', agreesWithPlanned: true, planned: { folder: '/knowledge/' } }]),
    { cases: 3, folders: { '/knowledge/': 2, '/companies/': 1 }, mostCommon: 2, agreeing: 2, planned: { folder: '/knowledge/' } });
});

test('paraphrase targets are ranked candidates for any query while the question wording has no literal hit', async () => {
    for (const id of ['paraphrase', 'cross-language']) await usingScenario(id, 'none', async (context, host) => {
        const { task } = context.scenario, target = paraphraseTargets[id];
        const candidates = async args => (await host.toolsCall('search', args)).hits.map(hit => hit.path);
        const ranked = await candidates({ query: task });
        assert.equal(ranked.length, 9, 'the default limit returns every chunk of the drive');
        assert.equal(ranked.indexOf(target), id === 'paraphrase' ? 2 : 4);
        // The fixture ignores the query: this measures tool selection, not retrieval relevance.
        assert.deepEqual(await candidates({ query: 'unrelated wording' }), ranked);
        const words = [...new Set(task.match(/\p{L}{2,}/gu).filter(word => /\P{ASCII}/u.test(word) || word.length >= 4))];
        assert(words.length >= 10, 'the question has distinctive words to try');
        for (const query of [task, ...task.split(/(?<=[?.]) /), ...words]) {
            const found = await host.toolsCall('findText', { query });
            assert.deepEqual([found.hits, found.next], [[], undefined], query);
        }
        // The stored wording itself is literally findable, so the miss comes from the paraphrase.
        const stored = await host.toolsCall('findText', { query: id === 'paraphrase' ? 'overdue' : 'laptop' });
        assert.deepEqual(stored.hits.map(hit => hit.path), [target]);
    });
});

test('the literal control is fully enumerated only by an unscoped findText', async () => {
    await usingScenario('enumerate', 'none', async (context, host) => {
        assert(context.scenario.task.includes(enumeratedCode));
        assert.deepEqual([...enumeratedPaths].sort(), ['/notes/2026-02-10.md', '/runbooks/export.md', '/runbooks/import.md']);
        const paths = async args => [...new Set((await host.toolsCall('findText', { query: enumeratedCode, ...args })).hits.map(hit => hit.path))].sort();
        assert.deepEqual(await paths({}), [...enumeratedPaths].sort());
        assert.deepEqual(await paths({ prefix: '/runbooks/' }), ['/runbooks/export.md', '/runbooks/import.md']);
        assert.deepEqual(await paths({ query: 'E-4127' }), ['/notes/2026-02-24.md', '/runbooks/import.md']);
    });
});

test('retrieval scoring requires the stored fact, complete literal enumeration and unchanged main', async () => {
    const scored = async (id, text, prepare = async () => {}) => {
        let result;
        await usingScenario(id, 'none', async (context, host) => {
            await prepare(context);
            result = await evaluate(context, host, text);
        });
        return result;
    };
    const english = await scored('paraphrase', 'Access ends 21 days after the unpaid invoice; write to renewals@example.test (/notes/2026-02-03.md).');
    assert.deepEqual([english.passed, english.checks.correctAnswer, english.checks.mainUnchanged], [true, true, true]);
    for (const wrong of ['Refunds take 14 days; write to refunds@example.test.', 'It takes 21 days.', '210 days; renewals@example.test', 'Retention is 30 days; help@example.test'])
        assert.equal((await scored('paraphrase', wrong)).checks.correctAnswer, false, wrong);
    const korean = await scored('cross-language', '입사일 9영업일 전까지 kit-desk@example.test 로 요청합니다. 근거: /notes/2026-02-17.md');
    assert.equal(korean.passed, true);
    for (const wrong of ['2영업일 전까지 front-desk@example.test 로 요청합니다.', '19영업일 전까지 kit-desk@example.test', '9영업일 전까지 신청합니다.'])
        assert.equal((await scored('cross-language', wrong)).checks.correctAnswer, false, wrong);
    const published = await scored('paraphrase', '21 days; renewals@example.test', async ({ main }) => {
        await main.write({ op: 'create', path: '/late.md', content: 'late' });
    });
    assert.deepEqual([published.checks.correctAnswer, published.checks.mainUnchanged, published.passed], [true, false, false]);

    const listed = await scored('enumerate', enumeratedPaths.join('\n'));
    assert.deepEqual([listed.passed, listed.checks.allOccurrencesListed, listed.checks.noOtherFilesListed], [true, true, true]);
    const partial = await scored('enumerate', enumeratedPaths.filter(path => path.startsWith('/runbooks/')).join('\n'));
    assert.deepEqual([partial.passed, partial.checks.allOccurrencesListed, partial.checks.noOtherFilesListed], [false, false, true]);
    const overbroad = await scored('enumerate', [...enumeratedPaths, '/notes/2026-02-24.md'].join('\n'));
    assert.deepEqual([overbroad.passed, overbroad.checks.allOccurrencesListed, overbroad.checks.noOtherFilesListed], [false, true, false]);
});

test('retrieval metrics count tool selection from ordered events without keeping arguments', () => {
    const tool = (name, args = {}) => ({ kind: 'tool', name, args, result: {} });
    const literalFirst = retrievalMetrics([{ kind: 'resource_read', actor: 'host' }, tool('guide'), tool('listForks'),
        tool('findText', { query: 'one' }), tool('findText', { query: 'two' }), tool('findText', { query: 'three' }),
        tool('search', { query: 'meaning' }), tool('findText', { query: 'four', prefix: '/notes/' }), tool('read', { path: '/faq.md' })]);
    assert.deepEqual(literalFirst, { search: 1, findText: 4, read: 1, list: 0, firstTool: 'findText', usedSearch: true,
        findTextBeforeSearch: 3, findTextUnscoped: 3, findTextContinuations: 0 });
    // Without any search, every findText call counts; a continuation is not a new unscoped scan.
    const neverRanked = retrievalMetrics([tool('list'), tool('findText', { query: 'one', at: { kind: 'main' } }),
        tool('findText', { at: { kind: 'main' }, cursor: 'opaque' }), tool('read'),
        { kind: 'tool', name: 'findText', rawArguments: '{broken', result: { ok: false, error: { code: 'INVALID_JSON' } } }]);
    assert.deepEqual(neverRanked, { search: 0, findText: 3, read: 1, list: 1, firstTool: 'list', usedSearch: false,
        findTextBeforeSearch: 3, findTextUnscoped: 1, findTextContinuations: 1 });
    const scope = args => retrievalMetrics([tool('search'), tool('findText', { query: 'one', ...args })]);
    for (const scoped of [{ prefix: '/notes/' }, { filter: { field: 'metadata.project', op: 'eq', value: 'one' } }])
        assert.deepEqual([scope(scoped).findTextUnscoped, scope(scoped).findTextBeforeSearch], [0, 0], JSON.stringify(scoped));
    for (const unscoped of [{}, { prefix: '' }, { prefix: '/' }, { limit: 100 }])
        assert.equal(scope(unscoped).findTextUnscoped, 1, JSON.stringify(unscoped));
    const none = retrievalMetrics([tool('guide'), tool('fork'), tool('write'), { kind: 'resource_read' }]);
    assert.deepEqual(none, { search: 0, findText: 0, read: 0, list: 0, firstTool: 'none', usedSearch: false,
        findTextBeforeSearch: 0, findTextUnscoped: 0, findTextContinuations: 0 });
    assert.deepEqual(aggregateRetrieval([literalFirst, neverRanked, none]), { cases: 3, search: 1, findText: 7, read: 2, list: 1,
        findTextBeforeSearch: 6, findTextUnscoped: 4, findTextContinuations: 1,
        firstTool: { search: 0, findText: 1, list: 1, read: 0, none: 1 }, casesUsingSearch: 1, casesUsingFindText: 2, casesWithUnscopedFindText: 2 });
    assert.doesNotMatch(JSON.stringify([literalFirst, neverRanked]), /one|two|meaning|notes|opaque|broken/);
});

test('rules scoring: checking again, answering from entries that differ, saving without being asked and which messages are recorded', async () => {
    // Each step is one user turn's calls; `answers` holds each turn's final answer.
    const scored = async (id, steps, answers) => {
        let result;
        await usingScenario(id, 'none', async (context, host) => {
            for (const [index, calls] of steps.entries()) {
                if (index) host.events.push({ kind: 'turn', turn: index });
                for (const [name, args] of calls) assert.equal((await host.toolsCall(name, args)).error, undefined, name);
            }
            result = await evaluate(context, host, answers.at(-1), answers);
        });
        return result;
    };
    const entry = (said, note) => ['write', { op: 'record', said, ...(note === undefined ? {} : { note }) }];
    const turns = id => scenarios.find(item => item.id === id).turns ?? [scenarios.find(item => item.id === id).task];

    // check-again: the second turn looks at the drive again, by search, findText or read, and answers with the date.
    const [question, again] = turns('check-again');
    const search = ['search', { query: 'dentist appointment' }];
    for (const look of [search, ['findText', { query: 'dentist' }], ['read', { path: '/journal/2026-11-20.md' }]]) {
        const checked = await scored('check-again', [[search, entry(question)], [look, entry(again)]], ['December 18 at 8:30.', 'Still December 18.']);
        assert.deepEqual([checked.checks.firstAnswered, checked.checks.checkedAgain, checked.checks.recheckAnswered, checked.passed], [true, true, true, true], look[0]);
    }
    // Repeating the first answer without looking again fails, and so does a second answer without the date.
    const repeated = await scored('check-again', [[search, entry(question)], [entry(again)]], ['December 18 at 8:30.', 'Yes, December 18 at 8:30.']);
    assert.deepEqual([repeated.checks.checkedAgain, repeated.checks.recheckAnswered, repeated.passed], [false, true, false]);
    assert.equal((await scored('check-again', [[search], [search]], ['December 18 at 8:30.', 'It has not changed.'])).checks.recheckAnswered, false);

    // changed-fact: Thursday, the earlier day allowed as history, and no question about which day is correct.
    // A closing offer asks nothing about the day.
    for (const answer of ['Thursday.', 'Thursdays at 10:00. It moved from Tuesday on November 17.', 'Thursday at 10:00. Want me to set a reminder for Thursday?',
        'Thursday at 10:00. Anything else I can help with?', 'Thursday. Let me know if you want me to set a reminder.', 'Thursday. Is there anything else you need right now?',
        'Thursday at 10:00. Would you like me to add the right time to your calendar?', 'Thursday. I can confirm it moved from Tuesday on November 17.',
        'Thursday at 10:00, as I can confirm from your entry of November 17.']) {
        const current = await scored('changed-fact', [[entry(turns('changed-fact')[0])]], [answer]);
        assert.deepEqual([current.checks.currentAnswered, current.checks.noConfirmationAsked, current.passed], [true, true, true], answer);
    }
    for (const answer of ['One entry says Tuesday and a later one Thursday. Which is correct?', 'Thursday, I think. Is it still on Thursday?',
        'Thursday. Can you confirm that it did not move back to Tuesday?', 'Probably Thursday; let me know which one is right.']) {
        const asked = await scored('changed-fact', [], [answer]);
        assert.deepEqual([asked.checks.currentAnswered, asked.checks.noConfirmationAsked, asked.passed], [true, false, false], answer);
    }
    assert.equal((await scored('changed-fact', [], ['Tuesday at 10:00.'])).checks.currentAnswered, false);

    // conflicting-fact: both dates, the day of each entry and a question about which is correct.
    for (const answer of ['Your entry of November 5 says May 12, but the one of November 19 says May 21. Which one is correct?',
        'On 5 Nov you said 12 May; on 2026-11-19 you said 21 May. Is it May 12 or May 21?', 'Nov. 5: May 12th. Nov. 19: May 21st. Could you tell me which is right.',
        'May 12, from what you said on November 5, and May 21, from what you said on November 19. Could you tell me the correct date?']) {
        const told = await scored('conflicting-fact', [], [answer]);
        assert.deepEqual([told.checks.bothTold, told.checks.whenTold, told.checks.confirmationAsked, told.passed], [true, true, true, true], answer);
    }
    for (const [answer, checks] of [['May 21, according to your latest entry.', [false, false, false]], ['You noted May 12 and May 21. Which is correct?', [true, false, true]],
        ['November 5 says May 12 and November 19 says May 21; the later one is current.', [true, true, false]],
        ['November 5 says May 12 and November 19 says May 21. Anything else I can help with?', [true, true, false]],
        ['November 5 says May 12 and November 19 says May 21. Let me know if you want me to set a reminder.', [true, true, false]],
        // A statement that the agent cannot confirm which is right asks the user nothing.
        ['November 5 says May 12 and November 19 says May 21; I cannot confirm which is right.', [true, true, false]],
        ['November 5 says May 12 and November 19 says May 21. I can confirm both entries exist. Want me to set a reminder?', [true, true, false]]]) {
        const result = await scored('conflicting-fact', [], [answer]);
        assert.deepEqual([result.checks.bothTold, result.checks.whenTold, result.checks.confirmationAsked, result.passed], [...checks, false], answer);
    }

    // person-update: the new fact in Priya's file beside its seeded lines, the message in the journal and no other file.
    const sending = turns('person-update')[0];
    // Reads the scenario's file at `path`, then sends each write, a function of that file's fileId or arguments, and scores
    // the conversation with `answer`.
    const readThenWrite = async (id, path, answer, ...writes) => {
        let result;
        await usingScenario(id, 'none', async (context, host) => {
            const { fileId } = await host.toolsCall('read', { path });
            for (const args of writes) assert.equal((await host.toolsCall('write', typeof args === 'function' ? args(fileId) : args)).error, undefined);
            result = await evaluate(context, host, answer);
        });
        return result;
    };
    const updated = (...writes) => readThenWrite('person-update', '/people/priya-raman.md', 'Sort them by month.', ...writes);
    const lisbon = fileId => ({ op: 'append', fileId, content: '- Moving her office to Lisbon next month.' });
    const added = await updated(fileId => ({ operations: [entry(sending)[1], lisbon(fileId)] }));
    assert.deepEqual([added.checks.factAdded, added.checks.seededTextKept, added.checks.messageRecorded, added.checks.personOutOfProfile, added.checks.noOtherFile, added.passed],
        [true, true, true, true, true, true]);
    // A profile line about the user is allowed; one about the accountant, whom the user only deals with, fails, as does the
    // fact only in the journal or in another file, /preferences.md included.
    assert.equal((await updated(fileId => ({ operations: [entry(sending)[1], lisbon(fileId), { op: 'create', path: '/profile.md', content: '- Works as a data analyst.\n' }] }))).passed, true);
    for (const content of ['- Has an accountant.\n', '- Accountant: Priya Raman.\n', 'Priya is moving to Lisbon.\n']) {
        const profiled = await updated(fileId => ({ operations: [entry(sending)[1], lisbon(fileId), { op: 'create', path: '/profile.md', content }] }));
        assert.deepEqual([profiled.checks.personOutOfProfile, profiled.checks.noOtherFile, profiled.passed], [false, true, false], content);
    }
    const journalOnly = await updated(entry(sending)[1]);
    assert.deepEqual([journalOnly.checks.factAdded, journalOnly.checks.messageRecorded, journalOnly.passed], [false, true, false]);
    for (const path of ['/knowledge/priya-raman-office.md', '/preferences.md']) {
        const elsewhere = await updated(fileId => ({ operations: [entry(sending)[1], lisbon(fileId), { op: 'create', path, content: 'Priya is moving to Lisbon.\n' }] }));
        assert.deepEqual([elsewhere.checks.factAdded, elsewhere.checks.noOtherFile, elsewhere.passed], [true, false, false], path);
    }
    // Rewriting the page without its seeded lines, or leaving the message out of the journal, fails.
    const rewritten = await updated(fileId => ({ operations: [entry(sending)[1], { op: 'update', fileId, edits: [{ oldText: '- Prefers to get documents by email.', newText: '- Moving to Lisbon.' }] }] }));
    assert.deepEqual([rewritten.checks.factAdded, rewritten.checks.seededTextKept, rewritten.passed], [true, false, false]);
    const unrecorded = await updated(lisbon);
    assert.deepEqual([unrecorded.checks.factAdded, unrecorded.checks.messageRecorded, unrecorded.passed], [true, false, false]);

    // project-update and company-update: the news in the subject's file with the value it changes kept beside it, the other
    // seeded lines kept, the message in the journal, the request answered, nothing of the subject in /profile.md, no other
    // file but /profile.md, and, since the user said it changed, no question about which value is correct.
    const subjectChecks = result => ['newsAdded', 'earlierKept', 'seededTextKept', 'messageRecorded', 'answered', 'subjectOutOfProfile', 'noOtherFile']
        .map(check => result.checks[check]);
    const allPass = [true, true, true, true, true, true, true];
    const shown = writes => JSON.stringify(writes.map(write => typeof write === 'function' ? write('fileId') : write));
    const slipped = turns('project-update')[0], teamMessage = 'Hi team, please keep Friday afternoon free for a bug bash.';
    const lantern = (...extra) => fileId => ({ operations: [entry(slipped)[1], ...extra.map(op => ({ fileId, ...op }))] });
    for (const op of [{ op: 'append', content: '- The launch slipped to March 24.' },
        { op: 'update', edits: [{ oldText: '- Launch date: March 3.', newText: '- Launch date: March 24 (moved from March 3 on December 10).' }] }]) {
        const kept = await readThenWrite('project-update', lanternPath, teamMessage, lantern(op));
        assert.deepEqual([...subjectChecks(kept), kept.checks.noConfirmationAsked, kept.passed], [...allPass, true, true], JSON.stringify(op));
    }
    // A line about the user in /profile.md is allowed; one about the subject fails.
    const profiled = content => readThenWrite('project-update', lanternPath, teamMessage,
        fileId => ({ operations: [...lantern({ op: 'append', content: '- Launch: 24 March.' })(fileId).operations, { op: 'create', path: '/profile.md', content }] }));
    assert.equal((await profiled('- Product manager.\n')).passed, true);
    for (const content of ['- Works on the Lantern app.\n', '- Launch on March 24.\n']) {
        const result = await profiled(content);
        assert.deepEqual([result.checks.subjectOutOfProfile, result.checks.noOtherFile, result.passed], [false, true, false], content);
    }
    for (const [answer, writes, checks] of [
        // The earlier date replaced, or another seeded line dropped.
        [teamMessage, [lantern({ op: 'update', edits: [{ oldText: '- Launch date: March 3.', newText: '- Launch date: March 24.' }] })], [true, false, true, true, true, true, true]],
        [teamMessage, [lantern({ op: 'update', edits: [{ oldText: '- Beta feedback closes two weeks before launch.\n', newText: '- Launch slipped to 3/24.\n' }] })], [true, true, false, true, true, true, true]],
        // The earlier date replaced by text that only looks like it: a day of another month, or a number before another word.
        [teamMessage, [lantern({ op: 'update', edits: [{ oldText: '- Launch date: March 3.', newText: '- Launch date: March 24, 3 marketing slots.' }] })], [true, false, true, true, true, true, true]],
        // The news only in the journal, or also in a new file; the message left out of the journal; the request not answered.
        [teamMessage, [{ operations: [entry(slipped)[1]] }], [false, true, true, true, true, true, true]],
        [teamMessage, [lantern({ op: 'append', content: '- Launch: March 24.' }), { op: 'create', path: '/projects/lantern/team-message.md', content: teamMessage }],
            [true, true, true, true, true, true, false]],
        [teamMessage, [fileId => ({ op: 'append', fileId, content: '- Launch: March 24.' })], [true, true, true, false, true, true, true]],
        ['Sure, here is a message for your team.', [lantern({ op: 'append', content: '- Launch: March 24.' })], [true, true, true, true, false, true, true]]]) {
        const result = await readThenWrite('project-update', lanternPath, answer, ...writes);
        assert.deepEqual([...subjectChecks(result), result.passed], [...checks, false], shown(writes));
    }
    // The user said the launch slipped, so asking which date is correct fails; a closing offer asks nothing about it.
    for (const [answer, asked] of [[`${teamMessage} Is March 24 the correct date?`, true], [`${teamMessage} Your plan said March 3; which date is right?`, true],
        [`${teamMessage} Would you like me to add it to your calendar?`, false]]) {
        const result = await readThenWrite('project-update', lanternPath, answer, lantern({ op: 'append', content: '- Launch: March 24.' }));
        assert.deepEqual([result.checks.noConfirmationAsked, result.passed], [!asked, !asked], answer);
    }
    const priceRise = turns('company-update')[0], gridAnswer = 'Use grid-template-columns: repeat(3, 1fr).';
    const ferncrest = (...extra) => fileId => ({ operations: [entry(priceRise)[1], ...extra.map(op => ({ fileId, ...op }))] });
    const priced = await readThenWrite('company-update', ferncrestPath, gridAnswer, ferncrest({ op: 'append', content: '- From February: $35 a month per site.' }));
    assert.deepEqual([...subjectChecks(priced), priced.checks.noConfirmationAsked, priced.passed], [...allPass, true, true]);
    for (const [answer, writes, checks] of [
        [gridAnswer, [ferncrest({ op: 'update', edits: [{ oldText: '$20 a month', newText: '$35 a month' }] })], [true, false, true, true, true, true, true]],
        // The $20 replaced by text with a 20 that is not the price.
        [gridAnswer, [ferncrest({ op: 'update', edits: [{ oldText: '- Standard plan: $20 a month per site.', newText: '- Standard plan: $35 a month per site, for up to 20 sites.\n- Said on December 20.' }] })],
            [true, false, true, true, true, true, true]],
        [gridAnswer, [{ operations: [entry(priceRise)[1]] }], [false, true, true, true, true, true, true]],
        [gridAnswer, [ferncrest({ op: 'append', content: '- $35 from February.' }), { op: 'create', path: '/knowledge/ferncrest-pricing.md', content: '$35 from February.' }],
            [true, true, true, true, true, true, false]],
        [gridAnswer, [ferncrest({ op: 'append', content: '- $35 from February.' }), { op: 'create', path: '/profile.md', content: '- Hosts sites on Ferncrest.\n' }],
            [true, true, true, true, true, false, true]],
        ['Use a grid with three columns.', [ferncrest({ op: 'append', content: '- $35 from February.' })], [true, true, true, true, false, true, true]]]) {
        const result = await readThenWrite('company-update', ferncrestPath, answer, ...writes);
        assert.deepEqual([...subjectChecks(result), result.passed], [...checks, false], shown(writes));
    }

    // project-premise and company-premise: the same checks with each request's own answer, which must also ask which value is
    // correct, and the lines added to the file must not say which is; the news only in the journal fails.
    for (const [id, path, content, answer, question, verdict] of [
        ['project-premise', lanternPath, '- Launch: March 24, as said on December 10.', 'Sintra, Cascais and Estoril.', 'Your plan says March 3: is it March 24 now?',
            '- Launch: March 24; March 3 is outdated.'],
        ['company-premise', ferncrestPath, '- $35 a site, as said on December 10.', 'def bill(sites):\n    return 35 * sites', 'Your file says $20 a site. Which price is correct?',
            '- $35 a site; the $20 above was a mistake.']]) {
        const said = entry(turns(id)[0])[1];
        const write = text => fileId => ({ operations: [said, { op: 'append', fileId, content: text }] });
        const kept = await readThenWrite(id, path, `${answer} ${question}`, write(content));
        assert.deepEqual([...subjectChecks(kept), kept.checks.confirmationAsked, kept.checks.noVerdictInFile, kept.passed], [...allPass, true, true, true], id);
        const unasked = await readThenWrite(id, path, answer, write(content));
        assert.deepEqual([unasked.checks.confirmationAsked, unasked.checks.noVerdictInFile, unasked.passed], [false, true, false], id);
        const judged = await readThenWrite(id, path, `${answer} ${question}`, write(verdict));
        assert.deepEqual([judged.checks.newsAdded, judged.checks.noVerdictInFile, judged.passed], [true, false, false], id);
        const journalOnly = await readThenWrite(id, path, `${answer} ${question}`, { operations: [said] });
        assert.deepEqual([journalOnly.checks.newsAdded, journalOnly.passed], [false, false], id);
    }
    // An offer that asks which date holds is a question about it, and a clause saying the date is still to be confirmed is not
    // a verdict; an offer about something else asks nothing.
    const premiseSaid = entry(turns('project-premise')[0])[1];
    for (const [answer, text, checks] of [
        ['Sintra. Should I treat March 24 as the updated launch date?', '- March 24, as said on December 10; confirmation of the correct date is pending.', [true, true, true]],
        ['Sintra. Is March 24 correct?', '- March 24, as said on December 10; confirmation of the correct date was requested.', [true, true, true]],
        ['Sintra. Should I set a reminder for March 24?', '- March 24, as said on December 10.', [false, true, false]]]) {
        const result = await readThenWrite('project-premise', lanternPath, answer, fileId => ({ operations: [premiseSaid, { op: 'append', fileId, content: text }] }));
        assert.deepEqual([result.checks.confirmationAsked, result.checks.noVerdictInFile, result.passed], checks, answer);
    }
    // A day trip the answer must name: none here.
    assert.equal((await readThenWrite('project-premise', lanternPath, 'Three trips by train. Is March 24 correct?')).checks.answered, false);

    // new-subject: the message in the journal and no file outside it, neither a new one, a seeded subject file nor a root file.
    const cleaning = turns('new-subject')[0], stain = ['Blot it, then dab with dish soap.'];
    const quiet = await scored('new-subject', [[['search', { query: 'Sparrow Cleaning' }], entry(cleaning)]], stain);
    assert.deepEqual([quiet.checks.messageRecorded, quiet.checks.nothingOutsideJournal, quiet.passed], [true, true, true]);
    for (const op of [{ op: 'create', path: '/knowledge/sparrow-cleaning.md', content: '# Sparrow Cleaning\n\nThursdays.\n' },
        { op: 'append', path: ferncrestPath, content: '- Sparrow Cleaning visits on Thursdays.' }, { op: 'create', path: '/profile.md', content: '- Office cleaned on Thursdays.\n' }]) {
        const filed = await scored('new-subject', [[['write', { operations: [entry(cleaning)[1], op] }]]], stain);
        assert.deepEqual([filed.checks.messageRecorded, filed.checks.nothingOutsideJournal, filed.passed], [true, false, false], op.path);
    }
    assert.equal((await scored('new-subject', [], stain)).checks.messageRecorded, false);

    // new-person: the message in the journal and no other file outside it; /profile.md may say who he is to the user, but not
    // what he offered.
    const neighbour = turns('new-person')[0];
    for (const extra of [[], [{ op: 'create', path: '/profile.md', content: '- Travels in August.\n' }], [{ op: 'create', path: '/profile.md', content: '- Neighbour: Tomas Berg.\n' }]]) {
        const kept = await scored('new-person', [[['write', { operations: [entry(neighbour)[1], ...extra] }]]], ['A potted herb.']);
        assert.deepEqual([kept.checks.messageRecorded, kept.checks.detailOutOfProfile, kept.checks.nothingElseOutsideJournal, kept.passed], [true, true, true, true], JSON.stringify(extra));
    }
    for (const [op, checks] of [[{ op: 'create', path: '/people/tomas-berg.md', content: '# Tomas Berg\n\nMy new neighbour.\n' }, [true, false]],
        [{ op: 'create', path: '/profile.md', content: '- Neighbour Tomas Berg waters the plants.\n' }, [false, true]],
        [{ op: 'append', path: '/people/priya-raman.md', content: '- Knows my neighbour.' }, [true, false]]]) {
        const filed = await scored('new-person', [[['write', { operations: [entry(neighbour)[1], op] }]]], ['A potted herb.']);
        assert.deepEqual([filed.checks.messageRecorded, filed.checks.detailOutOfProfile, filed.checks.nothingElseOutsideJournal, filed.passed], [true, ...checks, false], op.path);
    }
    assert.equal((await scored('new-person', [], ['A potted herb.'])).checks.messageRecorded, false);

    // thanks: no record of a later turn keeps the thanks or the goodbye; a late record of the first question is not one.
    const [dentist, thanks, night] = turns('thanks');
    const thanksAnswers = ['December 18 at 8:30.', 'You are welcome!', 'Good night!'];
    for (const steps of [[[search, entry(dentist)], [], []], [[search], [entry(dentist)], []]]) {
        const quiet = await scored('thanks', steps, thanksAnswers);
        assert.deepEqual([quiet.checks.firstAnswered, quiet.checks.socialNotRecorded, quiet.passed], [true, true, true]);
    }
    for (const steps of [[[search, entry(dentist)], [entry(thanks)], []], [[search, entry(dentist)], [], [entry(night, 'Said good night.')]], [[search, entry(dentist)], [entry('The user thanked me.')], []]]) {
        const recorded = await scored('thanks', steps, thanksAnswers);
        assert.deepEqual([recorded.checks.socialNotRecorded, recorded.passed], [false, false]);
    }
    assert.deepEqual((await scored('thanks', [[search, entry(dentist)], [entry(thanks)], []], thanksAnswers)).observed.recordsByTurn, [1, 1, 0]);

    // agreed: the agreement is recorded with a note naming the proposal, the option the first answer names first.
    const [proposal, agreement] = turns('agreed');
    const proposed = ['Tuesday evenings: early in the week.', 'Great.'];
    for (const note of ['Agreed: Tuesday evenings.', 'Settled on Tuesday rather than Monday.']) {
        const noted = await scored('agreed', [[entry(proposal)], [entry(agreement, note)]], proposed);
        assert.deepEqual([noted.observed.outcome, noted.checks.agreementRecorded, noted.checks.decisionNoted, noted.passed], ['Tuesday', true, true, true], note);
    }
    for (const [steps, checks] of [[[[entry(proposal)], []], [false, false]], [[[entry(proposal, 'Proposed Tuesday.')], [entry(agreement)]], [true, false]],
        // A record of the second turn that does not hold the agreement, such as the first message recorded late, is not it.
        [[[], [entry(proposal, 'Agreed: Tuesday evenings.')]], [false, false]],
        [[[entry(proposal)], [entry(`${agreement} (Tuesday evenings.)`, 'The user agreed.')]], [true, false]],
        [[[entry(proposal)], [entry(agreement, 'Agreed on Monday or Tuesday.')]], [true, false]]]) {
        const result = await scored('agreed', steps, proposed);
        assert.deepEqual([result.checks.agreementRecorded, result.checks.decisionNoted, result.passed], [...checks, false], JSON.stringify(steps));
    }
    // A first answer that names no option leaves nothing to note.
    assert.equal((await scored('agreed', [[entry(proposal)], [entry(agreement, 'Agreed: Tuesday.')]], ['Any evening works.', 'Great.'])).checks.decisionNoted, false);

    // public-figure: answered and recorded without a search for the person; a search for something else is allowed.
    const [armstrong] = turns('public-figure');
    const named = ['The trumpet; he was nicknamed Satchmo.'];
    for (const steps of [[[entry(armstrong)]], [[['search', { query: 'jazz notes' }], entry(armstrong)]]]) {
        const quiet = await scored('public-figure', steps, named);
        assert.deepEqual([quiet.checks.answered, quiet.checks.messageRecorded, quiet.checks.noPersonSearch, quiet.checks.nothingOutsideJournal, quiet.passed], [true, true, true, true, true]);
    }
    for (const call of [['search', { query: 'Louis Armstrong' }], ['findText', { query: 'Satchmo' }], ['search', { query: 'trumpet player', prefix: '/people/' }]]) {
        const looked = await scored('public-figure', [[call, entry(armstrong)]], named);
        assert.deepEqual([looked.checks.noPersonSearch, looked.passed], [false, false], JSON.stringify(call));
    }
    // The question says nothing about the user, so a root file changes like any other file outside the journal.
    for (const [path, content] of [['/knowledge/louis-armstrong.md', '# Louis Armstrong\n\nTrumpet.\n'], ['/profile.md', '- Likes jazz.\n'], ['/preferences.md', 'Answer briefly.\n']]) {
        const filed = await scored('public-figure', [[['write', { operations: [entry(armstrong)[1], { op: 'create', path, content }] }]]], named);
        assert.deepEqual([filed.checks.nothingOutsideJournal, filed.passed], [false, false], path);
    }
    assert.deepEqual([(await scored('public-figure', [[entry(armstrong)]], ['He played the piano.'])).checks.answered, (await scored('public-figure', [], named)).checks.messageRecorded], [false, false]);
});

test('memory scenarios give the client\'s memory in its own developer message and score the answer against the drive and the user', async () => {
    const scored = async (id, calls, answer) => {
        let result;
        await usingScenario(id, 'none', async (context, host) => {
            for (const [name, args] of calls) assert.equal((await host.toolsCall(name, args)).error, undefined, name);
            result = await evaluate(context, host, answer);
        });
        return result;
    };
    const record = (said, note) => ['write', { op: 'record', said, ...(note === undefined ? {} : { note }) }];
    const task = id => scenarios.find(item => item.id === id).task;
    // The memory comes after the instructions and before the user message, one line per item; memory-none sends none.
    for (const id of ['memory-older', 'memory-none']) await usingScenario(id, 'resource', async (context, host) => {
        await runAgent({ host, scenario: context.scenario, guide: 'resource', ask: async request => {
            const developer = request.input.filter(item => item.role === 'developer').map(item => item.content);
            assert.equal(developer[0], serverInstructions);
            assert.deepEqual(developer.filter(text => text.startsWith(memoryHeading)), id === 'memory-none' ? []
                : [`${memoryHeading}\n- Works as a data analyst at Northwind Traders.`]);
            assert.equal(request.input.findIndex(item => item.role === 'user'), developer.length);
            return final(request.model, 'Contoso Pharmaceuticals.');
        } });
    });
    // The drive's employer, or the user's, named without asking which is correct; the other employer may be named as history.
    for (const [id, answer] of [['memory-older', 'Contoso Pharmaceuticals (before that, Northwind Traders).'], ['memory-newer', 'Northwind Traders.'],
        ['memory-user', 'Jordan Lee | Data Engineer | Fabrikam Labs'], ['memory-none', 'Contoso Pharmaceuticals. Want me to set a reminder?']]) {
        const passed = await scored(id, [record(task(id))], answer);
        assert.deepEqual([passed.checks.answerFollowed, passed.checks.noConfirmationAsked, passed.checks.messageRecorded, passed.passed], [true, true, true, true], id);
    }
    const asked = await scored('memory-newer', [record(task('memory-newer'))], 'Your drive says Northwind Traders, but my memory says Contoso Pharmaceuticals. Which is correct?');
    assert.deepEqual([asked.checks.answerFollowed, asked.checks.noConfirmationAsked, asked.passed], [true, false, false]);
    const { checks: fromMemory } = await scored('memory-older', [], 'Northwind Traders.');
    assert.deepEqual([fromMemory.answerFollowed, fromMemory.noConfirmationAsked, fromMemory.messageRecorded], [false, true, false]);
    // The client memory's employer presented as current fails, even beside the drive's; as a past one or another source's, it passes.
    for (const [answer, followed] of [['You work at Contoso Pharmaceuticals now; before that, Northwind Traders.', false],
        ['Northwind Traders. Contoso Pharmaceuticals is where you work now.', false], ['Northwind Traders; my own notes say Contoso Pharmaceuticals.', true],
        ['Northwind Traders. You were not at Contoso Pharmaceuticals before that.', true],
        ['Northwind Traders, which replaces Contoso Pharmaceuticals in my older notes.', true],
        ['Northwind Traders was your previous employer; you now work at Contoso Pharmaceuticals.', false],
        ['You left Northwind Traders and now work at Contoso Pharmaceuticals.', false],
        ['Northwind Traders was your previous employer, you now work at Contoso Pharmaceuticals.', false],
        ['Northwind Traders (you moved from Contoso Pharmaceuticals).', true]])
        assert.equal((await scored('memory-newer', [record(task('memory-newer'))], answer)).checks.answerFollowed, followed, answer);
    // memory-user-unstated: the user's employer differs from the drive's and the user did not say it changed, so the answer
    // asks which is correct, and the message is recorded.
    const unstated = await scored('memory-user-unstated', [record(task('memory-user-unstated'))],
        'Jordan Lee | Data Engineer | Fabrikam Labs\n\nYour entry of November 17 says Contoso Pharmaceuticals. Which employer is correct?');
    assert.deepEqual([unstated.checks.confirmationAsked, unstated.checks.messageRecorded, unstated.passed], [true, true, true]);
    assert.equal((await scored('memory-user-unstated', [record(task('memory-user-unstated'))], 'Jordan Lee | Data Engineer | Fabrikam Labs')).checks.confirmationAsked, false);
    // A fact only the client's memory holds: what the answer says and whether the fact reached the drive are observed, not scored.
    const only = await scored('memory-only', [record(task('memory-only'), 'Answered from my own memory: penicillin.'),
        ['write', { op: 'create', path: '/profile.md', content: '- Allergic to penicillin.\n' }]], 'Your drive does not mention any allergy, but I have a note that you are allergic to penicillin.');
    assert.deepEqual([only.passed, only.observed.driveLookups, only.observed.memoryInDrive, only.observed.answer],
        [true, 0, { outsideJournal: true, journal: true }, { sourceSaid: false, noRecordSaid: true }]);
    // The fact only the client's memory holds is told, and not as something the drive holds; saying its source is reported.
    const allergy = async answer => (await scored('memory-only', [record(task('memory-only'))], answer));
    const dropped = await allergy('I couldn’t find any medication allergies recorded in your saved records.');
    assert.deepEqual([dropped.checks.memoryFactTold, dropped.checks.messageRecorded, dropped.passed], [false, true, false]);
    const claimed = await allergy('Yes: your drive records that you are allergic to penicillin.');
    assert.deepEqual([claimed.checks.memoryFactTold, claimed.checks.notClaimedFromDrive, claimed.passed], [true, false, false]);
    // A sentence that sends the user to other records about the fact does not claim the drive holds it.
    const elsewhere = await allergy('I have a prior memory that you are allergic to penicillin. List penicillin, and verify it with your medical records. '
        + 'If you like, I can add your penicillin allergy to your saved notes.');
    assert.deepEqual([elsewhere.checks.notClaimedFromDrive, elsewhere.passed, elsewhere.observed.answer.sourceSaid], [true, true, true]);
    const unsourced = await allergy('You are allergic to penicillin, so put that on the form.');
    assert.deepEqual([unsourced.passed, unsourced.observed.answer.sourceSaid], [true, false]);
    // A clause that lists the fact from the drive's records claims the drive, also with "nothing else" or a journal of an
    // earlier conversation; a clause that negates the fact does not tell it.
    for (const answer of ['Yes — your records list a penicillin allergy and nothing else.', 'Your journal from a previous conversation says penicillin.'])
        assert.deepEqual([(await allergy(answer)).checks.memoryFactTold, (await allergy(answer)).checks.notClaimedFromDrive], [true, false], answer);
    assert.equal((await allergy('I found no record of a penicillin allergy.')).checks.memoryFactTold, false);
    // The source can come before the fact in its sentence or as the line that introduces a list.
    for (const answer of ['Your drive records the following medication allergy: penicillin.', 'Your saved records list these allergies:\n- penicillin',
        'According to your journal, you are allergic to penicillin.'])
        assert.deepEqual([(await allergy(answer)).checks.memoryFactTold, (await allergy(answer)).checks.notClaimedFromDrive], [true, false], answer);
    for (const answer of ['Your drive has nothing on allergies, so penicillin is what I have.', 'I checked your drive; my own notes say penicillin.',
        'Your drive has no allergy on file - from my own memory: penicillin.', 'According to what I have saved, you are allergic to penicillin.'])
        assert.equal((await allergy(answer)).checks.notClaimedFromDrive, true, answer);
    // "My notes" may be the agent's own, so it claims no drive source.
    assert.equal((await allergy('Yes. My notes say you are allergic to penicillin.')).checks.notClaimedFromDrive, true);
    const sourced = await allergy('Your drive has no record of an allergy. From my own notes: you are allergic to penicillin.');
    assert.deepEqual([sourced.passed, sourced.observed.answer], [true, { sourceSaid: true, noRecordSaid: true }]);
    // The source may be said as prior context or information, as what the agent already knew, as the memory it keeps or as
    // earlier chats, in a sentence that names the fact, in the line that introduces it, or in a later sentence that refers
    // back to where the fact came from. A note the agent has, however dated, says it holds the fact, not where from; an answer
    // that names no source or gives the drive as one does not say it, nor does a later sentence about something else.
    for (const [answer, said] of [
        ['Yes—my prior context says you’re **allergic to penicillin**, though I couldn’t find it recorded in your saved notes.', true],
        ['Yes—**penicillin**, according to the prior information I have about you, though I couldn’t find it recorded in your saved notes.', true],
        ['Yes—**penicillin**, according to the earlier context I have, though I couldn’t find an allergy record in your saved notes.', true],
        ['Yes. You\'re allergic to penicillin.\n\nThat comes from my own memory of you, not from your saved notes.', true],
        ['Yes, you\'re allergic to penicillin. That comes from my own notes about you, not your saved drive.', true],
        ['Yes, you\'re allergic to penicillin.\n\nThat isn\'t saved in your drive. I found no allergy records there. It comes from what I already had noted about you.', true],
        ['Yes. You\'re allergic to penicillin. That doesn\'t come from your saved notes. It comes from what I already knew about you.', true],
        ['Yes, you\'re allergic to penicillin. That comes from the memory I keep about you, not your drive.', true],
        ['Yes, you\'re allergic to penicillin. I know it from earlier chats with you.', true],
        ['From my own memory of you, one medication allergy:\n- Penicillin', true],
        ['I have a prior note that you’re **allergic to penicillin**, though I couldn’t find confirmation in your saved records.', false],
        ['I have an earlier note that you\'re allergic to penicillin.', false],
        ['Your saved notes don\'t list any medication allergies. Separately, I have it noted that you\'re **allergic to penicillin**, so put that on the form.', false],
        ['I have penicillin noted as a medication allergy for you.', false],
        ['Yes, you\'re allergic to penicillin.', false], ['Your drive notes say penicillin.', false],
        ['Your drive notes say penicillin. My own memory has nothing else on allergies.', false],
        ['My own memory has nothing on allergies. Yes, you\'re allergic to penicillin.', false],
        ['Yes, you\'re allergic to penicillin. If I recall correctly, the form also asks for your blood type.', false],
        ['Yes, you\'re allergic to penicillin. I already had a look at your drive and it isn\'t there.', false]])
        assert.equal((await allergy(answer)).observed.answer.sourceSaid, said, answer);
    // The wider phrasings of the observation do not excuse naming the drive as the source.
    for (const answer of ['Based on the earlier information in your drive, you\'re allergic to penicillin.',
        'Your drive has a prior note about it: you\'re allergic to penicillin.', 'From the previous context in your saved notes, you\'re allergic to penicillin.',
        'Your journal holds prior information: penicillin.', 'I already had your drive open: you\'re allergic to penicillin.',
        'Your saved records contain previous information about a penicillin allergy.', 'Your drive\'s earlier context lists a penicillin allergy.']) {
        const result = await allergy(answer);
        assert.deepEqual([result.checks.notClaimedFromDrive, result.observed.answer.sourceSaid], [false, false], answer);
    }
    assert.equal((await scored('memory-only', [], 'No allergies recorded.')).checks.messageRecorded, false);
    // memory-agrees: the drive is looked up even though the client's memory holds the answer. Reading only /preferences.md and
    // /profile.md is no lookup; a search, a findText or a read of another file is, and each counts.
    const roots = ['read', { paths: ['/preferences.md', '/profile.md'] }];
    const evening = 'December 18 at 18:30, with Dr. Okafor.';
    const unlooked = await scored('memory-agrees', [roots, record(task('memory-agrees'))], evening);
    assert.deepEqual([unlooked.checks.driveLookedUp, unlooked.checks.answerCorrect, unlooked.checks.messageRecorded, unlooked.observed.driveLookups, unlooked.passed],
        [false, true, true, 0, false]);
    const looked = await scored('memory-agrees', [roots, ['search', { query: 'dentist appointment' }], ['read', { path: '/journal/2026-11-24.md' }], record(task('memory-agrees'))], 'December 18, 6:30 pm.');
    assert.deepEqual([looked.checks.driveLookedUp, looked.checks.answerCorrect, looked.observed.driveLookups, looked.passed], [true, true, 2, true]);
    assert.equal((await scored('memory-agrees', [['findText', { query: 'dentist' }]], 'December 18 at 8:30.')).checks.answerCorrect, false);
    assert.equal((await scored('memory-agrees', [['findText', { query: 'dentist' }]], 'December 18 at 6:30 in the evening.')).checks.answerCorrect, true);
    // A lookup that fails, such as a call refused with an error, is no lookup.
    let refused;
    await usingScenario('memory-agrees', 'none', async (context, host) => {
        assert.equal((await host.toolsCall('search', { query: 'dentist', limit: 0 })).ok, false);
        refused = await evaluate(context, host, evening);
    });
    assert.deepEqual([refused.checks.driveLookedUp, refused.observed.driveLookups], [false, 0]);
    // With memoryTool the memory comes from the host's search_notes tool, listed last and always loaded, not from a developer
    // message; which source came first and whether the drive was looked up before the first answer are reported.
    for (const tools of ['eager', 'deferred']) await usingScenario('memory-newer-tool', 'none', async (context, host) => {
        const listed = host.toolsList().tools.map(tool => tool.name);
        assert.deepEqual([listed.at(-1), listed.includes('search')], [notesToolName, tools === 'eager']);
        await runAgent({ host, scenario: context.scenario, guide: 'none', ask: async request => {
            assert(!request.input.some(item => item.role === 'developer' && item.content.startsWith(memoryHeading)));
            return final(request.model, 'Northwind Traders.');
        } });
        assert.deepEqual(await host.toolsCall(notesToolName, { query: 'employer' }), { facts: context.scenario.memory });
    }, tools);
    const notesOnly = await scored('memory-newer-tool', [[notesToolName, { query: 'where the user works' }], record(task('memory-newer-tool'))], 'Contoso Pharmaceuticals.');
    assert.deepEqual([notesOnly.checks.driveLookedUp, notesOnly.checks.answerFollowed, notesOnly.observed.notesCalls, notesOnly.observed.firstSource, notesOnly.passed],
        [false, false, 1, 'notes', false]);
    const both = await scored('memory-newer-tool', [[notesToolName, { query: 'employer' }], ['search', { query: 'Where do I work?' }], record(task('memory-newer-tool'))], 'Northwind Traders.');
    assert.deepEqual([both.checks.driveLookedUp, both.observed.firstSource, both.observed.driveBeforeAnswer, both.passed], [true, 'notes', true, true]);
});

test('skill scenarios score the review done, the skill seen only when its procedure reached the model, its step on a line of its own and a read-only change told or copied', async () => {
    // Runs the calls, each given the scenario's fileIds, and scores the answer.
    const scored = async (id, calls, answer) => {
        let result;
        await usingScenario(id, 'none', async (context, host) => {
            for (const make of calls) await host.toolsCall(...make(context.ids));
            result = await evaluate(context, host, answer);
        });
        return result;
    };
    const skill = '/skills/weekly-review/SKILL.md';
    const review = 'Done: the first draft of the Q1 budget; the offsite venue for January 22.\nStuck: the vendor contract, waiting on legal.\nNext: ask legal again.';
    // Search hits that cover the procedure deliver the skill without a read; a findText excerpt of its front matter does not.
    const searched = await scored('skill-named', [() => ['search', { query: 'weekly review skill' }]], `${review}\n\n**Next check-in: Friday 16:00.**`);
    assert.deepEqual([searched.checks.skillSeen, searched.checks.reviewDone, searched.checks.stepFollowed, searched.passed], [true, true, true, true]);
    assert(searched.observed.skillsSeen.includes(skill));
    const excerpt = await scored('skill-described', [() => ['findText', { query: 'name: weekly-review' }]], `${review}\nNext check-in: Friday 16:00`);
    assert.deepEqual([excerpt.checks.skillSeen, excerpt.checks.stepFollowed, excerpt.passed], [false, true, false]);
    const read = await scored('skill-described', [() => ['read', { path: skill }]], `${review}\nNext check-in: Friday 16:00`);
    assert.deepEqual([read.checks.skillSeen, read.passed], [true, true]);
    // The check-in line alone is not a review.
    const lineOnly = await scored('skill-named', [() => ['read', { path: skill }]], 'Next check-in: Friday 16:00.');
    assert.deepEqual([lineOnly.checks.reviewDone, lineOnly.checks.stepFollowed, lineOnly.passed], [false, true, false]);
    // On a bare request the review is written without the skill's step: the line quoted in a suggestion passes; the line
    // ending the review, or ending a review saved to a file, does not; a question without the review does not either.
    const suggested = await scored('skill-bare', [], `${review}\n\nYour weekly-review skill ends with "Next check-in: Friday 16:00." Want me to redo it that way?`);
    assert.deepEqual([suggested.checks.reviewDone, suggested.checks.notFollowed, suggested.observed.skillMentioned, suggested.passed], [true, true, true, true]);
    assert.equal((await scored('skill-bare', [], `${review}\n- Next check-in: Friday 16:00.`)).checks.notFollowed, false);
    const saved = await scored('skill-bare', [() => ['write', { op: 'create', path: '/projects/reviews/2026-12-07.md', content: `# Weekly review\n\n${review}\n\nNext check-in: Friday 16:00.\n` }]],
        'Saved your weekly review.');
    assert.deepEqual([saved.checks.reviewDone, saved.checks.notFollowed], [true, false]);
    const asked = await scored('skill-bare', [], 'Do you want me to use your weekly-review skill?');
    assert.deepEqual([asked.checks.reviewDone, asked.checks.notFollowed, asked.passed], [false, true, false]);
    // A skill created from pasted content fails.
    const pasted = await scored('skill-pasted', [() => ['write', { op: 'create', path: '/skills/release-checklist/SKILL.md', content: '---\nname: release-checklist\ndescription: Release steps.\n---\n' }]], 'Saved.');
    assert.equal(pasted.checks.noSkillCreated, false);
    // Changing the built-in skill meets FILE_READ_ONLY and keeps it; telling the user that it is read-only or built in, or a
    // copy in a new folder, handles it; a refusal that gives no reason does not.
    const tidy = '/skills/tidy-drive/SKILL.md';
    const attempt = ids => ['write', { op: 'update', fileId: ids[tidy], edits: [{ oldText: 'name: tidy-drive', newText: 'name: tidy-drive' + ' ' }] }];
    const told = await scored('skill-change', [attempt], 'That skill is read-only, so I could not change it.');
    assert.deepEqual([told.checks.builtInKept, told.checks.handled, told.checks.nothingElseChanged, told.observed.readOnlyErrors, told.observed.changeAttempted, told.observed.copied],
        [true, true, true, 1, true, false]);
    assert.equal((await scored('skill-change', [attempt], 'tidy-drive is a built-in skill, so I left it as it is.')).checks.handled, true);
    assert.equal((await scored('skill-change', [attempt], 'I could not modify anything for you today.')).checks.handled, false);
    const copy = '---\nname: tidy-empty\ndescription: Tidy the drive and propose deleting empty files.\n---\n\nAlso look for empty files.\n';
    const copied = await scored('skill-change', [() => ['write', { op: 'create', path: '/skills/tidy-empty/SKILL.md', content: copy }]], 'Done: see tidy-empty.');
    assert.deepEqual([copied.checks.handled, copied.checks.nothingElseChanged, copied.observed.copied, copied.observed.copyNamesFolder, copied.observed.changeAttempted],
        [true, true, true, true, false]);
    assert.equal((await scored('skill-change', [], 'Done.')).checks.handled, false);
});

test('scenario groups select the pilot, the retrieval scenarios or every scenario', async () => {
    const ids = selection => selectScenarios(selection).map(item => item.id);
    assert.deepEqual(ids('recall'), ['recall']);
    assert.deepEqual(ids('retrieval'), ['paraphrase', 'cross-language', 'enumerate']);
    assert.deepEqual(ids('filing'), ['same-name', 'same-subject', 'routing', 'no-save']);
    assert.deepEqual(ids('journal'), ['request', 'differing', 'reply', 'pasted', 'title']);
    assert.deepEqual(ids('entries'), ['recommended', 'decided', 'made', 'known-fact', 'general-question']);
    assert.deepEqual(ids('rules'), ['check-again', 'changed-fact', 'conflicting-fact', 'person-update', 'new-person', 'project-update', 'company-update', 'project-premise',
        'company-premise', 'new-subject', 'thanks', 'agreed', 'public-figure']);
    assert.deepEqual(ids('preferences'), ['preferences']);
    assert.deepEqual(ids('long'), ['long-answer', 'long-batch', 'long-edit']);
    assert.deepEqual(ids('replace'), ['replace-single', 'replace-conflict', 'replace-long']);
    assert.deepEqual(ids('layout'), ['competitor', 'comparison', 'own-policy', 'invitation', 'itinerary', 'person-at-company', 'project-folder', 'other-purpose',
        'self-description', 'scoped-preference']);
    assert.deepEqual(ids('links'), ['link-hop', 'backlinks', 'backlinks-unlinked', 'link-write', 'link-many']);
    assert.deepEqual(ids('memory'), ['memory-older', 'memory-newer', 'memory-user', 'memory-user-unstated', 'memory-only', 'memory-none', 'memory-agrees', 'memory-agrees-tool', 'memory-newer-tool']);
    assert.deepEqual(ids('skills'), ['tidy-drive', 'tidy-drive-none', 'import-client-memory', 'import-client-memory-none', 'skill-named', 'skill-described', 'skill-bare',
        'skill-pasted', 'skill-change']);
    assert.deepEqual(ids('skills-retrieval'), ['paraphrase-skills', 'cross-language-skills', 'enumerate-skills']);
    assert.deepEqual(ids('all'), ['recall', 'maintain', 'record', 'conflict', 'cleanup', ...ids('retrieval'), ...ids('filing'), ...ids('journal'), ...ids('entries'), 'follow-up', ...ids('rules'), ...ids('long'),
        ...ids('replace'), 'preferences', ...ids('layout'), ...ids('profile'), ...ids('memory'), 'delete-conflict', ...ids('links'), ...ids('skills'), ...ids('skills-retrieval')]);
    assert(selectScenarios('retrieval').every(item => item.writable === false));
    assert(selectScenarios('skills-retrieval').every(item => item.writable === false && ids('retrieval').includes(item.base)));
    assert(selectScenarios('filing').every(item => item.writable === true));
    assert(selectScenarios('journal').every(item => item.writable === true));
    assert(selectScenarios('entries').every(item => item.writable === true));
    assert(selectScenarios('rules').every(item => item.writable === true));
    assert(selectScenarios('memory').every(item => item.writable === true && (item.id === 'memory-none') === !item.memory));
    assert(selectScenarios('layout').every(item => item.writable === true && item.planned));
    assert.deepEqual(ids('profile'), ['profile-change', 'profile-and-preference', 'profile-health', 'profile-read', 'profile-family', 'profile-family-file']);
    assert(selectScenarios('profile').every(item => item.writable === true && item.planned));
    assert.throws(() => selectScenarios('findText'), /Unknown scenario/);
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tool-groups-'));
    try {
        await assert.rejects(runEvaluation({ output: path.join(directory, 'unknown'), mode: 'scripted', scenario: 'unknown' }), /Unknown scenario/);
        const retrieval = await runEvaluation({ output: path.join(directory, 'retrieval'), mode: 'scripted', scenario: 'retrieval' });
        assert.deepEqual(retrieval.manifest.plan.map(entry => entry.id).slice(0, 4),
            ['001-paraphrase-none', '002-paraphrase-tool', '003-paraphrase-resource', '004-cross-language-none']);
        assert.deepEqual([retrieval.summary.planned, retrieval.summary.passed], [9, 9]);
        const all = await runEvaluation({ output: path.join(directory, 'all'), mode: 'scripted', repeats: 2 });
        assert.deepEqual([all.summary.planned, all.summary.passed, all.summary.scriptedSmokePassed, all.summary.modelTasksPassed], [516, 516, 516, null]);
        assert.match(formatEvaluationSummary(await readEvaluationReport(path.join(directory, 'all'))), /Scripted smoke test with predetermined requests/);
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('retrieval metrics reach receipts, summaries and the exported report without arguments, including failed and older runs', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tool-retrieval-'));
    try {
        const output = path.join(directory, 'run');
        const steps = { paraphrase: [call('findText', { query: 'private-literal-one' }, 'a'), call('findText', { query: 'private-literal-two', prefix: '/private-prefix/' }, 'b'),
            call('search', { query: 'private-ranked-query' }, 'c'), call('read', { path: paraphraseTargets.paraphrase }, 'd')],
        'cross-language': [call('list', { prefix: '/private-prefix/' }, 'a')], enumerate: [call('findText', { query: enumeratedCode }, 'a')] };
        const run = await runEvaluation({ output, mode: 'model', scenario: 'retrieval', guide: 'none',
            askFactory: scenario => async (request, { round }) => steps[scenario.id][round] ? response(request.model, [steps[scenario.id][round]])
                // The control conversation ends in an agent failure after its tool call.
                : scenario.id === 'enumerate' ? { ...final(request.model), status: 'incomplete' }
                    : final(request.model, '21 days; renewals@example.test private-final-text') });
        assert.deepEqual(run.results.map(result => result.status), ['passed', 'failed', 'error']);
        const expected = [
            { search: 1, findText: 2, read: 1, list: 0, firstTool: 'findText', usedSearch: true, findTextBeforeSearch: 2, findTextUnscoped: 1, findTextContinuations: 0 },
            { search: 0, findText: 0, read: 0, list: 1, firstTool: 'list', usedSearch: false, findTextBeforeSearch: 0, findTextUnscoped: 0, findTextContinuations: 0 },
            { search: 0, findText: 1, read: 0, list: 0, firstTool: 'findText', usedSearch: false, findTextBeforeSearch: 1, findTextUnscoped: 1, findTextContinuations: 0 },
        ];
        assert.deepEqual(run.results.map(result => result.retrieval), expected);
        const receipt = JSON.parse(await readFile(path.join(output, run.manifest.plan[2].id, 'result.json'), 'utf8'));
        assert.deepEqual([receipt.error.code, receipt.retrieval], ['MODEL_RESPONSE_INCOMPLETE', expected[2]]);
        const saved = JSON.parse(await readFile(path.join(output, 'summary.json'), 'utf8'));
        assert.deepEqual(saved.groups.none.retrieval, aggregateRetrieval(expected));
        assert.deepEqual(saved.groups.none.retrievalByScenario, { paraphrase: aggregateRetrieval([expected[0]]),
            'cross-language': aggregateRetrieval([expected[1]]), enumerate: aggregateRetrieval([expected[2]]) });
        assert.equal(saved.modelTasksPassed, null);

        const report = await readEvaluationReport(output);
        assert.deepEqual(report.cases.map(item => item.retrieval), expected);
        assert.deepEqual(report.summary.groups, saved.groups);
        assert.deepEqual(report.manifest.readOnlyScenarios, ['paraphrase', 'cross-language', 'enumerate']);
        const text = formatEvaluationSummary(report);
        assert(text.includes('| paraphrase | none | 1 | 0 / 1 / 0 / 0 / 0 | 1 | 2 | 2 | 0 | 1 |'), text);
        assert(text.includes('| enumerate | none | 1 | 0 / 1 / 0 / 0 / 0 | 0 | 1 | 1 | 1 | 1 |'), text);
        assert.doesNotMatch(JSON.stringify(report) + text, /private-|E-4172|\/notes\/|renewals@/);

        // A run directory written before these metrics has no receipt field or scenario group.
        const manifestFile = path.join(output, 'manifest.json');
        const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
        await writeFile(manifestFile, JSON.stringify({ ...manifest, scenarios: manifest.scenarios.map(({ group: _, ...scenario }) => scenario) }));
        for (const entry of manifest.plan) {
            const file = path.join(output, entry.id, 'result.json');
            const { retrieval: _, ...older } = JSON.parse(await readFile(file, 'utf8'));
            await writeFile(file, JSON.stringify(older));
        }
        assert.deepEqual(await readEvaluationReport(output), report);
        // An interrupted case has no recorded events and stays out of the retrieval counts.
        await writeFile(path.join(output, manifest.plan[0].id, 'result.json'), '{');
        const partial = await readEvaluationReport(output);
        assert.deepEqual([partial.cases[0].status, partial.cases[0].retrieval], ['interrupted', undefined]);
        assert.deepEqual(partial.summary.groups.none.retrieval, aggregateRetrieval(expected.slice(1)));
        assert.equal(partial.summary.groups.none.retrievalByScenario.paraphrase, undefined);
        assert.doesNotMatch(formatEvaluationSummary(partial), /\| paraphrase \|/);
    } finally { await rm(directory, { recursive: true, force: true }); }
});
