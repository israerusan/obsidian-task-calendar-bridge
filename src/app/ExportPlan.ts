import {
  PRODUCT_ID,
  compareTasks,
  countSkips,
  generateIcsCalendar,
  icsSignature,
  isSameFile,
  sampleSkips,
  selectUpcoming,
  validateOutputPath,
  type CalendarTask,
  type DuplicateIdentity,
  type ExportReport,
  type SkippedTask,
  type TimeMode,
} from "../core";
import type { LastExport, TaskCalendarBridgeSettings } from "../settings/schema";
import type { Entitlements } from "./Entitlements";

/**
 * The export, as a pure function.
 *
 * Everything from "which tasks survived the filter" to "what the notice should say" is decided
 * here, from values passed in. Three things used to break that: `vault.getName()` was read in
 * the middle of building the ICS options, `new Date()` was called inline while recording the
 * result, and `summarise()` — a string formatter — mutated the flag that suppresses the repeat
 * upsell. All three are now inputs and outputs, which is the whole reason this file can be
 * tested at all: it imports nothing from `obsidian`.
 */

export interface PrecheckInput {
  /** True when data.json exists but could not be read. */
  settingsUnreadable: boolean;
  dataPath: string;
  rawPath: string;
  vaultOutputPath: string;
  currentNoteOutputPath: string;
}

export type Precheck = { ok: true; path: string } | { ok: false; message: string };

/**
 * The refusals that must happen before a single note is read, in this order.
 *
 * Order is behaviour, not style: the settings check comes first because with settings we could
 * not read, every value below it is an invented default — including the output path, which
 * `assertSafeTarget` would then happily overwrite because the file it is about to destroy is
 * one of ours.
 */
export function precheckExport(input: PrecheckInput): Precheck {
  if (input.settingsUnreadable) {
    return {
      ok: false,
      message:
        `Task Calendar Bridge will not export while it cannot read its settings: it would write over your calendar using default settings. ` +
        `Restore or fix ${input.dataPath} and restart Obsidian.`,
    };
  }

  const check = validateOutputPath(input.rawPath);
  if (!check.ok) return { ok: false, message: check.error ?? "Invalid output path." };

  // Compared case-insensitively: on Windows and macOS `Calendar/Tasks.ics` and
  // `calendar/tasks.ics` are one file, and each scope would overwrite the other.
  if (isSameFile(input.vaultOutputPath, input.currentNoteOutputPath)) {
    return { ok: false, message: "The vault and current-note output paths are the same file. Give them different paths." };
  }

  return { ok: true, path: check.path };
}

/** The free tier exports the next N upcoming tasks; Pro exports everything. */
export function selectForExport(
  all: CalendarTask[],
  rights: Entitlements,
  today: string
): { tasks: CalendarTask[]; totalFound: number; capped: number } {
  if (rights.taskLimit === null) return { tasks: [...all].sort(compareTasks), totalFound: all.length, capped: 0 };
  const tasks = selectUpcoming(all, rights.taskLimit, today);
  return { tasks, totalFound: all.length, capped: Math.max(0, all.length - tasks.length) };
}

export interface CalendarOptions {
  calendarName: string;
  defaultDurationMinutes: number;
  timeMode: TimeMode;
  timeZone: string;
  allDayReminderTime: string;
  exportTags: boolean;
  linkToSource: boolean;
}

export interface BuildCalendarInput {
  tasks: CalendarTask[];
  skipped: SkippedTask[];
  options: CalendarOptions;
  /** Read once by the caller, not reached for mid-computation. */
  vaultName: string;
  /** Injected, so the same inputs always produce the same calendar. */
  now: Date;
}

export interface BuiltCalendar {
  ics: string;
  /** The content minus DTSTAMP — what the writer compares to decide whether to write. */
  signature: string;
  eventCount: number;
  duplicates: DuplicateIdentity[];
  counts: ReturnType<typeof countSkips>;
  /** A bounded sample with rows for every reason present. */
  sample: SkippedTask[];
}

/** Duplicate-id records kept in the persisted copy. */
const PERSISTED_DUPLICATE_LIMIT = 50;

/**
 * Step one: the calendar itself.
 *
 * Separate from the report because the write and the publish happen *between* them — the report
 * has to say where the file was published to, and that is not known until it has been. Splitting
 * here keeps both halves pure rather than pretending the sequence is something it is not.
 */
export function buildCalendar(input: BuildCalendarInput): BuiltCalendar {
  const { ics, eventCount, duplicateIds } = generateIcsCalendar(
    input.tasks,
    {
      calendarName: input.options.calendarName,
      productId: PRODUCT_ID,
      defaultDurationMinutes: input.options.defaultDurationMinutes,
      timeMode: input.options.timeMode,
      timeZone: input.options.timeZone,
      allDayReminderTime: input.options.allDayReminderTime,
      vaultName: input.vaultName,
      exportTags: input.options.exportTags,
      linkToSource: input.options.linkToSource,
    },
    input.now
  );

  return {
    ics,
    signature: icsSignature(ics),
    eventCount,
    duplicates: duplicateIds.map((task) => ({ sourcePath: task.sourcePath, line: task.line, title: task.title })),
    counts: countSkips(input.skipped),
    sample: sampleSkips(input.skipped),
  };
}

export interface ReportInput {
  scope: string;
  path: string;
  totalFound: number;
  capped: number;
  freeLimit: number;
  now: Date;
  publishedTo?: string;
  publishError?: string;
}

/**
 * Why the copy of `exportPath` must not be published, if it must not. The published name
 * flattens the vault path ("Calendar/tasks.ics" → "Calendar-tasks.ics"), so the two outputs can
 * land on one file. Changing the mapping would move every subscriber's URL, so the ONE-NOTE copy
 * is refused; the whole-vault feed, the one people subscribe to, keeps publishing.
 */
export function publishCollision(exportPath: string, vaultOutputPath: string, currentNoteOutputPath: string): string | undefined {
  if (!isSameFile(exportPath, currentNoteOutputPath) || isSameFile(exportPath, vaultOutputPath)) return undefined;
  const published = (path: string): string => path.replace(/\/+/g, "-").normalize("NFC").toLowerCase();
  if (published(currentNoteOutputPath) !== published(vaultOutputPath)) return undefined;
  return `${currentNoteOutputPath} would publish to the same file as the whole-vault calendar ${vaultOutputPath}, so this note's copy was not published. Rename the current-note output path in Task Calendar Bridge's settings.`;
}

/** What an export does about the published copy, decided without touching a file. */
export type PublishStep =
  /** Pro lapsed with publishing on: nothing is published, and the record says so. */
  | { kind: "inert"; error: string }
  /** This device cannot publish: keep the last verdict a device that can publish recorded. */
  | { kind: "carry"; error: string | undefined }
  /** Publish (or, without the right to, do nothing; the writer checks again). */
  | { kind: "publish" };

export interface PublishInput {
  rights: Pick<Entitlements, "publish" | "publishIsInert">;
  /** Whether this device can write outside the vault at all. */
  supported: boolean;
  /** The persisted vault-calendar record, possibly written by another device. */
  previous: LastExport | null;
  /** The vault calendar being exported now. */
  path: string;
  inertMessage: string;
}

export function planPublish(input: PublishInput): PublishStep {
  if (input.rights.publishIsInert) return { kind: "inert", error: input.inertMessage };
  if (input.rights.publish && !input.supported) {
    // Recording "no publish error" here would erase a failure the desktop reported, and the
    // record syncs back, so the desktop would show a clean feed that is still stale.
    return { kind: "carry", error: carriedPublishError(input.previous, input.path) };
  }
  return { kind: "publish" };
}

/**
 * The publish failure already recorded for the calendar at `path`, kept by an export that did
 * not publish (a phone; settings that changed under it): recorded as "no error", a failing feed
 * read as published. Only that calendar's own, from a successful export: isSameFile, not ===
 * (`calendar/tasks.ics` typed on the phone is the desktop's `Calendar/tasks.ics`), and never
 * the vault feed's failure under a one-note export.
 */
export function carriedPublishError(previous: LastExport | null, path: string): string | undefined {
  return previous && !previous.error && isSameFile(previous.path, path) ? previous.publishError : undefined;
}

/**
 * What each setting is to an export. "input": the calendar file is built, written or published
 * from it. "vault": only the whole-vault export reads it (the folder filters). "trigger": it
 * only starts exports (auto-export), so turning it on mid-export does not make that export
 * stale, but a synced change to it exports. "other": the export record, view toggles,
 * onboarding and licence display. An export whose inputs change under it runs again, and a
 * synced change to inputs or triggers exports (see exportInputsOf), so a new setting must be
 * classified here: the compiler asks for every key.
 */
export const SETTING_ROLES = {
  licenseKey: "input",
  isPro: "input",
  licenseEmail: "other",
  calendarName: "input",
  vaultOutputPath: "input",
  currentNoteOutputPath: "input",
  defaultDurationMinutes: "input",
  timeMode: "input",
  timeZone: "input",
  allDayReminderTime: "input",
  exportTags: "input",
  linkToSource: "input",
  autoExport: "trigger",
  includeCompleted: "input",
  includeReminders: "input",
  includeRecurrence: "input",
  includeFolders: "vault",
  excludeFolders: "vault",
  publishEnabled: "input",
  publishPath: "input",
  lastExport: "other",
  ownedPaths: "other",
  hasOnboarded: "other",
  weekStart: "other",
  showWeekNumbers: "other",
  previewShowCapped: "other",
  showReleaseNotes: "other",
  lastSeenVersion: "other",
} as const satisfies Record<keyof TaskCalendarBridgeSettings, "input" | "vault" | "trigger" | "other">;

/**
 * The settings an export of `scope` is built from, as one comparable key; see SETTING_ROLES.
 * `withTriggers`: also those that only start exports, for "should a synced change export?".
 */
export function exportInputsOf(settings: TaskCalendarBridgeSettings, scope: string, withTriggers = false): string {
  const vault = scope !== "current note";
  const inputs: Record<string, unknown> = {};
  for (const key of Object.keys(SETTING_ROLES) as (keyof TaskCalendarBridgeSettings)[]) {
    const role: string = SETTING_ROLES[key];
    if (role === "input" || (role === "vault" && vault) || (role === "trigger" && withTriggers)) inputs[key] = settings[key];
  }
  return JSON.stringify(inputs);
}

export type FollowUp = "none" | "enqueue" | "schedule" | "notice";

/**
 * What follows an export whose settings changed after it was built (`stale`; it may also have
 * failed): none when they did not; a whole-vault export asked for by the user runs again with
 * its notice ("enqueue"); an unattended one goes back through the auto-export lane ("schedule"),
 * which checks the licence and the auto-export setting when it runs, so a lapsed licence or
 * auto-export just turned off never exports on its own (and repeats coalesce); a one-note
 * export asked for says so ("notice").
 */
export function planFollowUp(input: { stale: boolean; scope: string; showNotice: boolean }): FollowUp {
  if (!input.stale) return "none";
  if (input.scope === "current note") return input.showNotice ? "notice" : "none";
  return input.showNotice ? "enqueue" : "schedule";
}

/** Step two: what the user is shown, and what is persisted so it survives a restart. */
export function planReport(built: BuiltCalendar, input: ReportInput): { report: ExportReport; lastExport: LastExport } {
  const report: ExportReport = {
    scope: input.scope,
    path: input.path,
    eventCount: built.eventCount,
    totalFound: input.totalFound,
    capped: input.capped,
    duplicateIds: built.duplicates,
    counts: built.counts,
    skipped: built.sample,
    publishedTo: input.publishedTo,
    publishError: input.publishError,
    freeLimit: input.freeLimit,
  };

  return {
    report,
    lastExport: {
      at: input.now.toISOString(),
      scope: input.scope,
      path: input.path,
      eventCount: built.eventCount,
      skippedCount: built.counts.lost,
      counts: built.counts,
      duplicateIds: built.duplicates.slice(0, PERSISTED_DUPLICATE_LIMIT),
      publishError: input.publishError,
      // Persisted so "Show last export report" still works after a restart — which is exactly
      // when a user notices tasks missing from their calendar.
      skipped: built.sample,
      totalFound: input.totalFound,
      capped: input.capped,
    },
  };
}

/**
 * The line for a recorded publish failure, the same on every surface (notice, report, settings).
 * A lapsed Pro is not a failure but a stopped feed (the view's pill: "Publishing stopped"); on a
 * phone a real failure is the desktop's, carried over, and the phone must not claim it.
 */
export function publishStatusText(error: string, isPro: boolean, publishesHere: boolean): string {
  if (!isPro) return `Publishing stopped: ${error}`;
  return publishesHere ? `Publishing outside the vault failed: ${error}` : `Your desktop reported that publishing failed: ${error}`;
}

/**
 * Two sentences: what happened, and the single most important thing to know about it.
 *
 * Returns whether the free-tier upsell was used rather than setting a flag on the plugin, which
 * is what made this formatter impure. The caller owns the flag; it is session-scoped on purpose,
 * so the nudge appears once per session and not once per install.
 */
export function summariseExport(report: ExportReport, capNoticeAlreadyShown: boolean, isPro = true): { message: string; capNoticeShown: boolean } {
  const headline = `Exported ${report.eventCount} event${report.eventCount === 1 ? "" : "s"} to ${report.path}.`;
  const keep = (message: string): { message: string; capNoticeShown: boolean } => ({ message, capNoticeShown: capNoticeAlreadyShown });

  // A publish failure outranks everything: the calendar on disk is right, but the copy people
  // have subscribed to is not.
  // Only a device that publishes gets here with one (a phone's carried error is dropped first).
  if (report.publishError) return keep(`${headline} ${publishStatusText(report.publishError, isPro, true)}`);

  if (report.eventCount === 0) {
    return keep(`${headline} It has no events, and most calendar apps refuse to import an empty calendar — check “Show last export report”.`);
  }

  if (report.counts.lost > 0) {
    const lost = report.counts.lost;
    return keep(`${headline} ${lost} task${lost === 1 ? "" : "s"} could not be exported — run “Show last export report” for details.`);
  }

  if (report.capped > 0 && !capNoticeAlreadyShown) {
    return {
      message: `${headline} Your vault has ${report.totalFound} dated tasks; the free tier exports the next ${report.freeLimit}. See the export report to unlock the rest.`,
      capNoticeShown: true,
    };
  }

  if (report.counts.warnings > 0) {
    const warnings = report.counts.warnings;
    return keep(`${headline} ${warnings} task${warnings === 1 ? "" : "s"} exported with a field ignored — see the export report.`);
  }

  return keep(report.publishedTo ? `${headline} Also published to ${report.publishedTo}.` : headline);
}
