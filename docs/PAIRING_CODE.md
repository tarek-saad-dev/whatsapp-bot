# Phone-number pairing code (link with phone number)

## Why the old flow failed

The previous flow requested a pairing code manually, long after the socket
had started emitting QR events, and only while `qrRequired && lastQr` held.
That raced QR rotation/socket teardown: by the time a user asked for a code,
the socket generation the code would bind to was often already rotating or
closed. 30s/120s cooldowns (`PAIRING_RATE_LIMITED`) and
`PAIRING_NOT_READY` errors made retries fail even when pairing was possible.

The proven reference implementation (Baileys 7.2.4) does the opposite: it
arms pairing before the socket starts and, at the **first** QR event with
unregistered creds, calls `socket.requestPairingCode(phone)` automatically
exactly once. A 515 (restartRequired) close during setup reconnects
transparently. This runtime now follows that pattern in both engines
(V6 in-process transport and the V7 worker), sharing one state machine:
`services/drvowa/pairingCode.js` (`createPairingSession`).

## API contract

Both endpoints are S2S-authenticated, `Cache-Control: no-store`, and never
log phone numbers, pairing codes or QR payloads.

### `POST /api/accounts/:accountKey/pairing-code`

Body: `{ "phoneNumber": "201234567890" }` (international format, digits
only, no `+`).

Starts a new pairing generation for that number — preparing a fresh socket
generation if needed — or returns the in-flight generation for the same
number. Responds **immediately**; it does not wait for the code to be
generated.

### `GET /api/accounts/:accountKey/pairing-code`

Returns the current generation, or `idle` when there is none. Poll this
after POST until `connected`, `expired` or `failed`.

### Response shape

```json
{ "success": true, "state": "starting" }
{ "success": true, "state": "code_ready", "pairingCode": "AB12CD34", "expiresAt": "2026-12-23T00:02:00.000Z" }
{ "success": true, "state": "awaiting_code", "pairingCode": "AB12CD34", "expiresAt": "2026-12-23T00:02:00.000Z" }
{ "success": true, "state": "connected" }
{ "success": true, "state": "expired" }
{ "success": true, "state": "failed", "errorCode": "PAIRING_DISCONNECTED" }
{ "success": true, "state": "idle" }
```

States:

- `starting` — socket generation preparing / native code request in flight.
- `code_ready` — code generated, delivered in this response for the first time.
- `awaiting_code` — code already delivered; waiting for the user to enter
  it on the phone (WhatsApp → Linked devices → Link with phone number).
  The code keeps being returned while valid.
- `connected` — pairing completed (or the account was already connected).
- `expired` — code TTL passed, or no code was produced in time. POST again
  to start a fresh generation.
- `failed` — terminal failure; `errorCode` is a safe machine code
  (`PAIRING_CODE_FAILED`, `PAIRING_DISCONNECTED`, `PAIRING_START_FAILED`,
  `ALREADY_REGISTERED`, `LOGGED_OUT`, `WORKER_UNAVAILABLE`, `WORKER_EXIT`).
- `idle` — GET only, no generation exists.

Errors outside the generation model keep `{ success: false, code }`:
`INVALID_PAIRING_PHONE` (400), `ACCOUNT_UNLINK_BUSY` /
`ENGINE_OWNERSHIP_CONFLICT` / `PAIRING_NOT_READY` (409),
`MULTI_ACCOUNT_DISABLED` (503).

Notes for the app:

- A POST with a **different** number supersedes the current generation and
  generates a new code. A POST with the same number reuses it.
- After `expired`, POST again for a new code. After `failed`, POST again
  (a 5s floor between failed generations is enforced; POSTs inside it
  return the failed snapshot).
- `ALREADY_REGISTERED` means the stored session is already registered but
  offline; pairing codes only work for unregistered sessions. Use the
  normal start/re-pair (unlink) flow instead. `LOGGED_OUT` likewise needs
  the re-pair flow that resets auth.
- Suggested polling: every 1–2s while `starting`, then while
  `code_ready`/`awaiting_code` until `connected`/`expired`/`failed`.

## Generation semantics

- One active generation per account; concurrent POSTs are serialized and
  same-number POSTs reuse the generation (no parallel code generation).
- The native code is requested once per generation, at the first QR event
  with unregistered creds. Registered sessions never request a code.
- **Expiry assumption:** WhatsApp does not publish a pairing-code TTL. We
  advertise a conservative **2 minutes** from generation (`expiresAt`); a
  generation that produces no code within 90s also expires. Verify live.
- 515 during setup (expected right after successful pairing) reconnects
  immediately inside the same generation, keeping code and state, without
  re-requesting a code. Any other close during setup fails the generation.
- The old 30s/120s cooldowns are removed. Remaining protection: one native
  request per generation, serialized generation starts, 5s floor after a
  failed generation, max 3 transparent 515 restarts per generation.

## Browser / version decision

Reference (Baileys 7.2.4): no `browser` override (library default
`Browsers.macOS('Chrome')`), no `fetchLatestBaileysVersion` (bundled WA
version `[2,3000,1058448691]`), `syncFullHistory: false`,
`markOnlineOnConnect: false`.

- **Browser:** pairing generations in both engines now use the library
  default (no override), matching the reference pattern. For the V7 worker
  (7.0.0-rc14, default also `macOS('Chrome')`) this replaces the previous
  `ubuntu('Chrome')` for pairing generations only; registered V7 sessions
  keep `ubuntu('DRVOWA-Baileys-V7')` and QR-only unregistered sockets keep
  `ubuntu('Chrome')`, so existing sessions are untouched. The V6 transport
  already passed no override (6.7.22 default `ubuntu('Chrome')`).
- **History/online:** pairing-generation sockets use
  `syncFullHistory: false`, `shouldSyncHistoryMessage: false` and
  `markOnlineOnConnect: false` in both engines (V7 previously could sync
  history during pairing when privacy allowed it).
- **WA version:** `fetchLatestBaileysVersion` is kept for now. The
  reference library is current, so its bundled version is fresh; our
  bundled versions (6.7.22 and rc14: `[2,3000,1043857760]`) are older and
  WhatsApp eventually rejects stale WA versions, so fetching keeps sockets
  connectable without a library upgrade. A fetch failure now falls back to
  the bundled version in V6 too (V7 already did), instead of blocking
  socket/pairing startup.

## Recommendation: Baileys upgrade (not done here)

Upgrading the V7 worker from `7.0.0-rc14` to the reference's `7.2.4` (and
evaluating the V6 root `^6.7.22`) is recommended but out of safe scope for
this change: it needs lockfile updates, API/session-compatibility checks
and full regression + live pairing verification. After upgrading, re-evaluate
dropping `fetchLatestBaileysVersion` for pairing generations to reach full
reference parity.

## Live verification still needed (test number only)

1. POST → `starting`, GET → `code_ready` within a few seconds; enter the
   code on the phone → `connected`; account reaches READY and survives a
   runtime restart.
2. Actual code validity window vs the advertised 2-minute `expiresAt`
   (enter the code near/after expiry; confirm `expired` + re-POST works).
3. Wrong number / number without WhatsApp: observe `failed` errorCode.
4. Both engines (BAILEYS_V6 and BAILEYS_V7 accounts).
5. Already-registered account POST returns `connected` (online) /
   `failed ALREADY_REGISTERED` (offline) without disturbing the session.
