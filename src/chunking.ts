// Exact source partitions: UTF-16 offsets for slice(), a Unicode-code-point cap.
// A span ends at the last paragraph break, else line end, else sentence end, else
// whitespace in the second half of its window, so lines of at most half the cap,
// such as journal entries, stay whole.
// English sentence detection is deliberate; other languages are not optimized.
export function chunkSpans(text: string): Array<{start: number; end: number; text: string}> {
    const limit = 800;
    const offsets = [0];
    for (const char of text) offsets.push(offsets.at(-1)! + char.length);
    const paragraphs = [...text.matchAll(/\r?\n[\t ]*\r?\n(?:\s*\r?\n)*/gu)].map(m => m.index + m[0].length);
    // `\r\n`, `\n` and a lone `\r` end a line, as in ranged reads; a span never ends inside `\r\n`.
    const lines = [...text.matchAll(/\r\n|\r|\n/gu)].map(m => m.index + m[0].length);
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
