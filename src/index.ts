// Rich Compaction Extension — single-file, see ~/.pi/agent/compactors/rich.md
// for the child-prompt. Variant A: orchestrator + summarizeInProcess
// co-located; each business logic = separate function. Default export ≤15 lines.

import { spawn } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { AbortSignal as NodeAbortSignal } from "node:events";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { convertToLlm, generateSummary, serializeConversation } from "@earendil-works/pi-coding-agent";

// ========================================================================
// SECTION: invariant constants (VERBATIM from 21.07, byte-for-byte fallback)
// ========================================================================

const SYSTEM_INTENT = `You are summarizing a CODING session between a user and an AI coding agent. This summary REPLACES the raw conversation history — the resuming model will see ONLY your summary, not the messages above. Your job is to preserve enough context that work continues seamlessly, not to write a terse checklist.

Rules:
- Preserve EXACT file paths, function/variable/type names, commands, and error messages verbatim.
- Preserve the USER'S OWN WORDS for what they asked (they may be terse or telegraphic — do not paraphrase away intent).
- Be information-dense. Prefer concrete specifics over generic labels. Do NOT continue the work or answer any question in the conversation — ONLY output the summary.`;

const RICH_TEMPLATE = `Produce the summary in this EXACT markdown structure:

## Session Narrative
[2-6 sentences of prose: what this session was about and how it unfolded. This is the context a bare checklist loses.]

## Done
- [Completed items with concrete outcomes — what actually changed and the result]

## In Progress
- [Current work and its EXACT state; "(none)" if nothing pending]

## Verbatim User Requests
- ["Quote the user's actual asks, especially the most recent"]

## Key Decisions
- **[Decision]**: [why — rationale/tradeoff]

## Files & Code
- \`path/to/file\`: [what changed and why; include a minimal key snippet ONLY if load-bearing for continuation]

## Next Steps
1. [Ordered, concrete, tied to the latest user request]

## Critical Context
- [Data, references, constraints, or gotchas needed to continue; "(none)" if not applicable]

Keep each section tight but complete. Never drop exact identifiers to save space.`;

interface FileOps {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
}

/** Append an explicit, high-signal file list (cheap, survives summarizer omissions). */
function formatFileOps(fileOps: FileOps): string {
	const lines: string[] = [];
	const add = (label: string, set: Set<string>) => {
		if (set.size > 0) lines.push(`- ${label}: ${[...set].join(", ")}`);
	};
	add("read", fileOps.read);
	add("written", fileOps.written);
	add("edited", fileOps.edited);
	return lines.length ? `\n\n## File Operations\n${lines.join("\n")}` : "";
}

// ========================================================================
// SECTION: config (parse, load, resolve)
// ========================================================================

const COMPACTORS_DIR = process.env.PI_RICH_COMPACTORS_DIR ?? join(homedir(), ".pi/agent/compactors");
const COMPACTION_BASE_DIR = process.env.PI_RICH_COMPACTION_BASE_DIR ?? join(homedir(), ".pi/agent/compaction");
const MAX_CHILD_STDERR_BYTES = 1_048_576; // 1 MiB capture bound

interface CompactorConfig {
	disabled?: boolean;
	name: string;
	enabled: boolean;
	model: string | null;
	prompt_file: string;
	thinking: string;
	timeout_min: number;
	max_context_chars: number;
	fallback: string; // "in-process" (used) | "default-compaction" (REMOVED at runtime, schema-only)
}

/** Sentinel for invalid/missing config — used by initializeConfig + registerOrchestratorHooks. */
const DISABLED_SENTINEL: CompactorConfig = {
	disabled: true,
	name: "rich",
	enabled: false,
	model: null,
	prompt_file: "rich.md",
	thinking: "low",
	timeout_min: 5,
	max_context_chars: 200000,
	fallback: "in-process",
};

/** Per-config lazy piBin cache (config-scoped, NOT module-level — avoids test pollution). */
interface CompactorRuntimeState {
	piBin: string | null;
}

function parseCompactorConfig(json: string): CompactorConfig {
	const parsed = JSON.parse(json) as Partial<CompactorConfig> & { name?: string };
	if (typeof parsed.name !== "string" || parsed.name.length === 0) {
		throw new Error("compactor config: missing 'name'");
	}
	return {
		disabled: false,
		name: parsed.name,
		enabled: parsed.enabled !== false,
		model: parsed.model ?? null,
		prompt_file: typeof parsed.prompt_file === "string" ? parsed.prompt_file : `${parsed.name}.md`,
		thinking: typeof parsed.thinking === "string" ? parsed.thinking : "low",
		timeout_min: typeof parsed.timeout_min === "number" ? parsed.timeout_min : 5,
		max_context_chars:
			typeof parsed.max_context_chars === "number" ? parsed.max_context_chars : 200000,
		fallback: typeof parsed.fallback === "string" ? parsed.fallback : "in-process",
	};
}

/** Load a single compactor config; on any error return null + log. */
function loadCompactorConfig(name: string): CompactorConfig | null {
	const path = join(COMPACTORS_DIR, `${name}.json`);
	if (!existsSync(path)) {
		notifyProgress(null, "config-warn", `compactor config not found: ${path}`);
		return null;
	}
	try {
		const cfg = parseCompactorConfig(readFileSync(path, "utf8"));
		if (cfg.name !== name) {
			notifyProgress(null, "config-warn", `compactor name mismatch: ${cfg.name} vs ${name}`);
			return null;
		}
		return cfg;
	} catch (err) {
		notifyProgress(null, "config-warn", `failed to parse ${path}: ${(err as Error).message}`);
		return null;
	}
}

/** Module-load: load all configs; for now only "rich" is wired. */
function loadAndValidateConfig(): CompactorConfig {
	const cfg = loadCompactorConfig("rich");
	if (!cfg) {
		throw new Error("failed to load 'rich' compactor config");
	}
	return cfg;
}

/** Resolve path to `pi` binary; cached on the per-config state. */
function resolvePiBin(state: CompactorRuntimeState): string | null {
	if (state.piBin !== null) return state.piBin;
	// Common locations.
	const candidates = [
		process.env.PI_BIN,
		join(homedir(), ".bun/bin/pi"),
		"/usr/local/bin/pi",
		"/usr/bin/pi",
	].filter((p): p is string => typeof p === "string" && p.length > 0);
	for (const c of candidates) {
		try {
			if (c.includes(sep) || c.startsWith("/")) {
				if (existsSync(c) && statSync(c).isFile()) {
					state.piBin = c;
					return c;
				}
			}
		} catch {
			/* ignore */
		}
	}
	// Fallback: rely on PATH.
	state.piBin = "pi";
	return state.piBin;
}

// ========================================================================
// SECTION: artifacts (render + dump + parse)
// ========================================================================

/** Build the conversation-input text from a preparation object. */
function buildConversationInput(preparation: {
	messagesToSummarize: ReadonlyArray<unknown>;
	turnPrefixMessages: ReadonlyArray<unknown>;
	previousSummary?: string;
}): { conversationText: string; prevBlock: string } {
	const conversationText = serializeConversation(
		convertToLlm([...preparation.messagesToSummarize, ...preparation.turnPrefixMessages] as never[]),
	);
	const prevBlock = preparation.previousSummary
		? `The conversation already had this summary — UPDATE it with the new messages, preserving still-relevant information:\n<previous-summary>\n${preparation.previousSummary}\n</previous-summary>\n\n`
		: "";
	return { conversationText, prevBlock };
}

/** Build the SHORT user prompt for the child. Auditor-style: child reads
 *  artifacts from disk (per rich.md system prompt), NOT from inline content.
 *  This keeps argv/stdin small (E2BIG-safe) and matches the auditor pattern. */
function renderChildPrompt(
	preparation: {
		previousSummary?: string;
		messagesToSummarize: ReadonlyArray<unknown>;
		turnPrefixMessages: ReadonlyArray<unknown>;
		fileOps: FileOps;
		tokensBefore: number;
	},
	artifactDir: string,
): string {
	const conversationPath = join(artifactDir, "conversation.md");
	const prevSummaryPath = join(artifactDir, "previous-summary.md");
	const fileOpsPath = join(artifactDir, "file-operations.md");
	const summaryOutPath = join(artifactDir, "summary.md");
	const verdictOutPath = join(artifactDir, "verdict.json");
	const lines: string[] = [
		"Process the rich-compaction artifacts and produce summary.md + verdict.json.",
		"",
		"Read these files in order:",
		`  1. ${conversationPath}    — raw transcript (always present)`,
		preparation.previousSummary
			? `  2. ${prevSummaryPath}  — previous summary to UPDATE`
			: "  2. (no previous-summary.md — this is the first summary)",
		`  3. ${fileOpsPath}     — tracked read/written/edited file lists`,
		"",
		"Apply SYSTEM_INTENT + RICH_TEMPLATE (see rich.md system prompt).",
		`Write ${summaryOutPath} (the structured summary).`,
		`Write ${verdictOutPath} with {\"ok\": true, \"summary_path\": \"<abs path>\"} on success.`,
		"Print the verdict JSON as the LAST line of stdout. Exit 0 on success, 1 on failure.",
	];
	if (preparation.tokensBefore > 0) {
		lines.push("", `tokensBefore: ${preparation.tokensBefore}`);
	}
	return lines.join("\n");
}

/** Stable per-call dump slug: "rich-NNNN-name" (zero-padded 4 digits). */
function pickDumpSlug(counter: number, name: string): string {
	const padded = String(counter).padStart(4, "0");
	return `${name}-${padded}-${name}`;
}

/** Prepare a unique artifact dir under COMPACTION_BASE_DIR/<sessionId>/<slug>. */
function prepareArtifactDir(
	sessionId: string,
	slug: string,
): string {
	const base = join(COMPACTION_BASE_DIR, sessionId, slug);
	if (!existsSync(base)) {
		mkdirSync(base, { recursive: true, mode: 0o700 });
	}
	return base;
}

/** Dump conversation/previous-summary/file-operations into the artifact dir. */
function dumpArtifacts(
	dir: string,
	preparation: {
		previousSummary?: string;
		messagesToSummarize: ReadonlyArray<unknown>;
		turnPrefixMessages: ReadonlyArray<unknown>;
		fileOps: FileOps;
	},
): void {
	const { conversationText, prevBlock } = buildConversationInput(preparation);
	writeFileSync(join(dir, "conversation.md"), conversationText, "utf8");
	if (preparation.previousSummary) {
		writeFileSync(join(dir, "previous-summary.md"), preparation.previousSummary, "utf8");
	}
	const fileOpsMd = formatFileOps(preparation.fileOps);
	writeFileSync(join(dir, "file-operations.md"), fileOpsMd || "(none)", "utf8");
	// Skill-restore: dump read SKILL.md paths (dedup, sorted) for the summarizer.
	dumpSkillsRead(dir, preparation.fileOps.read);
	// Self-contained deployment: copy helper scripts into the artifact dir.
	dumpScripts(dir);
	// Dump the prepared prompt for debugging.
	const prompt = `${SYSTEM_INTENT}\n\n${prevBlock}<conversation>\n${conversationText}\n</conversation>\n\n${RICH_TEMPLATE}`;
	writeFileSync(join(dir, "prompt.md"), prompt, "utf8");
}

/** Parsed verdict from child session. */
interface CompactionVerdict {
	ok: boolean;
	summary_path?: string;
	error?: string;
}

function parseCompactionVerdict(raw: string): CompactionVerdict | null {
	const lines = raw.trim().split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]!.trim();
		if (!line.startsWith("{")) continue;
		try {
			const parsed = JSON.parse(line) as CompactionVerdict;
			if (typeof parsed.ok === "boolean") return parsed;
		} catch {
			/* keep scanning earlier lines */
		}
	}
	return null;
}

// ========================================================================
// SECTION: skill-restore (collect read skills, parse summarizer's
// important_skills verdict, prepend restored-skills block to summary)
// ========================================================================

/** Regex matches `**\/skills\/<name>\/SKILL.md` under any of the three
 *  skill roots (`~/.pi/skills/`, `~/.pi/agent/skills/`, `~/.agents/skills/`).
 *  Capture group 1 = skill name. */
const SKILL_MD_PATH_RE = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/;

/** Extract skill names from fileOps.read, dedup by name, sort alphabetical.
 *  Pure function; exported for unit tests. */
export function extractReadSkills(fileOpsRead: Set<string>): string[] {
	const names = new Set<string>();
	for (const path of fileOpsRead) {
		const m = path.match(SKILL_MD_PATH_RE);
		if (m && m[1]) names.add(m[1]);
	}
	return [...names].sort((a, b) => a.localeCompare(b));
}

/** Dump the list of skills read this session to <dir>/skills-read.md.
 *  No-op when the read set is empty. */
function dumpSkillsRead(dir: string, fileOpsRead: Set<string>): void {
	const names = extractReadSkills(fileOpsRead);
	if (names.length === 0) return;
	const lines = ["# Skills read in this session (dedup, sorted)", "", ...names.map((n) => `- ${n}`)];
	writeFileSync(join(dir, "skills-read.md"), `${lines.join("\n")}\n`, "utf8");
}

/** Parse verdict.json and return the intersection of `important_skills`
 *  with `allowedReadNames`, dedup'd, sorted. Throws on malformed JSON
 *  or non-array important_skills (caller wraps in try/catch). */
export function parseImportantSkills(verdictRaw: string, allowedReadNames: string[]): string[] {
	const parsed = JSON.parse(verdictRaw) as { important_skills?: unknown };
	const raw = parsed.important_skills;
	if (!Array.isArray(raw)) return [];
	const allowed = new Set(allowedReadNames);
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item === "string" && allowed.has(item)) {
			seen.add(item);
		}
	}
	return [...seen].sort((a, b) => a.localeCompare(b));
}

/** Prepend a `## Restored Skills (read first)` block to the summary when
 *  `skills` is non-empty. No-op when empty. */
export function prependRestoredSkillsBlock(skills: string[], summary: string): string {
	if (skills.length === 0) return summary;
	const lines = ["## Restored Skills (read first)", "", ...skills.map((s) => `- ${s}`), "", "---", ""];
	return `${lines.join("\n")}${summary}`;
}

// ========================================================================
// SECTION: scripts-deploy (auto-deploy helper scripts into artifact dir)
// ========================================================================

/** Resolve the package root from import.meta.url. Works for both src/ and dist/
 *  layouts because we always walk up exactly one level (the index file is
 *  expected to live at `<root>/src/index.ts` or `<root>/dist/index.js`).
 *  Override via `PI_RICH_PACKAGE_ROOT` if the layout differs. */
function packageRoot(): string {
	return process.env.PI_RICH_PACKAGE_ROOT ?? dirname(join(fileURLToPath(import.meta.url), ".."));
}

/** Copy the four helper scripts from `<packageRoot>/assets/scripts/` into
 *  `<dir>/scripts/`. Makes the child summarizer self-contained — no need
 *  for the user to pre-populate `~/.pi/agent/compactors/scripts/`. */
function dumpScripts(dir: string): void {
	const scriptsDir = join(dir, "scripts");
	mkdirSync(scriptsDir, { recursive: true, mode: 0o700 });
	const sourceDir = join(packageRoot(), "assets", "scripts");
	for (const name of ["read-md.sh", "write-md.sh", "verdict.sh", "list-artifacts.sh"]) {
		copyFileSync(join(sourceDir, name), join(scriptsDir, name));
		chmodSync(join(scriptsDir, name), 0o755);
	}
}

// ========================================================================
// SECTION: child-protocol (spawn, stderr parsing, JSON contract)
// ========================================================================

import type { ChildProcess } from "node:child_process";

interface SpawnedChild {
	child: ChildProcess;
	stdoutBuf: { current: string };
	stderrBuf: { current: string };
}

function spawnChild(
	bin: string,
	args: string[],
	env: Record<string, string | undefined>,
	cwd: string,
	stdinData?: string,
): SpawnedChild {
	const child = spawn(bin, args, {
		env: env as NodeJS.ProcessEnv,
		cwd,
		detached: true, // process group leader → process.kill(-pid, SIGKILL) kills descendants
		stdio: ["pipe", "pipe", "pipe"],
	}) as ChildProcess;
	if (stdinData !== undefined) {
		// Pipe large prompt via stdin (avoids E2BIG: OS argv limit ~128KB per arg).
		child.stdin?.on("error", () => {
			/* EPIPE if child exits before we finish writing — ignore */
		});
		child.stdin?.end(stdinData, "utf8");
	} else {
		child.stdin?.end();
	}
	const stdoutBuf = { current: "" };
	const stderrBuf = { current: "" };
	child.stdout?.setEncoding("utf8");
	child.stderr?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => {
		stdoutBuf.current += chunk;
	});
	child.stderr?.on("data", (chunk: string) => {
		if (stderrBuf.current.length < MAX_CHILD_STDERR_BYTES) {
			stderrBuf.current += chunk;
			if (stderrBuf.current.length > MAX_CHILD_STDERR_BYTES) {
				stderrBuf.current = stderrBuf.current.slice(0, MAX_CHILD_STDERR_BYTES);
			}
		}
	});
	return { child, stdoutBuf, stderrBuf };
}

interface ProgressLine {
	pct: number;
	msg: string;
}

function parseProgressLines(buf: string): ProgressLine[] {
	const out: ProgressLine[] = [];
	const lines = buf.split(/\r?\n/);
	for (const line of lines) {
		const m = line.match(/^PROGRESS\s+(\d{1,3}):\s*(.*)$/);
		if (!m) continue;
		const pct = Math.max(0, Math.min(100, parseInt(m[1] ?? "0", 10)));
		out.push({ pct, msg: m[2] ?? "" });
	}
	return out;
}

/** Stream child stderr → notifyProgress. Idempotent on child close. */
function wireProgressForwarding(
	child: ChildProcess,
	stderrBuf: { current: string },
	ctx: { ui?: { notify?: (m: string, l?: "info" | "warning" | "error") => void } } | null,
): void {
	let trailing = "";
	const onData = (chunk: string) => {
		trailing += chunk;
		const parts = trailing.split(/\r?\n/);
		trailing = parts.pop() ?? "";
		for (const line of parts) {
			const parsed = parseProgressLines(line);
			if (parsed.length > 0) {
				for (const p of parsed) {
					notifyProgress(ctx, `[child ${p.pct}%]`, p.msg);
				}
			}
		}
	};
	child.stderr?.on("data", onData);
	const onClose = () => {
		// Flush trailing buffer (last line without \n).
		if (trailing.length > 0) {
			const parsed = parseProgressLines(trailing);
			if (parsed.length > 0) {
				for (const p of parsed) {
					notifyProgress(ctx, `[child ${p.pct}%]`, p.msg);
				}
			}
			trailing = "";
		}
	};
	child.once("close", onClose);
}

/** Wait for child to exit, with timeout. Single-settlement; preserve other listeners. */
function waitForChild(
	child: ChildProcess,
	timeoutMin: number,
): Promise<number> {
	return new Promise<number>((resolve, reject) => {
		let settled = false;
		const onError = (e: Error) => settle(reject, e);
		const onClose = (code: number | null) => settle(resolve, code ?? -1);
		const settle = (fn: (v: unknown) => void, value: unknown) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			child.off("error", onError);
			child.off("close", onClose);
			fn(value);
		};
		const timer = setTimeout(async () => {
			try {
				process.kill(-(child.pid ?? 0), "SIGKILL");
			} catch {
				try {
					child.kill("SIGKILL");
				} catch {
					/* ignore */
				}
			}
			// Await close before settling.
			await new Promise<void>((r) => {
				const t = setTimeout(r, 500);
				child.once("close", () => {
					clearTimeout(t);
					r();
				});
			});
			settle(reject, new Error("timeout"));
		}, timeoutMin * 60_000);
		child.on("error", onError);
		child.on("close", onClose);
	});
}

// ========================================================================
// SECTION: fallback (in-process summarizer) — INVARIANT body
// ========================================================================

interface SummarizeArgs {
	preparation: {
		messagesToSummarize: ReadonlyArray<unknown>;
		turnPrefixMessages: ReadonlyArray<unknown>;
		tokensBefore: number;
		firstKeptEntryId: string;
		previousSummary?: string;
		fileOps: FileOps;
	};
	ctx: {
		model: { id: string } | undefined;
		modelRegistry: {
			getApiKeyAndHeaders: (m: { id: string }) => Promise<
				{ ok: true; apiKey?: string; headers?: Record<string, string>; env?: Record<string, string> } | { ok: false; error?: string }
			>;
		};
		ui?: { notify?: (m: string, l?: "info" | "warning" | "error") => void };
	};
	signal: AbortSignal;
}

export async function summarizeInProcess(args: SummarizeArgs): Promise<string | undefined> {
	const { preparation, ctx, signal } = args;
	const note = (msg: string, level: "info" | "warning" = "warning") => {
		if (!signal.aborted && ctx.ui?.notify) ctx.ui.notify(`[rich-compaction] ${msg}`, level);
	};

	try {
		const { messagesToSummarize, turnPrefixMessages, tokensBefore, firstKeptEntryId, previousSummary, fileOps } =
			preparation;

		if (messagesToSummarize.length === 0) {
			note(`nothing to summarize (${preparation.tokensBefore}), using default`);
			return undefined;
		}

		const model = ctx.model;
		if (!model) {
			note("no active model, using default");
			return undefined;
		}

		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (!auth.ok) {
			note("auth resolution failed, using default");
			return undefined;
		}

		// Combine SYSTEM_INTENT (rules) + RICH_TEMPLATE (structure) into a single
		// custom-instructions blob passed to pi's canonical generateSummary. This
		// replaces the original direct `complete()` call (which imported from a
		// non-existent @earendil-works/pi-ai/compat subpath) with the supported
		// public API while keeping the rich-structured prompt intact.
		const customInstructions = `${SYSTEM_INTENT}\n\n${RICH_TEMPLATE}`;
		// Note: previousSummary is passed through generateSummary's own argument
		// (it constructs the UPDATE-prefix internally), not manually wrapped here.

		note(`summarizing ${tokensBefore.toLocaleString()} tokens with ${model.id}…`, "info");

		// Use generateSummary from pi-coding-agent (canonical public API).
		// Signature: (currentMessages, model, reserveTokens, apiKey, headers?,
		// signal?, customInstructions?, previousSummary?, thinkingLevel?, streamFn?).
		const allMessages = convertToLlm([...messagesToSummarize, ...turnPrefixMessages] as never[]);

		// One retry on empty-or-error: transient empty/failed responses are the main cause of
		// "sometimes rich, sometimes the old checklist". Abort short-circuits without a retry.
		let summary = "";
		for (let attempt = 0; attempt < 2 && !summary && !signal.aborted; attempt++) {
			try {
				summary = await generateSummary(
					allMessages,
					model as never,
					8192,
					auth.apiKey,
					auth.headers,
					signal as unknown as NodeAbortSignal,
					customInstructions,
					previousSummary,
				);
			} catch (e) {
				if (signal.aborted || attempt === 1) {
					notifyProgress(ctx, "summarize-error", e instanceof Error ? e.message : String(e));
					throw e;
				}
			}
		}
		if (signal.aborted) return undefined;
		if (!summary) {
			note("empty summary after retry, using default");
			return undefined;
		}

		summary += formatFileOps(fileOps);
		// Wrap into the expected shape; caller (runRecursionGuardBranch) extracts .compaction.
		return JSON.stringify({ compaction: { summary, firstKeptEntryId, tokensBefore } });
	} catch (error) {
		if (signal.aborted) return undefined;
		const message = error instanceof Error ? error.message : String(error);
		note(`failed (${message}), using default`);
		return undefined;
	}
}

/** Parse summarizeInProcess output back into the {compaction} shape. */
function unwrapSummaryJson(raw: string | undefined): { summary: string; firstKeptEntryId: string; tokensBefore: number } | undefined {
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw) as { compaction?: { summary?: string; firstKeptEntryId?: string; tokensBefore?: number } };
		if (parsed.compaction && typeof parsed.compaction.summary === "string") {
			return {
				summary: parsed.compaction.summary,
				firstKeptEntryId: parsed.compaction.firstKeptEntryId ?? "",
				tokensBefore: parsed.compaction.tokensBefore ?? 0,
			};
		}
	} catch {
		/* fall through */
	}
	return undefined;
}

// ========================================================================
// SECTION: recursion-guard policy (centralized)
// ========================================================================

function isRecursionGuardActive(): boolean {
	return process.env.PI_COMPACTION_SUMMARIZER === "1";
}

// ========================================================================
// SECTION: notification helpers
// ========================================================================

function notifyProgress(
	ctx: { ui?: { notify?: (m: string, l?: "info" | "warning" | "error") => void } } | null,
	stage: string,
	msg: string,
): void {
	const target = ctx?.ui ?? { notify: (m: string) => console.warn(`[rich-compaction] ${m}`) };
	target.notify?.(`(${stage}) ${msg}`, "info");
}

function setProgressStatus(
	ctx: { ui?: { setStatus?: (key: string, text: string | undefined) => void } } | null,
	key: string,
	text: string | undefined,
): void {
	ctx?.ui?.setStatus?.(key, text);
}

function startProgressTimer(
	ctx: { ui?: { setStatus?: (key: string, text: string | undefined) => void }; sessionManager?: { getSessionId?: () => string } } | null,
	key: string,
	initialText: string,
): () => void {
	const startedAt = Date.now();
	const sid = ctx?.sessionManager?.getSessionId?.() ?? `anon-${startedAt}`;
	const fullKey = `${key}:${sid}`;
	setProgressStatus(ctx, fullKey, initialText);
	const handle = setInterval(() => {
		const elapsed = Math.floor((Date.now() - startedAt) / 1000);
		setProgressStatus(ctx, fullKey, `${initialText} ${elapsed}s`);
	}, 1000);
	// Don't keep the process alive purely for the timer.
	(handle as unknown as { unref?: () => void }).unref?.();
	return () => {
		clearInterval(handle);
		setProgressStatus(ctx, fullKey, undefined);
	};
}

// ========================================================================
// SECTION: BRANCHES (recursion-guard + summarizer) and ORCHESTRATOR
// ========================================================================

type CompactorEvent = {
	preparation: {
		messagesToSummarize: ReadonlyArray<unknown>;
		turnPrefixMessages: ReadonlyArray<unknown>;
		tokensBefore: number;
		firstKeptEntryId: string;
		previousSummary?: string;
		fileOps: FileOps;
	};
	signal: AbortSignal;
	reason: string;
};

type CompactorCtx = {
	cwd: string;
	model: { id: string } | undefined;
	modelRegistry: SummarizeArgs["ctx"]["modelRegistry"];
	ui?: {
		notify?: (m: string, l?: "info" | "warning" | "error") => void;
		setStatus?: (key: string, text: string | undefined) => void;
	};
	sessionManager?: { getSessionId?: () => string };
	hasUI?: boolean;
};

type CompactionResult = { compaction: { summary: string; firstKeptEntryId: string; tokensBefore: number } };

/** Recursion-guard branch: direct call to summarizeInProcess (no spawn). */
async function runRecursionGuardBranch(
	event: CompactorEvent,
	ctx: CompactorCtx,
): Promise<CompactionResult | undefined> {
	const raw = await summarizeInProcess({
		preparation: event.preparation,
		ctx: { model: ctx.model, modelRegistry: ctx.modelRegistry, ui: ctx.ui },
		signal: event.signal,
	});
	const parsed = unwrapSummaryJson(raw);
	if (!parsed) return undefined;
	return {
		compaction: {
			summary: parsed.summary,
			firstKeptEntryId: parsed.firstKeptEntryId,
			tokensBefore: parsed.tokensBefore,
		},
	};
}

/** Summarizer branch: spawn child pi session, read verdict, fallback on any error. */
async function runSummarizerBranch(
	event: CompactorEvent,
	ctx: CompactorCtx,
	cfg: CompactorConfig,
	nextSlug: () => number,
	state: CompactorRuntimeState,
	activeStopTimers: Set<() => void>,
	activeChilds: Set<{ pid: number; kill: (sig: string) => void }>,
): Promise<CompactionResult | undefined> {
	if (event.signal.aborted) return undefined;

	const sessionId = ctx.sessionManager?.getSessionId?.() ?? `anon-${Date.now()}`;
	const slug = pickDumpSlug(nextSlug(), cfg.name);
	const dir = prepareArtifactDir(sessionId, slug);

	notifyProgress(ctx, "(1/5 20%)", "dumping artifacts…");
	dumpArtifacts(dir, event.preparation);

	notifyProgress(ctx, "(2/5 30%)", "spawning summarizer session…");
	const userPrompt = renderChildPrompt(event.preparation, dir);

	const bin = resolvePiBin(state);
	if (!bin) {
		notifyProgress(ctx, "fallback", "pi binary not found; falling back to in-process");
		return runRecursionGuardBranch(event, ctx);
	}

	const argv: string[] = ["-p", "--no-context-files", "--no-session"];
	// Disable built-in file-lookup tools — child must use the 3 scripts in
	// COMPACTORS_DIR/scripts/ (and bash remains available for them). This
	// enforces "1 LLM call" structurally: no second turn via tool follow-up.
	argv.push("--exclude-tools", "read,edit,write,grep,find,ls,glob,project_structure");
	// Model resolution: inherit the CURRENT session model (ctx.model.id) so the
	// summarizer runs on the same provider/model as the host — a separate
	// cfg.model can go stale (2026-08-07: minimax-m3-big-context 400 invalid
	// model name → verdict.json never written → skill-restore silently skipped).
	// cfg.model is only a fallback when the session has no model.
	const summarizerModel = ctx.model?.id ?? cfg.model;
	if (summarizerModel) argv.push("--model", summarizerModel);
	argv.push("--thinking", cfg.thinking, "--system-prompt", join(COMPACTORS_DIR, cfg.prompt_file));

	const env: Record<string, string | undefined> = {
		...process.env,
		PI_COMPACTION_SUMMARIZER: "1",
		// Belt-and-suspenders: ensure auditor no-op even if its recursion-guard
		// in the audit subsystem's recursion-guard is bypassed (e.g., by a future refactor).
		PI_AUDITOR: "1",
		COMPACTION_DIR: dir,
	};

	// Pass large userPrompt via stdin (E2BIG-safe: avoids OS argv limit ~128KB/arg).
	const { child, stdoutBuf, stderrBuf } = spawnChild(bin, argv, env, ctx.cwd, userPrompt);

	wireProgressForwarding(child, stderrBuf, ctx);
	const stopTimer = startProgressTimer(ctx, "rich-compaction", "(3/5 60%) waiting for summary.md…");
	activeStopTimers.add(stopTimer);

	const childTracker = {
		pid: child.pid ?? 0,
		kill: (sig: string) => {
			try {
				process.kill(-child.pid!, sig);
			} catch {
				try {
					child.kill(sig);
				} catch {
					/* ignore */
				}
			}
		},
	};
	activeChilds.add(childTracker);

	const onAbort = () => childTracker.kill("SIGTERM");
	event.signal.addEventListener?.("abort", onAbort);

	let earlyVerdict: string | undefined;
	const pollHandle = setInterval(() => {
		try {
			const v = readVerifiedSummary(dir);
			if (v && v.length > 0) earlyVerdict = v;
		} catch {
			/* ignore transient read errors */
		}
	}, 200);
	(pollHandle as unknown as { unref?: () => void }).unref?.();

	let exitCode = -1;
	try {
		exitCode = await waitForChild(child, cfg.timeout_min);
	} finally {
		clearInterval(pollHandle);
		stopTimer();
		activeStopTimers.delete(stopTimer);
		event.signal.removeEventListener?.("abort", onAbort);
		activeChilds.delete(childTracker);
	}

	// Always dump summarizer log for diagnosis.
	try {
		writeFileSync(join(dir, "summarizer.log"), stderrBuf.current, "utf8");
	} catch {
		/* ignore */
	}

	notifyProgress(ctx, "(4/5 90%)", "checking verdict…");
	// ALWAYS check verdict — regardless of exitCode. The child may have
	// written a valid verdict.json right before timeout (race observed at
	// 305s vs 300s timeout), or the early-poll may have caught it. This
	// prevents the in-process fallback from overwriting a good result.
	let summary: string | undefined;
	summary = earlyVerdict ?? readVerifiedSummary(dir);
	// Skill-restore: prepend `## Restored Skills (read first)` block summarizer picked.
	try {
		const verdictRaw = readFileSync(join(dir, "verdict.json"), "utf8");
		const allowedNames = extractReadSkills(event.preparation.fileOps.read);
		const important = parseImportantSkills(verdictRaw, allowedNames);
		if (important.length > 0 && summary) {
			summary = prependRestoredSkillsBlock(important, summary);
		}
	} catch {
		// Silent: ENOENT / malformed JSON / missing field → no prepend, no UI noise.
	}
	if (!summary && exitCode !== 0) {
		notifyProgress(ctx, "fallback", `child exit ${exitCode}; no verdict; falling back to in-process`);
	}

	notifyProgress(ctx, "(5/5 100%)", "applying compaction.");
	if (summary && summary.length > 0) {
		return {
			compaction: {
				summary,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
			},
		};
	}
	// Single fallback boundary.
	return runRecursionGuardBranch(event, ctx);
}

/** Read verdict.json + atomic summary.md under dir; path-containment check. */
// Exported for unit tests (tests/rich-compaction-timeout.test.ts). Pure function.
export function readVerifiedSummary(dir: string): string | undefined {
	const verdictPath = join(dir, "verdict.json");
	if (!existsSync(verdictPath)) return undefined;
	const verdict = parseCompactionVerdict(readFileSync(verdictPath, "utf8"));
	if (!verdict || !verdict.ok || !verdict.summary_path) return undefined;
	const resolvedDir = resolve(dir) + sep;
	const resolvedSummary = resolve(verdict.summary_path);
	if (!resolvedSummary.startsWith(resolvedDir)) {
		notifyProgress(null, "fallback", `summary_path escapes dir: ${verdict.summary_path}`);
		return undefined;
	}
	if (!existsSync(resolvedSummary)) return undefined;
	return readFileSync(resolvedSummary, "utf8");
}

// ========================================================================
// SECTION: orchestrator wiring (default export + helpers)
// ========================================================================

function initializeConfig(): CompactorConfig {
	try {
		return loadAndValidateConfig();
	} catch (err) {
		notifyProgress(null, "config-error", `failed to load configs: ${(err as Error).message}; rich-compaction disabled`);
		return DISABLED_SENTINEL;
	}
}

function registerRecursionGuardHooks(pi: ExtensionAPI): void {
	pi.on("session_before_compact", async (event, ctx) =>
		runRecursionGuardBranch(event as CompactorEvent, ctx as unknown as CompactorCtx),
	);
}

function registerOrchestratorHooks(pi: ExtensionAPI, cfg: CompactorConfig): void {
	if (cfg.disabled) {
		// Invalid/missing config → fall back to in-process summarizer. No silent no-op.
		registerRecursionGuardHooks(pi);
		return;
	}
	const state: CompactorRuntimeState = { piBin: null };
	let sessionCompactionCounter = 0;
	const activeStopTimers = new Set<() => void>();
	const activeChilds = new Set<{ pid: number; kill: (sig: string) => void }>();

	pi.on("session_start", async (_e, _ctx) => {
		sessionCompactionCounter = 0;
		resolvePiBin(state);
	});

	pi.on("session_before_compact", async (event, ctx) =>
		runSummarizerBranch(
			event as CompactorEvent,
			ctx as unknown as CompactorCtx,
			cfg,
			() => ++sessionCompactionCounter,
			state,
			activeStopTimers,
			activeChilds,
		),
	);

	pi.on("session_shutdown", () => {
		for (const stop of activeStopTimers) {
			try {
				stop();
			} catch {
				/* ignore */
			}
		}
		activeStopTimers.clear();
		for (const tracker of activeChilds) {
			try {
				tracker.kill("SIGKILL");
			} catch {
				/* ignore */
			}
		}
		activeChilds.clear();
	});
}

export default function (pi: ExtensionAPI) {
	if (isRecursionGuardActive()) {
		registerRecursionGuardHooks(pi);
		return;
	}
	registerOrchestratorHooks(pi, initializeConfig());
}
