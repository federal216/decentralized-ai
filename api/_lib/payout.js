const {
  TOKEN_MINT,
  SOLANA_DEVNET_RPC,
  MONTHLY_POOL_BUDGET,
  decodeBase58,
  getJsonBlob,
  putJsonBlob,
  listAllMiners,
  saveMinerRecord,
  verifySolanaWalletOnChain,
  calculatePayoutPlan
} = require('./store');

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
  const rawSecret = (process.env.DEAI_PAYOUT_SECRET_KEY || '').trim();

  let web3 = null;
  let spl = null;
  let vaultKeypair = null;
  let vaultPubkey = null;
  let vaultSol = 0;
  let vaultDeaiBalance = 0;
  let sourceAta = null;

  if (rawSecret) {
    web3 = await import('@solana/web3.js');
    spl = await import('@solana/spl-token');
    try {
      const secretBytes = rawSecret.startsWith('[')
        ? Uint8Array.from(JSON.parse(rawSecret))
        : decodeBase58(rawSecret);
      if (secretBytes) {
        vaultKeypair = web3.Keypair.fromSecretKey(secretBytes);
        vaultPubkey = vaultKeypair.publicKey.toBase58();
        const connection = new web3.Connection(payoutRpc, 'confirmed');
        const mintPk = new web3.PublicKey(payoutMintAddr);
        sourceAta = spl.getAssociatedTokenAddressSync(mintPk, vaultKeypair.publicKey);
        const [lamports, tokenAcc] = await Promise.all([
          connection.getBalance(vaultKeypair.publicKey).catch(() => 0),
          spl.getAccount(connection, sourceAta).catch(() => null)
        ]);
        vaultSol = Number((lamports / web3.LAMPORTS_PER_SOL).toFixed(6));
        vaultDeaiBalance = tokenAcc ? Number(tokenAcc.amount) / 1e9 : 0;
      }
    } catch {
      vaultKeypair = null;
    }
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
    web3 &&
    spl &&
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

  const connection = new web3.Connection(payoutRpc, 'confirmed');
  const mintPk = new web3.PublicKey(payoutMintAddr);
  const txSignatures = [];
  const settledRecipients = [];
  const batchSize = 5;

  for (let i = 0; i < plan.recipients.length; i += batchSize) {
    const slice = plan.recipients.slice(i, i + batchSize);
    const tx = new web3.Transaction();
    for (const item of slice) {
      const destOwner = new web3.PublicKey(item.wallet);
      const destAta = spl.getAssociatedTokenAddressSync(mintPk, destOwner);
      tx.add(
        spl.createAssociatedTokenAccountIdempotentInstruction(
          vaultKeypair.publicKey,
          destAta,
          destOwner,
          mintPk
        ),
        spl.createTransferInstruction(
          sourceAta,
          destAta,
          vaultKeypair.publicKey,
          BigInt(item.base_units)
        )
      );
    }

    const sig = await web3.sendAndConfirmTransaction(connection, tx, [vaultKeypair], {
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
  runMonthlyPayout
};
