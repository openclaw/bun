#!/usr/bin/env python3
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import xml.etree.ElementTree as ET

source, executable, output = map(lambda p: Path(p).resolve(), sys.argv[1:4])
files = [
    "test/js/bun/http/serve-http3.test.ts",
    "test/js/bun/http/serve-http2-lifecycle.test.ts",
    "test/js/bun/http/serve-protocols.test.ts",
    "test/js/web/fetch/fetch-http3-client.test.ts",
    "test/js/web/fetch/fetch-http2-adversarial.test.ts",
    "test/js/web/fetch/fetch-http3-adversarial.test.ts",
    "test/js/web/fetch/fetch-http3-cold-post.test.ts",
]
output.mkdir(parents=True, exist_ok=True)
env = dict(os.environ, BUN_FEATURE_FLAG_INTERNAL_FOR_TESTING="1", BUN_GARBAGE_COLLECTOR_LEVEL="1",
           BUN_DEBUG_QUIET_LOGS="1", BUN_JSC_randomIntegrityAuditRate="1.0",
           BUN_RUNTIME_TRANSPILER_CACHE_PATH="0", BUN_ENABLE_CRASH_REPORTING="0")
env["PATH"] = str(executable.parent) + os.pathsep + env["PATH"]
for key in list(env):
    if key.upper().endswith("_PROXY"):
        del env[key]
rows = []
for file in files:
    report = output / (Path(file).name + ".xml")
    log = output / (Path(file).name + ".log")
    with log.open("w") as stream:
        proc = subprocess.Popen([str(executable), "test", file, "--timeout=90000", "--reporter=junit",
                                 "--reporter-outfile=" + str(report)], cwd=source, env=env,
                                stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            code = proc.wait(timeout=180)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            code = proc.wait()
    row = {"testPath": file, "exitCode": code, "status": "fail"}
    if report.exists():
        xml = ET.parse(report).getroot()
        cases = xml.findall(".//testcase")
        skipped = xml.findall(".//skipped")
        failed = xml.findall(".//failure") + xml.findall(".//error")
        row.update(passed=len(cases)-len(skipped)-len(failed), skipped=len(skipped), failed=len(failed))
        if code == 0 and not failed and len(cases) > len(skipped) and int(xml.attrib["tests"]) == len(cases):
            row["status"] = "pass"
    rows.append(row)
    (output / "summary.json").write_text(json.dumps(rows, indent=2) + "\n")
    print(json.dumps(row), flush=True)
sys.exit(0 if all(r["status"] == "pass" for r in rows) else 1)
