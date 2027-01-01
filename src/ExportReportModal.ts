import { App, Keymap, Modal, Setting } from "obsidian";
import { isExcludedBySetting, SKIP_LABELS, type ExportReport, type SkippedTask } from "./core";
import { publishStatusText } from "./app/ExportPlan";
import { PURCHASE_URL } from "./settings/schema";
import { openTaskSource } from "./ui/openSource";

// The report's shape and its counting rules live in src/core/report.ts — the plugin builds
// these, the settings tab persists them, and this file only renders them.
export type { DuplicateIdentity, ExportReport, SkipCounts } from "./core";

/**
 * Answers the question 1.0.x never answered: "why isn't my task in the
 * calendar?". Undated and malformed tasks used to vanish with no trace.
 *
 * 1.1.0 answered it but buried it: one flat "Skipped (401)" list mixed the one
 * task that was actually lost with 400 completed checkboxes excluded by a
 * setting, so a healthy export read like a broken one and the entry the user
 * came for was scrolled off the bottom.
 */
export class ExportReportModal extends Modal {
  constructor(
    app: App,
    private readonly report: ExportReport,
    /**
     * "export" reports a run that happened. "preview" is the calendar view's question — what the
     * next export would do with the tasks as they are now — and must not claim anything was written.
     */
    private readonly mode: "export" | "preview" = "export",
    /** How a recorded publish failure is worded here; see publishStatusText. */
    private readonly publishWording: { isPro: boolean; publishesHere: boolean } = { isPro: true, publishesHere: true }
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, report } = this;
    contentEl.empty();
    // titleEl rather than setTitle(): setTitle is newer than manifest minAppVersion.
    this.titleEl.setText(this.mode === "preview" ? "Your tasks right now" : "Last calendar export");

    const summary = contentEl.createDiv({ cls: "task-calendar-bridge-report" });
    const events = `${report.eventCount} event${report.eventCount === 1 ? "" : "s"}`;
    summary.createEl("p", {
      text: this.mode === "preview" ? `The next export would write ${events} to ${report.path}.` : `${events} written to ${report.path} (${report.scope}).`,
    });
    if (report.publishedTo) summary.createEl("p", { text: `Also published to ${report.publishedTo}.` });
    if (report.publishError) {
      this.error(summary, `The calendar file was written. ${publishStatusText(report.publishError, this.publishWording.isPro, this.publishWording.publishesHere)}`);
    }

    if (report.eventCount === 0) {
      this.error(
        summary,
        "No tasks matched. Most calendar apps refuse to import an empty calendar file — add a due date to a task and export again."
      );
    }

    if (report.capped > 0) {
      const upsell = contentEl.createDiv({ cls: "task-calendar-bridge-report" });
      upsell.createEl("p", {
        text:
          this.mode === "preview"
            ? `Your vault has ${report.totalFound} dated tasks. On the free tier the next export writes the next ${report.freeLimit}; ${report.capped} would be left out.`
            : `Your vault has ${report.totalFound} dated tasks. The free tier exported the next ${report.freeLimit}; ${report.capped} were left out.`,
      });
      new Setting(contentEl).setName("Export every dated task").setDesc("A one-time Pro license removes the cap.").addButton((button) =>
        button
          .setButtonText("Get Pro")
          .setCta()
          // The constant, not a copy: the checkout link moved once already, and
          // this button was the one surface that kept opening the old one.
          .onClick(() => window.open(PURCHASE_URL, "_blank"))
      );
    }

    if (report.duplicateIds.length > 0) {
      const section = contentEl.createDiv({ cls: "task-calendar-bridge-report" });
      this.error(
        section,
        `${report.duplicateIds.length} task${report.duplicateIds.length === 1 ? "" : "s"} shared an identity with an earlier task and ${report.duplicateIds.length === 1 ? "was" : "were"} left out. Two tasks with the same [id:: …] anywhere in the vault are one event; give them different ids.`
      );
      // Naming which tasks collided, not just how many: a bare count left the
      // user to search the whole vault for two ids they could not see.
      const list = section.createEl("ul", { cls: "task-calendar-bridge-report" });
      for (const item of report.duplicateIds.slice(0, 15)) {
        this.entry(list, item.sourcePath, item.line, ` ${item.title}`);
      }
      if (report.duplicateIds.length > 15) list.createEl("li", { text: `…and ${report.duplicateIds.length - 15} more.` });
    }

    const lost = report.skipped.filter((item) => item.fatal && !isExcludedBySetting(item.reason));
    const warnings = report.skipped.filter((item) => !item.fatal && !isExcludedBySetting(item.reason));
    const excluded = report.skipped.filter((item) => isExcludedBySetting(item.reason));

    // Only when it is true: the free cap and duplicate identities leave tasks out too, and
    // neither is counted in `counts`.
    if (report.counts.lost === 0 && report.counts.warnings === 0 && report.capped === 0 && report.duplicateIds.length === 0) {
      contentEl.createEl("p", { text: this.mode === "preview" ? "Every dated task would be exported." : "Every dated task was exported." });
    }

    // Ordered by what the user came to find out. "Not exported" first, always.
    // The headings carry the true totals; the lists below are a sample.
    this.group(contentEl, `Not exported (${report.counts.lost})`, lost, report.counts.lost, "These tasks are not in your calendar.");
    this.group(
      contentEl,
      `Exported with a field ignored (${report.counts.warnings})`,
      warnings,
      report.counts.warnings,
      "These tasks are in your calendar, but one field of each could not be read."
    );
    this.group(contentEl, `Excluded by your settings (${report.counts.excluded})`, excluded, report.counts.excluded, "Working as configured — not a problem.");
  }

  private group(container: HTMLElement, heading: string, items: SkippedTask[], total: number, blurb: string): void {
    if (total === 0) return;
    container.createEl("h3", { text: heading });
    container.createEl("p", { text: blurb, cls: "task-calendar-bridge-report" });

    const byReason = new Map<string, SkippedTask[]>();
    for (const item of items) {
      const label = SKIP_LABELS[item.reason];
      const list = byReason.get(label) ?? [];
      list.push(item);
      byReason.set(label, list);
    }

    for (const [label, group] of byReason) {
      container.createEl("h4", { text: `${label} — ${group.length}` });
      const list = container.createEl("ul", { cls: "task-calendar-bridge-report" });
      // Long lists are noise; the first few make the reason obvious.
      for (const item of group.slice(0, 15)) {
        this.entry(list, item.sourcePath, item.line, ` ${item.detail}`);
      }
      if (group.length > 15) list.createEl("li", { text: `…and ${group.length - 15} more.` });
    }
  }

  /**
   * One report row, with the source location as a real link.
   *
   * It used to be inert `<code>`, so acting on the report meant closing the
   * modal and hunting for the note and line by hand, once per entry — which is
   * why most people read this report exactly once.
   */
  private entry(list: HTMLElement, sourcePath: string, line: number, detail: string): void {
    const row = list.createEl("li");
    const link = row.createEl("a", { text: `${sourcePath}:${line}`, href: "#", cls: "task-calendar-bridge-jump" });
    link.setAttr("aria-label", `Open ${sourcePath} at line ${line}`);
    link.addEventListener("click", (event: MouseEvent) => {
      event.preventDefault();
      this.close();
      void openTaskSource(this.app, sourcePath, line, Keymap.isModEvent(event));
    });
    row.createSpan({ text: detail });
  }

  private error(host: HTMLElement, message: string): void {
    // Announced, not merely coloured: an error a screen reader never reads out
    // and a colour-blind user cannot distinguish is not an error message.
    const el = host.createEl("p", { text: message, cls: "task-calendar-bridge-error" });
    el.setAttr("role", "alert");
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
