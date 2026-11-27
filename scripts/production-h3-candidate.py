#!/usr/bin/env python3
"""Transfer a frozen Studio video candidate to the configured H3 execution host."""

import argparse
import importlib.util
import json
from pathlib import Path
import re
import shlex
import subprocess
import sys
from tempfile import TemporaryDirectory, TemporaryFile
import tarfile
from urllib.request import urlopen


def remote(config, command, *, timeout=90, **kwargs):
    if "transport" in config:
        return subprocess.run([*config["transport"], command], check=True, timeout=timeout, **kwargs)
    ssh = config["ssh"]
    options = [
        "ssh", "-F", "/dev/null", "-T", "-o", "ConnectTimeout=8",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", f"UserKnownHostsFile={ssh['knownHosts']}",
        "-o", f"HostKeyAlias=[{ssh['alias']}]:{ssh['port']}",
        "-o", "NumberOfPasswordPrompts=1", "-p", ssh["port"], "-l", ssh["user"],
    ]
    destination = [ssh["host"], command]
    credential = ssh["credential"]
    if credential.startswith("-----BEGIN ") and "PRIVATE KEY-----" in credential.splitlines()[0]:
        with TemporaryDirectory() as temporary:
            key = Path(temporary) / "identity"
            key.touch(mode=0o600)
            key.write_text(credential.rstrip() + "\n")
            return subprocess.run(options + ["-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-i", str(key)] + destination,
                                  check=True, timeout=timeout, **kwargs)
    with TemporaryFile() as password:
        password.write(credential.encode() + b"\n")
        password.seek(0)
        fd = password.fileno()
        return subprocess.run(["sshpass", "-d", str(fd)] + options +
                              ["-o", "PreferredAuthentications=password,keyboard-interactive", "-o", "PubkeyAuthentication=no"] + destination,
                              pass_fds=(fd,), check=True, timeout=timeout, **kwargs)


def stage_candidate(config, handle, payload):
    local = Path(config["spool"]) / handle
    local.mkdir(parents=True, exist_ok=True, mode=0o700)
    manifest = local / "manifest.json"
    if not manifest.exists():
        stage_path = Path(__file__).with_name("production-h3-stage.py")
        spec = importlib.util.spec_from_file_location("stage_h3", stage_path)
        stage = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(stage)
        plan = payload["plan"]
        if end_frame := payload.get("endFrame"):
            with urlopen(end_frame["url"], timeout=60) as response:
                data = response.read()
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", "pipe:0", "-frames:v", "1", str(local / "following-frame.png")],
                           input=data, check=True)
        if first_frame := payload.get("firstFrame"):
            with urlopen(first_frame["url"], timeout=60) as response:
                data = response.read()
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", "pipe:0", "-frames:v", "1", str(local / "preceding-frame.png")],
                           input=data, check=True)
            plan["previousClip"] = "preceding-frame.png"
        elif previous := payload.get("previous"):
            with urlopen(previous["url"], timeout=60) as response:
                data = response.read()
            clip = local / "preceding-original.mp4"
            clip.write_bytes(data)
            source_end = previous["endSeconds"]
            # Save just the last adopted frame for the next candidate. The original is untouched.
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", str(max(0, source_end - 0.05)),
                            "-i", str(clip), "-frames:v", "1", str(local / "preceding-frame.png")], check=True)
            plan["previousClip"] = "preceding-frame.png"
        staged = stage.stage(payload["materials"], plan, local)
        temporary = manifest.with_suffix(".tmp")
        temporary.write_text(json.dumps(staged, ensure_ascii=False))
        temporary.replace(manifest)


def submit(config, handle, directory, api=None):
    local = Path(config["spool"]) / handle
    manifest = local / "manifest.json"
    quote = shlex.quote
    inputs = quote(config["inputDir"])
    worker_args = [config["python"], "-u", "production-h3-episode.py", "--manifest", "manifest.json",
                   "--workflow", "workflow.json", "--input-dir", config["inputDir"], "--output-dir", config["outputDir"]]
    if api:
        worker_args.extend(["--api", api])
    worker = shlex.join(worker_args)
    run = f'{worker} > worker.log 2>&1; result=$?; printf "%s\\n" "$result" > worker.exit.tmp; mv worker.exit.tmp worker.exit'
    worker_files = "" if config.get("managed") else (
        f'cp {quote(config["workerDir"])}/production-h3-episode.py .\n'
        f'    cp {quote(config["workerDir"])}/production_h3_voice.py .'
    )
    prepare = f'''cat > input.tar
if ! test -f manifest.json; then
    tar -xf input.tar
    for path in role-*; do test ! -f "$path" || cp "$path" {inputs}/; done
    {worker_files}
    cp {quote(config["workflow"])} workflow.json
    mv manifest.incoming.json manifest.json
fi
if ! test -f worker.exit && ! test -e manifest.done; then
    if ! test -s worker.pid || ! kill -0 "$(cat worker.pid)" 2>/dev/null; then
        nohup sh -c {quote(run)} </dev/null >/dev/null 2>&1 &
        echo $! > worker.pid
    fi
fi
'''
    with TemporaryFile() as archive:
        with tarfile.open(fileobj=archive, mode="w") as files:
            files.add(manifest, arcname="manifest.incoming.json")
            if config.get("managed"):
                for name in ("production-h3-episode.py", "production_h3_voice.py"):
                    files.add(Path(__file__).with_name(name), arcname=name)
            for path in sorted(local.glob("role-*")):
                files.add(path, arcname=path.name)
            for frame in ("preceding-frame.png", "following-frame.png"):
                if (local / frame).is_file():
                    files.add(local / frame, arcname=frame)
        archive.seek(0)
        remote(config, f"set -e; mkdir -p {directory}; cd {directory}; flock submit.lock sh -ec {quote(prepare)}",
               stdin=archive, stdout=subprocess.DEVNULL)
    (local / "submit.ack").touch()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("config", type=Path)
    parser.add_argument("action", choices=("stage", "submit", "observe", "download", "probe"))
    parser.add_argument("handle", nargs="?")
    parser.add_argument("--api")
    args = parser.parse_args()
    config = json.loads(args.config.read_text())
    if args.action == "probe":
        if not args.api:
            parser.error("ComfyUI address is required")
        probe = Path(__file__).with_name("production-h3-probe.py").read_bytes()
        comfy_dir = str(Path(config["inputDir"]).parent) if config.get("inputDir") else ""
        command = shlex.join([config.get("python", "python3"), "-", args.api, comfy_dir])
        command += " || { echo 'ComfyUI API unavailable' >&2; exit 1; }"
        if config.get("managed"):
            workflow = shlex.quote(config["workflow"])
            python = shlex.quote(config["python"])
            command = (f"test -r {workflow} || {{ echo 'H3 workflow.json unavailable' >&2; exit 1; }}; "
                       f"command -v {python} >/dev/null || {{ echo 'Remote Python unavailable' >&2; exit 1; }}; " + command)
        try:
            response = remote(config, command, input=probe, timeout=12, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as error:
            sys.stdout.buffer.write(error.stdout or b"")
            sys.stderr.buffer.write(error.stderr or b"")
            raise SystemExit(error.returncode)
        try:
            result = json.loads(response.stdout)
        except ValueError:
            raise SystemExit("ComfyUI API unavailable")
        if not isinstance(result, dict) or not isinstance(result.get("system"), dict) or not isinstance(result.get("devices"), list):
            raise SystemExit("ComfyUI API unavailable")
        return
    if not re.fullmatch(r"[a-f0-9]{32}", args.handle or ""):
        parser.error("invalid H3 candidate ID")
    directory = shlex.quote(str(Path(config["remoteRoot"]) / args.handle))
    if args.action == "stage":
        stage_candidate(config, args.handle, json.load(sys.stdin))
    elif args.action == "submit":
        submit(config, args.handle, directory, args.api)
    elif args.action == "observe":
        check = '''if test -f manifest.done; then
    for receipt in shot-*.json; do cat "$receipt"; done
elif test -f worker.exit; then
    printf 'failed\\n'; tail -n 1 worker.log
elif ! test -s worker.pid || ! kill -0 "$(cat worker.pid)" 2>/dev/null; then
    printf 'interrupted\\n'
else
    printf 'pending\\n'
fi'''
        response = remote(config, f"cd {directory} 2>/dev/null || {{ printf 'unavailable\\n'; exit 0; }}; {check}", stdout=subprocess.PIPE).stdout
        if response.strip() == b"unavailable" and (Path(config["spool"]) / args.handle / "submit.ack").exists():
            response = b"unconfirmed\n"
        sys.stdout.buffer.write(response)
    else:
        remote(config, f"set -e; cd {directory}; test -e manifest.done; cat shot-*.mp4")


if __name__ == "__main__":
    main()
