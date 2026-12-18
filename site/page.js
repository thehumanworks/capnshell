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
let pending = false;
const clamp = (t) => Math.max(0, Math.min(1, t));

function drawRoute() {
  const middle = steps[1].offsetTop + 26;
  const end = steps[2].offsetTop + 26;
  route.setAttribute("height", end);
  route.setAttribute("width", 70);
  route
    .querySelector("path")
    .setAttribute(
      "d",
      "M26 26 C-44 110 94 " +
        (middle - 95) +
        " 26 " +
        middle +
        " C-76 " +
        (middle + 135) +
        " 114 " +
        (end - 135) +
        " 26 " +
        end,
    );
  requestProgress();
}

function progress() {
  pending = false;
  const still = reduced.matches || heroScene.dataset.still === "true";
  const viewport = window.innerHeight;
  const demoTop = demo.parentElement.getBoundingClientRect().top + demo.offsetTop;
  const top = course.getBoundingClientRect().top;
  const peek = still ? 1 : clamp((viewport - demoTop - dive.offsetTop) / (viewport * 0.28));
  const entry = still ? 1 : clamp((viewport - demoTop) / (viewport * 0.53));
  const distance = still ? 0.5 : clamp(1 - demoTop / viewport);
  const path = still || !route.clientHeight ? 1 : clamp((viewport * 0.74 - top) / route.clientHeight);
  route.style.clipPath = "inset(0 -100% " + (1 - path) * 100 + "% -100%)";
  fish.style.transform =
    "translate(" +
    (42 - distance * 64) +
    "%, " +
    (Math.sin(distance * 8) * 14 - 10) +
    "%) rotate(" +
    (8 - distance * 22) +
    "deg)";
  demo.style.translate = "0 " + (1 - entry) * 60 + "px";
  dive.style.setProperty("--rise", (1 - peek) ** 2 * 26 + "%");
  dive.style.setProperty("--grip", clamp(peek * 5 - 4));
  bubbles.forEach((bubble, i) => {
    bubble.style.translate = still
      ? "none"
      : Math.sin(distance * 9 + i * 2) * 10 + "px " + (1 - distance) * 38 + "px";
  });
  lighthouse.style.translate = "0 " + (still ? 0 : clamp(top / viewport) * 30) + "px";
}
function requestProgress() {
  if (!pending) requestAnimationFrame(progress);
  pending = true;
}
new ResizeObserver(drawRoute).observe(course);
window.addEventListener("scroll", requestProgress, { passive: true });
window.addEventListener("resize", requestProgress);
motion.addEventListener("click", requestProgress);
reduced.addEventListener("change", requestProgress);
drawRoute();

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
