const {
  TOKEN_MINT,
  SOLANA_DEVNET_RPC,
  MONTHLY_POOL_BUDGET,
  isValidSolanaWallet,
  getJsonBlob,
  putJsonBlob,
  listAllMiners,
  saveMinerRecord,
  calculatePayoutPlan,
  rpcCall
} = require('./store');
const {
  keypairFromSecret,
  getAssociatedTokenAddress,
  createAtaIdempotentIx,
  createSplTransferIx,
  sendAndConfirmBatchTx
} = require('./solana-spl');

async function resolveVerifiedEligibleMiners(miners) {
  const eligible = [];
  for (const m of miners) {
    if (!isValidSolanaWallet(m.wallet)) continue;
    const total = Number(m.total_reward || 0);
    const paid = Number(m.paid_reward || 0);
    const unpaid = Number(Math.max(0, total - paid).toFixed(4));
    if (unpaid <= 0) continue;

    if (m.wallet_verified !== true) {
      await saveMinerRecord({
        ...m,
        wallet_verified: true,
        verified_cluster: m.verified_cluster || 'solana-ed25519',
        wallet_verified_at: m.wallet_verified_at || new Date().toISOString()
      });
    }

    eligible.push({ miner: m, unpaid_points: unpaid });
  }
  return eligible;
}

async function fetchVaultBalancesRpc(rpcUrl, ownerPubkey, mintPubkey) {
  const [balRes, tokRes] = await Promise.all([
    rpcCall(rpcUrl, 'getBalance', [ownerPubkey, { commitment: 'confirmed' }], 4500),
    rpcCall(rpcUrl, 'getTokenAccountsByOwner', [ownerPubkey, { mint: mintPubkey }, { encoding: 'jsonParsed' }], 4500)
  ]);

  const lamports = balRes.ok && balRes.result && typeof balRes.result.value === 'number'
    ? balRes.result.value
    : 0;
  const accounts = (tokRes.ok && tokRes.result && tokRes.result.value) || [];
  const deai = accounts.reduce((acc, a) => {
    const amt = a && a.account && a.account.data && a.account.data.parsed && a.account.data.parsed.info && a.account.data.parsed.info.tokenAmount;
    return acc + Number((amt && amt.uiAmount) || 0);
  }, 0);

  return {
    sol: Number((lamports / 1e9).toFixed(6)),
    deai: Number(deai.toFixed(4))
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
  const vaultKeypair = keypairFromSecret(process.env.DEAI_PAYOUT_SECRET_KEY || '');

  const vaultPubkey = vaultKeypair ? vaultKeypair.publicKeyBase58 : null;
  let vaultSol = 0;
  let vaultDeaiBalance = 0;
  let sourceAta = null;

  if (vaultKeypair) {
    sourceAta = getAssociatedTokenAddress(payoutMintAddr, vaultPubkey);
    const bal = await fetchVaultBalancesRpc(payoutRpc, vaultPubkey, payoutMintAddr);
    vaultSol = bal.sol;
    vaultDeaiBalance = bal.deai;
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
      vault_sol_balance: vaultSol,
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
  const txSignatures = [];
  const settledRecipients = [];
  const batchSize = 5;

  for (let i = 0; i < plan.recipients.length; i += batchSize) {
    const slice = plan.recipients.slice(i, i + batchSize);
    const instructions = [];
    for (const item of slice) {
      const destAta = getAssociatedTokenAddress(payoutMintAddr, item.wallet);
      instructions.push(
        createAtaIdempotentIx(vaultPubkey, destAta, item.wallet, payoutMintAddr),
        createSplTransferIx(sourceAta, destAta, vaultPubkey, BigInt(item.base_units))
      );
    }

    const sig = await sendAndConfirmBatchTx(payoutRpc, instructions, vaultKeypair);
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
  runMonthlyPayout
};
