// The OpenAI HTTP transport of the BEAM session replay, its question stage and the
// tool-use benchmark, and the retry policy it shares with the Anthropic transport
// (`anthropic.mjs`). It records nothing itself: callers record what `onRetry` reports.
import assert from 'node:assert/strict';

/**
 * A request is sent again when it produced no response: the service rejected it with HTTP
 * 429 or a 5xx status, or `fetch` failed before a response (refused, reset, closed, DNS,
 * TLS or connect timeout; Node's fetch rejects with `TypeError('fetch failed')` and the
 * network error as `cause`, alike on Node 20.12 and 24; it reports a redirect, which
 * `redirect: 'error'` refuses, the same way). Up to four retries wait 5, 15, 45 and 135 seconds, 200 seconds
 * in all, which spans a per-minute rate-limit window, a brief outage or a dropped network
 * connection; a longer one fails the request as before.
 *
 * A failed connection may still have reached the service, which may have run the request.
 * Sending it again is acceptable here: these requests keep no state on the service
 * (`store: false`, and Chat Completions stores nothing by default) and have no side effect,
 * so a duplicate costs tokens and nothing else, and a response that was lost was never used.
 * Any such failure is retried rather than a list of error codes, because the codes come
 * from the operating system, undici and TLS and a code missing from a list would end a
 * run; one that cannot heal, such as a certificate error, only fails after the retries.
 *
 * Never sent again: an aborted signal (the session's deadline), the per-attempt timeout
 * (the service was likely still producing a long response, which would time out again at
 * the cost of another three minutes and its tokens), a rejection without a network cause
 * (fetch's own argument checks, which repeat identically) and any 2xx response, whatever
 * its content, even when its body is cut off; such a failure only records its cause.
 */
export const modelRetry = Object.freeze({ httpStatuses: '429, 500-599',
    fetchFailures: 'any fetch failure with a cause before a response; not an abort or the request timeout',
    delaysMs: Object.freeze([5000, 15000, 45000, 135000]) });
/** Whether `modelRetry` sends a request again after this HTTP status. */
export const retryable = status => status === 429 || (status >= 500 && status <= 599);
/** A short fixed code for a failed connection, never its message, which can name addresses or hosts: the network error's code, or FETCH_FAILED. */
export const connectionCode = error => typeof error?.cause?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.cause.code) ? error.cause.code : 'FETCH_FAILED';
/** A request that got no response, for `reason` (`REQUEST_TIMEOUT` or a connection code), as `requestFailure` records it. */
export const failed = reason => Object.assign(new Error(`Model request failed: ${reason}`), { code: 'MODEL_REQUEST_ERROR', reason });
/** An HTTP rejection, as `requestFailure` records it; it carries no body, header or message of the service. */
export const httpFailure = status => Object.assign(new Error(`Model HTTP ${status}`), { code: 'MODEL_HTTP_ERROR', status });
/**
 * Why an attempt's fetch or body read rejected: `REQUEST_TIMEOUT`, a connection code, or null
 * for the session's abort (its caller's to report) and for anything that is not a network
 * failure, such as fetch's own argument checks, which then fails as it is.
 */
const failureReason = (error, signal, timeout) => signal?.aborted ? null : timeout.aborted ? 'REQUEST_TIMEOUT'
    : error instanceof TypeError && error.cause !== undefined ? connectionCode(error) : null;

/** Resolve after `ms`, or reject with the signal's reason once it aborts. */
export const delay = (ms, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
});

/**
 * What a receipt records about a failed request, never a message, body or header: the HTTP
 * status, or the connection error's code or `REQUEST_TIMEOUT` as `cause`.
 */
export const requestFailure = error => error?.code === 'MODEL_HTTP_ERROR' && Number.isInteger(error.status)
    ? { code: 'MODEL_HTTP_ERROR', status: error.status }
    : { code: 'REQUEST_FAILED', ...(error?.code === 'MODEL_REQUEST_ERROR' && typeof error.reason === 'string' ? { cause: error.reason } : {}) };

/**
 * Run one request under `modelRetry`. Each call of `attempt()` sends it once and resolves to
 * `{ value }` on success or `{ retry, error }` for a failure the policy sends again (`retry` is
 * the HTTP status or connection code), and throws any other failure. Before each wait for a retry
 * `onRetry(retry)` is called, and `wait(ms, signal)` waits; an aborted signal ends the wait and
 * the request. When the retries are spent, the last `error` is thrown.
 */
export async function withRetry(attempt, { signal, onRetry, wait = delay } = {}) {
    for (let index = 0; ; index++) {
        const outcome = await attempt();
        if (!Object.hasOwn(outcome, 'retry')) return outcome.value;
        if (index === modelRetry.delaysMs.length) throw outcome.error;
        onRetry?.(outcome.retry);
        await wait(modelRetry.delaysMs[index], signal);
    }
}

/**
 * One OpenAI request per call to `responses` or `chat/completions`, each attempt bounded by
 * `requestSeconds`. Before each wait for a retry `onRetry(entry)` receives the failed
 * attempt's HTTP status (a number) or connection code (a string), and `wait(ms, signal)`
 * waits; an aborted signal ends the wait and the request, so the last entry can be an
 * attempt whose retry the session's deadline cut short.
 */
export function openAI({ key, fetcher = fetch, endpoint = 'responses', requestSeconds, wait = delay }) {
    assert(typeof key === 'string' && key.trim(), 'Missing LLM_API_KEY');
    assert(['responses', 'chat/completions'].includes(endpoint), 'Unsupported OpenAI endpoint');
    assert(Number.isSafeInteger(requestSeconds) && requestSeconds > 0, 'Invalid request timeout');
    return async (request, { signal, onRetry } = {}) => {
        const body = JSON.stringify(request);
        return withRetry(async () => {
            const timeout = AbortSignal.timeout(requestSeconds * 1000);
            let response;
            try {
                response = await fetcher(`https://api.openai.com/v1/${endpoint}`, {
                    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
                    body, redirect: 'error', signal: AbortSignal.any([...(signal ? [signal] : []), timeout]),
                });
            } catch (error) {
                const reason = failureReason(error, signal, timeout);
                if (reason === null) throw error;
                if (reason === 'REQUEST_TIMEOUT') throw failed(reason);
                return { retry: reason, error: failed(reason) };
            }
            if (response.ok) {
                let raw;
                // A 2xx response is never sent again; a body cut off by the timeout or the network records why.
                try { raw = await response.text(); } catch (error) {
                    const reason = failureReason(error, signal, timeout);
                    throw reason === null ? error : failed(reason);
                }
                assert(!raw.includes(key), 'Response contained a credential');
                return { value: JSON.parse(raw) };
            }
            // Never record service error bodies, headers, credentials or exception stacks.
            if (!retryable(response.status)) throw httpFailure(response.status);
            return { retry: response.status, error: httpFailure(response.status) };
        }, { signal, onRetry, wait });
    };
}
