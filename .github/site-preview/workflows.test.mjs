import assert from "node:assert/strict";
import { test } from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { parse } from "yaml";
import { data, Evaluator, Lexer, Parser } from "@actions/expressions";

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

async function previewWorkflow() {
  return parse(
    await readFile(
      new URL("../workflows/website-preview.yml", import.meta.url),
      "utf8",
    ),
  );
}

test("only automatic full sweeps share a workflow slot through cleanup", async () => {
  const { concurrency } = await previewWorkflow();
  assert.equal(concurrency["cancel-in-progress"], false);
  const [, prefix, source] = concurrency.group.match(
    /^(.*?)\$\{\{([\s\S]+)\}\}$/,
  );
  const expr = new Parser(
    new Lexer(source).lex().tokens,
    ["github"],
    [],
  ).parse();
  const repository = "sniffy/sniffy";
  const close = {
    path: ".github/workflows/website-preview-close.yml",
    head_repository: { full_name: repository },
  };
  function group(event_name, run_id, workflow_run) {
    const github = { repository, event_name, run_id, event: { workflow_run } };
    const context = JSON.parse(JSON.stringify({ github }), data.reviver);
    return prefix + new Evaluator(expr, context).evaluate().coerceString();
  }
  const sweep = group("schedule", 1);
  for (const pull_requests of [undefined, [], [{ number: 7 }, { number: 8 }]]) {
    assert.equal(group("workflow_run", 2, { ...close, pull_requests }), sweep);
  }
  const independent = [
    group("workflow_dispatch", 3),
    group("workflow_dispatch", 4),
    group("workflow_run", 5, { ...close, pull_requests: [{ number: 7 }] }),
    group("workflow_run", 6, { ...close, pull_requests: [{ number: 8 }] }),
    group("workflow_run", 7, { ...close, path: ".github/workflows/pr.yml" }),
    group("workflow_run", 8, {
      ...close,
      head_repository: { full_name: "fork/sniffy" },
    }),
  ];
  assert.equal(new Set([sweep, ...independent]).size, independent.length + 1);
});

test("publication and reconciliation share one per-PR job lock", async () => {
  const workflow = await previewWorkflow();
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
  assert.equal(job.environment.name, "website-preview");
  assert.deepEqual(job.permissions, {
    contents: "read",
    actions: "read",
    "pull-requests": "write",
  });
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

test("native Environment URL uses only the successful guarded announcement", async () => {
  const { publish } = (await previewWorkflow()).jobs;
  const announcement = publish.steps.find((step) => step.id === "announce");
  assert.match(announcement.run, /lifecycle\.mjs comment/);
  assert.equal(announcement.env.STABLE, "${{ steps.urls.outputs.stable }}");
  assert.equal(announcement.env.EXACT, "${{ steps.urls.outputs.exact }}");

  const cancelled = {
    name: "cancelled",
    minArgs: 0,
    maxArgs: 0,
    call: () => new data.BooleanData(false),
  };
  const functions = new Map([[cancelled.name, cancelled]]);
  function evaluate(source, context) {
    const expression = new Parser(
      new Lexer(source.replace(/^\$\{\{|\}\}$/g, "")).lex().tokens,
      Object.keys(context),
      [cancelled],
    ).parse();
    return new Evaluator(
      expression,
      JSON.parse(JSON.stringify(context), data.reviver),
      functions,
    )
      .evaluate()
      .coerceString();
  }
  const exact = "https://abc-sniffy-site-preview.fixture.workers.dev";
  const urls = { outputs: { exact } };
  assert.equal(evaluate(announcement.if, { steps: { urls } }), "true");
  assert.equal(
    evaluate(announcement.if, { steps: { urls: { outputs: {} } } }),
    "false",
  );

  const nativeUrl = (announce, status = "success") =>
    evaluate(publish.environment.url, {
      job: { status },
      steps: { urls, announce },
    });
  const success = { outcome: "success", outputs: { exact } };
  assert.equal(nativeUrl(success), exact);
  assert.equal(nativeUrl(undefined), "");
  assert.equal(nativeUrl({ outcome: "skipped", outputs: {} }), "");
  assert.equal(nativeUrl({ ...success, outcome: "failure" }), "");
  assert.equal(nativeUrl(success, "cancelled"), "");
  assert.equal(nativeUrl(success, "failure"), "");

  const manualJob = (preparedMode, mode) =>
    evaluate(publish.if, {
      github: { event_name: "workflow_dispatch" },
      inputs: { mode },
      needs: {
        prepare: { result: "success", outputs: { mode: preparedMode } },
        inventory: { result: "success", outputs: { prs: '["7"]' } },
      },
    });
  assert.equal(manualJob("publish", "publish"), "true");
  assert.equal(manualJob("dry-run", "dry-run"), "false");
  assert.equal(manualJob("reconcile", "inventory"), "false");
});
