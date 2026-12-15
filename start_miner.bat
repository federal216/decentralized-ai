@echo off
title Decentralized AI Mesh ($DEAIM) - 1-Click GPU & CPU Miner
color 0A
cls

echo ===============================================================================
echo       DECENTRALIZED AI MESH ($DEAIM) - 1-CLICK TESTNET MINER LAUNCHER
echo    Supports NVIDIA CUDA, AMD Radeon (DirectML/ROCm/Ollama), Apple & Any CPU
echo ===============================================================================
echo.

:: Locate Python (python or Windows py launcher)
set "PY_CMD="
python --version >nul 2>&1
if %errorlevel% equ 0 (
    set "PY_CMD=python"
) else (
    py -3 --version >nul 2>&1
    if %errorlevel% equ 0 (
        set "PY_CMD=py -3"
    )
)

if "%PY_CMD%"=="" (
    color 0C
    echo [ERROR] Python 3.10+ was not found on this PC.
    echo.
    echo Quick install options:
    echo   1. Run in PowerShell/CMD:  winget install -e --id Python.Python.3.12
    echo   2. Or download installer:  https://www.python.org/downloads/
    echo      ^(Check "Add python.exe to PATH" during setup, then run this file again^)
    echo.
    echo Tip: You can also mine right now with ZERO downloads in your browser at:
    echo      https://federal216.github.io/decentralized-ai/#node-runner
    echo.
    pause
    exit /b 1
)

:: Use repo worker_node.py if present; otherwise auto-download standalone next to this .bat
set "BASE_DIR=%~dp0"
set "SCRIPT_PATH=%BASE_DIR%scripts\worker_node.py"
if not exist "%SCRIPT_PATH%" (
    set "SCRIPT_PATH=%BASE_DIR%worker_node.py"
)

if not exist "%SCRIPT_PATH%" (
    echo [*] Downloading worker_node.py from official Decentralized AI Mesh mirror...
    curl -fsSL "https://federal216.github.io/decentralized-ai/scripts/worker_node.py" -o "%SCRIPT_PATH%" >nul 2>&1
    if not exist "%SCRIPT_PATH%" (
        powershell -NoProfile -ExecutionPolicy Bypass -Command "try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -UseBasicParsing 'https://raw.githubusercontent.com/federal216/decentralized-ai/main/scripts/worker_node.py' -OutFile '%SCRIPT_PATH%' } catch { exit 1 }"
    )
)

if not exist "%SCRIPT_PATH%" (
    color 0C
    echo [ERROR] Could not download worker_node.py. Check internet connection or visit:
    echo         https://federal216.github.io/decentralized-ai/#node-runner
    pause
    exit /b 1
)

:: Prompt Wallet Address
echo [INFO] Paste your Solana Base58 Wallet Address (Phantom / Solflare) to earn points.
echo [INFO] Zero SOL balance or email required.
echo.
set /p WALLET="Solana Wallet (or press Enter for Devnet demo wallet): "

if "%WALLET%"=="" (
    set WALLET=2CLGZX4q3ghS7fDbSDv5ZA3As2Dw7czmU1s2bsE2FbmN
)

echo.
echo [*] Starting Worker Node for Wallet: %WALLET%
echo [*] Syncing live telemetry with https://decentralized-ai-beta.vercel.app
echo [*] Press Ctrl+C at any time to pause.
echo.

%PY_CMD% "%SCRIPT_PATH%" --wallet %WALLET% --network devnet

pause
