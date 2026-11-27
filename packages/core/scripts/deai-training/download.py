"""Download pinned public research assets; never includes user manuscripts."""
import argparse
import hashlib
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from huggingface_hub import snapshot_download

HERE = Path(__file__).resolve().parent

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cache", type=Path, default=Path.home() / ".cache/skoob-deai")
    parser.add_argument("--model-only", action="store_true")
    parser.add_argument("--data-only", action="store_true")
    parser.add_argument("--background", action="store_true", help="Detach a tracked model download; inspect with --status")
    parser.add_argument("--status", action="store_true")
    args = parser.parse_args()
    manifest = json.loads((HERE / "model-manifest.json").read_text())
    args.cache.mkdir(parents=True, exist_ok=True)
    status_path = args.cache / "model-download-status.json"
    if args.status:
        status = json.loads(status_path.read_text()) if status_path.exists() else {"state": "not-started"}
        from huggingface_hub.constants import HF_HUB_CACHE
        blobs = Path(HF_HUB_CACHE) / ("models--" + manifest["modelId"].replace("/", "--")) / "blobs"
        status["cachedBytesIncludingPartial"] = sum(p.stat().st_size for p in blobs.glob("*") if p.is_file())
        try:
            os.kill(status.get("pid", -1), 0) if status.get("pid") else None
            status["processAlive"] = bool(status.get("pid"))
        except ProcessLookupError:
            status["processAlive"] = False
        print(json.dumps(status, indent=2))
        return
    if args.background:
        if status_path.exists():
            old = json.loads(status_path.read_text())
            if old.get("state") == "running" and old.get("pid"):
                try:
                    os.kill(old["pid"], 0)
                    raise SystemExit("Download already running; use --status")
                except ProcessLookupError:
                    pass
        log = args.cache / "model-download.log"
        with log.open("a") as stream:
            process = subprocess.Popen([sys.executable, "-u", str(Path(__file__).resolve()), "--model-only", "--cache", str(args.cache)],
                                       stdin=subprocess.DEVNULL, stdout=stream, stderr=stream, start_new_session=True)
        print(json.dumps({"pid": process.pid, "log": str(log), "statusCommand": f"{sys.executable} {__file__} --status --cache {args.cache}"}))
        return
    receipt = {"manifest": manifest}
    if not args.data_only:
        status = {"state": "running", "pid": os.getpid(), "startedAt": time.time(),
                  "modelId": manifest["modelId"], "revision": manifest["revision"]}
        status_path.write_text(json.dumps(status, indent=2))
        try:
            receipt["modelPath"] = snapshot_download(manifest["modelId"], revision=manifest["revision"], max_workers=4)
        except BaseException as error:
            status.update(state="failed", errorType=type(error).__name__, log="model-download.log")
            status_path.write_text(json.dumps(status, indent=2))
            raise
        status.update(state="complete", completedAt=time.time(), modelPath=receipt["modelPath"])
        status_path.write_text(json.dumps(status, indent=2))
    if not args.model_only:
        dest = args.cache / "nlpcc2025"
        if not dest.exists():
            subprocess.run(["git", "clone", "--depth", "1", manifest["dataset"]["source"] + ".git", str(dest)], check=True)
        expected = manifest["dataset"]["revision"]
        actual = subprocess.check_output(["git", "-C", str(dest), "rev-parse", "HEAD"], text=True).strip()
        if actual != expected:
            subprocess.run(["git", "-C", str(dest), "fetch", "--depth", "1", "origin", expected], check=True)
            subprocess.run(["git", "-C", str(dest), "checkout", "--detach", expected], check=True)
        receipt["dataFiles"] = {
            name: hashlib.sha256((dest / "data" / name).read_bytes()).hexdigest()
            for name in ["train.json", "dev.json", "test_with_label.json"]
        }
        receipt["datasetLicenseFiles"] = [p.name for p in dest.iterdir() if "license" in p.name.lower()]
    out = args.cache / ("download-model-receipt.json" if args.model_only else "download-receipt.json")
    out.write_text(json.dumps(receipt, ensure_ascii=False, indent=2))
    print(json.dumps(receipt, ensure_ascii=False, indent=2))

if __name__ == "__main__":
    main()
