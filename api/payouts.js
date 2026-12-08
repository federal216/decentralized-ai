const {
  TOKEN_MINT,
  SOLANA_DEVNET_RPC,
  MONTHLY_POOL_BUDGET,
  setCors,
  setEdgeCache,
  isValidSolanaWallet,
  listAllMiners,
  listPayoutBatches,
  calculatePayoutPlan,
  getNextFirstOfMonthIso
} = require('./_lib/store');

async function fetchVaultDeaiBalance(vaultPubkey) {
  if (!vaultPubkey) return { sol: null, deai: null };
  const rpcUrl = process.env.SOLANA_PAYOUT_RPC || SOLANA_DEVNET_RPC;
  const mint = process.env.DEAI_PAYOUT_MINT || TOKEN_MINT;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const [balRes, tokRes] = await Promise.all([
      fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getBalance', params: [vaultPubkey] }),
        signal: controller.signal
      }),
      fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'getTokenAccountsByOwner',
          params: [vaultPubkey, { mint }, { encoding: 'jsonParsed' }]
        }),
        signal: controller.signal
      })
    ]);
    const balJson = balRes.ok ? await balRes.json() : null;
    const tokJson = tokRes.ok ? await tokRes.json() : null;
    const sol = balJson && balJson.result && typeof balJson.result.value === 'number'
      ? Number((balJson.result.value / 1e9).toFixed(4))
      : null;
    const accounts = (tokJson && tokJson.result && tokJson.result.value) || [];
    const deai = accounts.reduce((acc, a) => {
      const amt = a && a.account && a.account.data && a.account.data.parsed && a.account.data.parsed.info && a.account.data.parsed.info.tokenAmount;
      return acc + Number((amt && amt.uiAmount) || 0);
    }, 0);
    return { sol, deai: Number(deai.toFixed(4)) };
  } catch {
    return { sol: null, deai: null };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method Not Allowed' });
  setEdgeCache(res, 30, 60);

  try {
    const vaultPubkey = (process.env.DEAI_PAYOUT_VAULT_WALLET || '').trim() || null;
    const [miners, batches, vaultBal] = await Promise.all([
      listAllMiners(),
      listPayoutBatches(),
      fetchVaultDeaiBalance(vaultPubkey)
    ]);

    const verifiedUnpaid = miners
      .map((m) => ({
        miner: m,
        unpaid_points: Number(Math.max(0, Number(m.total_reward || 0) - Number(m.paid_reward || 0)).toFixed(4))
      }))
      .filter((x) => isValidSolanaWallet(x.miner.wallet) && x.unpaid_points > 0);

    const effectivePool = vaultBal.deai && vaultBal.deai > 0
      ? Math.min(MONTHLY_POOL_BUDGET, vaultBal.deai)
      : MONTHLY_POOL_BUDGET;
    const preview = calculatePayoutPlan(verifiedUnpaid, effectivePool);

    return res.status(200).json({
      schedule: '0 0 1 * *',
      schedule_human: '1st of every month at 00:00 UTC',
      next_payout_utc: getNextFirstOfMonthIso(),
      token_mint: TOKEN_MINT,
      monthly_pool_budget: MONTHLY_POOL_BUDGET,
      vault_configured: Boolean(process.env.DEAI_PAYOUT_SECRET_KEY),
      vault_pubkey: vaultPubkey,
      vault_sol_balance: vaultBal.sol,
      vault_deai_balance: vaultBal.deai,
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
