import type {
  CalendarEvent,
  ConflictItem,
  OutlookBlock,
  PendingActionDto,
  PendingEventLink,
  PendingHoursConflict,
  PendingIgnoreTitlePrompt,
  PendingPlan,
  PendingSlotPlan,
  Project,
  Provider,
  Screen,
  Task,
  TaskDetails,
  ToastAction,
  WorkloadDay,
} from './types';
import { api, ApiError } from './api';
import { setAnalyticsUserId, trackEvent } from './analytics';
import { fmtHours, roundHours, slotStartTime } from './format';
import { BUILD_ID } from './version';
import { stringSimilarity } from 'string-similarity-js';
import { addDaysToDateStr, dateStrInTz, hhmmInTz, monthDayOfDateStr, weekdayNameOfDateStr, weekdayOfDateStr, zonedMidnightUtc } from './tz';
import { sortedQueueOrder } from './taskOrder';

let toastTimer: ReturnType<typeof setTimeout> | undefined;
let toastRetryInterval: ReturnType<typeof setInterval> | undefined;

/// Lowercased, diacritic- and punctuation-stripped, whitespace-collapsed —
/// normalizes e.g. "Kick-off: Q3-Planung" and "kickoff q3 planung" to
/// directly comparable forms before scoring similarity or picking a search
/// seed word (see nameSimilarity and searchSeedFor below).
function normalizeForMatch(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
/// A 0..1 name-similarity score for ranking suggestedTaskMatches —
/// Dice's coefficient over character bigrams (string-similarity-js),
/// not a whole-word match. Word-overlap matching would score a calendar
/// event titled "Kundengespräch Telekom" against a task named "Kunde
/// Termin Telekom" as barely related ("Kundengespräch" and "Kunde"/
/// "Termin" don't literally match as tokens) — German's compounding
/// especially breaks that assumption often enough that character-level
/// comparison is the more reliable default, and it degrades gracefully
/// for typos/abbreviations instead of just returning zero once there's no
/// exact word in common.
function nameSimilarity(a: string, b: string): number {
  return stringSimilarity(normalizeForMatch(a), normalizeForMatch(b));
}
/// Picks the single most distinctive word from a title to seed the add
/// panel's search box with (see openAddPanel) — a calendar event's first
/// word is very often a generic meeting-type prefix ("Abstimmung", "Sync",
/// "Kickoff"...), not anything that'd actually narrow down Asana's own
/// typeahead, so picking blindly by position doesn't work well. The
/// longest word left after dropping short connectors is a much better bet
/// for "distinctive" without needing a maintained stopword list — filler
/// words rarely end up being the single longest word in a real title.
function searchSeedFor(title: string): string {
  const words = title.trim().split(/\s+/).filter((w) => normalizeForMatch(w).length > 2);
  return words.length === 0 ? '' : words.reduce((best, w) => (w.length > best.length ? w : best));
}

/// Non-linear duration steps for every hours stepper in the app (estimate
/// editing, split-into-a-part duration) — fine-grained near zero where the
/// difference between e.g. 0.3h and 0.5h actually matters, coarsening as
/// the value grows and that precision stops being useful.
const HOUR_STEPS = [
  0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.7, 1, 1.2, 1.5, 1.8, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 20, 24, 28, 32, 36, 40,
];

function stepHours(current: number, dir: 1 | -1, max = 40): number {
  const steps = HOUR_STEPS.filter((v) => v <= max);
  if (dir > 0) {
    const next = steps.find((v) => v > current + 1e-9);
    return next ?? steps[steps.length - 1];
  }
  const prev = [...steps].reverse().find((v) => v < current - 1e-9);
  return prev ?? steps[0];
}

/// Mirrors the shape of the server's buildWorkloadDays (workload.ts) — the
/// day structure (which keys, which labels, which dates) is a pure
/// function of "now", no server round-trip actually needed for it, only
/// the real planned/capacity numbers are. Used to seed `workloadDays`
/// immediately so day rows (Overview, "When later?") and date-dependent
/// actions (loading free slots) work right away instead of waiting on
/// /api/workload — each entry's `loaded` stays false, and its
/// planned/capacity are just zeroed, until refreshWorkload() replaces them
/// with the real thing.
///
/// Deliberately still device-local, unlike everywhere else in this file
/// (see app/src/lib/tz.ts) — this runs at construction time, before
/// `this.timezone` has been fetched from the server at all, so there's no
/// configured zone available yet to be timezone-*aware* with. It's a
/// best-guess placeholder for the handful of frames before the real,
/// correctly-zoned data arrives, not a load-bearing source of truth.
function buildSkeletonWorkloadDays(now: Date): WorkloadDay[] {
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const isWeekend = (d: Date) => d.getDay() === 0 || d.getDay() === 6;
  const addDays = (d: Date, n: number) => {
    const r = new Date(d);
    r.setDate(r.getDate() + n);
    return r;
  };
  const toDateStr = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  const today = startOfDay(now);
  const named: Date[] = [today];
  let cursor = today;
  while (named.length < 6) {
    cursor = addDays(cursor, 1);
    if (!isWeekend(cursor)) named.push(cursor);
  }
  const [d0, d1, d2, d3, d4, d5] = named;
  const base = { planned: 0, capacity: 0, loaded: false, rangeStart: null, rangeEnd: null };
  const days: WorkloadDay[] = [
    { ...base, key: 'today', label: 'Today', date: toDateStr(d0) },
    { ...base, key: 'tomorrow', label: 'Tomorrow', date: toDateStr(d1) },
    { ...base, key: 'day2', label: d2.toLocaleDateString('en-US', { weekday: 'long' }), date: toDateStr(d2) },
    { ...base, key: 'day3', label: d3.toLocaleDateString('en-US', { weekday: 'long' }), date: toDateStr(d3) },
    { ...base, key: 'day4', label: d4.toLocaleDateString('en-US', { weekday: 'long' }), date: toDateStr(d4) },
    { ...base, key: 'day5', label: d5.toLocaleDateString('en-US', { weekday: 'long' }), date: toDateStr(d5) },
  ];
  const nextWeekStart = addDays(d5, 1);
  const nextWeekEnd = addDays(nextWeekStart, 7);
  days.push({ ...base, key: 'nextweek', label: 'Next week', date: null, rangeStart: nextWeekStart.toISOString(), rangeEnd: nextWeekEnd.toISOString() });
  return days;
}

interface MeResponse {
  primaryProvider: 'ASANA' | 'OUTLOOK';
  asanaConnected: boolean;
  outlookConnected: boolean;
  asanaAccountLabel: string | null;
  outlookAccountLabel: string | null;
  asanaEmail: string | null;
  settings: {
    prefStartTime: string;
    prefEndTime: string;
    bufferMinutes: number;
    timezone: string;
    skipDayFullWarning: boolean;
    confirmDoubleBooking: boolean;
    hasOnboarded: boolean;
    upNextCollapsed: boolean;
  };
}

/// The 13 selectable start-time anchors for workday setup's timeframe list
/// (see PlannerStore.workdayFrames) — half-hour steps from 6:00 to 12:00,
/// matching the design handoff's own fixed row count regardless of the
/// chosen duration.
const WORKDAY_FRAME_STARTS = [
  '06:00',
  '06:30',
  '07:00',
  '07:30',
  '08:00',
  '08:30',
  '09:00',
  '09:30',
  '10:00',
  '10:30',
  '11:00',
  '11:30',
  '12:00',
];
/// Index of '09:00' above — the design's default-selected row.
const WORKDAY_DEFAULT_FRAME_INDEX = 6;
function addHoursToHHMM(hhmm: string, hours: number): string {
  const [h, m] = hhmm.split(':').map(Number);
  const total = h * 60 + m + Math.round(hours * 60);
  const wrapped = ((total % 1440) + 1440) % 1440;
  return `${String(Math.floor(wrapped / 60)).padStart(2, '0')}:${String(wrapped % 60).padStart(2, '0')}`;
}
/// "06:00" -> "6:00" — matches the design's no-leading-zero display
/// convention (fmtDayMonthStr below does the same for dates) without
/// touching the underlying zero-padded HH:MM value patchSettings expects.
function hhmmDisplay(hhmm: string): string {
  const [h, m] = hhmm.split(':');
  return `${parseInt(h, 10)}:${m}`;
}

class PlannerStore {
  private _screen: Screen = $state('loading');
  /// Every screen change is a navigation the user made (or an automatic
  /// step in a flow they triggered), so this is tracked as a Matomo event
  /// on every actual change — see analytics.ts — rather than instrumenting
  /// each of the 60+ individual call sites that assign `screen` below.
  get screen(): Screen {
    return this._screen;
  }
  set screen(v: Screen) {
    if (this._screen === v) return;
    this._screen = v;
    trackEvent('Screen', 'View', v);
  }
  bootError: string | null = $state(null);

  primaryProvider: 'ASANA' | 'OUTLOOK' | null = $state(null);
  asanaConnected = $state(false);
  outlookConnected = $state(false);
  asanaAccountLabel: string | null = $state(null);
  outlookAccountLabel: string | null = $state(null);

  tasks: Task[] = $state([]);
  /// Tasks with no due date at all — excluded from `tasks` (the swipeable
  /// triage loop) entirely, surfaced instead via "Tasks without Due Date"
  /// on the Overview screen.
  tasksWithoutDueDate: Task[] = $state([]);
  projects: Project[] = $state([]);
  private _focusIndex = $state(0);
  /// Whichever date the Triage screen is currently showing — the queue-nav
  /// arrows and Overview's day rows drive this directly (see jumpToDate),
  /// and the focusIndex setter below keeps it in sync automatically the
  /// rest of the time (swiping through the queue, a plan committing and
  /// advancing to the next task, etc.), so most code never has to think
  /// about which one is authoritative. Not clamped to today when a task is
  /// overdue — an overdue-from-yesterday task genuinely shows "Yesterday".
  activeDate: string = $state(this.toDateStr(new Date()));
  /// Set by openEventInTriage when a calendar entry is clicked directly in
  /// Overview — shows that event's card in Triage even if it's already
  /// linked (normal day-gating only ever shows unlinked ones — see
  /// activeDayUnlinkedEvents), so re-visiting a linked entry offers a way
  /// to change which task it's linked to instead of just landing on
  /// whatever else that day happens to hold. Cleared by jumpToDate (any
  /// other navigation) and closeSearchPanel (done editing this one).
  pinnedEventId: string | null = $state(null);
  get focusIndex(): number {
    return this._focusIndex;
  }
  set focusIndex(v: number) {
    this._focusIndex = v;
    this.activeDate = this.queueTasks[v]?.dueOn ?? this.todayDateStr;
    this.rememberPosition();
  }

  /// Tasks just committed (planned/moved/split) during this Triage visit —
  /// hidden from the swipeable queue (queueTasks) so the loop moves on to
  /// the next thing instead of possibly showing the same task right back,
  /// but still fully present in `tasks` itself (still counted in workload,
  /// still shown on the day calendar, etc.). Cleared when the user leaves
  /// Triage for Settings/Overview and comes back — see closeSettings/
  /// closeOverview — not on every commit, so a whole planning session
  /// doesn't creep back in piecemeal.
  private justPlannedIds: string[] = $state([]);
  /// "Tasks without Due Date" in Overview opens this same swipeable Triage
  /// loop, just fed from tasksWithoutDueDate instead — "I don't know what
  /// to do, let's scroll through my backlog." See reviewBacklog().
  reviewingBacklog = $state(false);
  get queueTasks(): Task[] {
    const source = this.reviewingBacklog ? this.tasksWithoutDueDate : this.tasks;
    return this.justPlannedIds.length === 0 ? source : source.filter((t) => !this.justPlannedIds.includes(t.id));
  }

  dragX = $state(0);
  dragging = $state(false);

  editingHours = $state(false);
  hoursDraft = $state(0);

  editingRestId: string | null = $state(null);
  restHoursDraft = $state(0);

  /// A display preference — collapsing "Up next" frees up vertical room for
  /// the focus card's own expanded details (see Triage.svelte), for someone
  /// who'd rather see more about the one task in front of them than a
  /// preview of what's coming after it. Synced via Settings (see patchSettings
  /// below and me.settings.upNextCollapsed's hydration) so the choice
  /// follows the user across devices rather than resetting to shown on a
  /// different one; the localStorage read here is just the pre-boot
  /// placeholder until /api/me's real value lands.
  upNextCollapsed: boolean = $state(localStorage.getItem('upNextCollapsed') === '1');
  toggleUpNextCollapsed() {
    this.upNextCollapsed = !this.upNextCollapsed;
    localStorage.setItem('upNextCollapsed', this.upNextCollapsed ? '1' : '0');
    void this.patchSettings({ upNextCollapsed: this.upNextCollapsed });
  }

  /// The extra detail shown alongside taskDetails below — description,
  /// collaborators, creation date — once "Up next" is collapsed. Fetched on
  /// demand per task (see loadTaskDetails), not part of the bulk task list.
  taskDetails: TaskDetails | null = $state(null);
  taskDetailsLoading = $state(false);
  private taskDetailsForId: string | null = null;
  /// Triage.svelte calls this from a $effect keyed on the focus task's id
  /// (only while upNextCollapsed — no reason to spend the request
  /// otherwise) rather than this class reacting on its own: a plain class
  /// field write isn't itself inside any effect's dependency tracking, so
  /// there'd be nothing to actually notice "the focus task changed" from
  /// in here.
  async loadTaskDetails(taskId: string) {
    if (this.taskDetailsForId === taskId) return; // already have it or already loading it
    this.taskDetailsForId = taskId;
    this.taskDetails = null;
    this.taskDetailsLoading = true;
    try {
      const details = await api.get<TaskDetails>(`/api/tasks/${encodeURIComponent(taskId)}/details`);
      if (this.taskDetailsForId !== taskId) return; // superseded by a newer focus change
      this.taskDetails = details;
      this.taskDetailsLoading = false;
    } catch {
      // Not worth a toast — the rest of the card still works fine without
      // this detail, this just leaves that one section blank. Checked
      // *before* clearing taskDetailsForId below, not after (in a finally)
      // — clearing it first and then checking it as the "is this still
      // current" guard made every failure look superseded by itself,
      // leaving taskDetailsLoading stuck true forever.
      if (this.taskDetailsForId !== taskId) return;
      this.taskDetailsForId = null;
      this.taskDetailsLoading = false;
    }
  }

  /// The focus card's "Move to a different project or subtask" panel —
  /// re-files an *existing* task, analogous to how an unlinked calendar
  /// entry gets filed under a project/parent (openAddPanel/openLinkPanel
  /// above), just reusing the same search/typeahead machinery against a
  /// task id instead of an event id. Pinned at open time rather than read
  /// fresh from focusTaskRaw at select-time, same reasoning as every other
  /// pinned-id fix this session — the focus could in principle move on
  /// while this panel is still open.
  taskRefileId: string | null = $state(null);
  openTaskRefilePanel() {
    const task = this.focusTaskRaw;
    if (!task) return;
    this.taskRefileId = task.id;
    this.searchQuery = '';
    void this.runTypeahead();
  }
  searchResultsForRefile(): { label: string; typeLabel: string; onSelect: () => void }[] {
    const taskId = this.taskRefileId;
    if (!taskId) return [];
    const RESULT_LIMIT = 8;
    const query = this.searchQuery.trim().toLowerCase();
    if (this.typeaheadOk) {
      return this.typeaheadResults
        .filter((r) => r.gid !== taskId)
        .map((r) =>
          r.resourceType === 'project'
            ? { label: r.name, typeLabel: 'Project', onSelect: () => this.refileTaskToProject(taskId, r.gid, r.name) }
            : { label: r.name, typeLabel: 'Subtask of', onSelect: () => this.refileTaskAsSubtask(taskId, r.gid, r.name) },
        )
        .slice(0, RESULT_LIMIT);
    }
    const rest = [
      ...this.projects
        .filter((p) => !query || p.name.toLowerCase().includes(query))
        .map((p) => ({ label: p.name, typeLabel: 'Project', onSelect: () => this.refileTaskToProject(taskId, p.gid, p.name) })),
      ...this.tasks
        .filter((t) => t.id !== taskId && (!query || t.name.toLowerCase().includes(query)))
        .map((t) => ({ label: t.name, typeLabel: 'Subtask of', onSelect: () => this.refileTaskAsSubtask(taskId, t.id, t.name) })),
    ];
    return rest.slice(0, RESULT_LIMIT);
  }
  private async refreshRefiledTask(taskId: string) {
    try {
      const res = await api.post<{ tasks: Record<string, Task | null> }>('/api/tasks/refresh-by-gid', { gids: [taskId] });
      const updated = res.tasks[taskId];
      if (!updated) return;
      if (this.tasks.some((t) => t.id === taskId)) this.tasks = this.tasks.map((t) => (t.id === taskId ? updated : t));
      if (this.tasksWithoutDueDate.some((t) => t.id === taskId)) {
        this.tasksWithoutDueDate = this.tasksWithoutDueDate.map((t) => (t.id === taskId ? updated : t));
      }
    } catch {
      // Best-effort — the refile itself already succeeded; the breadcrumb
      // just won't reflect it until the next full refresh.
    }
  }
  async refileTaskToProject(taskId: string, projectGid: string, projectName: string) {
    const name = this.tasks.find((t) => t.id === taskId)?.name ?? this.tasksWithoutDueDate.find((t) => t.id === taskId)?.name ?? 'task';
    try {
      await api.post(`/api/tasks/${encodeURIComponent(taskId)}/refile`, { target: { projectGid } });
      trackEvent('Task', 'Refiled to Project');
      this.closeSearchPanel();
      await this.refreshRefiledTask(taskId);
      this.showToast(`Added "${name}" to ${projectName} · synced to Asana`);
    } catch (err) {
      this.reportError(err, 'Could not move this task in Asana');
    }
  }
  async refileTaskAsSubtask(taskId: string, parentGid: string, parentName: string) {
    const name = this.tasks.find((t) => t.id === taskId)?.name ?? this.tasksWithoutDueDate.find((t) => t.id === taskId)?.name ?? 'task';
    try {
      await api.post(`/api/tasks/${encodeURIComponent(taskId)}/refile`, { target: { parentGid } });
      trackEvent('Task', 'Refiled as Subtask');
      this.closeSearchPanel();
      await this.refreshRefiledTask(taskId);
      this.showToast(`Moved "${name}" under "${parentName}" · synced to Asana`);
    } catch (err) {
      this.reportError(err, 'Could not move this task in Asana');
    }
  }

  workloadDays: WorkloadDay[] = $state(buildSkeletonWorkloadDays(new Date()));

  laterDayKey: string | null = $state(null);
  customDateValue = $state('');
  customDayLabel = $state('');
  planTodaySlots: string[] = $state([]);
  laterSlots: string[] = $state([]);
  todaySlotsLoading = $state(false);
  laterSlotsLoading = $state(false);
  todayOutlookEvents: OutlookBlock[] = $state([]);
  laterOutlookEvents: OutlookBlock[] = $state([]);

  breakNameDraft = $state('');
  breakTimeSlot: string | null = $state(null);
  breakDuration = $state(1);
  breakTimeSlots: string[] = $state([]);

  prefStartTime = $state('09:00');
  prefEndTime = $state('18:00');
  bufferMinutes = $state(10);
  timezone = $state('UTC');
  skipDayFullWarning = $state(false);
  confirmDoubleBooking = $state(true);

  /// Whether this *user* has completed onboarding (welcome carousel +
  /// workday setup) — gates both: unset shows the welcome carousel ahead of
  /// a fresh sign-in (see boot()'s 401 branch), and routes the very first
  /// real arrival at Triage through workday setup instead (see
  /// enterTriage/enterTriageNow). Synced via Settings (see patchSettings and
  /// me.settings.hasOnboarded's hydration in boot) so signing in on a second
  /// device doesn't ask again — onboarding is a property of the account, not
  /// of the browser it was first done in. The localStorage mirror kept
  /// alongside it exists only for the one decision that happens *before*
  /// there's a session to read the account value from: welcome-carousel vs
  /// plain login on a 401.
  private hasOnboarded: boolean = $state(localStorage.getItem('hasOnboarded') === '1');
  private setHasOnboarded(v: boolean) {
    this.hasOnboarded = v;
    localStorage.setItem('hasOnboarded', v ? '1' : '0');
  }

  // --- onboarding: welcome carousel ---
  onbSlide: 0 | 1 | 2 = $state(0);
  get onbCtaLabel(): string {
    return this.onbSlide === 2 ? 'Get started' : 'Next';
  }
  nextOnboardingSlide() {
    if (this.onbSlide === 2) {
      this.finishWelcome();
      return;
    }
    this.onbSlide = ((this.onbSlide + 1) as 0 | 1 | 2);
  }
  prevOnboardingSlide() {
    if (this.onbSlide > 0) this.onbSlide = ((this.onbSlide - 1) as 0 | 1 | 2);
  }
  skipOnboarding() {
    this.finishWelcome();
  }
  /// "Skip onboarding" and "Get started" (last slide) both land here —
  /// welcome is only ever reached from boot()'s 401 branch, so the
  /// unauthenticated check already happened; no need to re-hit /api/me,
  /// just move on to the real sign-in screen.
  private finishWelcome() {
    this.screen = 'login';
  }

  // --- onboarding: workday setup ---
  workdayHours: number = $state(6);
  workdayFrameIndex: number = $state(WORKDAY_DEFAULT_FRAME_INDEX);
  /// The 13 selectable start times, each spanning workdayHours long — a
  /// fixed set of half-hour anchors (06:00 through 12:00), not literally
  /// re-picked per hour count, so the list stays a stable, memorizable
  /// shape as the user adjusts the stepper above it.
  get workdayFrames(): { label: string; start: string; end: string }[] {
    return WORKDAY_FRAME_STARTS.map((start) => {
      const end = addHoursToHHMM(start, this.workdayHours);
      return { label: `${hhmmDisplay(start)} – ${hhmmDisplay(end)}`, start, end };
    });
  }
  get workdaySummary(): string {
    const f = this.workdayFrames[this.workdayFrameIndex];
    return `${roundHours(this.workdayHours)} h of planned work per day · ${f.label}`;
  }
  decWorkdayHours() {
    this.workdayHours = Math.max(1, this.workdayHours - 1);
  }
  incWorkdayHours() {
    this.workdayHours = Math.min(12, this.workdayHours + 1);
  }
  selectWorkdayFrame(i: number) {
    this.workdayFrameIndex = i;
  }
  /// Only ever reached mid-onboarding (see enterTriage's gate) — there's no
  /// real "back" target once a returning user somehow lands here again
  /// (hasOnboarded already true), but that's a harmless one-tap detour:
  /// loginSecondary's own Skip re-enters via skipSecondaryProvider, and
  /// hasOnboarded being true by then sends it straight past this screen.
  onBackFromWorkday() {
    this.screen = 'loginSecondary';
  }
  /// Approximates the account's *current* prefStartTime/prefEndTime (already
  /// loaded from /api/me by the time this runs — see enterTriage) as a
  /// workdayHours + nearest-anchor selection, so anyone who reaches this
  /// screen with a schedule already set sees it reflected rather than the
  /// bare 6hrs/9-17 default — confirming unchanged then writes back the same
  /// values instead of silently overwriting a custom schedule. Load-bearing
  /// mainly for a genuinely new user who set a schedule in Settings before
  /// ever finishing onboarding; the cross-device case it used to cover is
  /// gone now that hasOnboarded is account-level.
  private seedWorkdayFromCurrentPrefs() {
    const toMin = (hhmm: string) => {
      const [h, m] = hhmm.split(':').map(Number);
      return h * 60 + m;
    };
    const startMin = toMin(this.prefStartTime);
    const endMin = toMin(this.prefEndTime);
    const hours = Math.round((endMin - startMin) / 60);
    this.workdayHours = Math.min(12, Math.max(1, hours || 6));
    let bestIdx = WORKDAY_DEFAULT_FRAME_INDEX;
    let bestDiff = Infinity;
    WORKDAY_FRAME_STARTS.forEach((s, i) => {
      const diff = Math.abs(toMin(s) - startMin);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    });
    this.workdayFrameIndex = bestIdx;
  }
  async onConfirmWorkday() {
    const f = this.workdayFrames[this.workdayFrameIndex];
    this.prefStartTime = f.start;
    this.prefEndTime = f.end;
    // Onboarding is finished the moment this is confirmed — folded into the
    // same PUT as the times rather than left to enterTriageNow's own gate
    // below, purely to avoid two settings writes racing on one row.
    this.setHasOnboarded(true);
    void this.patchSettings({ prefStartTime: f.start, prefEndTime: f.end, hasOnboarded: true });
    this.showToast(`Workday set to ${f.label}`);
    await this.enterTriageNow();
  }

  activePanelEventId: string | null = $state(null);
  activePanelMode: 'add' | 'link' | null = $state(null);
  searchQuery = $state('');
  events: CalendarEvent[] = $state([]);

  pendingPlan: PendingPlan | null = $state(null);
  pendingSlotPlan: PendingSlotPlan | null = $state(null);
  conflictItems: ConflictItem[] = $state([]);
  pendingEventLink: PendingEventLink | null = $state(null);
  pendingHoursConflict: PendingHoursConflict | null = $state(null);
  pendingIgnoreTitlePrompt: PendingIgnoreTitlePrompt | null = $state(null);

  toastMsg: string | null = $state(null);

  /// Bumped (never reset) each time a day gets fully planned, so the UI can
  /// key a confetti burst off it — incrementing rather than a boolean means
  /// two celebrations back-to-back both restart the animation instead of the
  /// second one being a no-op because "celebrating" was already true.
  celebrationKey = $state(0);
  /// What the burst is celebrating (e.g. "Today is fully planned!") — set
  /// alongside celebrationKey, see bumpWorkloadLocally.
  celebrationLabel = $state('');

  // --- derived ---
  get focusTaskRaw(): Task | null {
    return this.queueTasks.length > 0 ? this.queueTasks[this.focusIndex] : null;
  }
  get hasFocusTask() {
    return this.queueTasks.length > 0;
  }
  get todayWorkload(): WorkloadDay | null {
    return this.workloadDays.find((d) => d.key === 'today') ?? null;
  }
  get todayRatio() {
    const t = this.todayWorkload;
    return t ? t.planned / t.capacity : 0;
  }
  /// Grey while the workload behind this badge is being (re)fetched, or
  /// before it's ever loaded at all — showing green by default in that gap
  /// would misleadingly read as "you're under capacity" when the truth is
  /// just "unknown yet".
  get todayBadgeBg() {
    if (this.workloadLoading || !this.todayWorkload?.loaded) return 'var(--color-text-muted)';
    return this.todayRatio >= 1 ? 'var(--color-feedback-wrong)' : 'var(--color-feedback-correct)';
  }
  get todayBadgeLabel() {
    const t = this.todayWorkload;
    return t?.loaded ? `${roundHours(t.planned)}/${roundHours(t.capacity)}h` : '';
  }
  /// The user's own configured timezone (Settings → Timezone) — not the
  /// device's ambient one, which can silently differ from it (most
  /// obviously while traveling). This is *the* fix for "today"/"tomorrow"
  /// disagreeing with a task's own (genuinely timezone-independent, Asana-
  /// assigned) due date — see app/src/lib/tz.ts.
  private get todayDateStr(): string {
    return dateStrInTz(new Date(), this.timezone);
  }
  private get yesterdayDateStr(): string {
    return addDaysToDateStr(this.todayDateStr, -1);
  }
  /// Tasks due today, by Asana's due date (dueOn — set whether or not a
  /// specific time is attached), independent of the "unplanned if no time"
  /// triage-queue rule elsewhere in the app.
  private get tasksDueToday(): Task[] {
    const todayStr = this.todayDateStr;
    return this.tasks.filter((t) => t.dueOn === todayStr);
  }
  /// Every task whose due date has already passed — the same definition
  /// navigableDates uses, exposed directly for Overview's "Past days" row
  /// (see focusPastDays).
  /// Return type keeps the non-null `dueOn` the filter below establishes —
  /// declaring it as a plain Task[] threw that narrowing away, leaving
  /// every caller (navigableDates, focusPastDays) to either re-assert it
  /// with a `!` or fail to compile.
  get overdueTasks(): (Task & { dueOn: string })[] {
    const todayStr = this.todayDateStr;
    return this.tasks.filter((t): t is Task & { dueOn: string } => !!t.dueOn && t.dueOn < todayStr);
  }
  /// Every date the queue-nav arrows and Overview's day rows can land on:
  /// each concrete named workload day (today..day5) whether or not it has
  /// any task or event yet (see focusQueueForDay), plus any earlier date
  /// that still has an overdue task pending — so "Yesterday" and further
  /// back stay reachable instead of being folded into today. The aggregate
  /// "Next week" bucket isn't included: it's a 7-day range, not one date.
  private get navigableDates(): string[] {
    const named = this.workloadDays.filter((d): d is WorkloadDay & { date: string } => !!d.date).map((d) => d.date);
    const overdue = this.overdueTasks.map((t) => t.dueOn);
    return [...new Set([...overdue, ...named])].sort();
  }
  /// Points the Triage screen at a specific date — focusIndex follows along
  /// if that date has a task (so the existing plan/split/remove-due-date
  /// actions keep operating on the right one), but activeDate is set
  /// either way, so a date with no task at all (just events, or nothing)
  /// is still reachable and displayed.
  private jumpToDate(date: string) {
    this.pinnedEventId = null;
    const idx = this.queueTasks.findIndex((t) => t.dueOn === date);
    if (idx >= 0) this.focusIndex = idx;
    this.activeDate = date;
    this.rememberPosition();
  }

  // --- where triage was left off ---
  /// Reopening the app shouldn't start the whole queue over from its oldest
  /// overdue task when you were halfway through a day's worth of triage
  /// minutes earlier — a reload, an iOS PWA getting evicted from memory, or
  /// just closing and coming back. The pair that defines "where you were" is
  /// exactly what Triage renders from: the focused task and the day on
  /// screen (which aren't always the same day — see jumpToDate), so both are
  /// stored, and both get restored together.
  ///
  /// Deliberately same-day only: a position from yesterday describes a day's
  /// planning that's over, and restoring it would open the app looking at a
  /// past date instead of what's actually due now. `savedOn` is the user's
  /// own timezone's date (todayDateStr), not the device's, matching every
  /// other "which day is it" decision in here.
  ///
  /// localStorage rather than the account (unlike settings): this is about
  /// one device's in-progress session, and syncing it would have a phone
  /// yank the laptop's queue to some other day mid-triage.
  private static readonly POSITION_KEY = 'triagePosition';
  /// Set at boot from storage, applied as soon as a task batch contains the
  /// task it names, then cleared — see applyPendingRestore for why it can
  /// take more than one batch.
  private pendingRestore: { date: string; focusId: string | null } | null = null;
  /// True only while a streamed task batch is being applied — see
  /// rememberPosition, which distinguishes those writes from the user's own.
  private applyingBatch = false;
  private rememberPosition() {
    // The backlog is a mode, not a day (its tasks have no due date at all),
    // so leave whatever date-based position was remembered before entering
    // it intact — coming back to the app lands on the day being triaged,
    // not in the middle of a backlog review.
    if (this.reviewingBacklog) return;
    // Boot's own focus writes (the index-0 default, a sync's resyncFocus,
    // the restore itself) aren't the user going anywhere — they must
    // neither overwrite the stored position nor count as the user having
    // moved, below.
    if (this.applyingBatch) return;
    // A user who started triaging while the rest of the queue was still
    // streaming in has already answered the question "where should this
    // session resume" — dropping the pending restore here stops a later
    // batch from yanking them back to where the *last* session was.
    this.pendingRestore = null;
    if (this.queueTasks.length === 0) return;
    try {
      localStorage.setItem(
        PlannerStore.POSITION_KEY,
        JSON.stringify({ savedOn: this.todayDateStr, date: this.activeDate, focusId: this.queueTasks[this._focusIndex]?.id ?? null }),
      );
    } catch {
      // Storage full or blocked (private browsing) — losing the position is
      // a worse next launch, not a broken one.
    }
  }
  /// Reads the stored position into pendingRestore, for bootRefreshTasks to
  /// call *before* the first batch lands (that batch's own `focusIndex = 0`
  /// would otherwise overwrite what's stored through rememberPosition).
  private loadStoredPosition() {
    this.pendingRestore = null;
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(PlannerStore.POSITION_KEY);
    } catch {
      return;
    }
    if (!raw) return;
    try {
      const p = JSON.parse(raw) as { savedOn?: unknown; date?: unknown; focusId?: unknown };
      if (typeof p.date !== 'string' || p.savedOn !== this.todayDateStr) return;
      this.pendingRestore = { date: p.date, focusId: typeof p.focusId === 'string' ? p.focusId : null };
    } catch {
      // Corrupt entry — just start from the top of the queue.
    }
  }
  /// Puts focus and the visible day back where they were, once the streamed
  /// boot batches actually contain the task in question. The early batches
  /// are a best-effort partial queue (see applyTaskBatch), so "not found
  /// yet" isn't the same as "gone" — keep waiting until the final batch,
  /// and only then fall back: to any task still on that day, or, if that
  /// day is empty too (everything on it was completed elsewhere since),
  /// to the top of the queue like any other fresh start.
  private applyPendingRestore(final: boolean): boolean {
    const p = this.pendingRestore;
    if (!p) return false;
    const byId = p.focusId ? this.queueTasks.findIndex((t) => t.id === p.focusId) : -1;
    if (byId === -1 && !final) return false;
    this.pendingRestore = null;
    const idx = byId !== -1 ? byId : this.queueTasks.findIndex((t) => t.dueOn === p.date);
    if (idx === -1) return false;
    this.focusIndex = idx;
    // focusIndex's own follow-along just set activeDate to that task's due
    // date; the day that was actually on screen wins, since the two can
    // legitimately differ (a date-nav arrow onto a day with no task).
    this.activeDate = p.date;
    return true;
  }
  /// The active day's calendar events that haven't been linked to a task
  /// (or added as one) yet — these gate the Triage focus card ahead of any
  /// task on that same day (see Triage.svelte), since an event's time is
  /// already fixed on the calendar, unlike a task that still needs a slot
  /// picked for it. Follows activeDate rather than being pinned to literal
  /// today, so jumping to another day (Overview's day rows) or crossing a
  /// day boundary (goPrev/goNext) surfaces that day's events too, not just
  /// today's. Ignored events never reach here — the server excludes them
  /// from /api/calendar/events entirely.
  get activeDayUnlinkedEvents(): CalendarEvent[] {
    const active = this.activeDate;
    return this.events.filter((e) => !e.linked && this.toLocalDateStr(e.start) === active);
  }
  /// Would Triage actually render a card if `date` were the active day, as
  /// things stand right now? True when the current focus task is on it (the
  /// task card) or an unlinked event of that day is still pending (the event
  /// gate ahead of it) — i.e. the two things Triage checks itself. Used by
  /// commitPlanLocally to decide whether keeping the user on the day they
  /// were triaging leaves them looking at anything at all. Backlog tasks
  /// have no due date and Triage suppresses the event gate there, so no date
  /// qualifies while reviewing the backlog.
  private dayStillShowsSomething(date: string): boolean {
    if (this.reviewingBacklog) return false;
    if (this.queueTasks[this.focusIndex]?.dueOn === date) return true;
    return this.events.some((e) => !e.linked && this.toLocalDateStr(e.start) === date);
  }
  /// Shared by queueLabel, Triage's date-nav header and its Up Next
  /// day-section headers — same "which named bucket (or Yesterday, or a
  /// formatted date) does this date fall under" logic everywhere, no
  /// clamping: an overdue task keeps its own real due date rather than
  /// being folded into "Today".
  dayLabelFor(dueOn: string | null): string {
    if (!dueOn) return '';
    const namedDay = this.workloadDays.find((d) => d.date === dueOn);
    if (namedDay) return namedDay.label;
    if (dueOn === this.yesterdayDateStr) return 'Yesterday';
    return monthDayOfDateStr(dueOn);
  }
  get queueLabel() {
    if (this.reviewingBacklog) {
      const n = this.queueTasks.length;
      return `Backlog - ${n} task${n === 1 ? '' : 's'} without a due date`;
    }
    const dateLabel = this.dayLabelFor(this.activeDate);
    // How many of today's tasks are still ahead in the queue — from the
    // current focus (inclusive) to the end, not "still missing a time":
    // a task already given a time hasn't actually been *traversed* yet if
    // you haven't swiped past it, so it still counts. Matches queueTasks'
    // own ordering/filtering (justPlannedIds excluded) rather than
    // re-deriving "done" from dueAt, which counted a plan-today'd-but-not-
    // yet-advanced-past task as already handled.
    const remaining = this.queueTasks.slice(this.focusIndex).filter((t) => t.dueOn === this.activeDate).length;
    return `${dateLabel} - ${remaining} task${remaining === 1 ? '' : 's'} left to traverse`;
  }
  get chosenDayLabel() {
    if (this.laterDayKey === 'custom') return this.customDayLabel;
    return this.workloadDays.find((d) => d.key === this.laterDayKey)?.label ?? '';
  }
  get planTargetLabel() {
    const t = this.planFlowTask;
    return t ? `${t.name} · needs ${fmtHours(t.hours)}` : '';
  }

  // --- toast ---
  toastAction: ToastAction | null = $state(null);
  toastRetry: { secondsLeft: number; onRetry: () => void } | null = $state(null);
  /// `action` gets its own longer window (5s vs 2.6s) since it takes a
  /// moment to notice there's something to tap, on top of reading the
  /// message itself.
  showToast(msg: string, action?: ToastAction) {
    clearTimeout(toastTimer);
    clearInterval(toastRetryInterval);
    this.toastMsg = msg;
    this.toastAction = action ?? null;
    this.toastRetry = null;
    toastTimer = setTimeout(() => {
      this.toastMsg = null;
      this.toastAction = null;
    }, action ? 5000 : 2600);
  }
  /// An error toast that counts down and retries on its own unless the user
  /// steps in — "Abort" cancels for good, "Retry now" skips the wait. Used
  /// for failures worth self-healing from without requiring the user to
  /// notice and tap a plain "Retry" button, most importantly the boot-time
  /// task load: staying broken there means an empty Triage screen until
  /// someone happens to tap Retry.
  showRetryToast(msg: string, onRetry: () => void, seconds = 3) {
    clearTimeout(toastTimer);
    clearInterval(toastRetryInterval);
    this.toastMsg = msg;
    this.toastAction = null;
    this.toastRetry = { secondsLeft: seconds, onRetry };
    toastRetryInterval = setInterval(() => {
      if (!this.toastRetry) return;
      if (this.toastRetry.secondsLeft <= 1) this.retryNow();
      else this.toastRetry = { ...this.toastRetry, secondsLeft: this.toastRetry.secondsLeft - 1 };
    }, 1000);
  }
  retryNow() {
    const retry = this.toastRetry;
    this.dismissToast();
    retry?.onRetry();
  }
  abortRetry() {
    this.dismissToast();
  }
  dismissToast() {
    clearTimeout(toastTimer);
    clearInterval(toastRetryInterval);
    this.toastMsg = null;
    this.toastAction = null;
    this.toastRetry = null;
  }

  private reportError(err: unknown, fallback: string, action?: ToastAction) {
    const msg = err instanceof ApiError ? err.message : fallback;
    this.showToast(msg, action);
  }
  /// Same idea as reportError, but for failures that should self-heal via
  /// showRetryToast above instead of a plain single "Retry" action.
  private reportRetryableError(err: unknown, fallback: string, onRetry: () => void) {
    const msg = err instanceof ApiError ? err.message : fallback;
    this.showRetryToast(msg, onRetry);
  }
  /// Best-effort report to the server's task-load diagnostic log (see
  /// server/src/lib/taskLoadLog.ts) for "Could not load tasks from Asana"
  /// failures specifically — a plain `catch` + toast leaves no trace once
  /// the toast disappears, which makes an intermittent, hard-to-reproduce
  /// failure (e.g. right after reopening the app) effectively unfalsifiable
  /// without the user noticing and describing it in the moment. An
  /// ApiError means the request reached the server and got a real error
  /// response back (already logged server-side too, from that same
  /// request — this call is still useful for correlating the two); any
  /// other error (a bare fetch() rejection) means it never reached the
  /// server at all, which the server-side log alone could never capture.
  private logTaskLoadFailure(phase: 'boot' | 'refresh', err: unknown) {
    api
      .post('/api/tasks/client-log', {
        phase,
        message: err instanceof Error ? err.message : String(err),
        errorType: err instanceof ApiError ? 'server' : 'network',
        online: typeof navigator !== 'undefined' ? navigator.onLine : undefined,
      })
      .catch(() => {});
  }
  /// Best-effort report to the server's general anomaly log (see
  /// server/src/lib/anomalyLog.ts) — for defensive guards elsewhere in this
  /// file that fire on a branch that's only ever meant to run if some
  /// assumption didn't hold (a stale pendingSlotPlan on a fast double-tap
  /// was the bug this was built to have caught early — see
  /// resolveConflictAnyway). `area` should be specific enough to grep for
  /// this exact call site alone, e.g. "resolveConflictAnyway.noPendingPlan".
  private logAnomaly(area: string, message: string, context?: Record<string, unknown>) {
    api.post('/api/diagnostics/anomaly', { area, message, context }).catch(() => {});
    // A repeated stale/duplicate invocation like this is exactly the
    // signature a stuck-WKWebView-frame bug leaves behind (see App.svelte's
    // forceRepaint): the tap's own handler runs fine and finds state that
    // already moved on, while the screen the user can actually see never
    // caught up — confirmed live via this exact log (resolveConflictAnyway/
    // resolveConflictChooseAnother firing on every stale tap of a SlotConflict
    // screen that had already resolved to Triage underneath). Nudging a
    // repaint here costs nothing on a genuine one-off double-tap, and gives
    // a real shot at unsticking the rarer case where it's the whole screen.
    window.dispatchEvent(new Event('day-planner:force-repaint'));
  }

  // --- render-error recovery ---
  /// Svelte treats an error thrown while *rendering* as fatal to that part
  /// of the tree: the update batch it was in is discarded, so the DOM stays
  /// frozen on whatever it last showed while the store happily keeps
  /// changing underneath. The result is a screen that looks alive, whose
  /// buttons still run their handlers (against state that has already moved
  /// on), and that never updates again until the app is force-reloaded —
  /// exactly the "stuck screen" reports this release is about, and why
  /// their signature was always a *stale* screen plus working buttons
  /// rather than an unresponsive one.
  ///
  /// The concrete trigger found was a duplicate key in Triage's "Up next"
  /// (each_key_duplicate — see sortedQueueOrder), now fixed at the source
  /// and again at the key. This is the layer behind both: a
  /// <svelte:boundary> in App.svelte routes any future render error here
  /// instead of letting it wedge the app, so the worst case becomes a
  /// blink and a server-side log entry naming the actual error.
  renderErrorMessage: string | null = $state(null);
  private lastRenderErrorAt = 0;
  /// Returns whether to attempt a silent automatic recovery. A single
  /// isolated failure is worth recovering from without bothering anyone;
  /// a second one right behind it means recovery isn't working, and
  /// retrying in a loop would be worse than showing the user a real
  /// "reload" button.
  noteRenderError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    this.renderErrorMessage = message;
    this.logAnomaly('render.boundary', 'A screen threw while rendering', {
      message,
      screen: this.screen,
      stack: error instanceof Error ? error.stack?.slice(0, 2000) : undefined,
    });
    const now = Date.now();
    const isolated = now - this.lastRenderErrorAt > 30_000;
    this.lastRenderErrorAt = now;
    return isolated;
  }
  /// Puts the store back into a shape a fresh render can plausibly succeed
  /// from before the boundary re-renders: re-establish the queue ordering
  /// every keyed list depends on, drop any half-finished flow, and land on
  /// Triage. Deliberately does *not* clear justPlannedIds — that's a
  /// visible, meaningful part of the session, and now that the ordering is
  /// repaired here it's no longer the hazard it was.
  recoverFromRenderError() {
    this.planFlowTaskId = null;
    this.pendingPlan = null;
    this.pendingSlotPlan = null;
    this.returnFromPlanLater = null;
    this.activePanelEventId = null;
    this.activePanelMode = null;
    this.activeEventPopupId = null;
    this.pinnedEventId = null;
    this.tasks = sortedQueueOrder(this.tasks);
    this.tasksWithoutDueDate = sortedQueueOrder(this.tasksWithoutDueDate);
    this.focusIndex = Math.min(this.focusIndex, Math.max(0, this.queueTasks.length - 1));
    // A boot that hasn't finished, an unauthenticated session, or a screen
    // that comes before Triage even has real data to show (welcome has no
    // auth yet; workday runs before bootRefreshTasks does) has no Triage to
    // fall back to — those screens stay where they are.
    const noTriageToFallBackTo: (typeof this.screen)[] = ['loading', 'welcome', 'login', 'loginSecondary', 'workday'];
    if (!noTriageToFallBackTo.includes(this.screen)) this.screen = 'triage';
  }

  // --- boot ---
  // Surfaced on the loading screen (see App.svelte) so the wait between
  // "app opened" and "first task visible" always shows *something*
  // happening. Every value this ever takes names a real step the server is
  // actually doing right now (see streamTasks' `phase` event and
  // listIncompleteAssignedTasks' onPhase in asana.ts) — this used to cycle
  // through a fixed set of generic phrases on a blind timer regardless of
  // what was actually happening server-side, which just meant the screen
  // kept changing without any of it being true.
  bootStatus = $state('Connecting to Asana…');

  // --- update notice ---
  // A PWA can sit open for days (see schedulePeriodicTaskRefresh's comment
  // on iOS not reliably firing resume events) — long enough to be running
  // noticeably older code than what's actually deployed. /api/version
  // reports the server's own build; a mismatch against this client's own
  // baked-in BUILD_ID means a newer build exists and a reload would pick
  // it up. Compares BUILD_ID, not GIT_COMMIT — GIT_COMMIT only changes on
  // a real `git commit`, so a whole stretch of uncommitted rebuilds (the
  // normal case while iterating on a feature, which is most of the time)
  // all share one commit hash and would never register as "different" to
  // a commit-only check, even though the running JS had genuinely changed
  // on every one of those rebuilds. BUILD_ID is unique on every single
  // rebuild.sh invocation regardless of git state (see its own comment).
  // `updateAvailableBuildId` is null until a mismatch is detected. Runs
  // independent of auth (called from boot(), not enterTriage()) so it
  // still surfaces on the Login screen.
  updateAvailableBuildId: string | null = $state(null);
  private dismissedUpdateBuildId: string | null = null;
  /// Not private — App.svelte's resume() also calls this directly, on the
  /// same background/foreground transition that triggers refreshTasks().
  async checkForUpdate() {
    if (BUILD_ID === 'dev') return; // no build step to be stale against
    try {
      // Belt-and-suspenders against the same iOS standalone-PWA caching
      // quirk reloadForUpdate works around: `cache: 'no-store'` is the
      // standards-compliant way to bypass HTTP caching for this fetch, and
      // the timestamp query param is a fallback that works even if that
      // option itself gets ignored (any cache lookup keyed on the full URL
      // simply can't have this exact URL from a previous call).
      const res = await fetch(`/api/version?_=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as { buildId: string };
      if (data.buildId && data.buildId !== BUILD_ID && data.buildId !== this.dismissedUpdateBuildId) {
        this.updateAvailableBuildId = data.buildId;
      }
    } catch {
      // transient network hiccup — the next periodic check retries
    }
  }
  private scheduleUpdateCheck() {
    void this.checkForUpdate();
    setInterval(() => void this.checkForUpdate(), 5 * 60_000);
  }
  dismissUpdateNotice() {
    this.dismissedUpdateBuildId = this.updateAvailableBuildId;
    this.updateAvailableBuildId = null;
  }
  /// Not a plain reload() — a standalone iOS home-screen PWA is known to
  /// serve reload() from WebKit's in-memory cache (showing the same stale
  /// build right back) even though the on-disk cache *does* get refreshed
  /// in the background, which is exactly why manually closing and
  /// reopening the app afterward picks up the update: by then the disk
  /// cache has already caught up, reload() itself just never showed it.
  /// That memory-cache short-circuit only kicks in for reloading the
  /// *identical* URL — navigating to a cache-busted one instead (a
  /// harmless extra query param) makes this a normal fresh navigation
  /// Safari has no reason to serve from memory, without needing the user
  /// to leave the app at all.
  reloadForUpdate() {
    const url = new URL(window.location.href);
    url.searchParams.set('_v', Date.now().toString());
    window.location.href = url.toString();
  }

  /// Settings' "Clear app caches & reload" — the last-resort "turn it off
  /// and on again" for a device whose stored state has gone bad, short of
  /// deleting and reinstalling the home-screen app (which on iOS is
  /// otherwise the only way to clear a standalone PWA's storage at all —
  /// there's no address bar and no site-settings UI to reach).
  ///
  /// Deliberately safe to press: everything that matters lives in Asana or
  /// on the server behind a session cookie, and cookies are *not* touched
  /// here — this must not log anyone out. What it drops is local-only:
  /// preferences (collapsed "Up next", dismissed day-full warnings, the
  /// backlog explainer), the boot-progress baselines, the HTTP/asset
  /// caches, and the service worker registration — so the next load
  /// fetches a genuinely fresh build rather than whatever a wedged cache
  /// was serving.
  ///
  /// Every step is individually guarded: an older browser without
  /// caches/serviceWorker, or a privacy mode that throws on storage
  /// access, must not stop the rest of the cleanup or the reload.
  async clearAppCaches() {
    const failures: string[] = [];
    const attempt = async (label: string, fn: () => void | Promise<unknown>) => {
      try {
        await fn();
      } catch {
        failures.push(label);
      }
    };
    await attempt('local storage', () => localStorage.clear());
    await attempt('session storage', () => sessionStorage.clear());
    await attempt('asset caches', async () => {
      if (!('caches' in window)) return;
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    });
    await attempt('service worker', async () => {
      if (!('serviceWorker' in navigator)) return;
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    });
    if (failures.length > 0) {
      // Reload anyway — a partial clear is still very likely to help, and
      // the whole point of this button is to be the thing that always does
      // *something*. Say what didn't work rather than claiming success.
      this.showToast(`Couldn't clear: ${failures.join(', ')} · reloading anyway`);
      setTimeout(() => this.reloadForUpdate(), 1200);
      return;
    }
    this.reloadForUpdate();
  }

  async boot() {
    this.bootStatus = 'Starting app…';
    // Measured across the whole boot, not just the task stream — /api/me,
    // the token refresh and the workload/calendar fetches all happen in
    // here too, and any of them can be the slow one. See recordBootDuration.
    this.bootStartedAt = Date.now();
    this.slowBootReported = false;
    this.scheduleUpdateCheck();
    const params = new URLSearchParams(window.location.search);
    const onboarding = params.get('onboarding') === 'secondary';
    // Strips onboarding=secondary once consumed below, and reloadForUpdate's
    // cache-busting _v param — neither means anything past this point, and
    // leaving them in the URL bar would persist across a plain refresh.
    if (window.location.search) {
      window.history.replaceState(null, '', window.location.pathname);
    }

    let me: MeResponse;
    try {
      me = await api.get<MeResponse>('/api/me');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        // A device that's never once reached Triage gets the welcome
        // carousel ahead of the sign-in form; a returning-but-logged-out
        // one (session expired, signed out) goes straight to login — the
        // carousel already did its job for them.
        this.screen = this.hasOnboarded ? 'login' : 'welcome';
        return;
      }
      this.bootError = err instanceof Error ? err.message : 'Failed to load';
      return;
    }

    this.primaryProvider = me.primaryProvider;
    this.asanaConnected = me.asanaConnected;
    this.outlookConnected = me.outlookConnected;
    this.asanaAccountLabel = me.asanaAccountLabel;
    this.outlookAccountLabel = me.outlookAccountLabel;
    setAnalyticsUserId(me.asanaEmail);
    this.prefStartTime = me.settings.prefStartTime;
    this.prefEndTime = me.settings.prefEndTime;
    this.bufferMinutes = me.settings.bufferMinutes;
    this.timezone = me.settings.timezone;
    this.skipDayFullWarning = me.settings.skipDayFullWarning;
    this.confirmDoubleBooking = me.settings.confirmDoubleBooking;
    this.upNextCollapsed = me.settings.upNextCollapsed;
    localStorage.setItem('upNextCollapsed', this.upNextCollapsed ? '1' : '0');
    // The account is the source of truth from here on — a device that has
    // never seen onboarding but whose user already finished it elsewhere
    // goes straight to Triage, and the localStorage mirror is corrected to
    // match so the pre-auth branch above agrees on the next cold start.
    this.setHasOnboarded(me.settings.hasOnboarded);

    if (onboarding && (!me.asanaConnected || !me.outlookConnected)) {
      this.screen = 'loginSecondary';
      return;
    }

    await this.enterTriage();
  }

  /// Routes to Triage — except the very first time this device ever gets
  /// here, which detours through workday setup instead (see hasOnboarded's
  /// own comment for why that's safe to fire more than once in practice).
  /// Both boot()'s direct success path and skipSecondaryProvider() call
  /// this; workday's own Confirm calls enterTriageNow directly, once past
  /// the gate.
  private async enterTriage() {
    if (!this.hasOnboarded) {
      this.seedWorkdayFromCurrentPrefs();
      this.screen = 'workday';
      return;
    }
    await this.enterTriageNow();
  }

  private async enterTriageNow() {
    if (!this.hasOnboarded) {
      this.setHasOnboarded(true);
      void this.patchSettings({ hasOnboarded: true });
    }
    // Workload doesn't gate entering triage — it fills in the header badges
    // once it resolves, same as any other in-app refresh.
    void this.refreshWorkload();
    // The active day's unlinked calendar events gate the task queue (see
    // activeDayUnlinkedEvents) — needs to be loaded before Triage renders,
    // not just when Overview happens to be opened.
    void this.refreshEvents();
    this.scheduleMidnightRefresh();
    this.schedulePeriodicTaskRefresh();
    // Tried making this fire-and-forget (rendering Triage immediately,
    // populating tasks in place) — worse in practice: a real device that
    // hit a genuine slow/stalled fetch landed on a Triage screen that
    // *looked* functional but had nothing in it, with no obvious "this is
    // still loading, here's why" the way the dedicated loading screen's
    // bootStatus/stuck-retry affordance gives. A single API call not
    // blocking the app is the right instinct, but the actual fix for the
    // underlying slowness is removing the redundant work causing it (see
    // asana.ts's inFlightTaskFetches), not hiding the wait behind a screen
    // that can't clearly say anything went wrong.
    await this.bootRefreshTasks();
  }

  /// Backstop against `tasks` silently going stale for good in a long-lived
  /// session — the app's *only* other resync triggers are a genuine reload
  /// (boot) and background/foreground transitions (App.svelte's resume()),
  /// and iOS is known to not reliably fire those for a standalone PWA (see
  /// resume()'s own comment). A tab/PWA left open continuously for days,
  /// with neither ever firing, would otherwise keep showing a task Asana
  /// itself has long since marked complete — this is what that looked
  /// like when it happened. 15 minutes: frequent enough that "stale for
  /// days" can't recur, cheap enough not to matter against Asana's rate
  /// limits for a single-user tool.
  private schedulePeriodicTaskRefresh() {
    setInterval(() => {
      if (this.asanaConnected) void this.refreshTasks();
    }, 15 * 60_000);
  }

  /// workloadDays' buckets (today/tomorrow/day2../nextweek) are computed
  /// once — at boot, or whenever something happens to call refreshWorkload
  /// — and don't shift on their own after that. Left open across midnight
  /// (e.g. starting the app at 23:40 and working past 00:00), the day that
  /// *was* "tomorrow" is now today, but nothing had re-fetched workloadDays
  /// to notice — so the header/Overview/"When later?" kept labeling actual
  /// today as "Tomorrow" (they look up a bucket by matching today's date
  /// string against workloadDays' stale date fields). Reschedules itself
  /// for the following midnight every time it fires.
  private scheduleMidnightRefresh() {
    const now = new Date();
    // Midnight in the user's own configured timezone, not the device's
    // ambient one — same reasoning as todayDateStr above. A device whose
    // local midnight lands hours away from the configured zone's own
    // (traveling, most obviously) would otherwise fire this at the wrong
    // wall-clock moment relative to what "today" actually means here.
    const nextMidnight = new Date(zonedMidnightUtc(addDaysToDateStr(this.todayDateStr, 1), this.timezone).getTime() + 5_000);
    setTimeout(() => {
      if (this.asanaConnected) void this.refreshWorkload();
      else this.workloadDays = buildSkeletonWorkloadDays(new Date());
      this.scheduleMidnightRefresh();
    }, nextMidnight.getTime() - now.getTime());
  }

  // --- boot-time task loading progress ---
  // A "crowded" Asana workspace can mean many paginated requests plus
  // per-subtask breadcrumb lookups server-side — genuinely multi-second
  // work the plain GET /api/tasks used by refreshTasks() gives no
  // visibility into. Only the boot path uses this SSE variant; every other
  // refresh (after committing a plan, etc.) is fast enough in practice and
  // isn't shown on a loading screen anyway, so it keeps using the simple GET.
  //
  // Rather than wait for the whole (possibly large, breadcrumb-resolving)
  // fetch to finish, each SSE `progress` event already carries a
  // best-effort queue built from whatever's been fetched so far — as soon
  // as the first one lands, boot jumps straight to Triage instead of
  // sitting on the loading screen, and later events keep refining `tasks`
  // in the background (see mergeIncomingTasks).
  loadingTasksCount = $state(0);
  loadingTasksEstimate: number | null = $state(null);

  // --- "this is slower than usual" ---
  /// Asana's own API has slow spells (confirmed by the official Asana app
  /// being sluggish at the same time), and from inside the loading screen
  /// a slow morning is indistinguishable from a hung boot — the spinner
  /// looks identical either way. A flat "taking a while" timer can't tell
  /// them apart either: 25 seconds is alarming on an account that normally
  /// boots in four, and unremarkable on one that normally takes twenty.
  ///
  /// So the threshold is this device's own history: the last few
  /// *successful* boot durations, compared against the one in progress.
  /// Median rather than mean, so a single pathological boot (exactly the
  /// kind this exists to flag) doesn't quietly raise the bar for every
  /// boot after it.
  private static readonly BOOT_SAMPLES = 5;
  private bootStartedAt: number | null = null;
  private bootDurationsMs: number[] = this.readBootDurations();
  private readBootDurations(): number[] {
    try {
      const parsed = JSON.parse(localStorage.getItem('bootDurationsMs') || '[]');
      return Array.isArray(parsed) ? parsed.filter((n) => typeof n === 'number' && n > 0) : [];
    } catch {
      return [];
    }
  }
  private recordBootDuration() {
    if (this.bootStartedAt === null) return;
    const elapsed = Date.now() - this.bootStartedAt;
    this.bootStartedAt = null;
    this.bootDurationsMs = [...this.bootDurationsMs, elapsed].slice(-PlannerStore.BOOT_SAMPLES);
    try {
      localStorage.setItem('bootDurationsMs', JSON.stringify(this.bootDurationsMs));
    } catch {
      // storage full or blocked — the warning just falls back to its
      // no-baseline default next time, which is not worth failing a boot over
    }
  }
  /// Null until there are at least two samples to call "usual" — one boot
  /// is an anecdote, and warning against it would fire on the second-ever
  /// launch of the app.
  get typicalBootSeconds(): number | null {
    if (this.bootDurationsMs.length < 2) return null;
    const sorted = [...this.bootDurationsMs].sort((a, b) => a - b);
    return Math.max(1, Math.round(sorted[Math.floor(sorted.length / 2)] / 1000));
  }
  /// Twice the usual, or eight seconds over it, whichever is later — then
  /// clamped so it can neither nag on a fast baseline (a 2s boot must not
  /// warn at 4s) nor stay silent forever on a slow one. With no baseline
  /// at all it falls back to a flat 20s, comfortably past the 10s at which
  /// the reload button already appears.
  get slowBootThresholdSeconds(): number {
    const typical = this.typicalBootSeconds;
    if (typical === null) return 20;
    return Math.min(60, Math.max(12, typical * 2, typical + 8));
  }
  /// Fired once per boot, the moment it crosses the threshold — so a slow
  /// morning leaves a trace in the same log the other boot diagnostics
  /// land in, instead of only existing as something the user noticed.
  private slowBootReported = false;
  reportSlowBoot(elapsedSec: number) {
    if (this.slowBootReported) return;
    this.slowBootReported = true;
    this.logAnomaly('boot.slowerThanUsual', 'Boot passed this device’s slow-boot threshold', {
      elapsedSec,
      thresholdSec: this.slowBootThresholdSeconds,
      typicalSec: this.typicalBootSeconds,
      bootStatus: this.bootStatus,
      tasksLoaded: this.loadingTasksCount,
      workloadLoading: this.workloadLoading,
      eventsLoading: this.eventsLoading,
    });
  }

  /// The estimate is only ever a hint from the previous boot, so this has
  /// to behave sanely when the real count blows past it — a "1934 / ~294
  /// tasks · 100%" was reported live, from an estimate that had been
  /// measured against a different quantity entirely (see bootRefreshTasks).
  /// A percentage that has visibly stopped meaning anything is worse than
  /// no percentage: once the count exceeds the estimate, this drops the
  /// ratio and just reports the honest running count.
  get loadingProgressLabel(): string | null {
    if (this.loadingTasksCount <= 0) return null;
    const estimate = this.loadingTasksEstimate;
    if (estimate && estimate > 0 && this.loadingTasksCount <= estimate) {
      const pct = Math.round((this.loadingTasksCount / estimate) * 100);
      return `${this.loadingTasksCount} / ~${estimate} tasks · ${pct}%`;
    }
    return `${this.loadingTasksCount} tasks loaded`;
  }

  /// Deliberately *not* silently retried the way refreshTasks() is — a
  /// failure here leaves the loading screen as the only thing on screen,
  /// nothing else to look at or interact with, so any delay before the
  /// user gets a real "Retry now" has a much higher cost than it does for
  /// a background refresh (where Triage is already fully usable
  /// underneath). This tried a silent retry once before showing anything —
  /// found, live, to be able to leave someone stuck staring at a bare
  /// spinner for minutes: if that retry's own stream ever stalls without
  /// its watchdog rejecting it (still not root-caused), there was no
  /// screen transition and no toast queued until it did, i.e. never. Every
  /// failure here surfaces the toast immediately instead, same as before
  /// that attempt — a possibly-unnecessary toast for a hiccup that would
  /// have self-healed is a far smaller cost than an unrecoverable stuck
  /// screen.
  /// Whether *this* bootRefreshTasks() call has already done its one-time
  /// "jump to Triage" transition (see applyTaskBatch below) — reset at the
  /// top of every call, consumed by applyTaskBatch/the catch block here.
  /// Explicit state rather than inferring "haven't transitioned yet" from
  /// `this.screen === 'loading'`, which is what this used to check: that
  /// inference is only ever true if Triage is reached by way of the literal
  /// loading screen, and silently breaks — no error, no toast, just a
  /// permanently stuck screen once the data it was waiting for actually
  /// arrives — for any other pre-Triage screen the app might be on when
  /// this runs (confirmed live: onboarding's workday setup, reached via
  /// enterTriageNow, left the app stuck there after "Confirm" for exactly
  /// this reason). Scoped to one call rather than a single persistent field
  /// so a retry (bootRefreshTasks calling itself again in the catch block
  /// below) gets its own fresh one-time transition too.
  private enteredTriageThisBoot = false;

  private async bootRefreshTasks() {
    if (!this.asanaConnected) {
      this.screen = 'triage';
      return;
    }
    this.enteredTriageThisBoot = false;
    // Before the first batch: applyTaskBatch's own `focusIndex = 0` writes
    // through rememberPosition, so reading what to restore has to happen
    // ahead of it (see loadStoredPosition).
    this.loadStoredPosition();
    this.bootStatus = 'Connecting to Asana…';
    this.loadingTasksCount = 0;
    // Both sides of this ratio have to count the same thing. They didn't:
    // the stream's running count is every incomplete task assigned to you
    // (the server's own byGid.size, no due-date filter), while what got
    // stored here afterwards was this.tasks.length — the *queue*, i.e. only
    // the due-dated subset. On a real backlog that's off by an order of
    // magnitude, which is where the reported "1934 / ~294 tasks · 100%"
    // came from. Persisting loadingTasksCount keeps the estimate measured
    // against the same quantity it's compared to.
    const cached = Number(localStorage.getItem('lastTaskCount'));
    this.loadingTasksEstimate = Number.isFinite(cached) && cached > 0 ? cached : null;
    try {
      await this.streamTasks();
      if (this.loadingTasksCount > 0) localStorage.setItem('lastTaskCount', String(this.loadingTasksCount));
      this.recordBootDuration();
    } catch (err) {
      this.logTaskLoadFailure('boot', err);
      this.reportRetryableError(err, 'Could not load tasks from Asana', () => void this.bootRefreshTasks());
      // Land on Triage with whatever (possibly nothing) came in rather than
      // leaving the user stuck on whatever pre-Triage screen this started
      // from after a failure.
      if (!this.enteredTriageThisBoot) {
        this.enteredTriageThisBoot = true;
        this.screen = 'triage';
      }
    }
  }

  /// Applies one batch — a `progress` event's best-effort queue, or the
  /// final `done` payload — from the boot-time task stream. The first call
  /// jumps straight to Triage instead of waiting for the whole (possibly
  /// large) fetch to finish. Every call after that preserves whatever's
  /// already been shown up to and including the focused task — the user
  /// may be mid-decision on it — and only re-sorts the tail the user
  /// hasn't reached yet, so the queue never visibly reshuffles a task out
  /// from under them; it just gets more complete/correct further ahead.
  private applyTaskBatch(data: { tasks: Task[]; tasksWithoutDueDate: Task[]; projects: Project[] }, final = false) {
    this.applyingBatch = true;
    try {
      this.applyTaskBatchInner(data, final);
    } finally {
      this.applyingBatch = false;
    }
  }
  private applyTaskBatchInner(data: { tasks: Task[]; tasksWithoutDueDate: Task[]; projects: Project[] }, final: boolean) {
    const focusId = this.focusTaskRaw?.id ?? null;
    this.tasks = data.tasks;
    this.tasksWithoutDueDate = data.tasksWithoutDueDate;
    this.projects = data.projects;
    if (!this.enteredTriageThisBoot) {
      // Nothing was focused yet — this is establishing the initial card,
      // not disturbing an existing one.
      this.enteredTriageThisBoot = true;
      this.focusIndex = 0;
      this.screen = 'triage';
      // Where the last session left off, if that was earlier today — takes
      // over from the index-0 default above the moment the batch it names
      // has arrived, which can be this one or a later one.
      this.applyPendingRestore(final);
      return;
    }
    // Restoring takes precedence over holding the current card steady: what
    // resyncFocus is protecting is a card the *user* is looking at
    // mid-decision, and until the restore lands nobody has chosen this one.
    if (this.applyPendingRestore(final)) return;
    this.resyncFocus(focusId);
  }

  /// EventSource's own onerror only fires when the connection genuinely
  /// drops — a connection that stays technically open but simply stops
  /// receiving events (the server-side Asana call hanging, or a proxy in
  /// between silently buffering/stalling the stream — ngrok's free tier is
  /// known to do this to long-lived SSE responses) never triggers it, so
  /// without a watchdog this sat on whatever bootStatus phase it last saw
  /// forever, with no error and no way out short of force-closing the app.
  /// STALL_TIMEOUT_MS is measured from the last event actually received,
  /// not from connection start, so a slow-but-genuinely-progressing fetch
  /// (many pages, breadcrumb resolution) isn't cut off — only a real stall
  /// is.
  private streamTasks(): Promise<void> {
    const STALL_TIMEOUT_MS = 20_000;
    return new Promise((resolve, reject) => {
      // Passing the timezone the client already has (from /api/me, read
      // moments earlier in the same boot sequence) lets the server skip
      // re-querying Settings for the exact same value a second time — see
      // resolveTimezone's own comment server-side. Falls back to a real
      // lookup there if this is ever missing.
      const es = new EventSource(`/api/tasks/stream?timezone=${encodeURIComponent(this.timezone)}`);
      let settled = false;
      let lastActivity = Date.now();
      const watchdog = setInterval(() => {
        if (Date.now() - lastActivity > STALL_TIMEOUT_MS) settle(() => reject(new Error('Timed out loading tasks — check your connection and retry')));
      }, 5_000);
      const settle = (action: () => void) => {
        if (settled) return;
        settled = true;
        clearInterval(watchdog);
        es.close();
        action();
      };
      es.addEventListener('phase', (e) => {
        lastActivity = Date.now();
        try {
          this.bootStatus = JSON.parse((e as MessageEvent).data).label;
        } catch {
          // malformed phase event — harmless, just keep the last label shown
        }
      });
      es.addEventListener('progress', (e) => {
        lastActivity = Date.now();
        try {
          const data = JSON.parse((e as MessageEvent).data);
          this.loadingTasksCount = data.count;
          this.applyTaskBatch(data);
        } catch {
          // malformed progress event — harmless, just skip this tick
        }
      });
      // No payload, no UI effect — exists purely to keep resetting
      // lastActivity while the server is genuinely still working through a
      // single long step (breadcrumb resolution on a large account) that
      // has no progress event of its own. Without this, that quiet stretch
      // reads identically to a real stall once it passes STALL_TIMEOUT_MS.
      es.addEventListener('heartbeat', () => {
        lastActivity = Date.now();
      });
      es.addEventListener('failed', (e) => {
        const msg = (() => {
          try {
            return JSON.parse((e as MessageEvent).data).error;
          } catch {
            return undefined;
          }
        })();
        settle(() => reject(new Error(msg || 'Failed to load tasks')));
      });
      es.addEventListener('done', (e) => {
        settle(() => {
          try {
            this.applyTaskBatch(JSON.parse((e as MessageEvent).data), true);
            resolve();
          } catch (err) {
            reject(err as Error);
          }
        });
      });
      es.onerror = () => {
        settle(() => reject(new Error('Lost connection to the server while loading tasks')));
      };
    });
  }

  // --- install prompt ---
  // Detection/dialog rendering is entirely delegated to <pwa-install> (see
  // App.svelte) — user-triggered only (Login, Settings — "Install as App"),
  // no automatic on-boot offer.
  /// A manual "Install as App" button (Login, Settings — see their own components)
  /// has no direct reference to <pwa-install>, which lives once at the top
  /// of App.svelte rather than per-screen. Incrementing this is the signal
  /// to show it on demand; App.svelte's effect reacts to every increment
  /// (not just the first), so each tap reopens it even if a previous one
  /// was dismissed. Forced open (bypassing the library's own availability
  /// gate) since a button the user explicitly tapped should always do
  /// something, not silently no-op if detection hasn't settled yet.
  installPromptRequestId = $state(0);
  requestInstallPrompt() {
    trackEvent('App', 'Install Prompted');
    this.installPromptRequestId++;
  }

  /// Re-fetches tasks fresh from Asana — used after returning from
  /// backgrounding the app (e.g. tapping a task's Asana link and coming
  /// back; there's a good chance its name, time, or estimate changed over
  /// there) as well as anywhere else that wants an authoritative resync.
  /// Re-sorting can shift the focused task to a different array index, so
  /// this re-points focusIndex at the same task by id afterward rather
  /// than leaving it as a raw number that might now land on something else.
  ///
  /// `isRetry` distinguishes a fresh call from the one silent retry below —
  /// a failure right after resume is very often the same transient
  /// iOS-network-not-actually-back-yet blip refreshVisibleTasks() already
  /// absorbs silently (see its own comment) rather than an ongoing
  /// problem. Surfacing "Could not load tasks" on the very first hiccup
  /// read as an alarming error for something that quietly fixed itself a
  /// second later — this only shows it once a second attempt has also
  /// failed, a much stronger signal something's actually wrong. Awaiting
  /// the delay-and-retry (not firing it detached) keeps this promise
  /// resolving only once the whole thing has genuinely settled, so a
  /// caller like Triage's pull-to-refresh still shows "refreshing" for the
  /// duration of the silent retry instead of it running invisibly after
  /// the spinner's already gone.
  async refreshTasks(isRetry = false): Promise<void> {
    if (!this.asanaConnected) return;
    try {
      const res = await api.get<{ tasks: Task[]; tasksWithoutDueDate: Task[]; projects: Project[] }>('/api/tasks');
      // Read whatever's actually focused right as the fresh data lands
      // (not whatever was focused when the request started) — the user
      // may have swiped/planned/skipped in the meantime, and it's that
      // card resyncFocus needs to keep pointing at.
      const focusId = this.focusTaskRaw?.id ?? null;
      this.tasks = res.tasks;
      this.tasksWithoutDueDate = res.tasksWithoutDueDate;
      this.projects = res.projects;
      this.resyncFocus(focusId);
    } catch (err) {
      this.logTaskLoadFailure('refresh', err);
      if (!isRetry) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        return this.refreshTasks(true);
      }
      this.reportRetryableError(err, 'Could not load tasks from Asana', () => void this.refreshTasks());
    }
  }

  /// Fast, targeted top-up for exactly what's rendered on the Triage screen
  /// right now — the focused card plus its next few "Up Next" entries —
  /// meant to run alongside refreshTasks() on resume, not instead of it.
  /// refreshTasks() still goes through Asana's near-term search pass as
  /// part of covering the caller's *entire* assignment (needed to ever
  /// surface a newly due/assigned task), which is eventually consistent
  /// and can lag; this instead asks the server for exactly these gids by
  /// direct lookup (see refreshTasksByGid on the server), so it's both
  /// quicker (a handful of direct calls instead of a full paginated fetch)
  /// and immune to that same lag for whatever's actually on screen.
  async refreshVisibleTasks() {
    if (!this.asanaConnected) return;
    const visible = [this.focusTaskRaw, ...this.queueTasks.slice(this.focusIndex + 1, this.focusIndex + 6)].filter(
      (t): t is Task => t !== null,
    );
    if (visible.length === 0) return;
    const gids = visible.map((t) => t.id);
    try {
      const res = await api.post<{ tasks: Record<string, Task | null> }>('/api/tasks/refresh-by-gid', { gids });
      const focusId = this.focusTaskRaw?.id ?? null;
      const apply = (list: Task[]) => list.map((t) => (gids.includes(t.id) ? (res.tasks[t.id] ?? null) : t)).filter((t): t is Task => t !== null);
      // Replaced in place, so a task whose due date changed in Asana while
      // we were away keeps its old slot in the list — leaving the array in
      // an order that contradicts its own due dates, which is a crash and
      // not a cosmetic wrinkle (see sortedQueueOrder).
      if (this.reviewingBacklog) this.tasksWithoutDueDate = apply(this.tasksWithoutDueDate);
      else this.tasks = sortedQueueOrder(apply(this.tasks));
      this.resyncFocus(focusId);
    } catch {
      // Best-effort top-up — refreshTasks() alongside this one already has
      // its own error toast + Retry, so a failure here is silently left to
      // that rather than doubling up on error UI.
    }
  }

  /// Drives the Triage capacity badge's loading state (see todayBadgeBg) —
  /// true for the duration of any workload refresh, whether that's the
  /// initial boot load or a resync after committing a plan.
  workloadLoading = $state(false);

  async refreshWorkload() {
    this.workloadLoading = true;
    try {
      const res = await api.get<{ days: Omit<WorkloadDay, 'loaded'>[] }>('/api/workload');
      this.workloadDays = res.days.map((d) => ({ ...d, loaded: true }));
    } catch (err) {
      this.reportError(err, 'Could not load workload');
    } finally {
      this.workloadLoading = false;
    }
  }

  /// Mirrors workloadLoading above — lets the boot loading screen say
  /// whether this is what's still outstanding (see App.svelte's
  /// loadingStuck block), not just whatever phase the separate tasks
  /// stream happens to be reporting.
  eventsLoading = $state(false);
  async refreshEvents() {
    if (!this.outlookConnected) return;
    this.eventsLoading = true;
    try {
      const res = await api.get<{ events: CalendarEvent[] }>('/api/calendar/events');
      this.events = res.events;
    } catch (err) {
      this.reportError(err, 'Could not load calendar events');
    } finally {
      this.eventsLoading = false;
    }
  }

  // --- drag / swipe ---
  private dragStartX = 0;
  private isDragging = false;

  onCardPointerDown(e: PointerEvent) {
    // Mid-edit (the hours stepper is showing instead of the normal
    // actions), a drag starting on the card is almost always someone
    // interacting with the stepper, not trying to swipe away — and
    // swiping the card out from under an in-progress edit is jarring.
    if (this.editingHours) return;
    if ((e.target as HTMLElement).closest('button')) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    this.dragStartX = e.clientX;
    this.isDragging = true;
    this.dragging = true;
  }
  onCardPointerMove(e: PointerEvent) {
    if (!this.isDragging) return;
    const dx = Math.max(-160, Math.min(160, e.clientX - this.dragStartX));
    this.dragX = dx;
  }
  onCardPointerUp() {
    if (!this.isDragging) return;
    this.isDragging = false;
    const dx = this.dragX;
    const threshold = 90;
    this.dragX = 0;
    this.dragging = false;
    // Left = plan today (or the day on screen), right = plan later (matches
    // the button order below).
    if (dx < -threshold) this.openPlanTodayOrDate();
    else if (dx > threshold) this.openPlanLater();
  }

  // --- queue nav ---
  /// Steps activeDate to the previous/next entry in navigableDates — dates,
  /// not tasks, so a click always moves a whole day even when the target
  /// day has no task of its own (see jumpToDate). Clamped at the ends
  /// rather than wrapping, like a calendar picker.
  private stepActiveDate(dir: -1 | 1) {
    const dates = this.navigableDates;
    if (dates.length === 0) return;
    const idx = dates.indexOf(this.activeDate);
    const from = idx === -1 ? (dir === 1 ? -1 : dates.length) : idx;
    const next = Math.max(0, Math.min(dates.length - 1, from + dir));
    this.jumpToDate(dates[next]);
  }
  /// Backlog tasks have no due date at all, so date-stepping doesn't apply
  /// while reviewing them — cycle through the backlog list itself instead
  /// (wrapping, since there's no natural start/end the way dates have).
  private stepFocusIndexInBacklog(dir: -1 | 1) {
    if (this.queueTasks.length <= 1) return;
    this.focusIndex = (this.focusIndex + dir + this.queueTasks.length) % this.queueTasks.length;
  }
  goPrev() {
    if (this.reviewingBacklog) this.stepFocusIndexInBacklog(-1);
    else this.stepActiveDate(-1);
  }
  goNext() {
    if (this.reviewingBacklog) this.stepFocusIndexInBacklog(1);
    else this.stepActiveDate(1);
  }
  selectFocus(id: string) {
    this.pinnedEventId = null;
    this.focusIndex = Math.max(0, this.queueTasks.findIndex((t) => t.id === id));
  }
  /// The Triage empty state's way back into the queue: re-points the screen
  /// at the focus task's own day (the focusIndex setter's follow-along does
  /// it, the clamp being a no-op the rest of the time), so a day with
  /// nothing left to show isn't a dead end whose only exit is guessing with
  /// the date-nav arrows. commitPlanLocally no longer strands anyone there
  /// on its own, but stepping onto an empty day with the arrows still can.
  resumeTriage() {
    this.pinnedEventId = null;
    this.focusIndex = Math.min(this.focusIndex, Math.max(0, this.queueTasks.length - 1));
  }

  /// Re-points focus at the same task by id after a background sync
  /// (streamed boot batches, resume()'s refresh, the visible-tasks top-up)
  /// merges fresh server data into this.tasks/tasksWithoutDueDate. The
  /// card on screen must never change just because a sync landed — only
  /// because that task is genuinely gone (completed/deleted elsewhere).
  /// Everything else a sync can bring (re-sorted due times, new tasks,
  /// edited fields) only affects what's queued up *after* the current
  /// card, since this always re-finds the same id in the freshly-merged
  /// queueTasks rather than trusting a raw index that could now point at
  /// something else entirely.
  private resyncFocus(focusId: string | null) {
    if (focusId) {
      const idx = this.queueTasks.findIndex((t) => t.id === focusId);
      if (idx !== -1) {
        // Sets the raw index directly, bypassing the focusIndex setter's
        // own activeDate-follows-focus behavior — that setter exists for
        // genuine user-driven navigation (swipes, jumpToDate), not for this
        // "re-find the same card after a sync" case. Going through it here
        // used to snap the visible day to that task's *current* dueOn
        // whenever a sync landed after the due date changed externally
        // (e.g. set from Asana) while the app was backgrounded — jarring,
        // since the whole point of resyncFocus is that the screen shouldn't
        // move just because a sync happened.
        this._focusIndex = idx;
        return;
      }
      const stillExists = this.tasks.some((t) => t.id === focusId) || this.tasksWithoutDueDate.some((t) => t.id === focusId);
      this.logAnomaly(
        stillExists ? 'resyncFocus.movedLists' : 'resyncFocus.taskGone',
        stillExists
          ? 'Focused task still exists but left the active queue (e.g. its due date changed) — advancing past it'
          : 'Focused task no longer present anywhere in a fresh sync — advancing past it',
        { focusId, reviewingBacklog: this.reviewingBacklog, screen: this.screen },
      );
    }
    this.focusIndex = Math.min(this.focusIndex, Math.max(0, this.queueTasks.length - 1));
  }

  /// "Leave as is" — advances past this task without changing anything
  /// about it, unlike Remove due date (clears it) or Plan today/later
  /// (sets it). Doesn't touch justPlannedIds either: a skipped task stays
  /// fully live in the queue, reachable again via the date-nav arrows or
  /// Up Next, not filtered out the way an actually-handled task is.
  skipTask() {
    if (!this.hasFocusTask) return;
    trackEvent('Task', 'Skipped');
    this.focusIndex = Math.min(this.focusIndex + 1, this.queueTasks.length - 1);
  }

  // --- settings ---
  openSettings() {
    this.screen = 'settings';
  }
  closeSettings() {
    this.justPlannedIds = [];
    this.reviewingBacklog = false;
    this.screen = 'triage';
  }
  openIntegrations() {
    this.screen = 'integrations';
  }
  closeIntegrations() {
    this.screen = 'settings';
  }

  /// Disconnecting the only connected provider leaves nothing useful to do
  /// in the app, so the server treats that as a full sign-out (see the
  /// DELETE /auth/:provider handler) — this reloads to a clean boot rather
  /// than trying to patch a bunch of local state back into a coherent
  /// "signed out" shape. Disconnecting one of two providers is simpler:
  /// just flip the local flags, and adopt whatever primaryProvider the
  /// server settled on if it had to reassign it.
  async disconnectProvider(provider: 'ASANA' | 'OUTLOOK') {
    const path = provider === 'ASANA' ? 'asana' : 'outlook';
    try {
      const res = await api.delete<{ loggedOut: boolean; primaryProvider?: 'ASANA' | 'OUTLOOK' }>(`/auth/${path}`);
      trackEvent('Account', 'Disconnected', provider);
      if (res.loggedOut) {
        setAnalyticsUserId(null);
        window.location.href = '/';
        return;
      }
      if (provider === 'ASANA') {
        this.asanaConnected = false;
        this.asanaAccountLabel = null;
        setAnalyticsUserId(null);
      } else {
        this.outlookConnected = false;
        this.outlookAccountLabel = null;
      }
      if (res.primaryProvider) this.primaryProvider = res.primaryProvider;
      this.showToast(`Disconnected ${provider === 'ASANA' ? 'Asana' : 'Outlook'}`);
    } catch (err) {
      this.reportError(err, 'Could not disconnect');
    }
  }

  // --- pending actions lookup ---
  pendingActions: PendingActionDto[] = $state([]);

  async openPendingActions() {
    this.screen = 'pendingActions';
    await this.refreshPendingActions();
  }
  closePendingActions() {
    this.screen = 'settings';
  }
  async refreshPendingActions() {
    try {
      const res = await api.get<{ actions: PendingActionDto[] }>('/api/pending-actions');
      this.pendingActions = res.actions;
    } catch (err) {
      this.reportError(err, 'Could not load pending actions');
    }
  }
  async retryPendingAction(id: string) {
    try {
      await api.post(`/api/pending-actions/${encodeURIComponent(id)}/retry`, {});
      await this.refreshPendingActions();
    } catch (err) {
      this.reportError(err, 'Could not retry this action');
    }
  }
  async dismissPendingAction(id: string) {
    try {
      await api.delete(`/api/pending-actions/${encodeURIComponent(id)}`);
      this.pendingActions = this.pendingActions.filter((a) => a.id !== id);
    } catch (err) {
      this.reportError(err, 'Could not dismiss this action');
    }
  }

  private async patchSettings(
    patch: Partial<{
      prefStartTime: string;
      prefEndTime: string;
      bufferMinutes: number;
      timezone: string;
      skipDayFullWarning: boolean;
      confirmDoubleBooking: boolean;
      hasOnboarded: boolean;
      upNextCollapsed: boolean;
    }>,
  ) {
    try {
      await api.put('/api/settings', patch);
    } catch (err) {
      this.reportError(err, 'Could not save settings');
    }
  }
  onPrefStartChange(v: string) {
    this.prefStartTime = v;
    void this.patchSettings({ prefStartTime: v });
  }
  onPrefEndChange(v: string) {
    this.prefEndTime = v;
    void this.patchSettings({ prefEndTime: v });
  }
  onBufferChange(v: string) {
    const n = parseInt(v, 10);
    this.bufferMinutes = v === '' ? 0 : isNaN(n) ? 0 : n;
    void this.patchSettings({ bufferMinutes: this.bufferMinutes });
  }
  onTimezoneChange(v: string) {
    this.timezone = v;
    void this.patchSettings({ timezone: v });
  }
  onSkipDayFullWarningChange(v: boolean) {
    this.skipDayFullWarning = v;
    void this.patchSettings({ skipDayFullWarning: v });
  }
  onConfirmDoubleBookingChange(v: boolean) {
    this.confirmDoubleBooking = v;
    void this.patchSettings({ confirmDoubleBooking: v });
  }

  // --- report a bug ---
  bugReportOpen = $state(false);
  bugReportDraft = $state('');
  bugReportSubmitting = $state(false);
  toggleBugReportOpen() {
    this.bugReportOpen = !this.bugReportOpen;
    if (!this.bugReportOpen) this.bugReportDraft = '';
  }
  async submitBugReport() {
    const description = this.bugReportDraft.trim();
    if (!description || this.bugReportSubmitting) return;
    this.bugReportSubmitting = true;
    try {
      await api.post('/api/tasks/bug-report', { description });
      trackEvent('Support', 'Bug Report Submitted');
      this.bugReportOpen = false;
      this.bugReportDraft = '';
      this.showToast('Bug report filed in Asana');
    } catch (err) {
      this.reportError(err, 'Could not file the bug report');
    } finally {
      this.bugReportSubmitting = false;
    }
  }

  /// "Reset today's plan (keep due dates, reset slots)" in Settings — drops
  /// the specific due *time* from every task due today that has one, so
  /// they land back in today's queue as unplanned and can be re-triaged.
  /// Tasks due today with only a date and no time have nothing to reset.
  ///
  /// It used to send `clear`, which wipes due_on alongside due_at — so
  /// every task didn't just lose its slot, it lost today as its due date
  /// and dropped out of the day entirely into "Tasks without Due Date".
  /// That contradicted both the button's own confirmation text ("they'll
  /// go back to unplanned") and any reasonable reading of "reset today's
  /// plan"; a bulk action that silently unschedules a whole day's work
  /// from the calendar is not the same thing as clearing its time slots.
  /// Now a `dateOnly` write per task, keeping each one's existing due date.
  ///
  /// Confirmed by the caller before this runs, since it's a bulk,
  /// hard-to-undo-by-hand action. The writes are queued (not awaited) —
  /// see pendingActionQueue.ts — so this doesn't block on N Asana calls;
  /// check Settings' pending-actions lookup (or just refresh) to see them
  /// actually land.
  async resetToday() {
    const targets = this.tasksDueToday
      .filter((t): t is Task & { dueAt: string; dueOn: string } => !!t.dueAt && !!t.dueOn)
      .map((t) => ({ id: t.id, dueOn: t.dueOn, previousDueAt: t.dueAt }));
    if (targets.length === 0) {
      this.showToast('No tasks scheduled today');
      return;
    }
    try {
      const res = await api.post<{ queued: number }>('/api/tasks/reset-day', {
        tasks: targets.map((t) => ({ gid: t.id, dueOn: t.dueOn })),
      });
      trackEvent('Day', 'Reset', undefined, res.queued);
      for (const t of targets) this.setTaskDueFieldsLocally(t.id, t.dueOn, null);
      this.focusIndex = Math.min(this.focusIndex, Math.max(0, this.queueTasks.length - 1));
      this.showToast(`Queued ${res.queued} task${res.queued === 1 ? '' : 's'} to reset`, {
        label: 'Undo',
        onClick: () => {
          for (const t of targets) {
            this.setTaskDueFieldsLocally(t.id, t.dueOn, t.previousDueAt);
            this.enqueueDueWrite(t.id, t.previousDueAt);
          }
        },
      });
    } catch (err) {
      this.reportError(err, 'Could not reset today');
    }
  }

  // --- login / provider-connect links ---
  // These are real hrefs (not window.location.href set from a click
  // handler) so the login buttons render as genuine <a> tags: on iOS,
  // Asana's app registers Universal Links for app.asana.com and can
  // intercept the OAuth redirect, showing its own "couldn't load content"
  // error instead of the login page. A real anchor lets the user long-press
  // it and choose "Open in New Tab" to route around that, which isn't
  // possible on a JS-driven navigation from a plain <button>.
  get asanaLoginUrl() {
    return '/auth/asana/start';
  }
  get outlookLoginUrl() {
    return '/auth/outlook/start';
  }
  get secondaryProviderLoginUrl() {
    const other: Provider = this.primaryProvider === 'ASANA' ? 'outlook' : 'asana';
    return `/auth/${other}/start`;
  }

  async skipSecondaryProvider() {
    await this.enterTriage();
  }

  get secondaryProviderLabel() {
    return this.primaryProvider === 'ASANA' ? 'Outlook' : 'Asana';
  }
  get secondaryProviderInitial() {
    return this.primaryProvider === 'ASANA' ? 'O' : 'A';
  }
  get secondaryProviderDetail() {
    return this.primaryProvider === 'ASANA'
      ? 'See free slots from your calendar and turn unlinked meetings into tasks.'
      : 'Pull in your Asana tasks so you can pre-plan them here.';
  }
  get primaryProviderLabel() {
    return this.primaryProvider === 'ASANA' ? 'Asana' : 'Outlook';
  }
  /// "Name <email>" for whichever provider is primary — shown on the
  /// connect-secondary screen so it's clear the first sign-in worked and
  /// which account it landed on.
  get primaryAccountLabel() {
    return this.primaryProvider === 'ASANA' ? this.asanaAccountLabel : this.outlookAccountLabel;
  }

  // --- day-full check ---
  private dayFullDismissKey(date: string): string {
    return `dayFullDismissed:${date}`;
  }
  /// True only if the day is actually over capacity AND neither dismissal
  /// applies: the global Settings toggle ("don't ask again for any day")
  /// or a per-day localStorage flag ("...for this day", set the moment the
  /// user picks that option on the DayFull screen — see
  /// dontAskDayFullToday/Ever below).
  isDayFull(key: string): boolean {
    const d = this.workloadDays.find((w) => w.key === key);
    if (!d || !d.loaded || d.planned / d.capacity < 1) return false;
    if (this.skipDayFullWarning) return false;
    const date = this.dateFor(key);
    if (date && localStorage.getItem(this.dayFullDismissKey(date)) === '1') return false;
    return true;
  }
  /// Both dismiss the DayFull warning (for this day only, or for good) and
  /// then proceed exactly as "Plan for this day anyway" would — the
  /// warning was already blocking whatever the user was trying to do.
  dontAskDayFullToday() {
    const p = this.pendingPlan;
    const key = p ? (p.type === 'today' ? 'today' : p.key) : null;
    const date = key ? this.dateFor(key) : null;
    if (date) localStorage.setItem(this.dayFullDismissKey(date), '1');
    this.onPlanAnyway();
  }
  dontAskDayFullEver() {
    this.skipDayFullWarning = true;
    void this.patchSettings({ skipDayFullWarning: true });
    this.onPlanAnyway();
  }

  private dateFor(key: string): string | null {
    if (key === 'custom') return this.customDateValue || null;
    return this.workloadDays.find((d) => d.key === key)?.date ?? null;
  }
  /// The concrete "YYYY-MM-DD" behind whichever later day is currently
  /// chosen (laterDayKey) — for FreeSlotsLater's calendar view, which needs
  /// an actual date rather than a bucket key.
  get chosenDate(): string | null {
    return this.laterDayKey ? this.dateFor(this.laterDayKey) : null;
  }

  /// Switches to the free-slots screen immediately rather than waiting on
  /// the network fetch first — that used to leave the tap looking dead for
  /// however long /api/calendar/free-slots took (worse the slower or
  /// flakier the connection, or while boot's task load is still in
  /// flight). loadTodaySlots now runs in the background and the screen
  /// itself shows a loading state (see PlanToday.svelte) until it resolves.
  /// Triage's primary action button reads "Plan today" while browsing
  /// today's own queue, but the same button is reachable while browsing a
  /// future day too (date-nav arrows, Overview's day rows) — labeling it
  /// "Plan today" there was actively misleading (and see
  /// openPlanTodayOrDate: it used to *plan for literally today* regardless
  /// of which day was on screen). Mirrors openPlanTodayOrDate's own lookup
  /// exactly, rather than just comparing activeDate to today, so the label
  /// can never promise a day the button doesn't actually plan for — an
  /// overdue task's activeDate is in the past and matches no workloadDays
  /// entry, so both this and openPlanTodayOrDate fall through to today,
  /// the earliest day anything can actually be planned for. Comparing
  /// dates directly used to show "Plan at Yesterday" for one, since it
  /// never checked whether that date was one you could actually plan into.
  get planTodayButtonLabel(): string {
    const day = this.workloadDays.find((d) => d.date === this.activeDate);
    return day && day.key !== 'today' ? `Plan at ${day.label}` : 'Plan today';
  }
  /// The focus card's primary button — plans for whichever day is actually
  /// on screen, not always literally today. Today itself keeps its own
  /// dedicated screen/flow (openPlanToday); a future day reuses the named
  /// bucket flow (selectLaterDay) it already has a workloadDays entry for,
  /// including the same "day already looks full" gating. An overdue task's
  /// activeDate is in the past and matches no workloadDays entry, so this
  /// falls through to openPlanToday — today is the earliest day anything
  /// can actually be planned for, matching planTodayButtonLabel above.
  openPlanTodayOrDate() {
    this.beginPlanFlow();
    const day = this.workloadDays.find((d) => d.date === this.activeDate);
    if (day && day.key !== 'today') this.selectLaterDay(day.key);
    else this.openPlanToday();
  }
  openPlanToday() {
    if (this.isDayFull('today')) {
      this.pendingPlan = { type: 'today' };
      this.screen = 'dayFull';
      return;
    }
    this.planTodaySlots = [];
    this.screen = 'planToday';
    void this.loadTodaySlots();
  }

  /// Builds the free-slots query string: the target date, the duration the
  /// slots should be sized to (not a fixed 30 minutes — see freeSlots.ts),
  /// and this user's OTHER tasks already due that day (excluding
  /// `excludeId`, typically the task being planned). `tasks` is already
  /// loaded client-side (fetched once at boot), so sending the relevant
  /// slice here means the server doesn't have to re-fetch and re-paginate
  /// the user's entire Asana backlog just to find same-day conflicts —
  /// that redundant fetch was the dominant cost of this endpoint on a
  /// large workspace.
  private freeSlotsQuery(date: string, hours: number, excludeId: string): string {
    const dayStart = zonedMidnightUtc(date, this.timezone);
    const dayEnd = new Date(dayStart.getTime() + 86_400_000);
    const busyTasks = this.tasks
      .filter((t) => t.id !== excludeId && t.dueAt)
      .filter((t) => {
        // Overlap, not "is the deadline itself on this day": a due time is
        // a deadline and the work sits in the `hours` before it (see
        // dueIsoForStart), so a task due just after midnight genuinely
        // occupies the tail of the day being planned. The server applies
        // the same [due − hours, due] range to what's sent here.
        const dueMs = new Date(t.dueAt!).getTime();
        return dueMs > dayStart.getTime() && dueMs - t.hours * 3_600_000 < dayEnd.getTime();
      })
      .map((t) => ({ dueAt: t.dueAt, hours: t.hours }));
    return `date=${date}&hours=${hours}&busyTasks=${encodeURIComponent(JSON.stringify(busyTasks))}`;
  }

  /// Not private: PlanToday.svelte re-calls this whenever the same-day
  /// task set changes while this screen is open (see its $effect) — the
  /// slots/blocks here are a snapshot from whenever this last ran, and
  /// tasks can keep arriving after that (e.g. the boot-time streaming
  /// fetch still filling in) without anything else invalidating it.
  async loadTodaySlots() {
    const date = this.dateFor('today');
    const focus = this.planFlowTask;
    if (!date || !focus) return;
    this.todaySlotsLoading = true;
    try {
      const res = await api.get<{ slots: string[]; outlookEvents: OutlookBlock[] }>(`/api/calendar/free-slots?${this.freeSlotsQuery(date, focus.hours, focus.id)}`);
      this.planTodaySlots = res.slots;
      this.todayOutlookEvents = res.outlookEvents;
    } catch (err) {
      this.reportError(err, 'Could not load free slots', { label: 'Retry', onClick: () => void this.loadTodaySlots() });
    } finally {
      this.todaySlotsLoading = false;
    }
  }
  /// Seeds DayCalendar's pending placement so opening "Plan today" lands the
  /// task on the earliest free slot immediately instead of requiring a tap
  /// on the track first — planTodaySlots is already chronological (see
  /// freeSlots.ts), so the first entry is exactly that. On a day so full
  /// there's no free slot at all, still propose *something* — the start of
  /// the working day — rather than leaving the calendar with nothing
  /// placed; the user will see it obviously conflicts and can drag it.
  get earliestTodaySlotStart(): string | null {
    const date = this.dateFor('today');
    const focus = this.planFlowTask;
    const clean = date && focus ? this.firstFreeSlotStart(this.planTodaySlots, date, focus.hours, focus.id) : null;
    if (clean) return clean;
    if (this.todaySlotsLoading) return null;
    // Every candidate in the server-fetched list now conflicts (it's a
    // snapshot — a task can arrive/get planned locally after that fetch,
    // see scanForFreeStart) — used to fall back to blindly trusting the
    // list's first entry here, unchecked, which is exactly how a task
    // ended up proposed on top of a real conflict instead of the day's
    // actual next free slot.
    if (date && focus) return this.scanForFreeStart(date, focus.hours, focus.id);
    return this.prefStartTime;
  }

  // --- the one task a planning flow is about ---
  /// Every screen between "Plan today"/"Plan later" and the actual commit
  /// used to re-read focusTaskRaw at the moment its button was tapped.
  /// That's only ever right if focus can't move while those screens are
  /// up — and it can: a commit advances it (justPlannedIds), and a stale
  /// tap on a screen that already resolved underneath (the stuck-frame
  /// symptom this release is mostly about) fires its handler against
  /// whatever focus points at *now*. Reported live: shifting one task on
  /// "When later?", then tapping again on the same still-visible screen,
  /// shifted a *different* task — with no way to tell which, since the
  /// screen never showed the change. Double-tapping a control that looks
  /// dead is exactly what people do, so this is a data-loss hazard, not a
  /// cosmetic one.
  ///
  /// Pinned at flow entry instead, and cleared the moment the flow
  /// commits or is closed. SlotConflict's pendingSlotPlan already pins its
  /// own taskId the same way for the same reason (see
  /// resolveConflictAnyway) — this extends that fix back to the start of
  /// the flow, so every step in between operates on one task and only one.
  private planFlowTaskId: string | null = $state(null);
  private beginPlanFlow() {
    this.planFlowTaskId = this.focusTaskRaw?.id ?? null;
  }
  private lookupTask(id: string): Task | null {
    return this.tasks.find((t) => t.id === id) ?? this.tasksWithoutDueDate.find((t) => t.id === id) ?? null;
  }
  /// What the planning screens *display* (labels, free-slot queries, which
  /// task the day calendar excludes from its own blocks). Falls back to
  /// focusTaskRaw when nothing is pinned so a screen reached some way that
  /// didn't go through beginPlanFlow still renders something sensible —
  /// committing actions deliberately don't get that fallback, see below.
  get planFlowTask(): Task | null {
    return this.planFlowTaskId ? this.lookupTask(this.planFlowTaskId) : this.focusTaskRaw;
  }
  /// What a *committing* action in the flow must act on — no focusTaskRaw
  /// fallback: a missing pin means this call is a duplicate of one that
  /// already committed (or the task is gone), and the one thing it must
  /// not do is quietly apply itself to whatever task focus has since moved
  /// to. Closes the flow instead, so a screen that's stopped responding
  /// still has a way out rather than swallowing taps forever.
  private planFlowTaskForCommit(action: string): Task | null {
    const id = this.planFlowTaskId;
    const task = id ? this.lookupTask(id) : null;
    if (!task) {
      this.logAnomaly(`${action}.noPlanFlowTask`, 'Committing action with no pinned task — duplicate/stale invocation, or the task is gone', {
        screen: this.screen,
        planFlowTaskId: id,
      });
      this.closeFlow();
      return null;
    }
    return task;
  }

  openPlanLater() {
    this.beginPlanFlow();
    this.screen = 'planLater';
  }
  /// Clears pendingPlan up front, same reasoning as resolveConflictAnyway's
  /// identical guard for pendingSlotPlan (see its own comment) — this
  /// screen doesn't itself commit a task to a slot the way SlotConflict's
  /// "Double-book anyway" does (it only unblocks navigation to the actual
  /// picker, which is where tryPlanTodaySlot/tryPlanLaterSlot's own
  /// pinned-taskId fix takes over), so a stale double-invocation here can't
  /// silently corrupt a different task's due date the same way — but a
  /// never-cleared pendingPlan is still the same class of latent fragility,
  /// hardened the same way on general principle.
  onPlanAnyway() {
    const p = this.pendingPlan;
    this.pendingPlan = null;
    if (!p) {
      this.logAnomaly('onPlanAnyway.noPendingPlan', 'Called with no pendingPlan — likely a duplicate/stale invocation', { screen: this.screen });
      this.closeFlow();
      return;
    }
    if (p.type === 'today') {
      this.planTodaySlots = [];
      this.screen = 'planToday';
      void this.loadTodaySlots();
    } else if (p.key) {
      this.laterDayKey = p.key;
      this.laterSlots = [];
      this.screen = 'freeSlotsLater';
      void this.loadLaterSlots(p.key);
    }
  }
  onReviewOtherTasks() {
    this.pendingPlan = null;
    this.focusIndex = 0;
    this.screen = 'triage';
  }
  /// Set by openTaskInPlanLater when it's a detour from a "pick a time"
  /// screen (arrow icon on a DayCalendar task block) rather than Triage's
  /// own "Plan later" button — backing out via closeFlow should return to
  /// that screen, still focused on the *original* task being placed, not
  /// dump onto Triage's swipe card for whichever task the arrow pointed
  /// at. A successful commit clears this too (commitPlanLocally) — that's
  /// a real completion, not a cancel, and lands on Triage same as always;
  /// only backing out without finishing needs the restore.
  private returnFromPlanLater: { screen: Screen; focusTaskId: string | null } | null = null;
  closeFlow() {
    const ret = this.returnFromPlanLater;
    this.returnFromPlanLater = null;
    this.planFlowTaskId = null;
    this.pendingPlan = null;
    this.pendingSlotPlan = null;
    if (ret) {
      if (ret.focusTaskId) this.selectFocus(ret.focusTaskId);
      this.screen = ret.screen;
      return;
    }
    this.screen = 'triage';
  }
  /// Jump straight to "Plan later" for another same-day task — the button
  /// on each task block in DayCalendar (see PlanToday/FreeSlotsLater/
  /// CalendarView). Noticing an awkwardly-placed task while placing a
  /// *different* one leads straight to the reason you'd tap it: moving it
  /// to another day, without a stop at its Triage card in between — and
  /// see returnFromPlanLater above for finding your way back afterward.
  openTaskInPlanLater(taskId: string) {
    // Only set on the *first* detour — a second arrow-tap before the first
    // one's flow has finished (e.g. hitting a conflict, backing out partway,
    // then tapping another task's arrow) used to silently overwrite this
    // with the second detour's own screen, losing track of the actual
    // origin closeFlow should return to.
    if (!this.returnFromPlanLater) {
      this.returnFromPlanLater = { screen: this.screen, focusTaskId: this.focusTaskRaw?.id ?? null };
    }
    this.selectFocus(taskId);
    this.openPlanLater();
    // openPlanLater pins whatever focus ended up on — but selectFocus can't
    // always land on this task: it searches queueTasks, which filters out
    // anything in justPlannedIds, and a task placed a moment ago on this
    // very calendar is exactly that. It would then quietly fall back to
    // index 0, i.e. a different task entirely. Pin the one the arrow was
    // actually tapped on.
    if (this.lookupTask(taskId)) this.planFlowTaskId = taskId;
  }
  backToPlanLater() {
    this.screen = 'planLater';
  }
  async openOverview() {
    this.screen = 'overview';
    await Promise.all([this.refreshEvents(), this.refreshWorkload()]);
  }
  closeOverview() {
    this.justPlannedIds = [];
    this.reviewingBacklog = false;
    this.screen = 'triage';
  }

  // --- standalone calendar view ---
  // A plain day-at-a-time calendar for browsing/reordering — unlike
  // PlanToday/FreeSlotsLater, there's no task being placed here (see
  // DayCalendar's allowPlacement prop), just whatever's already on that
  // day, draggable to a new time same as everywhere else DayCalendar shows
  // up.
  calendarViewDate: string = $state(this.toDateStr(new Date()));
  calendarViewOutlookEvents: OutlookBlock[] = $state([]);
  /// Already-completed tasks due this day — fetched separately from the
  /// client's own `tasks` list, which is deliberately incomplete-only (see
  /// queueTasks). Without this, a task shown all day in the calendar view
  /// simply vanishes the moment it's checked off, which read as done work
  /// going missing rather than done.
  calendarViewCompletedTasks: Task[] = $state([]);
  calendarViewLoading = $state(false);
  /// Deliberately its own thing rather than reusing dayLabelFor — that one
  /// is shared by Triage/Overview, which want a bare weekday name ("Monday")
  /// for the whole near-term stretch (see buildWorkloadDays). The calendar
  /// view is a plain day-by-day browser with no such "named bucket" concept
  /// — for anything beyond tomorrow, a bare weekday name alone doesn't say
  /// *which* Monday, so it shows the short weekday plus the date instead
  /// ("Mon, 24.8.").
  get calendarViewDayLabel(): string {
    const date = this.calendarViewDate;
    if (date === this.todayDateStr) return 'Today';
    if (date === addDaysToDateStr(this.todayDateStr, 1)) return 'Tomorrow';
    const [, m, d] = date.split('-').map(Number);
    return `${weekdayNameOfDateStr(date, 'short')}, ${d}.${m}.`;
  }
  /// The day's tasks that have no time yet: a due *date* on this day, but
  /// no due_at. They're the ones the calendar itself can't show — a block
  /// needs a time to sit at, which is why DayCalendar's otherTasks requires
  /// dueAt — and equally the ones most obviously still needing one, so
  /// CalendarView lists them under the day to be dragged onto it (see
  /// planUntimedTaskAt). A task linked to one of the day's Outlook events
  /// is never in here: linking adopts the event's own time, so it has a
  /// dueAt by definition.
  get calendarViewUntimedTasks(): Task[] {
    return this.tasks.filter((t) => t.dueOn === this.calendarViewDate && !t.dueAt);
  }
  openCalendarView() {
    // Follows the day being triaged, but never opens in the past: while
    // working through overdue tasks the active day is some date already
    // gone, and a calendar of a day you can no longer plan into is no use —
    // today is where that work has to land. A task due later still opens on
    // its own day, since only past dates are clamped. Stepping back with the
    // view's own arrows stays available; this is only where it starts.
    const today = this.todayDateStr;
    const from = this.activeDate || today;
    this.calendarViewDate = from < today ? today : from;
    this.screen = 'calendarView';
    void this.loadCalendarViewEvents();
  }
  closeCalendarView() {
    this.screen = 'triage';
  }
  calendarViewStepDay(dir: -1 | 1) {
    this.calendarViewDate = addDaysToDateStr(this.calendarViewDate, dir);
    void this.loadCalendarViewEvents();
  }
  /// Reuses free-slots purely for its outlookEvents half (see calendar.ts) —
  /// hours/busyTasks don't matter here since this view never reads `slots`.
  /// Fetched alongside day-tasks (completed tasks for the same day — see
  /// calendarViewCompletedTasks) so both loads race together rather than
  /// serially, same reasoning as every other boot-time Promise.all.
  async loadCalendarViewEvents() {
    this.calendarViewLoading = true;
    const date = this.calendarViewDate;
    try {
      const [freeSlots, dayTasks] = await Promise.all([
        api.get<{ slots: string[]; outlookEvents: OutlookBlock[] }>(`/api/calendar/free-slots?date=${date}&hours=1`),
        api.get<{ tasks: (Task & { completed: boolean })[] }>(`/api/calendar/day-tasks?date=${date}`),
      ]);
      // The view may have already stepped to a different day by the time
      // this resolves — a stale response landing after a newer one would
      // otherwise flash the wrong day's tasks/events onto the current one.
      if (this.calendarViewDate !== date) return;
      this.calendarViewOutlookEvents = freeSlots.outlookEvents;
      this.calendarViewCompletedTasks = dayTasks.tasks.filter((t) => t.completed);
    } catch (err) {
      this.reportError(err, 'Could not load calendar');
    } finally {
      if (this.calendarViewDate === date) this.calendarViewLoading = false;
    }
  }
  /// "Tasks without Due Date" in Overview — opens the exact same Triage
  /// screen/flow, just working through tasksWithoutDueDate instead of the
  /// normal queue (see queueTasks). Leaving to Settings/Overview and back
  /// returns to the normal queue, same as justPlannedIds' "re-open the day".
  reviewBacklog() {
    if (this.tasksWithoutDueDate.length === 0) return;
    this.pinnedEventId = null;
    this.reviewingBacklog = true;
    this.focusIndex = 0;
    this.screen = 'triage';
  }

  /// Clicking a day in Overview jumps Triage straight to that date — every
  /// named day is reachable this way whether or not it has a task yet (a
  /// day with only calendar events, or nothing at all, still needs to be
  /// reachable — see jumpToDate/activeDate). The aggregate "Next week" row
  /// has no single date to land on, so it keeps the old behavior of
  /// jumping to its earliest task instead (or telling you there isn't one)
  /// — calendar events aren't even fetched that far ahead.
  focusQueueForDay(day: WorkloadDay) {
    if (day.date) {
      // Clears justPlannedIds before jumping, so the day's own task (if
      // any) is found against the same (now unfiltered) queue it'll
      // actually be read against once this returns to Triage.
      this.closeOverview();
      this.jumpToDate(day.date);
      return;
    }
    if (!day.rangeStart || !day.rangeEnd) return;
    const rangeStart = new Date(day.rangeStart);
    const rangeEnd = new Date(day.rangeEnd);
    const matches = this.tasks
      .filter((t): t is Task & { dueAt: string } => !!t.dueAt && new Date(t.dueAt) >= rangeStart && new Date(t.dueAt) < rangeEnd)
      .sort((a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime());
    if (!matches.length) {
      this.showToast(`No tasks due ${day.label}`);
      return;
    }
    this.closeOverview();
    this.jumpToDate(matches[0].dueOn!);
  }

  /// Overview's synthetic "Past days" row (not a real workloadDays entry —
  /// there's no fixed capacity for a range of already-passed days) jumps to
  /// the single earliest overdue task instead, same as goPrev from today
  /// already does one task at a time.
  focusPastDays() {
    const earliest = [...this.overdueTasks].sort((a, b) => (a.dueOn < b.dueOn ? -1 : 1))[0];
    if (!earliest) return;
    this.closeOverview();
    this.jumpToDate(earliest.dueOn);
  }

  /// Clicking a calendar entry itself (not just its +/› action buttons) in
  /// Overview's "From your calendar" list reopens its card in Triage —
  /// pinning it (see pinnedEventId) so it shows regardless of link status,
  /// not just when it's unlinked and gating that day's tasks. An already
  /// linked event doesn't get relinked automatically; its card shows what
  /// it's currently linked to and offers the same add/link actions to
  /// change that, same as picking the link the first time.
  openEventInTriage(event: CalendarEvent) {
    this.closeOverview();
    this.jumpToDate(this.toLocalDateStr(event.start));
    this.pinnedEventId = event.id;
  }
  /// Tapping a calendar event's own row directly in Triage's "Up next" list
  /// (see queueEventsFrom) — same end state as openEventInTriage (jump to
  /// its day, pin it as the focus card) but without Overview's
  /// screen/justPlannedIds/reviewingBacklog resets, which don't apply since
  /// we're already on Triage.
  selectUpNextEvent(event: CalendarEvent) {
    this.jumpToDate(this.toLocalDateStr(event.start));
    this.pinnedEventId = event.id;
  }
  /// Calendar events from the active day onward, paired with their local
  /// date string — for Triage's "Up next" list (restItems) to merge
  /// alongside queueTasks so a fixed-time meeting shows up there too, not
  /// just tasks. `excludeId` is whichever event is already shown as the
  /// gating focus card above (Triage's currentEvent) so it isn't repeated.
  /// Meaningless while reviewing the backlog (no due date to compare
  /// against), same as activeDayUnlinkedEvents.
  queueEventsFrom(excludeId: string | null): { event: CalendarEvent; date: string }[] {
    if (this.reviewingBacklog) return [];
    const active = this.activeDate;
    return this.events
      .filter((e) => e.id !== excludeId)
      .map((e) => ({ event: e, date: this.toLocalDateStr(e.start) }))
      .filter((x) => x.date >= active)
      .sort((a, b) => a.event.start.localeCompare(b.event.start));
  }

  /// workloadDays, minus the aggregate "Next week" bucket whenever it would
  /// be pure redundancy: "tomorrow" already skips weekends (see
  /// buildWorkloadDays), so whenever today is a Friday, "tomorrow" already
  /// *is* next week's Monday — meaning every day "Next week" would cover is
  /// already individually listed as tomorrow/day2../day5, and the
  /// aggregate entry adds nothing but a second, vaguer way to reach the
  /// same days. Shared by every place that lists the full workloadDays set
  /// (laterDays below, Overview's day list) rather than each re-deriving it.
  get workloadDaysForDisplay(): WorkloadDay[] {
    const tomorrow = this.workloadDays.find((d) => d.key === 'tomorrow');
    const tomorrowIsMonday = !!tomorrow?.date && weekdayOfDateStr(tomorrow.date) === 1;
    return tomorrowIsMonday ? this.workloadDays.filter((d) => d.key !== 'nextweek') : this.workloadDays;
  }
  /// "Today" is normally excluded — this flow's whole purpose is choosing
  /// some *other* day. But it's also reached via a task block's "Plan
  /// later" arrow (openTaskInPlanLater — DayCalendar, reachable from any
  /// day's view, not just today's), which can land here for a task that
  /// isn't due today at all. For that task, "Today" is a genuine, useful
  /// target — pulling it in — not a redundant option, so it's only left
  /// out when the task actually is already due today.
  get laterDays() {
    const focusDueOn = this.planFlowTask?.dueOn ?? null;
    const alreadyToday = focusDueOn === this.todayDateStr;
    return this.workloadDaysForDisplay
      .filter((d) => d.key !== 'today' || !alreadyToday)
      .map((d) => ({
        key: d.key,
        label: d.label,
        badgeLabel: d.loaded ? `${roundHours(d.planned)}/${roundHours(d.capacity)}h` : '—',
        tone: !d.loaded ? ('neutral' as const) : d.planned / d.capacity >= 1 ? ('wrong' as const) : ('correct' as const),
      }));
  }

  /// Monday of the current calendar week (could be a past date this week) —
  /// shared basis for weekDeferOptions and nextWeekDays below, both of
  /// which reason in real Mon-Sun weeks rather than the rolling
  /// today/tomorrow/day2../day5 run.
  private get thisWeekMondayStr(): string {
    const today = this.todayDateStr;
    const day = weekdayOfDateStr(today);
    const mondayOffset = day === 0 ? -6 : 1 - day;
    return addDaysToDateStr(today, mondayOffset);
  }
  /// Device-local, deliberately — only used left as-is for activeDate's and
  /// calendarViewDate's own field initializers, which (like
  /// buildSkeletonWorkloadDays above) run at construction time before
  /// `this.timezone` exists to be aware of yet. Every getter/method that
  /// runs *after* boot uses todayDateStr (timezone-aware) instead — see
  /// app/src/lib/tz.ts.
  private toDateStr(d: Date): string {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  /// A due-at ISO string (a real UTC instant — see toIsoDateTime) has to be
  /// read back through the *device's* local getters to recover the
  /// wall-clock date/time it was set to, not string-sliced: slicing an ISO
  /// string reads its UTC digits directly, which are only ever right for a
  /// UTC device — everywhere else it's off by the local UTC offset (e.g. a
  /// drag to 11:00 on a UTC+2 device round-tripped through dueAtIso.slice()
  /// used to redisplay as 09:00).
  /// Which calendar day (or time) `iso` (a real UTC instant — a calendar
  /// event's start, say) falls on *in the user's own configured timezone*
  /// — not the device's ambient one, which can silently differ from it
  /// (most obviously while traveling). See app/src/lib/tz.ts.
  private toLocalDateStr(iso: string): string {
    return dateStrInTz(new Date(iso), this.timezone);
  }
  private toLocalTimeStr(iso: string): string {
    return hhmmInTz(new Date(iso), this.timezone);
  }

  /// Booked/fullness cue shared by every "pick a day" surface — the later
  /// day buckets (laterDays, tracked against real server capacity data) as
  /// well as everything below this class doesn't have server-fetched
  /// capacity for (weekDeferOptions, nextWeekDays, the calendar grid): all
  /// of it's cheap to compute client-side since every task is already
  /// loaded. Seeing at a glance how booked a day already is before picking
  /// it is a core part of what this app is for, so every one of these
  /// surfaces shows it, not just the ones with a server round-trip behind
  /// them already.
  private fullnessFor(date: string): { planned: number; capacity: number; ratio: number } {
    const capacity = this.dailyCapacityHours;
    const planned = this.plannedHoursFor(date);
    return { planned, capacity, ratio: capacity > 0 ? planned / capacity : 0 };
  }

  /// "d.m." with no leading zeros (e.g. "31.8.") — matches how the range in
  /// weekDeferOptions' labels is meant to read.
  private fmtDayMonthStr(dateStr: string): string {
    const [, m, d] = dateStr.split('-').map(Number);
    return `${d}.${m}.`;
  }
  /// "Further in the future, I'll plan it later" quick actions — unlike
  /// laterDays, these don't lead to a time-slot picker; they just push the
  /// due date out to a future week's Monday with no due time (see
  /// deferToWeek). The badge is the *whole* work week's fullness (Mon-Fri),
  /// not just Monday's — a single day's 9h capacity read as "how full is
  /// the week" made every one of these look nearly empty regardless of
  /// what was actually already planned that week. The label spells out the
  /// week's actual date range since "in 2/3/4 weeks" alone doesn't say
  /// which days that is without doing the math yourself.
  get weekDeferOptions(): { key: string; label: string; date: string; badgeLabel: string; tone: 'correct' | 'wrong' }[] {
    return [2, 3, 4].map((n) => {
      const date = addDaysToDateStr(this.thisWeekMondayStr, n * 7);
      const weekDates = [0, 1, 2, 3, 4].map((i) => addDaysToDateStr(date, i));
      const planned = weekDates.reduce((sum, d) => sum + this.plannedHoursFor(d), 0);
      const capacity = this.dailyCapacityHours * weekDates.length;
      const ratio = capacity > 0 ? planned / capacity : 0;
      const friday = addDaysToDateStr(date, 4);
      const range = `${this.fmtDayMonthStr(date)} - ${this.fmtDayMonthStr(friday)}`;
      return { key: `week+${n}`, label: `Plan in ${n} weeks (${range})`, date, badgeLabel: `${roundHours(planned)}/${roundHours(capacity)}h`, tone: ratio >= 1 ? 'wrong' : 'correct' };
    });
  }

  /// The 5 real weekdays of next calendar week — "Next week" opens this
  /// list to pick a specific day from, unlike the other later-day buckets
  /// (which stay untouched, still just today/tomorrow/day2../day5 plus the
  /// week+N no-time defers above).
  get nextWeekDays(): { key: string; label: string; date: string; badgeLabel: string; tone: 'correct' | 'wrong' }[] {
    const nextMonday = addDaysToDateStr(this.thisWeekMondayStr, 7);
    return [0, 1, 2, 3, 4].map((n) => {
      const date = addDaysToDateStr(nextMonday, n);
      const { planned, capacity, ratio } = this.fullnessFor(date);
      return { key: `nextweekday+${n}`, label: weekdayNameOfDateStr(date), date, badgeLabel: `${roundHours(planned)}/${roundHours(capacity)}h`, tone: ratio >= 1 ? 'wrong' : 'correct' };
    });
  }
  openNextWeekDays() {
    this.screen = 'nextWeekDays';
  }
  /// Picking a specific day of next week reuses the same "arbitrary date"
  /// plumbing as the manual "Pick a date" flow (laterDayKey: 'custom' /
  /// dateFor('custom') reading customDateValue) rather than adding a new
  /// bucket key to workloadDays — these days have no tracked capacity data
  /// of their own, same reasoning as weekDeferOptions above.
  selectSpecificDay(date: string, label: string) {
    if (this.quickPlanMode) {
      this.quickPlanTo(date, label);
      return;
    }
    this.customDateValue = date;
    this.customDayLabel = label;
    this.laterDayKey = 'custom';
    this.laterSlots = [];
    this.screen = 'freeSlotsLater';
    void this.loadLaterSlots('custom');
  }

  // --- "Pick a date" calendar grid ---
  // The month currently on screen — separate from the actual calendar date
  // so prev/next navigation doesn't touch "today". Reset to the real
  // current month each time the screen opens (see openPickDate).
  private calendarCursor = $state({ year: 2000, month: 0 });
  get calendarMonthLabel(): string {
    const { year, month } = this.calendarCursor;
    const firstOfMonth = new Date(Date.UTC(year, month, 1));
    return firstOfMonth.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  }
  openPickDate() {
    const [year, month] = this.todayDateStr.split('-').map(Number);
    this.calendarCursor = { year, month: month - 1 };
    this.screen = 'pickDate';
  }
  calendarPrevMonth() {
    const { year, month } = this.calendarCursor;
    this.calendarCursor = month === 0 ? { year: year - 1, month: 11 } : { year, month: month - 1 };
  }
  calendarNextMonth() {
    const { year, month } = this.calendarCursor;
    this.calendarCursor = month === 11 ? { year: year + 1, month: 0 } : { year, month: month + 1 };
  }
  /// Same formula as the server's dailyCapacityHours (workload.ts) —
  /// there's no per-day capacity data to fetch for a whole visible month,
  /// but every task is already loaded client-side, so both halves of the
  /// fullness ratio are cheap to compute here directly.
  private get dailyCapacityHours(): number {
    const [sh, sm] = this.prefStartTime.split(':').map(Number);
    const [eh, em] = this.prefEndTime.split(':').map(Number);
    return Math.max(0, (eh * 60 + em - (sh * 60 + sm)) / 60);
  }
  /// Planned hours for one date — timed tasks only (dueAt set), same
  /// definition workloadDays/the capacity badge already use elsewhere, so
  /// the calendar's fullness cue reads consistently with the rest of the app.
  private plannedHoursFor(date: string): number {
    return this.tasks.filter((t) => t.dueOn === date && t.dueAt).reduce((sum, t) => sum + t.hours, 0);
  }
  get calendarWeeks(): { date: string; day: number; inMonth: boolean; isToday: boolean; isPast: boolean; ratio: number }[][] {
    const { year, month } = this.calendarCursor;
    const firstOfMonthStr = `${year}-${String(month + 1).padStart(2, '0')}-01`;
    const startOffset = (weekdayOfDateStr(firstOfMonthStr) + 6) % 7; // Monday-first
    const gridStartStr = addDaysToDateStr(firstOfMonthStr, -startOffset);
    const todayStr = this.todayDateStr;
    const cells = Array.from({ length: 42 }, (_, i) => {
      const dateStr = addDaysToDateStr(gridStartStr, i);
      const [, cellMonth, cellDay] = dateStr.split('-').map(Number);
      return {
        date: dateStr,
        day: cellDay,
        inMonth: cellMonth - 1 === month,
        isToday: dateStr === todayStr,
        isPast: dateStr < todayStr,
        ratio: this.fullnessFor(dateStr).ratio,
      };
    });
    const weeks: (typeof cells)[] = [];
    for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
    return weeks;
  }

  /// Persistent (localStorage) toggle for the later-day planning flows
  /// below (selectLaterDay/selectSpecificDay — reached from PlanLater,
  /// NextWeekDays and PickDate) — when on, picking a day commits straight
  /// to it with no due time and no confirmations (skips the slot picker
  /// and the day-full warning entirely, same as deferToWeek already does
  /// for the further-out weeks), for someone working through a big
  /// backlog who'd rather just get things onto the right day than pick an
  /// exact time for every single task. Device-local, not synced — closer
  /// to a keyboard-shortcut habit than a real setting.
  quickPlanMode: boolean = $state(localStorage.getItem('quickPlanMode') === '1');
  toggleQuickPlanMode() {
    this.quickPlanMode = !this.quickPlanMode;
    localStorage.setItem('quickPlanMode', this.quickPlanMode ? '1' : '0');
  }
  /// The quickPlanMode shortcut shared by selectLaterDay/selectSpecificDay
  /// — commits the task being planned straight to `date` with no due time.
  /// Same shape as deferToWeek just below (and reuses
  /// restoreTaskDueFieldsLocally the same way, for the same reason).
  private quickPlanTo(date: string, label: string) {
    const task = this.planFlowTaskForCommit('quickPlanTo');
    if (!task) return;
    this.planFlowTaskId = null;
    const previousDueOn = task.dueOn;
    const previousDueAt = task.dueAt;
    this.restoreTaskDueFieldsLocally(task.id, date, null);
    if (!this.justPlannedIds.includes(task.id)) this.justPlannedIds = [...this.justPlannedIds, task.id];
    this.focusIndex = Math.min(this.focusIndex, Math.max(0, this.queueTasks.length - 1));
    this.returnFromPlanLater = null;
    this.screen = 'triage';
    this.showToast(`Moved "${task.name}" to ${label} · syncing to Asana`, {
      label: 'Undo',
      onClick: () => {
        this.justPlannedIds = this.justPlannedIds.filter((id) => id !== task.id);
        this.restoreTaskDueFieldsAndRefocus(task.id, previousDueOn, previousDueAt);
      },
    });
  }

  /// Moves the task being planned out to a future week's Monday with no
  /// specific due time — a deliberate "I'll figure out the time later"
  /// deferral, not a placement. Reuses restoreTaskDueFieldsLocally (see its
  /// comment) purely for its "set these exact due fields and write through"
  /// mechanics — this isn't an undo, just the same field-setting shape.
  deferToWeek(key: string) {
    const opt = this.weekDeferOptions.find((w) => w.key === key);
    if (!opt) return;
    // The pinned task this flow was opened for, not whatever focus points
    // at now — see planFlowTaskForCommit. This is the exact call site the
    // "tapped 'When later?' twice, two different tasks moved" report came
    // from.
    const task = this.planFlowTaskForCommit('deferToWeek');
    if (!task) return;
    this.planFlowTaskId = null;
    const previousDueOn = task.dueOn;
    const previousDueAt = task.dueAt;
    this.restoreTaskDueFieldsLocally(task.id, opt.date, null);
    if (!this.justPlannedIds.includes(task.id)) this.justPlannedIds = [...this.justPlannedIds, task.id];
    this.focusIndex = Math.min(this.focusIndex, Math.max(0, this.queueTasks.length - 1));
    this.returnFromPlanLater = null;
    this.screen = 'triage';
    this.showToast(`Moved "${task.name}" to ${opt.label} · syncing to Asana`, {
      label: 'Undo',
      onClick: () => {
        this.justPlannedIds = this.justPlannedIds.filter((id) => id !== task.id);
        this.restoreTaskDueFieldsAndRefocus(task.id, previousDueOn, previousDueAt);
      },
    });
  }

  private toIsoDateTime(date: string, hhmm: string): string {
    return new Date(`${date}T${hhmm}:00`).toISOString();
  }
  /// The due-at instant to write for work that *starts* at `hhmm` on
  /// `date`. A due time is a deadline, so a task occupies the `hours`
  /// before it, not after — that's how DayCalendar draws its blocks, how
  /// findConflicts and the server's free-slots busy ranges treat them, and
  /// what linking a task to a calendar event has always written (the
  /// event's *end* — see linkEventToTaskAfterConflictCheck's info.end).
  /// Every placement in this app picks a start (a free slot's start, a
  /// tapped or dragged position on the day calendar), so this is the one
  /// place that turns one into the deadline actually stored in Asana.
  private dueIsoForStart(date: string, hhmm: string, hours: number): string {
    return new Date(new Date(this.toIsoDateTime(date, hhmm)).getTime() + hours * 3_600_000).toISOString();
  }
  private slotStart(slot: string): string {
    return slotStartTime(slot);
  }

  /// The double-book check against a live Asana re-fetch used to be the
  /// dominant cost of planning a task — this checks the same already-loaded
  /// `tasks` a free-slots list was built from instead, so it's instant, at
  /// the cost of trusting client-side data that could in principle be a few
  /// seconds stale (matches how free-slots itself already trusts it).
  ///
  /// A genuine [start, start+hours) range overlap, not just "is something
  /// else due at this exact instant" — that exact-match version was fine
  /// back when the only way to reach this was tapping one of the server's
  /// own pre-chunked, already-non-overlapping slot buttons (the only real
  /// conflict a same-instant check could ever catch was a race against
  /// something committed after that list was fetched). Now that a
  /// placement can land anywhere via drag or the auto-seeded suggestion,
  /// a task sitting in the *middle* of the requested range (not exactly at
  /// its start) needs to be caught too, or it silently gets talked over.
  ///
  /// Takes the *start* of the proposed range, not its due-at — every caller
  /// is placing work at a time it should begin, and the deadline that gets
  /// written is that plus the task's own hours (see dueIsoForStart).
  private findConflicts(startIso: string, hours: number, excludeTaskId: string): ConflictItem[] {
    const start = new Date(startIso).getTime();
    const end = start + hours * 3_600_000;
    return this.tasks
      .filter((t) => t.id !== excludeTaskId && t.dueAt)
      .filter((t) => {
        // A due time is a deadline: the task occupies the `hours` *before*
        // it (dueIsoForStart), so that — not [dueAt, dueAt+hours) — is the
        // range another placement can actually collide with.
        const tEnd = new Date(t.dueAt!).getTime();
        const tStart = tEnd - t.hours * 3_600_000;
        return start < tEnd && tStart < end;
      })
      .map((t) => ({ name: t.name, hours: t.hours }));
  }

  /// The one place local state changes to reflect a due-date write —
  /// setting one (the task moves into `tasks` if it wasn't there yet, e.g.
  /// planning a "Tasks without Due Date" backlog item) or clearing one
  /// entirely (the task moves into `tasksWithoutDueDate`, since no due date
  /// at all takes it out of the server's queue too — see taskQueue.ts and
  /// setTaskDueAt's "clears due_at *and* due_on" behavior). Symmetric by
  /// construction: calling it again with the previous value is exactly
  /// what undoing any of these actions needs.
  private setTaskDueDateLocally(taskId: string, dueAtIso: string | null) {
    const existing = this.tasks.find((t) => t.id === taskId) ?? this.tasksWithoutDueDate.find((t) => t.id === taskId);
    if (!existing) return;
    const updated: Task = {
      ...existing,
      dueAt: dueAtIso,
      dueOn: dueAtIso ? this.toLocalDateStr(dueAtIso) : null,
      dueHour: dueAtIso ? this.toLocalTimeStr(dueAtIso) : null,
    };
    this.tasks = this.tasks.filter((t) => t.id !== taskId);
    this.tasksWithoutDueDate = this.tasksWithoutDueDate.filter((t) => t.id !== taskId);
    // Re-sorted, not just appended — see sortedQueueOrder for why a list
    // whose order no longer matches its own due dates is a hard crash
    // rather than a cosmetic wrinkle.
    if (dueAtIso) this.tasks = sortedQueueOrder([...this.tasks, updated]);
    else this.tasksWithoutDueDate = [...this.tasksWithoutDueDate, updated];
  }

  /// Undo needs to restore a task's exact previous state, not just its
  /// previous `dueAt` — a task due today with no specific *time* (common:
  /// most tasks enter the queue this way) has `dueAt: null` but `dueOn`
  /// set, which setTaskDueDateLocally alone can't tell apart from "no due
  /// date at all" (also dueAt: null). This restores both fields directly,
  /// and writes through as a genuine "date only" update when that's the
  /// state being restored — see enqueueDueWrite.
  private restoreTaskDueFieldsLocally(taskId: string, previousDueOn: string | null, previousDueAt: string | null) {
    this.setTaskDueFieldsLocally(taskId, previousDueOn, previousDueAt);
    this.enqueueDueWrite(taskId, previousDueAt, previousDueOn);
  }
  /// The local half of the above, without the write-through — for the one
  /// caller that batches its own single bulk request instead of one PATCH
  /// per task (resetToday).
  private setTaskDueFieldsLocally(taskId: string, dueOn: string | null, dueAt: string | null) {
    const existing = this.tasks.find((t) => t.id === taskId) ?? this.tasksWithoutDueDate.find((t) => t.id === taskId);
    if (!existing) return;
    const updated: Task = { ...existing, dueOn, dueAt, dueHour: dueAt ? this.toLocalTimeStr(dueAt) : null };
    this.tasks = this.tasks.filter((t) => t.id !== taskId);
    this.tasksWithoutDueDate = this.tasksWithoutDueDate.filter((t) => t.id !== taskId);
    if (dueOn) this.tasks = sortedQueueOrder([...this.tasks, updated]);
    else this.tasksWithoutDueDate = [...this.tasksWithoutDueDate, updated];
  }

  /// Every "undo" that wants the user looking at the restored task again
  /// (plan/defer/remove-due-date's Undo) needs more than
  /// restoreTaskDueFieldsLocally + selectFocus: the task has to be put back
  /// where its restored due date actually belongs *and* refocused there.
  /// This used to splice it in at a fixed position instead — first the end
  /// of the list, which made focusing it render an empty "Up next" (the
  /// original bug report: undoing "remove due date" looked like it wiped
  /// the queue), then the front, which fixed that but left `tasks` in an
  /// order contradicting its own due dates — the crash sortedQueueOrder
  /// exists to prevent. Sorting it into place solves both at once, and Up
  /// next renders the whole queue now anyway, so there's no longer any
  /// position that can make it look empty.
  ///
  /// Callers must clear the task from justPlannedIds (if applicable)
  /// *before* calling this — this reads queueTasks to find the task's new
  /// index, which excludes anything still in justPlannedIds.
  private restoreTaskDueFieldsAndRefocus(taskId: string, previousDueOn: string | null, previousDueAt: string | null) {
    this.restoreTaskDueFieldsLocally(taskId, previousDueOn, previousDueAt);
    const idx = this.queueTasks.findIndex((t) => t.id === taskId);
    if (idx !== -1) this.focusIndex = idx;
  }

  /// Fires the actual Asana write without making the caller wait on it —
  /// the write itself already happens on the server's background queue
  /// (pendingActionQueue.ts) regardless, so there's nothing left worth
  /// blocking the UI on. Errors (e.g. a genuinely dropped connection, not
  /// the write's own retries — those are the queue's problem) still surface
  /// as a toast. `dueOn` only matters when `dueAt` is null: it distinguishes
  /// "due this date, no specific time" from "no due date at all" — see
  /// DueUpdate in the server's asana.ts. Every forward-planning call site
  /// only ever sets a real instant or clears entirely, so they can omit it;
  /// only restoreTaskDueFieldsLocally (undo) ever needs to pass it.
  private enqueueDueWrite(taskId: string, dueAtIso: string | null, dueOn?: string | null) {
    const body: { dueAt: string | null; dueOn?: string | null } = { dueAt: dueAtIso };
    if (!dueAtIso && dueOn) body.dueOn = dueOn;
    api.patch(`/api/tasks/${encodeURIComponent(taskId)}`, body).catch((err) => {
      this.reportError(err, 'Could not update the task in Asana');
    });
  }

  /// Bumps a day's planned hours optimistically (a real refreshWorkload()
  /// would show the same number eventually, but only after a round trip we
  /// don't want to wait on) so the capacity badge and a possible
  /// celebration both react immediately instead of on the next unrelated
  /// refresh. The celebration only fires on the exact booking that pushes
  /// the day from under capacity to full — checking `planned >= capacity`
  /// alone (the old bug) stays true for every booking after the first one
  /// that fills the day, e.g. clearing out a pile of overdue tasks onto an
  /// already-full today used to confetti on every single one of them.
  private bumpWorkloadLocally(dayKey: string, addedHours: number) {
    const idx = this.workloadDays.findIndex((d) => d.key === dayKey);
    if (idx === -1) return;
    const before = this.workloadDays[idx];
    const updated = { ...before, planned: Math.round((before.planned + addedHours) * 10) / 10 };
    this.workloadDays = [...this.workloadDays.slice(0, idx), updated, ...this.workloadDays.slice(idx + 1)];
    const justFilled = updated.capacity > 0 && before.planned < updated.capacity && updated.planned >= updated.capacity;
    if (justFilled) {
      this.celebrationLabel = `${updated.label} is fully planned!`;
      this.celebrationKey++;
    }
  }

  /// The shared tail of every "plan this task" action: update local state
  /// to already reflect the outcome, hide the task from the swipeable
  /// queue until the user leaves and returns to Triage (see
  /// justPlannedIds), and fire the actual write in the background — all of
  /// which makes the screen close the instant you tap, not once Asana
  /// confirms. The toast's Undo restores the task's previous due date
  /// (also fired in the background) and jumps focus back to it.
  private commitPlanLocally(task: Task, dueAtIso: string, toastMsg: string, dayKey: string) {
    trackEvent('Task', 'Planned', dayKey);
    const previousDueOn = task.dueOn;
    const previousDueAt = task.dueAt;
    // Planning a task *for later* removes it from today's queue entirely
    // (justPlannedIds below), so whatever the focusIndex setter's own
    // auto-follow lands on next is just wherever the flat, all-days queue
    // happens to continue — often a different day entirely, which used to
    // silently drag the whole screen forward to that day. The day being
    // triaged shouldn't change just because one task on it got moved
    // elsewhere — Triage already renders a same-day empty state
    // ("taskMatchesActiveDate") when focus ends up pointing past today, so
    // pinning activeDate back here is enough to keep the user on today
    // (showing whatever's left, or that empty state if nothing is) rather
    // than jumping to wherever the just-moved task (or its neighbors) live.
    //
    // Only while that day still has something to *show*, though: pinning
    // unconditionally is what stranded the queue on a dead-end "Nothing due
    // <day>" screen after moving the day's last remaining task away (with
    // hundreds still queued behind it, and only the date-nav arrows as a way
    // out). The condition mirrors exactly what Triage renders — its focus
    // card needs the task at the new focusIndex to be on that date
    // ("taskMatchesActiveDate"), and its event gate needs an unlinked event
    // on it ("activeDayUnlinkedEvents"). Neither means the day is finished,
    // so drop the pin and let the focusIndex setter's own follow-the-queue
    // behavior stand: triage continues at the next task instead of stopping.
    // Note "tasks left on that day" would be the wrong test — tasks skipped
    // earlier stay in the queue *behind* focus, so a day whose every task was
    // already traversed still has some, and pinning to it shows that same
    // dead end (the header's own "0 tasks left to traverse" agrees).
    const activeDateBeforeCommit = this.activeDate;
    this.setTaskDueDateLocally(task.id, dueAtIso);
    if (!this.justPlannedIds.includes(task.id)) this.justPlannedIds = [...this.justPlannedIds, task.id];
    this.focusIndex = Math.min(this.focusIndex, Math.max(0, this.queueTasks.length - 1));
    if (this.dayStillShowsSomething(activeDateBeforeCommit)) this.activeDate = activeDateBeforeCommit;
    // A real completion, not a cancel — lands on Triage same as always
    // rather than returnFromPlanLater's "go back to where this detour
    // started" (see openTaskInPlanLater), and clears it so it can't apply
    // to some later, unrelated close. Clearing the flow's pinned task is
    // what makes a second, stale tap on the screen that just committed a
    // no-op instead of a silent second commit (see planFlowTaskForCommit).
    this.returnFromPlanLater = null;
    this.planFlowTaskId = null;
    this.screen = 'triage';
    this.bumpWorkloadLocally(dayKey, task.hours);
    this.enqueueDueWrite(task.id, dueAtIso);
    this.showToast(toastMsg, {
      label: 'Undo',
      onClick: () => {
        this.justPlannedIds = this.justPlannedIds.filter((id) => id !== task.id);
        this.restoreTaskDueFieldsAndRefocus(task.id, previousDueOn, previousDueAt);
        this.bumpWorkloadLocally(dayKey, -task.hours);
      },
    });
  }

  /// Drag-to-move on the day calendar (see DayCalendar.svelte) — moves a
  /// *different* task than the one currently being planned, without
  /// disturbing the current planning flow (no screen change). Overlaps are
  /// allowed — the calendar renders them side-by-side rather than blocking
  /// the move, so this never needs to consult findConflicts.
  /// `hhmm` is where the block's *top* was dropped, i.e. when the work now
  /// starts — the deadline written is that plus its hours (dueIsoForStart).
  moveOtherTask(taskId: string, date: string, hhmm: string): boolean {
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) return false;
    const dueAtIso = this.dueIsoForStart(date, hhmm, task.hours);
    const previousDueOn = task.dueOn;
    const previousDueAt = task.dueAt;
    this.setTaskDueDateLocally(taskId, dueAtIso);
    this.enqueueDueWrite(taskId, dueAtIso);
    this.showToast(`Moved to ${hhmm} · syncing to Asana`, {
      label: 'Undo',
      onClick: () => this.restoreTaskDueFieldsLocally(taskId, previousDueOn, previousDueAt),
    });
    return true;
  }
  /// Giving one of the day's untimed tasks a time by dropping it on the
  /// calendar (see CalendarView's tray and calendarViewUntimedTasks) — the
  /// counterpart of moveOtherTask, which only ever moves a task that
  /// already has one. Same deliberate lack of a conflict check: the
  /// calendar draws overlaps side by side rather than refusing them, and
  /// the drop lands exactly where the user aimed it.
  ///
  /// Undo goes through restoreTaskDueFieldsLocally with the task's previous
  /// fields rather than just clearing dueAt: "due this day, no time" is
  /// dueOn set with dueAt null, which a plain clear can't express (see that
  /// method) — and getting that pair back is exactly what returns the task
  /// to the tray it was dragged out of.
  planUntimedTaskAt(taskId: string, date: string, hhmm: string): boolean {
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) return false;
    const previousDueOn = task.dueOn;
    const previousDueAt = task.dueAt;
    const dueAtIso = this.dueIsoForStart(date, hhmm, task.hours);
    const dayKey = this.workloadDays.find((d) => d.date === date)?.key ?? null;
    trackEvent('Task', 'Planned', dayKey ?? 'calendarDrag');
    this.setTaskDueDateLocally(taskId, dueAtIso);
    this.enqueueDueWrite(taskId, dueAtIso);
    // A task with a due date but no due *time* counts as zero planned hours
    // (buildWorkloadItems server-side skips anything without a dueAt — it
    // has no place on the day's timeline to occupy), so giving it one
    // genuinely adds its hours to that day. Only for a day that has a
    // workload bucket at all: the calendar view browses arbitrary dates,
    // including ones past the last bucket.
    if (dayKey && !previousDueAt) this.bumpWorkloadLocally(dayKey, task.hours);
    this.showToast(`Planned "${task.name}" at ${hhmm} · syncing to Asana`, {
      label: 'Undo',
      onClick: () => {
        this.restoreTaskDueFieldsLocally(taskId, previousDueOn, previousDueAt);
        if (dayKey && !previousDueAt) this.bumpWorkloadLocally(dayKey, -task.hours);
      },
    });
    return true;
  }
  /// Clearing a due date entirely takes a task out of deriveQueue's queue
  /// server-side (no due date at all), so — unlike a normal re-plan — the
  /// optimistic update here moves it out of `tasks` into
  /// `tasksWithoutDueDate` rather than just updating it in place.
  clearOtherTaskDueDate(taskId: string): void {
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) return;
    const previousDueOn = task.dueOn;
    const previousDueAt = task.dueAt;
    this.setTaskDueDateLocally(taskId, null);
    this.enqueueDueWrite(taskId, null);
    this.showToast('Due time cleared · syncing to Asana', {
      label: 'Undo',
      onClick: () => this.restoreTaskDueFieldsLocally(taskId, previousDueOn, previousDueAt),
    });
  }

  tryPlanTodaySlot(slot: string) {
    const date = this.dateFor('today');
    if (!date) return;
    const task = this.planFlowTaskForCommit('tryPlanTodaySlot');
    if (!task) return;
    const startIso = this.toIsoDateTime(date, this.slotStart(slot));
    const conflicts = this.findConflicts(startIso, task.hours, task.id);
    if (conflicts.length && this.confirmDoubleBooking) {
      this.conflictItems = conflicts;
      this.pendingSlotPlan = { kind: 'today', slot, taskId: task.id };
      this.screen = 'slotConflict';
      return;
    }
    const dueAtIso = this.dueIsoForStart(date, this.slotStart(slot), task.hours);
    this.commitPlanLocally(task, dueAtIso, `Planned "${task.name}" today at ${slot} · syncing to Asana`, 'today');
  }

  /// Not private — see loadTodaySlots' comment, same reasoning applies to
  /// FreeSlotsLater.svelte's $effect.
  async loadLaterSlots(dayKey: string) {
    const date = this.dateFor(dayKey);
    const focus = this.planFlowTask;
    if (!date || !focus) return;
    this.laterSlotsLoading = true;
    try {
      const res = await api.get<{ slots: string[]; outlookEvents: OutlookBlock[] }>(`/api/calendar/free-slots?${this.freeSlotsQuery(date, focus.hours, focus.id)}`);
      this.laterSlots = res.slots;
      this.laterOutlookEvents = res.outlookEvents;
    } catch (err) {
      this.reportError(err, 'Could not load free slots', { label: 'Retry', onClick: () => void this.loadLaterSlots(dayKey) });
    } finally {
      this.laterSlotsLoading = false;
    }
  }
  /// Same reasoning as earliestTodaySlotStart, for FreeSlotsLater's
  /// DayCalendar.
  get earliestLaterSlotStart(): string | null {
    const date = this.chosenDate;
    const focus = this.planFlowTask;
    const clean = date && focus ? this.firstFreeSlotStart(this.laterSlots, date, focus.hours, focus.id) : null;
    if (clean) return clean;
    if (this.laterSlotsLoading) return null;
    // See earliestTodaySlotStart's comment — same reasoning.
    if (date && focus) return this.scanForFreeStart(date, focus.hours, focus.id);
    return this.prefStartTime;
  }
  /// Prefers a slot the client's own findConflicts also agrees is free —
  /// the slots list is a snapshot from whenever it was fetched, and
  /// another task's due time can change locally (e.g. a plan committed
  /// elsewhere in the same session) without anything re-fetching this;
  /// this catches that instead of confidently auto-placing on top of a
  /// real conflict. Returns null if every slot now conflicts — the caller
  /// falls back to scanForFreeStart rather than trusting the list blindly.
  private firstFreeSlotStart(slots: string[], date: string, hours: number, excludeTaskId: string): string | null {
    for (const slot of slots) {
      const start = slotStartTime(slot);
      if (this.findConflicts(this.toIsoDateTime(date, start), hours, excludeTaskId).length === 0) return start;
    }
    return null;
  }
  /// Live fallback for when every candidate in the (possibly stale,
  /// server-fetched) slots list now conflicts — scans the working day in
  /// SNAP_MIN steps against the *current* task list (not the snapshot the
  /// server computed slots from), so a task that arrived or got planned
  /// locally after that fetch can't cause this to land on a slot it would
  /// immediately flag as double-booked. Only reaches prefStartTime
  /// unchecked if truly nothing in the whole working day is free.
  private scanForFreeStart(date: string, hours: number, excludeTaskId: string): string {
    const SNAP_MIN = 15;
    const [sh, sm] = this.prefStartTime.split(':').map(Number);
    const [eh, em] = this.prefEndTime.split(':').map(Number);
    const dayEndMin = eh * 60 + em;
    for (let mins = sh * 60 + sm; mins + hours * 60 <= dayEndMin; mins += SNAP_MIN) {
      const hhmm = `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
      if (this.findConflicts(this.toIsoDateTime(date, hhmm), hours, excludeTaskId).length === 0) return hhmm;
    }
    return this.prefStartTime;
  }

  tryPlanLaterSlot(slot: string) {
    const dayKey = this.laterDayKey;
    const date = dayKey ? this.dateFor(dayKey) : null;
    if (!dayKey || !date) return;
    const task = this.planFlowTaskForCommit('tryPlanLaterSlot');
    if (!task) return;
    const startIso = this.toIsoDateTime(date, this.slotStart(slot));
    const conflicts = this.findConflicts(startIso, task.hours, task.id);
    if (conflicts.length && this.confirmDoubleBooking) {
      this.conflictItems = conflicts;
      this.pendingSlotPlan = { kind: 'later', dayKey, slot, taskId: task.id };
      this.screen = 'slotConflict';
      return;
    }
    const dueAtIso = this.dueIsoForStart(date, this.slotStart(slot), task.hours);
    this.commitPlanLocally(task, dueAtIso, `Planned "${task.name}" for ${this.chosenDayLabel} at ${slot} · syncing to Asana`, dayKey);
  }

  /// Clears pendingSlotPlan as literally the first thing, before any lookup
  /// or await — makes this safe against firing twice for the same conflict
  /// (a fast double-tap on "Double-book anyway" was a real, reported bug:
  /// the first call's commitPlanLocally advances focusIndex to the next
  /// queued task via justPlannedIds, so a second call that re-read
  /// focusTaskRaw instead of a pinned id would double-book *that* task
  /// instead — reading as "confirming moves another task"). Once cleared,
  /// a second near-simultaneous call just sees `p` as null and no-ops.
  async resolveConflictAnyway() {
    const p = this.pendingSlotPlan;
    if (!p) {
      // The exact guard that fixed the double-tap bug — a second call this
      // close together used to double-book whatever task focus had already
      // drifted to. Logged so we know empirically how often a stale/
      // duplicate invocation like this actually happens in practice, not
      // just that this one instance got caught and fixed.
      this.logAnomaly('resolveConflictAnyway.noPendingPlan', 'Called with no pendingSlotPlan — likely a duplicate/stale invocation', {
        screen: this.screen,
      });
      // Used to just return, leaving this screen up with nothing behind
      // it: both "Double-book anyway" and "Don't warn me again" (which
      // routes through here) then did nothing at all on every tap, which
      // is the reported "stuck on the double-book screen, no action
      // possible". A guard that can't act must still hand back a way out.
      this.closeFlow();
      return;
    }
    this.pendingSlotPlan = null;
    if (p.kind === 'break') {
      await this.commitBreak(p.slot, true);
      return;
    }
    // Pinned at conflict-detection time (see tryPlanTodaySlot/
    // tryPlanLaterSlot) rather than re-reading focusTaskRaw here — see the
    // method comment above for why that distinction is the actual fix.
    // lookupTask, not a plain this.tasks lookup: a task being planned out
    // of the backlog ("Tasks without Due Date") lives in
    // tasksWithoutDueDate until this commits, so searching only `tasks`
    // failed it with "that task is no longer available" on every
    // double-booked backlog placement.
    const task = this.lookupTask(p.taskId);
    if (!task) {
      this.logAnomaly('resolveConflictAnyway.taskMissing', 'Pinned task no longer in tasks or tasksWithoutDueDate', { taskId: p.taskId, kind: p.kind });
      this.reportError(new Error('missing task'), 'Could not double-book — that task is no longer available');
      this.closeFlow(); // same reasoning as the guard above — never leave this screen up with nothing behind it
      return;
    }
    const dayKey = p.kind === 'today' ? 'today' : p.dayKey;
    const date = this.dateFor(dayKey);
    if (!date) {
      this.logAnomaly('resolveConflictAnyway.noDate', 'dateFor(dayKey) returned null', { dayKey });
      this.closeFlow(); // same reasoning as the guards above
      return;
    }
    const dueAtIso = this.dueIsoForStart(date, this.slotStart(p.slot), task.hours);
    const label = p.kind === 'today' ? 'today' : this.chosenDayLabel;
    this.commitPlanLocally(task, dueAtIso, `Planned "${task.name}" for ${label} at ${p.slot} · syncing to Asana (double-booked)`, dayKey);
  }
  /// SlotConflict's own "don't ask again" — see DayFull's dontAskDayFullEver
  /// for the equivalent pattern: flips the existing Settings toggle, then
  /// completes the pending plan exactly as "Double-book anyway" would,
  /// rather than leaving the user still stuck on the conflict screen after
  /// choosing to stop seeing it.
  dontAskDoubleBookingAgain() {
    this.onConfirmDoubleBookingChange(false);
    void this.resolveConflictAnyway();
  }
  resolveConflictChooseAnother() {
    const p = this.pendingSlotPlan;
    this.pendingSlotPlan = null;
    if (!p) {
      this.logAnomaly('resolveConflictChooseAnother.noPendingPlan', 'Called with no pendingSlotPlan — likely a duplicate/stale invocation', {
        screen: this.screen,
      });
      this.closeFlow();
      return;
    }
    if (p.kind === 'today') {
      // Re-pin focus to the task this conflict was actually about — it may
      // have silently drifted (see resolveConflictAnyway's comment) since
      // the conflict was first detected.
      this.selectFocus(p.taskId);
      this.screen = 'planToday';
      // The picker now auto-seeds a slot instead of waiting for a tap (see
      // earliestTodaySlotStart) — re-fetch so that re-seed reflects
      // whatever just caused this conflict, instead of confidently
      // re-suggesting the exact same slot from a stale list.
      void this.loadTodaySlots();
    } else if (p.kind === 'later') {
      this.selectFocus(p.taskId);
      this.screen = 'freeSlotsLater';
      void this.loadLaterSlots(p.dayKey);
    } else if (p.kind === 'break') {
      this.screen = 'breakTime';
    }
  }

  /// Triage's "Backlog" ghost action goes through here rather than calling
  /// removeDueDate directly — first use only, shows an explainer screen for
  /// what's actually about to happen (see backlogExplainer), since "remove
  /// the due date entirely" isn't obvious from the button's one-word label
  /// alone. PlanLater's own "Remove due date" button calls removeDueDate
  /// directly instead — that screen already spells out the consequence in
  /// its own context, so the same explainer there would be redundant.
  onBacklogButtonClick() {
    if (localStorage.getItem('backlogExplainerSeen') === '1') {
      this.removeDueDate();
      return;
    }
    this.screen = 'backlogExplainer';
  }
  confirmBacklogExplainer() {
    localStorage.setItem('backlogExplainerSeen', '1');
    this.removeDueDate();
    this.screen = 'triage';
  }
  /// "When later?"'s own "Remove due date" footer button. Deliberately not
  /// removeDueDate() itself, which Triage's Backlog action calls with
  /// Triage already on screen and focus as its subject.
  ///
  /// Called from here, that version left the flow screen up and operating
  /// on focusTaskRaw — and clearing a due date takes the task straight out
  /// of the queue (see setTaskDueDateLocally), so focus immediately landed
  /// on a *different* task with "When later?" still showing. Tapping again
  /// then cleared that task's due date too. This is one half of the
  /// reported "shifted one task, screen stayed open, tapping again shifted
  /// another" — the pinned task fixes which task, and closing the flow
  /// fixes the screen staying up at all.
  removeDueDateFromPlanFlow() {
    const task = this.planFlowTaskForCommit('removeDueDateFromPlanFlow');
    if (!task) return;
    this.planFlowTaskId = null;
    if (task.dueOn) this.removeDueDateOn(task);
    this.returnFromPlanLater = null;
    this.screen = 'triage';
  }
  /// Same reasoning as clearOtherTaskDueDate — no due date at all takes a
  /// task out of the server's queue entirely, so it moves to
  /// tasksWithoutDueDate locally rather than staying in `tasks`.
  removeDueDate() {
    const task = this.focusTaskRaw;
    if (!task || !task.dueOn) return; // already has no due date (e.g. reviewing the backlog) — nothing to remove
    this.removeDueDateOn(task);
  }
  private removeDueDateOn(task: Task) {
    const previousDueOn = task.dueOn;
    const previousDueAt = task.dueAt;
    this.setTaskDueDateLocally(task.id, null);
    this.focusIndex = Math.min(this.focusIndex, Math.max(0, this.queueTasks.length - 1));
    this.enqueueDueWrite(task.id, null);
    this.showToast(`Removed due date on "${task.name}" · syncing to Asana`, {
      label: 'Undo',
      onClick: () => this.restoreTaskDueFieldsAndRefocus(task.id, previousDueOn, previousDueAt),
    });
  }

  selectLaterDay(key: string) {
    if (this.quickPlanMode) {
      const date = this.dateFor(key);
      const label = this.workloadDays.find((d) => d.key === key)?.label ?? 'that day';
      if (date) this.quickPlanTo(date, label);
      return;
    }
    if (this.isDayFull(key)) {
      this.pendingPlan = { type: 'later', key };
      this.screen = 'dayFull';
      return;
    }
    this.laterDayKey = key;
    this.laterSlots = [];
    this.screen = 'freeSlotsLater';
    void this.loadLaterSlots(key);
  }

  // --- estimate editing (focus card) ---
  onEditHours() {
    const t = this.focusTaskRaw;
    if (!t) return;
    this.editingHours = true;
    this.hoursDraft = t.hours;
  }
  decHour() {
    this.hoursDraft = stepHours(this.hoursDraft, -1);
  }
  incHour() {
    this.hoursDraft = stepHours(this.hoursDraft, 1);
  }
  onHoursDraftInput(v: string) {
    const n = parseFloat(v);
    this.hoursDraft = v === '' ? 0 : isNaN(n) ? 0 : n;
  }
  async confirmHours() {
    const task = this.focusTaskRaw;
    if (!task) return;
    this.editingHours = false;
    this.patchHours(task.id, task.name, this.hoursDraft);
  }

  /// The PATCH endpoint only ever *enqueues* the Asana write — a background
  /// worker applies it, polling every 10s (see pendingActionQueue.ts) — so
  /// a refetch right after the PATCH call almost always lands before the
  /// worker has actually run and shows the *old* hours right back, on both
  /// this card and the calendar-view block size (DayCalendar reads the same
  /// focusTaskRaw.hours). Updates local state immediately instead, the same
  /// optimistic pattern setTaskDueDateLocally already uses for due-date
  /// edits, and fires the write without waiting on it.
  private setTaskHoursLocally(taskId: string, hours: number) {
    const patch = (list: Task[]) => list.map((t) => (t.id === taskId ? { ...t, hours } : t));
    this.tasks = patch(this.tasks);
    this.tasksWithoutDueDate = patch(this.tasksWithoutDueDate);
  }

  private patchHours(taskId: string, name: string, hours: number) {
    this.setTaskHoursLocally(taskId, hours);
    this.showToast('Updated estimate · syncing to Asana');
    api.patch(`/api/tasks/${encodeURIComponent(taskId)}`, { hours, name }).catch((err) => {
      this.reportError(err, 'Could not update the estimate');
    });
  }

  // --- estimate editing (up-next rows) ---
  onEditRestHours(id: string, hours: number) {
    this.editingRestId = id;
    this.restHoursDraft = hours;
  }
  decRestHour() {
    this.restHoursDraft = stepHours(this.restHoursDraft, -1);
  }
  incRestHour() {
    this.restHoursDraft = stepHours(this.restHoursDraft, 1);
  }
  onRestHoursInput(v: string) {
    const n = parseFloat(v);
    this.restHoursDraft = v === '' ? 0 : isNaN(n) ? 0 : n;
  }
  confirmRestHours(id: string) {
    const task = this.tasks.find((t) => t.id === id);
    this.editingRestId = null;
    if (!task) return;
    this.patchHours(task.id, task.name, this.restHoursDraft);
  }

  // --- split into a part wizard ---
  startBreak() {
    this.breakNameDraft = '';
    this.breakTimeSlot = null;
    this.breakDuration = 1;
    this.screen = 'breakName';
  }
  onBreakNameChange(v: string) {
    this.breakNameDraft = v;
  }
  async continueBreakName() {
    if (!this.breakNameDraft.trim()) return;
    await this.loadBreakTimeSlots();
    this.screen = 'breakTime';
  }

  // Its own loader rather than reusing loadTodaySlots()/planTodaySlots:
  // duration for a split-off part isn't chosen until the *next* screen
  // (breakDuration), so slots here are sized to the current breakDuration
  // default (1h, set in startBreak()) rather than the parent task's own
  // (likely much larger) hours.
  private async loadBreakTimeSlots() {
    const date = this.dateFor('today');
    const parent = this.focusTaskRaw;
    if (!date || !parent) return;
    try {
      const res = await api.get<{ slots: string[] }>(`/api/calendar/free-slots?${this.freeSlotsQuery(date, this.breakDuration, parent.id)}`);
      this.breakTimeSlots = res.slots;
    } catch (err) {
      this.reportError(err, 'Could not load free slots');
    }
  }
  backToBreakName() {
    this.screen = 'breakName';
  }
  selectBreakTime(slot: string) {
    this.breakTimeSlot = slot;
    this.screen = 'breakDuration';
  }
  tryBreakTime(slot: string) {
    // Conflict (if any) surfaces when the part is actually created — see createBreak().
    this.selectBreakTime(slot);
  }
  backToBreakTime() {
    this.screen = 'breakTime';
  }
  decDuration() {
    this.breakDuration = stepHours(this.breakDuration, -1, 8);
  }
  incDuration() {
    this.breakDuration = stepHours(this.breakDuration, 1, 8);
  }
  onBreakDurationInput(v: string) {
    const n = parseFloat(v);
    this.breakDuration = v === '' ? 0 : isNaN(n) ? 0 : n;
  }
  continueBreakDuration() {
    this.screen = 'breakConfirm';
  }
  backToBreakDuration() {
    this.screen = 'breakDuration';
  }
  editBreak() {
    this.screen = 'breakName';
  }

  async createBreak() {
    await this.commitBreak(this.breakTimeSlot!, false);
  }

  private async commitBreak(slot: string, force: boolean) {
    const parent = this.focusTaskRaw;
    const date = this.dateFor('today');
    if (!parent || !date) return;
    const dur = this.breakDuration;
    const name = this.breakNameDraft;

    let created: { gid: string; name: string };
    try {
      created = await api.post<{ gid: string; name: string }>('/api/tasks', { name, parentGid: parent.id });
    } catch (err) {
      this.reportError(err, 'Could not create the part in Asana');
      return;
    }

    const dueAtIso = this.dueIsoForStart(date, this.slotStart(slot), dur);
    if (!force) {
      const conflicts = this.findConflicts(this.toIsoDateTime(date, this.slotStart(slot)), dur, created.gid);
      if (conflicts.length && this.confirmDoubleBooking) {
        this.conflictItems = conflicts;
        this.pendingSlotPlan = { kind: 'break', slot };
        this.screen = 'slotConflict';
        return;
      }
    }
    this.enqueueDueWrite(created.gid, dueAtIso);

    try {
      await api.patch(`/api/tasks/${encodeURIComponent(created.gid)}`, { hours: dur, name });
    } catch (err) {
      this.reportError(err, 'Created the part, but could not set its estimate in Asana');
    }

    // Reduce the parent's remaining estimate (never below 0.5h) and send the
    // user straight back into Plan Later for the rest — we never remove or
    // complete the parent task ourselves; that stays the user's call in Asana.
    const remaining = Math.max(0.5, parent.hours - dur);
    try {
      await api.patch(`/api/tasks/${encodeURIComponent(parent.id)}`, { hours: remaining, name: parent.name });
    } catch (err) {
      this.reportError(err, 'Could not update the remaining estimate on the original task');
    }

    this.showToast(`"${name}" scheduled today at ${slot} (${fmtHours(dur)}) · synced to Asana`);
    await this.refreshTasks();
    await this.refreshWorkload();
    this.focusIndex = Math.max(0, this.queueTasks.findIndex((t) => t.id === parent.id));
    this.screen = 'planLater';
  }

  // --- overview: calendar event linking ---
  openAddPanel(eventId: string) {
    this.activePanelEventId = eventId;
    this.activePanelMode = 'add';
    this.searchQuery = searchSeedFor(this.eventInfo(eventId)?.title ?? '');
    void this.runTypeahead();
  }
  /// Unlike openAddPanel, doesn't seed a typeahead search — suggestedTaskMatches
  /// (see searchResultsFor) already surfaces the best same-day, name-similar
  /// candidates the moment the panel opens, which is a stronger starting
  /// point than a single keyword handed to Asana's own typeahead. Typing
  /// anything still falls through to that regular search as normal.
  openLinkPanel(eventId: string) {
    this.activePanelEventId = eventId;
    this.activePanelMode = 'link';
    this.searchQuery = '';
  }
  closeSearchPanel() {
    clearTimeout(this.typeaheadTimer);
    this.activePanelEventId = null;
    this.activePanelMode = null;
    this.taskRefileId = null;
    this.searchQuery = '';
    this.typeaheadResults = [];
    this.typeaheadLoading = false;
    this.pinnedEventId = null;
  }
  onSearchChange(v: string) {
    this.searchQuery = v;
    this.scheduleTypeahead();
  }

  /// Backs the project/subtask/task search in the add/link panels — Asana's
  /// own typeahead endpoint (see routes/tasks.ts) instead of filtering the
  /// tasks already loaded client-side, which is only ever "incomplete,
  /// assigned to me, has a due date" (excludes plenty of tasks someone
  /// might actually want to link/add under, including anything without a
  /// due date at all). Falls back to the old client-side filtering — see
  /// Overview.svelte's resultsFor — if this fails, e.g. the connected
  /// Asana account predates the workspaces.typeahead:read scope and hasn't
  /// been reconnected yet.
  typeaheadResults: { gid: string; name: string; permalinkUrl: string; resourceType: 'task' | 'project' }[] = $state([]);
  typeaheadOk = $state(true);
  /// Set the instant a search is scheduled (not just once the request
  /// actually goes out) so the panel can show a spinner through the 250ms
  /// debounce window too, not just the network round-trip after it — the
  /// whole reason this got added is that a bare, silent wait *felt* slow
  /// even before the debounce/fetch was accounted for.
  typeaheadLoading = $state(false);
  private typeaheadTimer: ReturnType<typeof setTimeout> | undefined;
  private typeaheadSeq = 0;

  private scheduleTypeahead() {
    this.typeaheadLoading = true;
    clearTimeout(this.typeaheadTimer);
    this.typeaheadTimer = setTimeout(() => void this.runTypeahead(), 250);
  }
  private async runTypeahead() {
    const mode = this.activePanelMode;
    if (!mode && !this.taskRefileId) return;
    const q = this.searchQuery.trim();
    const seq = ++this.typeaheadSeq;
    this.typeaheadLoading = true;
    const fetchOne = (resourceType: 'task' | 'project') =>
      api.get<{ results: { gid: string; name: string; permalinkUrl: string }[] }>(
        `/api/tasks/typeahead?resourceType=${resourceType}&query=${encodeURIComponent(q)}`,
      );
    try {
      // Both panels show projects and tasks now — "link" used to only ask
      // for tasks, which is why projects looked like they were missing
      // from that field specifically.
      const [tasks, projects] = await Promise.all([fetchOne('task'), fetchOne('project')]);
      if (seq !== this.typeaheadSeq) return; // superseded by a newer keystroke
      this.typeaheadResults = [
        ...projects.results.map((p) => ({ ...p, resourceType: 'project' as const })),
        ...tasks.results.map((t) => ({ ...t, resourceType: 'task' as const })),
      ];
      this.typeaheadOk = true;
    } catch {
      if (seq !== this.typeaheadSeq) return;
      this.typeaheadOk = false;
      this.typeaheadResults = [];
    } finally {
      if (seq === this.typeaheadSeq) this.typeaheadLoading = false;
    }
  }

  /// Highlights the matched substring of a search result label against the
  /// current query — shared by Overview's and Triage's search-result lists
  /// so the highlight logic (and its "no query yet" no-op) only lives once.
  matchSplit(label: string): { pre: string; match: string; post: string } | null {
    const query = this.searchQuery.trim().toLowerCase();
    if (!query) return null;
    const idx = label.toLowerCase().indexOf(query);
    if (idx === -1) return null;
    return { pre: label.slice(0, idx), match: label.slice(idx, idx + query.length), post: label.slice(idx + query.length) };
  }
  /// Backs the search-result list in both the add/link panels' project or
  /// subtask/task search — shared by Overview.svelte, Triage.svelte's
  /// event-triage card, and DayCalendar's calendar-view detail panel.
  /// Asana's own typeahead endpoint (runTypeahead) is the primary source
  /// once the user's typed something; falls back to filtering the client's
  /// already-loaded projects/tasks if that failed (e.g. the connected
  /// account predates the workspaces.typeahead:read scope and hasn't been
  /// reconnected yet).
  ///
  /// In "link" mode specifically, an empty query (i.e. the panel's just
  /// been opened, see openLinkPanel) shows suggestedTaskMatches first
  /// instead of nothing — same-day tasks ranked by name similarity to the
  /// event, which is a much stronger starting point than an unseeded
  /// typeahead search. Deduped against whatever else is about to be listed
  /// so a genuinely good match doesn't show up twice.
  ///
  /// Both panels show the same project results — selecting one always
  /// creates a new task for this event under it, "link" mode included,
  /// since linking only ever made sense against an existing *task*. Only
  /// the task-result action differs: "add" nests it as a subtask, "link"
  /// attaches the event directly to it.
  searchResultsFor(eventId: string, mode: 'add' | 'link' | null): { label: string; typeLabel: string; onSelect: () => void }[] {
    if (!mode) return [];
    const RESULT_LIMIT = 8;
    const query = this.searchQuery.trim().toLowerCase();
    const taskTypeLabel = mode === 'add' ? 'Subtask of' : 'Task';
    const taskAction =
      mode === 'add'
        ? (gid: string, name: string, permalinkUrl: string) => this.addEventAsSubtask(eventId, gid, name, permalinkUrl)
        : (gid: string, name: string, permalinkUrl: string) => this.linkEventToTask(eventId, gid, name, permalinkUrl);

    const suggested = mode === 'link' && !query ? this.suggestedTaskMatches(eventId) : [];
    const suggestedGids = new Set(suggested.map((m) => m.gid));
    const suggestedResults = suggested.map((m) => ({
      label: m.name,
      typeLabel: 'Suggested · same day',
      onSelect: () => taskAction(m.gid, m.name, m.permalinkUrl),
    }));

    if (this.typeaheadOk) {
      const rest = this.typeaheadResults
        .filter((r) => r.resourceType === 'project' || !suggestedGids.has(r.gid))
        .map((r) =>
          r.resourceType === 'project'
            ? { label: r.name, typeLabel: 'Project', onSelect: () => this.addEventAsTaskWithProject(eventId, r.gid, r.name) }
            : { label: r.name, typeLabel: taskTypeLabel, onSelect: () => taskAction(r.gid, r.name, r.permalinkUrl) },
        );
      return [...suggestedResults, ...rest].slice(0, RESULT_LIMIT);
    }
    const rest = [
      ...this.projects
        .filter((p) => !query || p.name.toLowerCase().includes(query))
        .map((p) => ({ label: p.name, typeLabel: 'Project', onSelect: () => this.addEventAsTaskWithProject(eventId, p.gid, p.name) })),
      ...this.tasks
        .filter((t) => (!query || t.name.toLowerCase().includes(query)) && !suggestedGids.has(t.id))
        .map((t) => ({ label: t.name, typeLabel: taskTypeLabel, onSelect: () => taskAction(t.id, t.name, t.permalinkUrl) })),
    ];
    return [...suggestedResults, ...rest].slice(0, RESULT_LIMIT);
  }

  // --- overview: per-event popup ("›") — Link to task / Ignore. "Add as
  // task" ("+") skips this and opens the add panel directly.
  activeEventPopupId: string | null = $state(null);
  openEventPopup(eventId: string) {
    this.activeEventPopupId = eventId;
  }
  closeEventPopup() {
    this.activeEventPopupId = null;
  }

  // --- calendar view: click-to-open entry detail panel (see DayCalendar's
  // outlook-block onclick) — a second, independent entry point into the
  // same link/add/ignore actions as Overview's popup above, driven by
  // calendarViewOutlookEvents instead of `events` (the two lists overlap
  // but neither is a subset of the other — see eventTitle/
  // patchCalendarViewEvent below for how the shared actions stay correct
  // regardless of which list actually has the event loaded).
  detailPanelEventId: string | null = $state(null);
  openEventDetail(eventId: string) {
    this.detailPanelEventId = eventId;
  }
  closeEventDetail() {
    this.detailPanelEventId = null;
    this.closeSearchPanel();
  }
  get detailPanelEvent(): OutlookBlock | null {
    return this.calendarViewOutlookEvents.find((e) => e.id === this.detailPanelEventId) ?? null;
  }
  /// The link/add/ignore actions below all need a title (for their toast
  /// copy) and a date (for suggestedTaskMatches) — `events` (Overview's
  /// 7-day list) has both if loaded, but the calendar-view detail panel
  /// can act on an event that's only ever been fetched via
  /// calendarViewOutlookEvents (a specific day's free-slots call), never
  /// through `events` at all. Checked in both places rather than requiring
  /// one to be a superset of the other.
  private eventInfo(eventId: string): { title: string; dateStr: string; start: string; end: string } | undefined {
    const e = this.events.find((e) => e.id === eventId) ?? this.calendarViewOutlookEvents.find((e) => e.id === eventId);
    return e ? { title: e.title, dateStr: this.toLocalDateStr(e.start), start: e.start, end: e.end } : undefined;
  }
  private eventTitle(eventId: string): string | undefined {
    return this.eventInfo(eventId)?.title;
  }
  /// A task created or linked *from* a calendar entry (see
  /// addEventAsTaskWithProject/addEventAsSubtask/linkEventToTask) always
  /// takes the entry's own end time as its due instant and — when nothing
  /// more specific applies — its duration as the estimate, both rounded to
  /// a single decimal since that's the granularity the Stepper/title
  /// bracket convention actually uses (parseDurationFromTitle, server-side).
  private eventDurationHours(start: string, end: string): number {
    const ms = new Date(end).getTime() - new Date(start).getTime();
    return Math.round((ms / 3_600_000) * 10) / 10;
  }
  /// The best guesses for which existing task a calendar event should link
  /// to — a task due the same calendar day as the event is very often
  /// already the right one (with no due *time* set yet, since it hasn't
  /// been placed on the calendar), so same-day tasks are the entire
  /// candidate pool, ranked purely by nameSimilarity against the event's
  /// title. Shown in the "Link existing task" panel (see searchResultsFor)
  /// whenever the search box is still empty — the moment the panel opens,
  /// before the user's typed anything of their own to search for instead.
  private suggestedTaskMatches(eventId: string): { gid: string; name: string; permalinkUrl: string; score: number }[] {
    const info = this.eventInfo(eventId);
    if (!info) return [];
    return this.tasks
      .filter((t) => t.dueOn === info.dateStr)
      .map((t) => ({ gid: t.id, name: t.name, permalinkUrl: t.permalinkUrl, score: nameSimilarity(info.title, t.name) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
  }
  /// Keeps the currently-shown calendar-view day in sync with a link/add/
  /// ignore/unlink action immediately, the same way the equivalent action
  /// already updates `events` — without this, an action taken from the
  /// detail panel would only show up after the next full free-slots
  /// refetch (changing day and back, or reopening the screen).
  private patchCalendarViewEvent(eventId: string, patch: Partial<OutlookBlock>) {
    this.calendarViewOutlookEvents = this.calendarViewOutlookEvents.map((e) => (e.id === eventId ? { ...e, ...patch } : e));
  }
  /// Dismisses an event from the Overview list — persisted server-side
  /// (see routes/calendar.ts), not just hidden client-side, so it stays
  /// gone across reloads.
  /// Dismisses just this one instance, always — the "always ignore this
  /// title" offer (see ignoreTitlePrompt) only ever comes up *after*, once
  /// the server-reported count shows this exact title has genuinely been
  /// ignored before, not on every single ignore regardless of whether
  /// there's any real pattern yet.
  async ignoreEvent(eventId: string) {
    const title = this.eventTitle(eventId);
    if (!title) return;
    const removedFromEvents = this.events.find((e) => e.id === eventId);
    try {
      const res = await api.post<{ ignoredTitleCount: number; alreadyDeclinedAutoIgnore: boolean }>(
        `/api/calendar/events/${encodeURIComponent(eventId)}/ignore`,
        { title },
      );
      this.events = this.events.filter((e) => e.id !== eventId);
      this.patchCalendarViewEvent(eventId, { ignored: true, linked: false, linkedName: null, linkedTaskGid: null, linkedTaskPermalinkUrl: null });
      this.closeEventPopup();
      this.closeEventDetail();
      this.showToast(`Ignored "${title}"`, {
        label: 'Undo',
        onClick: () => {
          if (removedFromEvents) this.events = [...this.events, removedFromEvents];
          this.patchCalendarViewEvent(eventId, { ignored: false });
          api.post(`/api/calendar/events/${encodeURIComponent(eventId)}/unignore`, {}).catch((err) => {
            this.reportError(err, 'Could not restore this event');
          });
        },
      });
      // A daily recurring meeting (the motivating case: a lunch invite that
      // repeats every workday) gets a distinct externalEventId per Outlook
      // occurrence, so a plain single-instance ignore only ever dismisses
      // the one day tapped — this is what actually lets someone opt into
      // "every one of these, not just today's," once ignoring the same
      // title a second time shows it's worth asking about (and only if
      // they haven't already said no once — see alreadyDeclinedAutoIgnore).
      if (res.ignoredTitleCount >= 2 && !res.alreadyDeclinedAutoIgnore) {
        this.pendingIgnoreTitlePrompt = {
          eventId,
          title,
          count: res.ignoredTitleCount,
          returnScreen: this.screen === 'overview' ? 'overview' : this.screen === 'calendarView' ? 'calendarView' : 'triage',
        };
        this.screen = 'ignoreTitlePrompt';
      }
    } catch (err) {
      this.reportError(err, 'Could not ignore this event');
    }
  }
  /// "Decide later" on ignoreTitlePrompt — just closes it. No record is
  /// kept, unlike resolveIgnoreTitlePromptDecline below, so the next ignore
  /// of this same title asks again.
  resolveIgnoreTitlePromptDecideLater() {
    const p = this.pendingIgnoreTitlePrompt;
    this.pendingIgnoreTitlePrompt = null;
    this.screen = p?.returnScreen ?? 'triage';
  }
  /// "Do not automatically ignore" — records the decline server-side so
  /// future ignores of this same title stop asking (see
  /// alreadyDeclinedAutoIgnore above), distinct from "Decide later"'s
  /// no-record close.
  async resolveIgnoreTitlePromptDecline() {
    const p = this.pendingIgnoreTitlePrompt;
    this.pendingIgnoreTitlePrompt = null;
    if (!p) return;
    this.screen = p.returnScreen;
    try {
      await api.post(`/api/calendar/events/${encodeURIComponent(p.eventId)}/decline-auto-ignore-title`, { title: p.title });
    } catch (err) {
      this.reportError(err, 'Could not save that preference');
    }
  }
  /// "Ignore always" — the instance itself is already ignored (see
  /// ignoreEvent above); this just adds the standing title rule on top,
  /// same as ignoreEventByTitle always has.
  async resolveIgnoreTitlePromptAlways() {
    const p = this.pendingIgnoreTitlePrompt;
    this.pendingIgnoreTitlePrompt = null;
    if (!p) return;
    this.screen = p.returnScreen;
    await this.ignoreEventByTitle(p.eventId, p.title);
  }
  /// Called only from resolveIgnoreTitlePromptAlways above now — "Ignore
  /// always" used to be offered as a native confirm() on every single
  /// ignore; it's reached exclusively through ignoreTitlePrompt these days.
  /// Unlike the single-instance path, this can remove several
  /// entries from `events` at once (every future occurrence of the same
  /// recurring meeting already in the current 7-day window), so it
  /// refetches rather than patching one id out of the array by hand — the
  /// same reasoning extends to calendarViewOutlookEvents when that's the
  /// screen actually showing right now.
  private async ignoreEventByTitle(eventId: string, title: string) {
    try {
      await api.post(`/api/calendar/events/${encodeURIComponent(eventId)}/ignore-title`, { title });
      this.closeEventPopup();
      this.closeEventDetail();
      await this.refreshEvents();
      if (this.screen === 'calendarView') await this.loadCalendarViewEvents();
      this.showToast(`Ignored every "${title}"`, {
        label: 'Undo',
        onClick: async () => {
          try {
            await api.post(`/api/calendar/events/${encodeURIComponent(eventId)}/unignore-title`, { title });
            await this.refreshEvents();
            if (this.screen === 'calendarView') await this.loadCalendarViewEvents();
          } catch (err) {
            this.reportError(err, 'Could not restore this event');
          }
        },
      });
    } catch (err) {
      this.reportError(err, 'Could not ignore this event');
    }
  }
  /// "Remove linked task" in the detail panel — distinct from ignoreEvent
  /// above: clears the link but leaves the event undecided (not ignored),
  /// still eligible for gating/relinking, rather than dismissing it.
  async unlinkEvent(eventId: string) {
    const title = this.eventTitle(eventId);
    try {
      await api.post(`/api/calendar/events/${encodeURIComponent(eventId)}/unlink`, {});
      this.events = this.events.map((e) => (e.id === eventId ? { ...e, linked: false, linkedName: null, linkedTaskGid: null, linkedTaskPermalinkUrl: null } : e));
      this.patchCalendarViewEvent(eventId, { linked: false, linkedName: null, linkedTaskGid: null, linkedTaskPermalinkUrl: null });
      if (title) this.showToast(`Removed the linked task from "${title}"`);
    } catch (err) {
      this.reportError(err, 'Could not remove the linked task');
    }
  }
  /// The detail panel's own "Un-ignore" — brings an ignored event back to
  /// undecided. Doesn't touch `events`: ignored events are filtered out of
  /// that list server-side (see GET /events), so there's nothing there to
  /// restore; it'll pick this event back up next time it refetches.
  async unignoreEvent(eventId: string) {
    try {
      await api.post(`/api/calendar/events/${encodeURIComponent(eventId)}/unignore`, {});
      this.patchCalendarViewEvent(eventId, { ignored: false });
    } catch (err) {
      this.reportError(err, 'Could not restore this event');
    }
  }

  async addEventAsTaskWithProject(eventId: string, projectGid: string, projectName: string) {
    const info = this.eventInfo(eventId);
    if (!info) return;
    const { title } = info;
    try {
      const created = await api.post<{ gid: string; name: string; permalinkUrl: string }>(`/api/calendar/events/${encodeURIComponent(eventId)}/add-task`, {
        title,
        target: { projectGid },
        dueAt: info.end,
        hours: this.eventDurationHours(info.start, info.end),
      });
      this.showToast(`Added "${title}" to ${projectName} · synced to Asana`);
      this.closeSearchPanel();
      this.patchCalendarViewEvent(eventId, {
        linked: true,
        linkedName: created.name,
        linkedTaskGid: created.gid,
        linkedTaskPermalinkUrl: created.permalinkUrl,
        ignored: false,
      });
      await Promise.all([this.refreshEvents(), this.refreshTasks()]);
    } catch (err) {
      this.reportError(err, 'Could not add the task in Asana');
    }
  }
  /// The edge-case third option below the project/subtask search (see
  /// addEventAsTaskWithProject/addEventAsSubtask above) — a task filed
  /// nowhere at all, for a quick note from a meeting that doesn't obviously
  /// belong under a project or existing task yet.
  async addEventAsBareTask(eventId: string) {
    const info = this.eventInfo(eventId);
    if (!info) return;
    const { title } = info;
    try {
      const created = await api.post<{ gid: string; name: string; permalinkUrl: string }>(`/api/calendar/events/${encodeURIComponent(eventId)}/add-task`, {
        title,
        target: { bare: true },
        dueAt: info.end,
        hours: this.eventDurationHours(info.start, info.end),
      });
      this.showToast(`Added "${title}" · synced to Asana`);
      this.closeSearchPanel();
      this.patchCalendarViewEvent(eventId, {
        linked: true,
        linkedName: created.name,
        linkedTaskGid: created.gid,
        linkedTaskPermalinkUrl: created.permalinkUrl,
        ignored: false,
      });
      await Promise.all([this.refreshEvents(), this.refreshTasks()]);
    } catch (err) {
      this.reportError(err, 'Could not add the task in Asana');
    }
  }
  /// Takes the parent task's name directly rather than looking it up in
  /// `this.tasks` — that list is only ever "incomplete, assigned to me,
  /// has a due date" (see buildTasksPayload server-side), but typeahead
  /// results (the primary source for this panel — see runTypeahead) can
  /// name *any* task in the workspace. Looking the selection up in that
  /// narrower local list silently found nothing for anything outside it,
  /// so picking a real typeahead result just... did nothing, with no error
  /// surfaced anywhere — exactly the reported "selecting it doesn't do
  /// anything, the menu stays open" bug.
  async addEventAsSubtask(eventId: string, parentTaskId: string, parentTaskName: string, parentPermalinkUrl: string) {
    const info = this.eventInfo(eventId);
    if (!info) return;
    const { title } = info;
    try {
      const created = await api.post<{ gid: string; name: string; permalinkUrl: string }>(`/api/calendar/events/${encodeURIComponent(eventId)}/add-task`, {
        title,
        target: { parentGid: parentTaskId },
        dueAt: info.end,
        hours: this.eventDurationHours(info.start, info.end),
      });
      // The subtask itself is new, so there's nothing ambiguous about it —
      // it's the *parent*, picked from typeahead's name-only results, that's
      // worth a second look (see linkEventToTask's identical reasoning).
      this.showToast(`Added "${title}" as a subtask of "${parentTaskName}" · synced to Asana`, {
        label: 'Open parent',
        href: parentPermalinkUrl,
      });
      this.closeSearchPanel();
      this.patchCalendarViewEvent(eventId, {
        linked: true,
        linkedName: created.name,
        linkedTaskGid: created.gid,
        linkedTaskPermalinkUrl: created.permalinkUrl,
        ignored: false,
      });
      await Promise.all([this.refreshEvents(), this.refreshTasks()]);
    } catch (err) {
      this.reportError(err, 'Could not add the subtask in Asana');
    }
  }
  /// Same reasoning as addEventAsSubtask above — takes the task's name
  /// directly instead of requiring it to already be in the locally-loaded
  /// `this.tasks`. Guards against linking a task that's already linked to a
  /// *different* event — that's normally a sign of picking the wrong
  /// search result rather than something intentional (one task standing in
  /// for two separate meetings), so it's confirmed via eventLinkConflict
  /// (see resolveEventLinkAnyway/resolveEventLinkChooseDifferent) rather
  /// than applied silently.
  async linkEventToTask(eventId: string, taskId: string, taskName: string, permalinkUrl: string) {
    // Conflict detection only checks `events` (Overview's 7-day list) — an
    // event only ever loaded via the calendar-view detail panel (see
    // eventTitle) and already linked to this same task wouldn't be caught
    // here. A rare miss, not a correctness issue: the server doesn't
    // enforce exclusivity either (see CalendarEventLink's own comment),
    // this check is a UX nicety on top.
    const conflict = this.events.find((e) => e.id !== eventId && e.linkedTaskGid === taskId);
    if (conflict) {
      this.pendingEventLink = {
        eventId,
        taskId,
        taskName,
        permalinkUrl,
        conflictingEventTitle: conflict.title,
        returnScreen: this.screen === 'overview' ? 'overview' : this.screen === 'calendarView' ? 'calendarView' : 'triage',
      };
      this.screen = 'eventLinkConflict';
      return;
    }
    await this.linkEventToTaskAfterConflictCheck(eventId, taskId, taskName, permalinkUrl);
  }
  /// Looks up a task's *current* hours/hasExplicitHours/clean name — from
  /// already-loaded state when it's there, otherwise a live single-task
  /// fetch (see refreshTasksByGid server-side), since a task picked via
  /// typeahead (see searchResultsFor) can be anything in the workspace, not
  /// just one already loaded into `tasks`/`tasksWithoutDueDate`. Null means
  /// the task couldn't be verified at all (typically: deleted moments ago)
  /// — callers treat that the same as "no explicit hours", since there's
  /// nothing real left to compare the calendar entry's duration against.
  private async resolveCurrentTaskInfo(taskId: string): Promise<{ hours: number; hasExplicitHours: boolean; cleanName: string } | null> {
    const local = this.tasks.find((t) => t.id === taskId) ?? this.tasksWithoutDueDate.find((t) => t.id === taskId);
    if (local) return { hours: local.hours, hasExplicitHours: local.hasExplicitHours, cleanName: local.name };
    try {
      const res = await api.post<{ tasks: Record<string, { name: string; hours: number; hasExplicitHours: boolean } | null> }>(
        '/api/tasks/refresh-by-gid',
        { gids: [taskId] },
      );
      const fresh = res.tasks[taskId];
      return fresh ? { hours: fresh.hours, hasExplicitHours: fresh.hasExplicitHours, cleanName: fresh.name } : null;
    } catch {
      return null;
    }
  }
  /// The shared continuation for both a clean link (no eventLinkConflict
  /// hit) and "Link anyway" (the conflict was already resolved) — every
  /// link takes the calendar entry's own end time as the task's new due
  /// instant, and reconciles hours: a task with no *real* estimate silently
  /// adopts the entry's duration, one already estimated the same amount
  /// needs no change, and one estimated *differently* asks first (see
  /// eventHoursConflict) rather than silently overwriting a number the user
  /// chose on purpose.
  private async linkEventToTaskAfterConflictCheck(eventId: string, taskId: string, taskName: string, permalinkUrl: string) {
    const info = this.eventInfo(eventId);
    if (!info) return;
    const eventHours = this.eventDurationHours(info.start, info.end);
    const current = await this.resolveCurrentTaskInfo(taskId);
    if (!current?.hasExplicitHours) {
      await this.commitEventLink(eventId, taskId, taskName, permalinkUrl, info.end, eventHours, current?.cleanName ?? taskName);
      return;
    }
    if (Math.round(current.hours * 10) / 10 === eventHours) {
      await this.commitEventLink(eventId, taskId, taskName, permalinkUrl, info.end, null, current.cleanName);
      return;
    }
    this.pendingHoursConflict = {
      eventId,
      eventTitle: info.title,
      taskId,
      taskName,
      permalinkUrl,
      cleanName: current.cleanName,
      dueAtIso: info.end,
      taskHours: current.hours,
      eventHours,
      returnScreen: this.screen === 'overview' ? 'overview' : this.screen === 'calendarView' ? 'calendarView' : 'triage',
    };
    this.screen = 'eventHoursConflict';
  }
  /// `hoursToSet` is null for "leave the task's own estimate alone" (either
  /// it already matches, or the user chose "keep" on eventHoursConflict) —
  /// anything else actually rewrites the estimate bracket, which is why
  /// `cleanName` (not the possibly-raw-from-typeahead taskName) is what
  /// gets sent to the PATCH: setTaskHours server-side rebuilds the bracket
  /// from whatever name it's given, and a stray existing bracket in a raw
  /// typeahead name would otherwise double up.
  private async commitEventLink(
    eventId: string,
    taskId: string,
    taskName: string,
    permalinkUrl: string,
    dueAtIso: string,
    hoursToSet: number | null,
    cleanName: string,
  ) {
    const title = this.eventTitle(eventId);
    if (!title) return;
    try {
      // Logged server-side (see matchLog.ts) regardless of how this task
      // was actually picked — from the suggested list, or a manual search
      // that happened to land on it anyway — as raw material for improving
      // suggestedTaskMatches' own scoring later. matchRank null means this
      // task wasn't in the suggested list at all, despite same-day
      // candidates existing to rank.
      const suggestions = this.suggestedTaskMatches(eventId);
      const matchRank = suggestions.findIndex((s) => s.gid === taskId);
      const matchScore = matchRank >= 0 ? suggestions[matchRank].score : nameSimilarity(title, taskName);
      await api.post(`/api/calendar/events/${encodeURIComponent(eventId)}/link`, {
        taskGid: taskId,
        taskName,
        permalinkUrl,
        matchLog: { eventTitle: title, matchScore, matchRank: matchRank >= 0 ? matchRank : null, candidateCount: suggestions.length },
      });
      // Typeahead only shows a name, which isn't always enough to be sure
      // it's the right task among several similarly-named ones — "Open
      // task" lets the user confirm the actual Asana task before trusting
      // the link.
      this.showToast(`Linked "${title}" to "${taskName}"`, { label: 'Open task', href: permalinkUrl });
      this.closeSearchPanel();
      this.patchCalendarViewEvent(eventId, { linked: true, linkedName: taskName, linkedTaskGid: taskId, linkedTaskPermalinkUrl: permalinkUrl, ignored: false });
      this.applyLinkedTaskUpdates(taskId, dueAtIso, hoursToSet, cleanName);
      await this.refreshEvents();
    } catch (err) {
      this.reportError(err, 'Could not link the event');
    }
  }
  /// Updates local state immediately and fires the actual Asana write in
  /// the background — same optimistic pattern as patchHours/
  /// setTaskDueDateLocally elsewhere, combined into one PATCH call since
  /// the due date and (optionally) the estimate are both changing together
  /// here. `hoursToSet` null means only the due date actually changed.
  private applyLinkedTaskUpdates(taskId: string, dueAtIso: string, hoursToSet: number | null, cleanName: string) {
    this.setTaskDueDateLocally(taskId, dueAtIso);
    if (hoursToSet !== null) this.setTaskHoursLocally(taskId, hoursToSet);
    const body: { dueAt: string; hours?: number; name?: string } = { dueAt: dueAtIso };
    if (hoursToSet !== null) {
      body.hours = hoursToSet;
      body.name = cleanName;
    }
    api.patch(`/api/tasks/${encodeURIComponent(taskId)}`, body).catch((err) => {
      this.reportError(err, 'Could not update the linked task in Asana');
    });
  }
  /// "Skip" on eventHoursConflict — the link never happened at all (unlike
  /// "keep"/"update" below, both of which still link, just differing on
  /// what happens to the estimate), so there's nothing to commit, just the
  /// screen to close.
  resolveHoursConflictSkip() {
    const p = this.pendingHoursConflict;
    this.pendingHoursConflict = null;
    this.screen = p?.returnScreen ?? 'triage';
  }
  async resolveHoursConflictKeep() {
    const p = this.pendingHoursConflict;
    this.pendingHoursConflict = null;
    if (!p) return;
    this.screen = p.returnScreen;
    await this.commitEventLink(p.eventId, p.taskId, p.taskName, p.permalinkUrl, p.dueAtIso, null, p.cleanName);
  }
  async resolveHoursConflictUpdate() {
    const p = this.pendingHoursConflict;
    this.pendingHoursConflict = null;
    if (!p) return;
    this.screen = p.returnScreen;
    await this.commitEventLink(p.eventId, p.taskId, p.taskName, p.permalinkUrl, p.dueAtIso, p.eventHours, p.cleanName);
  }
  /// "Choose a different task" (or closing the conflict screen) — the
  /// search panel underneath was never touched, so going back to
  /// returnScreen lands right back on the same results.
  resolveEventLinkChooseDifferent() {
    const p = this.pendingEventLink;
    this.pendingEventLink = null;
    if (!p) this.logAnomaly('resolveEventLinkChooseDifferent.noPendingLink', 'Called with no pendingEventLink', { screen: this.screen });
    this.screen = p?.returnScreen ?? 'triage';
  }
  /// "Link anyway" — proceeds with the link the user actually picked,
  /// leaving the other event's link to the same task in place too. Already
  /// safe against the same double-invocation class of bug resolveConflict
  /// Anyway had (see its own comment): p's fields are captured values, not
  /// a live re-read, and pendingEventLink is cleared before the only
  /// `await` in this function, so a second near-simultaneous call always
  /// sees it as null by the time it runs.
  async resolveEventLinkAnyway() {
    const p = this.pendingEventLink;
    if (!p) {
      this.logAnomaly('resolveEventLinkAnyway.noPendingLink', 'Called with no pendingEventLink — likely a duplicate/stale invocation', {
        screen: this.screen,
      });
      return;
    }
    this.screen = p.returnScreen;
    this.pendingEventLink = null;
    await this.linkEventToTaskAfterConflictCheck(p.eventId, p.taskId, p.taskName, p.permalinkUrl);
  }
}

export const planner = new PlannerStore();
