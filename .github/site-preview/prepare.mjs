import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { crc32 } from "node:zlib";
import yauzl from "yauzl";

const repo = "sniffy/sniffy";
const workflow = ".github/workflows/pr.yml";
const limit = 128 * 1024 * 1024;
const fullSha = /^[0-9a-f]{40}$/;

function download(path, maxBuffer) {
  const result = spawnSync("gh", ["api", `repos/${repo}/${path}`], {
    maxBuffer,
    stdio: ["ignore", "pipe", "ignore"],
  });
  assert(
    result.status === 0 && !result.error,
    "GitHub request failed; check access, artifact retention and storage connectivity",
  );
  return result.stdout;
}

export const api = (path) => JSON.parse(download(path, 8 * 1024 * 1024));

function* pages(path, key, get) {
  for (let page = 1; page <= 100; page++) {
    const items = get(`${path}?per_page=100&page=${page}`)[key];
    yield* items;
    if (items.length < 100) return;
  }
  throw new Error("Too many results to verify");
}

export function identify(prNumber, runId, sha, trusted, get = api) {
  for (const id of [prNumber, runId]) {
    assert(
      /^[1-9][0-9]{0,15}$/.test(id) && Number.isSafeInteger(Number(id)),
      "Invalid numeric ID",
    );
  }
  assert(fullSha.test(sha) && fullSha.test(trusted), "Invalid SHA");
  const pr = get(`pulls/${prNumber}`);
  const runPath = `actions/runs/${runId}`;
  const run = get(runPath);
  assert(
    pr.number === Number(prNumber) &&
      pr.state === "open" &&
      pr.base.ref === "develop",
    "Open PR targeting develop required",
  );
  for (const { repo: source } of [pr.head, pr.base]) {
    assert(
      source?.full_name === repo && source.private === false,
      "Public same-repository PR required",
    );
  }
  assert(pr.head.sha === sha && run.head_sha === sha, "Head SHA mismatch");
  assert(
    run.id === Number(runId) &&
      run.path === workflow &&
      run.event === "pull_request" &&
      run.head_repository?.full_name === repo &&
      run.repository?.full_name === repo,
    "Wrong producer",
  );
  assert(
    run.status === "completed" &&
      run.conclusion === "success" &&
      run.run_attempt === 1,
    "Successful first attempt required",
  );
  const associations = run.pull_requests.filter(
    (p) => p.number === pr.number && p.head.sha === sha,
  );
  assert(
    associations.length === 1 && run.pull_requests.length === 1,
    "Ambiguous PR association",
  );
  const [association] = associations;
  const blobs = new Set();
  for (const ref of new Set([
    trusted,
    sha,
    pr.base.sha,
    association.base.sha,
  ])) {
    assert(fullSha.test(ref), "Missing workflow revision");
    const blob = get(`contents/${workflow}?ref=${ref}`).sha;
    assert(fullSha.test(blob), "Missing producer workflow blob");
    blobs.add(blob);
  }
  assert(blobs.size === 1, "Producer workflow differs");
  const jobs = [...pages(`${runPath}/attempts/1/jobs`, "jobs", get)].filter(
    (j) => j.name === "Website",
  );
  assert(
    jobs.length === 1 &&
      jobs[0].conclusion === "success" &&
      jobs[0].steps.some(
        (s) =>
          s.name === "Upload complete reviewable website" &&
          s.conclusion === "success",
      ),
    "Successful Website upload required",
  );
  const matches = [...pages(`${runPath}/artifacts`, "artifacts", get)].filter(
    (a) => a.name === `sniffy-website-${sha}`,
  );
  assert(matches.length === 1, "Expected one matching artifact");
  const [a] = matches;
  assert(
    a.expired === false &&
      Number.isSafeInteger(a.id) &&
      a.id > 0 &&
      Number.isSafeInteger(a.size_in_bytes) &&
      a.size_in_bytes > 0 &&
      a.size_in_bytes <= limit &&
      /^sha256:[0-9a-f]{64}$/.test(a.digest),
    "Invalid artifact metadata",
  );
  assert(
    a.workflow_run.id === run.id && a.workflow_run.head_sha === sha,
    "Artifact provenance mismatch",
  );
  return a;
}

export function inspectEntry(entry, seen) {
  const name = entry.fileName.replace(/\/$/, "");
  const parts = name.split("/");
  assert(
    name === ".node-version" ||
      parts.every((p) => /^[a-zA-Z0-9_-][a-zA-Z0-9.~_-]*$/.test(p)),
    "Invalid archive path",
  );
  assert(!seen.has(name), "Duplicate archive path");
  seen.add(name);
  const directory = entry.fileName.endsWith("/");
  const type = (entry.externalFileAttributes >>> 16) & 0o170000;
  assert(
    type === 0 || type === (directory ? 0o040000 : 0o100000),
    "Expected regular file or directory",
  );
  assert(entry.uncompressedSize <= 25 * 1024 * 1024, "Oversized entry");
  if (
    directory ||
    ["preview.mjs", ".node-version"].includes(name) ||
    parts.at(-1) === "README.md"
  )
    return false;
  assert(
    ["404.html", "index.html", "favicon.ico", "sitemap.xml"].includes(name) ||
      /^search-index-docs-default-[a-zA-Z0-9.-]+\.json$/.test(name) ||
      (["docs", "use-cases"].includes(parts[0]) &&
        parts.at(-1) === "index.html") ||
      (["assets", "img"].includes(parts[0]) &&
        /(?:\.(?:js|css|gif|png|svg|jpg|jpeg|webp|woff2?)|\.js\.LICENSE\.txt)$/.test(
          name,
        )),
    "Unexpected public asset",
  );
  return true;
}

export async function stage(bytes, artifact, target) {
  assert(
    bytes.length === artifact.size_in_bytes && bytes.length <= limit,
    "ZIP size mismatch",
  );
  assert(
    "sha256:" + createHash("sha256").update(bytes).digest("hex") ===
      artifact.digest,
    "ZIP digest mismatch",
  );
  await mkdir(target);
  try {
    const zip = await yauzl.fromBufferPromise(bytes, {
      strictFileNames: true,
      validateEntrySizes: true,
    });
    const required = new Set(["index.html", "404.html", "docs/index.html"]);
    const seen = new Set();
    let total = 0;
    try {
      assert(zip.entryCount <= 20000, "Too many entries");
      for await (const entry of zip.eachEntry()) {
        total += entry.uncompressedSize;
        assert(total <= limit && seen.size < 20000, "Archive exceeds limits");
        if (!inspectEntry(entry, seen)) continue;
        const destination = join(target, entry.fileName);
        await mkdir(dirname(destination), { recursive: true });
        let checksum = 0;
        await pipeline(
          await zip.openReadStreamPromise(entry),
          async function* (chunks) {
            for await (const chunk of chunks) {
              checksum = crc32(chunk, checksum);
              yield chunk;
            }
          },
          createWriteStream(destination, { flags: "wx" }),
        );
        assert(checksum === entry.crc32, "Entry CRC mismatch");
        required.delete(entry.fileName);
      }
      assert(required.size === 0, "Missing required site files");
      await writeFile(
        join(target, "_headers"),
        "/*\n  X-Robots-Tag: noindex\n",
        { flag: "wx" },
      );
    } finally {
      zip.close();
    }
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  const [pr, run, sha, trusted, directory] = process.argv.slice(2);
  const a = identify(pr, run, sha, trusted);
  if (process.env.EXPECTED_ARTIFACT || process.env.EXPECTED_DIGEST) {
    assert(
      String(a.id) === process.env.EXPECTED_ARTIFACT &&
        a.digest === process.env.EXPECTED_DIGEST,
      "Artifact changed since verification",
    );
  }
  await stage(
    download(`actions/artifacts/${a.id}/zip`, a.size_in_bytes),
    a,
    join(directory, "public"),
  );
  console.log(
    `PR #${pr} at \`${sha}\` from [Website CI](https://github.com/${repo}/actions/runs/${run}) · artifact ${a.id} · \`${a.digest}\``,
  );
}
