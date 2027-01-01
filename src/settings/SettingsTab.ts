import { App, Notice, Plugin, PluginSettingTab, Setting } from "obsidian";
import {
  describeAge,
  FREE_TASK_LIMIT,
  isSameFile,
  isValidTimeZone,
  localToday,
  normalizeTime,
  validateOutputPath,
} from "../core";
import { sampleEventLines } from "../app/SampleEvent";
import { LicenseManager } from "../license/LicenseManager";
import { publishStatusText } from "../app/ExportPlan";
import { UNREADABLE_RECOVERY } from "../app/SettingsStore";
import { isAbsolutePath, isPublishSupported } from "../publish";
import {
  DEFAULT_SETTINGS,
  PURCHASE_URL,
  type PluginHost,
  type ProTextKey,
  type ProToggleKey,
  type WeekStart,
} from "./schema";

// The schema, the persisted record and the purchase URL live in ./schema. This file only
// draws the tab, and is typed against PluginHost rather than the plugin class — which is
// what stops the settings layer importing main.ts and closes the last import cycle.


/**
 * An inline error a user can actually perceive.
 *
 * Colour alone says nothing to a screen reader and is ambiguous with ordinary
 * description text for a colour-blind user, so the message is announced and
 * labelled in the text as well as coloured.
 */
function showFieldError(host: HTMLElement, message: string): HTMLElement {
  const el = host.createEl("p", { text: `Error: ${message}`, cls: "task-calendar-bridge-error" });
  el.setAttr("role", "alert");
  return el;
}


/** Marks a text field as holding a value the user typed and has not committed; see refreshAfterAdoption. */
function markUncommitted(input: HTMLInputElement, uncommitted: boolean): void {
  if (uncommitted) input.dataset.tcbUncommitted = "";
  else delete input.dataset.tcbUncommitted;
}

/** The licence field's placeholder, which also tells it apart; see refreshAfterAdoption. */
const LICENSE_PLACEHOLDER = "payload.signature";

/** What can hold focus in the tab; see refreshAfterAdoption. */
const FOCUSABLE = "input, textarea, select, button, a[href], [tabindex]:not([tabindex='-1'])";

/** A control's place: its setting's name, its index there (-1: the row), and its kind. */
type ControlPlace = { name: string; index: number; kind: string };

/** Tag and type: a text field and the button drawn in its place are not the same control. */
function controlKind(el: Element): string {
  // A button by its label too: after "Clear", the "Get Pro" button in its slot is a different
  // control, and the next Enter would open the purchase page.
  const label = el.tagName === "BUTTON" || el.tagName === "A" ? (el.getAttribute("aria-label") ?? el.textContent ?? "") : "";
  return `${el.tagName}:${el.getAttribute("type") ?? ""}:${label}`;
}

/** The element an event came from, in whichever window holds the tab (a pop-out has its own Node). */
function eventElement(event: Event): HTMLElement | null {
  const target = event.target as Node | null;
  return target && typeof target.instanceOf === "function" && target.instanceOf(HTMLElement) ? target : null;
}

/**
 * A control's place by identity, not position: the name of its setting and its index within
 * that setting. A redraw after an adoption can add or remove whole settings (a Pro toggle for
 * a Get Pro button, the time-zone field), so an index into the tab put focus, and the next
 * keystrokes, on a different setting.
 */
function controlPlace(root: HTMLElement, active: Element | null): ControlPlace | null {
  if (!active?.instanceOf(HTMLElement) || !root.contains(active)) return null;
  const item = active.closest(".setting-item");
  const name = item?.querySelector(".setting-item-name")?.textContent ?? "";
  if (!item || !name) return null;
  // -1: the row itself, which Obsidian's arrow-key navigation focuses.
  if (active === item) return { name, index: -1, kind: controlKind(active) };
  const index = Array.from(item.querySelectorAll(FOCUSABLE)).indexOf(active);
  return index === -1 ? null : { name, index, kind: controlKind(active) };
}

/**
 * The control at `place` after a redraw, or null when that setting is gone or now holds a
 * different kind of control there: a Pro field redrawn as "Clear" or "Get Pro" after the
 * licence lapsed would take the next keystroke (a space) as a click.
 */
function findControl(root: HTMLElement, place: ControlPlace): HTMLElement | null {
  for (const item of Array.from(root.querySelectorAll(".setting-item"))) {
    if (item.querySelector(".setting-item-name")?.textContent !== place.name) continue;
    const control = place.index === -1 ? item : item.querySelectorAll(FOCUSABLE)[place.index];
    return control?.instanceOf(HTMLElement) && controlKind(control) === place.kind ? control : null;
  }
  return null;
}

export class TaskCalendarBridgeSettingTab extends PluginSettingTab {
  plugin: PluginHost;
  private licenseDraft = "";
  /** A key rejected as the tab closed, put back in the field on the next visit; see display. */
  private closedDraft = "";
  /** The key the licence field was drawn with; an untouched field never re-activates. */
  private licenseDrawn = "";
  private licenseMessage = "";
  /**
   * A key that failed verification, kept on screen so it can be repaired.
   * Re-rendering the tab used to reset the field to the *stored* key — empty
   * for a first-time buyer — so the key someone had just pasted vanished under
   * an error telling them to try again, and Activate then did nothing at all.
   */
  private licenseRejected = "";
  /** Blur-committed fields, so closing the tab commits them too. */
  private pendingCommits: Array<() => void> = [];
  /** The live example of how a timed event is written. */
  private sampleEl: HTMLElement | null = null;

  constructor(app: App, plugin: Plugin & PluginHost) {
    super(app, plugin);
    this.plugin = plugin;
    // Which fields the user has typed in since they were drawn; see refreshAfterAdoption. Every
    // draw makes new inputs, so the mark goes with them.
    this.containerEl.addEventListener("input", (event) => {
      const target = eventElement(event);
      if (!target) return;
      target.dataset.tcbEdited = "";
      // A rejected value carried over an adoption, now edited into one its field accepted (no
      // error after its handler ran): no longer a draft, or the next adoption would carry the
      // old text over the setting in use. Blur-committed fields mark themselves.
      if (target.dataset.tcbCarried !== undefined && target.dataset.tcbBlurCommit === undefined) {
        const item = target.closest(".setting-item");
        if (!item?.querySelector(".task-calendar-bridge-error")) {
          delete target.dataset.tcbCarried;
          delete target.dataset.tcbUncommitted;
        }
      }
    });
    // Left, the edit is done: fields that apply as you type have applied it, and a later
    // adoption must show the adopted value, not this one (a rejected or uncommitted value is
    // carried by its own mark).
    this.containerEl.addEventListener("focusout", (event) => {
      const target = eventElement(event);
      if (!target) return;
      // Focus leaving the window (another app), not the field: the edit is not done, and the
      // field is still where typing resumes, a trailing space included.
      if (event.relatedTarget === null && !target.ownerDocument.hasFocus()) return;
      delete target.dataset.tcbEdited;
    });
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    this.pendingCommits = [];
    // The first draw since the tab opened (redraws while open keep it).
    if (this.openedAt === undefined) this.shownAt = Date.now();
    this.openedAt ??= this.plugin.settingsEditCount();
    // A key rejected as the tab closed comes back as a rejection, with its message: always
    // marked, never silently over the real key, until the field is edited or a key activated,
    // or a visit that showed it ends (see hide). Counted by visits shown, not draws: opening
    // the settings straight onto this tab draws it, hides it and draws it again within
    // milliseconds (verified live), and that hide() cleared a one-draw draft unseen. Dropped
    // once the stored licence has changed since (adopted from another device, say).
    if (this.closedDraft && this.plugin.settings.licenseKey !== this.closedOver) {
      this.closedDraft = "";
      // And the rejection it put in the field, which would otherwise sit over the new key.
      if (this.rejectionTold) {
        this.licenseRejected = "";
        this.licenseMessage = "";
        this.rejectionTold = false;
      }
    }
    if (this.closedDraft) {
      this.licenseRejected = this.closedDraft;
      this.licenseMessage = this.closedMessage;
      this.rejectionTold = true;
    }
    this.licenseDrawn = this.licenseRejected || this.plugin.settings.licenseKey;
    // A key being pasted when the tab redrew (an adoption): still in the field, still unverified.
    this.licenseDraft = this.carriedDraft || this.licenseDrawn;
    this.carriedDraft = "";

    this.renderLoadFailure(containerEl);
    this.renderLicense(containerEl);
    this.renderExport(containerEl);
    this.renderTime(containerEl);
    this.renderView(containerEl);
    this.renderPro(containerEl);
    this.renderHelp(containerEl);
    this.renderFeedback(containerEl);
    this.renderAbout(containerEl);
  }

  /**
   * Obsidian calls this after onExternalSettingsChange whenever data.json is newer than its
   * record of the plugin's last saveData, and the plugin writes through the adapter (saveData
   * hides failures), so it ran after every save of ours and rebuilt the tab under the user.
   * The hook redraws the tab itself when it really adopts an outside change.
   */
  update(): void {
    // Intentionally empty; see above.
  }

  /**
   * Another device's settings were adopted: redraw now, so no control shows the old value (an
   * "on" toggle for a setting another device turned off), keeping what the user is in the
   * middle of. Deferring the redraw until focus left the tab was tried and failed: focus sits on
   * a row or a toggle after almost any click, so the tab stayed stale, and the pointer and
   * focus bookkeeping it needed lost typed values and clicks.
   */
  refreshAfterAdoption(): void {
    this.redrawKeeping();
  }

  /**
   * Redraws the tab, keeping what the user is in the middle of (see refreshAfterAdoption): for
   * an adoption, and for the tab's own redraws (a dropdown that adds or removes a field, a
   * Clear button), which dropped a rejected path the user was still correcting.
   */
  private redrawKeeping(): void {
    const el = this.containerEl;
    if (!el.isConnected) return;
    const doc = el.ownerDocument;
    const active = doc.activeElement;
    const place = controlPlace(el, active);
    // Only a field with a caret: a toggle's hidden checkbox (focused by a click on its label) has
    // none, and setSelectionRange on it throws, aborting whatever ran the redraw.
    const caret =
      active?.instanceOf(HTMLInputElement) && active.selectionStart !== null ? [active.selectionStart, active.selectionEnd] : null;
    // What the user is in the middle of, which the redraw would otherwise drop: text typed in
    // this draw (exactly as typed, a trailing space included), a value a field rejected (shown
    // by its error, whichever kind of field it is), one not yet committed, and a licence key not
    // yet verified (carriedDraft; the licence field is its own case). A field merely focused is
    // not carried: its old value would be written back over the adopted one.
    const typed: Array<{ place: ControlPlace; value: string; errors: string[]; uncommitted: boolean }> = [];
    for (const input of Array.from(el.querySelectorAll<HTMLInputElement>("input[type=text], input:not([type])"))) {
      if (input.placeholder === LICENSE_PLACEHOLDER) continue;
      const errors = Array.from(input.closest(".setting-item")?.querySelectorAll(".task-calendar-bridge-error") ?? []).map((e) => e.textContent ?? "");
      const uncommitted = input.dataset.tcbUncommitted !== undefined;
      if (input.dataset.tcbEdited === undefined && errors.length === 0 && !uncommitted) continue;
      const at = controlPlace(el, input);
      if (at) typed.push({ place: at, value: input.value, errors, uncommitted });
    }
    if (this.licenseDraft !== this.licenseDrawn) this.carriedDraft = this.licenseDraft;
    this.display();
    for (const { place: at, value, errors, uncommitted } of typed) {
      const input = findControl(el, at);
      if (!input?.instanceOf(HTMLInputElement)) continue;
      input.value = value;
      input.dataset.tcbEdited = "";
      input.dataset.tcbCarried = "";
      // A rejected value keeps its error, and stays not applied. Its field's handler is not run
      // to show it again: against the adopted settings it may now pass, and it would be saved
      // with no action from the user. The copy goes at the next edit, or when a blur-committed
      // field checks the value itself; a field that checks as you type keeps it until edited.
      if (uncommitted || errors.length > 0) markUncommitted(input, true);
      // Being typed in and not rejected: applied again as typed, so the field and the setting
      // in use agree (fields that apply as you type; a blur-committed one only marks itself).
      else input.dispatchEvent(new Event("input"));
      const desc = input.closest(".setting-item")?.querySelector<HTMLElement>(".setting-item-description");
      for (const text of errors) {
        if (!desc) break;
        const copy = desc.createEl("p", { text, cls: "task-calendar-bridge-error" });
        copy.dataset.tcbErrorCopy = "";
        copy.setAttr("role", "alert");
        const drop = (): void => copy.remove();
        input.addEventListener("input", drop, { once: true });
      }
    }
    const target = place ? findControl(el, place) : null;
    target?.focus();
    if (caret && target?.instanceOf(HTMLInputElement) && target.selectionStart !== null) target.setSelectionRange(caret[0], caret[1]);
  }

  /** A licence key being pasted as the tab redrew; see display. */
  private carriedDraft = "";
  /** settingsEditCount when the tab opened; see flushSettings. */
  private openedAt: number | undefined = undefined;

  hide(): void {
    // A close-time rejection has had its visit once one has stayed on screen: a red error under
    // "Pro active" on every visit until a restart was a nag. (Not the hide() between the two
    // draws of opening straight onto this tab, a few milliseconds after the first.)
    if (this.closedDraft && this.rejectionTold && Date.now() - this.shownAt > 1500) {
      this.closedDraft = "";
      this.closedMessage = "";
    }
    // A key rejected as the user left (the blur before a click on another tab or the close
    // button): the error was on screen for a moment only. Told in a notice, and put back in the
    // field on the next visit.
    // Only if that rejected key is still what the field holds: one fixed (or cleared) since is
    // the draft's business below, and announcing both told a buyer "could not be verified" and
    // "Pro is active" at once.
    if (this.licenseRejected && !this.rejectionTold && this.licenseDraft.trim() === this.licenseRejected.trim()) {
      this.rejectedOnClose(this.licenseRejected);
    }
    // A stale "that key could not be verified" reappearing days later, on a tab
    // the user opened for something else, reads like a fresh failure.
    this.licenseMessage = "";
    this.licenseRejected = "";
    // Commit anything still sitting in a focused field, then flush. Closing the
    // settings modal detaches the input without a reliable blur, which is exactly
    // how someone finishes typing in one.
    for (const commit of this.pendingCommits) commit();
    this.pendingCommits = [];
    // A pasted key in a still-focused licence field: closing detaches it without a blur, and the
    // next draw replaced the draft with the stored key. Verified before it is stored, as ever.
    // The tab is gone, so a rejection is told in a notice; the stored licence is unchanged.
    if (this.licenseDraft.trim() !== this.licenseDrawn.trim()) {
      void this.activate(true).then(() => {
        if (this.licenseRejected) this.rejectedOnClose(this.licenseRejected);
        else if (this.licenseMessage) new Notice(this.licenseMessage, 12000);
        this.licenseRejected = "";
        this.licenseMessage = "";
        // Dealt with: that hide() must not verify and announce it a second time.
        this.licenseDraft = this.licenseDrawn;
      });
    }
    void this.plugin.flushSettings(this.openedAt);
    this.openedAt = undefined;
  }

  /**
   * Nothing in this tab can be saved while data.json is unreadable, so say so
   * before the user spends ten minutes configuring settings that will not stick.
   */
  private renderLoadFailure(containerEl: HTMLElement): void {
    if (!this.plugin.settingsUnreadable) return;
    const banner = containerEl.createDiv({ cls: "task-calendar-bridge-status" });
    showFieldError(
      banner,
      `Task Calendar Bridge could not read its settings file, so nothing here will be saved. Your license key and settings are still in ${this.plugin.dataPath()}. ${UNREADABLE_RECOVERY}`
    );
  }

  // --- License ---------------------------------------------------------------

  private renderLicense(containerEl: HTMLElement): void {
    new Setting(containerEl).setName("License").setHeading();

    // Verification runs on Activate, on Enter, and on blur — never on every
    // keystroke, which used to rebuild this whole tab and steal the caret.
    new Setting(containerEl)
      .setName("License key")
      .setDesc("Verified offline — no account or server. Paste your key and choose Activate.")
      .addText((text) => {
        text
          .setPlaceholder(LICENSE_PLACEHOLDER)
          .setValue(this.licenseDraft)
          .onChange((value) => {
            this.licenseDraft = value;
            this.closedDraft = "";
            // Clearing a rejected key is dismissing it, not asking to deactivate: no error on blur.
            if (!value.trim() && this.licenseRejected) {
              this.licenseRejected = "";
              this.licenseMessage = "";
              this.rejectionTold = false;
              this.licenseDrawn = "";
            }
          });
        text.inputEl.addEventListener("blur", () => void this.activate(true));
        text.inputEl.addEventListener("keydown", (event: KeyboardEvent) => {
          if (event.key === "Enter") void this.activate();
        });
      })
      .addButton((button) => button.setButtonText("Activate").setCta().onClick(() => void this.activate()));

    const status = containerEl.createDiv({ cls: "task-calendar-bridge-status" });
    if (this.plugin.settings.isPro) {
      const email = this.plugin.settings.licenseEmail;
      status.createEl("p", { text: `Pro active${email ? ` (${email})` : ""}. Thank you.` });
      new Setting(containerEl)
        .setName("Remove license")
        .setDesc("Deactivates Pro on this device. Keep a copy of your key first — it is not stored anywhere else.")
        .addButton((button) =>
          button.setButtonText("Remove").setWarning().onClick(() => {
            void (async () => {
              this.plugin.settings.licenseKey = "";
              this.licenseMessage = "";
              await this.plugin.refreshLicense();
              this.redrawIfShown();
            })();
          })
        );
    } else {
      status.createEl("p", {
        text: `Free: unlimited current-note export, plus the next ${FREE_TASK_LIMIT} upcoming tasks from the whole vault.`,
      });
      const link = status.createEl("a", { text: "Get Pro", href: PURCHASE_URL });
      link.setAttr("target", "_blank");
      link.setAttr("rel", "noopener");
    }
    if (this.licenseMessage) {
      showFieldError(status, this.licenseMessage);
    }
  }

  /**
   * A redraw, unless the tab has closed (drawing a closed tab set `openedAt` for no visit),
   * keeping what the user is in the middle of (see redrawKeeping). Every redraw from inside the
   * tab goes through here or redrawKeeping; display() itself is for Obsidian's own draws.
   */
  private redrawIfShown(): void {
    this.redrawKeeping();
  }

  /**
   * A key rejected with the tab closed or closing: told in a notice that says where the key is
   * (the settings are gone, so not "the field above"), and put back in the field, with its
   * error, on the next visit, to be repaired rather than pasted again. It is kept apart from
   * licenseRejected because hide() clears that. In memory only, so the notice says so.
   */
  private rejectedOnClose(key: string): void {
    const error = this.licenseError || "That key could not be verified.";
    this.closedDraft = key;
    this.closedOver = this.plugin.settings.licenseKey;
    this.closedMessage = `${error} Your existing license is unchanged — the key you pasted is still in the field above, so you can check it for a missing character or a line break.`;
    new Notice(
      `${error} Your existing license is unchanged. Until Obsidian restarts, the key you pasted will be back in the license field when you next open these settings, so you can check it for a missing character or a line break.`,
      15000
    );
  }

  /** The inline message drawn with closedDraft; see display. */
  private closedMessage = "";
  /** When this visit's first draw was; see hide. */
  private shownAt = 0;
  /** licenseRejected is a closedDraft already announced: closing again does not announce it again. */
  private rejectionTold = false;
  /** The stored key when closedDraft was rejected; see display. */
  private closedOver = "";

  /** Why the last key was rejected, without the "field above" advice; see rejectedOnClose. */
  private licenseError = "";

  /** `fromBlur`: focus merely moved; a click on Activate or Enter is a deliberate request. */
  private async activate(fromBlur = false): Promise<void> {
    const key = this.licenseDraft.trim();
    // Blur fires on any focus change, including clicking another setting, so an
    // unchanged field must do nothing at all — not re-render and steal focus. "Unchanged" is
    // against what the field was drawn with: a key adopted from another device since then must
    // not be replaced by the old one still sitting in the field.
    if (fromBlur && key === this.licenseDrawn.trim() && !this.licenseRejected) return;
    // Known bad already: re-verifying on every blur rebuilt the tab under the pointer, losing
    // the click that caused the blur, and reset the visit's clock (see hide).
    if (fromBlur && this.licenseRejected && key === this.licenseRejected.trim()) return;
    // An empty field is still answered when asked (Activate, Enter): the message below.
    if (key === this.plugin.settings.licenseKey && !this.licenseRejected && (fromBlur || key)) return;

    if (!key) {
      // Emptying the field and clicking away used to wipe the stored key —
      // the same irreversible loss the verify-before-store change fixed.
      // Removing a license is now a deliberate act.
      this.licenseRejected = "";
      this.licenseMessage = this.plugin.settings.licenseKey
        ? 'Your license is unchanged. Use "Remove license" if you really want to deactivate Pro here.'
        : "Paste your license key first, then choose Activate.";
      this.redrawIfShown();
      return;
    }

    // Verify before storing. Storing first meant one mistyped or line-wrapped
    // paste overwrote a working key, and the only copy of it was gone.
    const result = LicenseManager.verify(key);
    if (!result.valid) {
      this.licenseRejected = this.licenseDraft;
      this.licenseError = result.error ?? "";
      this.rejectionTold = false;
      this.licenseMessage = `${result.error ?? "That key could not be verified."} Your existing license is unchanged — the key you pasted is still in the field above, so you can check it for a missing character or a line break.`;
      this.redrawIfShown();
      return;
    }

    const wasPro = this.plugin.settings.isPro;
    this.closedDraft = "";
    this.plugin.settings.licenseKey = key;
    this.licenseRejected = "";
    this.licenseMessage = "";
    await this.plugin.refreshLicense();
    // Drawn with this key now: not a draft to carry over the redraw.
    this.licenseDrawn = key;
    this.licenseDraft = key;
    this.redrawIfShown();

    // The two features Pro is sold on — auto-export and publishing — default to
    // off and stayed off after purchase, with nothing on screen saying so. A
    // buyer edited notes for a week and found a stale calendar.
    if (!wasPro && this.plugin.settings.isPro && !this.plugin.settings.autoExport) {
      new Notice(
        "Pro is active. Two things are still off by default: turn on “Auto-export on note changes” to keep the calendar current, and set a publish folder if you want your calendar app to subscribe instead of re-importing.",
        12000
      );
    }
  }

  // --- Export ----------------------------------------------------------------

  private renderExport(containerEl: HTMLElement): void {
    new Setting(containerEl).setName("Export").setHeading();

    new Setting(containerEl)
      .setName("Calendar name")
      .setDesc("The calendar title embedded in the generated file.")
      .addText((text) =>
        text.setValue(this.plugin.settings.calendarName).onChange((value) => {
          this.plugin.settings.calendarName = value.trim() || DEFAULT_SETTINGS.calendarName;
          this.plugin.saveSettingsSoon();
        })
      );

    this.pathSetting(
      containerEl,
      "Full-vault output path",
      "Where the whole-vault calendar is written. Must end in .ics.",
      "vaultOutputPath"
    );
    this.pathSetting(
      containerEl,
      "Current-note output path",
      "A separate file, so exporting one note never overwrites the vault calendar.",
      "currentNoteOutputPath"
    );

    // Validated rather than coerced. `parseInt("1h")` is 1, so a plausible typo
    // silently turned every timed task into a one-minute event; and `2000` was
    // silently replaced by 30 while the field still read 2000, so the tab
    // displayed one value and the exporter used another.
    this.validatedText(containerEl, {
      name: "Default timed-task duration",
      desc: "Minutes used when a task has a start time but no duration. Between 1 and 1440.",
      value: String(this.plugin.settings.defaultDurationMinutes),
      parse: (raw) => {
        const trimmed = raw.trim();
        if (!/^\d+$/.test(trimmed)) return { error: "Enter a whole number of minutes, for example 30." };
        const parsed = Number.parseInt(trimmed, 10);
        if (parsed < 1 || parsed > 1440) return { error: "Enter between 1 and 1440 minutes (24 hours)." };
        return { value: String(parsed) };
      },
      apply: (value) => {
        this.plugin.settings.defaultDurationMinutes = Number(value);
        this.renderSample();
      },
    });

    new Setting(containerEl)
      .setName("Export tags as categories")
      .setDesc("Turn #tags on a task into calendar categories you can colour and filter by.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.exportTags).onChange((value) => {
          this.plugin.settings.exportTags = value;
          void this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Link events back to their note")
      .setDesc(
        "Each event names the note and line it came from and carries a link that opens it. Turn this off to keep your vault's name and folder structure out of the file — worth doing if you publish the calendar to a URL."
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.linkToSource).onChange((value) => {
          this.plugin.settings.linkToSource = value;
          void this.plugin.saveSettings();
        })
      );

    const last = this.plugin.settings.lastExport;
    const info = containerEl.createDiv({ cls: "task-calendar-bridge-status" });
    if (!last) {
      info.createEl("p", { text: "Nothing exported yet. Run “Export vault tasks to ICS” from the command palette." });
    } else if (last.error) {
      showFieldError(info, `Last export failed: ${last.error}`);
    } else {
      // Only genuine losses are counted here. Counting every completed checkbox
      // in the vault as "skipped" made a healthy export read as a broken one:
      // 400 done tasks became "400 tasks skipped".
      const lost = last.counts?.lost ?? last.skippedCount;
      const age = describeAge(last.at);
      info.createEl("p", {
        text:
          `Last export${age ? ` ${age}` : ""}: ${last.eventCount} event${last.eventCount === 1 ? "" : "s"} to ${last.path} (${last.scope})` +
          (lost > 0 ? `, ${lost} task${lost === 1 ? "" : "s"} could not be exported.` : "."),
      });
      // A publish that fails on every silent auto-export leaves subscribers on a
      // stale calendar; without this the only signal was a one-off notice.
      // Only while publishing is on, as in the view: switched off, there is nothing to fix.
      if (last.publishError && this.plugin.settings.publishEnabled) {
        showFieldError(info, publishStatusText(last.publishError, this.plugin.settings.isPro, isPublishSupported()));
      }
    }
  }

  private pathSetting(containerEl: HTMLElement, name: string, desc: string, key: "vaultOutputPath" | "currentNoteOutputPath"): void {
    let errorEl: HTMLElement | null = null;
    const setting = new Setting(containerEl)
      .setName(name)
      .setDesc(desc)
      .addText((text) =>
        text.setValue(this.plugin.settings[key]).onChange((value) => {
          const check = validateOutputPath(value);
          errorEl?.remove();
          errorEl = null;
          const showError = (message: string): void => {
            errorEl = showFieldError(setting.descEl, message);
          };
          if (!check.ok) {
            showError(check.error ?? "Invalid path.");
            return;
          }
          // Pointing both scopes at one file recreates the 1.0.x defect where a
          // current-note export silently replaced the whole-vault calendar.
          // Compared the way the export does — case-insensitively, as Windows
          // and macOS do — because a case-only difference used to pass here and
          // then abort every single export with no warning at the point of entry.
          const other = key === "vaultOutputPath" ? this.plugin.settings.currentNoteOutputPath : this.plugin.settings.vaultOutputPath;
          if (isSameFile(check.path, other)) {
            showError("The two output paths must be different files. On Windows and macOS that includes differing only in capitalisation.");
            return;
          }
          this.plugin.settings[key] = check.path;
          this.plugin.saveSettingsSoon();
        })
      );
  }

  // --- Time ------------------------------------------------------------------

  private renderTime(containerEl: HTMLElement): void {
    new Setting(containerEl).setName("Time handling").setHeading();

    new Setting(containerEl)
      .setName("Timed events")
      .setDesc(
        "Local wall time keeps 14:15 showing as 14:15 on every device. Fixed time zone pins each event to a real instant, so it stays correct when you travel."
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOption("floating", "Local wall time")
          .addOption("zoned", "Fixed time zone")
          .setValue(this.plugin.settings.timeMode)
          .onChange((value) => {
            this.plugin.settings.timeMode = value === "zoned" ? "zoned" : "floating";
            if (this.plugin.settings.timeMode === "zoned" && !this.plugin.settings.timeZone) {
              this.plugin.settings.timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
            }
            void this.plugin.saveSettings();
            this.redrawKeeping();
          })
      );

    if (this.plugin.settings.timeMode === "zoned") {
      let zoneError: HTMLElement | null = null;
      const setting = new Setting(containerEl)
        .setName("Time zone")
        .setDesc("An IANA name such as Europe/Madrid or America/New_York.")
        .addText((text) =>
          text
            .setPlaceholder(Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC")
            .setValue(this.plugin.settings.timeZone)
            .onChange((value) => {
              zoneError?.remove();
              zoneError = null;
              const zone = value.trim();
              if (!isValidTimeZone(zone)) {
                zoneError = showFieldError(setting.descEl, "Not a time zone this device recognises.");
                return;
              }
              this.plugin.settings.timeZone = zone;
              this.plugin.saveSettingsSoon();
              this.renderSample();
            })
        );
    }

    // What the choice above actually produces, from the real exporter.
    const sample = new Setting(containerEl)
      .setName("Example")
      .setDesc("A task at 09:00 tomorrow is written to the calendar file as:");
    this.sampleEl = sample.descEl.createEl("pre", { cls: "task-calendar-bridge-sample" });
    this.renderSample();

    this.validatedText(containerEl, {
      name: "All-day reminder time",
      desc: "When an alarm on an all-day task fires. Without this, alarms land at 23:30 the night before.",
      value: this.plugin.settings.allDayReminderTime,
      placeholder: "09:00",
      parse: (raw) => {
        const normalized = normalizeTime(raw);
        // An unreadable value used to be swallowed with no message at all, so
        // the field showed one time and the alarms fired at another.
        if (!normalized) return { error: "Use a time like 09:00 or 7:30 pm." };
        return { value: normalized };
      },
      apply: (value) => {
        this.plugin.settings.allDayReminderTime = value;
      },
    });
  }

  private renderSample(): void {
    if (!this.sampleEl) return;
    const s = this.plugin.settings;
    const lines = sampleEventLines(
      {
        calendarName: s.calendarName,
        defaultDurationMinutes: s.defaultDurationMinutes,
        timeMode: s.timeMode,
        timeZone: s.timeZone,
        allDayReminderTime: s.allDayReminderTime,
        exportTags: s.exportTags,
        linkToSource: s.linkToSource,
      },
      localToday(),
      new Date()
    );
    this.sampleEl.setText(lines.join("\n"));
  }

  // --- Calendar view -----------------------------------------------------------

  private renderView(containerEl: HTMLElement): void {
    new Setting(containerEl).setName("Calendar view").setHeading();

    new Setting(containerEl)
      .setName("Task calendar")
      .setDesc("A month grid and agenda of exactly what the calendar file holds, and whether the file is up to date.")
      .addButton((button) => button.setButtonText("Open").onClick(() => void this.plugin.openCalendarView()));

    new Setting(containerEl)
      .setName("Week starts on")
      .setDesc("The language default follows Obsidian's language setting.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("locale", "Language default")
          .addOption("monday", "Monday")
          .addOption("sunday", "Sunday")
          .setValue(this.plugin.settings.weekStart)
          .onChange((value) => {
            this.plugin.settings.weekStart = (["locale", "monday", "sunday"].includes(value) ? value : "locale") as WeekStart;
            void this.plugin.saveViewSettings();
          })
      );

    new Setting(containerEl)
      .setName("Show week numbers")
      .setDesc("ISO week numbers beside each row.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.showWeekNumbers).onChange((value) => {
          this.plugin.settings.showWeekNumbers = value;
          void this.plugin.saveViewSettings();
        })
      );

    new Setting(containerEl)
      .setName("Show tasks past the free limit")
      .setDesc(`Also draw dated tasks the calendar file leaves out, faded — on the free tier, the ones past the next ${FREE_TASK_LIMIT}.`)
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.previewShowCapped).onChange((value) => {
          this.plugin.settings.previewShowCapped = value;
          void this.plugin.saveViewSettings();
        })
      );
  }

  /**
   * A text setting that reports what it rejected and writes back what it
   * accepted, so the value on screen is always the value in use.
   *
   * Validation runs on blur, not on every keystroke: mid-typing, "3" on the way
   * to "30" is not an error worth shouting about.
   */
  private validatedText(
    containerEl: HTMLElement,
    options: {
      name: string;
      desc: string;
      value: string;
      placeholder?: string;
      parse: (raw: string) => { value: string } | { error: string };
      apply: (value: string) => void;
    }
  ): void {
    let errorEl: HTMLElement | null = null;
    const setting = new Setting(containerEl)
      .setName(options.name)
      .setDesc(options.desc)
      .addText((text) => {
        if (options.placeholder) text.setPlaceholder(options.placeholder);
        text.setValue(options.value);
        // What the field was drawn with. A commit of an untouched field does nothing: closing the
        // tab ran every commit, and one holding a value drawn before another device's change was
        // adopted (or before a recovered settings file was read) wrote the stale value back. It
        // also wrote data.json and rebuilt the preview twice on every close.
        let drawn = options.value;
        const commit = (): void => {
          const copies = setting.descEl.querySelectorAll("[data-tcb-error-copy]");
          if (text.getValue() === drawn && errorEl === null && copies.length === 0) return;
          // An error carried across a redraw is replaced by this field's own check of the value.
          copies.forEach((copy) => copy.remove());
          errorEl?.remove();
          errorEl = null;
          const result = options.parse(text.getValue());
          if ("error" in result) {
            errorEl = showFieldError(setting.descEl, result.error);
            return;
          }
          text.setValue(result.value);
          markUncommitted(text.inputEl, false);
          // Committed (Enter, with focus still here): no longer a draft to carry over an adoption.
          delete text.inputEl.dataset.tcbEdited;
          drawn = result.value;
          options.apply(result.value);
          void this.plugin.saveSettings();
        };
        text.inputEl.dataset.tcbBlurCommit = "";
        text.inputEl.addEventListener("input", () => markUncommitted(text.inputEl, text.getValue() !== drawn));
        text.inputEl.addEventListener("blur", commit);
        text.inputEl.addEventListener("keydown", (event: KeyboardEvent) => {
          if (event.key === "Enter") commit();
        });
        // Also on close. Closing the settings modal detaches the input without a
        // reliable blur, which is exactly how someone finishes typing in a field.
        this.pendingCommits.push(commit);
      });
  }

  // --- Pro -------------------------------------------------------------------

  private renderPro(containerEl: HTMLElement): void {
    new Setting(containerEl).setName("Pro automation").setHeading();

    this.proToggle(containerEl, "Full-vault export without the cap", `Free exports the next ${FREE_TASK_LIMIT} upcoming tasks; Pro exports every dated task.`, null);
    this.proToggle(containerEl, "Auto-export on note changes", "Regenerate the vault calendar whenever a note changes.", "autoExport");
    this.proToggle(containerEl, "Repeating tasks", "Turn a 🔁 repeat rule into a real recurring calendar event.", "includeRecurrence");
    this.proToggle(containerEl, "Reminder alarms", "Use reminder values as calendar alarms.", "includeReminders");
    this.proToggle(containerEl, "Include completed tasks", "Export finished tasks so your calendar shows what you actually did.", "includeCompleted");

    this.proText(containerEl, "Include folders", "Comma-separated folders. Blank means the whole vault.", "includeFolders", "Projects, Work");
    this.proText(containerEl, "Exclude folders", "Comma-separated folders to skip.", "excludeFolders", "Archive, Templates");

    new Setting(containerEl).setName("Live calendar publishing").setHeading();

    // Pro lapsed with publishing still on: the toggle below is locked, so without this the only
    // advice ("turn it off") pointed at a switch that was not there, on every device.
    if (!this.plugin.settings.isPro && this.plugin.settings.publishEnabled) {
      new Setting(containerEl)
        .setName("Publishing is still switched on")
        .setDesc("Pro is no longer active, so the published copy has stopped updating. Turn it off to clear the warning, or reactivate Pro.")
        .addButton((button) =>
          button.setButtonText("Turn off publishing").onClick(async () => {
            this.plugin.settings.publishEnabled = false;
            // The recorded "stopped" warning pointed at this button; with publishing off it is
            // no longer true, and it stayed in the status block and diagnostics until the next export.
            const last = this.plugin.settings.lastExport;
            if (last?.publishError) this.plugin.settings.lastExport = { ...last, publishError: undefined };
            await this.plugin.saveSettings();
            this.redrawKeeping();
          })
        );
    }

    // Writing outside the vault needs Node's fs, which mobile does not have.
    // Offering a working-looking toggle there meant the only way to find out was
    // an export failing with "publishing only works on desktop".
    if (!isPublishSupported()) {
      new Setting(containerEl)
        .setName("Publish outside the vault")
        .setDesc("Available on desktop only — this device cannot write outside the vault.")
        .setDisabled(true);
      return;
    }

    this.proToggle(
      containerEl,
      "Publish outside the vault",
      "Also write the calendar to a folder your cloud drive syncs, so your calendar app can subscribe to it instead of you re-importing by hand.",
      "publishEnabled"
    );
    this.proText(
      containerEl,
      "Publish folder",
      "An absolute folder path, for example a Dropbox or OneDrive folder.",
      "publishPath",
      "/Users/you/Dropbox/calendar",
      (raw) => {
        const value = raw.trim();
        if (!value) return undefined;
        // The same rule the writer applies, checked as it is typed rather than
        // at the next export — which, with auto-export on, showed no notice at
        // all and left publishing silently dead for days.
        if (!isAbsolutePath(value)) {
          return "Use the full path, for example /Users/you/Dropbox/calendar or C:\\Users\\you\\Dropbox\\calendar.";
        }
        return undefined;
      }
    );

    if (this.plugin.settings.isPro && this.plugin.settings.publishEnabled && !this.plugin.settings.publishPath.trim()) {
      showFieldError(containerEl, "Publishing is on but no folder is set, so nothing is being published.");
    }
  }

  private proToggle(containerEl: HTMLElement, name: string, desc: string, key: ProToggleKey | null): void {
    const setting = new Setting(containerEl).setName(name).setDesc(desc);
    if (!this.plugin.settings.isPro) {
      this.lock(setting, name);
      return;
    }
    if (!key) {
      setting.addExtraButton((button) => button.setIcon("check").setTooltip("Included in Pro").setDisabled(true));
      return;
    }
    setting.addToggle((toggle) =>
      toggle.setValue(Boolean(this.plugin.settings[key])).onChange((value) => {
        this.plugin.settings[key] = value;
        void this.plugin.saveSettings();
      })
    );
  }

  private proText(
    containerEl: HTMLElement,
    name: string,
    desc: string,
    key: ProTextKey,
    placeholder: string,
    validate?: (value: string) => string | undefined
  ): void {
    const setting = new Setting(containerEl).setName(name).setDesc(desc);
    if (!this.plugin.settings.isPro) {
      // Exclusions keep applying without a licence (losing Pro must never widen the output),
      // so one set while Pro was active has to stay visible, and clearable, once it lapses.
      const stillApplied = key === "excludeFolders" ? this.plugin.settings.excludeFolders.trim() : "";
      if (stillApplied) {
        setting.setDesc(`Still applied: ${stillApplied}. These folders stay out of the calendar until you clear them.`);
        setting.addButton((button) =>
          button.setButtonText("Clear").onClick(async () => {
            this.plugin.settings.excludeFolders = "";
            await this.plugin.saveSettings();
            this.redrawKeeping();
          })
        );
      }
      this.lock(setting, name);
      return;
    }
    let errorEl: HTMLElement | null = null;
    setting.addText((text) =>
      text.setPlaceholder(placeholder).setValue(this.plugin.settings[key]).onChange((value) => {
        errorEl?.remove();
        errorEl = null;
        const trimmed = value.trim();
        const error = validate?.(trimmed);
        if (error) {
          errorEl = showFieldError(setting.descEl, error);
          markUncommitted(text.inputEl, true); // rejected: not applied, kept across a redraw
          return;
        }
        markUncommitted(text.inputEl, false);
        this.plugin.settings[key] = trimmed;
        this.plugin.saveSettingsSoon();
      })
    );
  }

  /**
   * A locked row is a sales surface, not a dead row: give it a way to buy.
   *
   * The badge is a real element rather than CSS generated content, and each
   * button says what it unlocks — eight buttons whose entire accessible name was
   * the identical string "Get Pro" told a screen-reader user nothing.
   */
  private lock(setting: Setting, name: string): void {
    setting.settingEl.addClass("task-calendar-bridge-locked");
    setting.nameEl.createSpan({ text: "Pro", cls: "task-calendar-bridge-badge" });
    setting.addButton((button) => {
      button
        .setButtonText("Get Pro")
        .setTooltip("Unlock with a one-time license")
        .onClick(() => window.open(PURCHASE_URL, "_blank"));
      button.buttonEl.setAttr("aria-label", `Get Pro to unlock ${name.toLowerCase()}`);
    });
  }

  // --- Help ------------------------------------------------------------------

  private renderHelp(containerEl: HTMLElement): void {
    new Setting(containerEl).setName("Help").setHeading();

    new Setting(containerEl)
      .setName("Calendar setup guide")
      .setDesc("How to import or subscribe in Google Calendar, Apple Calendar, Outlook, and TickTick.")
      .addButton((button) => button.setButtonText("Open guide").onClick(() => this.plugin.openImportGuide()));

    new Setting(containerEl)
      .setName("Sample task note")
      .setDesc("Create a note showing every supported task syntax.")
      .addButton((button) => button.setButtonText("Create sample").onClick(() => void this.plugin.createSampleTaskNote()));

    new Setting(containerEl)
      .setName("Last export report")
      .setDesc("See what was exported and why anything was skipped.")
      .addButton((button) => button.setButtonText("Show report").onClick(() => this.plugin.showLastReport()));
  }

  // --- Feedback --------------------------------------------------------------

  private renderFeedback(containerEl: HTMLElement): void {
    new Setting(containerEl).setName("Feedback").setHeading();

    new Setting(containerEl)
      .setName("Bugs and feature requests")
      .setDesc("Issues and ideas are tracked on GitHub. Opens in your browser.")
      .addButton((button) =>
        button.setButtonText("Report a bug").onClick(() => {
          window.open("https://github.com/israerusan/obsidian-task-calendar-bridge/issues/new?labels=bug");
        })
      )
      .addButton((button) =>
        button.setButtonText("Request a feature").onClick(() => {
          window.open("https://github.com/israerusan/obsidian-task-calendar-bridge/issues/new?labels=enhancement");
        })
      );

    new Setting(containerEl)
      .setName("Diagnostics")
      .setDesc("Copies your settings and export counts for a bug report. No task text, note names, vault name, or licence key.")
      .addButton((button) => button.setButtonText("Copy diagnostics").onClick(() => void this.plugin.copyDiagnostics()));
  }

  // --- About -----------------------------------------------------------------

  private renderAbout(containerEl: HTMLElement): void {
    new Setting(containerEl).setName("About").setHeading();

    new Setting(containerEl)
      .setName(`What's new in ${this.plugin.manifest.version}`)
      .setDesc("The highlights of this release.")
      .addButton((button) => button.setButtonText("Show").onClick(() => this.plugin.showWhatsNew()));

    new Setting(containerEl)
      .setName("Show release notes after updates")
      .setDesc("Once per update, never on a fresh install.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.showReleaseNotes).onChange((value) => {
          this.plugin.settings.showReleaseNotes = value;
          void this.plugin.saveSettings();
        })
      );
  }
}
