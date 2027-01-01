import { Menu, Notice, Platform, Plugin, TFile, apiVersion, normalizePath, type Editor } from "obsidian";
import {
  FREE_TASK_LIMIT,
  compareTasks,
  describeAge,
  isNewerVersion,
  isReleaseVersion,
  isSameFile,
  isTaskLine,
  localToday,
  notesSince,
  shouldIncludeNote,
  countSkips,
  type CalendarTask,
  type ExportReport,
  type FolderFilter,
  type ParseOptions,
  type SkippedTask,
} from "./core";
import {
  buildCalendar,
  buildDiagnostics,
  buildPreview,
  explainLine,
  isCalendarCurrent,
  ParseIndex,
  SharedResult,
  SettingsStore,
  TaskLane,
  CalendarWriter,
  entitlements,
  carriedPublishError,
  exportInputsOf,
  planFollowUp,
  planPublish,
  planReport,
  publishCollision,
  precheckExport,
  selectForExport,
  summariseExport,
  type CalendarOptions,
  type CalendarPreview,
  type Entitlements,
  type PreviewItem,
} from "./app";
import { SAMPLE_TASK_NOTE } from "./core/help";
import { HelpModal } from "./HelpModal";
import { ExportReportModal } from "./ExportReportModal";
import { LicenseManager } from "./license/LicenseManager";
import { isPublishSupported, publishCalendar, readPublishedFile } from "./publish";
import { TaskCalendarBridgeSettingTab } from "./settings/SettingsTab";
import { PURCHASE_URL, type TaskCalendarBridgeSettings } from "./settings/schema";
import { CALENDAR_VIEW_TYPE, TaskCalendarView, type CalendarViewHost, type FileState, type PreviewSnapshot } from "./view/CalendarView";
import { openTaskSource } from "./ui/openSource";
import { WhatsNewModal } from "./ui/WhatsNewModal";
import { ExplainModal } from "./ui/ExplainModal";

export default class TaskCalendarBridgePlugin extends Plugin {
  private store!: SettingsStore;
  /** Auto-export: debounced, coalesced, serialised, cancellable — one concept. */
  private exportLane!: TaskLane;
  /** Settings writes, on the same terms. Typing a path wrote data.json per keystroke. */
  private saveLane!: TaskLane;
  private statusBar?: HTMLElement;
  private lastReport: ExportReport | null = null;
  /** The latest attempt's failure, any scope; "Show last export report" shows it, not an older success. */
  private lastFailure: string | null = null;
  private saveFailureShown = false;
  private settingTab: TaskCalendarBridgeSettingTab | null = null;
  /** An outside change arrived while a write of ours was in flight; re-read when it settles. */
  private externalRecheck = false;
  /** Bumped per external read; only the latest read's result may be adopted. */
  private externalSeq = 0;
  /** The newest external read that produced an outcome; older results are stale. */
  private externalApplied = 0;
  /** A pending one-shot retry after a failed external read (a timer handle), or 0. */
  private externalRetry = 0;
  /** The one retry has been used; cleared by the next read that produces a result. */
  private externalRetried = false;
  /** Release notes and first-run guidance have run (or been decided) this session. */
  private startupGuidanceDone = false;
  private layoutIsReady = false;
  /** The sticky "could not read its settings file" notice, hidden once the file is read. */
  private unreadableNotice: Notice | null = null;
  private notes!: ParseIndex;
  /** Owns both destinations, and the one rule they share. */
  private writer!: CalendarWriter;
  /** The free-tier upsell belongs in the report, not in every single notice. */
  private capNoticeShown = false;
  private unloaded = false;
  /** Exports currently running, so the calendar view can say "Updating…" rather than "Out of date". */
  private exportsRunning = 0;
  /** The day the calendar views were last drawn for; they redraw when it changes. */
  private viewDay = localToday();
  /**
   * What the next whole-vault export would contain. One computation at a time, shared by every
   * calendar view and the explain command, and recomputed only after something it reads changed.
   */
  private preview!: SharedResult<CalendarPreview>;

  async onload(): Promise<void> {
    // window.* rather than bare timers, so a lane still fires in a popped-out window.
    const timer = { set: (fn: () => void, ms: number) => window.setTimeout(fn, ms), clear: (handle: unknown) => window.clearTimeout(handle as number) };
    this.saveLane = new TaskLane({
      timer,
      delayMs: 500,
      alive: () => !this.unloaded,
      run: () => this.store.write(),
      // Every text field in the settings tab saves through here. Without this the failure is an
      // unhandled rejection and the setting silently reverts at the next restart.
      // The same once-until-it-works report as every other save (persist), not one per typing pause.
      onError: (error) => this.reportSaveFailure(error),
    });
    this.store = new SettingsStore(
      {
        load: () => this.loadData(),
        // Written directly: saveData swallows every write error (Vault.writeJson's empty catch), so
        // a read-only vault or a full disk reached no one and every onError above was dead code.
        save: (settings) => this.app.vault.adapter.write(this.dataPath(), JSON.stringify(settings, null, 2)),
        path: () => this.dataPath(),
        exists: (path) => this.app.vault.adapter.exists(path),
      },
      this.saveLane,
      () => !this.unloaded
    );
    this.store.onIdle = () => {
      if (!this.externalRecheck) return;
      this.externalRecheck = false;
      void this.onExternalSettingsChange();
    };

    this.writer = new CalendarWriter(
      {
        normalize: (target) => normalizePath(target),
        exists: (target) => this.app.vault.adapter.exists(target),
        read: (target) => this.app.vault.adapter.read(target),
        write: (target, contents) => this.app.vault.adapter.write(target, contents),
        mkdir: (target) => this.app.vault.adapter.mkdir(target),
      },
      {
        available: () => isPublishSupported(),
        read: (fullPath) => readPublishedFile(fullPath),
        // Checked before every step that makes the file visible: settings that changed since the
        // calendar was built (a folder excluded mid-publish) stop it there.
        write: (folder, fileName, contents, alive) => publishCalendar(folder, fileName, contents, () => alive() && this.publishStillCurrent()),
      },
      { alive: () => !this.unloaded },
      {
        has: (target) => this.settings.ownedPaths.includes(target),
        add: (target) => this.settings.ownedPaths.push(target),
      }
    );

    this.exportLane = new TaskLane({
      timer,
      delayMs: 2000,
      alive: () => !this.unloaded,
      onError: (error) => new Notice(`Task Calendar Bridge: ${describeError(error)}`, 10000),
      run: async () => {
        // Checked when the run starts, not when it was scheduled: a licence can lapse in
        // between, and a lapsed one must not keep exporting on its own.
        if (!this.entitlements().autoExport) return;
        await this.vaultExport(false);
      },
    });
    this.notes = new ParseIndex({ read: (note) => this.app.vault.cachedRead(this.mustBeFile(note.path)) });
    this.preview = new SharedResult(() => this.computePreview());

    // Only now does anything touch the disk. Everything above is wiring.
    const outcome = await this.store.load();
    if (outcome.notice) {
      const notice = new Notice(outcome.notice, outcome.unreadable ? 0 : 15000);
      if (outcome.unreadable) this.unreadableNotice = notice;
    }
    // Written only if checking the licence changed something: a write on every launch gave a
    // device that opened before its sync client had pulled the other's file a newer copy of its
    // stale settings, and a newest-wins client (Syncthing, iCloud) kept that one.
    this.applyLicense();
    await this.persist(async () => {
      await this.store.flush();
    });

    this.statusBar = this.addStatusBarItem();
    this.statusBar.addClass("mod-clickable");
    this.registerDomEvent(this.statusBar, "click", (event) => this.showStatusMenu(event));
    this.renderStatusBar();

    this.registerView(CALENDAR_VIEW_TYPE, (leaf) => new TaskCalendarView(leaf, this.viewHost()));
    this.addRibbonIcon("calendar-days", "Open task calendar", () => void this.openCalendarView());

    this.addCommand({
      id: "open-calendar-view",
      name: "Open task calendar",
      callback: () => void this.openCalendarView(),
    });

    this.addCommand({
      id: "export-current-note-tasks",
      name: "Export current note tasks to ICS",
      // Offered only where it can work, rather than offered everywhere and then refusing.
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (!checking) void this.exportNoteTasks(file, true);
        return true;
      },
    });

    this.addCommand({
      id: "explain-task-event",
      name: "Explain this task's calendar event",
      editorCheckCallback: (checking, editor, ctx) => {
        const file = ctx.file;
        if (!file || !isTaskLine(editor.getLine(editor.getCursor().line))) return false;
        if (!checking) void this.explainEditorLine(editor, file);
        return true;
      },
    });

    this.addCommand({
      id: "show-whats-new",
      name: "Show what's new",
      callback: () => this.showWhatsNew(),
    });

    this.addCommand({
      id: "copy-diagnostics",
      name: "Copy diagnostics for a bug report",
      callback: () => void this.copyDiagnostics(),
    });

    this.addCommand({
      id: "export-vault-tasks",
      name: "Export vault tasks to ICS",
      callback: () => void this.exportVaultTasks(true),
    });

    this.addCommand({
      id: "copy-ics-path",
      name: "Copy calendar file path",
      callback: () => void this.copyOutputPath(),
    });

    this.addCommand({
      id: "show-export-report",
      name: "Show last export report",
      callback: () => this.showLastReport(),
    });

    this.addCommand({
      id: "open-import-guide",
      name: "Open calendar import guide",
      callback: () => this.openImportGuide(),
    });

    this.addCommand({
      id: "create-sample-task-note",
      name: "Create sample task note",
      callback: () => void this.createSampleTaskNote(),
    });

    this.registerEvent(this.app.vault.on("modify", (file) => this.onVaultChange(file.path, file instanceof TFile && file.extension === "md")));
    this.registerEvent(this.app.vault.on("create", (file) => this.onVaultChange(file.path, file instanceof TFile && file.extension === "md")));
    this.registerEvent(this.app.vault.on("delete", (file) => this.onVaultChange(file.path, true)));
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        // Both ends count: a note moved INTO an excluded folder leaves the export, and its
        // old, included path is the only one that says so. (Obsidian also reports each file
        // of a renamed folder, so descendants arrive here one by one.) Scheduling twice is
        // free: the lane and the preview coalesce.
        this.onVaultChange(oldPath, true);
        this.onVaultChange(file.path, true);
      })
    );

    // Export one note from wherever notes are listed, not only from the active editor.
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFile) || file.extension !== "md") return;
        menu.addItem((item) =>
          item
            .setTitle("Export tasks to calendar file")
            .setIcon("calendar-days")
            .onClick(() => void this.exportNoteTasks(file, true))
        );
      })
    );
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor, info) => {
        const file = info.file;
        if (!file || !isTaskLine(editor.getLine(editor.getCursor().line))) return;
        menu.addItem((item) =>
          item
            .setTitle("Explain calendar event")
            .setIcon("calendar-search")
            .onClick(() => void this.explainEditorLine(editor, file))
        );
      })
    );

    // A calendar view left open overnight must move "today" with the clock.
    this.registerInterval(
      window.setInterval(() => {
        // The status bar's "5 min ago" has to age too, or "just now" stayed "just now" for days.
        this.renderStatusBar();
        const today = localToday();
        if (today === this.viewDay) return;
        this.viewDay = today;
        // A new year changes the VTIMEZONE, so a fixed-zone calendar changes at midnight too.
        if (this.entitlements().autoExport) this.exportLane.schedule();
        // The free tier exports "the next 25 from today", so the preview itself changes.
        this.invalidatePreview();
      }, 60_000)
    );

    this.settingTab = new TaskCalendarBridgeSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    this.app.workspace.onLayoutReady(async () => {
      if (this.unloaded) return;
      // Unreadable at load is often a lock (a sync client, antivirus) released moments later,
      // which changes nothing on disk, so Obsidian would never report it: look once more, and
      // first, so a recovered session still gets its release notes and first-run guidance.
      if (this.store.unreadable) await this.onExternalSettingsChange();
      if (this.unloaded) return;
      this.layoutIsReady = true;
      this.runStartupGuidance();
    });
  }

  /**
   * Release notes, then first-run guidance, once per session and only with readable settings:
   * a session that recovers its settings file later runs them then (onExternalSettingsChange).
   */
  private runStartupGuidance(): void {
    if (this.startupGuidanceDone || this.settingsUnreadable || this.unloaded) return;
    this.startupGuidanceDone = true;
    // Release notes are decided before first-run guidance marks the vault as onboarded: a
    // vault that was never onboarded is a fresh install, and a fresh install has nothing new.
    this.checkForUpdateNotes();
    this.showFirstRunGuidance();
  }

  /**
   * Enabling the plugin used to produce no visible sign of it whatsoever: an
   * empty status bar, one ribbon icon for the *current note*, and the whole-vault
   * export reachable only from a command palette nobody had been told to open.
   */
  private showFirstRunGuidance(): void {
    if (this.settings.hasOnboarded || this.settingsUnreadable) return;
    this.settings.hasOnboarded = true;
    void this.saveSettings();
    // The calendar view is the onboarding: with no dated tasks it shows the three steps and a
    // button for each. Opened in the sidebar without taking focus from whatever is being read.
    void this.openCalendarView(false);
    new Notice("Task Calendar Bridge is ready. Its calendar is in the right sidebar, with a sample note to start from.", 10000);
  }

  /**
   * Release notes, once per update.
   *
   * Never on a fresh install and never on a downgrade, and the stored version only ever moves
   * forward, so going back a version and returning does not replay notes already read.
   */
  private checkForUpdateNotes(): void {
    if (this.settingsUnreadable) return;
    const current = this.manifest.version;
    // A stored value that is not a version — hand-edited, or a pre-release suffix — would never
    // compare as older than anything, and silenced every future release's notes. It is treated
    // as unknown instead; the vault was clearly not a fresh install, so it counts as an upgrade.
    const stored = this.settings.lastSeenVersion;
    const seen = isReleaseVersion(stored) ? stored : "";
    if (seen && !isNewerVersion(current, seen)) return;

    // Installs from before this setting existed have no stored version. Any trace of use marks
    // an upgrade — hasOnboarded only exists since 1.2.0, so a 1.1 install is recognised by its
    // export record, its licence, or the files it owns. None of them means a fresh install.
    const s = this.settings;
    const upgrading = seen || stored ? true : s.hasOnboarded || s.lastExport !== null || s.licenseKey !== "" || s.ownedPaths.length > 0;
    const notes = notesSince(seen || "0", current).filter((release) => release.showOnUpdate !== false);
    this.settings.lastSeenVersion = current;
    // An existing user is not a new one: the release notes introduce the calendar, so the
    // first-run guidance would only be a second interruption on the same load.
    if (upgrading) this.settings.hasOnboarded = true;
    void this.saveSettings();

    if (!upgrading || !this.settings.showReleaseNotes) return;
    // From an unknown version, only the newest notes: a long backlog is a wall of text.
    const shown = seen ? notes : notes.slice(0, 1);
    if (shown.length > 0) this.openWhatsNew(shown);
  }

  showWhatsNew(): void {
    const notes = notesSince("0", this.manifest.version);
    if (notes.length === 0) {
      new Notice("No release notes are bundled with this version.");
      return;
    }
    this.openWhatsNew(notes.slice(0, 1));
  }

  private openWhatsNew(notes: ReturnType<typeof notesSince>): void {
    new WhatsNewModal(this.app, notes, {
      showOnUpdate: this.settings.showReleaseNotes,
      setShowOnUpdate: (value) => {
        this.settings.showReleaseNotes = value;
        void this.saveSettings();
      },
      openCalendar: () => void this.openCalendarView(),
    }).open();
  }

  onunload(): void {
    this.unloaded = true;
    // Without this a pending run still fires after the plugin is disabled, writing a calendar —
    // or worse, a settings snapshot — into a vault whose plugin instance is gone.
    this.exportLane.cancel();
    this.saveLane.cancel();
    if (this.externalRetry) window.clearTimeout(this.externalRetry);
    this.notes.clear();
    this.writer.forget();
    this.preview.clear();
  }

  private onVaultChange(path: string, relevant: boolean): void {
    this.notes.forget(path);
    // The calendar file itself, deleted or edited by hand: the view's "up to date" verdict is
    // about that file, so it has to look again.
    if (isSameFile(path, this.settings.vaultOutputPath)) this.refreshCalendarViews();
    if (!relevant) return;
    // Never react to the calendar files this plugin writes itself, nor to a note
    // the folder filters exclude — a whole-vault re-export triggered by an edit
    // inside an excluded folder cannot change a single byte of the output, and
    // it costs a full vault walk plus a rewrite of the published file every two
    // seconds for the length of a writing session.
    // `isSameFile` rather than `===`: the writer normalises the path, so an
    // invisible space or a decomposed accent used to make the plugin mistake its
    // own output for a user edit.
    if (!this.shouldIncludeFile(path)) return;
    this.exportLane.schedule();
    this.invalidatePreview();
  }

  // --- Exports ---------------------------------------------------------------

  async exportCurrentNoteTasks(showNotice: boolean): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== "md") {
      new Notice("Open a Markdown note before exporting its tasks.");
      return;
    }
    await this.exportNoteTasks(file, showNotice);
  }

  /** One note's tasks to the current-note file, from the editor, the file list, or the view. */
  async exportNoteTasks(file: TFile, showNotice: boolean): Promise<void> {
    await this.runExport("current note", () => this.settings.currentNoteOutputPath, showNotice, async () => {
      const result = await this.notes.parse({ path: file.path, mtime: file.stat.mtime }, this.parseOptions());
      return { tasks: [...result.tasks].sort(compareTasks), skipped: result.skipped, totalFound: result.tasks.length, capped: 0 };
    });
  }

  /** `earlierWritten`: a re-run of a stale export that had written the calendar; see followUp. */
  async exportVaultTasks(showNotice: boolean, earlierWritten = false): Promise<void> {
    await this.exportLane.enqueue(() => this.vaultExport(showNotice, earlierWritten));
  }

  /**
   * The vault export itself, NOT queued.
   *
   * The lane calls this directly. Going back through `enqueue` from inside a lane task would
   * make that task wait on the chain it is already the head of — a deadlock, and a silent one.
   */
  private vaultExport(showNotice: boolean, earlierWritten = false): Promise<void> {
    return this.runExportNow("whole vault", () => this.settings.vaultOutputPath, showNotice, earlierWritten, async () => {
      // Every setting the walk reads, taken before it (it can take a while on a large vault): one
      // changed meanwhile otherwise mixed in, such as repeating tasks turned on after the notes
      // were read without their rules. A change during the walk makes runExportSteps collect again.
      const rights = this.entitlements();
      const { tasks, skipped } = await this.collectVaultTasks(this.parseOptions(), this.folderFilter());
      const selected = selectForExport(tasks, rights, localToday());
      return { ...selected, skipped };
    });
  }

  /**
   * Every task the whole-vault export reads, before the free cap.
   *
   * One walk for both the export and the calendar view, so the view cannot disagree with the
   * file about which notes count.
   */
  private async collectVaultTasks(
    options: ParseOptions = this.parseOptions(),
    filter: FolderFilter = this.folderFilter()
  ): Promise<{ tasks: CalendarTask[]; skipped: SkippedTask[] }> {
    const tasks: CalendarTask[] = [];
    const skipped: SkippedTask[] = [];
    for (const file of this.app.vault.getMarkdownFiles()) {
      // Checked per note: a walk of a large vault outlives a plugin disabled halfway through it.
      if (this.unloaded) throw new Error("Task Calendar Bridge was disabled.");
      // The filter captured when the walk began, not re-read per note: changing the folders
      // mid-walk otherwise admits early notes under one filter and later notes under the other.
      if (!shouldIncludeNote(file.path, filter)) continue;
      let result;
      try {
        result = await this.notes.parse({ path: file.path, mtime: file.stat.mtime }, options);
      } catch (error) {
        // A note deleted (by the user, Sync, a cloud client) after the walk listed it has no
        // tasks any more; it must not fail the whole export. Anything else still does.
        if (!(this.app.vault.getAbstractFileByPath(file.path) instanceof TFile)) continue;
        throw error;
      }
      tasks.push(...result.tasks);
      skipped.push(...result.skipped);
    }
    return { tasks, skipped };
  }

  /** One export at a time, in the order they were asked for. */
  private async runExport(
    scope: string,
    pathOf: () => string,
    showNotice: boolean,
    collect: () => Promise<{ tasks: CalendarTask[]; skipped: SkippedTask[]; totalFound: number; capped: number }>
  ): Promise<void> {
    await this.exportLane.enqueue(() => this.runExportNow(scope, pathOf, showNotice, false, collect));
  }

  private async runExportNow(
    scope: string,
    pathOf: () => string,
    showNotice: boolean,
    earlierWritten: boolean,
    collect: () => Promise<{ tasks: CalendarTask[]; skipped: SkippedTask[]; totalFound: number; capped: number }>
  ): Promise<void> {
    if (this.unloaded) return;
    this.exportsRunning++;
    this.refreshCalendarViews();
    try {
      await this.runExportSteps(scope, pathOf, showNotice, earlierWritten, collect);
    } finally {
      this.exportsRunning--;
      this.refreshCalendarViews();
    }
  }

  private async runExportSteps(
    scope: string,
    pathOf: () => string,
    showNotice: boolean,
    earlierWritten: boolean,
    collect: () => Promise<{ tasks: CalendarTask[]; skipped: SkippedTask[]; totalFound: number; capped: number }>
  ): Promise<void> {
    let stale = false;
    let generation = "";
    // Read when the export runs, not when it was queued: a queued one-note export kept a path
    // the vault calendar had since moved to, and the check below compared only the new paths.
    let rawPath = pathOf();
    try {
      // Checked, collected and built from one set of settings: a change while the walk ran (here
      // or adopted from another device: a folder excluded, publishing turned on, a path moved)
      // starts again, so a calendar is never built under the old settings and written or
      // published under the new. After three tries nothing is written: the last good calendar
      // stays, and the export runs again once the settings have settled.
      let collected: Awaited<ReturnType<typeof collect>> | undefined;
      let built: ReturnType<typeof buildCalendar> | undefined;
      let check: Extract<ReturnType<typeof precheckExport>, { ok: true }> | undefined;
      for (let attempt = 1; attempt <= 3 && !this.unloaded; attempt++) {
        generation = this.settingsGeneration(scope);
        rawPath = pathOf();
        const checked = precheckExport({
          settingsUnreadable: this.settingsUnreadable,
          dataPath: this.dataPath(),
          rawPath,
          vaultOutputPath: this.settings.vaultOutputPath,
          currentNoteOutputPath: this.settings.currentNoteOutputPath,
        });
        if (!checked.ok) {
          // Unreadable settings is not an export failure to record — recording it
          // would mean writing to the very file we just said we cannot trust.
          if (this.settingsUnreadable) new Notice(checked.message, 10000);
          else await this.fail(scope, rawPath, checked.message);
          return;
        }
        const options = this.calendarOptions();
        const gathered = await collect();
        if (generation !== this.settingsGeneration(scope)) continue;
        collected = gathered;
        check = checked;
        built = buildCalendar({
          tasks: gathered.tasks,
          skipped: gathered.skipped,
          options,
          // Read once, here, rather than reached for in the middle of building the file.
          vaultName: this.app.vault.getName(),
          now: new Date(),
        });
        break;
      }
      if (this.unloaded) return;
      if (!built || !collected || !check) {
        this.settingsKeptChanging(scope, showNotice, earlierWritten);
        return;
      }
      // What publishing may do, as of the settings the calendar was built from.
      const rights = this.entitlements();

      // Written only while the output path is still the one checked: moved meanwhile (the one-note
      // path changed, the vault calendar moved onto the old one), the write is skipped and the
      // export is stale, so it runs again (or says so) for the new path.
      // …and while it is not the other calendar's either: a synced change can move the vault
      // calendar onto the path a one-note export is writing (or the reverse).
      const otherPath = () => (scope === "current note" ? this.settings.vaultOutputPath : this.settings.currentNoteOutputPath);
      const written = await this.writer.writeToVault(
        check.path,
        built.ics,
        built.signature,
        () => pathOf() === rawPath && !isSameFile(otherPath(), check.path)
      );
      if (this.unloaded) return;
      if (written.moved) {
        // Nothing written, so nothing to report or record: the export runs again (or says so)
        // for the new path.
        // A retry that did not write keeps what the run before it did (earlierWritten).
        this.followUp(scope, showNotice, true, earlierWritten);
        return;
      }

      // The vault write has succeeded by this point. A publishing problem is
      // reported alongside it, never as a failure of the export itself —
      // routing it through fail() told users nothing was written when the
      // calendar was in fact correct on disk.
      let publishedTo: string | undefined;
      let publishError: string | undefined;
      // A failure carried from the desktop (see below) is kept in the record, not announced
      // by every export on this device as if it had just failed here.
      let carried = false;
      const step = planPublish({
        rights,
        supported: isPublishSupported(),
        previous: this.settings.lastExport,
        path: check.path,
        inertMessage: this.describeInertPublish() ?? "",
      });
      if (step.kind === "inert") {
        publishError = step.error;
      } else if (step.kind === "carry") {
        publishError = step.error;
        carried = publishError !== undefined;
      } else if (generation !== this.settingsGeneration(scope)) {
        // The settings changed while the file was written (publishing turned on, a folder
        // excluded): this calendar is not published under them; the export runs again below.
        // The recorded publish state is kept meanwhile: cleared, a failure read as published.
        publishError = carriedPublishError(this.settings.lastExport, check.path);
        carried = publishError !== undefined;
      } else {
        // Tracked separately from the vault write. Deriving "does the published
        // copy need updating?" from "did the vault file change?" would skip the
        // very first publish after someone turns publishing on, since the tasks
        // have not changed since the previous export.
        this.publishingFor = { generation, scope };
        try {
          publishedTo = await this.publishCalendarCopy(check.path, built.ics, built.signature, rights, this.settings.publishPath);
        } catch (error) {
          publishError = describeError(error);
        } finally {
          this.publishingFor = null;
        }
        // Stopped halfway because the settings changed (publishStillCurrent): not published, and
        // not "no error" either.
        if (publishedTo === undefined && publishError === undefined && generation !== this.settingsGeneration(scope)) {
          publishError = carriedPublishError(this.settings.lastExport, check.path);
          carried = publishError !== undefined;
        }
      }

      if (this.unloaded) return;
      // Settings changed after the calendar was built, while it was written or published: what
      // is on disk is consistent, but no longer current. Exported again, whatever the trigger
      // was (a synced change on a phone, an exclusion added during a manual export).
      stale = generation !== this.settingsGeneration(scope);

      const { report, lastExport } = planReport(built, {
        scope,
        path: check.path,
        totalFound: collected.totalFound,
        capped: collected.capped,
        freeLimit: FREE_TASK_LIMIT,
        now: new Date(),
        publishedTo,
        publishError,
      });
      this.lastReport = report;
      this.lastFailure = null;
      // The persisted record (status bar, settings tab, the view's pill, the phone's publish
      // carry) is the VAULT calendar's. A one-note export replaced it, so a vault export that
      // had failed, or a feed that wasn't publishing, read as fine everywhere.
      const vaultRecord = scope !== "current note";
      if (vaultRecord) this.settings.lastExport = lastExport;
      this.renderStatusBar();

      // A stale export asked for by the user runs again with its own notice: reporting this one
      // too said "Exported" twice, the first for a calendar already out of date.
      if (showNotice && planFollowUp({ stale, scope, showNotice }) !== "enqueue") {
        // The formatter reports whether it spent the once-per-session upsell,
        // rather than reaching back into the plugin to set a flag.
        const summary = summariseExport(carried ? { ...report, publishError: undefined } : report, this.capNoticeShown, this.settings.isPro);
        this.capNoticeShown = summary.capNoticeShown;
        new Notice(summary.message, 8000);
      }
    } catch (error) {
      await this.fail(scope, rawPath, describeError(error));
      // Failed under settings that have since changed (a path fixed while the write to the old
      // one failed): the new settings get their own export.
      this.followUp(scope, showNotice, generation !== "" && generation !== this.settingsGeneration(scope), earlierWritten);
      return;
    }
    this.followUp(scope, showNotice, stale, true);
    if (scope === "current note") return; // nothing persisted to save

    // Outside the try on purpose: the calendar is already written, so a data.json failure must
    // not be reported as a failed export. Saved without rebuilding the preview: the export record
    // is not an input to it, and a rebuild walked every note a second time after each export.
    await this.saveViewSettings();
  }

  private async fail(scope: string, path: string, message: string): Promise<void> {
    // A disabled plugin must not write to data.json or pop notices.
    if (this.unloaded) return;
    // Drop the stale report: showing the last *successful* run right after a
    // failure is worse than showing nothing.
    this.lastReport = null;
    this.lastFailure = message;
    // A one-note export's failure is told (below) but never replaces the vault calendar's record.
    if (scope === "current note") {
      new Notice(`Task Calendar Bridge: ${message}`, 10000);
      return;
    }
    this.settings.lastExport = { at: new Date().toISOString(), scope, path, eventCount: 0, skippedCount: 0, error: message };
    this.renderStatusBar();
    // 1.0.x launched every export with `void` and swallowed the rejection, so a
    // failed write looked exactly like a successful one.
    // Always surfaced, even for auto-export: a silent failure loop leaves the
    // calendar stale with nothing anywhere to explain it.
    new Notice(`Task Calendar Bridge: ${message}`, 10000);
    // Never throws: a save failure reports itself (persist). The record changes no preview input.
    await this.saveViewSettings();
  }

  /** The index works in paths; Obsidian's cachedRead wants the file object. */
  private mustBeFile(path: string): TFile {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) throw new Error(`${path} is no longer a file in this vault.`);
    return file;
  }

  // --- Settings, delegated to the store ---------------------------------------

  get settings(): TaskCalendarBridgeSettings {
    return this.store.settings;
  }

  /** True when data.json exists but could not be read, so nothing may be saved. */
  get settingsUnreadable(): boolean {
    return this.store.unreadable;
  }

  dataPath(): string {
    return normalizePath(`${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/data.json`);
  }

  async saveSettings(): Promise<void> {
    this.settingsEdits++;
    try {
      await this.persist();
    } finally {
      // Most settings change what the calendar view shows: the time mode, the folder filters,
      // a Pro toggle that turns repeats on, the licence itself. In memory they changed either way.
      this.invalidatePreview();
    }
  }

  /**
   * Every save goes through here, and none can throw: settings-tab toggles, the view's buttons and
   * onload (which writes through store.flush, only if the licence check changed something) all
   * call it without awaiting a failure, and since data.json is written
   * directly a read-only vault or a full disk really does reject. Unhandled, that aborted onload
   * (the plugin failed to load) and left every toggle looking applied until the next restart.
   * Reported once until a save succeeds again, so a dead disk is not a notice per click.
   */
  private async persist(write: () => Promise<void> = () => this.store.save()): Promise<void> {
    try {
      await write();
      this.saveFailureShown = false;
    } catch (error) {
      this.reportSaveFailure(error);
    }
  }

  private reportSaveFailure(error: unknown): void {
    if (this.saveFailureShown) return;
    this.saveFailureShown = true;
    new Notice(
      `Task Calendar Bridge could not save its settings, so changes last only until Obsidian restarts: ${describeError(error)}`,
      10000
    );
  }

  /**
   * For settings only the view reads (week numbers, week start, showing capped tasks) and the
   * export record: saved, but the preview is not rebuilt, since none of them can change a byte of the calendar. A rebuild
   * is a walk over every note plus a full calendar build, on every toggle.
   */
  async saveViewSettings(): Promise<void> {
    try {
      await this.persist();
    } finally {
      this.refreshCalendarViews();
    }
  }

  saveSettingsSoon(): void {
    this.settingsEdits++;
    this.store.saveSoon();
    this.invalidatePreview();
  }

  /**
   * The settings tab closed. Writes what is pending; then, with auto-export on, brings the file
   * in line with whatever was just changed (the time mode, the calendar name) rather than
   * waiting for the next note edit. Only if a setting was changed while the tab was open
   * (`since` is settingsEditCount when it opened) or this flush wrote: an untouched look at the
   * tab otherwise walked the vault and re-stamped the export record, writing data.json and
   * pinging every synced device.
   */
  async flushSettings(since?: number): Promise<void> {
    let wrote = false;
    await this.persist(async () => {
      wrote = await this.store.flush();
    });
    const changed = wrote || since === undefined || this.settingsEdits !== since;
    if (changed && this.entitlements().autoExport) this.exportLane.schedule();
  }

  /**
   * How many setting changes this session has made, saved now (saveSettings) or shortly
   * (saveSettingsSoon, for typed values); see flushSettings. Not the export record
   * (saveViewSettings), which is no setting: counting it made an untouched tab, left open across
   * an auto-export, run another export on close.
   */
  settingsEditCount(): number {
    return this.settingsEdits;
  }

  private settingsEdits = 0;

  /** The settings generation a publish in progress was built from; see publishStillCurrent. */
  private publishingFor: { generation: string; scope: string } | null = null;

  /** False once the settings have changed under a publish in progress. */
  private publishStillCurrent(): boolean {
    return this.publishingFor === null || this.publishingFor.generation === this.settingsGeneration(this.publishingFor.scope);
  }

  /**
   * See planFollowUp. An enqueued export runs after this one (not awaited: this runs inside the
   * lane). `wrote`: this run wrote the calendar (its notice held), so a re-run that gives up says
   * the file is from the earlier settings, not that nothing was written.
   */
  private followUp(scope: string, showNotice: boolean, stale: boolean, wrote: boolean): void {
    const next = planFollowUp({ stale, scope, showNotice });
    if (next === "enqueue") {
      void this.exportVaultTasks(true, wrote);
    }
    else if (next === "schedule") this.exportLane.schedule();
    else if (next === "notice") new Notice("Settings changed while exporting this note. Run the export again for the new settings.", 8000);
  }

  /**
   * An export gave up on settings that changed under it: run it again once they settle, if
   * exports run on their own; otherwise say so (when the export was asked for).
   */
  private settingsKeptChanging(scope: string, showNotice: boolean, earlierWritten = false): void {
    const again = scope !== "current note" && this.entitlements().autoExport;
    if (again) this.exportLane.schedule();
    if (!showNotice) return;
    const what = earlierWritten
      ? "Settings kept changing while exporting, so the calendar is from the earlier settings."
      : "Settings changed while exporting, so nothing was written.";
    new Notice(`${what} ${again ? "Auto-export tries again once they settle." : "Run the export again once they settle."}`, 8000);
  }

  /**
   * What an export's settings were, to tell whether they changed under it: the export inputs
   * themselves (SETTING_ROLES, exportInputsOf), not a count of saves. The export record and view toggles are no
   * input: counted, another device's record arriving mid-export made this one start over, and
   * its own record then did the same to that device.
   */
  private settingsGeneration(scope: string, withTriggers = false): string {
    return exportInputsOf(this.settings, scope, withTriggers);
  }

  /** What this licence allows, derived in one place rather than at 22 call sites. */
  private entitlements(): Entitlements {
    return entitlements(this.settings);
  }

  /** The settings that shape the generated file, as the pure builder wants them. */
  private calendarOptions(): CalendarOptions {
    return {
      calendarName: this.settings.calendarName,
      defaultDurationMinutes: this.settings.defaultDurationMinutes,
      timeMode: this.settings.timeMode,
      timeZone: this.settings.timeZone,
      allDayReminderTime: this.settings.allDayReminderTime,
      exportTags: this.settings.exportTags,
      linkToSource: this.settings.linkToSource,
    };
  }

  private parseOptions(): ParseOptions {
    const rights = this.entitlements();
    return {
      includeCompleted: rights.includeCompleted,
      includeRecurrence: rights.includeRecurrence,
      includeReminders: rights.includeReminders,
    };
  }

  /**
   * Publishing that is switched on but no longer running, described.
   *
   * Removing a license turned publishing into a silent no-op while the copy in
   * the cloud folder stayed exactly as it was — so a calendar other people had
   * subscribed to went on serving stale events indefinitely, with nothing in the
   * notice, the report, or the settings tab to say the plugin had stopped
   * updating it.
   */
  private describeInertPublish(): string | undefined {
    if (!this.entitlements().publishIsInert) return undefined;
    const target = this.settings.publishPath.trim();
    return `Pro is no longer active, so the published copy${target ? ` in ${target}` : ""} has stopped updating. Reactivate Pro, or use "Turn off publishing" in Task Calendar Bridge's settings.`;
  }

  /** The settings, expressed as the filter `shouldIncludeNote` understands. */
  private folderFilter(): FolderFilter {
    return {
      includeFolders: this.settings.includeFolders,
      excludeFolders: this.settings.excludeFolders,
      useIncludeFolders: this.entitlements().useIncludeFolders,
      outputPaths: [this.settings.vaultOutputPath, this.settings.currentNoteOutputPath],
    };
  }

  /**
   * Whether the published copy should be written at all, and under what name. Flattened from
   * the whole vault path, not just the basename: two scopes ending in the same file name would
   * otherwise publish over each other.
   *
   * `rights` and `folder` as of the settings the calendar was built from (runExportSteps takes
   * them with the build), never re-read here: a calendar built under one set of settings and
   * published under another put excluded tasks in the feed.
   */
  private async publishCalendarCopy(
    vaultPath: string,
    ics: string,
    signature: string,
    rights: Entitlements,
    folder: string
  ): Promise<string | undefined> {
    if (this.unloaded) return undefined;
    if (!rights.publish) return undefined;
    // The publish toggle lives in data.json, which syncs: switched on at a desktop, it arrives on
    // a phone that has no filesystem to publish to — and whose settings tab cannot switch it off.
    // Publishing there is the desktop's job, so this device simply does not, rather than
    // reporting a "publishing failed" on every single export.
    // (runExportSteps already branches on this; kept so the method is safe on its own.)
    if (!isPublishSupported()) return undefined;
    const collision = publishCollision(vaultPath, this.settings.vaultOutputPath, this.settings.currentNoteOutputPath);
    if (collision) throw new Error(collision);
    return this.writer.publish({ folder, fileName: vaultPath.replace(/\//g, "-") }, ics, signature);
  }

  private shouldIncludeFile(path: string): boolean {
    return shouldIncludeNote(path, this.folderFilter());
  }

  // --- License and settings --------------------------------------------------

  /**
   * Always saves: `activate()` sets `licenseKey` and then calls this to make the
   * change durable, so skipping the write when the derived Pro state happens to
   * be unchanged would silently fail to persist a replacement key.
   */
  async refreshLicense(): Promise<void> {
    this.applyLicense();
    await this.saveSettings();
  }

  /** Pro and the licensed email, derived from the key in settings; the one place that rule lives. */
  private applyLicense(): void {
    const result = this.settings.licenseKey ? LicenseManager.verify(this.settings.licenseKey) : undefined;
    this.settings.isPro = result?.valid ?? false;
    this.settings.licenseEmail = (result?.valid ? result.email : undefined) ?? "";
  }

  // --- UI --------------------------------------------------------------------

  private renderStatusBar(): void {
    if (!this.statusBar) return;
    const last = this.settings.lastExport;
    if (!last) {
      this.statusBar.setText("");
      this.statusBar.setAttr("aria-label", "");
      return;
    }
    if (last.error) {
      this.statusBar.setText("Calendar export failed");
      this.statusBar.setAttr("aria-label", `Task Calendar Bridge: ${last.error}`);
      return;
    }
    // "Is my calendar up to date?" is the whole question for a file-based
    // calendar bridge, and the answer was nowhere in the plugin: a count from
    // three weeks ago survives a restart and reads exactly like a fresh one.
    const age = describeAge(last.at);
    this.statusBar.setText(`Calendar: ${last.eventCount} event${last.eventCount === 1 ? "" : "s"}${age ? ` · ${age}` : ""}`);
    this.statusBar.setAttr("aria-label", `Task Calendar Bridge exported ${last.eventCount} events to ${last.path}${age ? ` ${age}` : ""}`);
  }

  showLastReport(vaultOnly = false): void {
    // Rebuilt from the persisted record when the in-memory one is gone. Telling
    // a user "run an export first" right after the settings tab told them two
    // tasks were skipped is the worst possible moment to lose the report.
    // The latest attempt failed (a one-note export's failure is kept only here): say so, rather
    // than showing an older, successful run as if it were the last one.
    if (this.lastFailure && !vaultOnly) {
      new Notice(`The last calendar export failed: ${this.lastFailure}`, 10000);
      return;
    }
    const shown = (vaultOnly ? null : this.lastReport) ?? this.reportFromSettings();
    // A publish warning only while publishing is on, as the view's pill and the settings block
    // show it: after "Turn off publishing" the report still said to use that button.
    const report = shown && !this.settings.publishEnabled ? { ...shown, publishError: undefined } : shown;
    if (!report) {
      // A failed export has no report, but the failure is exactly what the user came to see.
      const failed = this.settings.lastExport?.error;
      new Notice(failed ? `The last calendar export failed: ${failed}` : "Run an export first, then the report will show what was included and skipped.", failed ? 10000 : undefined);
      return;
    }
    new ExportReportModal(this.app, report, "export", { isPro: this.settings.isPro, publishesHere: isPublishSupported() }).open();
  }

  private reportFromSettings(): ExportReport | null {
    const last = this.settings.lastExport;
    if (!last || last.error) return null;
    return {
      scope: last.scope,
      path: last.path,
      eventCount: last.eventCount,
      totalFound: last.totalFound ?? last.eventCount,
      capped: last.capped ?? 0,
      duplicateIds: last.duplicateIds ?? [],
      skipped: last.skipped ?? [],
      // Recounted from the sample for records written before counts were
      // persisted, so an upgrade does not show a report with everything at zero.
      counts: last.counts ?? countSkips(last.skipped ?? []),
      publishError: last.publishError,
      freeLimit: FREE_TASK_LIMIT,
    };
  }

  /**
   * Copies the path of the whole-vault calendar, the one to subscribe to: the last one written
   * when it succeeded (lastExport only ever records vault exports), else the configured path.
   */
  private async copyOutputPath(): Promise<void> {
    const last = this.settings.lastExport;
    const path = last && !last.error ? last.path : this.settings.vaultOutputPath;
    const scope = last && !last.error ? ` (${last.scope})` : "";
    try {
      await navigator.clipboard.writeText(path);
      new Notice(`Copied ${path}${scope}`);
    } catch {
      new Notice(path);
    }
  }

  openImportGuide(): void {
    new HelpModal(this.app).open();
  }

  // --- Calendar view -----------------------------------------------------------

  /**
   * The view's half of the plugin, as a narrow object.
   *
   * The view holds this rather than the plugin, and the plugin never holds the view: Obsidian
   * owns view instances and can recreate them at any time, so a stored reference goes stale.
   */
  private viewHost(): CalendarViewHost {
    // Read through, not captured: the store can replace its settings object.
    const live = (): TaskCalendarBridgeSettings => this.settings;
    return {
      get settings() {
        return live();
      },
      previewSnapshot: () => this.previewSnapshot(),
      exportVaultTasks: (showNotice) => this.exportVaultTasks(showNotice),
      exportActiveNote: () => this.exportCurrentNoteTasks(true),
      showLastReport: (vaultOnly) => this.showLastReport(vaultOnly),
      showPreviewReport: () => this.showPreviewReport(),
      openImportGuide: () => this.openImportGuide(),
      createSampleTaskNote: () => this.createSampleTaskNote(),
      openSettings: () => this.openSettings(),
      saveViewSettings: () => this.saveViewSettings(),
      openTask: (item, newLeaf) => this.openTask(item, newLeaf),
      explainTask: (item) => void this.explainItem(item),
      purchaseUrl: PURCHASE_URL,
    };
  }

  async openCalendarView(focus = true): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(CALENDAR_VIEW_TYPE)[0];
    if (existing) {
      if (focus) await this.app.workspace.revealLeaf(existing);
      return;
    }
    const leaf = this.app.workspace.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type: CALENDAR_VIEW_TYPE, active: focus });
    if (focus) await this.app.workspace.revealLeaf(leaf);
  }

  /** Something the preview reads has changed: recompute it, then redraw. */
  private invalidatePreview(): void {
    if (this.unloaded) return;
    this.preview.invalidate();
    this.refreshCalendarViews();
  }

  /**
   * Obsidian calls this when data.json changed underneath the plugin: Sync, or another device
   * writing its record. See SettingsStore.adoptExternal for why it matters. A change that lands
   * while a write of ours is in flight is not dropped: it is re-read once our writes settle.
   */
  async onExternalSettingsChange(fromRetry = false): Promise<void> {
    if (this.unloaded) return;
    // Each change Obsidian reports gets its own retry; only the retry's own read may not re-arm.
    if (!fromRetry) this.externalRetried = false;
    if (this.store.writingNow) {
      this.externalRecheck = true;
      return;
    }
    const generation = this.store.generation;
    // Two notifications close together: the later read is the newer file, so an earlier read
    // finishing after a later one has been applied must not put older settings back. Only a read
    // that produced something counts: a later one that failed (mid-rename) must not void a good one.
    const seq = ++this.externalSeq;
    let raw: string;
    try {
      raw = await this.app.vault.adapter.read(this.dataPath());
    } catch {
      this.retryExternalOnce();
      return;
    }
    if (this.unloaded || seq < this.externalApplied) return;
    const wasUnreadable = this.store.unreadable;
    const exportedFrom = this.settingsGeneration("whole vault", true);
    const outcome = this.store.adoptExternal(raw, generation);
    if (outcome === "invalid") {
      // Half-written: not a result, so it supersedes nothing (an older good read still counts).
      this.retryExternalOnce();
      return;
    }
    this.externalApplied = seq;
    this.externalRetried = false;
    if (outcome === "later") {
      this.externalRecheck = true;
      if (!this.store.writingNow) void this.onExternalSettingsChange(); // the write already settled
      return;
    }
    if (outcome === "ignored") return;
    if (outcome.notice) new Notice(outcome.notice, 15000);
    // The licence as the file has it, without a save: saving here would echo the change back.
    this.applyLicense();
    // A synced change to what the calendar is built from (a folder excluded, a new output path)
    // exports it, as a change made here does: the calendar file itself may not sync, and without
    // a note edit it stayed as the old settings left it. Not for the export record or view
    // toggles, or every device's export would make every other device export again.
    if (this.settingsGeneration("whole vault", true) !== exportedFrom && this.entitlements().autoExport) this.exportLane.schedule();
    this.invalidatePreview();
    this.renderStatusBar();
    // Keeps a field being typed in, its error, the licence draft and focus; see there.
    this.settingTab?.refreshAfterAdoption();
    if (wasUnreadable) {
      this.unreadableNotice?.hide();
      this.unreadableNotice = null;
      new Notice("Task Calendar Bridge can read its settings file again, so your settings are back.");
      // Recovered after startup: this session's release notes and guidance were skipped for it.
      if (this.layoutIsReady) this.runStartupGuidance();
    }
  }

  /**
   * A failed or half-written external read: one more look a second later, since no further
   * notification may come (a write-and-rename, a sync client's lock). One, not a poll: a file
   * that stays unreadable is left to the next change Obsidian reports.
   */
  private retryExternalOnce(): void {
    if (this.unloaded) return;
    // A later notification that also failed moves the pending retry to a second after it, so
    // the look comes after the latest incomplete write, not the first.
    if (this.externalRetry) {
      window.clearTimeout(this.externalRetry);
      this.externalRetry = 0;
    } else if (this.externalRetried) return;
    this.externalRetried = true;
    this.externalRetry = window.setTimeout(() => {
      this.externalRetry = 0;
      void this.onExternalSettingsChange(true);
    }, 1000);
  }

  /** Redraws the views. The preview is reused if nothing it reads has changed. */
  refreshCalendarViews(): void {
    if (this.unloaded) return;
    for (const leaf of this.app.workspace.getLeavesOfType(CALENDAR_VIEW_TYPE)) {
      // A deferred leaf (a background tab not yet shown) holds a placeholder, not the view.
      if (leaf.view instanceof TaskCalendarView) leaf.view.scheduleRefresh();
    }
  }

  /**
   * Every input is read BEFORE the walk, so one preview is one coherent configuration. Reading
   * the licence and the calendar options afterwards could pair tasks parsed under the old repeat
   * and reminder gates with the new options, and call the result "up to date".
   */
  private async computePreview(): Promise<CalendarPreview> {
    const rights = this.entitlements();
    const options = this.calendarOptions();
    const parseOptions = this.parseOptions();
    const today = localToday();
    const vaultName = this.app.vault.getName();
    const filter = this.folderFilter();
    const { tasks, skipped } = await this.collectVaultTasks(parseOptions, filter);
    return buildPreview({ tasks, skipped, rights, today, options, vaultName, now: new Date() });
  }

  /**
   * The preview, and what the file on disk says about it.
   *
   * The file is read AFTER the preview is ready, not before: an export finishing during the walk
   * then shows up as the file it wrote, which matches the preview. Any vault edit during the walk
   * invalidated the preview, and the refresh that edit scheduled draws the newer answer.
   */
  private async previewSnapshot(): Promise<PreviewSnapshot> {
    const preview = await this.preview.get();
    const path = normalizePath(this.settings.vaultOutputPath);
    const read = await this.readCalendarFile(path);
    const file: FileState = read.state === "present" ? (isCalendarCurrent(preview, read.contents) ? "current" : "stale") : read.state;
    return {
      preview,
      file,
      fileError: read.state === "unreadable" ? read.error : undefined,
      path,
      today: localToday(),
      busy: this.exportsRunning > 0 || (this.entitlements().autoExport && this.exportLane.isScheduled),
      lastExport: this.settings.lastExport,
    };
  }

  /** "Missing" only when the vault says so; a read that fails is reported as a failure. */
  private async readCalendarFile(
    path: string
  ): Promise<{ state: "present"; contents: string } | { state: "missing" } | { state: "unreadable"; error: string }> {
    let exists: boolean;
    try {
      exists = await this.app.vault.adapter.exists(path);
    } catch (error) {
      return { state: "unreadable", error: describeError(error) };
    }
    if (!exists) return { state: "missing" };
    try {
      return { state: "present", contents: await this.app.vault.adapter.read(path) };
    } catch (error) {
      return { state: "unreadable", error: describeError(error) };
    }
  }

  /** The export report, built from the preview: what the next export would leave out, now. */
  private showPreviewReport(): void {
    void this.preview.get().then((preview) => {
      const report: ExportReport = {
        scope: "whole vault",
        path: normalizePath(this.settings.vaultOutputPath),
        eventCount: preview.eventCount,
        totalFound: preview.totalFound,
        capped: preview.capped,
        duplicateIds: preview.duplicateIds,
        skipped: preview.sample,
        counts: preview.counts,
        freeLimit: FREE_TASK_LIMIT,
      };
      new ExportReportModal(this.app, report, "preview").open();
    }, (error) => {
      // Clicking "See why" used to do nothing at all when the walk failed.
      new Notice(`Task Calendar Bridge could not read your tasks: ${describeError(error)}`, 10000);
    });
  }

  private async openTask(item: PreviewItem, newLeaf: boolean | "tab" | "split" | "window"): Promise<void> {
    const opened = await openTaskSource(this.app, item.task.sourcePath, item.task.line, newLeaf);
    if (!opened) new Notice(`${item.task.sourcePath} is no longer in this vault.`);
  }

  private openSettings(): void {
    // Not in the public API, but stable for years and used widely; feature-detected so a change
    // degrades to a notice rather than an exception.
    const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    if (!setting) {
      new Notice("Open Settings → Task Calendar Bridge.");
      return;
    }
    setting.open();
    setting.openTabById(this.manifest.id);
  }

  // --- Explain ---------------------------------------------------------------

  private async explainEditorLine(editor: Editor, file: TFile): Promise<void> {
    await this.explainAt(file.path, editor.getValue(), editor.getCursor().line + 1);
  }

  private async explainItem(item: PreviewItem): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(item.task.sourcePath);
    if (!(file instanceof TFile)) {
      new Notice(`${item.task.sourcePath} is no longer in this vault.`);
      return;
    }
    await this.explainAt(file.path, await this.app.vault.cachedRead(file), item.task.line);
  }

  /**
   * Explains one line from text the caller supplies: the editor's live buffer when asked from
   * the editor, so an edit made a second ago is what gets explained, not the last saved copy.
   */
  private async explainAt(path: string, markdown: string, line: number): Promise<void> {
    const inVaultScope = this.shouldIncludeFile(path);
    let preview: CalendarPreview | null = null;
    if (inVaultScope) {
      try {
        preview = await this.preview.get();
      } catch {
        // Without the vault picture the verdict is about this line alone; still worth showing.
      }
    }
    const byLine = new Map<string, PreviewItem>();
    const byUid = new Map<string, PreviewItem[]>();
    for (const item of preview?.items ?? []) {
      if (item.task.sourcePath !== path) continue;
      byLine.set(String(item.task.line), item);
      byUid.set(item.uid, [...(byUid.get(item.uid) ?? []), item]);
    }
    // The line first, trusted only when it holds the same task; otherwise the task's identity,
    // when that is unambiguous. Unsaved lines above the task shift every line number.
    const stateOf = (taskLine: number, uid: string): PreviewItem["state"] | undefined => {
      const atLine = byLine.get(String(taskLine));
      if (atLine && atLine.uid === uid) return atLine.state;
      const sameId = byUid.get(uid) ?? [];
      return sameId.length === 1 ? sameId[0].state : undefined;
    };

    const explanation = explainLine({
      markdown,
      sourcePath: path,
      line,
      parseOptions: this.parseOptions(),
      explainOptions: {
        defaultDurationMinutes: this.settings.defaultDurationMinutes,
        allDayReminderTime: this.settings.allDayReminderTime,
        timeMode: this.settings.timeMode,
        timeZone: this.settings.timeZone,
        exportTags: this.settings.exportTags,
      },
      inVaultScope,
      vaultState: preview ? (_sourcePath, taskLine, uid) => stateOf(taskLine, uid) : undefined,
      freeLimit: FREE_TASK_LIMIT,
      today: localToday(),
    });
    new ExplainModal(this.app, explanation).open();
  }

  // --- Support -----------------------------------------------------------------

  async copyDiagnostics(): Promise<void> {
    const text = buildDiagnostics({
      pluginVersion: this.manifest.version,
      obsidianVersion: apiVersion,
      platform: Platform.isMobile ? (Platform.isIosApp ? "iOS" : Platform.isAndroidApp ? "Android" : "mobile") : Platform.isMacOS ? "macOS" : Platform.isWin ? "Windows" : Platform.isLinux ? "Linux" : "desktop",
      settings: this.settings,
      publishSupported: isPublishSupported(),
    });
    try {
      await navigator.clipboard.writeText(text);
      new Notice("Diagnostics copied. They hold settings and counts only: no task text, note names, or licence key.");
    } catch {
      new Notice(text, 0);
    }
  }

  private showStatusMenu(event: MouseEvent): void {
    const menu = new Menu();
    menu.addItem((item) => item.setTitle("Open task calendar").setIcon("calendar-days").onClick(() => void this.openCalendarView()));
    menu.addItem((item) => item.setTitle("Export the vault calendar").setIcon("refresh-cw").onClick(() => void this.exportVaultTasks(true)));
    menu.addItem((item) => item.setTitle("Show last export report").setIcon("list-checks").onClick(() => this.showLastReport()));
    menu.addItem((item) => item.setTitle("Copy calendar file path").setIcon("copy").onClick(() => void this.copyOutputPath()));
    menu.showAtMouseEvent(event);
  }

  async createSampleTaskNote(): Promise<void> {
    const basePath = "Task Calendar Bridge Sample.md";
    let path = basePath;
    let counter = 2;
    while (await this.app.vault.adapter.exists(path)) {
      path = `Task Calendar Bridge Sample ${counter}.md`;
      counter++;
    }
    const file = await this.app.vault.create(path, SAMPLE_TASK_NOTE);
    await this.app.workspace.getLeaf(true).openFile(file);
    new Notice(`Created ${path}`);
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

