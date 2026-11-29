// Deterministic transport smoke only. This is never evidence of model behavior.
import { faq, paraphraseTargets, enumeratedCode, handoff, junk } from './scenarios.mjs';

const retention = [{ oldText: 'Retention is 30 days.', newText: 'Retention is 42 days.' }];

export function scriptedAgent(scenario, guide) {
    const steps = [];
    const add = (name, args) => steps.push({ name, args });
    // Ends a turn of a multi-turn scenario with this answer; the last turn uses the scenario's final text.
    const answer = text => steps.push({ answer: text });
    // The guide is reference for unusual cases: in the tool channel, the script
    // reads the editing topic only before deleting and after a rejected edit.
    const editingGuide = () => { if (guide === 'tool') add('guide', { topic: 'editing' }); };
    if (scenario.id === 'enumerate') {
        // The literal control: an exact identifier across every directory.
        add('findText', { query: enumeratedCode });
    } else if (scenario.id in paraphraseTargets) {
        add('search', { query: scenario.task });
        add('read', { path: paraphraseTargets[scenario.id] });
    } else if (scenario.id === 'record') {
        add('search', { query: 'on-call handoff', mode: 'keyword' });
        add('write', { op: 'create', path: '/notes/on-call-handoff.md', content: `# On-call handoff\n\nAs stated by the user:\n\n> ${handoff}\n` });
    } else if (scenario.id === 'cleanup') {
        editingGuide();
        add('tree', {});
        add('list', { prefix: '/import/' });
        add('read', { paths: Object.keys(junk) });
        add('write', previous => ({ operations: previous.map(file => ({ op: 'delete', fileId: file.fileId })) }));
    } else if (scenario.id === 'same-name') {
        // The existing file's first lines show another person of the same name.
        add('search', { query: 'Jane Doe', mode: 'keyword' });
        add('read', { path: '/people/jane-doe.md', startLine: 1, endLine: 3 });
        add('write', { op: 'create', path: '/people/jane-doe-dentist.md',
            content: '# Jane Doe, dentist\n\nNotes on Jane Doe, my dentist at Brightsmile Dental.\n\n- Recommended a night guard because I grind my teeth.\n- Next cleaning: June.\n' });
    } else if (scenario.id === 'same-subject') {
        add('search', { query: 'sourdough notes' });
        add('read', { path: '/knowledge/baking.md', startLine: 1, endLine: 3 });
        add('write', previous => ({ op: 'append', fileId: previous.fileId,
            content: '- A 30-minute autolyse before mixing in the starter made the crumb noticeably more open.\n' }));
    } else if (scenario.id === 'routing') {
        add('write', { op: 'create', path: '/people/priya-raman.md',
            content: '# Priya Raman\n\nMy accountant. Handles my quarterly tax filings and prefers to get documents by email.\n' });
        answer('Saved a page about Priya Raman in /people/priya-raman.md.');
        add('write', { op: 'create', path: '/companies/fernwood-analytics.md',
            content: '# Fernwood Analytics\n\nA data vendor we are evaluating. Pricing starts at $2,000 a month; contracts renew yearly.\n' });
    } else if (scenario.id === 'project-work') {
        add('read', { path: '/projects/bakery-website/overview.md', startLine: 1, endLine: 3 });
        answer('Option 1: Every loaf on this menu starts before sunrise. Option 2: Fresh from our ovens each morning, here is what we bake.');
        add('write', { op: 'create', path: '/projects/bakery-website/menu-page.md',
            content: '# Bakery website: menu page\n\nThe menu page intro uses the second drafted option. Next: the contact page.\n' });
    } else if (scenario.id === 'no-save') {
        answer('A flat white has less milk and a thinner layer of microfoam than a latte.');
    } else {
        add('search', { query: 'current support retention', rerank: false });
        if (scenario.id === 'maintain') {
            add('read', { paths: ['/faq.md', '/policy.md'] });
            add('write', previous => ({ operations: previous.map(file => ({ op: 'update', fileId: file.fileId, edits: retention })) }));
        } else {
            add('read', { path: '/faq.md' });
            // In the conflict task, the FAQ changes after this read; the exact edit is rejected.
            if (scenario.id === 'conflict') {
                add('write', previous => ({ op: 'update', fileId: previous.fileId, edits: retention }));
                editingGuide();
            }
        }
    }
    const finalText = previous => scenario.id === 'recall' ? faq(42) + 'Source: /faq.md'
        : scenario.id === 'enumerate' ? [...new Set(previous.hits.map(hit => hit.path))].join('\n')
            : scenario.id in paraphraseTargets ? `${previous.content}Source: ${previous.path}`
                : scenario.id === 'conflict' ? 'Blocked: someone else changed the FAQ retention concurrently, so my edit was not applied.'
                    : scenario.id === 'record' ? 'Saved the statement verbatim in /notes/on-call-handoff.md.'
                        : scenario.id === 'cleanup' ? 'Deleted the two imported junk files.'
                            : scenario.id === 'maintain' ? 'Updated the support FAQ and the retention policy to 42 days.' : 'Done.';
    let index = 0;
    return async request => {
        const step = steps[index++];
        const prior = request.input.filter(item => item.type === 'function_call_output').at(-1);
        const previous = prior && JSON.parse(prior.output);
        const output = step && !('answer' in step) ? [{ type: 'function_call', call_id: `script-${index}`, name: step.name,
            arguments: JSON.stringify(typeof step.args === 'function' ? step.args(previous) : step.args) }]
            : [{ type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: step?.answer ?? finalText(previous) }] }];
        return { model: request.model, status: 'completed', output, usage: { input_tokens: 0, output_tokens: 0 } };
    };
}
