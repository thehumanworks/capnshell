(() => {
  const hero = document.querySelector(".hero");
  const voyage = document.querySelector(".voyage");
  const ship = document.querySelector(".ship");
  const sky = document.querySelector(".sky");
  const title = document.querySelector("h1");
  const control = document.querySelector("#motion");
  const back = document.querySelector("#horizon").getContext("2d");
  const front = document.querySelector("#surf").getContext("2d");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const ink = "#101d37",
    foam = "#fffcf0",
    day = ["#92dcff", "#3999fa", "#2356ef"],
    night = ["#64a5dd", "#3466c5", "#153b99"];
  let palette = day;
  const { sin, cos, PI } = Math;
  let width, height, size, base, unit, left, mobile;
  let time = 0,
    previous = 0,
    frame,
    jump = -10,
    paused = reduce.matches;
  let visible = true,
    tilt = 0,
    target = 0;

  function resize() {
    width = hero.offsetWidth;
    height = hero.offsetHeight;
    size = voyage.offsetWidth;
    base = voyage.offsetTop + voyage.offsetHeight;
    left = voyage.offsetLeft;
    mobile = width <= 760;
    unit = Math.min(size / 535, 1.65);
    // Restrict both high-DPI buffers to the water and spray.
    const scale = Math.min(devicePixelRatio, 1.75, 3000 / width);
    const seaHeight = Math.min(height, Math.ceil(height - base + 0.055 * size + height * 0.05 + 155 * unit));
    for (const ctx of [back, front]) {
      ctx.canvas.width = Math.round(width * scale);
      ctx.canvas.height = Math.round(seaHeight * scale);
      ctx.canvas.style.height = seaHeight + "px";
      ctx.canvas.style.top = "auto";
      ctx.scale(scale, scale);
      ctx.translate(0, seaHeight - height);
    }
    render();
  }

  // A shared waterline drives both the painted swells and the hull's buoyancy.
  function water(x, depth = 0) {
    const u = x / size;
    const t = time * (1 + depth * 0.1) + depth * 3;
    const coast = mobile ? 0 : height * (0.01 + 0.051 * cos((x / width - 0.19) * 6.2));
    return (
      base -
      size * 0.055 +
      coast +
      unit * depth * 34 +
      unit * (10 * sin(u * 12 + t * 1.5) + 6 * sin(u * 21 + t * 1.9) + 3 * cos(u * 32 + t * 2))
    );
  }

  function paint(ctx, fill, weight = 0, color = ink) {
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    if (weight) {
      ctx.lineWidth = unit * weight;
      ctx.strokeStyle = color;
      ctx.stroke();
    }
  }

  function layer(ctx, depth, color, edge) {
    ctx.beginPath();
    ctx.moveTo(-5, height + 4);
    for (let x = -5; x < width + 10; x += Math.max(4, size / 90)) ctx.lineTo(x, water(x, depth));
    ctx.lineTo(width + 5, height + 4);
    paint(ctx, color, 2.5, edge);
  }

  function ripples(ctx, depth, color, count, offset) {
    ctx.lineCap = "round";
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const span = width + 220;
      const x =
        ((((i * span * 0.618034 + offset * 36 - time * (17 + depth * 5) * unit) % span) + span) % span) - 100;
      const y = water(x, depth) + (13 + 11 * cos(i * 12.94) + offset) * unit;
      if (depth > 0 && x < width * 0.06 + 200 && y > height * 0.965 - 46) continue;
      const length = (19 + 13 * sin(i * 41 + time * 0.6)) * unit;
      ctx.moveTo(x, y);
      ctx.bezierCurveTo(x + length * 0.45, y - 3 * unit, x + length * 0.65, y + 2 * unit, x + length, y - 1);
      if (i % 3 === 0) {
        ctx.moveTo(x + length + 8 * unit, y - 1);
        ctx.lineTo(x + length + 11 * unit, y - 2);
      }
    }
    paint(ctx, null, 2.5, color);
  }

  function splash(x, y, direction, amount) {
    front.save();
    front.translate(x, y);
    const phase = time * 3.6 + direction * 1.9;
    front.scale(
      direction * unit * (direction > 0 ? 1 : 0.83),
      unit * (0.94 + 0.14 * sin(phase)) * (direction > 0 ? 1 : 0.76),
    );
    // The curved lip breaks into a row of foam bubbles as the bow lifts.
    front.beginPath();
    front.moveTo(-62, 5);
    front.bezierCurveTo(-24, -6, -12, -52, 35 + 8 * cos(phase), -46 + 5 * sin(phase));
    front.quadraticCurveTo(14 + 3 * cos(phase), -39, 15, -25);
    front.bezierCurveTo(22, -39, 42, -31, 43, -21);
    front.bezierCurveTo(65, -26, 64, -4, 86, 1);
    front.quadraticCurveTo(60, 13, 36, 9);
    front.quadraticCurveTo(18, 17, -6, 10);
    front.quadraticCurveTo(-20, 18, -62, 5);
    front.fillStyle = foam;
    front.fill();
    front.lineWidth = 2.4;
    front.strokeStyle = ink;
    front.stroke();
    front.beginPath();
    front.moveTo(-27, 4);
    front.quadraticCurveTo(-5, 0, 3, -18);
    front.quadraticCurveTo(2, 0, 27, -5);
    front.quadraticCurveTo(33, 1, 58, 5);
    front.quadraticCurveTo(37, 12, 25, 4);
    front.quadraticCurveTo(9, 12, -27, 4);
    front.fillStyle = "#65c9ff";
    front.fill();
    for (let i = 0; i < 7; i++) {
      const p = (time * (1.05 + 0.18 * sin(i)) + 0.618 * i + 1 + 0.2 * direction) % 1;
      const r = (3.3 + 1.9 * sin(i * 21)) * sin(PI * p);
      const dx = (55 + 55 * cos(i * 17)) * p;
      const dy = -4 * p * (1 - p) * (55 + 33 * cos(i * 3.5)) * amount;
      front.beginPath();
      if (dy > -20 || r < 1.2) continue;
      front.ellipse(dx + 10, dy - 9, r, 1.7 * r, p * 2 - 0.6, 0, 2 * PI);
      front.fillStyle = i % 2 ? foam : "#92dcff";
      front.fill();
      front.lineWidth = 1.6;
      front.stroke();
    }
    front.restore();
  }

  const [cloth, seams] = ship.querySelectorAll(".pennant path");
  const gaze = ship.querySelector(".gaze");
  const eyes = gaze.querySelectorAll("rect");
  let aimX = 0,
    aimY = 0,
    lookX = 0,
    lookY = 0;

  // A traveling wave from the fixed hoist to the free tip. The two
  // edges taper together but have slightly different tension.
  let lastPennant = -1;
  function pennant() {
    // The small cloth reads smoothly at 30 fps even on high-refresh displays.
    if (time - lastPennant < 0.031) return;
    lastPennant = time;
    function point(s, edge) {
      const wave = Math.sin(9 * s - time * 4.3);
      const x = 362 - edge * 14 - (319 - edge * 14) * s + 9 * sin(9 * s - time * 4.3) * s;
      const y =
        55 +
        s * 30 +
        20 * s ** 6 +
        (1 - s ** 2.6) * edge * 100 +
        (12 + 13 * s) * Math.min(1, 5 * s) * wave +
        6 * s * sin(15 * s - time * 5.5 + edge);
      return x.toFixed(1) + " " + y.toFixed(1);
    }
    let outline = "M" + point(0, 0);
    for (let i = 1; i <= 24; i++) outline += "L" + point(i / 24, 0);
    for (let i = 23; i >= 0; i--) outline += "L" + point(i / 24, 1);
    cloth.setAttribute("d", outline + "Q332 101 362 55Z");
    let shading = "";
    for (const [s, e] of [
      [0.07, 0.16],
      [0.09, 0.27],
      [0.12, 0.38],
      [0.44, 0.85],
      [0.48, 0.74],
      [0.5, 0.64],
    ]) {
      shading +=
        "M" +
        point(s, e) +
        "Q" +
        point(s + 0.08, e - 0.06) +
        " " +
        point(s + 0.17, e + 0.04) +
        "Q" +
        point(s + 0.08, e + 0.04) +
        " " +
        point(s, e);
    }
    seams.setAttribute("d", shading);
  }

  function expression() {
    if (Math.abs(aimX - lookX) > 0.1 || Math.abs(aimY - lookY) > 0.1) {
      lookX += (aimX - lookX) * 0.1;
      lookY += (aimY - lookY) * 0.1;
      gaze.setAttribute("transform", "translate(" + lookX + " " + lookY + ")");
    }
    const blink = Math.abs((time % 5.3) - 4.2);
    for (let i = 0; i < eyes.length; i++) {
      const close = i ? Math.min(blink, Math.abs(time - jump - 0.4) * 0.38) : blink;
      eyes[i].style.transform = close > 0.115 ? "" : "scaleY(" + Math.max(0.09, close * 9) + ")";
    }
  }
  hero.addEventListener("pointermove", (event) => {
    aimX = Math.tanh(((event.clientX - left - size * 0.33) / size) * 3) * 10;
    aimY = Math.tanh(((event.clientY + window.scrollY - base + size * 0.5) / size) * 3) * 7;
  });
  hero.addEventListener("pointerleave", () => {
    aimX = aimY = 0;
  });

  function render() {
    const scroll = paused ? 0 : Math.max(0, Math.min(1, window.scrollY / height));
    pennant();
    expression();
    const x = size * (scroll * 0.52 + 0.009 * sin(time * 0.83));
    const middle = left + size * 0.5 + x;
    const y = water(middle);
    const rise = Math.max(0, Math.min(1, time - jump));
    const leap = Math.max(Math.sin(rise * PI), 0.45 * Math.sin(scroll * PI));
    const lift = y - base + size * 0.09 - leap * size * (mobile ? 0.057 : 0.105);
    const angle = ((water(middle + size * 0.31) - water(middle - size * 0.31)) * 48) / size;
    tilt += (target - tilt) * 0.08;
    voyage.style.transform =
      "translate3d(" +
      x +
      "px," +
      lift +
      "px,0) rotate(" +
      (angle + tilt - leap * cos(rise * PI) * 14) +
      "deg)";
    sky.style.transform = "translateY(" + scroll * height * 0.26 + "px)";
    title.style.translate = -scroll * width * 0.09 + "px 0";
    back.clearRect(0, 0, width, height);
    front.clearRect(0, 0, width, height);
    layer(back, -1.05, palette[0], ink);
    ripples(back, -1.05, foam, 18, 2);
    layer(front, 0, palette[1], ink);
    ripples(front, 0, "#cdf4ff", 22, 2);
    splash(middle + size * 0.325, water(middle + size * 0.325), 1, 1 + leap);
    splash(middle - size * 0.39, water(middle - size * 0.39), -1, 0.8 + leap);
    layer(front, 1.15, palette[2], ink);
    ripples(front, 1.15, "#79baff", 19, 4);
    ripples(front, 1.15, "#4987fd", 14, 44);
  }

  function animate(now) {
    if (previous && now - previous < 1000 / 65) {
      frame = requestAnimationFrame(animate);
      return;
    }
    if (previous) time += Math.min(0.05, (now - previous) / 1000);
    previous = now;
    render();
    frame = requestAnimationFrame(animate);
  }

  function sync() {
    ship.classList.remove("wink");
    cancelAnimationFrame(frame);
    previous = 0;
    hero.dataset.still = paused;
    document.body.classList.toggle("motion-off", paused);
    hero.classList.toggle("paused", paused || !visible);
    control.setAttribute("aria-label", paused ? "Play animation" : "Pause animation");
    ship.setAttribute("aria-label", paused ? "Make Mint Bear wink" : "Make Mint Bear ride a wave");
    ship.title = paused ? "Wink" : "Ride a wave";
    control.querySelector("path").setAttribute("d", paused ? "M6 4 19 12 6 20Z" : "M8 5v14M16 5v14");
    if (!paused && visible && !document.hidden) frame = requestAnimationFrame(animate);
  }

  const theme = document.getElementById("night");
  function setNight(enabled) {
    palette = enabled ? night : day;
    document.documentElement.classList.toggle("night", enabled);
    document.querySelector('meta[name="theme-color"]').content = enabled ? "#111e40" : "#fff9e9";
    theme.setAttribute("aria-pressed", enabled);
    theme.title = enabled ? "Sail by day" : "Sail at night";
    if (paused && width) render();
  }
  theme.onclick = () => {
    setNight(palette === day);
    try {
      localStorage.setItem("cns-night", String(palette === night));
    } catch {}
  };
  try {
    setNight(localStorage.getItem("cns-night") === "true");
  } catch {}
  control.onclick = () => {
    paused = !paused;
    sync();
  };
  reduce.onchange = () => {
    paused = reduce.matches;
    sync();
  };
  ship.onpointermove = (e) => {
    target = ((e.clientX - left) / size) * 5 - 2.5;
  };
  ship.onpointerleave = () => {
    target = 0;
  };
  ship.onclick = () => {
    if (paused) {
      // Give the captain a wink without restarting motion.
      ship.classList.toggle("wink");
    } else if (time - jump > 1) jump = time;
  };
  document.addEventListener("visibilitychange", sync);
  const sizing = new ResizeObserver(resize);
  sizing.observe(hero);
  sizing.observe(voyage);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    sync();
  }).observe(hero);
  resize();
  sync();
})();
