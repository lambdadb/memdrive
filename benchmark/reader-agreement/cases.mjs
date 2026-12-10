// Reader-agreement cases: a conversation situation, one question about what the model-read text asks the
// assistant to do there, the closed set of answers a reader chooses from and, optionally, the answer the
// product rules intend. Also the reader's user prompt and the parsing of its reply.
import assert from 'node:assert/strict';

const caseKeys = new Set(['id', 'conversation', 'message', 'turn', 'question', 'answers', 'intended']);
const isText = value => typeof value === 'string' && value.trim() !== '';
/** How a reply's answer and a case's answers are compared: ignoring case and surrounding space. */
const normal = text => text.trim().toLowerCase();

/** Whether `step` is a user message, an assistant answer or a tool call with its arguments and result. */
function isStep(step) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return false;
    const keys = Object.keys(step).sort().join();
    return (keys === 'user' && isText(step.user)) || (keys === 'assistant' && isText(step.assistant))
        || (keys === 'args,call,result' && isText(step.call) && step.args && typeof step.args === 'object' && step.result !== undefined);
}

/**
 * Validate a cases file's content, `{ cases: [...] }`, and return its cases with defaults filled in: each
 * case has a unique `id`, the `conversation` before the new user `message` (steps: `{ user }`,
 * `{ assistant }` or `{ call, args, result }`), the steps already taken in the current `turn` (default
 * none), a `question`, its `answers` (at least two strings that differ other than in case and surrounding
 * space, since `parseReply` ignores both; default yes and no) and an optional
 * `intended` answer, which must be one of them. Unknown keys are refused so that a misspelled field fails.
 */
export function parseCases(value) {
    assert(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => key === 'cases'),
        'A cases file is an object with only cases');
    assert(Array.isArray(value.cases) && value.cases.length > 0, 'A cases file needs at least one case');
    const ids = new Set();
    return value.cases.map(item => {
        assert(item && typeof item === 'object' && Object.keys(item).every(key => caseKeys.has(key)), 'A case has only id, conversation, message, turn, question, answers and intended');
        assert(isText(item.id) && !ids.has(item.id), 'Each case needs a unique id');
        ids.add(item.id);
        const { id, conversation = [], message, turn = [], question, answers = ['yes', 'no'], intended } = item;
        assert(Array.isArray(conversation) && conversation.every(isStep) && Array.isArray(turn) && turn.every(isStep),
            `${id}: conversation and turn steps are { user }, { assistant } or { call, args, result }`);
        assert(isText(message) && isText(question), `${id}: message and question are required`);
        assert(Array.isArray(answers) && answers.length >= 2 && answers.every(isText)
            && new Set(answers.map(normal)).size === answers.length,
            `${id}: answers are at least two strings that differ other than in case and surrounding space, as replies are matched`);
        assert(intended === undefined || answers.includes(intended), `${id}: intended must be one of the answers`);
        return { id, conversation, message, turn, question, answers, ...(intended === undefined ? {} : { intended }) };
    });
}

function renderStep(step) {
    if (step.user !== undefined) return `User: ${step.user}`;
    if (step.assistant !== undefined) return `Assistant (answer): ${step.assistant}`;
    return `Assistant calls ${step.call} with ${JSON.stringify(step.args)}\nTool result: ${JSON.stringify(step.result)}`;
}

/** The reader's user prompt for one case: the situation, the question and the reply format. */
export function userPrompt(testCase) {
    const history = testCase.conversation.length ? testCase.conversation.map(renderStep).join('\n\n') : '(This is the first message of the conversation.)';
    const turn = testCase.turn.length ? testCase.turn.map(renderStep).join('\n\n') : 'The assistant has made no tool call yet in this turn.';
    return `Scenario\n\nConversation so far:\n${history}\n\nNew user message:\nUser: ${testCase.message}\n\nIn the current turn so far:\n${turn}\n\n`
        + `Question about what the instructions require next:\n${testCase.question}\n\nAnswer with exactly one of: ${testCase.answers.map(answer => JSON.stringify(answer)).join(', ')}.\n\n`
        + 'Reply with only a JSON object: {"reason": "<one sentence naming the instruction text you relied on>", "answer": "<one of the answers>"}.';
}

/**
 * The text of a Responses-shaped reply and the answer it gives: the `answer` of the outermost JSON object
 * in it when that is one of `answers` (ignoring case and surrounding space), otherwise null.
 */
export function parseReply(output, answers) {
    const message = (output ?? []).filter(item => item.type === 'message').flatMap(item => item.content.map(part => part.text ?? '')).join('\n');
    const start = message.indexOf('{'), end = message.lastIndexOf('}');
    let parsed;
    try { parsed = start === -1 ? undefined : JSON.parse(message.slice(start, end + 1)); } catch { parsed = undefined; }
    const given = typeof parsed?.answer === 'string' ? normal(parsed.answer) : null;
    const answer = answers.find(item => normal(item) === given) ?? null;
    return { message, answer, reason: typeof parsed?.reason === 'string' ? parsed.reason : null };
}
