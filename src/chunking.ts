// Exact source partitions: UTF-16 offsets for slice(), a Unicode-code-point cap.
// In the second half of each window, a span ends at the last paragraph break, else
// line end, else sentence end, else whitespace, else at the cap. A line of at most
// 401 code points with its line break, such as a journal entry, is never split.
// English sentence detection is deliberate; other languages are not optimized.
export function chunkSpans(text: string): Array<{start: number; end: number; text: string}> {
    const limit = 800;
    const offsets = [0];
    for (const char of text) offsets.push(offsets.at(-1)! + char.length);
    const paragraphs = [...text.matchAll(/\r?\n[\t ]*\r?\n(?:\s*\r?\n)*/gu)].map(m => m.index + m[0].length);
    // `\r\n`, `\n` and a lone `\r` end a line, as in ranged reads. A line-end boundary never
    // falls between `\r` and `\n`; the cap fallback can.
    const lines = [...text.matchAll(/\r\n|\r|\n/gu)].map(m => m.index + m[0].length);
    // The segmenter also ends a sentence at every line break; the fallback regex does not.
    const sentences = typeof Intl.Segmenter === 'function'
        ? [...new Intl.Segmenter('en', { granularity: 'sentence' }).segment(text)].map(s => s.index + s.segment.length)
        : [...text.matchAll(/[.!?]["'”’)\]]*(?:\s+|$)/gu)].map(m => m.index + m[0].length);
    const words = [...text.matchAll(/\s+/gu)].map(m => m.index + m[0].length);
    const lastBoundary = (boundaries: number[], floor: number, ceiling: number) => {
        let low = 0, high = boundaries.length;
        while (low < high) { const mid = (low + high) >>> 1; if (boundaries[mid]! <= ceiling) low = mid + 1; else high = mid; }
        return boundaries[low - 1]! >= floor ? boundaries[low - 1] : undefined;
    };
    const spans: Array<{start: number; end: number; text: string}> = [];
    for (let point = 0; point < offsets.length - 1;) {
        const last = Math.min(point + limit, offsets.length - 1), start = offsets[point]!;
        let end = offsets[last]!;
        if (last < offsets.length - 1) {
            // Avoid tiny fragments caused by an early heading, line or short sentence.
            const floor = offsets[point + Math.max(1, Math.floor(limit / 2))]!;
            end = lastBoundary(paragraphs, floor, end) ?? lastBoundary(lines, floor, end)
                ?? lastBoundary(sentences, floor, end) ?? lastBoundary(words, floor, end) ?? end;
        }
        spans.push({ start, end, text: text.slice(start, end) });
        while (offsets[point]! < end) point++;
    }
    return spans;
}

/** YAML front matter at the start of a Markdown file. It is not a heading source. */
export const markdownFrontMatter = /^(?:\uFEFF)?---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)(?:\r?\n|$)/;
type Heading = { start: number; level: number; title: string };

// ATX headings (`#` to `######` after at most three spaces) outside fenced code blocks
// and front matter; `start` is the UTF-16 offset of the first `#`. Setext headings and
// headings inside block quotes, list items or HTML blocks are not recognized.
function markdownHeadings(text: string): Heading[] {
    const headings: Heading[] = [];
    const front = markdownFrontMatter.exec(text)?.[0].length ?? 0;
    let fence: { marker: string; length: number } | undefined;
    for (const { 1: line = '', index } of text.slice(front).matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/gu)) {
        const marks = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
        if (fence) {
            if (marks && marks[1]![0] === fence.marker && marks[1]!.length >= fence.length && !marks[2]!.trim()) fence = undefined;
            continue;
        }
        // A backtick fence's info string cannot contain a backtick; an unclosed fence runs to the end.
        if (marks && !(marks[1]![0] === '`' && marks[2]!.includes('`'))) { fence = { marker: marks[1]![0]!, length: marks[1]!.length }; continue; }
        const atx = /^( {0,3})(#{1,6})(?:[ \t]+(.*))?$/u.exec(line);
        if (atx) headings.push({ start: front + index + atx[1]!.length, level: atx[2]!.length,
            title: (atx[3] ?? '').replace(/(?:^|[ \t]+)#+[ \t]*$/u, '').replace(/\s+/gu, ' ').trim() });
    }
    return headings;
}

/**
 * The embedding text of each span of a Markdown file: the titles of the headings in force
 * where the span's text begins, one per line and each cut to its first 100 code points,
 * then a blank line and the span's text. Headings in force are the nearest of each level
 * above that point, without deeper ones that a shallower heading closed; a heading the
 * span's text begins with is left out, as the text shows it. Without such headings the
 * embedding text is the span's text. Spans must be in source order.
 */
export function headingContext(text: string, spans: Array<{ start: number; text: string }>): string[] {
    const headings = markdownHeadings(text), stack: Heading[] = [];
    let next = 0;
    return spans.map(span => {
        const at = span.start + span.text.search(/\S|$/u);
        for (; next < headings.length && headings[next]!.start < at; next++) {
            while (stack.length && stack.at(-1)!.level >= headings[next]!.level) stack.pop();
            stack.push(headings[next]!);
        }
        const own = headings[next]?.start === at ? headings[next]!.level : 7;
        const titles = stack.filter(heading => heading.level < own && heading.title)
            .map(heading => [...heading.title].slice(0, 100).join('').trimEnd());
        return titles.length ? `${titles.join('\n')}\n\n${span.text}` : span.text;
    });
}
