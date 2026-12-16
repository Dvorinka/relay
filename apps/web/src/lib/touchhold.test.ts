import { afterEach, describe, expect, it, vi } from "vitest";
import { createTouchHold } from "./touchhold";

describe("createTouchHold", () => {
  afterEach(() => vi.useRealTimers());

  it("fires only after a stationary hold", () => {
    vi.useFakeTimers();
    const onHold = vi.fn();
    const hold = createTouchHold(onHold);
    hold.start(100, 100);
    vi.advanceTimersByTime(449);
    expect(onHold).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onHold).toHaveBeenCalledTimes(1);
    hold.end();
  });

  it("permits finger jitter inside the tolerance", () => {
    vi.useFakeTimers();
    const onHold = vi.fn();
    const hold = createTouchHold(onHold);
    hold.start(100, 100);
    hold.move(109, 91);
    vi.advanceTimersByTime(450);
    expect(onHold).toHaveBeenCalledTimes(1);
  });

  it("yields to scrolling and swiping", () => {
    vi.useFakeTimers();
    const onHold = vi.fn();
    const hold = createTouchHold(onHold);
    hold.start(100, 100);
    hold.move(100, 111);
    vi.advanceTimersByTime(500);
    expect(onHold).not.toHaveBeenCalled();
    hold.start(100, 100);
    hold.move(111, 100);
    vi.advanceTimersByTime(500);
    expect(onHold).not.toHaveBeenCalled();
  });

  it("does not fire after cancellation", () => {
    vi.useFakeTimers();
    const onHold = vi.fn();
    const hold = createTouchHold(onHold);
    hold.start(100, 100);
    hold.cancel();
    vi.advanceTimersByTime(500);
    expect(onHold).not.toHaveBeenCalled();
  });
});
