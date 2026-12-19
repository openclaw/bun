#!/usr/bin/env bun
/**
 * Release pipeline of the OpenClaw Bun fork: tag names, host provisioning,
 * release builds, packaging, smoke checks and the manifest app packagers pin.
 * `.github/OPENCLAW_RELEASE.md` describes the pipeline; the workflow is
 * `.github/workflows/openclaw-release.yml`.
 *
 *   bun scripts/openclaw-release/release.ts tag [--commit <rev>] [--rebuild <n>]
 *   bun scripts/openclaw-release/release.ts plan [--tag <tag>] [--publish] [--windows-signed] [--qualify-tls]
 *   bun scripts/openclaw-release/release.ts provision --source <dir> --target <t>...
 *   bun scripts/openclaw-release/release.ts build --source <dir> --target <t> --out <dir>
 *   bun scripts/openclaw-release/release.ts smoke --zip <zip> --target <t> --commit <sha> --webkit <sha> --source <dir> [--out <reports> --qualify-tls]
 *   bun scripts/openclaw-release/release.ts manifest --dist <dir> --tag <tag> --commit <sha> --out <dir>
 *
 * Every command takes `--source <dir>`, the checkout of the commit being
 * released (default: the current directory). The pipeline's own code can come
 * from a different commit than the source it builds: a dispatch from `main`
 * can rebuild an older tag.
 */

import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";

export type TargetName =
  | "darwin-arm64"
  | "darwin-x64"
  | "linux-x64"
  | "linux-arm64"
  | "linux-x64-musl"
  | "linux-arm64-musl"
  | "windows-x64"
  | "windows-arm64";

export interface Target {
  name: TargetName;
  os: "darwin" | "linux" | "windows";
  /** Node's `process.arch` spelling. */
  arch: "arm64" | "x64";
  /** scripts/build.ts `--arch`. */
  buildArch: "aarch64" | "x64";
  abi?: "gnu" | "musl" | undefined;
  /** Upstream's artifact name (scripts/build/ci.ts computeBunTriplet); the zips use it so tools that unpack upstream zips unpack these. */
  triplet: string;
  exe: string;
  /** Sections of the upstream build image's bootstrap.sh this target needs beyond the common toolchain. */
  sysroots: readonly string[];
  /** Eligible for publication; Windows additionally requires the signing switch. */
  release: boolean;
  /** GitHub-hosted runner (and container) that runs the executable for the smoke test. */
  smoke: { runner: string; container?: string };
}

const alpine = "alpine:3.23";

export const targets: Record<TargetName, Target> = {
  "darwin-arm64": target("darwin-arm64", "darwin", "arm64", undefined, ["macos-sdk"], true, { runner: "macos-15" }),
  "darwin-x64": target("darwin-x64", "darwin", "x64", undefined, ["macos-sdk"], true, { runner: "macos-15-intel" }),
  "linux-x64": target("linux-x64", "linux", "x64", "gnu", ["glibc-sysroot"], true, { runner: "ubuntu-24.04" }),
  "linux-arm64": target("linux-arm64", "linux", "arm64", "gnu", ["glibc-sysroot"], true, {
    runner: "ubuntu-24.04-arm",
  }),
  "linux-x64-musl": target("linux-x64-musl", "linux", "x64", "musl", ["musl-sysroot"], false, {
    runner: "ubuntu-24.04",
    container: alpine,
  }),
  "linux-arm64-musl": target("linux-arm64-musl", "linux", "arm64", "musl", ["musl-sysroot"], false, {
    runner: "ubuntu-24.04-arm",
    container: alpine,
  }),
  "windows-x64": target("windows-x64", "windows", "x64", undefined, ["windows-sysroot"], true, {
    runner: "windows-2025",
  }),
  "windows-arm64": target("windows-arm64", "windows", "arm64", undefined, ["windows-sysroot"], true, {
    runner: "windows-11-arm",
  }),
};

function target(
  name: TargetName,
  os: Target["os"],
  arch: Target["arch"],
  abi: Target["abi"],
  sysroots: readonly string[],
  release: boolean,
  smoke: Target["smoke"],
): Target {
  const buildArch = arch === "arm64" ? "aarch64" : "x64";
  const triplet = `bun-${os}-${buildArch}${abi === "musl" ? "-musl" : ""}`;
  const exe = os === "windows" ? "bun.exe" : "bun";
  return { name, os, arch, buildArch, abi, triplet, exe, sysroots, release, smoke };
}

export function releaseTargets(windowsSigned = false): TargetName[] {
  return (Object.keys(targets) as TargetName[]).filter(
    name => targets[name].release && (targets[name].os !== "windows" || windowsSigned),
  );
}

function validateReleaseTargets(names: readonly TargetName[], windowsSigned: boolean): void {
  if (!windowsSigned && names.some(name => targets[name].os === "windows"))
    throw new Error("Windows publication requires --windows-signed");
  const required = releaseTargets(windowsSigned);
  if (required.some(name => !names.includes(name)))
    throw new Error(`a published release has every release target: ${required.join(", ")}`);
}

export function planTargets(list = "", publish = false, windowsSigned = false): TargetName[] {
  // Dry runs retain both Windows architectures without needing signing credentials.
  const built = list.trim() ? parseTargets(list) : releaseTargets(!publish || windowsSigned);
  if (publish) validateReleaseTargets(built, windowsSigned);
  return built;
}

/** The workflow's matrix entries. Darwin executables are smoke-tested from the signing job's artifact. */
export function matrix(names: readonly TargetName[], publish = false) {
  return names.map(name => {
    const t = targets[name];
    return {
      target: name,
      triplet: t.triplet,
      runner: t.smoke.runner,
      container: t.smoke.container ?? "",
      artifact:
        t.os === "windows"
          ? publish
            ? "signed-windows"
            : "test-only-windows"
          : `${t.os === "darwin" ? "signed" : "build"}-${name}`,
    };
  });
}

export function parseTargets(list: string): TargetName[] {
  const names = list
    .split(/[\s,]+/)
    .map(s => s.trim())
    .filter(Boolean);
  for (const name of names) {
    if (!(name in targets)) throw new Error(`unknown target ${name}; known: ${Object.keys(targets).join(", ")}`);
  }
  return [...new Set(names)] as TargetName[];
}

// ───────────────────────────────────────────────────────────────────── tags

/**
 * `openclaw-v<bun version>-<commit date>-<bun commit>-webkit-<webkit revision>[-r<n>]`, e.g.
 * `openclaw-v1.4.3-20260925-9e3414b3f7-webkit-35e8970dfd`. The date is the commit's committer date in UTC, so tags of
 * later commits sort later; `-r<n>` rebuilds a commit that was already released.
 */
export const tagPattern =
  /^openclaw-v(?<version>\d+\.\d+\.\d+)-(?<date>\d{8})-(?<commit>[0-9a-f]{10})-webkit-(?<webkit>[0-9a-f]{8,12})(?:-r(?<rebuild>[2-9]|[1-9]\d+))?$/;

export interface TagParts {
  version: string;
  date: string;
  commit: string;
  webkit: string;
  rebuild?: number | undefined;
}

export function parseTag(tag: string): TagParts {
  const match = tagPattern.exec(tag);
  if (!match?.groups) {
    throw new Error(
      `${tag} is not a release tag: expected openclaw-v<version>-<YYYYMMDD>-<10 hex commit>-webkit-<webkit revision>[-r<n>]`,
    );
  }
  const { version, date, commit, webkit, rebuild } = match.groups as {
    version: string;
    date: string;
    commit: string;
    webkit: string;
    rebuild?: string;
  };
  return { version, date, commit, webkit, ...(rebuild ? { rebuild: Number(rebuild) } : {}) };
}

export function formatTag(parts: TagParts): string {
  const rebuild = parts.rebuild && parts.rebuild > 1 ? `-r${parts.rebuild}` : "";
  return `openclaw-v${parts.version}-${parts.date}-${parts.commit.slice(0, 10)}-webkit-${webkitTagPart(parts.webkit)}${rebuild}`;
}

/**
 * The WebKit part of a tag. `WEBKIT_VERSION` is a 40-hex commit of oven-sh/WebKit, or an
 * `autobuild-preview-pr-<n>-<8 hex>` tag whose trailing hex is the previewed commit.
 */
export function webkitTagPart(webkitVersion: string): string {
  const hex = /([0-9a-f]{8,40})$/.exec(webkitVersion)?.[1];
  if (!hex) throw new Error(`cannot derive a WebKit revision from WEBKIT_VERSION ${webkitVersion}`);
  return hex.slice(0, 10);
}

/** Immutable OpenClaw release containing the pinned engine artifacts. */
export function webkitReleaseTag(webkitVersion: string): string {
  return webkitVersion.startsWith("autobuild-") ? webkitVersion : `autobuild-${webkitVersion}`;
}

// ────────────────────────────────────────────────────────────── the source

export interface SourceFacts {
  commit: string;
  /** Committer date of the commit, UTC, YYYYMMDD. */
  date: string;
  version: string;
  webkitVersion: string;
}

export function sourceFacts(source: string, rev = "HEAD"): SourceFacts {
  const commit = git(source, "rev-parse", "--verify", `${rev}^{commit}`);
  const epoch = Number(git(source, "log", "-1", "--format=%ct", commit));
  const date = new Date(epoch * 1000).toISOString().slice(0, 10).replaceAll("-", "");
  const pkg = JSON.parse(git(source, "show", `${commit}:package.json`)) as { version: string };
  const webkitVersion = parseWebkitVersion(git(source, "show", `${commit}:scripts/build/deps/webkit-artifacts.json`));
  return { commit, date, version: pkg.version, webkitVersion };
}

export function parseWebkitVersion(manifestJson: string): string {
  const { version } = JSON.parse(manifestJson);
  if (typeof version !== "string" || !/^[a-f0-9]{40}$/.test(version))
    throw new Error("scripts/build/deps/webkit-artifacts.json must pin a full WebKit commit SHA");
  return version;
}

export function tagFor(facts: SourceFacts, rebuild?: number): string {
  return formatTag({
    version: facts.version,
    date: facts.date,
    commit: facts.commit,
    webkit: facts.webkitVersion,
    rebuild,
  });
}

/** Every way a tag can disagree with the commit it points at. */
export function tagMismatches(tag: string, facts: SourceFacts): string[] {
  const parts = parseTag(tag);
  const problems: string[] = [];
  if (!facts.commit.startsWith(parts.commit))
    problems.push(`tag names commit ${parts.commit}, points at ${facts.commit}`);
  if (parts.version !== facts.version)
    problems.push(`tag names version ${parts.version}, package.json has ${facts.version}`);
  if (parts.date !== facts.date) problems.push(`tag names date ${parts.date}, the commit is dated ${facts.date}`);
  if (parts.webkit !== webkitTagPart(facts.webkitVersion)) {
    problems.push(
      `tag names WebKit ${parts.webkit}, scripts/build/deps/webkit-artifacts.json pins ${facts.webkitVersion}`,
    );
  }
  return problems;
}

// ───────────────────────────────────────────────────────────── provisioning

/** The upstream build image every target is cross-compiled on (.buildkite/ci.ts buildHostPlatform). */
const buildImageKey = "linux-aarch64-debian";

/** Sections of its bootstrap.sh every build needs. The rest set up a Buildkite agent, services and caches. */
const commonSections = ["packages", "agent-account", "nodejs", "bun", "bun-ninja", "cmake", "llvm", "rust"];

export function sectionsFor(names: readonly TargetName[]): string[] {
  const extra = new Set(names.flatMap(name => targets[name].sysroots));
  return [...commonSections, ...extra];
}

/** Splits a generated bootstrap.sh at its `# ---- <tool>` banners. */
export function splitBootstrap(script: string): { header: string; sections: Map<string, string> } {
  const parts = script.split(/^(?=# ---- )/m);
  const header = parts.shift() ?? "";
  const sections = new Map<string, string>();
  for (const part of parts) {
    const name = /^# ---- (\S+)/.exec(part)![1]!;
    sections.set(name, part);
  }
  return { header, sections };
}

export function provisionScript(bootstrap: string, wanted: readonly string[]): string {
  const { header, sections } = splitBootstrap(bootstrap);
  const missing = wanted.filter(name => !sections.has(name));
  if (missing.length) {
    throw new Error(
      `the ${buildImageKey} bootstrap has no section ${missing.join(", ")}; scripts/build/ci-images/spec.ts changed, update sectionsFor()`,
    );
  }
  // Kept in the bootstrap's order, which is the order its tools depend on each other.
  const kept = [...sections].filter(([name]) => wanted.includes(name)).map(([, body]) => body);
  return [header, ...kept].join("");
}

/**
 * Generates the upstream build image's bake directory in `source` and writes a provisioning script next to its
 * bootstrap.sh (which the macos-sdk section needs, for xmac.mjs). Returns the script's path.
 */
export function provision(source: string, names: readonly TargetName[]): string {
  const generated = run(["bun", join(source, "scripts/build/ci-images/spec.ts"), buildImageKey], { cwd: source });
  const directory = generated.trim().split(/\s+/)[1];
  if (!directory || !existsSync(join(directory, "bootstrap.sh"))) {
    throw new Error(`spec.ts did not generate ${buildImageKey}: ${generated}`);
  }
  const out = join(directory, "openclaw-provision.sh");
  writeFileSync(out, provisionScript(readFileSync(join(directory, "bootstrap.sh"), "utf8"), sectionsFor(names)));
  return out;
}

// ──────────────────────────────────────────────────────────────── building

export function buildArgs(t: Target, buildDir: string): string[] {
  return [
    "scripts/build.ts",
    "--profile=release",
    // Reproducibility flags of CI builds (path remapping) and fatal binary checks, without Buildkite's packaging.
    "--ci=on",
    // OpenClaw's explicit AOT trim API needs the table in the packaged compiler itself.
    ...(t.release && t.os !== "windows" ? ["--trimmable=on"] : []),
    `--os=${t.os}`,
    `--arch=${t.buildArch}`,
    ...(t.os === "linux" ? [`--abi=${t.abi}`] : []),
    `--build-dir=${buildDir}`,
    // The Windows x64 package needs Bun, not three concurrent LTO links with the engine test programs.
    ...(t.name === "windows-x64" ? ["--target=bun.exe"] : []),
  ];
}

/** Builds one target and packages `<triplet>.zip` and `<triplet>-profile.zip` into `out`. */
export function build(source: string, name: TargetName, out: string, mtime: number): void {
  const t = targets[name];
  const buildDir = join(source, "build", `openclaw-${name}`);
  const started = Date.now();
  run(["bun", ...buildArgs(t, buildDir)], { cwd: source, stdio: "inherit" });
  const minutes = ((Date.now() - started) / 60000).toFixed(1);
  console.log(`openclaw-release: ${name} built in ${minutes} min`);

  mkdirSync(out, { recursive: true });
  const stripped = join(buildDir, t.exe);
  const profile = join(buildDir, t.os === "windows" ? "bun-profile.exe" : "bun-profile");
  const debugInfo = [
    `${profile}.dSYM`,
    join(buildDir, "bun-profile.pdb"),
    join(buildDir, "bun-profile.linker-map"),
    join(buildDir, "features.json"),
  ].filter(existsSync);
  // Preserve byte attribution from this link instead of rebuilding to recover it later.
  if (name === "linux-x64")
    debugInfo.push(join(`${profile}.trim-work`, "sections.txt"), join(`${profile}.trim-work`, "retained.txt"));
  if (t.os === "windows") {
    // Windows release bytes are signed and verified on x64 before packaging or hashing.
    for (const [directory, files] of [
      [t.triplet, [stripped]],
      [`${t.triplet}-profile`, [profile, ...debugInfo]],
    ] as const) {
      mkdirSync(join(out, directory), { recursive: true });
      for (const file of files) cpSync(file, join(out, directory, basename(file)), { recursive: true });
    }
    return;
  }
  zip(join(out, `${t.triplet}.zip`), t.triplet, [stripped], mtime);
  zip(join(out, `${t.triplet}-profile.zip`), `${t.triplet}-profile`, [profile, ...debugInfo], mtime);
  writeFileSync(
    join(out, `${name}.build.json`),
    JSON.stringify({ target: name, buildMinutes: Number(minutes), host: hostDescription() }, null, 2) + "\n",
  );
}

function hostDescription(): string {
  const cpus = run(["nproc"], {}).trim();
  const mem = /MemTotal:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))?.[1];
  return `${process.platform}-${process.arch}, ${cpus} CPUs, ${mem ? Math.round(Number(mem) / 1048576) : "?"} GiB`;
}

/**
 * A zip whose one top-level directory is `dir`, like upstream's (scripts/build/ci.ts makeZip), and whose bytes depend
 * only on the files: entries are sorted, stamped with `mtime` (seconds since the epoch) and written in UTC, since zip
 * stores local time, and `-X` leaves out the owner and access-time fields.
 */
export function zip(path: string, dir: string, files: string[], mtime: number): void {
  const stage = mkdtempSync(join(tmpdir(), "openclaw-zip-"));
  try {
    mkdirSync(join(stage, dir));
    for (const file of files) run(["cp", "-RL", file, join(stage, dir, basename(file))], {});
    const entries: string[] = [];
    const walk = (entry: string) => {
      const full = join(stage, entry);
      const stat = lstatSync(full);
      if (stat.isDirectory()) for (const child of readdirSync(full)) walk(join(entry, child));
      if (!stat.isSymbolicLink()) utimesSync(full, mtime, mtime);
      entries.push(stat.isDirectory() ? `${entry}/` : entry);
    };
    walk(dir);
    entries.sort();
    rmSync(path, { force: true });
    run(["zip", "-X", "-q", "-y", resolve(path), ...entries], { cwd: stage, env: { ...process.env, TZ: "UTC" } });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

// ─────────────────────────────────────────────────────────────── smoke test

export const tlsQualificationFiles = [
  "test/js/bun/net/socket-retention.test.ts",
  "test/js/node/tls/node-tls-duplex-end-verify.test.ts",
  "test/js/node/tls/node-tls-duplex-close-throw-uaf.test.ts",
  "test/js/node/tls/node-tls-raw-end.test.ts",
  "test/js/node/tls/node-tls-wrapped-socket-close.test.ts",
  "test/js/node/http2/node-http2-upgrade.test.mts",
] as const;

const runtimeQualificationFiles = [
  "test/js/web/workers/structured-clone.test.ts",
  "test/js/web/structured-clone-shared-array-buffer.test.ts",
  "test/js/node/v8/v8-serdes-buffer.test.ts",
] as const;

export function validateTLSQualification(names: readonly TargetName[], publish = false, tag = ""): void {
  if (publish || tag) throw new Error("TLS qualification requires a dry run without a release tag");
  if (names.some(name => targets[name].abi === "musl")) {
    throw new Error("TLS qualification requires native runners; musl containers have no qualified Node.js reference");
  }
}

/** Checks the single-file report emitted by Bun, including declared skips. This is not a general XML reader. */
export function qualificationResult(xml: string): { passed: number; skipped: number } {
  const root = /^\s*(?:<\?xml[^?]*\?>\s*)?<testsuites\b([^>]*)>/.exec(xml);
  const count = (name: string) => {
    const value = root && new RegExp(`\\s${name}="(\\d+)"`).exec(root[1]!)?.[1];
    if (value === null || value === undefined) throw new Error(`qualification report is missing a valid ${name} count`);
    const result = Number(value);
    if (!Number.isSafeInteger(result)) throw new Error(`qualification report has an invalid ${name} count`);
    return result;
  };
  const tests = count("tests");
  const skipped = count("skipped");
  const failures = count("failures");
  if (!/<\/testsuites>\s*$/.test(xml) || (xml.match(/<testsuites\b/g) ?? []).length !== 1) {
    throw new Error("qualification report is incomplete or contains multiple runs");
  }
  if (tests !== (xml.match(/<testcase\b/g) ?? []).length || skipped !== (xml.match(/<skipped\b/g) ?? []).length) {
    throw new Error("qualification report counts do not match its test cases");
  }
  if (failures !== 0 || /\serrors="(?!0")/.test(root![1]!) || /<(?:failure|error)\b/.test(xml) || tests <= skipped) {
    throw new Error("qualification report must contain passing cases and no failures or errors");
  }
  return { passed: tests - skipped, skipped };
}

export function qualifyRuntime(
  exe: string,
  t: Target,
  source: string,
  reports: string,
  commit: string,
  webkit: string,
  tls: boolean,
): void {
  const facts = sourceFacts(source, "HEAD");
  if (facts.commit !== commit || facts.webkitVersion !== webkit) {
    throw new Error("qualification checkout does not match the artifact's source and WebKit commits");
  }
  if (tls) {
    validateTLSQualification([t.name]);
    const node = Bun.which("node");
    if (!node) throw new Error("TLS qualification requires Node.js 26.15.1 on PATH");
    const reference = JSON.parse(
      run(
        [
          node,
          "-e",
          `console.log(JSON.stringify({
    name: process.release.name, version: process.versions.node, bun: process.versions.bun ?? null,
    platform: process.platform, arch: process.arch, exe: process.execPath
  }))`,
        ],
        {},
      ),
    );
    if (
      reference.name !== "node" ||
      reference.version !== "26.15.1" ||
      reference.bun !== null ||
      reference.platform !== (t.os === "windows" ? "win32" : t.os) ||
      reference.arch !== t.arch ||
      realpathSync(reference.exe) !== realpathSync(node)
    ) {
      throw new Error(
        "TLS qualification requires genuine Node.js 26.15.1 for the artifact's platform and architecture",
      );
    }
  }
  mkdirSync(reports, { recursive: true });
  for (const file of [...runtimeQualificationFiles, ...(tls ? tlsQualificationFiles : [])]) {
    const report = join(reports, `${basename(file)}.xml`);
    // A failed invocation must never reuse a report from an earlier attempt.
    rmSync(report, { force: true });
    // Match runner.node.ts's native budget for the 1.5 GiB clone cases. A timeout also kills the shared clone child.
    const timeout = file === "test/js/web/workers/structured-clone.test.ts" ? ["--timeout=90000"] : [];
    run([exe, "test", file, ...timeout, "--reporter=junit", `--reporter-outfile=${report}`], {
      cwd: source,
      stdio: "inherit",
    });
    console.log(`${file}: ${JSON.stringify(qualificationResult(readFileSync(report, "utf8")))}`);
  }
}

/** Exercise the explicit compile contract used by OpenClaw's experimental Linux/macOS AOT builder. */
export function qualifyCompiledRuntime(
  exe: string,
  name: TargetName,
  scratch: string,
  reports: string,
  commit: string,
  webkit: string,
): void {
  const target = targets[name];
  mkdirSync(scratch, { recursive: true });
  mkdirSync(reports, { recursive: true });
  const steps: Record<string, unknown>[] = [];
  const summary = { passed: false, target: name, commit, webkit, steps };
  const report = join(reports, "compiled-runtime.json");
  const save = () => writeFileSync(report, JSON.stringify(summary, null, 2) + "\n");
  save();
  const env = { ...process.env, BUN_OPTIONS: undefined, NODE_OPTIONS: undefined, BUN_BE_BUN: undefined };
  const step = (name: string, command: string[], expected?: string, external = false) => {
    const result = spawnSync(command[0]!, command.slice(1), {
      encoding: "utf8",
      env: { ...env, ...(external ? { BUN_BE_BUN: "1" } : {}) },
      timeout: 120_000,
      maxBuffer: 1 << 20,
    });
    steps.push({
      name,
      command,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.status,
      signal: result.signal,
      error: result.error?.message,
    });
    save();
    if (
      result.error ||
      result.signal ||
      result.status !== 0 ||
      (expected !== undefined && (result.stdout !== expected || result.stderr !== ""))
    )
      throw new Error(`${name} failed; see ${report}`);
    return result.stdout;
  };
  const facts = JSON.parse(
    step("identity", [
      exe,
      "--no-env-file",
      "-e",
      "console.log(JSON.stringify({revision:Bun.revision,webkit:process.versions.webkit,platform:process.platform,arch:process.arch}))",
    ]),
  );
  if (
    facts.revision !== commit ||
    facts.webkit !== webkit ||
    facts.platform !== target.os ||
    facts.arch !== target.arch
  )
    throw new Error(`Compiled-runtime probe requires the admitted native ${name} executable`);
  const entry = join(scratch, "hello.mjs");
  const driver = join(scratch, "compile.mjs");
  const external = join(scratch, "external.mjs");
  writeFileSync(entry, 'console.log("openclaw compiled runtime");');
  writeFileSync(external, 'import { basename } from "node:path"; console.log(basename(import.meta.filename));');
  writeFileSync(
    driver,
    `
    const result = await Bun.build({
      entrypoints: [process.argv[2]],
      compile: { outfile: process.argv[3], aot: true, allowCodeFromDisk: true, ...JSON.parse(process.argv[4]) },
    });
    for (const log of result.logs) console.error(log);
    if (!result.success) process.exit(1);
  `,
  );
  for (const [name, options] of [
    ["aot", {}],
    ["trim", { trim: true }],
    ["run", { trim: { allow: ["run"] } }],
  ] as const) {
    const output = join(scratch, name);
    step(`compile-${name}`, [exe, "--no-env-file", driver, entry, output, JSON.stringify(options)]);
    step(`execute-${name}`, [output], "openclaw compiled runtime\n");
    if (name === "run") step("external-run", [output, "run", external], "external.mjs\n", true);
  }
  summary.passed = true;
  save();
}

/** Runs the binary of `zipPath` on this machine and checks it is the build the release says it is. */
export function smoke(
  zipPath: string,
  name: TargetName,
  commit: string,
  webkitVersion: string,
  qualification: { source: string; reports: string; tls?: boolean },
): void {
  const t = targets[name];
  const dir = mkdtempSync(join(tmpdir(), "openclaw-smoke-"));
  try {
    if (process.platform === "win32") {
      const script = join(import.meta.dir, "extract-windows.ps1");
      run(["pwsh", "-NoProfile", "-File", script, zipPath, dir], {});
    } else {
      run(["unzip", "-q", zipPath, "-d", dir], {});
    }
    const exe = join(dir, t.triplet, t.exe);
    const facts = JSON.parse(
      run(
        [
          exe,
          "-e",
          // Without a working JIT (a hardened-runtime signature lacking allow-jit, say) JSC falls back to the
          // interpreter and still computes the right sum; numberOfDFGCompiles then reports 1000000, JSC's "no
          // JIT" answer. The sum of 7i for i < 1e5, mod 1000003, is 545003.
          `const { numberOfDFGCompiles } = require("bun:jsc");
           const { Database } = require("bun:sqlite");
           const db = new Database(":memory:");
           const sqlite = db.query("SELECT 42 AS answer").get().answer; db.close();
           function f(n) { let s = 0; for (let i = 0; i < n; i++) s = (s + i * 7) % 1000003; return s; }
           let sum = 0;
           for (let round = 0; round < 50 && !(numberOfDFGCompiles(f) > 0); round++)
             for (let k = 0; k < 200; k++) sum = f(1e5);
           console.log(JSON.stringify({ revision: Bun.revision, version: Bun.version, webkit: process.versions.webkit,
             platform: process.platform, arch: process.arch, sqlite, sum: f(1e5), dfg: numberOfDFGCompiles(f) }))`,
        ],
        {},
      ),
    ) as {
      revision: string;
      version: string;
      webkit: string;
      platform: string;
      arch: string;
      sum: number;
      dfg: number;
      sqlite: number;
    };
    const problems: string[] = [];
    if (facts.revision !== commit) problems.push(`Bun.revision is ${facts.revision}, expected ${commit}`);
    if (facts.webkit !== webkitVersion)
      problems.push(`process.versions.webkit is ${facts.webkit}, expected ${webkitVersion}`);
    const platform = t.os === "windows" ? "win32" : t.os;
    if (facts.platform !== platform || facts.arch !== t.arch) {
      problems.push(`runs as ${facts.platform}-${facts.arch}, expected ${platform}-${t.arch}`);
    }
    if (facts.sum !== 545003) problems.push(`the loop computed ${facts.sum}`);
    if (facts.sqlite !== 42) problems.push(`SQLite probe returned ${facts.sqlite}`);
    if (!(facts.dfg > 0 && facts.dfg < 1000000))
      problems.push(`the DFG JIT did not compile (numberOfDFGCompiles: ${facts.dfg})`);
    if (problems.length) throw new Error(`${name} smoke test failed:\n  ${problems.join("\n  ")}`);
    console.log(`${name}: ${run([exe, "--revision"], {}).trim()}, WebKit ${facts.webkit}, DFG compiles: ${facts.dfg}`);
    if (t.release && t.os !== "windows")
      qualifyCompiledRuntime(exe, name, join(dir, "compiled-runtime"), qualification.reports, commit, webkitVersion);
    qualifyRuntime(
      exe,
      t,
      qualification.source,
      qualification.reports,
      commit,
      webkitVersion,
      qualification.tls ?? false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ──────────────────────────────────────────────────────────────── manifest

export interface Signing {
  /**
   * `developer-id`: a Developer ID and the hardened runtime. Otherwise what the link leaves: an ad-hoc signature
   * with the entitlements on arm64 (`adhoc`), none on x64 (`none`), which upstream ships unsigned too.
   */
  kind: "developer-id" | "adhoc" | "none";
  identity?: string;
  teamId?: string;
  notarized: boolean;
  notarySubmissionId?: string;
}

export interface ManifestInput {
  tag: string;
  repository: string;
  facts: SourceFacts;
  revisionString?: string | undefined;
  workflowRun?: string | undefined;
  dist: string;
  /** TargetName → signing record (darwin only). Defaults to the linker's ad-hoc signature on darwin. */
  signing: Partial<Record<TargetName, Signing>>;
  windowsSigning?: Partial<Record<TargetName, WindowsSigning>>;
  publish?: boolean;
  windowsSigned?: boolean;
}

export const windowsSignerSubject = "CN=OpenClaw Foundation, O=OpenClaw Foundation, L=Mill Valley, S=California, C=US";

export interface WindowsSigning {
  authenticodeSigned: boolean;
  signerSubject?: string;
  executableSha256: string;
  profileExecutableSha256: string;
  archiveSha256: string;
  profileArchiveSha256: string;
}

function windowsSigning(
  input: ManifestInput,
  name: TargetName,
  archive: string,
  executableSha256: string,
  profile: string,
) {
  const record = input.windowsSigning?.[name];
  if (input.publish && record?.authenticodeSigned !== true)
    throw new Error(`${name}: release requires Authenticode signing`);
  if (record?.authenticodeSigned === true) {
    if (record.signerSubject !== windowsSignerSubject)
      throw new Error(`${name}: unexpected Authenticode signer subject`);
    const t = targets[name];
    if (
      record.executableSha256 !== executableSha256 ||
      record.archiveSha256 !== sha256File(archive) ||
      record.profileArchiveSha256 !== sha256File(profile) ||
      record.profileExecutableSha256 !== extractedDigest(profile, `${t.triplet}-profile/bun-profile.exe`).sha256
    ) {
      throw new Error(`${name}: Authenticode receipt does not match packaged bytes`);
    }
    return { authenticodeSigned: true, signerSubject: record.signerSubject, testOnly: false };
  }
  return { authenticodeSigned: false, testOnly: true };
}

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * The machine-readable description of a release: one entry per target with its archive's URL, size and SHA-256, the
 * SHA-256 of the executable inside it, and how it is signed. Packagers pin `assets[].sha256` (the download) and
 * `assets[].executable.sha256` (what they embed).
 */
export function manifest(input: ManifestInput) {
  const { tag, repository, facts, dist } = input;
  const download = `https://github.com/${repository}/releases/download/${tag}`;
  const names = (Object.keys(targets) as TargetName[]).filter(name =>
    existsSync(join(dist, `${targets[name].triplet}.zip`)),
  );
  if (!names.length) throw new Error(`no release zips in ${dist}`);
  if (input.publish) {
    // The workflow uploads every zip, including profile archives without a primary archive.
    if (!input.windowsSigned && readdirSync(dist).some(file => /^bun-windows-.*\.zip$/.test(file)))
      throw new Error("Windows publication requires --windows-signed");
    validateReleaseTargets(names, input.windowsSigned ?? false);
  }
  const assets = names.map(name => {
    const t = targets[name];
    const archive = join(dist, `${t.triplet}.zip`);
    const executable = extractedDigest(archive, `${t.triplet}/${t.exe}`);
    const profile = join(dist, `${t.triplet}-profile.zip`);
    return {
      target: name,
      os: t.os,
      arch: t.arch,
      ...(t.abi ? { libc: t.abi === "gnu" ? "glibc" : "musl" } : {}),
      minimum: minimumFor(t),
      name: basename(archive),
      url: `${download}/${basename(archive)}`,
      size: statSync(archive).size,
      sha256: sha256File(archive),
      executable: {
        path: `${t.triplet}/${t.exe}`,
        ...executable,
        ...(t.os === "windows" ? windowsSigning(input, name, archive, executable.sha256, profile) : {}),
      },
      ...(existsSync(profile)
        ? {
            debugSymbols: {
              name: basename(profile),
              url: `${download}/${basename(profile)}`,
              size: statSync(profile).size,
              sha256: sha256File(profile),
            },
          }
        : {}),
      ...(t.os === "darwin"
        ? {
            signing:
              input.signing[name] ??
              ({ kind: t.arch === "arm64" ? "adhoc" : "none", notarized: false } satisfies Signing),
          }
        : {}),
    };
  });
  return {
    schemaVersion: 1,
    tag,
    repository,
    release: `https://github.com/${repository}/releases/tag/${tag}`,
    bun: {
      version: facts.version,
      commit: facts.commit,
      commitDate: facts.date,
      // What `bun --revision` prints; Bun.revision is `commit`.
      ...(input.revisionString ? { revision: input.revisionString } : {}),
    },
    webkit: {
      // process.versions.webkit of every executable in this release.
      version: facts.webkitVersion,
      repository: "openclaw/WebKit",
      prebuilt: `https://github.com/openclaw/WebKit/releases/tag/${webkitReleaseTag(facts.webkitVersion)}`,
    },
    ...(input.workflowRun ? { workflowRun: input.workflowRun } : {}),
    assets,
  };
}

function minimumFor(t: Target): string {
  if (t.os === "darwin") return "macOS 13.0";
  if (t.os === "windows") return t.arch === "arm64" ? "Windows 11 ARM64" : "Windows 10 1809";
  const cpu = t.arch === "x64" ? "x86-64 with SSE4.2 (Nehalem)" : "ARMv8.0-A";
  return t.abi === "musl" ? `musl libc with libstdc++ and libgcc, ${cpu}` : `glibc 2.17, ${cpu}`;
}

function extractedDigest(archive: string, member: string): { size: number; sha256: string } {
  const dir = mkdtempSync(join(tmpdir(), "openclaw-manifest-"));
  try {
    run(["unzip", "-q", archive, member, "-d", dir], {});
    const path = join(dir, member);
    return { size: statSync(path).size, sha256: sha256File(path) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `<sha256>  <name>` for every file of the release, as `sha256sum -c` reads it. */
export function checksums(files: readonly string[]): string {
  return (
    files
      .map(path => `${sha256File(path)}  ${basename(path)}`)
      .sort((a, b) => a.slice(66).localeCompare(b.slice(66)))
      .join("\n") + "\n"
  );
}

export function releaseNotes(m: ReturnType<typeof manifest>): string {
  const rows = m.assets.map(a => {
    const signing =
      a.os === "windows"
        ? ` ${a.executable.authenticodeSigned ? `Authenticode (${a.executable.signerSubject})` : "unsigned, test-only"} |`
        : a.signing
          ? ` ${a.signing.kind}${a.signing.notarized ? ", notarized" : ""} |`
          : " — |";
    return `| \`${a.target}\` | \`${a.name}\` | ${a.size.toLocaleString("en-US")} | \`${a.sha256}\` |${signing}`;
  });
  const unsigned = m.assets.filter(a => a.signing && a.signing.kind !== "developer-id").map(a => `\`${a.target}\``);
  return [
    `OpenClaw Bun fork build of [\`${m.bun.commit}\`](https://github.com/${m.repository}/commit/${m.bun.commit}) (Bun ${m.bun.version}${m.bun.revision ? `, \`bun --revision\` ${m.bun.revision}` : ""}), linked against the checksum-pinned openclaw/WebKit prebuilt [\`${m.webkit.version}\`](${m.webkit.prebuilt}).`,
    "",
    "Pin assets by `manifest.json` (`assets[].sha256` for the archive, `assets[].executable.sha256` for the binary inside it). `SHA256SUMS` lists every file of the release. Build provenance: `gh attestation verify <file> -R " +
      m.repository +
      "`.",
    "",
    "| Target | Archive | Bytes | SHA-256 | Signature |",
    "| --- | --- | ---: | --- | --- |",
    ...rows,
    "",
    ...(unsigned.length
      ? [
          `${unsigned.join(" and ")} ${unsigned.length > 1 ? "are" : "is"} not signed with a Developer ID or notarized. arm64 carries the linker's ad-hoc signature, x64 none, as upstream links them. An app that embeds them re-signs them; macOS refuses them when a browser downloaded them.`,
          "",
        ]
      : []),
    ...(m.workflowRun ? [`Built by ${m.workflowRun}.`, ""] : []),
  ].join("\n");
}

// ───────────────────────────────────────────────────────────────── helpers

function git(cwd: string, ...args: string[]): string {
  return run(["git", ...args], { cwd }).trim();
}

function run(argv: string[], options: Omit<SpawnSyncOptions, "encoding">): string {
  const result = spawnSync(argv[0]!, argv.slice(1), { maxBuffer: 1 << 28, ...options, encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = options.stdio === "inherit" ? "" : `\n${result.stderr ?? ""}${result.stdout ?? ""}`;
    throw new Error(`${argv.join(" ")} exited with ${result.status ?? result.signal}${detail}`);
  }
  return result.stdout ?? "";
}

function output(name: string, value: string): void {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  console.log(`${name}=${value}`);
}

// ────────────────────────────────────────────────────────────────────── CLI

function isAncestor(source: string, commit: string, ref: string): boolean {
  return spawnSync("git", ["merge-base", "--is-ancestor", commit, ref], { cwd: source }).status === 0;
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      source: { type: "string", default: "." },
      commit: { type: "string" },
      rebuild: { type: "string" },
      tag: { type: "string" },
      publish: { type: "boolean", default: false },
      "qualify-tls": { type: "boolean", default: false },
      "windows-signed": { type: "boolean", default: false },
      main: { type: "string", default: "origin/main" },
      target: { type: "string", multiple: true },
      targets: { type: "string" },
      out: { type: "string" },
      zip: { type: "string" },
      webkit: { type: "string" },
      dist: { type: "string" },
      repository: { type: "string", default: process.env.GITHUB_REPOSITORY ?? "openclaw/bun" },
      "workflow-run": { type: "string" },
      revision: { type: "string" },
    },
  });
  const source = resolve(values.source!);
  if (values["qualify-tls"] && command !== "plan" && command !== "smoke") {
    throw new Error("--qualify-tls is supported only by plan and smoke");
  }
  const names = (): TargetName[] => {
    const list = [...(values.target ?? []), ...(values.targets ? [values.targets] : [])].join(",");
    const parsed = parseTargets(list);
    if (!parsed.length) throw new Error("name at least one --target");
    return parsed;
  };

  switch (command) {
    case "tag": {
      const facts = sourceFacts(source, values.commit ?? "HEAD");
      console.log(tagFor(facts, values.rebuild ? Number(values.rebuild) : undefined));
      return;
    }
    case "plan": {
      // A tag is verified against its commit; without one the checkout is built as a dry run.
      const tag = values.tag || undefined;
      const facts = sourceFacts(source, tag ? `refs/tags/${tag}` : "HEAD");
      if (tag) {
        const problems = tagMismatches(tag, facts);
        if (problems.length) throw new Error(`${tag} does not describe its commit:\n  ${problems.join("\n  ")}`);
      }
      if (values.publish) {
        if (!tag) throw new Error("publishing needs a release tag");
        if (!isAncestor(source, facts.commit, values.main!)) {
          throw new Error(`${facts.commit} is not on ${values.main}; only commits of the fork's main are released`);
        }
      }
      const built = planTargets(values.targets, values.publish, values["windows-signed"]);
      if (values["qualify-tls"]) validateTLSQualification(built, values.publish, tag);
      output("matrix", JSON.stringify(matrix(built, values.publish)));
      output("darwin", String(built.some(name => targets[name].os === "darwin")));
      output("windows", String(built.some(name => targets[name].os === "windows")));
      output(
        "windows-matrix",
        JSON.stringify(
          matrix(
            built.filter(name => targets[name].os === "windows"),
            values.publish,
          ),
        ),
      );
      output("mtime", git(source, "log", "-1", "--format=%ct", facts.commit));
      output("commit", facts.commit);
      output("tag", tag ?? tagFor(facts));
      output("version", facts.version);
      output("webkit", facts.webkitVersion);
      output("publish", String(values.publish));
      output("qualify-tls", String(values["qualify-tls"]));
      output("windows-signed", String(values["windows-signed"]));
      return;
    }
    case "provision": {
      console.log(provision(source, names()));
      return;
    }
    case "build": {
      const name = names()[0]!;
      build(source, name, resolve(values.out ?? "dist"), Number(git(source, "log", "-1", "--format=%ct", "HEAD")));
      return;
    }
    case "smoke": {
      const name = names()[0]!;
      if (values["qualify-tls"]) validateTLSQualification([name], values.publish, values.tag);
      smoke(resolve(values.zip!), name, values.commit!, values.webkit!, {
        source,
        reports: resolve(values.out ?? "qualification-results"),
        tls: values["qualify-tls"],
      });
      return;
    }
    case "manifest": {
      const tag = values.tag!;
      const dist = resolve(values.dist!);
      const out = resolve(values.out ?? dist);
      const facts = sourceFacts(source, values.commit ?? "HEAD");
      const signing: ManifestInput["signing"] = {};
      const windowsSigning: NonNullable<ManifestInput["windowsSigning"]> = {};
      for (const file of readdirSync(dist).filter(f => f.endsWith(".signing.json"))) {
        const name = file.slice(0, -".signing.json".length) as TargetName;
        const records = targets[name]?.os === "windows" ? windowsSigning : signing;
        records[name] = JSON.parse(readFileSync(join(dist, file), "utf8"));
      }
      const m = manifest({
        tag,
        repository: values.repository!,
        facts,
        revisionString: values.revision,
        workflowRun: values["workflow-run"],
        dist,
        signing,
        windowsSigning,
        publish: values.publish,
        windowsSigned: values["windows-signed"],
      });
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "manifest.json"), JSON.stringify(m, null, 2) + "\n");
      const released = readdirSync(dist)
        .filter(f => f.endsWith(".zip"))
        .map(f => join(dist, f));
      writeFileSync(join(out, "SHA256SUMS"), checksums([...released, join(out, "manifest.json")]));
      writeFileSync(join(out, "release-notes.md"), releaseNotes(m));
      console.log(readFileSync(join(out, "SHA256SUMS"), "utf8"));
      return;
    }
    default:
      throw new Error(`unknown command ${command ?? "(none)"}; see the header of ${import.meta.path}`);
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`openclaw-release: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}
