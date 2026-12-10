import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rootPkgPath = path.join(rootDir, "package.json");
const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, "utf-8"));

const requested = process.argv[2]?.trim();
const version = requested ? requested.replace(/^v/i, "") : String(rootPkg.version || "").trim();

if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`Invalid semver version: "${version}". Expected e.g. 0.8.6`);
  process.exit(1);
}

function updateJsonVersion(filePath) {
  if (!fs.existsSync(filePath)) return;
  const raw = fs.readFileSync(filePath, "utf-8");
  const updated = raw.replace(/("version"\s*:\s*)"[^"]+"/, `$1"${version}"`);
  if (updated !== raw) {
    fs.writeFileSync(filePath, updated, "utf-8");
    console.log(`[version] Updated ${path.relative(rootDir, filePath)} -> ${version}`);
  }
}

updateJsonVersion(rootPkgPath);
updateJsonVersion(path.join(rootDir, "frontend", "package.json"));
updateJsonVersion(path.join(rootDir, "backend", "package.json"));
updateJsonVersion(path.join(rootDir, "src-tauri", "tauri.conf.json"));

const cargoTomlPath = path.join(rootDir, "src-tauri", "Cargo.toml");
if (fs.existsSync(cargoTomlPath)) {
  const raw = fs.readFileSync(cargoTomlPath, "utf-8");
  const updated = raw.replace(/(^version\s*=\s*)"[^"]+"/m, `$1"${version}"`);
  if (updated !== raw) {
    fs.writeFileSync(cargoTomlPath, updated, "utf-8");
    console.log(`[version] Updated src-tauri/Cargo.toml -> ${version}`);
  }
}

const pkgbuildPath = path.join(rootDir, "packaging", "arch", "PKGBUILD");
if (fs.existsSync(pkgbuildPath)) {
  const raw = fs.readFileSync(pkgbuildPath, "utf-8");
  const pkgver = version.replace(/-/g, "_");
  const updated = raw.replace(/(^pkgver=).+$/m, `$1${pkgver}`);
  if (updated !== raw) {
    fs.writeFileSync(pkgbuildPath, updated, "utf-8");
    console.log(`[version] Updated packaging/arch/PKGBUILD -> ${pkgver}`);
  }
}

console.log(`[version] All manifests synced to v${version}`);
