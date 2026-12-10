# Amanah — milestone escrow specification

Amanah is a milestone escrow for freelance and grant work on Cardano.
A buyer locks payment for one milestone; the seller is paid when the buyer
approves, or automatically becomes able to claim if the buyer goes silent;
if neither happens, the buyer can refund after a grace window. No arbiter,
no custody by a third party: the validator enforces the timeline.

## Actors

- **Buyer** — funds the escrow, approves delivery, or refunds after the
  grace window.
- **Seller** — delivers the milestone work off-chain, claims after silence.
- **Protocol operator** — holds the contracts-library Settings auth key;
  can pause seller payouts in an emergency. Cannot move escrowed funds,
  and cannot block refunds.

## On-chain

One UTxO per milestone at the `escrow` script address, holding exactly
`amount` lovelace and an inline datum:

```
EscrowDatum {
  buyer: ByteArray            -- payment key hash
  seller: ByteArray           -- payment key hash
  milestone_id: ByteArray     -- opaque id chosen by the parties
  amount: Int                 -- lovelace, exactly the UTxO value
  approval_deadline: Int      -- POSIX ms
  claim_grace_end: Int        -- POSIX ms, after approval_deadline
}
```

The validator is parameterised by the Settings instance
(`settings_policy`, `settings_token_name`) from contracts-library.

### Transactions

| Action | Signer | Validity range | Payout | Paused? |
| --- | --- | --- | --- | --- |
| Lock | buyer (payer) | any | — (creates the UTxO) | allowed |
| Approve | buyer | ends by `approval_deadline` | `amount` to seller | blocked |
| ClaimAfterSilence | seller | inside `approval_deadline .. claim_grace_end` | `amount` to seller | blocked |
| Refund | buyer | starts at/after `claim_grace_end` | `amount` to buyer | allowed |

### Invariants

1. Exactly one input from the escrow script per transaction — one payout
   output can never satisfy two escrows (double-satisfaction).
2. The escrow UTxO holds exactly `amount` lovelace; the payout output pays
   exactly `amount` to the payee's payment credential.
3. The acting party is in `extra_signatories` (required signer).
4. Time windows are checked against the transaction validity range, so
   the outcome is deterministic regardless of when the tx lands inside
   its range.
5. The Settings pause flag blocks Approve and ClaimAfterSilence, never
   Refund: a paused protocol can always return funds to buyers.
6. The Settings UTxO must be a reference input; a missing or malformed
   settings datum fails the spend.

## Off-chain

MeshJS bindings (`off-chain/`) build the four transactions against the
bundled blueprint: `lock`, `approve`, `claim`, `refund`, plus Settings
administration (`settings-init`, `pause`, `unpause`). The frontend
(`frontend/`) connects a CIP-30 wallet, shows each escrow's timeline
window (approval / grace / refundable) from the datum, and submits the
same transactions against preprod with a provider key supplied by the
person running it.

## Out of scope (MVP cuts)

Arbiter/dispute resolution, native-token escrows, fees, batching multiple
milestones in one transaction, and indexing beyond provider queries.
