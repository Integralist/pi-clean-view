import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { duration, fit, isModelStalled, isRunning, label, meter, METER_CELLS, PAUSED_PHASES, PLACEHOLDER_TITLE } from "./logic.ts";
import type { CleanViewChecklist, CleanViewTask } from "./types.ts";

const ANSI_GREEN = (text: string) => `\x1b[38;2;72;181;83m${text}\x1b[39m`;
const ANSI_CYAN = (text: string) => `\x1b[38;2;0;166;204m${text}\x1b[39m`;
const ANSI_YELLOW = (text: string) => `\x1b[33m${text}\x1b[39m`;
const ANSI_BOLD = (text: string) => `\x1b[1m${text}\x1b[22m`;
const ANSI_DIM = (text: string) => `\x1b[2m${text}\x1b[22m`;
const ANSI_NEEDS_YOU_BADGE = (text: string) => `\x1b[1;38;2;0;0;0;48;2;245;208;0m${text}\x1b[22;39;49m`;

function styleActiveBar(bar: string): string {
  let out = "";
  for (const ch of bar) {
    if (ch === "█") {
      out += "\x1b[38;2;0;166;204;48;2;28;69;87m█\x1b[39;49m";
    } else if (ch === "▒") {
      out += "\x1b[38;2;0;166;204;48;2;28;69;87m▒\x1b[39;49m";
    } else {
      out += "\x1b[38;2;28;69;87;48;2;28;69;87m░\x1b[39;49m";
    }
  }
  return out;
}

function styleUpcomingBar(bar: string): string {
  return `\x1b[38;2;64;66;79;48;2;64;66;79m${bar}\x1b[39;49m`;
}

const WAITING = "Pi is waiting for your reply";
const THINKING_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface CleanViewWidgetState {
  isEnabled(): boolean;
  getChecklist(): CleanViewChecklist;
  isThinking(): boolean;
  getCompactingLabel?(): string | null;
  getActiveTool?(): { summary: string; at: number } | undefined;
  getFrame(): number;
  now(): number;
  onToggleEnabled(): void;
  onToggleCollapsed(): void;
  onInspectTask(taskId: string): void;
}

export class CleanViewWidget implements Component {
  private getTheme: () => Theme;
  private state: CleanViewWidgetState;
  private toggleRange: [number, number] | undefined;
  private collapseRange: [number, number] | undefined;
  /** The row the toggle and collapse buttons sit on: below the blank line when the band shows. */
  private headerRow = 0;
  private taskRowStart = -1;
  private taskIds: string[] = [];

  constructor(getTheme: () => Theme, state: CleanViewWidgetState) {
    this.getTheme = getTheme;
    this.state = state;
  }

  invalidate(): void {}

  render(width: number): string[] {
    this.toggleRange = undefined;
    this.collapseRange = undefined;
    this.headerRow = 0;
    this.taskRowStart = -1;
    this.taskIds = [];
    if (width <= 0) return [];

    const enabled = this.state.isEnabled();
    const list = this.state.getChecklist();
    const isThinking = this.state.isThinking();
    const compactingLabel = this.state.getCompactingLabel?.() ?? null;
    const preRunCompacting = compactingLabel !== null && !isRunning(list);
    const togglePlain = enabled ? "[ ● Clean View: ON ]" : "[ ○ Clean View: OFF ]";
    const toggleStyled = enabled ? ANSI_BOLD(togglePlain) : ANSI_DIM(togglePlain);

    if (!enabled || (list.phase === "idle" && !isThinking && !preRunCompacting)) {
      const toggleWidth = visibleWidth(togglePlain);
      if (toggleWidth >= width) {
        this.toggleRange = [0, width];
        return [truncateToWidth(toggleStyled, width)];
      }
      const padLeft = width - toggleWidth;
      this.toggleRange = [padLeft, width];
      return [" ".repeat(padLeft) + toggleStyled];
    }

    const collapsePlain = list.isCollapsed ? "[+]" : "[-]";
    const collapseStyled = ANSI_DIM(collapsePlain);
    const rightPlain = `${togglePlain} ${collapsePlain}`;
    const rightStyled = `${toggleStyled} ${collapseStyled}`;
    const rightWidth = visibleWidth(rightPlain);

    const live = (!preRunCompacting && isThinking) || isRunning(list);
    const currentNow = live ? this.state.now() : (list.finishedAt ?? list.startedAt);
    const took = duration(currentNow - list.startedAt);
    const frame = live ? this.state.getFrame() : 0;
    const isPaused = PAUSED_PHASES.has(list.phase);
    const maxHeaderWidth = Math.max(0, width - rightWidth - 1);
    const header = preRunCompacting
      ? ANSI_DIM(compactingLabel)
      : isThinking
        ? `${ANSI_CYAN(THINKING_FRAMES[frame % THINKING_FRAMES.length]!)} ${ANSI_BOLD("Thinking...")}`
        : this.renderHeader(list, took, frame, maxHeaderWidth, currentNow);

    const truncatedHeader = truncateToWidth(header, maxHeaderWidth);
    const headerWidth = visibleWidth(truncatedHeader);
    const gap = Math.max(1, width - headerWidth - rightWidth);
    const headerLine = truncateToWidth(`${truncatedHeader}${" ".repeat(gap)}${rightStyled}`, width);

    const rightStart = headerWidth + gap;
    const toggleWidth = visibleWidth(togglePlain);
    this.toggleRange = [rightStart, rightStart + toggleWidth];
    this.collapseRange = [rightStart + toggleWidth + 1, rightStart + rightWidth];

    // A blank line above the band keeps it clear of the spinner line.
    this.headerRow = 1;
    if (list.isCollapsed || isThinking || preRunCompacting) {
      return ["", headerLine];
    }
    const firstUpcoming = list.tasks.findIndex((one) => one.status === "upcoming");
    const maxTagWidth = Math.max(
      7,
      ...list.tasks.map((one, i) => label(one, i === firstUpcoming, isPaused, currentNow).length),
    );
    const nameWidth = Math.max(8, width - (2 + 1 + METER_CELLS + 2 + maxTagWidth));
    this.taskRowStart = 3;
    this.taskIds = list.tasks.map((one) => one.id);
    const rows = list.tasks.map((one, i) =>
      truncateToWidth(
        this.renderRow(one, i === firstUpcoming, isPaused, frame, nameWidth, currentNow),
        width,
      ),
    );
    return ["", headerLine, "", ...rows];
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click" || event.button !== "left") return undefined;
    const taskIndex = event.y - this.taskRowStart;
    const taskId = this.taskIds[taskIndex];
    if (this.taskRowStart > 0 && taskIndex >= 0 && taskId !== undefined) {
      this.state.onInspectTask(taskId);
      return { handled: true };
    }
    if (event.y !== this.headerRow) return undefined;
    if (this.collapseRange && event.x >= this.collapseRange[0] && event.x < this.collapseRange[1]) {
      this.state.onToggleCollapsed();
      return { handled: true };
    }
    if (this.toggleRange && event.x >= this.toggleRange[0] && event.x < this.toggleRange[1]) {
      this.state.onToggleEnabled();
      return { handled: true };
    }
    return undefined;
  }

  private renderHeader(
    list: CleanViewChecklist,
    took: string,
    frame: number,
    maxWidth: number,
    currentNow: number,
  ): string {
    void this.getTheme;
    switch (list.phase) {
      case "needsYou":
        return `${ANSI_NEEDS_YOU_BADGE(" Needs you ")} ${list.needsYouReason ?? WAITING}`;
      case "stuck":
        return ANSI_YELLOW(`⚠ Stuck: ${list.stuckReason ?? ""}`);
      case "stopped":
        return `■ Stopped · ${list.title} · you pressed Esc`;
      case "waiting": {
        const count = list.waitingOn ?? 1;
        return `⏳ Waiting on ${count} subagent${count === 1 ? "" : "s"} · ${list.title}`;
      }
      case "ended": {
        const done = list.tasks.filter((one) => one.status === "done").length;
        return `■ Ended · ${list.title} · ${done} of ${list.tasks.length} steps done`;
      }
      case "done":
        return `${ANSI_GREEN("✓ All done")} · ${list.title} · took ${took}`;
      default: {
        // The spinner and current activity keep the run visibly alive, even after the last step is done.
        // The title gives way first, so a long one never pushes the activity out of sight.
        const spinner = ANSI_CYAN(THINKING_FRAMES[frame % THINKING_FRAMES.length]!);
        const tool = this.state.getActiveTool?.();
        const runningTool = tool ? `${tool.summary} · ${duration(currentNow - tool.at)}` : undefined;
        const stalled = !tool && isModelStalled(list, currentNow) && list.activity
          ? `Waiting for model output · ${duration(currentNow - list.activity.at)} (Esc to stop)`
          : undefined;
        const doing = list.activityHint ?? runningTool ?? stalled ?? list.activity?.summary;
        if (list.title === PLACEHOLDER_TITLE) return `${spinner} ${ANSI_BOLD(doing ?? "Thinking...")} · ${took}`;
        const tailPlain = ` · ${took}${doing ? ` · ${doing}` : ""}`;
        const title = truncateToWidth(list.title, Math.max(8, maxWidth - 2 - visibleWidth(tailPlain)));
        return `${spinner} ${ANSI_BOLD(title)} · ${took}${doing ? ` · ${ANSI_DIM(doing)}` : ""}`;
      }
    }
  }

  private renderRow(
    one: CleanViewTask,
    isFirstUpcoming: boolean,
    isPaused: boolean,
    frame: number,
    width: number,
    currentNow: number,
  ): string {
    const name = fit(one.name, width);
    const bar = meter(one, frame);
    const tag = label(one, isFirstUpcoming, isPaused, currentNow);
    if (one.status === "done") {
      return `${ANSI_GREEN("✓")} ${ANSI_DIM(name)} ${ANSI_GREEN(bar)}  ${ANSI_DIM(tag)}`;
    }
    if (one.status === "active") {
      return `${ANSI_CYAN(isPaused ? "‖" : "▶")} ${ANSI_BOLD(name)} ${styleActiveBar(bar)}  ${tag}`;
    }
    return `${ANSI_DIM(`○ ${name}`)} ${styleUpcomingBar(bar)}  ${ANSI_DIM(tag)}`;
  }
}
