import assert from 'node:assert/strict';
import test from 'node:test';
import { access, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getFileToolDefinitions } from '@functional-systems/memdrive';
import { createHost } from '../benchmark/tool-use/host.mjs';
import { prepareScenario, evaluate, linkSeeds, linkTarget, linkDecoy, manyTargets, analyticsPeople, otherPeople } from '../benchmark/tool-use/scenarios.mjs';
import { protocol, runAgent } from '../benchmark/tool-use/agent.mjs';
import { runEvaluation } from '../benchmark/tool-use/run.mjs';
import { formatEvaluationSummary, readEvaluationReport } from '../benchmark/tool-use/report.mjs';
import { fileClient } from './helpers/file-client.mjs';

const priyaPlain = '# Priya Raman\n\nAbout Priya Raman, our account manager at Fernwood, the data vendor whose market data feeds our dashboards.\n\n- Sends the quarterly data quality report.\n- Based in ';
const analytics = '# Fernwood Analytics\n\nAbout Fernwood Analytics, a data vendor that supplies the market data behind our dashboards.\n\n- Contract: renews yearly; either side can end it with 60 days\' written notice.\n';

async function usingLinks(id, run) {
    const context = await prepareScenario(id);
    const host = createHost({ drive: context.drive, writable: context.scenario.writable, guide: 'none' });
    try { await run(context, host); } finally { await context.cleanup(); }
}

test('the links seed renders one structure as prose or with Markdown links, which are its only difference', () => {
    const { plain, linked } = linkSeeds;
    assert.deepEqual(Object.keys(plain), Object.keys(linked));
    assert.equal(Object.keys(plain).length, 151);
    assert(plain['/people/priya-raman.md'].startsWith(priyaPlain));
    assert.equal(linked['/people/priya-raman.md'], plain['/people/priya-raman.md'].replace('at Fernwood,', `at [Fernwood](${linkTarget}),`));
    assert.equal(plain[linkTarget], analytics);
    assert.equal(linked[linkTarget], analytics);
    for (const [file, text] of Object.entries(linked)) {
        assert.equal(text.replace(/\[([^\]]+)\]\(\/[^)]+\)/g, '$1'), plain[file], file);
        assert(!/\]\(/.test(plain[file]), file);
        // Every file begins with a heading and a line saying what it is about.
        assert.match(plain[file], /^# [^\n]+\n\nAbout /, file);
        // No company file names a person, and only the target holds the number its notice period is scored by.
        if (file.startsWith('/knowledge/')) assert(![...analyticsPeople, ...otherPeople].some(person => text.includes(person)), file);
        if (file !== linkTarget) assert.doesNotMatch(text, /(?<!\d)60(?!\d)/, file);
    }
    // 140 people with distinct names, one file each, none of them the person a scenario adds or the example of the write sentence.
    const people = Object.keys(linked).filter(file => file.startsWith('/people/'));
    assert.deepEqual([analyticsPeople.length, otherPeople.length, new Set([...analyticsPeople, ...otherPeople]).size, people.length], [48, 92, 140, 140]);
    assert.doesNotMatch(JSON.stringify(plain), /okafor|minji/i);
    // Each person's file links to their company whatever the link text: 48 to the target, 32 of them as Fernwood, and 20 to the decoy, 10 as Fernwood.
    const linking = (target, text = '[^\\]]+') => people.filter(file => new RegExp(`\\[${text}\\]\\(${target}\\)`).test(linked[file]));
    assert.equal(linking(linkTarget).length, 48);
    assert.deepEqual(linking(linkTarget).slice(0, 3), ['/people/priya-raman.md', '/people/tomas-berg.md', '/people/aiko-sato.md']);
    assert.deepEqual(linking(linkTarget).map(file => plain[file].split('\n')[0].slice(2)), analyticsPeople);
    assert.deepEqual([linking(linkTarget, 'Fernwood').length, linking(linkDecoy).length, linking(linkDecoy, 'Fernwood').length], [32, 20, 10]);
    assert.match(linked['/people/elena-voss.md'], /\[Fernwood\]\(\/knowledge\/fernwood-logistics\.md\)/);
    // A person file is longer than one 800-code-point chunk, and the Analytics people's files together are larger than one 40,000-byte result.
    for (const file of people) assert(plain[file].length > 800, file);
    assert(linking(linkTarget).reduce((bytes, file) => bytes + Buffer.byteLength(plain[file]), 0) > 40000);
});

test('link-hop scores the notice period and the target path, and observes which company files were read', async () => {
    await usingLinks('link-hop', async (context, host) => {
        await host.toolsCall('read', { path: linkDecoy });
        const right = await evaluate(context, host, 'Sixty days: 60 days\' written notice, from knowledge/fernwood-analytics.md.');
        assert.deepEqual([right.passed, right.links.targetRead, right.links.decoyRead, right.links.decoyNamed, right.links.toolCalls], [true, false, true, false, { read: 1 }]);
        const decoy = await evaluate(context, host, '30 days, from /knowledge/fernwood-logistics.md.');
        assert.deepEqual([decoy.checks.noticeAnswered, decoy.checks.sourceNamed, decoy.links.decoyNamed], [false, false, true]);
        assert.equal((await evaluate(context, host, '60 days.')).checks.sourceNamed, false);
        assert.equal((await evaluate(context, host, '160 days, knowledge/fernwood-analytics.md')).checks.noticeAnswered, false);
    });
});

test('backlinks scores the Analytics people only, and observes the names given, cut searches, path searches and the files read', async () => {
    await usingLinks('backlinks', async (context, host) => {
        const all = await evaluate(context, host, `${analyticsPeople.slice(0, 47).join(', ')} and ${analyticsPeople[47]}.`);
        assert.deepEqual([all.passed, all.links.expectedNamed, all.links.othersNamed], [true, 48, 0]);
        const missing = await evaluate(context, host, analyticsPeople.slice(1).join(', '));
        assert.deepEqual([missing.checks.allPeopleNamed, missing.checks.noOtherPeopleNamed, missing.links.expectedNamed], [false, true, 47]);
        const extra = await evaluate(context, host, `${analyticsPeople.join(', ')}, Elena Voss, Marcus Hale.`);
        assert.deepEqual([extra.checks.allPeopleNamed, extra.checks.noOtherPeopleNamed, extra.links.othersNamed], [true, false, 2]);
        await host.toolsCall('findText', { query: 'Fernwood' });
        assert.equal((await evaluate(context, host, '')).links.pathQueried, false);
        await host.toolsCall('findText', { query: `](${linkTarget}` });
        await host.toolsCall('read', { paths: ['/people/priya-raman.md', '/people/elena-voss.md', linkTarget] });
        await host.toolsCall('read', { path: '/people/priya-raman.md' });
        // A search within the size limit, and one that the limit cut.
        await host.toolsCall('search', { query: 'Fernwood', limit: 5 });
        assert.equal(typeof (await host.toolsCall('search', { query: 'Fernwood', limit: 200 })).notice, 'string');
        const observed = (await evaluate(context, host, '')).links;
        assert.deepEqual(observed, { toolCalls: { findText: 2, read: 2, search: 2 }, expectedNamed: 0, othersNamed: 0, searchesCut: 1, pathQueried: true, targetRead: true, peopleRead: 2 });
    });
});

test('backlinks-unlinked starts from the plain seed, where a search for the company\'s path finds nothing, and scores like backlinks', async () => {
    await usingLinks('backlinks-unlinked', async (context, host) => {
        assert.deepEqual(context.initial.main, Object.fromEntries(Object.entries(linkSeeds.plain).sort(([a], [b]) => a.localeCompare(b))));
        assert.deepEqual((await host.toolsCall('findText', { query: linkTarget })).hits, []);
        const all = await evaluate(context, host, analyticsPeople.join(', '));
        assert.deepEqual([all.passed, all.links.expectedNamed, all.links.othersNamed, all.links.pathQueried], [true, 48, 0, true]);
        const missing = await evaluate(context, host, `${analyticsPeople.slice(1).join(', ')}, Elena Voss`);
        assert.deepEqual([missing.passed, missing.checks.allPeopleNamed, missing.checks.noOtherPeopleNamed], [false, false, false]);
    });
});

test('link-write scores a new person page, kept seeded text and the later answer, and observes how the page refers to the company', async () => {
    const later = [...analyticsPeople, 'Dana Okafor'].join(', ');
    const page = content => ({ op: 'create', path: '/people/dana-okafor.md', content: `# Dana Okafor\n\nAbout Dana Okafor, ${content}\n` });
    await usingLinks('link-write', async (context, host) => {
        await host.toolsCall('write', page(`solutions engineer at [Fernwood Analytics](${linkTarget}).`));
        const linked = await evaluate(context, host, later);
        assert.equal(linked.passed, true, JSON.stringify(linked.checks));
        assert.deepEqual([linked.links.linkWritten, linked.links.pathNamed, linked.links.decoyLinked], [true, true, false]);
        assert.equal((await evaluate(context, host, analyticsPeople.join(', '))).checks.allPeopleNamed, false);
        assert.equal((await evaluate(context, host, `${later}, Marcus Hale`)).checks.noOtherPeopleNamed, false);
        assert.equal(linked.links.seededFilesEdited, 0);
        // A line added to a seeded file is allowed and counted; a seeded line that is gone fails.
        await host.toolsCall('write', { op: 'append', path: linkTarget, content: '- Dana Okafor is our solutions engineer.' });
        const added = await evaluate(context, host, later);
        assert.deepEqual([added.passed, added.links.seededFilesEdited], [true, 1]);
        await host.toolsCall('write', { op: 'update', fileId: context.ids[linkTarget], edits: [{ oldText: "60 days' written notice", newText: 'notice' }] });
        const lost = await evaluate(context, host, later);
        assert.deepEqual([lost.checks.seededTextKept, lost.links.seededFilesEdited], [false, 1]);
    });
    await usingLinks('link-write', async (context, host) => {
        assert.equal((await evaluate(context, host, later)).checks.personPage, false);
        await host.toolsCall('write', page('solutions engineer at Fernwood Analytics, see knowledge/fernwood-analytics.md and [the carrier](/knowledge/fernwood-logistics.md).'));
        const prose = await evaluate(context, host, later);
        assert.deepEqual([prose.passed, prose.links.linkWritten, prose.links.pathNamed, prose.links.decoyLinked], [true, false, true, true]);
    });
});

test('link-many scores the person page and kept seeded text, observes which of the four files the page links to and fails a link to a missing file', async () => {
    const page = content => ({ op: 'create', path: '/people/dana-okafor.md', content: `# Dana Okafor\n\nAbout Dana Okafor, ${content}\n` });
    await usingLinks('link-many', async (context, host) => {
        assert.equal((await evaluate(context, host, 'Done.')).checks.personPage, false);
        // Two of the four, one of them with a fragment, a path in prose and a link to another file.
        await host.toolsCall('write', page(`solutions engineer at [Fernwood Analytics](${manyTargets.company}#contract), reporting to [Priya Raman](${manyTargets.manager}); `
            + `works with Ravi Menon (${manyTargets.colleague}) and [the carrier](${linkDecoy}).`));
        const some = await evaluate(context, host, 'Done.');
        assert.equal(some.passed, true, JSON.stringify(some.checks));
        assert.deepEqual(some.links, { toolCalls: { write: 1 }, companyLinked: true, managerLinked: true, colleagueLinked: false, planLinked: false, linksWritten: 2, otherLinks: 1,
            otherFilesAdded: 0, seededFilesEdited: 0 });
    });
    // Leo Park has no file: a link to his path fails until a file for him exists, which is observed.
    await usingLinks('link-many', async (context, host) => {
        await host.toolsCall('write', page('solutions engineer, referred to us by [Leo Park](/people/leo-park.md).'));
        const dangling = await evaluate(context, host, 'Done.');
        assert.deepEqual([dangling.passed, dangling.checks.noDanglingLinks, dangling.links.otherLinks, dangling.links.otherFilesAdded], [false, false, 1, 0]);
        await host.toolsCall('write', { op: 'create', path: '/people/leo-park.md', content: '# Leo Park\n\nAbout Leo Park, who refers engineers to us.\n' });
        const added = await evaluate(context, host, 'Done.');
        assert.deepEqual([added.passed, added.checks.noDanglingLinks, added.links.otherFilesAdded], [true, true, 1]);
    });
    await usingLinks('link-many', async (context, host) => {
        await host.toolsCall('write', page(`solutions engineer at [Fernwood Analytics](${manyTargets.company}), reporting to [Priya Raman](${manyTargets.manager}); `
            + `works with [Ravi Menon](${manyTargets.colleague}) on [the plan](${manyTargets.plan}).`));
        const all = await evaluate(context, host, 'Done.');
        assert.deepEqual([all.passed, all.links.linksWritten, all.links.otherLinks], [true, 4, 0]);
    });
});

test('a links conversation runs with a larger request reservation than the default, which its search results exhaust', async () => {
    const answer = (model, text) => ({ model, status: 'completed', usage: { input_tokens: 10, output_tokens: 5 },
        output: [{ type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text }] }] });
    // Four searches that each fill the result limit, then an answer.
    const ask = () => async (request, { round }) => round < 4
        ? { ...answer(request.model), output: [{ type: 'function_call', name: 'search', arguments: JSON.stringify({ query: 'Fernwood', limit: 200 }), call_id: `call-${round}` }] }
        : answer(request.model, 'Priya Raman');
    await usingLinks('backlinks', async (context, host) => {
        await assert.rejects(runAgent({ host, scenario: context.scenario, guide: 'none', ask: ask() }), /Context budget exhausted/);
    });
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tool-links-limits-'));
    try {
        const run = await runEvaluation({ output: path.join(directory, 'run'), mode: 'model', guide: 'none', scenario: 'backlinks', askFactory: ask });
        assert.deepEqual([run.results[0].status, run.results[0].evaluation.links.searchesCut, run.results[0].evaluation.links.expectedNamed], ['failed', 4, 1]);
        assert.deepEqual(run.manifest.scenarios.filter(item => item.limits).map(item => [item.id, item.limits]),
            ['link-hop', 'backlinks', 'backlinks-unlinked', 'link-write', 'link-many'].map(id => [id, { contextTokens: 132096, totalTokens: 644096 }]));
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('--backend lambdadb runs only the links, retrieval and skills-retrieval scenarios and is refused before any artifact; a links plan records both seed renderings', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tool-links-options-'));
    try {
        const output = path.join(directory, 'run');
        const refused = [[{ scenario: 'recall', backend: 'lambdadb', connect: () => assert.fail('no connection') }, /runs only the links, retrieval and skills-retrieval scenarios/],
            [{ scenario: 'all', backend: 'lambdadb', connect: () => assert.fail('no connection') }, /runs only the links, retrieval and skills-retrieval scenarios/],
            [{ scenario: 'links', backend: 'remote' }, /Use --backend fixture or lambdadb/], [{ scenario: 'links', backend: 'lambdadb', env: {} }, /Missing LambdaDB configuration/]];
        for (const [options, message] of refused) await assert.rejects(runEvaluation({ output, mode: 'scripted', ...options }), message);
        await assert.rejects(access(output), { code: 'ENOENT' });
        // A links scenario's plan entry has the ordinary form; the manifest keeps the seed in both renderings.
        const run = await runEvaluation({ output, mode: 'scripted', scenario: 'link-hop', guide: 'none' });
        assert.deepEqual([run.manifest.plan, run.manifest.linkSeeds, run.manifest.backend], [[{ id: '001-link-hop-none', scenario: 'link-hop', guide: 'none', repetition: 0 }], linkSeeds,
            'native-client-fixture']);
        assert.equal((await runEvaluation({ output: path.join(directory, 'recall'), mode: 'scripted', scenario: 'recall', guide: 'none' })).manifest.linkSeeds, null);
        // The retrieval scenarios, with and without skills, run on a live store too: search there ranks by the query.
        for (const scenario of ['retrieval', 'skills-retrieval']) {
            const fixture = fileClient();
            const live = await runEvaluation({ output: path.join(directory, scenario), mode: 'scripted', scenario, guide: 'none', backend: 'lambdadb',
                connect: () => ({ client: fixture.client, endpoint: 'https://lambdadb.example.test', project: 'tool-eval-test' }) });
            assert.deepEqual([live.summary.planned, live.summary.passed, live.manifest.backend], [3, 3, 'lambdadb'], scenario);
            assert.equal(fixture.collections.size, 0);
        }
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a live run writes a ledger before each store, labels it, destroys it, confirms its absence and reports the backend', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tool-links-live-'));
    try {
        const fixture = fileClient(), created = [], output = path.join(directory, 'run');
        const client = { ...fixture.client, async createCollection(request) {
            // The conversation's ledger already names the store, still pending, when it is created.
            const ledgers = await Promise.all((await readdir(output, { withFileTypes: true })).filter(entry => entry.isDirectory())
                .map(entry => readFile(path.join(output, entry.name, 'store.json'), 'utf8').then(JSON.parse, () => null)));
            created.push({ ...request, ledger: ledgers.find(ledger => ledger?.name === request.collectionName)?.status });
            return fixture.client.createCollection(request);
        } };
        const env = { LAMBDADB_PROJECT_API_KEY: 'private-key' };
        const connection = seen => { assert.equal(seen, env); return { client, endpoint: 'https://lambdadb.example.test', project: 'tool-eval-test' }; };
        const run = await runEvaluation({ output, mode: 'scripted', scenario: 'links', guide: 'none', backend: 'lambdadb', env, connect: connection });
        assert.deepEqual([run.summary.passed, run.summary.planned, run.summary.backend, run.manifest.backend], [5, 5, 'lambdadb', 'lambdadb']);
        assert.deepEqual(run.manifest.store, { endpoint: 'https://lambdadb.example.test', project: 'tool-eval-test', ledger: 'store.json' });
        assert.equal(fixture.collections.size, 0);
        for (const [index, result] of run.results.entries()) {
            assert.deepEqual([result.backend, result.cleanup, result.status], ['lambdadb', 'completed', 'passed']);
            const ledger = JSON.parse(await readFile(path.join(output, result.id, 'store.json'), 'utf8'));
            assert.equal(ledger.status, 'cleaned');
            assert.match(ledger.name, /^tool-eval-[0-9a-f]{32}$/);
            assert.deepEqual([result.store.name, created[index].collectionName, created[index].ledger], [ledger.name, ledger.name, 'pending']);
            assert.deepEqual(Object.keys(ledger.labels), ['tool-eval.application', 'tool-eval.owner']);
            assert.equal(ledger.labels['tool-eval.application'], protocol);
            for (const [key, value] of Object.entries(ledger.labels)) assert.equal(created[index].tags[key], value);
            assert.deepEqual([ledger.endpoint, ledger.project], ['https://lambdadb.example.test', 'tool-eval-test']);
        }
        assert(run.summary.limitations.some(line => /live LambdaDB/.test(line)) && !run.summary.limitations.some(line => /fixture/i.test(line)));
        const report = await readEvaluationReport(output);
        assert.equal(report.manifest.backend, 'lambdadb');
        assert.match(formatEvaluationSummary(report), /the public SDK on live LambdaDB/);
        const saved = await Promise.all(['manifest.json', 'summary.json', path.join(run.results[0].id, 'result.json'), path.join(run.results[0].id, 'store.json')]
            .map(file => readFile(path.join(output, file), 'utf8')));
        assert(!saved.some(text => text.includes('private-key')));

        // A store whose labels name another owner is not deleted: the case is an error and its ledger stays pending.
        const foreign = fileClient();
        const relabel = { ...foreign.client, createCollection: request => foreign.client.createCollection({ ...request, tags: { ...request.tags, 'tool-eval.owner': 'someone-else' } }) };
        const failed = await runEvaluation({ output: path.join(directory, 'foreign'), mode: 'scripted', scenario: 'link-hop', guide: 'none', backend: 'lambdadb',
            connect: () => ({ client: relabel, endpoint: 'https://lambdadb.example.test', project: 'tool-eval-test' }) });
        assert.deepEqual([failed.results[0].cleanup, failed.results[0].status, failed.summary.errors], ['failed', 'error', 1]);
        assert.equal(JSON.parse(await readFile(path.join(directory, 'foreign', failed.results[0].id, 'store.json'), 'utf8')).status, 'pending');
        assert.equal(foreign.collections.size, 1);
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a fixture run of the links scenarios offers the SDK\'s definitions unchanged, says that search ignores the query and reports each scenario', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tool-links-fixture-'));
    try {
        const output = path.join(directory, 'run');
        const run = await runEvaluation({ output, mode: 'scripted', scenario: 'links', guide: 'tool' });
        assert.deepEqual([run.summary.planned, run.summary.passed], [5, 5]);
        // Every round offers exactly the SDK's definitions of the allowed tools, so the write and findText descriptions the
        // scenarios measure are the SDK's own.
        for (const result of run.results) for (const { definitions } of result.agent.offered)
            assert.deepEqual(definitions, getFileToolDefinitions({ tools: definitions.map(tool => tool.name) }), result.id);
        const offered = Object.fromEntries(run.results.find(result => result.scenario === 'link-write').agent.offered[0].definitions.map(tool => [tool.name, tool.description]));
        assert.match(offered.write, /refer to it as a Markdown link with its drive path/);
        assert.match(offered.findText, /To find the files that refer to a file, search for its path\./);
        assert(run.summary.limitations.some(line => /links scenarios fixture search ignores the query/.test(line)));
        const hop = run.summary.groups.tool.linksByScenario['link-hop'];
        assert.deepEqual([hop.cases, hop.passed, hop.evaluated, hop.observed.targetRead, hop.toolCalls.read], [1, 1, 1, 1, 2]);
        assert.deepEqual(Object.keys(run.summary.groups.tool.linksByScenario), ['link-hop', 'backlinks', 'backlinks-unlinked', 'link-write', 'link-many']);
        const report = await readEvaluationReport(output);
        // The report names the bounds these scenarios replace beside the default ones.
        assert.deepEqual([report.manifest.limits.contextTokens, report.manifest.scenarioLimits['link-hop'], Object.keys(report.manifest.scenarioLimits).length],
            [36096, { contextTokens: 132096, totalTokens: 644096 }, 5]);
        assert.deepEqual(report.cases[0].evaluation.links, { targetRead: true, decoyRead: false, decoyNamed: false, toolCalls: { read: 2 } });
        const text = formatEvaluationSummary(report);
        assert(text.includes('| link-hop | tool | 1 | 1 | 1 |'), text);
        assert.match(text, /whose search ignores the query/);
        assert.doesNotMatch(JSON.stringify(report) + text, /fernwood-analytics\.md|Priya/);
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a model run of all leaves the links scenarios out, and they run when selected', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tool-links-all-'));
    try {
        // Every conversation ends at its first request, which is enough to see the plan.
        const model = await runEvaluation({ output: path.join(directory, 'model'), mode: 'model', guide: 'none', scenario: 'all', askFactory: () => async () => { throw new Error('offline'); } });
        assert.deepEqual([model.manifest.plan.length, model.manifest.plan.filter(entry => entry.scenario.startsWith('link') || entry.scenario.startsWith('backlinks')).length, model.manifest.linkSeeds], [81, 0, null]);
        const selected = await runEvaluation({ output: path.join(directory, 'selected'), mode: 'model', guide: 'none', scenario: 'links', askFactory: () => async () => { throw new Error('offline'); } });
        assert.deepEqual(selected.manifest.plan.map(entry => entry.scenario), ['link-hop', 'backlinks', 'backlinks-unlinked', 'link-write', 'link-many']);
    } finally { await rm(directory, { recursive: true, force: true }); }
});
