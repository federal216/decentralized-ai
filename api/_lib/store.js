const crypto = require('crypto');
const zlib = require('zlib');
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
const MINING_POOL_TOTAL = 250000;
const MONTHLY_POOL_BUDGET = Number(process.env.DEAI_MONTHLY_POOL || 10416);
const PNG_DATA_URI_RE = /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]{16,32000}$/;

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

async function claimNextPendingJobAtomic(wallet, nodeId, hardware, capabilitiesOrLlm) {
  const caps = typeof capabilitiesOrLlm === 'object' && capabilitiesOrLlm !== null
    ? {
        supportsLlm: Boolean(capabilitiesOrLlm.supports_llm ?? capabilitiesOrLlm.supportsLlm),
        supportsCpuRental: Boolean(capabilitiesOrLlm.supports_cpu_rental ?? capabilitiesOrLlm.supportsCpuRental),
        supportsRender: Boolean(capabilitiesOrLlm.supports_render ?? capabilitiesOrLlm.supportsRender)
      }
    : {
        supportsLlm: Boolean(capabilitiesOrLlm),
        supportsCpuRental: false,
        supportsRender: false
      };

  const canHandle = (j) => {
    if (!j) return false;
    if (j.task_type === 'tensor_compute') return true;
    if (j.task_type === 'llm_prompt') return caps.supportsLlm;
    if (j.task_type === 'cpu_compute') return caps.supportsCpuRental;
    if (j.task_type === 'render_frame') return caps.supportsRender;
    return false;
  };

  const toClaimPayload = (job) => ({
    job_id: job.job_id,
    task_type: job.task_type || 'llm_prompt',
    prompt: job.prompt,
    matrix_size: job.matrix_size || null,
    matrix_seed: job.matrix_seed || null,
    cpu_work_units: job.cpu_work_units || null,
    render_width: job.render_width || null,
    render_height: job.render_height || null
  });

  const sql = await getSql();
  const nowMs = Date.now();
  if (!sql) {
    const jobs = await listJsonBlobs('jobs/', 25);
    const candidates = jobs
      .filter((j) => j && j.status === 'QUEUED' && nowMs <= Number(j.expires_at || 0) && canHandle(j))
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
    return toClaimPayload(claimed);
  }

  const rows = await sql.query(
    "SELECT key, data FROM deai_kv WHERE prefix = 'jobs/' AND data->>'status' = 'QUEUED' ORDER BY updated_at ASC LIMIT 8"
  );
  for (const row of rows || []) {
    const j = row && row.data;
    if (!j || nowMs > Number(j.expires_at || 0) || !canHandle(j)) continue;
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
      return toClaimPayload(processing);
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

function sanitizePreviewImage(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return PNG_DATA_URI_RE.test(trimmed) ? trimmed : null;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Bytes(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32Bytes(Buffer.concat([tBuf, data])), 0);
  return Buffer.concat([len, tBuf, data, crcBuf]);
}

function encodeRgbPngBase64(width, height, rgb) {
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + width * 3);
    raw[rowOff] = 0;
    const srcOff = y * width * 3;
    rgb.copy(raw, rowOff + 1, srcOff, srcOff + width * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const idat = zlib.deflateSync(raw, { level: 6 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const png = Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0))
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

function executeDeterministicCpuJob(job) {
  const workUnits = Math.round(clampNumber(job.cpu_work_units, 20000, 150000, 60000));
  const seed = Math.round(Number(job.matrix_seed || 12345));
  const t0 = Date.now();

  const limit = Math.min(120000, Math.max(10000, Math.round(workUnits * 0.85)));
  const isPrime = new Uint8Array(limit + 1);
  isPrime.fill(1, 2);
  for (let p = 2; p * p <= limit; p++) {
    if (isPrime[p]) {
      for (let m = p * p; m <= limit; m += p) isPrime[m] = 0;
    }
  }
  let primeCount = 0;
  let lastPrime = 2;
  for (let i = 2; i <= limit; i++) {
    if (isPrime[i]) {
      primeCount += 1;
      lastPrime = i;
    }
  }

  let inside = 0;
  let state = (seed >>> 0) || 1337;
  for (let i = 0; i < workUnits; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const x = state / 4294967296;
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const y = state / 4294967296;
    if (x * x + y * y <= 1.0) inside += 1;
  }
  const piEst = (4 * inside) / workUnits;
  const latencyMs = Math.max(1, Date.now() - t0);
  const digest = crypto
    .createHash('sha256')
    .update(`cpu:${seed}:${workUnits}:${primeCount}:${piEst.toFixed(6)}`)
    .digest('hex')
    .slice(0, 16);
  const poiHash = crypto
    .createHash('sha256')
    .update(`vercel-cpu|${job.job_id}|${digest}|${Date.now()}`)
    .digest('hex')
    .slice(0, 16);
  const gflops = Number(((workUnits * 18) / (Math.max(1, latencyMs) * 1e6)).toFixed(4));

  return {
    ...job,
    status: 'COMPLETED',
    assigned_wallet: null,
    assigned_node_id: 'CLOUD-FALLBACK',
    assigned_hardware: 'Vercel Cloud Serverless (CPU Compute Fallback)',
    model: 'Multi-Core CPU Sieve & Monte Carlo',
    response: `CPU Compute Rental Batch (${workUnits.toLocaleString('en-US')} iters, Seed #${seed}) | Primes<=${limit}=${primeCount} (max ${lastPrime}) | MonteCarloPi=${piEst.toFixed(6)} | Digest=0x${digest}`,
    latency_ms: latencyMs,
    tflops: gflops,
    poi_hash: poiHash,
    reward_awarded: 0,
    completed_at: new Date().toISOString()
  };
}

function executeDeterministicRenderJob(job) {
  const width = Math.round(clampNumber(job.render_width, 64, 160, 96));
  const height = Math.round(clampNumber(job.render_height, 36, 90, 54));
  const seed = Math.round(Number(job.matrix_seed || 12345));
  const t0 = Date.now();
  const rgb = Buffer.alloc(width * height * 3);

  const phase = (seed % 360) * (Math.PI / 180);
  const s1x = Math.sin(phase) * 0.75;
  const s1z = 2.6 + Math.cos(phase) * 0.45;
  const s2x = -0.95 - 0.35 * Math.cos(phase);
  const s2z = 3.2 - 0.35 * Math.sin(phase);
  const lx = 0.577;
  const ly = 0.677;
  const lz = -0.458;

  const traceSphere = (ox, oy, oz, dx, dy, dz, cx, cy, cz, r) => {
    const vx = ox - cx;
    const vy = oy - cy;
    const vz = oz - cz;
    const b = vx * dx + vy * dy + vz * dz;
    const c = vx * vx + vy * vy + vz * vz - r * r;
    const disc = b * b - c;
    if (disc < 0) return -1;
    const t = -b - Math.sqrt(disc);
    return t > 0.002 ? t : -1;
  };

  let shadowHits = 0;
  let reflections = 0;
  let checksum = 0;
  const aspect = width / height;

  const sampleSky = (dy) => {
    const t = Math.max(0, Math.min(1, dy * 0.5 + 0.5));
    return [10 + 20 * (1 - t), 16 + 48 * t, 34 + 78 * t];
  };

  const traceRay = (ox, oy, oz, dx, dy, dz, depth) => {
    const t1 = traceSphere(ox, oy, oz, dx, dy, dz, s1x, 0.15, s1z, 0.72);
    const t2 = traceSphere(ox, oy, oz, dx, dy, dz, s2x, -0.1, s2z, 0.48);
    const tp = dy < -0.001 ? (-0.62 - oy) / dy : -1;

    let bestT = Infinity;
    let hit = 0;
    if (t1 > 0 && t1 < bestT) { bestT = t1; hit = 1; }
    if (t2 > 0 && t2 < bestT) { bestT = t2; hit = 2; }
    if (tp > 0 && tp < bestT) { bestT = tp; hit = 3; }
    if (hit === 0) return sampleSky(dy);

    const hx = ox + dx * bestT;
    const hy = oy + dy * bestT;
    const hz = oz + dz * bestT;
    let nx = 0, ny = 1, nz = 0;
    let albedo = [200, 210, 220];
    let refl = 0.2;

    if (hit === 1) {
      nx = (hx - s1x) / 0.72;
      ny = (hy - 0.15) / 0.72;
      nz = (hz - s1z) / 0.72;
      albedo = [24, 218, 162];
      refl = 0.52;
    } else if (hit === 2) {
      nx = (hx - s2x) / 0.48;
      ny = (hy + 0.1) / 0.48;
      nz = (hz - s2z) / 0.48;
      albedo = [56, 189, 248];
      refl = 0.42;
    } else {
      const checker = (Math.floor(hx * 1.8) + Math.floor(hz * 1.8)) & 1;
      albedo = checker ? [32, 42, 58] : [18, 22, 32];
      refl = 0.16;
    }

    const inShadow = traceSphere(hx + nx * 0.003, hy + ny * 0.003, hz + nz * 0.003, lx, ly, lz, s1x, 0.15, s1z, 0.72) > 0
      || traceSphere(hx + nx * 0.003, hy + ny * 0.003, hz + nz * 0.003, lx, ly, lz, s2x, -0.1, s2z, 0.48) > 0;
    if (inShadow) shadowHits += 1;

    const diff = inShadow ? 0.18 : (0.2 + 0.9 * Math.max(0, nx * lx + ny * ly + nz * lz));
    const rdx = dx - 2 * (dx * nx + dy * ny + dz * nz) * nx;
    const rdy = dy - 2 * (dx * nx + dy * ny + dz * nz) * ny;
    const rdz = dz - 2 * (dx * nx + dy * ny + dz * nz) * dz;
    const spec = inShadow ? 0 : Math.pow(Math.max(0, rdx * lx + rdy * ly + rdz * lz), 24) * 190;

    let col = [albedo[0] * diff + spec, albedo[1] * diff + spec, albedo[2] * diff + spec];
    if (depth < 1) {
      reflections += 1;
      const rc = traceRay(hx + nx * 0.003, hy + ny * 0.003, hz + nz * 0.003, rdx, rdy, rdz, depth + 1);
      col = [col[0] * (1 - refl) + rc[0] * refl, col[1] * (1 - refl) + rc[1] * refl, col[2] * (1 - refl) + rc[2] * refl];
    }
    return col;
  };

  for (let y = 0; y < height; y++) {
    const ny = 1 - 2 * ((y + 0.5) / height);
    for (let x = 0; x < width; x++) {
      const nx = (2 * ((x + 0.5) / width) - 1) * aspect;
      const len = Math.hypot(nx, ny * 0.9, 1.55);
      const c = traceRay(0, 0.18, -0.2, nx / len, (ny * 0.9 - 0.08) / len, 1.55 / len, 0);
      const r = Math.max(0, Math.min(255, Math.round(c[0])));
      const g = Math.max(0, Math.min(255, Math.round(c[1])));
      const b = Math.max(0, Math.min(255, Math.round(c[2])));
      const p = (y * width + x) * 3;
      rgb[p] = r;
      rgb[p + 1] = g;
      rgb[p + 2] = b;
      checksum = (checksum + ((r * 3 + g * 5 + b * 7) ^ p)) >>> 0;
    }
  }

  const latencyMs = Math.max(1, Date.now() - t0);
  const raysTraced = width * height + reflections + shadowHits;
  const previewImage = encodeRgbPngBase64(width, height, rgb);
  const digest = crypto
    .createHash('sha256')
    .update(`render:${seed}:${width}x${height}:${raysTraced}:${checksum}`)
    .digest('hex')
    .slice(0, 16);
  const poiHash = crypto
    .createHash('sha256')
    .update(`vercel-render|${job.job_id}|${digest}|${Date.now()}`)
    .digest('hex')
    .slice(0, 16);

  return {
    ...job,
    status: 'COMPLETED',
    assigned_wallet: null,
    assigned_node_id: 'CLOUD-FALLBACK',
    assigned_hardware: 'Vercel Cloud Serverless (3D Raytrace Fallback)',
    model: `3D PBR Raytracer (${width}x${height})`,
    response: `Rendered ${width}x${height} 3D Reflective Scene (Seed #${seed}) | Rays=${raysTraced.toLocaleString('en-US')} | Reflections=${reflections} | ShadowHits=${shadowHits} | Digest=0x${digest}`,
    preview_image: previewImage,
    latency_ms: latencyMs,
    tflops: Number(((raysTraced * 64) / (Math.max(1, latencyMs) * 1e6)).toFixed(4)),
    poi_hash: poiHash,
    reward_awarded: 0,
    completed_at: new Date().toISOString()
  };
}

function executeCloudFallbackJob(job) {
  if (job.task_type === 'cpu_compute') return executeDeterministicCpuJob(job);
  if (job.task_type === 'render_frame') return executeDeterministicRenderJob(job);
  return executeDeterministicTensorJob(job);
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

function getHalvingScheduleInfo(targetDateInput = new Date(), baseMonthlyPool = MONTHLY_POOL_BUDGET, firstPayoutIso = FIRST_PAYOUT_UTC) {
  const base = Math.max(1, Number(baseMonthlyPool || 10416));
  const firstMs = Date.parse(firstPayoutIso);
  const firstDate = Number.isFinite(firstMs) ? new Date(firstMs) : new Date('2027-02-01T00:00:00.000Z');
  const parsedTarget = targetDateInput instanceof Date
    ? targetDateInput
    : new Date(targetDateInput || Date.now());
  const target = Number.isFinite(parsedTarget.getTime()) ? parsedTarget : new Date();

  const monthsSinceStart =
    (target.getUTCFullYear() - firstDate.getUTCFullYear()) * 12 +
    (target.getUTCMonth() - firstDate.getUTCMonth());
  const yearIndex = monthsSinceStart > 0 ? Math.floor(monthsSinceStart / 12) : 0;
  const halvingYear = yearIndex + 1;
  const divisor = Math.pow(2, Math.min(yearIndex, 10));
  const monthlyBudget = Number((base / divisor).toFixed(4));
  const nextHalvingDate = new Date(Date.UTC(
    firstDate.getUTCFullYear() + halvingYear,
    firstDate.getUTCMonth(),
    1, 0, 0, 0
  ));

  const schedulePreview = Array.from({ length: 5 }, (_, i) => {
    const yrMonthly = Number((base / Math.pow(2, i)).toFixed(4));
    return {
      year: i + 1,
      monthly_deai: yrMonthly,
      annual_deai: Number((yrMonthly * 12).toFixed(2)),
      starts_utc: new Date(Date.UTC(firstDate.getUTCFullYear() + i, firstDate.getUTCMonth(), 1, 0, 0, 0)).toISOString()
    };
  });

  return {
    halving_year: halvingYear,
    year_index: yearIndex,
    monthly_budget: monthlyBudget,
    annual_budget: Number((monthlyBudget * 12).toFixed(2)),
    next_halving_utc: nextHalvingDate.toISOString(),
    mining_pool_total: MINING_POOL_TOTAL,
    schedule_preview: schedulePreview
  };
}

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
  MINING_POOL_TOTAL,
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
  sanitizePreviewImage,
  executeDeterministicTensorJob,
  executeDeterministicCpuJob,
  executeDeterministicRenderJob,
  executeCloudFallbackJob,
  createPoiChallenge,
  verifyPoiChallengeSolution,
  calculatePayoutPlan,
  fetchSolanaDevnetInfo,
  getHalvingScheduleInfo,
  getNextFirstOfMonthIso
};
