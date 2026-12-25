/** Shortest time between two frames, so that fast screens don't draw more than about 60 a second. */
const SHORTEST = 14;

/** Runs `frame` while the scene can be seen, and stops when it can't or when the demo is in view. */
export function runLoop({ host, demo, resize, frame }: {
  host: HTMLElement;
  demo: HTMLElement;
  resize: (width: number, height: number) => void;
  frame: (dt: number) => void;
}) {
  let isVisible = true;
  let isDemoInView = false;
  let last = 0;
  let handle = 0;

  function loop(now: number) {
    handle = requestAnimationFrame(loop);
    const elapsed = now - last;
    if (elapsed < SHORTEST) return;
    last = now;
    frame(Math.min(elapsed / 1000, 0.1));
  }

  function update() {
    const shouldRun = isVisible && !isDemoInView && !document.hidden;
    if (shouldRun && !handle) {
      last = performance.now();
      handle = requestAnimationFrame(loop);
    } else if (!shouldRun && handle) {
      cancelAnimationFrame(handle);
      handle = 0;
    }
    host.dataset.running = String(shouldRun);
  }

  new ResizeObserver(() => {
    if (!host.clientWidth || !host.clientHeight) return;
    resize(host.clientWidth, host.clientHeight);
    // Setting a canvas's size clears it.
    frame(0);
  }).observe(host);
  new IntersectionObserver((entries) => {
    isVisible = entries.at(-1)!.isIntersecting;
    update();
  }).observe(host);
  new IntersectionObserver(
    (entries) => {
      isDemoInView = entries.at(-1)!.intersectionRatio >= 0.4;
      update();
    },
    { threshold: 0.4 },
  ).observe(demo);
  document.addEventListener("visibilitychange", update);
  update();

  return { isRunning: () => handle !== 0 };
}
