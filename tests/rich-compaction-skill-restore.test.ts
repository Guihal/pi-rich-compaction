// Tests for rich-compaction skill-restore helpers:
//   extractReadSkills, parseImportantSkills, prependRestoredSkillsBlock
// Plus an integration test exercising the read → parse → prepend flow
// against a fake verdict.json.
//
// Run: cd $HOME/.pi/agent/extensions && bun test tests/rich-compaction-skill-restore.test.ts

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	extractReadSkills,
	parseImportantSkills,
	prependRestoredSkillsBlock,
} from "../src/index.ts";

const tempDirs: string[] = [];

function mktemp(): string {
	const d = join(tmpdir(), `rich-skill-restore-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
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

// ========================================================================
// SECTION: extractReadSkills
// ========================================================================

describe("extractReadSkills", () => {
	test("returns empty array for empty input", () => {
		expect(extractReadSkills(new Set())).toEqual([]);
	});

	test("ignores non-SKILL.md paths", () => {
		const set = new Set<string>([
			"/home/u/.pi/agent/rules/foo.json",
			"/home/u/.pi/agent/extensions/bar.ts",
			"/home/u/some/random/file.md",
		]);
		expect(extractReadSkills(set)).toEqual([]);
	});

	test("catches SKILL.md in ~/.pi/skills/", () => {
		const set = new Set<string>(["/home/u/.pi/skills/debug-hypotheses/SKILL.md"]);
		expect(extractReadSkills(set)).toEqual(["debug-hypotheses"]);
	});

	test("catches SKILL.md in ~/.pi/agent/skills/", () => {
		const set = new Set<string>(["/home/u/.pi/agent/skills/task-simple/SKILL.md"]);
		expect(extractReadSkills(set)).toEqual(["task-simple"]);
	});

	test("catches SKILL.md in ~/.agents/skills/", () => {
		const set = new Set<string>(["/home/u/.agents/skills/operator/SKILL.md"]);
		expect(extractReadSkills(set)).toEqual(["operator"]);
	});

	test("dedups when one skill is read from multiple roots", () => {
		const set = new Set<string>([
			"/home/u/.pi/agent/skills/operator/SKILL.md",
			"/home/u/.agents/skills/operator/SKILL.md",
		]);
		expect(extractReadSkills(set)).toEqual(["operator"]);
	});

	test("sorts alphabetically by name", () => {
		const set = new Set<string>([
			"/home/u/.agents/skills/operator/SKILL.md",
			"/home/u/.agents/skills/caveman/SKILL.md",
			"/home/u/.agents/skills/design-pipeline/SKILL.md",
		]);
		expect(extractReadSkills(set)).toEqual(["caveman", "design-pipeline", "operator"]);
	});

	test("ignores paths that look similar but are not skills", () => {
		// Note: the regex intentionally matches any `.../skills/<name>/SKILL.md`
		// path, not just the canonical three roots. False positives in
		// `allowedReadNames` are harmless: the `parseImportantSkills` intersection
		// with the summarizer's output drops anything not in skills-read.md.
		const set = new Set<string>([
			"/home/u/.pi/skills/SKILL.md", // no name segment
			"/home/u/.pi/skills/foo/BAR.md", // not SKILL.md
			"/home/u/.pi/skills/foo/SKILL.md.bak", // extra suffix
		]);
		expect(extractReadSkills(set)).toEqual([]);
	});
});

// ========================================================================
// SECTION: parseImportantSkills
// ========================================================================

describe("parseImportantSkills", () => {
	const allowed = ["operator", "task-simple", "design-pipeline"];

	test("returns empty when verdict has no important_skills field", () => {
		const verdict = JSON.stringify({ ok: true, summary_path: "/x/summary.md" });
		expect(parseImportantSkills(verdict, allowed)).toEqual([]);
	});

	test("parses important_skills array", () => {
		const verdict = JSON.stringify({ ok: true, important_skills: ["operator", "task-simple"] });
		expect(parseImportantSkills(verdict, allowed)).toEqual(["operator", "task-simple"]);
	});

	test("returns empty when important_skills is not an array", () => {
		const verdict = JSON.stringify({ ok: true, important_skills: "operator" });
		expect(parseImportantSkills(verdict, allowed)).toEqual([]);
	});

	test("returns empty when important_skills is null", () => {
		const verdict = JSON.stringify({ ok: true, important_skills: null });
		expect(parseImportantSkills(verdict, allowed)).toEqual([]);
	});

	test("filters by intersection with allowedReadNames (hallucinated names dropped)", () => {
		const verdict = JSON.stringify({
			ok: true,
			important_skills: ["operator", "hallucinated-skill", "task-simple"],
		});
		expect(parseImportantSkills(verdict, allowed)).toEqual(["operator", "task-simple"]);
	});

	test("dedups and sorts", () => {
		const verdict = JSON.stringify({
			ok: true,
			important_skills: ["task-simple", "operator", "operator", "task-simple"],
		});
		expect(parseImportantSkills(verdict, allowed)).toEqual(["operator", "task-simple"]);
	});

	test("drops non-string entries", () => {
		const verdict = JSON.stringify({
			ok: true,
			important_skills: ["operator", 42, null, "task-simple", { name: "x" }],
		});
		expect(parseImportantSkills(verdict, allowed)).toEqual(["operator", "task-simple"]);
	});

	test("returns empty when allowedReadNames is empty (nothing allowed)", () => {
		const verdict = JSON.stringify({ ok: true, important_skills: ["operator"] });
		expect(parseImportantSkills(verdict, [])).toEqual([]);
	});

	test("throws on malformed JSON (caller is expected to wrap in try/catch)", () => {
		const bad = "{this is not valid json";
		expect(() => parseImportantSkills(bad, allowed)).toThrow();
	});
});

// ========================================================================
// SECTION: prependRestoredSkillsBlock
// ========================================================================

describe("prependRestoredSkillsBlock", () => {
	const SUMMARY = `## Session Narrative

A session about skill-restore.

## Done

- [x] read rich-compaction.ts

## Critical Context

- none
`;

	test("returns summary unchanged when skills list is empty", () => {
		const result = prependRestoredSkillsBlock([], SUMMARY);
		expect(result).toBe(SUMMARY);
	});

	test("prepends ## Restored Skills block before summary", () => {
		const result = prependRestoredSkillsBlock(["operator", "task-simple"], SUMMARY);
		expect(result.startsWith("## Restored Skills (read first)")).toBe(true);
		expect(result).toContain("- operator");
		expect(result).toContain("- task-simple");
		// Original summary content must be preserved, untouched.
		expect(result.endsWith(SUMMARY)).toBe(true);
		// Section "## Session Narrative" must still be in the body (after the block).
		expect(result).toContain("## Session Narrative");
		expect(result).toContain("A session about skill-restore.");
		expect(result).toContain("## Critical Context");
	});

	test("block contains --- separator between skills and summary", () => {
		const result = prependRestoredSkillsBlock(["operator"], SUMMARY);
		// Expect "---" line somewhere between the skills list and the original body.
		const skillsBlockEnd = result.indexOf("- operator") + "- operator".length;
		const summaryStart = result.indexOf("## Session Narrative");
		const between = result.slice(skillsBlockEnd, summaryStart);
		expect(between).toContain("---");
	});

	test("single skill still gets a block", () => {
		const result = prependRestoredSkillsBlock(["only-one"], SUMMARY);
		expect(result).toContain("- only-one");
		expect(result).toContain("## Session Narrative");
	});
});

// ========================================================================
// SECTION: integration — read skills → parse → prepend pipeline
// ========================================================================

describe("integration: fileOps.read → skills-read.md → verdict.json → summary prepend", () => {
	test("end-to-end with fake verdict.json and a pre-built summary.md", () => {
		const dir = mktemp();
		const fileOps = new Set<string>([
			"/home/u/.agents/skills/operator/SKILL.md",
			"/home/u/.pi/agent/skills/task-simple/SKILL.md",
			"/home/u/.agents/skills/operator/SKILL.md", // duplicate — should dedup
			"/home/u/.pi/agent/extensions/rich-compaction.ts", // not a skill — should be ignored
		]);
		const allowedNames = extractReadSkills(fileOps);
		expect(allowedNames).toEqual(["operator", "task-simple"]);

		// Verdict with one critical skill (operator), and one hallucinated (fake-skill).
		const verdictRaw = JSON.stringify({
			ok: true,
			summary_path: join(dir, "summary.md"),
			important_skills: ["operator", "fake-skill"],
		});
		writeFileSync(join(dir, "verdict.json"), verdictRaw, "utf8");

		// Summary body (any non-empty string).
		const summaryBody = "## Session Narrative\n\nA test session.\n";
		writeFileSync(join(dir, "summary.md"), summaryBody, "utf8");

		// Run the parse + prepend path that the orchestrator uses.
		const allowedFromDisk = extractReadSkills(fileOps);
		const verdictFromDisk = readFileSync(join(dir, "verdict.json"), "utf8");
		const important = parseImportantSkills(verdictFromDisk, allowedFromDisk);
		expect(important).toEqual(["operator"]); // fake-skill filtered out

		const finalSummary = prependRestoredSkillsBlock(important, summaryBody);
		expect(finalSummary.startsWith("## Restored Skills (read first)")).toBe(true);
		expect(finalSummary).toContain("- operator");
		expect(finalSummary).not.toContain("- fake-skill");
		expect(finalSummary.endsWith(summaryBody)).toBe(true);
	});

	test("integration: silent fallback when verdict.json is missing", () => {
		const dir = mktemp();
		const fileOps = new Set<string>(["/home/u/.agents/skills/operator/SKILL.md"]);
		const summaryBody = "## Session Narrative\n\nno verdict\n";
		writeFileSync(join(dir, "summary.md"), summaryBody, "utf8");

		// No verdict.json exists — simulate the try/catch silent-fallback.
		let important: string[] = [];
		try {
			const verdictRaw = readFileSync(join(dir, "verdict.json"), "utf8");
			important = parseImportantSkills(verdictRaw, extractReadSkills(fileOps));
		} catch {
			important = []; // silent
		}
		expect(important).toEqual([]);
		const finalSummary = prependRestoredSkillsBlock(important, summaryBody);
		expect(finalSummary).toBe(summaryBody); // unchanged
	});

	test("integration: silent fallback when verdict.json is malformed", () => {
		const dir = mktemp();
		const fileOps = new Set<string>(["/home/u/.agents/skills/operator/SKILL.md"]);
		const summaryBody = "## Session Narrative\n\nbad verdict\n";
		writeFileSync(join(dir, "summary.md"), summaryBody, "utf8");
		writeFileSync(join(dir, "verdict.json"), "{not json", "utf8");

		let important: string[] = [];
		try {
			const verdictRaw = readFileSync(join(dir, "verdict.json"), "utf8");
			important = parseImportantSkills(verdictRaw, extractReadSkills(fileOps));
		} catch {
			important = []; // silent
		}
		expect(important).toEqual([]);
		const finalSummary = prependRestoredSkillsBlock(important, summaryBody);
		expect(finalSummary).toBe(summaryBody);
	});

	test("integration: empty important_skills → no prepend (no block added)", () => {
		const dir = mktemp();
		const fileOps = new Set<string>(["/home/u/.agents/skills/operator/SKILL.md"]);
		const summaryBody = "## Session Narrative\n\nempty\n";
		writeFileSync(join(dir, "summary.md"), summaryBody, "utf8");
		writeFileSync(
			join(dir, "verdict.json"),
			JSON.stringify({ ok: true, summary_path: join(dir, "summary.md"), important_skills: [] }),
			"utf8",
		);

		const verdictRaw = readFileSync(join(dir, "verdict.json"), "utf8");
		const important = parseImportantSkills(verdictRaw, extractReadSkills(fileOps));
		expect(important).toEqual([]);
		const finalSummary = prependRestoredSkillsBlock(important, summaryBody);
		expect(finalSummary).toBe(summaryBody);
		expect(finalSummary).not.toContain("## Restored Skills");
	});
});
