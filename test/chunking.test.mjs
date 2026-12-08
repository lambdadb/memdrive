import assert from 'node:assert/strict';
import test from 'node:test';
import { create, createFileTools } from '@functional-systems/memdrive';
// Internal splitter of the boundary strategy; not part of the public API.
import { chunkSpans, headingContext, journalNoteLines, withoutRanges } from '../dist/esm/chunking.js';
import { isNoteLine } from '../dist/esm/journal.js';
import { fileClient } from './helpers/file-client.mjs';

/** Spans partition the text exactly, in order, each within the 800-code-point cap. */
function spansOf(text) {
    const spans = chunkSpans(text);
    assert.equal(spans.map(span => span.text).join(''), text);
    spans.forEach((span, index) => {
        assert.equal(span.start, index ? spans[index - 1].end : 0);
        assert.equal(span.text, text.slice(span.start, span.end));
        assert([...span.text].length <= 800);
    });
    assert.equal(spans.at(-1)?.end ?? 0, text.length);
    return spans.map(span => span.text);
}

test('a span ends at the last line end in its window rather than at a later sentence end', () => {
    // Sentence ends follow the line end at 500 up to 800; version 1 ended the span at 800.
    const first = 'x'.repeat(499) + '\n', second = 'Word. '.repeat(100);
    assert.deepEqual(spansOf(first + second), [first, second]);
    // A lone \r ends a line as in ranged reads.
    const carriage = 'x'.repeat(499) + '\r';
    assert.deepEqual(spansOf(carriage + second), [carriage, second]);
});

test('a paragraph break is still preferred over a later line end', () => {
    const paragraph = 'a'.repeat(449) + '\n\n', rest = 'b'.repeat(99) + '\nWord. ' + 'c'.repeat(394);
    assert.deepEqual(spansOf(paragraph + rest), [paragraph, rest]);
});

// Entries of 13 to 400 code points with sentence ends inside them; total well above the cap.
const journalLines = () => {
    const lengths = [57, 343, 120, 400, 13, 250, 399, 180, 343, 77, 301, 222];
    return Array.from({ length: 60 }, (_, index) => {
        const length = lengths[index % lengths.length];
        return ('One. Two words. ' + 'e'.repeat(length)).slice(0, length - 1) + '\n';
    });
};

/** Every span ends at a line end and every span but the last has at least half the cap. */
function assertWholeLines(lines) {
    const spans = spansOf(lines.join(''));
    assert(spans.length > 1);
    const ends = new Set(lines.map((_, index) => lines.slice(0, index + 1).join('').length));
    let offset = 0;
    for (const [index, span] of spans.entries()) {
        offset += span.length;
        assert(ends.has(offset), `span ${index} ends at a line end`);
        if (index < spans.length - 1) assert(span.length >= 400, `span ${index} has at least half the cap`);
    }
}

test('journal lines up to half the cap are never split and spans hold 400 to 800 code points', () => {
    assertWholeLines(journalLines());
});

test('a line of up to 401 code points with its line break is never split; one of 402 can be', () => {
    // Boundaries are allowed from 400 to 800 code points into a span, so only a line that
    // starts before 400 and ends after 800, 402 code points or more, can contain no boundary.
    for (const end of ['\n', '\r\n']) {
        const splits = length => Array.from({ length: 799 }, (_, index) => index + 2).filter(prefix => {
            const first = 'a'.repeat(prefix - end.length) + end, line = 'Word. '.repeat(80).slice(0, length - end.length) + end;
            return chunkSpans(first + line + 'z'.repeat(900)).some(span => span.end > first.length && span.end < first.length + line.length);
        });
        assert.deepEqual(splits(400), [], JSON.stringify(end));
        assert.deepEqual(splits(401), [], JSON.stringify(end));
        assert.deepEqual(splits(402), [399], JSON.stringify(end));
    }
});

test('without Intl.Segmenter, line ends are still preferred to sentence ends', () => {
    const descriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
    Object.defineProperty(Intl, 'Segmenter', { ...descriptor, value: undefined });
    try {
        assert.equal(typeof Intl.Segmenter, 'undefined');
        const first = 'x'.repeat(499) + '\n', second = 'Word. '.repeat(100);
        assert.deepEqual(spansOf(first + second), [first, second]);
        assertWholeLines(journalLines());
    } finally {
        Object.defineProperty(Intl, 'Segmenter', descriptor);
    }
    assert.equal(typeof Intl.Segmenter, 'function');
});

test('a line longer than the cap splits at sentence ends, whitespace or the cap as before', () => {
    const sentences = 'Word. '.repeat(300);
    assert.deepEqual(spansOf(sentences + '\nTail.'), [sentences.slice(0, 798), sentences.slice(798, 1596), sentences.slice(1596) + '\nTail.']);
    // Without sentence ends, the last whitespace in the window; without whitespace, the cap.
    const words = 'abcdefghi '.repeat(170);
    assert.deepEqual(spansOf(words), [words.slice(0, 800), words.slice(800, 1600), words.slice(1600)]);
    const solid = 'x'.repeat(1700);
    assert.deepEqual(spansOf(solid), [solid.slice(0, 800), solid.slice(800, 1600), solid.slice(1600)]);
    // A short line before a long one is not a span of its own: the floor at half the cap applies to line ends.
    const short = 'Heading line\n', long = 'Word. '.repeat(150);
    assert.deepEqual(spansOf(short + long), [(short + long).slice(0, 13 + 6 * 131), (short + long).slice(13 + 6 * 131)]);
});

test('CRLF lines end after \\n and a line-end boundary never falls inside \\r\\n; the cap fallback can', () => {
    const line = 'x'.repeat(298) + '\r\n';
    assert.deepEqual(spansOf(line.repeat(4)), [line.repeat(2), line.repeat(2)]);
    // The \r of the second line end is the 800th code point; its \n is the 801st.
    const first = 'a'.repeat(450) + '\r\n', second = 'b'.repeat(347) + '\r\n', third = 'c'.repeat(100);
    assert.deepEqual(spansOf(first + second + third), [first, second + third]);
    // Without any boundary in the window, the cap cuts after the 800th code point, here a \r.
    const long = 'x'.repeat(799) + '\r\n' + 'y'.repeat(100);
    assert.deepEqual(spansOf(long), [long.slice(0, 800), long.slice(800)]);
});

test('the cap counts code points and offsets are UTF-16 with non-BMP characters', () => {
    const first = '😀'.repeat(449) + '\n', second = 'Done. '.repeat(100);
    const spans = chunkSpans(first + second);
    assert.deepEqual(spans.map(({ start, end }) => [start, end]), [[0, 899], [899, 899 + 600]]);
    assert.deepEqual(spansOf(first + second), [first, second]);
    // Code-point cut inside a long emoji line never splits a surrogate pair.
    assert.deepEqual(spansOf('😀'.repeat(900)), ['😀'.repeat(800), '😀'.repeat(100)]);
});

test('boundary originals record version 4; version 1 originals stay readable and keep their version until rewritten', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'versions', chunking: { strategy: 'boundary' } });
    const docs = () => fixture.collections.get('versions').branches.get('main').docs;
    const file = await drive.write({ op: 'create', path: '/journal/a.md', content: 'First entry.' });
    const original = () => docs().get(`file:${file.fileId}`);
    assert.deepEqual(original().chunking, { strategy: 'boundary', version: '4' });
    // An original written before this version, with its chunks.
    original().chunking = { strategy: 'boundary', version: '1' };
    assert.equal((await drive.read({ fileId: file.fileId })).content, 'First entry.');
    assert.equal((await drive.search({ query: 'entry', mode: 'keyword' })).hits.length, 1);
    // A move reuses the stored chunks and keeps their version; a content change chunks again.
    await drive.write({ op: 'update', fileId: file.fileId, newPath: '/journal/b.md' });
    assert.deepEqual(original().chunking, { strategy: 'boundary', version: '1' });
    await drive.write({ op: 'append', fileId: file.fileId, content: 'Second entry.' });
    assert.deepEqual(original().chunking, { strategy: 'boundary', version: '4' });
    assert.deepEqual((await drive.search({ query: 'entry', mode: 'keyword' })).hits.map(hit => hit.content), ['First entry.\n\nSecond entry.\n']);
    const none = await create({ client: fixture.client, name: 'whole', chunking: { strategy: 'none' } });
    const whole = await none.write({ op: 'create', path: '/a.md', content: 'Text.' });
    assert.deepEqual(fixture.collections.get('whole').branches.get('main').docs.get(`file:${whole.fileId}`).chunking, { strategy: 'none', version: '1' });
});

test('an update resending the stored content keeps version 1; a move that finds the chunks missing chunks again under version 4', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'rechunk', chunking: { strategy: 'boundary' } });
    const docs = () => fixture.collections.get('rechunk').branches.get('main').docs;
    const file = await drive.write({ op: 'create', path: '/journal/a.md', content: 'First entry.' });
    const original = () => docs().get(`file:${file.fileId}`);
    const chunkIds = () => [...docs().values()].filter(doc => doc.kind === 'chunk' && doc.fileId === file.fileId).map(doc => doc.id);
    original().chunking = { strategy: 'boundary', version: '1' };
    const stored = chunkIds();
    await drive.write({ op: 'update', fileId: file.fileId, content: 'First entry.' });
    assert.deepEqual(original().chunking, { strategy: 'boundary', version: '1' });
    assert.deepEqual(chunkIds(), stored);
    // Chunks lost, for example to racing writers in separate processes, are written again by a move.
    for (const id of stored) docs().delete(id);
    await drive.write({ op: 'update', fileId: file.fileId, newPath: '/journal/b.md' });
    assert.deepEqual(original().chunking, { strategy: 'boundary', version: '4' });
    assert.equal(chunkIds().length, 1);
    assert.deepEqual((await drive.search({ query: 'entry', mode: 'keyword' })).hits.map(hit => hit.path), ['/journal/b.md']);
});

/** The stored chunks of one file in source order: text, offsets and embedding text. */
async function storedChunks(path, content, strategy = 'boundary') {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'headings', chunking: { strategy } });
    const file = await drive.write({ op: 'create', path, content });
    const docs = [...fixture.collections.get('headings').branches.get('main').docs.values()];
    assert.deepEqual(docs.find(doc => doc.kind === 'file').chunking, { strategy: 'boundary', version: '4' });
    return docs.filter(doc => doc.kind === 'chunk' && doc.fileId === file.fileId).sort((a, b) => a.start - b.start)
        .map(({ content: text, start, end, embeddingText }) => ({ text, start, end, embeddingText }));
}

// Paragraphs without spaces leave the splitter only the paragraph breaks below, so the
// spans are the parts listed here: each later part's text starts where the previous ends.
const parts = [
    '# Guide\n\n## Setup\n\n' + 'a'.repeat(500) + '\n\n',
    '### Linux\n' + 'b'.repeat(600) + '\n\n',
    'c'.repeat(600) + '\n\n',
    '## Usage #\n' + 'd'.repeat(600) + '\n\n',
    'e'.repeat(600) + '\n\n',
    '```sh\n# not a heading\n' + 'f'.repeat(560) + '\n```\n\n',
    'g'.repeat(600) + '\n',
];
const guide = parts.join('');
const offsets = parts.map((_, index) => parts.slice(0, index).join('').length);

test('Markdown chunks embed the headings in force at their start; text and offsets stay the version 2 spans', async () => {
    const chunks = await storedChunks('/notes/guide.md', guide);
    assert.deepEqual(chunks.map(({ text, start, end }) => ({ text, start, end })),
        parts.map((text, index) => ({ text, start: offsets[index], end: offsets[index] + text.length })));
    assert.deepEqual(chunks.map(({ text, start, end }) => ({ text, start, end })), chunkSpans(guide));
    assert.deepEqual(chunks.map(chunk => chunk.embeddingText), [
        parts[0], // Begins with its own top-level heading.
        `Guide\nSetup\n\n${parts[1]}`, // Begins with its own heading: its parents only.
        `Guide\nSetup\nLinux\n\n${parts[2]}`, // Mid-section in a nested heading.
        `Guide\n\n${parts[3]}`, // A shallower heading closes Setup and Linux.
        `Guide\nUsage\n\n${parts[4]}`, // The closing `#` is not part of the title.
        `Guide\nUsage\n\n${parts[5]}`,
        `Guide\nUsage\n\n${parts[6]}`, // `# not a heading` was inside a code fence.
    ]);
});

test('files without headings, other formats, front matter comments and the none strategy embed their text unchanged', async () => {
    for (const chunk of await storedChunks('/notes/guide.txt', guide)) assert.equal(chunk.embeddingText, chunk.text);
    const plain = 'a'.repeat(500) + '\n\n' + 'b'.repeat(600) + '\n';
    for (const chunk of await storedChunks('/notes/plain.md', plain)) assert.equal(chunk.embeddingText, chunk.text);
    const front = '---\ntitle: Guide\n# a YAML comment\n---\n' + plain;
    const chunks = await storedChunks('/notes/front.md', front);
    assert.equal(chunks.length, 2);
    for (const chunk of chunks) assert.equal(chunk.embeddingText, chunk.text);
    const fixture = fileClient();
    const whole = await create({ client: fixture.client, name: 'whole', chunking: { strategy: 'none' } });
    const file = await whole.write({ op: 'create', path: '/notes/guide.md', content: guide });
    const docs = [...fixture.collections.get('whole').branches.get('main').docs.values()].filter(doc => doc.fileId === file.fileId);
    assert.equal(docs.find(doc => doc.kind === 'chunk').embeddingText, guide);
    assert.deepEqual(docs.find(doc => doc.kind === 'file').chunking, { strategy: 'none', version: '1' });
});

test('each heading title in the embedding text is cut to its first 100 code points', async () => {
    const long = '😀' + 'h'.repeat(149);
    const content = `#   ${long}   \n\n## Short\n\n` + 'a'.repeat(500) + '\n\n' + 'b'.repeat(600) + '\n';
    const chunks = await storedChunks('/notes/long.md', content, 'auto');
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0].embeddingText, chunks[0].text);
    assert.equal(chunks[1].embeddingText, `😀${'h'.repeat(99)}\nShort\n\n${chunks[1].text}`);
});

/** The heading path of each span when `text` is cut at `cuts`, as title lists. */
function paths(text, ...cuts) {
    const starts = [0, ...cuts], spans = starts.map((start, index) => ({ start, text: text.slice(start, starts[index + 1] ?? text.length) }));
    return headingContext(text, spans).map((embedded, index) => {
        const prefix = embedded.slice(0, embedded.length - spans[index].text.length);
        assert(embedded.endsWith(spans[index].text) && (prefix === '' || prefix.endsWith('\n\n')));
        return prefix ? prefix.slice(0, -2).split('\n') : [];
    });
}
const after = (text, marker) => text.indexOf(marker);

test('fences, comments, front matter and indentation hide or reveal headings as a line scan of ATX headings', () => {
    let text = '# A\n~~~md\n# no\n```\n# still no\n~~~\n## B\nbody';
    assert.deepEqual(paths(text, after(text, 'body')), [[], ['A', 'B']]); // A tilde fence is closed only by tildes.
    text = '# A\n```\n# no\n## no\nbody';
    assert.deepEqual(paths(text, after(text, 'body')), [[], ['A']]); // An unclosed fence runs to the end.
    text = '---\ntitle: x\n# yaml\n...\n## B\nbody';
    assert.deepEqual(paths(text, after(text, 'body')), [[], ['B']]); // Front matter may end with `...`.
    text = '# A\n#tag\n####### seven\n    # code\n\t# tab\n   ##\tC\t\tD  \nbody';
    assert.deepEqual(paths(text, after(text, 'body')), [[], ['A', 'C D']]);
    text = '# A\n<!--\n# commented\n```\n-->\n<!-- # inline -->\n## B\nbody\n<!-- unclosed\n# hidden\ntail';
    assert.deepEqual(paths(text, after(text, 'body'), after(text, 'tail')), [[], ['A', 'B'], ['A', 'B']]);
    text = '\uFEFF# Title\nbody';
    assert.deepEqual(paths(text, after(text, 'body')), [[], ['Title']]); // A byte-order mark does not hide the first heading.
    text = '# A\u2028B\n```x\u2028y\n# no\n```\n## C \\#\nbody';
    assert.deepEqual(paths(text, after(text, 'body')), [[], ['A B', 'C \\#']]); // U+2028 stays inside a line; an escaped `#` stays.
});

test('a record whose said holds a heading line and an unclosed fence leaves the heading path of the rest of the file alone', async () => {
    const drive = await create({ client: fileClient().client, name: 'record-headings' });
    await drive.write({ op: 'create', path: '/journal/2026-03-02.md', content: '# 2026-03-02\n' });
    const tools = createFileTools({ drive, tools: ['write'], timeZone: 'UTC', agentName: 'Assistant', now: () => new Date('2026-03-02T10:00:00Z') });
    await tools.execute('write', { op: 'record', said: 'Here is my plan:\n# Budget\n```\nstill open', note: 'Kept the plan.' });
    await tools.execute('write', { op: 'record', said: 'Later entry.' });
    await drive.write({ op: 'append', path: '/journal/2026-03-02.md', content: '## Evening\nbody' });
    const text = (await drive.read({ path: '/journal/2026-03-02.md' })).content;
    // Said's later lines are indented four spaces, past the three a heading or fence may have, so neither "# Budget" nor the
    // fence counts; the note line, at two spaces, is plain text.
    assert.match(text, /\n {4}# Budget\n {4}```\n {4}still open\n {2}- Assistant → Kept the plan\.\n/);
    assert.deepEqual(paths(text, after(text, '# Budget'), after(text, 'Later entry'), after(text, 'body')),
        [[], ['2026-03-02'], ['2026-03-02'], ['2026-03-02', 'Evening']]);
});

test('HTML comments hide headings and fences wherever they open outside code, until the next -->', () => {
    const at = (text, marker = 'body') => paths(text, text.indexOf(marker))[1];
    assert.deepEqual(at('# A\n<!--\n# hidden\n-->\nbody'), ['A']); // At line start.
    assert.deepEqual(at('# Real section\n\nParagraph <!--\n# Hidden draft heading\n-->\n\nbody'), ['Real section']); // Mid-line.
    assert.deepEqual(at('# A\n```\n<!--\n```\n## B\nbody'), ['A', 'B']); // Inside a fence: ignored.
    assert.deepEqual(at('# A\nUse `<!--` to open one.\n## B\nbody'), ['A', 'B']); // After an odd number of backticks: inline code.
    assert.deepEqual(at('# A\nx ``<!--`` y\n## hidden\n-->\nbody'), ['A']); // An even number opens one, even inside a double-backtick span.
    assert.deepEqual(at('---\nnote: <!--\n---\n# A\nbody'), ['A']); // Inside front matter: ignored.
    assert.deepEqual(at('# A\nx <!-- a --> y <!-- b --> z\n## B\nbody'), ['A', 'B']); // Several on one line, all closed.
    assert.deepEqual(at('# A\nx <!-- a --> y <!--\n## hidden\n-->\nbody'), ['A']); // The last one stays open.
    assert.deepEqual(at('# A\n<!-- never closed\n## hidden\nbody'), ['A']); // Runs to the end of the file.
    assert.deepEqual(at('# A\n-->\n## B\nbody'), ['A', 'B']); // A stray --> changes nothing.
    assert.deepEqual(at('# A\n<!--\n```\n-->\n## B\nbody'), ['A', 'B']); // A fence marker inside a comment is ignored.
    assert.deepEqual(at('# A\n<!--\n--> ## not a heading\n## B\nbody'), ['A', 'B']); // Text after --> on its line is no heading.
    assert.deepEqual(at('# A\n<!--\n--> x <!--\n## hidden\n-->\nbody'), ['A']); // A comment can reopen after -->.
    assert.deepEqual(at('# A\n<!-->\n## B\n<!--->\n### C\nbody'), ['A', 'B', 'C']); // <!--> and <!---> close at once.
    assert.deepEqual(at('# A <!-- draft\n## hidden\n-->\nbody'), ['A']); // The heading counts; the comment opens after it.
    assert.deepEqual(at('# A\n## B <!-- x --> C\nbody'), ['A', 'B C']); // A title leaves out comment text.
});

test('heading paths follow levels, empty headings, line endings and where a span begins', () => {
    let text = '# A\n### C\nx\n## B\ny';
    assert.deepEqual(paths(text, after(text, 'x'), after(text, 'y')), [[], ['A', 'C'], ['A', 'B']]);
    text = '### C\nx\n# A\ny';
    assert.deepEqual(paths(text, after(text, 'x'), after(text, 'y')), [[], ['C'], ['A']]);
    text = '# A\n## B\n##\nx\n## #\ny';
    assert.deepEqual(paths(text, after(text, 'x'), after(text, 'y')), [[], ['A'], ['A']]); // Empty headings close sections and show nothing.
    text = '# A\r\n## B\rbody';
    assert.deepEqual(paths(text, after(text, '## B'), after(text, 'body')), [[], ['A'], ['A', 'B']]);
    text = '# A\n\n\n## B\nbody';
    assert.deepEqual(paths(text, after(text, '\n\n## B')), [[], ['A']]); // A span starting at the blank line before its heading.
    text = '# Alpha\nbody';
    assert.deepEqual(paths(text, 3), [[], ['Alpha']]); // A span starting inside a heading line.
});

test('heading titles are found in linear time on very long lines', { timeout: 30_000 }, () => {
    // 5 MiB lines. The quadratic closing-sequence pattern this replaces took 2.4 s on an
    // 80,000-space line, so these lines would take hours with it and time the test out;
    // the linear scan takes milliseconds.
    const long = 5 * 1024 * 1024;
    let text = '# a' + ' '.repeat(long) + 'b\nbody';
    assert.deepEqual(paths(text, after(text, 'body')), [[], ['a b']]);
    text = '# a' + '\t'.repeat(long) + '#\nbody';
    assert.deepEqual(paths(text, after(text, 'body')), [[], ['a']]);
    text = '# ' + '#'.repeat(long) + '\nbody';
    assert.deepEqual(paths(text, after(text, 'body')), [[], []]);
    text = '# t' + 'x'.repeat(long) + '\n' + '`'.repeat(long) + '\n' + '~'.repeat(long) + '\nbody';
    assert.deepEqual(paths(text, after(text, 'body')), [[], ['t' + 'x'.repeat(99)]]);
});

test('a version 2 Markdown original keeps its chunks through a move and gains heading paths when rewritten', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'moves', chunking: { strategy: 'boundary' } });
    const docs = () => fixture.collections.get('moves').branches.get('main').docs;
    const content = '# A\n' + 'a'.repeat(500) + '\n\n' + 'b'.repeat(600) + '\n';
    const file = await drive.write({ op: 'create', path: '/notes/a.md', content });
    const original = () => docs().get(`file:${file.fileId}`);
    const chunks = () => [...docs().values()].filter(doc => doc.kind === 'chunk' && doc.fileId === file.fileId).sort((x, y) => x.start - y.start);
    // As written by version 2: the same spans, embedded as their text.
    original().chunking = { strategy: 'boundary', version: '2' };
    for (const chunk of chunks()) chunk.embeddingText = chunk.content;
    const stored = chunks().map(chunk => chunk.id);
    await drive.write({ op: 'update', fileId: file.fileId, newPath: '/notes/b.md' });
    assert.deepEqual(original().chunking, { strategy: 'boundary', version: '2' });
    assert.deepEqual(chunks().map(chunk => chunk.id), stored);
    assert(chunks().every(chunk => chunk.embeddingText === chunk.content));
    await drive.write({ op: 'append', fileId: file.fileId, content: 'c' });
    assert.deepEqual(original().chunking, { strategy: 'boundary', version: '4' });
    assert.deepEqual(chunks().map(chunk => chunk.embeddingText.slice(0, chunk.embeddingText.length - chunk.content.length)), ['', 'A\n\n']);
});

test('a note line is two spaces, a dash, a name of 1 to 64 code points without →, " →" and a note of up to 300, or nothing', () => {
    for (const line of ['  - Assistant → Kept the plan.', '  - A →', '  - A → x', `  - ${'n'.repeat(64)} → ${'x'.repeat(300)}`,
        '  - Claude Code → a → b', '  - 😀 → note'])
        assert(isNoteLine(line), JSON.stringify(line));
    for (const line of ['   - A → x', ' - A → x', '  -A → x', '  - A→ x', '  - A →x', '  -  A → x', '  - A  → x', '  - → x',
        `  - ${'n'.repeat(65)} → x`, `  - A → ${'x'.repeat(301)}`, '  - A\u0007B → x', '  - A → x\n', '- 09:00 said', '    said'])
        assert(!isNoteLine(line), JSON.stringify(line));
    // Only a note line that directly follows a line that is neither blank nor a note line is left out.
    const text = '  - A → first\n- 09:00 said\n  - A → kept\n  - A → second\n\n  - A → after blank\r\n- 10:00 x\r\n  - A → crlf';
    assert.deepEqual(journalNoteLines(text).map(({ start, end }) => text.slice(start, end)), ['  - A → kept\n', '  - A → crlf']);
    assert.deepEqual(journalNoteLines(''), []);
});

/** A journal of `count` records written by the file tools, with or without notes, and its stored chunks in source order. */
async function journal({ count = 40, notes = true, path = '/journal/2026-03-02.md', said = index => `Entry ${index}: ${'word '.repeat(10 + (index * 7) % 30)}done.` } = {}) {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'journal', chunking: { strategy: 'boundary' } });
    const tools = createFileTools({ drive, tools: ['write'], timeZone: 'UTC', agentName: 'Assistant', now: () => new Date('2026-03-02T10:00:00Z') });
    for (let index = 0; index < count; index++) {
        const note = typeof notes === 'function' ? notes(index) : notes ? `Answered question ${index} with ${'detail '.repeat(index % 20)}and a plan.` : undefined;
        const result = await tools.execute('write', { op: 'record', said: said(index), ...(note === undefined ? {} : { note }) });
        assert(!result.error, JSON.stringify(result.error));
    }
    let content = (await drive.read({ path: '/journal/2026-03-02.md' })).content;
    if (path !== '/journal/2026-03-02.md') {
        await drive.write({ op: 'create', path, content });
        content = (await drive.read({ path })).content;
    }
    const file = (await drive.read({ path }));
    const docs = [...fixture.collections.get('journal').branches.get('main').docs.values()];
    const chunks = docs.filter(doc => doc.kind === 'chunk' && doc.fileId === file.fileId).sort((a, b) => a.start - b.start)
        .map(({ content: text, start, end, embeddingText }) => ({ text, start, end, embeddingText }));
    return { fixture, drive, content, chunks, original: docs.find(doc => doc.id === `file:${file.fileId}`) };
}
const withoutNotes = text => text.split('\n').filter(line => !isNoteLine(line)).join('\n');
const counted = (text, notes) => [...text].length - notes.reduce((sum, range) => sum + [...text.slice(range.start, range.end)].length, 0);

/** The stored chunks of one file written with `drive.write`, in source order. */
async function chunksOf(path, content) {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'chunks', chunking: { strategy: 'boundary' } });
    const file = await drive.write({ op: 'create', path, content });
    return [...fixture.collections.get('chunks').branches.get('main').docs.values()].filter(doc => doc.kind === 'chunk' && doc.fileId === file.fileId)
        .sort((a, b) => a.start - b.start).map(({ content: text, start, end, embeddingText }) => ({ text, start, end, embeddingText }));
}

test('a journal without notes is chunked exactly as before', async () => {
    // Ten entries of 200 code points with the paragraph join: paragraph breaks every 200, so each 800-code-point window
    // ends at its cap, which is a paragraph break; the last entry ends with one line break.
    const entries = Array.from({ length: 10 }, (_, index) => `- 10:0${index} ${String(index).repeat(190)}`);
    const text = entries.join('\n\n') + '\n';
    assert.equal(text.length, 1999);
    const hand = [[0, 800], [800, 1600], [1600, 1999]];
    const chunks = await chunksOf('/journal/2026-03-02.md', text);
    assert.deepEqual(chunks.map(({ start, end }) => [start, end]), hand);
    assert(chunks.every(chunk => chunk.embeddingText === chunk.text && chunk.text === text.slice(chunk.start, chunk.end)));
    // A tools-written journal without notes: span ends recorded from origin/main (bb0b8c3).
    const { content, chunks: written } = await journal({ notes: false });
    assert.equal(content.length, 5839);
    assert.deepEqual(written.map(chunk => chunk.end), [720, 1415, 2090, 2890, 3665, 4415, 5140, 5839]);
    assert(written.every(chunk => chunk.embeddingText === chunk.text));
});

test('journals with \r\n and lone \r line ends set their note lines apart the same way', async () => {
    for (const lineEnd of ['\r\n', '\r']) {
        // Each entry counts 200 code points: an 8-code-point stamp, 188 of text and two line ends; its note line is free.
        const entries = Array.from({ length: 10 }, (_, index) => `- 10:0${index} ${String(index).repeat(188)}${lineEnd}  - Assistant → note ${index}${lineEnd}${lineEnd}`);
        const text = entries.join('');
        const at = count => entries.slice(0, count).join('').length;
        const chunks = await chunksOf('/journal/2026-03-02.md', text);
        assert.deepEqual(chunks.map(({ start, end }) => [start, end]), [[0, at(4)], [at(4), at(8)], [at(8), at(10)]], JSON.stringify(lineEnd));
        for (const chunk of chunks) assert.equal(chunk.embeddingText, chunk.text.replace(new RegExp(`  - Assistant → note \\d${lineEnd}`, 'g'), ''));
    }
});

test('a span ends after a note line that only line ends separate it from', async () => {
    for (const lineEnd of ['\n', '\r\n', '\r']) {
        // The cap falls right before the line end (or, for \r\n, between its two characters) that precedes the note.
        const length = lineEnd === '\r\n' ? 791 : 792;
        const last = `- 14:05 ${'x'.repeat(length)}${lineEnd}  - Assistant → noted the long token`;
        assert.deepEqual(chunkSpans(last, journalNoteLines(last)).map(span => span.end), [last.length], JSON.stringify(lineEnd));
        const text = `${last}${lineEnd}${lineEnd}- 14:06 ${'short words here. '.repeat(60)}`;
        const chunks = await chunksOf('/journal/2026-03-02.md', text);
        assert.equal(chunks[0].end, last.length + lineEnd.length, JSON.stringify(lineEnd));
        assert(chunks.every(chunk => !chunk.embeddingText.includes('noted the long token')), JSON.stringify(lineEnd));
    }
});

test('a span that would begin with a note line ends after it', () => {
    // The line end before the note is the 800th counted code point, a line-end boundary at the cap: without the rule the
    // next span would begin with the note line.
    const entry = `- 14:05 ${'a'.repeat(491)}\n    ${'b'.repeat(295)}\n`;
    assert.equal([...entry].length, 800);
    const text = `${entry}  - Assistant → the note\n\n- 14:06 ${'next entry. '.repeat(80)}`;
    const spans = chunkSpans(text, journalNoteLines(text));
    assert.equal(spans[0].end, text.indexOf('\n\n- 14:06') + 1);
    assert(spans.every(span => !isNoteLine(span.text.split(/\r\n|\r|\n/)[0])));
});

test('a journal chunk holds at most 2,400 code points, notes included', async () => {
    // Short messages with long notes: only the messages count toward 800, so without the second limit a chunk held
    // hundreds of entries.
    const text = Array.from({ length: 400 }, (_, index) => `- 10:${String(index % 60).padStart(2, '0')} ok\n  - Assistant → ${'n'.repeat(300)}`).join('\n\n') + '\n';
    const notes = journalNoteLines(text), spans = chunkSpans(text, notes);
    assert.equal(notes.length, 400);
    assert.equal(spans.map(span => span.text).join(''), text);
    for (const span of spans) {
        assert([...span.text].length <= 2400);
        assert(!isNoteLine(span.text.split('\n')[0]));
        assert(notes.every(range => range.end <= span.start || range.start >= span.end || (range.start >= span.start && range.end <= span.end)));
    }
    // Short Korean records with notes of 120 code points, in six day files: a search result of the tools' default
    // 40,000 bytes now holds at least five hits.
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'korean', chunking: { strategy: 'boundary' } });
    const tools = createFileTools({ drive, tools: ['search', 'write'], timeZone: 'UTC', agentName: 'Assistant', now: () => new Date('2026-03-02T10:00:00Z') });
    const operations = Array.from({ length: 100 }, (_, index) => ({ op: 'record', said: `네 ${index}`, note: `사용자가 동의했다. ${'계획을 확인하고 다음 단계를 정리했다. '.repeat(4)}`.slice(0, 120) }));
    for (let index = 0; index < operations.length; index += 20) assert(!(await tools.execute('write', { operations: operations.slice(index, index + 20) })).error);
    const day = (await drive.read({ path: '/journal/2026-03-02.md' })).content;
    for (let copy = 3; copy <= 7; copy++) await drive.write({ op: 'create', path: `/journal/2026-03-0${copy}.md`, content: day });
    const { hits } = await tools.execute('search', { query: '네', mode: 'keyword' });
    assert(hits.length >= 5, String(hits.length));
    assert(hits.every(hit => [...hit.content].length <= 2400));
});

test('typical entries are cut as before the second limit', async () => {
    // Messages of 215 to 410 code points with notes under 300: span ends recorded from b7dc52b, which had no second limit.
    const { content, chunks } = await journal({ count: 30, said: index => `Message ${index}: ` + 'word '.repeat(40 + (index * 13) % 40),
        notes: index => `Note ${index}: ` + 'note words '.repeat(5 + (index * 7) % 20) });
    assert.equal(content.length, 14999);
    assert.deepEqual(chunks.map(chunk => chunk.end), [740, 1828, 2864, 3828, 4940, 6004, 6996, 8136, 9224, 10240, 11184, 12076, 13116, 14084, 14999]);
});

test('note removal visits each note range a bounded number of times, however many spans', () => {
    // Long single-line messages keep the text small for its number of spans: on Node.js 20 the sentence segmenter that
    // chunkSpans runs over the whole text holds a copy of the text for every sentence, so a text of many short lines
    // would need gigabytes.
    const text = Array.from({ length: 300 }, (_, index) => `- 10:00 ${'word '.repeat(79)}end ${index % 10}\n  - A → n\n`).join('\n');
    const notes = journalNoteLines(text), spans = chunkSpans(text, notes);
    let reads = 0;
    const counting = new Proxy(notes, { get: (target, key, receiver) => { if (typeof key === 'string' && /^\d+$/.test(key)) reads++; return Reflect.get(target, key, receiver); } });
    const indexed = withoutRanges(spans, counting);
    assert(spans.length > 100);
    assert(reads <= 4 * (notes.length + spans.length), `${reads} reads for ${notes.length} notes and ${spans.length} spans`);
    assert.deepEqual(indexed, spans.map(span => span.text.replace(/ {2}- A → n\n/g, '')));
});

test('a note after a message line of Unicode whitespace other than spaces and tabs is set apart', async () => {
    const { content, chunks } = await journal({ count: 1, said: () => 'hello\n　', notes: () => 'private note' });
    assert.equal(content, '- 10:00 hello\n    　\n  - Assistant → private note\n');
    assert.equal(journalNoteLines(content).length, 1);
    assert.deepEqual(chunks.map(chunk => chunk.embeddingText), ['- 10:00 hello\n    　\n']);
});

test('journal note lines take no room in a chunk and are left out of its indexed text, which equals the journal without notes', async () => {
    const noted = await journal(), plain = await journal({ notes: false });
    const notes = journalNoteLines(noted.content);
    assert.equal(notes.length, 40);
    // Offsets round-trip and the spans partition the file.
    assert.equal(noted.chunks.map(chunk => chunk.text).join(''), noted.content);
    for (const chunk of noted.chunks) assert.equal(noted.content.slice(chunk.start, chunk.end), chunk.text);
    for (const [index, chunk] of noted.chunks.entries()) {
        // The window counts only code points outside note lines: 400 to 800, the last chunk aside.
        const own = notes.filter(range => range.start >= chunk.start && range.end <= chunk.end).map(range => ({ start: range.start - chunk.start, end: range.end - chunk.start }));
        assert(counted(chunk.text, own) <= 800);
        if (index < noted.chunks.length - 1) assert(counted(chunk.text, own) >= 400);
        // No chunk begins with a note line or cuts one; the stored text keeps the notes.
        assert(!isNoteLine(chunk.text.split('\n')[0]));
        assert(notes.every(range => range.end <= chunk.start || range.start >= chunk.end || (range.start >= chunk.start && range.end <= chunk.end)));
        assert.equal(chunk.embeddingText, withoutNotes(chunk.text));
    }
    assert(noted.chunks.some(chunk => chunk.text.includes('  - Assistant → ')));
    // As many statements per chunk as without notes: the same chunks, indexed alike.
    assert.equal(withoutNotes(noted.content), plain.content);
    assert.deepEqual(noted.chunks.map(chunk => chunk.embeddingText), plain.chunks.map(chunk => chunk.embeddingText));
    assert(noted.chunks.length < chunkSpans(noted.content).length);
});

test('multi-line said, blank lines inside said, entries without notes and entries longer than the window', async () => {
    const said = index => index % 5 === 0 ? `Long ${index}. ${'Sentence with several words. '.repeat(70)}`
        : index % 3 === 0 ? `First line ${index}\nsecond line\n\nafter a blank line` : `Short ${index}.`;
    const notes = index => index % 2 ? undefined : `Note for ${index}.`;
    const noted = await journal({ count: 30, said, notes }), plain = await journal({ count: 30, said, notes: false });
    assert.equal(journalNoteLines(noted.content).length, 15);
    assert.equal(noted.chunks.map(chunk => chunk.text).join(''), noted.content);
    for (const chunk of noted.chunks) {
        assert(!isNoteLine(chunk.text.split('\n')[0]));
        assert.equal(chunk.embeddingText, withoutNotes(chunk.text));
    }
    // A long entry is split inside its said; its note stays with the entry's last said line.
    const long = noted.content.indexOf('  - Assistant → Note for 0.');
    const holder = noted.chunks.find(chunk => chunk.start <= long && chunk.end > long);
    assert(holder.start > noted.content.indexOf('Long 0.') && holder.text.includes('Sentence with several words.'));
    assert.deepEqual(noted.chunks.map(chunk => chunk.embeddingText), plain.chunks.map(chunk => chunk.embeddingText));
});

test('note-like lines outside /journal/, a journal of notes alone and the none strategy are indexed as before', async () => {
    const outside = await journal({ path: '/notes/copy.md' });
    const spans = chunkSpans(outside.content);
    assert.deepEqual(outside.chunks.map(({ text, start, end }) => ({ text, start, end })), spans);
    assert.deepEqual(outside.chunks.map(chunk => chunk.embeddingText), headingContext(outside.content, spans));
    // Note lines with no entry before them, at the start of a file or after another note line, count and are indexed.
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'notes', chunking: { strategy: 'boundary' } });
    const only = Array.from({ length: 30 }, (_, index) => `  - Assistant → Note ${index} ${'x'.repeat(60)}`).join('\n') + '\n';
    await drive.write({ op: 'create', path: '/journal/only.md', content: only });
    const docs = [...fixture.collections.get('notes').branches.get('main').docs.values()].filter(doc => doc.kind === 'chunk').sort((a, b) => a.start - b.start);
    assert.deepEqual(docs.map(doc => doc.content), chunkSpans(only).map(span => span.text));
    assert(docs.every(doc => doc.embeddingText === doc.content));
    const whole = await create({ client: fixture.client, name: 'whole', chunking: { strategy: 'none' } });
    const text = '- 09:00 said\n  - Assistant → note\n';
    await whole.write({ op: 'create', path: '/journal/a.md', content: text });
    assert.deepEqual([...fixture.collections.get('whole').branches.get('main').docs.values()].filter(doc => doc.kind === 'chunk').map(doc => doc.embeddingText), [text]);
});

test('search finds journal entries by their said, not their note, and returns the stored text with notes and a verified range', async () => {
    const { fixture, drive, content } = await journal({ count: 3, said: index => `Statement ${index} about gardening.`, notes: index => `Replied with tomatoes ${index}.` });
    const outside = await drive.write({ op: 'create', path: '/notes/copy.md', content });
    fixture.matchTerms = true;
    const hits = (await drive.search({ query: 'gardening', mode: 'keyword' })).hits.filter(hit => hit.path.startsWith('/journal/'));
    assert.equal(hits.length, 1);
    assert.match(hits[0].content, /  - Assistant → Replied with tomatoes 0\./);
    assert.equal(content.slice(hits[0].range.start, hits[0].range.end), hits[0].content);
    // A word only the notes hold matches the copy outside the journal alone.
    assert.deepEqual((await drive.search({ query: 'tomatoes', mode: 'keyword' })).hits.map(hit => hit.fileId), [outside.fileId]);
});

test('a version 3 journal original keeps its chunks through a move and is cut without its notes when written again', async () => {
    const { fixture, drive } = await journal({ count: 20 });
    const docs = () => fixture.collections.get('journal').branches.get('main').docs;
    const file = await drive.read({ path: '/journal/2026-03-02.md' });
    const original = () => docs().get(`file:${file.fileId}`);
    const stored = () => [...docs().values()].filter(doc => doc.kind === 'chunk' && doc.fileId === file.fileId);
    // As written by version 3: embedded with their notes.
    original().chunking = { strategy: 'boundary', version: '3' };
    for (const doc of stored()) doc.embeddingText = doc.content;
    const before = stored().map(doc => doc.id);
    await drive.write({ op: 'update', fileId: file.fileId, newPath: '/journal/2026-03-03.md' });
    assert.deepEqual([original().chunking, stored().map(doc => doc.id)], [{ strategy: 'boundary', version: '3' }, before]);
    assert(stored().some(doc => doc.embeddingText.includes('  - Assistant → ')));
    await drive.write({ op: 'append', fileId: file.fileId, content: '- 11:00 later' });
    assert.deepEqual(original().chunking, { strategy: 'boundary', version: '4' });
    assert(stored().every(doc => !doc.embeddingText.includes('  - Assistant → ')));
});
