# Decentralized AI Mesh ($DEAIM) — Open-Source DePIN Testnet Prototype

[![Solana Devnet](https://img.shields.io/badge/Solana-Devnet%20Verified-14F195?logo=solana&logoColor=white)](https://explorer.solana.com/address/HjZ8bYi9LRKRDrvid12wXA2tqFbxzqLdSxcXU736bFgL?cluster=devnet)
[![Total Supply](https://img.shields.io/badge/Max%20Supply-1%2C000%2C000%20%24DEAIM-00f2fe)](https://explorer.solana.com/address/HjZ8bYi9LRKRDrvid12wXA2tqFbxzqLdSxcXU736bFgL?cluster=devnet)
[![Live API](https://img.shields.io/badge/Testnet%20API-Vercel%20Live-black?logo=vercel)](https://decentralized-ai-beta.vercel.app/api/telemetry)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **Early-stage open-source Solana Devnet prototype uniting any PC (CPU, old laptops, Mac, Linux) & GPUs for verifiable AI/tensor compute.**  
> Currently in **Devnet Testnet** phase — no Mainnet token or public liquidity pool exists yet. Zero GPU, zero SOL balance, and zero email required to join!

---

## ⚡ Quickstart: Mine in 1 Click (Browser or Desktop)

Works across **AMD Radeon (WebGPU / DirectML / ROCm / Ollama)**, **NVIDIA RTX/GTX (CUDA / WebGPU)**, **Intel Arc**, **Apple Silicon (M1–M4 MPS)**, and **any CPU PC** with zero email or SOL balance needed.

### Option 1: Zero-Download Browser Miner (Easiest — Windows / Mac / Linux)
1. Open **[federal216.github.io/decentralized-ai/#node-runner](https://federal216.github.io/decentralized-ai/#node-runner)**.
2. Paste your Phantom/Solana wallet address (or click **Connect Phantom**).
3. Click **Start Real Mining (0 Downloads)** — runs WebGPU compute directly on your AMD/NVIDIA/Apple GPU (or CPU fallback) and syncs live to the leaderboard.

### Option 2: 1-Click Windows Standalone Launcher (`start_miner.bat`)
1. Download [`start_miner.bat`](https://federal216.github.io/decentralized-ai/start_miner.bat) directly from the portal (no `git clone` needed — it auto-fetches `worker_node.py`).
2. Double-click `start_miner.bat` and paste your Solana wallet address.
*(Optional Windows GPU acceleration for AMD/Intel GPUs: `pip install torch torch-directml`; for NVIDIA GPUs: PyTorch CUDA; or run local [Ollama](https://ollama.com) on any GPU).*

### Option 3: Mac / Linux 1-Line Command
```bash
curl -sSL https://federal216.github.io/decentralized-ai/scripts/worker_node.py -o worker_node.py && python3 worker_node.py --wallet <YOUR_SOLANA_WALLET_ADDRESS>
```

---

## 🌐 Live Public Endpoints

* **Web Portal & Live Leaderboard:** [federal216.github.io/decentralized-ai](https://federal216.github.io/decentralized-ai/)
* **Vercel Mirror & API Base:** [decentralized-ai-beta.vercel.app](https://decentralized-ai-beta.vercel.app/)
* **Live Telemetry JSON:** [`GET /api/telemetry`](https://decentralized-ai-beta.vercel.app/api/telemetry)
* **Live Leaderboard JSON:** [`GET /api/nodes/leaderboard`](https://decentralized-ai-beta.vercel.app/api/nodes/leaderboard)
* **Live Mesh Job Dispatch:** [`POST /api/jobs/submit`](https://decentralized-ai-beta.vercel.app/api/jobs/submit) & [`GET /api/jobs/status?recent=1`](https://decentralized-ai-beta.vercel.app/api/jobs/status?recent=1)
* **Auto-Payout Schedule JSON:** [`GET /api/payouts`](https://decentralized-ai-beta.vercel.app/api/payouts) *(First payout Feb 1, 2027 at 00:00 UTC, then 1st monthly)*
* **Whitepaper v2.0:** [whitepaper.html](https://federal216.github.io/decentralized-ai/whitepaper.html)
* **Litepaper:** [litepaper.md](litepaper.md)
* **Founder X:** [@ibrahimkarakoc_](https://x.com/ibrahimkarakoc_)

---

## 🛡️ Anti-Bot Verification & Automated Monthly Settlement

* **Solana Wallet Validation:** Every registered wallet must be a valid Ed25519 Solana address (e.g., Phantom or Solflare) — zero SOL balance or email is required to join the Testnet.
* **Single-Use PoI Challenge:** Each epoch requires solving a server-issued nonce challenge alongside local hardware compute.
* **IP Sybil Protection:** Max 50 distinct wallets registered per IP within 24 hours.
* **1st-of-Month Auto-Payout (`0 0 1 * *`) & Annual Halving:** First payout unlocks on **Feb 1, 2027 at 00:00 UTC** (30-day post-launch LP protection), then on the 1st of every month Vercel Cron calculates verified proportional `$DEAIM` shares against the annual halving pool (`10,416 $DEAIM/mo` Year 1 → `5,208` Year 2 → `2,604` Year 3 → `1,302` Year 4) and executes SPL transfers automatically when the Payout Vault is funded.
* **4 Active Compute Modes:** Live mesh supports Ollama AI Prompts, Distributed Tensor Matrix jobs, CPU Compute Rental batches, and 3D Raytraced Render frames (plus Direct P2P / Vercel / Cloudflare Edge / Standalone `server.js` failover).

---

## 🪙 Verified Solana Devnet Contract Specifications

| Parameter | Value |
| :--- | :--- |
| **Token Name** | `Decentralized AI Mesh` |
| **Token Symbol** | `$DEAIM` |
| **Network** | Solana Devnet (SPL Standard — Testnet Only) |
| **Devnet Mint Address** | [`HjZ8bYi9LRKRDrvid12wXA2tqFbxzqLdSxcXU736bFgL`](https://explorer.solana.com/address/HjZ8bYi9LRKRDrvid12wXA2tqFbxzqLdSxcXU736bFgL?cluster=devnet) |
| **Hard Max Supply** | `1,000,000 $DEAIM` (Mint & Freeze Authority Revoked) |
| **Decimals** | 9 |

*(Note: Rebranded to **Decentralized AI Mesh (`$DEAIM`)** ahead of Mainnet to avoid clashing with an unrelated Ethereum token; the legacy Devnet mint above retains its original prototype symbol on Explorer until Mainnet launch.)*

---

## 📊 Planned Mainnet Tokenomics (1,000,000 $DEAIM)

* **50% (500,000 $DEAIM) — Founder Reserve:** Planned 1-Year Hard Cliff + 10% linear annual unlock over 10 years.
* **25% (250,000 $DEAIM) — GPU / CPU Mining & 3D Render Pool:** Annual PoI halving schedule (`10,416/mo` Year 1 → `5,208` Year 2 → `2,604` Year 3) distributed from Feb 1, 2027.
* **15% (150,000 $DEAIM) — Initial DEX Liquidity:** Paired with SOL at future Mainnet TGE.
* **10% (100,000 $DEAIM) — Ecosystem & CEX Listings:** 24-month linear vesting for audits and exchange reserves.

---
*License: MIT. Experimental open-source Devnet prototype.*
