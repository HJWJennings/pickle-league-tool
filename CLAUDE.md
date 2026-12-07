# Pickle League — project context

Weekly stats and fine bookkeeping for a private FPL Draft league of 9
friends. Runs hourly-ish on a GitHub Actions cron (minute 23; GitHub delays
scheduled runs unpredictably, so treat the interval as a hint, not a promise)
— guards in `index.js`, not the schedule, decide when anything actually sends — and messages Harry on
Telegram, who forwards it to the league's WhatsApp group.

This is a hobby project. Optimise for "still works in April with zero
maintenance", not for engineering elegance.

## Hard constraints — do not change without asking

- **Zero dependencies.** No npm packages, no `node_modules`, no lockfile. The
  workflow has no install step and no `setup-node`. Plain Node on
  `ubuntu-latest` only. If a task seems to need a library, say so rather than
  adding one.
- **`state.json` stores raw per-gameweek points and nothing else.** Fines,
  monthly tables and manager-of-the-month are recomputed from scratch on every
  run. Never cache derived values — that is what makes re-runs, backfills and
  corrected scores safe. A double-fined friend is the failure mode this design
  exists to prevent. (Plus the "already sent" markers — `lastReportedGw`,
  `lastWaiverGw`, `lastFreeAgencyGw` — and two documented exceptions,
  `announcedTradeIds` and `unrecognizedTransactionsAlerted`. Both record a
  side effect that happened at an arbitrary time rather than a derived value;
  see **Trade detection** and **Alert once** below.)
- **No database, no dashboard, no web frontend.** Git is the datastore.
- **Never commit secrets.** `TELEGRAM_TOKEN` and `TELEGRAM_CHAT_ID` are GitHub
  repo secrets, read from `process.env`.

## League rules as implemented

- Scoring is classic total points, not head-to-head.
- A "pickle" is voted in after the draft — the worst-drafted team.
- Anyone scoring **strictly lower** than the pickle in a gameweek pays £1.
  Level with the pickle is **not** a fine. This is deliberate.
- Everyone pre-pays a £10 float; the script decrements balances. No money is
  collected mid-season and no payment links are generated.
- Manager of the month = highest total across a configured gameweek range.
  Ties are shared and the prize splits.
- Double gameweeks are **not** normalised. Planning for them is part of the
  game.

## Pickle jar vs. float (`config.fine`) — two separate, non-interacting figures

`config.fine` holds three distinct numbers. Don't conflate them:

- **`amount`** (£1) — the per-fine charge.
- **`floatStart`** (£10) — each manager's pre-paid personal float. Decremented
  once per fine *for that manager*. Shown two places only: the message's
  "Running low" warning and every row of `ledger.csv`'s `Balance` column.
- **`entryFee`** (£20) — each manager's one-off entry fee, paid once at the
  start of the season into the shared pickle jar.

The weekly message's **"Pickle jar"** total is the shared pot, not anyone's
personal float:

```
jarTotal = (entryFee × expectedManagers) + (fines so far × amount)
```

Computed fresh in `src/message.js` on every run — from `config.fine`,
`config.expectedManagers`, and `state.json`'s full gameweek history via
`fineLedger` — never stored or incremented in place, same recompute-not-cache
rule as everything else. `expectedManagers` (not a hardcoded headcount) means
the jar's starting total stays correct if the roster size ever changes.

`floatStart` and `entryFee` never appear in each other's calculation.
`ledger.js`'s per-manager balance logic (`floatStart - fines × amount`) is
untouched by the jar total and stays the authority on individual balances;
the jar total is untouched by any individual's float and stays the authority
on the shared pot.

## Pickle history (`config.pickle.history`)

Who counts as "the pickle" is not a single value — it's an array of
`{ fromGw, entryId }`, e.g.:

```json
"pickle": {
  "history": [
    { "fromGw": 1, "entryId": 2105, "label": "Cormac" }
  ]
}
```

Every place that needs "the pickle" (fines, the weekly message, `ledger.csv`,
the startup sanity checks) resolves it **per gameweek** via
`pickleEntryIdForGw(history, gw)` in `src/pickle.js`: the entry with the
highest `fromGw` that is `<= gw`. It's a pure lookup, recomputed fresh on
every call — nothing about it is cached, so `src/message.js` and
`src/ledger.js` can never disagree about which pickle applied to a given
gameweek, and re-running or backfilling never changes what an *already
recorded* gameweek resolves to, as long as you only ever append entries
after the fact.

`pickleEntryIdForGw` (via `validatePickleHistory`) throws — doesn't warn —
if `history` is empty, out of order, or has two entries sharing a `fromGw`,
since silently picking one would be exactly the kind of wrong-but-plausible
result this project refuses to produce.

**The tool never writes to `pickle.history`.** No code path adds, edits, or
removes an entry automatically — changing the pickle, including correcting
a past mistake, is always a manual edit to `config.json` that you make
yourself, outside the tool.

- **Adding a new entry** for a future `fromGw` (the normal case — the league
  votes in a new pickle) is safe and expected at any time; it only affects
  gameweeks from that `fromGw` onward.
- **Editing an existing entry's `fromGw` or `entryId`** rewrites what every
  gameweek from that point resolves to on the next recompute — including
  gameweeks already reported and already reflected in `ledger.csv`'s
  balances. Only do this deliberately, to correct a genuine mistake in the
  history itself, with a clear idea of which already-sent fines and balances
  will change as a result — never as a casual edit.

## Display names (`config.managers`)

`config.managers` is an array of `{ entryId, initials, teamName, managerName }`,
one per manager, keyed by the same `entryId` used everywhere else in
`config.json` — no separate identity system. All nine rows hold real data.

Which field gets used depends on the line, and all three are load-bearing:

| Where | Shows | Helper |
|---|---|---|
| Waiver lines, fines, the pickle line, "Running low", draws | `initials` — "HJ" | `managerInitials` |
| Ranked lines, top/worst, MOTM | `managerName` — "Harry Jennings" | `managerName` |

**`teamName` is no longer rendered anywhere.** It stays in `config.managers`
as reference data — handy when scanning the config by eye, and the obvious
thing to restore from if a team name is ever wanted again — but no message
prints it. It was consistently too wide, and it drags `æ` and a curly
apostrophe into lines that have to hold their shape (see **Why nothing is a
table**). A test asserts no configured team name reaches the message.

Both helpers fall back to a bare `#entryId` if a manager is missing from the
array, so a gap degrades one word rather than crashing the run.

**`ledger.csv` deliberately uses none of this.** `src/ledger.js` reads
`state.managers` — the directory `index.js` refreshes from the live API's
`entry_name`/player name each run — for its `Team`/`Manager` columns. The CSV
is for checking the maths by eye, not for forwarding to anyone.

Entry IDs change every season (see Season rollover), so `config.managers` needs
the same season-start refresh as `pickle.history`. `initials`, `teamName` and
`managerName` can usually carry over unchanged for people already in the
league; only the `entryId`s move.

## MOTM months (`config.motmMonths`)

Manager-of-the-month gameweek ranges live in `config.motmMonths`: an array of
`{ label, fromGw, toGw }`, sorted and contiguous. The 2026/27 season's real
ranges, confirmed against the fixture list:

| Month     | GW range |
|-----------|----------|
| August    | 1–2      |
| September | 3–5      |
| October   | 6–9      |
| November  | 10–12    |
| December  | 13–18    |
| January   | 19–23    |
| February  | 24–27    |
| March     | 28–30    |
| April     | 31–33    |
| May       | 34–38    |

No special handling around the GW20 mid-season redraft — the January block
(GW19–23) runs straight through it; a redraft doesn't reset or split a month.

`monthFor`/`monthTable`/`managerOfTheMonth` in `src/pickle.js` read
`fromGw`/`toGw`/`label` directly — recomputed from `state.json` on every run,
same as everything else derived. `validateMotmMonths` runs once at startup
(`index.js`) and throws — doesn't warn — if the array is empty, has a gap or
an overlap between months, or doesn't cover exactly GW1–38, since a gap would
silently drop a gameweek from every month's total and an overlap would
double-count one.

## Waivers, free agency and trades — ⚠️ PARTIALLY confirmed

### What is confirmed

A transaction record:

```json
{ "added": "...", "element_in": 490, "element_out": 193, "entry": 190207,
  "event": 4, "id": 77, "index": 0, "kind": "w", "priority": 1, "result": "a" }
```

Confirmed values, all cross-checked against the league's own GW1 2026/27
results table (workflow run #5):

| Field | Value | Meaning | Samples |
|---|---|---|---|
| `kind` | `"w"` | waiver claim | 34 |
| `result` | `"a"` | accepted | 17 |
| `result` | `"do"` | denied — the player you tried to DROP was already gone | 9 |
| `result` | `"di"` | denied — the player you tried to ADD was already gone | 8 |

Player names come from bootstrap-static's `elements[]`, matched on `id`, shown
via `web_name` (confirmed: id 1 = "Raya").

In all nine real `"do"` records the claim's `element_out` had already been
used as the `element_out` of an *earlier accepted claim by the same manager*
— the player was no longer theirs to drop. That matches the league table's
"player out not available".

`"di"` is the mirror image, and was confirmed on the GW2 batch by the same
kind of cross-check rather than by reading the letters. Two independent
checks, both clean on all 8 records:

1. **Uniqueness.** Five players were contested by 2–3 managers each. Every
   contested player had *exactly one* accepted claim, and every other claim
   for that player read `"di"`. A player can only join one squad, so those
   cannot be acceptances.
2. **Precedence.** Every `"di"` claim's `element_in` had already been won by
   an accepted claim at a *lower* `index` — the confirmed processing order.
   8/8, zero unexplained.

The symmetry is itself corroboration: `"do"` is "what you tried to drop was
already gone", `"di"` is "what you tried to add was already gone".

**The API carries no reason field**, so the message never states one — both
denial kinds render identically under "Missed out". What the letters
abbreviate isn't documented anywhere, and nothing in the code expands them.

⚠️ `"di"` sat in the unrecognized bucket for its first live gameweek, which
silently kept **8 of GW2's 22 records** out of the group message — the
accepted list was right, but "Missed out" showed 6 of 14. That is the bucket
working as designed (alert rather than guess), and also the reminder that a
non-empty bucket means the group is seeing an *incomplete* picture, not
merely that Harry has an unread alert. Treat a bucket alert as time-sensitive.

Still unseen: the presumed `"f"` kind for free agents, any other `result`
value, and any populated trade record at all.

### The unrecognized bucket — a stopgap, not a finished design

`classifyTransactions` splits each gameweek's batch three ways: accepted
claims, denied claims, and everything else. The first two are formatted for
the group, denied under a "Missed out" heading — missing out is half the fun.
One line per claim, not merged per manager, so a manager who claimed twice
gets two lines. The message ends with the free-agency deadline in UK local
time.

Each line is `II | Out → In` — initials, a pipe, the player leaving, an arrow,
the player arriving. See **Why the waiver message is plain lines** below for
why it is not a table.

Claims are sorted by the record's `index`, which is CONFIRMED to be the order
the waivers were actually processed in (12/12 against the league's own GW1
results table). The payload itself arrives grouped by manager, so without the
sort the order means nothing. `priority` is the waiver round — everyone's
first claim, then their second — which is why order carries the story: a
manager's later claim fails on a player their own earlier claim already took.
**Everything else is never formatted** — it goes to Harry as a raw-payload
alert, once, and is then marked handled.

A `kind: "w"` record missing `entry`, `element_in` or `element_out` counts as
unrecognized whatever its `result`: a variant nobody has seen is not worth
rendering with a hole in it.

**This is a stopgap pending confirmation of the remaining kind/result
values.** When they're confirmed, add the real handling in `src/draft.js` and
the bucket shrinks — that is exactly how `result: "do"` got implemented: the
bucket alerted on three real records, they were cross-checked against the
league's results table, and only then were they parsed — and again for `"di"`
on the GW2 batch. Do not instead invent field names to make the bucket empty.

| Message | Fires | Guard in `state.json` | Status |
|---|---|---|---|
| Waiver results | window opens ~1h after the waiver deadline, stays open 22h | `lastWaiverGw` | **kind `w`, results `a`, `do` and `di` parsed for real**; anything else alerts |
| Free-agency results | window opens at the gameweek deadline, stays open 12h | `lastFreeAgencyGw` | no confirmed shape — empty case only, anything else alerts |
| Trade detection | every hourly tick, no window | `announcedTradeIds` | no confirmed shape — silent when quiet, new trade alerts |

### Alert once, don't throw hourly

Earlier versions *threw* on an unrecognized payload, so the workflow's failure
alert fired. On an hourly cron that repeats every hour until someone fixes it.
Now a single alert goes out and the record is marked handled, keyed by the
record's own `id` in `state.unrecognizedTransactionsAlerted`.

Keyed by id, deliberately — **not** a boolean or a gameweek number. A later
payload containing a genuinely *different* unknown shape must still get
through; suppressing that would be the exact silent-wrongness this project
exists to avoid. Same array-of-ids shape and same reasoning as
`announcedTradeIds`, and the same documented exception to the "state.json
holds only raw points" rule (it records a side effect — a message sent — not a
derived value).

The id guard is load-bearing rather than redundant: the free-agency window
re-reads the *same* `/transactions` payload the waiver window already saw 24h
earlier, so without it the same unknown record would alert twice.

An id-less record can't be marked handled, so it re-alerts each tick. That's
correct — it's unsuppressable until the real identifier field is known.

### When the group hears nothing

If a gameweek's only transaction records are unrecognized, the waiver message
is **not** sent at all. "No waivers processed this week" would be a claim we
can't support — waivers may well have happened in a shape we can't read.
Silence plus an alert to Harry is honest; a confident "nothing happened" isn't.

Free agency arrives on the *same* `/transactions` endpoint as waivers.
Confirmed waiver records are skipped there (the waiver message already
reported them); anything else for that gameweek goes to the bucket. Its "no
free-agency moves this week" line therefore currently means "nothing we
recognise", and only becomes fully trustworthy once the remaining kinds are
confirmed.

**Known limitation:** each gameweek gets exactly two looks at its transactions
— the waiver window and the deadline window. An unknown record appearing after
both have passed won't be noticed for that gameweek.

### Endpoints (`config.endpoints`)

The two confirmed URLs live in `config.json`:

```json
"endpoints": {
  "transactions": "https://draft.premierleague.com/api/draft/league/812/transactions",
  "trades": "https://draft.premierleague.com/api/draft/league/812/trades"
}
```

Note these embed the league id a **second** time, alongside `leagueId`. At
season rollover both must change together or the tool quietly polls last
season's league and reports "no waivers" forever. `validateEndpoints` throws
at startup if either URL doesn't contain the configured `leagueId`.

### Waiver deadline maths (`src/deadlines.js`)

Pure, no I/O, no clock reads — `now` is always passed in, so every branch is
testable. This league's waiver deadline is **the gameweek deadline minus 24
hours**, using `events[].deadline_time` from `bootstrap-static` (a
**confirmed** field; GW1 = `2026-08-21T17:30:00Z`, so GW1 waivers are
`2026-08-20T17:30:00Z`).

`gameweekInWaiverWindow` / `gameweekInDeadlineWindow` scan *every* event
rather than trusting `current_event`, whose meaning between gameweeks is
ambiguous (it can still point at the just-finished week) — picking the wrong
one would tag a message with the wrong gameweek number. Deadlines aren't
ambiguous.

#### The windows are hours wide on purpose — never narrow them

The waiver window is `[waiverDeadline + 1h, +23h)` and the free-agency window
is `[deadline, +12h)` (`WAIVER_WINDOW_HOURS` / `FREE_AGENCY_WINDOW_HOURS`).
Both were 2h until GW2 2026/27, when the GW2 waiver message was **silently
lost**: GitHub's scheduler drifted until consecutive runs were 2h40m, then
5h13m, then **10h41m** apart — no failure, no error, nothing changed in this
repo — and the 2h window fell entirely inside a gap.

**The cron interval is not a guarantee.** GitHub documents that `schedule`
"can be delayed during periods of high load", and gives no upper bound. The
workflow now fires at minute 23 rather than 0 to sit outside the on-the-hour
stampede, but that only improves the odds; the width of these windows is the
actual safety net.

Widening is free, and that is a property of the design rather than luck: the
windows only answer "is it roughly time yet", while `lastWaiverGw` /
`lastFreeAgencyGw` answer "have we already sent". So a wider window can only
ever turn a *missed* message into a *late* one — never into a duplicate. A
late waiver message is still true (it reports waivers that have processed and
points at a deadline that hasn't passed); a missing one is a hole nobody
notices until the group asks.

The waiver window deliberately closes 1h *before* the gameweek deadline so it
can never overlap the free-agency window that opens at it. Tests assert both
that the two never claim the same moment, and that a run every 11h still lands
in each window whatever the phase — that second pair fails if either width is
put back to 2h.

⚠️ Only the `deadline_time` *field* is confirmed. Whether `bootstrap-static`
returns `events` as a bare array or wrapped as `events.data` is not, so
`getBootstrap` unwraps both (for `events` and `elements` alike) and throws on
anything else.

### Trade detection — the documented exception to the state.json rule

`state.announcedTradeIds` is an array of trade ids already announced. **This
is a deliberate exception to "state.json holds only raw points and nothing
derived", and the only one of its kind.**

Why it has to be stored rather than recomputed: everything else derived in
this project hangs off a clean per-gameweek checkpoint — a gameweek finishes,
scores settle, fines are recomputed from raw points. Trades don't work like
that. They complete whenever two managers happen to agree, at arbitrary times,
with no gameweek boundary to anchor to. There is no "recompute from raw
points" that can tell you whether you already told the group about trade #42 —
the only source of that fact is having recorded it. So it's recorded.

It is still *not* a derived value being cached: it's a record of an external
side effect (a message sent), which is exactly the same category as
`lastReportedGw`. Nothing about fines, balances or tables reads it.

A new trade is alerted on once (raw records, to Harry, never formatted for the
group) and its id is then added to `announcedTradeIds` so the hourly cron
doesn't repeat it. A trade record with no `id` can't be recorded, so it
re-alerts every tick until the real identifier field is confirmed.

## Layout

- `index.js` — orchestrator. One hourly cron, three independent jobs, each
  with its own guards: `runGameweekReport` (scores) and `runDraftTasks`
  (waivers, free agency, trades). The gameweek report's early exits can't
  suppress the draft tasks, and vice versa.
- `src/fpl.js` — Draft API calls
- `src/pickle.js` — pure logic, no I/O. Easiest place to test changes.
- `src/deadlines.js` — pure deadline/window maths, no I/O, no clock reads
- `src/draft.js` — waiver/free-agency/trade parsing, pure. Only the confirmed
  transaction shape is formatted; anything else is bucketed for a one-off
  alert — see above.
- `src/message.js` — weekly message formatting, plus the shared
  `managerName`/`managerInitials` identifier helpers
- `src/telegram.js` — Telegram delivery with retries (injected fetch/sleep, so
  testable offline). See **Telegram send retries** below.
- `src/ledger.js` — CSV formatting for `ledger.csv`, pure, no I/O
- `config.json` — league ID, endpoints, pickle history, display names, MOTM
  month ranges
- `state.json` — written by the bot each week, committed back
- `ledger.csv` — row-per-manager-per-gameweek fine ledger for manually
  checking the maths (points, pickle's score, fined Y/N, running balance).
  Recomputed from scratch from `state.json` on every run, same as everything
  else derived — never hand-edit it, edits are overwritten next run.

## Known-unverified

`src/fpl.js` has `VERIFY:` comments on field names guessed against an
undocumented API. If data looks wrong, check those first. When you confirm or
correct one, update the comment.

Confirmed so far:

- `/game` returns exactly six fields: `current_event`,
  `current_event_finished`, `next_event`, `processing_status`,
  `trades_time_for_approval`, `waivers_processed`.
- `standings[].event_total` and `.total` — checked against all nine managers'
  real GW1 scores.
- `bootstrap-static` wraps **both** `events` and `elements` as `.data`; they
  are *never* bare arrays. `getBootstrap`'s unwrap is load-bearing, not
  defensive.
- `events[].deadline_time` (GW1 = `2026-08-21T17:30:00Z`) and
  `elements[].web_name` (id 1 = "Raya").
- The transactions/trades endpoints exist and return `{transactions: []}` /
  `{trades: []}`.

Still unconfirmed: the shape of a *populated* trade record (hence the
scaffolding above), the remaining transaction kind/result values, and
`/entry/{id}/history`, which has never been called against the live API.

### `finished` lags the final whistle — by design, not a bug

The weekly report's guard is `game.finished === false`, i.e. `/game`'s
`current_event_finished`. That flips only once **bonus points are confirmed**,
which is hours after the last fixture ends.

CONFIRMED, GW1 2026/27: with all ten fixtures played out, every one of them
read `finished: false, finished_provisional: true`, `current_event_finished`
was still `false`, and `standings[].event_total` was *already* populated with
live provisional-bonus scores. The bot correctly stayed silent through every
hourly tick in between.

Waiting is the right behaviour: sending on provisional scores would put a
number in the group chat that bonus can still move, and `lastReportedGw` would
then suppress the corrected version — a wrong-but-plausible message. `--force`
is the deliberate override if it is ever genuinely stuck.

**Don't reach for `finished_provisional` on the event object.** A draft
`events[]` entry is slim — `average_entry_score`, `deadline_time`, `id`,
`name`, `finished`, `highest_scoring_entry`, `trades_time`, `waivers_time` —
with no `finished_provisional` and no `data_checked`. Those are per-*fixture*
fields on `/event/{gw}/fixtures` (`/fixtures` alone 404s). The `fixtures` key
on `bootstrap-static` is neither a bare array nor `.data` and is unused.

Two different IDs exist in the league payload: `league_entries[].id`
(used by `standings[]`) and `league_entries[].entry_id` (used by `/entry/`
endpoints). Everything keys on `entry_id`. Mixing them up is the most likely
source of a subtle bug.

## Message format

Uses WhatsApp markup (`*bold*`). The Telegram send deliberately sets **no**
`parse_mode`, so asterisks arrive literally and render as bold when pasted into
WhatsApp. Don't "fix" this by adding Markdown parse mode.

**No message uses a monospace block any more, and none should.** See below.

### Why nothing is a table

The Telegram send sets **no `parse_mode`** (see above), so a ``` block arrives
in Telegram as three literal backticks and the text renders in Telegram's
proportional font. Column padding therefore does nothing there — it only takes
effect once the message is pasted into WhatsApp. Aligned tables were tried in
both messages and repeatedly came apart on a phone for exactly this reason;
widening or narrowing the columns could never have fixed it.

Two habits replace them, and both hold their shape unaided:

- **Uniform-width identifiers.** Every manager's initials are exactly two
  characters, so the waiver line `II | Out → In` lines up in either client
  with no padding. A literal pipe rather than a tab, because a tab's rendered
  width is up to the client.
- **Numbers first.** Every ranked line in the weekly message is
  `N. points - manager`. Points are far more often the same width as each
  other than names are, so the ranking reads straight down without padding.

If a table is ever genuinely needed, note the trap that bit us: `.length`
counts UTF-16 code units, so a decomposed name like "Horníček" measures 10
while it displays as 8 — pad on that and every other row in the column goes
out of line. Normalise to NFC before measuring.

### Why the waiver message is plain lines, not a table

The Telegram send sets **no `parse_mode`** (see above), so a ``` block arrives
in Telegram as three literal backticks and the text renders in Telegram's
proportional font. Column padding therefore does nothing there — it only takes
effect once the message is pasted into WhatsApp. An aligned waiver table was
tried and repeatedly came apart on a phone for exactly this reason; widening
or narrowing the columns could never have fixed it.

The `II | Out → In` line needs no padding at all: every manager's initials are
exactly two characters, so the lines hold their shape in either client. A
literal pipe rather than a tab, because a tab's rendered width is up to the
client.

Club codes were tried too — `Hall (NEW) → Konsa (AVL)` — and removed. They
read well in Telegram but pushed the longest line from 25 to 39 characters,
which wraps in WhatsApp, and WhatsApp is where the group actually reads it.
bootstrap-static carries them if that tradeoff is ever worth revisiting:
`teams[]` is a bare array of 20, each `{ code, id, name, pulse_id,
short_name }`, joined via `elements[].team`; every `short_name` is three
letters.

Times shown to the group are UK local via `formatUkDeadline`
(`Intl` + `Europe/London`), so they track BST/GMT rather than reading an hour
early for most of the season.

## Testing

`npm test` runs `node --test test/*.test.js` — node's built-in runner, no
framework, no install step. `node index.js --dry-run` fetches and prints
without writing state or sending, and `npm run preview` renders the weekly
message from invented data with no network at all.

For logic changes, prefer the pure modules (`src/pickle.js`,
`src/deadlines.js`, `src/draft.js`) — they need no network and no fixtures
beyond plain objects. To exercise `index.js`'s wiring without network, stub
`globalThis.fetch` in a throwaway script and dynamic-`import()` it with
`--dry-run`; that's how the hourly-tick paths (waiver window open, confirmed
claim rendered, unrecognized record alerted exactly once) were verified.

Off-season note: the Draft API returns no current gameweek outside the season,
so a dry run shows no weekly message. The draft tasks still run — deliberately.
A season's first waiver deadline falls 24h before GW1's deadline, while
`current_event` is still null, so skipping them when there's no current
gameweek would make the opening waiver message of every season unsendable.
`runDraftTasks` never reads `current_event`; it resolves its own gameweek from
the deadline list, which is unambiguous year-round.

## Telegram send retries

`sendToTelegram` retries transient failures: a thrown error (timeout, reset),
HTTP 429 and HTTP 5xx, up to 4 attempts with 2s/4s/8s backoff and a 15s
per-request timeout. A 429's `retry_after` is honoured, capped at 30s. Any other
4xx is **not** retried — a bad token or chat id fails identically every time,
and retrying would only delay the loud failure this project wants. If every
attempt fails it still throws, so the workflow's failure alert still fires.

Why: on 4 Dec 2026 one `fetch failed (ETIMEDOUT)` to Telegram failed the whole
run. The GW13 summary was built correctly, but the state commit was skipped and
the report only went out ~7.5h later, when a later run fired. Given how late
GitHub's scheduler fires, one blip should cost seconds, not a run.

Accepted tradeoff: a request that times out *after* Telegram accepted it can be
delivered twice (sendMessage has no idempotency key). The failure actually seen
was a connect timeout, where nothing was sent, and a duplicate in Harry's own
chat is cheaper than a missing report.

## Failure philosophy

The script **throws** on suspicious data — wrong manager count, non-numeric
points, everyone on zero, pickle not in the league, `motmMonths` with a gap,
overlap, or that doesn't cover exactly GW1–38, endpoint URLs that don't match
`leagueId`, and an unparseable `deadline_time`. A crash sends a Telegram
alert; a wrong-but-plausible message doesn't. Prefer loud failure over a
graceful fallback that hides a broken API.

The one deliberate exception is an unrecognized transaction/trade record.
That alerts once and marks itself handled rather than throwing, because on an
hourly cron a throw repeats every hour forever. It is still never formatted
for the group — see the waivers section above.

## Season rollover

Entry IDs change every season. Each August: archive `state.json`, reset it
(including `lastWaiverGw`, `lastFreeAgencyGw`, `announcedTradeIds` and
`unrecognizedTransactionsAlerted`), set
the new `leagueId` and `expectedManagers`, update **both** URLs in
`config.endpoints` to the new league id (`validateEndpoints` throws if they
still point at the old one), start a fresh
`pickle.history` with one entry at `fromGw: 1` for the new season's pickle,
refresh `config.managers` with the new season's real `entryId`s (`teamName`/
`managerName`/`initials` for people already in the league can usually carry
over unchanged), and replace `motmMonths` with that season's real
month/gameweek ranges taken from the fixture list (`validateMotmMonths` will
refuse to run if the new ranges don't cover exactly GW1–38 with no gaps or
overlaps).
