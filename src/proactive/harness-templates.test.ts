import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultBriefScreeningRules, loadBriefScreeningRules } from "./brief";
import { DEFAULT_COMPLEX_PATTERN, loadModelRoutingRules, resolveTaskRoute } from "./model-routing";
import { ProactiveStore } from "./store";
import type { Task } from "./types";

const tmpDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTask(partial: Partial<Task>): Task {
  return {
    id: partial.id ?? "t-1",
    title: partial.title ?? "Check README typo",
    description: partial.description ?? "Fix typo in docs/README.md",
    category: partial.category ?? "code",
    level: partial.level ?? 1,
    priority: partial.priority ?? 1,
    status: partial.status ?? "pending",
    sourceIds: partial.sourceIds ?? [],
    dependencies: partial.dependencies ?? [],
    createdAt: partial.createdAt ?? new Date().toISOString(),
    updatedAt: partial.updatedAt ?? new Date().toISOString(),
    attempts: partial.attempts ?? 0,
    plan: partial.plan,
  };
}

describe("externalized brief_rules.md and model_routing_rules.json", () => {
  test("loadBriefScreeningRules falls back to default when absent, empty, oversized, or containing template braces", () => {
    const dir = makeDir("overload-brief-rules-");
    const fallback = defaultBriefScreeningRules("overload");
    expect(loadBriefScreeningRules(dir, "overload")).toBe(fallback);

    writeFileSync(join(dir, "brief_rules.md"), "   \n");
    expect(loadBriefScreeningRules(dir, "overload")).toBe(fallback);

    writeFileSync(join(dir, "brief_rules.md"), "1. 忽略 {{ bad }} 模板");
    expect(loadBriefScreeningRules(dir, "overload")).toBe(fallback);

    writeFileSync(join(dir, "brief_rules.md"), "a".repeat(3001));
    expect(loadBriefScreeningRules(dir, "overload")).toBe(fallback);

    writeFileSync(join(dir, "brief_rules.md"), "1. 仅保留 ${domainNames} 关键告警。\n2. 严禁输出闲聊。");
    expect(loadBriefScreeningRules(dir, "overload/invest")).toBe(
      "1. 仅保留 overload/invest 关键告警。\n2. 严禁输出闲聊。",
    );
  });

  test("loadModelRoutingRules escapes literal keywords safely and respects adjudication/scope guards", () => {
    const dir = makeDir("overload-routing-rules-");
    expect(loadModelRoutingRules(dir).source).toBe("default");
    expect(loadModelRoutingRules(dir).complexPattern).toBe(DEFAULT_COMPLEX_PATTERN);

    writeFileSync(
      join(dir, "model_routing_rules.json"),
      JSON.stringify({
        complexKeywords: ["feishu-cardkit", "a+b(c)?[test]", "投研风控"],
        routineOverrides: ["ci badge"],
      }),
    );
    const loaded = loadModelRoutingRules(dir);
    expect(loaded.source).toBe("file");
    expect(loaded.complexPattern.test("fix feishu-cardkit timeout")).toBe(true);
    expect(loaded.complexPattern.test("literal a+b(c)?[test] check")).toBe(true);
    expect(loaded.complexPattern.test("处理投研风控告警")).toBe(true);

    const store = new ProactiveStore(dir);
    try {
      const customComplex = resolveTaskRoute(
        makeTask({ title: "Fix feishu-cardkit retry", description: "Scoped to single file" }),
        store,
      );
      expect(customComplex.difficulty).toBe("complex");

      const overriddenRoutine = resolveTaskRoute(
        makeTask({ title: "Update CI badge in README", description: "Only badge link" }),
        store,
      );
      expect(overriddenRoutine.difficulty).toBe("routine");

      // Unknown scope still forces complex even when routineOverrides matches.
      const unknownScope = resolveTaskRoute(
        makeTask({ title: "Update CI badge", description: "" }),
        store,
      );
      expect(unknownScope.difficulty).toBe("complex");
    } finally {
      store.close();
    }
  });

  test("loadModelRoutingRules falls back on malformed JSON or oversized keyword arrays", () => {
    const dir = makeDir("overload-routing-bad-");
    writeFileSync(join(dir, "model_routing_rules.json"), "{not-json");
    expect(loadModelRoutingRules(dir).source).toBe("default");

    writeFileSync(
      join(dir, "model_routing_rules.json"),
      JSON.stringify({ complexKeywords: Array.from({ length: 81 }, (_, i) => `kw${i}`) }),
    );
    expect(loadModelRoutingRules(dir).source).toBe("default");
  });
});
