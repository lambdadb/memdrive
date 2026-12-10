import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileToolGuide, fileToolGuideTopics, fileToolInstructions, getFileToolDefinitions } from '@functional-systems/memdrive';
import { httpFailure } from '../benchmark/openai.mjs';
import { parseCases, parseReply, userPrompt } from '../benchmark/reader-agreement/cases.mjs';
import { protocol, providerOf, runReaders } from '../benchmark/reader-agreement/run.mjs';
import { agreement, summarize } from '../benchmark/reader-agreement/summary.mjs';
import { applyCandidate, modelText, parseCandidate, systemPrompt } from '../benchmark/reader-agreement/text.mjs';

const exampleCases = JSON.parse(await readFile(new URL('../benchmark/reader-agreement/example-cases.json', import.meta.url), 'utf8'));
const reply = (answer, reason = 'The write description says so.') => [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify({ reason, answer }) }] }];

test('the reader is given the whole model-read text from the public package API', () => {
    const text = modelText(), prompt = systemPrompt(text);
    const definitions = getFileToolDefinitions({ tools: ['guide', 'read', 'tree', 'list', 'search', 'findText', 'write'] });
    assert.deepEqual(text.tools, definitions.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema })));
    for (const part of [fileToolInstructions, fileToolGuide.content, ...Object.values(fileToolGuideTopics).map(topic => topic.content)]) assert(prompt.includes(part));
    assert(prompt.includes(JSON.stringify(text.tools, null, 1)));
});

test('a candidate replaces text exactly once in the surface it names and leaves the current text unchanged', () => {
    const text = modelText();
    const topic = Object.keys(text.guide.topics)[0];
    const schemaText = getFileToolDefinitions({ tools: ['search'] })[0].inputSchema.properties.query.description;
    const writeStart = text.tools.find(tool => tool.name === 'write').description.slice(0, 30);
    const replacements = parseCandidate({ replacements: [
        { in: 'instructions', from: 'long-term memory', to: 'LONG-TERM MEMORY' },
        { in: 'tool:write', from: writeStart, to: 'SAVE.' },
        { in: 'schema:search', from: schemaText, to: 'QUERY.' },
        { in: `guide:${topic}`, from: text.guide.topics[topic].slice(0, 20), to: 'TOPIC' },
        { in: 'guide', from: '# Using MemDrive file tools', to: '# GUIDE' },
    ] });
    const changed = applyCandidate(text, replacements);
    assert(changed.instructions.includes('LONG-TERM MEMORY') && changed.tools.find(tool => tool.name === 'write').description.startsWith('SAVE.'));
    assert.equal(changed.tools.find(tool => tool.name === 'search').input_schema.properties.query.description, 'QUERY.');
    assert(changed.guide.topics[topic].startsWith('TOPIC') && changed.guide.index.startsWith('# GUIDE'));
    assert.deepEqual(text, modelText());
    assert.throws(() => applyCandidate(text, [{ in: 'instructions', from: 'not in the text', to: 'x' }]), /found it 0 times/);
    assert.throws(() => applyCandidate(text, [{ in: 'instructions', from: 'the', to: 'x' }]), /found it \d+ times/);
    assert.throws(() => applyCandidate(text, [{ in: 'tool:nope', from: 'a', to: 'b' }]), /Unknown replacement target/);
    assert.throws(() => parseCandidate({ replacements: [{ in: 'instructions', from: '', to: 'x' }] }), /from is not empty/);
    assert.throws(() => parseCandidate({ replacements: [{ in: 'instructions', from: 'a', to: 'b', note: 'c' }] }), /exactly in, from and to/);
});

test('cases take defaults, keep their steps in order and refuse invalid or misspelled fields', () => {
    const cases = parseCases(exampleCases);
    assert.deepEqual(cases.map(item => [item.id, item.answers, item.intended ?? null]), [
        ['look-before-adding-notes', ['yes', 'no'], 'yes'], ['preference-file', ['/preferences.md', '/profile.md', 'another file', 'none'], '/preferences.md'],
        ['note-on-a-pick', ['yes', 'no'], 'yes'], ['follow-up-already-answered', ['yes', 'no'], null]]);
    const prompt = userPrompt(cases.at(-1));
    assert(prompt.indexOf('User: When is my dentist appointment?') < prompt.indexOf('Assistant calls search') && prompt.indexOf('Assistant calls search') < prompt.indexOf('Assistant (answer)'));
    assert(prompt.includes('The assistant has made no tool call yet in this turn.') && prompt.includes('Answer with exactly one of: "yes", "no".'));
    const one = { id: 'a', message: 'Hello', question: 'Record it?' };
    assert.throws(() => parseCases({ cases: [one, one] }), /unique id/);
    assert.throws(() => parseCases({ cases: [{ ...one, intended: 'maybe' }] }), /intended must be one of the answers/);
    assert.throws(() => parseCases({ cases: [{ ...one, answer: 'yes' }] }), /has only id/);
    assert.throws(() => parseCases({ cases: [{ ...one, answers: ['yes', 'yes'] }] }), /differ other than in case/);
    assert.throws(() => parseCases({ cases: [{ ...one, answers: ['/notes.md', '/Notes.md'] }] }), /differ other than in case/);
    assert.throws(() => parseCases({ cases: [{ ...one, conversation: [{ user: 'Hi', assistant: 'Hello' }] }] }), /steps are/);
    assert.throws(() => parseCases({ cases: [{ ...one, turn: [{ call: 'search', args: {} }] }] }), /steps are/);
});

test('a reply counts only when its answer is one of the case\'s answers', () => {
    assert.deepEqual(parseReply(reply(' Yes '), ['yes', 'no']), { message: JSON.stringify({ reason: 'The write description says so.', answer: ' Yes ' }), answer: 'yes', reason: 'The write description says so.' });
    assert.equal(parseReply([{ type: 'message', content: [{ text: 'Here it is:\n```json\n{"reason": "r", "answer": "/Preferences.md"}\n```' }] }], ['/preferences.md', 'none']).answer, '/preferences.md');
    assert.equal(parseReply(reply('yes'), [' Yes ', 'no']).answer, ' Yes ');
    assert.equal(parseReply(reply('maybe'), ['yes', 'no']).answer, null);
    assert.equal(parseReply([{ type: 'message', content: [{ text: 'yes' }] }], ['yes', 'no']).answer, null);
    assert.equal(parseReply([{ type: 'reasoning' }], ['yes', 'no']).answer, null);
});

test('agreement is the share of the most common answer, and the verdict compares it with the threshold and the intended answer', () => {
    const answers = (yes, no) => [...Array(yes).fill('yes'), ...Array(no).fill('no')];
    assert.deepEqual(agreement(answers(12, 3), ['yes', 'no'], 'yes'), { n: 15, counts: { yes: 12, no: 3 }, majority: 'yes', agreement: 0.8, accuracy: 0.8, verdict: 'as intended' });
    assert.equal(agreement(answers(11, 4), ['yes', 'no'], 'yes').verdict, 'split');
    assert.equal(agreement(answers(0, 15), ['yes', 'no'], 'yes').verdict, 'against intent');
    assert.equal(agreement(answers(15, 0), ['yes', 'no']).verdict, 'agreed');
    assert.deepEqual([agreement(answers(2, 2), ['yes', 'no']).majority, agreement([], ['yes', 'no']).verdict], [null, 'no answers']);
    const summary = summarize([{ id: 'a', answers: ['yes', 'no'], intended: 'no' }], ['current'], [
        { arm: 'current', caseId: 'a', reader: 'r1', answer: 'no', usage: { input: 10, output: 2 } }, { arm: 'current', caseId: 'a', reader: 'r2', answer: null, usage: { input: 10, output: 2 } },
        { arm: 'current', caseId: 'a', reader: 'r2', answer: null, error: { code: 'REQUEST_FAILED' } }]);
    assert.deepEqual(summary.items[0].readers, { r1: { yes: 0, no: 1 } });
    assert.deepEqual(summary.totals.current, { calls: 3, failed: 1, unparsed: 1, inputTokens: 20, outputTokens: 4, verdicts: { 'as intended': 1 }, accuracy: 1 });
});

test('a run asks every reader per case, sample and arm, records failures without their messages and writes its summary', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'memdrive-reader-agreement-'));
    try {
        const cases = parseCases(exampleCases).slice(0, 2), requests = [];
        const answer = provider => async request => {
            requests.push({ provider, request });
            if (request.model === 'gpt-fails') throw httpFailure(400, { error: { type: 'invalid_request_error', message: 'secret detail' } });
            const candidate = request.input[0].content.includes('LONG-TERM MEMORY');
            const first = request.input[1].content.includes('sourdough');
            return { model: request.model, status: 'completed', output: reply(first ? (candidate ? 'no' : 'yes') : '/preferences.md'), usage: { input_tokens: 100, output_tokens: 5 } };
        };
        const output = path.join(directory, 'run');
        const { manifest, summary } = await runReaders({ output, cases, readers: ['claude-reader', 'gpt-reader', 'gpt-fails'], samples: 2, concurrency: 3,
            candidate: [{ in: 'instructions', from: 'long-term memory', to: 'LONG-TERM MEMORY' }], transports: { anthropic: answer('anthropic'), openai: answer('openai') } });
        assert.equal(requests.length, 2 * 2 * 3 * 2);
        assert.deepEqual([...new Set(requests.map(item => `${item.provider}:${item.request.model}`))].sort(), ['anthropic:claude-reader', 'openai:gpt-fails', 'openai:gpt-reader']);
        assert(requests.every(({ provider, request }) => request.max_output_tokens === 16000 && (provider === 'openai') === (request.store === false) && request.input[0].role === 'developer'));
        assert.deepEqual([manifest.protocol, manifest.arms, protocol, providerOf('claude-opus-5-5'), providerOf('gpt-6-luna')], [protocol, ['current', 'candidate'], 'memdrive-reader-agreement-v1', 'anthropic', 'openai']);
        const rows = (await readFile(path.join(output, 'answers.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
        assert.equal(rows.length, 24);
        assert(rows.filter(row => row.reader === 'gpt-fails').every(row => row.answer === null && row.error.code === 'MODEL_HTTP_ERROR' && row.error.status === 400 && !JSON.stringify(row).includes('secret')));
        const item = (caseId, arm) => summary.items.find(entry => entry.caseId === caseId && entry.arm === arm);
        assert.deepEqual([item('look-before-adding-notes', 'current').verdict, item('look-before-adding-notes', 'candidate').verdict, item('preference-file', 'candidate').verdict],
            ['as intended', 'against intent', 'as intended']);
        assert.deepEqual(item('look-before-adding-notes', 'current').counts, { yes: 4, no: 0 });
        assert.deepEqual(summary.totals.current, { calls: 12, failed: 4, unparsed: 0, inputTokens: 800, outputTokens: 40, verdicts: { 'as intended': 2 }, accuracy: 1 });
        const saved = JSON.parse(await readFile(path.join(output, 'manifest.json'), 'utf8'));
        assert(saved.finishedAt && saved.prompts.candidate.sha256 !== saved.prompts.current.sha256);
        assert((await readFile(path.join(output, 'prompt-candidate.txt'), 'utf8')).includes('LONG-TERM MEMORY'));
        assert((await readFile(path.join(output, 'summary.md'), 'utf8')).includes('| look-before-adding-notes | candidate | yes 0, no 4, failed 2 | 100% | yes | 0% | against intent |'));
        await assert.rejects(runReaders({ output, cases, readers: ['gpt-reader'], samples: 1, transports: { openai: answer('openai') } }), { code: 'EEXIST' });
        await assert.rejects(runReaders({ output: path.join(directory, 'other'), cases, readers: ['claude-reader'], transports: { openai: answer('openai') } }), /No anthropic transport/);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
