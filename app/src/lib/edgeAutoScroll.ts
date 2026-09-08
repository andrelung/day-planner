/// Edge auto-scroll for dragging something across a pane that's taller than
/// the screen (see CalendarView's tray drag): near the top or bottom edge of
/// the visible box, the pane scrolls so hours off screen can still be
/// reached. Deliberately a *hold* gesture rather than plain presence in the
/// zone — a task being carried out of the tray, or back down into it, starts
/// in and crosses the whole bottom zone on the way, and scrolling on
/// presence alone dragged the day around underneath every such drag.
///
/// Pure and frame-driven: the caller feeds it the pointer's last known
/// position on every animation frame, and it returns how far to scroll.
/// Frames rather than pointer events specifically because holding perfectly
/// still — the whole point of the gesture — fires no events at all.

export interface EdgeAutoScrollOptions {
  /// How deep the scroll-triggering band is at each edge.
  edgePx: number;
  /// Speed right at the edge; it ramps down to a crawl at the band's inner
  /// boundary, so aiming just past the edge of the screen doesn't overshoot.
  maxPxPerFrame: number;
  /// How long the pointer must hold in the band before it scrolls. Long
  /// enough that crossing at any normal speed passes through untouched,
  /// short enough that a deliberate hold doesn't feel stuck.
  holdMs: number;
  /// How far the pointer may wander and still count as held in place — a few
  /// px of thumb tremor shouldn't cancel a hold, anything more is the drag
  /// going somewhere.
  stillPx: number;
}

export const EDGE_AUTO_SCROLL_DEFAULTS: EdgeAutoScrollOptions = {
  edgePx: 72,
  maxPxPerFrame: 14,
  holdMs: 160,
  stillPx: 6,
};

export interface EdgeAutoScrollState {
  /// Stays false until the drag has been clear of both bands once. Without
  /// it the start of every tray drag — which sits in the bottom band, since
  /// that's where the tray is — could satisfy a hold before the task ever
  /// reached the day.
  armed: boolean;
  zone: 'top' | 'bottom' | null;
  /// When the current hold began, and where — movement is measured against
  /// the latter so a slow crawl across the band cancels as surely as a quick
  /// one does.
  since: number;
  anchorY: number;
}

export function newEdgeAutoScrollState(): EdgeAutoScrollState {
  return { armed: false, zone: null, since: 0, anchorY: 0 };
}

export interface EdgeAutoScrollInput {
  /// Pointer position and the visible box of the scrolling pane, all in
  /// viewport coordinates.
  clientY: number;
  top: number;
  bottom: number;
}

/// Pixels to scroll this frame: negative up, positive down, 0 to stay put.
/// Mutates `state` — one state object per drag, discarded when it ends.
export function edgeAutoScrollStep(
  state: EdgeAutoScrollState,
  { clientY, top, bottom }: EdgeAutoScrollInput,
  now: number,
  opts: EdgeAutoScrollOptions = EDGE_AUTO_SCROLL_DEFAULTS,
): number {
  // Off the pane altogether — over the tray below it, or the header above.
  // Never scroll from out here: holding a task over the tray means "put this
  // back", not "show me later hours". (It was also the fastest scroll of
  // all, since past the edge the distance the ramp reads goes negative.)
  if (clientY < top || clientY > bottom) {
    state.zone = null;
    return 0;
  }
  const fromTop = clientY - top;
  const fromBottom = bottom - clientY;
  const zone = fromTop < opts.edgePx ? 'top' : fromBottom < opts.edgePx ? 'bottom' : null;
  if (zone === null) {
    state.zone = null;
    state.armed = true;
    return 0;
  }
  if (!state.armed) return 0;
  if (zone !== state.zone) {
    state.zone = zone;
    state.since = now;
    state.anchorY = clientY;
  }
  // Movement in *either* direction restarts the hold: crossing the band on
  // the way somewhere — lifting a task out of the tray, or carrying it back
  // down into it — is not a request to scroll. Holding still is.
  if (Math.abs(clientY - state.anchorY) > opts.stillPx) {
    state.since = now;
    state.anchorY = clientY;
    return 0;
  }
  if (now - state.since < opts.holdMs) return 0;
  const distance = zone === 'top' ? fromTop : fromBottom;
  const ramp = 1 - Math.max(0, distance) / opts.edgePx;
  const speed = Math.max(1, Math.round(opts.maxPxPerFrame * ramp));
  return zone === 'top' ? -speed : speed;
}
