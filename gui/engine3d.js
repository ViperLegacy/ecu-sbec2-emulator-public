// Animated line-art V10 (WebGL2, no libraries): outlined solids inside a see-through block.
//
// The motion is exact slider-crank geometry for the published Viper numbers: 4.00 x 3.88 in, 90 degree block, five
// crankpins 72 degrees apart shared by facing cylinders, so the firing gaps come out 54 / 90. Outer shapes (heads,
// covers, intake, headers) are drawn to look right, not measured.
//
// Units are inches. +x = front of the engine, +y = up, +z = right side of the car. Odd cylinders are the left bank.
// Seen from the front the crank turns clockwise.

import { FIRING } from './sound/engine_sound.js';

const STROKE_R = 1.94, ROD = 6.21, DECK = 9.75, PIN_TO_CROWN = 1.5, SPACING = 4.84;
const DEG = Math.PI / 180, S45 = Math.SQRT1_2;
const pairX = (k) => (2 - k) * SPACING;                                        // k = 0 (cylinders 1/2) .. 4 (9/10)

export const CYL = Array.from({ length: 10 }, (_, i) => {
  const no = i + 1, left = no % 2 === 1, pair = i >> 1;
  return { no, side: left ? -1 : 1, pair, fire: FIRING.find((f) => f.cyl === no).deg, x: pairX(pair) + (left ? 0.46 : -0.46) };
});
/** Crankpin direction for pair k at crank angle `theta` (0 = cylinder 1 firing): 0 = up, growing towards the left bank. */
export const pinAngle = (k, theta) => 45 + theta - CYL[2 * k].fire;
/** Wrist pin distance from the crank centre along the bank axis. */
export function pistonPin(c, theta) {
  const a = (pinAngle(c.pair, theta) - (c.side < 0 ? 45 : -45)) * DEG;
  return STROKE_R * Math.cos(a) + Math.sqrt(ROD * ROD - (STROKE_R * Math.sin(a)) ** 2);
}

// ---- small linear algebra (column-major 4x4) ------------------------------------------------------------------------
const mul = (a, b) => { const o = new Float32Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s; } return o; };
const basis = (x, y, z, t) => new Float32Array([x[0], x[1], x[2], 0, y[0], y[1], y[2], 0, z[0], z[1], z[2], 0, t[0], t[1], t[2], 1]);
const IDENT = basis([1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, 0]);
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], add3 = (a, b, k = 1) => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

// ---- geometry -----------------------------------------------------------------------------------------------------------
class Geo {
  constructor() { this.p = []; this.n = []; this.h = []; this.i = []; this.e = []; }
  v(p, n, hull = 1) { this.p.push(...p); this.n.push(...n); this.h.push(hull); return this.h.length - 1; }
  tri(a, b, c) { this.i.push(a, b, c); }
  edge(a, b) { this.e.push(...a, ...b); }
  /** Round bar from a to b; radii may differ. caps: 0 none, 1 both. Rings are drawn as edges at both ends. */
  cyl(a, b, ra, rb = ra, seg = 28, { caps = true, rings = true } = {}) {
    const d = norm(sub(b, a)), u = norm(cross(d, Math.abs(d[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0])), w = cross(d, u);
    const at = (c, r, t) => add3(add3(c, u, r * Math.cos(t)), w, r * Math.sin(t));
    const base = this.h.length;
    for (let k = 0; k <= seg; k++) { const t = k / seg * 2 * Math.PI, n = norm(add3(add3([0, 0, 0], u, Math.cos(t)), w, Math.sin(t))); this.v(at(a, ra, t), n); this.v(at(b, rb, t), n); }
    for (let k = 0; k < seg; k++) { const q = base + 2 * k; this.tri(q, q + 2, q + 1); this.tri(q + 1, q + 2, q + 3); }
    for (const [c, r, n, on] of [[a, ra, [-d[0], -d[1], -d[2]], caps], [b, rb, d, caps]]) {
      if (on) { const m = this.v(c, n, 0); let prev = -1; for (let k = 0; k <= seg; k++) { const q = this.v(at(c, r, k / seg * 2 * Math.PI), n, 0); if (k) { if (n === d) this.tri(m, prev, q); else this.tri(m, q, prev); } prev = q; } }
      if (rings) for (let k = 0; k < seg; k++) this.edge(at(c, r, k / seg * 2 * Math.PI), at(c, r, (k + 1) / seg * 2 * Math.PI));
    }
    return this;
  }
  /** Polygon in the y-z plane (star-shaped about its middle) extruded from x0 to x1. */
  prism(poly, x0, x1, { long = true } = {}) {
    let area = 0; poly.forEach(([y, z], k) => { const [y2, z2] = poly[(k + 1) % poly.length]; area += y * z2 - y2 * z; });
    if (area < 0) poly = poly.slice().reverse();                                  // counter-clockwise seen from +x
    const mid = [poly.reduce((s, p) => s + p[0], 0) / poly.length, poly.reduce((s, p) => s + p[1], 0) / poly.length];
    for (const [x, n] of [[x0, [-1, 0, 0]], [x1, [1, 0, 0]]]) {
      const m = this.v([x, ...mid], n, 0), r = poly.map((p) => this.v([x, ...p], n, 0));
      r.forEach((q, k) => { const q2 = r[(k + 1) % r.length]; if (n[0] > 0) this.tri(m, q, q2); else this.tri(m, q2, q); });
    }
    poly.forEach(([y, z], k) => {
      const [y2, z2] = poly[(k + 1) % poly.length], n = norm([0, z2 - z, -(y2 - y)]);
      const a = this.v([x0, y, z], n, 0), b = this.v([x1, y, z], n, 0), c = this.v([x0, y2, z2], n, 0), d = this.v([x1, y2, z2], n, 0);
      this.tri(a, c, b); this.tri(b, c, d);
      if (long) this.edge([x0, y, z], [x1, y, z]);
      this.edge([x0, y, z], [x0, y2, z2]); this.edge([x1, y, z], [x1, y2, z2]);
    });
    return this;
  }
  /** Smooth tube through the control points (Catmull-Rom). */
  tube(pts, r, { steps = 7, seg = 14 } = {}) {
    const path = [], P = [pts[0], ...pts, pts[pts.length - 1]];
    for (let k = 1; k < P.length - 2; k++) for (let s = 0; s < steps || (k === P.length - 3 && s === steps); s++) {
      const t = s / steps, a = P[k - 1], b = P[k], c = P[k + 1], d = P[k + 2];
      path.push([0, 1, 2].map((j) => 0.5 * (2 * b[j] + (c[j] - a[j]) * t + (2 * a[j] - 5 * b[j] + 4 * c[j] - d[j]) * t * t + (3 * b[j] - a[j] - 3 * c[j] + d[j]) * t ** 3)));
    }
    let u = null, prevRow = 0;
    path.forEach((c, k) => {
      const d = norm(sub(path[Math.min(k + 1, path.length - 1)], path[Math.max(k - 1, 0)]));
      u = u ? norm(add3(u, d, -dot(u, d))) : norm(cross(d, Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]));
      const w = cross(d, u), ring = [], row = this.h.length;
      for (let q = 0; q <= seg; q++) { const t = q / seg * 2 * Math.PI, n = add3(add3([0, 0, 0], u, Math.cos(t)), w, Math.sin(t)), p = add3(c, n, r); this.v(p, n); ring.push(p); }
      if (k) for (let q = 0; q < seg; q++) { const a = prevRow + q, b = row + q; this.tri(a, a + 1, b); this.tri(b, a + 1, b + 1); }
      if (k === 0 || k === path.length - 1) {                                     // closed, ringed ends
        const n = k ? d : [-d[0], -d[1], -d[2]], m = this.v(c, n, 0), r0 = ring.map((p) => this.v(p, n, 0));
        for (let q = 0; q < seg; q++) { if (k) this.tri(m, r0[q], r0[q + 1]); else this.tri(m, r0[q + 1], r0[q]); this.edge(ring[q], ring[q + 1]); }
      }
      prevRow = row;
    });
    return this;
  }
}

const OUT = [-S45, S45], AX = [S45, S45];                                        // bank frame in (y, |z|): outward, along the bore
const bankPt = (side, along, out) => [along * AX[0] + out * OUT[0], side * (along * AX[1] + out * OUT[1])];

function buildParts() {
  const parts = [];                                                               // static ones carry no `at`
  const put = (g, style, extra = {}) => { parts.push({ g, style, ...extra }); };

  // crankshaft, one piece per crankpin pair (each turns with the crank)
  for (let k = 0; k < 5; k++) {
    const x = pairX(k), g = new Geo();
    g.cyl([x - 0.98, STROKE_R, 0], [x + 0.98, STROKE_R, 0], 1.05, 1.05, 24, { caps: false });
    const web = []; for (let a = -40; a <= 40; a += 20) web.push([STROKE_R + 1.32 * Math.cos(a * DEG), 1.32 * Math.sin(a * DEG)]);
    for (let a = 115; a <= 245; a += 13) web.push([2.85 * Math.cos(a * DEG), 2.85 * Math.sin(a * DEG)]);
    for (const s of [-1, 1]) g.prism(web, x + s * 0.98 + Math.min(0, s * 0.62), x + s * 0.98 + Math.max(0, s * 0.62), { long: false });
    put(g, 'steel', { crank: k });
  }
  {
    const g = new Geo();
    for (let k = 0; k <= 5; k++) { const c = 2.5 * SPACING - k * SPACING; g.cyl([c - 0.84 - (k === 5 ? 1.2 : 0), 0, 0], [c + 0.84 + (k === 0 ? 1.3 : 0), 0, 0], 1.38, 1.38, 26); }
    put(g, 'steel', { crank: 'main' });
    const f = new Geo().cyl([-14.9, 0, 0], [-14.1, 0, 0], 6.4, 6.4, 56);          // flywheel
    f.cyl([-15.3, 0, 0], [-14.9, 0, 0], 2.0, 2.0, 28);
    for (let q = 0; q < 8; q++) { const a = q * 45 * DEG; f.cyl([-15.0, 4.6 * Math.cos(a), 4.6 * Math.sin(a)], [-14.88, 4.6 * Math.cos(a), 4.6 * Math.sin(a)], 0.62, 0.62, 14); }
    put(f, 'dark', { crank: 'main' });
    const d = new Geo().cyl([14.2, 0, 0], [15.6, 0, 0], 3.3, 3.3, 40);            // damper
    d.cyl([15.6, 0, 0], [15.9, 0, 0], 1.5, 1.5, 24);
    for (let q = 0; q < 3; q++) { const a = q * 120 * DEG; d.cyl([15.6, 2.4 * Math.cos(a), 2.4 * Math.sin(a)], [15.75, 2.4 * Math.cos(a), 2.4 * Math.sin(a)], 0.36, 0.36, 12); }
    put(d, 'dark', { crank: 'main' });
  }

  // piston and rod, drawn in their own frame (y along the bore / along the rod)
  const piston = new Geo().cyl([0, -1.15, 0], [0, PIN_TO_CROWN, 0], 1.94, 1.94, 34);
  for (const y of [0.75, 1.02, 1.26]) piston.cyl([0, y - 0.03, 0], [0, y + 0.03, 0], 1.955, 1.955, 34, { caps: false });
  const rod = new Geo();
  rod.cyl([-0.42, 0, 0], [0.42, 0, 0], 1.42, 1.42, 26); rod.cyl([-0.4, ROD, 0], [0.4, ROD, 0], 0.78, 0.78, 20);
  rod.prism([[1.25, -0.66], [ROD - 0.7, -0.44], [ROD - 0.7, 0.44], [1.25, 0.66]], -0.3, 0.3);
  const charge = new Geo().cyl([0, 0, 0], [0, 1, 0], 1.92, 1.92, 34, { rings: false });
  for (const c of CYL) { put(piston, 'alloy', { piston: c }); put(rod, 'steel', { rod: c }); put(charge, 'fire', { charge: c }); }

  // see-through block with its bores
  const half = 2.5 * SPACING + 0.9;
  put(new Geo().prism([[-3.1, 4.7], [-0.6, 4.7], bankPt(1, DECK, 2.95), bankPt(1, DECK, -2.95), [4.17, 0], bankPt(-1, DECK, -2.95), bankPt(-1, DECK, 2.95), [-0.6, -4.7], [-3.1, -4.7]], -half, half), 'glass');
  const bores = new Geo();
  for (const c of CYL) { const a = bankPt(c.side, 4.6, 0), b = bankPt(c.side, DECK, 0); bores.cyl([c.x, ...a], [c.x, ...b], 2.0, 2.0, 30, { caps: false }); }
  put(bores, 'glass');
  put(new Geo().prism([[-3.15, 4.6], [-3.15, -4.6], [-5.6, -3.7], [-6.4, -2.6], [-6.4, 2.6], [-5.6, 3.7]], -half + 0.2, half - 0.2), 'dark');

  // heads, covers, exhaust and intake for each side
  for (const side of [-1, 1]) {
    const dx = side < 0 ? 0.46 : -0.46, B = (al, out) => bankPt(side, al, out);
    put(new Geo().prism([B(DECK + 0.08, 3.1), B(DECK + 0.08, -3.1), B(12.4, -3.1), B(12.4, 3.1)], -half + 0.3 + dx, half - 0.3 + dx), 'dark', { shell: true });
    const cover = new Geo().prism([B(12.45, 2.7), B(12.45, -2.7), B(13.6, -2.55), B(14.35, -1.7), B(14.35, 1.7), B(13.6, 2.55)], -half + 0.7 + dx, half - 0.7 + dx);
    for (const o of [-1.1, -0.55, 0, 0.55, 1.1]) cover.edge([-half + 2 + dx, ...B(14.38, o)], [half - 2 + dx, ...B(14.38, o)]);
    put(cover, 'red', { shell: true });

    for (const c of CYL) {
      if (c.side !== side) continue;
      const end = [-12.6, -2.4 + (c.pair % 2 ? 0.9 : -0.6), side * (11.2 + (c.pair % 3 - 1) * 0.75)];
      const [py, pz] = B(11.1, 3.1), g = new Geo();
      g.tube([[c.x, py, pz], [c.x - 0.1, py - 1.3, pz + side * 1.5], [c.x - 0.9, py - 3.6, side * 12.2], [(c.x + end[0]) / 2 - 0.6, end[1] + 1.1, side * 12.1], [Math.min(end[0] + 1.6, c.x - 1.7), end[1] + 0.2, end[2]], end], 0.82);
      put(g, 'pipe', { header: c });
      // cross-ram: each cylinder is fed from the plenum over the other bank
      const [iy, iz] = B(11.6, -3.1), far = -side * 2.1;
      put(new Geo().tube([[c.x, 14.6, far], [c.x, 15.0, far + side * 1.6], [c.x, 14.0, side * 2.9], [c.x, iy + 0.7, iz - side * 0.9], [c.x, iy - 0.2, iz + side * 0.1]], 0.74), 'alloy', { shell: true });
    }
    const out = new Geo().cyl([-12.4, -2.3, side * 11.2], [-15.4, -2.6, side * 11.2], 1.95, 1.3, 26);
    out.cyl([-15.4, -2.6, side * 11.2], [-19.5, -2.8, side * 11.2], 1.3, 1.3, 26);
    put(out, 'pipe', { collector: side });

    const zc = side * 3.7;
    put(new Geo().prism([[13.3, zc - 1.7], [13.3, zc + 1.7], [15.5, zc + 1.7], [16.1, zc + 1.1], [16.1, zc - 1.1], [15.5, zc - 1.7]], -11.8, 11.6), 'alloy', { shell: true });
    put(new Geo().cyl([11.6, 14.7, zc], [14.0, 14.7, zc], 1.45, 1.45, 30, { caps: false }), 'alloy', { shell: true });
    put(new Geo().cyl([-0.05, 0, 0], [0.05, 0, 0], 1.36, 1.36, 28), 'steel', { butterfly: [13.4, 14.7, zc] });
  }
  return parts;
}

const STYLE = {
  steel: { fill: [0.40, 0.44, 0.50], line: 1.3 },
  alloy: { fill: [0.24, 0.28, 0.34], line: 1.3 },
  dark: { fill: [0.115, 0.135, 0.17], line: 1.3 },
  pipe: { fill: [0.20, 0.22, 0.26], line: 1.4 },
  red: { fill: [0.62, 0.10, 0.12], line: 1.5 },
  glass: { fill: [0.45, 0.60, 0.80], alpha: 0.045, line: 1.0, lineAlpha: 0.34 },
  fire: { fill: [1.0, 0.50, 0.12], add: true },
};
// See-through view: the outer castings become tinted glass so the pistons, rods and crank show.
const SHELL = {
  red: { fill: [0.95, 0.16, 0.18], alpha: 0.17, line: 1.2, lineAlpha: 0.55 },
  dark: { fill: [0.45, 0.60, 0.80], alpha: 0.035, line: 1.0, lineAlpha: 0.32 },
  alloy: { fill: [0.45, 0.60, 0.80], alpha: 0.05, line: 1.0, lineAlpha: 0.38 },
};

const VS = `#version 300 es
layout(location=0) in vec3 p; layout(location=1) in vec3 n; layout(location=2) in float h;
uniform mat4 uVP, uM; uniform vec2 uRes; uniform float uHull;
out vec3 vN;
void main() {
  vN = mat3(uM) * n;
  gl_Position = uVP * uM * vec4(p, 1.0);
  if (uHull > 0.0) {                       // back faces pushed out by a fixed number of pixels make the outline
    vec4 q = uVP * vec4(mat3(uM) * n, 0.0);
    vec2 d = q.xy * gl_Position.w - gl_Position.xy * q.w; d *= uRes;
    gl_Position.xy += h * normalize(d + 1e-6) * uHull * 2.0 / uRes * gl_Position.w;
  }
}`;
const FS = `#version 300 es
precision mediump float; in vec3 vN; uniform vec4 uC; uniform vec3 uGlow; uniform float uFlat; out vec4 o;
void main() {
  float l = uFlat > 0.5 ? 1.0 : 0.62 + 0.38 * dot(normalize(vN), normalize(vec3(0.45, 0.80, -0.40)));
  o = vec4((uC.rgb * l + uGlow) * uC.a, uC.a);
}`;
const LVS = `#version 300 es
layout(location=0) in vec3 a; layout(location=1) in vec3 b;
uniform mat4 uVP, uM; uniform vec2 uRes; uniform float uW;
void main() {
  vec4 A = uVP * uM * vec4(a, 1.0), B = uVP * uM * vec4(b, 1.0);
  vec2 d = normalize((B.xy / B.w - A.xy / A.w) * uRes + 1e-6), m = vec2(-d.y, d.x);
  float s = (gl_VertexID & 1) == 0 ? -1.0 : 1.0; bool e = gl_VertexID > 1;
  gl_Position = e ? B : A;
  gl_Position.xy += (m * s + d * (e ? 0.5 : -0.5)) * uW / uRes * gl_Position.w;
  gl_Position.z -= 0.0006 * gl_Position.w;
}`;
const LFS = `#version 300 es
precision mediump float; uniform vec4 uC; out vec4 o; void main() { o = vec4(uC.rgb * uC.a, uC.a); }`;

const smooth = (x) => { x = x < 0 ? 0 : x > 1 ? 1 : x; return x * x * (3 - 2 * x); };

export class Engine3D {
  /** @param canvas target; throws when WebGL2 is not available */
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: true, premultipliedAlpha: true, powerPreference: 'low-power' });
    if (!gl) throw new Error('WebGL2 is not available');
    this.gl = gl; this.canvas = canvas;
    this.azimuth = -48; this.elevation = 20; this.zoom = 1.3; this.seeThrough = true;                        // degrees; 0 = straight in front
    this.theta = 0;                                                               // crank angle, 0..720, 0 = cylinder 1 firing
    this.throttle = 0; this.fired = new Float32Array(10).fill(1);                  // per cylinder: 1 = this cylinder is burning fuel
    this.heat = 0;
    this._init();
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.lost = true; });
    canvas.addEventListener('webglcontextrestored', () => { this.lost = false; this._init(); });
  }
  _init() {
    this.solid = this._program(VS, FS); this.line = this._program(LVS, LFS);
    const cache = new Map();
    this.parts = buildParts().map((p) => { if (!cache.has(p.g)) cache.set(p.g, this._upload(p.g)); return { ...p, buf: cache.get(p.g), solidStyle: STYLE[p.style], glassStyle: (p.shell && SHELL[p.style]) || STYLE[p.style] }; });
  }
  _program(vs, fs) {
    const gl = this.gl, pr = gl.createProgram();
    for (const [t, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(s));
      gl.attachShader(pr, s);
    }
    gl.linkProgram(pr);
    const u = {}; const n = gl.getProgramParameter(pr, gl.ACTIVE_UNIFORMS) || 0;
    for (let i = 0; i < n; i++) { const name = gl.getActiveUniform(pr, i).name; u[name] = gl.getUniformLocation(pr, name); }
    return { pr, u };
  }
  _upload(g) {
    const gl = this.gl, vbo = (loc, data, size, div = 0) => { const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW); if (loc !== null) { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0); gl.vertexAttribDivisor(loc, div); } return b; };
    const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
    vbo(0, g.p, 3); vbo(1, g.n, 3); vbo(2, g.h, 1);
    const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(g.i), gl.STATIC_DRAW);
    const lao = gl.createVertexArray(); gl.bindVertexArray(lao);
    vbo(null, g.e, 3);
    for (const [loc, off] of [[0, 0], [1, 12]]) { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, 24, off); gl.vertexAttribDivisor(loc, 1); }
    gl.bindVertexArray(null);
    return { vao, count: g.i.length, lao, lines: g.e.length / 6, round: g.h.some((x) => x) };
  }

  _view(w, h) {
    const az = this.azimuth * DEG, el = this.elevation * DEG, target = [-1.8, 3.9, 0];
    const dir = [Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az)];
    const aspect = w / h, f = 1 / Math.tan(13 * DEG), dist = 88 / this.zoom * Math.max(1, 1.38 / aspect);
    const eye = add3(target, dir, dist), z = dir, x = norm(cross([0, 1, 0], z)), y = cross(z, x);
    const V = new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1]);
    const near = Math.max(1, dist - 45), far = dist + 45;
    const P = new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0]);
    return mul(P, V);
  }

  _burn(c) {                                                                      // brightness of the burning charge
    const a = (this.theta - c.fire + 720) % 720, x = a > 600 ? a - 720 : a;
    return x < -14 || x > 95 ? 0 : (x < 6 ? smooth((x + 14) / 20) : 1 - smooth((x - 6) / 89)) * this.fired[c.no - 1];
  }
  _blow(c) {                                                                      // exhaust leaving down the header
    const a = (this.theta - c.fire + 720) % 720;
    return a < 115 || a > 330 ? 0 : smooth((a - 115) / 25) * (1 - smooth((a - 150) / 180)) * this.fired[c.no - 1];
  }

  _place(p) {                                                                     // model matrix of a moving part
    if (p.crank !== undefined) {
      const a = (p.crank === 'main' ? pinAngle(0, this.theta) : pinAngle(p.crank, this.theta)) * DEG, c = Math.cos(a), s = Math.sin(a);
      return basis([1, 0, 0], [0, c, -s], [0, s, c], [0, 0, 0]);
    }
    if (p.butterfly) { const a = (8 + 80 * this.throttle) * DEG; return basis([Math.cos(a), Math.sin(a), 0], [-Math.sin(a), Math.cos(a), 0], [0, 0, 1], p.butterfly); }
    const c = p.piston || p.rod || p.charge;
    if (!c) return IDENT;
    const up = [0, S45, c.side * S45], side = cross([1, 0, 0], up), d = pistonPin(c, this.theta);
    const wrist = [c.x, up[1] * d, up[2] * d];
    if (p.piston) return basis([1, 0, 0], up, side, wrist);
    if (p.charge) { const y0 = d + PIN_TO_CROWN, len = Math.max(0.05, DECK - y0); return basis([1, 0, 0], [0, up[1] * len, up[2] * len], side, [c.x, up[1] * y0, up[2] * y0]); }
    const a = pinAngle(c.pair, this.theta) * DEG, pin = [c.x, STROKE_R * Math.cos(a), -STROKE_R * Math.sin(a)], y = norm(sub(wrist, pin));
    return basis([1, 0, 0], y, cross([1, 0, 0], y), pin);
  }

  render() {
    const gl = this.gl, cv = this.canvas; if (this.lost) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1), w = Math.max(1, Math.round(cv.clientWidth * dpr)), h = Math.max(1, Math.round(cv.clientHeight * dpr));
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    const VP = this.vp = this._view(w, h), { solid, line } = this;
    gl.viewport(0, 0, w, h); gl.clearColor(0, 0, 0, 0); gl.depthMask(true); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const M = this.parts.map((p) => { p.s = this.seeThrough ? p.glassStyle : p.solidStyle; return this._place(p); });

    gl.useProgram(solid.pr); gl.uniformMatrix4fv(solid.u.uVP, false, VP); gl.uniform2f(solid.u.uRes, w, h);
    const tri = (p, i, hull, color, a, glow, flat) => {
      gl.uniformMatrix4fv(solid.u.uM, false, M[i]); gl.uniform1f(solid.u.uHull, hull); gl.uniform4f(solid.u.uC, color[0], color[1], color[2], a);
      gl.uniform3f(solid.u.uGlow, glow[0], glow[1], glow[2]); gl.uniform1f(solid.u.uFlat, flat); gl.bindVertexArray(p.buf.vao); gl.drawElements(gl.TRIANGLES, p.buf.count, gl.UNSIGNED_SHORT, 0);
    };
    const none = [0, 0, 0], INK = [0.84, 0.88, 0.93];
    gl.enable(gl.CULL_FACE); gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(1, 1); gl.cullFace(gl.BACK);
    this.parts.forEach((p, i) => {
      if (p.s.alpha || p.s.add) return;
      let glow = none;
      if (p.header) { const b = this._blow(p.header); glow = [0.62 * b + 0.10 * this.heat, 0.20 * b + 0.015 * this.heat, 0.04 * b]; }
      else if (p.collector) glow = [0.10 * this.heat, 0.015 * this.heat, 0];
      else if (p.piston) { const b = this._burn(p.piston); glow = [0.5 * b, 0.2 * b, 0.04 * b]; }
      tri(p, i, 0, p.s.fill, 1, glow, 0);
    });
    gl.disable(gl.POLYGON_OFFSET_FILL); gl.cullFace(gl.FRONT);
    this.parts.forEach((p, i) => { if (!p.s.alpha && !p.s.add && p.buf.round) tri(p, i, p.s.line * dpr * 0.8, INK, 1, none, 1); });

    // see-through surfaces and the burning charges
    gl.depthMask(false); gl.disable(gl.CULL_FACE);
    this.parts.forEach((p, i) => { if (p.s.alpha) tri(p, i, 0, p.s.fill, p.s.alpha, none, 1); });
    gl.blendFunc(gl.ONE, gl.ONE); gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK);
    this.parts.forEach((p, i) => { if (p.charge) { const b = this._burn(p.charge); if (b > 0.01) tri(p, i, 0, p.s.fill, 0.62 * b, none, 1); } });
    gl.disable(gl.CULL_FACE);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    gl.useProgram(line.pr); gl.uniformMatrix4fv(line.u.uVP, false, VP); gl.uniform2f(line.u.uRes, w, h);
    this.parts.forEach((p, i) => {
      if (p.s.add || !p.buf.lines) return;
      gl.uniformMatrix4fv(line.u.uM, false, M[i]); gl.uniform1f(line.u.uW, p.s.line * dpr); gl.uniform4f(line.u.uC, INK[0], INK[1], INK[2], p.s.lineAlpha ?? 0.92);
      gl.bindVertexArray(p.buf.lao); gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, p.buf.lines);
    });
    gl.bindVertexArray(null); gl.depthMask(true);
  }

  /** Screen position (CSS pixels) of the number on a cylinder's cover, and how brightly it is firing. */
  label(c) {
    const [y, z] = bankPt(c.side, 14.4, 0), m = this.vp, x = c.x, q = [0, 1, 3].map((r) => m[r] * x + m[4 + r] * y + m[8 + r] * z + m[12 + r]);
    return { x: (q[0] / q[2] * 0.5 + 0.5) * this.canvas.clientWidth, y: (0.5 - q[1] / q[2] * 0.5) * this.canvas.clientHeight, lit: this._burn(c), shown: this.seeThrough || this.elevation > 50 || c.side * Math.sin(this.azimuth * DEG) > 0 };
  }
}
