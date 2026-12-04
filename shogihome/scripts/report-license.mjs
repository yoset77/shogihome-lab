import fs from "node:fs";
import path from "node:path";
import escapeHTML from "escape-html";
import {
  copyRolldownNotices,
  copyWorkboxNotice,
  readProductionLicenses,
} from "./installed-licenses.mjs";

const rootDir = "docs";
const licenseDir = "third-party-licenses";
const outputDir = path.join(rootDir, licenseDir);
const packages = readProductionLicenses();
const allowed = new Set([
  "MIT",
  "ISC",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "BlueOak-1.0.0",
  "Zlib",
  // @jimp/jpeg-js ports libjpeg code under the permissive IJG terms.
  "IJG",
]);
for (const [key, { licenses }] of packages) {
  // Require every component of an SPDX expression or legacy license list to be allowed.
  const ids = licenses
    .replace(/[()]/g, " ")
    .split(/\s+(?:AND|OR)\s+|[\s,]+/)
    .filter(Boolean);
  if (!ids.length || ids.some((id) => !allowed.has(id.replace(/\*$/, "")))) {
    throw new Error(`Package "${key}" is licensed under "${licenses}", which is not permitted.`);
  }
}

fs.rmSync(outputDir, { recursive: true, force: true });
fs.mkdirSync(outputDir, { recursive: true });

const rows = packages.map(([, info], index) => {
  const fileName = `${index}.txt`;
  let license = escapeHTML(info.licenses);
  if (info.licenseText) {
    fs.writeFileSync(path.join(outputDir, fileName), info.licenseText);
    license = `<a href="${licenseDir}/${fileName}">${license}</a>`;
  }
  const repository = escapeHTML(info.repository || "");
  const link = /^https?:\/\//i.test(repository) ? `<a href="${repository}">${repository}</a>` : "";
  return `<tr><td>${escapeHTML(info.name)}</td><td>${license}</td><td>${escapeHTML(info.publisher || "")}</td><td>${link}</td></tr>`;
});

const supplemental = [copyWorkboxNotice(outputDir), ...copyRolldownNotices(outputDir)];
const source = path.join(import.meta.dirname, "..", "licenses", "web");
for (const file of fs.readdirSync(source).sort()) {
  fs.copyFileSync(path.join(source, file), path.join(outputDir, file));
  supplemental.push(file);
}
const supplementLinks = supplemental.map(
  (file) => `<li><a href="${licenseDir}/${encodeURIComponent(file)}">${escapeHTML(file)}</a></li>`,
);

const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Third-party licenses</title></head><body>
<table border="1"><tr><th>Library</th><th>License</th><th>Publisher</th><th>Repository</th></tr>
${rows.join("\n")}
</table>
<h2>Supplemental notices</h2>
<ul>
${supplementLinks.join("\n")}
</ul>
</body></html>`;
fs.writeFileSync(path.join(rootDir, "third-party-licenses.html"), html);
