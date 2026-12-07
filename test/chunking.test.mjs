import assert from 'node:assert/strict';
import test from 'node:test';
import { create, createFileTools } from '@functional-systems/memdrive';
// Internal splitter of the boundary strategy; not part of the public API.
import { chunkSpans, headingContext } from '../dist/esm/chunking.js';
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

test('boundary originals record version 3; version 1 originals stay readable and keep their version until rewritten', async () => {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'versions', chunking: { strategy: 'boundary' } });
    const docs = () => fixture.collections.get('versions').branches.get('main').docs;
    const file = await drive.write({ op: 'create', path: '/journal/a.md', content: 'First entry.' });
    const original = () => docs().get(`file:${file.fileId}`);
    assert.deepEqual(original().chunking, { strategy: 'boundary', version: '3' });
    // An original written before this version, with its chunks.
    original().chunking = { strategy: 'boundary', version: '1' };
    assert.equal((await drive.read({ fileId: file.fileId })).content, 'First entry.');
    assert.equal((await drive.search({ query: 'entry', mode: 'keyword' })).hits.length, 1);
    // A move reuses the stored chunks and keeps their version; a content change chunks again.
    await drive.write({ op: 'update', fileId: file.fileId, newPath: '/journal/b.md' });
    assert.deepEqual(original().chunking, { strategy: 'boundary', version: '1' });
    await drive.write({ op: 'append', fileId: file.fileId, content: 'Second entry.' });
    assert.deepEqual(original().chunking, { strategy: 'boundary', version: '3' });
    assert.deepEqual((await drive.search({ query: 'entry', mode: 'keyword' })).hits.map(hit => hit.content), ['First entry.\n\nSecond entry.\n']);
    const none = await create({ client: fixture.client, name: 'whole', chunking: { strategy: 'none' } });
    const whole = await none.write({ op: 'create', path: '/a.md', content: 'Text.' });
    assert.deepEqual(fixture.collections.get('whole').branches.get('main').docs.get(`file:${whole.fileId}`).chunking, { strategy: 'none', version: '1' });
});

test('an update resending the stored content keeps version 1; a move that finds the chunks missing chunks again under version 3', async () => {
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
    assert.deepEqual(original().chunking, { strategy: 'boundary', version: '3' });
    assert.equal(chunkIds().length, 1);
    assert.deepEqual((await drive.search({ query: 'entry', mode: 'keyword' })).hits.map(hit => hit.path), ['/journal/b.md']);
});

/** The stored chunks of one file in source order: text, offsets and embedding text. */
async function storedChunks(path, content, strategy = 'boundary') {
    const fixture = fileClient();
    const drive = await create({ client: fixture.client, name: 'headings', chunking: { strategy } });
    const file = await drive.write({ op: 'create', path, content });
    const docs = [...fixture.collections.get('headings').branches.get('main').docs.values()];
    assert.deepEqual(docs.find(doc => doc.kind === 'file').chunking, { strategy: 'boundary', version: '3' });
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
    assert.deepEqual(original().chunking, { strategy: 'boundary', version: '3' });
    assert.deepEqual(chunks().map(chunk => chunk.embeddingText.slice(0, chunk.embeddingText.length - chunk.content.length)), ['', 'A\n\n']);
});
