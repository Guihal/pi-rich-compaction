// Smoke + unit tests for the rich-compaction timeout/verdict catch path.
// Verifies that readVerifiedSummary picks up verdict.json + summary.md under
// the artifact dir even after a child was killed by timeout, so the
// in-process fallback does NOT overwrite a good result.
//
// Run: cd $HOME/.pi/agent/extensions && bun test tests/rich-compaction-timeout.test.ts
//   or: bun tests/rich-compaction-timeout.test.ts

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readVerifiedSummary } from "../src/index.ts";

const tempDirs: string[] = [];

function mktemp(): string {
	const d = join(tmpdir(), `rich-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
	mkdirSync(d, { recursive: true, mode: 0o700 });
	tempDirs.push(d);
	return d;
}

afterEach(() => {
	for (const d of tempDirs.splice(0)) {
		try {
			rmSync(d, { recursive: true, force: true });
		} catch {
			/* ignore */
		}
	}
});

describe("readVerifiedSummary", () => {
	test("returns summary when verdict ok and summary exists", () => {
		const dir = mktemp();
		const summaryPath = join(dir, "summary.md");
		const summaryContent = "# Summary\n\nThis is a test summary.\n";
		writeFileSync(summaryPath, summaryContent, "utf8");
		const verdict = JSON.stringify({ ok: true, summary_path: summaryPath });
		writeFileSync(join(dir, "verdict.json"), verdict, "utf8");

		const result = readVerifiedSummary(dir);
		expect(result).toBe(summaryContent);
	});

	test("returns undefined when verdict.json missing", () => {
		const dir = mktemp();
		expect(readVerifiedSummary(dir)).toBeUndefined();
	});

	test("returns undefined when verdict ok=false", () => {
		const dir = mktemp();
		const verdict = JSON.stringify({ ok: false, error: "test failure" });
		writeFileSync(join(dir, "verdict.json"), verdict, "utf8");
		expect(readVerifiedSummary(dir)).toBeUndefined();
	});

	test("returns undefined when summary_path missing in verdict", () => {
		const dir = mktemp();
		const verdict = JSON.stringify({ ok: true });
		writeFileSync(join(dir, "verdict.json"), verdict, "utf8");
		expect(readVerifiedSummary(dir)).toBeUndefined();
	});

	test("returns undefined when summary_path escapes dir (path traversal)", () => {
		const dir = mktemp();
		const escapedPath = "/tmp/escaped-summary.md";
		const verdict = JSON.stringify({ ok: true, summary_path: escapedPath });
		writeFileSync(join(dir, "verdict.json"), verdict, "utf8");
		expect(readVerifiedSummary(dir)).toBeUndefined();
	});

	test("returns undefined when summary_path file does not exist", () => {
		const dir = mktemp();
		const missingPath = join(dir, "does-not-exist.md");
		const verdict = JSON.stringify({ ok: true, summary_path: missingPath });
		writeFileSync(join(dir, "verdict.json"), verdict, "utf8");
		expect(readVerifiedSummary(dir)).toBeUndefined();
	});

	test("handles verdict written AFTER summary (race scenario)", () => {
		const dir = mktemp();
		const summaryPath = join(dir, "summary.md");
		const summaryContent = "# Late Summary\n\nRace content.\n";
		// Write summary first
		writeFileSync(summaryPath, summaryContent, "utf8");
		// Then write verdict pointing to it
		const verdict = JSON.stringify({ ok: true, summary_path: summaryPath });
		writeFileSync(join(dir, "verdict.json"), verdict, "utf8");

		const result = readVerifiedSummary(dir);
		expect(result).toBe(summaryContent);
	});
});

describe("rich-compaction scripts", () => {
	const SCRIPTS_DIR = join(process.env.HOME ?? "~", ".pi/agent/compactors/scripts");

	test("verdict.sh writes valid JSON for ok=true", () => {
		const dir = mktemp();
		const summaryPath = join(dir, "summary.md");
		writeFileSync(summaryPath, "test", "utf8");
		const proc = Bun.spawnSync({
			cmd: [join(SCRIPTS_DIR, "verdict.sh"), "true", summaryPath],
			env: { ...process.env, COMPACTION_DIR: dir },
		});
		expect(proc.exitCode).toBe(0);
		const verdictPath = join(dir, "verdict.json");
		expect(existsSync(verdictPath)).toBe(true);
		const parsed = JSON.parse(readFileSync(verdictPath, "utf8"));
		expect(parsed.ok).toBe(true);
		expect(parsed.summary_path).toBe(summaryPath);
	});

	test("verdict.sh writes ok=false with error", () => {
		const dir = mktemp();
		const proc = Bun.spawnSync({
			cmd: [join(SCRIPTS_DIR, "verdict.sh"), "false"],
			env: { ...process.env, COMPACTION_DIR: dir, VERDICT_ERROR: "test error message" },
		});
		expect(proc.exitCode).toBe(0);
		const verdictPath = join(dir, "verdict.json");
		expect(existsSync(verdictPath)).toBe(true);
		const parsed = JSON.parse(readFileSync(verdictPath, "utf8"));
		expect(parsed.ok).toBe(false);
		expect(parsed.error).toBe("test error message");
	});

	test("write-md.sh writes stdin atomically", () => {
		const dir = mktemp();
		const outPath = join(dir, "out.md");
		const proc = Bun.spawnSync({
			cmd: ["bash", "-c", `echo "atomic content" | ${join(SCRIPTS_DIR, "write-md.sh")} "${outPath}"`],
		});
		expect(proc.exitCode).toBe(0);
		expect(readFileSync(outPath, "utf8").trim()).toBe("atomic content");
	});
});

// ========================================================================
// SECTION: spawn argv smoke (--exclude-tools must be accepted by pi)
// ========================================================================

describe("--exclude-tools argv acceptance", () => {
	test("pi --help documents --exclude-tools flag", () => {
		// Static check: the flag must be in pi's --help output. This is
		// cheaper than spawning a real pi -p child (which makes a network
		// call and times out in 5s).
		const proc = Bun.spawnSync({
			cmd: [join(process.env.HOME ?? "~", ".bun/bin/pi"), "--help"],
			timeout: 10_000,
		});
		expect(proc.exitCode).toBe(0);
		const help = proc.stdout.toString();
		expect(help).toContain("--exclude-tools");
	});
});

// ========================================================================
// SECTION: timeout race (verdict-after-kill catch via real pi -p stub)
// ========================================================================

describe("post-timeout verdict catch", () => {
	// We cannot directly call runSummarizerBranch (it spawns a real pi child
	// and uses private state). Instead, we simulate the post-waitForChild
	// path by writing verdict.json + summary.md and calling readVerifiedSummary,
	// which is the function the new code unconditionally invokes after the
	// child exits (regardless of exitCode). If readVerifiedSummary picks up
	// the verdict in the time window, the orchestrator uses it instead of
	// falling back to in-process.

	test("readVerifiedSummary picks up verdict written JUST before kill (race)", async () => {
		const dir = mktemp();
		const summaryPath = join(dir, "summary.md");
		const summaryContent = "# Race Test\n\nWritten at 299s of 300s timeout.\n";

		// Simulate: child writes summary at t=299s, verdict at t=300s, then killed at t=300.5s
		await new Promise((r) => setTimeout(r, 50));
		writeFileSync(summaryPath, summaryContent, "utf8");
		await new Promise((r) => setTimeout(r, 10));
		writeFileSync(
			join(dir, "verdict.json"),
			JSON.stringify({ ok: true, summary_path: summaryPath }),
			"utf8",
		);

		// Orchestrator's new code: readVerifiedSummary(dir) AFTER waitForChild returns.
		// This is the function call that would have happened post-timeout in
		// the live session. If it returns the summary, the orchestrator uses
		// it (no in-process fallback needed).
		const result = readVerifiedSummary(dir);
		expect(result).toBe(summaryContent);
	});
});
