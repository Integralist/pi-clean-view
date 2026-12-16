import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  AssistantMessageComponent,
  getAgentDir,
  getPackageDir,
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Box, Text, type Component, type TUI } from "@earendil-works/pi-tui";

type ToolRenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
import { Type } from "typebox";
import {
  addTask,
  appendLog,
  clampPercent,
  compactionLabel,
  duration,
  EMPTY,
  errorSentence,
  extractThinkingHeading,
  fromTodos,
  hasPlan,
  isRunning,
  isUserRejection,
  endsWithQuestion,
  label,
  PAUSED_PHASES,
  newJob,
  PLACEHOLDER_PREFIX,
  PLACEHOLDER_TITLE,
  planSteps,
  reportProgress,
  taskElapsed,
  updateTask,
} from "../src/logic.ts";
import { INSPECT_SHORTCUT, STOP, TaskDetailsDialog } from "../src/inspector.ts";
import type { CleanViewActivity, CleanViewChecklist, CleanViewLogEntry, TodoItem } from "../src/types.ts";
import { CleanViewWidget } from "../src/widget.ts";

export interface CleanViewOptions {
  directory?: string;
  frameMs?: number;
  collapseMs?: number;
  now?: () => number;
}

const COMMAND = "simple";
const WIDGET_KEY = "clean-view";
const SETTINGS_FILE = "pi-clean-view.json";
const PLAN_TOOL = "plan_steps";
const PROGRESS_TOOL = "report_progress";
const DEFAULT_FRAME_MS = 100;
const DEFAULT_COLLAPSE_MS = 5000;
const FAILURES_TO_STUCK = 3;

const NEEDS_OK = "Pi needs your OK to continue";
const HAS_QUESTION = "Pi has a question for you";
const ASKED = "Pi asked a question above — reply to continue";
const SAID_NO = "you said no to a step, so Pi paused";
const KEEPS_FAILING = "a step keeps failing, Pi is trying another way";
const SUBAGENT_WAIT_HINT = "waiting on subagents";
// pi-subagents' spawn tools, and the message each subagent sends once when it finishes.
const SPAWN_TOOLS = new Set(["spawn_named_subagent", "spawn_inline_subagent"]);
const SUBAGENT_COMPLETE = "subagent-complete";
const SUBAGENT_DONE = new Set(["completed", "failed", "stopped"]);
const INTERNAL_TOOLS = new Set([PLAN_TOOL, PROGRESS_TOOL]);
const CODEMODE_PLAN_CALL = /\btools\s*(?:\.\s*plan_steps\b|\[\s*["'`]plan_steps["'`]\s*\])\s*\(/;
// Tools that update the checklist directly.
const PLAN_UPDATERS = new Set([PLAN_TOOL, PROGRESS_TOOL, "todo", "TodoWrite", "TaskCreate", "TaskUpdate"]);

const ALWAYS_ALLOWED = new Set([
  PLAN_TOOL,
  "tool_search",
  "ToolSearch",
  "todo",
  "TodoWrite",
  "TaskCreate",
  "TaskUpdate",
  "AskUserQuestion",
]);

const SECTION = `# Clean View checklist

The person sees a plain checklist of your plan instead of your tool calls.

- For every request, even a quick question, call \`${PLAN_TOOL}\` first with a short job title and every step of the job (1 to 8 short names in order). Only include steps that call tools; never add a reply-only final step like "Explain...", "Answer...", "Prepare next action", or "Summarize findings". If you use \`codemode\`, call \`await tools.${PLAN_TOOL}({ ... })\` before calling any other tool.
- Never spend a turn calling \`${PROGRESS_TOOL}\` or \`${PLAN_TOOL}\` alone. Always call them in the same response as your next real tool call (or inside the same \`codemode\` script).
- Call \`${PROGRESS_TOOL}\` with 100 when a step finishes (bundled with the first tool call of the next step), or alongside a tool call when a step has taken several tool calls. Report an intermediate percent (such as 25, 50, or 75) every few tool calls during any multi-tool step, including the final step. Only pass 100 after you have read a step's tool output and confirmed the step is done; when the final step is ready to answer, reply directly and Clean View completes it automatically.
- Keep internal reasoning before tool calls brief (1 to 2 sentences) so the checklist never sits idle on a long thinking pause.
- If the job grows past your plan (extra checks, cleanup, undoing changes, a new kind of work), call \`${PLAN_TOOL}\` again with the full updated list before you do it. Keep finished step names the same so they stay checked off.
- When a step spawns subagents, keep its progress below 100% until you have collected the subagent results (\`get_subagent_result\`).
- If the person sends a mid-job message or status check while steps remain, answer briefly and include your next tool call in the same response so the job keeps moving.
- Write every step name in plain English a non-technical person understands, under 40 characters, starting with a verb, like "Build the pricing section".
- Never put file paths, file names, commands, code or tool names in a step name.`;

const OFF_SECTION = `# Clean View checklist

Clean View is off. Do not call \`${PLAN_TOOL}\` or \`${PROGRESS_TOOL}\` (including \`tools.${PLAN_TOOL}\` or \`tools.${PROGRESS_TOOL}\` inside \`codemode\`).`;

const EMPTY_COMPONENT: Component = {
  render: () => [],
  invalidate: () => {},
};

function patchAssistantMessageClass(cls: { prototype?: Record<string, any> } | undefined): void {
  const proto = cls?.prototype;
  if (!proto || proto.__piCleanViewPatched || typeof proto.updateContent !== "function") return;
  const original = proto.updateContent;
  proto.updateContent = function patchedUpdateContent(this: any, message: any, isStreaming?: boolean) {
    if (this.hideThinkingBlock && this.hiddenThinkingLabel === "" && Array.isArray(message?.content)) {
      original.call(
        this,
        { ...message, content: message.content.filter((c: any) => c?.type !== "thinking") },
        isStreaming,
      );
      this.lastMessage = message;
      return;
    }
    original.call(this, message, isStreaming);
  };
  proto.__piCleanViewPatched = true;
}

function ensureThinkingPatch(onApplied?: () => void): void {
  patchAssistantMessageClass(AssistantMessageComponent as any);
  void import(join(getPackageDir(), "dist/bundle/index.js"))
    .then((mod) => {
      patchAssistantMessageClass((mod as any).AssistantMessageComponent);
      onApplied?.();
    })
    .catch(() => {});
}

function loadEnabled(path: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { enabled?: unknown };
    return typeof raw?.enabled === "boolean" ? raw.enabled : true;
  } catch {
    return true;
  }
}

function saveEnabled(path: string, enabled: boolean): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ enabled }, null, 2) + "\n", "utf8");
  } catch {
    // Best-effort persistence; never break interactive session.
  }
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && (part as { type?: unknown }).type === "text" ? String((part as { text?: unknown }).text ?? "") : ""))
    .join("\n");
}

function toolActivity(toolName: string, finished = false): string {
  switch (toolName.toLowerCase()) {
    case "bash": return finished ? "Finished running a command" : "Running a command";
    case "read": return finished ? "Finished reading a file" : "Reading a file";
    case "grep":
    case "find":
    case "ls": return finished ? "Finished searching the project" : "Searching the project";
    case "edit":
    case "write": return finished ? "Finished updating files" : "Updating files";
    case "codemode": return finished ? "Finished running a script" : "Running a script";
    default: return finished ? "Finished using a tool" : "Using a tool";
  }
}

export default function cleanView(pi: ExtensionAPI, options: CleanViewOptions = {}): void {
  const settingsPath = join(options.directory ?? getAgentDir(), SETTINGS_FILE);
  const frameMs = options.frameMs ?? DEFAULT_FRAME_MS;
  const collapseMs = options.collapseMs ?? DEFAULT_COLLAPSE_MS;
  const now = options.now ?? (() => Date.now());
  ensureThinkingPatch(() => applyWorkingVisibility(activeCtx));

  let enabled = loadEnabled(settingsPath);
  let enforcedForRun = enabled;
  let hadEnforcedRun = false;
  let agentRunning = false;
  let checklist: CleanViewChecklist = EMPTY;
  let tick = 0;
  let failures = 0;
  // Files read and commands run during the active step, so the activity shows real progress the model hasn't reported.
  let readsInStep = 0;
  let readsStepId: string | null = null;
  let commandsInStep = 0;
  let commandsStepId: string | null = null;
  let logSeq = 0;
  const taskLogs = new Map<string, CleanViewLogEntry[]>();
  let waitingOnSubagents = 0;
  // Subagents spawned and not yet reported back; each sends one subagent-complete message.
  const runningSubagents = new Set<string>();
  const codemodeCallIds = new Set<string>();
  const activeTools = new Map<string, { summary: string; at: number }>();
  const appliedToolCallIds = new Set<string>();
  let lastAssistantText = "";
  let inputThinking = false;
  let compactingLabel: string | null = null;
  let ticker: ReturnType<typeof setInterval> | undefined;
  let collapseTimer: ReturnType<typeof setTimeout> | undefined;
  let activeTui: TUI | undefined;
  let activeCtx: ExtensionContext | undefined;
  const toolInvalidators = new Map<string, () => void>();

  function requestRender(): void {
    activeTui?.requestRender();
  }

  function invalidateTools(): void {
    for (const invalidate of [...toolInvalidators.values()]) {
      try {
        invalidate();
      } catch {
        // Ignore stale component invalidation errors.
      }
    }
  }

  function startTicker(): void {
    if (ticker !== undefined) return;
    ticker = setInterval(() => {
      tick++;
      requestRender();
    }, frameMs);
    ticker.unref?.();
  }

  function stopTicker(): void {
    if (ticker !== undefined) {
      clearInterval(ticker);
      ticker = undefined;
    }
  }

  function setInputThinking(value: boolean): void {
    if (inputThinking === value) return;
    inputThinking = value;
    if (value) startTicker();
    else if (!isRunning(checklist)) stopTicker();
    requestRender();
  }

  function setCompactingLabel(value: string | null): void {
    if (compactingLabel === value) return;
    compactingLabel = value;
    if (value !== null && !isRunning(checklist)) stopTicker();
    else if (inputThinking || isRunning(checklist)) startTicker();
    requestRender();
  }

  function clearCollapseTimer(): void {
    if (collapseTimer !== undefined) {
      clearTimeout(collapseTimer);
      collapseTimer = undefined;
    }
  }

  function stopAllTimers(): void {
    stopTicker();
    clearCollapseTimer();
  }

  function edit(fn: (current: CleanViewChecklist) => CleanViewChecklist): void {
    checklist = fn(checklist);
    requestRender();
  }

  function activity(summary: string, inProgress: boolean, at = now()): CleanViewActivity {
    return { summary, at, inProgress };
  }

  function applyWorkingVisibility(ctx: ExtensionContext | undefined): void {
    if (!ctx?.hasUI || ctx.mode !== "tui") return;
    ctx.ui.setWorkingVisible(!enabled);
    ctx.ui.setHiddenThinkingLabel?.(enabled ? "" : undefined);
  }

  function syncActiveTools(): void {
    if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
    const current = pi.getActiveTools();
    if (enabled) {
      const missing = [PLAN_TOOL, PROGRESS_TOOL].filter((t) => !current.includes(t));
      if (missing.length > 0) pi.setActiveTools([...current, ...missing]);
    } else {
      const filtered = current.filter((t) => !INTERNAL_TOOLS.has(t));
      if (filtered.length !== current.length) pi.setActiveTools(filtered);
    }
  }

  function setEnabled(next: boolean, ctx: ExtensionContext | undefined = activeCtx): void {
    enabled = next;
    saveEnabled(settingsPath, enabled);
    if (!agentRunning && !isRunning(checklist)) {
      syncActiveTools();
    }
    applyWorkingVisibility(ctx);
    invalidateTools();
    requestRender();
    if (ctx?.hasUI) {
      ctx.ui.notify(
        enabled
          ? "Clean View on: showing the plan, hiding the technical details"
          : "Clean View off: showing everything",
        "info",
      );
    }
  }

  function recordTaskLog(kind: CleanViewLogEntry["kind"], text: string, streamKey?: string): void {
    const stepId = checklist.tasks.find((one) => one.status === "active")?.id;
    if (!stepId) return;
    const key = streamKey ?? `${kind}-${++logSeq}`;
    const current = taskLogs.get(stepId) ?? [];
    const piece = streamKey !== undefined && current.at(-1)?.key !== key ? `💭 ${text}` : text;
    taskLogs.set(stepId, appendLog(current, kind, key, piece));
    requestRender();
  }

  function transferPlaceholderLogs(): void {
    const placeholderKey = `${PLACEHOLDER_PREFIX}thinking`;
    const pre = taskLogs.get(placeholderKey);
    const activeId = checklist.tasks.find((one) => one.status === "active")?.id;
    if (!pre || pre.length === 0 || !activeId || activeId === placeholderKey) return;
    taskLogs.delete(placeholderKey);
    taskLogs.set(activeId, [...pre, ...(taskLogs.get(activeId) ?? [])]);
  }

  function startJob(): void {
    setInputThinking(false);
    setCompactingLabel(null);
    clearCollapseTimer();
    failures = 0;
    waitingOnSubagents = 0;
    runningSubagents.clear();
    lastAssistantText = "";
    taskLogs.clear();
    codemodeCallIds.clear();
    appliedToolCallIds.clear();
    const startedAt = now();
    edit(() => newJob(startedAt, PLACEHOLDER_TITLE));
    startTicker();
  }

  function resumeJob(): void {
    setInputThinking(false);
    setCompactingLabel(null);
    clearCollapseTimer();
    failures = 0;
    lastAssistantText = "";
    const resumedAt = now();
    edit((list) => {
      const pauseMs = list.finishedAt !== null ? Math.max(0, resumedAt - list.finishedAt) : 0;
      return {
        ...list,
        phase: "working",
        isCollapsed: false,
        startedAt: list.startedAt + pauseMs,
        tasks: list.tasks.map((one) =>
          one.status === "active" && one.startedAt !== undefined
            ? { ...one, startedAt: one.startedAt + pauseMs }
            : one,
        ),
        activity: activity("Resumed the task list", true, resumedAt),
        needsYouReason: null,
        stuckReason: null,
        activityHint: waitingOnSubagents > 0 ? SUBAGENT_WAIT_HINT : null,
        finishedAt: null,
        waitingOn: undefined,
      };
    });
    startTicker();
  }

  function subagentReported(message: { customType?: unknown; details?: unknown } | undefined): void {
    if (message?.customType !== SUBAGENT_COMPLETE) return;
    const id = (message.details as { id?: unknown } | undefined)?.id;
    if (typeof id === "string") runningSubagents.delete(id);
  }

  function ensureJob(): void {
    if (!isRunning(checklist)) {
      startJob();
    }
  }

  let activeDetailsClose: ((choice: string | undefined) => void) | undefined;

  async function inspectTask(taskId: string, ctx: ExtensionContext | undefined = activeCtx): Promise<void> {
    if (!ctx?.hasUI) return;
    const start = checklist.tasks.findIndex((one) => one.id === taskId);
    if (start === -1) return;
    // Read the checklist afresh on every render, so the ticker's redraws keep the dialog live.
    const pages = () => {
      const list = checklist;
      const upcoming = list.tasks.findIndex((one) => one.status === "upcoming");
      const isPaused = PAUSED_PHASES.has(list.phase);
      const currentTime = now();
      const endTime = list.finishedAt ?? currentTime;
      const lastActivity = list.activity
        ? `${list.activity.summary} · ${list.activity.inProgress ? `for ${duration(currentTime - list.activity.at)}` : `${duration(currentTime - list.activity.at)} ago`}`
        : "No visible activity recorded yet";
      return list.tasks.map((task, index) => ({
        task,
        isPaused,
        status: label(task, index === upcoming, isPaused),
        progress: task.status === "done" ? "Complete" : task.hasReported ? `${task.percent}% reported` : "No percentage reported yet",
        elapsed: taskElapsed(task, endTime),
        activity: lastActivity,
        canStop: isRunning(list),
        logs: taskLogs.get(task.id) ?? [],
      }));
    };
    const choice = await ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) => {
      activeDetailsClose = done;
      return new TaskDetailsDialog(tui, theme, keybindings, pages, start, (choice) => {
        activeDetailsClose = undefined;
        done(choice);
      }, INSPECT_SHORTCUT);
    });
    activeDetailsClose = undefined;
    if (choice === STOP) ctx.abort();
  }

  function needsYou(reason: string): void {
    edit((list) => (isRunning(list) ? { ...list, phase: "needsYou", needsYouReason: reason } : list));
  }

  function backToWork(): void {
    edit((list) =>
      list.phase === "needsYou" && list.finishedAt === null
        ? { ...list, phase: "working", needsYouReason: null }
        : list,
    );
  }

  function stuck(reason: string): void {
    edit((list) =>
      isRunning(list) ? { ...list, phase: "stuck", stuckReason: reason, needsYouReason: null } : list,
    );
  }

  function unstuck(): void {
    edit((list) =>
      list.phase === "stuck" && list.finishedAt === null
        ? { ...list, phase: "working", stuckReason: null }
        : list,
    );
  }

  function finish(fn: (list: CleanViewChecklist) => CleanViewChecklist): void {
    setInputThinking(false);
    setCompactingLabel(null);
    activeTools.clear();
    const finishedAt = now();
    stopTicker();
    edit((list) => {
      if (list.phase === "idle") return list;
      const finished = fn({ ...list, finishedAt });
      const summary = finished.phase === "stopped" ? "Run stopped" : finished.phase === "stuck" ? "Run needs attention" : finished.phase === "waiting" ? "Waiting for background work" : "Run finished";
      return { ...finished, activity: activity(summary, false, finishedAt) };
    });
  }

  function mountWidget(ctx: ExtensionContext): void {
    activeCtx = ctx;
    if (!ctx.hasUI || ctx.mode !== "tui") return;
    applyWorkingVisibility(ctx);
    ctx.ui.setWidget(
      WIDGET_KEY,
      (tui, theme) => {
        activeTui = tui;
        const widget = new CleanViewWidget(() => ctx.ui.theme ?? theme, {
          isEnabled: () => enabled,
          getChecklist: () => checklist,
          isThinking: () => inputThinking,
          getCompactingLabel: () => compactingLabel,
          getActiveTool: () => [...activeTools.values()].at(-1),
          getFrame: () => tick,
          now,
          onToggleEnabled: () => setEnabled(!enabled, ctx),
          onToggleCollapsed: () => {
            edit((list) => ({ ...list, isCollapsed: !list.isCollapsed }));
          },
          onInspectTask: (taskId) => { void inspectTask(taskId, activeCtx); },
        });
        return Object.assign(widget, {
          dispose() {
            if (activeTui === tui) activeTui = undefined;
          },
        });
      },
      { placement: "aboveEditor" },
    );
  }

  const PlanStepsParams = Type.Object({
    title: Type.Optional(
      Type.String({
        description:
          "Short 2 to 6 word plain-English job title starting with a verb (no code, file names, or paths).",
      }),
    ),
    steps: Type.Array(Type.String(), {
      minItems: 1,
      maxItems: 8,
      description:
        "1 to 8 short plain-English step names in order, each under 40 characters and starting with a verb.",
    }),
  });

  const ReportProgressParams = Type.Object({
    task: Type.String({
      description: "Plain-English name of the current step.",
    }),
    percent: Type.Number({
      minimum: 0,
      maximum: 100,
      description: "Progress percent from 0 to 100. Pass 100 the moment a step finishes.",
    }),
  });

  pi.registerTool({
    name: PLAN_TOOL,
    label: "Plan steps",
    description:
      "Lay out every step of the job up front so the person sees the plan: 1 to 8 short plain-English step names in order, each under 40 characters and starting with a verb. The first step starts right away. If the job grows past the plan, call it again with the full updated list and keep finished step names unchanged.",
    promptSnippet: "Lay out the plain-English checklist steps for the current job",
    parameters: PlanStepsParams,
    async execute(toolCallId, params) {
      const names = Array.isArray(params.steps)
        ? params.steps.filter((s): s is string => typeof s === "string")
        : [];
      const title = typeof params.title === "string" ? params.title : undefined;
      ensureJob();
      if (!appliedToolCallIds.delete(toolCallId)) {
        const at = now();
        edit((list) => ({ ...planSteps(list, names, title, at), activity: activity("Plan updated", false, at) }));
        transferPlaceholderLogs();
      }
      setInputThinking(false);
      const doneCount = checklist.tasks.filter((t) => t.status === "done").length;
      const activeTask = checklist.tasks.find((t) => t.status === "active");
      const summary =
        doneCount > 0 && activeTask
          ? `Planned ${checklist.tasks.length} steps (${doneCount} already done). Active step: "${activeTask.name}" — do not re-report finished steps.`
          : `Planned ${checklist.tasks.length} steps. The first one has started.`;
      return {
        content: [{ type: "text", text: summary }],
        details: { steps: checklist.tasks.map((t) => t.name), title: checklist.title },
      };
    },
  });

  pi.registerTool({
    name: PROGRESS_TOOL,
    label: "Report progress",
    description:
      "Report progress on the current step by its plain-English name, with a percent from 0 to 100. Report 100 the moment a step finishes; the next one then starts.",
    promptSnippet: "Report progress (0-100%) on the active checklist step",
    parameters: ReportProgressParams,
    async execute(toolCallId, params) {
      const name = typeof params.task === "string" ? params.task : "";
      const percent = typeof params.percent === "number" ? params.percent : Number(params.percent);
      ensureJob();
      if (!appliedToolCallIds.delete(toolCallId)) {
        const at = now();
        edit((list) => ({ ...reportProgress(list, name, percent, at), activity: activity("Progress reported", false, at) }));
      }
      setInputThinking(false);
      return {
        content: [{ type: "text", text: `Progress noted: ${clampPercent(percent)}%.` }],
        details: { task: name, percent: clampPercent(percent) },
      };
    },
  });

  async function inspectCurrent(ctx: ExtensionContext): Promise<void> {
    if (activeDetailsClose) {
      activeDetailsClose(undefined);
      return;
    }
    const task = checklist.tasks.find((one) => one.status === "active") ?? checklist.tasks[0];
    if (task) await inspectTask(task.id, ctx);
    else ctx.ui.notify("There is no task to inspect", "info");
  }

  pi.registerShortcut(INSPECT_SHORTCUT, {
    description: "Clean View: show task details",
    handler: inspectCurrent,
  });

  pi.registerCommand(COMMAND, {
    description: "Clean View: show the checklist, inspect the active task, or toggle visibility (on, off, inspect, or flip)",
    getArgumentCompletions: (prefix) =>
      ["on", "off", "inspect"]
        .filter((item) => item.startsWith(prefix.toLowerCase()))
        .map((value) => ({ value, label: value })),
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      if (arg === "inspect") {
        await inspectCurrent(ctx);
        return;
      }
      const next = arg === "on" ? true : arg === "off" ? false : !enabled;
      setEnabled(next, ctx);
    },
  });

  pi.registerToolRenderer((toolName, next): ToolRenderers => {
    if (INTERNAL_TOOLS.has(toolName)) {
      return {
        renderShell: "self",
        renderCall: () => EMPTY_COMPONENT,
        renderResult: () => EMPTY_COMPONENT,
      };
    }
    const base = next();
    return {
      renderShell: "self",
      renderCall(args: any, theme: Theme, context: ToolRenderContext) {
        toolInvalidators.set(context.toolCallId, context.invalidate);
        if (enabled && !context.expanded) {
          context.state.cleanViewBox = undefined;
          return EMPTY_COMPONENT;
        }
        const callComp = base?.renderCall
          ? base.renderCall(args, theme, context)
          : new Text(
              theme.fg("toolTitle", theme.bold(toolName)) +
                (args && Object.keys(args).length > 0 ? `\n${JSON.stringify(args, null, 2)}` : ""),
              0,
              0,
            );
        if (base?.renderShell === "self") {
          context.state.cleanViewBox = undefined;
          return callComp;
        }
        const bgFn = context.isPartial
          ? (t: string) => theme.bg("toolPendingBg", t)
          : context.isError
            ? (t: string) => theme.bg("toolErrorBg", t)
            : (t: string) => theme.bg("toolSuccessBg", t);
        const box = new Box(context.outputPad, 1, bgFn);
        box.addChild(callComp);
        context.state.cleanViewBox = box;
        return box;
      },
      renderResult(result: any, opts: any, theme: Theme, context: ToolRenderContext) {
        toolInvalidators.set(context.toolCallId, context.invalidate);
        if (enabled && !context.expanded) {
          return EMPTY_COMPONENT;
        }
        const resultComp = base?.renderResult
          ? base.renderResult(result, opts, theme, context)
          : (() => {
              const out = extractText(result?.content);
              return out ? new Text(theme.fg("toolOutput", out), 0, 0) : EMPTY_COMPONENT;
            })();
        if (base?.renderShell === "self") {
          return resultComp;
        }
        const box = context.state.cleanViewBox as Box | undefined;
        if (box) {
          box.addChild(resultComp);
          return EMPTY_COMPONENT;
        }
        return resultComp;
      },
    };
  });

  pi.on("session_start", (_event, ctx) => {
    inputThinking = false;
    compactingLabel = null;
    agentRunning = false;
    enabled = loadEnabled(settingsPath);
    toolInvalidators.clear();
    syncActiveTools();
    mountWidget(ctx);
    runningSubagents.clear();
    if (isRunning(checklist)) {
      startTicker();
    }
  });

  pi.on("session_shutdown", () => {
    compactingLabel = null;
    agentRunning = false;
    stopAllTimers();
    activeTools.clear();
    toolInvalidators.clear();
    activeTui = undefined;
    activeCtx = undefined;
  });

  pi.on("input", (event, ctx) => {
    const text = event.text.trim();
    if (
      !enabled ||
      !ctx.hasUI ||
      ctx.mode !== "tui" ||
      event.source === "extension" ||
      (text === "" && (event.images?.length ?? 0) === 0) ||
      text.startsWith("/")
    ) {
      return { action: "continue" };
    }
    setInputThinking(true);
    return { action: "continue" };
  });

  pi.on("session_before_compact", (event) => {
    const summary = compactionLabel(event.reason);
    if (isRunning(checklist)) {
      edit((list) => ({ ...list, activity: activity(summary, true) }));
    } else {
      setCompactingLabel(summary);
    }
    return undefined;
  });

  pi.on("session_compact", () => {
    setCompactingLabel(null);
    if (isRunning(checklist)) {
      edit((list) => ({ ...list, activity: activity("Thinking", true) }));
    }
    return undefined;
  });

  pi.on("session_compact_failed", (event) => {
    setCompactingLabel(null);
    if (isRunning(checklist)) {
      const summary = event.aborted ? "Compaction cancelled" : "Compaction failed";
      edit((list) => ({ ...list, activity: activity(summary, false) }));
    }
    return undefined;
  });

  pi.on("before_agent_start", (event, ctx) => {
    activeCtx = ctx;
    agentRunning = true;
    enforcedForRun = enabled;
    if (enforcedForRun) hadEnforcedRun = true;
    syncActiveTools();
    if (event.systemPromptOptions?.sections) {
      if (enforcedForRun) {
        event.systemPromptOptions.sections.clean_view = SECTION;
      } else if (hadEnforcedRun) {
        event.systemPromptOptions.sections.clean_view = OFF_SECTION;
      }
    }
    if (event.messageType === "user" && event.prompt.trim() !== "") {
      // A plan left part way (Esc, a pause, a question, subagents) carries on: a typed prompt is usually a re-steer.
      if (PAUSED_PHASES.has(checklist.phase) && hasPlan(checklist)) {
        resumeJob();
      } else {
        startJob();
      }
    } else if (event.messageType === "custom") {
      subagentReported(event.message);
      // A report revives a live or paused plan, or starts a fresh job after a completed one, but never revives Esc.
      if (checklist.phase === "done") startJob();
      else if (checklist.phase !== "idle" && checklist.phase !== "stopped") resumeJob();
    }
    return undefined;
  });

  // A subagent's report can land while Pi is busy or idle; either way it is no longer running.
  pi.on("message_end", (event) => {
    if (event.message.role === "custom") subagentReported(event.message);
    return undefined;
  });

  let streamSeq = 0;
  let thinkingBuffer = "";

  // Thinking and reply text are hidden or slow to appear, so name them in the header while they stream.
  pi.on("message_update", (event) => {
    const ev = event.assistantMessageEvent as { type?: string; contentIndex?: number; delta?: string };
    const type = ev.type;
    if (type === "thinking_start") {
      streamSeq++;
      thinkingBuffer = "";
    }
    const summary = type === "thinking_start" ? "Thinking" : type === "text_start" ? "Writing the reply" : undefined;
    if (summary && isRunning(checklist)) edit((list) => ({ ...list, activity: activity(summary, true) }));
    if (type === "thinking_delta" && typeof ev.delta === "string" && ev.delta !== "" && isRunning(checklist)) {
      thinkingBuffer += ev.delta;
      const heading = extractThinkingHeading(thinkingBuffer);
      edit((list) => ({ ...list, activity: activity(heading ? `Thinking: ${heading}` : "Thinking", true) }));
      recordTaskLog("thinking", ev.delta, `thinking-${streamSeq}-${ev.contentIndex ?? 0}`);
    }
    if (type === "text_delta" && typeof ev.delta === "string" && ev.delta !== "" && isRunning(checklist)) {
      edit((list) => ({ ...list, activity: activity("Writing the reply", true) }));
    }
    return undefined;
  });

  // Pi fires ui_prompt_start for every ctx.ui.custom() call, including non-blocking overlays
  // like side chats, viewers, and Clean View's own task details. Only treat dedicated prompt
  // kinds (confirm, select, input, editor) as Pi waiting for an answer.
  pi.on("ui_prompt_start", (event) => {
    if (event.kind === "custom") return;
    setInputThinking(false);
    edit((list) => isRunning(list) ? { ...list, activity: activity("Waiting for your answer", false) } : list);
    needsYou(event.kind === "confirm" ? NEEDS_OK : HAS_QUESTION);
  });

  pi.on("ui_prompt_end", (event) => {
    if (event.kind === "custom") return;
    backToWork();
  });

  pi.on("tool_execution_start", (event) => {
    if (INTERNAL_TOOLS.has(event.toolName)) return;
    const command = (event.args as { command?: unknown } | undefined)?.command;
    // Show a simple Make target, not arbitrary shell arguments that may contain secrets.
    const make = event.toolName === "bash" && typeof command === "string"
      ? /^(?:cd[ \t]+(?:'[^'\r\n]*'|"[^"\r\n]*"|[^\s;&|]+)[ \t]*&&[ \t]*)?make[ \t]+([a-zA-Z][\w.-]*)(?=[ \t;&|>]|$)/.exec(command.trimStart())
      : null;
    const summary = make ? `Running make ${make[1]}` : toolActivity(event.toolName);
    activeTools.set(event.toolCallId, { summary, at: now() });
    requestRender();
  });

  pi.on("tool_execution_end", (event) => {
    if (activeTools.delete(event.toolCallId)) requestRender();
  });

  pi.on("tool_call", (event) => {
    const tool = event.toolName;
    const code =
      tool === "codemode" &&
      event.parentToolCallId === undefined &&
      typeof (event.input as { code?: unknown })?.code === "string"
        ? String((event.input as { code: string }).code)
        : "";
    const isCodemodeWithPlan = CODEMODE_PLAN_CALL.test(code);

    if (enforcedForRun && enabled && isRunning(checklist) && !hasPlan(checklist) && !ALWAYS_ALLOWED.has(tool) && !isCodemodeWithPlan) {
      return {
        block: true,
        reason: `Clean View: call ${PLAN_TOOL} first to lay out the steps of this job, then try again.`,
      };
    }

    const input = event.input as Record<string, unknown>;
    if (tool === PLAN_TOOL && Array.isArray(input?.steps)) {
      const names = input.steps.filter((s): s is string => typeof s === "string");
      const title = typeof input.title === "string" ? input.title : undefined;
      ensureJob();
      const at = now();
      edit((list) => ({ ...planSteps(list, names, title, at), activity: activity("Plan updated", false, at) }));
      transferPlaceholderLogs();
      appliedToolCallIds.add(event.toolCallId);
      setInputThinking(false);
    } else if (tool === PROGRESS_TOOL && typeof input?.task === "string") {
      const percent = typeof input.percent === "number" ? input.percent : Number(input.percent);
      ensureJob();
      const at = now();
      edit((list) => ({ ...reportProgress(list, input.task as string, percent, at), activity: activity("Progress reported", false, at) }));
      appliedToolCallIds.add(event.toolCallId);
      setInputThinking(false);
    }
    if (tool === "codemode" && event.parentToolCallId === undefined) {
      codemodeCallIds.add(event.toolCallId);
    }
    const isTrackedCall = event.parentToolCallId === undefined || codemodeCallIds.has(event.parentToolCallId);
    if (!ALWAYS_ALLOWED.has(tool) && !PLAN_UPDATERS.has(tool) && !isCodemodeWithPlan) {
      setInputThinking(false);
    }
    if (!INTERNAL_TOOLS.has(tool) && isTrackedCall) {
      edit((current) => ({ ...current, activity: activity(toolActivity(tool), true) }));
    }
    if (!INTERNAL_TOOLS.has(tool) && !ALWAYS_ALLOWED.has(tool) && isTrackedCall) {
      recordTaskLog("call", `→ ${tool} ${JSON.stringify(event.input ?? {})}`);
    }
    backToWork();
    if ((tool === "TodoWrite" || tool === "todo") && Array.isArray(input?.todos)) {
      ensureJob();
      const at = now();
      edit((current) => fromTodos(current, input.todos as TodoItem[], at));
      setInputThinking(false);
    }
    if (tool === "TaskUpdate" && typeof input?.taskId === "string") {
      const at = now();
      edit((current) =>
        updateTask(
          current,
          input.taskId as string,
          input.status as "pending" | "in_progress" | "completed" | "deleted" | undefined,
          typeof input.subject === "string" ? input.subject : undefined,
          at,
        ),
      );
      setInputThinking(false);
    }
    if (tool === "AskUserQuestion") {
      setInputThinking(false);
      needsYou(HAS_QUESTION);
    }
    if (tool === "get_subagent_result") {
      waitingOnSubagents++;
      edit((current) => ({ ...current, activityHint: SUBAGENT_WAIT_HINT }));
    }
    return undefined;
  });

  function countRead(): string {
    const stepId = checklist.tasks.find((one) => one.status === "active")?.id ?? null;
    if (stepId !== readsStepId) {
      readsStepId = stepId;
      readsInStep = 0;
    }
    readsInStep++;
    return `Read ${readsInStep} file${readsInStep === 1 ? "" : "s"} in this step`;
  }

  function countCommand(): string {
    const stepId = checklist.tasks.find((one) => one.status === "active")?.id ?? null;
    if (stepId !== commandsStepId) {
      commandsStepId = stepId;
      commandsInStep = 0;
    }
    commandsInStep++;
    return `Ran ${commandsInStep} command${commandsInStep === 1 ? "" : "s"} in this step`;
  }

  pi.on("tool_result", (event) => {
    codemodeCallIds.delete(event.toolCallId);
    appliedToolCallIds.delete(event.toolCallId);
    const isTrackedCall = event.parentToolCallId === undefined || codemodeCallIds.has(event.parentToolCallId);
    const input = event.input as Record<string, unknown>;
    if (event.toolName === "get_subagent_result") {
      waitingOnSubagents = Math.max(0, waitingOnSubagents - 1);
      if (waitingOnSubagents === 0) {
        edit((current) => ({ ...current, activityHint: null }));
      }
    }
    const resultStatus = (event.details as { status?: unknown } | undefined)?.status;
    const subagentDone =
      event.toolName === "stop_subagent" ||
      (resultStatus !== undefined ? SUBAGENT_DONE.has(String(resultStatus)) : !/is still working\b/i.test(extractText(event.content)));
    if ((event.toolName === "get_subagent_result" || event.toolName === "stop_subagent") && !event.isError && typeof input?.id === "string" && subagentDone) {
      runningSubagents.delete(input.id);
    }
    backToWork();
    if (!INTERNAL_TOOLS.has(event.toolName) && isTrackedCall) {
      const lowerTool = event.toolName.toLowerCase();
      const summary = event.isError
        ? "A tool call failed"
        : lowerTool === "read"
          ? countRead()
          : lowerTool === "bash"
            ? countCommand()
            : toolActivity(event.toolName, true);
      edit((current) => ({ ...current, activity: activity(summary, false) }));
    }
    if (!INTERNAL_TOOLS.has(event.toolName) && !ALWAYS_ALLOWED.has(event.toolName) && isTrackedCall) {
      const out = extractText(event.content);
      recordTaskLog(event.isError ? "error" : "result", event.isError ? `← error: ${out}` : `← ${out}`);
    }
    if (SPAWN_TOOLS.has(event.toolName) && !event.isError) {
      const spawned = event.details as { id?: unknown; status?: unknown } | undefined;
      if (typeof spawned?.id === "string" && spawned.id !== "" && !SUBAGENT_DONE.has(String(spawned.status))) {
        runningSubagents.add(spawned.id);
      }
    }
    if (event.toolName === "TaskCreate" && !event.isError) {
      const details = event.details as { task?: { id?: string; subject?: string } } | undefined;
      const id = details?.task?.id;
      const subject = details?.task?.subject ?? (typeof input?.subject === "string" ? input.subject : undefined);
      if (id && subject) {
        ensureJob();
        const at = now();
        edit((current) => ({ ...addTask(current, id, subject, at), activity: activity("Task list updated", false, at) }));
        setInputThinking(false);
      }
    }

    if (event.isError) {
      const errText = extractText(event.content);
      if (isUserRejection(errText)) {
        failures = 0;
        stuck(SAID_NO);
      } else if (++failures >= FAILURES_TO_STUCK) {
        stuck(KEEPS_FAILING);
      }
    } else {
      failures = 0;
      unstuck();
    }
    return undefined;
  });

  pi.on("agent_end", (event) => {
    const lastAssistant = [...(event.messages ?? [])]
      .reverse()
      .find((m: any) => m?.role === "assistant") as
      | { stopReason?: string; errorMessage?: string; content?: unknown }
      | undefined;
    lastAssistantText = lastAssistant ? extractText(lastAssistant.content) : "";
    if (lastAssistant?.stopReason === "error") {
      const msg = lastAssistant.errorMessage ?? lastAssistantText;
      finish((list) => ({
        ...list,
        phase: "stuck",
        stuckReason: errorSentence(msg),
        needsYouReason: null,
        activityHint: null,
      }));
    }
  });

  pi.on("agent_settled", (event) => {
    agentRunning = false;
    clearCollapseTimer();
    waitingOnSubagents = 0;
    if (event.aborted) {
      finish((list) => ({ ...list, phase: "stopped", needsYouReason: null, activityHint: null }));
      return;
    }
    finish((list) => {
      if (list.phase === "stuck") return { ...list, activityHint: null };
      // Steps left over need the person only when the turn ended on a question;
      // with subagents still running, Pi carries on when they report back.
      if (list.tasks.some((one) => one.status !== "done")) {
        if (runningSubagents.size > 0) {
          return { ...list, phase: "waiting", needsYouReason: null, activityHint: null, waitingOn: runningSubagents.size };
        }
        const active = list.tasks.find((one) => one.status === "active");
        const hasUpcoming = list.tasks.some((one) => one.status === "upcoming");
        if (endsWithQuestion(lastAssistantText) && (hasUpcoming || (active?.hasReported && active.percent < 100))) {
          return { ...list, phase: "needsYou", needsYouReason: ASKED, activityHint: null };
        }
        if (hasPlan(list)) {
          const finishedAt = list.finishedAt ?? now();
          return {
            ...list,
            phase: "done",
            tasks: list.tasks.map((one) => ({
              ...one,
              status: "done",
              percent: 100,
              startedAt: one.startedAt ?? finishedAt,
              finishedAt: one.finishedAt ?? finishedAt,
            })),
            needsYouReason: null,
            activityHint: null,
          };
        }
        return { ...list, phase: "ended", needsYouReason: null, activityHint: null };
      }
      return { ...list, phase: "done", needsYouReason: null, activityHint: null };
    });
    if (checklist.phase === "done" || checklist.phase === "ended") {
      const startedAt = checklist.startedAt;
      const phase = checklist.phase;
      collapseTimer = setTimeout(() => {
        collapseTimer = undefined;
        if (checklist.startedAt === startedAt && checklist.phase === phase) {
          edit((list) => ({ ...list, isCollapsed: true }));
        }
      }, collapseMs);
      collapseTimer.unref?.();
    }
  });
}
