import { createSignal } from "solid-js";

// Phone nav drawer: the rail is a static column on md+ and an overlay below
// that, opened from the dock or by swiping in from the left edge.
const [navOpen, setNavOpen] = createSignal(false);

// The "new project" dialog: opened from the rail and from empty states.
const [creatingProject, setCreatingProject] = createSignal(false);
export { creatingProject, setCreatingProject };
export function startNewProject() {
  setCreatingProject(true);
}

export function useNav() {
  return {
    navOpen,
    toggleNav: () => setNavOpen((v) => !v),
    openNav: () => setNavOpen(true),
    closeNav: () => setNavOpen(false),
  };
}

// md (768px) is where the rail becomes the desktop column.
const narrowQuery =
  typeof window !== "undefined"
    ? window.matchMedia("(max-width: 767.98px)")
    : null;
const [narrow, setNarrow] = createSignal(narrowQuery?.matches ?? false);
narrowQuery?.addEventListener("change", (e) => setNarrow(e.matches));

export function useNarrow() {
  return narrow;
}

// Phone gesture: swipe in from the left edge opens the drawer, a leftward
// fling while it's open closes it — the same convention every mobile app
// with a side drawer uses. Vertical scrolls are ignored by the axis check.
export function initNavSwipe() {
  if (!("ontouchstart" in window)) return;
  let x0 = 0;
  let y0 = 0;
  let tracking = false;
  window.addEventListener(
    "touchstart",
    (e) => {
      const t = e.touches[0];
      if (!t) return;
      // Opening starts at the screen edge so it can't steal a message swipe.
      // Closing works anywhere: the drawer and its backdrop cover the rest.
      tracking = (!navOpen() && t.clientX <= 24) || navOpen();
      x0 = t.clientX;
      y0 = t.clientY;
    },
    { passive: true },
  );
  window.addEventListener(
    "touchend",
    (e) => {
      if (!tracking) return;
      tracking = false;
      const t = e.changedTouches[0];
      if (!t) return;
      const dx = t.clientX - x0;
      const dy = t.clientY - y0;
      if (Math.abs(dy) >= Math.abs(dx)) return;
      if (!navOpen() && dx > 56) setNavOpen(true);
      else if (navOpen() && dx < -56) setNavOpen(false);
    },
    { passive: true },
  );
}
