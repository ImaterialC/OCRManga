@echo off
setlocal EnableExtensions DisableDelayedExpansion
cd /d "%~dp0"
set "PY=manga-image-translator\.venv\Scripts\python.exe"
if not exist "%PY%" (
  echo Missing .venv. Check that this file is in the existing OCRManga folder.
  pause
  exit /b 1
)
set "PYTHONUTF8=1"
"%PY%" -u ocrmanga_check.py
pause
