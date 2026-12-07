const { setCors } = require('../_lib/store');
const { runMonthlyPayout } = require('../_lib/payout');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const cronSecret = process.env.CRON_SECRET;
  const authHeader = req.headers.authorization || '';
  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized cron trigger.'
    });
  }

  // Defense-in-depth if CRON_SECRET isn't set: require Vercel cron user-agent or local dev
  if (!cronSecret && process.env.VERCEL === '1') {
    const ua = String(req.headers['user-agent'] || '');
    if (!ua.includes('vercel-cron')) {
      return res.status(401).json({
        success: false,
        error: 'CRON_SECRET not configured; external invocation blocked.'
      });
    }
  }

  try {
    const query = req.query || {};
    const dryRun = query.dry_run === '1' || query.dry_run === 'true';
    const result = await runMonthlyPayout({
      period: typeof query.period === 'string' ? query.period : undefined,
      dryRun
    });
    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: 'Monthly payout cron failed',
      details: err && err.message ? err.message : String(err)
    });
  }
};
