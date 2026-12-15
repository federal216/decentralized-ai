const crypto = require('crypto');
const { decodeBase58, isOnEd25519Curve, rpcCall } = require('./store');

const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ASSOCIATED_TOKEN_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const PDA_MARKER = Buffer.from('ProgramDerivedAddress');
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function encodeBase58(bytes) {
  let num = 0n;
  for (const b of bytes) num = (num << 8n) + BigInt(b);
  const chars = [];
  while (num > 0n) {
    chars.push(BASE58_ALPHABET[Number(num % 58n)]);
    num /= 58n;
  }
  for (const b of bytes) {
    if (b === 0) chars.push('1');
    else break;
  }
  return chars.reverse().join('') || '1';
}

function keypairFromSecret(rawSecret) {
  if (!rawSecret || typeof rawSecret !== 'string') return null;
  const trimmed = rawSecret.trim();
  if (!trimmed) return null;
  try {
    const bytes = trimmed.startsWith('[')
      ? Uint8Array.from(JSON.parse(trimmed))
      : decodeBase58(trimmed);
    if (!bytes || bytes.length !== 64) return null;
    const seed = Buffer.from(bytes.slice(0, 32));
    const pubBytes = Buffer.from(bytes.slice(32, 64));
    const privateKey = crypto.createPrivateKey({
      key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
      format: 'der',
      type: 'pkcs8'
    });
    return {
      publicKeyBytes: pubBytes,
      publicKeyBase58: encodeBase58(pubBytes),
      privateKey
    };
  } catch {
    return null;
  }
}

function getAssociatedTokenAddress(mintBase58, ownerBase58) {
  const ownerBytes = Buffer.from(decodeBase58(ownerBase58));
  const mintBytes = Buffer.from(decodeBase58(mintBase58));
  const tokenProgBytes = Buffer.from(decodeBase58(TOKEN_PROGRAM_ID));
  const ataProgBytes = Buffer.from(decodeBase58(ASSOCIATED_TOKEN_PROGRAM_ID));

  for (let bump = 255; bump >= 0; bump--) {
    const hash = crypto.createHash('sha256')
      .update(ownerBytes)
      .update(tokenProgBytes)
      .update(mintBytes)
      .update(Buffer.from([bump]))
      .update(ataProgBytes)
      .update(PDA_MARKER)
      .digest();
    if (!isOnEd25519Curve(hash)) {
      return encodeBase58(hash);
    }
  }
  throw new Error('Unable to derive associated token PDA');
}

function encodeCompactU16(len) {
  const out = [];
  let rem = len;
  while (true) {
    let elem = rem & 0x7f;
    rem >>= 7;
    if (rem === 0) {
      out.push(elem);
      break;
    }
    out.push(elem | 0x80);
  }
  return Buffer.from(out);
}

function createAtaIdempotentIx(payer, destAta, destOwner, mint) {
  return {
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: destAta, isSigner: false, isWritable: true },
      { pubkey: destOwner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false }
    ],
    data: Buffer.from([1])
  };
}

function createSplTransferIx(sourceAta, destAta, owner, baseUnitsBigInt) {
  const data = Buffer.alloc(9);
  data.writeUInt8(3, 0);
  data.writeBigUInt64LE(BigInt(baseUnitsBigInt), 1);
  return {
    programId: TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: sourceAta, isSigner: false, isWritable: true },
      { pubkey: destAta, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false }
    ],
    data
  };
}

function serializeSignedLegacyTx(instructions, feePayerKeypair, recentBlockhash) {
  const metas = new Map();
  const addMeta = (pubkey, isSigner, isWritable) => {
    const prev = metas.get(pubkey);
    if (prev) {
      prev.isSigner = prev.isSigner || isSigner;
      prev.isWritable = prev.isWritable || isWritable;
    } else {
      metas.set(pubkey, { pubkey, isSigner, isWritable });
    }
  };

  addMeta(feePayerKeypair.publicKeyBase58, true, true);
  for (const ix of instructions) {
    addMeta(ix.programId, false, false);
    for (const k of ix.keys) {
      addMeta(k.pubkey, k.isSigner, k.isWritable);
    }
  }

  const allMetas = Array.from(metas.values());
  allMetas.sort((a, b) => {
    if (a.isSigner !== b.isSigner) return a.isSigner ? -1 : 1;
    if (a.isWritable !== b.isWritable) return a.isWritable ? -1 : 1;
    return a.pubkey.localeCompare(b.pubkey, 'en');
  });

  // Ensure feePayer is strictly index 0
  const feeIdx = allMetas.findIndex((m) => m.pubkey === feePayerKeypair.publicKeyBase58);
  if (feeIdx > 0) {
    const [fp] = allMetas.splice(feeIdx, 1);
    allMetas.unshift(fp);
  }

  let numRequiredSignatures = 0;
  let numReadonlySignedAccounts = 0;
  let numReadonlyUnsignedAccounts = 0;
  const indexMap = new Map();

  allMetas.forEach((m, idx) => {
    indexMap.set(m.pubkey, idx);
    if (m.isSigner) {
      numRequiredSignatures += 1;
      if (!m.isWritable) numReadonlySignedAccounts += 1;
    } else if (!m.isWritable) {
      numReadonlyUnsignedAccounts += 1;
    }
  });

  const messageParts = [
    Buffer.from([numRequiredSignatures, numReadonlySignedAccounts, numReadonlyUnsignedAccounts]),
    encodeCompactU16(allMetas.length),
    ...allMetas.map((m) => Buffer.from(decodeBase58(m.pubkey))),
    Buffer.from(decodeBase58(recentBlockhash)),
    encodeCompactU16(instructions.length)
  ];

  for (const ix of instructions) {
    const progIdx = indexMap.get(ix.programId);
    const keyIndices = Buffer.from(ix.keys.map((k) => indexMap.get(k.pubkey)));
    messageParts.push(
      Buffer.from([progIdx]),
      encodeCompactU16(keyIndices.length),
      keyIndices,
      encodeCompactU16(ix.data.length),
      ix.data
    );
  }

  const messageBytes = Buffer.concat(messageParts);
  const signature = crypto.sign(null, messageBytes, feePayerKeypair.privateKey);
  const emptyOtherSigs = numRequiredSignatures > 1
    ? Buffer.alloc((numRequiredSignatures - 1) * 64)
    : Buffer.alloc(0);
  return {
    wireTx: Buffer.concat([encodeCompactU16(numRequiredSignatures), signature, emptyOtherSigs, messageBytes]),
    feePayerSignatureBase58: encodeBase58(signature)
  };
}

function serializeSignedLegacyTxBytes(instructions, feePayerKeypair, recentBlockhash) {
  return serializeSignedLegacyTx(instructions, feePayerKeypair, recentBlockhash).wireTx;
}

function parseAmountToBaseUnits9(rawAmount) {
  const s = String(rawAmount ?? '').trim().replace(/,/g, '');
  if (!/^\d+(\.\d{1,9})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  const units = BigInt(whole) * 1000000000n + BigInt(frac.padEnd(9, '0'));
  return units > 0n ? units : null;
}

async function buildVaultDepositPartialTx(rpcUrl, feePayerSecret, senderWallet, mint, rawAmount) {
  const feePayerKeypair = keypairFromSecret(feePayerSecret);
  if (!feePayerKeypair) {
    throw new Error('Payout vault secret key not configured');
  }
  const baseUnits = parseAmountToBaseUnits9(rawAmount);
  if (!baseUnits || baseUnits > 1000000n * 1000000000n) {
    throw new Error('Amount must be between 0.000000001 and 1,000,000 $DEAIM');
  }

  const senderAta = getAssociatedTokenAddress(mint, senderWallet);
  const vaultAta = getAssociatedTokenAddress(mint, feePayerKeypair.publicKeyBase58);

  const [senderBalRes, vaultAtaRes, bhRes] = await Promise.all([
    rpcCall(rpcUrl, 'getTokenAccountBalance', [senderAta, { commitment: 'confirmed' }], 6000),
    rpcCall(rpcUrl, 'getAccountInfo', [vaultAta, { encoding: 'base64', commitment: 'confirmed' }], 6000),
    rpcCall(rpcUrl, 'getLatestBlockhash', [{ commitment: 'confirmed' }], 6000)
  ]);

  const senderRaw = senderBalRes.ok && senderBalRes.result && senderBalRes.result.value && senderBalRes.result.value.amount;
  if (!senderRaw || BigInt(senderRaw) < baseUnits) {
    throw new Error('Insufficient $DEAIM token balance on Solana Devnet for this transfer');
  }

  const blockhash = bhRes.ok && bhRes.result && bhRes.result.value && bhRes.result.value.blockhash;
  if (!blockhash) throw new Error('Unable to fetch latest Solana Devnet blockhash');

  const instructions = [];
  const vaultAtaExists = Boolean(vaultAtaRes.ok && vaultAtaRes.result && vaultAtaRes.result.value);
  if (!vaultAtaExists) {
    instructions.push(createAtaIdempotentIx(feePayerKeypair.publicKeyBase58, vaultAta, feePayerKeypair.publicKeyBase58, mint));
  }
  instructions.push(createSplTransferIx(senderAta, vaultAta, senderWallet, baseUnits));

  const { wireTx, feePayerSignatureBase58 } = serializeSignedLegacyTx(instructions, feePayerKeypair, blockhash);
  return {
    txBase64: wireTx.toString('base64'),
    vaultPubkey: feePayerKeypair.publicKeyBase58,
    vaultSignatureBase58: feePayerSignatureBase58,
    vaultAta,
    senderAta,
    blockhash,
    amountBaseUnits: baseUnits.toString()
  };
}

async function sendAndConfirmBatchTx(rpcUrl, instructions, feePayerKeypair) {
  const bhRes = await rpcCall(rpcUrl, 'getLatestBlockhash', [{ commitment: 'confirmed' }], 6000);
  const blockhash = bhRes.ok && bhRes.result && bhRes.result.value && bhRes.result.value.blockhash;
  if (!blockhash) throw new Error('Unable to fetch latest Solana blockhash');

  const wireTx = serializeSignedLegacyTxBytes(instructions, feePayerKeypair, blockhash);
  const sendRes = await rpcCall(
    rpcUrl,
    'sendTransaction',
    [wireTx.toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }],
    8000
  );
  if (!sendRes.ok || typeof sendRes.result !== 'string') {
    throw new Error('Solana sendTransaction failed');
  }
  const sig = sendRes.result;

  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 900));
    const stRes = await rpcCall(rpcUrl, 'getSignatureStatuses', [[sig]], 4000);
    const st = stRes.ok && stRes.result && stRes.result.value && stRes.result.value[0];
    if (st && st.err) {
      throw new Error(`Transaction failed on-chain: ${JSON.stringify(st.err)}`);
    }
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) {
      return sig;
    }
  }
  return sig;
}

module.exports = {
  keypairFromSecret,
  getAssociatedTokenAddress,
  createAtaIdempotentIx,
  createSplTransferIx,
  serializeSignedLegacyTx: serializeSignedLegacyTxBytes,
  buildVaultDepositPartialTx,
  sendAndConfirmBatchTx
};
