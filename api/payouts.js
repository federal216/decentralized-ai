const {
  TOKEN_MINT,
  SOLANA_DEVNET_RPC,
  MINING_POOL_TOTAL,
  FIRST_PAYOUT_UTC,
  setCors,
  setEdgeCache,
  isValidSolanaWallet,
  checkIpActionLimit,
  listAllMiners,
  listPayoutBatches,
  calculatePayoutPlan,
  getHalvingScheduleInfo,
  getNextFirstOfMonthIso
} = require('./_lib/store');
const { buildVaultDepositPartialTx } = require('./_lib/solana-spl');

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

  if (req.method === 'POST') {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const rate = await checkIpActionLimit(req, 'vault_deposit_tx', 20, 60 * 60 * 1000);
      if (!rate.allowed) {
        return res.status(429).json({ error: 'Rate limit exceeded for deposit transaction builder.' });
      }
      const body = typeof req.body === 'string'
        ? JSON.parse(req.body || '{}')
        : (req.body || {});
      const sender = typeof body.sender === 'string' ? body.sender.trim() : '';
      const amount = body.amount;

      if (!isValidSolanaWallet(sender)) {
        return res.status(400).json({ error: 'Valid Solana sender wallet is required.' });
      }
      const rpcUrl = process.env.SOLANA_PAYOUT_RPC || SOLANA_DEVNET_RPC;
      const mint = process.env.DEAI_PAYOUT_MINT || TOKEN_MINT;
      const built = await buildVaultDepositPartialTx(
        rpcUrl,
        process.env.DEAI_PAYOUT_SECRET_KEY,
        sender,
        mint,
        amount
      );
      return res.status(200).json({
        success: true,
        mint,
        rpc_url: rpcUrl,
        tx_base64: built.txBase64,
        vault_pubkey: built.vaultPubkey,
        vault_ata: built.vaultAta,
        sender_ata: built.senderAta,
        blockhash: built.blockhash,
        amount_base_units: built.amountBaseUnits
      });
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      const isUserErr = /Insufficient|Amount|Valid Solana/i.test(msg);
      return res.status(isUserErr ? 400 : 500).json({ error: msg });
    }
  }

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

    const nextPayoutIso = getNextFirstOfMonthIso();
    const halving = getHalvingScheduleInfo(nextPayoutIso);
    const activePoolBudget = halving.monthly_budget;
    const effectivePool = vaultBal.deai && vaultBal.deai > 0
      ? Math.min(activePoolBudget, vaultBal.deai)
      : activePoolBudget;
    const preview = calculatePayoutPlan(verifiedUnpaid, effectivePool);

    return res.status(200).json({
      schedule: '0 0 1 * *',
      schedule_human: '1st of every month at 00:00 UTC (first payout Feb 1, 2027 • Annual Halving)',
      first_payout_utc: FIRST_PAYOUT_UTC,
      next_payout_utc: nextPayoutIso,
      token_mint: TOKEN_MINT,
      halving_year: halving.halving_year,
      monthly_pool_budget: activePoolBudget,
      mining_pool_total: MINING_POOL_TOTAL,
      next_halving_utc: halving.next_halving_utc,
      halving_schedule: halving.schedule_preview,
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
