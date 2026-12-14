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
      if (path === '/api/telemetry' && request.method === 'GET') {
        const [miners, slot] = await Promise.all([
          listPrefix(env, 'miners/', 5000),
          rpcCall(rpcUrl, 'getSlot', [])
        ]);
        const now = Date.now();
        const active = miners.filter((m) => Number.isFinite(Date.parse(m.last_seen || '')) && now - Date.parse(m.last_seen) <= ONLINE_WINDOW_MS);
        const verified = miners.filter((m) => m.wallet_verified === true);
        return jsonResp({
          protocol: 'DecentralizedAI ($DEAI)',
          status: 'CLOUDFLARE EDGE FAILOVER ACTIVE',
          network: 'devnet',
          persistence: 'neon-postgres-http',
          solana_slot: typeof slot === 'number' ? `#${slot.toLocaleString('en-US')}` : null,
          solana_slot_raw: typeof slot === 'number' ? slot : null,
          token_mint: mint,
          devnet_supply: '1,000,000',
          active_gpu_nodes: active.length,
          llm_ready_nodes: active.filter((m) => m.supports_llm === true).length,
          registered_miners: miners.length,
          verified_miners: verified.length,
          mesh_compute_tflops: Number(active.reduce((a, m) => a + (Number(m.tflops) || 0), 0).toFixed(2)),
          total_mined_rewards: Number(miners.reduce((a, m) => a + (Number(m.total_reward) || 0), 0).toFixed(4)),
          total_epochs: miners.reduce((a, m) => a + (Number(m.epochs) || 0), 0),
          payout_schedule: '0 0 1 * *',
          next_payout_utc: getNextFirstOfMonthIso(env),
          monthly_pool_budget: poolBudget,
          hard_supply_cap: '1,000,000 $DEAI',
          founder_vesting: '500,000 $DEAI (Planned 1-Yr Cliff + 10%/Yr on Mainnet)',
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
              supports_llm: Boolean(m.supports_llm),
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
        return jsonResp({
          schedule: '0 0 1 * *',
          schedule_human: '1st of every month at 00:00 UTC (first payout Feb 1, 2027)',
          first_payout_utc: env.DEAI_FIRST_PAYOUT_UTC || '2027-02-01T00:00:00.000Z',
          next_payout_utc: getNextFirstOfMonthIso(env),
          token_mint: mint,
          monthly_pool_budget: poolBudget,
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
          cuda: Boolean(body.cuda),
          supports_llm: Boolean(body.supports_llm),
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
        const hardware = sanitizeText(body.hardware, 96, existing.hardware || 'Compute Node');
        const nodeId = existing.node_id || ('0x' + (await sha256Hex(wallet)).slice(0, 16).toUpperCase());
        const updated = {
          ...existing,
          node_id: nodeId,
          hardware,
          engine_mode: sanitizeText(body.engine_mode, 64, existing.engine_mode || 'Tensor Matrix Compute'),
          tflops: Number(clampNumber(body.tflops, 0, 500, 0).toFixed(3)),
          cuda: body.cuda !== undefined ? Boolean(body.cuda) : Boolean(existing.cuda),
          supports_llm: supportsLlm,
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
        const rows = await neonQuery(env, "SELECT key, data FROM deai_kv WHERE prefix = 'jobs/' AND data->>'status' = 'QUEUED' ORDER BY updated_at ASC LIMIT 5");
        for (const r of rows) {
          const j = r.data;
          if (!j || nowMs > Number(j.expires_at || 0)) continue;
          if (!(j.task_type === 'tensor_compute' || (j.task_type === 'llm_prompt' && supportsLlm))) continue;
          const proc = { ...j, status: 'PROCESSING', assigned_wallet: wallet, assigned_node_id: nodeId, assigned_hardware: hardware, claimed_at: nowIso, expires_at: nowMs + 90000 };
          const claimed = await neonQuery(env, "UPDATE deai_kv SET data = $2::jsonb, updated_at = NOW() WHERE key = $1 AND data->>'status' = 'QUEUED' RETURNING data", [r.key, JSON.stringify(proc)]);
          if (claimed.length) {
            pendingJob = { job_id: proc.job_id, task_type: proc.task_type, prompt: proc.prompt, matrix_size: proc.matrix_size || null, matrix_seed: proc.matrix_seed || null };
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
        const taskType = body.task_type === 'tensor_compute' ? 'tensor_compute' : 'llm_prompt';
        const prompt = sanitizeText(body.prompt, 500, '');
        if (taskType === 'llm_prompt' && prompt.length < 3) return jsonResp({ success: false, error: 'Prompt too short.' }, 400);

        const miners = await listPrefix(env, 'miners/', 5000);
        const nowMs = Date.now();
        const online = miners.filter((m) => Number.isFinite(Date.parse(m.last_seen || '')) && nowMs - Date.parse(m.last_seen) <= ONLINE_WINDOW_MS);
        const onlineLlm = online.filter((m) => m.supports_llm === true);

        const jobId = `job_${randomHex(8)}`;
        const matrixSize = taskType === 'tensor_compute' ? Math.round(clampNumber(body.matrix_size, 24, 96, 48)) : null;
        const matrixSeed = taskType === 'tensor_compute' ? Math.floor(1000 + Math.random() * 990000) : null;
        let job = {
          job_id: jobId,
          task_type: taskType,
          prompt: taskType === 'llm_prompt' ? prompt : `Verify ${matrixSize}x${matrixSize} FP32 Matrix Multiply (Seed #${matrixSeed})`,
          matrix_size: matrixSize,
          matrix_seed: matrixSeed,
          status: 'QUEUED',
          created_at: new Date(nowMs).toISOString(),
          expires_at: nowMs + 90000,
          reward_awarded: 0
        };

        if (taskType === 'tensor_compute' && online.length === 0) {
          job = await executeDeterministicTensorJob(job);
        } else if (taskType === 'llm_prompt' && onlineLlm.length === 0 && env.AI) {
          try {
            const t0 = Date.now();
            const aiRes = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', { prompt });
            const reply = (aiRes && aiRes.response ? String(aiRes.response) : '').trim();
            if (reply) {
              job = {
                ...job,
                status: 'COMPLETED',
                assigned_node_id: 'CLOUDFLARE-AI-FALLBACK',
                assigned_hardware: 'Cloudflare Workers AI Edge',
                model: 'Cloudflare Workers AI (@cf/meta/llama-3.1-8b)',
                response: reply.slice(0, 3000),
                latency_ms: Math.max(1, Date.now() - t0),
                poi_hash: (await sha256Hex(`cf-ai|${jobId}|${reply.slice(0, 64)}`)).slice(0, 16),
                completed_at: new Date().toISOString()
              };
            }
          } catch {}
        }

        await putBlob(env, `jobs/${jobId}.json`, job);
        return jsonResp({ success: true, job_id: jobId, task_type: taskType, status: job.status, online_nodes: online.length, online_llm_nodes: onlineLlm.length });
      }

      if (path === '/api/jobs/status' && request.method === 'GET') {
        if (url.searchParams.get('recent') === '1') {
          const jobs = await listPrefix(env, 'jobs/', 40);
          const completed = jobs.filter((j) => j && j.status === 'COMPLETED' && j.response).slice(0, 6);
          return jsonResp({ count: completed.length, jobs: completed }, 200, 'public, s-maxage=20, stale-while-revalidate=40');
        }
        const id = (url.searchParams.get('id') || '').trim();
        if (!JOB_ID_RE.test(id)) return jsonResp({ error: 'Invalid job id.' }, 400);
        let job = await getBlob(env, `jobs/${id}.json`);
        if (!job) return jsonResp({ error: 'Job not found.' }, 404);
        if (job.task_type === 'tensor_compute' && job.status === 'QUEUED' && Date.now() - Date.parse(job.created_at || '') >= 6000) {
          job = await executeDeterministicTensorJob(job);
          await putBlob(env, `jobs/${id}.json`, job);
        }
        return jsonResp(job);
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
