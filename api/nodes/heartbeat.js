const crypto = require('crypto');
const {
  HEARTBEAT_COOLDOWN_MS,
  MAX_REWARD_PER_HEARTBEAT,
  setCors,
  isValidSolanaWallet,
  sanitizeText,
  sanitizeP2pEndpoint,
  clampNumber,
  claimNextPendingJobAtomic,
  getMinerRecord,
  saveMinerRecord,
  createPoiChallenge,
  verifyPoiChallengeSolution
} = require('../_lib/store');

async function claimMatchingPendingJob(wallet, nodeId, hardware, capabilities) {
  try {
    return await claimNextPendingJobAtomic(wallet, nodeId, hardware, capabilities);
  } catch {
    return null;
  }
}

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
    if (!existing) {
      return res.status(403).json({
        status: 'REJECTED',
        code: 'WALLET_NOT_REGISTERED',
        error: 'Register your Solana wallet via /api/nodes/register first to obtain a PoI challenge.'
      });
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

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

    const challengeCheck = verifyPoiChallengeSolution(
      wallet,
      existing.active_challenge,
      body.challenge_nonce,
      body.challenge_solution,
      poiHash
    );
    if (!challengeCheck.ok) {
      return res.status(403).json({
        status: 'REJECTED',
        code: challengeCheck.reason,
        error: `PoI challenge verification failed (${challengeCheck.reason}). Re-register if challenge expired.`
      });
    }

    const reward = Number(clampNumber(body.reward, 0.0001, MAX_REWARD_PER_HEARTBEAT, 0.001).toFixed(4));
    const tflops = Number(clampNumber(body.tflops, 0, 500, 0).toFixed(3));
    const jobId = sanitizeText(body.job_id, 24, '#00000');
    const hardware = sanitizeText(body.hardware, 96, existing.hardware || 'Compute Node');
    const engineMode = sanitizeText(body.engine_mode, 64, existing.engine_mode || 'Tensor Matrix Compute');
    const vramGb = Number(clampNumber(body.vram_gb, 0, 1024, existing.vram_gb || 0).toFixed(2));
    const cpuCores = body.cpu_cores !== undefined ? Math.round(clampNumber(body.cpu_cores, 0, 1024, 0)) : Number(existing.cpu_cores || 0);
    const cuda = body.cuda !== undefined ? Boolean(body.cuda) : Boolean(existing.cuda);
    const supportsLlm = body.supports_llm !== undefined ? Boolean(body.supports_llm) : Boolean(existing.supports_llm);
    const supportsCpuRental = body.supports_cpu_rental !== undefined ? Boolean(body.supports_cpu_rental) : Boolean(existing.supports_cpu_rental);
    const supportsRender = body.supports_render !== undefined ? Boolean(body.supports_render) : Boolean(existing.supports_render);
    const llmModel = body.llm_model !== undefined ? sanitizeText(body.llm_model, 64, null) : (existing.llm_model || null);
    const p2pEndpoint = body.p2p_endpoint !== undefined ? sanitizeP2pEndpoint(body.p2p_endpoint) : (existing.p2p_endpoint || null);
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
      cpu_cores: cpuCores,
      cuda,
      supports_llm: supportsLlm,
      supports_cpu_rental: supportsCpuRental,
      supports_render: supportsRender,
      llm_model: llmModel,
      p2p_endpoint: p2pEndpoint,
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

    const [_, pendingJob] = await Promise.all([
      saveMinerRecord(updated),
      claimMatchingPendingJob(wallet, nodeId, hardware, {
        supports_llm: supportsLlm,
        supports_cpu_rental: supportsCpuRental,
        supports_render: supportsRender
      })
    ]);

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
      next_challenge: nextChallenge,
      pending_job: pendingJob
    });
  } catch (err) {
    return res.status(500).json({
      status: 'ERROR',
      error: 'Heartbeat save failed',
      details: err && err.message ? err.message : String(err)
    });
  }
};
