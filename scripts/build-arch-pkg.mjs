import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const skipBuild = args.has("--skip-build");
const shouldInstall = args.has("--install");

function run(cmd, cmdArgs, opts = {}) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd: rootDir,
    stdio: "inherit",
    ...opts,
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function getLinuxTriple() {
  if (process.arch === "x64") return "x86_64-unknown-linux-gnu";
  if (process.arch === "arm64") return "aarch64-unknown-linux-gnu";
  throw new Error(`Unsupported Linux architecture: ${process.arch}`);
}

const pkgJson = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf-8"));
const version = String(pkgJson.version || "0.8.6");
const triple = getLinuxTriple();

if (!skipBuild) {
  console.log(`[arch] Building Blombrain v${version} release binaries and assets...`);
  run("npm", ["run", "build:frontend"]);
  run("npm", ["run", "build:backend"]);
  run("npm", ["run", "build:sidecar"]);
  run("cargo", ["build", "--release"], {
    cwd: path.join(rootDir, "src-tauri"),
  });
}

const mainBin = path.join(rootDir, "src-tauri", "target", "release", "blombrain");
const sidecarBin = path.join(rootDir, "src-tauri", "binaries", `blombrain-backend-${triple}`);
const resourcesDir = path.join(rootDir, "src-tauri", "resources");
const iconsDir = path.join(rootDir, "src-tauri", "icons");
const desktopSrc = path.join(rootDir, "packaging", "arch", "blombrain.desktop");
const pkgbuildSrc = path.join(rootDir, "packaging", "arch", "PKGBUILD");

for (const reqPath of [mainBin, sidecarBin, path.join(resourcesDir, "frontend", "index.html"), path.join(resourcesDir, "native", "better_sqlite3.node")]) {
  if (!fs.existsSync(reqPath)) {
    console.error(`[arch] Missing required build artifact: ${reqPath}`);
    console.error(`[arch] Run 'npm run build:arch' without --skip-build first.`);
    process.exit(1);
  }
}

const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), "blombrain-arch-pkg-"));
const stageDir = path.join(tmpWork, "stage");
const outDir = path.join(rootDir, "src-tauri", "target", "release", "bundle", "arch");
fs.mkdirSync(outDir, { recursive: true });

try {
  fs.mkdirSync(path.join(stageDir, "usr", "bin"), { recursive: true });
  fs.mkdirSync(path.join(stageDir, "usr", "lib", "Blombrain", "resources"), { recursive: true });
  fs.mkdirSync(path.join(stageDir, "usr", "share", "applications"), { recursive: true });
  fs.mkdirSync(path.join(stageDir, "usr", "share", "pixmaps"), { recursive: true });

  fs.copyFileSync(mainBin, path.join(stageDir, "usr", "bin", "blombrain"));
  fs.chmodSync(path.join(stageDir, "usr", "bin", "blombrain"), 0o755);

  fs.copyFileSync(sidecarBin, path.join(stageDir, "usr", "bin", "blombrain-backend"));
  fs.chmodSync(path.join(stageDir, "usr", "bin", "blombrain-backend"), 0o755);

  fs.cpSync(resourcesDir, path.join(stageDir, "usr", "lib", "Blombrain", "resources"), {
    recursive: true,
  });

  fs.copyFileSync(desktopSrc, path.join(stageDir, "usr", "share", "applications", "blombrain.desktop"));

  const iconCopies = [
    ["32x32.png", ["usr", "share", "icons", "hicolor", "32x32", "apps", "blombrain.png"]],
    ["128x128.png", ["usr", "share", "icons", "hicolor", "128x128", "apps", "blombrain.png"]],
    ["128x128@2x.png", ["usr", "share", "icons", "hicolor", "256x256", "apps", "blombrain.png"]],
    ["icon.png", ["usr", "share", "icons", "hicolor", "512x512", "apps", "blombrain.png"]],
    ["icon.png", ["usr", "share", "pixmaps", "blombrain.png"]],
  ];
  for (const [srcName, destParts] of iconCopies) {
    const srcFile = path.join(iconsDir, srcName);
    if (fs.existsSync(srcFile)) {
      const destFile = path.join(stageDir, ...destParts);
      fs.mkdirSync(path.dirname(destFile), { recursive: true });
      fs.copyFileSync(srcFile, destFile);
    }
  }

  // Copy PKGBUILD and ensure pkgver matches root package.json
  const pkgbuildText = fs
    .readFileSync(pkgbuildSrc, "utf-8")
    .replace(/(^pkgver=).+$/m, `$1${version.replace(/-/g, "_")}`);
  fs.writeFileSync(path.join(tmpWork, "PKGBUILD"), pkgbuildText, "utf-8");

  console.log(`[arch] Building pacman package with makepkg...`);
  run("makepkg", ["-f", "--nodeps"], {
    cwd: tmpWork,
    env: {
      ...process.env,
      BLOMBRAIN_STAGE_DIR: stageDir,
      PKGDEST: outDir,
      SRCDEST: tmpWork,
      BUILDDIR: path.join(tmpWork, "build"),
    },
  });

  const pkgFiles = fs
    .readdirSync(outDir)
    .filter((f) => f.startsWith(`blombrain-${version.replace(/-/g, "_")}-`) && /\.pkg\.tar(?:\.\w+)?$/.test(f))
    .sort()
    .reverse();

  if (pkgFiles.length === 0) {
    console.error(`[arch] Could not find built package in ${outDir}`);
    process.exit(1);
  }

  const builtPkgPath = path.join(outDir, pkgFiles[0]);
  const sizeMiB = (fs.statSync(builtPkgPath).size / (1024 * 1024)).toFixed(2);
  console.log(`\n[arch] Built package: ${builtPkgPath} (${sizeMiB} MiB)`);

  if (shouldInstall) {
    console.log(`[arch] Installing via pacman...`);
    run("sudo", ["pacman", "-U", "--noconfirm", builtPkgPath]);
  } else {
    console.log(`[arch] Install with:\n  sudo pacman -U "${builtPkgPath}"`);
  }
} finally {
  try {
    fs.rmSync(tmpWork, { recursive: true, force: true });
  } catch { }
}
