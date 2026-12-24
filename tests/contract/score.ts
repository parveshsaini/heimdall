import type { Reporter, TestModule } from "vitest/node";

/** Prints how many tests passed in each area, one file per area. */
export class ScoreReporter implements Reporter {
  onTestRunEnd(modules: readonly TestModule[]) {
    const rows = modules.map((module) => {
      const states = [...module.children.allTests()].map((test) => test.result().state);
      const passed = states.filter((state) => state === "passed").length;
      const failed = states.filter((state) => state === "failed").length;
      return { area: areaOf(module.moduleId), passed, total: passed + failed };
    });
    rows.sort((a, b) => a.area.localeCompare(b.area));
    rows.push({
      area: "total",
      passed: rows.reduce((sum, row) => sum + row.passed, 0),
      total: rows.reduce((sum, row) => sum + row.total, 0),
    });

    console.log("\nArea        Passed");
    for (const { area, passed, total } of rows) {
      console.log(`${area.padEnd(10)} ${String(passed).padStart(3)} / ${total}`);
    }
  }
}

function areaOf(path: string) {
  return path.replace(/^.*[\\/]/, "").replace(".contract.ts", "");
}
