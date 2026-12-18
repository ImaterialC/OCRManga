@echo off
setlocal EnableExtensions DisableDelayedExpansion
title OCRManga 0.2.1 - keep this window open
cd /d "%~dp0manga-image-translator" || goto missing
set "PY=%CD%\.venv\Scripts\python.exe"
if not exist "%PY%" goto missing
if not exist "server\main.py" goto missing
set "HF_HOME=%CD%\models\huggingface"
set "HF_HUB_OFFLINE=1"
set "TRANSFORMERS_OFFLINE=1"
set "PYTHONUTF8=1"
set "VIRTUAL_ENV=%CD%\.venv"
set "PATH=%VIRTUAL_ENV%\Scripts;%VIRTUAL_ENV%\Lib\site-packages\torch\lib;%PATH%"
echo OCRManga 0.2.1 - backend 127.0.0.1:8000 - OCR worker 8001
echo Wait for startup. Leave this window open, then click Refresh in the extension.
"%PY%" -u ..\ocrmanga_check.py --before-start
if errorlevel 1 goto failed
"%PY%" -u -m server.main --host 127.0.0.1 --port 8000 --use-gpu %*
if errorlevel 1 goto failed
exit /b 0
:missing
echo Missing backend or .venv. Extract the patch into the existing OCRManga folder.
:failed
echo Startup failed. Read the error above. Run check_ocrmanga.bat for diagnostics.
pause
exit /b 1
