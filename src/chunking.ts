import { isNoteLine } from './journal.js';

/** A UTF-16 range of a source text. */
type Range = { start: number; end: number };

// Exact source partitions: UTF-16 offsets for slice(), a Unicode-code-point cap.
// In the second half of each window, a span ends at the last paragraph break, else
// line end, else sentence end, else whitespace, else at the cap. A line of at most
// 401 code points with its line break, such as a short line of a journal entry, is
// never split; an entry of several lines can be split between its lines.
// English sentence detection is deliberate; other languages are not optimized.
//
// `uncounted`, sorted and disjoint whole lines such as `journalNoteLines` returns, take
// no room in the 800-code-point window: it and the floor of its second half count only
// the code points outside them. A span never ends inside one of them or before one with
// only spaces, tabs and line breaks between, so a span never begins with one; such an
// end moves to the end of that line. A second limit bounds the stored text: when a span
// cut by the first would hold more than 2,400 code points (three windows), notes included,
// it ends instead at the last boundary of the same kinds, in the same order, in the second
// half of a 2,400-code-point window that is not inside or before such a line, else at that
// cap when it is not, else at the last line end in the window that is not. Without
// `uncounted`, or when the second limit is not reached, spans are as without this limit.
export function chunkSpans(text: string, uncounted: Range[] = []): Array<{start: number; end: number; text: string}> {
    const limit = 800, storedLimit = 3 * limit;
    const offsets = [0];
    // counted[i]: the code points before point i that lie outside `uncounted`.
    const counted = [0];
    let cursor = 0;
    for (const char of text) {
        const at = offsets.at(-1)!;
        while (cursor < uncounted.length && uncounted[cursor]!.end <= at) cursor++;
        const inside = cursor < uncounted.length && uncounted[cursor]!.start <= at;
        offsets.push(at + char.length);
        counted.push(counted.at(-1)! + (inside ? 0 : 1));
    }
    // The first point at or after `from` before which `count` more code points are counted, or the last point.
    const reach = (from: number, count: number) => {
        let low = from, high = offsets.length - 1;
        const target = counted[from]! + count;
        while (low < high) { const mid = (low + high) >>> 1; if (counted[mid]! >= target) high = mid; else low = mid + 1; }
        return low;
    };
    // The first uncounted line that ends after `offset`, if any.
    const nextLine = (offset: number) => {
        let low = 0, high = uncounted.length;
        while (low < high) { const mid = (low + high) >>> 1; if (uncounted[mid]!.end <= offset) low = mid + 1; else high = mid; }
        return uncounted[low];
    };
    // The uncounted line a span ending at `offset` would cut or leave to begin the next span, if any.
    const cutLine = (offset: number) => {
        const line = nextLine(offset);
        if (!line || line.start < offset) return line;
        for (let i = offset; i < line.start; i++) if (!' \t\r\n'.includes(text[i]!)) return undefined;
        return line;
    };
    const paragraphs = [...text.matchAll(/\r?\n[\t ]*\r?\n(?:\s*\r?\n)*/gu)].map(m => m.index + m[0].length);
    // `\r\n`, `\n` and a lone `\r` end a line, as in ranged reads. A line-end boundary never
    // falls between `\r` and `\n`; the cap fallback can.
    const lines = [...text.matchAll(/\r\n|\r|\n/gu)].map(m => m.index + m[0].length);
    // The segmenter also ends a sentence at every line break; the fallback regex does not.
    const sentences = typeof Intl.Segmenter === 'function'
        ? [...new Intl.Segmenter('en', { granularity: 'sentence' }).segment(text)].map(s => s.index + s.segment.length)
        : [...text.matchAll(/[.!?]["'”’)\]]*(?:\s+|$)/gu)].map(m => m.index + m[0].length);
    const words = [...text.matchAll(/\s+/gu)].map(m => m.index + m[0].length);
    // The last boundary in [floor, ceiling] that `allowed` accepts.
    const lastBoundary = (boundaries: number[], floor: number, ceiling: number, allowed = (_: number) => true) => {
        let low = 0, high = boundaries.length;
        while (low < high) { const mid = (low + high) >>> 1; if (boundaries[mid]! <= ceiling) low = mid + 1; else high = mid; }
        for (let index = low - 1; index >= 0 && boundaries[index]! >= floor; index--) if (allowed(boundaries[index]!)) return boundaries[index];
        return undefined;
    };
    const uncut = (offset: number) => !cutLine(offset);
    const spans: Array<{start: number; end: number; text: string}> = [];
    for (let point = 0; point < offsets.length - 1;) {
        const last = reach(point, limit), start = offsets[point]!;
        let end = offsets[last]!;
        if (last < offsets.length - 1) {
            // Avoid tiny fragments caused by an early heading, line or short sentence.
            const floor = offsets[reach(point, Math.max(1, Math.floor(limit / 2)))]!;
            end = lastBoundary(paragraphs, floor, end) ?? lastBoundary(lines, floor, end)
                ?? lastBoundary(sentences, floor, end) ?? lastBoundary(words, floor, end) ?? end;
            end = cutLine(end)?.end ?? end;
        }
        const stored = point + storedLimit;
        if (stored < offsets.length - 1 && end > offsets[stored]!) {
            const ceiling = offsets[stored]!, floor = offsets[point + storedLimit / 2]!;
            end = lastBoundary(paragraphs, floor, ceiling, uncut) ?? lastBoundary(lines, floor, ceiling, uncut)
                ?? lastBoundary(sentences, floor, ceiling, uncut) ?? lastBoundary(words, floor, ceiling, uncut)
                ?? (uncut(ceiling) ? ceiling : undefined) ?? lastBoundary(lines, start + 1, ceiling, uncut) ?? end;
        }
        spans.push({ start, end, text: text.slice(start, end) });
        while (offsets[point]! < end) point++;
    }
    return spans;
}

/** Whether a line holds something other than spaces and tabs, the blank of the splitter's paragraph breaks. */
const filled = (line: string) => /[^ \t]/u.test(line);

/**
 * The note lines of a journal file that `chunkSpans` does not count and the indexed text leaves out: each line that
 * `isNoteLine` accepts and that directly follows a line that holds something other than spaces and tabs and is not
 * such a note line, as a `record` entry's note line follows the entry's last `said` line. Each range covers the line
 * with its line break, if any. Lines end at `\r\n`, `\r` or `\n`. Other lines, including a note-like line at the start
 * of the file, after a blank line or after another note line, are counted and indexed as in any file.
 */
export function journalNoteLines(text: string): Range[] {
    const ranges: Range[] = [];
    let afterText = false;
    for (const match of text.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/gu)) {
        const [whole, line] = match, note = isNoteLine(line!);
        if (afterText && note) ranges.push({ start: match.index, end: match.index + whole.length });
        afterText = !note && filled(line!);
        if (match.index + whole.length >= text.length) break;
    }
    return ranges;
}

/**
 * The text of each span without the parts of `ranges` inside it, in one pass over both: spans are in source order,
 * ranges sorted and disjoint, and each range lies wholly inside or outside each span, as `chunkSpans` cuts them. Because
 * `chunkSpans` never lets a span begin with a range or with only spaces, tabs and line breaks before one, a span that
 * holds a range also holds something else; a span left with only spaces, tabs and line breaks would keep its whole text.
 */
export function withoutRanges(spans: Array<{ start: number; end: number; text: string }>, ranges: Range[]): string[] {
    let next = 0;
    return spans.map(span => {
        while (next < ranges.length && ranges[next]!.end <= span.start) next++;
        let kept = '', at = span.start;
        for (; next < ranges.length && ranges[next]!.start < span.end; next++) {
            kept += span.text.slice(at - span.start, ranges[next]!.start - span.start);
            at = ranges[next]!.end;
        }
        kept += span.text.slice(at - span.start);
        return /[^ \t\r\n]/u.test(kept) ? kept : span.text;
    });
}

/** YAML front matter at the start of a Markdown file. It is not a heading source. */
export const markdownFrontMatter = /^(?:\uFEFF)?---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)(?:\r?\n|$)/;
type Heading = { start: number; level: number; title: string };

/** Offset after up to three leading spaces of `line`. */
const indent = (line: string) => { let i = 0; while (i < 3 && line[i] === ' ') i++; return i; };
/** The length of the run of `char` at `from`. */
const run = (line: string, from: number, char: string) => { let i = from; while (line[i] === char) i++; return i - from; };
const blank = (char: string | undefined) => char === ' ' || char === '\t';

/** The level and title of an ATX heading line, or undefined. Linear in the line's length. */
function atxHeading(line: string): { level: number; title: string } | undefined {
    const open = indent(line), level = run(line, open, '#'), from = open + level;
    if (level < 1 || level > 6 || (from < line.length && !blank(line[from]))) return undefined;
    let end = line.length;
    while (end > from && blank(line[end - 1])) end--;
    // An optional closing sequence: a final run of `#` preceded by a space, a tab or nothing.
    let hashes = end;
    while (hashes > from && line[hashes - 1] === '#') hashes--;
    if (hashes < end && (hashes === from || blank(line[hashes - 1]))) end = hashes;
    let title = '', points = 0;
    for (const char of line.slice(from, end).replace(/\s+/gu, ' ').trim()) { if (++points > 100) break; title += char; }
    return { level, title: title.trimEnd() };
}

/**
 * HTML comments on one line: whether a comment is still open at its end, given whether
 * one was open at its start, and the line without comment text. A comment opens at any
 * `<!--` preceded by an even number of backticks on the line outside comments (an odd
 * number means it lies in an inline code span) and closes at the next `-->` after its
 * `<!` (so `<!-->` and `<!--->` close at once), on this line or a later one. Linear.
 */
function commentScan(line: string, open: boolean): { open: boolean; visible: string } {
    let visible = '', pos = 0, ticks = 0;
    for (;;) {
        if (open) {
            const close = line.indexOf('-->', pos);
            if (close < 0) return { open: true, visible };
            pos = close + 3;
        }
        const start = line.indexOf('<!--', pos), end = start < 0 ? line.length : start;
        for (let i = pos; i < end; i++) if (line[i] === '`') ticks++;
        visible += line.slice(pos, end);
        if (start < 0) return { open: false, visible };
        open = ticks % 2 === 0;
        if (!open) visible += '<!--';
        pos = start + (open ? 2 : 4);
    }
}

// ATX headings (`#` to `######` after at most three spaces) outside fenced code blocks,
// HTML comments and YAML front matter; `start` is the UTF-16 offset of the first `#`.
// Lines end at `\r\n`, `\r` or `\n`, as for the splitter. This is a line scan, not a
// Markdown parser: Setext headings, indented code blocks and HTML blocks other than
// comments are not recognized, block quote markers are not removed, and an indented
// heading or fence inside a list item counts as at the top level. An unclosed fence or
// comment runs to the end. A line that begins inside a comment is neither a heading nor
// a fence; a heading's title leaves out comment text. Titles are cut here once to their
// first 100 code points.
function markdownHeadings(text: string): Heading[] {
    const headings: Heading[] = [];
    const front = markdownFrontMatter.exec(text)?.[0].length ?? (text.startsWith('\uFEFF') ? 1 : 0);
    let fence: { marker: string; length: number } | undefined, comment = false;
    const breaks = /\r\n|\r|\n/gu;
    breaks.lastIndex = front;
    for (let start = front; ;) {
        const found = breaks.exec(text), line = text.slice(start, found ? found.index : text.length);
        const at = indent(line), marker = line[at] ?? '';
        const length = marker === '`' || marker === '~' ? run(line, at, marker) : 0;
        if (fence) {
            if (marker === fence.marker && length >= fence.length && !line.slice(at + length).trim()) fence = undefined;
        } else if (comment) {
            comment = commentScan(line, true).open;
        } else if (length >= 3 && !(marker === '`' && line.includes('`', at + length))) {
            // A backtick fence's info string cannot contain a backtick; an unclosed fence runs to the end.
            fence = { marker, length };
        } else {
            const scan = commentScan(line, false), heading = atxHeading(line);
            comment = scan.open;
            if (heading) headings.push({ start: start + at, level: heading.level, title: atxHeading(scan.visible)!.title });
        }
        if (!found) return headings;
        start = breaks.lastIndex;
    }
}

/**
 * The embedding text of each span of a Markdown file: the titles of the headings in force
 * where the span's text begins, one per line and each cut to its first 100 code points,
 * then a blank line and the span's indexed text (`indexed`, by default its text). Headings
 * in force are the nearest of each level above that point, without deeper ones that a
 * shallower heading closed; a heading the span's text begins with is left out, as the text
 * shows it. Without such headings the embedding text is the indexed text. Spans must be in
 * source order.
 */
export function headingContext(text: string, spans: Array<{ start: number; text: string; indexed?: string }>): string[] {
    const headings = markdownHeadings(text), stack: Heading[] = [];
    let next = 0;
    return spans.map(span => {
        const at = span.start + span.text.search(/\S|$/u);
        for (; next < headings.length && headings[next]!.start < at; next++) {
            while (stack.length && stack.at(-1)!.level >= headings[next]!.level) stack.pop();
            stack.push(headings[next]!);
        }
        const own = headings[next]?.start === at ? headings[next]!.level : 7;
        const titles = stack.filter(heading => heading.level < own && heading.title).map(heading => heading.title);
        const body = span.indexed ?? span.text;
        return titles.length ? `${titles.join('\n')}\n\n${body}` : body;
    });
}
