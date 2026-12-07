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
    [pr.head.repo, pr.base.repo].every(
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
          trustedRun.repository?.full_name === repo,
        "Notifier identity mismatch",
      );
      const association = r.pull_requests?.length === 1 && r.pull_requests[0];
      return association &&
        /^[1-9][0-9]{0,15}$/.test(String(association.number))
        ? { mode: "reconcile", pr: String(association.number) }
        : { mode: "reconcile" };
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

export async function inventoryPreviews(account, token, request = fetch) {
  assert(
    /^[0-9a-f]{32}$/.test(account) && token,
    "Missing isolated preview credentials",
  );
  const base = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/workers/${worker}/previews`;
  const found = [];
  let cursor;
  for (let page = 1; page <= 100; page++) {
    const query = cursor
      ? `?per_page=100&cursor=${encodeURIComponent(cursor)}`
      : `?page=${page}&per_page=100`;
    const response = await request(base + query, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
    });
    const body = await response.json();
    assert(
      response.ok && body.success === true && Array.isArray(body.result),
      "Preview inventory failed",
    );
    for (const item of body.result) {
      const name = item?.name ?? item?.preview_name;
      if (/^pr-[1-9][0-9]{0,15}$/.test(name || "")) found.push(name.slice(3));
    }
    const info = body.result_info;
    assert(info && typeof info === "object", "Incomplete preview pagination");
    if (Number.isSafeInteger(info.page)) {
      const totalPages = Number.isSafeInteger(info.total_pages)
        ? info.total_pages
        : Math.ceil(info.total_count / info.per_page);
      assert(
        info.page === page &&
          Number.isSafeInteger(totalPages) &&
          totalPages >= page &&
          totalPages <= 100,
        "Invalid preview pagination",
      );
      if (page === totalPages) return [...new Set(found)];
    } else {
      assert(
        info.cursor === null || typeof info.cursor === "string",
        "Invalid preview cursor",
      );
      if (!info.cursor) return [...new Set(found)];
      assert(info.cursor !== cursor, "Repeated preview cursor");
      cursor = info.cursor;
    }
  }
  throw new Error("Preview inventory exceeds safety bound");
}

export async function reconcilePreviews({
  account,
  token,
  apply,
  hints = [],
  request = fetch,
  get = api,
  retire = () => {},
}) {
  const inventory = await inventoryPreviews(account, token, request);
  const ids = [...new Set([...inventory, ...hints.map(numeric)])];
  const outcome = {
    inventoried: inventory.length,
    candidates: [],
    deleted: [],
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
    if (current.state !== "closed") {
      outcome.preserved.push(id);
      continue;
    }
    outcome.candidates.push(id);
    if (!apply) continue;
    try {
      const fresh = get(`pulls/${id}`);
      if (
        !sameRepo(fresh) ||
        fresh.number !== Number(id) ||
        fresh.state !== "closed"
      ) {
        outcome.preserved.push(id);
        continue;
      }
      await deletePreview(id, account, token, request);
      // Absence is confirmed by an idempotent second delete before links retire.
      await deletePreview(id, account, token, request);
      retire(id);
      outcome.deleted.push(id);
    } catch (error) {
      outcome.errors.push(`${id}: cleanup failed`);
    }
  }
  return outcome;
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
  const comments = [];
  for (let page = 1; page <= 100; page++) {
    const batch = get("issues/" + pr + "/comments?per_page=100&page=" + page);
    comments.push(...batch);
    if (batch.length < 100) break;
    assert(page < 100, "Comment inventory too large");
  }
  const old = ownComment(comments);
  if ((!body && !old) || !guard()) return;
  const path = old ? "comments/" + numeric(old.id) : pr + "/comments";
  assert(
    write(path, old ? "PATCH" : "POST", {
      body:
        marker +
        "\n" +
        (body ||
          "Website preview removed. A reopened PR needs fresh successful CI."),
    }),
    "Could not update preview comment",
  );
}

export async function deletePreview(pr, account, token, request = fetch) {
  assert(
    /^[0-9a-f]{32}$/.test(account) && token,
    "Missing isolated preview credentials",
  );
  const url =
    "https://api.cloudflare.com/client/v4/accounts/" +
    account +
    "/workers/workers/" +
    worker +
    "/previews/pr-" +
    numeric(pr);
  const response = await request(url, {
    method: "DELETE",
    headers: { Authorization: "Bearer " + token },
    redirect: "error",
  });
  const result = await response.json();
  if (response.ok && result.success === true) return;
  // Wrangler 4.171.0 uses 10025 for a missing Preview.
  assert(
    response.status === 404 &&
      result.errors?.length === 1 &&
      [10025, 10007, 10090].includes(result.errors[0].code),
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
    if (result) output(result);
  } else if (command === "verify") {
    const a = verifyCurrent(pr, run, sha, trusted);
    output({ artifact: a.id, digest: a.digest });
  } else if (command === "closed") {
    output({ closed: isClosed(pr) });
  } else if (command === "delete") {
    await deletePreview(
      pr,
      process.env.CLOUDFLARE_ACCOUNT_ID,
      process.env.CLOUDFLARE_API_TOKEN,
    );
  } else if (command === "reconcile") {
    const result = await reconcilePreviews({
      account: process.env.CLOUDFLARE_ACCOUNT_ID,
      token: process.env.CLOUDFLARE_API_TOKEN,
      apply: process.env.APPLY === "true",
      hints: process.env.PR ? [process.env.PR] : [],
      retire: (id) =>
        comment(id, null, () => {
          const current = api("pulls/" + id);
          return sameRepo(current) && current.state === "closed";
        }),
    });
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `## Preview reconciliation\n\n- Inventory: ${result.inventoried}\n- Candidates: ${result.candidates.join(", ") || "none"}\n- Preserved: ${result.preserved.join(", ") || "none"}\n- Deleted: ${result.deleted.join(", ") || "none"}\n- Errors: ${result.errors.join("; ") || "none"}\n`,
    );
    assert(result.errors.length === 0, "Reconciliation completed with errors");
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
    const body =
      "Website preview for " +
      sha +
      "\n\n- [Latest PR preview](" +
      stable +
      ")\n- [Exact deployment](" +
      exact +
      ")\n- [Validated CI run](https://github.com/" +
      repo +
      "/actions/runs/" +
      run +
      ") (tested proposed merge result)\n\nPublic links; older deployments may expire.";
    comment(pr, body, () => {
      const artifact = verifyCurrent(pr, run, sha, trusted);
      assert(
        String(artifact.id) === process.env.EXPECTED_ARTIFACT &&
          artifact.digest === process.env.EXPECTED_DIGEST,
        "Artifact changed after publication",
      );
      return true;
    });
  } else if (command === "retire-comment") {
    // Deletion already succeeded. Even if reopened mid-delete, retire the dead links.
    // Publication cannot run concurrently with this comment job.
    comment(pr, null, () => sameRepo(api("pulls/" + numeric(pr))));
  } else throw new Error("Unknown command");
}
