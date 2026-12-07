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
import {
  resolve,
  verifyCurrent,
  isClosed,
  validateUrls,
  ownComment,
  comment,
  deletePreview,
  inventoryPreviews,
  reconcilePreviews,
} from "./lifecycle.mjs";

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
      changed_files: 1,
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
      pull_requests: [
        { number: 7, head: { sha }, base: { sha: trusted, ref: "develop" } },
      ],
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
    "pulls/7/files?per_page=100&page=1": [
      { filename: "sniffy-ui/apps/site/docs/index.mdx" },
    ],
    ["actions/workflows/pr.yml/runs?event=pull_request&head_sha=" +
    sha +
    "&per_page=100"]: {
      total_count: 1,
      workflow_runs: [{ id: 9 }],
    },
  });
}

test("workflow completion resolves only eligible open same-repo candidates; close reconciles live state", () => {
  const r = responses();
  const event = {
    repository: { ...repo, default_branch: "develop" },
    workflow_run: r["actions/runs/9"],
  };
  const get = (path) => r[path];
  assert.deepEqual(resolve(event, "workflow_run", get), {
    pr: "7",
    sha,
    run: "9",
    mode: "publish",
  });
  for (const mutation of [
    (e) => {
      e.workflow_run.run_attempt = 2;
    },
    (e) => {
      e.workflow_run.conclusion = "failure";
    },
    (e) => {
      e.workflow_run.head_repository = { full_name: "fork/sniffy" };
    },
    (e) => {
      e.workflow_run.pull_requests.push(e.workflow_run.pull_requests[0]);
    },
    (e) => {
      e.workflow_run.head_sha = trusted;
    },
  ]) {
    const copy = structuredClone(event);
    mutation(copy);
    assert.equal(resolve(copy, "workflow_run", get), null);
  }
  assert.throws(() =>
    resolve(
      { ...event, repository: { ...repo, full_name: "other/repo" } },
      "workflow_run",
      get,
    ),
  );
  assert.deepEqual(resolve({ repository: event.repository }, "schedule", get), {
    mode: "reconcile",
  });
  r["pulls/7"].state = "closed";
  assert(isClosed("7", get));
  assert.deepEqual(resolve(event, "workflow_run", get), {
    pr: "7",
    mode: "cleanup",
  });
  r["pulls/7"].state = "open";
  assert(!isClosed("7", get));
  r["pulls/7"].head.repo = { full_name: "fork/sniffy", private: false };
  assert.equal(resolve(event, "workflow_run", get), null);
});

test("trusted notifier wakes reconciliation without trusting PR association", () => {
  const event = {
    repository: { ...repo, default_branch: "develop" },
    workflow_run: {
      id: 31,
      path: ".github/workflows/website-preview-close.yml",
      event: "pull_request",
      repository: repo,
      head_repository: repo,
      pull_requests: [],
    },
  };
  const get = () => event.workflow_run;
  assert.deepEqual(resolve(event, "workflow_run", get), { mode: "reconcile" });
  event.workflow_run.head_repository = { full_name: "fork/sniffy" };
  assert.throws(() => resolve(event, "workflow_run", get));
});

test("inventory paginates, ignores malformed names, and reconciliation fails closed", async () => {
  const account = "a".repeat(32);
  const calls = [];
  const request = async (url, options) => {
    calls.push([url, options]);
    const page = Number(new URL(url).searchParams.get("page"));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        result:
          page === 1
            ? [{ name: "pr-7" }, { name: "production" }, { name: "pr-0" }]
            : [{ preview_name: "pr-8" }],
        result_info: { page, total_pages: 2 },
      }),
    };
  };
  assert.deepEqual(await inventoryPreviews(account, "token", request), [
    "7",
    "8",
  ]);
  assert.equal(calls.length, 2);

  const inventoryOnly = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      success: true,
      result: [{ name: "pr-7" }, { name: "pr-8" }],
      result_info: { page: 1, total_pages: 1 },
    }),
  });
  let lookups = 0;
  const result = await reconcilePreviews({
    account,
    token: "token",
    apply: false,
    request: inventoryOnly,
    get: (path) => {
      lookups++;
      if (path === "pulls/8") throw new Error("404");
      return { ...responses()["pulls/7"], state: "closed" };
    },
  });
  assert.deepEqual(result.candidates, ["7"]);
  assert.equal(result.deleted.length, 0);
  assert.equal(result.errors.length, 1);
  assert.equal(lookups, 2);
});

test("reconciliation retries an absent hinted preview and comment retirement", async () => {
  const account = "a".repeat(32);
  let deletes = 0;
  let retired = 0;
  const request = async (_url, options) =>
    options?.method === "DELETE"
      ? (deletes++,
        {
          ok: false,
          status: 404,
          json: async () => ({ errors: [{ code: 10025 }] }),
        })
      : {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            result: [],
            result_info: { page: 1, total_pages: 1 },
          }),
        };
  const closed = { ...responses()["pulls/7"], state: "closed" };
  const result = await reconcilePreviews({
    account,
    token: "token",
    apply: true,
    hints: ["7"],
    request,
    get: () => closed,
    retire: () => retired++,
  });
  assert.deepEqual(result.deleted, ["7"]);
  assert.equal(deletes, 2);
  assert.equal(retired, 1);
});

test("verification rejects stale tested base, workflow changes, superseded runs and duplicate artifacts", () => {
  const r = responses();
  assert.equal(verifyCurrent("7", "9", sha, trusted, (path) => r[path]).id, 23);
  for (const mutation of [
    (r) => {
      r["pulls/7"].base.sha = sha;
    },
    (r) => {
      r["pulls/7/files?per_page=100&page=1"][0].filename =
        ".github/workflows/website-preview.yml";
    },
    (r) => {
      r["pulls/7"].changed_files = 2;
    },
    (r) => {
      const list =
        r[
          "actions/workflows/pr.yml/runs?event=pull_request&head_sha=" +
            sha +
            "&per_page=100"
        ];
      list.total_count++;
      list.workflow_runs.push({ id: 10 });
    },
    (r) => {
      r[artifacts].artifacts.push(artifact);
    },
  ]) {
    const copy = responses();
    mutation(copy);
    assert.throws(() =>
      verifyCurrent("7", "9", sha, trusted, (path) => copy[path]),
    );
  }
});

test("links bind exact expected Worker and account hosts", () => {
  const result = {
    type: "preview",
    worker_name: "sniffy-site-preview",
    preview_name: "pr-7",
    preview_urls: ["https://pr-7-sniffy-site-preview.example.workers.dev"],
    deployment_urls: ["https://abc-sniffy-site-preview.example.workers.dev"],
  };
  assert.equal(
    validateUrls(result, "7", "example").stable,
    result.preview_urls[0],
  );
  for (const url of [
    "https://abc-sniffy-site-preview.other.workers.dev",
    result.preview_urls[0],
    "https://abc-sniffy-site-preview.example.workers.dev/path",
    "https://other.example.com",
  ]) {
    assert.throws(() =>
      validateUrls({ ...result, deployment_urls: [url] }, "7", "example"),
    );
  }
});

test("comment upsert ignores human lookalikes, updates one bot comment and guards races", () => {
  const body = "<!-- sniffy-website-preview -->\nold";
  const bot = {
    id: 12,
    user: { id: 41898282, login: "github-actions[bot]" },
    body,
  };
  const human = { id: 19, user: { id: 1, login: "human" }, body };
  assert.equal(ownComment([human]), undefined);
  assert.throws(() => ownComment([bot, bot]));
  const written = [];
  const write = (...args) => {
    written.push(args);
    return true;
  };
  comment(
    "7",
    "new",
    () => true,
    () => [human],
    write,
  );
  assert.equal(written[0][0], "7/comments");
  assert.equal(written[0][1], "POST");
  comment(
    "7",
    "updated",
    () => true,
    () => [human, bot],
    write,
  );
  assert.equal(written[1][0], "comments/12");
  assert.equal(written[1][1], "PATCH");
  comment(
    "7",
    "stale",
    () => false,
    () => [bot],
    write,
  );
  assert.equal(written.length, 2);
  comment(
    "7",
    null,
    () => true,
    () => [human, bot],
    write,
  );
  assert.match(written[2][2].body, /removed/);
  assert(!written[2][2].body.includes("https://"));
});

test("cleanup targets only derived numeric preview and distinguishes absent from other errors", async () => {
  const account = "a".repeat(32);
  const request = async (url, options) => {
    assert.equal(
      url,
      "https://api.cloudflare.com/client/v4/accounts/" +
        account +
        "/workers/workers/sniffy-site-preview/previews/pr-7",
    );
    assert.equal(options.method, "DELETE");
    assert.equal(options.redirect, "error");
    return {
      ok: false,
      status: 404,
      json: async () => ({ errors: [{ code: 10025 }] }),
    };
  };
  await deletePreview("7", account, "fixture", request);
  await assert.rejects(deletePreview("../7", account, "fixture", request));
  await assert.rejects(
    deletePreview("7", account, "fixture", async () => ({
      ok: false,
      status: 403,
      json: async () => ({ errors: [{ code: 10025 }] }),
    })),
  );
});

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
  const event = join(dir, "event.json");
  const outputs = join(dir, "outputs");
  await writeFile(
    event,
    JSON.stringify({
      repository: { ...repo, default_branch: "develop" },
      workflow_run: responses()["actions/runs/9"],
    }),
  );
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
  const lifecycle = join(import.meta.dirname, "lifecycle.mjs");
  const env = {
    PATH: dir,
    GITHUB_OUTPUT: outputs,
    GITHUB_EVENT_PATH: event,
    GITHUB_EVENT_NAME: "workflow_run",
  };
  execFileSync(process.execPath, [lifecycle, "resolve"], { env });
  execFileSync(
    process.execPath,
    [lifecycle, "verify", "7", "9", sha, trusted],
    { env },
  );
  const result = await readFile(outputs, "utf8");
  assert.match(result, /mode=publish/);
  assert.match(result, /artifact=23/);
  assert(result.includes("digest=" + artifact.digest));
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
