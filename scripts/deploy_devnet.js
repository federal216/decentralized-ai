const {
    Connection,
    Keypair,
    PublicKey,
    LAMPORTS_PER_SOL,
    clusterApiUrl,
    Transaction,
    sendAndConfirmTransaction
} = require('@solana/web3.js');
const {
    createMint,
    getOrCreateAssociatedTokenAccount,
    mintTo,
    setAuthority,
    AuthorityType
} = require('@solana/spl-token');
const { createUmi } = require('@metaplex-foundation/umi-bundle-defaults');
const { createSignerFromKeypair, signerIdentity } = require('@metaplex-foundation/umi');
const {
    fromWeb3JsKeypair,
    fromWeb3JsPublicKey,
    toWeb3JsInstruction
} = require('@metaplex-foundation/umi-web3js-adapters');
const {
    createMetadataAccountV3,
    findMetadataPda
} = require('@metaplex-foundation/mpl-token-metadata');
const fs = require('fs');
const path = require('path');

const WALLET_PATH = path.join(__dirname, 'devnet_keypair.json');
const CONFIG_PATH = path.join(__dirname, '..', 'devnet_config.json');
const METADATA_URI = 'https://federal216.github.io/decentralized-ai/token_metadata.json';

// Parse CLI args
const args = process.argv.slice(2);
let recipientArg = null;
for (let i = 0; i < args.length; i++) {
    if (args[i] === '--recipient' && args[i + 1]) {
        recipientArg = args[i + 1];
    }
}

async function main() {
    console.log('\x1b[36m[*] Connecting to Solana Devnet RPC...\x1b[0m');
    const connection = new Connection(clusterApiUrl('devnet'), 'confirmed');

    // 1. Load or Generate Keypair
    let payer;
    if (fs.existsSync(WALLET_PATH)) {
        const secretKey = Uint8Array.from(JSON.parse(fs.readFileSync(WALLET_PATH, 'utf-8')));
        payer = Keypair.fromSecretKey(secretKey);
    } else {
        payer = Keypair.generate();
        fs.writeFileSync(WALLET_PATH, JSON.stringify(Array.from(payer.secretKey)));
    }
    
    console.log(`\x1b[32m[✔] Deployer/Fee Payer Wallet:\x1b[0m \x1b[1m${payer.publicKey.toBase58()}\x1b[0m`);

    // 2. Check Balance
    let balance = await connection.getBalance(payer.publicKey);
    const solBalance = (balance / LAMPORTS_PER_SOL);
    console.log(`[*] Deployer Balance: \x1b[93m${solBalance.toFixed(4)} SOL\x1b[0m`);

    if (balance < 0.05 * LAMPORTS_PER_SOL) {
        console.log('\n' + '='.repeat(80));
        console.log('\x1b[33m[!] DEVNET SOL GEREKLİ (TAMAMEN ÜCRETSİZ - 0 TL)\x1b[0m');
        console.log(`Deployer adresine işlem ücreti için ~0.1 - 0.5 test SOL'u gerekiyor.`);
        console.log(`Lütfen tarayıcından şu adresi aç: \x1b[96mhttps://faucet.solana.com\x1b[0m`);
        console.log(`Ve bu adrese test SOL'u gönder:\n  👉 \x1b[92m\x1b[1m${payer.publicKey.toBase58()}\x1b[0m\n`);
        console.log(`Test SOL'u gelince komutu tekrar çalıştırman yeterli!`);
        console.log('='.repeat(80) + '\n');
        process.exit(1);
    }

    // 3. Determine Recipient (Default to Payer or Custom Phantom Public Key)
    let recipientPubkey = payer.publicKey;
    if (recipientArg) {
        try {
            recipientPubkey = new PublicKey(recipientArg);
            console.log(`\x1b[32m[✔] Recipient Phantom Wallet:\x1b[0m ${recipientPubkey.toBase58()}`);
        } catch (e) {
            console.log(`\x1b[31m[!] Invalid recipient address provided, defaulting to deployer.\x1b[0m`);
        }
    }

    // 4. Create SPL Token Mint ($DEAIM)
    console.log('\x1b[36m[*] Initializing SPL Token Mint ($DEAIM - 9 Decimals)...\x1b[0m');
    const mint = await createMint(
        connection,
        payer,
        payer.publicKey,       // Mint Authority
        payer.publicKey,       // Freeze Authority
        9                      // 9 Decimals
    );
    console.log(`\x1b[32m[✔] $DEAIM Token Mint Created:\x1b[0m \x1b[1m\x1b[93m${mint.toBase58()}\x1b[0m`);

    // 5. Create Token Account & Mint 1,000,000 $DEAIM
    console.log(`\x1b[36m[*] Creating Associated Token Account for: ${recipientPubkey.toBase58()}...\x1b[0m`);
    const tokenAccount = await getOrCreateAssociatedTokenAccount(
        connection,
        payer,
        mint,
        recipientPubkey
    );
    console.log(`\x1b[32m[✔] Token Account Address:\x1b[0m ${tokenAccount.address.toBase58()}`);

    const supply = 1000000n * 1000000000n; // 1,000,000 with 9 decimals
    console.log('\x1b[36m[*] Minting 1,000,000 $DEAIM into Vault...\x1b[0m');
    await mintTo(
        connection,
        payer,
        mint,
        tokenAccount.address,
        payer,
        supply
    );
    console.log('\x1b[32m[✔] 1,000,000 $DEAIM Minted Successfully!\x1b[0m');

    // 6. Attach Metaplex Token Metadata BEFORE revoking Mint Authority
    console.log('\x1b[36m[*] Attaching Metaplex Token Metadata (Decentralized AI Mesh / $DEAIM)...\x1b[0m');
    const rpcUrl = clusterApiUrl('devnet');
    const umi = createUmi(rpcUrl);
    const umiSigner = createSignerFromKeypair(umi, fromWeb3JsKeypair(payer));
    umi.use(signerIdentity(umiSigner));
    const umiMint = fromWeb3JsPublicKey(mint);
    const metadataPda = findMetadataPda(umi, { mint: umiMint });
    const metadataBuilder = createMetadataAccountV3(umi, {
        metadata: metadataPda,
        mint: umiMint,
        mintAuthority: umiSigner,
        payer: umiSigner,
        updateAuthority: umiSigner.publicKey,
        data: {
            name: 'Decentralized AI Mesh',
            symbol: 'DEAIM',
            uri: METADATA_URI,
            sellerFeeBasisPoints: 0,
            creators: null,
            collection: null,
            uses: null,
        },
        isMutable: true,
        collectionDetails: null,
    });
    const metadataTx = new Transaction().add(
        ...metadataBuilder.getInstructions().map(toWeb3JsInstruction)
    );
    const metadataSig = await sendAndConfirmTransaction(connection, metadataTx, [payer], {
        commitment: 'confirmed'
    });
    console.log(`\x1b[32m[✔] Metaplex Metadata Attached! PDA:\x1b[0m ${metadataPda[0]} (tx: ${metadataSig})`);

    // 7. Revoke Mint Authority & Freeze Authority AFTER metadata is attached
    console.log('\x1b[36m[*] Revoking Mint Authority (Enforcing 1,000,000 Hard Cap)...\x1b[0m');
    await setAuthority(
        connection,
        payer,
        mint,
        payer.publicKey,
        AuthorityType.MintTokens,
        null
    );
    console.log('\x1b[32m[✔] Mint Authority Revoked! Supply is permanently capped at 1,000,000.\x1b[0m');

    console.log('\x1b[36m[*] Revoking Freeze Authority...\x1b[0m');
    await setAuthority(
        connection,
        payer,
        mint,
        payer.publicKey,
        AuthorityType.FreezeAccount,
        null
    );
    console.log('\x1b[32m[✔] Freeze Authority Revoked!\x1b[0m');

    // Save configuration
    const config = {
        network: "devnet",
        rpc_url: rpcUrl,
        name: "Decentralized AI Mesh",
        symbol: "DEAIM",
        mint_address: mint.toBase58(),
        metadata_pda: String(metadataPda[0]),
        metadata_uri: METADATA_URI,
        recipient_wallet: recipientPubkey.toBase58(),
        token_account: tokenAccount.address.toBase58(),
        decimals: 9,
        max_supply: "1,000,000",
        mint_authority: null,
        freeze_authority: null,
        explorer_url: `https://explorer.solana.com/address/${mint.toBase58()}?cluster=devnet`,
        created_at: new Date().toISOString()
    };
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));

    console.log('\n' + '='.repeat(80));
    console.log('\x1b[32m🎉 DECENTRALIZED AI MESH ($DEAIM) DEVNET BAŞARIYLA YAYINLANDI!\x1b[0m');
    console.log(`  • Token Adı:      Decentralized AI Mesh ($DEAIM)`);
    console.log(`  • Toplam Arz:     1,000,000 (Sabit & Kilitli)`);
    console.log(`  • Mint Adresi:    \x1b[93m${mint.toBase58()}\x1b[0m`);
    console.log(`  • Sahip Cüzdan:   \x1b[94m${recipientPubkey.toBase58()}\x1b[0m`);
    console.log(`  • Solana Explorer:\x1b[96mhttps://explorer.solana.com/address/${mint.toBase58()}?cluster=devnet\x1b[0m`);
    console.log('='.repeat(80) + '\n');
}

main().catch(err => {
    console.error('\x1b[31m[ERROR]\x1b[0m', err.message || err);
    process.exit(1);
});
