use aiken/collection/list
use aiken/interval
use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId, lovelace_of}
use cardano/transaction.{
  Input, Output, OutputReference, Transaction, placeholder,
}
use helpers.{
  mock_output_reference, test_settings_policy, test_settings_token_name,
  with_settings,
}
use protocol_settings

// Amanah — milestone escrow.
//
// One UTxO per milestone, locked at this script with an immutable datum.
// The buyer funds exactly `amount` lovelace. Three mutually exclusive
// time windows decide who may take it:
//
//   Approve           buyer signs, tx validity ends by `approval_deadline`
//                     -> seller is paid exactly `amount`.
//   ClaimAfterSilence seller signs, tx validity inside the grace window
//                     (`approval_deadline` .. `claim_grace_end`)
//                     -> seller is paid exactly `amount`.
//                     This is the "buyer went silent" path: work was
//                     delivered, the buyer neither approved nor acted.
//   Refund            buyer signs, tx validity starts at/after
//                     `claim_grace_end` -> buyer gets exactly `amount` back.
//
// Safety properties enforced here:
//   - exactly one input from this script per transaction, so one payout
//     output can never satisfy two escrows (double-satisfaction);
//   - the escrow UTxO holds exactly `amount` lovelace and nothing else is
//     promised: the payout output pays exactly `amount` to the payee's
//     payment credential;
//   - the required party must be in `extra_signatories`;
//   - the contracts-library Settings pause flag blocks payouts to the
//     seller (Approve / ClaimAfterSilence) but never blocks Refund, so a
//     paused protocol can always return funds to buyers.
//
// Times are POSIX milliseconds, matching Cardano validity ranges.

/// Immutable escrow terms, fixed when the buyer locks the milestone.
pub type EscrowDatum {
  /// Payment key hash of the buyer (funds the escrow, approves, refunds).
  buyer: ByteArray,
  /// Payment key hash of the seller (paid on approve / claim).
  seller: ByteArray,
  /// Opaque milestone identifier chosen by the parties (e.g. a hash of
  /// the milestone description). Not interpreted by the validator.
  milestone_id: ByteArray,
  /// Escrowed amount in lovelace. The UTxO must hold exactly this much.
  amount: Int,
  /// End of the approval window (POSIX ms).
  approval_deadline: Int,
  /// End of the seller's claim-after-silence grace window (POSIX ms).
  /// Must be after `approval_deadline` for the claim path to exist.
  claim_grace_end: Int,
}

pub type EscrowAction {
  Approve
  ClaimAfterSilence
  Refund
}

validator escrow(settings_policy: PolicyId, settings_token_name: AssetName) {
  spend(
    datum: Option<EscrowDatum>,
    redeemer: EscrowAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    let EscrowDatum {
      buyer,
      seller,
      amount,
      approval_deadline,
      claim_grace_end,
      ..
    } = datum
    let Transaction {
      inputs,
      outputs,
      extra_signatories,
      validity_range,
      ..
    } = tx

    // The escrow UTxO being spent, and the script credential guarding it.
    expect Some(own_input) =
      list.find(inputs, fn(input) { input.output_reference == own_ref })
    let own_credential = own_input.output.address.payment_credential

    // Exactly one input from this script: kills double-satisfaction.
    let script_inputs =
      list.filter(
        inputs,
        fn(input) { input.output.address.payment_credential == own_credential },
      )
    expect [ _ ] = script_inputs

    // The UTxO holds exactly the escrowed amount.
    expect lovelace_of(own_input.output.value) == amount
    expect amount > 0

    // Settings pause gate (contracts-library). Refund stays open.
    let settings =
      protocol_settings.read(tx, settings_policy, settings_token_name)

    let signed_by = fn(key_hash: ByteArray) {
      list.has(extra_signatories, key_hash)
    }
    let pays_exactly = fn(payee: ByteArray) {
      list.any(
        outputs,
        fn(output: Output) {
          output.address.payment_credential == Credential.VerificationKey(
            payee,
          ) && lovelace_of(output.value) == amount
        },
      )
    }

    when redeemer is {
      Approve ->
        and {
          !settings.pause_protocol,
          signed_by(buyer),
          pays_exactly(seller),
          // Whole validity range ends by the approval deadline.
          interval.is_entirely_before(validity_range, approval_deadline + 1),
        }
      ClaimAfterSilence ->
        and {
          !settings.pause_protocol,
          signed_by(seller),
          pays_exactly(seller),
          // Whole validity range inside the grace window.
          interval.includes(
            interval.between(approval_deadline, claim_grace_end),
            validity_range,
          ),
        }
      Refund ->
        and {
          signed_by(buyer),
          pays_exactly(buyer),
          // Whole validity range starts at/after the grace end.
          interval.is_entirely_after(validity_range, claim_grace_end - 1),
        }
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const test_buyer = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const test_seller = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const test_amount = 5_000_000

const test_deadline = 1_800_000_000_000

const test_grace_end = 1_800_604_800_000

fn test_datum() -> EscrowDatum {
  EscrowDatum {
    buyer: test_buyer,
    seller: test_seller,
    milestone_id: "milestone-1",
    amount: test_amount,
    approval_deadline: test_deadline,
    claim_grace_end: test_grace_end,
  }
}

fn escrow_input(index: Int) -> Input {
  Input {
    output_reference: mock_output_reference(index),
    output: Output {
      address: address.from_script(
        #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      ),
      value: assets.from_lovelace(test_amount),
      datum: transaction.InlineDatum(test_datum()),
      reference_script: None,
    },
  }
}

fn payout_output(payee: ByteArray, lovelace: Int) -> Output {
  Output {
    address: address.from_verification_key(payee),
    value: assets.from_lovelace(lovelace),
    datum: transaction.NoDatum,
    reference_script: None,
  }
}

fn escrow_tx(
  signer: ByteArray,
  payee: ByteArray,
  lovelace: Int,
  validity: interval.Interval,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [escrow_input(0)],
    outputs: [payout_output(payee, lovelace)],
    extra_signatories: [signer],
    validity_range: validity,
  }
}

fn run_escrow(action: EscrowAction, tx: Transaction) -> Bool {
  escrow.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(test_datum()),
    action,
    mock_output_reference(0),
    tx,
  )
}

test approve_before_deadline_pays_seller() {
  let tx =
    escrow_tx(
      test_buyer,
      test_seller,
      test_amount,
      interval.before(test_deadline),
    )
      |> with_settings(False)
  run_escrow(Approve, tx)
}

test approve_after_deadline_fails() fail {
  let tx =
    escrow_tx(
      test_buyer,
      test_seller,
      test_amount,
      interval.after(test_deadline + 1),
    )
      |> with_settings(False)
  run_escrow(Approve, tx)
}

test approve_by_seller_fails() fail {
  let tx =
    escrow_tx(
      test_seller,
      test_seller,
      test_amount,
      interval.before(test_deadline),
    )
      |> with_settings(False)
  run_escrow(Approve, tx)
}

test approve_wrong_amount_fails() fail {
  let tx =
    escrow_tx(
      test_buyer,
      test_seller,
      test_amount - 1,
      interval.before(test_deadline),
    )
      |> with_settings(False)
  run_escrow(Approve, tx)
}

test approve_while_paused_fails() fail {
  let tx =
    escrow_tx(
      test_buyer,
      test_seller,
      test_amount,
      interval.before(test_deadline),
    )
      |> with_settings(True)
  run_escrow(Approve, tx)
}

test claim_in_grace_window_pays_seller() {
  let tx =
    escrow_tx(
      test_seller,
      test_seller,
      test_amount,
      interval.between(test_deadline, test_grace_end),
    )
      |> with_settings(False)
  run_escrow(ClaimAfterSilence, tx)
}

test claim_before_deadline_fails() fail {
  let tx =
    escrow_tx(
      test_seller,
      test_seller,
      test_amount,
      interval.before(test_deadline),
    )
      |> with_settings(False)
  run_escrow(ClaimAfterSilence, tx)
}

test claim_after_grace_end_fails() fail {
  let tx =
    escrow_tx(
      test_seller,
      test_seller,
      test_amount,
      interval.after(test_grace_end + 1),
    )
      |> with_settings(False)
  run_escrow(ClaimAfterSilence, tx)
}

test refund_after_grace_end_pays_buyer() {
  let tx =
    escrow_tx(
      test_buyer,
      test_buyer,
      test_amount,
      interval.after(test_grace_end),
    )
      |> with_settings(False)
  run_escrow(Refund, tx)
}

test refund_while_paused_still_works() {
  let tx =
    escrow_tx(
      test_buyer,
      test_buyer,
      test_amount,
      interval.after(test_grace_end),
    )
      |> with_settings(True)
  run_escrow(Refund, tx)
}

test refund_during_grace_fails() fail {
  let tx =
    escrow_tx(
      test_buyer,
      test_buyer,
      test_amount,
      interval.between(test_deadline, test_grace_end),
    )
      |> with_settings(False)
  run_escrow(Refund, tx)
}

test two_script_inputs_fail() fail {
  let base =
    escrow_tx(
      test_buyer,
      test_seller,
      test_amount,
      interval.before(test_deadline),
    )
  let tx =
    Transaction { ..base, inputs: [escrow_input(0), escrow_input(1)] }
      |> with_settings(False)
  run_escrow(Approve, tx)
}

test missing_settings_reference_fails() fail {
  let tx =
    escrow_tx(
      test_buyer,
      test_seller,
      test_amount,
      interval.before(test_deadline),
    )
  run_escrow(Approve, tx)
}
