import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export function readProductionLicenses() {
  const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
  const packages = new Map();
  for (const [directory, entry] of Object.entries(lock.packages)) {
    if (!directory || entry.dev || entry.link) continue;

    const manifestPath = path.join(directory, "package.json");
    if (!fs.existsSync(manifestPath)) {
      // Platform-specific optional packages may be absent after npm ci.
      if (entry.optional) continue;
      throw new Error(`${directory} is missing. Run npm ci to sync with package-lock.json.`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const { name, version, author } = manifest;
    if (version !== entry.version) {
      throw new Error(
        `${directory} is ${version}, expected ${entry.version}. Run npm ci to sync with package-lock.json.`,
      );
    }
    const key = `${name}@${version}`;
    if (manifest.private || packages.has(key)) continue;

    const licenseText = readInstalledLicenseText(directory);
    const declared = manifest.license ?? manifest.licenses;
    const licenses = Array.isArray(declared)
      ? declared.map((license) => license.type ?? license).join(", ")
      : (declared?.type ?? declared);
    const repository = repositoryUrl(manifest.repository);
    const publisher = typeof author === "string" ? author.replace(/\s*[<(].*$/, "") : author?.name;
    packages.set(key, {
      name,
      licenses: licenses || inferLicense(licenseText),
      repository,
      publisher,
      licenseText: licenseText || undefined,
    });
  }
  return [...packages].sort(([a], [b]) => a.localeCompare(b, "en"));
}

function repositoryUrl(repository) {
  const url = typeof repository === "string" ? repository : repository?.url;
  return url
    ?.replace(/^git\+/, "")
    .replace(
      /^(?:git:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:|github:)/,
      "https://github.com/",
    )
    .replace(/^([\w.-]+\/[\w.-]+)$/, "https://github.com/$1")
    .replace(/\.git$/, "");
}

function inferLicense(text) {
  if (/MIT License|permission is hereby granted, free of charge/i.test(text)) return "MIT*";
  if (/ISC License|permission to use, copy, modify, and\/or distribute/i.test(text)) return "ISC*";
  return "UNKNOWN";
}

function readInstalledLicenseText(directory) {
  const files = fs.readdirSync(directory, { withFileTypes: true });
  const licensePattern = /^(licen[cs]e|copying)(?:[._-].+)?$/i;
  const noticePattern = /^(?:notice|third[-_ ]?party[-_ ]?(?:notices?|licen[cs]es?))(?:\.[^.]+)?$/i;
  const spdxPattern = /^license\.spdx$/i;
  const filenames = files
    .filter((file) => file.isFile())
    .map((file) => file.name)
    .sort();
  const licenseFiles = filenames.filter(
    (name) => licensePattern.test(name) && !spdxPattern.test(name),
  );
  const noticeFiles = filenames.filter(
    (name) => noticePattern.test(name) || spdxPattern.test(name),
  );
  const texts = [...licenseFiles, ...noticeFiles]
    .map((name) => ({ name, text: fs.readFileSync(path.join(directory, name), "utf8") }))
    .filter(({ text }) => text.trim());

  // Include READMEs that contain a permission notice, rather than just a link.
  const readme = filenames.find((name) => /^readme(?:\..+)?$/i.test(name));
  if (!licenseFiles.length && readme) {
    const text = fs.readFileSync(path.join(directory, readme), "utf8");
    if (
      /permission is hereby granted|permission to use, copy, modify, and\/or distribute|redistribution and use in source and binary forms/i.test(
        text,
      )
    ) {
      texts.unshift({ name: readme, text });
    }
  }

  if (texts.length === 1) return texts[0].text;
  return texts.map(({ name, text }) => `--- ${name} ---\n${text}`).join("\n\n");
}

export function copyRolldownNotices(outputDir) {
  const project = createRequire(path.resolve("package.json"));
  const vite = createRequire(project.resolve("vite/package.json"));
  const sourceDir = path.dirname(vite.resolve("rolldown/package.json"));
  fs.mkdirSync(outputDir, { recursive: true });
  return ["LICENSE", "THIRD-PARTY-LICENSE"].map((file) => {
    const name = `Rolldown-${file}.txt`;
    fs.copyFileSync(path.join(sourceDir, file), path.join(outputDir, name));
    return name;
  });
}

export function copyWorkboxNotice(outputDir) {
  const project = createRequire(path.resolve("package.json"));
  const pwa = createRequire(project.resolve("vite-plugin-pwa/package.json"));
  const workboxBuild = createRequire(pwa.resolve("workbox-build/package.json"));
  const sourceDir = path.dirname(workboxBuild.resolve("workbox-core/package.json"));
  const name = "Workbox-LICENSE.txt";
  fs.copyFileSync(path.join(sourceDir, "LICENSE"), path.join(outputDir, name));
  return name;
}
