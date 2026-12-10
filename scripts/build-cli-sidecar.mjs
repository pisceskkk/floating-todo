import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliManifest = path.join(rootDir, "crates", "cli", "Cargo.toml");
const binariesDir = path.join(rootDir, "src-tauri", "binaries");

function detectHostTriple() {
  const out = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
  const line = out.split(/\r?\n/).find((l) => l.startsWith("host:"));
  if (!line) throw new Error("Unable to detect rustc host target triple");
  return line.slice("host:".length).trim();
}

const args = process.argv.slice(2);
const debugMode =
  args.includes("--debug") ||
  process.env.TAURI_ENV_DEBUG === "true" ||
  process.env.TAURI_ENV_DEBUG === "1";

const targetFlagIdx = args.indexOf("--target");
const targetTriple =
  (targetFlagIdx >= 0 ? args[targetFlagIdx + 1] : null) ||
  process.env.TAURI_ENV_TARGET_TRIPLE ||
  process.env.CARGO_BUILD_TARGET ||
  detectHostTriple();

const isWindowsTarget = targetTriple.includes("windows");
const exeExt = isWindowsTarget ? ".exe" : "";

const cargoArgs = ["build", "--manifest-path", cliManifest];
if (!debugMode) cargoArgs.push("--release");
if (targetTriple && targetTriple !== detectHostTriple()) {
  cargoArgs.push("--target", targetTriple);
}

console.log(`[cli-sidecar] Building floating-todo-cli for ${targetTriple} (${debugMode ? "debug" : "release"})...`);
execFileSync("cargo", cargoArgs, { stdio: "inherit", cwd: rootDir });

const profileDir = debugMode ? "debug" : "release";
const builtBinary =
  targetTriple !== detectHostTriple()
    ? path.join(rootDir, "crates", "cli", "target", targetTriple, profileDir, `floating-todo-cli${exeExt}`)
    : path.join(rootDir, "crates", "cli", "target", profileDir, `floating-todo-cli${exeExt}`);

if (!fs.existsSync(builtBinary)) {
  throw new Error(`Built CLI binary not found at ${builtBinary}`);
}

fs.mkdirSync(binariesDir, { recursive: true });
const dest = path.join(binariesDir, `floating-todo-cli-${targetTriple}${exeExt}`);
fs.copyFileSync(builtBinary, dest);
if (!isWindowsTarget) {
  fs.chmodSync(dest, 0o755);
}
console.log(`[cli-sidecar] Staged sidecar -> ${dest}`);
