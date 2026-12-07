const crypto = require('crypto');
const {
  WALLET_VERIFY_TTL_MS,
  setCors,
  isValidSolanaWallet,
  sanitizeText,
  clampNumber,
  getMinerRecord,
  saveMinerRecord,
  verifySolanaWalletOnChain,
  checkAndRecordIpWallet,
  createPoiChallenge
} = require('../_lib/store');

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  try {
    const body = req.body || {};
    const wallet = typeof body.wallet === 'string' ? body.wallet.trim() : '';

    if (!isValidSolanaWallet(wallet)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_WALLET',
        error: 'Invalid Solana Ed25519 Base58 wallet address.'
      });
    }

    // 1. Automatic IP anti-sybil limit (max 5 unique wallets / 24h per IP)
    const ipCheck = await checkAndRecordIpWallet(req, wallet);
    if (!ipCheck.allowed) {
      return res.status(429).json({
        success: false,
        code: 'IP_WALLET_LIMIT_REACHED',
        error: `Anti-bot limit: max ${ipCheck.limit} distinct wallets per IP within 24h.`
      });
    }

    const existing = await getMinerRecord(wallet);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // 2. Automatic Solana On-Chain Activity Verification (Mainnet or Devnet)
    const prevCheckedMs = Date.parse((existing && existing.wallet_verified_at) || '');
    const needsChainCheck = !(
      existing &&
      existing.wallet_verified === true &&
      Number.isFinite(prevCheckedMs) &&
      nowMs - prevCheckedMs < WALLET_VERIFY_TTL_MS
    );

    let walletVerified = Boolean(existing && existing.wallet_verified);
    let verifiedCluster = (existing && existing.verified_cluster) || null;
    let walletVerifiedAt = (existing && existing.wallet_verified_at) || null;

    if (needsChainCheck) {
      const check = await verifySolanaWalletOnChain(wallet);
      if (check.status === 'RPC_ERROR') {
        return res.status(503).json({
          success: false,
          code: 'RPC_UNAVAILABLE',
          error: 'Solana RPC verification temporarily unavailable. Please retry in a few seconds.'
        });
      }
      if (!check.verified) {
        return res.status(403).json({
          success: false,
          code: 'WALLET_UNVERIFIED',
          error: 'Empty/unverified Solana wallet rejected. Wallet needs >= 0.001 SOL or 1 past tx on Solana Mainnet or Devnet (get free test SOL at https://faucet.solana.com).'
        });
      }
      walletVerified = true;
      verifiedCluster = check.cluster;
      walletVerifiedAt = check.checked_at;
    }

    // 3. Issue a single-use mathematical PoI challenge for this session
    const challenge = createPoiChallenge();
    const nodeId = '0x' + crypto.createHash('sha256').update(wallet).digest('hex').slice(0, 16).toUpperCase();
    const hardware = sanitizeText(body.hardware, 96, 'Generic Compute Device');
    const engineMode = sanitizeText(body.engine_mode, 64, 'Tensor Matrix Compute');
    const vramGb = Number(clampNumber(body.vram_gb, 0, 1024, 0).toFixed(2));
    const cuda = Boolean(body.cuda);

    const record = existing
      ? {
          ...existing,
          node_id: nodeId,
          hardware,
          engine_mode: engineMode,
          vram_gb: vramGb,
          cuda,
          wallet_verified: walletVerified,
          verified_cluster: verifiedCluster,
          wallet_verified_at: walletVerifiedAt,
          paid_reward: Number(existing.paid_reward || 0),
          active_challenge: challenge,
          last_seen: nowIso
        }
      : {
          wallet,
          node_id: nodeId,
          hardware,
          engine_mode: engineMode,
          vram_gb: vramGb,
          cuda,
          wallet_verified: walletVerified,
          verified_cluster: verifiedCluster,
          wallet_verified_at: walletVerifiedAt,
          tflops: 0,
          total_reward: 0,
          paid_reward: 0,
          epochs: 0,
          last_job_id: null,
          last_poi_hash: null,
          active_challenge: challenge,
          first_seen: nowIso,
          last_seen: nowIso
        };

    await saveMinerRecord(record);

    return res.status(200).json({
      success: true,
      node_id: nodeId,
      wallet,
      wallet_verified: walletVerified,
      verified_cluster: verifiedCluster,
      existing_rewards: Number((record.total_reward || 0).toFixed(4)),
      paid_rewards: Number((record.paid_reward || 0).toFixed(4)),
      unpaid_rewards: Number(Math.max(0, (record.total_reward || 0) - (record.paid_reward || 0)).toFixed(4)),
      epochs: record.epochs || 0,
      challenge,
      message: `Verified on Solana (${verifiedCluster}) & registered on Testnet Ledger`
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: 'Registration failed',
      details: err && err.message ? err.message : String(err)
    });
  }
};
