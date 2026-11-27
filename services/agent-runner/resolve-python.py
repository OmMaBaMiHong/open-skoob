"""Fixed image program: resolve PEP 508 requirements, then freeze the report.

The report itself is never used as an installable lock. Source metadata hooks
run in this isolated container; no user workspace or service credentials enter.
Local projects, pip options and direct URLs are not accepted in the manifest.
"""
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlparse
from pip._vendor.packaging.requirements import Requirement

locked_input = len(sys.argv) > 2 and sys.argv[2] == "locked"
source = Path("requirements.lock" if locked_input else "requirements.txt").read_text(encoding="utf-8")
requirements = []
for line in ([] if locked_input else re.sub(r"\\\r?\n", " ", source).splitlines()):
    line = re.sub(r"\s+#.*$", "", line).strip()
    if not line or line.startswith("#"):
        continue
    requirement = Requirement(line)
    if requirement.url:
        raise ValueError("Only named PyPI requirements are allowed; direct URLs are not supported")
    requirements.append(str(requirement))
if len(requirements) > 128:
    raise ValueError("At most 128 root requirements are allowed")
# Imported locks already passed the controller's strict pinned-name/hash parser.
# pip additionally enforces every transitive requirement and its actual bytes.
Path("validated-requirements.txt").write_text(source if locked_input else "\n".join(requirements), encoding="utf-8")
registry = sys.argv[1]
os.environ["SKOOB_PYTHON_BUILD_REGISTRY"] = registry
subprocess.run([sys.executable, "/opt/runner/resolve-python-pip.py", "--isolated", "--disable-pip-version-check", "install", "--dry-run", "--ignore-installed",
                "--report=/tmp/project/report.json", "--use-pep517", "--no-cache-dir", "--no-compile", "--retries=0", "--timeout=120",
                "--index-url=" + registry + "/simple/", "-r", "validated-requirements.txt",
                *(["--require-hashes"] if locked_input else [])], check=True)
report = json.loads(Path("report.json").read_text(encoding="utf-8"))
if report.get("version") != "1" or not isinstance(report.get("install"), list) or len(report["install"]) > 128:
    raise ValueError("Unsupported or oversized pip installation report")
locked = {}
for item in report["install"]:
    name = re.sub(r"[-_.]+", "-", item["metadata"]["name"].lower())
    version = item["metadata"]["version"]
    info = item["download_info"]
    digest = info.get("archive_info", {}).get("hashes", {}).get("sha256", "")
    url = urlparse(info["url"])
    if (item.get("is_direct") or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,213}", name)
            or not re.fullmatch(r"[0-9][a-zA-Z0-9.!+_-]{0,127}", version) or not re.fullmatch(r"[a-f0-9]{64}", digest)
            or url.scheme != "http" or url.netloc != urlparse(registry).netloc or not url.path.startswith("/files/")
            or not url.path.endswith((".whl", ".tar.gz", ".tar.bz2", ".tar.xz", ".zip")) or name in locked):
        raise ValueError("Resolved package does not identify one permitted Python archive and SHA-256")
    locked[name] = f"{name}=={version} --hash=sha256:{digest}"
Path("requirements.lock").write_text("# Resolved for this execution image; all selected dependencies are pinned.\n" + "\n".join(locked[name] for name in sorted(locked)) + "\n", encoding="utf-8")
