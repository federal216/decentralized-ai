const {
  TOKEN_MINT,
  SOLANA_DEVNET_RPC,
  MINING_POOL_TOTAL,
  FIRST_PAYOUT_UTC,
  isValidSolanaWallet,
  getJsonBlob,
  putJsonBlob,
  listAllMiners,
  listPayoutBatches,
  saveMinerRecord,
  calculatePayoutPlan,
  getHalvingScheduleInfo,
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

async function fetchExistingAtaSet(rpcUrl, ataAddresses) {
  const existing = new Set();
  for (let i = 0; i < ataAddresses.length; i += 100) {
    const chunk = ataAddresses.slice(i, i + 100);
    const res = await rpcCall(rpcUrl, 'getMultipleAccounts', [chunk, { encoding: 'base64', commitment: 'confirmed' }], 5000);
    const values = (res.ok && res.result && Array.isArray(res.result.value)) ? res.result.value : [];
    for (let j = 0; j < chunk.length; j++) {
      if (values[j] !== null && values[j] !== undefined) {
        existing.add(chunk[j]);
      }
    }
  }
  return existing;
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

    const firstPayoutMs = Date.parse(FIRST_PAYOUT_UTC);
    const periodMs = Date.parse(`${periodKey}T00:00:00.000Z`);
    if (Number.isFinite(firstPayoutMs) && Number.isFinite(periodMs) && periodMs < firstPayoutMs) {
      const lockedRecord = {
        period: periodKey,
        status: 'LOCKED_UNTIL_FIRST_PAYOUT',
        dry_run: false,
        first_payout_utc: FIRST_PAYOUT_UTC,
        reason: `First payout unlocks ${FIRST_PAYOUT_UTC.slice(0, 10)} (30-day post-launch LP protection)`,
        tx_signatures: [],
        processed_at: now.toISOString()
      };
      await putJsonBlob(batchPath, lockedRecord);
      return lockedRecord;
    }
  }

  const [miners, batches] = await Promise.all([
    listAllMiners(),
    listPayoutBatches()
  ]);
  const eligible = await resolveVerifiedEligibleMiners(miners);
  const halving = getHalvingScheduleInfo(new Date(`${periodKey}T00:00:00.000Z`));
  const alreadyEmittedDeai = Number(
    batches
      .filter((b) => b && (b.status === 'EXECUTED' || b.status === 'PARTIAL_RESUMABLE'))
      .reduce((acc, b) => acc + Number(b.total_deai_allocated || 0), 0)
      .toFixed(4)
  );
  const remainingMiningPool = Math.max(0, Number((MINING_POOL_TOTAL - alreadyEmittedDeai).toFixed(4)));
  const configuredPool = Math.min(Number(poolOverride || halving.monthly_budget), remainingMiningPool);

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

  const minDeaiThreshold = Number(process.env.DEAI_MIN_PAYOUT || 0.5);
  const fullPlan = calculatePayoutPlan(eligible, effectivePool);
  const rawEligibleRecipients = fullPlan.recipients.filter((item) => {
    const hist = Array.isArray(item.miner.payout_history) ? item.miner.payout_history : [];
    const alreadySettledThisPeriod = hist.some((h) => h && h.period === periodKey);
    return !alreadySettledThisPeriod && item.allocated_deai >= minDeaiThreshold;
  });
  const plan = {
    totalUnpaidPoints: fullPlan.totalUnpaidPoints,
    totalAllocatedDeai: Number(rawEligibleRecipients.reduce((a, r) => a + r.allocated_deai, 0).toFixed(4)),
    recipients: rawEligibleRecipients
  };
  const publicRecipients = plan.recipients.map(({ miner, ...rest }) => rest);

  if (plan.recipients.length === 0) {
    const emptyRecord = {
      period: periodKey,
      status: 'NO_UNPAID_MINERS',
      dry_run: dryRun,
      mint: payoutMintAddr,
      rpc: payoutRpc,
      halving_year: halving.halving_year,
      pool_budget: configuredPool,
      remaining_mining_pool: remainingMiningPool,
      vault_pubkey: vaultPubkey,
      vault_sol_balance: vaultSol,
      vault_deai_balance: vaultDeaiBalance,
      total_unpaid_points: fullPlan.totalUnpaidPoints,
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
        ? `Payout vault balance (${vaultDeaiBalance} $DEAIM) is below required allocation (${plan.totalAllocatedDeai} $DEAIM)`
        : 'Insufficient SOL fee balance in payout vault');

    const snapshot = {
      period: periodKey,
      status: canExecuteOnChain ? 'READY_DRY_RUN' : 'AWAITING_VAULT_FUNDING',
      dry_run: dryRun,
      reason: canExecuteOnChain ? null : reason,
      mint: payoutMintAddr,
      rpc: payoutRpc,
      halving_year: halving.halving_year,
      pool_budget: configuredPool,
      remaining_mining_pool: remainingMiningPool,
      vault_pubkey: vaultPubkey,
      vault_sol_balance: vaultSol,
      vault_deai_balance: vaultDeaiBalance,
      total_unpaid_points: plan.totalUnpaidPoints,
      total_deai_allocated: plan.totalAllocatedDeai,
      recipients_count: publicRecipients.length,
      recipients: publicRecipients.slice(0, 100),
      tx_signatures: [],
      processed_at: now.toISOString()
    };
    if (!dryRun) await putJsonBlob(batchPath, snapshot);
    return snapshot;
  }

  // Pre-check existing ATAs so we only include CreateIdempotent when missing (fits 6 new-ATA or 12 existing-ATA transfers cleanly under 1232 bytes)
  const destAtas = plan.recipients.map((item) => getAssociatedTokenAddress(payoutMintAddr, item.wallet));
  const existingAtaSet = await fetchExistingAtaSet(payoutRpc, destAtas);

  const txSignatures = [];
  const settledRecipients = [];
  const startedMs = Date.now();
  const MAX_CRON_EXEC_MS = 22000;
  let idx = 0;

  while (idx < plan.recipients.length) {
    if (Date.now() - startedMs > MAX_CRON_EXEC_MS) {
      const partialRecord = {
        period: periodKey,
        status: 'PARTIAL_RESUMABLE',
        dry_run: false,
        mint: payoutMintAddr,
        rpc: payoutRpc,
        halving_year: halving.halving_year,
        pool_budget: configuredPool,
        vault_pubkey: vaultPubkey,
        total_unpaid_points: plan.totalUnpaidPoints,
        total_deai_allocated: Number(settledRecipients.reduce((a, r) => a + r.allocated_deai, 0).toFixed(4)),
        recipients_count: settledRecipients.length,
        remaining_count: plan.recipients.length - idx,
        recipients: settledRecipients.slice(0, 100),
        tx_signatures: txSignatures,
        processed_at: new Date().toISOString()
      };
      await putJsonBlob(batchPath, partialRecord);
      return partialRecord;
    }

    const slice = [];
    const instructions = [];
    let newAtaInTx = 0;
    while (idx < plan.recipients.length && slice.length < 12) {
      const item = plan.recipients[idx];
      const dAta = destAtas[idx];
      const needsAta = !existingAtaSet.has(dAta);
      if (needsAta && (newAtaInTx >= 6 || slice.length >= 6)) break;
      if (!needsAta && newAtaInTx > 0 && slice.length >= 6) break;

      if (needsAta) {
        instructions.push(createAtaIdempotentIx(vaultPubkey, dAta, item.wallet, payoutMintAddr));
        newAtaInTx += 1;
      }
      instructions.push(createSplTransferIx(sourceAta, dAta, vaultPubkey, BigInt(item.base_units)));
      slice.push(item);
      idx += 1;
    }

    const sig = await sendAndConfirmBatchTx(payoutRpc, instructions, vaultKeypair);
    txSignatures.push(sig);

    const settledIso = new Date().toISOString();
    await Promise.all(
      slice.map((item) => {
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
              settled_at: settledIso
            }
          ]
        };
        settledRecipients.push({
          wallet: item.wallet,
          wallet_short: item.wallet_short,
          unpaid_points: item.unpaid_points,
          allocated_deai: item.allocated_deai,
          tx_signature: sig
        });
        return saveMinerRecord(updatedMiner);
      })
    );
  }

  const executedRecord = {
    period: periodKey,
    status: 'EXECUTED',
    dry_run: false,
    mint: payoutMintAddr,
    rpc: payoutRpc,
    halving_year: halving.halving_year,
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
