const crypto = require('crypto');
const { neon } = require('@neondatabase/serverless');

const TOKEN_MINT = 'HjZ8bYi9LRKRDrvid12wXA2tqFbxzqLdSxcXU736bFgL';
const SOLANA_MAINNET_RPC = process.env.SOLANA_MAINNET_RPC || 'https://api.mainnet-beta.solana.com';
const SOLANA_DEVNET_RPC = process.env.SOLANA_DEVNET_RPC || 'https://api.devnet.solana.com';
const BASE58_WALLET_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map([...BASE58_ALPHABET].map((ch, idx) => [ch, BigInt(idx)]));

const ED25519_P = (1n << 255n) - 19n;
const modP = (a, m = ED25519_P) => ((a % m) + m) % m;
function powModP(base, exp, m = ED25519_P) {
  let res = 1n;
  let b = modP(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) res = modP(res * b, m);
    b = modP(b * b, m);
    e >>= 1n;
  }
  return res;
}
const ED25519_D = modP(-121665n * powModP(121666n, ED25519_P - 2n));

function decodeBase58(str) {
  if (typeof str !== 'string' || !str) return null;
  let num = 0n;
  for (const ch of str) {
    const val = BASE58_MAP.get(ch);
    if (val === undefined) return null;
    num = num * 58n + val;
  }
  const bytes = [];
  while (num > 0n) {
    bytes.push(Number(num & 0xffn));
    num >>= 8n;
  }
  for (const ch of str) {
    if (ch === '1') bytes.push(0);
    else break;
  }
  return Uint8Array.from(bytes.reverse());
}

function isOnEd25519Curve(bytes) {
  if (!bytes || bytes.length !== 32) return false;
  let y = 0n;
  for (let i = 0; i < 31; i++) y |= BigInt(bytes[i]) << BigInt(8 * i);
  y |= BigInt(bytes[31] & 0x7f) << BigInt(8 * 31);
  if (y >= ED25519_P) return false;
  const y2 = modP(y * y);
  const u = modP(y2 - 1n);
  const v = modP(ED25519_D * y2 + 1n);
  const x2 = modP(u * powModP(v, ED25519_P - 2n));
  if (x2 === 0n) return (bytes[31] & 0x80) === 0;
  return powModP(x2, (ED25519_P - 1n) >> 1n) === 1n;
}

const ONLINE_WINDOW_MS = 120 * 1000;
const HEARTBEAT_COOLDOWN_MS = 8000;
const MAX_REWARD_PER_HEARTBEAT = 0.05;
const CACHE_TTL_MS = 4000;

const MIN_VERIFY_LAMPORTS = 1_000_000; // 0.001 SOL
const WALLET_VERIFY_TTL_MS = 24 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const CHALLENGE_PREFIX = '000';
const MAX_WALLETS_PER_IP_24H = 50;
const IP_WINDOW_MS = 24 * 60 * 60 * 1000;
const JOB_ID_RE = /^job_[a-f0-9]{16}$/;
const MONTHLY_POOL_BUDGET = Number(process.env.DEAI_MONTHLY_POOL || 10416);

const memoryJsonStore = new Map();
let cachedMiners = null;
let cachedAt = 0;
let sqlClient = null;
let schemaReady = false;

function getDatabaseUrl() {
  return (process.env.DATABASE_URL || process.env.POSTGRES_URL || '').trim();
}

function getPersistenceMode() {
  return getDatabaseUrl() ? 'neon-postgres' : 'memory';
}

function hasBlobCredentials() {
  return Boolean(getDatabaseUrl());
}

async function getSql() {
  const url = getDatabaseUrl();
  if (!url) return null;
  if (!sqlClient) {
    sqlClient = neon(url);
  }
  if (!schemaReady) {
    await sqlClient.query(
      'CREATE TABLE IF NOT EXISTS deai_kv (key TEXT PRIMARY KEY, prefix TEXT NOT NULL, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())'
    );
    await sqlClient.query(
      'CREATE INDEX IF NOT EXISTS idx_deai_kv_prefix_updated ON deai_kv(prefix, updated_at DESC)'
    );
    await sqlClient.query(
      "CREATE INDEX IF NOT EXISTS idx_deai_kv_prefix_status ON deai_kv(prefix, ((data->>'status')))"
    );
    schemaReady = true;
  }
  return sqlClient;
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
}

function setEdgeCache(res, sMaxAge = 25, staleWhileRevalidate = 60) {
  res.setHeader(
    'Cache-Control',
    `public, s-maxage=${sMaxAge}, stale-while-revalidate=${staleWhileRevalidate}`
  );
}

function isValidSolanaWallet(wallet) {
  if (typeof wallet !== 'string') return false;
  const trimmed = wallet.trim();
  if (!BASE58_WALLET_RE.test(trimmed)) return false;
  const bytes = decodeBase58(trimmed);
  return isOnEd25519Curve(bytes);
}

function shortenWallet(wallet) {
  if (!wallet || wallet.length <= 10) return wallet || '';
  return `${wallet.slice(0, 4)}...${wallet.slice(-4)}`;
}

function sanitizeText(val, maxLen, fallback) {
  if (typeof val !== 'string') return fallback;
  const cleaned = val.replace(/[\r\n\t]+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, maxLen) : fallback;
}

function sanitizeP2pEndpoint(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 160 || !trimmed.startsWith('https://')) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    const host = (u.hostname || '').toLowerCase();
    if (!host || !host.includes('.') || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
      return null;
    }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
      return null;
    }
    const cleanPath = (u.pathname || '').replace(/\/+$/, '');
    return `${u.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

function clampNumber(val, min, max, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function extractPrefix(pathname) {
  const idx = pathname.indexOf('/');
  return idx >= 0 ? pathname.slice(0, idx + 1) : '';
}

async function getJsonBlob(pathname) {
  const sql = await getSql();
  if (!sql) {
    return memoryJsonStore.get(pathname) || null;
  }
  const rows = await sql.query('SELECT data FROM deai_kv WHERE key = $1 LIMIT 1', [pathname]);
  return rows && rows.length ? rows[0].data : null;
}

async function putJsonBlob(pathname, payload) {
  if (pathname.startsWith('miners/')) {
    cachedMiners = null;
    cachedAt = 0;
  }
  const sql = await getSql();
  if (!sql) {
    memoryJsonStore.set(pathname, payload);
    return;
  }
  const prefix = extractPrefix(pathname);
  await sql.query(
    'INSERT INTO deai_kv (key, prefix, data, updated_at) VALUES ($1, $2, $3::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()',
    [pathname, prefix, JSON.stringify(payload)]
  );
}

async function listJsonBlobs(prefix, maxCount = 500) {
  const sql = await getSql();
  if (!sql) {
    const arr = [];
    for (const [k, v] of memoryJsonStore.entries()) {
      if (k.startsWith(prefix)) arr.push(v);
    }
    return arr.slice(0, maxCount);
  }

  const rows = await sql.query(
    'SELECT data FROM deai_kv WHERE prefix = $1 ORDER BY updated_at DESC LIMIT $2',
    [prefix, maxCount]
  );
  return (rows || []).map((r) => r.data).filter(Boolean);
}

async function getMinerRecord(wallet) {
  return getJsonBlob(`miners/${wallet}.json`);
}

async function saveMinerRecord(record) {
  return putJsonBlob(`miners/${record.wallet}.json`, record);
}

async function listAllMiners() {
  const now = Date.now();
  if (cachedMiners && now - cachedAt < CACHE_TTL_MS) {
    return cachedMiners;
  }
  const rows = (await listJsonBlobs('miners/', 5000)).filter((m) => m && m.wallet);
  cachedMiners = rows;
  cachedAt = now;
  return rows;
}

async function claimNextPendingJobAtomic(wallet, nodeId, hardware, supportsLlm) {
  const sql = await getSql();
  const nowMs = Date.now();
  if (!sql) {
    const jobs = await listJsonBlobs('jobs/', 25);
    const candidates = jobs
      .filter((j) =>
        j &&
        j.status === 'QUEUED' &&
        nowMs <= Number(j.expires_at || 0) &&
        (j.task_type === 'tensor_compute' || (j.task_type === 'llm_prompt' && supportsLlm))
      )
      .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
    if (!candidates.length) return null;
    const picked = candidates[0];
    const claimed = {
      ...picked,
      status: 'PROCESSING',
      assigned_wallet: wallet,
      assigned_node_id: nodeId,
      assigned_hardware: hardware,
      claimed_at: new Date(nowMs).toISOString(),
      expires_at: nowMs + 90 * 1000
    };
    await putJsonBlob(`jobs/${picked.job_id}.json`, claimed);
    return {
      job_id: claimed.job_id,
      task_type: claimed.task_type || 'llm_prompt',
      prompt: claimed.prompt,
      matrix_size: claimed.matrix_size || null,
      matrix_seed: claimed.matrix_seed || null
    };
  }

  const rows = await sql.query(
    "SELECT key, data FROM deai_kv WHERE prefix = 'jobs/' AND data->>'status' = 'QUEUED' ORDER BY updated_at ASC LIMIT 5"
  );
  for (const row of rows || []) {
    const j = row && row.data;
    if (!j || nowMs > Number(j.expires_at || 0)) continue;
    if (!(j.task_type === 'tensor_compute' || (j.task_type === 'llm_prompt' && supportsLlm))) continue;
    const processing = {
      ...j,
      status: 'PROCESSING',
      assigned_wallet: wallet,
      assigned_node_id: nodeId,
      assigned_hardware: hardware,
      claimed_at: new Date(nowMs).toISOString(),
      expires_at: nowMs + 90 * 1000
    };
    const updatedRows = await sql.query(
      "UPDATE deai_kv SET data = $2::jsonb, updated_at = NOW() WHERE key = $1 AND data->>'status' = 'QUEUED' RETURNING data",
      [row.key, JSON.stringify(processing)]
    );
    if (updatedRows && updatedRows.length) {
      return {
        job_id: processing.job_id,
        task_type: processing.task_type || 'llm_prompt',
        prompt: processing.prompt,
        matrix_size: processing.matrix_size || null,
        matrix_seed: processing.matrix_seed || null
      };
    }
  }
  return null;
}

async function listPayoutBatches() {
  const rows = (await listJsonBlobs('payouts/', 100)).filter((p) => p && p.period);
  return rows.sort((a, b) => String(b.period).localeCompare(String(a.period)));
}

async function rpcCall(rpcUrl, method, params = [], timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: controller.signal
    });
    if (!res.ok) return { ok: false };
    const json = await res.json();
    if (json.error) return { ok: false };
    return { ok: true, result: json.result };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

async function checkClusterActivity(rpcUrl, wallet) {
  const [balRes, sigRes] = await Promise.all([
    rpcCall(rpcUrl, 'getBalance', [wallet, { commitment: 'confirmed' }], 4500),
    rpcCall(rpcUrl, 'getSignaturesForAddress', [wallet, { limit: 1 }], 4500)
  ]);

  if (!balRes.ok && !sigRes.ok) {
    return { ok: false, hasActivity: false, balanceLamports: 0, txCount: 0 };
  }

  const balanceLamports = balRes.ok && balRes.result && typeof balRes.result.value === 'number'
    ? balRes.result.value
    : 0;
  const txCount = sigRes.ok && Array.isArray(sigRes.result) ? sigRes.result.length : 0;
  const hasActivity = balanceLamports >= MIN_VERIFY_LAMPORTS || txCount > 0;
  return { ok: true, hasActivity, balanceLamports, txCount };
}

async function verifySolanaWalletOnChain(wallet) {
  const [mainnet, devnet] = await Promise.all([
    checkClusterActivity(SOLANA_MAINNET_RPC, wallet),
    checkClusterActivity(SOLANA_DEVNET_RPC, wallet)
  ]);

  const checkedAt = new Date().toISOString();
  if (mainnet.hasActivity || devnet.hasActivity) {
    const cluster = mainnet.hasActivity && devnet.hasActivity
      ? 'mainnet+devnet'
      : (mainnet.hasActivity ? 'mainnet' : 'devnet');
    return {
      status: 'VERIFIED',
      verified: true,
      cluster,
      mainnet_sol: Number((mainnet.balanceLamports / 1e9).toFixed(4)),
      devnet_sol: Number((devnet.balanceLamports / 1e9).toFixed(4)),
      checked_at: checkedAt
    };
  }

  if (!mainnet.ok && !devnet.ok) {
    return { status: 'RPC_ERROR', verified: false, checked_at: checkedAt };
  }

  return {
    status: 'EMPTY',
    verified: false,
    mainnet_sol: Number((mainnet.balanceLamports / 1e9).toFixed(4)),
    devnet_sol: Number((devnet.balanceLamports / 1e9).toFixed(4)),
    checked_at: checkedAt
  };
}

function getClientIpHash(req) {
  const fwd = req.headers['x-forwarded-for'];
  const raw = typeof fwd === 'string' && fwd.length
    ? fwd.split(',')[0].trim()
    : (req.headers['x-real-ip'] || (req.socket && req.socket.remoteAddress) || 'unknown');
  const ip = String(raw).replace(/^::ffff:/, '').split(':')[0] || 'unknown';
  if (!ip || ip === 'unknown' || ip === '127.0.0.1') return null;
  return crypto.createHash('sha256').update(`deai-ip:${ip}`).digest('hex').slice(0, 24);
}

async function checkAndRecordIpWallet(req, wallet) {
  const ipHash = getClientIpHash(req);
  if (!ipHash) {
    return { allowed: true, count: 1, limit: MAX_WALLETS_PER_IP_24H };
  }

  const blobPath = `ratelimits/${ipHash}.json`;
  const now = Date.now();

  let rec;
  try {
    rec = (await getJsonBlob(blobPath)) || { wallets: {} };
  } catch {
    rec = { wallets: {} };
  }

  const active = {};
  for (const [w, ts] of Object.entries(rec.wallets || {})) {
    if (now - Number(ts) < IP_WINDOW_MS) active[w] = Number(ts);
  }

  if (active[wallet]) {
    active[wallet] = now;
    await putJsonBlob(blobPath, { wallets: active, updated_at: new Date(now).toISOString() });
    return { allowed: true, count: Object.keys(active).length, limit: MAX_WALLETS_PER_IP_24H };
  }

  const count = Object.keys(active).length;
  if (count >= MAX_WALLETS_PER_IP_24H) {
    return { allowed: false, count, limit: MAX_WALLETS_PER_IP_24H };
  }

  active[wallet] = now;
  await putJsonBlob(blobPath, { wallets: active, updated_at: new Date(now).toISOString() });
  return { allowed: true, count: count + 1, limit: MAX_WALLETS_PER_IP_24H };
}

async function checkIpActionLimit(req, namespace, maxCount, windowMs) {
  const ipHash = getClientIpHash(req);
  if (!ipHash) return { allowed: true, remaining: maxCount };

  const blobPath = `ratelimits/${namespace}_${ipHash}.json`;
  const now = Date.now();
  let rec;
  try {
    rec = (await getJsonBlob(blobPath)) || { hits: [] };
  } catch {
    rec = { hits: [] };
  }

  const recent = (Array.isArray(rec.hits) ? rec.hits : []).filter((ts) => now - Number(ts) < windowMs);
  if (recent.length >= maxCount) {
    return { allowed: false, remaining: 0 };
  }
  recent.push(now);
  await putJsonBlob(blobPath, { hits: recent });
  return { allowed: true, remaining: maxCount - recent.length };
}

function isValidJobId(jobId) {
  return typeof jobId === 'string' && JOB_ID_RE.test(jobId.trim());
}

function executeDeterministicTensorJob(job) {
  const size = Math.max(24, Math.min(96, Math.round(Number(job.matrix_size || 48))));
  const seed = Math.round(Number(job.matrix_seed || 12345));
  const t0 = Date.now();

  const a = Array.from({ length: size }, (_, i) =>
    Array.from({ length: size }, (_, j) => Math.sin((i + 1) * (j + 1) + seed))
  );
  const b = Array.from({ length: size }, (_, i) =>
    Array.from({ length: size }, (_, j) => Math.cos((i + 1) + (j + 1) * seed))
  );

  let traceVal = 0;
  let cornerVal = 0;
  for (let i = 0; i < size; i++) {
    const rowA = a[i];
    for (let j = 0; j < size; j++) {
      let s = 0;
      for (let k = 0; k < size; k++) s += rowA[k] * b[k][j];
      if (i === j) traceVal += s;
      if (i === 0 && j === 0) cornerVal = s;
    }
  }

  const latencyMs = Math.max(1, Date.now() - t0);
  const digest = crypto
    .createHash('sha256')
    .update(`${seed}:${size}:${cornerVal.toFixed(6)}:${traceVal.toFixed(6)}`)
    .digest('hex')
    .slice(0, 16);
  const poiHash = crypto
    .createHash('sha256')
    .update(`vercel-cloud|${job.job_id}|${digest}|${Date.now()}`)
    .digest('hex')
    .slice(0, 16);

  return {
    ...job,
    status: 'COMPLETED',
    assigned_wallet: null,
    assigned_node_id: 'CLOUD-FALLBACK',
    assigned_hardware: 'Vercel Cloud Serverless (No Home PC Needed)',
    model: 'Vercel Cloud Tensor Fallback',
    response: `Verified ${size}x${size} FP32 Matrix Multiply (Seed #${seed}) | Trace=${traceVal.toFixed(4)} | Corner=${cornerVal.toFixed(4)} | Digest=0x${digest}`,
    latency_ms: latencyMs,
    tflops: Number(((2 * (size ** 3)) / (Math.max(1, latencyMs) * 1e9)).toFixed(4)),
    poi_hash: poiHash,
    reward_awarded: 0,
    completed_at: new Date().toISOString()
  };
}

function createPoiChallenge() {
  const now = Date.now();
  return {
    nonce: crypto.randomBytes(16).toString('hex'),
    prefix: CHALLENGE_PREFIX,
    issued_at: now,
    expires_at: now + CHALLENGE_TTL_MS
  };
}

function verifyPoiChallengeSolution(wallet, challenge, nonce, solution, poiHash) {
  if (!challenge || typeof challenge.nonce !== 'string') {
    return { ok: false, reason: 'NO_ACTIVE_CHALLENGE' };
  }
  if (typeof nonce !== 'string' || nonce !== challenge.nonce) {
    return { ok: false, reason: 'CHALLENGE_MISMATCH' };
  }
  if (Date.now() > Number(challenge.expires_at || 0)) {
    return { ok: false, reason: 'CHALLENGE_EXPIRED' };
  }
  if (typeof solution !== 'string' || !solution.trim() || solution.length > 32) {
    return { ok: false, reason: 'INVALID_SOLUTION_FORMAT' };
  }
  const digest = crypto
    .createHash('sha256')
    .update(`${nonce}:${wallet}:${poiHash}:${solution.trim()}`)
    .digest('hex');
  const prefix = challenge.prefix || CHALLENGE_PREFIX;
  if (!digest.startsWith(prefix)) {
    return { ok: false, reason: 'INVALID_CHALLENGE_PROOF' };
  }
  return { ok: true, digest };
}

function calculatePayoutPlan(eligibleEntries, poolBudgetTokens) {
  const totalUnpaidPoints = Number(
    eligibleEntries.reduce((acc, item) => acc + item.unpaid_points, 0).toFixed(4)
  );
  if (totalUnpaidPoints <= 0 || poolBudgetTokens <= 0) {
    return { totalUnpaidPoints: 0, totalAllocatedDeai: 0, recipients: [] };
  }

  const budgetScaled = Math.floor(poolBudgetTokens * 10000);
  const recipients = [];
  let sumAllocatedScaled = 0;
  const BASE_UNITS = 1000000000n;

  for (const entry of eligibleEntries) {
    const shareScaled = Math.floor((entry.unpaid_points / totalUnpaidPoints) * budgetScaled);
    if (shareScaled <= 0) continue;
    sumAllocatedScaled += shareScaled;
    const allocatedDeai = Number((shareScaled / 10000).toFixed(4));
    const baseUnits = (BigInt(shareScaled) * BASE_UNITS) / 10000n;
    recipients.push({
      wallet: entry.miner.wallet,
      wallet_short: shortenWallet(entry.miner.wallet),
      unpaid_points: entry.unpaid_points,
      allocated_deai: allocatedDeai,
      base_units: baseUnits.toString(),
      miner: entry.miner
    });
  }

  recipients.sort((a, b) => b.allocated_deai - a.allocated_deai);
  return {
    totalUnpaidPoints,
    totalAllocatedDeai: Number((sumAllocatedScaled / 10000).toFixed(4)),
    recipients
  };
}

async function fetchSolanaDevnetInfo() {
  const [slotRes, supplyRes] = await Promise.all([
    rpcCall(SOLANA_DEVNET_RPC, 'getSlot', [], 3500),
    rpcCall(SOLANA_DEVNET_RPC, 'getTokenSupply', [TOKEN_MINT], 3500)
  ]);

  const slot = slotRes.ok && typeof slotRes.result === 'number' ? slotRes.result : null;
  const supplyUi = supplyRes.ok && supplyRes.result && supplyRes.result.value
    ? supplyRes.result.value.uiAmountString || String(supplyRes.result.value.uiAmount || '1000000')
    : null;

  return { slot, supplyUi };
}

const FIRST_PAYOUT_UTC = (process.env.DEAI_FIRST_PAYOUT_UTC || '2027-02-01T00:00:00.000Z').trim();

function getNextFirstOfMonthIso(fromDate = new Date()) {
  const y = fromDate.getUTCFullYear();
  const m = fromDate.getUTCMonth();
  const nextFirst = new Date(Date.UTC(y, m + 1, 1, 0, 0, 0));
  const firstMs = Date.parse(FIRST_PAYOUT_UTC);
  if (Number.isFinite(firstMs) && nextFirst.getTime() < firstMs) {
    return new Date(firstMs).toISOString();
  }
  return nextFirst.toISOString();
}

module.exports = {
  TOKEN_MINT,
  SOLANA_DEVNET_RPC,
  SOLANA_MAINNET_RPC,
  ONLINE_WINDOW_MS,
  HEARTBEAT_COOLDOWN_MS,
  MAX_REWARD_PER_HEARTBEAT,
  WALLET_VERIFY_TTL_MS,
  MONTHLY_POOL_BUDGET,
  FIRST_PAYOUT_UTC,
  getPersistenceMode,
  hasBlobCredentials,
  setCors,
  setEdgeCache,
  decodeBase58,
  isOnEd25519Curve,
  isValidSolanaWallet,
  rpcCall,
  shortenWallet,
  sanitizeText,
  sanitizeP2pEndpoint,
  clampNumber,
  getJsonBlob,
  putJsonBlob,
  listJsonBlobs,
  getMinerRecord,
  saveMinerRecord,
  listAllMiners,
  claimNextPendingJobAtomic,
  listPayoutBatches,
  verifySolanaWalletOnChain,
  checkAndRecordIpWallet,
  checkIpActionLimit,
  isValidJobId,
  executeDeterministicTensorJob,
  createPoiChallenge,
  verifyPoiChallengeSolution,
  calculatePayoutPlan,
  fetchSolanaDevnetInfo,
  getNextFirstOfMonthIso
};
