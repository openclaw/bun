import json
import os
from pathlib import Path
import subprocess
import sys

root = Path(sys.argv[1]).resolve()
output = root / "results/compression"
output.mkdir(exist_ok=True)
selection = output / "selection.json"
selection.write_text(json.dumps({"files": ["test/js/web/streams/compression.test.ts"]}) + "\n")
rows = []
for trial in range(1, 21):
    for version in ("baseline", "candidate"):
        report = output / f"{version}-{trial}.json"
        completed = subprocess.run(["python3", str(root / "controller/scripts/openclaw-ci/stable-qualification.py"), str(root / "source"), str(selection), str(root / "results" / ("bun-asan-" + version)), str(report)], env=os.environ)
        summary = json.loads(report.with_suffix(".summary.json").read_text())
        assert summary["selected"] == summary["reported"] == 1 and not summary["missing"]
        rows.append({"version": version, "trial": trial, "exitCode": completed.returncode, "passed": completed.returncode == 0 and not summary["failed"], "report": report.name})
        (output / "comparison.json").write_text(json.dumps(rows, indent=2) + "\n")
sys.exit(1 if any(not row["passed"] for row in rows) else 0)
