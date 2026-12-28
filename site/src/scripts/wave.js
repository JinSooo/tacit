const clamp = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
function createWave(wave) {
  // Contour guides. Values are relative positions and signed distances from the voice's centerline.
  // prettier-ignore
  const rails = [
    [[-.06,-.02],[.015,.042],[.055,.024],[.119,.142],[.184,.022],[.232,-.028],[.268,.104],[.328,.017],[.385,.236],[.447,.052],[.508,.331],[.623,.87],[.701,.63],[.827,1.05],[.905,.7],[.946,.233],[.981,.128],[1.044,.52]],
    [[-.04,.07],[.032,-.017],[.098,.066],[.173,-.024],[.23,.238],[.293,.041],[.344,-.117],[.419,-.045],[.464,.153],[.524,.45],[.598,.175],[.66,-.039],[.747,.071],[.809,.574],[.846,.056],[.916,-.105],[1.03,-.59]],
    [[-.04,.006],[.042,-.063],[.089,.011],[.135,-.094],[.207,.022],[.257,.057],[.335,-.288],[.399,-.167],[.464,-.025],[.552,-.476],[.605,-.256],[.686,-.177],[.798,-.91],[.858,-.587],[.932,-.011],[.978,-.103],[1.04,.124]],
    [[-.055,.09],[.023,-.05],[.09,-.123],[.158,.03],[.21,.048],[.262,-.013],[.305,.025],[.358,.274],[.421,.087],[.457,-.046],[.505,.036],[.575,.33],[.641,-.025],[.684,.041],[.755,.15],[.82,.651],[.867,.49],[.956,.013],[1.04,.81]],
    [[-.05,-.005],[.031,.012],[.076,-.012],[.151,.026],[.212,.003],[.26,-.044],[.33,.087],[.407,-.067],[.466,-.008],[.548,-.258],[.599,-.1],[.657,.018],[.725,-.142],[.789,-.61],[.863,.124],[.945,-.006],[1.033,-.31]],
    [[-.031,.067],[.05,-.025],[.09,.026],[.167,.002],[.25,.157],[.297,.03],[.371,-.162],[.44,.021],[.524,.394],[.58,.018],[.643,-.046],[.693,.027],[.771,.473],[.833,.786],[.931,.122],[1.017,-.191]]
  ];
  // Precompute a smooth path through each rail. The strands interpolate between these contours.
  function rail(p, x) {
    let i = 0;
    while (i < p.length - 2 && p[i + 1][0] < x) i++;
    const a = p[Math.max(0, i - 1)],
      b = p[i],
      c = p[i + 1],
      d = p[Math.min(p.length - 1, i + 2)];
    const w = c[0] - b[0],
      f = clamp((x - b[0]) / w);
    const m = ((c[1] - a[1]) / (c[0] - a[0])) * w,
      n = ((d[1] - b[1]) / (d[0] - b[0])) * w;
    return b[1] + (c[1] - b[1]) * (3 - 2 * f) * f * f + (m * (1 - f) - n * f) * f * (1 - f);
  }
  const N = 312; // A whole number of line segments at each drawing stride.
  // Freeze the original folds in place. Sliding the sample coordinates even
  // slightly back and forth makes the crests appear to swim upstream.
  const samples = rails.map((r, j) => Float32Array.from({ length: N + 1 }, (_, i) => {
    const x = i / N;
    const offset = .012 * Math.sin(9 * x) - .006 * Math.sin(19 * x) + .008 * Math.sin(11 * x + j * 1.73);
    return rail(r, x + Math.sin(Math.PI * x) * offset);
  }));
  const shifted = rails.map(() => new Float32Array(N + 1));
  const pack = [
    // Two guide rails, weave rail, density, weight, curvature.
    [0, 1, 3, 21, 0.8, 0.38],
    [2, 4, 0, 18, 0.78, -0.35],
    [5, 2, 1, 17, 0.79, 0.55],
    [3, 4, 5, 18, 0.94, 0.78],
    [1, 4, 3, 9, 0.7, -0.72],
  ];
  const rowX = new Float32Array(N + 1),
    rowY = new Float32Array(N + 1);
  const ctx = wave.getContext("2d");
  let w, h;
  function resize(height) {
    const rect = wave.getBoundingClientRect();
    w = rect.width;
    h = height || rect.height;
    if (!w || !h) return;
    const scale = clamp(devicePixelRatio, 1.5, 2);
    wave.width = Math.round(w * scale);
    wave.height = Math.round(rect.height * scale);
    ctx?.setTransform(wave.width / w, 0, 0, wave.height / rect.height, 0, 0);
  }

  function draw(t, knots, selected) {
    if (!ctx || !w || !h) return;
    const root = document.documentElement;
    const night = root.dataset.turn === "mirror"
      ? parseFloat(getComputedStyle(root).getPropertyValue("--dusk")) > 55.5
      : root.dataset.theme === "dark";
    const ink = night
      ? ["255,94,45", "223,56,12", "255,145,68", "255,105,46", "254,192,121"]
      : ["251,68,4", "225,57,5", "246,91,16", "251,75,28", "233,58,10"];
    const baseline = h * .51, half = h * .436;
    const stride = w <= 580 ? 3 : w <= 950 ? 2 : 1;
    const number = w < 550 ? .6 : w < 950 ? .82 : 1;
    const weight = clamp(w / 1440, .57, 1.15);
    ctx.clearRect(0, 0, w, wave.height);

    // Keep the original silhouette fixed. Every ripple and ink accent travels
    // in the same direction, independently of the currently displayed record.
    const front = (t * .16) % 1.6 - .3;
    let crest = 0;
    for (let i = 0; i <= N; i += stride) {
      const x = i / N, q = x * x * (3 - 2 * x);
      const flow = x - .123 * t;
      const swell = Math.exp(-(((x - front) / .13) ** 2));
      const amp = half * (.955 + (.032 + .082 * q) * Math.sin(15 * flow) + .115 * swell);
      for (let j = 0; j < samples.length; j++) {
        const drift = (.014 + q * .029) * Math.sin(31 * (x - .105 * t) + 2.399 * j);
        shifted[j][i] = (samples[j][i] + drift) * amp;
      }
      rowX[i] = x * w;
      rowY[i] = baseline + h * .013 * (.7 * Math.sin(21 * flow) + .47 * Math.sin(39 * (x - .09 * t)));
      for (const line of shifted) crest = Math.max(crest, Math.abs(rowY[i] - baseline - line[i]));
    }
    // Preserve the lower folds without clipping the highest crest on a swell.
    const threshold = h * .382, shoulder = h * .082;
    const gain = crest < threshold ? 1 : (threshold + shoulder * Math.tanh((crest - threshold) / shoulder)) / crest;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    for (let k = 0; k < pack.length; k++) {
      const [a, b, c, density, tint, twist] = pack[k];
      const n = Math.round(density * number);
      const knot = knots?.[k];
      const strand = knot && Math.round(knot.strand * (n - 1));
      const center = (t * .16 + 1.6 * k / pack.length) % 1.6 - .3;
      const trace = ctx.createLinearGradient((center - .15) * w, 0, (center + .018) * w, 0);
      trace.addColorStop(0, "transparent");
      trace.addColorStop(.89, night ? "#ffdcab" : "#a53000");
      trace.addColorStop(1, "transparent");
      for (let j = 0; j < n; j++) {
        const p = j / (n - 1), f = p * (1 + .33 * (1 - p));
        const bend = 4 * f * (1 - f) * (.16 * twist + .037 * Math.sin(k + f * 3.4));
        const tone = (.57 - .18 * f + .06 * Math.sin(j * .67 + k)) * tint;
        const marked = j === strand;
        const lit = marked && knot === selected;
        ctx.strokeStyle = "rgb(" + ink[k] + ")";
        ctx.globalAlpha = lit ? .82 : tone * (night ? 1.1 : 1);
        ctx.lineWidth = lit ? 1.16 : weight * (k === 4 ? .76 : 1);
        ctx.beginPath();
        let previousY;
        for (let i = 0; i <= N; i += stride) {
          const v = rowY[i] - shifted[a][i] * (1 - f) - shifted[b][i] * f - shifted[c][i] * bend;
          const y = baseline + (v - baseline) * gain;
          if (i === 0) ctx.moveTo(0, y);
          else ctx.lineTo(rowX[i], y);
          // Attach each record to the actual segment under its time, at every density.
          if (marked && i && knot.at * N > i - stride && knot.at * N <= i) {
            const left = rowX[i - stride];
            knot.x = knot.at * w;
            knot.y = previousY + (knot.x - left) * (y - previousY) / (rowX[i] - left);
          }
          previousY = y;
        }
        ctx.stroke();
        // Follow one real strand with a short, trailing accent. The reset
        // happens beyond the canvas edges, never across the drawing.
        if (j === Math.floor(n * .38)) {
          ctx.strokeStyle = trace;
          ctx.globalAlpha = .94;
          ctx.lineWidth = Math.max(1.35, weight * 1.95);
          ctx.stroke();
        }
      }
    }
    ctx.globalAlpha = 1;
  }
  return { resize, draw };
}

// Pick one record from each consecutive pair for a pass, its neighbour for
// the next. Both passes move forward in time and together cover the whole day.
function nextMemory(items, remaining, last) {
  do {
    if (!remaining.length) {
      const passes = [[], []];
      for (let i = 0; i < items.length; i += 2) {
        const first = Math.floor(Math.random() * 2);
        passes[first].push(items[i]);
        if (items[i + 1]) passes[1 - first].push(items[i + 1]);
      }
      remaining.push(...passes[0], ...passes[1]);
    }
    const next = remaining.shift();
    if (next !== last) return next;
  } while (items.length > 1);
  return last;
}

function mountMemories(stage, silk) {
  const still = stage.hasAttribute("data-still");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const list = stage.querySelector(".memories");
  const all = stage.querySelector(".all-lines");
  const buttons = [...list.querySelectorAll(".thread")];
  const rail = stage.querySelector(".wave");
  const answers = stage.querySelectorAll("[data-answer]");
  const trial = stage.querySelector(".try-search");
  const mobileTrial = document.querySelector("[data-mobile-try]");
  const knots = buttons.map((button, i) => {
    const time = button.nextElementSibling.querySelector("time");
    button.dataset.time = time.dateTime.slice(11);
    const stamp = document.createElement("span");
    stamp.setAttribute("aria-hidden", "true");
    const pictogram = button.nextElementSibling.querySelector(".source svg").cloneNode(true);
    stamp.append(pictogram, button.dataset.time);
    button.append(stamp);
    return { strand: [.62, .38, .48, .64, .5][i] };
  });
  const remaining = [];
  let active = buttons.find(button => button.getAttribute("aria-pressed") === "true");
  const interval = 1000 / 60;
  let hovering = false, visible = false, previous, due, frame, phase = 0, elapsed = 0, railHeight = 0;

  function paint() {
    silk.draw(phase, knots, knots[buttons.indexOf(active)]);
    buttons.forEach((button, i) => {
      const knot = knots[i];
      const offset = Math.round(8 * ((knot.y ?? railHeight / 2) - railHeight / 2)) / 8;
      if (offset === knot.offset) return;
      knot.offset = offset;
      button.style.setProperty("--offset", offset + "px");
    });
  }
  function resize() {
    const width = rail.clientWidth;
    stage.style.setProperty("--ruler-y", rail.parentElement.offsetTop + rail.offsetTop + "px");
    if (!width) return;
    // Keep the targets stable even as the waveform moves.
    railHeight = rail.clientHeight;
    const edge = Math.max(Math.min(41, width * .102), width * .06);
    const fractions = width < 560 ? [0, .25, .5, .75, 1] : [0, .2, .49, .74, 1];
    knots.forEach((knot, i) => {
      const x = edge + fractions[i] * (width - 2 * edge);
      knot.at = x / width;
      buttons[i].style.transform = "translateX(" + x + "px)";
    });
    silk.resize();
    paint();
  }
  function show(button, instant = false) {
    stage.toggleAttribute("data-direct", instant);
    active = button;
    elapsed = 0;
    if (trial.dataset.query !== active.dataset.word) {
      trial.dataset.query = active.dataset.word;
      for (const action of [trial, mobileTrial]) {
        action.querySelector("span").textContent = trial.dataset.label.replace("{word}", active.dataset.word);
      }
    }
    for (const other of buttons) {
      other.setAttribute("aria-pressed", String(other === active));
      other.tabIndex = other === active ? 0 : -1;
    }
    for (const answer of answers) {
      const hidden = answer.dataset.answer !== (active.dataset.topic || "model");
      answer.setAttribute("aria-hidden", String(hidden));
    }
    stage.dispatchEvent(new CustomEvent("tacit-position", {
      detail: { index: buttons.indexOf(active), instant }
    }));
    paint();
  }
  function animate(stamp) {
    // Keep fractional frame deadlines on both standard and high refresh displays.
    if (previous === undefined) {
      previous = stamp;
      due = stamp + interval;
    } else if (stamp + 1 >= due) {
      const step = Math.min(stamp - previous, 85);
      previous = stamp;
      due += interval;
      if (due <= stamp + 1) due = stamp + interval;
      phase += step / 1000;
      if (!hovering && !mobileTrial.matches(":hover,:focus") && !stage.querySelector(':focus-visible, [data-dragging]')) {
        elapsed += step;
      }
      if (elapsed > 7000) show(nextMemory(buttons, remaining, active));
      else paint();
    }
    frame = requestAnimationFrame(animate);
  }
  function schedule() {
    cancelAnimationFrame(frame);
    previous = undefined;
    if (!stage.hasAttribute("data-all") && !reduce.matches && !document.hidden && visible) frame = requestAnimationFrame(animate);
  }
  resize();
  show(active);
  new ResizeObserver(resize).observe(stage);
  document.addEventListener("tacit-theme-change", paint);
  document.documentElement.addEventListener("transitionend", event => {
    if (event.propertyName === "--dusk") paint();
  });
  if (still) return;

  // A static reading of the complete day uses the same quotes and source links.
  // It stays still even after the reader moves focus elsewhere.
  const lines = document.createElement("ol");
  lines.className = "all-quotes";
  lines.id = "all-quotes";
  lines.hidden = true;
  // A second list lets the selected excerpt stay in its dial while the reader
  // follows all five moments. Copy only links and text, never their IDs.
  for (const button of buttons) {
    const source = button.nextElementSibling;
    const row = document.createElement("li");
    const link = document.createElement("a");
    link.href = source.querySelector(".source").getAttribute("href");
    const origin = document.createElement("span");
    origin.append(source.querySelector(".origin").firstChild.textContent, "  ", button.dataset.time);
    link.append(origin, source.querySelector("blockquote").textContent);
    row.append(link);
    lines.append(row);
  }
  all.after(lines);
  all.setAttribute("aria-controls", lines.id);
  const expand = all.dataset.show.replace("{n}", buttons.length);
  all.textContent = expand;
  all.hidden = false;
  let beforeReading;
  all.addEventListener("click", event => {
    const reading = stage.toggleAttribute("data-all");
    stage.toggleAttribute("data-unfold", reading && event.detail > 0);
    all.setAttribute("aria-expanded", String(reading));
    all.textContent = reading ? all.dataset.hide : expand;
    lines.hidden = !reading;
    // The last control often sits on the fold. Reveal the quotes and keep
    // the collapse button in reach, even if the list is taller than a phone.
    if (reading) {
      beforeReading = window.scrollY;
      const limit = all.getBoundingClientRect().top - document.getElementById("nav").offsetHeight - 16;
      const overflow = lines.getBoundingClientRect().top + lines.offsetHeight + 24 - innerHeight;
      if (overflow > 0 && limit > 0) window.scrollBy({ top: Math.min(limit, overflow) });
    } else if (beforeReading !== undefined) {
      window.scrollTo({ top: beforeReading });
    }
    elapsed = 0;
    schedule();
  });
  lines.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      all.click();
      all.focus();
    }
  });
  stage.addEventListener("tacit-seek", event => {
    const target = buttons[event.detail];
    if (target && !stage.hasAttribute("data-all")) show(target);
  });
  // Give an explicitly chosen quote a full reading interval. A tap must not
  // halt the waves or strand the next quote behind a playback control.
  buttons.forEach((button, index) => {
    button.disabled = false;
    button.addEventListener("click", event => show(button, !event.detail));
    button.addEventListener("keydown", event => {
      const next = {
        ArrowLeft: (index + buttons.length - 1) % buttons.length,
        ArrowRight: (index + 1) % buttons.length, Home: 0, End: buttons.length - 1,
      }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      show(buttons[next], true);
      buttons[next].focus({ preventScroll: true });
    });
  });
  // The space between marks is a touch target too.
  function nearest(event) {
    const rect = rail.getBoundingClientRect();
    const x = event.clientX - rect.left, y = event.clientY - rect.top;
    const mark = event.target.closest(".thread");
    if (mark) return mark;
    if (x < 0 || x > rect.width || y < 0 || y > railHeight + 9) return null;
    const distances = knots.map(knot => Math.abs(knot.at * rect.width - x));
    return buttons[distances.indexOf(Math.min(...distances))];
  }
  stage.addEventListener("pointermove", e => {
    if (e.pointerType !== "mouse" || e.buttons) return;
    const button = nearest(e);
    hovering = !!button || !!e.target.closest(".readout, .reel, .exchange");
    if (button && button !== active && !stage.hasAttribute("data-all") && !stage.querySelector(":focus-visible")) show(button);
  });
  stage.addEventListener("pointerleave", () => { hovering = false; });
  stage.addEventListener("click", e => {
    if (e.target.closest("a, button")) return;
    const button = nearest(e);
    if (button) show(button);
  });
  document.addEventListener("visibilitychange", schedule);
  reduce.addEventListener("change", schedule);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    schedule();
  }).observe(stage);
  requestAnimationFrame(() => stage.dataset.ready = "");
}

const wave = document.querySelector("canvas.wave");
if (wave) {
  const silk = createWave(wave);
  const stage = wave.closest(".stage");
  if (stage) mountMemories(stage, silk);
  else {
    const paint = () => silk.draw(0);
    new ResizeObserver(() => { silk.resize(); paint(); }).observe(wave);
    document.addEventListener("tacit-theme-change", paint);
  }
}
