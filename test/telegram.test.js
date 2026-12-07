/**
 * Run with:  node --test
 * Targets src/telegram.js. Fetch and sleep are injected: no network, no waiting.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { sendTelegramMessage, DEFAULTS } from '../src/telegram.js';

const MSG = { token: 'SECRET-TOKEN', chatId: '123', text: 'hello' };

const ok = () => ({ ok: true, status: 200, text: async () => '{"ok":true}' });
const http = (status, body = '{}') => ({ ok: false, status, text: async () => body });

/** The exact error shape seen on 4 Dec 2026: TypeError('fetch failed') caused by ETIMEDOUT. */
const timeout = () =>
  Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code: 'ETIMEDOUT' }) });

/** A scripted fetch: each entry is a response or an Error to throw. Records calls. */
function script(...steps) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (step instanceof Error) throw step;
    return step();
  };
  return { fetchImpl, calls };
}

const harness = (steps, opts = {}) => {
  const { fetchImpl, calls } = script(...steps);
  const sleeps = [];
  const logs = [];
  const run = () =>
    sendTelegramMessage(MSG, {
      fetchImpl,
      sleep: async (ms) => sleeps.push(ms),
      log: (l) => logs.push(l),
      ...opts
    });
  return { run, calls, sleeps, logs };
};

describe('success paths', () => {
  test('a first-try success sends once and never sleeps', async () => {
    const h = harness([ok]);
    await h.run();
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.sleeps, []);
  });

  test('posts the real payload with no parse_mode', async () => {
    const h = harness([ok]);
    await h.run();
    assert.equal(h.calls[0].url, 'https://api.telegram.org/botSECRET-TOKEN/sendMessage');
    assert.deepEqual(JSON.parse(h.calls[0].init.body), { chat_id: '123', text: 'hello' });
    assert.equal(h.calls[0].init.method, 'POST');
  });

  test('every request carries an abort signal, so a hung connection cannot stall the job', async () => {
    const h = harness([ok]);
    await h.run();
    assert.ok(h.calls[0].init.signal instanceof AbortSignal);
  });
});

describe('the 4 Dec failure: a transient connection timeout', () => {
  test('recovers when a retry succeeds', async () => {
    const h = harness([timeout(), ok]);
    await h.run(); // must not throw
    assert.equal(h.calls.length, 2);
    assert.equal(h.sleeps.length, 1);
  });

  test('survives two timeouts in a row', async () => {
    const h = harness([timeout(), timeout(), ok]);
    await h.run();
    assert.equal(h.calls.length, 3);
  });

  test('backs off exponentially: 2s, 4s, 8s', async () => {
    const h = harness([timeout(), timeout(), timeout(), ok]);
    await h.run();
    assert.deepEqual(h.sleeps, [2000, 4000, 8000]);
  });

  test('gives up after the configured attempts and throws the LAST error', async () => {
    const h = harness([timeout()]);
    await assert.rejects(h.run, /fetch failed/);
    assert.equal(h.calls.length, DEFAULTS.attempts);
    assert.equal(h.sleeps.length, DEFAULTS.attempts - 1, 'no pointless sleep after the final try');
  });

  test('exhausting retries still throws, so the workflow failure alert still fires', async () => {
    const h = harness([timeout()], { attempts: 2 });
    await assert.rejects(h.run);
  });

  test('logs each retry with the underlying cause', async () => {
    const h = harness([timeout(), ok]);
    await h.run();
    assert.equal(h.logs.length, 1);
    assert.match(h.logs[0], /attempt 1\/4 failed \(ETIMEDOUT\); retrying in 2000ms/);
  });
});

describe('HTTP responses', () => {
  test('retries a 5xx', async () => {
    const h = harness([() => http(502), ok]);
    await h.run();
    assert.equal(h.calls.length, 2);
  });

  test('retries a 429 and honours Telegram\'s retry_after', async () => {
    const h = harness([() => http(429, '{"parameters":{"retry_after":5}}'), ok]);
    await h.run();
    assert.deepEqual(h.sleeps, [5000]);
  });

  test('caps an absurd retry_after rather than stalling the job', async () => {
    const h = harness([() => http(429, '{"parameters":{"retry_after":3600}}'), ok]);
    await h.run();
    assert.deepEqual(h.sleeps, [DEFAULTS.maxDelayMs]);
  });

  test('a 429 with an unreadable body falls back to normal backoff', async () => {
    const h = harness([() => http(429, 'not json'), ok]);
    await h.run();
    assert.deepEqual(h.sleeps, [2000]);
  });

  for (const status of [400, 401, 403, 404]) {
    test(`does NOT retry a ${status} — a bad token or chat id fails the same way every time`, async () => {
      const h = harness([() => http(status, '{"ok":false,"description":"nope"}')]);
      await assert.rejects(h.run, new RegExp(`Telegram send failed: ${status}`));
      assert.equal(h.calls.length, 1, 'one try only');
      assert.deepEqual(h.sleeps, []);
    });
  }

  test('a persistent 5xx throws with the status and body', async () => {
    const h = harness([() => http(503, 'down')]);
    await assert.rejects(h.run, /Telegram send failed: 503 down/);
    assert.equal(h.calls.length, DEFAULTS.attempts);
  });
});

describe('secrets', () => {
  test('the token never appears in an error or a log line', async () => {
    const h = harness([() => http(500, 'boom')], { attempts: 2 });
    let err;
    try {
      await h.run();
    } catch (e) {
      err = e;
    }
    assert.ok(!String(err.message).includes('SECRET-TOKEN'));
    for (const l of h.logs) assert.ok(!l.includes('SECRET-TOKEN'));
  });
});
