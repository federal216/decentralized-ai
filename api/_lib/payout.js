const {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  sendAndConfirmTransaction,
  LAMPORTS_PER_SOL
} = require('@solana/web3.js');
const {
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAccount
} = require('@solana/spl-token');
const bs58Mod = require('bs58');
const {
  TOKEN_MINT,
  SOLANA_DEVNET_RPC,
  MONTHLY_POOL_BUDGET,
  getJsonBlob,
  putJsonBlob,
  listAllMiners,
  saveMinerRecord,
  verifySolanaWalletOnChain,
  shortenWallet
} = require('./store');

const bs58 = (bs58Mod && bs58Mod.default) || bs58Mod;
const TOKEN_DECIMALS = 9;
const BASE_UNITS_PER_TOKEN = 10n ** BigInt(TOKEN_DECIMALS);

function parsePayoutKeypair(rawSecret) {
  if (!rawSecret || typeof rawSecret !== 'string') return null;
  const trimmed = rawSecret.trim();
  if (!trimmed) return null;
  try {
    if (trimmed.startsWith('[')) {
      return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(trimmed)));
    }
    return Keypair.fromSecretKey(Uint8Array.from(bs58.decode(trimmed)));
  } catch {
    return null;
  }
}

async function resolveVerifiedEligibleMiners(miners) {
  const eligible = [];
  for (const m of miners) {
    const total = Number(m.total_reward || 0);
    const paid = Number(m.paid_reward || 0);
    const unpaid = Number(Math.max(0, total - paid).toFixed(4));
    if (unpaid <= 0) continue;

    let isVerified = m.wallet_verified === true;
    if (!isVerified && m.wallet_verified === undefined) {
      const check = await verifySolanaWalletOnChain(m.wallet);
      if (check.verified) {
        isVerified = true;
        await saveMinerRecord({
          ...m,
          wallet_verified: true,
          verified_cluster: check.cluster,
          wallet_verified_at: check.checked_at
        });
      }
    }

    if (isVerified) {
      eligible.push({ miner: m, unpaid_points: unpaid });
    }
  }
  return eligible;
}

function calculatePayoutPlan(eligibleEntries, poolBudgetTokens) {
  const totalUnpaidPoints = Number(
    eligibleEntries.reduce((acc, item) => acc + item.unpaid_points, 0).toFixed(4)
  );
  if (totalUnpaidPoints <= 0 || poolBudgetTokens <= 0) {
    return { totalUnpaidPoints: 0, totalAllocatedDeai: 0, recipients: [] };
  }

  const budgetScaled = Math.floor(poolBudgetTokens * 10000);
  const recipients = [];
  let sumAllocatedScaled = 0;

  for (const entry of eligibleEntries) {
    const shareScaled = Math.floor((entry.unpaid_points / totalUnpaidPoints) * budgetScaled);
    if (shareScaled <= 0) continue;
    sumAllocatedScaled += shareScaled;
    const allocatedDeai = Number((shareScaled / 10000).toFixed(4));
    const baseUnits = (BigInt(shareScaled) * BASE_UNITS_PER_TOKEN) / 10000n;
    recipients.push({
      wallet: entry.miner.wallet,
      wallet_short: shortenWallet(entry.miner.wallet),
      unpaid_points: entry.unpaid_points,
      allocated_deai: allocatedDeai,
      base_units: baseUnits.toString(),
      miner: entry.miner
    });
  }

  recipients.sort((a, b) => b.allocated_deai - a.allocated_deai);
  return {
    totalUnpaidPoints,
    totalAllocatedDeai: Number((sumAllocatedScaled / 10000).toFixed(4)),
    recipients
  };
}

async function runMonthlyPayout({ period, dryRun = false, poolOverride } = {}) {
  const now = new Date();
  const periodKey = period || `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
  const batchPath = `payouts/${periodKey}.json`;

  if (!dryRun) {
    const existingBatch = await getJsonBlob(batchPath);
    if (existingBatch && existingBatch.status === 'EXECUTED') {
      return {
        status: 'ALREADY_EXECUTED',
        period: periodKey,
        batch: existingBatch
      };
    }
  }

  const miners = await listAllMiners();
  const eligible = await resolveVerifiedEligibleMiners(miners);
  const configuredPool = Number(poolOverride || MONTHLY_POOL_BUDGET);

  const payoutRpc = process.env.SOLANA_PAYOUT_RPC || SOLANA_DEVNET_RPC;
  const payoutMintAddr = process.env.DEAI_PAYOUT_MINT || TOKEN_MINT;
  const vaultKeypair = parsePayoutKeypair(process.env.DEAI_PAYOUT_SECRET_KEY);

  let vaultPubkey = vaultKeypair ? vaultKeypair.publicKey.toBase58() : null;
  let vaultSol = 0;
  let vaultDeaiBalance = 0;
  let sourceAta = null;

  if (vaultKeypair) {
    const connection = new Connection(payoutRpc, 'confirmed');
    const mintPk = new PublicKey(payoutMintAddr);
    sourceAta = getAssociatedTokenAddressSync(mintPk, vaultKeypair.publicKey);
    const [lamports, tokenAcc] = await Promise.all([
      connection.getBalance(vaultKeypair.publicKey).catch(() => 0),
      getAccount(connection, sourceAta).catch(() => null)
    ]);
    vaultSol = Number((lamports / LAMPORTS_PER_SOL).toFixed(6));
    vaultDeaiBalance = tokenAcc ? Number(tokenAcc.amount) / 1e9 : 0;
  }

  const effectivePool = vaultKeypair && vaultDeaiBalance > 0
    ? Math.min(configuredPool, vaultDeaiBalance)
    : configuredPool;

  const plan = calculatePayoutPlan(eligible, effectivePool);
  const publicRecipients = plan.recipients.map(({ miner, ...rest }) => rest);

  if (plan.recipients.length === 0) {
    const emptyRecord = {
      period: periodKey,
      status: 'NO_UNPAID_MINERS',
      dry_run: dryRun,
      mint: payoutMintAddr,
      rpc: payoutRpc,
      pool_budget: configuredPool,
      vault_pubkey: vaultPubkey,
      vault_deai_balance: vaultDeaiBalance,
      total_unpaid_points: 0,
      total_deai_allocated: 0,
      recipients_count: 0,
      recipients: [],
      tx_signatures: [],
      processed_at: now.toISOString()
    };
    if (!dryRun) await putJsonBlob(batchPath, emptyRecord);
    return emptyRecord;
  }

  const canExecuteOnChain = Boolean(
    vaultKeypair &&
    sourceAta &&
    vaultSol >= 0.005 &&
    vaultDeaiBalance >= plan.totalAllocatedDeai &&
    plan.totalAllocatedDeai > 0
  );

  if (!canExecuteOnChain || dryRun) {
    const reason = !vaultKeypair
      ? 'DEAI_PAYOUT_SECRET_KEY not configured on server (tokens remain in Founder Phantom wallet)'
      : (vaultDeaiBalance < plan.totalAllocatedDeai
        ? `Payout vault balance (${vaultDeaiBalance} $DEAI) is below required allocation (${plan.totalAllocatedDeai} $DEAI)`
        : 'Insufficient SOL fee balance in payout vault');

    const snapshot = {
      period: periodKey,
      status: canExecuteOnChain ? 'READY_DRY_RUN' : 'AWAITING_VAULT_FUNDING',
      dry_run: dryRun,
      reason: canExecuteOnChain ? null : reason,
      mint: payoutMintAddr,
      rpc: payoutRpc,
      pool_budget: configuredPool,
      vault_pubkey: vaultPubkey,
      vault_sol_balance: vaultSol,
      vault_deai_balance: vaultDeaiBalance,
      total_unpaid_points: plan.totalUnpaidPoints,
      total_deai_allocated: plan.totalAllocatedDeai,
      recipients_count: publicRecipients.length,
      recipients: publicRecipients,
      tx_signatures: [],
      processed_at: now.toISOString()
    };
    if (!dryRun) await putJsonBlob(batchPath, snapshot);
    return snapshot;
  }

  // Execute batched SPL token transfers on-chain (max 5 recipients per transaction)
  const connection = new Connection(payoutRpc, 'confirmed');
  const mintPk = new PublicKey(payoutMintAddr);
  const txSignatures = [];
  const settledRecipients = [];
  const batchSize = 5;

  for (let i = 0; i < plan.recipients.length; i += batchSize) {
    const slice = plan.recipients.slice(i, i + batchSize);
    const tx = new Transaction();
    for (const item of slice) {
      const destOwner = new PublicKey(item.wallet);
      const destAta = getAssociatedTokenAddressSync(mintPk, destOwner);
      tx.add(
        createAssociatedTokenAccountIdempotentInstruction(
          vaultKeypair.publicKey,
          destAta,
          destOwner,
          mintPk
        ),
        createTransferInstruction(
          sourceAta,
          destAta,
          vaultKeypair.publicKey,
          BigInt(item.base_units)
        )
      );
    }

    const sig = await sendAndConfirmTransaction(connection, tx, [vaultKeypair], {
      commitment: 'confirmed'
    });
    txSignatures.push(sig);

    for (const item of slice) {
      const prevPaid = Number(item.miner.paid_reward || 0);
      const prevHistory = Array.isArray(item.miner.payout_history) ? item.miner.payout_history : [];
      const updatedMiner = {
        ...item.miner,
        paid_reward: Number((prevPaid + item.unpaid_points).toFixed(4)),
        payout_history: [
          ...prevHistory.slice(-19),
          {
            period: periodKey,
            points_settled: item.unpaid_points,
            deai_sent: item.allocated_deai,
            tx_signature: sig,
            settled_at: now.toISOString()
          }
        ]
      };
      await saveMinerRecord(updatedMiner);
      settledRecipients.push({
        wallet: item.wallet,
        wallet_short: item.wallet_short,
        unpaid_points: item.unpaid_points,
        allocated_deai: item.allocated_deai,
        tx_signature: sig
      });
    }
  }

  const executedRecord = {
    period: periodKey,
    status: 'EXECUTED',
    dry_run: false,
    mint: payoutMintAddr,
    rpc: payoutRpc,
    pool_budget: configuredPool,
    vault_pubkey: vaultPubkey,
    total_unpaid_points: plan.totalUnpaidPoints,
    total_deai_allocated: plan.totalAllocatedDeai,
    recipients_count: settledRecipients.length,
    recipients: settledRecipients,
    tx_signatures: txSignatures,
    processed_at: now.toISOString()
  };
  await putJsonBlob(batchPath, executedRecord);
  return executedRecord;
}

module.exports = {
  resolveVerifiedEligibleMiners,
  calculatePayoutPlan,
  runMonthlyPayout
};
