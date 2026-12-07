const {
  setCors,
  isValidSolanaWallet,
  isValidJobId,
  sanitizeText,
  clampNumber,
  getJsonBlob,
  putJsonBlob,
  getMinerRecord,
  saveMinerRecord,
  createPoiChallenge,
  verifyPoiChallengeSolution
} = require('../_lib/store');

const LIVE_JOB_REWARD = 0.025;

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  try {
    const body = req.body || {};
    const wallet = typeof body.wallet === 'string' ? body.wallet.trim() : '';
    const jobId = typeof body.job_id === 'string' ? body.job_id.trim() : '';

    if (!isValidSolanaWallet(wallet)) {
      return res.status(400).json({ status: 'REJECTED', error: 'Invalid Solana wallet.' });
    }
    if (!isValidJobId(jobId)) {
      return res.status(400).json({ status: 'REJECTED', error: 'Invalid job_id.' });
    }

    const poiHash = sanitizeText(body.poi_hash, 80, '');
    if (poiHash.length < 8) {
      return res.status(400).json({ status: 'REJECTED', error: 'Invalid poi_hash proof.' });
    }

    const [miner, job] = await Promise.all([
      getMinerRecord(wallet),
      getJsonBlob(`jobs/${jobId}.json`)
    ]);

    if (!miner) {
      return res.status(403).json({ status: 'REJECTED', code: 'WALLET_NOT_REGISTERED', error: 'Wallet not registered.' });
    }
    if (!job) {
      return res.status(404).json({ status: 'REJECTED', error: 'Job not found.' });
    }
    if (job.status === 'COMPLETED') {
      return res.status(200).json({
        status: 'ALREADY_COMPLETED',
        total_reward: Number((miner.total_reward || 0).toFixed(4)),
        next_challenge: miner.active_challenge || createPoiChallenge()
      });
    }
    if (job.assigned_wallet !== wallet) {
      return res.status(403).json({ status: 'REJECTED', error: 'Job is assigned to a different node.' });
    }

    const challengeCheck = verifyPoiChallengeSolution(
      wallet,
      miner.active_challenge,
      body.challenge_nonce,
      body.challenge_solution,
      poiHash
    );
    if (!challengeCheck.ok) {
      const freshChallenge = createPoiChallenge();
      await saveMinerRecord({ ...miner, active_challenge: freshChallenge });
      return res.status(403).json({
        status: 'REJECTED',
        code: challengeCheck.reason,
        error: `PoI challenge verification failed (${challengeCheck.reason}).`,
        next_challenge: freshChallenge
      });
    }

    const rawResponse = typeof body.response === 'string' ? body.response.trim().slice(0, 3000) : '';
    if (!rawResponse) {
      return res.status(400).json({ status: 'REJECTED', error: 'Missing execution response.' });
    }

    const nowIso = new Date().toISOString();
    const modelUsed = sanitizeText(body.model, 80, 'Local Compute Engine');
    const latencyMs = Math.round(clampNumber(body.latency_ms, 1, 180000, 100));
    const tflops = Number(clampNumber(body.tflops, 0, 500, miner.tflops || 0).toFixed(3));

    const completedJob = {
      ...job,
      status: 'COMPLETED',
      model: modelUsed,
      response: rawResponse,
      latency_ms: latencyMs,
      tflops,
      poi_hash: poiHash,
      reward_awarded: LIVE_JOB_REWARD,
      completed_at: nowIso
    };

    const nextChallenge = createPoiChallenge();
    const updatedMiner = {
      ...miner,
      tflops,
      total_reward: Number(((Number(miner.total_reward || 0)) + LIVE_JOB_REWARD).toFixed(4)),
      epochs: Number(miner.epochs || 0) + 1,
      jobs_completed: Number(miner.jobs_completed || 0) + 1,
      last_poi_hash: poiHash,
      active_challenge: nextChallenge,
      last_seen: nowIso
    };

    await Promise.all([
      putJsonBlob(`jobs/${jobId}.json`, completedJob),
      saveMinerRecord(updatedMiner)
    ]);

    return res.status(200).json({
      status: 'COMPLETED',
      job_id: jobId,
      reward_awarded: LIVE_JOB_REWARD,
      total_reward: updatedMiner.total_reward,
      epochs: updatedMiner.epochs,
      jobs_completed: updatedMiner.jobs_completed,
      next_challenge: nextChallenge
    });
  } catch (err) {
    return res.status(500).json({
      status: 'ERROR',
      error: 'Job completion failed',
      details: err && err.message ? err.message : String(err)
    });
  }
};
