// The OpenAI HTTP transport of the BEAM session replay, its question stage and the
// tool-use benchmark, and the retry policy it shares with the Anthropic transport
// (`anthropic.mjs`). It records nothing itself: callers record what `onRetry` reports.
import assert from 'node:assert/strict';

/**
 * A request that produced no response is retried: the service rejected it with HTTP 429 or
 * a 5xx status, or `fetch` failed before a response (refused, reset, closed, DNS,
 * TLS or connect timeout; Node's fetch rejects with `TypeError('fetch failed')` and the
 * network error as `cause`, alike on Node 20.12 and 24; it reports a redirect, which
 * `redirect: 'error'` refuses, the same way). Up to four retries wait 5, 15, 45 and 135 seconds, 200 seconds
 * in all, which spans a per-minute rate-limit window, a brief outage or a dropped network
 * connection; a longer one fails the request as before.
 *
 * A request the service rejected with HTTP 400 is also sent again, unchanged, but only once
 * and after 5 seconds; a second 400 fails it. A 400 usually means that the request itself is
 * wrong and will be rejected again, but in three long session replays an ordinary request was
 * rejected with 400 and the identical request, sent again later, returned 200; one resend
 * keeps a conversation of hundreds of requests from being lost to a rejection that does not
 * repeat. The resend is counted apart from the four retries: it neither uses one of them nor
 * moves their waits, so the next retry after it waits as long as it would have without it, a
 * 400 after the retries are spent is still sent again once, and a request is sent at most six
 * times. A resent 400 means that the conversation went on after a rejection that a run
 * without the resend would have failed on.
 *
 * A failed connection may still have reached the service, which may have run the request.
 * Sending it again is acceptable here: these requests keep no state on the service
 * (`store: false`, and Chat Completions stores nothing by default) and have no side effect,
 * so a duplicate costs tokens and nothing else, and a response that was lost was never used.
 * Any such failure is retried rather than a list of error codes, because the codes come
 * from the operating system, undici and TLS and a code missing from a list would end a
 * run; one that cannot heal, such as a certificate error, only fails after the retries.
 *
 * Never sent again: any other HTTP status (401, 403, 404, 413, 422 and so on), an aborted
 * signal (the session's deadline), the per-attempt timeout
 * (the service was likely still producing a long response, which would time out again at
 * the cost of another three minutes and its tokens), a rejection without a network cause
 * (fetch's own argument checks, which repeat identically) and any 2xx response, whatever
 * its content, even when its body is cut off; such a failure only records its cause.
 */
export const modelRetry = Object.freeze({ httpStatuses: '429, 500-599',
    fetchFailures: 'any fetch failure with a cause before a response; not an abort or the request timeout',
    delaysMs: Object.freeze([5000, 15000, 45000, 135000]),
    resendOnce: Object.freeze({ httpStatus: 400, delayMs: 5000 }) });
/** Whether `modelRetry` retries a request after this HTTP status, within its four retries. */
export const retryable = status => status === 429 || (status >= 500 && status <= 599);
/** A short fixed code for a failed connection, never its message, which can name addresses or hosts: the network error's code, or FETCH_FAILED. */
export const connectionCode = error => typeof error?.cause?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.cause.code) ? error.cause.code : 'FETCH_FAILED';
/** A request that got no response, for `reason` (`REQUEST_TIMEOUT` or a connection code), as `requestFailure` records it. */
export const failed = reason => Object.assign(new Error(`Model request failed: ${reason}`), { code: 'MODEL_REQUEST_ERROR', reason });
/** Whether `value` is a short identifier a service gives an error, such as `invalid_request_error` or `context_length_exceeded`. */
export const errorIdentifier = value => typeof value === 'string' && /^[a-z0-9_.]{1,64}$/.test(value);
/**
 * From a parsed error response body, only `error.type` and `error.code`, as `errorType` and `errorCode`, each when it is
 * an `errorIdentifier`; nothing when the body has no `error` object.
 */
const errorIdentifiers = body => {
    const error = body?.error;
    return typeof error === 'object' && error !== null ? { ...(errorIdentifier(error.type) ? { errorType: error.type } : {}),
        ...(errorIdentifier(error.code) ? { errorCode: error.code } : {}) } : {};
};
/**
 * An HTTP rejection, as `requestFailure` records it: its status and, from `body`, the service's parsed error response
 * when there is one, only the identifiers `errorIdentifiers` keeps. It carries no other body text, header or message.
 */
export const httpFailure = (status, body) => Object.assign(new Error(`Model HTTP ${status}`), { code: 'MODEL_HTTP_ERROR', status, ...errorIdentifiers(body) });
/** A rejected response's body as JSON, or undefined when it cannot be read or is not JSON. */
const rejectionBody = async response => {
    try { return JSON.parse(await response.text()); } catch { return undefined; }
};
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

/** An HTTP rejection's status with the error's `errorType` and `errorCode` when it has them. */
const rejection = error => ({ status: error.status, ...errorIdentifiers({ error: { type: error.errorType, code: error.errorCode } }) });
/**
 * What a receipt records about a failed request, never a message, body or header: the HTTP
 * status with the error's `errorType` and `errorCode` when it has them, or the connection
 * error's code or `REQUEST_TIMEOUT` as `cause`.
 */
export const requestFailure = error => error?.code === 'MODEL_HTTP_ERROR' && Number.isInteger(error.status)
    ? { code: 'MODEL_HTTP_ERROR', ...rejection(error) }
    : { code: 'REQUEST_FAILED', ...(error?.code === 'MODEL_REQUEST_ERROR' && typeof error.reason === 'string' ? { cause: error.reason } : {}) };

/**
 * Run one request under `modelRetry`. Each call of `attempt()` sends it once and resolves to
 * `{ value }` on success or `{ retry, error }` for a failure the policy retries (`retry` is
 * the HTTP status or connection code), and throws any other failure; the first HTTP 400 it
 * throws (an `httpFailure` with status 400) is sent again once, apart from the retries. Before
 * each wait `onRetry(entry)` is called with `retry`, or for the resent 400 with
 * `{ status: 400, errorType?, errorCode? }`, and `wait(ms, signal)` waits; an aborted signal
 * ends the wait and the request. When the retries are spent, the last `error` is thrown.
 */
export async function withRetry(attempt, { signal, onRetry, wait = delay } = {}) {
    let retries = 0, resent = false;
    for (;;) {
        let outcome;
        try { outcome = await attempt(); } catch (error) {
            if (resent || error?.code !== 'MODEL_HTTP_ERROR' || error.status !== modelRetry.resendOnce.httpStatus) throw error;
            resent = true;
            onRetry?.(rejection(error));
            await wait(modelRetry.resendOnce.delayMs, signal);
            continue;
        }
        if (!Object.hasOwn(outcome, 'retry')) return outcome.value;
        if (retries === modelRetry.delaysMs.length) throw outcome.error;
        onRetry?.(outcome.retry);
        await wait(modelRetry.delaysMs[retries++], signal);
    }
}

/**
 * One OpenAI request per call to `responses` or `chat/completions`, each attempt bounded by
 * `requestSeconds`. Before each wait for a retry `onRetry(entry)` receives the failed
 * attempt's HTTP status (a number) or connection code (a string), or for a resent HTTP 400
 * its status with the error's type and code (see `withRetry`), and `wait(ms, signal)`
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
            // Never record service error bodies, headers, credentials or exception stacks; a rejection that is not
            // retried keeps only the error's type and code, which tell why the service refused it.
            if (!retryable(response.status)) throw httpFailure(response.status, await rejectionBody(response));
            return { retry: response.status, error: httpFailure(response.status) };
        }, { signal, onRetry, wait });
    };
}
