# Stake credits on a Moment being verified

> Status: design, owner-approved approach 2026-11-28. Builds on v3.6 credits (`functions/src/credits.ts`) and the
> v4 seal (`trySeal` in `functions/src/index.ts`).

## Intent

A commitment device. Before recording, the owner can put credits on the line: "I will actually do what I said."
If Verified seals the Moment, the stake comes back. If it is rejected, the stake is burned. Loss aversion gives a
reason to follow through instead of abandoning or faking the attempt.

## Goals

- Owner picks an optional stake before recording; it is held server-side for the life of the Moment.
- First seal settles it: `sealed` → returned in full, `rejected` → burned.
- Visible everywhere the Moment is: "Staked 5" while pending, "5 returned" / "5 burned" once settled, on the owner's
  card, the detail screen and the public feed card (social stakes are part of the point).
- Web, iOS and Android.
- README explains it (Business model + How it works).

## Non-goals

- No bonus on success. Staking never mints credits (rules out farming easy intents).
- Burned credits go nowhere: no pot, charity, witness or friend payout.
- No staking for guests (no server balance) or when the server Moment can't be reached at record start.
- No auto-settle for Moments that never reach a seal (abandoned recording, stuck pipeline). They stay held until
  seal or delete. Revisit if it shows up in practice.
- No adding or raising a stake after it is placed; no cancelling it.

## Anti-goals (failure even if it works)

- A paid ladder module that flips `rejected` → `sealed` must **not** refund a burned stake. You cannot pay your way
  out; the stake is about the attempt, judged once.
- Deleting a Moment must not be an escape hatch: delete before seal = burned.
- A client must never be able to write or alter a stake or the held balance.

## Approaches considered

1. **Callable places, seal settles (picked).** `placeStake` moves credits `balance → held` in one transaction and
   writes a server-only `moments/{id}.stake`. `trySeal` settles in the same transaction that writes the seal.
   Instant yes/no for the user, reuses credits + ledger, unforgeable.
2. **Client writes a stake request, trigger debits.** No new callable, but the debit is async: the stake can fail
   after recording started and the user learns late; racy.
3. **Separate `stakes/` collection + scheduled settler.** Clean on paper, but a second source of truth beside the
   seal and more moving parts than a hackathon build needs.

## Design

### Config (`shared/ladder.json`)

`stake: { options: [1, 3, 5, 10], max: 25 }`. Clients show `options` filtered to `≤ balance`; server enforces
`1 ≤ amount ≤ max`, integer. (Builder's call: exact numbers.)

### Data

- `credits/{uid}`: add `held: number` (default 0). `balance` stays the **spendable** amount; `held` is not spendable.
  `withGrant` reads `held` (default 0).
- `moments/{id}.stake` (server-only, rules: clients may never create/modify it):
  `{ amount, status: "held"|"returned"|"burned", placedAt, settledAt: null|ts, settledBy: null|"seal"|"delete" }`.
- `feed/{id}.stake`: `{ amount, status }` copied on seal (and on any re-seal, like other copied fields).
- Ledger kinds added: `stake_hold` (delta −amount), `stake_return` (+amount), `stake_burn` (delta 0, records the
  loss; `balanceAfter` unchanged). Ledger ids deterministic per Moment (`stake_hold_{momentId}`, etc.) so retries
  are idempotent.

### `placeStake({ momentId, amount })` (onCall)

Errors use the existing `fail()` shape.
- Auth required; anonymous → `unauthenticated/sign_in`.
- Transaction: read moment, credits.
  - moment missing → `not-found/moment_missing` (client retries briefly while the vault sync lands).
  - not owner → `permission-denied`.
  - `status != "recording"` → `failed-precondition/not_recording`.
  - `stake` already present → `failed-precondition/already_staked` (if same amount, return it as success:
    idempotent retry).
  - bad amount → `invalid-argument/bad_amount`.
  - `balance < amount` → `resource-exhausted/insufficient_credits` with `{ balance, amount }`.
  - Write: credits `balance -= amount, held += amount` (grant-on-first-use as `writeCredits` does), ledger
    `stake_hold`, `moment.stake = { amount, status: "held", placedAt }`.
- Returns `{ amount, balance, held }`.

### Settlement on seal (`trySeal`)

Inside the existing transaction, after computing `status`: if `m.stake?.status === "held"`, also read
`credits/{ownerUid}` (read must come before writes — move it up with the other reads) and:
- `sealed`: `held -= amount, balance += amount`, ledger `stake_return`, `stake.status = "returned"`.
- `rejected`: `held -= amount`, ledger `stake_burn`, `stake.status = "burned"`.
- `settledBy: "seal"`. Copy `{amount, status}` into the feed doc.

Ladder re-seals (`recordV4`, v3 path) never touch `stake`.

### Settlement on delete (`onMomentDeleted`)

If `before.stake?.status === "held"`: transaction on `credits/{ownerUid}`: `held -= amount`, ledger `stake_burn`
with reason "Moment deleted before its seal". Idempotent via the deterministic ledger id (skip if it exists).

### Rules (`firestore.rules`)

- `moments/{id}`: `stake` joins `seal`/`bar`/`verification` as server-only (absent on create, never in
  `affectedKeys()` of a client update). The vault's re-create path must not send it (it isn't in the journal, so it
  won't).
- `credits/*` already client read-only; `held` rides along.

### Clients (web, iOS, Android)

- **Pre-record**: a "Stake credits?" row on the screen where the intention is confirmed before recording. Chips
  `None · 1 · 3 · 5 · 10` (only those ≤ balance), default None. One line of copy: "Get it back if it's verified.
  Lose it if not." Hidden for guests.
- **Placing**: after the moment create reaches the server (the same point the app already knows the doc exists, or a
  short retry on `moment_missing`), call `placeStake`. On failure, recording continues unstaked and a toast says why
  ("Stake not placed: you have 2 credits"). Never block recording on it.
- **Display**: `stake` chip on Moment card, detail and feed card: `Staked 5` (held), `+5 returned` (returned),
  `5 burned` (burned). The Me/credits view shows `held` beside the balance ("12 credits · 5 on the line").
- Types: add `stake` to each platform's Moment/Feed model and `held` to credits.

### Docs

- `docs/ARCHITECTURE.md`: new section v4.15 "Stakes" with the contract above (callable, fields, rules, settlement).
- `README.md`: a Business model bullet ("**Stakes**: put credits on your own Moment; back if verified, burned if
  not; never a bonus, so it can't be farmed") and one line in How it works.

### Tests

- `functions/test`: placeStake (happy, insufficient, not recording, double stake / idempotent retry, anonymous),
  seal settle (sealed returns, rejected burns, re-seal after ladder doesn't refund), delete-before-seal burns,
  delete-after-seal no-op, rules test that a client can't write `stake`.
- Pure helpers (`hold`, `release`, `burn` on `CreditsDoc`) unit-tested in the style of existing credits tests.

## Left to the builder

- Exact stake option numbers and max.
- Exact visual placement/styling of chips, following each platform's existing ladder/credits components.
- Where in each client the "server doc exists" signal is hooked for calling `placeStake`.

## Calls made by Claude (owner can override)

- Settle at first seal; ladder rescue never refunds.
- Delete before seal burns.
- Stake shown publicly on the feed card.
- Signed-in + online at record start; failure to stake never blocks recording.
- Abandoned/stuck Moments keep the stake held (no auto-settle in v1).
