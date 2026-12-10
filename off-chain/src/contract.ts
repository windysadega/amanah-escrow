import {
  applyParamsToScript,
  BuiltTx,
  deserializeAddress,
  deserializeDatum,
  guard,
  IFetcher,
  ISubmitter,
  mConStr0,
  mConStr1,
  mConStr2,
  pubKeyAddress,
  networkConfig,
  NetworkInput,
  output,
  referenceInput,
  resolveScriptHash,
  serializeAddressObj,
  spend,
  stringToHex,
  TxBuilder,
  TxWallet,
  UTxO,
  validity,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic bindings for the Amanah milestone escrow, gated by
// the contracts-library Settings protocol (beta). No Node-only dependencies,
// so this is safe to import in a browser frontend as well as a backend. The
// on-chain blueprint is bundled at build time from ../blueprint/plutus.json
// (see scripts/bundle-blueprint.mjs).
//
// One UTxO per milestone holds exactly `amount` lovelace under an immutable
// datum. Approve (buyer, before the deadline) and ClaimAfterSilence (seller,
// inside the grace window) pay the seller; Refund (buyer, after the grace
// window) pays the buyer back. The Settings pause flag blocks seller payouts
// but never refunds. See spec/escrow.md.

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named.
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/**
 * The Settings instance the escrow is gated by: the settings NFT (policy id +
 * hex token name) and the address of the UTxO holding it. See `settingsRefFor`
 * in ./settings.ts.
 */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

/** Immutable escrow terms, as stored in the inline datum. */
export type EscrowDatum = {
  /** Buyer payment key hash (hex). */
  buyer: string;
  /** Seller payment key hash (hex). */
  seller: string;
  /** Opaque milestone identifier (hex bytes). */
  milestoneId: string;
  /** Escrowed lovelace; the UTxO holds exactly this much. */
  amount: bigint;
  /** End of the approval window, POSIX ms. */
  approvalDeadline: number;
  /** End of the claim-after-silence grace window, POSIX ms. */
  claimGraceEnd: number;
};

/** Which time window an escrow is in at `now` (POSIX ms). */
export type EscrowPhase = "approval" | "grace" | "refundable";

export function escrowPhase(datum: EscrowDatum, now: number): EscrowPhase {
  if (now < datum.approvalDeadline) return "approval";
  if (now < datum.claimGraceEnd) return "grace";
  return "refundable";
}

// Aiken prefixes validator titles with their module name, e.g.
// "escrow.escrow.spend". Match on the "<validator>.<purpose>" suffix so the
// lookup is independent of the module (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/** The escrow validator bundled at build time. Throws if none was bundled. */
export function getBundledEscrowValidator(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return findValidator(bundledBlueprint, "escrow.spend");
}

/**
 * Where the contracts read the chain and send transactions. Every Mesh
 * provider (BlockfrostProvider, KoiosProvider, YaciProvider, ...) is both.
 * Give a MeshWallet the same provider object: its UTxO reads are cached for
 * 10 s, and a submit clears that cache.
 */
export type EscrowProvider = IFetcher & ISubmitter;

/** The UTxO holding the settings NFT, or undefined if it isn't on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}

/** Encode escrow terms as the inline datum (`Constr 0 [..fields]`). */
export function escrowDatumData(datum: EscrowDatum) {
  return mConStr0([
    datum.buyer,
    datum.seller,
    datum.milestoneId,
    datum.amount,
    BigInt(datum.approvalDeadline),
    BigInt(datum.claimGraceEnd),
  ]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  bytes?: string;
  int?: number | bigint;
};

/** Decode an escrow UTxO's inline datum. Throws on any other shape. */
export function decodeEscrowDatum(datumCbor: string): EscrowDatum {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const fields = json.fields ?? [];
  const [buyer, seller, milestoneId, amount, deadline, graceEnd] = fields;
  if (
    Number(json.constructor) !== 0 ||
    fields.length !== 6 ||
    !buyer?.bytes ||
    !seller?.bytes ||
    milestoneId?.bytes === undefined ||
    amount?.int === undefined ||
    deadline?.int === undefined ||
    graceEnd?.int === undefined
  ) {
    throw new Error("Datum is not an EscrowDatum record");
  }
  return {
    buyer: buyer.bytes,
    seller: seller.bytes,
    milestoneId: milestoneId.bytes,
    amount: BigInt(amount.int),
    approvalDeadline: Number(deadline.int),
    claimGraceEnd: Number(graceEnd.int),
  };
}

/** The payment key hash behind an address. Throws for script addresses. */
export function paymentKeyHashOf(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`Address ${address} has no payment key`);
  return pubKeyHash;
}

export type EscrowContractInput = {
  /** Reads chain state (UTxOs, protocol parameters, cost models) and submits. */
  provider: EscrowProvider;
  /**
   * The network transactions are built for: "preview", "preprod", "mainnet",
   * or a devnet's `customNetwork(...)`. Every address is checked against it.
   */
  network: NetworkInput;
  /** The wallet that pays, gets the change, and signs. */
  wallet: TxWallet;
  /** The Settings instance that can pause seller payouts. */
  settings: SettingsRef;
};

export type LockEscrowInput = {
  /** Seller payment address (bech32). The buyer is the paying wallet. */
  sellerAddress: string;
  /** Milestone identifier text; stored as its UTF-8 bytes in the datum. */
  milestoneId: string;
  /** Lovelace to lock. Must cover the UTxO minimum (about 1.5 ADA). */
  amount: bigint;
  /** End of the approval window, POSIX ms. */
  approvalDeadline: number;
  /** End of the claim-after-silence grace window, POSIX ms. */
  claimGraceEnd: number;
};

export class EscrowContract {
  private readonly provider: EscrowProvider;
  private readonly wallet: TxWallet;
  private readonly settings: SettingsRef;
  private readonly builder: TxBuilder;
  private readonly networkId: number;
  private readonly escrowCompiledCode: string;

  constructor(input: EscrowContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.networkId = networkConfig(input.network).networkId;
    // One builder builds every escrow transaction. It reads protocol
    // parameters and cost models from the provider, and works out the
    // script's execution units with Mesh's local evaluator.
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.escrowCompiledCode = getBundledEscrowValidator();
  }

  /** Apply the (settings policy, settings token name) parameters. */
  private escrowCbor(): string {
    return applyParamsToScript(this.escrowCompiledCode, [
      this.settings.policyId,
      this.settings.tokenName,
    ]);
  }

  /**
   * The parameterised escrow script, its hash, and the address escrows lock
   * at. Pure: no wallet or network access, safe to call from a frontend.
   */
  getScript(): { script: string; scriptHash: string; address: string } {
    const script = this.escrowCbor();
    return {
      script,
      scriptHash: resolveScriptHash(script, LANGUAGE_VERSION),
      address: this.builder.scriptAddress({ code: script, version: LANGUAGE_VERSION }),
    };
  }

  /** Enterprise (no stake part) address paying a payment key hash. */
  private payoutAddress(keyHash: string): string {
    return serializeAddressObj(pubKeyAddress(keyHash), this.networkId);
  }

  /**
   * Build a transaction locking `amount` lovelace for one milestone. The
   * buyer is the paying wallet. Locking works while the protocol is paused;
   * only seller payouts are gated. Returns the built, UNSIGNED transaction:
   * `await built.sign()` then `await built.submit()`.
   */
  lockEscrow = async (input: LockEscrowInput): Promise<BuiltTx> => {
    if (input.claimGraceEnd <= input.approvalDeadline) {
      throw new Error("claimGraceEnd must be after approvalDeadline");
    }
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const datum: EscrowDatum = {
      buyer: paymentKeyHashOf(changeAddress),
      seller: paymentKeyHashOf(input.sellerAddress),
      milestoneId: stringToHex(input.milestoneId),
      amount: input.amount,
      approvalDeadline: input.approvalDeadline,
      claimGraceEnd: input.claimGraceEnd,
    };
    const { address } = this.getScript();
    return this.builder.build(
      [
        output({
          address,
          value: { lovelace: input.amount },
          datum: { type: "inline", data: escrowDatumData(datum) },
          label: "escrow",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /** Shared spend path for the three actions. */
  private async spendEscrow(
    escrowUtxo: UTxO,
    action: "approve" | "claim" | "refund",
  ): Promise<BuiltTx> {
    if (escrowUtxo.output.plutusData === undefined) {
      throw new Error("Escrow UTxO has no inline datum");
    }
    const datum = decodeEscrowDatum(escrowUtxo.output.plutusData);
    const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
    if (settingsUtxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.settings.address}. ` +
          "Launch the Settings instance first (`just settings-init`).",
      );
    }
    const { script } = this.getScript();
    const redeemer =
      action === "approve"
        ? mConStr0([])
        : action === "claim"
          ? mConStr1([])
          : mConStr2([]);
    const signer = action === "claim" ? datum.seller : datum.buyer;
    const payee = action === "refund" ? datum.buyer : datum.seller;
    const range =
      action === "approve"
        ? validity({ until: datum.approvalDeadline })
        : action === "claim"
          ? validity({ from: datum.approvalDeadline, until: datum.claimGraceEnd })
          : validity({ from: datum.claimGraceEnd });
    return this.builder.build(
      [
        spend.plutus({
          utxo: escrowUtxo,
          script: { code: script, version: LANGUAGE_VERSION },
          redeemer: { data: redeemer },
          label: "escrow",
        }),
        output({
          address: this.payoutAddress(payee),
          value: { lovelace: datum.amount },
          label: "payout",
        }),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        guard.pubKey({ keyHash: signer }),
        range,
      ],
      { payer: this.wallet },
    );
  }

  /** Buyer approves before the deadline: seller is paid. */
  approveEscrow = (escrowUtxo: UTxO): Promise<BuiltTx> =>
    this.spendEscrow(escrowUtxo, "approve");

  /** Seller claims after buyer silence, inside the grace window. */
  claimEscrow = (escrowUtxo: UTxO): Promise<BuiltTx> =>
    this.spendEscrow(escrowUtxo, "claim");

  /** Buyer refunds after the grace window. Works while paused. */
  refundEscrow = (escrowUtxo: UTxO): Promise<BuiltTx> =>
    this.spendEscrow(escrowUtxo, "refund");

  /** All escrow UTxOs currently locked at the script address, with datums. */
  listEscrows = async (): Promise<{ utxo: UTxO; datum: EscrowDatum }[]> => {
    const { address } = this.getScript();
    const utxos = await this.provider.fetchAddressUTxOs(address);
    const escrows: { utxo: UTxO; datum: EscrowDatum }[] = [];
    for (const utxo of utxos) {
      if (utxo.output.plutusData === undefined) continue;
      try {
        escrows.push({ utxo, datum: decodeEscrowDatum(utxo.output.plutusData) });
      } catch {
        // Not an escrow datum (e.g. a reference-script UTxO); skip it.
      }
    }
    return escrows;
  };

  /** Find the escrow UTxO produced by a `lockEscrow` transaction. */
  getEscrowUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const { address } = this.getScript();
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find(
      (u) => u.output.address === address && u.output.plutusData !== undefined,
    );
  };
}
