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
  // Small, independent bow and stern crests sit in front of the tiled water on phones.
  const sprays = [-1, 1].map((direction) => {
    const canvas = document.createElement("canvas");
    canvas.setAttribute("aria-hidden", "true");
    canvas.className = "spray";
    hero.append(canvas);
    return { ctx: canvas.getContext("2d"), direction };
  });
  let palette = day;
  const { sin, cos, PI } = Math;
  let width, height, size, base, unit, left, mobile, span;
  let time = 0,
    previous = 0,
    frame,
    jump = -10,
    paused = reduce.matches;
  let visible = true,
    tilt = 0,
    target = 0;
  let lastScroll,
    lastMovement = -1,
    underway = false;

  function resize() {
    const w = hero.offsetWidth,
      h = hero.offsetHeight;
    const boatWidth = voyage.offsetWidth;
    const waterline = voyage.offsetTop + voyage.offsetHeight;
    const boatLeft = voyage.offsetLeft;
    if (w === width && h === height && size === boatWidth && base === waterline && left === boatLeft) return;
    width = w;
    height = h;
    size = boatWidth;
    base = waterline;
    lastScroll = undefined;
    left = boatLeft;
    mobile = width <= 760 || (width <= 1024 && height <= 600);
    lastMovement = -1;
    underway = false;
    hero.classList.remove("underway");
    sky.style.transform = "";
    title.style.translate = "";
    unit = Math.min(size / 535, 1.65);
    // Restrict both high-DPI buffers to the water and spray.
    const scale = Math.min(devicePixelRatio, 1.75, 3000 / width);
    const clearance = mobile ? 80 * unit : height * 0.05 + 155 * unit;
    const seaHeight = Math.min(height, Math.ceil(height - base + 0.055 * size + clearance));
    span = mobile ? 2 * width : width;
    for (const ctx of [back, front]) {
      ctx.canvas.width = Math.round(span * scale);
      ctx.canvas.height = Math.round(seaHeight * scale);
      ctx.canvas.style.width = span + "px";
      ctx.canvas.style.height = seaHeight + "px";
      ctx.canvas.style.top = "auto";
      ctx.canvas.style.transform = "";
      ctx.scale(ctx.canvas.width / span, ctx.canvas.height / seaHeight);
      ctx.translate(0, seaHeight - height);
    }
    for (const { ctx } of sprays) {
      ctx.canvas.hidden = !mobile;
      if (!mobile) continue;
      ctx.canvas.width = Math.ceil(220 * unit * scale);
      ctx.canvas.height = Math.ceil(142 * unit * scale);
      ctx.canvas.style.width = 220 * unit + "px";
      ctx.canvas.style.height = 142 * unit + "px";
      ctx.scale(scale, scale);
    }
    if (mobile) paintSea();
    render();
  }

  // Each strip is two matching periods. The hull samples exactly the same
  // traveling wave as the painted surface, including across the loop seam.
  const drift = (speed) => (time * size * speed) % width;
  const surface = (x) => water(mobile ? x + drift(0.106) : x);
  function water(x, depth = 0) {
    if (mobile) {
      const angle = x * ((2 * PI) / width);
      const phase = 3 * depth;
      return (
        base -
        size * 0.055 +
        unit *
          (depth * 34 +
            10 * sin(angle * 2 + phase) +
            6 * sin(angle * 4 + phase * 1.9) +
            3 * cos(angle * 7 + phase * 2))
      );
    }
    const u = x / size;
    const t = time * (1 + depth * 0.1) + depth * 3;
    const coast = height * (0.01 + 0.051 * cos((x / width - 0.19) * 6.2));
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
    const step = mobile ? width / 108 : Math.max(4, size / 90);
    for (let x = -step; x < span + 2 * step; x += step) ctx.lineTo(x, water(x, depth));
    ctx.lineTo(span + 5, height + 4);
    paint(ctx, color, 2.5, edge);
  }

  function ripples(ctx, depth, color, count, offset) {
    ctx.lineCap = "round";
    ctx.beginPath();
    const period = mobile ? width : width + 220;
    const shift = mobile ? 0 : time * (17 + depth * 5) * unit;
    for (let i = 0; i < count; i++) {
      const start =
        ((((i * period * 0.618034 + offset * 36 - shift) % period) + period) % period) - (mobile ? 0 : 100);
      const y = water(start, depth) + (13 + 11 * cos(i * 12.94) + offset) * unit;
      if (depth > 0 && (mobile || start < width * 0.06 + 200) && y > height * 0.965 - 46) continue;
      const length = (19 + 13 * sin(i * 41 + (mobile ? 0 : time * 0.6))) * unit;
      for (let n = mobile && start > width - 50 ? -1 : 0; n <= (mobile ? 1 : 0); n++) {
        const x = start + n * width;
        ctx.moveTo(x, y);
        ctx.bezierCurveTo(
          x + length * 0.45,
          y - 3 * unit,
          x + length * 0.65,
          y + 2 * unit,
          x + length,
          y - 1,
        );
        if (i % 3 === 0) {
          ctx.moveTo(x + length + 8 * unit, y - 1);
          ctx.lineTo(x + length + 11 * unit, y - 2);
        }
      }
    }
    paint(ctx, null, 2.5, color);
  }

  function splash(ctx, x, y, direction, amount) {
    ctx.save();
    ctx.translate(x, y);
    const phase = time * 3.6 + direction * 1.9;
    ctx.scale(
      direction * unit * (direction > 0 ? 1 : 0.83),
      unit * (0.94 + 0.14 * sin(phase)) * (direction > 0 ? 1 : 0.76),
    );
    // The curved lip breaks into a row of foam bubbles as the bow lifts.
    ctx.beginPath();
    ctx.moveTo(-62, 5);
    ctx.bezierCurveTo(-24, -6, -12, -52, 35 + 8 * cos(phase), -46 + 5 * sin(phase));
    ctx.quadraticCurveTo(14 + 3 * cos(phase), -39, 15, -25);
    ctx.bezierCurveTo(22, -39, 42, -31, 43, -21);
    ctx.bezierCurveTo(65, -26, 64, -4, 86, 1);
    ctx.quadraticCurveTo(60, 13, 36, 9);
    ctx.quadraticCurveTo(18, 17, -6, 10);
    ctx.quadraticCurveTo(-20, 18, -62, 5);
    ctx.fillStyle = foam;
    ctx.fill();
    ctx.lineWidth = 2.4;
    ctx.strokeStyle = ink;
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(-27, 4);
    ctx.quadraticCurveTo(-5, 0, 3, -18);
    ctx.quadraticCurveTo(2, 0, 27, -5);
    ctx.quadraticCurveTo(33, 1, 58, 5);
    ctx.quadraticCurveTo(37, 12, 25, 4);
    ctx.quadraticCurveTo(9, 12, -27, 4);
    ctx.fillStyle = "#65c9ff";
    ctx.fill();
    for (let i = 0; i < 7; i++) {
      const p = (time * (1.05 + 0.18 * sin(i)) + 0.618 * i + 1 + 0.2 * direction) % 1;
      const r = (3.3 + 1.9 * sin(i * 21)) * sin(PI * p);
      const dx = (55 + 55 * cos(i * 17)) * p;
      const dy = -4 * p * (1 - p) * (55 + 33 * cos(i * 3.5)) * amount;
      ctx.beginPath();
      if (dy > -20 || r < 1.2) continue;
      ctx.ellipse(dx + 10, dy - 9, r, 1.7 * r, p * 2 - 0.6, 0, 2 * PI);
      ctx.fillStyle = i % 2 ? foam : "#92dcff";
      ctx.fill();
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }
    ctx.restore();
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
      const wave = sin(9 * s - time * 4.3);
      const x = 362 - edge * 14 - (319 - edge * 14) * s + 9 * wave * s;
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
    const blink = paused ? 1 : Math.abs((time % 5.3) - 4.2);
    for (let i = 0; i < eyes.length; i++) {
      const close = i && !paused ? Math.min(blink, Math.abs(time - jump - 0.4) * 0.38) : blink;
      const scale = close > 0.115 ? "" : "scaleY(" + Math.max(0.09, close * 9) + ")";
      if (scale || eyes[i].style.transform) eyes[i].style.transform = scale;
    }
  }
  hero.addEventListener("pointermove", (event) => {
    if (event.pointerType === "touch" || paused) return;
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
    const y = surface(middle);
    const rise = paused ? 1 : Math.max(0, Math.min(1, time - jump));
    const leap = Math.max(Math.sin(rise * PI), 0.45 * Math.sin(scroll * PI));
    const lift = y - base + size * 0.09 - leap * size * (mobile ? 0.057 : 0.105);
    const angle = ((surface(middle + size * 0.31) - surface(middle - size * 0.31)) * 48) / size;
    tilt += (target - tilt) * 0.08;
    const roll = angle + tilt - leap * cos(rise * PI) * 14;
    voyage.style.transform = `translate3d(${x}px,${lift}px,0) rotate(${roll}deg)`;
    if (mobile) {
      if (lastScroll !== undefined && scroll !== lastScroll) lastMovement = time;
      const moving = !paused && scroll > 0 && time - lastMovement < 0.18;
      if (moving !== underway) {
        underway = moving;
        hero.classList.toggle("underway", moving);
      }
    } else if (lastScroll !== scroll) {
      sky.style.transform = "translateY(" + scroll * height * 0.26 + "px)";
      title.style.translate = -scroll * width * 0.09 + "px 0";
    }
    lastScroll = scroll;
    if (!mobile) {
      paintSea(middle, leap);
      return;
    }
    back.canvas.style.transform = `translate3d(${-drift(0.074)}px,0,0)`;
    front.canvas.style.transform = `translate3d(${-drift(0.106)}px,0,0)`;
    for (const { ctx, direction } of sprays) {
      const x = middle + size * (direction > 0 ? 0.325 : -0.39);
      const y = surface(x);
      const stretch = 0.94 + Math.sin(time * 3.6 + direction * 1.9) * 0.12 + leap * 0.21;
      ctx.canvas.style.transform = `translate3d(${x - 110 * unit}px,${y - 116 * unit}px,0) scaleY(${stretch})`;
    }
  }

  // On mobile these paths only change with geometry or palette. Scroll
  // frames translate the existing pixels instead of repainting both canvases.
  function paintSea(middle, leap) {
    back.clearRect(0, 0, span, height);
    front.clearRect(0, 0, span, height);
    layer(back, -1.05, palette[0], ink);
    ripples(back, -1.05, foam, 18, 2);
    layer(front, 0, palette[1], ink);
    ripples(front, 0, "#cdf4ff", 22, 2);
    for (const { ctx, direction } of sprays) {
      if (mobile) {
        ctx.clearRect(0, 0, 220 * unit, 142 * unit);
        splash(ctx, 110 * unit, 116 * unit, direction, 1);
      } else {
        const x = middle + size * (direction > 0 ? 0.325 : -0.39);
        splash(front, x, water(x), direction, (direction > 0 ? 1 : 0.8) + leap);
      }
    }
    layer(front, 1.15, palette[2], ink);
    ripples(front, 1.15, "#79baff", 19, 4);
    ripples(front, 1.15, "#4987fd", 14, 44);
  }

  function animate(now) {
    // Even on a 60 Hz display, adjacent WebKit timestamps can be 15 ms
    // apart. Dropping those callbacks produces a visible two-frame step.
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
    if (paused) render();
    else if (visible && !document.hidden) frame = requestAnimationFrame(animate);
  }

  const theme = document.getElementById("night");
  function setNight(enabled) {
    palette = enabled ? night : day;
    document.documentElement.classList.toggle("night", enabled);
    document.querySelector('meta[name="theme-color"]').content = enabled ? "#111e40" : "#fff9e9";
    theme.setAttribute("aria-pressed", enabled);
    theme.title = enabled ? "Sail by day" : "Sail at night";
    if (mobile) paintSea();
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
    if (e.pointerType === "touch" || paused) return;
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
  new IntersectionObserver(
    ([entry]) => {
      const onScreen = entry.intersectionRatio >= 0.001;
      if (visible === onScreen) return;
      visible = onScreen;
      sync();
    },
    { threshold: 0.001 },
  ).observe(hero);
  resize();
  sync();
})();
