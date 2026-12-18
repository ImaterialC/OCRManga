"""Local-only diagnostics. Never displays the API token, reads manga or starts a service."""
import argparse
import http.client
import importlib.util
import json
import os
from pathlib import Path
import socket
import sys


def listening(port):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=1):
            return True
    except OSError:
        return False


def health():
    conn = http.client.HTTPConnection("127.0.0.1", 8000, timeout=4)
    try:
        # Same minimal endpoint used by the extension. No token or redirects.
        conn.request("GET", "/health", headers={"Origin": "chrome-extension://" + "a" * 32})
        response = conn.getresponse()
        print("Extension /health HTTP", response.status)
        if response.status == 403:
            print("Check for an older backend. Stop the old OCRManga window and restart the patched one.")
            return False
        data = json.loads(response.read(4096))
        if (response.status in (200, 503) and isinstance(data, dict)
                and data.get("status") in ("ok", "degraded") and isinstance(data.get("auth_required"), bool)):
            print("OCRManga:", data["status"], "| auth required:", data["auth_required"])
            return True
    except (OSError, http.client.HTTPException, ValueError) as exc:
        print("Health read failed:", type(exc).__name__)
    finally:
        conn.close()
    print("Port 8000 did not return OCRManga health.")
    return False


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--before-start", action="store_true")
    args = parser.parse_args()
    print("Python", sys.version.split()[0])
    missing = [name for name in ("fastapi", "uvicorn", "httpx", "aiohttp", "PIL", "torch",
                                 "cv2", "ctranslate2", "sentencepiece", "colorama", "omegaconf")
               if importlib.util.find_spec(name) is None]
    if missing:
        print("Missing dependencies in .venv:", ", ".join(missing))
    if importlib.util.find_spec("psutil") is None:
        print("Missing psutil: external Sugoi ownership check unavailable. See requirements.txt.")
    backend = listening(8000)
    worker = listening(8001)
    print("Backend 8000:", "listening" if backend else "closed",
          "| Worker 8001:", "listening" if worker else "closed")
    if args.before_start:
        if backend or worker:
            print("Port already occupied. Check the existing OCRManga window before restarting.")
        return int(bool(backend or worker or missing))
    ok = backend and health()
    if not backend:
        print("Start start_translator.bat first. If it exits, inspect the last error in its window.")
    if backend and not worker:
        print("Worker not listening yet. Allow time for startup, then check the server console.")
    print("Toolkit default port 14366:", "listening (identity not tested)" if listening(14366) else "closed")
    if os.getenv("OCRMANGA_API_TOKEN") or os.getenv("OCRMANGA_API_TOKEN_FILE"):
        print("Custom API token environment setting detected.")
    elif os.getenv("LOCALAPPDATA"):
        print("Default token file present:", (Path(os.environ["LOCALAPPDATA"]) / "OCRManga" / "api_token").is_file())
    print("If health is OK, click Refresh and pair in the extension. Never send your token.")
    return int(not (ok and worker))


if __name__ == "__main__":
    sys.exit(main())
