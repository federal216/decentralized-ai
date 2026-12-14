const {
  ONLINE_WINDOW_MS,
  setCors,
  setEdgeCache,
  shortenWallet,
  listAllMiners
} = require('../_lib/store');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method Not Allowed' });
  setEdgeCache(res, 25, 60);

  try {
    const miners = await listAllMiners();
    const now = Date.now();

    const walletQuery = req.query && typeof req.query.wallet === 'string' ? req.query.wallet.trim() : '';
    const ranked = miners
      .slice()
      .sort((a, b) => (Number(b.total_reward) || 0) - (Number(a.total_reward) || 0))
      .map((m, idx) => {
        const seenMs = Date.parse(m.last_seen || '');
        const online = Number.isFinite(seenMs) && now - seenMs <= ONLINE_WINDOW_MS;
        const totalMined = Number((Number(m.total_reward) || 0).toFixed(4));
        const paid = Number((Number(m.paid_reward) || 0).toFixed(4));
        return {
          rank: idx + 1,
          wallet: m.wallet,
          wallet_short: shortenWallet(m.wallet),
          node_id: m.node_id,
          hardware: m.hardware || 'Compute Node',
          engine_mode: m.engine_mode || 'Tensor Matrix Compute',
          tflops: Number((Number(m.tflops) || 0).toFixed(3)),
          mined: totalMined,
          paid_deai: paid,
          unpaid_points: Number(Math.max(0, totalMined - paid).toFixed(4)),
          wallet_verified: Boolean(m.wallet_verified),
          verified_cluster: m.verified_cluster || null,
          cpu_cores: Number(m.cpu_cores || 0),
          supports_llm: Boolean(m.supports_llm),
          supports_cpu_rental: Boolean(m.supports_cpu_rental),
          supports_render: Boolean(m.supports_render),
          llm_model: m.llm_model || null,
          p2p_endpoint: m.p2p_endpoint || null,
          jobs_completed: Number(m.jobs_completed || 0),
          epochs: Number(m.epochs || 0),
          online,
          last_seen: m.last_seen || null
        };
      });

    const sorted = ranked.slice(0, 200);
    const matchedMiner = walletQuery ? ranked.find((r) => r.wallet === walletQuery) || null : null;

    return res.status(200).json({
      total_count: ranked.length,
      count: sorted.length,
      matched_miner: matchedMiner,
      leaders: sorted
    });
  } catch (err) {
    return res.status(500).json({
      error: 'Leaderboard unavailable',
      details: err && err.message ? err.message : String(err)
    });
  }
};
