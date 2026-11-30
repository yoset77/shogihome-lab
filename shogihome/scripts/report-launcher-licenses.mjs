import fs from "node:fs";
import path from "node:path";
import { copyRolldownNotices, readProductionLicenses } from "./installed-licenses.mjs";

const outputFile = process.argv[2];
if (!outputFile) {
  throw new Error("Usage: node report-launcher-licenses.mjs <output.json>");
}

const packages = readProductionLicenses();
if (!packages.length) {
  throw new Error("No launcher dependencies found");
}
const report = Object.fromEntries(
  packages.map(([key, { licenses, repository, publisher, licenseText }]) => [
    key,
    { licenses, repository, publisher, licenseText },
  ]),
);
copyRolldownNotices(path.join(path.dirname(outputFile), "rolldown"));
fs.writeFileSync(outputFile, `${JSON.stringify(report, null, 2)}\n`);
