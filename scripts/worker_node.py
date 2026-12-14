#!/usr/bin/env python3
"""
DecentralizedAI ($DEAI) - Edge Compute Worker Node Client v2.4.0
Runs real local hardware compute across ALL GPUs & CPUs:
  - Ollama LLM inference (AMD ROCm/Vulkan, NVIDIA CUDA, Apple Metal, CPU)
  - PyTorch GPU Tensors (NVIDIA CUDA, AMD ROCm, Windows DirectML for AMD/Intel, Apple MPS)
  - NumPy BLAS or zero-dependency Pure-Python matrix/hash fallback
"""

import sys
import os
import re
import time
import math
import json
import shutil
import socket
import hashlib
import argparse
import platform
import threading
import subprocess
import urllib.request
import urllib.error
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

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


def _probe_os_gpu():
    """Probe discrete/integrated GPUs (AMD Radeon, NVIDIA, Intel Arc, Apple) via OS tools."""
    system = platform.system()
    try:
        if system == "Windows":
            ps_cmd = (
                "Get-CimInstance Win32_VideoController | "
                "Select-Object Name,AdapterRAM | ConvertTo-Json -Compress"
            )
            out = subprocess.check_output(
                ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_cmd],
                stderr=subprocess.DEVNULL,
                timeout=4,
                text=True,
            ).strip()
            if out:
                parsed = json.loads(out)
                items = parsed if isinstance(parsed, list) else [parsed]
                best = None
                for item in items:
                    name = str((item or {}).get("Name") or "").strip()
                    low = name.lower()
                    if not name or "microsoft basic" in low or "virtual" in low or "remote" in low:
                        continue
                    ram = float((item or {}).get("AdapterRAM") or 0)
                    is_discrete = any(k in low for k in ("radeon", "amd", "nvidia", "rtx", "gtx", "arc", "geforce", "quadro"))
                    score = (2 if is_discrete else 1, ram)
                    if best is None or score > best[0]:
                        best = (score, name, round(ram / (1024 ** 3), 2) if ram > 0 else 0.0)
                if best:
                    return best[1], best[2]
        elif system == "Darwin":
            out = subprocess.check_output(
                ["system_profiler", "SPDisplaysDataType", "-json"],
                stderr=subprocess.DEVNULL,
                timeout=4,
                text=True,
            ).strip()
            if out:
                displays = (json.loads(out).get("SPDisplaysDataType") or [])
                for d in displays:
                    name = str((d or {}).get("sppci_model") or "").strip()
                    vram_str = str((d or {}).get("spdisplays_vram") or (d or {}).get("spdisplays_vram_shared") or "")
                    vram_m = re.search(r"(\d+)\s*(GB|MB)", vram_str, re.I)
                    vram_gb = 0.0
                    if vram_m:
                        val = float(vram_m.group(1))
                        vram_gb = round(val / 1024.0, 2) if vram_m.group(2).upper() == "MB" else val
                    if name:
                        return name, vram_gb
        else:
            # Linux: try rocm-smi first, then lspci
            try:
                rocm_out = subprocess.check_output(
                    ["rocm-smi", "--showproductname"], stderr=subprocess.DEVNULL, timeout=3, text=True
                )
                for line in rocm_out.splitlines():
                    if "Card Series" in line or "Card model" in line:
                        val = line.split(":", 1)[-1].strip()
                        if val:
                            return val, 0.0
            except Exception:
                pass
            lspci_out = subprocess.check_output(["lspci"], stderr=subprocess.DEVNULL, timeout=3, text=True)
            for line in lspci_out.splitlines():
                low = line.lower()
                if ("vga compatible" in low or "3d controller" in low or "display controller" in low) and any(
                    v in low for v in ("amd", "ati", "radeon", "nvidia", "intel")
                ):
                    return line.split(":", 2)[-1].strip(), 0.0
    except Exception:
        pass
    return None, 0.0


def detect_hardware():
    print("\033[96m[*] Probing local compute hardware...\033[0m", flush=True)
    has_gpu = False
    accel_label = f"CPU Mode ({os.cpu_count() or 1} cores, Zero GPU Required)"
    device_name = platform.processor() or f"{platform.machine()} CPU ({os.cpu_count() or 1} threads)"
    vram_gb = 0.0

    # 1. PyTorch CUDA (NVIDIA) or HIP/ROCm (AMD Linux)
    try:
        import torch
        if torch.cuda.is_available():
            has_gpu = True
            device_name = torch.cuda.get_device_name(0)
            vram_gb = round(torch.cuda.get_device_properties(0).total_memory / (1024 ** 3), 2)
            is_rocm = bool(getattr(getattr(torch, "version", None), "hip", None))
            accel_label = "AMD ROCm GPU Detected" if is_rocm else "NVIDIA CUDA GPU Detected"
        elif hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            has_gpu = True
            os_name, os_vram = _probe_os_gpu()
            device_name = os_name or "Apple Silicon GPU (Metal MPS)"
            vram_gb = os_vram
            accel_label = "Apple Metal (MPS) GPU Detected"
    except Exception:
        pass

    # 2. PyTorch DirectML (Windows AMD Radeon / Intel Arc / NVIDIA)
    if not has_gpu:
        try:
            import torch_directml
            if torch_directml.is_available():
                has_gpu = True
                device_name = torch_directml.device_name(0) or "DirectML GPU"
                _, os_vram = _probe_os_gpu()
                vram_gb = os_vram
                accel_label = "DirectML GPU Detected (AMD/Intel/NVIDIA)"
        except Exception:
            pass

    # 3. Fallback to nvidia-smi if PyTorch isn't installed
    if not has_gpu:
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
                    has_gpu = True
                    accel_label = "NVIDIA GPU Detected"
                    if len(parts) > 1:
                        vram_gb = round(float(parts[1]) / 1024.0, 2)
        except Exception:
            pass

    # 4. OS GPU probe (AMD Radeon, Intel Arc, Apple Silicon without PyTorch)
    if not has_gpu:
        os_name, os_vram = _probe_os_gpu()
        if os_name:
            device_name = os_name
            vram_gb = os_vram
            has_gpu = True
            accel_label = "GPU Detected (Ollama / WebGPU / NumPy Ready)"

    print(f"  \033[92m✔ Hardware Target:\033[0m \033[1m{device_name}\033[0m")
    print(f"  \033[92m✔ Acceleration:\033[0m    {accel_label}" + (f" ({vram_gb} GB VRAM)" if vram_gb > 0 else ""))
    return has_gpu, device_name, vram_gb


def _run_torch_matmul_bench(torch_mod, device_obj, sync_fn, engine_mode, task_prefix, size=1024, iters=16):
    """Run FP32 tensor matrix multiplication on any PyTorch device (CUDA, ROCm, DirectML, MPS)."""
    a = torch_mod.randn((size, size), device=device_obj, dtype=torch_mod.float32)
    b = torch_mod.randn((size, size), device=device_obj, dtype=torch_mod.float32)
    if sync_fn:
        sync_fn()
    t0 = time.perf_counter()
    c = None
    for _ in range(iters):
        c = torch_mod.matmul(a, b)
    if sync_fn:
        sync_fn()
    # Read scalar on CPU to ensure lazy GPU/DirectML execution finishes even without explicit sync
    c0 = float(c[0, 0].item())
    cmean = float(c.mean().item())
    dt = max(0.0001, time.perf_counter() - t0)
    flops = 2.0 * (size ** 3) * iters
    tflops = round(flops / (dt * 1e12), 3)
    return {
        "engine_mode": engine_mode,
        "task_label": f"{task_prefix} {size}x{size}x{iters}",
        "elapsed_s": dt,
        "tflops": tflops,
        "checksum": f"{c0:.6f}:{cmean:.6f}",
        "work_score": min(0.04, max(0.005, tflops * 0.003)),
    }


def check_loaded_ollama_model():
    """Return an already-running Ollama text generation model name if active."""
    try:
        ps = http_json(f"{OLLAMA_URL}/api/ps", timeout=1.0)
        models = ps.get("models") or []
        for m in models:
            name = (m or {}).get("name", "")
            if name and "embed" not in name.lower():
                return name
    except Exception:
        pass
    return None


def check_any_ollama_model():
    try:
        tags = http_json(f"{OLLAMA_URL}/api/tags", timeout=1.0)
        models = [m for m in (tags.get("models") or []) if "embed" not in (m.get("name", "")).lower()]
        for preferred in ("llama3.1", "phi3", "qwen2.5", "qwen3", "llama3", "qwen2.5-coder", "deepseek-r1"):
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

    # 2. PyTorch GPU Tensor Compute (NVIDIA CUDA, AMD ROCm, Apple MPS)
    try:
        import torch
        if torch.cuda.is_available():
            is_rocm = bool(getattr(getattr(torch, "version", None), "hip", None))
            return _run_torch_matmul_bench(
                torch,
                "cuda",
                torch.cuda.synchronize,
                "PyTorch ROCm Tensor" if is_rocm else "PyTorch CUDA Tensor",
                "ROCm MatMul" if is_rocm else "CUDA MatMul",
                size=1024,
                iters=20,
            )
        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            sync_mps = getattr(getattr(torch, "mps", None), "synchronize", None)
            return _run_torch_matmul_bench(
                torch, "mps", sync_mps, "PyTorch Apple MPS Tensor", "MPS MatMul", size=768, iters=12
            )
    except Exception:
        pass

    # 3. PyTorch DirectML GPU Tensor Compute (Windows AMD Radeon, Intel Arc, NVIDIA)
    try:
        import torch
        import torch_directml
        if torch_directml.is_available():
            return _run_torch_matmul_bench(
                torch, torch_directml.device(), None, "PyTorch DirectML GPU", "DML MatMul", size=768, iters=12
            )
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


def register_node(api_url, wallet, hardware, vram_gb, has_cuda, engine_mode, supports_llm=False, llm_model=None, p2p_endpoint=None):
    try:
        payload = {
            "wallet": wallet,
            "hardware": hardware,
            "vram_gb": vram_gb,
            "cuda": has_cuda,
            "engine_mode": engine_mode,
            "supports_llm": supports_llm,
        }
        if llm_model:
            payload["llm_model"] = llm_model
        if p2p_endpoint:
            payload["p2p_endpoint"] = p2p_endpoint
        res = http_json(f"{api_url}/api/nodes/register", payload, timeout=10.0)
        return res
    except Exception as ex:
        return {"success": False, "error": str(ex)}


def _solve_tensor_compute(size, seed, device_name):
    """Run deterministic FP32 matrix multiply and return (response_text, model_used, tflops, latency_ms)."""
    size = max(24, min(96, int(size or 48)))
    seed = int(seed or 12345)
    t0 = time.perf_counter()
    try:
        import numpy as np
        rng = np.random.default_rng(seed)
        a = rng.standard_normal((size, size), dtype=np.float32)
        b = rng.standard_normal((size, size), dtype=np.float32)
        c = np.matmul(a, b)
        trace_val = float(np.trace(c))
        corner_val = float(c[0, 0])
        model_used = f"NumPy Tensor ({device_name[:28]})"
    except Exception:
        a = [[math.sin((i + 1) * (j + 1) + seed) for j in range(size)] for i in range(size)]
        b = [[math.cos((i + 1) + (j + 1) * seed) for j in range(size)] for i in range(size)]
        trace_val = 0.0
        corner_val = 0.0
        for i in range(size):
            row_a = a[i]
            for j in range(size):
                s = sum(row_a[k] * b[k][j] for k in range(size))
                if i == j:
                    trace_val += s
                if i == 0 and j == 0:
                    corner_val = s
        model_used = f"Pure-Python CPU ({device_name[:28]})"

    dt_s = max(0.0001, time.perf_counter() - t0)
    latency_ms = max(1, int(dt_s * 1000))
    job_tflops = round((2.0 * (size ** 3)) / (dt_s * 1e12), 4)
    digest = hashlib.sha256(f"{seed}:{size}:{corner_val:.6f}:{trace_val:.6f}".encode("utf-8")).hexdigest()[:16]
    response_text = (
        f"Verified {size}x{size} FP32 Matrix Multiply (Seed #{seed}) | "
        f"Trace={trace_val:.4f} | Corner={corner_val:.4f} | Digest=0x{digest}"
    )
    return response_text, model_used, job_tflops, latency_ms


def _run_ollama_prompt(llm_model, prompt_text, num_predict=180):
    """Run local Ollama generation and return (response_text, model_used, tflops, latency_ms)."""
    t0 = time.perf_counter()
    gen = http_json(
        f"{OLLAMA_URL}/api/generate",
        {
            "model": llm_model,
            "prompt": str(prompt_text or "")[:1500],
            "stream": False,
            "options": {"num_predict": num_predict, "temperature": 0.4}
        },
        timeout=75.0
    )
    raw_reply = (gen.get("response") or "").strip()
    cleaned = re.sub(r"<think>.*?</think>", "", raw_reply, flags=re.DOTALL).strip()
    response_text = cleaned or raw_reply
    dt_s = max(0.01, time.perf_counter() - t0)
    eval_count = int(gen.get("eval_count") or max(1, len(response_text.split())))
    eval_dur_s = (gen.get("eval_duration") or (dt_s * 1e9)) / 1e9
    job_tflops = round(((eval_count / max(0.001, eval_dur_s)) * 14e9) / 1e12, 4)
    return response_text, f"Ollama ({llm_model})", job_tflops, max(1, int(dt_s * 1000))


def start_p2p_bridge(wallet, device_name, supports_llm, llm_model, p2p_port=11435, explicit_url="", auto_tunnel=False):
    """Start local CORS P2P inference endpoint and optionally expose via cloudflared quick tunnel."""
    if not explicit_url and not auto_tunnel:
        return None, None, None

    class P2PHandler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def _send_json(self, code, data):
            body = json.dumps(data).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self):
            self._send_json(200, {"ok": True})

        def do_GET(self):
            if self.path.split("?")[0] == "/health":
                self._send_json(200, {
                    "ok": True,
                    "wallet": wallet,
                    "hardware": device_name,
                    "supports_llm": supports_llm,
                    "llm_model": llm_model
                })
                return
            self._send_json(404, {"ok": False, "error": "Not found"})

        def do_POST(self):
            if self.path.split("?")[0] != "/infer":
                self._send_json(404, {"ok": False, "error": "Not found"})
                return
            try:
                length = min(16384, int(self.headers.get("Content-Length") or 0))
                raw = self.rfile.read(length) if length > 0 else b"{}"
                payload = json.loads(raw.decode("utf-8"))
                task_type = "tensor_compute" if payload.get("task_type") == "tensor_compute" else "llm_prompt"
                if task_type == "tensor_compute":
                    resp, model_used, tf, ms = _solve_tensor_compute(
                        payload.get("matrix_size", 48),
                        payload.get("matrix_seed") or (int(time.time()) % 900000 + 1000),
                        device_name
                    )
                else:
                    if not (supports_llm and llm_model):
                        self._send_json(503, {"ok": False, "error": "Ollama model not active on this P2P node"})
                        return
                    prompt = str(payload.get("prompt") or "").strip()
                    if len(prompt) < 3:
                        self._send_json(400, {"ok": False, "error": "Prompt too short"})
                        return
                    resp, model_used, tf, ms = _run_ollama_prompt(llm_model, prompt)

                poi = hashlib.sha256(f"{wallet}|p2p|{resp[:80]}|{time.time_ns()}".encode("utf-8")).hexdigest()[:16]
                self._send_json(200, {
                    "ok": True,
                    "wallet": wallet,
                    "hardware": device_name,
                    "model": model_used,
                    "response": resp[:3000],
                    "latency_ms": ms,
                    "tflops": tf,
                    "poi_hash": poi
                })
            except Exception as ex:
                self._send_json(500, {"ok": False, "error": str(ex)})

    server = ThreadingHTTPServer(("127.0.0.1", p2p_port), P2PHandler)
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()

    public_url = (explicit_url or "").strip() or None
    tunnel_proc = None
    if not public_url and auto_tunnel:
        cf_bin = shutil.which("cloudflared")
        if cf_bin:
            print(f"\033[96m[*] Starting Cloudflare P2P quick tunnel on 127.0.0.1:{p2p_port}...\033[0m", flush=True)
            tunnel_proc = subprocess.Popen(
                [cf_bin, "tunnel", "--no-autoupdate", "--url", f"http://127.0.0.1:{p2p_port}"],
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True
            )
            deadline = time.time() + 12.0
            while time.time() < deadline and tunnel_proc.poll() is None:
                line = tunnel_proc.stdout.readline()
                if not line:
                    continue
                m = re.search(r"(https://[a-z0-9-]+\.trycloudflare\.com)", line)
                if m:
                    public_url = m.group(1)
                    break
        else:
            print("\033[93m[!] --p2p set without cloudflared in PATH; pass --p2p-url https://... to advertise publicly.\033[0m", flush=True)

    return public_url, server, tunnel_proc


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


def execute_live_mesh_job(api_url, job, wallet, slot, device_name, supports_llm, llm_model, active_challenge):
    """Fulfill a live client prompt (Ollama) or distributed tensor verification job (CPU/GPU)."""
    job_id = job.get("job_id")
    task_type = job.get("task_type", "llm_prompt")
    response_text = None
    model_used = None
    job_tflops = 0.0
    latency_ms = 1

    if task_type == "tensor_compute":
        response_text, model_used, job_tflops, latency_ms = _solve_tensor_compute(
            job.get("matrix_size") or 48,
            job.get("matrix_seed") or 12345,
            device_name
        )
    elif task_type == "llm_prompt" and supports_llm and llm_model:
        try:
            response_text, model_used, job_tflops, latency_ms = _run_ollama_prompt(
                llm_model,
                job.get("prompt", ""),
                num_predict=160
            )
        except Exception as ex:
            print(f"\033[93m[!] Ollama execution failed for {job_id}: {ex}\033[0m", flush=True)
            return None

    if not response_text:
        return None

    job_poi_hash = hashlib.sha256(f"{wallet}|{slot or 0}|{job_id}|{response_text[:80]}|{time.time_ns()}".encode("utf-8")).hexdigest()[:16]
    c_nonce, c_solution = solve_poi_challenge(active_challenge, wallet, job_poi_hash)
    return http_json(
        f"{api_url}/api/jobs/complete",
        {
            "wallet": wallet,
            "job_id": job_id,
            "response": response_text[:3000],
            "model": model_used,
            "latency_ms": latency_ms,
            "tflops": job_tflops,
            "poi_hash": job_poi_hash,
            "challenge_nonce": c_nonce,
            "challenge_solution": c_solution
        },
        timeout=12.0
    ), latency_ms, model_used


def send_heartbeat(
    api_url, node_id, wallet, tflops, job_id, poi_hash, reward,
    hardware, vram_gb, has_cuda, engine_mode,
    challenge_nonce=None, challenge_solution=None,
    supports_llm=False, llm_model=None, p2p_endpoint=None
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
            "engine_mode": engine_mode,
            "supports_llm": supports_llm
        }
        if llm_model:
            payload["llm_model"] = llm_model
        if p2p_endpoint:
            payload["p2p_endpoint"] = p2p_endpoint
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


def run_node_loop(
    has_cuda, device_name, vram_gb, wallet_address, api_url,
    network="devnet", mode="auto", max_epochs=0,
    p2p_auto=False, p2p_url="", p2p_port=11435
):
    slot = get_solana_devnet_slot(api_url)
    slot_str = f"#{slot:,}" if slot is not None else "Offline Fallback"
    print(f"  \033[92m✔ Settlement Network:\033[0m Solana {network.upper()} ({slot_str})")
    print(f"  \033[92m✔ Miner Wallet:\033[0m       \033[94m{wallet_address}\033[0m")
    print(f"  \033[92m✔ Testnet API:\033[0m        {api_url}")

    # Probe initial compute engine + optional Ollama LLM runtime
    probe = run_real_compute_epoch(0, mode=mode)
    engine_mode = probe["engine_mode"]
    llm_model = None if mode == "tensor" else (check_loaded_ollama_model() or check_any_ollama_model())
    supports_llm = bool(llm_model)
    p2p_endpoint, p2p_srv, tunnel_proc = start_p2p_bridge(
        wallet_address, device_name, supports_llm, llm_model,
        p2p_port=p2p_port, explicit_url=p2p_url, auto_tunnel=p2p_auto
    )
    print(f"  \033[92m✔ Compute Engine:\033[0m     {engine_mode}")
    print(f"  \033[92m✔ Live Mesh Jobs:\033[0m     Tensor Compute" + (f" + Ollama ({llm_model})" if supports_llm else " (CPU/Old PC Compatible)"))
    if p2p_endpoint:
        print(f"  \033[92m✔ Direct P2P Tunnel:\033[0m  {p2p_endpoint}")
    print("-" * 96)

    node_id = "0x" + hashlib.sha256(wallet_address.encode()).hexdigest()[:16].upper()
    reg = register_node(api_url, wallet_address, device_name, vram_gb, has_cuda, engine_mode, supports_llm, llm_model, p2p_endpoint)
    local_total, history = load_or_init_ledger(wallet_address)

    hard_reject_codes = {"INVALID_WALLET", "IP_WALLET_LIMIT_REACHED"}
    if not reg.get("success") and reg.get("code") in hard_reject_codes:
        print(f"\n\033[91m[REJECTED - {reg.get('code')}] {reg.get('error')}\033[0m\n")
        sys.exit(1)

    active_challenge = reg.get("challenge") if reg.get("success") else None
    if reg.get("success"):
        server_total = float(reg.get("existing_rewards", 0.0))
        total_rewards = max(local_total, server_total)
        print(f"\033[92m[✔] Node Registered on Live Testnet Ledger!\033[0m ID: \033[94m{node_id}\033[0m | Wallet OK (Synced: {server_total:.4f} pts)")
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
                challenge_solution=c_solution,
                supports_llm=supports_llm,
                llm_model=llm_model,
                p2p_endpoint=p2p_endpoint
            )

            if hb.get("status") == "ACK":
                total_rewards = float(hb.get("total_reward", total_rewards + epoch_reward))
                if hb.get("next_challenge"):
                    active_challenge = hb["next_challenge"]
                sync_badge = f"\033[92m[SYNCED Total: {total_rewards:.4f}]\033[0m"
            elif hb.get("status") == "DUPLICATE_PROOF":
                if hb.get("next_challenge"):
                    active_challenge = hb["next_challenge"]
                sync_badge = f"\033[93m[DUP Total: {total_rewards:.4f}]\033[0m"
            elif hb.get("status") == "REJECTED":
                if hb.get("next_challenge"):
                    active_challenge = hb["next_challenge"]
                else:
                    refreshed = register_node(api_url, wallet_address, device_name, vram_gb, has_cuda, engine_mode, supports_llm, llm_model, p2p_endpoint)
                    if refreshed.get("success") and refreshed.get("challenge"):
                        active_challenge = refreshed["challenge"]
                sync_badge = f"\033[91m[REJECTED: {hb.get('code', 'VERIFY')}]\033[0m"
            else:
                total_rewards = round(total_rewards + epoch_reward, 4)
                sync_badge = f"\033[93m[LOCAL Total: {total_rewards:.4f}]\033[0m"

            print(
                f"{now:<8} | {uptime_str:<8} | {job_id:<7} | "
                f"\033[96m{res['task_label']:<24}\033[0m | {res['tflops']:<7.3f} | "
                f"0x{poi_hash[:10]}.. | +{epoch_reward:.4f} {sync_badge}",
                flush=True
            )

            pending_job = hb.get("pending_job")
            if pending_job:
                job_res = execute_live_mesh_job(
                    api_url, pending_job, wallet_address, slot, device_name,
                    supports_llm, llm_model, active_challenge
                )
                if job_res:
                    comp, latency_ms, used_model = job_res
                    if comp.get("next_challenge"):
                        active_challenge = comp["next_challenge"]
                    if comp.get("status") == "COMPLETED":
                        total_rewards = float(comp.get("total_reward", total_rewards + 0.025))
                        print(
                            f"\033[92m[AI MESH JOB COMPLETED]\033[0m {pending_job.get('job_id')} | "
                            f"{used_model} | {latency_ms}ms | +0.0250 [SYNCED Total: {total_rewards:.4f}]",
                            flush=True
                        )

            history.append({
                "time": now,
                "job_id": job_id,
                "engine": res["engine_mode"],
                "tflops": res["tflops"],
                "reward": epoch_reward,
                "hash": poi_hash
            })
            save_ledger(wallet_address, total_rewards, history)

            if max_epochs > 0 and completed_this_run >= max_epochs:
                break

            # Respect server 8s anti-spam cooldown cleanly (12s cycle supports thousands of concurrent miners)
            time.sleep(max(1.0, 12.0 - res["elapsed_s"]))
    except KeyboardInterrupt:
        print("\n\033[91m[!] Node gracefully disconnected from DecentralizedAI Testnet.\033[0m")
    finally:
        if p2p_srv:
            try:
                p2p_srv.shutdown()
            except Exception:
                pass
        if tunnel_proc:
            try:
                tunnel_proc.terminate()
            except Exception:
                pass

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
    parser.add_argument("--p2p", action="store_true", help="Expose local CORS P2P inference bridge (+ auto cloudflared tunnel if installed)")
    parser.add_argument("--p2p-url", type=str, default=os.environ.get("DEAI_P2P_URL", ""), help="Explicit public https:// P2P tunnel URL for direct client queries")
    parser.add_argument("--p2p-port", type=int, default=11435, help="Local port for P2P CORS bridge (default 11435)")
    args = parser.parse_args()

    api_target = "http://localhost:8000" if args.local else args.api.rstrip("/")
    print_banner()
    wallet = resolve_wallet(args.wallet)
    has_cuda, dev, vram = detect_hardware()
    run_node_loop(
        has_cuda, dev, vram, wallet, api_target,
        args.network, args.mode, args.epochs,
        args.p2p, args.p2p_url, args.p2p_port
    )
