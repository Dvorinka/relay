// Touch-hold decision shared by message actions. Movement past the
// tolerance belongs to scrolling or swiping; only a stationary hold fires.

export type TouchHold = {
  start: (x: number, y: number) => void;
  move: (x: number, y: number) => void;
  end: () => void;
  cancel: () => void;
};

export function createTouchHold(
  onHold: () => void,
  holdMs = 450,
  tolerance = 10,
): TouchHold {
  let x0 = 0;
  let y0 = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = false;

  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const stop = () => {
    clear();
    active = false;
  };

  return {
    start(x, y) {
      stop();
      x0 = x;
      y0 = y;
      active = true;
      timer = setTimeout(() => {
        timer = undefined;
        if (!active) return;
        active = false;
        onHold();
      }, holdMs);
    },
    move(x, y) {
      if (!active) return;
      if (Math.max(Math.abs(x - x0), Math.abs(y - y0)) > tolerance) stop();
    },
    end() {
      stop();
    },
    cancel() {
      stop();
    },
  };
}
