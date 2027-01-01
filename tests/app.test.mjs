// The export pipeline, tested.
//
// src/app imports zero `obsidian`, so it bundles with the same esbuild recipe core does — no
// alias, no loader hook, no fake module. That is the whole point of where the seam was drawn:
// node_modules/obsidian ships types only, so anything that imports it is unreachable from a test.
import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const outfile = path.join(os.tmpdir(), `task-calendar-app-${Date.now()}.mjs`);

await build({
  entryPoints: [path.join(root, "src/app/index.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2018",
  outfile,
});

const app = await import(`file://${outfile.replace(/\\/g, "/")}`);
const { entitlements, precheckExport, selectForExport, buildCalendar, planPublish, planReport, publishCollision, summariseExport } = app;

const coreOut = path.join(os.tmpdir(), `task-calendar-app-core-${Date.now()}.mjs`);
await build({
  entryPoints: [path.join(root, "src/core/index.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2018",
  outfile: coreOut,
});
const { parseTasksFromMarkdown } = await import(`file://${coreOut.replace(/\\/g, "/")}`);

const FROZEN = new Date("2026-01-01T00:00:00Z");
const OPTIONS = {
  calendarName: "Obsidian Tasks",
  defaultDurationMinutes: 30,
  timeMode: "floating",
  timeZone: "",
  allDayReminderTime: "09:00",
  exportTags: true,
  linkToSource: true,
};

const settings = (over = {}) => ({
  isPro: false,
  autoExport: false,
  includeCompleted: false,
  includeReminders: true,
  includeRecurrence: true,
  publishEnabled: false,
  ...over,
});

// --- Entitlements: the 22 gate sites, as a truth table ------------------------

{
  // The free tier. Note includeReminders and includeRecurrence are stored TRUE by default, so
  // every one of these is load-bearing: drop a conjunct and a paid feature ships for free.
  const free = entitlements(settings());
  assert.equal(free.pro, false);
  assert.equal(free.taskLimit, 25, "the free tier is capped");
  assert.equal(free.includeReminders, false, "stored true, but not entitled");
  assert.equal(free.includeRecurrence, false, "stored true, but not entitled");
  assert.equal(free.autoExport, false);
  assert.equal(free.includeCompleted, false);
  assert.equal(free.useIncludeFolders, false);
  assert.equal(free.publish, false);

  // Pro, with everything the user could switch on.
  const pro = entitlements(settings({ isPro: true, autoExport: true, includeCompleted: true, publishEnabled: true }));
  assert.equal(pro.taskLimit, null, "Pro has no cap");
  assert.deepEqual(
    { autoExport: pro.autoExport, completed: pro.includeCompleted, reminders: pro.includeReminders, recurrence: pro.includeRecurrence, publish: pro.publish },
    { autoExport: true, completed: true, reminders: true, recurrence: true, publish: true }
  );

  // Pro with the toggles off: entitled, but not asked for.
  const quiet = entitlements(settings({ isPro: true, includeReminders: false, includeRecurrence: false }));
  assert.equal(quiet.includeReminders, false);
  assert.equal(quiet.includeRecurrence, false);
  assert.equal(quiet.useIncludeFolders, true, "the include list is a capability, not a toggle");

  // The one inverted gate: publishing switched on but no longer running. The copy other people
  // subscribed to is frozen, so this has to produce a warning rather than silence.
  assert.equal(entitlements(settings({ publishEnabled: true, isPro: false })).publishIsInert, true);
  assert.equal(entitlements(settings({ publishEnabled: true, isPro: true })).publishIsInert, false);
  assert.equal(entitlements(settings({ publishEnabled: false, isPro: false })).publishIsInert, false);

  // Exhaustive: no derived right may ever be true without the licence, except the inert warning.
  for (const autoExport of [true, false]) {
    for (const includeCompleted of [true, false]) {
      for (const publishEnabled of [true, false]) {
        const rights = entitlements(settings({ isPro: false, autoExport, includeCompleted, publishEnabled }));
        for (const key of ["autoExport", "includeCompleted", "includeRecurrence", "includeReminders", "useIncludeFolders", "publish"]) {
          assert.equal(rights[key], false, `${key} must be false without a license`);
        }
        assert.equal(rights.taskLimit, 25);
      }
    }
  }
}

// --- Precheck: the refusals, in the order they must happen --------------------

{
  const base = { settingsUnreadable: false, dataPath: "P/data.json", rawPath: "Calendar/tasks.ics", vaultOutputPath: "Calendar/tasks.ics", currentNoteOutputPath: "Calendar/current-note.ics" };

  assert.deepEqual(precheckExport(base), { ok: true, path: "Calendar/tasks.ics" });

  // Unreadable settings refuses FIRST. Everything below it would be an invented default —
  // including the output path, which the overwrite guard would then wave through because the
  // file it is about to destroy is one of ours.
  const unreadable = precheckExport({ ...base, settingsUnreadable: true, rawPath: "" });
  assert.equal(unreadable.ok, false);
  assert.ok(unreadable.message.includes("P/data.json"), "the message must say where the file is");
  assert.ok(!unreadable.message.includes("Enter a path"), "the path check must not run first");

  // A typo that could destroy a note.
  assert.equal(precheckExport({ ...base, rawPath: "Projects.md" }).ok, false);
  assert.equal(precheckExport({ ...base, rawPath: "../outside.ics" }).ok, false);

  // The two scopes must not be one file — compared the way the filesystem compares them.
  assert.equal(precheckExport({ ...base, currentNoteOutputPath: "Calendar/TASKS.ics" }).ok, false);
}

// --- The free cap ------------------------------------------------------------

{
  const markdown = [];
  for (let i = 1; i <= 40; i++) markdown.push(`- [ ] Task ${i} [due:: 2026-08-${String((i % 28) + 1).padStart(2, "0")}]`);
  const all = parseTasksFromMarkdown(markdown.join("\n"), "N.md", { includeCompleted: true, includeRecurrence: true, includeReminders: true }).tasks;

  const capped = selectForExport(all, entitlements(settings()), "2026-08-15");
  assert.equal(capped.tasks.length, 25);
  assert.equal(capped.totalFound, 40);
  assert.equal(capped.capped, 15);

  const uncapped = selectForExport(all, entitlements(settings({ isPro: true })), "2026-08-15");
  assert.equal(uncapped.tasks.length, 40);
  assert.equal(uncapped.capped, 0, "Pro is never reported as capped");
  // Pro output is sorted, because the ICS must be stable between runs.
  const dates = uncapped.tasks.map((t) => t.date);
  assert.deepEqual(dates, [...dates].sort(), "a Pro export must still be ordered");
}

// --- Golden calendar: the bytes 1.2.0 produces --------------------------------

{
  // Captured from the shipped 1.2.0 pipeline. Every later refactor must reproduce it exactly.
  // If this fails, the change altered what users' calendars contain — which may be correct, but
  // is never incidental, and belongs in the release notes.
  const fixture = [
    "# Fixture",
    "",
    "- [ ] Ship the release [due:: 2026-08-03] #work",
    "- [ ] Standup [due:: 2026-08-03] [start:: 09:00] [duration:: 15m] #work",
    "- [ ] Conference [due:: 2026-08-05] [end:: 2026-08-07]",
    "- [ ] Undated task",
    "- [x] Finished [due:: 2026-08-01]",
  ].join("\n");

  const parsed = parseTasksFromMarkdown(fixture, "Projects/Alpha.md", { includeCompleted: false, includeRecurrence: false, includeReminders: false });
  const selected = selectForExport(parsed.tasks, entitlements(settings({ isPro: true })), "2026-08-01");
  const built = buildCalendar({ tasks: selected.tasks, skipped: parsed.skipped, options: OPTIONS, vaultName: "My Vault", now: FROZEN });

  const goldenPath = path.join(root, "tests/fixtures/golden-export.ics");
  if (process.env.TCB_WRITE_GOLDEN) {
    fs.mkdirSync(path.dirname(goldenPath), { recursive: true });
    fs.writeFileSync(goldenPath, built.ics, "utf8");
    console.log("wrote golden fixture");
  }
  const golden = fs.readFileSync(goldenPath, "utf8");
  assert.equal(
    built.ics,
    golden,
    "The generated calendar changed.\n" +
      "Every user who has imported this file will see the difference. If it is intended, refresh\n" +
      "the fixture with TCB_WRITE_GOLDEN=1 and say what changed in the release notes."
  );

  // The signature ignores DTSTAMP and nothing else, so an unchanged export is not rewritten.
  const later = buildCalendar({ tasks: selected.tasks, skipped: parsed.skipped, options: OPTIONS, vaultName: "My Vault", now: new Date("2026-09-09T09:09:09Z") });
  assert.notEqual(later.ics, built.ics);
  assert.equal(later.signature, built.signature);

  assert.equal(built.eventCount, 3);
  assert.equal(built.counts.lost, 1, "the undated task");
  assert.equal(built.counts.excluded, 1, "the completed task");
}

// --- The report, and the notice that points at it -----------------------------

{
  const parsed = parseTasksFromMarkdown("- [ ] A [due:: 2026-08-03]\n- [ ] Undated", "N.md", { includeCompleted: false, includeRecurrence: false, includeReminders: false });
  const built = buildCalendar({ tasks: parsed.tasks, skipped: parsed.skipped, options: OPTIONS, vaultName: "V", now: FROZEN });
  const { report, lastExport } = planReport(built, { scope: "whole vault", path: "Calendar/tasks.ics", totalFound: 2, capped: 0, freeLimit: 25, now: FROZEN });

  assert.equal(report.eventCount, 1);
  assert.equal(report.counts.lost, 1);
  assert.equal(lastExport.at, FROZEN.toISOString(), "the timestamp is injected, not read from the clock");
  assert.equal(lastExport.skippedCount, report.counts.lost, "the persisted count is genuine losses only");

  // A publish failure outranks everything: the file on disk is right, the copy people
  // subscribed to is not.
  const failed = planReport(built, { scope: "whole vault", path: "P.ics", totalFound: 2, capped: 0, freeLimit: 25, now: FROZEN, publishError: "disk full" });
  assert.ok(summariseExport(failed.report, false).message.includes("disk full"));

  // The cap upsell is spent once per session, and the formatter says so instead of reaching
  // back into the plugin to set a flag.
  const cappedReport = planReport(built, { scope: "whole vault", path: "P.ics", totalFound: 540, capped: 515, freeLimit: 25, now: FROZEN }).report;
  const first = summariseExport({ ...cappedReport, counts: { lost: 0, warnings: 0, excluded: 0 } }, false);
  assert.ok(first.message.includes("540"), "the first capped export explains the cap");
  assert.equal(first.capNoticeShown, true);
  const second = summariseExport({ ...cappedReport, counts: { lost: 0, warnings: 0, excluded: 0 } }, true);
  assert.ok(!second.message.includes("540"), "and the second does not repeat it");
  assert.equal(second.capNoticeShown, true);

  // Losses outrank the upsell — the actionable problem must not be crowded out by a sales line.
  const lossy = summariseExport(cappedReport, false);
  assert.ok(lossy.message.includes("could not be exported"));
  assert.equal(lossy.capNoticeShown, false, "and the upsell is not spent while it is suppressed");

  // An empty calendar is worth saying out loud; most apps refuse to import one.
  const empty = planReport(buildCalendar({ tasks: [], skipped: [], options: OPTIONS, vaultName: "V", now: FROZEN }), {
    scope: "whole vault",
    path: "P.ics",
    totalFound: 0,
    capped: 0,
    freeLimit: 25,
    now: FROZEN,
  }).report;
  assert.ok(summariseExport(empty, false).message.includes("no events"));
}

// --- The writer: one rule, two destinations -----------------------------------

{
  const { CalendarWriter } = app;

  /** An in-memory vault that records every call, so the assertions can be about behaviour. */
  const makeVault = (seed = {}) => {
    const files = new Map(Object.entries(seed));
    const log = { writes: [], mkdirs: [], reads: [] };
    return {
      files,
      log,
      port: {
        normalize: (p) => p.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/+|\/+$/g, ""),
        exists: async (p) => files.has(p),
        read: async (p) => {
          log.reads.push(p);
          if (!files.has(p)) throw new Error("ENOENT");
          return files.get(p);
        },
        write: async (p, c) => {
          log.writes.push(p);
          files.set(p, c);
        },
        mkdir: async (p) => {
          log.mkdirs.push(p);
          files.set(p, "");
        },
      },
    };
  };

  const makeExternal = () => {
    const files = new Map();
    const log = { writes: [] };
    return {
      files,
      log,
      port: {
        available: () => true,
        read: async (p) => files.get(p),
        write: async (folder, fileName, contents) => {
          const full = `${folder}/${fileName}`;
          log.writes.push(full);
          files.set(full, contents);
          return full;
        },
      },
    };
  };

  const owned = () => {
    const set = new Set();
    return { has: (p) => set.has(p), add: (p) => set.add(p), set };
  };

  const alive = { alive: () => true };

  // Calendars this plugin wrote carry its PRODID; the writer only ever replaces those.
  const ownIcs = (body) => `BEGIN:VCALENDAR\r\nPRODID:-//Task Calendar Bridge//EN\r\nX:${body}\r\nEND:VCALENDAR\r\n`;
  const ICS_A = ownIcs("A");
  const ICS_B = ownIcs("B");

  // Unchanged content and the file still present: no write. This is what stops an editing
  // session churning every sync client and making all subscribers re-download the same file.
  {
    const vault = makeVault();
    const writer = new CalendarWriter(vault.port, makeExternal().port, alive, owned());
    assert.deepEqual(await writer.writeToVault("Calendar/tasks.ics", ICS_A, ICS_A), { wrote: true });
    assert.deepEqual(await writer.writeToVault("Calendar/tasks.ics", ICS_A, ICS_A), { wrote: false });
    assert.equal(vault.log.writes.length, 1, "an identical calendar must not be rewritten");
  }

  // Unchanged content but the file was deleted by hand: it must come back. Without the
  // existence half of the rule, deleting the calendar meant it never returned.
  {
    const vault = makeVault();
    const writer = new CalendarWriter(vault.port, makeExternal().port, alive, owned());
    await writer.writeToVault("Calendar/tasks.ics", ICS_A, ICS_A);
    vault.files.delete("Calendar/tasks.ics");
    assert.deepEqual(await writer.writeToVault("Calendar/tasks.ics", ICS_A, ICS_A), { wrote: true }, "a deleted calendar must be rewritten");
  }

  // Unchanged tasks, but the file on disk was rewritten by someone else — a sync client, another
  // device, a hand edit. The calendar view compares against the disk, so the writer must too, or
  // "Export" could never clear an "out of date" verdict.
  {
    const vault = makeVault();
    const writer = new CalendarWriter(vault.port, makeExternal().port, alive, owned());
    await writer.writeToVault("Calendar/tasks.ics", ICS_A, ICS_A);
    vault.files.set("Calendar/tasks.ics", ownIcs("A, edited by someone else"));
    assert.deepEqual(await writer.writeToVault("Calendar/tasks.ics", ICS_A, ICS_A), { wrote: true }, "a changed file is rewritten");
    assert.equal(vault.files.get("Calendar/tasks.ics"), ICS_A);

    // What a sync client does to line endings and a BOM is not a change worth rewriting for.
    const crlf = "BEGIN:VCALENDAR\r\nPRODID:-//Task Calendar Bridge//EN\r\nX:1\r\nEND:VCALENDAR\r\n";
    await writer.writeToVault("Calendar/tasks.ics", crlf, crlf);
    vault.files.set("Calendar/tasks.ics", "\uFEFF" + crlf.replace(/\r\n/g, "\n"));
    const before = vault.log.writes.length;
    assert.deepEqual(await writer.writeToVault("Calendar/tasks.ics", crlf, crlf), { wrote: false });
    assert.equal(vault.log.writes.length, before);
  }

  // Changed content always writes.
  {
    const vault = makeVault();
    const writer = new CalendarWriter(vault.port, makeExternal().port, alive, owned());
    await writer.writeToVault("Calendar/tasks.ics", ICS_A, ICS_A);
    await writer.writeToVault("Calendar/tasks.ics", ICS_B, ICS_B);
    assert.equal(vault.log.writes.length, 2);
  }

  // A target that stopped being this calendar's while the checks ran is not written.
  {
    const vault = makeVault();
    const writer = new CalendarWriter(vault.port, makeExternal().port, alive, owned());
    let calls = 0;
    const moved = () => ++calls < 2; // true at the first check, false after the first await
    assert.deepEqual(await writer.writeToVault("Calendar/tasks.ics", ICS_A, ICS_A, moved), { wrote: false, moved: true }, "told apart from already current");
    assert.equal(vault.log.writes.length, 0, "the file that is no longer the target is left alone");
  }

  // "Already current" is re-checked against the target too: the read that confirmed it is an await.
  {
    const vault = makeVault();
    const writer = new CalendarWriter(vault.port, makeExternal().port, alive, owned());
    await writer.writeToVault("Calendar/tasks.ics", ICS_A, ICS_A);
    let target = true;
    const result = writer.writeToVault("Calendar/tasks.ics", ICS_A, ICS_A, () => target);
    target = false; // moved while the current-content check ran
    assert.deepEqual(await result, { wrote: false, moved: true }, "an unchanged file at a path that moved is reported as moved");
  }

  // Once ours is no proof of ours now: a path we wrote to, since replaced by another app's
  // calendar, is refused like any other foreign file.
  {
    const vault = makeVault();
    const writer = new CalendarWriter(vault.port, makeExternal().port, alive, owned());
    await writer.writeToVault("Calendar/tasks.ics", ICS_A, ICS_A);
    const foreign = "BEGIN:VCALENDAR\r\nPRODID:-//Google Inc//Google Calendar//EN\r\nEND:VCALENDAR\r\n";
    vault.files.set("Calendar/tasks.ics", foreign);
    await assert.rejects(() => writer.writeToVault("Calendar/tasks.ics", ICS_B, ICS_B), /was not created by this plugin/);
    assert.equal(vault.files.get("Calendar/tasks.ics"), foreign, "the other app's calendar is left untouched");
  }

  // A file we did not create is never overwritten — this guard exists because a typo in the
  // output path once destroyed a note.
  {
    const vault = makeVault({ "Notes/important.ics": "not ours" });
    const writer = new CalendarWriter(vault.port, makeExternal().port, alive, owned());
    await assert.rejects(() => writer.writeToVault("Notes/important.ics", "ICS", "sig"), /was not created by this plugin/);
    assert.equal(vault.files.get("Notes/important.ics"), "not ours", "and it is left untouched");
  }

  // But one of our own calendars IS ours, even after a reinstall lost the ownership record.
  {
    const vault = makeVault({ "Calendar/tasks.ics": "BEGIN:VCALENDAR\r\nPRODID:-//Task Calendar Bridge//EN\r\nEND:VCALENDAR\r\n" });
    const writer = new CalendarWriter(vault.port, makeExternal().port, alive, owned());
    assert.deepEqual(await writer.writeToVault("Calendar/tasks.ics", "ICS", "sig"), { wrote: true });
  }

  // The rule is the file's content, not a substring: another app's calendar that merely mentions
  // the plugin is not ours, and an empty file (a crash mid-write) or one with a BOM is.
  {
    const google = "BEGIN:VCALENDAR\r\nPRODID:-//Google Inc//Google Calendar//EN\r\nBEGIN:VEVENT\r\nSUMMARY:Set up Task Calendar Bridge\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    const vault = makeVault({ "Calendar/tasks.ics": google });
    const writer = new CalendarWriter(vault.port, makeExternal().port, alive, owned());
    await assert.rejects(() => writer.writeToVault("Calendar/tasks.ics", ICS_A, ICS_A), /was not created by this plugin/);
  }
  for (const contents of ["", "\uFEFF" + ICS_A.replace(/\r\n/g, "\n")]) {
    const vault = makeVault({ "Calendar/tasks.ics": contents });
    const writer = new CalendarWriter(vault.port, makeExternal().port, alive, owned());
    assert.deepEqual(await writer.writeToVault("Calendar/tasks.ics", ICS_B, ICS_B), { wrote: true }, JSON.stringify(contents.slice(0, 12)));
  }

  // Parent folders are created, in order, and only when missing.
  {
    const vault = makeVault();
    const writer = new CalendarWriter(vault.port, makeExternal().port, alive, owned());
    await writer.writeToVault("A/B/C/tasks.ics", "ICS", "sig");
    assert.deepEqual(vault.log.mkdirs, ["A", "A/B", "A/B/C"]);
  }

  // A dead instance writes nothing. An export in flight when the plugin is disabled reaches
  // here seconds later, and would otherwise clobber a freshly loaded instance.
  {
    const vault = makeVault();
    const writer = new CalendarWriter(vault.port, makeExternal().port, { alive: () => false }, owned());
    assert.deepEqual(await writer.writeToVault("Calendar/tasks.ics", "ICS", "sig"), { wrote: false });
    assert.equal(vault.log.writes.length, 0);
  }

  // Disabled while a read was in flight: the liveness check at the top has already passed, so
  // every await on the way to the write has to re-check it.
  {
    const vault = makeVault({ "Calendar/tasks.ics": "BEGIN:VCALENDAR\r\nPRODID:-//Task Calendar Bridge//EN\r\nEND:VCALENDAR\r\n" });
    let living = true;
    const realRead = vault.port.read;
    vault.port.read = async (p) => {
      living = false;
      return realRead(p);
    };
    const writer = new CalendarWriter(vault.port, makeExternal().port, { alive: () => living }, owned());
    assert.deepEqual(await writer.writeToVault("Calendar/tasks.ics", "ICS", "sig"), { wrote: false });
    assert.equal(vault.log.writes.length, 0, "no write after the instance died mid-export");
  }
  {
    const vault = makeVault();
    let living = true;
    const realMkdir = vault.port.mkdir;
    vault.port.mkdir = async (p) => {
      living = false;
      return realMkdir(p);
    };
    const writer = new CalendarWriter(vault.port, makeExternal().port, { alive: () => living }, owned());
    assert.deepEqual(await writer.writeToVault("A/tasks.ics", "ICS", "sig"), { wrote: false });
    assert.equal(vault.log.writes.length, 0, "no write after the instance died creating folders");
  }
  {
    // Disabled while checking whether the first folder exists: the dead instance must not go on
    // to create it, or the levels under it.
    const vault = makeVault();
    let living = true;
    const realExists = vault.port.exists;
    vault.port.exists = async (p) => {
      if (p === "A") living = false;
      return realExists(p);
    };
    const writer = new CalendarWriter(vault.port, makeExternal().port, { alive: () => living }, owned());
    assert.deepEqual(await writer.writeToVault("A/B/tasks.ics", "ICS", "sig"), { wrote: false });
    assert.deepEqual(vault.log.mkdirs, [], "no folder created after the instance died");
  }

  // Ownership is recorded, so the guard above does not fire on our own file next time.
  {
    const vault = makeVault();
    const paths = owned();
    const writer = new CalendarWriter(vault.port, makeExternal().port, alive, paths);
    await writer.writeToVault("Calendar/tasks.ics", "ICS", "sig");
    assert.ok(paths.set.has("Calendar/tasks.ics"));
  }

  // The published copy obeys the same rule, tracked separately — deriving "does the published
  // copy need updating?" from "did the vault file change?" skipped the very first publish after
  // someone turned publishing on.
  {
    const external = makeExternal();
    const writer = new CalendarWriter(makeVault().port, external.port, alive, owned());
    const target = { folder: "/cloud", fileName: "Calendar-tasks.ics" };
    assert.equal(await writer.publish(target, "ICS-A", "ICS-A"), "/cloud/Calendar-tasks.ics");
    await writer.publish(target, "ICS-A", "ICS-A");
    assert.equal(external.log.writes.length, 1, "an identical published copy must not be rewritten");

    external.files.delete("/cloud/Calendar-tasks.ics");
    await writer.publish(target, "ICS-A", "ICS-A");
    assert.equal(external.log.writes.length, 2, "a deleted published copy must come back");

    // Rewritten in place by something else — another desktop publishing the same vault to the
    // same synced folder. Existing is not the same as holding this calendar.
    external.files.set("/cloud/Calendar-tasks.ics", "an older calendar from another device");
    await writer.publish(target, "ICS-A", "ICS-A");
    assert.equal(external.log.writes.length, 3, "an overwritten published copy is repaired");
    assert.equal(external.files.get("/cloud/Calendar-tasks.ics"), "ICS-A");

    // Changing the destination republishes rather than being mistaken for "already current".
    await writer.publish({ folder: "/elsewhere", fileName: "Calendar-tasks.ics" }, "ICS-A", "ICS-A");
    assert.equal(external.log.writes.length, 4);
  }

  // A dead instance publishes nothing, even when it was alive at the start of the call.
  {
    const external = makeExternal();
    let living = true;
    external.port.read = async (p) => {
      living = false;
      return external.files.get(p);
    };
    const writer = new CalendarWriter(makeVault().port, external.port, { alive: () => living }, owned());
    const target = { folder: "/cloud", fileName: "Calendar-tasks.ics" };
    living = true;
    await writer.publish(target, "ICS-A", "ICS-A");
    external.files.set("/cloud/Calendar-tasks.ics", "changed elsewhere");
    assert.equal(await writer.publish(target, "ICS-A", "ICS-A"), undefined);
    assert.equal(external.log.writes.length, 1, "no publish after the instance died mid-export");
  }

  // The adapter's own filesystem steps (mkdir, temp write, rename) see the liveness check too, and
  // an abandoned publish is not remembered as done.
  {
    const external = makeExternal();
    let living = true;
    let seenAlive;
    const realWrite = external.port.write;
    external.port.write = async (folder, fileName, contents, aliveNow) => {
      seenAlive = aliveNow;
      living = false; // disabled while "mkdir" was pending
      if (!aliveNow()) return undefined;
      return realWrite(folder, fileName, contents);
    };
    const writer = new CalendarWriter(makeVault().port, external.port, { alive: () => living }, owned());
    const target = { folder: "/cloud", fileName: "Calendar-tasks.ics" };
    assert.equal(await writer.publish(target, "ICS-A", "ICS-A"), undefined);
    assert.equal(typeof seenAlive, "function", "the adapter is handed the liveness check");
    assert.equal(external.log.writes.length, 0);
    living = true;
    external.port.write = realWrite;
    await writer.publish(target, "ICS-A", "ICS-A");
    assert.equal(external.log.writes.length, 1, "an abandoned publish is retried, not mistaken for done");
  }

  // Publishing without somewhere to publish to, and on a device that cannot.
  {
    const writer = new CalendarWriter(makeVault().port, makeExternal().port, alive, owned());
    await assert.rejects(() => writer.publish({ folder: "   ", fileName: "x.ics" }, "ICS", "sig"), /no publish folder/);
  }
  {
    const external = makeExternal();
    external.port.available = () => false;
    const writer = new CalendarWriter(makeVault().port, external.port, alive, owned());
    await assert.rejects(() => writer.publish({ folder: "/cloud", fileName: "x.ics" }, "ICS", "sig"), /only works on desktop/);
  }

  // Nothing survives a reload.
  {
    const vault = makeVault();
    const writer = new CalendarWriter(vault.port, makeExternal().port, alive, owned());
    await writer.writeToVault("Calendar/tasks.ics", ICS_A, "sig");
    writer.forget();
    await writer.writeToVault("Calendar/tasks.ics", ICS_A, "sig");
    assert.equal(vault.log.writes.length, 2, "a fresh instance must not trust a previous one's memory");
  }
}

// --- publishCollision: the one-note copy yields, the subscribed feed never does -------------
{
  assert.equal(publishCollision("Calendar/tasks.ics", "Calendar/tasks.ics", "Calendar-tasks.ics"), undefined, "the whole-vault feed always publishes");
  assert.match(publishCollision("Calendar-tasks.ics", "Calendar/tasks.ics", "Calendar-tasks.ics") ?? "", /this note's copy was not published/);
  assert.match(publishCollision("calendar-TASKS.ics", "Calendar/tasks.ics", "Calendar-tasks.ics") ?? "", /would publish to the same file/, "case folded, as the vault does");
  assert.equal(publishCollision("Calendar/note.ics", "Calendar/tasks.ics", "Calendar/note.ics"), undefined, "distinct names publish");
}

// --- planPublish: what an export does about the published copy -------------------------------
{
  const pro = { publish: true, publishIsInert: false };
  const lapsed = { publish: false, publishIsInert: true };
  const free = { publish: false, publishIsInert: false };
  const desktopFailure = { at: "2026-12-30T10:00:00.000Z", path: "Calendar/tasks.ics", eventCount: 3, publishError: "EACCES" };
  const input = (over) => ({ rights: pro, supported: true, previous: null, path: "Calendar/tasks.ics", inertMessage: "stopped", ...over });

  assert.deepEqual(planPublish(input({ rights: lapsed })), { kind: "inert", error: "stopped" }, "lapsed Pro: nothing published, and the record says so");
  assert.deepEqual(planPublish(input({})), { kind: "publish" }, "a desktop with Pro publishes");
  assert.deepEqual(planPublish(input({ rights: free, supported: false })), { kind: "publish" }, "free, on a phone: nothing to carry (the writer does nothing)");
  assert.deepEqual(
    planPublish(input({ supported: false, previous: desktopFailure, path: "calendar/TASKS.ics" })),
    { kind: "carry", error: "EACCES" },
    "a phone keeps the desktop's failure for the same calendar, whatever the case"
  );
  assert.deepEqual(planPublish(input({ supported: false, previous: { ...desktopFailure, path: "Other.ics" } })), { kind: "carry", error: undefined }, "another calendar's verdict is not carried");
  assert.deepEqual(planPublish(input({ supported: false, previous: { ...desktopFailure, error: "boom" } })), { kind: "carry", error: undefined }, "a failed vault export's record says nothing about publishing");
}

// --- The lane: one thing at a time, newest request wins -----------------------

{
  const { TaskLane } = app;

  /** A clock the test drives, so a two-second debounce costs no time at all. */
  const fakeTimer = () => {
    let next = 1;
    const scheduled = new Map();
    return {
      port: {
        set: (fn, ms) => {
          const id = next++;
          scheduled.set(id, { fn, ms });
          return id;
        },
        clear: (id) => scheduled.delete(id),
      },
      /** Fire everything currently waiting, as the host would after the delay elapses. */
      tick() {
        const due = [...scheduled.entries()];
        scheduled.clear();
        for (const [, entry] of due) entry.fn();
      },
      get count() {
        return scheduled.size;
      },
    };
  };

  const settle = () => new Promise((resolve) => setImmediate(resolve));

  // Repeated requests inside the quiet period collapse to one run.
  {
    const timer = fakeTimer();
    let runs = 0;
    const lane = new TaskLane({ delayMs: 2000, timer: timer.port, run: async () => void runs++ });
    lane.schedule();
    lane.schedule();
    lane.schedule();
    assert.equal(timer.count, 1, "each request replaces the last, it does not add one");
    timer.tick();
    await settle();
    assert.equal(runs, 1);
  }

  // A request made WHILE a run is under way schedules exactly one more, because the edit that
  // caused it is not in the run already going.
  {
    const timer = fakeTimer();
    const order = [];
    let release;
    const blocked = new Promise((resolve) => (release = resolve));
    let first = true;
    const lane = new TaskLane({
      delayMs: 2000,
      timer: timer.port,
      run: async () => {
        order.push("start");
        if (first) {
          first = false;
          await blocked;
        }
        order.push("end");
      },
    });

    lane.schedule();
    timer.tick();
    await settle();
    assert.deepEqual(order, ["start"], "the first run is in progress");

    // An edit lands mid-run.
    lane.schedule();
    release();
    await settle();
    timer.tick();
    await settle();
    assert.deepEqual(order, ["start", "end", "start", "end"], "the mid-run edit gets its own run");
  }

  // Runs never overlap, and they finish in the order they were asked for — the property the
  // export queue exists for. A slow first run must not land after a newer one.
  {
    const finished = [];
    const lane = new TaskLane({ timer: fakeTimer().port, delayMs: 0, run: async () => {} });
    await Promise.all([
      lane.enqueue(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        finished.push("slow-first");
      }),
      lane.enqueue(async () => {
        finished.push("fast-second");
      }),
    ]);
    assert.deepEqual(finished, ["slow-first", "fast-second"], "an older run cannot finish last");
  }

  // One failure must not poison the lane.
  {
    const lane = new TaskLane({ timer: fakeTimer().port, delayMs: 0, run: async () => {} });
    await assert.rejects(() => lane.enqueue(async () => Promise.reject(new Error("boom"))));
    let ran = false;
    await lane.enqueue(async () => void (ran = true));
    assert.equal(ran, true, "the lane still works after a failure");
  }

  // Cancel drops the pending run — this is what stops a write landing in a vault whose plugin
  // instance is gone.
  {
    const timer = fakeTimer();
    let runs = 0;
    const lane = new TaskLane({ delayMs: 2000, timer: timer.port, run: async () => void runs++ });
    lane.schedule();
    lane.cancel();
    timer.tick();
    await settle();
    assert.equal(runs, 0);
    assert.equal(lane.isScheduled, false);
  }

  // A failed scheduled run must not become an unhandled rejection. Nobody awaits it, so
  // without a sink the user is told nothing and the setting silently reverts at restart.
  {
    const timer = fakeTimer();
    const seen = [];
    const lane = new TaskLane({
      timer: timer.port,
      delayMs: 10,
      run: async () => {
        throw new Error("EBUSY: data.json is locked");
      },
      onError: (error) => seen.push(String(error)),
    });
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    lane.schedule();
    timer.tick();
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    process.off("unhandledRejection", onUnhandled);
    assert.equal(unhandled.length, 0, "a failed scheduled run must not surface as an unhandled rejection");
    assert.equal(seen.length, 1, "it goes to the error sink instead");
    assert.ok(seen[0].includes("EBUSY"));
  }

  // cancel() must drop a run that is already queued behind other work, not just one still on
  // the timer — otherwise "cancel" only meant "stop the countdown".
  {
    const timer = fakeTimer();
    let runs = 0;
    let release;
    const blocked = new Promise((resolve) => (release = resolve));
    const lane = new TaskLane({ timer: timer.port, delayMs: 10, run: async () => void runs++ });
    void lane.enqueue(() => blocked);
    lane.schedule();
    timer.tick();
    await settle();
    lane.cancel();
    release();
    await settle();
    await settle();
    assert.equal(runs, 0, "a queued-but-unstarted scheduled run must be cancellable");
    assert.equal(lane.isScheduled, false);
  }

  // And cancelling must not wedge the lane for the next request.
  {
    const timer = fakeTimer();
    let runs = 0;
    const lane = new TaskLane({ timer: timer.port, delayMs: 10, run: async () => void runs++ });
    lane.schedule();
    lane.cancel();
    lane.schedule();
    timer.tick();
    await settle();
    await settle();
    assert.equal(runs, 1, "cancel must not leave the lane unusable");
  }

  // An explicit enqueue is someone else's awaited work; cancel() must not steal it.
  {
    const timer = fakeTimer();
    let ran = false;
    const lane = new TaskLane({ timer: timer.port, delayMs: 10, run: async () => {} });
    const queued = lane.enqueue(async () => void (ran = true));
    lane.cancel();
    await queued;
    assert.equal(ran, true, "cancel() drops the scheduled run, not awaited work");
  }

  // A dead instance neither schedules nor runs.
  {
    const timer = fakeTimer();
    let runs = 0;
    let living = true;
    const lane = new TaskLane({ delayMs: 2000, timer: timer.port, alive: () => living, run: async () => void runs++ });
    lane.schedule();
    living = false;
    timer.tick();
    await settle();
    assert.equal(runs, 0, "a run that comes due after unload must not execute");

    lane.schedule();
    assert.equal(timer.count, 0, "and nothing new may be scheduled");
  }

}

// --- The parse index ----------------------------------------------------------

{
  const { ParseIndex } = app;
  const PRO = { includeCompleted: true, includeRecurrence: true, includeReminders: true };
  const FREE = { includeCompleted: false, includeRecurrence: false, includeReminders: false };

  const makeIndex = (contents, over = {}) => {
    const reads = [];
    const index = new ParseIndex({
      read: async (note) => {
        reads.push(note.path);
        return contents.get(note.path);
      },
      ...over,
    });
    return { index, reads };
  };

  // An unchanged note is read once.
  {
    const contents = new Map([["N.md", "- [ ] A [due:: 2026-08-03]"]]);
    const { index, reads } = makeIndex(contents);
    await index.parse({ path: "N.md", mtime: 1 }, FREE);
    await index.parse({ path: "N.md", mtime: 1 }, FREE);
    assert.equal(reads.length, 1, "an unchanged note must not be re-read");
  }

  // A changed mtime invalidates it.
  {
    const contents = new Map([["N.md", "- [ ] A [due:: 2026-08-03]"]]);
    const { index, reads } = makeIndex(contents);
    await index.parse({ path: "N.md", mtime: 1 }, FREE);
    contents.set("N.md", "- [ ] A [due:: 2026-08-04]");
    const after = await index.parse({ path: "N.md", mtime: 2 }, FREE);
    assert.equal(reads.length, 2);
    assert.equal(after.tasks[0].date, "2026-08-04");
  }

  // So does flipping a Pro toggle: the same bytes mean something different. A completed task
  // becomes an event, and a repeat rule stops being reported as unavailable.
  {
    const contents = new Map([["N.md", "- [x] Done [due:: 2026-08-03]"]]);
    const { index, reads } = makeIndex(contents);
    const free = await index.parse({ path: "N.md", mtime: 1 }, FREE);
    const pro = await index.parse({ path: "N.md", mtime: 1 }, PRO);
    assert.equal(free.tasks.length, 0, "the free tier excludes a completed task");
    assert.equal(pro.tasks.length, 1, "Pro exports it");
    assert.equal(reads.length, 2, "the options are part of the cache key");
  }

  // The mtime is sampled BEFORE the read. Reading it afterwards paired a fresh stamp with stale
  // content when the note changed mid-export, and the stale tasks then looked current forever.
  {
    const contents = new Map([["N.md", "- [ ] Old [due:: 2026-08-03]"]]);
    let mtimeNow = 1;
    const index = new ParseIndex({
      read: async () => {
        // The note changes while we are reading it.
        mtimeNow = 2;
        contents.set("N.md", "- [ ] New [due:: 2026-08-04]");
        return "- [ ] Old [due:: 2026-08-03]";
      },
    });
    await index.parse({ path: "N.md", mtime: 1 }, FREE);
    // The next export sees the newer mtime and must re-read rather than trust the cache.
    let reread = false;
    const index2 = new ParseIndex({
      read: async () => {
        reread = true;
        return contents.get("N.md");
      },
    });
    await index2.parse({ path: "N.md", mtime: 1 }, FREE);
    await index2.parse({ path: "N.md", mtime: mtimeNow }, FREE);
    assert.equal(reread, true);
  }

  // Forgetting one note, and all of them.
  {
    const contents = new Map([["N.md", "- [ ] A [due:: 2026-08-03]"]]);
    const { index, reads } = makeIndex(contents);
    await index.parse({ path: "N.md", mtime: 1 }, FREE);
    index.forget("N.md");
    await index.parse({ path: "N.md", mtime: 1 }, FREE);
    assert.equal(reads.length, 2);
    index.clear();
    assert.equal(index.size, 0);
  }

  // Bounded. One entry per Markdown file is unbounded by design, and each holds every task and
  // skip record that file produced.
  {
    const contents = new Map();
    for (let i = 0; i < 12; i++) contents.set(`N${i}.md`, "- [ ] A [due:: 2026-08-03]");
    const { index } = makeIndex(contents, { limit: 5 });
    for (let i = 0; i < 12; i++) await index.parse({ path: `N${i}.md`, mtime: 1 }, FREE);
    assert.ok(index.size <= 5, `cache grew to ${index.size}`);
  }

  // Least recently USED goes first: a note read on every walk must not be evicted for being
  // written early.
  {
    const contents = new Map();
    for (let i = 0; i < 6; i++) contents.set(`N${i}.md`, "- [ ] A [due:: 2026-08-03]");
    const { index, reads } = makeIndex(contents, { limit: 5 });
    for (let i = 0; i < 5; i++) await index.parse({ path: `N${i}.md`, mtime: 1 }, FREE);
    await index.parse({ path: "N0.md", mtime: 1 }, FREE); // a hit, refreshing N0
    await index.parse({ path: "N5.md", mtime: 1 }, FREE); // evicts N1, not N0
    const before = reads.length;
    await index.parse({ path: "N0.md", mtime: 1 }, FREE);
    assert.equal(reads.length, before, "N0 was used recently and must still be cached");
    await index.parse({ path: "N1.md", mtime: 1 }, FREE);
    assert.equal(reads.length, before + 1, "N1 was the least recently used and was evicted");
  }
}

// --- The settings store: the path that could destroy a paid license key -------

{
  const { SettingsStore, TaskLane } = app;

  const fakeTimer = () => {
    let next = 1;
    const scheduled = new Map();
    return {
      port: { set: (fn) => { const id = next++; scheduled.set(id, fn); return id; }, clear: (id) => scheduled.delete(id) },
      tick() { const due = [...scheduled.values()]; scheduled.clear(); for (const fn of due) fn(); },
    };
  };

  const noTimer = { set: () => 0, clear: () => {} };
  const makeStore = (over = {}) => {
    const saves = [];
    const data = {
      stored: null,
      present: false,
      load: async () => data.stored,
      save: async (settings) => void saves.push(JSON.parse(JSON.stringify(settings))),
      path: () => ".config/plugins/tcb/data.json",
      exists: async () => data.present,
      ...over,
    };
    const timer = fakeTimer();
    // Wired the way production wires it, so the saveSoon() leg can actually reach a write.
    const holder = {};
    const lane = new TaskLane({ timer: timer.port, delayMs: 0, run: () => holder.store.write() });
    holder.store = new SettingsStore(data, lane, () => true);
    return { store: holder.store, data, saves, timer };
  };

  // A genuine first run: no file, defaults, and saving works.
  {
    const { store, saves } = makeStore();
    const outcome = await store.load();
    assert.equal(outcome.unreadable, false);
    assert.equal(outcome.notice, undefined, "a first run has nothing to announce");
    assert.equal(store.settings.vaultOutputPath, "Calendar/tasks.ics");
    await store.save();
    assert.equal(saves.length, 1);
  }

  // The dangerous case: loadData() returns null because the file is CORRUPT, not absent.
  // Writing defaults over it destroys the only copy of the Pro key the user paid for.
  {
    const { store, saves, timer } = makeStore({ present: true });
    const outcome = await store.load();
    assert.equal(outcome.unreadable, true);
    assert.ok(outcome.notice.includes("data.json"), "the user must be told where the file is");

    await store.save();
    store.saveSoon();
    timer.tick();
    await new Promise((resolve) => setImmediate(resolve));
    await store.flush();
    await store.write();
    assert.equal(saves.length, 0, "NOTHING may be written while the file is unreadable");
  }

  // If we cannot even tell whether the file exists, assume it does: refusing to save is
  // recoverable, overwriting a license key is not.
  {
    const { store, saves } = makeStore({
      exists: async () => {
        throw new Error("EPERM");
      },
    });
    assert.equal((await store.load()).unreadable, true);
    await store.save();
    assert.equal(saves.length, 0);
  }

  // Stored settings win over defaults, and a licence survives the round trip.
  {
    const { store } = makeStore({ stored: { licenseKey: "abc.def", isPro: true, calendarName: "Mine" } });
    await store.load();
    assert.equal(store.settings.licenseKey, "abc.def");
    assert.equal(store.settings.calendarName, "Mine");
    assert.equal(store.settings.exportTags, true, "unset fields fall back to the default");
  }

  // A persisted purchaseUrl must not outrank the constant — that is how every install froze on
  // whatever checkout link it first shipped with.
  {
    const { store } = makeStore({ stored: { purchaseUrl: "https://old.example/dead" } });
    await store.load();
    assert.equal(store.settings.purchaseUrl, undefined);
  }

  // The 1.0.x migration runs exactly once and consumes its keys. Leaving them in re-applied the
  // migration on every load, so the output path became impossible to change.
  {
    const { store, saves } = makeStore({ stored: { outputPath: "Cal/mine.ics", maxFreeTasks: 10 } });
    const outcome = await store.load();
    assert.ok(outcome.notice.includes("Cal/mine.ics"), "the user is told where their calendar went");
    assert.equal(store.settings.vaultOutputPath, "Cal/mine.ics", "the existing feed does not move");
    assert.equal(store.settings.currentNoteOutputPath, "Cal/mine-current-note.ics");
    assert.ok(store.settings.ownedPaths.includes("Cal/mine.ics"));
    assert.equal(store.settings.outputPath, undefined, "the legacy key is consumed");
    assert.equal(store.settings.maxFreeTasks, undefined);

    await store.save();
    const written = saves[0];
    assert.equal(written.outputPath, undefined, "and never written back");
  }

  // A 1.0.x path the new validation rejects cannot be kept, and the user is told rather than
  // silently moved.
  {
    const { store } = makeStore({ stored: { outputPath: "Projects.md" } });
    const outcome = await store.load();
    assert.equal(store.settings.vaultOutputPath, "Calendar/tasks.ics", "falls back to the default");
    assert.ok(outcome.notice.includes("Projects.md"));
    assert.ok(outcome.notice.includes("must end in .ics"));
  }

  // Nothing to migrate means nothing to announce.
  {
    const { store } = makeStore({ stored: { calendarName: "Mine" } });
    assert.equal((await store.load()).notice, undefined);
  }

  // Another device's data.json is adopted mid-session; our own write, a half-synced file, and
  // anything arriving while a write of ours is queued are not.
  {
    const lane = new TaskLane({ timer: noTimer, delayMs: 0, run: async () => {} });
    let release;
    const saves = [];
    const store = new SettingsStore(
      { load: async () => ({ outputPath: "Calendar/tasks.ics" }), save: (s) => new Promise((r) => { saves.push(JSON.stringify(s, null, 2)); release = r; }), path: () => "p", exists: async () => true },
      lane,
      () => true
    );
    await store.load();
    const other = { ...store.settings, lastExport: { ...(store.settings.lastExport ?? {}), publishError: "E" } };
    const saving = store.save();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(store.writingNow, true);
    assert.equal(store.adoptExternal(JSON.stringify(other, null, 2), store.generation), "later", "a write of ours is in flight: ours is newer");
    let idle = 0;
    store.onIdle = () => idle++;
    release();
    await saving;
    assert.equal(store.writingNow, false);
    assert.equal(idle, 1, "the caller is told when our writes settle, to re-read then");
    assert.equal(store.adoptExternal(saves[0], store.generation), "ignored", "our own write, echoed back");
    assert.equal(store.adoptExternal('{"outputPath": "Cal', store.generation), "invalid", "half-synced");
    assert.equal(store.adoptExternal("[]", store.generation), "invalid", "not a settings object");
    // A read started before a write of ours may hold bytes older than it.
    const genBefore = store.generation;
    const second = store.save();
    await new Promise((r) => setTimeout(r, 0));
    release();
    await second;
    assert.equal(store.adoptExternal(JSON.stringify(other, null, 2), genBefore), "later", "read began before our last write");
    assert.deepEqual(store.adoptExternal(JSON.stringify(other, null, 2), store.generation), { notice: undefined });
    assert.equal(store.settings.lastExport.publishError, "E", "the desktop's failure is kept, not erased by the next save");
  }

  // Unreadable at startup, readable later: adopted, and writes resume.
  {
    const lane = new TaskLane({ timer: noTimer, delayMs: 0, run: async () => {} });
    const saves = [];
    const store = new SettingsStore(
      { load: async () => null, save: async (s) => void saves.push(s), path: () => "p", exists: async () => true },
      lane,
      () => true
    );
    assert.equal((await store.load()).unreadable, true);
    await store.save();
    assert.equal(saves.length, 0, "held");
    assert.deepEqual(store.adoptExternal(JSON.stringify({ licenseKey: "k" }), store.generation), { notice: undefined });
    assert.equal(store.unreadable, false);
    assert.equal(store.settings.licenseKey, "k");
    await store.save();
    assert.equal(saves.length, 1, "writes resume");
  }

  // An outside change arriving while a local edit waits on its debounce: merged by key, so the
  // edit survives and the desktop's publish failure is not erased by the pending write.
  {
    const lane = new TaskLane({ timer: noTimer, delayMs: 500, run: async () => {} });
    const store = new SettingsStore(
      { load: async () => ({ calendarName: "Tasks" }), save: async () => {}, path: () => "p", exists: async () => true },
      lane,
      () => true
    );
    await store.load();
    const desktop = { ...JSON.parse(JSON.stringify(store.settings)), lastExport: { at: "x", scope: "vault", path: "a.ics", eventCount: 1, skippedCount: 0, publishError: "E" } };
    store.settings.calendarName = "Typed on the phone";
    lane.schedule();
    assert.equal(store.writingNow, false, "a write is scheduled, not started");
    assert.deepEqual(store.adoptExternal(JSON.stringify(desktop, null, 2), store.generation), { notice: undefined });
    assert.equal(store.settings.calendarName, "Typed on the phone", "the pending local edit is kept");
    assert.equal(store.settings.lastExport.publishError, "E", "and the desktop's record is taken");
    // Another device's file equal to what we already merged: nothing new.
    assert.equal(store.adoptExternal(JSON.stringify(desktop, null, 2), store.generation), "ignored");
  }

  // A device still on 1.0.x saving its legacy keys mid-session: dropped, not re-migrated.
  {
    const lane = new TaskLane({ timer: noTimer, delayMs: 0, run: async () => {} });
    const store = new SettingsStore(
      { load: async () => ({ vaultOutputPath: "Mine/cal.ics" }), save: async () => {}, path: () => "p", exists: async () => true },
      lane,
      () => true
    );
    await store.load();
    const legacy = { ...JSON.parse(JSON.stringify(store.settings)), outputPath: "Old/feed.ics", maxFreeTasks: 5, calendarName: "From phone" };
    assert.deepEqual(store.adoptExternal(JSON.stringify(legacy), store.generation), { notice: undefined });
    assert.equal(store.settings.vaultOutputPath, "Mine/cal.ics", "the path changed here is not reset");
    assert.equal(store.settings.calendarName, "From phone");
    assert.equal("outputPath" in store.settings, false);
  }

  // A failed write does not move the merge base: the unsaved edit survives the next synced file.
  {
    const lane = new TaskLane({ timer: noTimer, delayMs: 0, run: async () => {} });
    let fail = true;
    const store = new SettingsStore(
      { load: async () => ({ calendarName: "A" }), save: async () => { if (fail) throw Object.assign(new Error("busy"), { code: "EBUSY" }); }, path: () => "p", exists: async () => true },
      lane,
      () => true
    );
    await store.load();
    const synced = { ...JSON.parse(JSON.stringify(store.settings)), timeMode: "zoned" };
    store.settings.calendarName = "Work";
    await store.write().catch(() => {});
    assert.deepEqual(store.adoptExternal(JSON.stringify(synced, null, 2), store.generation), { notice: undefined });
    assert.equal(store.settings.calendarName, "Work", "the edit that failed to save is kept");
    assert.equal(store.settings.timeMode, "zoned", "and the other device's change is taken");
    fail = false;
  }

  // flush() writes only when something is pending: nothing changed is a no-op; an edit whose
  // write failed is still written.
  {
    const lane = new TaskLane({ timer: noTimer, delayMs: 0, run: async () => {} });
    let fail = false;
    const saves = [];
    const store = new SettingsStore(
      { load: async () => ({ calendarName: "A" }), save: async (s) => { if (fail) throw new Error("EBUSY"); saves.push(s.calendarName); }, path: () => "p", exists: async () => true },
      lane,
      () => true
    );
    await store.load();
    assert.equal(await store.flush(), false, "untouched: nothing written");
    assert.equal(saves.length, 0);
    store.settings.calendarName = "B";
    fail = true;
    await store.save().catch(() => {});
    fail = false;
    assert.equal(await store.flush(), true, "the failed write is retried on flush");
    assert.deepEqual(saves, ["B"]);
    assert.equal(await store.flush(), false, "and then nothing is pending");
  }

  // Adopting an older device's file (a persisted purchaseUrl, legacy keys) leaves nothing
  // pending: an untouched close of the tab must not write it back.
  {
    const lane = new TaskLane({ timer: noTimer, delayMs: 0, run: async () => {} });
    const saves = [];
    const store = new SettingsStore(
      { load: async () => ({ calendarName: "A" }), save: async (s) => { saves.push(s.calendarName); }, path: () => "p", exists: async () => true },
      lane,
      () => true
    );
    await store.load();
    const outcome = store.adoptExternal(JSON.stringify({ calendarName: "B", purchaseUrl: "https://old.test", outputPath: "x.ics", maxFreeTasks: 5 }), store.generation);
    assert.equal(typeof outcome, "object");
    assert.equal(store.settings.calendarName, "B");
    assert.equal(await store.flush(), false, "nothing pending after adopting a 1.1.x file");
    assert.deepEqual(saves, []);
  }

  // A restored 1.0.x file is migrated on adoption exactly as at startup.
  {
    const lane = new TaskLane({ timer: noTimer, delayMs: 0, run: async () => {} });
    const store = new SettingsStore(
      { load: async () => null, save: async () => {}, path: () => "p", exists: async () => true },
      lane,
      () => true
    );
    await store.load();
    const outcome = store.adoptExternal(JSON.stringify({ outputPath: "Old/feed.ics" }), store.generation);
    assert.equal(store.settings.vaultOutputPath, "Old/feed.ics", "the subscribed feed does not move");
    assert.ok(typeof outcome === "object" && outcome.notice, "and the migration notice is shown");
  }

  // A dead instance writes nothing, however it is asked.
  {
    const lane = new TaskLane({ timer: noTimer, delayMs: 0, run: async () => {} });
    const saves = [];
    const store = new SettingsStore(
      { load: async () => ({}), save: async (s) => void saves.push(s), path: () => "p", exists: async () => false },
      lane,
      () => false
    );
    await store.load();
    await store.save();
    await store.write();
    assert.equal(saves.length, 0);
  }
}

// --- carriedPublishError / planFollowUp: an export whose settings changed under it -----------
{
  const { carriedPublishError, planFollowUp } = app;
  const record = { at: "2026-12-30T10:00:00.000Z", path: "Calendar/tasks.ics", eventCount: 3, publishError: "EACCES" };
  assert.equal(carriedPublishError(record, "calendar/tasks.ics"), "EACCES", "the same calendar's failure is kept (isSameFile)");
  assert.equal(carriedPublishError(record, "Calendar/note.ics"), undefined, "never the vault feed's failure under a one-note export");
  assert.equal(carriedPublishError({ ...record, error: "write failed" }, "Calendar/tasks.ics"), undefined, "not from a failed export");
  assert.equal(carriedPublishError(null, "Calendar/tasks.ics"), undefined);

  assert.equal(planFollowUp({ stale: false, scope: "whole vault", showNotice: true }), "none");
  assert.equal(planFollowUp({ stale: true, scope: "whole vault", showNotice: true }), "enqueue", "asked for: runs again, with its notice");
  assert.equal(
    planFollowUp({ stale: true, scope: "whole vault", showNotice: false }),
    "schedule",
    "unattended: back through the lane, which checks the licence and auto-export when it runs"
  );
  assert.equal(planFollowUp({ stale: true, scope: "current note", showNotice: true }), "notice");
  assert.equal(planFollowUp({ stale: true, scope: "current note", showNotice: false }), "none");
}

// --- exportInputsOf: which settings an export is built from ------------------------------------
{
  const { exportInputsOf, SETTING_ROLES } = app;
  const base = {
    licenseKey: "", isPro: false, licenseEmail: "", calendarName: "Tasks", vaultOutputPath: "Calendar/tasks.ics",
    currentNoteOutputPath: "Calendar/note.ics", defaultDurationMinutes: 30, timeMode: "floating", timeZone: "",
    allDayReminderTime: "", exportTags: true, linkToSource: true, autoExport: false, includeCompleted: false,
    includeReminders: false, includeRecurrence: false, includeFolders: [], excludeFolders: [], publishEnabled: false,
    publishPath: "", lastExport: null, ownedPaths: [], hasOnboarded: true, weekStart: 1, showWeekNumbers: false,
    previewShowCapped: false, showReleaseNotes: true, lastSeenVersion: "1.3.0",
  };
  assert.deepEqual(Object.keys(SETTING_ROLES).sort(), Object.keys(base).sort(), "the fixture covers every classified key");
  const same = (a, b, scope) => exportInputsOf(a, scope) === exportInputsOf(b, scope);
  for (const [key, value] of [["lastExport", { at: "x", path: "p", eventCount: 1 }], ["ownedPaths", ["a.ics"]], ["weekStart", 0], ["showWeekNumbers", true], ["previewShowCapped", true], ["showReleaseNotes", false], ["lastSeenVersion", "1.3.1"], ["hasOnboarded", false], ["licenseEmail", "x"]]) {
    assert.ok(same(base, { ...base, [key]: value }, "whole vault"), `${key} is no export input`);
  }
  for (const [key, value] of [["calendarName", "Work"], ["excludeFolders", ["Archive"]], ["publishEnabled", true], ["vaultOutputPath", "x.ics"], ["licenseKey", "k"]]) {
    assert.ok(!same(base, { ...base, [key]: value }, "whole vault"), `${key} is a vault export input`);
  }
  for (const [key, value] of [["excludeFolders", ["Archive"]], ["includeFolders", ["Work"]], ["autoExport", true]]) {
    assert.ok(same(base, { ...base, [key]: value }, "current note"), `${key} does not shape a one-note export`);
  }
  assert.ok(!same(base, { ...base, calendarName: "Work" }, "current note"), "calendar options shape a one-note export too");
  const auto = { ...base, autoExport: true };
  assert.ok(same(base, auto, "whole vault"), "auto-export only starts exports: turning it on mid-export is no staleness");
  assert.notEqual(exportInputsOf(base, "whole vault", true), exportInputsOf(auto, "whole vault", true), "but a synced change to it exports");
}

fs.unlinkSync(outfile);
fs.unlinkSync(coreOut);
console.log("app tests passed");
