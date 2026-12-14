const crypto = require('crypto');
const {
  setCors,
  isValidSolanaWallet,
  sanitizeText,
  sanitizeP2pEndpoint,
  clampNumber,
  getMinerRecord,
  saveMinerRecord,
  checkAndRecordIpWallet,
  createPoiChallenge
} = require('../_lib/store');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  try {
    const body = req.body || {};
    const wallet = typeof body.wallet === 'string' ? body.wallet.trim() : '';

    if (!isValidSolanaWallet(wallet)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_WALLET',
        error: 'Invalid Solana Ed25519 Base58 wallet address (Phantom / Solflare address required).'
      });
    }

    // 1. Automatic IP anti-sybil limit (max 5 unique wallets / 24h per IP)
    const ipCheck = await checkAndRecordIpWallet(req, wallet);
    if (!ipCheck.allowed) {
      return res.status(429).json({
        success: false,
        code: 'IP_WALLET_LIMIT_REACHED',
        error: `Anti-bot limit: max ${ipCheck.limit} distinct wallets per IP within 24h.`
      });
    }

    const existing = await getMinerRecord(wallet);
    const nowIso = new Date().toISOString();

    // 2. Any valid Solana Ed25519 wallet (e.g. brand-new Phantom wallet) passes cleanly
    const challenge = createPoiChallenge();
    const nodeId = '0x' + crypto.createHash('sha256').update(wallet).digest('hex').slice(0, 16).toUpperCase();
    const hardware = sanitizeText(body.hardware, 96, 'Generic Compute Device');
    const engineMode = sanitizeText(body.engine_mode, 64, 'Tensor Matrix Compute');
    const vramGb = Number(clampNumber(body.vram_gb, 0, 1024, 0).toFixed(2));
    const cpuCores = Math.round(clampNumber(body.cpu_cores, 0, 1024, 0));
    const cuda = Boolean(body.cuda);
    const supportsLlm = Boolean(body.supports_llm);
    const supportsCpuRental = Boolean(body.supports_cpu_rental);
    const supportsRender = Boolean(body.supports_render);
    const llmModel = sanitizeText(body.llm_model, 64, null);
    const p2pEndpoint = sanitizeP2pEndpoint(body.p2p_endpoint);

    const record = existing
      ? {
          ...existing,
          node_id: nodeId,
          hardware,
          engine_mode: engineMode,
          vram_gb: vramGb,
          cpu_cores: cpuCores || Number(existing.cpu_cores || 0),
          cuda,
          supports_llm: supportsLlm,
          supports_cpu_rental: supportsCpuRental,
          supports_render: supportsRender,
          llm_model: llmModel,
          p2p_endpoint: p2pEndpoint !== null ? p2pEndpoint : (existing.p2p_endpoint || null),
          wallet_verified: true,
          verified_cluster: 'solana-ed25519',
          wallet_verified_at: existing.wallet_verified_at || nowIso,
          paid_reward: Number(existing.paid_reward || 0),
          active_challenge: challenge,
          last_seen: nowIso
        }
      : {
          wallet,
          node_id: nodeId,
          hardware,
          engine_mode: engineMode,
          vram_gb: vramGb,
          cpu_cores: cpuCores,
          cuda,
          supports_llm: supportsLlm,
          supports_cpu_rental: supportsCpuRental,
          supports_render: supportsRender,
          llm_model: llmModel,
          p2p_endpoint: p2pEndpoint,
          wallet_verified: true,
          verified_cluster: 'solana-ed25519',
          wallet_verified_at: nowIso,
          tflops: 0,
          total_reward: 0,
          paid_reward: 0,
          epochs: 0,
          jobs_completed: 0,
          last_job_id: null,
          last_poi_hash: null,
          active_challenge: challenge,
          first_seen: nowIso,
          last_seen: nowIso
        };

    await saveMinerRecord(record);

    return res.status(200).json({
      success: true,
      node_id: nodeId,
      wallet,
      wallet_verified: true,
      verified_cluster: 'solana-ed25519',
      existing_rewards: Number((record.total_reward || 0).toFixed(4)),
      paid_rewards: Number((record.paid_reward || 0).toFixed(4)),
      unpaid_rewards: Number(Math.max(0, (record.total_reward || 0) - (record.paid_reward || 0)).toFixed(4)),
      epochs: record.epochs || 0,
      challenge,
      message: 'Solana wallet validated & registered on Testnet Ledger'
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: 'Registration failed',
      details: err && err.message ? err.message : String(err)
    });
  }
};
