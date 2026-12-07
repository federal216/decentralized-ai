const { put, list, get } = require('@vercel/blob');

const TOKEN_MINT = '9Q9PhpuEn1jx4CVPsGw4cbMPVcAopBJq9KjaVzALx7Rh';
const SOLANA_DEVNET_RPC = 'https://api.devnet.solana.com';
const BASE58_WALLET_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ONLINE_WINDOW_MS = 120 * 1000;
const HEARTBEAT_COOLDOWN_MS = 1500;
const MAX_REWARD_PER_HEARTBEAT = 0.05;
const CACHE_TTL_MS = 3500;

// In-memory fallback when running locally without Blob credentials
const memoryMiners = new Map();
let cachedMiners = null;
let cachedAt = 0;

function hasBlobCredentials() {
  return Boolean(
    process.env.BLOB_READ_WRITE_TOKEN ||
    process.env.BLOB_STORE_ID ||
    process.env.VERCEL_OIDC_TOKEN
  );
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
}

function isValidSolanaWallet(wallet) {
  return typeof wallet === 'string' && BASE58_WALLET_RE.test(wallet.trim());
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

function clampNumber(val, min, max, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

async function streamToText(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf-8');
}

async function getMinerRecord(wallet) {
  if (!hasBlobCredentials()) {
    return memoryMiners.get(wallet) || null;
  }
  try {
    const res = await get(`miners/${wallet}.json`, {
      access: 'private',
      useCache: false
    });
    if (!res || res.statusCode !== 200 || !res.stream) return null;
    const raw = await streamToText(res.stream);
    return JSON.parse(raw);
  } catch (err) {
    if (err && (err.name === 'BlobNotFoundError' || err.statusCode === 404)) {
      return null;
    }
    throw err;
  }
}

async function saveMinerRecord(record) {
  cachedMiners = null;
  cachedAt = 0;

  if (!hasBlobCredentials()) {
    memoryMiners.set(record.wallet, record);
    return;
  }

  await put(`miners/${record.wallet}.json`, JSON.stringify(record), {
    access: 'private',
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: 'application/json',
    cacheControlMaxAge: 60
  });
}

async function listAllMiners() {
  const now = Date.now();
  if (cachedMiners && now - cachedAt < CACHE_TTL_MS) {
    return cachedMiners;
  }

  if (!hasBlobCredentials()) {
    const arr = Array.from(memoryMiners.values());
    cachedMiners = arr;
    cachedAt = now;
    return arr;
  }

  const allBlobs = [];
  let cursor;
  do {
    const page = await list({ prefix: 'miners/', limit: 200, cursor });
    allBlobs.push(...page.blobs);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor && allBlobs.length < 500);

  const records = [];
  const batchSize = 20;
  for (let i = 0; i < allBlobs.length; i += batchSize) {
    const slice = allBlobs.slice(i, i + batchSize);
    const loaded = await Promise.all(
      slice.map(async (b) => {
        try {
          const res = await get(b.pathname, { access: 'private', useCache: false });
          if (!res || res.statusCode !== 200 || !res.stream) return null;
          const text = await streamToText(res.stream);
          return JSON.parse(text);
        } catch {
          return null;
        }
      })
    );
    for (const item of loaded) {
      if (item && item.wallet) records.push(item);
    }
  }

  cachedMiners = records;
  cachedAt = now;
  return records;
}

async function fetchSolanaDevnetInfo() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const [slotRes, supplyRes] = await Promise.all([
      fetch(SOLANA_DEVNET_RPC, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot' }),
        signal: controller.signal
      }),
      fetch(SOLANA_DEVNET_RPC, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'getTokenSupply', params: [TOKEN_MINT] }),
        signal: controller.signal
      })
    ]);

    const slotJson = slotRes.ok ? await slotRes.json() : null;
    const supplyJson = supplyRes.ok ? await supplyRes.json() : null;
    const slot = slotJson && typeof slotJson.result === 'number' ? slotJson.result : null;
    const supplyUi = supplyJson && supplyJson.result && supplyJson.result.value
      ? supplyJson.result.value.uiAmountString || String(supplyJson.result.value.uiAmount || '1000000')
      : null;

    return { slot, supplyUi };
  } catch {
    return { slot: null, supplyUi: null };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  TOKEN_MINT,
  ONLINE_WINDOW_MS,
  HEARTBEAT_COOLDOWN_MS,
  MAX_REWARD_PER_HEARTBEAT,
  hasBlobCredentials,
  setCors,
  isValidSolanaWallet,
  shortenWallet,
  sanitizeText,
  clampNumber,
  getMinerRecord,
  saveMinerRecord,
  listAllMiners,
  fetchSolanaDevnetInfo
};
