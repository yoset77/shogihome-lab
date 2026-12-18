// Opt out of unrs-resolver's runtime binding download so ESLint only uses
// packages installed from the lockfile (ignore-scripts + lockfile integrity).
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const eslintPackagePath = require.resolve("eslint/package.json");
const eslintPackage = require(eslintPackagePath);
const eslintBin = path.resolve(path.dirname(eslintPackagePath), eslintPackage.bin.eslint);

const result = spawnSync(process.execPath, [eslintBin, ...process.argv.slice(2)], {
  env: { ...process.env, SKIP_UNRS_RESOLVER_FALLBACK: "1" },
  stdio: "inherit",
});

if (result.error) {
  throw result.error;
}
if (result.signal) {
  process.kill(process.pid, result.signal);
}
process.exit(result.status ?? 1);
