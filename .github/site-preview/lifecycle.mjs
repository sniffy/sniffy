import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { api, identify } from "./prepare.mjs";

const repo = "sniffy/sniffy";
const worker = "sniffy-site-preview";
const marker = "<!-- sniffy-website-preview -->";
const shaPattern = /^[0-9a-f]{40}$/;

function numeric(value) {
  assert(
    /^[1-9][0-9]{0,15}$/.test(String(value)) &&
      Number.isSafeInteger(Number(value)),
    "Invalid ID",
  );
  return String(value);
}

function sameRepo(pr) {
  return (
    pr?.base?.ref === "develop" &&
    [pr.head?.repo, pr.base?.repo].every(
      (r) => r?.full_name === repo && r.private === false,
    )
  );
}

export function resolve(event, kind, get = api) {
  assert(
    event.repository?.full_name === repo &&
      event.repository.private === false &&
      event.repository.default_branch === "develop",
    "Unexpected repository",
  );
  let pr, sha, run, publish;
  if (kind === "schedule") return { mode: "reconcile" };
  if (kind === "workflow_run") {
    const r = event.workflow_run;
    if (r.path === ".github/workflows/website-preview-close.yml") {
      // The unprivileged workflow is only a wake-up signal.  In particular, do
      // not trust its PR association (GitHub may omit it) or any payload data.
      const trustedRun = get("actions/runs/" + numeric(r.id));
      assert(
        r.event === "pull_request" &&
          r.head_repository?.full_name === repo &&
          r.repository?.full_name === repo,
        "Unexpected cleanup notifier",
      );
      assert(
        trustedRun.id === r.id &&
          trustedRun.path === r.path &&
          trustedRun.event === r.event &&
          trustedRun.repository?.full_name === repo &&
          trustedRun.head_repository?.full_name === repo &&
          trustedRun.status === "completed",
        "Notifier identity mismatch",
      );
      // Runs sharing the automatic sweep slot must cover every pending wake-up,
      // even if the run API has gained a single association since the event.
      if (r.pull_requests?.length !== 1) return { mode: "reconcile" };
      const association =
        trustedRun.pull_requests?.length === 1 && trustedRun.pull_requests[0];
      if (association && validId(association.number)) {
        const pr = numeric(association.number);
        try {
          const current = get("pulls/" + pr);
          if (sameRepo(current) && current.number === Number(pr))
            return { mode: "cleanup", pr };
        } catch {
          // A missing/ambiguous association is never a deletion instruction.
        }
      }
      return { mode: "reconcile" };
    }
    if (
      r.event !== "pull_request" ||
      r.path !== ".github/workflows/pr.yml" ||
      r.head_repository?.full_name !== repo ||
      r.pull_requests?.length !== 1
    )
      return null;
    if (
      r.pull_requests[0].head.sha !== r.head_sha ||
      r.pull_requests[0].base.ref !== "develop"
    )
      return null;
    pr = numeric(r.pull_requests[0].number);
    sha = r.head_sha;
    run = numeric(r.id);
    publish = r.conclusion === "success" && r.run_attempt === 1;
  } else if (kind === "workflow_dispatch") {
    if (event.inputs.mode === "apply" && event.inputs.pr) {
      const pr = numeric(event.inputs.pr);
      if (isClosed(pr, get)) return { mode: "cleanup", pr };
      return null;
    }
    if (event.inputs.mode === "inventory" || event.inputs.mode === "apply")
      return {
        mode: "reconcile",
        apply: event.inputs.mode === "apply" ? "true" : "false",
      };
    pr = numeric(event.inputs.pr);
    sha = event.inputs.sha;
    run = numeric(event.inputs.run_id);
    publish = event.inputs.mode === "publish";
  } else return null;

  const current = get("pulls/" + pr);
  if (!sameRepo(current) || current.number !== Number(pr)) return null;
  if (current.state === "closed") {
    // A late completion can replace a queued close in Actions concurrency.
    return kind !== "workflow_dispatch" || publish
      ? { pr, mode: "cleanup" }
      : null;
  }
  if (
    current.state !== "open" ||
    !shaPattern.test(sha) ||
    current.head.sha !== sha ||
    (kind === "workflow_run" && !publish)
  )
    return null;
  return { pr, sha, run, mode: publish ? "publish" : "dry-run" };
}

function validId(value) {
  return (
    /^[1-9][0-9]{0,15}$/.test(String(value)) &&
    Number.isSafeInteger(Number(value))
  );
}

const cfId = /^[0-9a-f]{32}$/;

function absent(response, body, codes) {
  return (
    response.status === 404 &&
    body.success === false &&
    body.errors?.length === 1 &&
    codes.includes(body.errors[0].code)
  );
}

function success(response, body) {
  return (
    response.ok &&
    body.success === true &&
    Array.isArray(body.errors) &&
    body.errors.length === 0
  );
}

function ownField(object, key) {
  return object !== null &&
    typeof object === "object" &&
    !Array.isArray(object) &&
    Object.hasOwn(object, key)
    ? object[key]
    : undefined;
}

// Response JSON can only contain these kinds. Missing is distinct from null.
function jsonKind(value) {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

// The existing inventory bound is 100 pages of at most 100 records. Never log
// arbitrary numbers, strings, nested values or field names from the response.
function boundedPaginationNumber(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 10_000
    ? value
    : undefined;
}

function paginationField(info, key) {
  const value = ownField(info, key);
  return { kind: jsonKind(value), value: boundedPaginationNumber(value) };
}

// Only emit fixed operation/check labels, a numeric HTTP status, integer error
// codes, structural checks and allowlisted list-pagination metadata. Never
// attach a response or an exception cause.
function cfReadFailure(operation, check, response, body, pagination) {
  const status =
    Number.isInteger(response?.status) &&
    response.status >= 100 &&
    response.status <= 599
      ? response.status
      : "none";
  const errors = Array.isArray(body?.errors);
  const codes = errors
    ? body.errors
        .slice(0, 20)
        .map((error) => error?.code)
        .filter(Number.isSafeInteger)
    : [];
  const structure = {
    httpOk: response?.ok === true,
    envelopeObject:
      body !== null && typeof body === "object" && !Array.isArray(body),
    successTrue: body?.success === true,
    successFalse: body?.success === false,
    errorsArray: errors,
    errorsEmpty: errors && body.errors.length === 0,
    errorsTruncated: errors && body.errors.length > 20,
    messagesArray: Array.isArray(body?.messages),
    resultArray: Array.isArray(body?.result),
    resultInfoObject:
      body?.result_info !== null &&
      typeof body?.result_info === "object" &&
      !Array.isArray(body.result_info),
  };
  if (pagination) {
    const info = ownField(body, "result_info");
    const result = ownField(body, "result");
    structure.envelopeKinds = {
      success: jsonKind(ownField(body, "success")),
      errors: jsonKind(ownField(body, "errors")),
      messages: jsonKind(ownField(body, "messages")),
      result: jsonKind(result),
      result_info: jsonKind(info),
    };
    structure.pagination = {
      requestedPage: boundedPaginationNumber(pagination.requestedPage),
      expectedTotalCount: boundedPaginationNumber(
        pagination.expectedTotalCount,
      ),
      expectedPerPage: boundedPaginationNumber(pagination.expectedPerPage),
      resultLength: boundedPaginationNumber(
        Array.isArray(result) ? result.length : undefined,
      ),
      page: paginationField(info, "page"),
      per_page: paginationField(info, "per_page"),
      total_count: paginationField(info, "total_count"),
      count: paginationField(info, "count"),
      total_pages: paginationField(info, "total_pages"),
    };
  }
  return `${operation}: ${check} (HTTP status=${status}; Cloudflare error codes=[${codes.join(",")}]; ${JSON.stringify(structure)})`;
}

async function previewAccount(account, token, subdomain, request = fetch) {
  assert(
    cfId.test(account) && token && /^[a-z0-9-]+$/.test(subdomain),
    "Missing isolated preview credentials",
  );
  const base = `https://api.cloudflare.com/client/v4/accounts/${account}/workers`;
  const read = async (url, operation, pagination) => {
    let response;
    try {
      response = await request(url, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
      });
    } catch {
      throw new Error(
        cfReadFailure(
          operation,
          "Request failed",
          undefined,
          undefined,
          pagination,
        ),
      );
    }
    try {
      return [response, await response.json()];
    } catch {
      throw new Error(
        cfReadFailure(
          operation,
          "Invalid JSON",
          response,
          undefined,
          pagination,
        ),
      );
    }
  };
  const [response, body] = await read(
    `${base}/subdomain`,
    "worker-subdomain-get-subdomain",
  );
  assert(
    success(response, body) && body.result?.subdomain === subdomain,
    "Unexpected preview account subdomain",
  );
  return { base, read };
}

// Native Workers Preview schema: cloudflare/api-schemas@4f22ea7c0d279a3b0e4903c04b851d383fc10771,
// workers.previews.list (page/per_page, result array, workers_api-response-collection).
// Use immutable IDs returned by the fixed, verified parent, not name/slug lookup for deletion.
export async function inventoryPreviews(
  account,
  token,
  subdomain,
  request = fetch,
) {
  const { base: accountBase, read } = await previewAccount(
    account,
    token,
    subdomain,
    request,
  );
  const [parentResponse, parent] = await read(
    `${accountBase}/workers/${worker}`,
    "getWorker",
  );
  // Pinned Wrangler's isWorkerNotFoundError recognizes exactly these codes.
  if (absent(parentResponse, parent, [10007, 10090]))
    return { previews: new Map() };
  assert(
    success(parentResponse, parent) &&
      parent.result?.name === worker &&
      cfId.test(parent.result.id),
    "Unexpected preview Worker",
  );
  const base = `${accountBase}/workers/${parent.result.id}/previews`;
  const previews = new Map();
  const seenIds = new Set(),
    seenNames = new Set(),
    seenSlugs = new Set();
  let total, perPage;
  const operation = "workers.previews.list";
  for (let page = 1; page <= 100; page++) {
    const pagination = {
      requestedPage: page,
      expectedTotalCount: total,
      expectedPerPage: perPage,
    };
    const [response, body] = await read(
      `${base}?page=${page}&per_page=100&order_by=name&order=asc`,
      operation,
      pagination,
    );
    assert(
      body !== null &&
        typeof body === "object" &&
        !Array.isArray(body) &&
        (success(response, body) ||
          // List Previews returned explicit null/null metadata in a successful
          // live response (run 47809624401), unlike the published array schema.
          (response.ok &&
            ownField(body, "success") === true &&
            ownField(body, "errors") === null &&
            ownField(body, "messages") === null)) &&
        Array.isArray(body.result),
      cfReadFailure(
        operation,
        "Preview inventory failed",
        response,
        body,
        pagination,
      ),
    );
    const info = body.result_info;
    assert(
      info?.page === page &&
        Number.isSafeInteger(info.per_page) &&
        info.per_page >= 1 &&
        info.per_page <= 100 &&
        Number.isSafeInteger(info.total_count) &&
        info.total_count >= 0,
      cfReadFailure(
        operation,
        "Incomplete preview pagination",
        response,
        body,
        pagination,
      ),
    );
    total ??= info.total_count;
    perPage ??= info.per_page;
    const pages = Math.ceil(total / perPage);
    const expected = Math.min(
      perPage,
      Math.max(0, total - (page - 1) * perPage),
    );
    assert(
      info.total_count === total &&
        info.per_page === perPage &&
        pages <= 100 &&
        (info.total_pages === undefined ||
          info.total_pages === pages ||
          (total === 0 && info.total_pages === 1)) &&
        (info.count === undefined || info.count === body.result.length) &&
        body.result.length === expected,
      cfReadFailure(
        operation,
        "Invalid or incomplete preview pagination",
        response,
        body,
        pagination,
      ),
    );
    for (const item of body.result) {
      assert(
        cfId.test(item?.id) &&
          typeof item.name === "string" &&
          typeof item.slug === "string" &&
          !seenIds.has(item.id) &&
          !seenNames.has(item.name) &&
          !seenSlugs.has(item.slug),
        "Ambiguous Preview inventory",
      );
      seenIds.add(item.id);
      seenNames.add(item.name);
      seenSlugs.add(item.slug);
      // A similarly named/slugged unrelated resource is never a deletion target.
      if (item.name.startsWith("pr-") && validId(item.name.slice(3))) {
        assert(item.slug === item.name, "Unexpected Preview slug");
        previews.set(item.name.slice(3), item.id);
      }
    }
    if (page >= pages) return { base, previews };
  }
  throw new Error("Preview inventory exceeds safety bound");
}

export function markedCommentIds(get = api) {
  const ids = new Set();
  for (let page = 1; page <= 100; page++) {
    const batch = get(
      `issues/comments?per_page=100&page=${page}&sort=created&direction=asc`,
    );
    assert(
      Array.isArray(batch) && batch.length <= 100,
      "Incomplete GitHub comment inventory",
    );
    for (const c of batch) {
      if (!ownComment([c]) || !c.body.includes("[Latest PR preview]("))
        continue;
      const match =
        /^https:\/\/api\.github\.com\/repos\/sniffy\/sniffy\/issues\/([1-9][0-9]*)$/.exec(
          c.issue_url,
        );
      assert(match && validId(match[1]), "Ambiguous marked comment issue");
      ids.add(match[1]);
    }
    if (batch.length < 100) return [...ids];
  }
  throw new Error(
    "GitHub comment inventory exceeds safety bound; use targeted manual apply",
  );
}

export async function discoverPreviews({
  account,
  token,
  subdomain,
  hints = [],
  request = fetch,
  get = api,
}) {
  const { previews } = await inventoryPreviews(
    account,
    token,
    subdomain,
    request,
  );
  const marked = markedCommentIds(get);
  const ids = [
    ...new Set([...previews.keys(), ...marked, ...hints.map(numeric)]),
  ];
  const outcome = {
    inventoried: previews.size,
    candidates: [],
    preserved: [],
    errors: [],
  };
  for (const id of ids) {
    let current;
    try {
      current = get(`pulls/${id}`);
    } catch (error) {
      outcome.errors.push(`${id}: GitHub lookup failed`);
      continue;
    }
    if (!sameRepo(current) || current.number !== Number(id)) {
      outcome.errors.push(`${id}: ambiguous PR identity`);
      continue;
    }
    if (current.state === "open" && previews.has(id)) {
      outcome.preserved.push(id);
      continue;
    }
    if (current.state === "closed" || current.state === "open")
      outcome.candidates.push(id);
    else outcome.errors.push(`${id}: unexpected PR state`);
  }
  assert(
    outcome.candidates.length <= 256,
    "Candidate count exceeds matrix bound",
  );
  return outcome;
}

// Called only within the same PR's mutation job, after approval and lock acquisition.
export async function reconcileOne({
  pr,
  account,
  token,
  subdomain,
  request = fetch,
  get = api,
}) {
  pr = numeric(pr);
  const { base, previews } = await inventoryPreviews(
    account,
    token,
    subdomain,
    request,
  );
  const current = get(`pulls/${pr}`);
  assert(
    sameRepo(current) && current.number === Number(pr),
    "Ambiguous PR identity",
  );
  assert(["closed", "open"].includes(current.state), "Unexpected PR state");
  if (!previews.has(pr)) return { absent: true, deleted: false };
  if (current.state !== "closed") return { absent: false, deleted: false };
  // This lookup follows complete inventory and immediately precedes mutation.
  if (!isClosed(pr, get)) return { absent: false, deleted: false };
  await deletePreview(base, previews.get(pr), token, request);
  const confirmed = await inventoryPreviews(account, token, subdomain, request);
  assert(!confirmed.previews.has(pr), "Preview absence not confirmed");
  return { absent: true, deleted: true };
}

// A pending same-PR job can be replaced. Every surviving job derives the latest
// eligible publication from authoritative state, not from its wake-up hint.
export function selectPublication(pr, get = api) {
  pr = numeric(pr);
  const current = get(`pulls/${pr}`);
  assert(
    sameRepo(current) && current.number === Number(pr),
    "Ambiguous PR identity",
  );
  if (current.state !== "open") return null;
  const sha = current.head.sha;
  assert(shaPattern.test(sha), "Invalid current head");
  const runs = get(
    `actions/workflows/pr.yml/runs?event=pull_request&head_sha=${sha}&per_page=100`,
  );
  assert(
    Number.isSafeInteger(runs.total_count) &&
      runs.total_count <= 100 &&
      runs.workflow_runs.length === runs.total_count,
    "Ambiguous run history",
  );
  if (!runs.total_count) return null;
  const run = runs.workflow_runs.reduce((a, b) =>
    Number(numeric(a.id)) > Number(numeric(b.id)) ? a : b,
  );
  const producer = get(`actions/runs/${numeric(run.id)}`);
  if (
    producer.status !== "completed" ||
    producer.conclusion !== "success" ||
    producer.run_attempt !== 1
  )
    return null;
  if (!postReopen(pr, producer, get)) return null;
  return { sha, run: numeric(run.id) };
}

// Do not republish a pre-close run for a reopened PR. Timeline is authoritative.
function postReopen(pr, producer, get) {
  let reopened = 0;
  for (let page = 1; page <= 100; page++) {
    const events = get(`issues/${pr}/timeline?per_page=100&page=${page}`);
    assert(
      Array.isArray(events) && events.length <= 100,
      "Incomplete PR timeline",
    );
    for (const e of events)
      if (e.event === "reopened") {
        const time = Date.parse(e.created_at);
        assert(Number.isFinite(time), "Invalid reopen timestamp");
        reopened = Math.max(reopened, time);
      }
    if (events.length < 100) break;
    assert(page < 100, "PR timeline exceeds safety bound");
  }
  return !reopened || Date.parse(producer.created_at) >= reopened;
}

export function verifyCurrent(pr, run, sha, trusted, get = api) {
  const artifact = identify(pr, run, sha, trusted, get);
  const current = get("pulls/" + pr);
  const producer = get("actions/runs/" + run);
  assert(
    current.base.sha === producer.pull_requests[0].base.sha,
    "Tested merge base is stale",
  );
  assert(current.changed_files <= 3000, "PR file inventory exceeds API limit");
  let count = 0;
  for (let page = 1; page <= 30; page++) {
    const files = get("pulls/" + pr + "/files?per_page=100&page=" + page);
    count += files.length;
    assert(
      files.every((file) =>
        [file.filename, file.previous_filename].every(
          (name) => !name || !name.startsWith(".github/workflows/"),
        ),
      ),
      "PR modifies workflows",
    );
    if (files.length < 100) break;
  }
  assert(count === current.changed_files, "Incomplete PR file inventory");
  const runs = get(
    "actions/workflows/pr.yml/runs?event=pull_request&head_sha=" +
      sha +
      "&per_page=100",
  );
  assert(
    runs.total_count <= 100 && runs.workflow_runs.length === runs.total_count,
    "Ambiguous run history",
  );
  assert(
    runs.workflow_runs.every((r) => r.id <= Number(run)),
    "Superseded CI run",
  );
  assert(
    runs.workflow_runs.some((r) => r.id === Number(run)),
    "Run missing from producer history",
  );
  assert(postReopen(pr, producer, get), "CI predates PR reopen");
  const fresh = get("pulls/" + pr);
  assert(
    sameRepo(fresh) &&
      fresh.state === "open" &&
      fresh.head.sha === sha &&
      fresh.base.sha === current.base.sha,
    "PR changed",
  );
  return artifact;
}

export function isClosed(pr, get = api) {
  const current = get("pulls/" + numeric(pr));
  return (
    sameRepo(current) &&
    current.number === Number(pr) &&
    current.state === "closed"
  );
}

export function validateUrls(result, pr, subdomain) {
  assert(
    /^[a-z0-9-]+$/.test(subdomain),
    "Missing expected workers.dev subdomain",
  );
  const name = "pr-" + numeric(pr);
  assert(
    result?.type === "preview" &&
      result.worker_name === worker &&
      result.preview_name === name &&
      result.preview_urls?.length === 1 &&
      result.deployment_urls?.length === 1,
    "Unexpected Preview result",
  );
  const [stable] = result.preview_urls;
  const [exact] = result.deployment_urls;
  const suffix = "-" + worker + "." + subdomain + ".workers.dev";
  assert(
    stable === "https://" + name + suffix ||
      stable === "https://" + name + suffix + "/",
    "Unexpected stable host",
  );
  const url = new URL(exact);
  assert(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      (exact === url.origin || exact === url.origin + "/") &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash &&
      url.hostname.endsWith(suffix) &&
      /^[a-z0-9-]+$/.test(url.hostname.slice(0, -suffix.length)) &&
      url.hostname !== new URL(stable).hostname,
    "Unexpected deployment host",
  );
  return { stable, exact };
}

export function ownComment(comments) {
  const matches = comments.filter(
    (c) =>
      c.user?.id === 41898282 &&
      c.user.login === "github-actions[bot]" &&
      c.body?.startsWith(marker + "\n"),
  );
  assert(matches.length <= 1, "Ambiguous bot-owned comments");
  return matches[0];
}

function readOwnComment(pr, get) {
  const comments = [];
  for (let page = 1; page <= 100; page++) {
    const batch = get("issues/" + pr + "/comments?per_page=100&page=" + page);
    assert(
      Array.isArray(batch) && batch.length <= 100,
      "Incomplete comment inventory",
    );
    comments.push(...batch);
    if (batch.length < 100) return ownComment(comments);
  }
  throw new Error("Comment inventory too large");
}

export function comment(
  pr,
  body,
  guard,
  get = api,
  write = (path, method, payload) =>
    spawnSync(
      "gh",
      [
        "api",
        "-X",
        method,
        "repos/" + repo + "/issues/" + path,
        "--input",
        "-",
      ],
      { input: JSON.stringify(payload), stdio: ["pipe", "ignore", "ignore"] },
    ).status === 0,
) {
  const old = readOwnComment(pr, get);
  if (
    (!body && (!old || old.body === marker + "\n" + retiredMessage)) ||
    !guard()
  )
    return;
  const path = old ? "comments/" + numeric(old.id) : pr + "/comments";
  assert(
    write(path, old ? "PATCH" : "POST", {
      body: marker + "\n" + (body || retiredMessage),
    }),
    "Could not update preview comment",
  );
  return true;
}

const retiredMessage =
  "Website preview removed. A reopened PR needs fresh successful CI.";

export async function deletePreview(base, id, token, request = fetch) {
  assert(
    /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[0-9a-f]{32}\/workers\/workers\/[0-9a-f]{32}\/previews$/.test(
      base,
    ) &&
      cfId.test(id) &&
      token,
    "Invalid verified Preview identity",
  );
  const url = `${base}/${id}`;
  const response = await request(url, {
    method: "DELETE",
    headers: { Authorization: "Bearer " + token },
    redirect: "error",
  });
  const result = await response.json();
  if (success(response, result)) return;
  // Wrangler 4.171.0 uses 10025 for a missing Preview.
  assert(
    absent(response, result, [10025, 10007, 10090]),
    "Preview deletion failed",
  );
}

function output(values) {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(values)
      .map(([key, value]) => key + "=" + value + "\n")
      .join(""),
  );
}

if (import.meta.main) {
  const [command, pr, run, sha, trusted] = process.argv.slice(2);
  if (command === "resolve") {
    const result = resolve(
      JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH)),
      process.env.GITHUB_EVENT_NAME,
    );
    if (result)
      output({
        ...result,
        ...(result.pr ? { prs: JSON.stringify([result.pr]) } : {}),
      });
  } else if (command === "verify") {
    const a = verifyCurrent(pr, run, sha, trusted);
    output({ artifact: a.id, digest: a.digest });
  } else if (command === "select") {
    const selected = selectPublication(pr);
    if (selected) {
      const old =
        process.env.PRESERVED === "true" ? readOwnComment(pr, api) : null;
      if (
        !old?.body.startsWith(
          `${marker}\nWebsite preview for ${selected.sha}\n`,
        ) ||
        !old.body.includes(
          `[Validated CI run](https://github.com/${repo}/actions/runs/${selected.run})`,
        )
      )
        output(selected);
    }
  } else if (command === "state") {
    const current = api("pulls/" + numeric(pr));
    assert(
      sameRepo(current) &&
        current.number === Number(pr) &&
        ["open", "closed"].includes(current.state),
      "Ambiguous PR identity or state",
    );
    output({ state: current.state });
  } else if (command === "account") {
    await previewAccount(
      process.env.CLOUDFLARE_ACCOUNT_ID,
      process.env.CLOUDFLARE_API_TOKEN,
      process.env.CF_PREVIEW_SUBDOMAIN,
    );
  } else if (command === "reconcile-one") {
    const result = await reconcileOne({
      pr,
      account: process.env.CLOUDFLARE_ACCOUNT_ID,
      token: process.env.CLOUDFLARE_API_TOKEN,
      subdomain: process.env.CF_PREVIEW_SUBDOMAIN,
    });
    output(result);
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `PR ${pr}: ${result.deleted ? "Deleted; absence confirmed" : result.absent ? "Already absent" : "Preserved"}\n`,
    );
  } else if (command === "discover") {
    const result = await discoverPreviews({
      account: process.env.CLOUDFLARE_ACCOUNT_ID,
      token: process.env.CLOUDFLARE_API_TOKEN,
      subdomain: process.env.CF_PREVIEW_SUBDOMAIN,
      hints: process.env.PR ? [process.env.PR] : [],
    });
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `## Preview reconciliation\n\n- Inventory: ${result.inventoried}\n- Candidates: ${result.candidates.join(", ") || "none"}\n- Preserved: ${result.preserved.join(", ") || "none"}\n- Errors: ${result.errors.join("; ") || "none"}\n`,
    );
    assert(result.errors.length === 0, "Reconciliation completed with errors");
    output({ prs: JSON.stringify(result.candidates) });
  } else if (command === "urls") {
    const records = readFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH, "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
    const urls = validateUrls(
      records.filter((r) => r.type === "preview").at(-1),
      pr,
      process.env.CF_PREVIEW_SUBDOMAIN,
    );
    for (const url of Object.values(urls)) {
      const response = await fetch(url, {
        redirect: "error",
        signal: AbortSignal.timeout(20000),
      });
      assert(
        response.status === 200 &&
          /\bnoindex\b/i.test(response.headers.get("x-robots-tag") || ""),
        "Preview HTTP verification failed",
      );
      const actual = Buffer.from(await response.arrayBuffer());
      assert(
        actual.equals(readFileSync(process.env.PREVIEW_INDEX)),
        "Preview returned different homepage bytes",
      );
    }
    output(urls);
  } else if (command === "comment") {
    const { stable, exact } = validateUrls(
      {
        type: "preview",
        worker_name: worker,
        preview_name: "pr-" + pr,
        preview_urls: [process.env.STABLE],
        deployment_urls: [process.env.EXACT],
      },
      pr,
      process.env.CF_PREVIEW_SUBDOMAIN,
    );
    const links = `- [Latest PR preview](${stable})\n- [Exact deployment](${exact})`;
    const body =
      "Website preview for " +
      sha +
      "\n\n" +
      links +
      "\n- [Validated CI run](https://github.com/" +
      repo +
      "/actions/runs/" +
      run +
      ") (tested proposed merge result)\n\nPublic links; older deployments may expire.";
    const updated = comment(pr, body, () => {
      const artifact = verifyCurrent(pr, run, sha, trusted);
      assert(
        String(artifact.id) === process.env.EXPECTED_ARTIFACT &&
          artifact.digest === process.env.EXPECTED_DIGEST,
        "Artifact changed after publication",
      );
      return true;
    });
    if (updated) {
      output({ exact });
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `## Website preview for PR #${pr}\n\nPR head \`${sha}\`\n\n${links}\n\nThe latest PR preview follows updates. The exact deployment pins this version while retained.\n`,
      );
    }
  } else if (command === "retire-comment") {
    // Deletion already succeeded. Even if reopened mid-delete, retire the dead links.
    // Publication cannot run concurrently with this comment job.
    comment(pr, null, () => {
      const current = api("pulls/" + numeric(pr));
      return sameRepo(current) && current.number === Number(pr);
    });
  } else throw new Error("Unknown command");
}
