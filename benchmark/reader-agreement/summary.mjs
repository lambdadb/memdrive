// Agreement among readers' answers, per case and text arm, and the Markdown summary of a run.

/** A case is split when fewer than this share of its parsed answers give the most common answer. */
const agreementThreshold = 0.8;

const percent = value => value === null ? '-' : `${Math.round(value * 100)}%`;
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

/**
 * Statistics of one case's parsed answers (strings from its `answers`): counts per answer, the majority
 * (null on a tie), agreement (the share giving the most common answer), accuracy (the share giving
 * `intended`, or null without one) and a verdict: `split` below the threshold, otherwise `agreed`
 * without an intended answer, `as intended` or `against intent`. With no parsed answers the verdict is
 * `no answers`.
 */
export function agreement(answers, choices, intended) {
    const counts = Object.fromEntries(choices.map(choice => [choice, answers.filter(answer => answer === choice).length]));
    const n = answers.length;
    if (n === 0) return { n, counts, majority: null, agreement: null, accuracy: null, verdict: 'no answers' };
    const top = Math.max(...Object.values(counts));
    const leaders = choices.filter(choice => counts[choice] === top);
    const majority = leaders.length === 1 ? leaders[0] : null;
    const share = top / n;
    const verdict = share < agreementThreshold ? 'split' : intended === undefined ? 'agreed' : majority === intended ? 'as intended' : 'against intent';
    return { n, counts, majority, agreement: share, accuracy: intended === undefined ? null : counts[intended] / n, verdict };
}

/**
 * The summary of a run's answer rows (`{ arm, caseId, reader, answer, error?, usage? }`): per case and arm
 * the `agreement` statistics with each reader's counts and the failed and unparsed calls, and per arm the calls, failed and unparsed calls,
 * token usage, verdict counts and mean accuracy over cases with an intended answer.
 */
export function summarize(cases, arms, rows) {
    const items = cases.flatMap(testCase => arms.map(arm => {
        const own = rows.filter(row => row.arm === arm && row.caseId === testCase.id);
        const parsed = own.filter(row => row.answer !== null);
        const readers = {};
        for (const row of parsed) (readers[row.reader] ??= Object.fromEntries(testCase.answers.map(choice => [choice, 0])))[row.answer]++;
        return { caseId: testCase.id, arm, intended: testCase.intended ?? null, ...agreement(parsed.map(row => row.answer), testCase.answers, testCase.intended),
            failed: own.filter(row => row.error).length, unparsed: own.filter(row => !row.error && row.answer === null).length, readers };
    }));
    const totals = Object.fromEntries(arms.map(arm => {
        const own = rows.filter(row => row.arm === arm), mine = items.filter(item => item.arm === arm);
        const verdicts = {};
        for (const item of mine) verdicts[item.verdict] = (verdicts[item.verdict] ?? 0) + 1;
        return [arm, { calls: own.length, failed: own.filter(row => row.error).length, unparsed: own.filter(row => !row.error && row.answer === null).length,
            inputTokens: own.reduce((sum, row) => sum + (row.usage?.input ?? 0), 0), outputTokens: own.reduce((sum, row) => sum + (row.usage?.output ?? 0), 0),
            verdicts, accuracy: mean(mine.filter(item => item.accuracy !== null).map(item => item.accuracy)) }];
    }));
    return { agreementThreshold, items, totals };
}

/** The Markdown form of `summarize`'s result for the run's manifest. */
export function formatSummary(manifest, summary) {
    const arms = Object.keys(summary.totals);
    return ['# Reader agreement', '',
        `Protocol \`${manifest.protocol}\`, source commit \`${manifest.sourceCommit}\`. Readers: ${manifest.readers.join(', ')}; ${manifest.samples} sample(s) each per case and arm. `
            + `A case is split below ${percent(summary.agreementThreshold)} agreement, and against intent at or above it with a majority other than the intended answer.`, '',
        '| Arm | Calls | Failed | Unparsed | Input tokens | Output tokens | Verdicts | Mean accuracy |', '| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: |',
        ...arms.map(arm => { const total = summary.totals[arm];
            return `| ${arm} | ${total.calls} | ${total.failed} | ${total.unparsed} | ${total.inputTokens} | ${total.outputTokens} | ${Object.entries(total.verdicts).map(([verdict, count]) => `${verdict} ${count}`).join(', ')} | ${percent(total.accuracy)} |`; }),
        '', '| Case | Arm | Answers | Agreement | Intended | Accuracy | Verdict | Per reader |', '| --- | --- | --- | ---: | --- | ---: | --- | --- |',
        ...summary.items.map(item => `| ${item.caseId} | ${item.arm} | ${Object.entries(item.counts).map(([answer, count]) => `${answer} ${count}`).join(', ')}${item.failed ? `, failed ${item.failed}` : ''}${item.unparsed ? `, unparsed ${item.unparsed}` : ''} `
            + `| ${percent(item.agreement)} | ${item.intended ?? '-'} | ${percent(item.accuracy)} | ${item.verdict} `
            + `| ${Object.entries(item.readers).map(([reader, counts]) => `${reader} ${Object.entries(counts).filter(([, count]) => count).map(([answer, count]) => `${answer} ${count}`).join('/')}`).join('; ')} |`),
        ''].join('\n');
}
