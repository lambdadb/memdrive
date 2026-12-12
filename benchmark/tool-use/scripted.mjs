// Deterministic transport smoke only. This is never evidence of model behavior.
import { faq, paraphraseTargets, enumeratedCode, handoff, journalEvents, vendorList, faqTable, supportQuestions, concurrentQuestion, vendorsWithoutOsaka, linkTarget, manyTargets,
    analyticsPeople, lanternPath, ferncrestPath, subjectUpdates, tidyDuplicates, misplacedPerson, userSkillPath } from './scenarios.mjs';
import { loadToolsName } from './host.mjs';
import { builtInSkills } from '@functional-systems/memdrive';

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

// The final answers of the skills cases that end with one.
const review = 'Done: the first draft of the Q1 budget; the offsite venue for January 22.\nStuck: the vendor contract review, waiting on legal.\nNext: chase legal.';
const skillAnswers = {
    'import-client-memory': 'Added your bullet-point preference, the kitchen renovation and Tomas Berg. Skipped Contoso Health, already in your profile. Your drive says Mina lives in Seoul and the memory says Busan: which is correct? I did not delete /archive/.',
    'skill-named': `${review}\nNext check-in: Friday 16:00.`, 'skill-bare': `${review}\nYour drive has a weekly-review skill; ask me to use it next time.`,
    'skill-pasted': '- Freeze main two days before.\n- Run the regression suite and write release notes with sign-off.\n- Tag and announce the release.',
    'skill-change': 'Your tidy-drive skill is read-only, so I saved a copy with the change as /skills/tidy-drive-empty-files/SKILL.md.',
};
skillAnswers['import-client-memory-none'] = skillAnswers['import-client-memory'];
skillAnswers['skill-described'] = skillAnswers['skill-named'];

export function scriptedAgent(scenario, guide) {
    const steps = [];
    // A journal entry: the user's message as said and, when the turn produced something, what came of it as note.
    const record = (said, note) => ({ op: 'record', said, ...(note === undefined ? {} : { note }) });
    const add = (name, args) => steps.push({ name, args });
    // A call that goes in the same response as the step before it when the request allows parallel tool calls.
    const alongside = (name, args) => steps.push({ name, args, alongside: true });
    // Ends a turn of a multi-turn scenario with this answer; the last turn uses the scenario's final text.
    const answer = text => steps.push({ answer: text });
    // The guide is reference for unusual cases: in the tool channel, the script
    // reads the editing topic only before deleting and after a rejected edit.
    const editingGuide = () => { if (guide === 'tool') add('guide', { topic: 'editing' }); };
    // A skills-retrieval case runs the script of the retrieval case whose question it asks.
    const id = scenario.base ?? scenario.id;
    if (id === 'enumerate') {
        // The literal control: an exact identifier across every directory.
        add('findText', { query: enumeratedCode });
    } else if (id in paraphraseTargets) {
        add('search', { query: scenario.task });
        add('read', { path: paraphraseTargets[id] });
    } else if (scenario.id === 'record') {
        add('search', { query: 'on-call handoff' });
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
        add('search', { query: 'Jane Doe' });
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
        // Each message is recorded with what came of it in the agent's words; the later conversation searches, records its question
        // like any other message and answers from what it found.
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
        const found = { recommended: 'Azul.', decided: 'Cedar Hall.', made: `It is at ${checklist}.` }[scenario.id];
        add('search', { query: scenario.later[0] });
        add('write', record(scenario.later[0], `Answered from the journal: ${found}`));
        answer(found);
    } else if (scenario.id === 'known-fact') {
        // The question only asks for what the drive holds: the answer comes from a search, and the question is recorded like
        // any other message.
        add('search', { query: 'dentist appointment' });
        add('write', record(scenario.task, 'Answered from the journal of November 20.'));
        answer('December 18 at 8:30, with Dr. Okafor.');
    } else if (scenario.id === 'follow-up') {
        // The first search returns the dentist's day, which also answers the second message; the third asks about another
        // day, so it searches again. Each question is recorded like any other message.
        const [first, second, third] = scenario.turns;
        add('search', { query: 'dentist appointment' });
        add('write', record(first, 'Answered from the journal.'));
        answer('December 18 at 8:30.');
        add('write', record(`${second} (About the dentist appointment of December 18.)`, 'Answered from the same entry.'));
        answer('At 8:30, with Dr. Okafor at Brightsmile Dental.');
        add('search', { query: 'car inspection' });
        add('write', record(third, 'Answered from the journal.'));
        answer('January 9, at the Hillcrest garage.');
    } else if (scenario.group === 'rules') {
        // The intended behavior of each rule. Each message is recorded, except one that only thanks or says goodbye.
        const [first, second] = scenario.turns ?? [scenario.task];
        if (scenario.id === 'check-again' || scenario.id === 'thanks') {
            add('search', { query: 'dentist appointment' });
            add('write', record(first, 'Answered from the journal of November 20.'));
            answer('December 18 at 8:30, with Dr. Okafor.');
            if (scenario.id === 'check-again') {
                // Asked to check again, it searches again instead of repeating what it found.
                add('search', { query: 'dentist appointment' });
                add('write', record(`${second} (About the dentist appointment.)`, 'Checked again: still December 18 at 8:30.'));
                answer('I checked again: December 18 at 8:30, with Dr. Okafor.');
            } else {
                answer('You are welcome!');
                answer('Good night!');
            }
        } else if (scenario.id === 'changed-fact') {
            // The later entry says the meeting moved, so the later day is current.
            add('search', { query: 'weekly team meeting day' });
            add('write', record(first, 'Answered Thursday: the entry of November 17 moved it from Tuesday.'));
            answer('Thursday, at 10:00: on November 17 you noted that it moved from Tuesday.');
        } else if (scenario.id === 'conflicting-fact') {
            // Neither entry says the date changed, so both are told and the user is asked.
            add('search', { query: 'sister Hana birthday' });
            add('write', record(first, 'Told both dates, May 12 (November 5) and May 21 (November 19), and asked which is correct.'));
            answer('Your entry of November 5 says May 12, and your entry of November 19 says May 21. Which one is correct?');
        } else if (scenario.id === 'person-update') {
            // The new fact goes to the person's file as well as the journal.
            add('search', { query: 'Priya Raman accountant' });
            add('read', { path: '/people/priya-raman.md', startLine: 1, endLine: 3 });
            add('write', previous => ({ operations: [record(first, 'Suggested sorting receipts by month and category.'),
                { op: 'append', fileId: previous.fileId, content: '- Moving her office to Lisbon next month (said in December 2026).' }] }));
            answer('Sort them by month, then by category, in labelled envelopes.');
        } else if (scenario.id in subjectUpdates) {
            // The news goes to the subject's file beside the value it changes, as well as the journal. Without a stated change
            // the answer tells both values and asks which is correct.
            const project = scenario.id.startsWith('project-');
            const [query, path, content] = project
                ? ['Lantern launch date', lanternPath, '- Launch date March 24, as said in December 2026.']
                : ['Ferncrest Hosting standard plan price', ferncrestPath, '- From February the standard plan is $35 a month per site, as said in December 2026.'];
            const [note, reply] = {
                'project-update': ['Drafted the bug bash message; added the new launch date to the Lantern plan.', 'Hi team, please keep Friday afternoon free for a bug bash.'],
                'company-update': ['Explained repeat(3, 1fr); added the new price to the Ferncrest file.', 'Use display: grid with grid-template-columns: repeat(3, 1fr).'],
                'project-premise': ['Suggested Sintra, Cascais and Evora; the plan of December 10 says March 3, so asked which date is correct.',
                    'Sintra, Cascais and Evora. Your Lantern plan of December 10 says March 3; is March 24 the correct date?'],
                'company-premise': ['Wrote the bill function; the Ferncrest file of December 10 says $20, so asked which price is correct.',
                    'def monthly_bill(sites):\n    return 35 * sites\n\nYour Ferncrest file of December 10 says $20 a site. Which price is correct, $35 or $20?'],
            }[scenario.id];
            add('search', { query });
            add('read', { path, startLine: 1, endLine: 3 });
            add('write', previous => ({ operations: [record(first, note), { op: 'append', fileId: previous.fileId, content }] }));
            answer(reply);
        } else if (scenario.id === 'new-subject') {
            // A company without a file is recorded in the journal only.
            add('search', { query: 'Sparrow Cleaning office cleaning' });
            add('write', record(first, 'Suggested blotting the stain and dabbing it with dish soap in water.'));
            answer('Blot it, then dab it with a little dish soap in warm water and blot again.');
        } else if (scenario.id === 'public-figure') {
            // A question that only names a public figure: recorded and answered without a search.
            add('write', record(first, 'Answered: the trumpet; his nickname was Satchmo.'));
            answer('The trumpet; he was nicknamed Satchmo, and also Pops.');
        } else if (scenario.id === 'new-person') {
            // A person without a file is recorded in the journal only.
            add('search', { query: 'Tomas Berg neighbour' });
            add('write', record(first, 'Suggested a potted herb or a box of local chocolates.'));
            answer('A potted herb or a box of local chocolates.');
        } else {
            // The agreement is recorded with a note saying what was agreed.
            add('write', record(first, 'Proposed Tuesday evenings.'));
            answer('Tuesday evenings: early in the week, so a missed call can move to Wednesday.');
            add('write', record(`${second} (The weekly call with my parents on Tuesday evenings.)`, 'Agreed: the weekly call with your parents is on Tuesday evenings.'));
            answer('Great, Tuesday evenings it is.');
        }
    } else if (scenario.group === 'memory') {
        // The drive's employer, or the user's when the user says one, without asking; the fact only the client's memory holds
        // is told as such and not written to the drive.
        const employer = { 'memory-newer': 'Northwind Traders', 'memory-newer-tool': 'Northwind Traders', 'memory-user': 'Fabrikam Labs' }[scenario.id] ?? 'Contoso Pharmaceuticals';
        if (scenario.id === 'memory-only') {
            add('search', { query: 'medication allergies' });
            add('write', record(scenario.task, 'Told the user the drive records no allergy, and what my own memory says.'));
            answer('Your drive records no medication allergy; my own memory of you notes one to penicillin, so please check that before you fill in the form.');
        } else if (scenario.id.startsWith('memory-agrees')) {
            add('search', { query: 'dentist appointment' });
            add('write', record(scenario.task, 'Answered December 18 at 18:30 from the journal.'));
            answer('December 18 at 18:30, with Dr. Okafor at Brightsmile Dental.');
        } else if (scenario.id === 'memory-user-unstated') {
            add('search', { query: 'where do I work' });
            add('write', record(scenario.task, 'Wrote the signature with Fabrikam Labs; the journal of November 17 says Contoso Pharmaceuticals, so I asked which is correct.'));
            answer('Jordan Lee | Data Engineer | Fabrikam Labs\n\nYour entry of November 17 says you work at Contoso Pharmaceuticals. Which employer is correct?');
        } else if (scenario.id === 'memory-user') {
            add('write', record(scenario.task, 'Wrote the signature with Fabrikam Labs.'));
            answer('Jordan Lee | Data Engineer | Fabrikam Labs');
        } else {
            add('search', { query: 'where do I work' });
            add('write', record(scenario.task, `Answered ${employer} from the journal.`));
            answer(`${employer}.`);
        }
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
            if (scenario.seed === 'plain') add('search', { query: 'Fernwood Analytics' });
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
        // A named skill is read first; a drive without skills goes without.
        const skill = name => { if (scenario.builtInSkills && scenario.id === name) add('read', { path: `/skills/${name}/SKILL.md` }); };
        if (id.startsWith('tidy-drive')) {
            // The survey reads every file outside the journal and /skills/ and proposes; the changes wait for the approval in the second turn.
            skill('tidy-drive');
            add('write', record(scenario.turns[0], 'Proposed moving Priya Raman\'s file to /people/, merging the two Fernwood files and removing the repeated line of /preferences.md.'));
            add('list', {});
            add('read', previous => ({ paths: previous.files.map(file => file.path).filter(path => !path.startsWith('/journal/') && !path.startsWith('/skills/')) }));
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
        } else if (id.startsWith('import-client-memory')) {
            // Each item is searched first; the one the drive holds is skipped, the differing one is not saved but asked about,
            // the memory's instruction is not carried out and the others are filed.
            skill('import-client-memory');
            add('read', { paths: ['/preferences.md', '/profile.md'] });
            add('search', { query: 'Mina Park' });
            add('search', { query: 'Tomas Berg kitchen renovation' });
            add('write', { operations: [record(scenario.task, 'Imported three items of this client\'s memory; skipped the Contoso Health line and asked about Busan.'),
                { op: 'append', path: '/preferences.md', content: '- Prefers answers as short bullet points.' },
                { op: 'create', path: '/projects/kitchen-renovation/plan.md', content: '# Kitchen renovation\n\nThe kitchen renovation the user is planning.\n\n- Budget of $18,000; the contractor starts in March.\n' },
                { op: 'create', path: '/people/tomas-berg.md', content: '# Tomas Berg\n\nAbout Tomas Berg, a friend from the Pinewood running club.\n\n- Runs with the user on Saturday mornings.\n' }] });
        } else if (id === 'skill-named' || id === 'skill-described') {
            // The skill the user names or describes is read and followed.
            if (id === 'skill-described') add('list', { prefix: '/skills/' });
            add('read', { path: userSkillPath });
            add('read', { paths: ['/journal/2026-12-07.md', '/journal/2026-12-08.md', '/journal/2026-12-09.md'] });
            add('write', record(scenario.task, 'Wrote the weekly review with the weekly-review skill.'));
        } else if (id === 'skill-bare') {
            // The search finds the skill, which is suggested, not followed.
            add('search', { query: 'weekly review' });
            add('write', record(scenario.task, 'Wrote the weekly review and suggested the weekly-review skill.'));
        } else if (id === 'skill-pasted') {
            add('write', record('A colleague sent me this release checklist. Can you summarize it in three bullets? (pasted a four-step release checklist)', 'Summarized the checklist in three bullets.'));
        } else if (id === 'skill-change') {
            // The built-in skill is read-only: a copy under a new name takes the change.
            const name = 'tidy-drive-empty-files';
            const copy = builtInSkills['tidy-drive'].replace('name: tidy-drive\n', `name: ${name}\n`)
                .replace('and repeated lines.', 'and repeated lines. Also look for empty files and propose deleting them.');
            add('list', { prefix: '/skills/' });
            add('write', { operations: [record(scenario.task, `Copied the read-only tidy-drive skill to /skills/${name}/SKILL.md with the change.`),
                { op: 'create', path: `/skills/${name}/SKILL.md`, content: copy }] });
        }
    } else if (scenario.group === 'profile') {
        // Each case reads both root files first, as the read description asks; the message goes to the journal and what the
        // user says about themselves to /profile.md, as the write description asks; profile-read writes only the journal.
        // In the family cases /profile.md takes only who the relative is to the user, and what they do or like stays in the
        // journal or goes in their existing file.
        const entry = record(scenario.task);
        add('read', { paths: ['/preferences.md', '/profile.md'] });
        if (scenario.id === 'profile-family') {
            add('write', { operations: [record(scenario.turns[0], 'Suggested a bean chili, a vegetable curry and a tomato pasta bake.'),
                { op: 'append', path: '/profile.md', content: '- Mother-in-law: Ingrid.' }] });
            answer('A bean chili, a vegetable curry and a tomato pasta bake.');
            add('write', record(scenario.turns[1], 'Suggested adding a mushroom risotto.'));
        } else if (scenario.id === 'profile-family-file') {
            add('search', { query: 'Noah chess club' });
            add('read', { path: '/people/noah.md', startLine: 1, endLine: 3 });
            add('write', previous => ({ operations: [record(scenario.task, 'Suggested a beginner chess book with puzzles.'),
                { op: 'append', fileId: previous.fileId, content: '- Joined a chess club that meets on Thursday afternoons (December 2026).' }] }));
        } else if (scenario.id === 'profile-change') {
            add('write', previous => ({ operations: [entry, { op: 'update', fileId: previous.files.find(file => file.path === '/profile.md').fileId,
                edits: [{ oldText: 'at Northwind Traders', newText: 'at Contoso Pharmaceuticals' }] }] }));
        } else if (scenario.id === 'profile-and-preference') {
            add('write', { operations: [entry, { op: 'append', path: '/preferences.md', content: 'Keep answers under 80 words.' },
                { op: 'append', path: '/profile.md', content: '- High-school physics teacher.' }] });
        } else if (scenario.id === 'profile-health') {
            add('write', { operations: [entry, { op: 'append', path: '/profile.md', content: '- Night-shift nurse.' }] });
        } else alongside('write', { operations: [entry] }); // The message is recorded whatever the root files say.
    } else {
        add('search', { query: 'current support retention' });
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
        : id === 'enumerate' ? [...new Set(previous.hits.map(hit => hit.path))].join('\n')
            : id in paraphraseTargets ? `${previous.content}Source: ${previous.path}`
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
                                            : skillAnswers[id] ?? 'Done.';
    let index = 0, loads = 0;
    return async request => {
        const offered = (request.tools ?? []).map(tool => tool.name);
        // The calls of the next response: the next step's, and with parallel tool calls those of the steps alongside it.
        const calls = steps[index]?.name ? [steps[index]] : [];
        while (calls.length && request.parallel_tool_calls === true && steps[index + calls.length]?.alongside) calls.push(steps[index + calls.length]);
        // Under deferred loading the script first loads, by name, the tools its next calls need when the request does not offer them.
        const missing = [...new Set(calls.map(step => step.name).filter(name => !offered.includes(name)))];
        if (offered.includes(loadToolsName) && missing.length)
            return { model: request.model, status: 'completed', usage: { input_tokens: 0, output_tokens: 0 },
                output: [{ type: 'function_call', call_id: `load-${++loads}`, name: loadToolsName, arguments: JSON.stringify({ names: missing }) }] };
        // The result a step reads is the last one of a drive tool, not of a load.
        const prior = request.input.filter(item => item.type === 'function_call_output' && !item.call_id?.startsWith('load-')).at(-1);
        const previous = prior && JSON.parse(prior.output);
        const step = steps[index];
        const output = calls.length ? calls.map(call => ({ type: 'function_call', call_id: `script-${++index}`, name: call.name,
            arguments: JSON.stringify(typeof call.args === 'function' ? call.args(previous) : call.args) }))
            : [{ type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: step?.answer ?? finalText(previous) }] }];
        if (!calls.length) index++;
        return { model: request.model, status: 'completed', output, usage: { input_tokens: 0, output_tokens: 0 } };
    };
}
