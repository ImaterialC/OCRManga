@echo off
setlocal
set "HF_HOME=%~dp0manga-image-translator\models\huggingface"
set "HF_HUB_OFFLINE=1"
set "TRANSFORMERS_OFFLINE=1"
set "PATH=%~dp0manga-image-translator\.venv\Lib\site-packages\torch\lib;%PATH%"
cd /d "%~dp0manga-image-translator"
call ".venv\Scripts\activate.bat"
python server\main.py --host 127.0.0.1 --port 8000 --use-gpu %*
endlocal
