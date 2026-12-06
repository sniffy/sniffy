import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { identify, inspectEntry, stage } from "./prepare.mjs";

const sha = "a".repeat(40);
const trusted = "b".repeat(40);
const bytes = await readFile(new URL("fixtures/site.zip", import.meta.url));
const artifact = {
  name: `sniffy-website-${sha}`,
  expired: false,
  id: 23,
  size_in_bytes: bytes.length,
  digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
  workflow_run: { id: 9, head_sha: sha },
};
const wf = ".github/workflows/pr.yml";
const jobs = "actions/runs/9/attempts/1/jobs?per_page=100&page=1";
const artifacts = "actions/runs/9/artifacts?per_page=100&page=1";
const repo = { full_name: "sniffy/sniffy", private: false };
function responses() {
  return structuredClone({
    "pulls/7": {
      number: 7,
      state: "open",
      base: { ref: "develop", repo, sha: trusted },
      head: { repo, sha },
    },
    "actions/runs/9": {
      id: 9,
      status: "completed",
      conclusion: "success",
      event: "pull_request",
      run_attempt: 1,
      path: wf,
      repository: repo,
      head_repository: repo,
      head_sha: sha,
      pull_requests: [{ number: 7, head: { sha }, base: { sha: trusted } }],
    },
    [`contents/${wf}?ref=${sha}`]: { sha },
    [`contents/${wf}?ref=${trusted}`]: { sha },
    [jobs]: {
      jobs: [
        {
          name: "Website",
          conclusion: "success",
          steps: [
            {
              name: "Upload complete reviewable website",
              conclusion: "success",
            },
          ],
        },
      ],
    },
    [artifacts]: { artifacts: [artifact] },
  });
}

test("rejects mismatched producer, PR, job and artifact identities", () => {
  for (const change of [
    (r) => {
      r["pulls/7"].state = "closed";
    },
    (r) => {
      r["pulls/7"].head.repo = { full_name: "fork/sniffy", private: false };
    },
    (r) => {
      r["pulls/7"].head.sha = trusted;
    },
    (r) => {
      r["actions/runs/9"].run_attempt = 2;
    },
    (r) => {
      r["actions/runs/9"].event = "push";
    },
    (r) => {
      r["actions/runs/9"].conclusion = "failure";
    },
    (r) => {
      r["actions/runs/9"].pull_requests = [];
    },
    (r) => {
      r[`contents/${wf}?ref=${sha}`].sha = trusted;
    },
    (r) => {
      r[jobs].jobs[0].steps[0].conclusion = "skipped";
    },
    (r) => {
      r[artifacts].artifacts.push(artifact);
    },
    (r) => {
      r[artifacts].artifacts[0].expired = true;
    },
    (r) => {
      r[artifacts].artifacts[0].workflow_run.id = 10;
    },
  ]) {
    const r = responses();
    change(r);
    assert.throws(() => identify("7", "9", sha, trusted, (path) => r[path]));
  }
});

test("rejects unsafe paths, special files, duplicates and oversized entries", () => {
  const file = {
    fileName: "index.html",
    externalFileAttributes: 0,
    uncompressedSize: 8,
  };
  for (const fileName of [
    "../outside",
    "/absolute",
    "assets/.env",
    "_headers",
    "wrangler.json",
    "docs/config.js",
    "img/a\\b.png",
  ]) {
    assert.throws(() => inspectEntry({ ...file, fileName }, new Set()));
  }
  assert.throws(() =>
    inspectEntry(
      { ...file, externalFileAttributes: 0o120777 * 65536 },
      new Set(),
    ),
  );
  assert.throws(() =>
    inspectEntry(
      { ...file, uncompressedSize: 25 * 1024 * 1024 + 1 },
      new Set(),
    ),
  );
  assert.throws(() => inspectEntry(file, new Set(["index.html"])));
});

test("rejects altered archive identity before creating output", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "preview-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const changed of [
    { ...artifact, digest: "sha256:" + "0".repeat(64) },
    { ...artifact, size_in_bytes: 1 },
  ]) {
    await assert.rejects(
      stage(bytes, changed, join(dir, "public")),
      /ZIP (digest|size) mismatch/,
    );
  }
  assert.deepEqual(await readdir(dir), []);
});

test("workflow entry point stages verified bytes and provenance through a fixture GitHub CLI", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "preview-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const site = join(dir, "site");
  await mkdir(site);
  await writeFile(join(dir, "responses.json"), JSON.stringify(responses()));
  await writeFile(join(dir, "site.zip"), bytes);
  await writeFile(
    join(dir, "gh"),
    `#!${process.execPath}
const fs=require('node:fs');
const [, ,cmd,path]=process.argv;
if(cmd!=='api'||!path.startsWith('repos/sniffy/sniffy/'))process.exit(1);
const key=path.slice('repos/sniffy/sniffy/'.length);
if(key==='actions/artifacts/23/zip')process.stdout.write(fs.readFileSync(__dirname+'/site.zip'));
else process.stdout.write(JSON.stringify(JSON.parse(fs.readFileSync(__dirname+'/responses.json'))[key]));
`,
    { mode: 0o700 },
  );
  const summary = execFileSync(
    process.execPath,
    [join(import.meta.dirname, "prepare.mjs"), "7", "9", sha, trusted, site],
    { env: { PATH: dir }, encoding: "utf8" },
  );
  assert.match(summary, /artifact 23/);
  assert.deepEqual((await readdir(join(site, "public"))).sort(), [
    "404.html",
    "_headers",
    "docs",
    "index.html",
  ]);
  assert.match(
    await readFile(join(site, "public/docs/index.html"), "utf8"),
    /Sniffy fixture/,
  );
  assert.equal(
    await readFile(join(site, "public/_headers"), "utf8"),
    "/*\n  X-Robots-Tag: noindex\n",
  );
});
