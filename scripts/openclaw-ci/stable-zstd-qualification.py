import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import urllib.request
import zipfile

mode, version, workspace = sys.argv[1:4]
root = Path(workspace).resolve()
controller = root / "controller"
inputs = json.loads((controller / "scripts/openclaw-ci/stable-zstd-inputs.json").read_text())
source = root / "zstd"
results = root / "results"
results.mkdir(exist_ok=True)
targets = ["simple_decompress", "stream_decompress", "block_decompress", "dictionary_decompress", "huf_decompress"]

def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()

if mode == "prepare":
    downloads = root / "inputs"
    downloads.mkdir(exist_ok=True)
    for item in inputs["files"]:
        path = downloads / item["name"]
        if item["name"] == "source.tar.gz":
            urllib.request.urlretrieve("https://codeload.github.com/facebook/zstd/tar.gz/" + inputs["zstd"], path)
        else:
            subprocess.run(["gh", "release", "download", "fuzz-corpora", "--repo", "facebook/zstd", "--pattern", item["name"], "--dir", str(downloads)], check=True)
        assert path.stat().st_size == item["size"] and sha(path) == item["sha256"], item["name"]
    with tarfile.open(downloads / "source.tar.gz") as archive:
        archive.extractall(root, filter="data")
    (root / ("zstd-" + inputs["zstd"])).rename(source)
    patches = ["bmi2-probe-once.patch", "free-workers-before-dictionaries.patch"]
    if version == "candidate":
        patches.append("literals-buffer-tail.patch")
    for patch in patches:
        subprocess.run(["patch", "--batch", "--fuzz=0", "-p1", "-i", str(controller / "patches/zstd" / patch)], cwd=source, check=True)
    for target in targets:
        with zipfile.ZipFile(downloads / (target + "_seed_corpus.zip")) as archive:
            archive.extractall(root / "seeds" / target)
    identity = {"version": version, "source": inputs, "patches": {name: sha(controller / "patches/zstd" / name) for name in patches}, "decompress_block_sha256": sha(source / "lib/decompress/zstd_decompress_block.c")}
    (results / "identity.json").write_text(json.dumps(identity, indent=2) + "\n")
elif mode == "build":
    env = dict(os.environ, CC=os.environ["BUN_TOOLCHAIN_LLVM"] + "/bin/clang", CXX=os.environ["BUN_TOOLCHAIN_LLVM"] + "/bin/clang++", MFLAGS="-j12", CPPFLAGS="-DZSTD_DISABLE_ASM=1", CFLAGS="-O1 -g -fPIE", CXXFLAGS="-O1 -g -fPIE", LDFLAGS="-pie")
    with (results / "build.log").open("w") as log:
        subprocess.run(["python3", "fuzz.py", "build", *targets, "--enable-fuzzer", "--enable-msan", "--enable-msan-track-origins"], cwd=source / "tests/fuzz", env=env, stdout=log, stderr=subprocess.STDOUT, check=True)
    for target in targets:
        symbols = subprocess.check_output([env["CC"].replace("clang", "llvm-nm"), str(source / "tests/fuzz" / target)], text=True)
        assert "__msan_init" in symbols, target
elif mode == "run":
    def run_target(target):
        directory = results / target
        directory.mkdir(exist_ok=True)
        corpus = directory / "corpus"
        crashes = directory / "crashes"
        corpus.mkdir(exist_ok=True)
        crashes.mkdir(exist_ok=True)
        binary = source / "tests/fuzz" / target
        env = dict(os.environ, MSAN_OPTIONS="halt_on_error=1:exit_code=86:print_stats=1", MSAN_SYMBOLIZER_PATH=os.environ["BUN_TOOLCHAIN_LLVM"] + "/bin/llvm-symbolizer")
        common = [str(binary), str(corpus), str(root / "seeds" / target), "-seed=1", "-artifact_prefix=" + str(crashes) + "/", "-rss_limit_mb=8192", "-timeout=120"]
        row = {"target": target, "executable_sha256": sha(binary), "seed_files": len(list((root / "seeds" / target).rglob("*")))}
        for name, args in [("corpus", ["-runs=0"]), ("fuzz", ["-max_total_time=1800"])]:
            with (directory / (name + ".log")).open("w") as log:
                completed = subprocess.run(common + args, cwd=source, env=env, stdout=log, stderr=subprocess.STDOUT)
            row[name + "_exit"] = completed.returncode
        row["crashes"] = [{"name": p.name, "sha256": sha(p), "size": p.stat().st_size} for p in sorted(crashes.iterdir()) if p.is_file()]
        print(json.dumps(row), flush=True)
        return row
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(targets)) as pool:
        rows = list(pool.map(run_target, targets))
    (results / "tests.json").write_text(json.dumps(rows, indent=2) + "\n")
    sys.exit(1 if any(r["corpus_exit"] or r["fuzz_exit"] or r["crashes"] for r in rows) else 0)
else:
    raise ValueError(mode)
