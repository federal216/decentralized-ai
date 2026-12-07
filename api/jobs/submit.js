const crypto = require('crypto');
const {
  ONLINE_WINDOW_MS,
  setCors,
  sanitizeText,
  clampNumber,
  putJsonBlob,
  listAllMiners,
  checkIpActionLimit,
  executeDeterministicTensorJob
} = require('../_lib/store');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  try {
    const rate = await checkIpActionLimit(req, 'job_submit', 20, 3600 * 1000);
    if (!rate.allowed) {
      return res.status(429).json({
        success: false,
        code: 'JOB_RATE_LIMITED',
        error: 'Prompt dispatch limit reached (max 20/hour per IP). Please wait a bit.'
      });
    }

    const body = req.body || {};
    const taskType = body.task_type === 'tensor_compute' ? 'tensor_compute' : 'llm_prompt';
    const rawPrompt = sanitizeText(body.prompt, 500, '');

    if (taskType === 'llm_prompt' && rawPrompt.length < 3) {
      return res.status(400).json({
        success: false,
        error: 'Please enter a prompt (at least 3 characters).'
      });
    }

    const matrixSize = taskType === 'tensor_compute'
      ? Math.round(clampNumber(body.matrix_size, 24, 96, 48))
      : null;
    const matrixSeed = taskType === 'tensor_compute'
      ? crypto.randomInt(1000, 999999)
      : null;

    const miners = await listAllMiners();
    const nowMs = Date.now();
    const onlineMiners = miners.filter((m) => {
      const seenMs = Date.parse(m.last_seen || '');
      return Number.isFinite(seenMs) && nowMs - seenMs <= ONLINE_WINDOW_MS;
    });
    const onlineLlmNodes = onlineMiners.filter((m) => m.supports_llm === true);

    const jobId = `job_${crypto.randomBytes(8).toString('hex')}`;
    let job = {
      job_id: jobId,
      task_type: taskType,
      prompt: taskType === 'llm_prompt'
        ? rawPrompt
        : `Verify ${matrixSize}x${matrixSize} FP32 Matrix Multiply (Seed #${matrixSeed})`,
      matrix_size: matrixSize,
      matrix_seed: matrixSeed,
      status: 'QUEUED',
      created_at: new Date(nowMs).toISOString(),
      expires_at: nowMs + 90 * 1000,
      assigned_wallet: null,
      assigned_node_id: null,
      assigned_hardware: null,
      model: null,
      response: null,
      latency_ms: null,
      tflops: null,
      poi_hash: null,
      reward_awarded: 0
    };

    // If 0 community miners are currently online, settle tensor_compute immediately on Vercel Cloud
    if (taskType === 'tensor_compute' && onlineMiners.length === 0) {
      job = executeDeterministicTensorJob(job);
    }

    await putJsonBlob(`jobs/${jobId}.json`, job);

    return res.status(200).json({
      success: true,
      job_id: jobId,
      task_type: taskType,
      status: job.status,
      online_nodes: onlineMiners.length,
      online_llm_nodes: onlineLlmNodes.length,
      expires_in_s: 90
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: 'Job submission failed',
      details: err && err.message ? err.message : String(err)
    });
  }
};
