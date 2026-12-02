// Stages the Lambda code in build/: the compiled dist/*.js, package.json, package-lock.json,
// and production dependencies only. template.yaml points CodeUri at build/, so `sam build`
// and `sam deploy` never zip src/, test/, or dev dependencies such as typescript.
//
// Run `npm run package` (it builds first).
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const out = join(root, "build");

if (!existsSync(join(dist, "index.js"))) {
  console.error("dist/index.js is missing. Run `npm run build` first.");
  process.exit(1);
}
if (!existsSync(join(root, "package-lock.json"))) {
  console.error("package-lock.json is missing. Run `npm install` first.");
  process.exit(1);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "dist"), { recursive: true });

// Only the JavaScript: no type declarations, source maps, or tests
for (const file of readdirSync(dist)) {
  if (file.endsWith(".js")) copyFileSync(join(dist, file), join(out, "dist", file));
}

// No scripts, so `npm ci` and the `npm pack` that `sam build` runs cannot trigger a build.
// devDependencies stay listed so package.json still matches package-lock.json.
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
delete pkg.scripts;
writeFileSync(join(out, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
copyFileSync(join(root, "package-lock.json"), join(out, "package-lock.json"));

execFileSync("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
  cwd: out,
  stdio: "inherit",
  shell: process.platform === "win32",
});

// Check the result: the handler loads, and nothing for development came along
for (const unwanted of ["src", "test", "node_modules/typescript", "node_modules/@types/node"]) {
  if (existsSync(join(out, unwanted))) {
    console.error(`build/${unwanted} should not be in the Lambda package.`);
    process.exit(1);
  }
}
execFileSync(process.execPath, ["--input-type=module", "-e", "await import('./dist/index.js')"], {
  cwd: out,
  stdio: "inherit",
});
console.log("Lambda package ready in build/");
