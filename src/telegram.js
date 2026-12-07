/**
 * Telegram delivery with retries. No I/O of its own beyond the injected
 * `fetchImpl`/`sleep`, so every branch is testable without a network.
 *
 * Why this exists: on 4 Dec 2026 a single `fetch failed (ETIMEDOUT)` to
 * api.telegram.org failed the whole run. The summary had been built correctly,
 * but the run exited non-zero, its state commit was skipped, and the report
 * only went out when a later run happened to fire ~7.5h afterwards. A
 * transient connection problem should cost a few seconds, not the next
 * scheduled run — which, given how late GitHub's scheduler fires, can be hours.
 *
 * What is retried: a thrown error (connect failure, timeout, reset), HTTP 429
 * and HTTP 5xx. What is NOT: any other 4xx. A wrong token or chat id will fail
 * identically every time, so retrying it only delays the loud failure the
 * project wants.
 *
 * Known tradeoff: if a request times out AFTER Telegram has accepted it, the
 * retry can deliver the message twice. The failure actually seen was a connect
 * timeout (nothing was sent), and a duplicate to Harry's own chat is far
 * cheaper than a silently missing report, so this is accepted rather than
 * avoided. Telegram's sendMessage has no idempotency key to prevent it.
 */

export const DEFAULTS = {
  attempts: 4, // 1 try + 3 retries
  baseDelayMs: 2000, // 2s, 4s, 8s between tries
  maxDelayMs: 30000, // ceiling, also applied to a server-supplied retry_after
  timeoutMs: 15000 // per request, so a hung connection can't eat the whole job
};

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

const isRetryableStatus = (status) => status === 429 || status >= 500;

/** Telegram sends `parameters.retry_after` (seconds) with a 429. */
function retryAfterMs(bodyText) {
  try {
    const s = JSON.parse(bodyText)?.parameters?.retry_after;
    return Number.isFinite(s) && s > 0 ? s * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * POST one message. Resolves on success; throws the last error once attempts
 * are exhausted, or immediately on a non-retryable response.
 */
export async function sendTelegramMessage(
  { token, chatId, text },
  {
    fetchImpl = globalThis.fetch,
    sleep = defaultSleep,
    log = console.log,
    attempts = DEFAULTS.attempts,
    baseDelayMs = DEFAULTS.baseDelayMs,
    maxDelayMs = DEFAULTS.maxDelayMs,
    timeoutMs = DEFAULTS.timeoutMs
  } = {}
) {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    let waitMs = Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs);
    let fatal = false; // set only for a response a retry cannot fix

    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // No parse_mode, deliberately — see sendToTelegram's note in index.js.
        body: JSON.stringify({ chat_id: chatId, text }),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (res.ok) return;

      const body = await res.text();
      // The token is part of the URL, never part of this message.
      lastError = new Error(`Telegram send failed: ${res.status} ${body}`);
      if (!isRetryableStatus(res.status)) {
        fatal = true; // a retry cannot help
        throw lastError;
      }
      waitMs = Math.min(retryAfterMs(body) ?? waitMs, maxDelayMs);
    } catch (err) {
      if (fatal) throw err;
      lastError = err;
    }

    if (attempt < attempts) {
      const why = lastError?.cause?.code ?? lastError?.name ?? 'error';
      log(`Telegram send attempt ${attempt}/${attempts} failed (${why}); retrying in ${waitMs}ms.`);
      await sleep(waitMs);
    }
  }

  throw lastError;
}
