import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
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
  discoverPreviews,
  reconcileOne,
  selectPublication,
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
      created_at: "2026-12-01T12:00:00Z",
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
    "issues/7/timeline?per_page=100&page=1": [],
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
      status: "completed",
      repository: repo,
      head_repository: repo,
      pull_requests: [],
    },
  };
  const get = () => event.workflow_run;
  assert.deepEqual(resolve(event, "workflow_run", get), { mode: "reconcile" });
  const trustedRun = structuredClone(event.workflow_run);
  trustedRun.pull_requests = [{ number: 7 }];
  const associated = (path) =>
    path === "actions/runs/31" ? trustedRun : responses()[path];
  for (const associations of [undefined, [], [{ number: 7 }, { number: 8 }]]) {
    event.workflow_run.pull_requests = associations;
    assert.deepEqual(resolve(event, "workflow_run", associated), {
      mode: "reconcile",
    });
  }
  event.workflow_run.pull_requests = [{ number: 999 }];
  assert.deepEqual(resolve(event, "workflow_run", associated), {
    mode: "cleanup",
    pr: "7",
  });
  assert.deepEqual(
    resolve(event, "workflow_run", (path) =>
      path === "actions/runs/31" ? trustedRun : undefined,
    ),
    { mode: "reconcile" },
  );
  event.workflow_run.head_repository = { full_name: "fork/sniffy" };
  assert.throws(() => resolve(event, "workflow_run", get));
});

// Benign fixture of the official native Preview schema (not the Builds API).
const account = "a".repeat(32);
const parentId = "b".repeat(32);
const cfBase = `https://api.cloudflare.com/client/v4/accounts/${account}/workers`;
const listBase = `${cfBase}/workers/${parentId}/previews`;
const cfArgs = { account, token: "fixture-token", subdomain: "fixture" };
const preview = (name, number, slug = name) => ({
  id: number.toString(16).padStart(32, "0"),
  name,
  slug,
  created_on: "2026-12-01T00:00:00Z",
  updated_on: "2026-12-01T00:00:00Z",
  deployed_on: null,
  tags: [],
  logpush: false,
  observability: {},
  tail_consumers: [],
  urls: [],
});
const cfSuccess = (result, extras = {}) => ({
  ok: true,
  status: 200,
  json: async () => ({
    success: true,
    errors: [],
    messages: [],
    result,
    ...extras,
  }),
});
const cfMissing = (code) => ({
  ok: false,
  status: 404,
  json: async () => ({
    success: false,
    errors: [{ code }],
    messages: [],
    result: null,
  }),
});

function nativeFixture(
  items,
  {
    perPage = 100,
    parentMissing = false,
    wrongAccount = false,
    wrongWorker = false,
    mutatePage = (x) => x,
    deleteFails = false,
    afterDelete = () => {},
  } = {},
) {
  const calls = [];
  const request = async (url, options) => {
    calls.push([url, options.method || "GET"]);
    assert.equal(options.redirect, "error");
    if (url === `${cfBase}/subdomain`)
      return cfSuccess({ subdomain: wrongAccount ? "other" : "fixture" });
    if (url === `${cfBase}/workers/sniffy-site-preview`)
      return parentMissing
        ? cfMissing(10007)
        : cfSuccess({
            id: parentId,
            name: wrongWorker ? "other" : "sniffy-site-preview",
          });
    if (options.method === "DELETE") {
      assert(url.startsWith(listBase + "/"));
      if (deleteFails)
        return {
          ok: false,
          status: 403,
          json: async () => ({ success: false, errors: [{ code: 10000 }] }),
        };
      const idx = items.findIndex((i) => url === `${listBase}/${i.id}`);
      assert(idx >= 0);
      items.splice(idx, 1);
      afterDelete();
      return cfSuccess(null);
    }
    assert(url.startsWith(listBase + "?"));
    const query = new URL(url).searchParams;
    assert.equal(query.get("per_page"), "100");
    assert.equal(query.get("order_by"), "name");
    assert.equal(query.get("order"), "asc");
    const page = Number(query.get("page"));
    const result = items.slice((page - 1) * perPage, page * perPage);
    return cfSuccess(result, {
      result_info: mutatePage({
        page,
        per_page: perPage,
        count: result.length,
        total_count: items.length,
        total_pages: Math.ceil(items.length / perPage),
      }),
    });
  };
  return { request, calls };
}

test("native inventory uses page/count metadata, validates parent and account, filters exact names", async () => {
  const fixture = nativeFixture(
    [
      preview("pr-7", 7),
      preview("old-feature", 3),
      preview("pr-0", 4),
      preview("pr-9007199254740992", 5),
      preview("pr-8", 8),
    ],
    { perPage: 2 },
  );
  const result = await inventoryPreviews(
    account,
    "fixture-token",
    "fixture",
    fixture.request,
  );
  assert.deepEqual([...result.previews.keys()], ["7", "8"]);
  assert.equal(fixture.calls.length, 5);
  for (const options of [{ parentMissing: true }, {}]) {
    const fixture = nativeFixture([], options);
    assert.equal(
      (
        await inventoryPreviews(
          account,
          "fixture-token",
          "fixture",
          fixture.request,
        )
      ).previews.size,
      0,
    );
  }
  for (const options of [
    { wrongAccount: true },
    { wrongWorker: true },
    { mutatePage: () => undefined },
    { mutatePage: (i) => ({ ...i, page: 2 }) },
    { mutatePage: (i) => ({ ...i, total_count: 2 }) },
    { mutatePage: (i) => ({ ...i, total_pages: 3 }) },
    { mutatePage: (i) => ({ ...i, count: 0 }) },
    { mutatePage: (i) => ({ ...i, per_page: 0 }) },
  ]) {
    const fixture = nativeFixture([preview("pr-7", 7)], options);
    await assert.rejects(
      inventoryPreviews(account, "fixture-token", "fixture", fixture.request),
    );
    assert(!fixture.calls.some(([, method]) => method === "DELETE"));
  }
  const duplicate = nativeFixture([preview("pr-7", 7), preview("pr-7", 8)], {
    perPage: 1,
  });
  await assert.rejects(
    inventoryPreviews(account, "fixture-token", "fixture", duplicate.request),
  );
  const differentSlug = nativeFixture([preview("pr-7", 7, "not-pr-7")]);
  await assert.rejects(
    inventoryPreviews(
      account,
      "fixture-token",
      "fixture",
      differentSlug.request,
    ),
  );
});

test("native list failures are redacted and fail closed, including on a later page", async () => {
  const sentinel = "NEVER-LOG-FIXTURE-PAYLOAD";
  const failure = (status, body) => ({
    ok: status === 200,
    status,
    json: async () => body,
  });
  const scenarios = [
    [
      () =>
        failure(403, {
          success: false,
          errors: [
            {
              code: 10000,
              message: sentinel,
              documentation_url: listBase,
              source: { pointer: account },
            },
            { code: "10001" },
            { code: 1000.5 },
            { code: 10002 },
          ],
          messages: [{ code: 10003, message: "fixture-token" }],
          result: { id: parentId, name: "pr-7", payload: sentinel },
        }),
      /HTTP status=403; Cloudflare error codes=\[10000,10002\].*"successFalse":true/,
    ],
    [
      () => failure(503, { success: true, errors: [], result: [] }),
      /HTTP status=503.*"httpOk":false/,
    ],
    [
      () =>
        failure(200, {
          success: false,
          errors: [{ code: 10000, message: sentinel }],
          result: [],
        }),
      /HTTP status=200.*"successFalse":true/,
    ],
    [
      () =>
        failure(200, {
          success: true,
          errors: [{ code: 10000, message: sentinel }],
          result: [],
        }),
      /HTTP status=200.*"errorsEmpty":false/,
    ],
    [
      () => failure(200, { success: true, errors: sentinel, result: [] }),
      /HTTP status=200.*"errorsArray":false/,
    ],
    [
      () =>
        failure(200, {
          success: true,
          errors: [],
          result: { private: sentinel },
        }),
      /HTTP status=200.*"resultArray":false/,
    ],
    [() => failure(200, null), /HTTP status=200.*"envelopeObject":false/],
    [
      () =>
        failure(200, {
          success: true,
          errors: [],
          result: [],
          result_info: sentinel,
        }),
      /Incomplete preview pagination.*"resultInfoObject":false/,
    ],
    [
      () => ({
        ok: false,
        status: 502,
        json: async () => {
          throw new Error(sentinel);
        },
      }),
      /Invalid JSON.*HTTP status=502/,
    ],
    [
      () => {
        throw new Error(sentinel);
      },
      /Request failed.*HTTP status=none/,
    ],
  ];
  for (const [reply, expected] of scenarios) {
    const fixture = nativeFixture([preview("pr-7", 7), preview("pr-8", 8)], {
      perPage: 1,
    });
    let listCalls = 0;
    const request = async (url, options) => {
      if (url.startsWith(listBase + "?") && ++listCalls === 2) return reply();
      return fixture.request(url, options);
    };
    await assert.rejects(
      discoverPreviews({
        account,
        token: "fixture-token",
        subdomain: "fixture",
        request,
        get: () => assert.fail("Incomplete inventory must not consult GitHub"),
      }),
      (error) => {
        assert.match(error.message, /^workers\.previews\.list:/);
        assert.match(error.message, expected);
        for (const forbidden of [
          sentinel,
          account,
          parentId,
          listBase,
          "fixture-token",
          "pr-7",
        ])
          assert(!error.stack.includes(forbidden));
        assert.equal(error.cause, undefined);
        return true;
      },
    );
    assert.equal(listCalls, 2);
    assert(!fixture.calls.some(([, method]) => method === "DELETE"));
  }
});

const oldMarked = {
  id: 12,
  user: { id: 41898282, login: "github-actions[bot]" },
  issue_url: "https://api.github.com/repos/sniffy/sniffy/issues/7",
  body: "<!-- sniffy-website-preview -->\nWebsite preview for old\n\n- [Latest PR preview](https://example.invalid)",
};
const commentInventory =
  "issues/comments?per_page=100&page=1&sort=created&direction=asc";
test("hint-free sweep discovers marked comment after successful deletion and failed retirement", async () => {
  const fixture = nativeFixture([preview("pr-7", 7), preview("pr-8", 8)]);
  let pr7 = { ...responses()["pulls/7"], state: "closed" };
  const get = (path) => {
    if (
      path === commentInventory ||
      path === "issues/7/comments?per_page=100&page=1"
    )
      return [oldMarked];
    if (path === "pulls/7") return pr7;
    if (path === "pulls/8") return { ...responses()["pulls/7"], number: 8 };
    throw new Error("unknown fixture path");
  };
  const first = await reconcileOne({
    ...cfArgs,
    pr: "7",
    request: fixture.request,
    get,
  });
  assert.deepEqual(first, { absent: true, deleted: true });
  // Failed GitHub write leaves the marked comment discoverable, independent of CF inventory.
  assert.throws(
    () =>
      comment(
        "7",
        null,
        () => true,
        get,
        () => false,
      ),
    /Could not update/,
  );
  const sweep = await discoverPreviews({
    ...cfArgs,
    request: fixture.request,
    get,
  });
  assert.deepEqual(sweep.candidates, ["7"]);
  assert.deepEqual(sweep.preserved, ["8"]);
  assert.deepEqual(
    await reconcileOne({ ...cfArgs, pr: "7", request: fixture.request, get }),
    { absent: true, deleted: false },
  );
  // Reopened after deletion: retire dead links while still holding the PR lock.
  pr7 = { ...pr7, state: "open" };
  assert.deepEqual(
    (await discoverPreviews({ ...cfArgs, request: fixture.request, get }))
      .candidates,
    ["7"],
  );
  let updated;
  comment(
    "7",
    null,
    () => true,
    get,
    (_path, _method, payload) => {
      updated = payload.body;
      return true;
    },
  );
  assert.match(updated, /removed/);
  assert(!updated.includes("https://"));
  assert.equal(
    fixture.calls.filter(([, method]) => method === "DELETE").length,
    1,
  );
});

test("reconciliation preserves open or reopened PRs, fails closed on lookup and deletion failures", async () => {
  const closed = { ...responses()["pulls/7"], state: "closed" };
  const open = { ...closed, state: "open" };
  for (const get of [
    () => open,
    (() => {
      let n = 0;
      return () => (++n === 1 ? closed : open);
    })(),
  ]) {
    const fixture = nativeFixture([preview("pr-7", 7)]);
    assert.deepEqual(
      await reconcileOne({ ...cfArgs, pr: "7", request: fixture.request, get }),
      { absent: false, deleted: false },
    );
    assert(!fixture.calls.some(([, method]) => method === "DELETE"));
  }
  for (const get of [
    () => {
      throw new Error("404");
    },
    () => ({ ...closed, number: 8 }),
    () => ({ ...closed, head: { repo: { full_name: "fork/sniffy" } } }),
  ]) {
    const fixture = nativeFixture([preview("pr-7", 7)]);
    await assert.rejects(
      reconcileOne({ ...cfArgs, pr: "7", request: fixture.request, get }),
    );
    assert(!fixture.calls.some(([, method]) => method === "DELETE"));
  }
  const failed = nativeFixture([preview("pr-7", 7)], { deleteFails: true });
  await assert.rejects(
    reconcileOne({
      ...cfArgs,
      pr: "7",
      request: failed.request,
      get: () => closed,
    }),
    /deletion failed/,
  );
  let state = closed;
  const reopened = nativeFixture([preview("pr-7", 7)], {
    afterDelete: () => {
      state = open;
    },
  });
  assert.deepEqual(
    await reconcileOne({
      ...cfArgs,
      pr: "7",
      request: reopened.request,
      get: () => state,
    }),
    { absent: true, deleted: true },
  );
  const lookups = await discoverPreviews({
    ...cfArgs,
    request: nativeFixture([preview("pr-7", 7)]).request,
    get: (path) => {
      if (path === commentInventory) return [];
      throw new Error("404");
    },
  });
  assert.deepEqual(lookups.candidates, []);
  assert.equal(lookups.errors.length, 1);
});

test("same-PR replacement recovers only latest eligible post-reopen CI; late completions cannot publish closed PRs", () => {
  const r = responses();
  const get = (path) => r[path];
  assert.deepEqual(selectPublication("7", get), { sha, run: "9" });
  r["pulls/7"].state = "closed";
  assert.equal(selectPublication("7", get), null);
  r["pulls/7"].state = "open";
  r["issues/7/timeline?per_page=100&page=1"] = [
    { event: "reopened", created_at: "2026-12-01T13:00:00Z" },
  ];
  assert.equal(selectPublication("7", get), null);
  assert.throws(
    () => verifyCurrent("7", "9", sha, trusted, get),
    /predates PR reopen/,
  );
  const runList =
    r[
      `actions/workflows/pr.yml/runs?event=pull_request&head_sha=${sha}&per_page=100`
    ];
  runList.total_count = 2;
  runList.workflow_runs.push({ id: 10 });
  r["actions/runs/10"] = {
    ...r["actions/runs/9"],
    id: 10,
    created_at: "2026-12-01T14:00:00Z",
  };
  assert.deepEqual(selectPublication("7", get), { sha, run: "10" });
  r["actions/runs/10"].conclusion = "failure";
  assert.equal(selectPublication("7", get), null);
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

test("publish CLI advertises both HTTP-verified links only after the guarded comment upsert", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "preview-publication-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stable = "https://pr-7-sniffy-site-preview.fixture.workers.dev";
  const exact = "https://abc-sniffy-site-preview.fixture.workers.dev";
  const fixture = join(dir, "responses.json");
  const commentWrite = join(dir, "comment");
  const summary = join(dir, "summary");
  const verified = join(dir, "verified");
  const published = join(dir, "published");
  const index = join(dir, "index.html");
  const wrangler = join(dir, "wrangler.ndjson");
  const fetchFixture = join(dir, "fetch.mjs");
  await writeFile(index, "<h1>Fixture</h1>");
  await writeFile(
    wrangler,
    JSON.stringify({
      type: "preview",
      worker_name: "sniffy-site-preview",
      preview_name: "pr-7",
      preview_urls: [stable],
      deployment_urls: [exact],
    }),
  );
  await writeFile(
    fetchFixture,
    `globalThis.fetch = async (url, { redirect }) => {
  if (redirect !== 'error' || ![${JSON.stringify(stable)}, ${JSON.stringify(exact)}].includes(url)) throw Error('unexpected fixture request');
  const wrong = process.env.FIXTURE_WRONG_BYTES && url === ${JSON.stringify(exact)};
  return new Response(wrong ? 'wrong bytes' : '<h1>Fixture</h1>', { headers: { 'x-robots-tag': 'noindex' } });
};`,
  );
  await writeFile(
    join(dir, "gh"),
    `#!${process.execPath}
const fs = require('node:fs');
const [, , command, ...args] = process.argv;
if (command !== 'api') process.exit(1);
if (args[0] === '-X') {
  if (process.env.FIXTURE_COMMENT_FAILURE) process.exit(1);
  const body = JSON.parse(fs.readFileSync(0, 'utf8')).body;
  fs.writeFileSync(${JSON.stringify(commentWrite)}, JSON.stringify({ args, body }), { flag: 'wx' });
} else {
  const response = JSON.parse(fs.readFileSync(${JSON.stringify(fixture)}, 'utf8'))[args[0].replace(/^repos\\/sniffy\\/sniffy\\//, '')];
  if (response === undefined) process.exit(1);
  process.stdout.write(JSON.stringify(response));
}`,
    { mode: 0o700 },
  );
  const env = {
    PATH: dir,
    CF_PREVIEW_SUBDOMAIN: "fixture",
    PREVIEW_INDEX: index,
    WRANGLER_OUTPUT_FILE_PATH: wrangler,
    GITHUB_STEP_SUMMARY: summary,
  };
  const lifecycle = join(import.meta.dirname, "lifecycle.mjs");
  const verifyUrls = (overrides) =>
    spawnSync(
      process.execPath,
      ["--import", fetchFixture, lifecycle, "urls", "7"],
      {
        env: { ...env, GITHUB_OUTPUT: verified, ...overrides },
        encoding: "utf8",
      },
    );
  const badBytes = verifyUrls({ FIXTURE_WRONG_BYTES: "1" });
  assert.equal(badBytes.status, 1);
  assert.match(badBytes.stderr, /Preview returned different homepage bytes/);
  await assert.rejects(readFile(verified), { code: "ENOENT" });
  const verifiedResult = verifyUrls();
  assert.equal(verifiedResult.status, 0, verifiedResult.stderr);
  const verifiedLinks = await readFile(verified, "utf8");
  assert.equal(verifiedLinks, `stable=${stable}\nexact=${exact}\n`);
  const urls = Object.fromEntries(
    verifiedLinks
      .trimEnd()
      .split("\n")
      .map((line) => line.split("=")),
  );
  const announce = (overrides) =>
    spawnSync(
      process.execPath,
      [lifecycle, "comment", "7", "9", sha, trusted],
      {
        env: {
          ...env,
          GITHUB_OUTPUT: published,
          STABLE: urls.stable,
          EXACT: urls.exact,
          EXPECTED_ARTIFACT: String(artifact.id),
          EXPECTED_DIGEST: artifact.digest,
          ...overrides,
        },
        encoding: "utf8",
      },
    );
  const current = responses();
  current["issues/7/comments?per_page=100&page=1"] = [oldMarked];
  for (const [state, overrides, error] of [
    [
      { ...current, "pulls/7": { ...current["pulls/7"], state: "closed" } },
      {},
      /Open PR targeting develop required/,
    ],
    [
      {
        ...current,
        "pulls/7": {
          ...current["pulls/7"],
          head: { repo: { full_name: "fork/sniffy" }, sha },
        },
      },
      {},
      /Public same-repository PR required/,
    ],
    [
      current,
      { EXPECTED_ARTIFACT: "99" },
      /Artifact changed after publication/,
    ],
    [
      current,
      { EXACT: "https://abc-sniffy-site-preview.other.workers.dev" },
      /Unexpected deployment host/,
    ],
    [
      current,
      { FIXTURE_COMMENT_FAILURE: "1" },
      /Could not update preview comment/,
    ],
  ]) {
    await writeFile(fixture, JSON.stringify(state));
    const result = announce(overrides);
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    for (const file of [commentWrite, summary, published]) {
      await assert.rejects(readFile(file), { code: "ENOENT" });
    }
  }
  const result = announce();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  const write = JSON.parse(await readFile(commentWrite, "utf8"));
  assert.deepEqual(write.args, [
    "-X",
    "PATCH",
    "repos/sniffy/sniffy/issues/comments/12",
    "--input",
    "-",
  ]);
  assert.match(
    write.body,
    /^<!-- sniffy-website-preview -->\nWebsite preview for /,
  );
  const links = `- [Latest PR preview](${stable})\n- [Exact deployment](${exact})`;
  assert(write.body.includes(links));
  const markdown = await readFile(summary, "utf8");
  assert(
    markdown.includes(`## Website preview for PR #7\n\nPR head \`${sha}\``),
  );
  assert(markdown.includes(links));
  assert.equal(await readFile(published, "utf8"), `exact=${exact}\n`);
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
  const previewId = preview("pr-7", 7).id;
  const request = async (url, options) => {
    assert.equal(url, `${listBase}/${previewId}`);
    assert.equal(options.method, "DELETE");
    assert.equal(options.redirect, "error");
    return {
      ok: false,
      status: 404,
      json: async () => ({ success: false, errors: [{ code: 10025 }] }),
    };
  };
  await deletePreview(listBase, previewId, "fixture", request);
  await assert.rejects(deletePreview(listBase, "../7", "fixture", request));
  await assert.rejects(
    deletePreview(
      "https://example.invalid/previews",
      previewId,
      "fixture",
      request,
    ),
  );
  await assert.rejects(
    deletePreview(listBase, previewId, "fixture", async () => ({
      ok: false,
      status: 403,
      json: async () => ({ success: false, errors: [{ code: 10025 }] }),
    })),
  );
});

test("explicit null error/message metadata remains invalid for non-list operations", async () => {
  const nullMetadata = { errors: null, messages: null };
  for (const [url, check] of [
    [`${cfBase}/subdomain`, /Unexpected preview account subdomain/],
    [`${cfBase}/workers/sniffy-site-preview`, /Unexpected preview Worker/],
  ]) {
    const fixture = nativeFixture([]);
    await assert.rejects(
      inventoryPreviews(account, "fixture-token", "fixture", async (u, o) => {
        const response = await fixture.request(u, o);
        return u === url
          ? cfSuccess((await response.json()).result, nullMetadata)
          : response;
      }),
      check,
    );
    assert(!fixture.calls.some(([url]) => url.startsWith(listBase)));
  }
  await assert.rejects(
    deletePreview(listBase, preview("pr-7", 7).id, "fixture-token", async () =>
      cfSuccess(null, nullMetadata),
    ),
    /Preview deletion failed/,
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
  execFileSync(process.execPath, [lifecycle, "state", "7"], { env });
  execFileSync(process.execPath, [lifecycle, "select", "7"], { env });
  execFileSync(
    process.execPath,
    [lifecycle, "verify", "7", "9", sha, trusted],
    { env },
  );
  const result = await readFile(outputs, "utf8");
  assert.match(result, /mode=publish/);
  assert.match(result, /prs=\["7"\]/);
  assert.match(result, /state=open/);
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

test("manual inventory/apply entry point discovers absent marked previews using only fixtures", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "preview-recovery-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const event = join(dir, "event.json"),
    outputs = join(dir, "outputs"),
    summary = join(dir, "summary");
  const pr = { ...responses()["pulls/7"], state: "closed" };
  await writeFile(
    join(dir, "responses.json"),
    JSON.stringify({
      [commentInventory]: [oldMarked],
      "pulls/7": pr,
      "pulls/8": { ...pr, number: 8, state: "open" },
      "pulls/9": { ...pr, number: 9 },
      "pulls/10": { ...pr, number: 10, state: "open" },
    }),
  );
  await writeFile(
    join(dir, "gh"),
    `#!${process.execPath}
const fs=require('node:fs');const [, ,cmd,path]=process.argv;
if(process.env.FIXTURE_FORBID_GITHUB)process.exit(1);
if(cmd!=='api'||!path.startsWith('repos/sniffy/sniffy/'))process.exit(1);
const key=path.slice('repos/sniffy/sniffy/'.length);
process.stdout.write(JSON.stringify(JSON.parse(fs.readFileSync(__dirname+'/responses.json'))[key]));
`,
    { mode: 0o700 },
  );
  const fetchFixture = join(dir, "fetch.mjs");
  await writeFile(
    fetchFixture,
    `globalThis.fetch = async (url, options) => {
  if (options.method || !url.startsWith(${JSON.stringify(cfBase)})) throw Error('unexpected fixture request');
  let result, result_info;
  if (url === ${JSON.stringify(cfBase + "/subdomain")}) result = {subdomain:'fixture'};
  else if (url === ${JSON.stringify(cfBase + "/workers/sniffy-site-preview")}) result = {name:'sniffy-site-preview',id:${JSON.stringify(parentId)}};
  else if (url.startsWith(${JSON.stringify(listBase + "?")})) {
    if (process.env.FIXTURE_LIST_FAILURE) return {ok:false,status:403,json:async()=>({success:false,errors:[{code:10000,message:'NEVER-LOG-FIXTURE-PAYLOAD'}],result:null})};
    if (process.env.FIXTURE_LIST_PAGES) {
      const body=JSON.parse(process.env.FIXTURE_LIST_PAGES)[Number(new URL(url).searchParams.get('page'))-1];
      if (!body) throw Error('unexpected fixture page');
      const status=Number(process.env.FIXTURE_LIST_STATUS || 200);
      return {ok:status>=200&&status<300,status,json:async()=>body};
    }
    result=[]; result_info={page:1,per_page:100,count:0,total_count:0,total_pages:0};
  }
  else throw Error('unexpected fixture URL');
  return {ok:true,status:200,json:async()=>({success:true,errors:[],messages:[],result,result_info})};
};`,
  );
  const lifecycle = join(import.meta.dirname, "lifecycle.mjs");
  const env = {
    PATH: dir,
    GITHUB_EVENT_PATH: event,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_OUTPUT: outputs,
    GITHUB_STEP_SUMMARY: summary,
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_API_TOKEN: "fixture-token",
    CF_PREVIEW_SUBDOMAIN: "fixture",
  };
  for (const mode of ["inventory", "apply"]) {
    await writeFile(
      event,
      JSON.stringify({
        repository: { ...repo, default_branch: "develop" },
        inputs: { mode },
      }),
    );
    execFileSync(process.execPath, [lifecycle, "resolve"], { env });
    execFileSync(
      process.execPath,
      ["--import", fetchFixture, lifecycle, "discover"],
      { env },
    );
  }
  const result = await readFile(outputs, "utf8");
  assert.match(result, /mode=reconcile\napply=false\nprs=\["7"\]/);
  assert.match(result, /mode=reconcile\napply=true\nprs=\["7"\]/);
  assert.match(
    await readFile(summary, "utf8"),
    /Inventory: 0\n- Candidates: 7/,
  );
  execFileSync(
    process.execPath,
    ["--import", fetchFixture, lifecycle, "reconcile-one", "7"],
    { env },
  );
  assert.match(await readFile(outputs, "utf8"), /absent=true\ndeleted=false/);
  const beforeFailure = await readFile(outputs, "utf8");
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        ["--import", fetchFixture, lifecycle, "discover"],
        {
          env: { ...env, FIXTURE_LIST_FAILURE: "1" },
          stdio: "pipe",
        },
      ),
    (error) => {
      const stderr = error.stderr.toString();
      assert.equal(error.status, 1);
      assert.match(
        stderr,
        /workers\.previews\.list: Preview inventory failed.*HTTP status=403; Cloudflare error codes=\[10000\]/,
      );
      for (const forbidden of [
        "NEVER-LOG-FIXTURE-PAYLOAD",
        account,
        parentId,
        listBase,
        "fixture-token",
      ])
        assert(!stderr.includes(forbidden));
      return true;
    },
  );
  assert.equal(await readFile(outputs, "utf8"), beforeFailure);

  await t.test(
    "list envelope and pagination diagnostics remain redacted",
    async () => {
      const sentinel = "NEVER-LOG-FIXTURE-PAYLOAD";
      const unknownKey = "NEVER-LOG-UNKNOWN-KEY";
      const item = { ...preview("pr-7", 7), [unknownKey]: sentinel };
      const complete = {
        success: true,
        errors: [],
        messages: [],
        result: [item],
        result_info: {
          page: 1,
          per_page: 1,
          total_count: 1,
          count: 1,
          total_pages: 1,
          [unknownKey]: sentinel,
        },
        [unknownKey]: sentinel,
      };
      const first = {
        ...complete,
        result: [preview("unrelated-branch", 8)],
        result_info: {
          ...complete.result_info,
          total_count: 2,
          total_pages: 2,
        },
      };
      const second = {
        ...complete,
        result_info: { ...first.result_info, page: 2 },
      };
      const invoke = (pages, forbidGitHub = false) =>
        execFileSync(
          process.execPath,
          ["--import", fetchFixture, lifecycle, "discover"],
          {
            env: {
              ...env,
              FIXTURE_LIST_PAGES: JSON.stringify(pages),
              ...(forbidGitHub ? { FIXTURE_FORBID_GITHUB: "1" } : {}),
            },
            stdio: "pipe",
          },
        );
      // An ordinary complete paginated response still succeeds through the CLI.
      invoke([first, second]);
      // Messages are not part of the existing acceptance predicate.
      invoke([{ ...complete, messages: undefined }]);
      assert.match(
        await readFile(summary, "utf8"),
        /Inventory: 1\n- Candidates: 7/,
      );
      assert.match(await readFile(outputs, "utf8"), /prs=\["7"\]\n$/);
      const beforeOutputs = await readFile(outputs, "utf8");
      const beforeSummary = await readFile(summary, "utf8");

      const omitted = { ...complete, errors: undefined, messages: undefined };
      const scenarios = [
        {
          pages: [omitted],
          check: "Preview inventory failed",
          errorsKind: "missing",
          messagesKind: "missing",
        },
        {
          pages: [{ ...complete, errors: null, messages: undefined }],
          check: "Preview inventory failed",
          errorsKind: "null",
          messagesKind: "missing",
        },
        {
          pages: [
            {
              ...complete,
              errors: { [unknownKey]: sentinel },
              messages: sentinel,
            },
          ],
          check: "Preview inventory failed",
          errorsKind: "object",
          messagesKind: "string",
        },
        {
          pages: [
            { ...complete, errors: [{ code: 10000, message: sentinel }] },
          ],
          check: "Preview inventory failed",
          errorsKind: "array",
          messagesKind: "array",
          codes: "10000",
        },
        {
          pages: [{ ...complete, result_info: undefined }],
          check: "Incomplete preview pagination",
          errorsKind: "array",
          messagesKind: "array",
          infoKind: "missing",
          pagination: Object.fromEntries(
            ["page", "per_page", "total_count", "count", "total_pages"].map(
              (key) => [key, { kind: "missing" }],
            ),
          ),
        },
        {
          pages: [
            {
              ...complete,
              result_info: {
                page: sentinel,
                per_page: false,
                total_count: 987654321,
                count: { [unknownKey]: sentinel },
                total_pages: [sentinel],
                [unknownKey]: sentinel,
              },
            },
          ],
          check: "Incomplete preview pagination",
          errorsKind: "array",
          messagesKind: "array",
          pagination: {
            page: { kind: "string" },
            per_page: { kind: "boolean" },
            total_count: { kind: "number" },
            count: { kind: "object" },
            total_pages: { kind: "array" },
          },
        },
        {
          pages: [
            {
              ...complete,
              result_info: {
                page: null,
                per_page: -321,
                total_count: 10_000,
                count: 99.75,
                total_pages: 0,
              },
            },
          ],
          check: "Incomplete preview pagination",
          errorsKind: "array",
          messagesKind: "array",
          pagination: {
            page: { kind: "null" },
            per_page: { kind: "number" },
            total_count: { kind: "number", value: 10_000 },
            count: { kind: "number" },
            total_pages: { kind: "number", value: 0 },
          },
        },
        {
          pages: [
            first,
            {
              ...second,
              result_info: { ...second.result_info, total_count: 3 },
            },
          ],
          check: "Invalid or incomplete preview pagination",
          errorsKind: "array",
          messagesKind: "array",
          pagination: {
            total_count: { kind: "number", value: 3 },
            page: { kind: "number", value: 2 },
          },
        },
      ];
      for (const scenario of scenarios) {
        assert.throws(
          () => invoke(scenario.pages, true),
          (error) => {
            assert.equal(error.status, 1);
            const stderr = error.stderr.toString();
            const match = stderr.match(
              /workers\.previews\.list: ([^\n]+?) \(HTTP status=200; Cloudflare error codes=\[([^\]]*)\]; (\{[^\n]*\})\)/,
            );
            assert(match, "Expected sanitized list diagnostic");
            assert.equal(match[1], scenario.check);
            assert.equal(match[2], scenario.codes ?? "");
            const structure = JSON.parse(match[3]);
            assert.deepEqual(structure.envelopeKinds, {
              success: "boolean",
              errors: scenario.errorsKind,
              messages: scenario.messagesKind,
              result: "array",
              result_info: scenario.infoKind ?? "object",
            });
            const number = (value) => ({ kind: "number", value });
            const later = scenario.pages.length === 2;
            assert.deepEqual(structure.pagination, {
              requestedPage: later ? 2 : 1,
              ...(later ? { expectedTotalCount: 2, expectedPerPage: 1 } : {}),
              resultLength: 1,
              page: number(1),
              per_page: number(1),
              total_count: number(later ? 2 : 1),
              count: number(1),
              total_pages: number(later ? 2 : 1),
              ...scenario.pagination,
            });
            for (const forbidden of [
              sentinel,
              unknownKey,
              account,
              parentId,
              listBase,
              "fixture-token",
              "pr-7",
              item.id,
              "unrelated-branch",
              "987654321",
              "-321",
              "99.75",
            ])
              assert(!stderr.includes(forbidden), `Leaked fixture data`);
            return true;
          },
        );
        assert.equal(await readFile(outputs, "utf8"), beforeOutputs);
        assert.equal(await readFile(summary, "utf8"), beforeSummary);
      }
    },
  );

  await t.test(
    "observed live null/null list envelope through inventory CLI",
    async () => {
      const live = {
        success: true,
        errors: null,
        messages: null,
        result: [7, 8, 9, 10].map((id) => preview(`pr-${id}`, id)),
        result_info: { page: 1, per_page: 100, total_count: 4, count: 4 },
      };
      const invoke = (pages, status = 200, forbidGitHub = false) =>
        execFileSync(
          process.execPath,
          ["--import", fetchFixture, lifecycle, "discover"],
          {
            env: {
              ...env,
              FIXTURE_LIST_PAGES: JSON.stringify(pages),
              FIXTURE_LIST_STATUS: String(status),
              ...(forbidGitHub ? { FIXTURE_FORBID_GITHUB: "1" } : {}),
            },
            stdio: "pipe",
          },
        );
      invoke([live]);
      const beforeOutputs = await readFile(outputs, "utf8");
      const beforeSummary = await readFile(summary, "utf8");
      assert.match(beforeOutputs, /prs=\["7","9"\]\n$/);
      assert.match(
        beforeSummary,
        /Inventory: 4\n- Candidates: 7, 9\n- Preserved: 8, 10\n- Errors: none\n$/,
      );
      const page = (changes) => ({
        ...live,
        result_info: { ...live.result_info, ...changes },
      });
      const envelopeFailure = /Preview inventory failed/;
      const metadataFailure = /Incomplete preview pagination/;
      const completenessFailure = /Invalid or incomplete preview pagination/;
      const first = {
        ...page({ per_page: 2, count: 2 }),
        result: live.result.slice(0, 2),
      };
      const second = {
        ...page({ page: 2, per_page: 2, count: 2 }),
        result: live.result.slice(2),
      };
      const scenarios = [
        [[live], envelopeFailure, 403],
        [[{ ...live, success: false }], envelopeFailure],
        [[{ ...live, success: undefined }], envelopeFailure],
        [[{ ...live, success: "true" }], envelopeFailure],
        [[{ ...live, errors: undefined }], envelopeFailure],
        [[{ ...live, messages: undefined }], envelopeFailure],
        [[{ ...live, messages: [] }], envelopeFailure],
        [[{ ...live, messages: "NEVER-LOG-FIXTURE-PAYLOAD" }], envelopeFailure],
        [[{ ...live, errors: {} }], envelopeFailure],
        [[{ ...live, errors: [{ code: 10000 }] }], envelopeFailure],
        [[{ ...live, result: undefined }], envelopeFailure],
        [[{ ...live, result: {} }], envelopeFailure],
        [[{ ...live, result_info: undefined }], metadataFailure],
        [[page({ page: 2 })], metadataFailure],
        [[page({ per_page: 0 })], metadataFailure],
        [[page({ total_count: "4" })], metadataFailure],
        [[page({ count: 3 })], completenessFailure],
        [[page({ total_pages: 2 })], completenessFailure],
        [[page({ total_count: 5 })], completenessFailure],
        [[{ ...live, result: [] }], completenessFailure],
        [
          [first, { ...second, result: second.result.slice(0, 1) }],
          completenessFailure,
        ],
        [
          [
            first,
            {
              ...second,
              result_info: { ...second.result_info, total_count: 5 },
            },
          ],
          completenessFailure,
        ],
        [
          [{ ...live, result: [...live.result.slice(0, 3), live.result[0]] }],
          /Ambiguous Preview inventory/,
        ],
        [
          [
            {
              ...live,
              result: [
                ...live.result.slice(0, 3),
                preview("pr-10", 10, "other"),
              ],
            },
          ],
          /Unexpected Preview slug/,
        ],
      ];
      for (const [pages, check, status] of scenarios) {
        assert.throws(
          () => invoke(pages, status, true),
          (error) => {
            assert.equal(error.status, 1);
            const stderr = error.stderr.toString();
            assert.match(stderr, check);
            for (const forbidden of [
              "NEVER-LOG-FIXTURE-PAYLOAD",
              account,
              parentId,
              listBase,
              "fixture-token",
              ...live.result.flatMap(({ id, name }) => [id, name]),
            ])
              assert(!stderr.includes(forbidden), "Leaked fixture data");
            return true;
          },
        );
        assert.equal(await readFile(outputs, "utf8"), beforeOutputs);
        assert.equal(await readFile(summary, "utf8"), beforeSummary);
      }
    },
  );
});
