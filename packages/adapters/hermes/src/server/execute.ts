/**
 * Server-side execution logic for the Hermes Agent adapter.
 *
 * Spawns `hermes chat -q "..." -Q` as a child process, streams output,
 * and returns structured results to Paperclip.
 *
 * Verified CLI flags (hermes chat):
 *   -q/--query         single query (non-interactive)
 *   -Q/--quiet         quiet mode (no banner/spinner, only response + session_id)
 *   -m/--model         model name (e.g. anthropic/claude-sonnet-4)
 *   -t/--toolsets      comma-separated toolsets to enable
 *   --provider         inference provider (auto, openrouter, nous, etc.)
 *   -r/--resume        resume session by ID
 *   -w/--worktree      isolated git worktree
 *   -v/--verbose       verbose output
 *   --checkpoints      filesystem checkpoints
 *   --yolo             bypass dangerous-command approval prompts (agents have no TTY)
 *   --source           session source tag for filtering
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type {
  AdapterExecutionContext,
  AdapterExecutionResult,
  UsageSummary,
} from "@paperclipai/adapter-utils";

import {
  runChildProcess,
  buildPaperclipEnv,
  buildRuntimeToolsEnv,
  renderTemplate,
  ensureAbsoluteDirectory,
  readPaperclipRuntimeSkillEntries,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  joinPromptSections,
  selectPaperclipPromptSections,
  stringifyPaperclipWakePayload,
  isPaperclipRecoveryWakePayload,
} from "@paperclipai/adapter-utils/server-utils";

import {
  parseLocalProcessFilesystemScope,
  parseLocalProcessNetworkAllowlist,
  parseLocalProcessNetworkScope,
  parseLocalProcessSandboxExtraPaths,
  type LocalProcessSandboxAccess,
  type LocalProcessSandboxOptions,
  type LocalProcessSandboxPath,
} from "@paperclipai/adapter-utils/local-process-sandbox";

import {
  HERMES_CLI,
  DEFAULT_TIMEOUT_SEC,
  DEFAULT_GRACE_SEC,
  DEFAULT_MODEL,
  VALID_PROVIDERS,
} from "../shared/constants.js";

import {
  detectModel,
  resolveProvider,
} from "./detect-model.js";
import { reconcileHermesPaperclipSkills, resolveHermesHome } from "./skills.js";
import {
  buildHermesSessionLaunchPolicy,
  hermesSessionLaunchPolicyDiff,
  hermesSessionLaunchPoliciesMatch,
  readHermesSessionLaunchPolicy,
} from "./launch-policy.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

function cfgString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function cfgNumber(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}
function cfgBoolean(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}
function cfgStringArray(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every((i) => typeof i === "string")
    ? (v as string[])
    : undefined;
}
function cfgEnvString(v: unknown): string | undefined {
  if (typeof v === "string" && v.length > 0) return v;
  if (v && typeof v === "object" && "value" in v) {
    const value = (v as { value?: unknown }).value;
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }
  return undefined;
}

export function resolveHermesCommand(config: Record<string, unknown>): string {
  return cfgString(config.hermesCommand) || cfgString(config.command) || HERMES_CLI;
}

// ---------------------------------------------------------------------------
// Local process confinement (DAR-6607, security verdict on DAR-6620)
// ---------------------------------------------------------------------------

async function pathExists(candidate: string): Promise<boolean> {
  try {
    await fs.stat(candidate);
    return true;
  } catch {
    return false;
  }
}

async function resolveExecutableOnPath(
  command: string,
  cwd: string,
  env: Record<string, string>,
): Promise<string> {
  if (path.isAbsolute(command)) return command;
  if (command.includes("/")) return path.resolve(cwd, command);
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // try the next PATH entry
    }
  }
  return path.resolve(cwd, command);
}

async function readShebangInterpreter(executablePath: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(executablePath, "r");
    const buffer = Buffer.alloc(512);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, bytesRead).toString("utf8");
    if (!head.startsWith("#!")) return null;
    const interpreter = head.slice(2).split(/\s+/).find((part) => part && !part.startsWith("-"));
    return interpreter && path.isAbsolute(interpreter) ? interpreter : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function collectSymlinkPaths(targetPath: string): Promise<string[]> {
  const links: string[] = [];
  const absolute = path.resolve(targetPath);
  const root = path.parse(absolute).root;
  let current = root;
  let parts = absolute.slice(root.length).split(path.sep).filter(Boolean);
  let hops = 0;
  while (parts.length > 0 && hops < 16) {
    const next = path.join(current, parts[0]);
    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(next);
    } catch {
      break;
    }
    if (stat.isSymbolicLink()) {
      links.push(next);
      const link = await fs.readlink(next).catch(() => null);
      if (!link) break;
      const resolvedTarget = path.resolve(path.dirname(next), link);
      const rest = parts.slice(1);
      const joined = rest.length ? path.join(resolvedTarget, ...rest) : resolvedTarget;
      parts = joined.startsWith(root) ? joined.slice(root.length).split(path.sep).filter(Boolean) : [];
      current = root;
      hops += 1;
      continue;
    }
    current = next;
    parts = parts.slice(1);
  }
  return links;
}

/**
 * Read-only host paths the Hermes CLI needs inside the Bubblewrap sandbox:
 * the resolved executable directory, the installed tool/package root (uv tool
 * venv with pyvenv.cfg, pipx venv, or node package), and the Python
 * interpreter prefix when the CLI entrypoint is a Python script (the uv or
 * system CPython directory that holds the stdlib).
 */
async function resolveHermesRuntimeReadPaths(
  hermesCommand: string,
  cwd: string,
  env: Record<string, string>,
): Promise<LocalProcessSandboxPath[]> {
  const paths = new Map<string, LocalProcessSandboxPath>();
  const add = (candidate: string | null | undefined, access: LocalProcessSandboxAccess = "ro") => {
    if (!candidate) return;
    const normalized = path.resolve(candidate);
    if (!paths.has(normalized)) paths.set(normalized, { path: normalized, access });
  };

  const resolvedCommand = await resolveExecutableOnPath(hermesCommand, cwd, env);
  const realCommand = await fs.realpath(resolvedCommand).catch(() => resolvedCommand);
  add(path.dirname(resolvedCommand));
  add(path.dirname(realCommand));

  let current = path.dirname(realCommand);
  for (let depth = 0; depth < 6; depth += 1) {
    if (
      (await pathExists(path.join(current, "pyvenv.cfg"))) ||
      (await pathExists(path.join(current, "package.json")))
    ) {
      add(current);
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  const interpreter = await readShebangInterpreter(realCommand);
  if (interpreter && path.basename(interpreter) !== "env") {
    const realInterpreter = await fs.realpath(interpreter).catch(() => interpreter);
    add(path.dirname(interpreter));
    add(path.dirname(realInterpreter));
    let prefix = path.dirname(path.dirname(realInterpreter));
    for (let depth = 0; depth < 4; depth += 1) {
      if (prefix !== "/" && await pathExists(path.join(prefix, "lib"))) {
        add(prefix);
        break;
      }
      const parent = path.dirname(prefix);
      if (parent === prefix) break;
      prefix = parent;
    }
    // Mount symlink locations in the interpreter's path chain (for example
    // uv's cpython-3.13-linux-x86_64-gnu -> cpython-3.13.13-... alias) that
    // are not already inside an earlier mount, so the kernel resolves the
    // shebang path inside the sandbox.
    for (const symlinkPath of await collectSymlinkPaths(interpreter)) {
      const normalized = path.resolve(symlinkPath);
      if (Array.from(paths.keys()).some((mounted) => isSameOrInside(normalized, mounted))) continue;
      add(normalized);
    }
  }

  return Array.from(paths.values());
}

function isSameOrInside(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Build the Bubblewrap sandbox options for a Hermes run when filesystemScope
 * and/or networkScope is configured. Returns null when neither scope is set.
 *
 * Managed mounts (all named explicitly for security review):
 * - HERMES_HOME (default ~/.hermes): rw (config, skills, sessions, memory, tools)
 * - resolved Hermes executable dir, tool/package root, Python interpreter prefix: ro
 * - configured instructionsFilePath directory: ro
 * - Paperclip runtime skill sources: ro
 * - config.filesystemExtraPaths (e.g. the agent's own /var/lib/agent-gh/creds/<id>): ro by default
 * - workspace: rw (built into the shared sandbox builder)
 */
export async function resolveHermesLocalProcessSandboxOptions(input: {
  config: Record<string, unknown>;
  cwd: string;
  env: Record<string, string>;
}): Promise<LocalProcessSandboxOptions | null> {
  const { config, cwd, env } = input;
  const filesystemScope = parseLocalProcessFilesystemScope(config.filesystemScope);
  const networkScope = parseLocalProcessNetworkScope(config.networkScope);
  if (!filesystemScope && !networkScope) return null;

  const workspaceDir = path.resolve(cwd);
  const hermesHome = resolveHermesHome(config);
  const managedPaths: LocalProcessSandboxPath[] = [{ path: hermesHome, access: "rw" }];
  const addManaged = (candidate: LocalProcessSandboxPath) => {
    const normalized = path.resolve(candidate.path);
    if (candidate.access !== "rw" && isSameOrInside(normalized, hermesHome)) return;
    if (managedPaths.some((entry) => path.resolve(entry.path) === normalized)) return;
    managedPaths.push({ path: normalized, access: candidate.access });
  };

  for (const entry of await resolveHermesRuntimeReadPaths(resolveHermesCommand(config), workspaceDir, env)) {
    addManaged(entry);
  }

  const instructionsFilePath = cfgString(config.instructionsFilePath);
  if (instructionsFilePath) {
    const instructionsDir = path.dirname(path.resolve(instructionsFilePath));
    if (await pathExists(instructionsDir)) {
      addManaged({ path: instructionsDir, access: "ro" });
    }
  }

  for (const entry of await readPaperclipRuntimeSkillEntries(config, __moduleDir).catch(() => [])) {
    if (entry.source && await pathExists(entry.source)) {
      addManaged({ path: entry.source, access: "ro" });
    }
  }

  const networkTrustedUrls = [env.PAPERCLIP_API_URL].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );

  return {
    workspaceDir,
    filesystemScope,
    managedPaths,
    extraPaths: parseLocalProcessSandboxExtraPaths(config.filesystemExtraPaths),
    homeDir: filesystemScope ? path.dirname(hermesHome) : null,
    networkScope,
    networkAllowlist: parseLocalProcessNetworkAllowlist(config.networkAllowlist),
    networkTrustedUrls,
    command: cfgString(config.filesystemSandboxCommand) || "bwrap",
  };
}

// ---------------------------------------------------------------------------
// Wake-up prompt builder
// ---------------------------------------------------------------------------

const HERMES_RUNTIME_IDENTITY_TEMPLATE = [
  'You are "{{agent.name}}", an AI agent employee in a Paperclip-managed company.',
  "",
  "Paperclip runtime identity:",
  "- Agent ID: {{agent.id}}",
  "- Company ID: {{agent.companyId}}",
  "- Run ID: {{run.id}}",
  "- API base: {{paperclipApiUrl}}",
].join("\n");

// Hermes applies this overlay at each API call, including after compaction,
// without storing it in conversation history. Keep run/task deltas in -q.
const HERMES_SYSTEM_PROMPT_TEMPLATE = [
  "Paperclip API guidance:",
  "- Use `curl` from the terminal for Paperclip API calls; browser/web extraction tools may not reach localhost.",
  "- Use `$PAPERCLIP_API_URL`, `$PAPERCLIP_API_KEY`, and `$PAPERCLIP_RUN_ID`; do not hard-code local ports or copy secrets into comments.",
  "- Displayed command logs may redact secrets; rely on environment variables instead of printed token values.",
  "- Include `-H \"Authorization: Bearer $PAPERCLIP_API_KEY\"` on API requests.",
  "- Include `-H \"X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID\"` on mutating issue requests.",
  "- For multiline comments or status updates, preserve newlines with `jq --arg` or a heredoc-fed helper rather than hand-escaping JSON.",
  "",
  "Safe multiline update pattern:",
  "```bash",
  "api=\"${PAPERCLIP_API_URL%/}\"",
  "case \"$api\" in */api) ;; *) api=\"$api/api\" ;; esac",
  "",
  "body=$(cat <<'MD'",
  "Summary line",
  "",
  "- Detail one",
  "- Detail two",
  "MD",
  ")",
  "jq -n --arg status done --arg comment \"$body\" '{status:$status, comment:$comment}' | \\",
  "  curl -sS -X PATCH \"$api/issues/$PAPERCLIP_TASK_ID\" \\",
  "    -H \"Authorization: Bearer $PAPERCLIP_API_KEY\" \\",
  "    -H \"X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID\" \\",
  "    -H \"Content-Type: application/json\" \\",
  "    --data-binary @-",
  "```",
  "",
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
].join("\n");

function renderConditionalSections(template: string, vars: Record<string, unknown>): string {
  const isTruthy = (key: string) => {
    if (key === "noTask") return !vars.taskId;
    const value = vars[key];
    if (Array.isArray(value)) return value.length > 0;
    return Boolean(value);
  };
  return template.replace(
    /\{\{#([a-zA-Z0-9_.-]+)\}\}([\s\S]*?)\{\{\/\1\}\}/g,
    (_match, key: string, body: string) => (isTruthy(key) ? body : ""),
  );
}

export function buildPrompt(
  ctx: AdapterExecutionContext,
  config: Record<string, unknown>,
  options: { resumedSession?: boolean } = {},
): string {
  const context = (ctx as any).context || {};
  const template = cfgString(config.promptTemplate);
  const taskId = cfgString(context.taskId) || cfgString(context.issueId) || cfgString(ctx.config?.taskId);
  const taskTitle = cfgString(context.taskTitle) || cfgString(ctx.config?.taskTitle) || "";
  const taskBody = cfgString(context.taskBody) || cfgString(ctx.config?.taskBody) || "";
  const commentId = cfgString(context.commentId) || cfgString(context.wakeCommentId) || cfgString(ctx.config?.commentId) || "";
  const wakeReason = cfgString(context.wakeReason) || cfgString(ctx.config?.wakeReason) || "";
  const agentName = ctx.agent?.name || "Hermes Agent";
  const companyName = cfgString(context.companyName) || cfgString(ctx.config?.companyName) || "";
  const projectName = cfgString(context.projectName) || cfgString(ctx.config?.projectName) || "";

  // Build API URL — ensure it has the /api path
  let paperclipApiUrl =
    cfgString(config.paperclipApiUrl) ||
    process.env.PAPERCLIP_API_URL ||
    "http://127.0.0.1:3100/api";
  // Ensure /api suffix
  if (!paperclipApiUrl.endsWith("/api")) {
    paperclipApiUrl = paperclipApiUrl.replace(/\/+$/, "") + "/api";
  }

  const { taskContextNote: taskContextMarkdown, wakePrompt } = selectPaperclipPromptSections(context, {
    resumedSession: options.resumedSession === true,
    includeCommunicationGuidance: true,
  });
  // Keep the historical variable available to custom templates. Automatic
  // assembly uses the ownership-aware assignment variant below.
  const paperclipTaskMarkdown = cfgString(context.paperclipTaskMarkdown)?.trim() || "";
  const sessionHandoffMarkdown = cfgString(context.paperclipSessionHandoffMarkdown)?.trim() || "";
  const wakePayloadJson = stringifyPaperclipWakePayload(context.paperclipWake) || "";

  const vars: Record<string, unknown> = {
    agentId: ctx.agent?.id || "",
    agentName,
    companyId: ctx.agent?.companyId || "",
    companyName,
    runId: ctx.runId || "",
    agent: ctx.agent || {},
    company: { id: ctx.agent?.companyId || "", name: companyName },
    run: { id: ctx.runId || "", source: "on_demand" },
    context,
    taskId: taskId || "",
    taskTitle,
    taskBody,
    commentId,
    wakeReason,
    projectName,
    paperclipApiUrl,
    paperclipWakePrompt: wakePrompt,
    paperclipTaskMarkdown,
    taskContext: paperclipTaskMarkdown,
    taskContextMarkdown,
    paperclipWakeJson: wakePayloadJson,
    wakePayloadJson,
    paperclipApiKeyEnv: "PAPERCLIP_API_KEY",
    paperclipRunIdEnv: "PAPERCLIP_RUN_ID",
  };

  const rendered = template && !isPaperclipRecoveryWakePayload(context.paperclipWake)
    ? renderTemplate(renderConditionalSections(template, vars), vars)
    : "";
  return joinPromptSections([
    renderTemplate(HERMES_RUNTIME_IDENTITY_TEMPLATE, vars),
    wakePrompt,
    sessionHandoffMarkdown,
    taskContextMarkdown,
    rendered,
  ]);
}

// ---------------------------------------------------------------------------
// Output parsing
// ---------------------------------------------------------------------------

/** Regex to extract session ID from Hermes quiet-mode output: "session_id: <id>" */
const SESSION_ID_REGEX = /^session_id:\s*(\S+)/m;

/** Regex for legacy session output format */
const SESSION_ID_REGEX_LEGACY = /session[_ ](?:id|saved)[:\s]+([a-zA-Z0-9_-]+)/i;

/** Regex to extract token usage from Hermes output. */
const TOKEN_USAGE_REGEX =
  /tokens?[:\s]+(\d+)\s*(?:input|in)\b.*?(\d+)\s*(?:output|out)\b/i;

/** Regex to extract cost from Hermes output. */
const COST_REGEX = /(?:cost|spent)[:\s]*\$?([\d.]+)/i;

interface ParsedOutput {
  sessionId?: string;
  response?: string;
  usage?: UsageSummary;
  costUsd?: number;
  errorMessage?: string;
}

/**
 * Hermes gateway_chat refuses a resume whose creation flags differ from the
 * session's frozen launch_request (exit code 2) with this message prefix.
 * Only legacy sessions without a stored launch policy are retried on it.
 */
const HERMES_RESUME_POLICY_REFUSAL =
  "Resume retains gateway session policy; creation overrides are unsupported on resume.";

function isHermesResumePolicyRefusal(result: {
  exitCode: number | null;
  timedOut: boolean;
  stdout?: string | null;
  stderr?: string | null;
}): boolean {
  if (result.timedOut || result.exitCode !== 2) return false;
  return `${result.stderr ?? ""}\n${result.stdout ?? ""}`.includes(HERMES_RESUME_POLICY_REFUSAL);
}

// ---------------------------------------------------------------------------
// Response cleaning
// ---------------------------------------------------------------------------

/** Strip noise lines from a Hermes response (tool output, system messages, etc.) */
function cleanResponse(raw: string): string {
  return raw
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      if (!t) return true; // keep blank lines for paragraph separation
      if (t.startsWith("[tool]") || t.startsWith("[hermes]") || t.startsWith("[paperclip]")) return false;
      if (t.startsWith("session_id:")) return false;
      if (t.replace(/\x1b\[[0-9;]*m/g, "").startsWith("│")) return false;
      if (/^\[\d{4}-\d{2}-\d{2}T/.test(t)) return false;
      if (/^\[done\]\s*┊/.test(t)) return false;
      if (/^┊\s*[\p{Emoji_Presentation}]/u.test(t) && !/^┊\s*💬/.test(t)) return false;
      if (/^\p{Emoji_Presentation}\s*(Completed|Running|Error)?\s*$/u.test(t)) return false;
      return true;
    })
    .map((line) => {
      let t = line.replace(/^[\s]*┊\s*💬\s*/, "").trim();
      t = t.replace(/^\[done\]\s*/, "").trim();
      return t;
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------------------------------------------------------------------------
// Output parsing
// ---------------------------------------------------------------------------

const ANSI_SGR_REGEX = /\x1b\[[0-9;]*m/g;

/**
 * Remove classic reasoning boxes from Hermes stdout.
 *
 * Older Hermes CLI versions (v0.19 `-Q`) left the reasoning display callback
 * active, so stdout carried a dim box before the final answer:
 *
 *   ┌─ Reasoning ──────────────────┐
 *   <thinking lines>
 *   └──────────────────────────────┘
 *   <final answer>
 *
 * Box borders may carry ANSI color codes. An unclosed box is dropped through
 * the end of output (there is no answer to preserve after it).
 */
function stripReasoningBoxes(raw: string): string {
  const lines = raw.split("\n");
  const kept: string[] = [];
  let inReasoningBox = false;
  for (const line of lines) {
    const plain = line.replace(ANSI_SGR_REGEX, "").trim();
    if (!inReasoningBox) {
      const isReasoningTop =
        /^[┌╭]─\s*(?:Reasoning|Thinking)\b/i.test(plain) && /[┐╮]$/.test(plain);
      if (isReasoningTop) {
        inReasoningBox = true;
        continue;
      }
      kept.push(line);
    } else if (/^[└╰]─+[┘╯]$/.test(plain)) {
      inReasoningBox = false;
    }
  }
  return kept.join("\n");
}

function parseHermesOutput(stdout: string, stderr: string): ParsedOutput {
  const combined = stdout + "\n" + stderr;
  const result: ParsedOutput = {};
  const rawStdout = stripReasoningBoxes(stdout);

  // In quiet mode, Hermes outputs:
  //   <response text>
  //
  //   session_id: <id>
  const sessionMatch = stdout.match(SESSION_ID_REGEX);
  if (sessionMatch?.[1]) {
    result.sessionId = sessionMatch?.[1] ?? null;
    // The response is everything before the session_id line
    const sessionLineIdx = rawStdout.lastIndexOf("\nsession_id:");
    const responseEnd = sessionLineIdx > 0 ? sessionLineIdx : undefined;
    const responseSource = responseEnd === undefined ? rawStdout : rawStdout.slice(0, responseEnd);
    const cleaned = cleanResponse(responseSource);
    if (cleaned.length > 0) {
      result.response = cleaned;
    }
  } else {
    // Legacy format (non-quiet mode): session_id may arrive on stderr while the
    // response is on stdout, and the response may still contain a reasoning box.
    const legacyMatch = combined.match(SESSION_ID_REGEX_LEGACY);
    if (legacyMatch?.[1]) {
      result.sessionId = legacyMatch?.[1] ?? null;
    }
    // Filter out tool lines, system messages, and noise
    const cleaned = cleanResponse(rawStdout);
    if (cleaned.length > 0) {
      result.response = cleaned;
    }
  }

  // Extract token usage
  const usageMatch = combined.match(TOKEN_USAGE_REGEX);
  if (usageMatch) {
    result.usage = {
      inputTokens: parseInt(usageMatch[1], 10) || 0,
      outputTokens: parseInt(usageMatch[2], 10) || 0,
    };
  }

  // Extract cost
  const costMatch = combined.match(COST_REGEX);
  if (costMatch?.[1]) {
    const cost = parseFloat(costMatch[1]);
    if (Number.isFinite(cost)) {
      result.costUsd = cost;
    }
  }

  // Check for error patterns in stderr
  if (stderr.trim()) {
    const errorLines = stderr
      .split("\n")
      .filter((line) => /error|exception|traceback|failed/i.test(line))
      .filter((line) => !/INFO|DEBUG|warn/i.test(line)); // skip log-level noise
    if (errorLines.length > 0) {
      result.errorMessage = errorLines.slice(0, 5).join("\n");
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Main execute
// ---------------------------------------------------------------------------

export async function execute(
  ctx: AdapterExecutionContext,
): Promise<AdapterExecutionResult> {
  const config = (ctx.config ?? ctx.agent?.adapterConfig ?? {}) as Record<string, unknown>;

  // ── Resolve configuration ──────────────────────────────────────────────
  const hermesCmd = resolveHermesCommand(config);
  const model = cfgString(config.model) || DEFAULT_MODEL;
  const timeoutSec = cfgNumber(config.timeoutSec) || DEFAULT_TIMEOUT_SEC;
  const graceSec = cfgNumber(config.graceSec) || DEFAULT_GRACE_SEC;
  const maxTurns = cfgNumber(config.maxTurnsPerRun);
  const toolsets = cfgString(config.toolsets) || cfgStringArray(config.enabledToolsets)?.join(",");
  const extraArgs = cfgStringArray(config.extraArgs);
  const persistSession = cfgBoolean(config.persistSession) !== false;
  const worktreeMode = cfgBoolean(config.worktreeMode) === true;
  const checkpoints = cfgBoolean(config.checkpoints) === true;
  const prevSessionParams = (ctx.runtime?.sessionParams as Record<string, unknown> | null) ?? null;
  const prevSessionId = cfgString(prevSessionParams?.sessionId);
  const prevLaunchPolicy = readHermesSessionLaunchPolicy(prevSessionParams?.launchPolicy);

  // The server adds this runtime inventory at the run boundary. Requiring the
  // marker avoids touching a developer's real Hermes home in direct unit or
  // library calls that did not opt into Paperclip runtime skills.
  if (Object.prototype.hasOwnProperty.call(config, "paperclipRuntimeSkills")) {
    try {
      const selectedSkills = await reconcileHermesPaperclipSkills(config);
      if (selectedSkills.length > 0) {
        await ctx.onLog(
          "stdout",
          `[hermes] Reconciled ${selectedSkills.length} Paperclip-managed skill(s) into the Hermes skills home.\n`,
        );
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await ctx.onLog("stderr", `[hermes] Cannot start without the required Paperclip-managed skills: ${reason}\n`);
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        provider: cfgString(config.provider) || null,
        model,
        errorMessage: `Hermes cannot start: ${reason}`,
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      };
    }
  }

  // ── Resolve provider (defense in depth) ────────────────────────────────
  // Priority chain:
  //   1. Explicit provider in adapterConfig (user override)
  //   2. Provider from ~/.hermes/config.yaml (detected at runtime)
  //   3. Provider inferred from model name prefix
  //   4. "auto" (let Hermes decide)
  //
  // This ensures that even if the agent was created before provider tracking
  // was added, or if the model was changed without updating provider, the
  // correct provider is still used.
  let detectedConfig: Awaited<ReturnType<typeof detectModel>> | null = null;
  const explicitProvider = cfgString(config.provider);

  if (!explicitProvider) {
    try {
      detectedConfig = await detectModel();
    } catch {
      // Non-fatal — detection failure shouldn't block execution
    }
  }

  const { provider: resolvedProvider, resolvedFrom } = resolveProvider({
    explicitProvider,
    detectedProvider: detectedConfig?.provider,
    detectedModel: detectedConfig?.model,
    detectedBaseUrl: detectedConfig?.baseUrl,
    detectedHasApiKey: detectedConfig?.hasApiKey,
    detectedApiMode: detectedConfig?.apiMode,
    model,
  });

  // ── Load agent instructions file (Paperclip instruction bundles) ──────
  // Paperclip can materialize managed instructions into instructionsFilePath;
  // when present, reapply that bundle through Hermes's native system overlay.
  const instructionsFilePath = cfgString(config.instructionsFilePath);
  let agentInstructions = "";
  if (instructionsFilePath) {
    try {
      agentInstructions = await fs.readFile(instructionsFilePath, "utf-8");
      const loadedInstructionsLength = agentInstructions.length;
      const instructionsFileDir = path.dirname(instructionsFilePath);
      agentInstructions += `\nThe above agent instructions were loaded from ${instructionsFilePath}. Resolve any relative file references from ${instructionsFileDir}/.`;
      await ctx.onLog(
        "stdout",
        `[hermes] Loaded agent instructions from ${instructionsFilePath} (${loadedInstructionsLength} chars)\n`,
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // Non-fatal: log to stdout with an explicit "Warning:" prefix so the
      // Paperclip UI doesn't render this as a red error (stderr output is
      // surfaced as an error signal even when execution continues).
      await ctx.onLog(
        "stdout",
        `[hermes] Warning: could not read agent instructions file "${instructionsFilePath}": ${reason}\n`,
      );
    }
  }

  // ── Build prompt ───────────────────────────────────────────────────────
  const userEnvForPrompt = config.env as Record<string, unknown> | undefined;
  const promptConfig: Record<string, unknown> = { ...config };
  if (!cfgString(promptConfig.paperclipApiUrl) && userEnvForPrompt && typeof userEnvForPrompt === "object") {
    const configuredPaperclipApiUrl = cfgEnvString(userEnvForPrompt.PAPERCLIP_API_URL);
    if (configuredPaperclipApiUrl) {
      promptConfig.paperclipApiUrl = configuredPaperclipApiUrl;
    }
  }

  const launchPolicy = buildHermesSessionLaunchPolicy({
    model,
    provider: resolvedProvider,
    toolsets,
    maxTurns,
    checkpoints,
    source: "tool",
    yolo: true,
  });

  // Hermes freezes the launch flags of a session and refuses --resume when the
  // command line asks for a different model, provider, toolsets, max-turns or
  // checkpoints. Resume only while the stored policy matches the flags we
  // would pass now; otherwise start a fresh session and record the new policy.
  const resumeRequested = Boolean(persistSession && prevSessionId);
  const storedPolicyChanged = Boolean(
    prevLaunchPolicy && !hermesSessionLaunchPoliciesMatch(prevLaunchPolicy, launchPolicy),
  );
  // Legacy sessions stored only a sessionId: there is no recorded policy to
  // compare. Try the resume once; if Hermes refuses it as a policy mismatch,
  // start one fresh session so the agent is not stranded, and record the policy.
  const legacyResume = Boolean(resumeRequested && !prevLaunchPolicy);
  let sessionId = persistSession && prevSessionId && !storedPolicyChanged ? prevSessionId : undefined;
  let prompt = buildPrompt(ctx, promptConfig, { resumedSession: Boolean(sessionId) });

  // ── Build command args ─────────────────────────────────────────────────
  // Use -Q (quiet) to get clean output: just response + session_id line
  const useQuiet = cfgBoolean(config.quiet) === true; // default false
  const buildArgs = (promptText: string, resumeId: string | undefined): string[] => {
    const built: string[] = ["chat", "-q", promptText];
    if (useQuiet) built.push("-Q");

    if (model) {
      built.push("-m", model);
    }

    // Always pass --provider when we have a resolved one (not "auto").
    // "auto" means Hermes will decide on its own — no need to pass it.
    if (resolvedProvider !== "auto") {
      built.push("--provider", resolvedProvider);
    }

    if (toolsets) {
      built.push("-t", toolsets);
    }

    if (maxTurns && maxTurns > 0) {
      built.push("--max-turns", String(maxTurns));
    }

    if (worktreeMode) built.push("-w");
    if (checkpoints) built.push("--checkpoints");
    if (cfgBoolean(config.verbose) === true) built.push("-v");

    // Tag sessions as "tool" source so they don't clutter the user's session history.
    // Requires hermes-agent >= PR #3255 (feat/session-source-tag).
    built.push("--source", "tool");

    // Bypass Hermes dangerous-command approval prompts.
    // Paperclip agents run as non-interactive subprocesses with no TTY,
    // so approval prompts would always timeout and deny legitimate commands
    // (curl, python3 -c, etc.). Agents operate in a sandbox — the approval
    // system is designed for human-attended interactive sessions.
    built.push("--yolo");

    // Failed resumes remain failures. Do not infer a safe restart from CLI text.
    if (resumeId) built.push("--resume", resumeId);
    if (extraArgs?.length) built.push(...extraArgs);
    return built;
  };
  let args = buildArgs(prompt, sessionId);

  // ── Build environment ──────────────────────────────────────────────────
  const userEnv = config.env as Record<string, string> | undefined;
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...(userEnv && typeof userEnv === "object" ? userEnv : {}),
    ...buildPaperclipEnv(ctx.agent, ctx.agentIdentity),
    ...buildRuntimeToolsEnv(ctx.runtimeTools),
  };

  // Scope the overlay to this child process. Read the current bundle on every
  // invocation; never infer its availability from a persisted session ID.
  // Preserve an operator's explicit overlay before Paperclip's instructions.
  env.HERMES_EPHEMERAL_SYSTEM_PROMPT = joinPromptSections([
    env.HERMES_EPHEMERAL_SYSTEM_PROMPT,
    agentInstructions,
    renderTemplate(HERMES_SYSTEM_PROMPT_TEMPLATE, {
      agent: ctx.agent,
    }),
  ]);

  if (ctx.runId) env.PAPERCLIP_RUN_ID = ctx.runId;

  // PAPERCLIP_API_KEY is never accepted from config — the harness-minted run
  // token is the only source of Paperclip API identity.
  delete env.PAPERCLIP_API_KEY;
  // Wake context travels in the prompt; drop both inherited and configured copies.
  delete env.PAPERCLIP_WAKE_PAYLOAD_JSON;
  if ((ctx as any).authToken) env.PAPERCLIP_API_KEY = (ctx as any).authToken;

  // BUG FIX: Read task context from ctx.context (wake context), not ctx.config (adapter config)
  const ctxContext = (ctx as any).context || {};
  const envTaskId = cfgString(ctxContext.taskId) || cfgString(ctxContext.issueId) || cfgString(ctx.config?.taskId);
  if (envTaskId) env.PAPERCLIP_TASK_ID = envTaskId;
  const envWakeReason = cfgString(ctxContext.wakeReason) || cfgString(ctx.config?.wakeReason);
  if (envWakeReason) env.PAPERCLIP_WAKE_REASON = envWakeReason;
  const envCommentId = cfgString(ctxContext.commentId) || cfgString(ctxContext.wakeCommentId) || cfgString(ctx.config?.commentId);
  if (envCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = envCommentId;

  // ── Resolve working directory ──────────────────────────────────────────
  const workspace = ctx.context?.paperclipWorkspace;
  const workspaceCwd = workspace && typeof workspace === "object"
    ? cfgString((workspace as Record<string, unknown>).cwd)
    : undefined;
  const cwd =
    path.resolve(cfgString(config.cwd) || workspaceCwd || cfgString(ctx.config?.workspaceDir) || ".");
  try {
    await ensureAbsoluteDirectory(cwd);
  } catch {
    // Non-fatal
  }

  // ── Log start ──────────────────────────────────────────────────────────
  await ctx.onLog(
    "stdout",
    `[hermes] Starting Hermes Agent (model=${model}, provider=${resolvedProvider} [${resolvedFrom}], timeout=${timeoutSec}s${maxTurns ? `, max_turns=${maxTurns}` : ""})\n`,
  );
  if (storedPolicyChanged && prevLaunchPolicy && prevSessionId) {
    const changes = hermesSessionLaunchPolicyDiff(prevLaunchPolicy, launchPolicy)
      .map((key) => `${key}: ${String(prevLaunchPolicy[key] ?? "none")} -> ${String(launchPolicy[key] ?? "none")}`)
      .join(", ");
    await ctx.onLog(
      "stdout",
      `[hermes] Session launch policy changed (${changes}); starting a fresh session instead of resuming ${prevSessionId}\n`,
    );
  }
  if (sessionId) {
    await ctx.onLog(
      "stdout",
      `[hermes] Resuming session: ${sessionId}\n`,
    );
  }

  // ── Execute ────────────────────────────────────────────────────────────
  // Hermes writes non-error noise to stderr (MCP init, INFO logs, etc).
  // Paperclip renders all stderr as red/error in the UI.
  // Wrap onLog to reclassify benign stderr lines as stdout.
  const wrappedOnLog = async (stream: "stdout" | "stderr", chunk: string) => {
    if (stream === "stderr") {
      const trimmed = chunk.trimEnd();
      // Benign patterns that should NOT appear as errors:
      // - Structured log lines: [timestamp] INFO/DEBUG/WARN: ...
      // - MCP server registration messages
      // - Python import/site noise
      const isBenign = /^\[?\d{4}[-/]\d{2}[-/]\d{2}T/.test(trimmed) || // structured timestamps
        /^[A-Z]+:\s+(INFO|DEBUG|WARN|WARNING)\b/.test(trimmed) || // log levels
        /Successfully registered all tools/.test(trimmed) ||
        /MCP [Ss]erver/.test(trimmed) ||
        /tool registered successfully/.test(trimmed) ||
        /Application initialized/.test(trimmed);
      if (isBenign) {
        return ctx.onLog("stdout", chunk);
      }
    }
    return ctx.onLog(stream, chunk);
  };

  const localProcessSandbox = await resolveHermesLocalProcessSandboxOptions({
    config,
    cwd,
    env,
  });
  if (localProcessSandbox) {
    const scopes = [
      localProcessSandbox.filesystemScope ? "workspace filesystem" : null,
      localProcessSandbox.networkScope ? `${localProcessSandbox.networkScope} network` : null,
    ]
      .filter(Boolean)
      .join(" and ");
    await ctx.onLog("stdout", `[hermes] Confining Hermes with ${scopes} scope.\n`);
  }

  let result: Awaited<ReturnType<typeof runChildProcess>>;
  const runAttempt = (attemptArgs: string[]) => runChildProcess(ctx.runId, hermesCmd, attemptArgs, {
    cwd,
    env,
    timeoutSec,
    graceSec,
    onLog: wrappedOnLog,
    onSpawn: ctx.onSpawn,
    localProcessSandbox,
  });
  try {
    result = await runAttempt(args);
  } catch (err) {
    // Fail closed: a sandbox that cannot start must never fall back to an
    // unconfined Hermes process.
    const reason = err instanceof Error ? err.message : String(err);
    await ctx.onLog("stderr", `[hermes] Confined start failed: ${reason}\n`);
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      provider: resolvedProvider,
      model,
      errorMessage: reason,
    };
  }

  if (legacyResume && prevSessionId && isHermesResumePolicyRefusal(result)) {
    await ctx.onLog(
      "stdout",
      `[hermes] Hermes refused the resume of legacy session ${prevSessionId} (no stored launch policy). Starting one fresh session and recording the new policy.\n`,
    );
    sessionId = undefined;
    prompt = buildPrompt(ctx, promptConfig, { resumedSession: false });
    args = buildArgs(prompt, undefined);
    try {
      result = await runAttempt(args);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await ctx.onLog("stderr", `[hermes] Confined start failed: ${reason}\n`);
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        provider: resolvedProvider,
        model,
        errorMessage: reason,
      };
    }
  }

  // ── Parse output ───────────────────────────────────────────────────────
  const parsed = parseHermesOutput(result.stdout || "", result.stderr || "");

  await ctx.onLog(
    "stdout",
    `[hermes] Exit code: ${result.exitCode ?? "null"}, timed out: ${result.timedOut}\n`,
  );
  if (parsed.sessionId) {
    await ctx.onLog("stdout", `[hermes] Session: ${parsed.sessionId}\n`);
  }

  // ── Build result ───────────────────────────────────────────────────────
  const executionResult: AdapterExecutionResult = {
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    provider: resolvedProvider,
    model,
  };

  if (parsed.errorMessage) {
    executionResult.errorMessage = parsed.errorMessage;
  } else if (!result.timedOut && typeof result.exitCode === "number" && result.exitCode !== 0) {
    executionResult.errorMessage = `Hermes exited with code ${result.exitCode}`;
  }

  if (parsed.usage) {
    executionResult.usage = parsed.usage;
  }

  if (parsed.costUsd !== undefined) {
    executionResult.costUsd = parsed.costUsd;
  }

  // Summary from agent response. Keep the full final answer: Paperclip may
  // publish this summary as the run reply comment, and a hard 2000-character
  // cut can land in the middle of a sentence.
  if (parsed.response) {
    executionResult.summary = parsed.response;
  }

  // Set resultJson so Paperclip can persist run metadata (used for UI display + auto-comments)
  executionResult.resultJson = {
    result: parsed.response || "",
    session_id: parsed.sessionId || null,
    usage: parsed.usage || null,
    cost_usd: parsed.costUsd ?? null,
  };

  // Store session ID and its launch policy for next run
  if (persistSession && parsed.sessionId) {
    executionResult.sessionParams = { sessionId: parsed.sessionId, launchPolicy };
    executionResult.sessionDisplayId = parsed.sessionId.slice(0, 16);
  }

  return executionResult;
}
