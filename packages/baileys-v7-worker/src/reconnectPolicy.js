// Socket-only recovery. Never sends application messages or changes stored auth.
const transient = new Set([408, 428, 503, 515]);
export function createReconnectPolicy({ now = Date.now, maxAttempts = 6, stableMs = 60_000 } = {}) {
  let attempts = 0, openedAt = null, last = 'IDLE', ambiguousSessionRetried = false;
  function opened() { if (openedAt === null) openedAt = now(); last = 'CONNECTED'; }
  function closed(code) {
    if (openedAt !== null && now() - openedAt >= stableMs) { attempts = 0; ambiguousSessionRetried = false; }
    openedAt = null;
    if (code === 401) { last = 'LOGGED_OUT'; return { action: last }; }
    // CUT recovered from 405 using its existing auth. Like 500 (badSession),
    // 405 is ambiguous, not proof that auth should be erased. Share ONE
    // cooled socket retry across both codes; fail closed on recurrence.
    if ((code === 405 || code === 500) && !ambiguousSessionRetried && attempts < maxAttempts) {
      ambiguousSessionRetried = true;
      attempts++;
      last = 'RETRY_SCHEDULED';
      return { action: last, delayMs: 30_000 };
    }
    if (!transient.has(code)) { last = 'OPERATOR_REVIEW'; return { action: last }; }
    if (attempts >= maxAttempts) { last = 'RETRY_EXHAUSTED'; return { action: last }; }
    attempts++;
    last = 'RETRY_SCHEDULED';
    return { action: last, delayMs: Math.min(30_000, 1000 * 2 ** (attempts - 1)) };
  }
  function startFailed() { last = 'OPERATOR_REVIEW'; }
  function stopped() { openedAt = null; last = 'STOPPED'; }
  function snapshot() { return { action: last, attempts: openedAt !== null && now() - openedAt >= stableMs ? 0 : attempts, maxAttempts }; }
  return { opened, closed, startFailed, stopped, snapshot };
}
