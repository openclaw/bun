#!/usr/bin/env python3
import json
import os
from pathlib import Path
import subprocess
import sys

source, selection, executable, output = map(Path, sys.argv[1:5])
files = json.loads(selection.read_text())["files"]
output.parent.mkdir(parents=True, exist_ok=True)
env = dict(os.environ, BUN_FEATURE_FLAG_INTERNAL_FOR_TESTING="1")
args = ["node", str(source / "scripts/runner.node.ts"), "--quiet", "--vendor=false", "--retries=0",
        "--exec-path=" + str(executable), "--include=" + ",".join(p.removeprefix("test/") for p in files),
        "--results-json=" + str(output)]
with output.with_suffix(".log").open("w") as log:
    result = subprocess.run(args, cwd=source, env=env, stdout=log, stderr=subprocess.STDOUT)
rows = json.loads(output.read_text()) if output.is_file() else []
by_path = {r["testPath"].removeprefix("test/"): r for r in rows}
missing = [p for p in files if p.removeprefix("test/") not in by_path]
failed = [r for r in rows if not r.get("ok") or r.get("status") != "pass"]
summary = {"runner_exit": result.returncode, "selected": len(files), "reported": len(rows),
           "missing": missing, "failed": failed}
output.with_suffix(".summary.json").write_text(json.dumps(summary, indent=2) + "\n")
print(json.dumps({k: len(v) if isinstance(v, list) else v for k, v in summary.items()}))
sys.exit(1 if result.returncode or missing or failed else 0)
