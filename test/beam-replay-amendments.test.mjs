import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { amendmentsDirectory, amendmentsFor, amendmentsProtocol, checkAmendments, loadAmendments, loadSplitAmendments, parseAmendments }
    from '../benchmark/beam/replay-amendments.mjs';
import { hash } from '../benchmark/beam/replay-sessions.mjs';

const config = JSON.parse(await readFile(new URL('../benchmark/beam/original-config.json', import.meta.url), 'utf8'));
const prepared = { split: '100k', datasetRevision: config.cohorts['100k'].datasetRevision };
const file = ({ rules = [], questions = {}, ...rest } = {}) => ({ protocol: amendmentsProtocol, ...prepared, rules, questions, ...rest });
const rule = (overrides = {}) => ({ id: 'ask', category: 'contradiction', original: 'Says which is correct', replacement: 'Asks which is correct',
    reason: 'Read both ways', ...overrides });
const change = (overrides = {}) => ({ index: 1, original: 'B', replacement: 'B, as the answer key says', reason: 'Contradicts the answer key', ...overrides });

// Conversation 3, synthetic: the rule's text appears in both contradiction questions, in another
// category and as a near miss.
const evaluation = [
    { id: '3_contradiction_0', category: 'contradiction', rubric: ['Says which is correct', 'Names both statements'] },
    { id: '3_contradiction_1', category: 'contradiction', rubric: ['Mentions the date', 'Says which is correct'] },
    { id: '3_summary_0', category: 'summary', rubric: ['Says which is correct'] },
    { id: '3_contradiction_2', category: 'contradiction', rubric: ['Says which is correct.', 'says which is correct'] },
    { id: '3_extraction_0', category: 'extraction', rubric: ['A', 'B', 'C'] },
];
const apply = value => Object.fromEntries(amendmentsFor(parseAmendments(value), prepared, '3', evaluation));

test('a rule replaces every item of its category with exactly its text, and nothing else', () => {
    assert.deepEqual(apply(file({ rules: [rule()] })), {
        '3_contradiction_0': { items: [{ index: 0, replacement: 'Asks which is correct', rule: 'ask' }] },
        '3_contradiction_1': { items: [{ index: 1, replacement: 'Asks which is correct', rule: 'ask' }] } });
    // Question entries amend single items or exclude a question; entries for other conversations do not apply.
    assert.deepEqual(apply(file({ rules: [rule()], questions: { '3_extraction_0': { rubric: [change({ index: 2, original: 'C', replacement: 'C or D' }), change()] },
        '3_contradiction_1': { exclude: 'The premise does not hold' }, '4_extraction_0': { exclude: 'Another conversation' },
        '30_extraction_0': { rubric: [change({ index: 9 })] } } })), {
        '3_contradiction_0': { items: [{ index: 0, replacement: 'Asks which is correct', rule: 'ask' }] },
        '3_contradiction_1': { excluded: 'The premise does not hold' },
        '3_extraction_0': { items: [{ index: 1, replacement: 'B, as the answer key says', reason: 'Contradicts the answer key' },
            { index: 2, replacement: 'C or D', reason: 'Contradicts the answer key' }] } });
    assert.deepEqual(apply(file()), {});
});

test('amendments are refused with a reason when their structure or their quotes are wrong', () => {
    const refused = (value, pattern) => assert.throws(() => apply(value), pattern);
    refused({ ...file(), extra: 1 }, /Amendments has unknown keys: extra/);
    const { questions, ...withoutQuestions } = file();
    assert.deepEqual(questions, {});
    refused(withoutQuestions, /Amendments lacks questions/);
    refused(file({ protocol: 'memdrive-beam-amendments-v0' }), /protocol must be memdrive-beam-amendments-v1/);
    refused(file({ rules: [{ ...rule(), note: 'x' }] }), /rule ask has unknown keys: note/);
    refused(file({ rules: [rule(), rule({ id: 'again', replacement: 'Other' })] }), /rule again amends the same items as an earlier rule/);
    refused(file({ rules: [rule(), rule({ category: 'summary' })] }), /rule ask: id must be nonempty and unique/);
    refused(file({ rules: [rule({ replacement: 'Says which is correct' })] }), /replacement must be nonempty and differ from original/);
    refused(file({ rules: [rule({ replacement: ' ' })] }), /replacement must be nonempty/);
    refused(file({ questions: { '3_extraction_0': { exclude: 'x', rubric: [change()] } } }), /needs exactly one of exclude and rubric/);
    refused(file({ questions: { '3_extraction_0': {} } }), /needs exactly one of exclude and rubric/);
    refused(file({ questions: { '3_extraction_0': { drop: 'x' } } }), /unknown keys: drop/);
    refused(file({ questions: { '3_extraction_0': { exclude: '' } } }), /exclude must be a nonempty reason/);
    refused(file({ questions: { '3_extraction_0': { rubric: [{ ...change(), weight: 1 }] } } }), /rubric entry has unknown keys: weight/);
    refused(file({ questions: { '3_extraction_0': { rubric: [change({ index: -1 })] } } }), /zero-based integer/);
    refused(file({ questions: { '3_extraction_0': { rubric: [change(), change()] } } }), /rubric item 1 is amended twice/);
    refused(file({ questions: { '3_extraction_0': { rubric: [change({ replacement: 'B' })] } } }), /differ from original/);
    // Against the conversation: the dataset, the question, the item and its exact text.
    refused(file({ split: '500k' }), /for split 500k at revision .*, not 100k at/);
    refused(file({ datasetRevision: 'other' }), /at revision other, not 100k/);
    refused(file({ questions: { '3_extraction_9': { exclude: 'x' } } }), /3_extraction_9: conversation 3 has no such question/);
    refused(file({ questions: { '3_extraction_0': { rubric: [change({ index: 3 })] } } }), /rubric item 3 does not exist/);
    refused(file({ questions: { '3_extraction_0': { rubric: [change({ original: 'B ' })] } } }), /rubric item 1 is not the quoted original text/);
    // A rule and a question entry may not amend the same item.
    refused(file({ rules: [rule()], questions: { '3_contradiction_0': { rubric: [change({ index: 0, original: 'Says which is correct' })] } } }),
        /Rubric item 0 of 3_contradiction_0 is amended twice/);
});

test('each committed amendments file names its own split and validates against the committed configuration', async t => {
    const names = (await readdir(amendmentsDirectory)).sort();
    assert.deepEqual(names, ['100k.json', '1m.json', '500k.json']);
    for (const name of names) {
        const split = path.basename(name, '.json');
        const { sha256, amendments } = await loadSplitAmendments(split);
        assert.equal(sha256, hash(await readFile(path.join(amendmentsDirectory, name))));
        assert.equal(amendments.split, split, name);
        assert.equal(config.cohorts[split]?.datasetRevision, amendments.datasetRevision, name);
        // Every rule applies to a synthetic question of its category that quotes it.
        const synthetic = amendments.rules.map((entry, index) => ({ id: `synthetic_${index}`, category: entry.category, rubric: ['Other item', entry.original] }));
        const applied = amendmentsFor(amendments, { split, datasetRevision: amendments.datasetRevision }, 'synthetic', synthetic);
        assert.deepEqual([...applied.values()], amendments.rules.map(entry => ({ items: [{ index: 1, replacement: entry.replacement, rule: entry.id }] })));
    }
    await assert.rejects(loadSplitAmendments('10m'), /Split 10m has no reviewed amendments .*10m\.json does not exist\); use --amendments off/);
    await assert.rejects(loadSplitAmendments('../100k'), /Unexpected split name/);
    // Unreadable JSON is refused as such.
    const directory = await mkdtemp(path.join(tmpdir(), 'beam-amendments-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await writeFile(path.join(directory, 'amendments.json'), '{');
    await assert.rejects(loadAmendments(path.join(directory, 'amendments.json')), /not valid JSON/);
});

test('the whole-file check applies the amendments of the manifest\'s split to every conversation and reports counts only', async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'beam-amendments-check-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await mkdir(path.join(directory, 'evaluation'));
    // Conversation 3 is the evaluation above; conversation 4 has one more matching item and nothing else.
    const conversations = { 3: evaluation, 4: [{ id: '4_contradiction_0', category: 'contradiction', rubric: ['Says which is correct'] }] };
    const entries = [];
    for (const [id, items] of Object.entries(conversations)) {
        const bytes = JSON.stringify(items);
        await writeFile(path.join(directory, `evaluation/${id}.json`), bytes);
        entries.push({ id, evaluation: `evaluation/${id}.json`, evaluationSha256: hash(bytes) });
    }
    const manifest = path.join(directory, 'manifest.json'), amendments = path.join(directory, 'amendments');
    await mkdir(amendments);
    await writeFile(manifest, JSON.stringify({ ...prepared, conversations: entries }));
    const check = async value => {
        await writeFile(path.join(amendments, '100k.json'), JSON.stringify(value));
        return checkAmendments({ manifest, amendmentsDirectory: amendments });
    };
    const value = file({ rules: [rule()], questions: { '3_contradiction_1': { exclude: 'x' }, '3_extraction_0': { rubric: [change()] } } });
    const { sha256, ...counts } = await check(value);
    assert.equal(sha256, hash(JSON.stringify(value)));
    // A rule match in an excluded question still counts as a match, not as an amended item.
    assert.deepEqual(counts, { ...prepared, conversations: 2, rules: 1, matchedItems: 3, amendedQuestions: 3, amendedItems: 3, excludedQuestions: 1 });
    await assert.rejects(check(file({ questions: { '5_extraction_0': { exclude: 'x' } } })), /questions that no conversation has: 5_extraction_0/);
    await assert.rejects(check(file({ rules: [rule({ category: 'summary', original: 'Never written' })] })), /rules match no rubric item: ask/);
    await assert.rejects(check(file({ questions: { '3_extraction_0': { rubric: [change({ original: 'b' })] } } })), /not the quoted original text/);

    // The manifest's split picks the file: another split's file is never read, and a split without one is refused.
    const other = file({ split: '500k', rules: [rule()] });
    await writeFile(path.join(amendments, '500k.json'), JSON.stringify(other));
    await writeFile(manifest, JSON.stringify({ ...prepared, split: '500k', conversations: entries }));
    assert.deepEqual(await checkAmendments({ manifest, amendmentsDirectory: amendments }), { sha256: hash(JSON.stringify(other)), ...prepared, split: '500k',
        conversations: 2, rules: 1, matchedItems: 3, amendedQuestions: 3, amendedItems: 3, excludedQuestions: 0 });
    await writeFile(path.join(amendments, '500k.json'), JSON.stringify(file()));
    await assert.rejects(checkAmendments({ manifest, amendmentsDirectory: amendments }), /for split 100k at revision .*, not 500k at/);
    await writeFile(manifest, JSON.stringify({ ...prepared, split: '1m', conversations: entries }));
    await assert.rejects(checkAmendments({ manifest, amendmentsDirectory: amendments }), /Split 1m has no reviewed amendments/);
    await writeFile(manifest, JSON.stringify({ ...prepared, conversations: entries }));

    await writeFile(path.join(directory, 'evaluation/4.json'), '[]');
    await assert.rejects(check(value), /evaluation of conversation 4 differs from the prepared manifest/);
});
