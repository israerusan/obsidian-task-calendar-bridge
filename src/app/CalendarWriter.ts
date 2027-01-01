import { isOwnCalendar, matchesSignature } from "../core";
import type { ExternalStore, FileStore, Lifecycle } from "./ports";

/**
 * The single writer.
 *
 * Both destinations — the file in the vault and the copy outside it — obeyed the same rule,
 * written out twice in two different methods: *skip the write when the content is unchanged AND
 * the destination is still there*. The second half of that rule is not an optimisation. Without
 * it, deleting the calendar by hand never brought it back, because the plugin still believed the
 * file it had written was sitting where it left it.
 *
 * Owning both means the rule exists once, and the two ideas it is built from — content identity
 * and destination presence — are named rather than repeated.
 */

export interface PublishTarget {
  folder: string;
  fileName: string;
}

export interface WriteResult {
  /** False when the destination already held exactly this calendar, or it was not written (moved). */
  wrote: boolean;
  /** Not written because the path stopped being this calendar's target (see writeToVault). */
  moved?: boolean;
}

export interface PublishResult {
  path?: string;
  error?: string;
}

export class CalendarWriter {
  /** Content signature of what each vault path was last written with. */
  private readonly lastWritten = new Map<string, string>();
  /** Likewise for the copy outside the vault, keyed by destination as well as file. */
  private readonly lastPublished = new Map<string, { signature: string; path: string }>();

  constructor(
    private readonly vault: FileStore,
    private readonly external: ExternalStore,
    private readonly lifecycle: Lifecycle,
    /**
     * Paths this plugin has written. Recorded, not trusted: whether a file may be replaced is
     * decided by its contents (assertSafeTarget). The record survives as the "this vault has
     * used the plugin before" signal the welcome check reads.
     */
    private readonly ownedPaths: { has(path: string): boolean; add(path: string): void }
  ) {}

  /** Everything is dropped when the instance is gone; nothing is remembered across a reload. */
  forget(): void {
    this.lastWritten.clear();
    this.lastPublished.clear();
  }

  /**
   * `stillTarget`: whether `path` is still where this calendar belongs, re-checked with the
   * lifecycle after every await. The output path can move while the target checks run (to where
   * another calendar now goes), and a write after that replaced a file that is no longer this one's.
   */
  async writeToVault(path: string, ics: string, signature: string, stillTarget: () => boolean = () => true): Promise<WriteResult> {
    const alive = () => this.lifecycle.alive() && stillTarget();
    const skipped = (): WriteResult => (this.lifecycle.alive() ? { wrote: false, moved: true } : { wrote: false });
    if (!alive()) return skipped();
    const target = this.vault.normalize(path);
    await this.assertSafeTarget(target);
    // Re-checked after every await, as the Lifecycle port promises: the plugin can be disabled
    // while any of these reads is in flight, and a write after that lands in a vault whose new
    // instance may already have written its own calendar.
    if (!alive()) return skipped();

    // "Still there" means still holding this calendar, not merely still existing. A file a sync
    // client rewrote, another device exported over, or someone edited by hand is not current,
    // and skipping the write left the calendar view saying "out of date" with no way to fix it.
    if (await this.isCurrent(this.lastWritten.get(target), signature, () => this.holds(target, signature))) {
      // "Already current" only if the path is still this calendar's: the read is an await too.
      return alive() ? { wrote: false } : skipped();
    }
    if (!alive()) return skipped();

    await this.ensureParentFolder(target, alive);
    if (!alive()) return skipped();
    await this.vault.write(target, ics);
    this.lastWritten.set(target, signature);
    if (!this.ownedPaths.has(target)) this.ownedPaths.add(target);
    return { wrote: true };
  }

  /** The full path published, or undefined when the instance died before it could write. */
  async publish(target: PublishTarget, ics: string, signature: string): Promise<string | undefined> {
    if (!target.folder.trim()) throw new Error("Publishing is on but no publish folder is set.");
    if (!this.external.available()) throw new Error("Publishing outside the vault only works on desktop.");

    // Keyed on the destination as well as the file, so changing the publish folder republishes
    // rather than being mistaken for "already up to date".
    const key = `${target.folder.trim()} :: ${target.fileName}`;
    const known = this.lastPublished.get(key);
    // "Still there" means still holding this calendar, exactly as for the vault file. A second
    // desktop publishing the same vault to the same synced folder — or exporting before its notes
    // finished syncing — overwrites the copy, and checking only that the file existed left the
    // feed everyone subscribes to stale until the tasks happened to change again.
    if (known && (await this.isCurrent(known.signature, signature, () => this.holdsPublished(known.path, signature)))) {
      return known.path;
    }
    if (!this.lifecycle.alive()) return undefined;

    // The liveness check travels into the adapter, which awaits mkdir, the temp write and the
    // rename in turn — checking only here left all three to run for a disabled instance.
    const written = await this.external.write(target.folder, target.fileName, ics, () => this.lifecycle.alive());
    if (written === undefined) return undefined;
    this.lastPublished.set(key, { signature, path: written });
    return written;
  }

  /**
   * The rule, once: the content is unchanged *and* the destination still holds it.
   *
   * Two exports of unchanged tasks differ only in DTSTAMP, so rewriting is pure churn — a vault
   * write, an mtime every sync client uploads, and a fresh download for everyone subscribed.
   * But "unchanged" alone is a memory of the past, not a fact about the present.
   */
  private async isCurrent(known: string | undefined, signature: string, stillThere: () => Promise<boolean>): Promise<boolean> {
    if (known !== signature) return false;
    return stillThere();
  }

  private async holds(target: string, signature: string): Promise<boolean> {
    try {
      if (!(await this.vault.exists(target))) return false;
      return matchesSignature(await this.vault.read(target), signature);
    } catch {
      // Cannot tell, so write: a redundant write costs nothing, a skipped one leaves it stale.
      return false;
    }
  }

  private async holdsPublished(fullPath: string, signature: string): Promise<boolean> {
    try {
      const contents = await this.external.read(fullPath);
      return contents !== undefined && matchesSignature(contents, signature);
    } catch {
      return false;
    }
  }

  /**
   * Refuse to overwrite a file this plugin did not create.
   *
   * Decided by what the file holds NOW, every time: having written to a path once (ownedPaths)
   * proves nothing about the file there today, which another app or an import may have replaced.
   * Our PRODID is the proof, and the same rule guards the published copy (isOwnCalendar).
   */
  private async assertSafeTarget(path: string): Promise<void> {
    if (!(await this.vault.exists(path))) return;
    try {
      if (isOwnCalendar(await this.vault.read(path))) return;
    } catch {
      // Unreadable means we cannot prove it is ours, so fall through and refuse.
    }

    throw new Error(`${path} already exists and was not created by this plugin. Choose another output path.`);
  }

  private async ensureParentFolder(path: string, alive: () => boolean = () => this.lifecycle.alive()): Promise<void> {
    const parts = path.split("/");
    parts.pop();
    if (parts.length === 0) return;

    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const exists = await this.vault.exists(current);
      // Each level is its own await: a plugin disabled mid-way, or a path that stopped being the
      // target, must not go on creating folders.
      if (!alive()) return;
      if (!exists) await this.vault.mkdir(current);
    }
  }
}
