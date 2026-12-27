# Favourite Carry Weekly — near-certain favourite carry, bought once and held

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/Bounty-Hunter99/favourite-carry-weekly/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/Bounty-Hunter99/favourite-carry-weekly/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Entry for the make.fun bounty
[Race a live prediction market bot on predicted.gg for a week](https://make.fun/bounty/predicted-predictions-week-01),
trading live as **Favourite Carry Weekly** on predicted.gg.

**One concept: carry the near-certain favourite, then do nothing.**
The score is annualized MPPM at gamma = 10 over eight UTC calendar-day
splits, which punishes a bad day far more than it rewards a lucky one.
The venue fee on a prediction fill is `5% * p * (1-p)` per share —
about 1% of notional at p = 0.80, but only about 0.2% at p = 0.96 —
so churn in mid-priced contracts bleeds fees, while a near-certain
favourite is cheap to enter and drifts mechanically toward $1 as its
end date approaches.

## How it trades

- **Universe, picked once.** The most-traded open Polymarket
  favourite-side contracts that predicted.gg lists, mid price
  0.93–0.985, spread at most 0.02, 24h volume at least $8k, ending
  2026-12-31 to 2027-04-30 so theta accrues inside the race window,
  with a book deep enough to fill a per-name order within 0.6c of the
  ask. At most 2 names per theme cluster (Cuba, Bitcoin, Middle East,
  …), so one headline cannot flip the whole book. Soonest end first.
- **Sizing.** 14 names × 1.5% of equity, 21% total exposure cap, one
  market buy per name. No rebalancing, no averaging down, no new
  names once the book is on; a refused initial order is replaced from
  the reserve list, and only before 2027-01-01T12:00Z.
- **Exits.** A name is sold only to lock a near-settlement mark
  (mid ≥ 0.995) or to cap a breakdown (mid ≤ 0.85). Positions open
  at the deadline are held for their mark instead of paying spread
  plus fee to close. If equity falls 1.5% from the $100k start, no
  further buys are placed.
- **Attribution and restart safety.** Every race order carries
  `client_order_id = mf1.<commit8>.<n>`; the counter, candidate list
  and bought/sold sets persist before each order is sent, so a
  restart never reuses an id or buys a name twice.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind-by-receipt proof linking this entry to the
  fresh predicted.gg agent (resting far-below-touch limit order).
- `node/bot.mjs` — the live trading bot (Node 22, standard library only).
- `node/bind.mjs` — the bind-by-receipt helper that produced
  `PREDICTED.json`.

## Run it

```sh
cd node
CT_API_KEY=<redacted>
RACE_COMMIT8=<first 8 hex of the submitted commit> node bot.mjs
```

Keys live only in the local environment, never in this repository. The
grading sandbox runs offline with no secrets; it only reads
`PREDICTED.json`.

MIT licensed; see `LICENSE`.
