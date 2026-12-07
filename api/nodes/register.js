const crypto = require('crypto');
const {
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
        success: false,
        error: 'Invalid Solana Base58 wallet address.'
      });
    }

    const nowIso = new Date().toISOString();
    const nodeId = '0x' + crypto.createHash('sha256').update(wallet).digest('hex').slice(0, 16).toUpperCase();
    const hardware = sanitizeText(body.hardware, 96, 'Generic Compute Device');
    const engineMode = sanitizeText(body.engine_mode, 64, 'Tensor Matrix Compute');
    const vramGb = Number(clampNumber(body.vram_gb, 0, 1024, 0).toFixed(2));
    const cuda = Boolean(body.cuda);

    const existing = await getMinerRecord(wallet);
    const record = existing
      ? {
          ...existing,
          node_id: nodeId,
          hardware,
          engine_mode: engineMode,
          vram_gb: vramGb,
          cuda,
          last_seen: nowIso
        }
      : {
          wallet,
          node_id: nodeId,
          hardware,
          engine_mode: engineMode,
          vram_gb: vramGb,
          cuda,
          tflops: 0,
          total_reward: 0,
          epochs: 0,
          last_job_id: null,
          last_poi_hash: null,
          first_seen: nowIso,
          last_seen: nowIso
        };

    await saveMinerRecord(record);

    return res.status(200).json({
      success: true,
      node_id: nodeId,
      wallet,
      existing_rewards: Number((record.total_reward || 0).toFixed(4)),
      epochs: record.epochs || 0,
      message: 'Node registered on DecentralizedAI Testnet Ledger'
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: 'Registration failed',
      details: err && err.message ? err.message : String(err)
    });
  }
};
