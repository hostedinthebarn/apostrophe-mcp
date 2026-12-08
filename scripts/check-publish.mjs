// The deploy gate (Gary's deploy rules 1 and 2), from Cookoff Champs. Run it on the build output before every
// deploy and in CI:
//   1. every file must have an allowed web extension: an allowlist, never a denylist, so a stray .md, .env or
//      key file fails closed;
//   2. nothing may match a secret pattern.
// Any problem prints and exits non-zero. Adding a file type is a deliberate change, reviewed like code.
// Usage: node scripts/check-publish.mjs [build-dir]   (default: public)
import fs from "node:fs";
import path from "node:path";

const dir = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, "..", "public"));

export const ALLOWED = new Set([".html", ".css", ".js", ".map", ".svg", ".png", ".jpg", ".webp", ".ico",
  ".woff2", ".webmanifest", ".xml", ".txt"]);

export const SECRET_PATTERNS = [
  /client_secret/i,
  /GOCSPX-/,
  /api[_-]?key\s*[:=]/i,
  /BEGIN [A-Z ]*PRIVATE KEY/,
  /refresh_token/i,
  /AKIA[0-9A-Z]{16}/,
  /Bearer [A-Za-z0-9._-]{20,}/,
  /password\s*[:=]\s*\S/i,
  /token=[A-Za-z0-9._-]{12,}/,
  /\b192\.168\.\d+\.\d+\b/, // a home-network address
];

function walk(d) {
  return fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(d, e.name);
    return e.isDirectory() ? walk(full) : [full];
  });
}

if (!fs.existsSync(dir)) {
  console.error(`Not deploying: ${dir} doesn't exist (build first).`);
  process.exit(1);
}
const problems = [];
const files = walk(dir);
for (const file of files) {
  const rel = path.relative(dir, file);
  if (path.basename(file).startsWith(".")) problems.push(`hidden file: ${rel}`);
  if (!ALLOWED.has(path.extname(file).toLowerCase())) problems.push(`file type not on the allowlist: ${rel}`);
  const text = fs.readFileSync(file, "latin1");
  for (const pattern of SECRET_PATTERNS) if (pattern.test(text)) problems.push(`looks like a secret (${pattern}): ${rel}`);
}
if (!files.length) problems.push("the build output is empty");

if (problems.length) {
  console.error(`Not deploying. ${path.basename(dir)}/ has ${problems.length} problem(s):\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`${path.basename(dir)}/ ok: ${files.length} files, all allowed types, no secret patterns`);
