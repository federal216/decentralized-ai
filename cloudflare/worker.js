const TOKEN_MINT = 'HjZ8bYi9LRKRDrvid12wXA2tqFbxzqLdSxcXU736bFgL';
const ONLINE_WINDOW_MS = 120 * 1000;
const HEARTBEAT_COOLDOWN_MS = 8000;
const MAX_REWARD_PER_HEARTBEAT = 0.05;
const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const CHALLENGE_PREFIX = '000';
const MAX_WALLETS_PER_IP_24H = 50;
const IP_WINDOW_MS = 24 * 60 * 60 * 1000;
const BASE58_WALLET_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const JOB_ID_RE = /^job_[a-f0-9]{16}$/;
const MINING_POOL_TOTAL = 250000;
const PNG_DATA_URI_RE = /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]{16,32000}$/;
const ALLOWED_TASK_TYPES = new Set(['llm_prompt', 'tensor_compute', 'cpu_compute', 'render_frame']);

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

function isValidSolanaWallet(wallet) {
  if (typeof wallet !== 'string') return false;
  const trimmed = wallet.trim();
  if (!BASE58_WALLET_RE.test(trimmed)) return false;
  return isOnEd25519Curve(decodeBase58(trimmed));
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
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) return null;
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

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

function randomHex(byteLen) {
  const arr = new Uint8Array(byteLen);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function corsHeaders(cacheControl = 'no-store') {
  return {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
    'Cache-Control': cacheControl
  };
}

function jsonResp(data, status = 200, cacheControl = 'no-store') {
  return new Response(JSON.stringify(data), { status, headers: corsHeaders(cacheControl) });
}

async function neonQuery(env, query, params = []) {
  const conn = (env.DATABASE_URL || '').trim();
  if (!conn) throw new Error('DATABASE_URL not configured on Cloudflare Worker');
  const host = new URL(conn).hostname;
  const res = await fetch(`https://${host}/sql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Neon-Connection-String': conn },
    body: JSON.stringify({ query, params })
  });
  if (!res.ok) {
    throw new Error(`Neon HTTP ${res.status}: ${await res.text()}`);
  }
  const json = await res.json();
  return json.rows || [];
}

async function getBlob(env, key) {
  const rows = await neonQuery(env, 'SELECT data FROM deai_kv WHERE key = $1 LIMIT 1', [key]);
  return rows.length ? rows[0].data : null;
}

async function putBlob(env, key, data) {
  const idx = key.indexOf('/');
  const prefix = idx >= 0 ? key.slice(0, idx + 1) : '';
  await neonQuery(
    env,
    'INSERT INTO deai_kv (key, prefix, data, updated_at) VALUES ($1, $2, $3::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()',
    [key, prefix, JSON.stringify(data)]
  );
}

async function listPrefix(env, prefix, limit = 500) {
  const rows = await neonQuery(
    env,
    'SELECT data FROM deai_kv WHERE prefix = $1 ORDER BY updated_at DESC LIMIT $2',
    [prefix, limit]
  );
  return rows.map((r) => r.data).filter(Boolean);
}

async function rpcCall(rpcUrl, method, params = []) {
  try {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(4000)
    });
    if (!res.ok) return null;
    const j = await res.json();
    return j.result;
  } catch {
    return null;
  }
}

function sanitizePreviewImage(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return PNG_DATA_URI_RE.test(trimmed) ? trimmed : null;
}

function getHalvingScheduleInfo(env, targetDateInput = new Date()) {
  const base = Math.max(1, Number((env && env.DEAI_MONTHLY_POOL) || 10416));
  const firstStr = ((env && env.DEAI_FIRST_PAYOUT_UTC) || '2027-02-01T00:00:00.000Z').trim();
  const firstMs = Date.parse(firstStr);
  const firstDate = Number.isFinite(firstMs) ? new Date(firstMs) : new Date('2027-02-01T00:00:00.000Z');
  const target = targetDateInput instanceof Date ? targetDateInput : new Date(targetDateInput || Date.now());
  const d = Number.isFinite(target.getTime()) ? target : new Date();
  const monthsSinceStart =
    (d.getUTCFullYear() - firstDate.getUTCFullYear()) * 12 +
    (d.getUTCMonth() - firstDate.getUTCMonth());
  const yearIndex = monthsSinceStart > 0 ? Math.floor(monthsSinceStart / 12) : 0;
  const halvingYear = yearIndex + 1;
  const divisor = Math.pow(2, Math.min(yearIndex, 10));
  const monthlyBudget = Number((base / divisor).toFixed(4));
  const nextHalvingDate = new Date(Date.UTC(firstDate.getUTCFullYear() + halvingYear, firstDate.getUTCMonth(), 1, 0, 0, 0));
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

function getNextFirstOfMonthIso(env) {
  const firstStr = (env.DEAI_FIRST_PAYOUT_UTC || '2027-02-01T00:00:00.000Z').trim();
  const now = new Date();
  const nextFirst = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0));
  const firstMs = Date.parse(firstStr);
  if (Number.isFinite(firstMs) && nextFirst.getTime() < firstMs) {
    return new Date(firstMs).toISOString();
  }
  return nextFirst.toISOString();
}

async function getClientIpHash(request) {
  const raw = request.headers.get('cf-connecting-ip')
    || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    || '';
  if (!raw || raw === '127.0.0.1') return null;
  return (await sha256Hex(`deai-ip:${raw}`)).slice(0, 24);
}

async function checkIpWalletLimit(env, request, wallet) {
  const ipHash = await getClientIpHash(request);
  if (!ipHash) return { allowed: true };
  const path = `ratelimits/${ipHash}.json`;
  const rec = (await getBlob(env, path)) || { wallets: {} };
  const now = Date.now();
  const active = {};
  for (const [w, ts] of Object.entries(rec.wallets || {})) {
    if (now - Number(ts) < IP_WINDOW_MS) active[w] = Number(ts);
  }
  if (active[wallet]) {
    active[wallet] = now;
    await putBlob(env, path, { wallets: active, updated_at: new Date(now).toISOString() });
    return { allowed: true };
  }
  if (Object.keys(active).length >= MAX_WALLETS_PER_IP_24H) {
    return { allowed: false, limit: MAX_WALLETS_PER_IP_24H };
  }
  active[wallet] = now;
  await putBlob(env, path, { wallets: active, updated_at: new Date(now).toISOString() });
  return { allowed: true };
}

async function checkIpActionLimit(env, request, namespace, maxCount, windowMs) {
  const ipHash = await getClientIpHash(request);
  if (!ipHash) return { allowed: true };
  const path = `ratelimits/${namespace}_${ipHash}.json`;
  const rec = (await getBlob(env, path)) || { hits: [] };
  const now = Date.now();
  const recent = (Array.isArray(rec.hits) ? rec.hits : []).filter((ts) => now - Number(ts) < windowMs);
  if (recent.length >= maxCount) return { allowed: false };
  recent.push(now);
  await putBlob(env, path, { hits: recent });
  return { allowed: true };
}

function createChallenge() {
  const now = Date.now();
  return {
    nonce: randomHex(16),
    prefix: CHALLENGE_PREFIX,
    issued_at: now,
    expires_at: now + CHALLENGE_TTL_MS
  };
}

async function verifyPoiChallenge(wallet, challenge, nonce, solution, poiHash) {
  if (!challenge || typeof challenge.nonce !== 'string') return { ok: false, reason: 'NO_ACTIVE_CHALLENGE' };
  if (nonce !== challenge.nonce) return { ok: false, reason: 'CHALLENGE_MISMATCH' };
  if (Date.now() > Number(challenge.expires_at || 0)) return { ok: false, reason: 'CHALLENGE_EXPIRED' };
  if (typeof solution !== 'string' || !solution.trim() || solution.length > 32) {
    return { ok: false, reason: 'INVALID_SOLUTION_FORMAT' };
  }
  const digest = await sha256Hex(`${nonce}:${wallet}:${poiHash}:${solution.trim()}`);
  const prefix = challenge.prefix || CHALLENGE_PREFIX;
  if (!digest.startsWith(prefix)) return { ok: false, reason: 'INVALID_CHALLENGE_PROOF' };
  return { ok: true };
}

async function executeDeterministicTensorJob(job) {
  const size = Math.max(24, Math.min(96, Math.round(Number(job.matrix_size || 48))));
  const seed = Math.round(Number(job.matrix_seed || 12345));
  const t0 = Date.now();
  let traceVal = 0;
  let cornerVal = 0;
  for (let i = 0; i < size; i++) {
    for (let j = 0; j < size; j++) {
      let s = 0;
      for (let k = 0; k < size; k++) {
        s += Math.sin((i + 1) * (k + 1) + seed) * Math.cos((k + 1) + (j + 1) * seed);
      }
      if (i === j) traceVal += s;
      if (i === 0 && j === 0) cornerVal = s;
    }
  }
  const latencyMs = Math.max(1, Date.now() - t0);
  const digest = (await sha256Hex(`${seed}:${size}:${cornerVal.toFixed(6)}:${traceVal.toFixed(6)}`)).slice(0, 16);
  const poiHash = (await sha256Hex(`cf-edge|${job.job_id}|${digest}|${Date.now()}`)).slice(0, 16);
  return {
    ...job,
    status: 'COMPLETED',
    assigned_wallet: null,
    assigned_node_id: 'CLOUDFLARE-EDGE',
    assigned_hardware: 'Cloudflare Worker Edge Fallback',
    model: 'Cloudflare Edge Tensor',
    response: `Verified ${size}x${size} FP32 Matrix Multiply (Seed #${seed}) | Trace=${traceVal.toFixed(4)} | Corner=${cornerVal.toFixed(4)} | Digest=0x${digest}`,
    latency_ms: latencyMs,
    tflops: Number(((2 * (size ** 3)) / (Math.max(1, latencyMs) * 1e9)).toFixed(4)),
    poi_hash: poiHash,
    reward_awarded: 0,
    completed_at: new Date().toISOString()
  };
}

const CF_CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function cfCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CF_CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function cfPngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, cfCrc32(out.subarray(4, 8 + data.length)));
  return out;
}

async function encodeRgbPngDataUriWeb(width, height, rgb) {
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + width * 3);
    raw[rowOff] = 0;
    raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), rowOff + 1);
  }
  const cs = new CompressionStream('deflate');
  const w = cs.writable.getWriter();
  w.write(raw);
  w.close();
  const idat = new Uint8Array(await new Response(cs.readable).arrayBuffer());
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = cfPngChunk('IHDR', ihdr);
  const c2 = cfPngChunk('IDAT', idat);
  const c3 = cfPngChunk('IEND', new Uint8Array(0));
  const full = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let off = 0;
  for (const part of [sig, c1, c2, c3]) { full.set(part, off); off += part.length; }
  let bin = '';
  for (let i = 0; i < full.length; i++) bin += String.fromCharCode(full[i]);
  return `data:image/png;base64,${btoa(bin)}`;
}

async function executeDeterministicCpuJob(job) {
  const workUnits = Math.round(clampNumber(job.cpu_work_units, 20000, 150000, 60000));
  const seed = Math.round(Number(job.matrix_seed || 12345));
  const t0 = Date.now();
  const limit = Math.min(120000, Math.max(10000, Math.round(workUnits * 0.85)));
  const isPrime = new Uint8Array(limit + 1);
  isPrime.fill(1, 2);
  for (let p = 2; p * p <= limit; p++) {
    if (isPrime[p]) for (let m = p * p; m <= limit; m += p) isPrime[m] = 0;
  }
  let primeCount = 0;
  let lastPrime = 2;
  for (let i = 2; i <= limit; i++) {
    if (isPrime[i]) { primeCount += 1; lastPrime = i; }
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
  const digest = (await sha256Hex(`cpu:${seed}:${workUnits}:${primeCount}:${piEst.toFixed(6)}`)).slice(0, 16);
  const poiHash = (await sha256Hex(`cf-cpu|${job.job_id}|${digest}|${Date.now()}`)).slice(0, 16);
  return {
    ...job,
    status: 'COMPLETED',
    assigned_wallet: null,
    assigned_node_id: 'CLOUDFLARE-EDGE',
    assigned_hardware: 'Cloudflare Worker Edge (CPU Fallback)',
    model: 'Cloudflare Edge CPU Rental',
    response: `CPU Compute Rental Batch (${workUnits.toLocaleString('en-US')} iters, Seed #${seed}) | Primes<=${limit}=${primeCount} (max ${lastPrime}) | MonteCarloPi=${piEst.toFixed(6)} | Digest=0x${digest}`,
    latency_ms: latencyMs,
    tflops: Number(((workUnits * 18) / (Math.max(1, latencyMs) * 1e6)).toFixed(4)),
    poi_hash: poiHash,
    reward_awarded: 0,
    completed_at: new Date().toISOString()
  };
}

async function executeDeterministicRenderJob(job) {
  const width = Math.round(clampNumber(job.render_width, 64, 160, 96));
  const height = Math.round(clampNumber(job.render_height, 36, 90, 54));
  const seed = Math.round(Number(job.matrix_seed || 12345));
  const t0 = Date.now();
  const rgb = new Uint8Array(width * height * 3);
  const phase = (seed % 360) * (Math.PI / 180);
  const s1x = Math.sin(phase) * 0.75;
  const s1z = 2.6 + Math.cos(phase) * 0.45;
  const s2x = -0.95 - 0.35 * Math.cos(phase);
  const s2z = 3.2 - 0.35 * Math.sin(phase);
  const lx = 0.577, ly = 0.677, lz = -0.458;
  const traceSphere = (ox, oy, oz, dx, dy, dz, cx, cy, cz, r) => {
    const vx = ox - cx, vy = oy - cy, vz = oz - cz;
    const b = vx * dx + vy * dy + vz * dz;
    const disc = b * b - (vx * vx + vy * vy + vz * vz - r * r);
    if (disc < 0) return -1;
    const t = -b - Math.sqrt(disc);
    return t > 0.002 ? t : -1;
  };
  let shadowHits = 0, reflections = 0, checksum = 0;
  const aspect = width / height;
  const traceRay = (ox, oy, oz, dx, dy, dz, depth) => {
    const t1 = traceSphere(ox, oy, oz, dx, dy, dz, s1x, 0.15, s1z, 0.72);
    const t2 = traceSphere(ox, oy, oz, dx, dy, dz, s2x, -0.1, s2z, 0.48);
    const tp = dy < -0.001 ? (-0.62 - oy) / dy : -1;
    let bestT = Infinity, hit = 0;
    if (t1 > 0 && t1 < bestT) { bestT = t1; hit = 1; }
    if (t2 > 0 && t2 < bestT) { bestT = t2; hit = 2; }
    if (tp > 0 && tp < bestT) { bestT = tp; hit = 3; }
    if (hit === 0) {
      const ts = Math.max(0, Math.min(1, dy * 0.5 + 0.5));
      return [10 + 20 * (1 - ts), 16 + 48 * ts, 34 + 78 * ts];
    }
    const hx = ox + dx * bestT, hy = oy + dy * bestT, hz = oz + dz * bestT;
    let nx = 0, ny = 1, nz = 0, albedo = [32, 42, 58], refl = 0.16;
    if (hit === 1) {
      nx = (hx - s1x) / 0.72; ny = (hy - 0.15) / 0.72; nz = (hz - s1z) / 0.72;
      albedo = [24, 218, 162]; refl = 0.52;
    } else if (hit === 2) {
      nx = (hx - s2x) / 0.48; ny = (hy + 0.1) / 0.48; nz = (hz - s2z) / 0.48;
      albedo = [56, 189, 248]; refl = 0.42;
    } else {
      const chk = (Math.floor(hx * 1.8) + Math.floor(hz * 1.8)) & 1;
      albedo = chk ? [32, 42, 58] : [18, 22, 32];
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
      rgb[p] = r; rgb[p + 1] = g; rgb[p + 2] = b;
      checksum = (checksum + ((r * 3 + g * 5 + b * 7) ^ p)) >>> 0;
    }
  }
  const latencyMs = Math.max(1, Date.now() - t0);
  const raysTraced = width * height + reflections + shadowHits;
  const previewImage = await encodeRgbPngDataUriWeb(width, height, rgb);
  const digest = (await sha256Hex(`render:${seed}:${width}x${height}:${raysTraced}:${checksum}`)).slice(0, 16);
  const poiHash = (await sha256Hex(`cf-render|${job.job_id}|${digest}|${Date.now()}`)).slice(0, 16);
  return {
    ...job,
    status: 'COMPLETED',
    assigned_wallet: null,
    assigned_node_id: 'CLOUDFLARE-EDGE',
    assigned_hardware: 'Cloudflare Worker Edge (3D Raytrace Fallback)',
    model: `Cloudflare 3D Raytracer (${width}x${height})`,
    response: `Rendered ${width}x${height} 3D Reflective Scene (Seed #${seed}) | Rays=${raysTraced.toLocaleString('en-US')} | Reflections=${reflections} | ShadowHits=${shadowHits} | Digest=0x${digest}`,
    preview_image: previewImage,
    latency_ms: latencyMs,
    tflops: Number(((raysTraced * 64) / (Math.max(1, latencyMs) * 1e6)).toFixed(4)),
    poi_hash: poiHash,
    reward_awarded: 0,
    completed_at: new Date().toISOString()
  };
}

async function executeCloudFallbackJob(job) {
  if (job.task_type === 'cpu_compute') return executeDeterministicCpuJob(job);
  if (job.task_type === 'render_frame') return executeDeterministicRenderJob(job);
  return executeDeterministicTensorJob(job);
}

function formatPublicJob(job) {
  const now = Date.now();
  let status = job.status;
  if ((status === 'QUEUED' || status === 'PROCESSING') && now > Number(job.expires_at || 0)) {
    status = 'EXPIRED';
  }
  const isEdgeFallback = job.assigned_node_id === 'CLOUDFLARE-AI-FALLBACK'
    || job.assigned_node_id === 'CLOUDFLARE-EDGE'
    || job.assigned_node_id === 'CLOUD-FALLBACK';
  return {
    job_id: job.job_id,
    task_type: job.task_type || 'llm_prompt',
    prompt: job.prompt,
    matrix_size: job.matrix_size || null,
    status,
    assigned_wallet_short: job.assigned_wallet
      ? shortenWallet(job.assigned_wallet)
      : (isEdgeFallback ? 'Cloudflare Edge' : null),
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

async function runEdgeAiFallback(env, job, prompt) {
  if (!env || !env.AI || !prompt) return job;
  try {
    const t0 = Date.now();
    const aiRes = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', { prompt });
    const reply = (aiRes && aiRes.response ? String(aiRes.response) : '').trim();
    if (!reply) return job;
    return {
      ...job,
      status: 'COMPLETED',
      assigned_wallet: null,
      assigned_node_id: 'CLOUDFLARE-AI-FALLBACK',
      assigned_hardware: 'Cloudflare Workers AI Edge',
      model: 'Cloudflare Workers AI (@cf/meta/llama-3.1-8b)',
      response: reply.slice(0, 3000),
      latency_ms: Math.max(1, Date.now() - t0),
      poi_hash: (await sha256Hex(`cf-ai|${job.job_id}|${reply.slice(0, 64)}`)).slice(0, 16),
      reward_awarded: 0,
      completed_at: new Date().toISOString()
    };
  } catch {
    return job;
  }
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 200, headers: corsHeaders() });
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const rpcUrl = env.SOLANA_DEVNET_RPC || 'https://api.devnet.solana.com';
    const mint = env.DEAI_PAYOUT_MINT || TOKEN_MINT;
    const poolBudget = Number(env.DEAI_MONTHLY_POOL || 10416);

    try {
      if ((path === '/' || path === '/health' || path === '/api/health') && request.method === 'GET') {
        return jsonResp({
          ok: true,
          service: 'decentralized-ai-edge',
          runtime: 'cloudflare-workers',
          token_mint: mint,
          db_configured: Boolean((env.DATABASE_URL || '').trim()),
          ai_bound: Boolean(env.AI),
          timestamp: new Date().toISOString()
        });
      }
      if (path === '/api/telemetry' && request.method === 'GET') {
        const [miners, slot] = await Promise.all([
          listPrefix(env, 'miners/', 5000),
          rpcCall(rpcUrl, 'getSlot', [])
        ]);
        const now = Date.now();
        const active = miners.filter((m) => Number.isFinite(Date.parse(m.last_seen || '')) && now - Date.parse(m.last_seen) <= ONLINE_WINDOW_MS);
        const verified = miners.filter((m) => m.wallet_verified === true);
        const nextPayoutIso = getNextFirstOfMonthIso(env);
        const halving = getHalvingScheduleInfo(env, nextPayoutIso);
        return jsonResp({
          protocol: 'Decentralized AI Mesh ($DEAIM)',
          status: 'CLOUDFLARE EDGE FAILOVER ACTIVE',
          network: 'devnet',
          persistence: 'neon-postgres-http',
          solana_slot: typeof slot === 'number' ? `#${slot.toLocaleString('en-US')}` : null,
          solana_slot_raw: typeof slot === 'number' ? slot : null,
          token_mint: mint,
          devnet_supply: '1,000,000',
          active_gpu_nodes: active.length,
          llm_ready_nodes: active.filter((m) => m.supports_llm === true).length,
          cpu_rental_nodes: active.filter((m) => m.supports_cpu_rental === true).length,
          render_ready_nodes: active.filter((m) => m.supports_render === true).length,
          registered_miners: miners.length,
          verified_miners: verified.length,
          mesh_compute_tflops: Number(active.reduce((a, m) => a + (Number(m.tflops) || 0), 0).toFixed(2)),
          total_mined_rewards: Number(miners.reduce((a, m) => a + (Number(m.total_reward) || 0), 0).toFixed(4)),
          total_epochs: miners.reduce((a, m) => a + (Number(m.epochs) || 0), 0),
          payout_schedule: '0 0 1 * *',
          next_payout_utc: nextPayoutIso,
          halving_year: halving.halving_year,
          monthly_pool_budget: halving.monthly_budget,
          mining_pool_total: halving.mining_pool_total,
          next_halving_utc: halving.next_halving_utc,
          halving_schedule: halving.schedule_preview,
          hard_supply_cap: '1,000,000 $DEAIM',
          founder_vesting: '500,000 $DEAIM (Planned 1-Yr Cliff + 10%/Yr on Mainnet)',
          timestamp: new Date().toISOString()
        }, 200, 'public, s-maxage=25, stale-while-revalidate=60');
      }

      if (path === '/api/nodes/leaderboard' && request.method === 'GET') {
        const miners = await listPrefix(env, 'miners/', 5000);
        const now = Date.now();
        const qWallet = (url.searchParams.get('wallet') || '').trim();
        const ranked = miners
          .filter((m) => m && m.wallet)
          .sort((a, b) => (Number(b.total_reward) || 0) - (Number(a.total_reward) || 0))
          .map((m, idx) => {
            const seenMs = Date.parse(m.last_seen || '');
            const online = Number.isFinite(seenMs) && now - seenMs <= ONLINE_WINDOW_MS;
            const totalMined = Number((Number(m.total_reward) || 0).toFixed(4));
            const paid = Number((Number(m.paid_reward) || 0).toFixed(4));
            return {
              rank: idx + 1,
              wallet: m.wallet,
              wallet_short: shortenWallet(m.wallet),
              node_id: m.node_id,
              hardware: m.hardware || 'Compute Node',
              engine_mode: m.engine_mode || 'Tensor Matrix Compute',
              tflops: Number((Number(m.tflops) || 0).toFixed(3)),
              mined: totalMined,
              paid_deai: paid,
              unpaid_points: Number(Math.max(0, totalMined - paid).toFixed(4)),
              wallet_verified: Boolean(m.wallet_verified),
              cpu_cores: Number(m.cpu_cores || 0),
              supports_llm: Boolean(m.supports_llm),
              supports_cpu_rental: Boolean(m.supports_cpu_rental),
              supports_render: Boolean(m.supports_render),
              llm_model: m.llm_model || null,
              p2p_endpoint: m.p2p_endpoint || null,
              jobs_completed: Number(m.jobs_completed || 0),
              epochs: Number(m.epochs || 0),
              online,
              last_seen: m.last_seen || null
            };
          });
        return jsonResp({
          total_count: ranked.length,
          count: Math.min(200, ranked.length),
          matched_miner: qWallet ? ranked.find((r) => r.wallet === qWallet) || null : null,
          leaders: ranked.slice(0, 200)
        }, 200, 'public, s-maxage=25, stale-while-revalidate=60');
      }

      if (path === '/api/payouts' && request.method === 'GET') {
        const vaultPubkey = (env.DEAI_PAYOUT_VAULT_WALLET || '').trim() || null;
        const [miners, batches, bal, toks] = await Promise.all([
          listPrefix(env, 'miners/', 5000),
          listPrefix(env, 'payouts/', 20),
          vaultPubkey ? rpcCall(rpcUrl, 'getBalance', [vaultPubkey]) : null,
          vaultPubkey ? rpcCall(rpcUrl, 'getTokenAccountsByOwner', [vaultPubkey, { mint }, { encoding: 'jsonParsed' }]) : null
        ]);
        const eligible = miners.filter((m) => isValidSolanaWallet(m.wallet) && (Number(m.total_reward || 0) - Number(m.paid_reward || 0)) > 0);
        const totalUnpaid = Number(eligible.reduce((a, m) => a + Math.max(0, Number(m.total_reward || 0) - Number(m.paid_reward || 0)), 0).toFixed(4));
        const vaultSol = bal && typeof bal.value === 'number' ? Number((bal.value / 1e9).toFixed(4)) : null;
        const vaultDeai = toks && Array.isArray(toks.value)
          ? Number(toks.value.reduce((a, v) => a + Number(v.account?.data?.parsed?.info?.tokenAmount?.uiAmount || 0), 0).toFixed(4))
          : null;
        const nextPayoutIso = getNextFirstOfMonthIso(env);
        const halving = getHalvingScheduleInfo(env, nextPayoutIso);
        return jsonResp({
          schedule: '0 0 1 * *',
          schedule_human: '1st of every month at 00:00 UTC (first payout Feb 1, 2027 • Annual Halving)',
          first_payout_utc: env.DEAI_FIRST_PAYOUT_UTC || '2027-02-01T00:00:00.000Z',
          next_payout_utc: nextPayoutIso,
          token_mint: mint,
          halving_year: halving.halving_year,
          monthly_pool_budget: halving.monthly_budget,
          mining_pool_total: halving.mining_pool_total,
          next_halving_utc: halving.next_halving_utc,
          halving_schedule: halving.schedule_preview,
          vault_configured: Boolean(vaultPubkey),
          vault_pubkey: vaultPubkey,
          vault_sol_balance: vaultSol,
          vault_deai_balance: vaultDeai,
          eligible_verified_miners: eligible.length,
          total_unpaid_points: totalUnpaid,
          preview_allocations: [],
          recent_batches: batches.slice(0, 12)
        }, 200, 'public, s-maxage=30, stale-while-revalidate=60');
      }

      if (path === '/api/nodes/register' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const wallet = typeof body.wallet === 'string' ? body.wallet.trim() : '';
        if (!isValidSolanaWallet(wallet)) {
          return jsonResp({ success: false, code: 'INVALID_WALLET', error: 'Invalid Solana Ed25519 Base58 wallet address.' }, 400);
        }
        const ipCheck = await checkIpWalletLimit(env, request, wallet);
        if (!ipCheck.allowed) {
          return jsonResp({ success: false, code: 'IP_WALLET_LIMIT_REACHED', error: `Anti-bot limit: max ${ipCheck.limit} distinct wallets per IP within 24h.` }, 429);
        }
        const existing = await getBlob(env, `miners/${wallet}.json`);
        const nowIso = new Date().toISOString();
        const challenge = createChallenge();
        const nodeId = '0x' + (await sha256Hex(wallet)).slice(0, 16).toUpperCase();
        const p2pEndpoint = sanitizeP2pEndpoint(body.p2p_endpoint);
        const record = {
          ...(existing || {}),
          wallet,
          node_id: nodeId,
          hardware: sanitizeText(body.hardware, 96, 'Generic Compute Device'),
          engine_mode: sanitizeText(body.engine_mode, 64, 'Tensor Matrix Compute'),
          vram_gb: Number(clampNumber(body.vram_gb, 0, 1024, 0).toFixed(2)),
          cpu_cores: Math.round(clampNumber(body.cpu_cores, 0, 1024, 0)) || Number((existing && existing.cpu_cores) || 0),
          cuda: Boolean(body.cuda),
          supports_llm: Boolean(body.supports_llm),
          supports_cpu_rental: Boolean(body.supports_cpu_rental),
          supports_render: Boolean(body.supports_render),
          llm_model: sanitizeText(body.llm_model, 64, null),
          p2p_endpoint: p2pEndpoint !== null ? p2pEndpoint : ((existing && existing.p2p_endpoint) || null),
          wallet_verified: true,
          verified_cluster: 'solana-ed25519',
          wallet_verified_at: (existing && existing.wallet_verified_at) || nowIso,
          tflops: Number((existing && existing.tflops) || 0),
          total_reward: Number((existing && existing.total_reward) || 0),
          paid_reward: Number((existing && existing.paid_reward) || 0),
          epochs: Number((existing && existing.epochs) || 0),
          jobs_completed: Number((existing && existing.jobs_completed) || 0),
          active_challenge: challenge,
          first_seen: (existing && existing.first_seen) || nowIso,
          last_seen: nowIso
        };
        await putBlob(env, `miners/${wallet}.json`, record);
        return jsonResp({
          success: true,
          node_id: nodeId,
          wallet,
          wallet_verified: true,
          existing_rewards: Number(record.total_reward.toFixed(4)),
          epochs: record.epochs,
          challenge
        });
      }

      if (path === '/api/nodes/heartbeat' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const wallet = typeof body.wallet === 'string' ? body.wallet.trim() : '';
        if (!isValidSolanaWallet(wallet)) return jsonResp({ status: 'REJECTED', code: 'INVALID_WALLET' }, 400);
        const poiHash = sanitizeText(body.poi_hash, 80, '');
        if (poiHash.length < 8) return jsonResp({ status: 'REJECTED', code: 'INVALID_POI_HASH' }, 400);

        const existing = await getBlob(env, `miners/${wallet}.json`);
        if (!existing) return jsonResp({ status: 'REJECTED', code: 'WALLET_NOT_REGISTERED' }, 403);
        if (existing.last_poi_hash && existing.last_poi_hash === poiHash) {
          return jsonResp({ status: 'DUPLICATE_PROOF', wallet, total_reward: Number((existing.total_reward || 0).toFixed(4)), epochs: existing.epochs || 0 });
        }
        const nowMs = Date.now();
        const prevMs = Date.parse(existing.last_heartbeat_at || '');
        if (Number.isFinite(prevMs) && nowMs - prevMs < HEARTBEAT_COOLDOWN_MS) {
          return jsonResp({ status: 'RATE_LIMITED', wallet, total_reward: Number((existing.total_reward || 0).toFixed(4)), epochs: existing.epochs || 0 }, 429);
        }

        const check = await verifyPoiChallenge(wallet, existing.active_challenge, body.challenge_nonce, body.challenge_solution, poiHash);
        if (!check.ok) return jsonResp({ status: 'REJECTED', code: check.reason }, 403);

        const reward = Number(clampNumber(body.reward, 0.0001, MAX_REWARD_PER_HEARTBEAT, 0.001).toFixed(4));
        const nextChallenge = createChallenge();
        const nowIso = new Date(nowMs).toISOString();
        const supportsLlm = body.supports_llm !== undefined ? Boolean(body.supports_llm) : Boolean(existing.supports_llm);
        const supportsCpuRental = body.supports_cpu_rental !== undefined ? Boolean(body.supports_cpu_rental) : Boolean(existing.supports_cpu_rental);
        const supportsRender = body.supports_render !== undefined ? Boolean(body.supports_render) : Boolean(existing.supports_render);
        const cpuCores = body.cpu_cores !== undefined ? Math.round(clampNumber(body.cpu_cores, 0, 1024, 0)) : Number(existing.cpu_cores || 0);
        const hardware = sanitizeText(body.hardware, 96, existing.hardware || 'Compute Node');
        const nodeId = existing.node_id || ('0x' + (await sha256Hex(wallet)).slice(0, 16).toUpperCase());
        const updated = {
          ...existing,
          node_id: nodeId,
          hardware,
          engine_mode: sanitizeText(body.engine_mode, 64, existing.engine_mode || 'Tensor Matrix Compute'),
          tflops: Number(clampNumber(body.tflops, 0, 500, 0).toFixed(3)),
          cpu_cores: cpuCores,
          cuda: body.cuda !== undefined ? Boolean(body.cuda) : Boolean(existing.cuda),
          supports_llm: supportsLlm,
          supports_cpu_rental: supportsCpuRental,
          supports_render: supportsRender,
          llm_model: body.llm_model !== undefined ? sanitizeText(body.llm_model, 64, null) : (existing.llm_model || null),
          p2p_endpoint: body.p2p_endpoint !== undefined ? sanitizeP2pEndpoint(body.p2p_endpoint) : (existing.p2p_endpoint || null),
          total_reward: Number((Number(existing.total_reward || 0) + reward).toFixed(4)),
          epochs: Number(existing.epochs || 0) + 1,
          last_poi_hash: poiHash,
          active_challenge: nextChallenge,
          last_seen: nowIso,
          last_heartbeat_at: nowIso
        };
        await putBlob(env, `miners/${wallet}.json`, updated);

        let pendingJob = null;
        const canClaimJob = (j) => {
          if (!j) return false;
          if (j.task_type === 'tensor_compute') return true;
          if (j.task_type === 'llm_prompt') return supportsLlm;
          if (j.task_type === 'cpu_compute') return supportsCpuRental;
          if (j.task_type === 'render_frame') return supportsRender;
          return false;
        };
        const rows = await neonQuery(env, "SELECT key, data FROM deai_kv WHERE prefix = 'jobs/' AND data->>'status' = 'QUEUED' ORDER BY updated_at ASC LIMIT 8");
        for (const r of rows) {
          const j = r.data;
          if (!j || nowMs > Number(j.expires_at || 0) || !canClaimJob(j)) continue;
          const proc = { ...j, status: 'PROCESSING', assigned_wallet: wallet, assigned_node_id: nodeId, assigned_hardware: hardware, claimed_at: nowIso, expires_at: nowMs + 90000 };
          const claimed = await neonQuery(env, "UPDATE deai_kv SET data = $2::jsonb, updated_at = NOW() WHERE key = $1 AND data->>'status' = 'QUEUED' RETURNING data", [r.key, JSON.stringify(proc)]);
          if (claimed.length) {
            pendingJob = {
              job_id: proc.job_id,
              task_type: proc.task_type,
              prompt: proc.prompt,
              matrix_size: proc.matrix_size || null,
              matrix_seed: proc.matrix_seed || null,
              cpu_work_units: proc.cpu_work_units || null,
              render_width: proc.render_width || null,
              render_height: proc.render_height || null
            };
            break;
          }
        }

        return jsonResp({
          status: 'ACK',
          wallet,
          node_id: nodeId,
          accepted_reward: reward,
          total_reward: updated.total_reward,
          epochs: updated.epochs,
          next_challenge: nextChallenge,
          pending_job: pendingJob
        });
      }

      if (path === '/api/jobs/submit' && request.method === 'POST') {
        const rate = await checkIpActionLimit(env, request, 'job_submit', 30, 3600 * 1000);
        if (!rate.allowed) return jsonResp({ success: false, code: 'JOB_RATE_LIMITED', error: 'Rate limit reached.' }, 429);
        const body = await request.json().catch(() => ({}));
        const taskType = ALLOWED_TASK_TYPES.has(body.task_type) ? body.task_type : 'llm_prompt';
        const prompt = sanitizeText(body.prompt, 500, '');
        if (taskType === 'llm_prompt' && prompt.length < 3) return jsonResp({ success: false, error: 'Prompt too short.' }, 400);

        const miners = await listPrefix(env, 'miners/', 5000);
        const nowMs = Date.now();
        const online = miners.filter((m) => Number.isFinite(Date.parse(m.last_seen || '')) && nowMs - Date.parse(m.last_seen) <= ONLINE_WINDOW_MS);
        const onlineLlm = online.filter((m) => m.supports_llm === true);
        const onlineCpu = online.filter((m) => m.supports_cpu_rental === true);
        const onlineRender = online.filter((m) => m.supports_render === true);

        const jobId = `job_${randomHex(8)}`;
        const matrixSize = taskType === 'tensor_compute' ? Math.round(clampNumber(body.matrix_size, 24, 96, 48)) : null;
        const cpuWorkUnits = taskType === 'cpu_compute' ? Math.round(clampNumber(body.cpu_work_units, 20000, 150000, 60000)) : null;
        const renderWidth = taskType === 'render_frame' ? Math.round(clampNumber(body.render_width, 64, 160, 96)) : null;
        const renderHeight = taskType === 'render_frame' ? Math.round(clampNumber(body.render_height, 36, 90, 54)) : null;
        const randBuf = new Uint32Array(1);
        crypto.getRandomValues(randBuf);
        const matrixSeed = taskType !== 'llm_prompt'
          ? (Number.isFinite(Number(body.matrix_seed)) ? Math.round(clampNumber(body.matrix_seed, 100, 999999, 12345)) : 1000 + (randBuf[0] % 990000))
          : null;
        const promptLabel = taskType === 'llm_prompt'
          ? prompt
          : taskType === 'cpu_compute'
            ? `CPU Compute Rental Batch (${cpuWorkUnits.toLocaleString('en-US')} iters, Seed #${matrixSeed})`
            : taskType === 'render_frame'
              ? `3D PBR Raytrace Frame (${renderWidth}x${renderHeight}, Seed #${matrixSeed})`
              : `Verify ${matrixSize}x${matrixSize} FP32 Matrix Multiply (Seed #${matrixSeed})`;

        let job = {
          job_id: jobId,
          task_type: taskType,
          prompt: promptLabel,
          matrix_size: matrixSize,
          matrix_seed: matrixSeed,
          cpu_work_units: cpuWorkUnits,
          render_width: renderWidth,
          render_height: renderHeight,
          status: 'QUEUED',
          created_at: new Date(nowMs).toISOString(),
          expires_at: nowMs + 90000,
          preview_image: null,
          reward_awarded: 0
        };

        const hasMatching = taskType === 'tensor_compute'
          ? online.length > 0
          : taskType === 'cpu_compute'
            ? onlineCpu.length > 0
            : taskType === 'render_frame'
              ? onlineRender.length > 0
              : onlineLlm.length > 0;

        if (taskType !== 'llm_prompt' && !hasMatching) {
          job = await executeCloudFallbackJob(job);
        } else if (taskType === 'llm_prompt' && onlineLlm.length === 0 && env.AI) {
          job = await runEdgeAiFallback(env, job, prompt);
        }

        await putBlob(env, `jobs/${jobId}.json`, job);
        return jsonResp({
          success: true,
          job_id: jobId,
          task_type: taskType,
          status: job.status,
          online_nodes: online.length,
          online_llm_nodes: onlineLlm.length,
          online_cpu_nodes: onlineCpu.length,
          online_render_nodes: onlineRender.length,
          expires_in_s: 90
        });
      }

      if (path === '/api/jobs/status' && request.method === 'GET') {
        if (url.searchParams.get('recent') === '1') {
          const jobs = await listPrefix(env, 'jobs/', 40);
          const completed = jobs
            .filter((j) => j && j.status === 'COMPLETED' && j.response)
            .sort((a, b) => String(b.completed_at || '').localeCompare(String(a.completed_at || '')))
            .slice(0, 6)
            .map(formatPublicJob);
          return jsonResp({ count: completed.length, jobs: completed }, 200, 'public, s-maxage=20, stale-while-revalidate=40');
        }
        const id = (url.searchParams.get('id') || '').trim();
        if (!JOB_ID_RE.test(id)) return jsonResp({ error: 'Invalid job id.' }, 400);
        let job = await getBlob(env, `jobs/${id}.json`);
        if (!job) return jsonResp({ error: 'Job not found.' }, 404);
        const ageMs = Date.now() - Date.parse(job.created_at || '');
        if (job.task_type !== 'llm_prompt' && job.status === 'QUEUED' && Number.isFinite(ageMs) && ageMs >= 6000) {
          job = await executeCloudFallbackJob(job);
          await putBlob(env, `jobs/${id}.json`, job);
        } else if (job.task_type === 'llm_prompt' && job.status === 'QUEUED' && Number.isFinite(ageMs) && ageMs >= 8000 && env.AI) {
          const updated = await runEdgeAiFallback(env, job, job.prompt);
          if (updated.status === 'COMPLETED') {
            job = updated;
            await putBlob(env, `jobs/${id}.json`, job);
          }
        }
        return jsonResp(formatPublicJob(job));
      }

      if (path === '/api/jobs/complete' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const wallet = typeof body.wallet === 'string' ? body.wallet.trim() : '';
        const jobId = typeof body.job_id === 'string' ? body.job_id.trim() : '';
        if (!isValidSolanaWallet(wallet) || !JOB_ID_RE.test(jobId)) return jsonResp({ status: 'REJECTED' }, 400);
        const poiHash = sanitizeText(body.poi_hash, 80, '');
        const [miner, job] = await Promise.all([getBlob(env, `miners/${wallet}.json`), getBlob(env, `jobs/${jobId}.json`)]);
        if (!miner || !job || job.assigned_wallet !== wallet) return jsonResp({ status: 'REJECTED' }, 403);
        const check = await verifyPoiChallenge(wallet, miner.active_challenge, body.challenge_nonce, body.challenge_solution, poiHash);
        if (!check.ok) return jsonResp({ status: 'REJECTED', code: check.reason }, 403);
        const nextChallenge = createChallenge();
        const completed = {
          ...job,
          status: 'COMPLETED',
          model: sanitizeText(body.model, 80, 'Local Compute Engine'),
          response: sanitizeText(body.response, 3000, ''),
          preview_image: sanitizePreviewImage(body.preview_image),
          latency_ms: Math.round(clampNumber(body.latency_ms, 1, 180000, 100)),
          tflops: Number(clampNumber(body.tflops, 0, 500, 0).toFixed(3)),
          poi_hash: poiHash,
          reward_awarded: 0.025,
          completed_at: new Date().toISOString()
        };
        const updatedMiner = {
          ...miner,
          total_reward: Number((Number(miner.total_reward || 0) + 0.025).toFixed(4)),
          jobs_completed: Number(miner.jobs_completed || 0) + 1,
          active_challenge: nextChallenge
        };
        await Promise.all([putBlob(env, `jobs/${jobId}.json`, completed), putBlob(env, `miners/${wallet}.json`, updatedMiner)]);
        return jsonResp({ status: 'COMPLETED', total_reward: updatedMiner.total_reward, next_challenge: nextChallenge });
      }

      return jsonResp({ error: 'Not Found' }, 404);
    } catch (err) {
      return jsonResp({ error: err && err.message ? err.message : String(err) }, 500);
    }
  }
};
