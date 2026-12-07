const crypto = require('crypto');
const {
  HEARTBEAT_COOLDOWN_MS,
  MAX_REWARD_PER_HEARTBEAT,
  setCors,
  isValidSolanaWallet,
  sanitizeText,
  clampNumber,
  getMinerRecord,
  saveMinerRecord,
  createPoiChallenge,
  verifyPoiChallengeSolution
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
        code: 'INVALID_WALLET',
        error: 'Invalid Solana Ed25519 Base58 wallet address.'
      });
    }

    const poiHash = sanitizeText(body.poi_hash, 80, '');
    if (poiHash.length < 8) {
      return res.status(400).json({
        status: 'REJECTED',
        code: 'INVALID_POI_HASH',
        error: 'Missing or invalid poi_hash proof.'
      });
    }

    const existing = await getMinerRecord(wallet);
    if (!existing || existing.wallet_verified !== true) {
      return res.status(403).json({
        status: 'REJECTED',
        code: 'WALLET_UNVERIFIED',
        error: 'Wallet is not verified. Register via /api/nodes/register with an active Solana wallet first.'
      });
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (existing.last_poi_hash && existing.last_poi_hash === poiHash) {
      return res.status(200).json({
        status: 'DUPLICATE_PROOF',
        wallet,
        total_reward: Number((existing.total_reward || 0).toFixed(4)),
        epochs: existing.epochs || 0,
        next_challenge: existing.active_challenge || createPoiChallenge()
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

    const challengeCheck = verifyPoiChallengeSolution(
      wallet,
      existing.active_challenge,
      body.challenge_nonce,
      body.challenge_solution,
      poiHash
    );
    if (!challengeCheck.ok) {
      const freshChallenge = createPoiChallenge();
      await saveMinerRecord({ ...existing, active_challenge: freshChallenge });
      return res.status(403).json({
        status: 'REJECTED',
        code: challengeCheck.reason,
        error: `PoI challenge verification failed (${challengeCheck.reason}).`,
        next_challenge: freshChallenge
      });
    }

    const reward = Number(clampNumber(body.reward, 0.0001, MAX_REWARD_PER_HEARTBEAT, 0.001).toFixed(4));
    const tflops = Number(clampNumber(body.tflops, 0, 500, 0).toFixed(3));
    const jobId = sanitizeText(body.job_id, 24, '#00000');
    const hardware = sanitizeText(body.hardware, 96, existing.hardware || 'Compute Node');
    const engineMode = sanitizeText(body.engine_mode, 64, existing.engine_mode || 'Tensor Matrix Compute');
    const vramGb = Number(clampNumber(body.vram_gb, 0, 1024, existing.vram_gb || 0).toFixed(2));
    const cuda = body.cuda !== undefined ? Boolean(body.cuda) : Boolean(existing.cuda);
    const nodeId = existing.node_id ||
      ('0x' + crypto.createHash('sha256').update(wallet).digest('hex').slice(0, 16).toUpperCase());

    const prevTotal = Number(existing.total_reward || 0);
    const prevPaid = Number(existing.paid_reward || 0);
    const prevEpochs = Number(existing.epochs || 0);
    const nextChallenge = createPoiChallenge();

    const updated = {
      ...existing,
      wallet,
      node_id: nodeId,
      hardware,
      engine_mode: engineMode,
      vram_gb: vramGb,
      cuda,
      tflops,
      total_reward: Number((prevTotal + reward).toFixed(4)),
      paid_reward: prevPaid,
      epochs: prevEpochs + 1,
      last_job_id: jobId,
      last_poi_hash: poiHash,
      active_challenge: nextChallenge,
      first_seen: existing.first_seen || nowIso,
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
      paid_reward: updated.paid_reward,
      unpaid_reward: Number(Math.max(0, updated.total_reward - updated.paid_reward).toFixed(4)),
      epochs: updated.epochs,
      accepted_poi_hash: poiHash,
      next_challenge: nextChallenge
    });
  } catch (err) {
    return res.status(500).json({
      status: 'ERROR',
      error: 'Heartbeat save failed',
      details: err && err.message ? err.message : String(err)
    });
  }
};
