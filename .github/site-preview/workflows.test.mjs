import assert from "node:assert/strict";
import { test } from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { parse } from "yaml";

test("workflows contain no pull_request_target trigger", async () => {
  const directory = new URL("../workflows/", import.meta.url);
  for (const name of await readdir(directory)) {
    if (!/\.ya?ml$/.test(name)) continue;
    const workflow = parse(await readFile(new URL(name, directory), "utf8"));
    assert(workflow && typeof workflow === "object", `${name} must parse`);
    const triggers =
      typeof workflow.on === "string"
        ? [workflow.on]
        : Object.keys(workflow.on || {});
    assert(
      !triggers.includes("pull_request_target"),
      `${name} must not use pull_request_target`,
    );
  }
});
