const {
  TOKEN_MINT,
  MONTHLY_POOL_BUDGET,
  setCors,
  setEdgeCache,
  isValidSolanaWallet,
  listAllMiners,
  listPayoutBatches,
  calculatePayoutPlan,
  getNextFirstOfMonthIso
} = require('./_lib/store');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method Not Allowed' });
  setEdgeCache(res, 30, 60);

  try {
    const [miners, batches] = await Promise.all([
      listAllMiners(),
      listPayoutBatches()
    ]);

    const verifiedUnpaid = miners
      .map((m) => ({
        miner: m,
        unpaid_points: Number(Math.max(0, Number(m.total_reward || 0) - Number(m.paid_reward || 0)).toFixed(4))
      }))
      .filter((x) => isValidSolanaWallet(x.miner.wallet) && x.unpaid_points > 0);

    const preview = calculatePayoutPlan(verifiedUnpaid, MONTHLY_POOL_BUDGET);

    return res.status(200).json({
      schedule: '0 0 1 * *',
      schedule_human: '1st of every month at 00:00 UTC',
      next_payout_utc: getNextFirstOfMonthIso(),
      token_mint: TOKEN_MINT,
      monthly_pool_budget: MONTHLY_POOL_BUDGET,
      vault_configured: Boolean(process.env.DEAI_PAYOUT_SECRET_KEY),
      eligible_verified_miners: verifiedUnpaid.length,
      total_unpaid_points: preview.totalUnpaidPoints,
      preview_allocations: preview.recipients.slice(0, 20).map(({ miner, ...rest }) => rest),
      recent_batches: batches.slice(0, 12).map((b) => ({
        period: b.period,
        status: b.status,
        reason: b.reason || null,
        recipients_count: b.recipients_count || 0,
        total_unpaid_points: b.total_unpaid_points || 0,
        total_deai_allocated: b.total_deai_allocated || 0,
        tx_signatures: b.tx_signatures || [],
        processed_at: b.processed_at || null
      }))
    });
  } catch (err) {
    return res.status(500).json({
      error: 'Payout schedule unavailable',
      details: err && err.message ? err.message : String(err)
    });
  }
};
