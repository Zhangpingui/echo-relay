import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../native/", import.meta.url));
const source = readFileSync(join(dir, "wecom-ax.swift"), "utf8");

it("TC-708 the native executable has no synthetic key, focus-stealing or legacy send path", () => {
  assert.doesNotMatch(
    source,
    /postKeyCodeToPid|\.activate\(|\.postToPid\(|kAXRaiseAction|findSearchTextField/,
  );
  assert.match(source, /"read-verified"/);
  assert.match(source, /"send-verified"/);
  assert.doesNotMatch(source, /case "send":/);
});

it(
  "TC-703/708/710 real Swift guard, synthetic controls, no AX application or window",
  {
    skip: process.platform !== "darwin" || !existsSync("/usr/bin/swiftc"),
  },
  () => {
    const scratch = mkdtempSync(join(tmpdir(), "ax-offline-"));
    try {
      const out = join(scratch, "guard");
      execFileSync("swiftc", [
        "-warnings-as-errors",
        join(dir, "AxSafety.swift"),
        join(dir, "tests", "SafetyTests.swift"),
        "-o",
        out,
      ]);
      const result = execFileSync(out, [], { encoding: "utf8" });
      assert.equal(result.trim(), "guard checks passed");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);
