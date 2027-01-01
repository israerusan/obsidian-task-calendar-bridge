import { addDays, compactDate, formatFloatingDateTime, formatUtcStamp, formatZonedDateTimeAsUtc, utcMsToZonedWall, zonedWallToUtcMs } from "./dates";
import { buildZoneDefinition } from "./timezone";
import type { CalendarTask, IcsOptions } from "./types";

export interface IcsResult {
  ics: string;
  eventCount: number;
  /** Tasks dropped because another task already claimed the same identity. */
  duplicateIds: CalendarTask[];
}

const UID_DOMAIN = "task-calendar-bridge";

/** The PRODID every calendar this plugin writes carries (unchanged since 1.0). */
export const PRODUCT_ID = "-//Task Calendar Bridge//EN";

/**
 * Whether a calendar file was written by this plugin: it carries our PRODID. A file without it
 * (another app's feed, an export the user kept) must never be replaced. An empty file, what a
 * crash mid-write leaves, is ours to repair.
 */
export function isOwnCalendar(text: string, ownerId?: string): boolean {
  const body = text.replace(/^\uFEFF/, "");
  if (body.trim() === "") return true;
  // Unfolded first (RFC 5545 §3.1): a long vault name folds its marker onto a continuation line,
  // and a vault then refused its own published feed from the second export on.
  const lines = body.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  if (!lines.some((line) => line === `PRODID:${PRODUCT_ID}`)) return false;
  if (ownerId === undefined) return true;
  // Ours, but from which vault? Two vaults publishing to one folder with the default output path
  // target one file, and each export would silently swap the other vault's events out. A file
  // from before the marker existed (no line) is still taken as this vault's.
  const mark = lines.find((line) => line.startsWith(`${VAULT_MARK}:`));
  return mark === undefined || mark === `${VAULT_MARK}:${escapeIcsText(ownerId)}`;
}

/** The vault a calendar was generated from, so a shared publish folder can tell two vaults apart. */
export const VAULT_MARK = "X-TASK-CALENDAR-BRIDGE-VAULT";

export function generateIcsCalendar(tasks: CalendarTask[], options: IcsOptions, now: Date = new Date()): IcsResult {
  const stamp = formatUtcStamp(now);
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${escapeIcsText(options.productId)}`,
    "CALSCALE:GREGORIAN",
    `X-WR-CALNAME:${escapeIcsText(options.calendarName)}`,
  ];
  if (options.ownerId) lines.push(`${VAULT_MARK}:${escapeIcsText(options.ownerId)}`);
  // No METHOD: it declares an iTIP scheduling message, which requires an
  // ORGANIZER this calendar has no business inventing (RFC 5545 §3.7.2).
  if (options.timeMode === "zoned" && options.timeZone) {
    lines.push(`X-WR-TIMEZONE:${escapeIcsText(options.timeZone)}`);
  }

  // A VTIMEZONE lets every timed event carry `TZID=<zone>` instead of being
  // pinned to a UTC instant, which is the only way a repeating event survives a
  // DST change: a UTC-pinned 09:00 weekly standup becomes 08:00 in November.
  // Built from the zone rules the runtime already has, so it cannot go stale.
  const zone = resolveZone(tasks, options, now);
  if (zone) lines.push(...zone.component);

  const seen = new Set<string>();
  const duplicateIds: CalendarTask[] = [];
  let eventCount = 0;

  for (const task of tasks) {
    const uid = createUid(task);
    if (seen.has(uid)) {
      duplicateIds.push(task);
      continue;
    }
    seen.add(uid);
    lines.push(...taskToEventLines(task, options, stamp, uid, zone && coveredByZone(task, zone) ? zone.tzid : undefined));
    eventCount++;
  }

  lines.push("END:VCALENDAR");
  // Fold every content line to the RFC 5545 §3.1 75-octet limit before joining.
  return { ics: `${lines.map(foldIcsLine).join("\r\n")}\r\n`, eventCount, duplicateIds };
}

/**
 * UID is a TEXT value that has to survive verbatim through every calendar
 * client, so the stable id is hashed into an opaque token rather than embedding
 * a vault path with spaces, commas, and slashes in it.
 */
export function createUid(task: CalendarTask): string {
  return `tcb-${hashToken(task.stableId)}@${UID_DOMAIN}`;
}

function taskToEventLines(task: CalendarTask, options: IcsOptions, stamp: string, uid: string, tzid: string | undefined): string[] {
  const lines = [
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${stamp}`,
    `SUMMARY:${escapeIcsText(buildSummary(task))}`,
  ];

  const timed = Boolean(task.startTime);
  if (timed && task.startTime) {
    const start = formatDateTime(task.date, task.startTime, options, Boolean(task.recurrence), tzid);
    lines.push(`DTSTART${start.prefix}:${start.value}`);

    const minutes = eventMinutes(task, options.defaultDurationMinutes);
    if (task.endDate && task.endDate !== task.date) {
      // A multi-day timed task runs to the same clock time (plus its duration)
      // on the end date. Previously the end date was silently discarded.
      const end = timedEnd(task, minutes);
      const formatted = formatDateTime(end.date, end.time, options, Boolean(task.recurrence), tzid);
      lines.push(`DTEND${formatted.prefix}:${formatted.value}`);
    } else {
      lines.push(`DURATION:PT${minutes}M`);
    }
  } else {
    lines.push(`DTSTART;VALUE=DATE:${compactDate(task.date)}`);
    // DTEND is exclusive for all-day events (RFC 5545 §3.8.2.2).
    lines.push(`DTEND;VALUE=DATE:${compactDate(addDays(task.endDate ?? task.date, 1))}`);
  }

  if (task.recurrence) lines.push(`RRULE:${task.recurrence.rrule}`);

  // An all-day task should not blank out the user's whole day as busy.
  lines.push(`TRANSP:${timed ? "OPAQUE" : "TRANSPARENT"}`);
  // VEVENT only accepts TENTATIVE, CONFIRMED, or CANCELLED — COMPLETED is a
  // VTODO status and made the file invalid.
  lines.push(`STATUS:${task.status === "cancelled" ? "CANCELLED" : "CONFIRMED"}`);
  if (task.status === "done") lines.push("X-OBSIDIAN-TASK-COMPLETED:TRUE");

  if (task.priority !== undefined) lines.push(`PRIORITY:${task.priority}`);

  const categories = buildCategories(task, options);
  if (categories.length > 0) lines.push(`CATEGORIES:${categories.map(escapeIcsText).join(",")}`);

  const url = options.linkToSource ? buildObsidianUri(task, options.vaultName) : undefined;
  const description = buildDescription(task, url, options.linkToSource);
  if (description) lines.push(`DESCRIPTION:${escapeIcsText(description)}`);
  // URL is a URI value, not TEXT: escaping it would corrupt the link.
  if (url) lines.push(`URL:${url}`);

  lines.push(...buildAlarm(task, options, timed));
  lines.push("END:VEVENT");
  return lines;
}

function buildSummary(task: CalendarTask): string {
  if (task.status === "done") return `\u2714 ${task.title}`;
  if (task.status === "cancelled") return `\u2716 ${task.title}`;
  return task.title;
}

function buildCategories(task: CalendarTask, options: IcsOptions): string[] {
  const categories: string[] = [];
  if (options.exportTags) categories.push(...task.tags);
  if (task.status === "done") categories.push("Completed");
  return categories;
}

function buildDescription(task: CalendarTask, url: string | undefined, linkToSource: boolean): string {
  const parts: string[] = [];
  if (task.dueDate) parts.push(`Due: ${task.dueDate}`);
  if (task.recurrence) parts.push(`Repeats: ${task.recurrence.source}`);
  // The source path and the obsidian:// link are what make an event actionable,
  // and they are also the vault's folder structure and name written into a file
  // people are told to publish. Optional, so publishing does not force the choice.
  if (linkToSource) {
    parts.push(`Source: ${task.sourcePath} (line ${task.line})`);
    if (url) parts.push(url);
  }
  return parts.join("\n");
}

/**
 * `obsidian://open?vault=<vault>&file=<vault-relative path>`.
 *
 * The 1.0.x form used `path=`, which expects an absolute filesystem path, and
 * appended `#L<line>`, which the URI scheme has no concept of — so every
 * generated link was dead. Without a vault name there is nothing reliable to
 * link to, so the link is omitted rather than emitted broken.
 */
export function buildObsidianUri(task: CalendarTask, vaultName: string): string | undefined {
  if (!vaultName) return undefined;
  const file = task.sourcePath.replace(/\.md$/i, "");
  return `obsidian://open?vault=${encodeURIComponent(vaultName)}&file=${encodeURIComponent(file)}`;
}

function buildAlarm(task: CalendarTask, options: IcsOptions, timed: boolean): string[] {
  // The Pro gate lives in the parser now, where dropping an alarm can be
  // reported. By the time a task reaches here, a reminder it still carries is
  // one the user is entitled to.
  if (!task.reminderMinutes || task.reminderMinutes <= 0) return [];

  let trigger: string;
  if (timed) {
    trigger = `-PT${task.reminderMinutes}M`;
  } else {
    // DTSTART is midnight for an all-day event, so a plain `-PT30M` alarm fires
    // at 23:30 the night before. Offset from the configured reminder time instead.
    const [hours, minutes] = options.allDayReminderTime.split(":").map(Number);
    const offset = hours * 60 + minutes - task.reminderMinutes;
    trigger = offset >= 0 ? `PT${offset}M` : `-PT${Math.abs(offset)}M`;
  }

  return [
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    `DESCRIPTION:${escapeIcsText(task.title)}`,
    `TRIGGER:${trigger}`,
    "END:VALARM",
  ];
}

/**
 * The zone every timed event is expressed in, and the VTIMEZONE that defines it.
 *
 * Undefined when the user is in local-wall-time mode, when the runtime does not
 * know the zone, or when the zone's year is too irregular to describe with a
 * yearly rule — in all of which cases `formatDateTime` falls back to the 1.1.0
 * behaviour of a resolved UTC instant.
 */
interface ResolvedZone {
  tzid: string;
  component: string[];
  /**
   * The first date the VTIMEZONE's observances are guaranteed to cover (see ZoneDefinition). A
   * date before it has no observance in force at all.
   */
  coversFrom: string;
}

/**
 * Whether a task may be written as `TZID=<zone>` wall time.
 *
 * A one-off timed event older than the VTIMEZONE's observances has no defined offset: RFC 5545
 * leaves it to the client, and clients disagree. Such an event is pinned to its exact UTC
 * instant instead — Intl knows the historical offset, so that is never wrong. A repeating event
 * always keeps the TZID: the observances are extended back to cover the oldest one (see
 * resolveZone), its future occurrences are the ones that matter, and a UTC-pinned series drifts
 * an hour at every DST change. Only a series older than a rule change in its zone — which the
 * observances deliberately do not paint over — is left to the client's own zone data.
 */
function coveredByZone(task: CalendarTask, zone: ResolvedZone): boolean {
  return Boolean(task.recurrence) || task.date >= zone.coversFrom;
}

function resolveZone(tasks: CalendarTask[], options: IcsOptions, now: Date): ResolvedZone | undefined {
  if (options.timeMode !== "zoned" || !options.timeZone) return undefined;
  if (!tasks.some((task) => task.startTime)) return undefined;

  // Anchored on the current year, not on the earliest task in the calendar.
  // Anchoring on the earliest meant one stray 2019 task described the whole
  // calendar with 2019's rules — and a zone that has changed its rules since
  // then would have put every one of today's events at the wrong instant.
  // The zone only returns a rule it has checked across the following decade, so
  // the yearly RRULE carries it forward safely from here.
  //
  // The observances' START is a separate question from the rule: they have to
  // reach back to the oldest repeating timed task, or its first occurrences name
  // a zone with no observance in force. One-off events need no such reach — an
  // old one is written as an exact UTC instant instead.
  // A year BEFORE the task's own: observances begin at their start year's first
  // transition, so a series starting on 6 January would otherwise precede the
  // first one by two months. Covering the whole year is what coversFrom promises.
  const year = now.getUTCFullYear();
  let earliestYear = year - 1;
  for (const task of tasks) {
    if (task.startTime && task.recurrence) earliestYear = Math.min(earliestYear, Number(task.date.slice(0, 4)) - 1);
  }
  const zone = buildZoneDefinition(options.timeZone, year, earliestYear);
  if (!zone) return undefined;
  return { tzid: options.timeZone, component: zone.lines, coversFrom: zone.coversFrom };
}

function formatDateTime(
  date: string,
  time: string,
  options: IcsOptions,
  recurring: boolean,
  tzid: string | undefined
): { prefix: string; value: string } {
  // With a VTIMEZONE in the file, the wall time plus TZID is the exact, standard
  // way to say "09:00 in this zone". It is also the only correct form for a
  // repeating event: pinning the series to a UTC instant makes it drift by an
  // hour the moment the zone crosses a DST boundary.
  if (tzid) return { prefix: `;TZID=${tzid}`, value: formatFloatingDateTime(date, time) };

  // No usable VTIMEZONE. A single event can still be pinned exactly, but a
  // recurring one has to stay wall-clock rather than drift.
  if (!recurring && options.timeMode === "zoned" && options.timeZone) {
    const utc = formatZonedDateTimeAsUtc(date, time, options.timeZone);
    if (utc) return { prefix: "", value: utc };
  }
  return { prefix: "", value: formatFloatingDateTime(date, time) };
}

function eventMinutes(task: CalendarTask, defaultDurationMinutes: number): number {
  return task.durationMinutes && task.durationMinutes > 0 ? task.durationMinutes : defaultDurationMinutes;
}

/** Where a timed event ends: its end date's start time (or its own date's), plus its duration. */
function timedEnd(task: CalendarTask, minutes: number): { date: string; time: string } {
  const endDay = task.endDate && task.endDate !== task.date ? task.endDate : task.date;
  return addMinutes(endDay, task.startTime ?? "00:00", minutes);
}

/**
 * The last calendar day an event occupies, inclusive, exactly as written to the file: an
 * all-day task's end date, or the day a timed one ends (23:30 for two hours runs into the
 * next day; one ending at exactly midnight does not). The sidebar view draws from this, so it
 * can never show a shorter event than the calendar app does.
 */
export function lastEventDay(task: CalendarTask, defaultDurationMinutes: number, timeZone?: string): string {
  if (!task.startTime) return task.endDate && task.endDate > task.date ? task.endDate : task.date;
  const minutes = eventMinutes(task, defaultDurationMinutes);
  // A single-day event is written as DURATION, which is ELAPSED time: across a DST change
  // 23:30 + 24h ends at 00:30 two days on, not 23:30 the next day. A multi-day one is written
  // as a wall-clock DTEND, so wall-clock arithmetic is exactly right for it.
  const elapsed = !(task.endDate && task.endDate !== task.date) && timeZone ? zonedEnd(task.date, task.startTime, minutes, timeZone) : undefined;
  const end = elapsed ?? timedEnd(task, minutes);
  const last = end.time === "00:00" && end.date > task.date ? addDays(end.date, -1) : end.date;
  return last > task.date ? last : task.date;
}

function zonedEnd(date: string, time: string, minutes: number, timeZone: string): { date: string; time: string } | undefined {
  const start = zonedWallToUtcMs(date, time, timeZone);
  return start === undefined ? undefined : utcMsToZonedWall(start + minutes * 60_000, timeZone);
}

function addMinutes(date: string, time: string, minutes: number): { date: string; time: string } {
  const [hours, mins] = time.split(":").map(Number);
  const total = hours * 60 + mins + minutes;
  const dayShift = Math.floor(total / 1440);
  const remainder = ((total % 1440) + 1440) % 1440;
  return {
    date: dayShift === 0 ? date : addDays(date, dayShift),
    time: `${String(Math.floor(remainder / 60)).padStart(2, "0")}:${String(remainder % 60).padStart(2, "0")}`,
  };
}

/**
 * Folds a single content line so no line exceeds 75 octets (RFC 5545 §3.1).
 * Continuation lines are prefixed with a single space, which counts toward the
 * limit. Folds on UTF-8 byte boundaries by iterating code points, so a
 * multi-byte character is never split.
 */
export function foldIcsLine(line: string): string {
  // This runs on every one of the ~12 lines each event emits, so on a large
  // vault it is essentially the whole cost of generating the file. It used to
  // build a throwaway TextEncoder and a throwaway Uint8Array per call just to
  // measure the line, then another per character; both are gone.

  // The overwhelming majority of lines are short ASCII and need nothing at all.
  // `length` is a UTF-16 unit count, so it is only a valid byte count once we
  // know every unit is ASCII — but it is also an upper bound the other way, so
  // a long line still has to be measured properly.
  if (line.length <= 75 && isAscii(line)) return line;
  if (utf8Length(line) <= 75) return line;

  const out: string[] = [];
  let current = "";
  let bytes = 0;
  // Iterating the string yields whole code points, so a surrogate pair is never
  // split down the middle of a fold.
  for (const ch of line) {
    const chBytes = utf8Length(ch);
    if (bytes + chBytes > 75) {
      out.push(current);
      // Continuation lines start with a space that counts as one octet.
      current = ` ${ch}`;
      bytes = 1 + chBytes;
    } else {
      current += ch;
      bytes += chBytes;
    }
  }
  out.push(current);
  return out.join("\r\n");
}

function isAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

/** UTF-8 byte length, computed arithmetically rather than by encoding. */
function utf8Length(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      // A well-formed surrogate pair is one 4-byte code point.
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
        continue;
      }
      bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

export function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n")
    // RFC 5545 section 3.1 forbids control characters in a property value. One
    // pasted into a task title made the whole file unimportable, so they are
    // dropped here rather than smuggled through to the calendar app.
    // eslint-disable-next-line no-control-regex -- matching control characters is the point: they are illegal in an ICS value and must be removed
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

function hashToken(input: string): string {
  let high = 0x811c9dc5;
  let low = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    high ^= code;
    high = Math.imul(high, 0x01000193);
    low ^= code + i;
    low = Math.imul(low, 0x85ebca6b);
  }
  return (high >>> 0).toString(16).padStart(8, "0") + (low >>> 0).toString(16).padStart(8, "0");
}
