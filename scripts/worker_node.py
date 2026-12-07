#!/usr/bin/env python3
"""
DecentralizedAI ($DEAI) - Edge Compute Worker Node Client v2.2.0
Runs real local hardware compute (Ollama inference if loaded, CUDA/NumPy tensor ops,
or pure-Python matrix/hash fallback) and syncs Proof-of-Inference (PoI) test points
to the live DecentralizedAI Testnet Ledger.
"""

import sys
import os
import re
import time
import math
import json
import socket
import hashlib
import argparse
import platform
import subprocess
import urllib.request
import urllib.error
from datetime import datetime, timezone

_orig_getaddrinfo = socket.getaddrinfo


def _ipv4_first_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
    res = _orig_getaddrinfo(host, port, family, type, proto, flags)
    return sorted(res, key=lambda item: 0 if item[0] == socket.AF_INET else 1)


socket.getaddrinfo = _ipv4_first_getaddrinfo

# Enforce UTF-8 on Windows consoles
try:
    if sys.stdout.encoding != "utf-8":
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

DEFAULT_API_URL = os.environ.get("DEAI_API_URL", "https://decentralized-ai-beta.vercel.app").rstrip("/")
SOLANA_DEVNET_RPC = "https://api.devnet.solana.com"
OLLAMA_URL = "http://127.0.0.1:11434"
DEFAULT_DEMO_WALLET = "2CLGZX4q3ghS7fDbSDv5ZA3As2Dw7czmU1s2bsE2FbmN"
WALLET_RE = re.compile(r"^[1-9A-HJ-NP-Za-km-z]{32,44}$")

LEDGER_FILE = os.path.join(os.path.dirname(__file__), "mined_ledger.json")


def print_banner():
    banner = """\033[38;2;16;185;129m
  ██████╗ ███████╗ ██████╗███████╗███╗   ██╗████████╗██████╗  █████╗ ██╗
  ██╔══██╗██╔════╝██╔════╝██╔════╝████╗  ██║╚══██╔══╝██╔══██╗██╔══██╗██║
  ██║  ██║█████╗  ██║     █████╗  ██╔██╗ ██║   ██║   ██████╔╝███████║██║
  ██║  ██║██╔══╝  ██║     ██╔══╝  ██║╚██╗██║   ██║   ██╔══██╗██╔══██║██║
  ██████╔╝███████╗╚██████╗███████╗██║ ╚████║   ██║   ██║  ██║██║  ██║███████╗
  ╚═════╝ ╚══════╝ ╚═════╝╚══════╝╚═╝  ╚═══╝   ╚═╝   ╚═╝  ╚═╝╚═╝  ╚═╝╚══════╝
        SOVEREIGN DePIN COMPUTE TESTNET ($DEAI on SOLANA DEVNET)
\033[0m"""
    print(banner)


def http_json(url, payload=None, timeout=6.0):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"User-Agent": "DecentralizedAI-Worker/2.3.0"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method="POST" if data is not None else "GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            err_json = json.loads(raw)
            err_json["_http_status"] = e.code
            return err_json
        except Exception:
            return {"_http_status": e.code, "success": False, "error": raw or str(e)}


def get_solana_devnet_slot(api_url=None):
    try:
        res = http_json(SOLANA_DEVNET_RPC, {"jsonrpc": "2.0", "id": 1, "method": "getSlot"}, timeout=4.0)
        slot = res.get("result")
        if isinstance(slot, int):
            return slot
    except Exception:
        pass
    if api_url:
        try:
            tel = http_json(f"{api_url}/api/telemetry", timeout=4.0)
            slot = tel.get("solana_slot_raw")
            if isinstance(slot, int):
                return slot
        except Exception:
            pass
    return None


def detect_hardware():
    print("\033[96m[*] Probing local compute hardware...\033[0m", flush=True)
    has_cuda = False
    device_name = platform.processor() or f"{platform.machine()} CPU ({os.cpu_count() or 1} threads)"
    vram_gb = 0.0

    # 1. Check PyTorch CUDA first
    try:
        import torch
        if torch.cuda.is_available():
            has_cuda = True
            device_name = torch.cuda.get_device_name(0)
            vram_gb = round(torch.cuda.get_device_properties(0).total_memory / (1024 ** 3), 2)
    except Exception:
        pass

    # 2. Fallback to nvidia-smi if PyTorch isn't installed
    if not has_cuda:
        try:
            out = subprocess.check_output(
                ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
                stderr=subprocess.DEVNULL,
                timeout=3,
                text=True
            ).strip()
            if out:
                first_line = out.splitlines()[0]
                parts = [p.strip() for p in first_line.split(",")]
                if parts and parts[0]:
                    device_name = parts[0]
                    has_cuda = True
                    if len(parts) > 1:
                        vram_gb = round(float(parts[1]) / 1024.0, 2)
        except Exception:
            pass

    accel = "NVIDIA GPU Detected" if has_cuda else f"CPU Compute ({os.cpu_count() or 1} cores)"
    print(f"  \033[92m✔ Hardware Target:\033[0m \033[1m{device_name}\033[0m")
    print(f"  \033[92m✔ Acceleration:\033[0m    {accel}" + (f" ({vram_gb} GB VRAM)" if vram_gb > 0 else ""))
    return has_cuda, device_name, vram_gb


def check_loaded_ollama_model():
    """Return an already-running Ollama model name if Ollama is active with a loaded model."""
    try:
        ps = http_json(f"{OLLAMA_URL}/api/ps", timeout=1.0)
        models = ps.get("models") or []
        if models and isinstance(models[0], dict) and models[0].get("name"):
            return models[0]["name"]
    except Exception:
        pass
    return None


def check_any_ollama_model():
    try:
        tags = http_json(f"{OLLAMA_URL}/api/tags", timeout=1.0)
        models = tags.get("models") or []
        for preferred in ("deepseek-r1", "qwen3", "llama3.1", "qwen2.5", "phi3"):
            for m in models:
                name = m.get("name", "")
                if preferred in name.lower():
                    return name
        if models:
            return models[0].get("name")
    except Exception:
        pass
    return None


def run_real_compute_epoch(epoch_num, mode="auto"):
    """
    Execute genuine measurable local work (no random metrics):
      1. Loaded Ollama LLM micro-inference (or --mode ollama)
      2. PyTorch CUDA tensor matrix multiplication
      3. NumPy BLAS matrix multiplication
      4. Pure-Python matrix multiply + SHA-256 fallback
    """
    # 1. Ollama real LLM inference
    ollama_model = None
    if mode == "ollama":
        ollama_model = check_loaded_ollama_model() or check_any_ollama_model()
    elif mode == "auto":
        ollama_model = check_loaded_ollama_model()

    if ollama_model:
        prompt = f"In one short sentence, explain why decentralized compute verification matters for epoch {epoch_num}."
        t0 = time.perf_counter()
        try:
            res = http_json(
                f"{OLLAMA_URL}/api/generate",
                {
                    "model": ollama_model,
                    "prompt": prompt,
                    "stream": False,
                    "options": {"num_predict": 24, "temperature": 0.2}
                },
                timeout=20.0
            )
            dt = max(0.001, time.perf_counter() - t0)
            reply = (res.get("response") or "").strip()
            eval_count = int(res.get("eval_count") or max(1, len(reply.split())))
            eval_dur_s = (res.get("eval_duration") or (dt * 1e9)) / 1e9
            tok_s = eval_count / max(0.001, eval_dur_s)
            # Express throughput cleanly in comparable effective TFLOPS estimate (7B-8B ~ 14 GFLOP/token)
            est_tflops = round((tok_s * 14e9) / 1e12, 4)
            checksum = hashlib.sha256(f"{ollama_model}:{reply}".encode("utf-8")).hexdigest()[:16]
            return {
                "engine_mode": f"Ollama ({ollama_model})",
                "task_label": f"{ollama_model[:18]} ({eval_count} tok)",
                "elapsed_s": dt,
                "tflops": est_tflops,
                "checksum": checksum,
                "work_score": min(0.035, max(0.004, tok_s * 0.0005)),
            }
        except Exception:
            pass

    # 2. PyTorch CUDA Tensor Compute
    try:
        import torch
        if torch.cuda.is_available():
            size = 1024
            iters = 20
            a = torch.randn((size, size), device="cuda", dtype=torch.float32)
            b = torch.randn((size, size), device="cuda", dtype=torch.float32)
            torch.cuda.synchronize()
            t0 = time.perf_counter()
            c = None
            for _ in range(iters):
                c = torch.matmul(a, b)
            torch.cuda.synchronize()
            dt = max(0.0001, time.perf_counter() - t0)
            flops = 2.0 * (size ** 3) * iters
            tflops = round(flops / (dt * 1e12), 3)
            checksum = f"{float(c[0, 0].item()):.6f}:{float(c.mean().item()):.6f}"
            return {
                "engine_mode": "PyTorch CUDA Tensor",
                "task_label": f"CUDA MatMul {size}x{size}x{iters}",
                "elapsed_s": dt,
                "tflops": tflops,
                "checksum": checksum,
                "work_score": min(0.04, max(0.005, tflops * 0.003)),
            }
    except Exception:
        pass

    # 3. NumPy BLAS Matrix Compute
    try:
        import numpy as np
        size = 512
        iters = 12
        seed = (epoch_num * 97) % 1000
        rng = np.random.default_rng(seed)
        a = rng.standard_normal((size, size), dtype=np.float32)
        b = rng.standard_normal((size, size), dtype=np.float32)
        t0 = time.perf_counter()
        c = None
        for _ in range(iters):
            c = np.matmul(a, b)
        dt = max(0.0001, time.perf_counter() - t0)
        flops = 2.0 * (size ** 3) * iters
        tflops = round(flops / (dt * 1e12), 4)
        checksum = f"{float(c[0, 0]):.5f}:{float(np.trace(c)):.5f}"
        return {
            "engine_mode": "NumPy Tensor Matrix",
            "task_label": f"MatMul {size}x{size}x{iters}",
            "elapsed_s": dt,
            "tflops": tflops,
            "checksum": checksum,
            "work_score": min(0.03, max(0.003, tflops * 0.04)),
        }
    except Exception:
        pass

    # 4. Zero-dependency Pure Python Matrix + SHA-256 Compute
    n = 36
    a = [[math.sin((i + 1) * (j + 1) + epoch_num) for j in range(n)] for i in range(n)]
    b = [[math.cos((i + 1) + (j + 1) * epoch_num) for j in range(n)] for i in range(n)]
    t0 = time.perf_counter()
    acc = 0.0
    for i in range(n):
        row_a = a[i]
        for j in range(n):
            s = 0.0
            for k in range(n):
                s += row_a[k] * b[k][j]
            acc += s
    digest = f"{epoch_num}:{acc:.8f}".encode("utf-8")
    for _ in range(15000):
        digest = hashlib.sha256(digest).digest()
    dt = max(0.0001, time.perf_counter() - t0)
    ops = (2.0 * (n ** 3)) + 15000 * 64
    tflops = round(ops / (dt * 1e12), 6)
    return {
        "engine_mode": "Python Matrix+Hash",
        "task_label": f"PyMat {n}x{n} + 15k SHA256",
        "elapsed_s": dt,
        "tflops": tflops,
        "checksum": digest.hex()[:16],
        "work_score": 0.0025,
    }


def load_or_init_ledger(wallet_address):
    if os.path.exists(LEDGER_FILE):
        try:
            with open(LEDGER_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
                if data.get("wallet") == wallet_address:
                    return float(data.get("total_mined", 0.0)), data.get("history", [])
        except Exception:
            pass
    return 0.0, []


def save_ledger(wallet_address, total_mined, history):
    try:
        with open(LEDGER_FILE, "w", encoding="utf-8") as f:
            json.dump({
                "wallet": wallet_address,
                "total_mined": round(total_mined, 4),
                "last_active": datetime.now(timezone.utc).isoformat(),
                "history": history[-50:]
            }, f, indent=2)
    except Exception:
        pass


def register_node(api_url, wallet, hardware, vram_gb, has_cuda, engine_mode):
    try:
        res = http_json(
            f"{api_url}/api/nodes/register",
            {
                "wallet": wallet,
                "hardware": hardware,
                "vram_gb": vram_gb,
                "cuda": has_cuda,
                "engine_mode": engine_mode
            },
            timeout=10.0
        )
        return res
    except Exception as ex:
        return {"success": False, "error": str(ex)}


def solve_poi_challenge(challenge, wallet, poi_hash):
    """Solve single-use server PoI mathematical challenge to prevent curl replay spoofing."""
    if not isinstance(challenge, dict) or not challenge.get("nonce"):
        return None, None
    nonce = challenge["nonce"]
    prefix = challenge.get("prefix", "000")
    counter = 0
    while True:
        candidate = str(counter)
        digest = hashlib.sha256(f"{nonce}:{wallet}:{poi_hash}:{candidate}".encode("utf-8")).hexdigest()
        if digest.startswith(prefix):
            return nonce, candidate
        counter += 1


def send_heartbeat(
    api_url, node_id, wallet, tflops, job_id, poi_hash, reward,
    hardware, vram_gb, has_cuda, engine_mode,
    challenge_nonce=None, challenge_solution=None
):
    try:
        payload = {
            "node_id": node_id,
            "wallet": wallet,
            "tflops": tflops,
            "job_id": job_id,
            "poi_hash": poi_hash,
            "reward": reward,
            "hardware": hardware,
            "vram_gb": vram_gb,
            "cuda": has_cuda,
            "engine_mode": engine_mode
        }
        if challenge_nonce is not None and challenge_solution is not None:
            payload["challenge_nonce"] = challenge_nonce
            payload["challenge_solution"] = challenge_solution

        res = http_json(f"{api_url}/api/nodes/heartbeat", payload, timeout=8.0)
        return res
    except Exception as ex:
        return {"status": "OFFLINE", "error": str(ex)}


def resolve_wallet(wallet_arg):
    wallet = (wallet_arg or "").strip()
    if not wallet:
        if sys.stdin.isatty():
            entered = input(f"Solana Wallet Address (Enter for Devnet Demo {DEFAULT_DEMO_WALLET[:6]}...): ").strip()
            wallet = entered or DEFAULT_DEMO_WALLET
        else:
            wallet = DEFAULT_DEMO_WALLET

    if not WALLET_RE.match(wallet):
        print(f"\033[91m[ERROR] Invalid Solana Base58 wallet address: {wallet}\033[0m")
        print("Example valid address: 2CLGZX4q3ghS7fDbSDv5ZA3As2Dw7czmU1s2bsE2FbmN")
        sys.exit(1)
    return wallet


def run_node_loop(has_cuda, device_name, vram_gb, wallet_address, api_url, network="devnet", mode="auto", max_epochs=0):
    slot = get_solana_devnet_slot(api_url)
    slot_str = f"#{slot:,}" if slot is not None else "Offline Fallback"
    print(f"  \033[92m✔ Settlement Network:\033[0m Solana {network.upper()} ({slot_str})")
    print(f"  \033[92m✔ Miner Wallet:\033[0m       \033[94m{wallet_address}\033[0m")
    print(f"  \033[92m✔ Testnet API:\033[0m        {api_url}")

    # Probe initial compute engine for clean registration metadata
    probe = run_real_compute_epoch(0, mode=mode)
    engine_mode = probe["engine_mode"]
    print(f"  \033[92m✔ Compute Engine:\033[0m     {engine_mode}")
    print("-" * 96)

    node_id = "0x" + hashlib.sha256(wallet_address.encode()).hexdigest()[:16].upper()
    reg = register_node(api_url, wallet_address, device_name, vram_gb, has_cuda, engine_mode)
    local_total, history = load_or_init_ledger(wallet_address)

    hard_reject_codes = {"WALLET_UNVERIFIED", "INVALID_WALLET", "IP_WALLET_LIMIT_REACHED"}
    if not reg.get("success") and reg.get("code") in hard_reject_codes:
        print(f"\n\033[91m[REJECTED - {reg.get('code')}] {reg.get('error')}\033[0m")
        if reg.get("code") == "WALLET_UNVERIFIED":
            print("\033[93m[INFO] Use a Solana wallet with >= 0.001 SOL or 1 past tx (Mainnet or free Devnet faucet: https://faucet.solana.com).\033[0m\n")
        sys.exit(1)

    active_challenge = reg.get("challenge") if reg.get("success") else None
    if reg.get("success"):
        server_total = float(reg.get("existing_rewards", 0.0))
        total_rewards = max(local_total, server_total)
        cluster_tag = f" | Verified ({reg.get('verified_cluster', 'solana')})" if reg.get("wallet_verified") else ""
        print(f"\033[92m[✔] Node Registered on Live Testnet Ledger!\033[0m ID: \033[94m{node_id}\033[0m{cluster_tag} (Synced: {server_total:.4f} pts)")
    else:
        total_rewards = local_total
        print(f"\033[93m[!] Remote API unreachable ({reg.get('error', 'unknown')}); running in local ledger mode.\033[0m")

    print(f"\033[96m[*] Measuring real compute throughput + uptime for Proof-of-Inference...\033[0m\n")
    print(f"{'TIME':<8} | {'UPTIME':<8} | {'JOB':<7} | {'ENGINE TASK':<24} | {'TFLOPS':<7} | {'POI HASH':<14} | {'EARNED & SYNC'}")
    print("=" * 96)

    start_time = time.time()
    epoch_num = len(history)
    completed_this_run = 0

    try:
        while True:
            epoch_num += 1
            completed_this_run += 1
            if epoch_num % 10 == 1:
                latest_slot = get_solana_devnet_slot(api_url)
                if latest_slot is not None:
                    slot = latest_slot

            res = run_real_compute_epoch(epoch_num, mode=mode)
            now = datetime.now().strftime("%H:%M:%S")
            uptime_sec = int(time.time() - start_time)
            uptime_str = f"{uptime_sec // 60:02d}m {uptime_sec % 60:02d}s"
            job_id = f"#{epoch_num:05d}"

            proof_seed = f"{wallet_address}|{slot or 0}|{job_id}|{res['engine_mode']}|{res['elapsed_s']:.6f}|{res['checksum']}|{time.time_ns()}"
            poi_hash = hashlib.sha256(proof_seed.encode("utf-8")).hexdigest()[:16]

            # Honest dual-metric formula: base uptime + real measured compute work (capped to <= 0.05)
            uptime_yield = 0.0005
            epoch_reward = round(min(0.05, max(0.001, uptime_yield + res["work_score"])), 4)

            c_nonce, c_solution = solve_poi_challenge(active_challenge, wallet_address, poi_hash)
            hb = send_heartbeat(
                api_url=api_url,
                node_id=node_id,
                wallet=wallet_address,
                tflops=res["tflops"],
                job_id=job_id,
                poi_hash=poi_hash,
                reward=epoch_reward,
                hardware=device_name,
                vram_gb=vram_gb,
                has_cuda=has_cuda,
                engine_mode=res["engine_mode"],
                challenge_nonce=c_nonce,
                challenge_solution=c_solution
            )

            if hb.get("status") == "ACK":
                total_rewards = float(hb.get("total_reward", total_rewards + epoch_reward))
                if hb.get("next_challenge"):
                    active_challenge = hb["next_challenge"]
                sync_badge = f"\033[92m[SYNCED Total: {total_rewards:.4f}]\033[0m"
            elif hb.get("status") == "DUPLICATE_PROOF" and hb.get("next_challenge"):
                active_challenge = hb["next_challenge"]
                sync_badge = f"\033[93m[DUP Total: {total_rewards:.4f}]\033[0m"
            elif hb.get("status") == "REJECTED":
                if hb.get("next_challenge"):
                    active_challenge = hb["next_challenge"]
                else:
                    refreshed = register_node(api_url, wallet_address, device_name, vram_gb, has_cuda, engine_mode)
                    if refreshed.get("success") and refreshed.get("challenge"):
                        active_challenge = refreshed["challenge"]
                sync_badge = f"\033[91m[REJECTED: {hb.get('code', 'VERIFY')}]\033[0m"
            else:
                total_rewards = round(total_rewards + epoch_reward, 4)
                sync_badge = f"\033[93m[LOCAL Total: {total_rewards:.4f}]\033[0m"

            history.append({
                "time": now,
                "job_id": job_id,
                "engine": res["engine_mode"],
                "tflops": res["tflops"],
                "reward": epoch_reward,
                "hash": poi_hash
            })
            save_ledger(wallet_address, total_rewards, history)

            print(
                f"{now:<8} | {uptime_str:<8} | {job_id:<7} | "
                f"\033[96m{res['task_label']:<24}\033[0m | {res['tflops']:<7.3f} | "
                f"0x{poi_hash[:10]}.. | +{epoch_reward:.4f} {sync_badge}",
                flush=True
            )

            if max_epochs > 0 and completed_this_run >= max_epochs:
                break

            # Keep interval >= 1.6s so server cooldown is respected cleanly
            time.sleep(max(0.2, 1.8 - res["elapsed_s"]))
    except KeyboardInterrupt:
        print("\n\033[91m[!] Node gracefully disconnected from DecentralizedAI Testnet.\033[0m")

    print(f"\n\033[92m[✔] Session Summary:\033[0m Total Recorded Points: \033[1m{total_rewards:.4f} $DEAI (Testnet)\033[0m")
    print(f"    Wallet: \033[94m{wallet_address}\033[0m")
    print(f"    Live Leaderboard: \033[96mhttps://federal216.github.io/decentralized-ai/#leaderboard\033[0m\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="DecentralizedAI Compute Worker Node")
    parser.add_argument("--wallet", type=str, default="", help="Solana Base58 Wallet Address to earn Testnet points")
    parser.add_argument("--network", type=str, default="devnet", choices=["devnet", "mainnet"], help="Solana Cluster")
    parser.add_argument("--api", type=str, default=DEFAULT_API_URL, help="Testnet Telemetry API base URL")
    parser.add_argument("--local", action="store_true", help="Use http://localhost:8000 instead of live Vercel API")
    parser.add_argument("--mode", type=str, default="auto", choices=["auto", "tensor", "ollama"], help="Compute engine mode")
    parser.add_argument("--epochs", type=int, default=0, help="Stop after N epochs (0 = continuous)")
    args = parser.parse_args()

    api_target = "http://localhost:8000" if args.local else args.api.rstrip("/")
    print_banner()
    wallet = resolve_wallet(args.wallet)
    has_cuda, dev, vram = detect_hardware()
    run_node_loop(has_cuda, dev, vram, wallet, api_target, args.network, args.mode, args.epochs)
