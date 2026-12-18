const menu = document.querySelector(".menu");
const nav = document.querySelector("nav");
function setMenu(open) {
  menu.setAttribute("aria-expanded", String(open));
  nav.classList.toggle("open", open);
}
menu.onclick = () => {
  const open = !nav.classList.contains("open");
  setMenu(open);
  if (open) nav.querySelector("a").focus({ preventScroll: true });
};
document.addEventListener("focusin", (e) => {
  if (!menu.contains(e.target) && !nav.contains(e.target)) setMenu(false);
});
document.addEventListener("click", (e) => {
  if (!menu.contains(e.target)) setMenu(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && nav.classList.contains("open")) {
    setMenu(false);
    menu.focus();
  }
});

const examples = [
  ["cns shell studio", "studio $ hostname\nstudio\nstudio $ "],
  ["cns cp ./notes.md studio:~/", "$ cns run studio -- 'ls notes.md'\nnotes.md\n$ "],
  ["cns run studio,pi -- 'uname -sr'", "studio: Linux 6.8.0-49-generic\npi: Linux 6.6.51+rpt-rpi-v8\n$ "],
  ["cns pair", "Code: 42-orbit-canyon-velvet"],
];
const terminal = document.querySelector("pre code");
const terminalButton = document.querySelector(".bar .copy");
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const motion = document.querySelector("#motion");
const heroScene = document.querySelector(".hero");
let typing;
function showExample(index) {
  clearInterval(typing);
  const [command, output] = examples[index];
  terminalButton.dataset.command = command;
  const prompt = document.createElement("strong");
  prompt.textContent = "$ ";
  const typed = document.createElement("b");
  terminal.replaceChildren(prompt, typed);
  const finish = () => {
    typed.textContent = command;
    terminal.append("\n" + output);
  };
  if (reduced.matches || heroScene.dataset.still === "true") {
    finish();
    return;
  }
  let n = 0;
  typing = setInterval(() => {
    typed.textContent = command.slice(0, ++n);
    if (n > command.length + 2) {
      finish();
      clearInterval(typing);
    }
  }, 30);
}
terminalButton.dataset.command = examples[0][0];
const choices = [...document.querySelectorAll("details")];
choices.forEach((item, i) => {
  item.querySelector("summary").onclick = (e) => {
    if (item.open) e.preventDefault();
    for (const other of choices) if (other !== item) other.open = false;
    showExample(i);
  };
});
const demoObserver = new IntersectionObserver(
  ([entry]) => {
    if (entry.isIntersecting) {
      showExample(
        Math.max(
          0,
          choices.findIndex((item) => item.open),
        ),
      );
      demoObserver.disconnect();
    }
  },
  { threshold: 0.45 },
);
demoObserver.observe(document.querySelector(".terminal"));

const course = document.querySelector(".course");
const route = course.querySelector("svg");
const fish = document.querySelector(".fish");
const lighthouse = document.querySelector(".beacon");
const demo = document.querySelector(".demo");
const dive = document.querySelector(".dive");
const bubbles = document.querySelectorAll(".bubbles i");
const steps = [...course.querySelectorAll("li")];
const compact = matchMedia("(max-width: 760px)");
const octopus = dive.querySelectorAll(".octopus");
const grip = dive.querySelector(".grip");
const clamp = (t) => Math.max(0, Math.min(1, t));
let viewport, demoTop, diveTop, courseTop, routeHeight;
let lastDistance, lastPath, lastBeacon, lastPeek;
let pending = false;
let scrollTop = window.scrollY;

// Keep layout reads out of scroll frames. The demo moves, so measure its
// normal position relative to the untransformed wrapper, not its live box.
function measure() {
  scrollTop = window.scrollY;
  viewport = compact.matches ? Math.min(window.innerHeight, heroScene.offsetHeight) : window.innerHeight;
  demoTop = demo.parentElement.getBoundingClientRect().top + scrollTop + demo.offsetTop;
  diveTop = demoTop + dive.offsetTop;
  courseTop = course.getBoundingClientRect().top + scrollTop;
  routeHeight = 0;
  if (route.getClientRects().length) {
    const middle = steps[1].offsetTop + 26;
    const end = steps[2].offsetTop + 26;
    routeHeight = end;
    route.setAttribute("height", end);
    route.setAttribute("width", 70);
    route
      .querySelector("path")
      .setAttribute(
        "d",
        `M26 26 C-44 110 94 ${middle - 95} 26 ${middle} C-76 ${middle + 135} 114 ${end - 135} 26 ${end}`,
      );
  }
  lastDistance = lastPath = lastBeacon = lastPeek = undefined;
  requestProgress();
}

function progress() {
  pending = false;
  const still = reduced.matches || heroScene.dataset.still === "true";
  const bottom = scrollTop + viewport;
  const distance = still ? 0.5 : clamp((bottom - demoTop) / viewport);
  const entry = still ? 1 : clamp((bottom - demoTop) / (viewport * 0.53));
  const peek = still ? 1 : clamp((bottom - diveTop) / (viewport * 0.28));
  const beacon = still ? 0 : clamp((courseTop - scrollTop) / viewport);
  const path = still || !routeHeight ? 1 : clamp((scrollTop + viewport * 0.74 - courseTop) / routeHeight);
  if (path !== lastPath) {
    if (routeHeight) route.style.clipPath = `inset(0 -100% ${(1 - path) * 100}% -100%)`;
    lastPath = path;
  }
  if (beacon !== lastBeacon) {
    lighthouse.style.transform = beacon ? `translateY(${beacon * 30}px)` : "";
    lastBeacon = beacon;
  }
  if (distance !== lastDistance) {
    fish.style.transform = `translate3d(${42 - distance * 64}%,${Math.sin(distance * 8) * 14 - 10}%,0) rotate(${8 - distance * 22}deg)`;
    demo.style.transform = compact.matches || entry === 1 ? "" : `translateY(${(1 - entry) * 60}px)`;
    bubbles.forEach((bubble, i) => {
      bubble.style.transform = still
        ? "none"
        : `translate3d(${Math.sin(distance * 9 + i * 2) * 10}px,${(1 - distance) * 38}px,0)`;
    });
    lastDistance = distance;
  }
  if (peek !== lastPeek) {
    const rise = (1 - peek) ** 2;
    dive.style.translate = compact.matches && rise ? `0 ${rise * 42}px` : "";
    for (const arm of octopus) {
      arm.style.transform = compact.matches || !rise ? "" : `translateY(${rise * 26}%)`;
    }
    grip.style.opacity = compact.matches ? "" : clamp(peek * 5 - 4);
    lastPeek = peek;
  }
}
function requestProgress() {
  if (!pending) requestAnimationFrame(progress);
  pending = true;
}
const geometry = new ResizeObserver(measure);
for (const section of [heroScene, demo.parentElement, demo, course, lighthouse.parentElement])
  geometry.observe(section);
window.addEventListener(
  "scroll",
  () => {
    const y = window.scrollY;
    if (scrollTop === y) return;
    scrollTop = y;
    requestProgress();
  },
  { passive: true },
);
window.addEventListener("resize", () => {
  if (!compact.matches && window.innerHeight !== viewport) measure();
});
motion.addEventListener("click", measure);
reduced.addEventListener("change", measure);
measure();

const notice = document.querySelector("#notice");
let hide;
document.querySelectorAll(".command").forEach((box) => {
  const button = terminalButton.cloneNode(true);
  button.dataset.command = box.querySelector("code").textContent;
  box.append(button);
});
document.querySelectorAll(".copy").forEach((button) => {
  button.onclick = async () => {
    const command = button.dataset.command;
    let ok = false;
    try {
      await navigator.clipboard.writeText(command);
      ok = true;
    } catch {
      const field = document.createElement("textarea");
      field.value = command;
      field.style.position = "fixed";
      document.body.append(field);
      field.select();
      ok = document.execCommand("copy");
      field.remove();
      button.focus({ preventScroll: true });
    }
    clearTimeout(hide);
    notice.textContent = ok ? "Command copied" : "Select the command to copy it";
    const use = button.querySelector("use");
    if (ok) use.setAttribute("href", "#check");
    hide = setTimeout(() => {
      notice.textContent = "";
    }, 2000);
    setTimeout(() => use.setAttribute("href", "#copy"), 1600);
  };
});

// Keep all three installation paths available without OS detection.
const methods = document.querySelectorAll(".methods button");
methods.forEach((button) => {
  button.onclick = () => {
    methods.forEach((option) => {
      const selected = button === option;
      option.setAttribute("aria-pressed", selected);
      document.getElementById(option.dataset.method).hidden = !selected;
    });
  };
});
