import assert from "node:assert/strict";
import { test } from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { parse } from "yaml";

function triggers(source) {
  const workflow = parse(source);
  assert(workflow && typeof workflow === "object", "Workflow must parse");
  const on = workflow.on;
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on;
  return Object.keys(on || {});
}

test("detects scalar, array, map and quoted trigger syntax", () => {
  for (const source of [
    "on: pull_request_target",
    "on: [push, pull_request_target]",
    "on:\n  - push\n  - pull_request_target",
    "on:\n  pull_request_target:\n    types: [closed]",
    "'on': {pull_request_target: null}",
  ])
    assert(triggers(source).includes("pull_request_target"));
  assert(!triggers("on: [push, pull_request]").includes("pull_request_target"));
});

test("workflows contain no pull_request_target trigger", async () => {
  const directory = new URL("../workflows/", import.meta.url);
  for (const name of await readdir(directory)) {
    if (!/\.ya?ml$/.test(name)) continue;
    assert(
      !triggers(await readFile(new URL(name, directory), "utf8")).includes(
        "pull_request_target",
      ),
      `${name} must not use pull_request_target`,
    );
  }
});

test("publication and reconciliation share one per-PR job lock, not an approval-held global queue", async () => {
  const workflow = parse(
    await readFile(
      new URL("../workflows/website-preview.yml", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(workflow.concurrency, undefined);
  assert.equal(workflow.jobs.inventory.concurrency, undefined);
  assert.equal(workflow.jobs.inventory.environment, "website-preview");
  const job = workflow.jobs.publish;
  assert.equal(job.concurrency.group, "website-preview-pr-${{ matrix.pr }}");
  assert.equal(job.concurrency["cancel-in-progress"], false);
  assert.equal(job.strategy["fail-fast"], false);
  assert.match(
    job.strategy.matrix.pr,
    /needs.inventory.outputs.prs.*needs.prepare.outputs.prs/,
  );
  assert.equal(job.environment, "website-preview");
  const steps = job.steps.filter((s) => s.run).map((s) => s.run);
  const order = [
    "reconcile-one",
    "retire-comment",
    "select",
    "wrangler preview --name",
    "lifecycle.mjs comment",
  ].map((text) => steps.findIndex((s) => s.includes(text)));
  assert(order.every((i, n) => i >= 0 && (n === 0 || i > order[n - 1])));
  // GitHub's single pending slot replaces only within a group. A pending A
  // publication survives B and inventory, and a surviving same-A cleanup wakes
  // selectPublication under the same lock (covered by the lifecycle fixture).
  const group = (n) => job.concurrency.group.replace("${{ matrix.pr }}", n);
  const pending = new Map();
  for (const [pr, kind] of [
    [7, "publish"],
    [8, "publish"],
    [7, "cleanup"],
  ])
    pending.set(group(pr), kind);
  assert.deepEqual(
    [...pending],
    [
      ["website-preview-pr-7", "cleanup"],
      ["website-preview-pr-8", "publish"],
    ],
  );
  for (const step of job.steps.filter((s) =>
    /retire-comment|lifecycle\.mjs comment/.test(s.run || ""),
  )) {
    assert.equal(step.env.CLOUDFLARE_API_TOKEN, undefined);
  }
  const pr = parse(
    await readFile(new URL("../workflows/pr.yml", import.meta.url), "utf8"),
  );
  assert.equal(pr.jobs.website.permissions.contents, "read");
  assert.equal(pr.jobs.website.environment, undefined);
  assert(
    pr.jobs.website.steps.some((s) =>
      s.run?.includes("node --test .github/site-preview/*.test.mjs"),
    ),
  );
});
