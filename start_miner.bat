@echo off
title DecentralizedAI ($DEAI) - Compute Worker Node
color 0A
cls

echo ===============================================================================
echo       DECENTRALIZED AI ($DEAI) - TESTNET COMPUTE WORKER LAUNCHER
echo          Live Testnet Ledger Sync + Real Local Hardware Compute
echo ===============================================================================
echo.

:: Check Python
python --version >nul 2>&1
if %errorlevel% neq 0 (
    color 0C
    echo [ERROR] Python is not installed or not added to PATH.
    echo Please install Python 3.10+ from https://www.python.org/downloads/
    pause
    exit /b
)

:: Prompt Wallet Address
echo [INFO] Enter your Solana Base58 Wallet Address to record Testnet points.
set /p WALLET="Solana Wallet (or press Enter for Devnet demo wallet): "

if "%WALLET%"=="" (
    set WALLET=2CLGZX4q3ghS7fDbSDv5ZA3As2Dw7czmU1s2bsE2FbmN
)

echo.
echo [*] Starting Worker Node for Wallet: %WALLET%
echo [*] Syncing live telemetry with https://decentralized-ai-beta.vercel.app
echo [*] Press Ctrl+C at any time to pause.
echo.

python scripts\worker_node.py --wallet %WALLET% --network devnet

pause
