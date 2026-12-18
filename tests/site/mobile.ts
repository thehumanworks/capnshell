// Real browser actions, including the smaller visual area with the URL bar open.
import { always, eventually } from "@antithesishq/bombadil";
import { actions, extract, getFingerprint, registerCustomAction } from "@antithesishq/bombadil/browser";
export {
  noConsoleErrors,
  noHttpErrorCodes,
  noUncaughtExceptions,
  noUnhandledPromiseRejections,
} from "@antithesishq/bombadil/browser/defaults/properties";

const ui = extract(({ document, window }) => {
  if (document.readyState !== "complete" || document.fonts.status !== "loaded") return null;
  const $ = (selector: string) => document.querySelector<HTMLElement>(selector)!;
  const root = document.documentElement;
  const width = root.clientWidth;
  const inset = parseFloat(window.getComputedStyle(root).getPropertyValue("--safe-bottom")) || 0;
  const height = (window.visualViewport?.height ?? window.innerHeight) - inset;
  const ship = $(".ship").getBoundingClientRect();
  const controls = $(".sea-controls").getBoundingClientRect();
  const boat = $(".voyage");
  const buttons = $(".actions");
  const lastButton = $(".actions .secondary").getBoundingClientRect();
  const hero = $(".hero");
  const method = $(".methods [aria-pressed=true]")?.getAttribute("data-method");
  const methods = document.querySelectorAll(".method:not([hidden])");
  return {
    atTop: window.scrollY < 1,
    fits:
      ship.width > 0 && ship.bottom <= height - 16 && controls.height > 0 && controls.bottom <= height - 2,
    // Use the boat’s resting position, since a tap makes it jump.
    clear: buttons.getBoundingClientRect().bottom < boat.offsetTop || lastButton.right < boat.offsetLeft,
    noSideScroll: root.scrollWidth <= width + 1,
    selected: methods.length === 1 && methods.item(0).id === method,
    feature: document.querySelectorAll("details[open]").length === 1,
    menu: $(".menu").ariaExpanded === String($("#links").classList.contains("open")),
    night: $("#night").ariaPressed === String(root.classList.contains("night")),
    motion:
      $("#motion").ariaLabel ===
      (hero.getAttribute("data-still") === "true" ? "Play animation" : "Pause animation"),
  };
});

export const pageLoaded = eventually(() => ui.current !== null).within(5, "seconds");
export const captainAndControlsAboveToolbar = always(() => !ui.current?.atTop || ui.current.fits);
export const buttonsClearOfBoat = always(() => !ui.current?.atTop || ui.current.clear);
export const noHorizontalScrolling = always(() => !ui.current || ui.current.noSideScroll);
export const togglesMatchScene = always(
  () => !ui.current || (ui.current.menu && ui.current.night && ui.current.motion),
);
export const oneExampleAndInstallMethod = always(
  () => !ui.current || (ui.current.feature && ui.current.selected),
);

// Check both directions of travel, including a return from below the fold
// when IntersectionObserver has stopped the animation loop.
const sail = registerCustomAction("sail", async (document, window, fraction: number) => {
  const hero = document.querySelector<HTMLElement>(".hero")!;
  window.scrollTo({ top: hero.offsetHeight * fraction, behavior: "instant" });
  for (let i = 0; i < 3; i++) {
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
  }
});

const travel = extract(({ document, window, lastAction }) => {
  if (
    !lastAction ||
    typeof lastAction !== "object" ||
    !("Custom" in lastAction) ||
    lastAction.Custom.name !== "sail"
  )
    return null;
  const hero = document.querySelector<HTMLElement>(".hero")!;
  const boat = document.querySelector<HTMLElement>(".voyage")!;
  const transform = window.getComputedStyle(boat).transform;
  return {
    offset: new DOMMatrixReadOnly(transform).m41 / boat.offsetWidth,
    cruising: hero.getAttribute("data-still") === "false" && window.scrollY > hero.offsetHeight * 0.25,
  };
});
export const shipFollowsScrollUnlessPaused = always(() => {
  const pose = travel.current;
  if (!pose) return true;
  return pose.cruising ? pose.offset > 0.12 && pose.offset < 0.42 : Math.abs(pose.offset) < 0.04;
});

// Headless Chromium normally reports a zero home-indicator inset. Exercise
// both orientations through the same CSS variable used for the browser inset.
const toggleInset = registerCustomAction("toggleInset", async (document) => {
  const style = document.getElementById("test-inset");
  if (style) {
    style.remove();
    return;
  }
  const rule = document.createElement("style");
  rule.id = "test-inset";
  rule.textContent = `
    :root { --safe-bottom: 34px; }
    @media (orientation: landscape) { :root { --safe-bottom: 21px; } }
  `;
  document.head.append(rule);
});

// Limit taps to on-screen local controls. Never follow an external link.
const taps = extract(({ document, window }) => {
  const controls = document.querySelectorAll("button, summary, a[href^='#']");
  return [...controls].flatMap((element) => {
    const { left, top, width, height } = element.getBoundingClientRect();
    const x = left + width / 2,
      y = top + height / 2;
    if (y < 0 || y >= window.innerHeight || !element.contains(document.elementFromPoint(x, y))) return [];
    return [{ Click: { fingerprint: getFingerprint(element), point: { x, y } } }];
  });
}).setStateKeyBehavior("excluded");

export const explore = actions(() => {
  if (!ui.current) return ["Wait"];
  return [
    ...taps.current,
    toggleInset(),
    sail(0),
    sail(0.5),
    { Scroll: { origin: { x: 140, y: 260 }, delta: { x: 0, y: [170, 590] } } },
    { Scroll: { origin: { x: 140, y: 260 }, delta: { x: 0, y: [-590, -170] } } },
    "Wait",
  ];
});

export const toolbarChanges = actions(() =>
  (
    [
      [393, 668],
      [393, 759],
      [390, 664],
      [375, 548],
      [375, 504],
      [320, 454],
      [320, 568],
      [430, 745],
      [568, 320],
      [667, 375],
      [844, 315],
      [844, 390],
      [932, 430],
    ] as const
  ).map(([width, height]) => ({ SetViewport: { width, height } })),
);
