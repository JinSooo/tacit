// A continuous beveled ribbon, with the recording etched into the broad face.
// Compute the moving frame along the spine once. Only the camera and light
// move at runtime. All coordinates are in units of the camera's square frame.
function windTape(surface = true) {
  const { PI, cos, sin, exp, max, min } = Math;
  const bell = (x, c, w) => exp(-.5 * ((x - c) / w) ** 2);
  const unit = ([x, y, z]) => { const d = Math.hypot(x, y, z); return [x/d, y/d, z/d]; };
  const sweep = (a, b, x, y) => a.map((v, i) => v * x + b[i] * y);
  function spine(s) {
    const t = -1.996 - s * 6.28;
    const curve = 1 + .013 * sin(3*PI*s-.3) - .25 * max(0, (s - .838) / .162) ** 2;
    const x = 3.25 * cos(t) * curve, y = 2.93 * sin(t) * curve;
    return [x * cos(.32) - y * sin(.32), x * sin(.32) + y * cos(.32),
      2.23 * s - .92 + .65 * sin(2 * t + .96) - .53 * sin(t)];
  }
  const vertices = [], indices = [], arc = [];
  const segments = 416, facets = 5, section = 4 * (facets + 1);
  for (let i = 0; i <= segments; i++) {
    const s = i / segments, c = spine(s);
    const half = (.583 + .186*cos(3*PI*s + 1.14) + .073*bell(s,.32,.148))
      * (.21 + .79 * max(0, sin(s*PI)) ** .56);
    arc.push({ x: c[0], y: c[1], z: c[2], half });
    if (!surface) continue;
    const [x, y, z] = unit(sweep(spine(s + .0001), spine(s - .0001), 1, -1));
    const r = Math.hypot(x, y);
    const up = [-y/r, x/r, 0], normal = [-z*x/r, -z*y/r, r];
    const tilt = .99 * cos(s*9.79 + 1.1) + .23 * sin(4*PI*s - .31) - .24;
    const u = sweep(up, normal, cos(tilt), sin(tilt));
    const v = sweep(normal, up, cos(tilt), -sin(tilt));
    const thickness = .108;
    const bevel = min(.05, half * .34);
    for (let corner = 0; corner < 4; corner++) {
      const side = corner === 0 || corner === 3 ? 1 : -1;
      const face = corner < 2 ? 1 : -1;
      for (let k = 0; k <= facets; k++) {
        const a = (corner + k/facets) * PI * .5;
        const p = side * (half - bevel) + bevel*cos(a);
        const q = face * (thickness - bevel) + bevel*sin(a);
        const offset = sweep(u, v, p, q);
        const n = unit(sweep(u, v, cos(a) + .08*p/half, sin(a) + .1*q/thickness));
        vertices.push(...sweep(c, offset, 1, 1), ...n, s, p/half, q/thickness, half);
      }
    }
    if (i > 0) for (let j = 0; j < section; j++) {
      const start = (i-1) * section;
      const a = start + j, b = start + (j+1)%section;
      indices.push(a,b,b+section,a,b+section,a+section);
    }
    if (i === 0 || i === segments) {
      const base = i * section;
      for (let j = 2; j < section; j++) indices.push(base, base+j-1, base+j);
    }
  }
  return { vertices: new Float32Array(vertices), indices: new Uint16Array(indices), arc };
}

const tapeVertex = `#version 300 es
layout(location=0) in vec3 pos;
layout(location=1) in vec3 norm;
layout(location=2) in vec4 surface;
uniform vec2 angle;
out vec3 N;
out vec3 P;
out vec4 stamp;
void main(){
  vec2 c=cos(angle), s=sin(angle);
  mat3 ry=mat3(c.x,0.,s.x, 0.,1.,0., -s.x,0.,c.x);
  mat3 rx=mat3(1.,0.,0., 0.,c.y,s.y, 0.,-s.y,c.y);
  N=rx*ry*norm;
  P=rx*ry*pos;
  stamp=surface;
  gl_Position=vec4(P.xy/4.31,-P.z/8.,1.);
}`;

const tapeFragment = `#version 300 es
precision highp float;
in vec3 N;
in vec3 P;
in vec4 stamp;
uniform float pos;
uniform float exposure;
uniform float flow;
uniform float wake;
out vec4 color;
float sat(float x){return clamp(x,0.,1.);}
float bell(float t,float c,float w){float f=(t-c)/w;return exp(-.5*f*f);}
float strip(float x,float w,float softness){return 1.-smoothstep(w,w+softness,abs(x));}
float wave(float t){
  return .032 + .63*bell(t,.102,.046) + .22*bell(t,.195,.026)
     + .52*bell(t,.302,.052) + .62*bell(t,.392,.026) + .8*bell(t,.506,.034)
     + .53*bell(t,.57,.027) + .43*bell(t,.68,.016) + .37*bell(t,.74,.048)
     + .6*bell(t,.853,.031) + .3*bell(t,.936,.042);
}
float etching(float u,float v,float h){
  const float samples=339.;
  float a=u*samples;
  float i=floor(a);
  float aa=clamp(fwidth(a)*.52,.015,.375);
  float feather=clamp(fwidth(v),.01,.24);
  float amp=wave((i+.5)/samples)*(.32+.64*fract(52.982*fract(i*.1673))+.11*cos(i*1.745));
  float bar=min(.72,.019+amp*(.81+.105*sin(6.2831853*(flow*2.-u*11.))+wake*.24*bell(u,pos,.073)));
  float bars=strip(fract(a)-.5,.144,aa)*strip(v,bar,feather);
  float ticks=strip(fract(a*.5)-.5,.05,aa*.52)*strip(abs(v)-.83,mod(i,10.)<2. ? .049 : .014,feather*.72);
  float edge=strip(abs(v)-.922,.004,feather*.65);
  return max(max(ticks*.83,edge*.84),bars)*smoothstep(.045,.23,h);
}
void main(){
  float u=stamp.x, v=stamp.y, h=stamp.w;
  vec3 n=normalize(N);
  vec3 eye=normalize(vec3(-P.xy*.033,1.));
  vec3 r=reflect(-eye,n);
  float facing=sat(dot(n,eye));
  float fresnel=pow(1.-facing,3.);
  float front=smoothstep(.83,.997,abs(stamp.z));
  // Opposing reflections run the actual length of the tape, from the
  // opening to the crown. Neither reflection crosses the text in the centre.
  float line=abs(u-.5)*2.+.1;
  float today=1.2*exposure;
  float day=smoothstep(line-.09,line+.09,today);
  float mirror=(.72*bell(line,today,.042)+.23*bell(line,today,.145))
    *smoothstep(0.,.09,exposure)*smoothstep(0.,.09,1.-exposure);
  float phase=u*6.283185;
  float impulse=bell(u,pos,.048);
  float s=dot(n,normalize(vec3(-.56,.84,.34)))*.5+.5;
  // Reflection of a studio with long rectangular lights and black flags.
  float a=r.x*.62+r.y*.34+r.z*.82;
  float sky=strip(a-.53,.018,.014);
  float high=strip(r.y*.81-r.x*.18-.76,.06,.18);
  float longLight=strip(r.y-r.x*.56-.13,.05,.028)*smoothstep(-.4,.8,r.x);
  float thin=strip(r.x*.88+r.y*.38+r.z*.08-.91,.048,.027);
  float studio=.65*sky+.79*high+longLight+.92*thin;
  float flag=strip(r.y*.6+r.x*.32-r.z*.33-.28,.042,.095);
  float bend=strip(r.x+.1*r.y-.1,.06,.09);
  float spec=studio*(.37+.63*fresnel)+bend*.23;
  float falloff=.54+.46*cos(phase*2.+v*.32-.71);
  float heat=.62+.27*sin(phase*3.+1.3)+.18*impulse;
  float specular=strip(1.-abs(v),.006,.011);
  float edge=smoothstep(.62,.955,abs(v));
  float bevel=strip(1.-abs(v),.085,.008);
  float frost=.61+.24*r.z+.25*sin(phase*2.-.7)+.15*r.x;
  float tintBase=mix(.12,.91,day);
  float g=mix(.14,.81,frost);
  float shine=mix(g,tintBase,.55)+studio*.27+.18*specular
    -.2*flag-.1*bend+.12*cos(phase*5.+abs(v)*9.)-.13*bevel;
  vec3 glass=vec3(shine)*vec3(.97,.994,1.02);
  vec3 hot=mix(vec3(.96,.058,.106),vec3(1.,.485,.051),sat(s*.52+heat*.43+.21*sin(phase*3.+v*1.4+.9)-.18*(1.-day)));
  float edgeHot=strip(abs(v)-.79,.01,.042);
  vec3 data=mix(vec3(.71,.012,.082),hot,sat(.46+falloff*.64+.28*s+.13*edgeHot));
  data*=1.-.04*edge-.22*flag;
  data+=vec3(.043,.025,.05)*sin(u*49.+v*3.3);
  vec3 base=mix(glass,data,sat((1.-smoothstep(.916,.997,abs(v)))*front*.88+.12));
  float pass=smoothstep(.07,.135,u)*smoothstep(.058,.124,1.-u);
  base=mix(base,glass,.975*(1.-pass));
  base=mix(base,base*vec3(.91,.79,1.12),(.22+.64*(1.-bell(u,pos,.087)))*(1.-day)*pass);
  float signal=etching(u,v,h);
  float black=1.-smoothstep(.18,.41,shine);
  vec3 text=mix(vec3(.51,.55,.61),vec3(.96,.97,.985),max(black,1.-day));
  text=mix(text,vec3(1.,.952,.818),pass);
  base=mix(base,text,signal*front*(.43+.45*pass));
  base=mix(base,vec3(1.,.995,.976),sat(spec*1.11+fresnel*(.4+.2*day)));
  base=mix(base,vec3(1.,.17,.01),edgeHot*.09*front);
  float edgeHighlight=strip(abs(v)-.88,.008,.024);
  base=mix(base,vec3(1.),edgeHighlight*.68);
  base+=vec3(.82,.205,.017)*bell(u,pos,.032)*(1.-pass);
  base+=vec3(.27,.125,.077)*bell(u,flow,.038);
  base=mix(base,vec3(1.,.935,.82),mirror*.82);
  // A double track around each chapter head and the bright read line.
  float d=min(min(abs(u-.085),abs(u-.274)),min(abs(u-.482),min(abs(u-.665),abs(u-.875))));
  float dots=strip(d,.0016,.00076)*strip(abs(v)-.716,.05,.026);
  base=mix(base,vec3(.96,.96,1.),dots);
  float band=strip(u-pos,.006,.0017)-strip(u-pos,.0048,.00093);
  base=mix(base,vec3(1.,.96,.9),band*.62);
  float location=strip(u-pos,.00068+wake*.00042,.00059);
  base=mix(base,mix(vec3(1.,.21,.01),vec3(1.,1.,.99),pass),location);
  color=vec4(base,1.);
}`;

// A single canvas per page. Unsupported GPUs and context loss leave the
// matched still in place. The five HTML time buttons work independently.
function prepareReel(gl, mesh) {
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, tapeVertex], [gl.FRAGMENT_SHADER, tapeFragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return;
  }
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
  for (let i = 0; i < 3; i++) {
    gl.enableVertexAttribArray(i);
    gl.vertexAttribPointer(i, i === 2 ? 4 : 3, gl.FLOAT, false, 40, 12 * i);
  }
  const uniform = name => gl.getUniformLocation(program, name);
  const angle = uniform("angle"), pos = uniform("pos"), exposure = uniform("exposure");
  const glow = uniform("flow"), wake = uniform("wake");
  gl.enable(gl.DEPTH_TEST);
  return (x, y, progress, light, time, pulse) => {
    gl.uniform2f(angle, x, y);
    gl.uniform1f(pos, progress);
    gl.uniform1f(exposure, light);
    gl.uniform1f(glow, time);
    gl.uniform1f(wake, pulse);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.drawElements(gl.TRIANGLES, mesh.indices.length, gl.UNSIGNED_SHORT, 0);
  };
}

// The hit target follows the projected spine at the current camera angle.
// Expand small sections to a fingertip, including the two narrow ends.
function pickPoint(arc, x, y, width, yaw, pitch, dragging) {
  const cs = Math.cos(yaw), sn = Math.sin(yaw), c = Math.cos(pitch), s = Math.sin(pitch);
  const dx = 8.62 * (x / width - .5), dy = 8.62 * (.5 - y / width);
  let best = Infinity, nearest;
  for (let i = 0; i < arc.length; i += 2) {
    const p = arc[i];
    const a = dx - (p.x * cs - p.z * sn);
    const b = dy - (p.y * c - s * (p.x * sn + p.z * cs));
    const range = Math.max(p.half + .16, 22 * 8.62 / width);
    const d = a * a + b * b;
    if (d < best && (dragging || d < range * range)) {
      nearest = i / (arc.length - 1);
      best = d;
    }
  }
  return nearest;
}

function mountReel(root) {
  const canvas = root.querySelector("canvas");
  const stage = root.closest(".stage");
  const lowMotion = matchMedia("(prefers-reduced-motion: reduce), (forced-colors: active)");
  const gl = canvas.getContext("webgl2", { antialias: true, failIfMajorPerformanceCaveat: true });
  const mesh = windTape(!!gl);
  let paint = gl && prepareReel(gl, mesh);

  const points = [.085, .274, .482, .665, .875];
  const buttons = [...stage.querySelectorAll(".thread")];
  const index = () => buttons.findIndex(button => button.getAttribute("aria-pressed") === "true");
  const isDay = () => document.documentElement.dataset.theme !== "dark";
  let yaw = 0, pitch = .03, leanX = 0, leanY = 0, time = 0, light = Number(isDay());
  let aim = points[index()], position = aim, pulse = 0;
  let frame, last, drag, visible = false;
  const still = () => !paint || lowMotion.matches || stage.hasAttribute("data-all");
  function draw() {
    if (paint) return paint(yaw, pitch, position, light, (time % 9) / 6 - .25, pulse);
    // The stills use a fixed camera. Project the same spine under the pointer
    // so even a software-only browser can scrub to any of the five quotes.
    const p = mesh.arc[Math.round(position * (mesh.arc.length - 1))];
    root.style.setProperty("--head-x", (50 + 100 * p.x / 8.62) + "%");
    root.style.setProperty("--head-y", (50 - 100 * (p.y * Math.cos(pitch) - p.z * Math.sin(pitch)) / 8.62) + "%");
  }
  function animate(stamp) {
    const dt = Math.max(0, Math.min((stamp - last) / 1000, .05));
    last = stamp;
    time += dt;
    pulse *= Math.exp(-dt * 7);
    const follow = 1 - Math.exp(-dt * 7);
    yaw += (leanX + .078 * Math.sin(time * .59) - yaw) * follow;
    pitch += (leanY + .075 * Math.cos(time * .45) - pitch) * follow;
    position += (aim - position) * (1 - Math.exp(-dt * (drag != null ? 28 : 17)));
    light += Math.max(-dt * 2.25, Math.min(dt * 2.25, Number(isDay()) - light));
    draw();
    frame = requestAnimationFrame(animate);
  }
  function schedule() {
    cancelAnimationFrame(frame);
    if (!paint || document.hidden || !visible) return;
    if (still()) {
      position = aim;
      light = Number(isDay());
      pulse = 0;
      draw();
      return;
    }
    last = performance.now();
    frame = requestAnimationFrame(animate);
  }
  function fit() {
    const side = Math.min(1792, Math.round(root.clientWidth * devicePixelRatio));
    if (!paint) {
      yaw = 0;
      pitch = .03;
      position = aim;
      draw();
      delete root.dataset.live;
      root.dataset.still = "";
      return;
    }
    if (!side) return;
    delete root.dataset.still;
    if (canvas.width !== side) canvas.width = canvas.height = side;
    gl.viewport(0, 0, side, side);
    draw();
    root.dataset.live = "";
  }
  canvas.addEventListener("webglcontextlost", event => {
    event.preventDefault();
    paint = null;
    fit();
    schedule();
  });
  canvas.addEventListener("webglcontextrestored", () => {
    paint = prepareReel(gl, mesh);
    light = Number(isDay());
    fit();
    schedule();
  });
  stage.addEventListener("tacit-position", ({ detail }) => {
    if (drag == null) aim = points[detail.index];
    if (still() || detail.instant) {
      position = aim;
      pulse = 0;
      draw();
    } else pulse = 1;
  });
  document.addEventListener("tacit-theme-change", () => {
    if (!visible || still() || document.documentElement.dataset.turn !== "mirror") {
      light = Number(isDay());
      draw();
    }
  });

  function pick(event) {
    const box = root.getBoundingClientRect();
    const dx = event.clientX - box.left, dy = event.clientY - box.top;
    leanX = (.5 - dx / box.width) * .25;
    leanY = (dy / box.height - .5) * .24;
    return pickPoint(mesh.arc, dx, dy, box.width, yaw, pitch, drag != null);
  }
  function seek(fraction) {
    aim = fraction;
    const target = points.reduce((best, p, i) =>
      Math.abs(p - aim) < Math.abs(points[best] - aim) ? i : best, 0);
    if (index() !== target) stage.dispatchEvent(new CustomEvent("tacit-seek", { detail: target }));
    else if (still()) { position = aim; draw(); }
  }
  canvas.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !event.isPrimary || stage.hasAttribute("data-all")) return;
    const point = pick(event);
    if (point == null) return;
    drag = event.pointerId;
    canvas.setPointerCapture(drag);
    root.dataset.dragging = "";
    seek(point);
  });
  canvas.addEventListener("pointermove", event => {
    if (!event.isPrimary || stage.hasAttribute("data-all")) return;
    const point = pick(event);
    if (drag === event.pointerId && point != null) seek(point);
    else root.toggleAttribute("data-grab", point != null);
  });
  canvas.addEventListener("lostpointercapture", event => {
    if (event.pointerId !== drag) return;
    delete root.dataset.dragging;
    drag = null;
    aim = points[index()];
    if (still()) { position = aim; draw(); }
  });
  canvas.addEventListener("pointerleave", () => { leanX = leanY = 0; });
  document.addEventListener("visibilitychange", schedule);
  lowMotion.addEventListener("change", schedule);
  new MutationObserver(schedule).observe(stage, { attributes: true, attributeFilter: ["data-all"] });
  new ResizeObserver(fit).observe(root);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    schedule();
  }).observe(root);
  fit();
}
const reel = document.querySelector(".reel");
if (reel) mountReel(reel);
