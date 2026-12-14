const {
  setCors,
  setEdgeCache,
  shortenWallet,
  isValidJobId,
  sanitizePreviewImage,
  getJsonBlob,
  putJsonBlob,
  listJsonBlobs,
  executeCloudFallbackJob
} = require('../_lib/store');

function formatPublicJob(job) {
  const now = Date.now();
  let status = job.status;
  if ((status === 'QUEUED' || status === 'PROCESSING') && now > Number(job.expires_at || 0)) {
    status = 'EXPIRED';
  }
  return {
    job_id: job.job_id,
    task_type: job.task_type || 'llm_prompt',
    prompt: job.prompt,
    matrix_size: job.matrix_size || null,
    status,
    assigned_wallet_short: job.assigned_wallet ? shortenWallet(job.assigned_wallet) : (job.assigned_node_id === 'CLOUD-FALLBACK' ? 'Cloud Node' : null),
    assigned_node_id: job.assigned_node_id || null,
    assigned_hardware: job.assigned_hardware || null,
    model: job.model || null,
    response: job.response || null,
    preview_image: sanitizePreviewImage(job.preview_image),
    latency_ms: job.latency_ms || null,
    tflops: job.tflops || null,
    poi_hash: job.poi_hash || null,
    reward_awarded: job.reward_awarded || 0,
    created_at: job.created_at || null,
    completed_at: job.completed_at || null
  };
}

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method Not Allowed' });

  try {
    const query = req.query || {};
    if (query.recent === '1') {
      setEdgeCache(res, 20, 40);
      const jobs = await listJsonBlobs('jobs/', 40);
      const completed = jobs
        .filter((j) => j && j.status === 'COMPLETED' && j.response)
        .sort((a, b) => String(b.completed_at || '').localeCompare(String(a.completed_at || '')))
        .slice(0, 6)
        .map(formatPublicJob);

      return res.status(200).json({ count: completed.length, jobs: completed });
    }

    res.setHeader('Cache-Control', 'no-store');
    const id = typeof query.id === 'string' ? query.id.trim() : '';
    if (!isValidJobId(id)) {
      return res.status(400).json({ error: 'Invalid or missing job id.' });
    }

    let job = await getJsonBlob(`jobs/${id}.json`);
    if (!job) {
      return res.status(404).json({ error: 'Job not found.' });
    }

    // If an external community miner hasn't claimed a deterministic compute/render job within 6s, resolve via Cloud fallback
    const ageMs = Date.now() - Date.parse(job.created_at || '');
    if (job.task_type !== 'llm_prompt' && job.status === 'QUEUED' && Number.isFinite(ageMs) && ageMs >= 6000) {
      job = executeCloudFallbackJob(job);
      await putJsonBlob(`jobs/${id}.json`, job);
    }

    return res.status(200).json(formatPublicJob(job));
  } catch (err) {
    return res.status(500).json({
      error: 'Job status lookup failed',
      details: err && err.message ? err.message : String(err)
    });
  }
};
