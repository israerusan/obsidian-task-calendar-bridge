import { normalizeVaultPath, validateOutputPath } from "../core";
import { DEFAULT_SETTINGS, type TaskCalendarBridgeSettings } from "../settings/schema";
import type { TaskLane } from "./TaskLane";

/**
 * Loading and saving data.json, and refusing to do either when that would lose something.
 *
 * The dangerous case is narrow and was invisible: `loadData()` returns null both for "there is
 * no data.json yet" and for "data.json is there but could not be read or parsed" — a force-quit
 * mid-write, a cloud-sync conflict, a file the OS still has open. Treating the second as a first
 * run made the plugin write its defaults straight over the top, taking with it the only copy of
 * the Pro key the user paid for.
 *
 * So when the file exists and could not be read, this store refuses to write anything at all,
 * for the rest of the session.
 */

export interface DataStore {
  /** Null for both "missing" and "unreadable" — which is the whole problem. */
  load(): Promise<unknown>;
  save(settings: TaskCalendarBridgeSettings): Promise<void>;
  /** Where data.json lives. Built from the vault's config dir, which users can rename. */
  path(): string;
  exists(path: string): Promise<boolean>;
}

export interface LoadOutcome {
  /** True when data.json exists but could not be read. Nothing may be saved. */
  unreadable: boolean;
  /** A message to show the user, if there is something they need to do. */
  notice?: string;
}

/** How an unreadable settings file comes back, said the same way in the notice and the settings tab. */
export const UNREADABLE_RECOVERY =
  "Nothing will be saved until that file can be read: it is picked up by itself once it changes (restore or fix it), or when Obsidian restarts.";

/** A deep copy, as JSON sees it. */
function snapshot(value: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

/** What adoptExternal did: deferred, nothing to take, or taken (with a migration notice). */
export type AdoptOutcome = "later" | "ignored" | "invalid" | { notice: string | undefined };

export class SettingsStore {
  settings: TaskCalendarBridgeSettings = { ...DEFAULT_SETTINGS };
  unreadable = false;

  constructor(
    private readonly data: DataStore,
    private readonly lane: TaskLane,
    private readonly alive: () => boolean
  ) {}

  async load(): Promise<LoadOutcome> {
    const loaded = await this.data.load();

    if (loaded === null && (await this.dataFileExists())) {
      this.unreadable = true;
      this.settings = { ...DEFAULT_SETTINGS };
      return {
        unreadable: true,
        notice:
          `Task Calendar Bridge could not read its settings file, so it has not changed anything. ` +
          `Your license key and settings are still in ${this.data.path()}. ${UNREADABLE_RECOVERY}`,
      };
    }

    const record = loaded !== null && typeof loaded === "object" ? (loaded as Record<string, unknown>) : {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, record);
    this.tidy();

    const notice = this.migrateFrom104(record);
    this.base = snapshot(this.settings);
    return { unreadable: false, notice };
  }

  /** The coercions every loaded record gets, from disk at startup or from another device. */
  private tidy(): void {
    if (!Array.isArray(this.settings.ownedPaths)) this.settings.ownedPaths = [];
    // The checkout link is a constant now; a persisted copy would outrank it forever and freeze
    // every install on the URL it first shipped with.
    delete (this.settings as unknown as Record<string, unknown>).purchaseUrl;
  }

  /**
   * data.json as another device (or a sync client) left it, mid-session. True when it was
   * adopted. Without this a running device kept its stale copy and wrote it back on the next
   * save: a phone's export erased the publish failure the desktop had just recorded, and any
   * setting changed elsewhere reverted.
   *
   * A three-way merge, by top-level key, against `base` (the file as this device last read or
   * wrote it): a key this device has changed since, and not yet written, keeps its local value;
   * every other key takes the file's. So an edit still waiting on its debounce survives, and
   * the scheduled write then carries both. (Deferring instead did not work: the pending write
   * overwrote the outside change before it could be re-read.)
   *
   * Ignored when it is our own last write (Obsidian reports those too) or doesn't parse
   * (half-synced). Deferred (`"later"`) while a write is in progress, or when one started after
   * `generation` was read: those bytes may be older than it. The caller re-reads then (onIdle).
   */
  adoptExternal(raw: string, generation: number): AdoptOutcome {
    if (this.writing > 0 || generation !== this.generation) return "later";
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return "invalid";
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return "invalid";
    const record = parsed as Record<string, unknown>;
    const wasUnreadable = this.unreadable;
    const incoming: Record<string, unknown> = Object.assign({}, DEFAULT_SETTINGS, record);
    // The file as this device will hold it, legacy keys and the persisted checkout link
    // dropped: the merge base. The raw record left `settings` differing from `base` after
    // adopting a 1.1.x device's file, so every untouched close of the tab wrote data.json again.
    const theirs: Record<string, unknown> = Object.assign({}, incoming);
    delete theirs.purchaseUrl;
    if (!Array.isArray(theirs.ownedPaths)) theirs.ownedPaths = [];
    if (!wasUnreadable) {
      delete theirs.outputPath;
      delete theirs.maxFreeTasks;
    }
    if (!wasUnreadable) {
      if (JSON.stringify(snapshot(theirs)) === JSON.stringify(this.base)) return "ignored";
      const mine = this.settings as unknown as Record<string, unknown>;
      for (const key of new Set([...Object.keys(mine), ...Object.keys(this.base)])) {
        if (JSON.stringify(mine[key]) !== JSON.stringify(this.base[key])) incoming[key] = mine[key];
      }
      // Another device still on 1.0.x saved its legacy keys. They are dropped, not migrated: the
      // migration is for a first load, and re-running it mid-session reset paths the user had
      // since changed, with a "re-import your calendar" notice on every save that device made.
      delete incoming.outputPath;
      delete incoming.maxFreeTasks;
    }
    this.unreadable = false;
    this.base = snapshot(theirs);
    this.settings = incoming as unknown as TaskCalendarBridgeSettings;
    this.tidy();
    // Unreadable at startup and restored now: this is its first load, so a 1.0.x file migrates.
    return { notice: wasUnreadable ? this.migrateFrom104(record) : undefined };
  }

  /** The file as this device last read or wrote it: the merge base for adoptExternal. */
  private base: Record<string, unknown> = {};

  /** A write of ours is being written (or queued behind one): its bytes are not on disk yet. */
  get writingNow(): boolean {
    return this.writing > 0;
  }

  /** Bumped as each write of ours starts; see adoptExternal. */
  get generation(): number {
    return this.writes;
  }

  /** Called when the last pending write of ours has settled. */
  onIdle: (() => void) | undefined = undefined;

  private writing = 0;
  private writes = 0;

  /**
   * A write finished. The deferred re-read runs as soon as nothing is being written, even with
   * another write scheduled: the merge keeps that write's pending keys, and waiting for it let
   * it overwrite the outside change before anyone had read it.
   */
  private settled(): void {
    this.writing--;
    if (this.writing === 0) this.onIdle?.();
  }

  private async dataFileExists(): Promise<boolean> {
    try {
      return await this.data.exists(this.data.path());
    } catch {
      // Cannot tell. Assume it is there: refusing to save is recoverable, and overwriting a
      // license key is not.
      return true;
    }
  }

  /**
   * 1.0.x kept a single `outputPath` that both export scopes wrote to.
   *
   * Runs exactly once: the legacy keys are consumed and deleted. Leaving them in data.json
   * re-applied the migration on every load, so the output path became impossible to change.
   */
  private migrateFrom104(loaded: Record<string, unknown>): string | undefined {
    if (!("outputPath" in loaded) && !("maxFreeTasks" in loaded)) return undefined;

    const legacyPath = loaded.outputPath;
    let movedFrom: string | undefined;
    if (typeof legacyPath === "string" && legacyPath) {
      const check = validateOutputPath(legacyPath);
      if (check.ok) {
        // Keep it as the vault calendar so an existing user's imported feed does not move, and
        // put the current-note file beside it rather than at the new default.
        this.settings.vaultOutputPath = check.path;
        this.settings.currentNoteOutputPath = check.path.replace(/\.ics$/i, "-current-note.ics");
        this.settings.ownedPaths = [...new Set([...this.settings.ownedPaths, normalizeVaultPath(check.path)])];
      } else {
        // A 1.0.x path the new validation rejects cannot be kept, and moving a user's output
        // silently is exactly what this migration exists to avoid.
        movedFrom = legacyPath;
      }
    }

    const settings = this.settings as unknown as Record<string, unknown>;
    delete settings.outputPath;
    delete settings.maxFreeTasks;

    const moved = movedFrom
      ? ` Your old path "${movedFrom}" is no longer allowed (a calendar file must end in .ics), so the default is used instead.`
      : "";
    return (
      `Task Calendar Bridge now writes two files: ${this.settings.vaultOutputPath} for the whole vault and ` +
      `${this.settings.currentNoteOutputPath} for the current note.${moved} Event identity also changed — delete the calendar ` +
      `you imported before, then import the new file once. Importing on top of the old one duplicates every event.`
    );
  }

  /** Writes now, in order behind anything already queued. */
  async save(): Promise<void> {
    if (!this.canWrite()) return;
    this.writing++; // queued counts: the file about to be written is ours
    try {
      await this.lane.enqueue(() => this.write());
    } finally {
      this.settled();
    }
  }

  /** Writes shortly. For values edited by typing, which used to write once per keystroke. */
  saveSoon(): void {
    if (!this.canWrite()) return;
    this.lane.schedule();
  }

  /**
   * Pushes a pending write through (the settings tab closing must not lose a typed value), if
   * anything is pending; true when it wrote.
   */
  async flush(): Promise<boolean> {
    // Nothing scheduled and nothing changed since the file was last read or written: closing
    // the settings tab wrote data.json anyway, and every synced device then re-read it.
    const pending = this.lane.isScheduled;
    this.lane.cancel();
    if (!pending && JSON.stringify(snapshot(this.settings)) === JSON.stringify(this.base)) return false;
    await this.save();
    return true;
  }

  /** The write itself. The lane owns the ordering. */
  async write(): Promise<void> {
    if (!this.canWrite()) return;
    this.writing++;
    this.writes++;
    // The merge base moves only once the bytes are on disk. Moved before a write that then
    // failed (EBUSY while a sync client held the file), the unsaved edit looked unchanged and the
    // next synced file reverted it: a just-activated licence key vanished.
    const written = snapshot(this.settings);
    try {
      await this.data.save(this.settings);
      this.base = written;
    } finally {
      this.settled();
    }
  }

  private canWrite(): boolean {
    return this.alive() && !this.unreadable;
  }
}
