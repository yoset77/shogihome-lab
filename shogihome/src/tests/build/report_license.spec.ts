// @vitest-environment node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getTempPathForTesting } from "@/tests/helpers/temp";

function installTool(cwd: string, directory: string, notices: Record<string, string> = {}) {
  const target = path.join(cwd, directory);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "package.json"), "{}");
  for (const [name, text] of Object.entries(notices)) {
    fs.writeFileSync(path.join(target, name), text);
  }
}

function makeProject(licenses: Record<string, string>) {
  const cwd = fs.mkdtempSync(path.join(getTempPathForTesting(), "license-report-"));
  const version = "1.0.0";
  const dependencies = Object.fromEntries(Object.keys(licenses).map((name) => [name, version]));
  const project = { name: "license-test", version, private: true, dependencies };
  fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify(project));
  const packages = Object.fromEntries(
    Object.keys(licenses).map((name) => [`node_modules/${name}`, { version }]),
  );
  fs.writeFileSync(
    path.join(cwd, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": project,
        ...packages,
        "node_modules/optional-platform-package": { version, optional: true },
      },
    }),
  );
  for (const [name, license] of Object.entries(licenses)) {
    const directory = path.join(cwd, "node_modules", name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, "package.json"),
      JSON.stringify({ name, version, license }),
    );
  }
  installTool(cwd, "node_modules/vite");
  installTool(cwd, "node_modules/vite/node_modules/rolldown", {
    LICENSE: "Installed Rolldown license",
    "THIRD-PARTY-LICENSE": "Installed Rolldown third-party licenses",
  });
  installTool(cwd, "node_modules/vite-plugin-pwa");
  const workbox = "node_modules/vite-plugin-pwa/node_modules/workbox-build";
  installTool(cwd, workbox);
  installTool(cwd, `${workbox}/node_modules/workbox-core`, {
    LICENSE: "Installed Workbox license",
  });
  return cwd;
}

function runScript(cwd: string, script: string, args: string[] = []) {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent('globalThis.fetch = async () => { throw new Error("Unexpected network request"); };')}`,
      path.resolve("scripts", script),
      ...args,
    ],
    { cwd, encoding: "utf8" },
  );
  if (result.error) throw result.error;
  return result;
}

it("generates the web report offline, including dependencies without license files", () => {
  const cwd = makeProject({
    "has-license": "MIT",
    "missing-license": "ISC",
    "permissive-expression": "(MIT AND Zlib)",
  });
  fs.writeFileSync(path.join(cwd, "node_modules/has-license/LICENSE"), "Example permission notice");
  fs.writeFileSync(
    path.join(cwd, "node_modules/missing-license/README.md"),
    "Install the package.",
  );
  const result = runScript(cwd, "report-license.mjs");
  expect(result.status, result.stderr).toBe(0);

  const docs = path.join(cwd, "docs");
  const report = fs.readFileSync(path.join(docs, "third-party-licenses.html"), "utf8");
  expect(report).toContain("<td>missing-license</td><td>ISC</td>");
  expect(report).toContain("<td>permissive-expression</td><td>(MIT AND Zlib)</td>");
  const match = report.match(/<td>has-license<\/td><td><a href="([^"]+)">MIT<\/a>/);
  expect(match).not.toBeNull();
  expect(fs.readFileSync(path.join(docs, match![1]), "utf8")).toBe("Example permission notice");
  for (const [file, text] of [
    ["Workbox-LICENSE.txt", "Installed Workbox license"],
    ["Rolldown-LICENSE.txt", "Installed Rolldown license"],
    ["Rolldown-THIRD-PARTY-LICENSE.txt", "Installed Rolldown third-party licenses"],
  ]) {
    const relativePath = `third-party-licenses/${file}`;
    expect(report).toContain(`href="${relativePath}"`);
    expect(fs.readFileSync(path.join(docs, relativePath), "utf8")).toBe(text);
  }
  expect(report).toContain('href="third-party-licenses/material-icons-LICENSE.txt"');
});

it.each(["GPL-3.0-only", "MIT AND GPL-3.0-only", "(MIT OR GPL-3.0-only)", "MIT, GPL-3.0-only"])(
  "rejects %s under the web license allowlist",
  (license) => {
    const cwd = makeProject({ restricted: license });
    const result = runScript(cwd, "report-license.mjs");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`"${license}", which is not permitted`);
  },
);

it.each([
  ["report-license.mjs", false],
  ["report-launcher-licenses.mjs", true],
] as const)(
  "checks the installed production packages against the lockfile in %s",
  (script, launcher) => {
    const cwd = makeProject({ "locked-dependency": "MIT" });
    const manifest = path.join(cwd, "node_modules/locked-dependency/package.json");
    fs.writeFileSync(
      manifest,
      JSON.stringify({ name: "locked-dependency", version: "2.0.0", license: "MIT" }),
    );
    const args = launcher ? [path.join(cwd, "UI-THIRD-PARTY.json")] : [];
    const mismatch = runScript(cwd, script, args);
    expect(mismatch.status).toBe(1);
    expect(mismatch.stderr).toContain("is 2.0.0, expected 1.0.0");

    fs.unlinkSync(manifest);
    const missing = runScript(cwd, script, args);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("is missing. Run npm ci");
  },
);

it("bundles available launcher notices without requiring text for every dependency", () => {
  const cwd = makeProject({ "with-notice": "MIT", "without-notice": "ISC" });
  const dir = path.join(cwd, "node_modules/with-notice");
  fs.writeFileSync(path.join(dir, "LICENSE.spdx"), "PackageLicenseDeclared: MIT");
  fs.writeFileSync(path.join(dir, "NOTICE"), "Upstream attribution");
  const output = path.join(cwd, "UI-THIRD-PARTY.json");
  const result = runScript(cwd, "report-launcher-licenses.mjs", [output]);
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(fs.readFileSync(output, "utf8"));
  const notice = report["with-notice@1.0.0"];
  expect(notice).not.toHaveProperty("licenseFile");
  expect(notice.licenseText).toContain("PackageLicenseDeclared: MIT");
  expect(notice.licenseText).toContain("Upstream attribution");
  expect(report["without-notice@1.0.0"]).toEqual({ licenses: "ISC" });
  expect(fs.readFileSync(path.join(cwd, "rolldown/Rolldown-LICENSE.txt"), "utf8")).toBe(
    "Installed Rolldown license",
  );
});

it("includes both notices for the locked ONNX Runtime version", () => {
  const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
  const version = lock.packages?.["node_modules/onnxruntime-web"]?.version;
  if (typeof version !== "string" || !version) {
    throw new Error("onnxruntime-web version not found in package-lock.json");
  }

  for (const name of ["LICENSE.txt", "ThirdPartyNotices.txt"]) {
    const file = path.join("licenses", "onnxruntime", version, name);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    expect(stat?.isFile() && stat.size > 0, `Missing or empty ONNX Runtime notice: ${file}`).toBe(
      true,
    );
  }
});
