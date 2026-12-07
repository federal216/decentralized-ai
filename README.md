# DecentralizedAI ($DEAI) — Open-Source DePIN Testnet Prototype

[![Solana Devnet](https://img.shields.io/badge/Solana-Devnet%20Verified-14F195?logo=solana&logoColor=white)](https://explorer.solana.com/address/HjZ8bYi9LRKRDrvid12wXA2tqFbxzqLdSxcXU736bFgL?cluster=devnet)
[![Total Supply](https://img.shields.io/badge/Max%20Supply-1%2C000%2C000%20%24DEAI-00f2fe)](https://explorer.solana.com/address/HjZ8bYi9LRKRDrvid12wXA2tqFbxzqLdSxcXU736bFgL?cluster=devnet)
[![Live API](https://img.shields.io/badge/Testnet%20API-Vercel%20Live-black?logo=vercel)](https://decentralized-ai-beta.vercel.app/api/telemetry)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **Early-stage open-source Solana Devnet prototype uniting any PC (CPU, old laptops, Mac, Linux) & GPUs for verifiable AI/tensor compute.**  
> Currently in **Devnet Testnet** phase — no Mainnet token or public liquidity pool exists yet. Zero GPU, zero SOL balance, and zero email required to join!

---

## ⚡ Quickstart: Run a Worker Node (Live Leaderboard Sync)

Join the public Devnet testnet, execute real local hardware compute (loaded Ollama LLM inference, PyTorch CUDA, NumPy BLAS matrix ops, or zero-dependency Python fallback), and sync your Proof-of-Inference points to the live leaderboard.

### Option 1: One-Click Windows Launcher
1. Download or clone this repository (`git clone https://github.com/federal216/decentralized-ai.git`).
2. Double-click `start_miner.bat`.
3. Paste your Solana Base58 wallet address (or press Enter for the Devnet demo wallet).
4. Watch your wallet & measured compute appear live at **[federal216.github.io/decentralized-ai/#leaderboard](https://federal216.github.io/decentralized-ai/#leaderboard)**.

### Option 2: Command Line (Windows / Linux / macOS)
Zero third-party dependencies required (uses Python stdlib by default; automatically leverages `torch`, `numpy`, or a running local `ollama` instance when present):
```bash
git clone https://github.com/federal216/decentralized-ai.git
cd decentralized-ai
python scripts/worker_node.py --wallet <YOUR_SOLANA_WALLET_ADDRESS>
```

---

## 🌐 Live Public Endpoints

* **Web Portal & Live Leaderboard:** [federal216.github.io/decentralized-ai](https://federal216.github.io/decentralized-ai/)
* **Vercel Mirror & API Base:** [decentralized-ai-beta.vercel.app](https://decentralized-ai-beta.vercel.app/)
* **Live Telemetry JSON:** [`GET /api/telemetry`](https://decentralized-ai-beta.vercel.app/api/telemetry)
* **Live Leaderboard JSON:** [`GET /api/nodes/leaderboard`](https://decentralized-ai-beta.vercel.app/api/nodes/leaderboard)
* **Live Mesh Job Dispatch:** [`POST /api/jobs/submit`](https://decentralized-ai-beta.vercel.app/api/jobs/submit) & [`GET /api/jobs/status?recent=1`](https://decentralized-ai-beta.vercel.app/api/jobs/status?recent=1)
* **Auto-Payout Schedule JSON:** [`GET /api/payouts`](https://decentralized-ai-beta.vercel.app/api/payouts) *(Runs 1st of every month at 00:00 UTC)*
* **Whitepaper v2.0:** [whitepaper.html](https://federal216.github.io/decentralized-ai/whitepaper.html)
* **Litepaper:** [litepaper.md](litepaper.md)
* **Founder X:** [@ibrahimkarakoc_](https://x.com/ibrahimkarakoc_)

---

## 🛡️ Anti-Bot Verification & Automated Monthly Settlement

* **Solana Wallet Validation:** Every registered wallet must be a valid Ed25519 Solana address (e.g., Phantom or Solflare) — zero SOL balance or email is required to join the Testnet.
* **Single-Use PoI Challenge:** Each epoch requires solving a server-issued nonce challenge alongside local hardware compute.
* **IP Sybil Protection:** Max 5 distinct wallets registered per IP within 24 hours.
* **1st-of-Month Auto-Payout (`0 0 1 * *`):** On the 1st of every month at `00:00 UTC`, Vercel Cron calculates verified proportional `$DEAI` shares against the monthly pool (`10,416 $DEAI` Year-1 rate) and executes SPL transfers automatically when the Payout Vault is funded.

---

## 🪙 Verified Solana Devnet Contract Specifications

| Parameter | Value |
| :--- | :--- |
| **Token Name** | `DecentralizedAI` |
| **Token Symbol** | `$DEAI` |
| **Network** | Solana Devnet (SPL Standard — Testnet Only) |
| **Devnet Mint Address** | [`HjZ8bYi9LRKRDrvid12wXA2tqFbxzqLdSxcXU736bFgL`](https://explorer.solana.com/address/HjZ8bYi9LRKRDrvid12wXA2tqFbxzqLdSxcXU736bFgL?cluster=devnet) |
| **Hard Max Supply** | `1,000,000 $DEAI` (Mint & Freeze Authority Revoked) |
| **Decimals** | 9 |

---

## 📊 Planned Mainnet Tokenomics (1,000,000 $DEAI)

* **50% (500,000 $DEAI) — Founder Reserve:** Planned 1-Year Hard Cliff + 10% linear annual unlock over 10 years.
* **25% (250,000 $DEAI) — GPU Mining Yield Pool:** Distributed to worker nodes over 36 months via Proof-of-Inference (PoI).
* **15% (150,000 $DEAI) — Initial DEX Liquidity:** Paired with SOL at future Mainnet TGE.
* **10% (100,000 $DEAI) — Ecosystem & CEX Listings:** 24-month linear vesting for audits and exchange reserves.

---
*License: MIT. Experimental open-source Devnet prototype.*
