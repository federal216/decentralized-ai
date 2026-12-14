const crypto = require('crypto');
const {
  ONLINE_WINDOW_MS,
  setCors,
  sanitizeText,
  clampNumber,
  putJsonBlob,
  listAllMiners,
  checkIpActionLimit,
  executeCloudFallbackJob
} = require('../_lib/store');

const ALLOWED_TASK_TYPES = new Set(['llm_prompt', 'tensor_compute', 'cpu_compute', 'render_frame']);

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
    const taskType = ALLOWED_TASK_TYPES.has(body.task_type) ? body.task_type : 'llm_prompt';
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
    const cpuWorkUnits = taskType === 'cpu_compute'
      ? Math.round(clampNumber(body.cpu_work_units, 20000, 150000, 60000))
      : null;
    const renderWidth = taskType === 'render_frame'
      ? Math.round(clampNumber(body.render_width, 64, 160, 96))
      : null;
    const renderHeight = taskType === 'render_frame'
      ? Math.round(clampNumber(body.render_height, 36, 90, 54))
      : null;
    const taskSeed = taskType !== 'llm_prompt'
      ? (Number.isFinite(Number(body.matrix_seed)) ? Math.round(clampNumber(body.matrix_seed, 100, 999999, 12345)) : crypto.randomInt(1000, 999999))
      : null;

    const miners = await listAllMiners();
    const nowMs = Date.now();
    const onlineMiners = miners.filter((m) => {
      const seenMs = Date.parse(m.last_seen || '');
      return Number.isFinite(seenMs) && nowMs - seenMs <= ONLINE_WINDOW_MS;
    });
    const onlineLlmNodes = onlineMiners.filter((m) => m.supports_llm === true);
    const onlineCpuNodes = onlineMiners.filter((m) => m.supports_cpu_rental === true);
    const onlineRenderNodes = onlineMiners.filter((m) => m.supports_render === true);

    const jobId = `job_${crypto.randomBytes(8).toString('hex')}`;
    const promptLabel = taskType === 'llm_prompt'
      ? rawPrompt
      : taskType === 'cpu_compute'
        ? `CPU Compute Rental Batch (${cpuWorkUnits.toLocaleString('en-US')} iters, Seed #${taskSeed})`
        : taskType === 'render_frame'
          ? `3D PBR Raytrace Frame (${renderWidth}x${renderHeight}, Seed #${taskSeed})`
          : `Verify ${matrixSize}x${matrixSize} FP32 Matrix Multiply (Seed #${taskSeed})`;

    let job = {
      job_id: jobId,
      task_type: taskType,
      prompt: promptLabel,
      matrix_size: matrixSize,
      matrix_seed: taskSeed,
      cpu_work_units: cpuWorkUnits,
      render_width: renderWidth,
      render_height: renderHeight,
      status: 'QUEUED',
      created_at: new Date(nowMs).toISOString(),
      expires_at: nowMs + 90 * 1000,
      assigned_wallet: null,
      assigned_node_id: null,
      assigned_hardware: null,
      model: null,
      response: null,
      preview_image: null,
      latency_ms: null,
      tflops: null,
      poi_hash: null,
      reward_awarded: 0
    };

    const hasMatchingWorkers = taskType === 'tensor_compute'
      ? onlineMiners.length > 0
      : taskType === 'cpu_compute'
        ? onlineCpuNodes.length > 0
        : taskType === 'render_frame'
          ? onlineRenderNodes.length > 0
          : onlineLlmNodes.length > 0;

    if (taskType !== 'llm_prompt' && !hasMatchingWorkers) {
      job = executeCloudFallbackJob(job);
    }

    await putJsonBlob(`jobs/${jobId}.json`, job);

    return res.status(200).json({
      success: true,
      job_id: jobId,
      task_type: taskType,
      status: job.status,
      online_nodes: onlineMiners.length,
      online_llm_nodes: onlineLlmNodes.length,
      online_cpu_nodes: onlineCpuNodes.length,
      online_render_nodes: onlineRenderNodes.length,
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
