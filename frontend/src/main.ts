import {
  BlockfrostProvider,
  type BuiltTx,
  KoiosProvider,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  EscrowContract,
  escrowPhase,
  paymentKeyHashOf,
  settingsRefFor,
  type EscrowDatum,
  type SettingsDeployment,
} from "amanah-escrow-off-chain";

// Amanah frontend: CIP-30 wallet + the off-chain escrow bindings, against
// Cardano preprod. The provider key comes from the person running it
// (VITE_BLOCKFROST_KEY in .env.local); without one it falls back to the free
// Koios preprod endpoint. The Settings deployment (public chain data) is
// configured the same way — see .env.example.

const NETWORK = "preprod" as const;

type Cip30 = TxWallet & { getNetworkId(): Promise<number> };

type CardanoWallets = Record<
  string,
  { name?: string; enable: () => Promise<Cip30> } | undefined
>;

const $ = (id: string) => document.getElementById(id)!;
const log = (msg: string) => {
  $("log").textContent += `${msg}\n`;
};

function deploymentFromEnv(): SettingsDeployment {
  const seedTx = import.meta.env.VITE_SETTINGS_SEED_TX as string | undefined;
  const authKeyHash = import.meta.env.VITE_SETTINGS_AUTH_KEY_HASH as
    | string
    | undefined;
  if (!seedTx || !authKeyHash) {
    throw new Error(
      "Settings deployment not configured. Copy .env.example to .env.local " +
        "and fill VITE_SETTINGS_* from off-chain/settings.json " +
        "(created by `just settings-init`).",
    );
  }
  return {
    seedUtxo: {
      txHash: seedTx,
      outputIndex: Number(import.meta.env.VITE_SETTINGS_SEED_INDEX ?? 0),
    },
    authKeyHash,
    applyDelay: Number(import.meta.env.VITE_SETTINGS_APPLY_DELAY ?? 0),
  };
}

function provider() {
  const key = (import.meta.env.VITE_BLOCKFROST_KEY as string | undefined)?.trim();
  return key
    ? new BlockfrostProvider(key)
    : new KoiosProvider("preprod", "");
}

let contract: EscrowContract | null = null;
let myKeyHash = "";

function makeContract(wallet: TxWallet): EscrowContract {
  const settings = settingsRefFor(deploymentFromEnv(), 0);
  return new EscrowContract({
    provider: provider(),
    network: NETWORK,
    wallet,
    settings,
  });
}

async function connect() {
  const wallets = Object.entries((window as { cardano?: CardanoWallets }).cardano ?? {}).filter(
    ([, w]) => w && typeof w.enable === "function",
  );
  if (wallets.length === 0) {
    log("No CIP-30 wallet found. Install Eternl/Lace/Nami and set it to preprod.");
    return;
  }
  const [name, api] = wallets[0]!;
  const wallet = await api!.enable();
  const networkId = await wallet.getNetworkId();
  if (networkId !== 0) {
    log(`Wallet ${name} is on mainnet. Switch it to preprod and reconnect.`);
    return;
  }
  contract = makeContract(wallet);
  const change = await wallet.getChangeAddress();
  myKeyHash = paymentKeyHashOf(change);
  $("wallet-status").textContent = `Connected: ${name}`;
  ($("lock") as HTMLButtonElement).disabled = false;
  const { scriptHash, address } = contract.getScript();
  $("script-info").textContent =
    `Escrow script hash: ${scriptHash} · address: ${address}`;
  log(`Connected ${name}.`);
  await refresh();
}

async function submit(label: string, built: BuiltTx) {
  await built.sign();
  await built.submit();
  log(`${label} submitted: ${built.txHash}`);
  log("Waiting a few seconds, then refreshing the escrow list…");
  setTimeout(() => void refresh(), 8000);
}

async function lock() {
  if (!contract) return;
  const seller = ($("seller") as HTMLInputElement).value.trim();
  const milestone = ($("milestone") as HTMLInputElement).value.trim() || "milestone-1";
  const ada = Number(($("amount") as HTMLInputElement).value);
  const approvalMinutes = Number(($("approval-minutes") as HTMLInputElement).value);
  const graceMinutes = Number(($("grace-minutes") as HTMLInputElement).value);
  const now = Date.now();
  const approvalDeadline = now + approvalMinutes * 60_000;
  const built = await contract.lockEscrow({
    sellerAddress: seller,
    milestoneId: milestone,
    amount: BigInt(Math.round(ada * 1_000_000)),
    approvalDeadline,
    claimGraceEnd: approvalDeadline + graceMinutes * 60_000,
  });
  await submit("Lock", built);
}

function timeline(datum: EscrowDatum, now: number): string {
  // Window shown: from 1h before the deadline to the grace end (or now).
  const start = datum.approvalDeadline - 3_600_000;
  const end = Math.max(datum.claimGraceEnd, now);
  const pct = (t: number) =>
    Math.min(100, Math.max(0, ((t - start) / (end - start)) * 100));
  return (
    `<div class="timeline">` +
    `<div class="approval" style="width:${pct(datum.approvalDeadline)}%"></div>` +
    `<div class="grace" style="left:${pct(datum.approvalDeadline)}%;width:${
      pct(datum.claimGraceEnd) - pct(datum.approvalDeadline)
    }%"></div>` +
    `<div class="now" style="left:${pct(now)}%"></div></div>` +
    `<div class="mono">approve by ${new Date(datum.approvalDeadline).toLocaleString()} · ` +
    `claim until ${new Date(datum.claimGraceEnd).toLocaleString()} · refund after</div>`
  );
}

async function refresh() {
  // Listing works read-only even before a wallet connects, as long as the
  // Settings deployment is configured.
  const reader =
    contract ??
    (() => {
      try {
        return makeContract({
          getNetworkId: async () => 0,
          getChangeAddress: async () => "",
          getUtxos: async () => [],
          signTx: async () => "",
        } as Cip30);
      } catch {
        return null;
      }
    })();
  if (!reader) {
    $("escrow-status").textContent =
      "Configure the Settings deployment in .env.local to list escrows.";
    return;
  }
  const { scriptHash, address } = reader.getScript();
  $("script-info").textContent =
    `Escrow script hash: ${scriptHash} · address: ${address}`;
  const escrows = await reader.listEscrows();
  const now = Date.now();
  $("escrow-status").textContent = `${escrows.length} escrow(s) locked`;
  $("escrows").innerHTML = escrows
    .map(({ utxo, datum }, i) => {
      const phase = escrowPhase(datum, now);
      const mine =
        datum.buyer === myKeyHash
          ? "you are the buyer"
          : datum.seller === myKeyHash
            ? "you are the seller"
            : "";
      const buttons = contract
        ? `<div class="row">
             <button data-act="approve" data-i="${i}" ${phase !== "approval" ? "disabled" : ""}>Approve (buyer)</button>
             <button data-act="claim" data-i="${i}" ${phase !== "grace" ? "disabled" : ""}>Claim after silence (seller)</button>
             <button data-act="refund" data-i="${i}" ${phase !== "refundable" ? "disabled" : ""}>Refund (buyer)</button>
           </div>`
        : "";
      return `<div class="escrow">
        <div><span class="phase">${phase}</span> · ${(Number(datum.amount) / 1_000_000).toFixed(2)} ADA ${mine ? `· ${mine}` : ""}</div>
        ${timeline(datum, now)}
        <div class="mono">${utxo.input.txHash}#${utxo.input.outputIndex}</div>
        ${buttons}
      </div>`;
    })
    .join("");
  document.querySelectorAll<HTMLButtonElement>("button[data-act]").forEach((btn) => {
    btn.onclick = () => {
      const { utxo } = escrows[Number(btn.dataset.i)]!;
      void act(btn.dataset.act as "approve" | "claim" | "refund", utxo);
    };
  });
}

async function act(action: "approve" | "claim" | "refund", utxo: UTxO) {
  if (!contract) return;
  try {
    const built =
      action === "approve"
        ? await contract.approveEscrow(utxo)
        : action === "claim"
          ? await contract.claimEscrow(utxo)
          : await contract.refundEscrow(utxo);
    await submit(action, built);
  } catch (err) {
    log(`${action} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

$("connect").onclick = () => void connect().catch((e) => log(String(e)));
$("lock").onclick = () =>
  void lock().catch((e) => log(`Lock failed: ${e instanceof Error ? e.message : String(e)}`));
$("refresh").onclick = () => void refresh().catch((e) => log(String(e)));
void refresh().catch(() => undefined);
