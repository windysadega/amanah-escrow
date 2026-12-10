import { escrowPhase, getBundledEscrowValidator, hasBundledBlueprint } from "./contract.js";
import {
  createEscrowContractFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  type EscrowEnv,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { launchSettings } from "./settings.js";

// Runnable entry point for `just dev` / `npm start` and the Settings and
// escrow commands. It submits real transactions when the blueprint is bundled
// and the required environment variables are present, and degrades to
// guidance otherwise. The blueprint is bundled from ../blueprint/plutus.json
// before this runs (the npm "pre" hooks call scripts/bundle-blueprint.mjs).
//
//   npm start                                   # status
//   npx tsx src/cli.ts settings-init [delayMs]   # launch the Settings instance
//   npx tsx src/cli.ts pause | unpause           # propose + apply the pause flag
//   npx tsx src/cli.ts lock <sellerAddress> <milestoneId> <lovelace> <approvalMinutes> <graceMinutes>
//   npx tsx src/cli.ts approve <lockTxHash>
//   npx tsx src/cli.ts claim <lockTxHash>
//   npx tsx src/cli.ts refund <lockTxHash>
//   npx tsx src/cli.ts list                      # escrows at the script address

async function printStatus(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }

  console.log("Bundled on-chain blueprint:");
  console.log(`  escrow (spend): ${getBundledEscrowValidator().length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }

  const deployment = loadDeployment();
  if (deployment === null) {
    console.log("Environment ready. No Settings instance yet; launch one with:");
    console.log("  npx tsx src/cli.ts settings-init");
    return;
  }
  const { contract, settings } = await createEscrowContractFromEnv({
    env: env.env,
    deployment,
  });
  const { scriptHash, address } = contract.getScript();
  console.log(`Escrow script hash: ${scriptHash}`);
  console.log(`Escrow address:     ${address}`);
  console.log(`Settings policy:    ${settings.ref.policyId}`);
  try {
    const state = await settings.read();
    console.log(`Settings: pause_protocol = ${state.paused}`);
    if (state.pending) {
      const at = new Date(state.pending.applyAfter).toISOString();
      console.log(`  pending: pause_protocol = ${state.pending.paused} (apply after ${at})`);
    }
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

function requireEnv(): EscrowEnv {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${DEPLOYMENT_FILE} missing). Launch one first: ` +
        "npx tsx src/cli.ts settings-init",
    );
  }
  return createEscrowContractFromEnv({ env, deployment });
}

async function settingsInit(applyDelay: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op on public networks.
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }

  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    applyDelay,
  });
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);
  saveDeployment(deployment);

  console.log("Settings launched with pause_protocol = false.");
  console.log(`  tx: ${txHash}`);
  console.log(`  saved to ${DEPLOYMENT_FILE}; escrows are bound to it.`);
}

async function setPaused(paused: boolean): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();

  // The settings validator rejects a proposal that doesn't change the value.
  const state = await settings.read();
  if (state.paused === paused && state.pending === null) {
    console.log(`Already pause_protocol = ${paused}; nothing to do.`);
    return;
  }

  let applyAfter: number;
  if (state.pending?.paused === paused) {
    applyAfter = state.pending.applyAfter;
    console.log(`pause_protocol = ${paused} is already proposed; applying it.`);
  } else {
    const proposal = await settings.proposePaused(paused);
    await proposal.built.sign();
    await proposal.built.submit();
    const proposeTx = proposal.built.txHash;
    console.log(`Proposed pause_protocol = ${paused}.`);
    console.log(`  tx: ${proposeTx}`);
    await waitForTx(provider, proposeTx, address);
    applyAfter = proposal.applyAfter;
  }

  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply it…`);
  await waitUntil(provider, applyAfter);

  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  const applyTx = apply.txHash;
  await waitForTx(provider, applyTx, address);
  console.log(`Applied: pause_protocol = ${paused}.`);
  console.log(`  tx: ${applyTx}`);
}

async function lock(
  sellerAddress: string,
  milestoneId: string,
  lovelace: string,
  approvalMinutes: string,
  graceMinutes: string,
): Promise<void> {
  const { contract, wallet, provider } = await connect();
  const address = await wallet.getChangeAddress();
  const topped = await topupOnDevnet(provider, address, "10000"); // 10,000 ADA
  if (topped) console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);

  const now = Date.now();
  const approvalDeadline = now + Number(approvalMinutes) * 60_000;
  const claimGraceEnd = approvalDeadline + Number(graceMinutes) * 60_000;
  const built = await contract.lockEscrow({
    sellerAddress,
    milestoneId,
    amount: BigInt(lovelace),
    approvalDeadline,
    claimGraceEnd,
  });
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);

  console.log(`Escrow locked for milestone "${milestoneId}".`);
  console.log(`  tx: ${txHash}`);
  console.log(`  approval deadline: ${new Date(approvalDeadline).toISOString()}`);
  console.log(`  claim grace end:   ${new Date(claimGraceEnd).toISOString()}`);
  console.log("Act on it with:");
  console.log(`  npx tsx src/cli.ts approve ${txHash}   # buyer, before the deadline`);
  console.log(`  npx tsx src/cli.ts claim ${txHash}     # seller, inside the grace window`);
  console.log(`  npx tsx src/cli.ts refund ${txHash}    # buyer, after the grace window`);
}

async function act(action: "approve" | "claim" | "refund", lockTxHash: string): Promise<void> {
  const { contract, provider, wallet } = await connect();
  const escrowUtxo = await contract.getEscrowUtxo(lockTxHash);
  if (escrowUtxo === undefined) {
    throw new Error(`No escrow UTxO found in tx ${lockTxHash} (already spent?).`);
  }
  const built =
    action === "approve"
      ? await contract.approveEscrow(escrowUtxo)
      : action === "claim"
        ? await contract.claimEscrow(escrowUtxo)
        : await contract.refundEscrow(escrowUtxo);
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, await wallet.getChangeAddress());
  console.log(`Escrow ${action} submitted.`);
  console.log(`  tx: ${txHash}`);
}

async function list(): Promise<void> {
  const { contract } = await connect();
  const escrows = await contract.listEscrows();
  if (escrows.length === 0) {
    console.log("No escrows locked at the script address.");
    return;
  }
  const now = Date.now();
  for (const { utxo, datum } of escrows) {
    console.log(
      `${utxo.input.txHash}#${utxo.input.outputIndex}  ` +
        `${datum.amount} lovelace  phase=${escrowPhase(datum, now)}  ` +
        `deadline=${new Date(datum.approvalDeadline).toISOString()}  ` +
        `graceEnd=${new Date(datum.claimGraceEnd).toISOString()}`,
    );
  }
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      await printStatus();
      break;
    case "settings-init": {
      const delay = Number(args[0] ?? "0");
      if (!Number.isSafeInteger(delay) || delay < 0) {
        throw new Error("usage: settings-init [applyDelayMs]");
      }
      await settingsInit(delay);
      break;
    }
    case "pause":
      await setPaused(true);
      break;
    case "unpause":
      await setPaused(false);
      break;
    case "lock":
      if (args.length < 5) {
        throw new Error(
          "usage: lock <sellerAddress> <milestoneId> <lovelace> <approvalMinutes> <graceMinutes>",
        );
      }
      await lock(args[0]!, args[1]!, args[2]!, args[3]!, args[4]!);
      break;
    case "approve":
    case "claim":
    case "refund":
      if (args.length < 1) throw new Error(`usage: ${command} <lockTxHash>`);
      await act(command, args[0]!);
      break;
    case "list":
      await list();
      break;
    default:
      throw new Error(
        `Unknown command "${command}". ` +
          "Use: status | settings-init | pause | unpause | lock | approve | claim | refund | list",
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
