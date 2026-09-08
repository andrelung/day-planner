import { describe, expect, it } from 'vitest';
import { EDGE_AUTO_SCROLL_DEFAULTS, edgeAutoScrollStep, newEdgeAutoScrollState } from './edgeAutoScroll';

// The calendar pane as it sits on a phone: the day fills the screen between
// the header and the tray, and the tray's chips start just below its bottom.
const PANE = { top: 58, bottom: 723 };
const TRAY_Y = 760;
const { edgePx, holdMs } = EDGE_AUTO_SCROLL_DEFAULTS;

/// Runs a drag as a sequence of [clientY, msSinceLast] and sums how far the
/// pane scrolled — the same per-frame evaluation the component does, with a
/// frame every 16ms so that holding still is many identical samples.
function run(path: [number, number][], { armed = false } = {}): number {
  const state = newEdgeAutoScrollState();
  state.armed = armed;
  let now = 0;
  let scrolled = 0;
  for (const [clientY, duration] of path) {
    for (let elapsed = 0; elapsed <= duration; elapsed += 16) {
      scrolled += edgeAutoScrollStep(state, { clientY, ...PANE }, now + elapsed);
    }
    now += duration;
  }
  return scrolled;
}

/// A slow crawl between two heights, `stepPx` at a time.
function crawl(fromY: number, toY: number, stepPx: number, msPerStep: number): [number, number][] {
  const path: [number, number][] = [];
  const dir = Math.sign(toY - fromY);
  for (let y = fromY; dir > 0 ? y <= toY : y >= toY; y += dir * stepPx) path.push([y, msPerStep]);
  return path;
}

describe('edgeAutoScrollStep', () => {
  it('does not scroll while a task is lifted slowly out of the tray', () => {
    // Starts on the tray, crosses the whole bottom band on the way up. Slow
    // enough that every band position is held far longer than holdMs.
    expect(run(crawl(TRAY_Y, PANE.bottom - 200, 4, 40))).toBe(0);
  });

  it('does not scroll while a task is carried slowly back down to the tray', () => {
    // Armed, because by now the drag has been out on the open day.
    expect(run(crawl(PANE.bottom - 200, TRAY_Y, 4, 40), { armed: true })).toBe(0);
  });

  it('does not scroll while the task is held over the tray itself', () => {
    expect(run([[TRAY_Y, 2000]], { armed: true })).toBe(0);
  });

  it('does not scroll while the task is held above the pane, over the header', () => {
    expect(run([[PANE.top - 20, 2000]], { armed: true })).toBe(0);
  });

  it('scrolls down when held inside the bottom band', () => {
    expect(run([[PANE.bottom - 30, 1000]], { armed: true })).toBeGreaterThan(100);
  });

  it('scrolls up when held inside the top band', () => {
    expect(run([[PANE.top + 20, 1000]], { armed: true })).toBeLessThan(-100);
  });

  it('waits out the hold before it starts', () => {
    const justUnder = run([[PANE.bottom - 30, holdMs - 32]], { armed: true });
    expect(justUnder).toBe(0);
    expect(run([[PANE.bottom - 30, holdMs + 200]], { armed: true })).toBeGreaterThan(0);
  });

  it('stays put while the drag is merely passing through a band', () => {
    expect(run(crawl(PANE.top + 120, PANE.top + 4, 12, 16), { armed: true })).toBe(0);
  });

  it('ignores a tremor small enough to still count as holding still', () => {
    const path: [number, number][] = [];
    for (let i = 0; i < 40; i++) path.push([PANE.bottom - 30 + (i % 2 ? 2 : -2), 40]);
    expect(run(path, { armed: true })).toBeGreaterThan(0);
  });

  it('stays disarmed until the drag has been clear of both bands', () => {
    // Held still in the bottom band from the very start of the drag: this is
    // where every tray drag begins, so it must not scroll…
    expect(run([[PANE.bottom - 30, 2000]])).toBe(0);
    // …but the same hold does scroll once the task has been out on the day.
    expect(
      run(
        [
          [PANE.top + edgePx + 100, 100],
          [PANE.bottom - 30, 2000],
        ],
        { armed: false },
      ),
    ).toBeGreaterThan(0);
  });

  it('scrolls faster the closer to the edge it is held', () => {
    const atEdge = run([[PANE.bottom - 2, 1000]], { armed: true });
    const inner = run([[PANE.bottom - edgePx + 8, 1000]], { armed: true });
    expect(atEdge).toBeGreaterThan(inner);
  });
});
