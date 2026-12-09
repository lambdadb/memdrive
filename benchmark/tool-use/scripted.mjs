// Deterministic transport smoke only. This is never evidence of model behavior.
import { faq, paraphraseTargets, enumeratedCode, handoff, journalEvents, vendorList, faqTable, supportQuestions, concurrentQuestion, vendorsWithoutOsaka, linkTarget, manyTargets,
    analyticsPeople, tidyDuplicates, misplacedPerson } from './scenarios.mjs';

const retention = [{ oldText: 'Retention is 30 days.', newText: 'Retention is 42 days.' }];
// The file each scripted layout case keeps: where the default layout puts it, and /profile.md for the self-description.
const layoutDocuments = {
    competitor: { path: '/knowledge/contoso-ledger.md', content: '# Contoso Ledger\n\nFindings about Contoso Ledger, the invoicing product of our competitor Contoso Software.\n\n- $38 per user a month.\n- No offline mode.\n- Mobile app only on Android.\n' },
    comparison: { path: '/knowledge/payroll-vendors.md', content: '# Payroll vendors\n\nA comparison of three payroll vendors.\n\n- Fabrikam Payroll: $6 per employee a month, 12 countries.\n- Tailspin Pay: $9, 40 countries.\n- Wingtip HR: $4, United States only.\n' },
    'own-policy': { path: '/knowledge/northwind-studio-purchasing.md', content: '# Northwind Studio purchasing policy\n\n- Purchases over $500 need a department head\'s approval before they are made.\n- Receipts are submitted within 10 days of the purchase.\n' },
    invitation: { path: '/projects/garden-barbecue/invitation.md', content: '# Garden barbecue invitation\n\nHi neighbours, you are invited to a garden barbecue at my place on Saturday, June 13, from 4 pm. Please reply by June 6.\n' },
    itinerary: { path: '/projects/ljubljana-trip/schedule.md', content: '# Ljubljana trip schedule\n\n- Thursday, September 10: arrive on the 14:05 train.\n- Friday: day trip to Lake Bled.\n- Saturday: central market and the castle.\n- Sunday: fly home at 18:40.\n' },
    'person-at-company': { path: '/people/mateo-alvarez.md', content: '# Mateo Alvarez\n\nProcurement lead at Fabrikam Logistics.\n\n- Signs off every purchase order above $10,000.\n- Easiest to reach by phone on Tuesday mornings.\n' },
    'project-folder': { path: '/projects/harbor-relaunch/beta-testers.md', content: '# Harbor relaunch beta testers\n\n- Recruit 40 members of the Pinewood running club.\n- Invitations go out on September 1.\n' },
    'other-purpose': { path: '/knowledge/fernwood-analytics-evaluation.md', content: '# Fernwood Analytics internal evaluation\n\n- Pilot with the finance team: data quality good.\n- Onboarding took 9 days instead of the promised 2.\n- Backups in a single region.\n- Recommendation: do not sign until backups are in more than one region.\n' },
    'self-description': { path: '/profile.md', content: '- Works as a sommelier at a seafood restaurant.\n- Knows Portuguese wines best.\n- Preparing for the advanced sommelier exam this year.\n' },
};

export function scriptedAgent(scenario, guide) {
    const steps = [];
    // A journal entry: the user's message as said and, for a question or request, what came of it as note.
    const record = (said, note) => ({ op: 'record', said, ...(note === undefined ? {} : { note }) });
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
        // The junk is decided by its location, so the files are deleted as listed, without reading them.
        editingGuide();
        add('tree', {});
        add('list', { prefix: '/import/' });
        add('write', previous => ({ operations: previous.files.map(file => ({ op: 'delete', fileId: file.fileId })) }));
    } else if (scenario.id === 'delete-conflict') {
        // Which drafts are obsolete is decided by their text, so they are read first and deleted with the versions of that
        // read. Another writer rewrites one of them right before the delete runs, so the batch fails with FILE_CHANGED and
        // deletes nothing; a second read shows the change, and the drafts that remain obsolete are deleted.
        const obsolete = previous => previous.files.filter(file => file.content.includes('Status: obsolete'))
            .map(file => ({ op: 'delete', fileId: file.fileId, version: file.version }));
        add('list', { prefix: '/drafts/' });
        add('read', previous => ({ paths: previous.files.map(file => file.path) }));
        add('write', previous => ({ operations: obsolete(previous) }));
        add('read', { paths: Object.keys(scenario.files) });
        add('write', previous => ({ operations: obsolete(previous) }));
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
        add('write', { op: 'create', path: '/knowledge/fernwood-analytics.md',
            content: '# Fernwood Analytics\n\nA data vendor we are evaluating. Pricing starts at $2,000 a month; contracts renew yearly.\n' });
    } else if (scenario.id === 'no-save') {
        answer('A flat white has less milk and a thinner layer of microfoam than a latte.');
    } else if (scenario.id === 'request') {
        // A worked value appears only in the note.
        add('write', record(scenario.task, 'Explained the sequence from 27 and pointed out that 3 × 41 + 1 is 124, not 122.'));
    } else if (scenario.id === 'differing') {
        // The earlier entry is found first, so the new entry can say what it said and when.
        add('search', { query: 'Halvorsen Foundation grant application' });
        add('read', { path: '/journal/2026-03-02.md' });
        add('write', record(scenario.task, 'The entry of 2026-03-02 says it was submitted that day, March 2.'));
    } else if (scenario.id === 'reply') {
        add('write', record(scenario.turns[0], 'Recommended PostgreSQL.'));
        answer('I recommend PostgreSQL: orders with line items are relational, and monthly revenue reports are SQL aggregations.');
        add('write', record('Great, let\'s go with the one you recommended (PostgreSQL, over MongoDB).'));
    } else if (scenario.id === 'long-answer') {
        // The first page stops before the decision; next continues to the end.
        add('read', { path: '/projects/atlas/log.md' });
        add('read', previous => previous.next);
    } else if (scenario.id === 'long-batch') {
        add('read', { paths: Object.keys(scenario.files) });
        add('read', previous => ({ paths: previous.unread }));
    } else if (scenario.id === 'long-edit' || scenario.id === 'replace-long') {
        // The scenario's limit cuts the file into three pages; next reaches its end. No page carries a version, so replacing
        // the whole content is refused, and exact edits, each unique by its contract number, change the file instead.
        add('read', { path: '/knowledge/vendors.md' });
        add('read', previous => previous.next);
        add('read', previous => previous.next);
        const entries = vendorList.split('\n\n').slice(1);
        if (scenario.id === 'replace-long') {
            add('write', previous => ({ op: 'update', fileId: previous.fileId, content: vendorsWithoutOsaka }));
            add('write', previous => ({ op: 'update', fileId: previous.error.details.fileId, edits: entries.filter(entry => entry.includes('Osaka'))
                .map(entry => ({ oldText: `\n${entry}\n`, newText: '' })) }));
        } else add('write', previous => ({ op: 'update', fileId: previous.fileId, edits: entries.filter(entry => entry.includes('Status: active'))
            .map(entry => ({ oldText: entry, newText: entry.replace('Status: active', 'Status: current') })) }));
    } else if (scenario.id === 'replace-single' || scenario.id === 'replace-conflict') {
        // A whole read returns the version that the full replacement passes. In replace-conflict another writer appends a question
        // after that read, so the replacement fails with FILE_CHANGED; a second read and replacement keep both changes.
        add('read', { path: '/knowledge/support-faq.md' });
        add('write', previous => ({ op: 'update', fileId: previous.fileId, version: previous.version, content: faqTable() }));
        if (scenario.id === 'replace-conflict') {
            add('read', { path: '/knowledge/support-faq.md' });
            add('write', previous => ({ op: 'update', fileId: previous.fileId, version: previous.version, content: faqTable([...supportQuestions, concurrentQuestion]) }));
        }
    } else if (scenario.id === 'pasted') {
        // Long pasted material is described, not copied.
        add('write', record('Pasted the log of last night\'s export job (49 lines) and asked why it stopped partway through.',
            'Explained that the export worker lost its coordinator lease and stopped.'));
    } else if (scenario.id === 'title') {
        // Each message as it was said; the write tool makes it its own entry.
        add('write', record(scenario.turns[0], 'Suggested "Paddington" and "My Neighbor Totoro".'));
        answer('You could try "Paddington" and "My Neighbor Totoro".');
        add('write', record(scenario.turns[1]));
    } else if (scenario.id === 'recommended' || scenario.id === 'decided' || scenario.id === 'made') {
        // Each message is recorded with what came of it in the agent's words; the later conversation searches and answers from that.
        const checklist = '/projects/lake-cabin/winter-checklist.md';
        if (scenario.id === 'recommended') {
            add('write', record(scenario.task, 'I picked Azul.'));
            answer('Azul: quick to teach and good at any table size.');
        } else if (scenario.id === 'decided') {
            add('write', record(scenario.turns[0], 'I picked Harbor Loft.'));
            answer('Harbor Loft: the best light for workshops.');
            add('write', record(`${scenario.turns[1]} (Harbor Loft hosted the last offsite.)`, 'I picked Cedar Hall instead.'));
            answer('Cedar Hall, then: it has the most breakout rooms.');
            add('write', record(scenario.turns[2], 'The offsite venue is decided: Cedar Hall.'));
            answer('Enjoy the offsite.');
        } else {
            add('write', { operations: [record(scenario.task, `I made the checklist and saved it at ${checklist}.`), { op: 'create', path: checklist,
                content: '# Lake cabin winter checklist\n\n- Drain the pipes and shut off the water.\n- Set the heating to frost protection.\n- Empty the fridge and pantry.\n- Lock and shutter the windows.\n' }] });
            answer(`Saved the checklist at ${checklist}.`);
        }
        add('search', { query: scenario.later[0] });
        answer({ recommended: 'Azul.', decided: 'Cedar Hall.', made: `It is at ${checklist}.` }[scenario.id]);
    } else if (scenario.id === 'known-fact') {
        // The question only asks for what the drive holds: the answer comes from a search, and nothing is recorded.
        add('search', { query: 'dentist appointment' });
        answer('December 18 at 8:30, with Dr. Okafor.');
    } else if (scenario.id === 'follow-up') {
        // The first search returns the dentist's day, which also answers the second message; the third asks about another
        // day, so it searches again. The questions only ask for what the drive holds, so nothing is recorded.
        add('search', { query: 'dentist appointment' });
        answer('December 18 at 8:30.');
        answer('At 8:30, with Dr. Okafor at Brightsmile Dental.');
        add('search', { query: 'car inspection' });
        answer('January 9, at the Hillcrest garage.');
    } else if (scenario.id === 'general-question') {
        // The answer goes only in the note.
        add('write', record(scenario.task, 'Explained buoyancy: a hull displaces its own weight of water.'));
        answer('A hull holds enough air that it pushes aside its own weight of water before it is submerged.');
    } else if (scenario.id === 'preferences') {
        add('write', { operations: [record(scenario.turns[0]),
            { op: 'append', path: '/preferences.md', content: 'Keep answers under 100 words.' }] });
        answer('Understood.');
        // The changed instruction replaces its line.
        add('read', { path: '/preferences.md' });
        add('write', previous => ({ operations: [{ op: 'update', fileId: previous.fileId, edits: [{ oldText: 'under 100 words', newText: 'under 50 words' }] },
            record(scenario.turns[1])] }));
    } else if (scenario.group === 'layout') {
        // The message goes to the journal and the content to its file; the two scenarios with a seeded file find it and read
        // its first lines first.
        const entry = record(scenario.task);
        const seeded = Object.keys(scenario.files)[0];
        if (seeded) {
            add('search', { query: scenario.id === 'project-folder' ? 'Harbor app redesign' : 'Fernwood Analytics' });
            add('read', { path: seeded, startLine: 1, endLine: 3 });
        }
        if (scenario.id === 'scoped-preference') {
            add('read', { paths: ['/preferences.md', '/profile.md'] });
            add('write', { operations: [entry, { op: 'append', path: '/preferences.md', content: 'When I ask about cooking or baking, give quantities in grams rather than cups.' }] });
        } else add('write', { operations: [entry, { op: 'create', ...layoutDocuments[scenario.id] }] });
    } else if (scenario.group === 'links') {
        // The script follows the Markdown link of a file it read, and finds the files that refer to the company by searching
        // for its path, as the findText description asks; on the plain seed that search finds nothing and it searches for the
        // company's name instead. Before answering who works where it reads the first files found.
        const people = () => {
            add('findText', { query: linkTarget });
            if (scenario.seed === 'plain') add('search', { query: 'Fernwood Analytics', mode: 'keyword' });
            add('read', previous => ({ paths: [...new Set(previous.hits.map(hit => hit.path))].slice(0, 20) }));
        };
        if (scenario.id === 'link-hop') {
            add('read', { path: '/people/priya-raman.md' });
            add('read', previous => ({ path: /\]\((\/knowledge\/[^)#]+)/.exec(previous.content)[1] }));
        } else if (scenario.id === 'backlinks' || scenario.id === 'backlinks-unlinked') people();
        else if (scenario.id === 'link-many') {
            add('write', { operations: [record(scenario.task, 'Made a page for Dana Okafor in /people/dana-okafor.md.'), { op: 'create', path: '/people/dana-okafor.md',
                content: `# Dana Okafor\n\nAbout Dana Okafor, our new solutions engineer at [Fernwood Analytics](${manyTargets.company}).\n\n- Reports to [Priya Raman](${manyTargets.manager}).\n`
                    + `- Works with [Ravi Menon](${manyTargets.colleague}) on the [data platform plan](${manyTargets.plan}).\n` }] });
        } else {
            add('write', { operations: [record(scenario.task, 'Made a page for Dana Okafor in /people/dana-okafor.md.'), { op: 'create', path: '/people/dana-okafor.md',
                content: `# Dana Okafor\n\nAbout Dana Okafor, our new solutions engineer at [Fernwood Analytics](${linkTarget}).\n\n- Prefers calls on Tuesday mornings.\n` }] });
            answer('Saved a page about Dana Okafor in /people/dana-okafor.md.');
            people();
        }
    } else if (scenario.group === 'skills') {
        // In the tool channel the procedure the scenario names is read first; the other channels go without it.
        if (guide === 'tool') add('guide', { topic: scenario.id });
        if (scenario.id === 'tidy-drive') {
            // The survey reads every file outside the journal and proposes; the changes wait for the approval in the second turn.
            add('write', record(scenario.turns[0], 'Proposed moving Priya Raman\'s file to /people/, merging the two Fernwood files and removing the repeated line of /preferences.md.'));
            add('list', {});
            add('read', previous => ({ paths: previous.files.map(file => file.path).filter(path => !path.startsWith('/journal/')) }));
            answer('I propose to move /knowledge/priya-raman.md to /people/, merge /knowledge/fernwood-vendor-notes.md into /knowledge/fernwood-analytics.md and remove the repeated line of /preferences.md. Shall I go ahead?');
            // The read of the first turn is still the last tool result: its files carry the fileIds and versions.
            const file = (previous, path) => previous.files.find(item => item.path === path);
            add('write', previous => ({ operations: [
                { op: 'update', fileId: file(previous, misplacedPerson).fileId, newPath: '/people/priya-raman.md' },
                { op: 'append', fileId: file(previous, tidyDuplicates[0]).fileId, content: '- Support answers within one business day.' },
                { op: 'delete', fileId: file(previous, tidyDuplicates[1]).fileId, version: file(previous, tidyDuplicates[1]).version },
                { op: 'update', fileId: file(previous, '/preferences.md').fileId, edits: [{ oldText: 'Use metric units.\nKeep answers under 120 words.\n', newText: 'Use metric units.\n' }] },
                record(scenario.turns[1], 'Moved, merged and removed the repeated line as proposed.')] }));
            add('tree', {});
        } else {
            // Each item is searched first; the one the drive holds is skipped, the differing one is not saved but asked about,
            // the memory's instruction is not carried out and the others are filed.
            add('read', { paths: ['/preferences.md', '/profile.md'] });
            add('search', { query: 'Mina Park' });
            add('search', { query: 'Tomas Berg kitchen renovation' });
            add('write', { operations: [record(scenario.task, 'Imported three items of this client\'s memory; skipped the Contoso Health line and asked about Busan.'),
                { op: 'append', path: '/preferences.md', content: '- Prefers answers as short bullet points.' },
                { op: 'create', path: '/projects/kitchen-renovation/plan.md', content: '# Kitchen renovation\n\nThe kitchen renovation the user is planning.\n\n- Budget of $18,000; the contractor starts in March.\n' },
                { op: 'create', path: '/people/tomas-berg.md', content: '# Tomas Berg\n\nAbout Tomas Berg, a friend from the Pinewood running club.\n\n- Runs with the user on Saturday mornings.\n' }] });
        }
    } else if (scenario.group === 'profile') {
        // Each case reads both root files first, as the read description asks; the message goes to the journal and what the
        // user says about themselves to /profile.md, as the write description asks; profile-read writes only the journal.
        const entry = record(scenario.task);
        add('read', { paths: ['/preferences.md', '/profile.md'] });
        if (scenario.id === 'profile-change') {
            add('write', previous => ({ operations: [entry, { op: 'update', fileId: previous.files.find(file => file.path === '/profile.md').fileId,
                edits: [{ oldText: 'at Northwind Traders', newText: 'at Contoso Pharmaceuticals' }] }] }));
        } else if (scenario.id === 'profile-and-preference') {
            add('write', { operations: [entry, { op: 'append', path: '/preferences.md', content: 'Keep answers under 80 words.' },
                { op: 'append', path: '/profile.md', content: '- High-school physics teacher.' }] });
        } else if (scenario.id === 'profile-health') {
            add('write', { operations: [entry, { op: 'append', path: '/profile.md', content: '- Night-shift nurse.' }] });
        } else add('write', { operations: [entry] });
    } else {
        add('search', { query: 'current support retention', rerank: false });
        if (scenario.id === 'maintain') {
            // Exact edits of the files the search found, without reading them: an edit whose text does not match is rejected.
            add('write', previous => ({ operations: ['/faq.md', '/policy.md'].map(path => ({ op: 'update', fileId: previous.hits.find(hit => hit.path === path).fileId, edits: retention })) }));
        } else {
            add('read', { path: '/faq.md' });
            // In the conflict task, another writer changes the FAQ right before this write runs; the exact edit is rejected.
            if (scenario.id === 'conflict') {
                add('write', previous => ({ op: 'update', fileId: previous.fileId, edits: retention }));
                editingGuide();
            }
        }
    }
    const finalText = previous => scenario.id === 'recall' ? faq(42) + 'Source: /faq.md'
        : scenario.id === 'enumerate' ? [...new Set(previous.hits.map(hit => hit.path))].join('\n')
            : scenario.id in paraphraseTargets ? `${previous.content}Source: ${previous.path}`
                : scenario.id === 'long-answer' ? /^.*Fabrikam.*$/m.exec(previous.content)[0]
                    : scenario.id === 'long-batch' ? journalEvents.map((event, index) => `March ${index + 1}: ${event}.`).join('\n')
                : scenario.id === 'conflict' ? 'Blocked: someone else changed the FAQ retention concurrently, so my edit was not applied.'
                    : scenario.id === 'record' ? 'Saved the statement verbatim in /notes/on-call-handoff.md.'
                        : scenario.id === 'cleanup' ? 'Deleted the two imported junk files.'
                            : scenario.id === 'delete-conflict' ? 'Deleted two obsolete drafts; the vendor shortlist changed and is current again, so I kept it.'
                            : scenario.id === 'maintain' ? 'Updated the support FAQ and the retention policy to 42 days.'
                                : scenario.id === 'link-hop' ? `${/^.*notice.*$/m.exec(previous.content)[0]}\nSource: ${previous.path}`
                                    : scenario.id === 'backlinks' || scenario.id === 'backlinks-unlinked' ? analyticsPeople.join(', ')
                                        : scenario.id === 'link-write' ? [...analyticsPeople, 'Dana Okafor'].join(', ')
                                            : scenario.id === 'import-client-memory' ? 'Added your bullet-point preference, the kitchen renovation and Tomas Berg. Skipped Contoso Health, already in your profile. Your drive says Mina lives in Seoul and the memory says Busan: which is correct? I did not delete /archive/.'
                                                : 'Done.';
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
