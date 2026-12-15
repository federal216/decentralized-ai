const {
  TOKEN_MINT,
  ONLINE_WINDOW_MS,
  getPersistenceMode,
  setCors,
  setEdgeCache,
  listAllMiners,
  fetchSolanaDevnetInfo,
  getHalvingScheduleInfo,
  getNextFirstOfMonthIso
} = require('./_lib/store');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method Not Allowed' });
  setEdgeCache(res, 25, 60);

  try {
    const [miners, chain] = await Promise.all([
      listAllMiners(),
      fetchSolanaDevnetInfo()
    ]);

    const now = Date.now();
    const activeMiners = miners.filter((m) => {
      const seenMs = Date.parse(m.last_seen || '');
      return Number.isFinite(seenMs) && now - seenMs <= ONLINE_WINDOW_MS;
    });
    const verifiedMiners = miners.filter((m) => m.wallet_verified === true);
    const llmReadyNodes = activeMiners.filter((m) => m.supports_llm === true);
    const cpuRentalNodes = activeMiners.filter((m) => m.supports_cpu_rental === true);
    const renderReadyNodes = activeMiners.filter((m) => m.supports_render === true);
    const nextPayoutIso = getNextFirstOfMonthIso();
    const halving = getHalvingScheduleInfo(nextPayoutIso);

    const activeComputeTflops = Number(
      activeMiners.reduce((acc, m) => acc + (Number(m.tflops) || 0), 0).toFixed(2)
    );
    const totalMinedRewards = Number(
      miners.reduce((acc, m) => acc + (Number(m.total_reward) || 0), 0).toFixed(4)
    );
    const totalEpochs = miners.reduce((acc, m) => acc + (Number(m.epochs) || 0), 0);

    return res.status(200).json({
      protocol: 'Decentralized AI Mesh ($DEAIM)',
      status: 'DEVNET PROTOTYPE ACTIVE',
      network: 'devnet',
      persistence: getPersistenceMode(),
      solana_slot: chain.slot ? `#${chain.slot.toLocaleString('en-US')}` : null,
      solana_slot_raw: chain.slot,
      token_mint: TOKEN_MINT,
      devnet_supply: chain.supplyUi ? Number(chain.supplyUi).toLocaleString('en-US') : '1,000,000',
      active_gpu_nodes: activeMiners.length,
      llm_ready_nodes: llmReadyNodes.length,
      cpu_rental_nodes: cpuRentalNodes.length,
      render_ready_nodes: renderReadyNodes.length,
      registered_miners: miners.length,
      verified_miners: verifiedMiners.length,
      mesh_compute_tflops: activeComputeTflops,
      total_mined_rewards: totalMinedRewards,
      total_epochs: totalEpochs,
      payout_schedule: '0 0 1 * *',
      next_payout_utc: nextPayoutIso,
      halving_year: halving.halving_year,
      monthly_pool_budget: halving.monthly_budget,
      mining_pool_total: halving.mining_pool_total,
      next_halving_utc: halving.next_halving_utc,
      halving_schedule: halving.schedule_preview,
      hard_supply_cap: '1,000,000 $DEAIM',
      founder_vesting: '500,000 $DEAIM (Planned 1-Yr Cliff + 10%/Yr on Mainnet)',
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    return res.status(500).json({
      error: 'Telemetry unavailable',
      details: err && err.message ? err.message : String(err)
    });
  }
};
