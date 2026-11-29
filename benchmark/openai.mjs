// The OpenAI HTTP transport of the BEAM session replay, its question stage and the
// tool-use benchmark. It records nothing itself: callers record what `onRetry` reports.
import assert from 'node:assert/strict';

/**
 * A request is sent again only when the service rejected it with HTTP 429 or a 5xx status:
 * it answered without producing a response, so no output or usage is lost, and the
 * requests here keep no state on the service. Up to four retries wait 5, 15, 45 and 135 seconds,
 * 200 seconds in all, which spans a per-minute rate-limit window and a brief outage; a
 * longer one fails the request as before. A network error or request timeout is never
 * retried: the service may have run the request, and a timed-out one would likely time out
 * again. A 2xx response is never sent again, whatever its content.
 */
export const modelRetry = Object.freeze({ httpStatuses: '429, 500-599', delaysMs: Object.freeze([5000, 15000, 45000, 135000]) });
const retryable = status => status === 429 || (status >= 500 && status <= 599);

/** Resolve after `ms`, or reject with the signal's reason once it aborts. */
export const delay = (ms, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
});

/**
 * One OpenAI request per call to `responses` or `chat/completions`, each attempt bounded by
 * `requestSeconds`. Before each retry `onRetry(status)` receives the rejected attempt's HTTP
 * status, and `wait(ms, signal)` waits; an aborted signal ends the wait and the request.
 */
export function openAI({ key, fetcher = fetch, endpoint = 'responses', requestSeconds, wait = delay }) {
    assert(typeof key === 'string' && key.trim(), 'Missing LLM_API_KEY');
    assert(['responses', 'chat/completions'].includes(endpoint), 'Unsupported OpenAI endpoint');
    assert(Number.isSafeInteger(requestSeconds) && requestSeconds > 0, 'Invalid request timeout');
    return async (request, { signal, onRetry } = {}) => {
        for (let attempt = 0; ; attempt++) {
            const response = await fetcher(`https://api.openai.com/v1/${endpoint}`, {
                method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
                body: JSON.stringify(request), redirect: 'error', signal: AbortSignal.any([
                    ...(signal ? [signal] : []), AbortSignal.timeout(requestSeconds * 1000),
                ]),
            });
            if (response.ok) {
                const raw = await response.text();
                assert(!raw.includes(key), 'Response contained a credential');
                return JSON.parse(raw);
            }
            // Never record service error bodies, headers, credentials or exception stacks.
            if (!retryable(response.status) || attempt === modelRetry.delaysMs.length)
                throw Object.assign(new Error(`Model HTTP ${response.status}`), { code: 'MODEL_HTTP_ERROR', status: response.status });
            onRetry?.(response.status);
            await wait(modelRetry.delaysMs[attempt], signal);
        }
    };
}
