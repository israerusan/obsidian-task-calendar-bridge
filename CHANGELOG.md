# Changelog

All notable changes to Task Calendar Bridge are documented here. This project
follows [Semantic Versioning](https://semver.org/).

## [1.3.1] - 2027-01-01

A fixes-only release from repeated rounds of outside review (Grok, GitHub
Copilot, Codex and Claude). Event identity is untouched: no event changes UID,
so nothing is duplicated in a calendar you have already imported.

### Changed

- **Publishing only ever replaces a calendar this plugin wrote.** If the
  publish folder already holds a file of the same name that is not one of our
  calendars (another app's feed, an export you kept), it is left alone and the
  export says so. The same check now guards the file in the vault every time,
  not just the first time: a path the plugin once wrote to, since replaced by
  another app's calendar, is no longer overwritten.
- **A first publish never replaces a file that appears meanwhile.** The
  calendar is put in place in one step that fails if the name has just been
  taken, instead of a rename that replaced whatever got there first.
- **A one-note copy can no longer replace the subscribed feed.** The published
  name flattens the vault path (`Calendar/tasks.ics` becomes
  `Calendar-tasks.ics`), so a current-note path of `Calendar-tasks.ics` made
  every one-note export replace the whole-vault feed. That note's copy is now
  not published, with a notice; the whole-vault feed always is.

### Fixed

- **Settings changed on another device were overwritten.** A running device
  never re-read the settings file after Sync updated it, and wrote its own
  stale copy back on its next save: a phone erased the publishing failure your
  desktop had just recorded, and a setting or license key changed elsewhere
  reverted. The plugin now picks up the synced file, setting by setting, so a
  change you have just made and not yet saved is kept too (a half-synced file is
  ignored), and a settings file that could not be read at startup is picked up
  once it is restored or fixed (or a moment later, if something only had it
  locked), instead of holding every change until a restart. Starting Obsidian
  no longer rewrites the settings file when nothing changed, so a device
  opened before its sync client caught up cannot win with its older copy.
- **A setting changed while an export ran is no longer half applied.** Turning
  on repeating tasks, or excluding a folder and turning publishing on, during a
  long whole-vault export built the file from a mix of old and new settings
  (and could publish tasks from the folder you had just excluded). The export
  now notices the change and reads the vault again; a change that lands while
  the file is being written or published runs the export once more. If the
  settings keep changing through three reads, nothing is written and the
  previous calendar stays, with a notice (and, with auto-export on, another
  try a moment later).
- **The settings tab rebuilt itself after every change**, dropping keyboard
  focus: Obsidian counted each of the plugin's own saves as a change from
  elsewhere. It now redraws only for a real one. A setting changed on another
  device while the tab is open shows at once, without losing what you are
  typing, a value the field rejected, or a license key you are pasting, and
  closing the tab no longer writes the old values back over it. Closing the
  tab without changing anything no longer rewrites the settings file or re-runs
  the export.
- **A license key pasted just before closing settings was dropped.** It is now
  checked as the tab closes; if it is rejected, a notice says why, and the key
  is back in the field, with the reason, the next time you open settings.
- **A failed settings save could stop the plugin from loading.** Settings are
  now written directly, so a read-only or full disk is reported instead of
  being swallowed; but one such failure at startup aborted loading, and the
  toggles in settings looked applied while lasting only until a restart. Every
  save now reports a failure once, and nothing depends on it succeeding.
- **Remove license with publishing on left a permanent red warning** that
  pointed at a locked toggle. A **Turn off publishing** button now appears
  under *Live calendar publishing* whenever Pro has ended with publishing on,
  and the view says "Publishing stopped" rather than offering a retry that
  cannot work.
- **Events across a daylight-saving change.** The sidebar calendar measured a
  timed event's length in clock time, so 23:30 plus 24 hours on the night
  the clocks spring forward stopped a day early. It now uses elapsed time,
  exactly as the file does, for each occurrence of a repeating event. An event
  past midnight continues onto the next day in the view, as it does in your
  calendar app, including a repeating one with a same-day `[end::]`.
- **A note moved into an excluded folder stayed in the calendar.**
- **A one-note export replaced the vault calendar's status**, so a failed
  vault export or publish read as fine in the status bar, settings and view.
  *Show last export report* now shows the latest attempt, including a failed
  one-note export.
- **A note deleted during an export failed the whole export.**
- **A file the plugin could not read to check** (a sync client or antivirus
  holding it) was reported as "not written by Task Calendar Bridge". It is now
  reported as unreadable, with its error code, and *Copy diagnostics*
  categorises all of the new refusals.
- **On a phone, "Publishing failed" opened a report that did not mention
  publishing.** It now opens the last export report, and the desktop's failure
  is described as the desktop's.
- **The report said "Every dated task was exported" under its own "15 were
  left out".** The status-bar age now refreshes every minute.
- **Excluded folders stayed in force, invisibly, after Pro lapsed.** They are
  shown and can be cleared.
- *Explain calendar event* gives the right reason for a capped past task, and
  says so when its note is gone. Week-number and week-start toggles no longer
  rebuild the calendar preview.

- **Wrong daylight-saving dates in a few fixed time zones.** The yearly rule
  written into the file was checked against three years only, and four zones
  passed by coincidence with a rule that is wrong in other years: Israel
  (`Asia/Jerusalem` — "last Friday of March" instead of "the Friday before the
  last Sunday", a week early in 2028), Chile (`America/Santiago`), and
  Greenland (`America/Nuuk`, `America/Scoresbysund`). Timed events in those
  zones were an hour out for part of the spring in the affected years. Rules
  are now checked across twelve years and written in the form the zone actually
  follows. Egypt (`Africa/Cairo`), whose autumn change can fall on 1 November,
  cannot be described by a single yearly rule at all and now uses the same safe
  fallback as other irregular zones (exact instants for one-off events).
- **Vancouver (and any zone that stops changing its clocks).** British
  Columbia moved to permanent daylight time in March 2026, which no yearly
  daylight-saving rule can describe, so `America/Vancouver` fell back and
  repeating events there were written as floating local times. A zone that has
  settled is now described exactly, by its last actual changes.
- **Old repeating timed tasks in a fixed time zone.** A repeating task that
  started before last year named a zone whose definition in the file began
  after its first occurrences. The definition now reaches back to the oldest
  repeating timed task — as far as the zone's current rules held.

- **A published calendar overwritten by another device stayed stale.** The copy
  outside the vault was skipped whenever the file merely *existed*. A second
  desktop publishing the same vault to the same synced folder — or exporting
  before its notes finished syncing — could replace it, and it stayed that way
  until your tasks next changed. The published copy is now compared by content,
  exactly like the file in the vault, and repaired on the next export.
- **Phones reported a publishing failure on every export.** The publish toggle
  syncs with the vault, so switching it on at a desktop made every export on a
  phone or tablet fail to publish — with the toggle disabled there, so it could
  not be switched off. Devices that cannot write outside the vault now leave
  publishing to the desktop, and keep showing the desktop's last publishing
  result rather than erasing a failure it reported.
- **Old one-off timed events in a fixed time zone.** The time-zone definition in
  the file only begins at last year's first daylight-saving change, so a timed
  task dated earlier named a zone with no rule in force for its date, and
  calendar apps disagreed about its time. One-off timed tasks from previous
  years are now written as their exact UTC instant.
  Repeating events keep the zone, so they still follow daylight-saving changes.
- **An export in flight when the plugin was disabled could still write.** The
  vault write and its folder creation, and every step of publishing (folder,
  temp file, rename), now stop once the plugin is disabled, and concurrent
  publishes no longer share one temporary file name.
- **Renaming a task to include "DTSTAMP:" could be skipped** as unchanged: the
  change check stripped part of its title along with the timestamp line.
- A publish folder of `/` (the filesystem root) is now accepted.

### Known limitation

- Two different vaults publishing to the same folder under the same file name
  still replace each other's feed, as in every earlier version. Give each vault
  its own publish folder or output path.

## [1.3.0] - 2026-10-17

The calendar comes into the vault. Until now the only way to see what your
calendar app was about to show you was to export, import, and look; this release
draws it inside Obsidian, from the same pipeline the export uses, and tells you
whether the file on disk is current. The exported file itself is unchanged —
byte-for-byte what 1.2.1 wrote — and event identity is untouched.

### Added

- **Task calendar view.** A month grid and an agenda of exactly what the calendar
  file holds, in the right sidebar. Days carry a dot per event; repeating tasks
  appear on every day they occur and multi-day events continue across the days
  they span. Click a task to open its line (Ctrl/Cmd-click or middle-click for a
  new tab; right-click or the row's `⋯` button for more). The agenda shows the
  next two weeks, a day you pick, or the month you page to. The status at the top
  says whether the file on disk is **up to date**, **out of date**, **not
  exported yet**, or could not be read, by comparing it with what the next export
  would write — click it to export. On the free tier, dated tasks past
  the 25-task limit are drawn faded rather than hidden, so you can see what the
  file leaves out. Keyboard: arrows move by day and week, Page Up/Down by month,
  Home to today, Enter shows a day. Open it from the ribbon or **Open task
  calendar**.
- **Explain calendar event.** Right-click a task line (or run **Explain this
  task's calendar event**) to see how it exports — date, time zone, duration,
  repeat rule, reminder, categories, and where its identity comes from — or
  exactly why it is not in the calendar: undated, inside a code block, past the
  free limit, outside your folder filters, or sharing an id with another task.
- **Export one note from the file list.** Right-click any note → **Export tasks
  to calendar file**.
- **Status bar menu.** Click the status bar item for export, report, copy-path
  and calendar actions.
- **What's new.** Release highlights are shown once after an update — never on a
  fresh install or a downgrade — and can be turned off, or reopened with **Show
  what's new**.
- **Copy diagnostics** (command and settings button): your settings and export
  counts for a bug report. No task text, note names, vault name, publish folder,
  or licence key.
- **A live example under Time handling** showing the exact `DTSTART` a 09:00
  task is written with in the mode you chose.
- **Calendar view settings**: week start (language default, Monday, Sunday), ISO
  week numbers, and whether to draw tasks past the free limit.
- **Theme variables.** The view's colours derive from your theme; `--tcb-*`
  variables and a Style Settings section let you retune them.

### Changed

- **The ribbon icon opens the task calendar** instead of exporting the current
  note. Exporting the current note is one click away in the calendar's menu, the
  file list's right-click menu, and the command palette.
- On a fresh install the calendar view opens in the sidebar as the getting-started
  guide, instead of a notice that disappeared after twelve seconds.
- **Export current note tasks to ICS** only appears in the command palette when a
  Markdown note is open.
- With auto-export on, closing the settings tab after changing something that
  shapes the file — the time mode, the calendar name — brings the file up to
  date straight away, instead of at your next note edit.

### Fixed

- **Exporting now repairs a calendar file that something else changed.** An
  export skipped rewriting the file whenever your tasks were unchanged, judging
  only by its own memory of the last write — so a file rewritten by a sync client,
  by another device, or by hand stayed that way until a task changed. It now
  checks the file itself. The line-ending and byte-order-mark changes sync tools
  make are still recognised as the same calendar, so they cause no extra writes.
- **Vaults of more than 5,000 notes no longer re-read every note on every
  export.** The parse cache dropped its oldest entries first and held 5,000
  notes, and the export walks the vault in the same order every time — so in a
  larger vault each note was dropped just before it was needed again. It now
  keeps the most recently used notes, and holds 50,000.

## [1.2.1] - 2026-08-05

Two fixes that only became visible once the plugin's internals were pulled apart
and put under test. Nothing about your calendar's contents changes: the exported
file is byte-for-byte what 1.2.0 produced, and event identity is untouched.

### Fixed

- **A settings change that fails to save now tells you.** Every text field in the
  settings tab — the calendar name, both output paths, the time zone, the publish
  folder — saves a moment after you stop typing. If that write failed, which a
  vault inside a cloud folder can cause, nothing was reported: no notice, no
  entry anywhere, and the setting quietly reverted the next time Obsidian
  started. The failure now says so.
- **Removing your licence while an automatic export was already queued no longer
  truncates the calendar.** The check for whether auto-export is allowed happened
  when the export was scheduled rather than when it ran, so an export queued
  moments earlier still went ahead — and took the free-tier path, replacing a
  full calendar with the next 25 tasks. It is now checked at the moment the
  export actually starts, and a lapsed licence stops it.

### Internal

- The plugin layer had no tests at all: 1,877 lines covering the export
  pipeline, the file writer, scheduling and settings persistence, none of it
  reachable by a test because the `obsidian` package ships type definitions with
  no runtime. That code now lives behind a seam that imports nothing from
  Obsidian, so the same test setup that has always covered the parser covers it
  too — and a guard test keeps it that way.
- The export is a pure function of its inputs, the two write destinations share
  one implementation instead of two copies of the same rule, and the five
  separate debouncers, queues and flags that had accumulated around scheduling
  are one thing.
- `main.ts` is 595 lines, down from 846, and stopped growing for the first time
  in three releases.
- Continuous integration exists, on Node 20 and 22.

## [1.2.0] - 2026-08-04

The hardening release. Three rounds of adversarial review over 1.1.0 turned up
several ways a task could vanish from your calendar without a word, a way a paid
license key could be destroyed, and a fixed time zone that was not actually
fixed. All of it is fixed here, for free and Pro users alike.

Event identity is unchanged, so a calendar you have already imported or
subscribed to keeps updating in place — with one exception. Tasks tagged in a
non-ASCII script had part of the tag stuck in their title, and fixing that
changes the title, which is part of how an event is identified. Those specific
events arrive as new ones; a subscribed calendar sorts itself out on the next
refresh, and an imported one needs the old copies deleted once.

### Fixed — tasks that silently disappeared

- **A code fence inside a callout no longer swallows the rest of your note.**
  Closing a callout's code block without the leading `>` — a constant slip — left
  the fence open, hunting for a matching close arbitrarily far down the note.
  Every real dated task in between was treated as sample code and left out of the
  calendar, with **nothing in the export report** to say where they had gone.
- **A typo in a date that is not placing the event no longer deletes the task.** A
  task carrying both a scheduled date and a due date lost the whole event to one
  fat-fingered deadline, even though the scheduled date that actually places it
  was perfectly good. The unusable field is dropped and reported; the event stays.
- **Tags work in every language.** The tag rule was ASCII-only, so `#café`
  exported as the tag `caf` and left a stray `é` sitting in the calendar event's
  title, while `#仕事` and `#работа` did not register at all and stayed in the
  title whole. Any Unicode letter now works, along with emoji tags and decomposed
  accents.
- **A 🛫 start date is no longer lost** when the same task also carries a
  `[start:: HH:mm]` time — and a task whose only date was that one no longer
  disappears as undated.
- **An alarm the free tier cannot set is now reported.** A `[reminder:: 30m]` used
  to vanish silently while the report said nothing had been skipped.

### Fixed — your data

- **An unreadable settings file can no longer destroy your Pro license key.** A
  force-quit mid-save, a cloud-sync conflict, or a file the OS still had open all
  looked exactly like a first run, and the plugin wrote its defaults straight over
  the top — taking with them the only copy of the key you paid for. It now refuses
  to write anything, says so, and tells you where the file is.
- **An older export can no longer overwrite a newer one.** Only the final write
  was serialised, so a slow export that started first could finish last, put a
  stale calendar on disk, and overwrite the newer run's report with it. The whole
  pipeline is serialised now, and rapid edits coalesce into one trailing run.
- **The published copy is written atomically** — to a temporary file, then renamed
  over the target — so a calendar app polling it or a cloud client syncing it can
  never read a half-written file, and an interrupted write no longer destroys the
  last good one.
- **Losing Pro no longer silently adds notes to your calendar.** Exclude-folder
  filters were skipped entirely without a license, so removing one put every task
  in Archive and Templates into the export. Exclusions now always apply.
- **Publishing that has stopped now says so.** With Pro removed it became a silent
  no-op, while the copy other people had subscribed to stayed frozen indefinitely.

### Fixed — calendar correctness

- **A fixed time zone is now actually fixed.** Repeating timed events were emitted
  as floating local time with no zone attached, so a weekly 09:00 New York standup
  showed at 09:00 wherever the viewer happened to be. Every timed event now
  carries `TZID` and the file carries a real `VTIMEZONE`, generated from the
  time-zone rules your device already has — which also means a 09:00 meeting stays
  at 09:00 across a DST change instead of sliding to 08:00. Half-hour and
  45-minute zones, zones whose DST step is 30 minutes, and southern-hemisphere
  zones are all handled.
- **A repeat rule containing a word the plugin does not understand is rejected
  rather than guessed at.** `every week on Monday, Funday` quietly became a
  Monday-only schedule — a rule meaning something different from what you wrote,
  with nothing on screen to say so.
- **A task dated the year 9999 no longer produces an invalid file.** Its exclusive
  end date rolled into a nine-digit year, which is not a legal calendar date and
  voided the entire export.

### Added

- **More repeat rules**: `every other week`, `every fortnight`, `every Monday and
  Friday`, `every Tuesdays`, `every month on the first Monday`, `every month on
  the last Friday`, and ordinal weekdays generally. The setup guide lists exactly
  what is understood, and that list is now checked against the parser by a test.
- **Link events back to their note** is now a setting. The exported file contains
  your vault's name, each note's path, and line numbers; turning this off leaves
  them out, which matters if you publish the calendar to a URL. The guide says so.
- **A first-run notice**, so enabling the plugin no longer produces no visible
  sign that anything happened at all.
- **A legible export report.** Tasks that did not reach the calendar are separated
  from tasks exported with one field ignored, and from tasks excluded on purpose
  by a setting — a vault with 400 completed tasks used to report "Skipped (401)"
  after a completely healthy export. Every row links to the line it came from, and
  an id collision now names the tasks that collided instead of only counting them.
- **The status bar and settings show when the last export ran**, so "is my
  calendar up to date?" is answerable from inside the plugin.
- **Subscribe instructions that work.** The guide told you to take the share link
  from Dropbox, iCloud Drive, or OneDrive; none of those is a link a calendar app
  can read. It now gives the URL form that actually works for each, and says
  outright that iCloud Drive cannot do it. The Outlook steps cover new Outlook,
  not only the classic File menu.

### Changed

- Generating a calendar is roughly twenty times faster on a large vault, and the
  parse cache no longer holds a second copy of every note's text in memory.
- An export that produces an identical calendar no longer rewrites the file, so an
  editing session stops churning your sync client and everyone subscribed to it.
- Editing a note in an excluded folder no longer triggers a whole-vault export.
- Settings are written on a short debounce instead of once per keystroke.
- Invalid values in the duration and reminder-time fields are reported inline
  instead of being silently replaced while the field still showed what you typed.
- A license key that fails to verify stays in the field so you can repair it, and
  activating Pro now points out that auto-export and publishing are still off.
- Publishing is shown as unavailable on mobile rather than offered and then
  failing at export time.
- Errors in the settings tab are announced to screen readers, and each "Get Pro"
  button says what it unlocks.

### Internal

- `npm test` runs on a fresh clone: the license round-trip skips itself when the
  private signing key is absent instead of taking the whole suite down with it,
  and the manifest/release gate runs first so it can never be skipped.
- Added coverage for ICS escaping, line folding over real generator output,
  `VTIMEZONE` across ten zones, Unicode tags, the fence and date-degradation
  fixes, the recurrence grammar, and the sample note — which is now parsed rather
  than grepped for substrings.
- A pinned UID corpus. Event identity is derived from the cleaned task title, so
  any change to title cleaning silently re-identifies events and puts a duplicate
  in every calendar anyone has imported. The suite now fails on that rather than
  letting it ship unnoticed.

## [1.1.0] - 2026-08-01

The correctness release. Several defects meant an ordinary day of editing could
corrupt your calendar, so those are fixed for **every** user — free and Pro.
Nothing that was free has been taken away.

### Fixed — data safety

- **Editing a note no longer duplicates calendar events.** Event UIDs used to
  include the line number, the note path, the title, and the due date, so
  inserting a line above a task, renaming a note, fixing a typo, or — worst of
  all — **rescheduling a task** gave it a brand-new identity. Re-importing then
  added a second event and orphaned the first. Identity now comes from an
  explicit `[id:: …]`, an Obsidian block id (`^abc123`), or a hash that excludes
  the line number and the date, so edits update the event in place. The hash is
  also 64-bit now; the old 32-bit one could collide in a large vault.
- **A typo in the output path can no longer destroy a note.** The path is
  validated (it must end in `.ics`, stay inside the vault, and contain no
  illegal characters) and the plugin refuses to overwrite any file it did not
  create.
- **Exporting one note no longer wipes your whole-vault calendar.** The two
  scopes write to two different files. Your existing output path is kept as the
  vault calendar, so an already-imported feed does not move.
- **Failed exports are no longer silent.** Every export is wrapped in error
  handling, failures raise a notice, and the last result is shown in settings
  and in the status bar.
- **Auto-export no longer keeps running after the plugin is disabled**, and no
  longer re-reads the entire vault on every keystroke pause — parsed notes are
  cached and only changed files are re-read. An export already in flight when
  the plugin is disabled now stops instead of writing files and overwriting the
  settings of a freshly loaded instance.
- **A mistyped license key can no longer destroy a working one.** The key is
  verified before it is stored, so an unverifiable paste leaves your active
  license untouched and just shows the error.
- **A failed publish no longer reports the whole export as failed** when the
  calendar file was written correctly.
- The two output paths cannot be set to the same file, compared the way the
  filesystem compares them rather than case-sensitively.
- **Removing a license is now a deliberate act.** Emptying the field and
  clicking away used to erase the plugin's only copy of your key.
- A publish failure is recorded and shown in settings, so a Pro user whose
  publish target breaks finds out instead of quietly serving a stale calendar.
- The export report survives a restart — the moment a user notices tasks missing
  from their calendar is exactly when it used to be gone.
- A repeat rule that does nothing because the setting is off now says so in the
  report, instead of the report claiming nothing was skipped.
- The export notice separates tasks that did not reach the calendar from tasks
  that exported with one field ignored, and no longer shows a stale report from
  the previous successful run after a failure.

### Fixed — calendar correctness

- **Every "Source" link in an exported event was dead.** The old
  `obsidian://open?path=…#L5` form is not a valid Obsidian URI. Events now carry
  a working `obsidian://open?vault=…&file=…` link in both `DESCRIPTION` and the
  `URL` property.
- **`STATUS:COMPLETED` is not legal in a `VEVENT`** (it is a `VTODO` value), so
  the Pro "include completed tasks" feature was producing invalid files.
  Completed tasks now use `STATUS:CONFIRMED`, an `X-OBSIDIAN-TASK-COMPLETED`
  flag, a `Completed` category, and a ✔ in the title.
- **All-day tasks no longer mark your entire day as busy** (`TRANSP:TRANSPARENT`).
- **Alarms on all-day tasks no longer fire at 23:30 the night before.** There is
  a new "All-day reminder time" setting, defaulting to 09:00.
- **`METHOD:PUBLISH` removed** — it declares an iTIP scheduling message that
  requires an `ORGANIZER` this calendar has no business inventing.
- **A task with both a start time and an end date no longer loses the end date.**
- Invalid dates and times never reach the file. `2026-99-99` and `29:75` used to
  pass straight through and could make a calendar app refuse the entire import.
  A bad *placement* date skips the task; a bad *decoration* drops that field and
  the task still exports. Either way it is listed in the report.

### Fixed — parsing

- **Writing the same task on successive days now produces one event per day.**
  The same title on different dates collapsed onto a single identity, so all but
  the first `Standup` silently vanished from the calendar.
- **A malformed decoration no longer deletes the whole task.** An unreadable
  start time, end date, or duration is dropped and reported; the task still
  exports on its valid date. `due:: 2026-08-02 #work` — a bare field followed by
  a tag, a block id, or ordinary prose — exports again too.
- Tasks written **inside code fences are no longer exported** as real events.
- **Code fences are matched properly**: a ``` line no longer closes a ````
  block, a `~~~` line no longer closes a ``` block, and an unterminated fence no
  longer hides every task below it.
- **A repeat rule that disagrees with the task's date is reported instead of
  exported** — `every month on the 15th` on a task dated the 3rd means different
  things in different calendar apps.
- A single pathological line no longer freezes the editor during export: task
  lines over 2 000 characters are reported and skipped.
- Durations over a year, `1,5h` (European decimal), and two-digit years are all
  handled instead of producing corrupt output.
- **Completing one of several same-titled tasks no longer rewrites the identity
  of the others**, which would have orphaned their calendar events.
- A code fence inside a callout stays inside the callout; it can no longer be
  closed by an unrelated fence elsewhere in the note.
- `every month on the last` is now checked against the task's date like every
  other repeat rule.
- Dataview links with a folder or an alias — `[due:: [[Daily/2026-08-02|Aug 2]]]`
  — are understood.
- **A trailing tag, block id, or parenthetical no longer eats the field it
  follows.** `duration:: 45m (about an hour)` and `🔁 every week on Monday #work`
  both work; the second used to quietly downgrade a Pro repeating event to a
  single one.
- A field value that collides with a JavaScript object member — `[priority::
  constructor]`, `[repeat:: every constructor]` — can no longer write a function
  body into the calendar file and make it unparseable.
- Control characters pasted into a task title are stripped instead of making the
  whole file unimportable.
- Tasks in **callouts, blockquotes, and numbered lists are now exported** — they
  used to be invisible.
- **Custom checkbox states are recognised**: `[/]` in progress, `[-]` cancelled
  (exported as `STATUS:CANCELLED` with Pro), and unknown states treated as open.
- The tag stripper no longer eats **issue numbers (`#123`)** or headings inside
  a wikilink.
- Bare `duration:: 1 hour` no longer truncates at the first space and becomes a
  one-minute event. `1h30m`, `45`, `1.5h`, and `2 days` all work; anything not
  understood is reported rather than guessed at.
- `9:30` and `09:30:00` are accepted, not silently downgraded to an all-day event.
- Dataview date links (`[due:: [[2026-08-02]]]`) are understood.
- Wikilinks, markdown links, bold, and code spans render as readable text in the
  event title.

### Added — free

- **Obsidian Tasks syntax support**: `📅 📆 🗓` due, `⏳` scheduled, `🛫` start,
  `✅` done, `➕` created, `🆔` id, and the `🔺 ⏫ 🔼 🔽 ⏬` priority emoji. A
  scheduled date places the event; the due date is carried as the deadline.
  None of these leak into the calendar title any more.
- **Tags become calendar categories**, so you can colour and filter by them.
- **Priority becomes calendar priority.**
- **Time zone handling.** Keep local wall time (the previous behaviour), or pin
  events to a fixed IANA zone so they stay correct when you travel. DST is
  handled without shipping timezone rules that go stale: a wall time inside a
  spring-forward gap shifts forward (in every zone, east or west of UTC), an
  ambiguous fall-back time takes the earlier of its two instants, and repeating
  events stay on wall-clock time so they do not drift an hour when the clocks
  change. Half-hour and 45-minute offsets are handled.
- **12-hour times.** `[start:: 7:00 pm]` and `7pm` work. Previously the bare
  form was cut at the space and a 7 PM dinner was exported at 7 AM.
- **An export report** — "Show last export report" lists every skipped task and
  why: no date, invalid date, an untranslatable repeat rule, or the free cap.
  Undated tasks used to vanish with no explanation at all.
- **The free cap now exports the next 25 _upcoming_ tasks**, sorted by date,
  instead of whichever 25 the vault happened to list first. The cap is no longer
  an editable number in `data.json`.
- Timed events, durations, and multi-day events are documented as free, which is
  what the code has always done.
- A status bar item showing the last export.

### Added — Pro

- **Repeating events.** A `🔁 every 2 weeks on Monday` rule becomes a real
  recurring calendar event (`RRULE`) instead of a single one-off. Rules that
  cannot be translated are reported, never guessed at.
- **Publish outside the vault** (desktop). Write a copy of the calendar into a
  folder your cloud drive syncs, then **subscribe** to its URL in your calendar
  app instead of re-importing by hand. With auto-export on, the calendar keeps
  itself current — the live-calendar workflow the old README could only gesture at.
- Cancelled tasks export as cancelled events.
- Folder filters now match on path boundaries: `Work` no longer also selects
  `Workshop`.

### Changed

- Default output paths are `Calendar/tasks.ics` and `Calendar/current-note.ics`.
  The old `.task-calendar-bridge/` folder was hidden from the file explorer and
  skipped by sync. **Existing installs keep their configured path** for the
  whole-vault calendar, and the current-note file is placed beside it — the
  ribbon icon writes there, so pointing it at a brand-new default would have
  left an already-subscribed feed frozen. A one-time notice explains the change.
- The license key is verified when you press **Activate**, Enter, or leave the
  field — not on every keystroke, which used to rebuild the settings tab and
  steal your cursor mid-paste. Verification errors are now shown.
- Locked Pro settings have a working **Get Pro** button instead of being dead rows.
- Repeating events and reminder alarms are **on by default once Pro is active**.
  Shipping them off made features the README sells look broken.
- Completed and cancelled tasks are no longer counted as "skipped" in the export
  notice; they are excluded on purpose, and counting them made a normal export
  read like a failure.

## [1.0.3] - 2026-07-05

### Internal
- **`npm run lint` now runs `eslint-plugin-obsidianmd` — the exact ruleset
  Obsidian's automated community-plugin review uses** — as a hard gate
  (`eslint . --max-warnings 0`), so review failures are caught locally before a
  release instead of after (a failed review delists the plugin). Added a
  **manifest-contract test** and a reusable **release checklist** in `docs/`. No
  source changes were needed — the code already met the review rules.
