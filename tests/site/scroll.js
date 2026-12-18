// Run on the landing page in Web Inspector or inject with Playwright.
// Return a sample for one section. No layout reads inside the frame loop.
async function measureScroll({ portion = "hero", duration = 3000 } = {}) {
  const hero = document.querySelector(".hero");
  const ship = document.querySelector(".voyage");
  if (document.hidden || hero.dataset.still === "true") {
    throw new Error("Bring the page to the foreground and enable motion before measuring.");
  }
  await document.fonts.ready;
  await document.querySelector(".ship img").decode();
  const original = window.scrollY;
  const height = window.visualViewport?.height ?? window.innerHeight;
  const start = portion === "hero" ? 0 : hero.offsetHeight + 8;
  const range = portion === "hero" ? Math.min(height, hero.offsetHeight) * 0.82 : height * 1.55;
  const move = (top) => window.scrollTo({ top, behavior: "instant" });
  const frames = [];
  let pose,
    changes = 0;
  try {
    move(start);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await new Promise((resolve, reject) => {
      function sample() {
        if (document.hidden) return reject(new Error("Page was backgrounded during sampling."));
        const now = performance.now();
        frames.push(now);
        if (pose && pose !== ship.style.transform) changes++;
        pose = ship.style.transform;
        const fraction = (now - frames[0]) / duration;
        if (fraction >= 1) return resolve();
        // Two smooth round trips at the same speed regardless of frame rate.
        move(start + (range * (1 - Math.cos(fraction * 4 * Math.PI))) / 2);
        requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    });
  } finally {
    move(original);
  }
  const elapsed = frames.at(-1) - frames[0];
  const intervals = frames
    .slice(1)
    .map((t, i) => t - frames[i])
    .sort((a, b) => a - b);
  const perSecond = (n) => +((1000 * n) / elapsed).toFixed(1);
  return {
    portion,
    durationMs: Math.round(elapsed),
    frames: intervals.length,
    fps: perSecond(intervals.length),
    shipUpdatesPerSecond: portion === "hero" ? perSecond(changes) : undefined,
    p95Ms: +intervals[Math.ceil(intervals.length * 0.95) - 1].toFixed(1),
    over50Ms: intervals.filter((value) => value > 50).length,
  };
}
