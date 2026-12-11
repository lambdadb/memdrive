import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { MemDrive, builtInSkills, createFileTools, installBuiltInSkills } from '@functional-systems/memdrive';
import { fileClient } from './helpers/file-client.mjs';

// The CommonJS build: a separate copy of the SDK, as in another process, whose writes are not queued with this copy's.
const separateCopy = createRequire(import.meta.url)('@functional-systems/memdrive');
const name = 'skills-store';
const names = ['tidy-drive', 'import-client-memory'];
const pathOf = skill => `/skills/${skill}/SKILL.md`;
const mutationKinds = new Set(['upsert', 'update', 'delete', 'tag-create', 'alias-create', 'alias-retarget']);

async function setup() {
    const fixture = fileClient();
    const drive = await MemDrive.create({ client: fixture.client, name });
    const mutations = () => fixture.calls.filter(call => mutationKinds.has(call.kind)).length;
    return { fixture, drive, mutations };
}

test('each built-in skill is Agent Skills front matter whose name is its folder, a description of at most 1024 characters, then a body', () => {
    assert.deepEqual(Object.keys(builtInSkills), names);
    assert(Object.isFrozen(builtInSkills));
    for (const [skill, text] of Object.entries(builtInSkills)) {
        const front = /^---\nname: ([^\n]+)\ndescription: ([^\n]+)\n---\n\n# [^\n]+\n\n\S/.exec(text);
        assert(front, skill);
        assert.equal(front[1], skill);
        assert.match(front[1], /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
        assert(front[1].length <= 64 && front[2].length <= 1024, skill);
        // The skills refer to the write tool's description for the layout, not to a guide topic a host may not offer.
        assert.doesNotMatch(text, /editing topic|retrieval topic/, skill);
    }
    // Tidying leaves the journal and the skills alone.
    assert.match(builtInSkills['tidy-drive'], /Never change, move or delete anything under \/journal\/ or \/skills\/:/);
});

test('installBuiltInSkills creates each missing skill read-only in one write, then changes nothing while they hold the SDK\'s text', async () => {
    const { drive, mutations } = await setup();
    const installed = await installBuiltInSkills(drive);
    assert.deepEqual(installed.map(({ name: skill, path, outcome }) => ({ name: skill, path, outcome })),
        names.map(skill => ({ name: skill, path: pathOf(skill), outcome: 'created' })));
    const files = await drive.read({ paths: names.map(pathOf) });
    assert.deepEqual(files.map(file => [file.fileId, file.content, file.readOnly]), installed.map(({ name: skill, fileId }) => [fileId, builtInSkills[skill], true]));

    const writes = mutations();
    const again = await installBuiltInSkills(drive);
    assert.deepEqual(again, installed.map(install => ({ ...install, outcome: 'unchanged' })));
    assert.equal(mutations(), writes, 'nothing is written when every skill is in place');
});

test('installBuiltInSkills replaces a read-only skill with other text, keeps it read-only and leaves a file that is not read-only to its owner', async () => {
    const { drive } = await setup();
    const [tidy, imported] = await drive.write({ operations: [
        { op: 'create', path: pathOf('tidy-drive'), content: 'An earlier version.', readOnly: true },
        { op: 'create', path: pathOf('import-client-memory'), content: 'The user\'s own procedure.' },
    ] });
    const installed = await installBuiltInSkills(drive);
    assert.deepEqual(installed, [{ name: 'tidy-drive', path: pathOf('tidy-drive'), outcome: 'updated', fileId: tidy.fileId },
        { name: 'import-client-memory', path: pathOf('import-client-memory'), outcome: 'skipped', fileId: imported.fileId }]);
    const updated = await drive.read({ fileId: tidy.fileId });
    assert.deepEqual([updated.content, updated.readOnly], [builtInSkills['tidy-drive'], true]);
    const kept = await drive.read({ fileId: imported.fileId });
    assert.deepEqual([kept.content, Object.hasOwn(kept, 'readOnly')], ['The user\'s own procedure.', false]);
});

test('with checkpoint the install is a checkpointed write; a call that writes nothing creates no checkpoint', async () => {
    const { drive } = await setup();
    // A name of the README's form.
    const name = `skills-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
    const installed = await installBuiltInSkills(drive, { checkpoint: { name } });
    assert(installed.every(install => install.outcome === 'created'));
    const { latestCheckpoint } = await drive.describe();
    assert.equal(latestCheckpoint?.at.name, name);
    const view = await drive.read({ at: { kind: 'latest' }, paths: names.map(pathOf) });
    assert.deepEqual(view.map(file => file.readOnly), [true, true]);
    await installBuiltInSkills(drive, { checkpoint: { name: 'skills-2' } });
    assert.deepEqual((await drive.listCheckpoints()).checkpoints.map(checkpoint => checkpoint.at.name), [name]);
    // A malformed checkpoint fails as write would, also when every skill is in place and nothing would be written.
    for (const checkpoint of [{ name: 'x' }, { name: 'skills 3' }, { name: 'skills-3', at: 'main' }, 'skills-3', null])
        await assert.rejects(installBuiltInSkills(drive, { checkpoint }), { code: 'INVALID_INPUT', message: /^checkpoint must be \{ name \}/ }, JSON.stringify(checkpoint));
});

test('a change between the install\'s read and its write fails the whole write with FILE_CHANGED or PATH_EXISTS, and a later call decides again', async () => {
    const { drive, mutations } = await setup();
    const [tidy] = await drive.write({ operations: [{ op: 'create', path: pathOf('tidy-drive'), content: 'An earlier version.', readOnly: true }] });
    // Another writer changes the read-only skill after the install read it; the install then writes nothing.
    let afterOther;
    const changing = { ...drive, read: async (request, options) => {
        const files = await drive.read(request, options);
        await drive.write({ op: 'update', fileId: tidy.fileId, content: 'Another host\'s version.' }, { overrideReadOnly: true });
        afterOther = mutations();
        return files;
    } };
    await assert.rejects(installBuiltInSkills(changing), { code: 'FILE_CHANGED' });
    assert.equal(mutations(), afterOther);
    assert.equal((await drive.read({ path: pathOf('import-client-memory') })), null, 'the missing skill was not created either');
    // Another writer creates a file at a missing skill's path after the install read it.
    const creating = { ...drive, read: async (request, options) => {
        const files = await drive.read(request, options);
        await drive.write({ op: 'create', path: pathOf('import-client-memory'), content: 'The user\'s own procedure.' });
        afterOther = mutations();
        return files;
    } };
    await assert.rejects(installBuiltInSkills(creating), { code: 'PATH_EXISTS' });
    assert.equal(mutations(), afterOther);
    assert.equal((await drive.read({ fileId: tidy.fileId })).content, 'Another host\'s version.');
    const decided = await installBuiltInSkills(drive);
    assert.deepEqual(decided.map(install => install.outcome), ['updated', 'skipped']);
});

test('installs racing in two SDK copies can leave two files at one path; the next install fails with PATH_AMBIGUOUS before any change', async () => {
    const { drive, fixture, mutations } = await setup();
    const other = await separateCopy.open({ client: { ...fixture.client }, name });
    // Both installs have read the empty drive before either creates.
    let arrived = 0, release;
    const bothRead = new Promise(resolve => { release = resolve; });
    fixture.beforeUpsert = async () => { if (++arrived === 2) release(); await bothRead; };
    const [one, two] = await Promise.all([installBuiltInSkills(drive), separateCopy.installBuiltInSkills(other)]);
    fixture.beforeUpsert = undefined;
    assert([...one, ...two].every(install => install.outcome === 'created'));
    const writes = mutations();
    await assert.rejects(installBuiltInSkills(drive), { code: 'PATH_AMBIGUOUS',
        details: { paths: names.map((skill, index) => ({ path: pathOf(skill), fileIds: [one[index].fileId, two[index].fileId].sort() })) } });
    assert.equal(mutations(), writes);
});

test('installBuiltInSkills validates its request, and a model cannot change or delete an installed skill through the file tools', async () => {
    const { drive, fixture } = await setup();
    const before = fixture.calls.length;
    for (const request of [null, [], { checkpoint: { name: 'x-1' }, at: { kind: 'main' } }, { overrideReadOnly: true }])
        await assert.rejects(installBuiltInSkills(drive, request), { code: 'INVALID_INPUT' }, JSON.stringify(request));
    await assert.rejects(installBuiltInSkills(drive, {}, { overrideReadOnly: true }), { code: 'INVALID_INPUT' });
    assert.equal(fixture.calls.length, before, 'validation reads and writes nothing');
    const [tidy] = await installBuiltInSkills(drive);
    const tools = createFileTools({ drive, tools: ['write'], timeZone: 'UTC', agentName: 'Assistant' });
    await assert.rejects(tools.execute('write', { op: 'update', fileId: tidy.fileId, edits: [{ oldText: 'Tidying', newText: 'Sorting' }] }), { code: 'FILE_READ_ONLY' });
    await assert.rejects(tools.execute('write', { op: 'delete', fileId: tidy.fileId }), { code: 'FILE_READ_ONLY' });
    await assert.rejects(tools.execute('write', { op: 'create', path: tidy.path, content: 'Mine.' }), { code: 'PATH_EXISTS' });
    assert.equal((await drive.read({ fileId: tidy.fileId })).content, builtInSkills['tidy-drive']);
});
