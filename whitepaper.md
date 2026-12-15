# Decentralized AI Mesh ($DEAIM) — Master Protocol Whitepaper
### Autonomous Peer-to-Peer Neural Compute Mesh & DePIN Inference Engine
**Document Version:** 2.0.0 (Mainnet Architecture Specification)  
**Smart Contract Architecture:** Solana SPL Standard  
**Ticker Symbol:** `$DEAIM`  
**Hard Max Supply:** 1,000,000 $DEAIM (Strictly Finite, Non-Mintable)  
**Founder & Treasury Reserve:** 500,000 $DEAIM (50% Protocol Timelock)  

---

## Abstract

Centralized artificial intelligence providers (OpenAI, AWS, Google Cloud, Microsoft Azure) have created an anti-competitive compute monopoly characterized by arbitrary query censorship, opaque closed-source weights, and predatory API price extraction.

Meanwhile, a massive, uncoordinated global supply of consumer compute—exceeding 150 million NVIDIA GeForce RTX GPUs—remains drastically underutilized. 

**Decentralized AI Mesh ($DEAIM)** is a decentralized physical infrastructure network (DePIN) and peer-to-peer compute routing protocol that aggregates consumer GPUs into a unified, censorship-resistant neural supercomputer. Powered by a novel **Proof-of-Inference (PoI)** consensus mechanism and an ultra-scarce, strictly hard-capped supply of **1,000,000 $DEAIM**, the protocol establishes an autonomous compute economy where hardware owners earn cryptographic emissions for verified model execution.

---

## 1. Systemic Market Bottlenecks & The Problem

The frontier AI stack is suffering from three critical centralization vulnerabilities:

### 1.1 The Monopolistic Compute Chokehold
Over 78% of enterprise AI workloads run on three hyperscalers (AWS, Azure, GCP). In 2024–2026, hyperscalers introduced aggressive rate-limiting, mandatory KYC gating, and dynamic price hikes for frontier inference.

### 1.2 Draconian Censorship & Content Steering
Centralized providers enforce non-transparent model alignment. Factual scientific queries, proprietary financial algorithms, and unfiltered historical data requests are frequently rejected or silently steered by corporate safety filters.

### 1.3 Latent Consumer Compute Inefficiency
A single NVIDIA GeForce RTX 3060 (12GB) or RTX 4090 (24GB) is capable of serving 35 to 180 tokens/second on quantized open-source weights (e.g., DeepSeek-R1-8B, Qwen-2.5-7B). These GPUs spend over 18 hours per day in idle power states.

---

## 2. Protocol Architecture, Dual-Metric PoI & The Self-Evolving Swarm AI

```
                       [ Client API Request / Query ]
                                     │
                                     ▼
                    [ DEAIM Dynamic Shard Orchestrator ]
                                     │
         ┌───────────────────────────┼───────────────────────────┐
         ▼                           ▼                           ▼
[ Worker Node #1 ]          [ Worker Node #2 ]          [ Worker Node #n ]
(RTX 3060 - 6GB VRAM)       (RTX 4070 - 12GB VRAM)      (RTX 4090 - 24GB VRAM)
Layers 1–16 Attention       Layers 17–36 Feedforward     Layers 37–64 Output Head
         │                           │                           │
         └───────────────────────────┼───────────────────────────┘
                                     ▼
                     [ Consensus Validator Matrix ]
           (Proof-of-Uptime + Proof-of-Compute Workload Verification)
                                     │
         ┌───────────────────────────┴───────────────────────────┐
         ▼                                                       ▼
 [ Censorship-Free Response ]                             [ Dual-Metric Reward ]
   Returned to Client API                                (Uptime + Compute Volume)
                                                                 │
                                                                 ▼
                                                  [ Continuous Model Evolution ]
                                                  (Synthetic RL & Nightly Weight Updates)
```

### 2.1 The Dual-Metric Reward Engine: Time (Süre) + Workload (İş Hacmi)
Network contributors are rewarded through a dual-variable emission function designed to balance constant network availability with raw compute throughput:

$$\mathcal{R}_{\text{epoch}} = \underbrace{(T_{\text{online}} \times \alpha)}_{\text{Uptime Availability Proof}} + \underbrace{\left(\sum_{i=1}^{k} \text{TFLOPS}_i \times \beta \times \mathcal{M}_{\text{model}}\right)}_{\text{Compute Workload Proof}}$$

Where:
* **$T_{\text{online}}$ (Süre / Uptime):** Rewards nodes simply for staying online, maintaining low ping (<50ms), and keeping model shards warm in VRAM. This ensures 24/7 instant response times.
* **$\text{TFLOPS}_i$ (İş Hacmi / Workload):** Rewards nodes for every matrix multiplication, inference query, and prompt token processed. Heavy compute jobs (e.g. 70B reasoning steps) receive a multiplier $\mathcal{M}_{\text{model}}$.
* **$R_{\text{epoch}}$:** Distributed directly to the node operator's Solana wallet in $DEAIM tokens on each 10-minute block epoch.

---

### 2.2 The Self-Evolving Swarm: How $DEAIM Grows Exponentially Stronger
A single consumer graphics card cannot run a 671-billion parameter frontier AI model alone. But when thousands of consumer GPUs connect via Decentralized AI Mesh's peer-to-peer mesh, an extraordinary emergent intelligence is born:

1. **Dynamic Tensor Sharding (Pipeline Parallelism):**
   The neural network's layers are automatically partitioned across the network. If Node A runs Layers 1–12, Node B runs 13–28, and Node C runs 29–48, consumer RTX cards collectively form a supercomputer capable of running models larger than GPT-4.
2. **Nightly Autonomous Fine-Tuning (Federated Learning):**
   When client query volume is low (e.g. late night hours), the mesh shifts spare compute power into **Continuous Model Training**. Worker nodes execute reinforcement learning steps (RLHF / GRPO) on curated open synthetic datasets.
3. **Compound Intelligence Flywheel:**
   * **More Connected GPUs** $\longrightarrow$ **Higher Collective TFLOPS**.
   * **Higher TFLOPS** $\longrightarrow$ **Larger Open-Source Model Support (8B $\to$ 70B+)**.
   * **Smarter Open Mesh** $\longrightarrow$ **More Developers Using Our 100% Free AI API**.
   * **More Real Traffic** $\longrightarrow$ **More GPU Miners & Stronger Community Demand**.
   The AI does not remain static; with every hour of compute provided, **$DEAIM becomes mathematically smarter, faster, and more sovereign**.

---

---

## 3. Strict 1,000,000 Tokenomics & Emission Schedule

Unlike inflationary shitcoins that flood the market with billions of worthless tokens, **Decentralized AI Mesh ($DEAIM)** adopts an **ultra-scarce, hard-money monetary model** inspired by Yearn Finance ($YFI) and Bitcoin.

### 3.1 Hard Supply Constraint
* **Max Total Supply:** **1,000,000 $DEAIM** (One Million Tokens, exactly).
* **Mint Authority:** Permanently Revoked & Burned. Zero new tokens can ever be minted under any circumstances.
* **Decimal Precision:** 9 (Solana Standard).

```
╔════════════════════════════════════════════════════════════════════════╗
║                   $DEAIM TOTAL SUPPLY: 1,000,000                        ║
╠══════════════════════════════════╦══════════════════╦══════════════════╣
║ ALLOCATION CATEGORY              ║ TOKEN AMOUNT     ║ PERCENTAGE       ║
╠══════════════════════════════════╬══════════════════╬══════════════════╣
║ Founder & Protocol Treasury Lock ║ 500,000 $DEAIM    ║ 50.0%            ║
║ Proof-of-Inference Mining Yield  ║ 250,000 $DEAIM    ║ 25.0%            ║
║ Initial Liquidity (DEX Pool)     ║ 150,000 $DEAIM    ║ 15.0%            ║
║ Ecosystem Grants & Development   ║ 100,000 $DEAIM    ║ 10.0%            ║
╚══════════════════════════════════╩══════════════════╩══════════════════╝
```

---

### 3.2 Founder Reserve Timelock (500,000 $DEAIM / 50%)
To establish an unassailable institutional standard of trust, eliminate any possibility of developer dumping, and demonstrate absolute long-term alignment with protocol expansion:

* **Locked Vault Amount:** **500,000 $DEAIM (Exactly 50% of Total Max Supply)**.
* **On-Chain Custody:** Enforced by an immutable on-chain timelock contract (Solana Anchor Multi-Sig Vault / Streamflow Protocol).
* **The 1-Year Cliff & 10-Year Vesting Schedule:**
  - **1-Year Absolute Hard Cliff (Month 0 to 12):** ZERO (0) tokens can be unlocked or withdrawn under any condition during the first 365 days. The entire 500,000 reserve remains 100% frozen on-chain.
  - **Post-Cliff Annual 10% Tranches (Year 2 to 11):** Beginning on Month 12, exactly **10% of the reserve (50,000 $DEAIM)** unlocks annually over a 10-year span:
    * **End of Year 1 (Month 12):** 1st Tranche Unlocks → 50,000 $DEAIM (10%)
    * **End of Year 2 (Month 24):** 2nd Tranche Unlocks → 50,000 $DEAIM (10%)
    * **End of Year 3 (Month 36):** 3rd Tranche Unlocks → 50,000 $DEAIM (10%)
    * **Years 4 through 10:** 50,000 $DEAIM unlocked per year until all 500,000 tokens are vested.
* **Economic Signaling:** In an industry plagued by short-term pump-and-dump schemes, an 11-year protocol commitment establishes $DEAIM alongside Bitcoin and Ethereum as a generational, non-extractive compute standard.

---

### 3.3 The Controlled Emission Schedule (Peyderpey Salım)
The remaining 500,000 $DEAIM tokens enter circulation through strictly audited mathematical constraints:

#### 1. Initial Liquidity Pool (150,000 $DEAIM / 15%)
* Planned for Raydium CPMM / Meteora DLMM alongside SOL on Mainnet launch.
* **Initial LP tokens locked/burned** to guarantee transparent, un-ruggable trading depth.
* **Zero Founder Pre-Sale:** The founder receives 0 liquid tokens at launch. 100% of day-one tradeable float is strictly community and LP owned.

#### 2. GPU / CPU Mining, Rental & 3D Render Rewards (250,000 $DEAIM / 25%)
* Released strictly to GPU, CPU, and Render worker nodes based on a dual-metric Proof-of-Inference algorithm:
  - **Uptime Duration (Zaman Kanıtı):** Baseline rewards for maintaining network availability, low latency, and P2P readiness.
  - **Compute Workload (İş Hacmi Kanıtı):** Dynamic rewards across **Ollama LLM inference**, **Tensor Matrix multiplication**, **CPU Compute Rental batches**, and **3D PBR Raytraced Frame rendering**.
* **Annual Halving Schedule (Starting Feb 1, 2027):**
  - **Year 1:** `10,416 $DEAIM / month` (`124,992 $DEAIM / year`)
  - **Year 2:** `5,208 $DEAIM / month` (`62,496 $DEAIM / year`)
  - **Year 3:** `2,604 $DEAIM / month` (`31,248 $DEAIM / year`)
  - **Year 4:** `1,302 $DEAIM / month` (`15,624 $DEAIM / year`)
  - **Year 5+:** `651 $DEAIM / month` halving annually while staying strictly beneath the 250,000 cap.

#### 3. Ecosystem & Strategic Expansion (100,000 $DEAIM / 10%)
* Dedicated to hackathon rewards, independent security audits, and Tier-1 CEX listing reserves.
* Vested linearly over 24 months with milestone-based community DAO approval.

---

## 4. Free Open AI API & Post-Halving CPU/GPU/Render Rental (Zero Burn Needed)

With only **1,000,000 $DEAIM** ever existing and Mint Authority permanently revoked, the protocol combines a **free public API** with **real compute & render rental revenue** as annual halvings reduce token emissions:

* **100% Free Base API Tier (`$0`):** Developers query the distributed Ollama LLM, Tensor Matrix, CPU compute, and 3D render mesh at `$0` base cost (with fair rate limits).
* **Zero-Tax Trading:** 0% Buy Tax, 0% Sell Tax.
* **Post-Halving Compute Rental & Priority Lanes:** High-throughput enterprise clients hold `$DEAIM` for boosted priority queues or rent dedicated CPU/GPU/3D Render compute batches, routing real external demand directly to worker nodes.

---

## 5. Technical Implementation: Browser WebGPU & Python Node Client

Anyone possessing an **AMD Radeon, NVIDIA RTX/GTX, Intel Arc, Apple Silicon**, or standard CPU PC can mine directly in their browser (`index.html` WebGPU/CPU) or run the standalone 1-click desktop client (`start_miner.bat` / `worker_node.py`):

```bash
curl -sSL https://federal216.github.io/decentralized-ai/scripts/worker_node.py -o worker_node.py
python scripts/worker_node.py --wallet <YOUR_SOLANA_WALLET>
```

### Node Capabilities:
* **Universal GPU & CPU Detection:** Supports NVIDIA CUDA, AMD ROCm / DirectML, Apple Metal MPS, WebGPU, NumPy BLAS, and pure-Python fallback.
* **Local Quantized Weight Execution:** Integrates seamlessly with local Ollama runtimes.
* **On-Chain Testnet Sync:** Submits cryptographic Proof-of-Inference challenges to the Neon Postgres ledger for monthly automated settlement (first payout Feb 1, 2027).

---

## 6. Mathematical Scarcity Comparison

| Metric | Bitcoin ($BTC) | Yearn Finance ($YFI) | Decentralized AI Mesh ($DEAIM) |
| :--- | :--- | :--- | :--- |
| **Max Supply** | 21,000,000 | 36,666 | **1,000,000 (Fixed Forever)** |
| **Founder Locked** | ~1,100,000 (Satoshi) | 0 | **500,000 (50% Plan)** |
| **Day-1 Circulating** | ~50 BTC | ~30,000 YFI | **150,000 DEAIM (15%)** |
| **API Model** | N/A | N/A | **100% Free Community AI API** |
| **Inflation / Burn** | Halving Inflation | Buyback | **0% Inflation (No Burn Needed)** |

With only 150,000 tokens in day-one circulation, modest liquidity creates explosive upward price discovery, giving early holders and GPU miners exponential upside.

---

## 7. Legal & Regulatory Disclosures

Decentralized AI Mesh (`$DEAIM`) is an open-source decentralized utility token designed strictly for peer-to-peer compute routing and cryptographic node compensation. 

1. **No Equity or Profit Guarantees:** Acquisition of `$DEAIM` does not confer shares, dividends, or ownership in any centralized corporate entity.
2. **Volatile Asset Classification:** Cryptographic tokens are subject to extreme market volatility. Past performance of consumer hardware or network metrics does not guarantee future financial returns.
3. **Open-Source Protocol:** The software is provided "as is" under the MIT open-source license without warranty of any kind.

---

*Authored by the Decentralized AI Mesh Core Engineering Team & Autonomous Mesh Contributors.*  
*Official Portal: https://federal216.github.io/decentralized-ai/*  
*Repository: https://github.com/federal216/decentralized-ai*
