<script lang="ts">
  import { planner } from '../store.svelte';
  import IconButton from '../components/IconButton.svelte';
  import DayCalendar from '../components/DayCalendar.svelte';
  import { fmtHours } from '../format';
  import type { Task } from '../types';
  import { edgeAutoScrollStep, newEdgeAutoScrollState } from '../edgeAutoScroll';

  // A swipe left/right steps the day, same as the chevron buttons — touch
  // events rather than pointer events specifically, since DayCalendar's own
  // task-block dragging uses pointer capture (see beginDrag there); touch
  // listeners fire independently alongside that without fighting over the
  // same event stream.
  const SWIPE_THRESHOLD_PX = 90;
  // A swipe is rarely perfectly horizontal — allow some vertical drift, but
  // require horizontal to still clearly dominate, so an intentional vertical
  // scroll (or a block drag) doesn't get misread as a day change.
  const SWIPE_MAX_OFF_AXIS_RATIO = 0.5;
  // How far a gesture has to travel before it's committed to an axis. Small
  // on purpose: the browser decides whether to start scrolling on the first
  // move it sees, so a lock that waits any longer has already let the day
  // slide a few pixels down (see onContentTouchMove) before it can say no.
  const AXIS_LOCK_PX = 8;
  let touchStartX = 0;
  let touchStartY = 0;
  /// Which axis this gesture belongs to, decided once and then held: 'x' is
  /// a day-swipe (vertical scrolling suppressed for the rest of it), 'y' is
  /// an ordinary scroll (left entirely alone), null until it's travelled
  /// far enough to tell.
  let swipeAxis: 'x' | 'y' | null = null;
  // A swipe starting on an existing block should move/expand that block,
  // not change the day — skip day-swipe tracking entirely for those.
  let touchStartOnBlock = false;
  // Whether DayCalendar currently has a block drag in progress — reported
  // live via ondragstatechange, not just inferred from where the touch
  // started (touchStartOnBlock alone let a drag that was still active by
  // touchend slip through and change the day out from under it, which is
  // what made this feel "too sensitive" mid-drag).
  let dragInProgress = false;
  function onDragStateChange(dragging: boolean) {
    dragInProgress = dragging;
  }
  function onContentTouchStart(e: TouchEvent) {
    swipeAxis = null;
    if (e.touches.length !== 1) return;
    const target = e.target as HTMLElement;
    touchStartOnBlock = !!target.closest('.task-block, .outlook-block, .pending-block');
    touchStartX = e.touches[0].clientX;
    touchStartY = e.touches[0].clientY;
  }
  /// Locks the gesture to one axis and, for a horizontal one, takes the
  /// scroll away from the browser: a day-swipe is never perfectly level, and
  /// its vertical component was scrolling the day a few pixels down on the
  /// way past — the day would change *and* the hours would have shifted.
  ///
  /// Registered by hand (see the $effect below) rather than as an
  /// ontouchmove attribute, because Svelte registers touchmove passively,
  /// where preventDefault does nothing at all.
  function onContentTouchMove(e: TouchEvent) {
    if (touchStartOnBlock || dragInProgress || e.touches.length !== 1) return;
    if (swipeAxis === null) {
      const dx = e.touches[0].clientX - touchStartX;
      const dy = e.touches[0].clientY - touchStartY;
      if (Math.abs(dx) < AXIS_LOCK_PX && Math.abs(dy) < AXIS_LOCK_PX) return;
      swipeAxis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
    }
    // cancelable is false once the browser has already committed the
    // gesture to scrolling — nothing to be done about that one, and
    // calling preventDefault anyway only earns a console warning.
    if (swipeAxis === 'x' && e.cancelable) e.preventDefault();
  }
  $effect(() => {
    const el = contentEl;
    if (!el) return;
    el.addEventListener('touchmove', onContentTouchMove, { passive: false });
    return () => el.removeEventListener('touchmove', onContentTouchMove);
  });
  function onContentTouchEnd(e: TouchEvent) {
    if (touchStartOnBlock || dragInProgress) return;
    // A gesture that set off scrolling stays a scroll, however far sideways
    // it wandered afterwards — the day has already moved under the finger,
    // and changing it too would be two things at once.
    if (swipeAxis === 'y') return;
    const touch = e.changedTouches[0];
    if (!touch) return;
    const dx = touch.clientX - touchStartX;
    const dy = touch.clientY - touchStartY;
    if (Math.abs(dx) < SWIPE_THRESHOLD_PX) return;
    if (Math.abs(dy) > Math.abs(dx) * SWIPE_MAX_OFF_AXIS_RATIO) return;
    planner.calendarViewStepDay(dx < 0 ? 1 : -1);
  }

  // --- the day's untimed tasks: the tray below the calendar, and dragging
  // one out of it onto the day. A task due this day but with no due *time*
  // has no position on a time grid, so the calendar can't draw it at all
  // (see calendarViewUntimedTasks) — it would simply be missing from the
  // day it belongs to. The tray is where it waits until it's given one.
  let calendarEl: ReturnType<typeof DayCalendar> | undefined = $state();
  let contentEl: HTMLElement | undefined = $state();
  let trayListEl: HTMLElement | undefined = $state();
  /// Past this much movement the gesture is a drag, not a tap — below it,
  /// letting go opens the task's own "plan later" flow instead (the tray's
  /// non-drag affordance, and what a stray wobble on a tap stays).
  const DRAG_START_PX = 6;
  /// How much more horizontal than vertical the first movement has to be to
  /// count as scrolling the tray rather than lifting a task out of it. Well
  /// over 1: a task is dragged up and out, but rarely straight up, and a
  /// diagonal lift is a lift.
  const TRAY_SCROLL_AXIS_RATIO = 1.5;
  let dragTask: Task | null = $state(null);
  let dragPos: { x: number; y: number } | null = $state(null);
  let dragging = $state(false);
  let dragStartX = 0;
  let dragStartY = 0;

  function beginTrayDrag(e: PointerEvent, task: Task) {
    // Pointer capture, same as DayCalendar's own block drags: the pointer
    // leaves this chip almost immediately (that's the whole gesture), and
    // without capture the move/up events go to whatever is underneath —
    // the calendar track, whose own handlers would then fight this one.
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragTask = task;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragPos = { x: e.clientX, y: e.clientY };
    dragging = false;
  }
  function onTrayDragMove(e: PointerEvent) {
    if (!dragTask) return;
    dragPos = { x: e.clientX, y: e.clientY };
    if (dragging) return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    if (Math.hypot(dx, dy) <= DRAG_START_PX) return;
    if (Math.abs(dx) > Math.abs(dy) * TRAY_SCROLL_AXIS_RATIO) {
      // Sideways: the tray is being scrolled through, not unpacked. Let go
      // of the task entirely so the browser's own pan takes it from here —
      // and so releasing doesn't open the plan-later flow for whichever
      // chip the finger happened to land on.
      dragTask = null;
      dragPos = null;
      return;
    }
    dragging = true;
    startAutoScroll();
  }
  /// Once a drag is under way the tray must not pan: the chips carry
  /// `touch-action: pan-x` so a sideways swipe can scroll the tray, but the
  /// moment the browser claims the gesture for that it sends pointercancel
  /// and the drag is over — which is what made a slight sideways wobble
  /// mid-drag drop the task. Registered by hand for the same reason as the
  /// day-swipe's own listener: Svelte's touchmove is passive, where
  /// preventDefault does nothing.
  function onTrayTouchMove(e: TouchEvent) {
    if (dragging && e.cancelable) e.preventDefault();
  }
  $effect(() => {
    const el = trayListEl;
    if (!el) return;
    el.addEventListener('touchmove', onTrayTouchMove, { passive: false });
    return () => el.removeEventListener('touchmove', onTrayTouchMove);
  });
  function endTrayDrag(e: PointerEvent) {
    const task = dragTask;
    const wasDragging = dragging;
    const dropY = e.clientY;
    resetTrayDrag();
    if (!task) return;
    if (!wasDragging) {
      planner.openTaskInPlanLater(task.id);
      return;
    }
    const hhmm = calendarEl?.timeAtClientY(dropY) ?? null;
    // Dropped somewhere that isn't the day (the tray itself, the header) —
    // nothing to plan, and silently planning it *somewhere* would be worse
    // than the drag simply not taking.
    if (hhmm) planner.planUntimedTaskAt(task.id, planner.calendarViewDate, hhmm);
  }
  function resetTrayDrag() {
    dragTask = null;
    dragging = false;
    dragPos = null;
    stopAutoScroll();
  }

  // --- edge auto-scroll while dragging ---
  // Gating lives in edgeAutoScroll.ts, which is where the rules for it (and
  // the reasoning behind each) are written down; this half is just the
  // animation loop and the pane it scrolls.
  let autoScrollFrame = 0;
  let autoScroll = newEdgeAutoScrollState();

  function startAutoScroll() {
    autoScroll = newEdgeAutoScrollState();
    if (!autoScrollFrame) autoScrollFrame = requestAnimationFrame(stepAutoScroll);
  }
  function stepAutoScroll() {
    autoScrollFrame = 0;
    if (!dragging || !contentEl || !dragPos) return;
    const rect = contentEl.getBoundingClientRect();
    const step = edgeAutoScrollStep(autoScroll, { clientY: dragPos.y, top: rect.top, bottom: rect.bottom }, performance.now());
    if (step !== 0) {
      contentEl.scrollTop += step;
      // The finger is holding still while the day scrolls under it, so no
      // pointermove fires — nudge dragPos so the ghost block re-derives
      // against the track's new position instead of drifting away with it.
      dragPos = { ...dragPos };
    }
    autoScrollFrame = requestAnimationFrame(stepAutoScroll);
  }
  function stopAutoScroll() {
    if (autoScrollFrame) cancelAnimationFrame(autoScrollFrame);
    autoScrollFrame = 0;
    autoScroll = newEdgeAutoScrollState();
  }

  // $derived.by, not $derived: at the top level of an instance script TS
  // narrows these to their initial `null` and calls the truthy branch
  // dead ("Property 'y' does not exist on type 'never'"); inside a
  // function body they keep their declared types.
  const externalDrag = $derived.by(() =>
    dragging && dragTask && dragPos ? { clientY: dragPos.y, name: dragTask.name, hours: dragTask.hours } : null,
  );
</script>

<div class="screen">
  <div class="header">
    <IconButton icon="close" title="Close" size={36} iconSize={18} onclick={() => planner.closeCalendarView()} />
    <div class="nav">
      <IconButton icon="chevron-left" title="Previous day" size={32} iconSize={16} onclick={() => planner.calendarViewStepDay(-1)} />
      <div class="day-label">{planner.calendarViewDayLabel}</div>
      <IconButton icon="chevron-right" title="Next day" size={32} iconSize={16} onclick={() => planner.calendarViewStepDay(1)} />
    </div>
    <div class="header-spacer"></div>
  </div>
  <div bind:this={contentEl} class="content" ontouchstart={onContentTouchStart} ontouchend={onContentTouchEnd}>
    {#if planner.calendarViewLoading}
      <div class="loading">
        <div class="loading__spinner"></div>
      </div>
    {:else}
      <!-- excludeTaskId="" matches nothing — every task on this day should
           show, since there's no task being placed here to exclude. -->
      <DayCalendar
        bind:this={calendarEl}
        date={planner.calendarViewDate}
        excludeTaskId=""
        outlookEvents={planner.calendarViewOutlookEvents}
        completedTasks={planner.calendarViewCompletedTasks}
        allowPlacement={false}
        fullDay
        ondragstatechange={onDragStateChange}
        {externalDrag}
      />
    {/if}
  </div>
  {#if planner.calendarViewUntimedTasks.length > 0}
    <div class="tray">
      <div class="tray__label">No time yet · {planner.calendarViewUntimedTasks.length}</div>
      <div bind:this={trayListEl} class="tray__list">
        {#each planner.calendarViewUntimedTasks as t (t.id)}
          <button
            class="chip"
            class:chip--dragging={dragging && dragTask?.id === t.id}
            onpointerdown={(e) => beginTrayDrag(e, t)}
            onpointermove={onTrayDragMove}
            onpointerup={endTrayDrag}
            onpointercancel={resetTrayDrag}
          >
            <div class="chip__name">{t.name}</div>
            <div class="chip__meta">{fmtHours(t.hours)}</div>
          </button>
        {/each}
      </div>
    </div>
  {/if}
</div>

{#if dragging && dragTask && dragPos}
  <!-- The thing under the finger. Follows the pointer in viewport
       coordinates so it stays put while the day scrolls underneath it;
       where it will actually land is shown by the calendar's own ghost
       block (see DayCalendar's externalDrag). -->
  <div class="drag-ghost" style="left:{dragPos.x}px; top:{dragPos.y}px;">{dragTask.name}</div>
{/if}

<style>
  .screen {
    height: 100%;
    display: flex;
    flex-direction: column;
    background: var(--color-bg-page);
    overflow: hidden;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 18px 20px 4px;
    flex-shrink: 0;
  }
  .header-spacer {
    width: 36px;
    flex-shrink: 0;
  }
  .nav {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .day-label {
    font-family: var(--font-family-base);
    font-weight: var(--font-weight-bold);
    font-size: 16px;
    color: var(--color-text-primary);
    min-width: 92px;
    text-align: center;
  }
  .content {
    /* Kept modest — DayCalendar's own card already adds its own 10px
       padding (see .calendar in DayCalendar.svelte), so anything more here
       just stacks a second layer of padding on top of that, eating into
       space the actual day-grid could use for its columns. */
    padding: 16px 8px;
    flex: 1;
    overflow-y: auto;
    min-height: 0;
  }
  /* Outside .content, so it stays put while the day scrolls behind it —
     a 24h track is far taller than the screen, and a tray that scrolled
     away with it would be reachable from roughly one hour of the day. */
  .tray {
    flex-shrink: 0;
    border-top: 1px solid var(--color-border);
    background: var(--color-bg-surface);
    padding: 8px 12px calc(8px + env(safe-area-inset-bottom, 0px));
  }
  .tray__label {
    font-family: var(--font-family-base);
    font-weight: var(--font-weight-bold);
    font-size: 11px;
    color: var(--color-text-muted);
    margin-bottom: 6px;
  }
  .tray__list {
    display: flex;
    gap: 8px;
    overflow-x: auto;
    /* The tray itself never scrolls vertically — a drag that starts here
       is heading for the calendar above, not for more tray. */
    overflow-y: hidden;
    padding-bottom: 2px;
  }
  .chip {
    flex: 0 0 auto;
    max-width: 200px;
    text-align: left;
    background: var(--color-bg-page);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    padding: 8px 10px;
    cursor: grab;
    /* pan-x, not none: a horizontal swipe still scrolls the tray (the
       browser takes the gesture and sends pointercancel, which resets the
       drag), while a vertical one — the drag onto the calendar — is left
       to the pointer handlers here. */
    touch-action: pan-x;
  }
  .chip--dragging {
    opacity: 0.4;
  }
  .chip__name {
    font-family: var(--font-family-base);
    font-weight: var(--font-weight-bold);
    font-size: 12px;
    color: var(--color-text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .chip__meta {
    font-family: var(--font-family-base);
    font-size: 11px;
    color: var(--color-text-muted);
  }
  .drag-ghost {
    position: fixed;
    transform: translate(-50%, -50%);
    max-width: 200px;
    background: var(--color-bg-surface);
    border: 1px solid var(--color-border-strong);
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow-overlay-sm);
    padding: 6px 10px;
    font-family: var(--font-family-base);
    font-weight: var(--font-weight-bold);
    font-size: 12px;
    color: var(--color-text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    pointer-events: none;
    z-index: 60;
  }
  .loading {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 60px 0;
  }
  .loading__spinner {
    width: 28px;
    height: 28px;
    border: 3px solid var(--color-border);
    border-top-color: var(--color-brand-primary);
    border-radius: 50%;
    animation: loading-spin 0.8s linear infinite;
  }
  @keyframes loading-spin {
    to {
      transform: rotate(360deg);
    }
  }
</style>
