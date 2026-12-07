const crypto = require('crypto');
const {
  HEARTBEAT_COOLDOWN_MS,
  MAX_REWARD_PER_HEARTBEAT,
  setCors,
  isValidSolanaWallet,
  sanitizeText,
  clampNumber,
  getMinerRecord,
  saveMinerRecord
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
        status: 'REJECTED',
        error: 'Invalid Solana Base58 wallet address.'
      });
    }

    const poiHash = sanitizeText(body.poi_hash, 80, '');
    if (poiHash.length < 8) {
      return res.status(400).json({
        status: 'REJECTED',
        error: 'Missing or invalid poi_hash proof.'
      });
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const existing = await getMinerRecord(wallet);

    if (existing) {
      if (existing.last_poi_hash && existing.last_poi_hash === poiHash) {
        return res.status(200).json({
          status: 'DUPLICATE_PROOF',
          wallet,
          total_reward: Number((existing.total_reward || 0).toFixed(4)),
          epochs: existing.epochs || 0
        });
      }
      const prevHbMs = Date.parse(existing.last_heartbeat_at || '');
      if (Number.isFinite(prevHbMs) && nowMs - prevHbMs < HEARTBEAT_COOLDOWN_MS) {
        return res.status(429).json({
          status: 'RATE_LIMITED',
          wallet,
          total_reward: Number((existing.total_reward || 0).toFixed(4)),
          epochs: existing.epochs || 0
        });
      }
    }

    const reward = Number(clampNumber(body.reward, 0.0001, MAX_REWARD_PER_HEARTBEAT, 0.001).toFixed(4));
    const tflops = Number(clampNumber(body.tflops, 0, 500, 0).toFixed(3));
    const jobId = sanitizeText(body.job_id, 24, '#00000');
    const hardware = sanitizeText(body.hardware, 96, existing ? existing.hardware : 'Compute Node');
    const engineMode = sanitizeText(body.engine_mode, 64, existing ? existing.engine_mode : 'Tensor Matrix Compute');
    const vramGb = Number(clampNumber(body.vram_gb, 0, 1024, existing ? existing.vram_gb : 0).toFixed(2));
    const cuda = body.cuda !== undefined ? Boolean(body.cuda) : Boolean(existing && existing.cuda);
    const nodeId = (existing && existing.node_id) ||
      ('0x' + crypto.createHash('sha256').update(wallet).digest('hex').slice(0, 16).toUpperCase());

    const prevTotal = existing ? Number(existing.total_reward || 0) : 0;
    const prevEpochs = existing ? Number(existing.epochs || 0) : 0;

    const updated = {
      wallet,
      node_id: nodeId,
      hardware,
      engine_mode: engineMode,
      vram_gb: vramGb,
      cuda,
      tflops,
      total_reward: Number((prevTotal + reward).toFixed(4)),
      epochs: prevEpochs + 1,
      last_job_id: jobId,
      last_poi_hash: poiHash,
      first_seen: (existing && existing.first_seen) || nowIso,
      last_seen: nowIso,
      last_heartbeat_at: nowIso
    };

    await saveMinerRecord(updated);

    return res.status(200).json({
      status: 'ACK',
      wallet,
      node_id: nodeId,
      accepted_reward: reward,
      total_reward: updated.total_reward,
      epochs: updated.epochs,
      accepted_poi_hash: poiHash
    });
  } catch (err) {
    return res.status(500).json({
      status: 'ERROR',
      error: 'Heartbeat save failed',
      details: err && err.message ? err.message : String(err)
    });
  }
};
