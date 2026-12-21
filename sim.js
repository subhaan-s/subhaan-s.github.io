/* sim.js: shaders and renderer for the black hole.
 *
 * Units: G = c = 1 and M = 1, so every length is in black-hole masses.
 * Horizon r = 2, photon sphere r = 3, innermost stable orbit r = 6.
 * Nothing here touches the page at load time, so tests can load this file in Node too.
 */
'use strict';

(function (root) {

  /* ---------- Constants shared by the shaders and the tests ---------- */

  const PHYS = {
    HORIZON: 2.02,        // absorbed once r drops below this (2 + epsilon)
    ESCAPE: 100,          // escaped once r exceeds this and the ray moves outward
    STEP: 0.15,           // RK4 step length: STEP * (r - 1) * min(1 + STEP_FAR * r, STEP_CAP)
    STEP_FAR: 0.02,
    STEP_CAP: 3,
    CLEAR: 24,            // beyond this radius, heading straight out, steps are CLEAR_BOOST times longer
    CLEAR_BOOST: 2.5,
    MAX_STEPS: 96,
    LOW_STEP: 0.24,       // lowest quality tier: longer and fewer steps
    LOW_MAX_STEPS: 52,
    DISC_IN: 6,           // disc inner edge (ISCO) and outer edge
    DISC_OUT: 20,
    TEST_DISTANCE: 100,   // ?test=shadow camera
    TEST_TAN: 0.08        // ... and tan(half vertical field of view)
  };

  /* Look of the disc: free to tweak, none of this changes the physics. */
  const LOOK = {
    TEMPERATURE: 5900,    // gas temperature at the inner edge, kelvin
    BRIGHTNESS: 3.6,      // brightness at the inner edge
    MAX_BRIGHTNESS: 14,   // clamp after the g^4 boost
    EXPOSURE: 1.6,
    BLOOM: 0.16,
    BLOOM_FROM: 1.1,      // only light brighter than this blooms
    GRAIN: 0.014,
    SHARPEN: 0.35,        // how much of the softness from stretching the picture to the screen is given back (0 = off); see COMPOSITE
    SHARPEN_FROM: 0.1,    // ... only where the light around a pixel is at least this bright (full strength at 3x this); keeps stars out
    SATURATION: 1.3,
    MILKY_WAY: 0.016,
    GALAXIES: 0.115,
    GAS_SPEED: 5,         // simulated time (in M) per real second
    PATTERN_LIFE: 70      // how long one turbulence pattern is stretched before it is replaced, in M
  };

  /* Framing. The larger of the two fields of view wins, so the hole and inner disc always fit. */
  const VIEW = {
    DISTANCE: 30,
    TAN_HEIGHT: 0.44,     // tan(half field of view), vertical: decides on wide screens
    TAN_WIDTH: 0.37,      // ... and horizontal: decides on phones
    DRIFT: 0.3            // idle drift around the hole, degrees per second
  };
  /* Idle camera path, in degrees: up and down between 11 and 21 every two minutes, starting at 14 and rising. */
  const idlePath = t => ({ el: 16 - 5 * Math.cos(t * Math.PI / 60 + 1.1593), az: VIEW.DRIFT * t });
  const tanHalfHeight = (w, h) => Math.max(VIEW.TAN_HEIGHT, VIEW.TAN_WIDTH * h / w);

  const f = x => { const s = String(x); return /[.e]/.test(s) ? s : s + '.0'; }; // JS number -> GLSL float

  /* ---------- GLSL ---------- */

  const HEAD = `#version 300 es
precision highp float;
precision highp int;
`;

  const VERT = `#version 300 es
layout(location = 0) in vec2 corner;
void main() { gl_Position = vec4(corner, 0.0, 1.0); }`;

  const HASH = `
uvec3 pcg(uvec3 v) {                // integer hash (Jarzynski & Olano 2020): identical on every GPU
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
vec3 hash3(uvec3 v) { return vec3(pcg(v)) * (1.0 / 4294967295.0); }
`;

  const BLACKBODY = `
vec3 blackbody(float T) {           // linear sRGB colour of a black body, luminance 1
  T = clamp(T, 1000.0, 15000.0);    // Planckian locus fit, Krystek 1985 (CIE 1960 uv)
  float u = (0.860117757 + 1.54118254e-4 * T + 1.28641212e-7 * T * T) / (1.0 + 8.42420235e-4 * T + 7.08145163e-7 * T * T);
  float v = (0.317398726 + 4.22806245e-5 * T + 4.20481691e-8 * T * T) / (1.0 - 2.89741816e-5 * T + 1.61456053e-7 * T * T);
  float d = 2.0 * u - 8.0 * v + 4.0, x = 3.0 * u / d, y = 2.0 * v / d;
  vec3 XYZ = vec3(x / y, 1.0, (1.0 - x - y) / y);
  return max(vec3(0.0), mat3(3.2404542, -0.9692660, 0.0556434, -1.5371385, 1.8760108, -0.2040259, -0.4985314, 0.0415560, 1.0572252) * XYZ);
}
`;

  /* Milky Way glow and a few faint galaxies, drawn once into a cube map at start-up. The galaxies sit
     along the camera's idle path, so every 40 s or so one drifts behind the hole and is bent into a ring. */
  const GALAXIES = 24;
  const galaxies = () => {
    const out = [];
    for (let i = 0; i < GALAXIES; i++) {
      const p = idlePath(4 + 41 * i), a = (p.az + 0.3 * Math.sin(i * 2.4)) * Math.PI / 180, e = (p.el + 0.3 * Math.cos(i * 3.7)) * Math.PI / 180;
      out.push(-Math.cos(e) * Math.sin(a), -Math.sin(e), -Math.cos(e) * Math.cos(a), 0.55 + 0.45 * Math.abs(Math.cos(i * 1.9)));
    }
    return out;
  };
  const SKY_BAKE = HEAD + HASH + `
uniform vec4 uGalaxies[${GALAXIES}];   // direction, brightness
uniform int uFace;
uniform float uSize;
out vec4 color;

float noise(vec3 p) {
  ivec3 i = ivec3(floor(p)); vec3 q = fract(p); q = q * q * q * (q * (q * 6.0 - 15.0) + 10.0);
  float n[8];
  for (int k = 0; k < 8; k++) n[k] = hash3(uvec3(i + ivec3(k & 1, (k >> 1) & 1, k >> 2) + 4096)).x;
  return mix(mix(mix(n[0], n[1], q.x), mix(n[2], n[3], q.x), q.y), mix(mix(n[4], n[5], q.x), mix(n[6], n[7], q.x), q.y), q.z);
}
float fbm(vec3 p) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 6; i++) { s += a * noise(p); p = p * 2.03 + 17.7; a *= 0.52; }
  return s;
}
void main() {
  vec2 q = gl_FragCoord.xy / uSize * 2.0 - 1.0;
  vec3 d = uFace == 0 ? vec3(1, -q.y, -q.x) : uFace == 1 ? vec3(-1, -q.y, q.x) : uFace == 2 ? vec3(q.x, 1, q.y)
         : uFace == 3 ? vec3(q.x, -1, -q.y) : uFace == 4 ? vec3(q.x, -q.y, 1) : vec3(-q.x, -q.y, -1);
  d = normalize(d);
  vec3 pole = normalize(vec3(0.50, 0.857, -0.120)), core = normalize(vec3(-0.35, 0.09, -1.0));   // runs behind the hole at t = 0
  float warp = fbm(d * 2.6 + 3.1) - 0.5;
  float lat = dot(d, pole) + 0.16 * warp, lon = dot(d, core);
  float band = exp(-lat * lat * 38.0) * (0.45 + 0.55 * smoothstep(-0.6, 1.0, lon));
  float cloud = smoothstep(0.32, 0.86, fbm(d * 5.5 + 2.2 * warp));
  float dust = smoothstep(0.44, 0.66, fbm(d * 7.0 + 9.4 + 1.5 * warp)) * exp(-lat * lat * 160.0);
  float glow = band * (0.35 + 1.25 * cloud) * (1.0 - 0.8 * dust);
  vec3 tint = mix(vec3(0.34, 0.56, 1.0), vec3(1.0, 0.74, 0.52), clamp(band * band * 1.1 - 0.1 + 0.5 * dust, 0.0, 1.0));
  float gal = 0.0;
  for (int i = 0; i < ${GALAXIES}; i++) {
    float a = length(d - uGalaxies[i].xyz) * 57.29578;     // degrees from its centre
    gal += uGalaxies[i].w * (0.75 * exp(-a / 0.35) + 0.25 * exp(-a / 1.3));
  }
  color = sqrt(clamp(vec4(tint * glow, gal), 0.0, 1.0));   // sqrt: keeps the dark end smooth in 8 bits
}`;

  /* Disc turbulence, also drawn once: fbm stretched into streaks. Tiles in both directions.
     x = angle around the disc, y = log radius. r: streaks, g: fine filaments, b: broad clumps. */
  const DISC_BAKE = HEAD + HASH + `
uniform vec2 uSize;
out vec4 color;
vec2 grad(ivec2 i, ivec2 per, uint seed) {
  i = ivec2(i.x - per.x * (i.x / per.x), i.y - per.y * (i.y / per.y));
  float a = 6.2831853 * hash3(uvec3(i, seed)).x; return vec2(cos(a), sin(a));
}
float noise(vec2 uv, ivec2 per, uint seed) {        // periodic gradient noise, about -1..1
  vec2 p = fract(uv) * vec2(per); ivec2 i = ivec2(floor(p)); vec2 q = p - vec2(i), w = q * q * q * (q * (q * 6.0 - 15.0) + 10.0);
  float a = dot(grad(i, per, seed), q), b = dot(grad(i + ivec2(1, 0), per, seed), q - vec2(1, 0));
  float c = dot(grad(i + ivec2(0, 1), per, seed), q - vec2(0, 1)), d = dot(grad(i + 1, per, seed), q - 1.0);
  return 1.5 * mix(mix(a, b, w.x), mix(c, d, w.x), w.y);
}
void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  float w1 = noise(uv, ivec2(3, 4), 1u), w2 = noise(uv, ivec2(7, 9), 2u);
  vec2 q = uv + vec2(0.018 * w2, 0.055 * w1 + 0.020 * w2);        // bend the streaks so they are not perfect circles
  float streak = 0.0, amp = 0.5;
  ivec2 per[6] = ivec2[6](ivec2(3, 7), ivec2(5, 15), ivec2(9, 31), ivec2(15, 63), ivec2(26, 117), ivec2(44, 197));
  for (int k = 0; k < 6; k++) { streak += amp * noise(q, per[k], 10u + uint(k)); amp *= 0.74; }
  float fine = 0.0; amp = 0.55;
  ivec2 pf[4] = ivec2[4](ivec2(6, 23), ivec2(11, 53), ivec2(19, 109), ivec2(34, 191));
  for (int k = 0; k < 4; k++) { float n = 1.0 - abs(noise(q, pf[k], 30u + uint(k))); fine += amp * n * n * n; amp *= 0.68; }
  float clump = 0.6 * noise(uv, ivec2(2, 3), 50u) + 0.4 * w2 + 0.3 * noise(uv, ivec2(5, 6), 51u);
  color = vec4(clamp(vec3(0.5 + 0.42 * streak, fine * 0.72, 0.5 + 0.5 * clump), 0.0, 1.0), 1.0);
}`;

  const TRACE = HEAD + HASH + BLACKBODY + `
uniform vec2 uRes, uJitter;
uniform vec3 uCam;            // camera position
uniform mat3 uBasis;          // camera right, up, forward
uniform vec4 uLens;           // tan(half field of view) x, y; screen offset of the hole x, y
uniform float uPixel;         // sky angle of one CSS pixel without lensing, radians
uniform float uStep;
uniform int uSteps, uMode;    // uMode 1: ?test=shadow
uniform float uTime;          // in units of M
uniform float uDetail;        // 1: extra octaves of disc noise, 0: lowest tier
uniform samplerCube uSky;
uniform sampler2D uDisc;
out vec4 color;

/* ---- Sky: stars live in the cells of a cube-shaped grid, one hash per cell and layer ---- */

vec3 cubeCell(vec3 d) {       // face coordinates in -1..1, plus the face number
  vec3 a = abs(d);
  if (a.x >= a.y && a.x >= a.z) return vec3(d.yz / a.x, d.x > 0.0 ? 0.0 : 1.0);
  if (a.y >= a.z) return vec3(d.zx / a.y, d.y > 0.0 ? 2.0 : 3.0);
  return vec3(d.xy / a.z, d.z > 0.0 ? 4.0 : 5.0);
}
vec3 cubeDir(vec2 q, float face) {
  float s = mod(face, 2.0) < 0.5 ? 1.0 : -1.0;
  return normalize(face < 1.5 ? vec3(s, q) : face < 3.5 ? vec3(q.y, s, q.x) : vec3(q, s));
}
// A star is a point of light. The pixel's footprint on the sky, taken from screen-space derivatives, is an
// ellipse; the star is blurred by exactly that ellipse. So stars stay sharp round dots, never alias,
// brighten where the lens magnifies, and stretch into arcs only near the Einstein ring.
struct Foot { vec3 t1, t2, inv; float gain, reach; };
Foot footprint(vec3 d, vec3 dx, vec3 dy) {
  Foot f;
  f.t1 = normalize(cross(d, abs(d.y) < 0.9 ? vec3(0, 1, 0) : vec3(1, 0, 0))); f.t2 = cross(d, f.t1);
  vec2 a = vec2(dot(dx, f.t1), dot(dx, f.t2)), b = vec2(dot(dy, f.t1), dot(dy, f.t2));
  const float K = 0.30;                                                  // pixel filter variance, px^2
  float own = 0.05 * uPixel * uPixel;                                    // the star's own tiny disc
  float xx = K * (a.x * a.x + b.x * b.x) + own, xy = K * (a.x * a.y + b.x * b.y), yy = K * (a.y * a.y + b.y * b.y) + own;
  float det = max(xx * yy - xy * xy, 1e-24);
  f.inv = vec3(yy, -xy, xx) / det;
  f.gain = uPixel * uPixel * 0.159154943 / sqrt(det);                    // light is conserved
  f.reach = sqrt(0.5 * (xx + yy + sqrt((xx - yy) * (xx - yy) + 4.0 * xy * xy)));
  return f;
}
vec3 stars(vec3 d, vec3 cc, Foot f, float n, uint layer, float share, float flux) {
  float fade = 1.0 - smoothstep(0.03, 0.09, f.reach * n);                // too smeared to resolve: let it go
  if (fade <= 0.0) return vec3(0.0);
  vec2 cell = min(floor((cc.xy * 0.5 + 0.5) * n), n - 1.0);
  uvec3 id = pcg(uvec3(uvec2(cell), uint(cc.z) + 8u * layer));
  vec3 a = vec3(id) * (1.0 / 4294967295.0), b = hash3(id);
  vec2 at = (cell + 0.2 + 0.6 * a.xy) / n * 2.0 - 1.0;
  float slant = 1.0 / (1.0 + dot(at, at));                               // cells near the cube's edges cover less sky: fewer stars there
  if (a.z > share * slant * sqrt(slant) * 1.7) return vec3(0.0);
  vec3 e = d - cubeDir(at, cc.z);
  vec2 q = vec2(dot(e, f.t1), dot(e, f.t2));
  float k = f.inv.x * q.x * q.x + 2.0 * f.inv.y * q.x * q.y + f.inv.z * q.y * q.y;
  if (k > 18.0) return vec3(0.0);
  flux *= min(pow(max(b.x, 1e-3), -0.75) - 0.85, 18.0);                  // few bright stars, many faint ones
  vec3 tint = blackbody(b.y < 0.35 ? mix(3000.0, 4800.0, b.z) : mix(5500.0, 13000.0, b.z));
  return mix(vec3(1.0), tint, 0.75) * (flux * f.gain * fade * exp(-0.5 * k));
}
vec3 sky(vec3 d, vec3 dx, vec3 dy) {
  vec4 way = textureGrad(uSky, d, dx, dy);
  way *= way;
  vec3 c = vec3(0.0042, 0.0062, 0.0115) + ${f(LOOK.MILKY_WAY)} * way.rgb + ${f(LOOK.GALAXIES)} * way.a * vec3(0.62, 0.80, 1.0);
  d = normalize(d - uJitter.x * dx - uJitter.y * dy);     // stars are filtered already: look at the pixel's exact centre, so they never flicker
  Foot f = footprint(d, dx, dy); vec3 cc = cubeCell(d);
  c += stars(d, cc, f, 8.0, 1u, 0.42, 2.6);
  c += stars(d, cc, f, 22.0, 2u, 0.42, 0.50);
  c += stars(d, cc, f, 56.0, 3u, 0.20 + 1.3 * way.b, 0.14);
  return c;
}

/* ---- Accretion disc ---- */

vec4 disc(vec2 p, vec2 px, vec2 py, float bz) {        // p: (x, z) where the ray crosses the disc; px, py: screen derivatives
  float r2 = dot(p, p), r = sqrt(r2);
  if (r < ${f(PHYS.DISC_IN)} || r > ${f(PHYS.DISC_OUT + 3)}) return vec4(0.0);
  float omega = 1.0 / (r * sqrt(r));                   // Kepler: Omega = sqrt(M / r^3)
  float phi = atan(p.x, p.y);                          // grows in the direction the gas moves (right-handed about +y)

  // Turbulence rides with the gas at phi - Omega t. Differential rotation would wind it up without
  // limit, so two copies with staggered ages fade in and out; sin/cos weights keep the contrast even.
  vec3 tex = vec3(0.0); float fine = 0.0;
  vec2 dphi = vec2(p.y * px.x - p.x * px.y, p.y * py.x - p.x * py.y) / r2;
  vec2 dr = vec2(dot(p, px), dot(p, py)) / r;
  for (int k = 0; k < 2; k++) {
    float age = fract(uTime / ${f(LOOK.PATTERN_LIFE)} + 0.5 * float(k)), t = (age + 0.15) * ${f(LOOK.PATTERN_LIFE)};
    float turn = floor(uTime / ${f(LOOK.PATTERN_LIFE)} + 0.5 * float(k));
    float a = (phi - omega * t) * 0.159154943;         // turns
    vec2 da = (dphi + 1.5 * omega / r * t * dr) * 0.159154943;
    vec2 uv = vec2(a, 0.9 * log(r) + a) + vec2(0.37, 0.61) * float(k) + fract(turn * vec2(0.618, 0.382));
    vec2 dv = 0.9 / r * dr + da;
    vec2 gx = vec2(da.x, dv.x), gy = vec2(da.y, dv.y);
    float w = sin(3.14159265 * age);
    tex += w * (textureGrad(uDisc, uv, gx, gy).rgb - 0.5);
    if (uDetail > 0.5) fine += w * (textureGrad(uDisc, uv * 4.0 + 0.21, gx * 4.0, gy * 4.0).r - 0.5);
  }

  float dens = 0.5 + 1.15 * tex.r + 0.55 * tex.b + 0.55 * fine;
  float edge = smoothstep(${f(PHYS.DISC_IN)}, ${f(PHYS.DISC_IN + 0.45)}, r) * (1.0 - smoothstep(13.5, ${f(PHYS.DISC_OUT + 3)}, r + 2.4 * (0.5 - dens)));
  float body = clamp(dens, 0.0, 1.4);
  float glow = 0.16 + 1.15 * body * body + 0.55 * max(tex.g, 0.0);
  float alpha = edge * mix(0.6, 0.92, clamp(body, 0.0, 1.0));

  // Relativity: g is observed / emitted frequency. Light is bluer by g and brighter by g^4.
  float g = sqrt(1.0 - 3.0 / r) / (1.0 - omega * bz);
  float T = ${f(LOOK.TEMPERATURE)} * pow(r / ${f(PHYS.DISC_IN)}, -0.75);
  float B = ${f(LOOK.BRIGHTNESS)} * pow(r / ${f(PHYS.DISC_IN)}, -3.0);            // Stefan-Boltzmann: T^4
  float g2 = g * g;
  return vec4(blackbody(g * T) * min(g2 * g2 * B * glow, ${f(LOOK.MAX_BRIGHTNESS)}) * alpha, alpha);
}

/* ---- Light: d2x/dl2 = -3 h^2 x / |x|^5, the Schwarzschild orbit equation in vector form ---- */

float pull(vec2 x, float k) {              // acceleration = x * pull
  float q = inversesqrt(dot(x, x)), q2 = q * q;
  return k * q2 * q2 * q;
}

void main() {
  vec2 ndc = (gl_FragCoord.xy + uJitter) / uRes * 2.0 - 1.0;
  vec3 look = normalize(uBasis * vec3((ndc - uLens.zw) * uLens.xy, 1.0));

  // A static observer's radial ruler is stretched by 1/sqrt(1 - 2/r). Undo that to turn the
  // direction the observer sees into the coordinate direction the orbit equation needs.
  float r0 = length(uCam); vec3 e1 = uCam / r0;
  vec3 start = normalize(look - e1 * dot(look, e1) * (1.0 - sqrt(1.0 - 2.0 / r0)));

  // The path never leaves the plane spanned by position and direction, so follow it in 2-D
  // with axes e1 (outward at the camera) and e2.
  float along = dot(start, e1); vec3 e2 = start - e1 * along; float across = max(length(e2), 1e-6); e2 /= across;
  vec2 x = vec2(r0, 0.0), v = vec2(along, across);
  float h = r0 * across, h2 = h * h, k = -3.0 * h2;                 // h = |x cross v| is conserved

  // Photon angular momentum about the spin axis per unit energy. We trace backward, so the photon
  // moves along -v; the square root makes it exact for a camera at finite distance.
  float bz = -h * cross(e1, e2).y / sqrt(1.0 - 2.0 * h2 / (r0 * r0 * r0));

  vec2 tilt = vec2(e1.y, e2.y);                                     // height above the disc plane = dot(x, tilt)
  vec2 node = normalize(vec2(-tilt.y, tilt.x) + vec2(1e-7, 0.0));   // where the two planes cut each other
  vec3 hit = vec3(1e3); int hits = 0;                               // signed radius of each crossing, along node

  float escape = max(${f(PHYS.ESCAPE)}, 1.02 * r0), y = r0 * tilt.x;
  bool escaped = false;
  for (int i = 0; i < ${PHYS.MAX_STEPS}; i++) {
    float r = length(x), away = dot(x, v);
    if (r < ${f(PHYS.HORIZON)} || i >= uSteps) break;
    if (r > escape && away > 0.0) { escaped = true; break; }
    float s = uStep * (r - 1.0) * min(1.0 + ${f(PHYS.STEP_FAR)} * r, ${f(PHYS.STEP_CAP)});
    if (away > 0.9 * r && r > ${f(PHYS.CLEAR)}) s *= ${f(PHYS.CLEAR_BOOST)};       // past the disc, heading straight out: hardly bends any more

    // Classical RK4. For x'' = a(x) its position stages reduce to the lines below.
    vec2 a1 = x * pull(x, k), x2 = x + 0.5 * s * v;
    vec2 a2 = x2 * pull(x2, k), x3 = x2 + 0.25 * s * s * a1;
    vec2 a3 = x3 * pull(x3, k), x4 = x + s * v + 0.5 * s * s * a2;
    vec2 a4 = x4 * pull(x4, k);
    vec2 xn = x + s * v + s * s / 6.0 * (a1 + a2 + a3);
    vec2 vn = v + s / 6.0 * (a1 + 2.0 * (a2 + a3) + a4);

    float yn = dot(xn, tilt);
    if (y * yn < 0.0 && hits < 3) {        // crossed the disc plane: find where, on the cubic through both ends
      float t = y / (y - yn), d0 = s * dot(v, tilt), d1 = s * dot(vn, tilt);
      for (int j = 0; j < 2; j++) {
        float f0 = ((2.0 * t - 3.0) * t * t + 1.0) * y + ((t - 2.0) * t + 1.0) * t * d0 + (3.0 - 2.0 * t) * t * t * yn + (t - 1.0) * t * t * d1;
        float f1 = 6.0 * t * (t - 1.0) * (y - yn) + ((3.0 * t - 4.0) * t + 1.0) * d0 + (3.0 * t - 2.0) * t * d1;
        t = clamp(t - f0 / f1, 0.0, 1.0);
      }
      float at = ((2.0 * t - 3.0) * t * t + 1.0) * dot(x, node) + ((t - 2.0) * t + 1.0) * t * s * dot(v, node)
               + (3.0 - 2.0 * t) * t * t * dot(xn, node) + (t - 1.0) * t * t * s * dot(vn, node);
      if (hits == 0) hit.x = at; else if (hits == 1) hit.y = at; else hit.z = at;
      hits++;
    }
    x = xn; v = vn; y = yn;
  }

  vec2 line = node.x * e1.xz + node.y * e2.xz;                      // the crossing line, in disc coordinates
  vec2 hit0 = hit.x * line, hit1 = hit.y * line, hit2 = hit.z * line;
  vec3 d = normalize(v.x * e1 + v.y * e2);
  vec3 dx = dFdx(d), dy = dFdy(d);
  vec4 g0 = vec4(dFdx(hit0), dFdy(hit0)), g1 = vec4(dFdx(hit1), dFdy(hit1)), g2 = vec4(dFdx(hit2), dFdy(hit2));
  if (uMode == 1) { color = vec4(vec3(escaped ? 1.0 : 0.0), 1.0); return; }

  // Front to back: the disc itself, then its lensed copies, then the sky.
  vec3 c = vec3(0.0); float through = 1.0; vec4 q;
  if (hits > 0) { q = disc(hit0, g0.xy, g0.zw, bz); c += q.rgb; through *= 1.0 - q.a; }
  if (hits > 1) { q = disc(hit1, g1.xy, g1.zw, bz); c += through * q.rgb; through *= 1.0 - q.a; }
  if (hits > 2) { q = disc(hit2, g2.xy, g2.zw, bz); c += through * q.rgb; through *= 1.0 - q.a; }
  if (escaped) c += through * sky(d, dx, dy);
  color = vec4(c, escaped ? 1.0 : 1.0 - through);        // alpha 0 marks the pure shadow
}`;

  /* Between passes, colours are stored as c / (1 + max(c)). Averaging in that space keeps
     edges between very bright and black areas smooth. */
  const SQUASH = `
vec3 squash(vec3 c) { return c / (1.0 + max(c.r, max(c.g, c.b))); }
vec3 unsquash(vec3 c) { return c / max(1.0 - max(c.r, max(c.g, c.b)), 1e-3); }
`;

  /* Temporal anti-aliasing: every frame is shifted by a fraction of a pixel and blended into the last ones. */
  const RESOLVE = HEAD + SQUASH + `
uniform sampler2D uScene, uHistory;
uniform float uBlend;               // weight of the new frame; 1 ignores history
uniform int uClamp;                 // hold history within the new frame's neighbourhood, so nothing ghosts or smears:
                                    // 0 never (stills), 1 everywhere (the view is moving), 2 in bright areas only
                                    // (idle drift: on dark sky it would make the stars flicker)
uniform vec3 uRing;                 // edge of the shadow on screen: centre and radius, in pixels
out vec4 color;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy), top = textureSize(uScene, 0) - 1;
  vec4 c = texelFetch(uScene, p, 0); c.rgb = squash(c.rgb);
  if (uBlend < 1.0) {
    vec4 h = texelFetch(uHistory, p, 0); float fresh = uBlend;
    // The photon ring can be thinner than a pixel, and a dozen frames leave gaps in it. It stays put
    // while the view only drifts, so average it for longer.
    if (uClamp == 2) fresh *= mix(0.25, 1.0, smoothstep(3.0, 6.0, abs(distance(gl_FragCoord.xy, uRing.xy) - uRing.z)));
    if (uClamp > 0) {
      vec4 lo = c, hi = c;
      for (int i = 0; i < 4; i++) {
        ivec2 o = (i & 1) == 0 ? ivec2(i - 1, 0) : ivec2(0, i - 2);
        vec4 n = texelFetch(uScene, clamp(p + o, ivec2(0), top), 0); n.rgb = squash(n.rgb);
        lo = min(lo, n); hi = max(hi, n);
      }
      h = mix(h, clamp(h, lo, hi), uClamp == 1 ? 1.0 : smoothstep(0.06, 0.20, max(lo.r, max(lo.g, lo.b))));
    }
    c = mix(h, c, fresh);
  }
  color = c;
}`;

  /* Bloom: keep only what is brighter than white, then blur by shrinking and growing it. */
  const BLOOM_PICK = HEAD + SQUASH + `
uniform sampler2D uTex;
uniform vec2 uTexel;
out vec4 color;
void main() {
  vec2 uv = gl_FragCoord.xy * uTexel; vec3 s = vec3(0.0);
  for (int y = 0; y < 4; y++) for (int x = 0; x < 4; x++) {
    vec3 c = unsquash(texture(uTex, uv + (vec2(x, y) - 1.5) * 0.25 * uTexel).rgb);
    float m = max(c.r, max(c.g, c.b)), over = max(m - ${f(LOOK.BLOOM_FROM)}, 0.0);
    s += c * min(over / max(m, 1e-4), 4.0 / max(m, 1e-4));
  }
  color = vec4(s / 16.0, 1.0);
}`;
  const BLOOM_DOWN = HEAD + `
uniform sampler2D uTex;
uniform vec2 uTexel;
out vec4 color;
void main() {
  vec2 uv = gl_FragCoord.xy * uTexel, h = 0.5 * uTexel;
  color = 0.5 * texture(uTex, uv) + 0.125 * (texture(uTex, uv + h) + texture(uTex, uv - h) + texture(uTex, uv + vec2(h.x, -h.y)) + texture(uTex, uv + vec2(-h.x, h.y)));
}`;
  const BLOOM_UP = HEAD + `
uniform sampler2D uTex, uFine;
uniform vec2 uTexel, uFrom;         // output texel, texel of the smaller level
uniform float uWide;
out vec4 color;
void main() {
  vec2 uv = gl_FragCoord.xy * uTexel, h = 0.5 * uFrom; vec4 s = vec4(0.0);
  s += texture(uTex, uv + vec2(-2.0 * h.x, 0.0)) + texture(uTex, uv + vec2(2.0 * h.x, 0.0)) + texture(uTex, uv + vec2(0.0, -2.0 * h.y)) + texture(uTex, uv + vec2(0.0, 2.0 * h.y));
  s += 2.0 * (texture(uTex, uv + h) + texture(uTex, uv - h) + texture(uTex, uv + vec2(h.x, -h.y)) + texture(uTex, uv + vec2(-h.x, h.y)));
  color = texture(uFine, uv) + uWide * s / 12.0;
}`;

  const COMPOSITE = HEAD + HASH + SQUASH + `
uniform sampler2D uScene, uBloom;
uniform vec2 uRes;
uniform float uStretch;             // 0..1: how much the browser will stretch this picture to fit the screen (0: not at all)
uniform int uMode, uFrame;
out vec4 color;
const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);
vec3 aces(vec3 c) {                 // ACES filmic curve, Stephen Hill's RRT + ODT fit
  c = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777) * c;
  c = (c * (c + 0.0245786) - 0.000090537) / (c * (0.983729 * c + 0.4329510) + 0.238081);
  return clamp(mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602) * c, 0.0, 1.0);
}
vec3 srgb(vec3 c) { return mix(c * 12.92, 1.055 * pow(max(c, 1e-6), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 s = texelFetch(uScene, p, 0);
  if (uMode == 1) { color = vec4(s.rgb * 2.0, 1.0); return; }
  vec2 uv = gl_FragCoord.xy / uRes, q = uv - 0.5;

  // The picture is drawn at fewer pixels than the screen has and stretched, which softens it. A small sharpen
  // before the stretch gives some of that back. It works on brightness only, so colours do not shift, and the
  // result stays inside the range the pixel and its four neighbours already hold: no halos, no new highlights.
  // It only acts on bright, extended light (the disc, the ring, the edge of the shadow). A star has dark
  // neighbours, and sharpening its few pixels would make it flicker as the frame-to-frame jitter moves it across them.
  if (uStretch > 0.0) {
    ivec2 top = textureSize(uScene, 0) - 1;
    float ya = dot(texelFetch(uScene, clamp(p + ivec2(0, -1), ivec2(0), top), 0).rgb, LUMA), yb = dot(texelFetch(uScene, clamp(p + ivec2(-1, 0), ivec2(0), top), 0).rgb, LUMA);
    float yd = dot(texelFetch(uScene, clamp(p + ivec2(1, 0), ivec2(0), top), 0).rgb, LUMA), ye = dot(texelFetch(uScene, clamp(p + ivec2(0, 1), ivec2(0), top), 0).rgb, LUMA);
    float y = dot(s.rgb, LUMA), around = ya + yb + yd + ye;
    float body = smoothstep(${f(LOOK.SHARPEN_FROM)}, ${f(LOOK.SHARPEN_FROM * 3.0)}, 0.25 * around);
    float sharp = clamp(y + ${f(LOOK.SHARPEN)} * uStretch * body * (4.0 * y - around), min(min(ya, yb), min(min(yd, ye), y)), max(max(ya, yb), max(max(yd, ye), y)));
    s.rgb *= sharp / max(y, 1e-5);                // at most 1 + 4 * SHARPEN times brighter, so this cannot blow up
  }

  vec3 c = unsquash(s.rgb);
  c += ${f(LOOK.BLOOM)} * texture(uBloom, uv).rgb * mix(0.05, 1.0, s.a);      // the shadow stays black
  c *= ${f(LOOK.EXPOSURE)} * (1.0 - 0.45 * dot(q, q));                        // exposure and a light vignette
  c *= pow(1.0 + dot(c, LUMA) / 0.9, -0.42);                                             // roll off highlights early, so streaks survive in the bright side
  c = max(mix(vec3(dot(c, LUMA)), c, ${f(LOOK.SATURATION)}), 0.0);
  c = srgb(aces(c));

  // Film grain and dither, both fading to nothing in true black.
  vec3 n = hash3(uvec3(p, uFrame)), m = hash3(uvec3(p, uFrame + 7919));
  float lum = dot(c, vec3(0.299, 0.587, 0.114));
  c += (n.x + m.x - 1.0) * ${f(LOOK.GRAIN)} * min(lum * 40.0, 1.0) * (1.0 - 0.6 * lum);
  c += (n - m) / 255.0 * min(lum * 2000.0, 1.0);
  color = vec4(c, 1.0);
}`;

  /* ---------- Small WebGL helpers ---------- */

  class Program {
    constructor(gl, name, frag) {
      this.gl = gl; this.name = name; this.p = gl.createProgram();
      this.shaders = [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, frag]].map(([type, src]) => {
        const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); gl.attachShader(this.p, s); return s;
      });
      gl.linkProgram(this.p);
    }
    finish() {                      // check for errors, then collect the uniforms
      const { gl, p } = this;
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        if (gl.isContextLost()) throw new Error('context lost');
        const log = this.shaders.map(s => gl.getShaderInfoLog(s)).filter(Boolean).join('\n') || gl.getProgramInfoLog(p);
        console.error(`Shader "${this.name}" failed:\n${log}`);
        throw new Error('shader failed: ' + this.name);
      }
      this.shaders.forEach(s => gl.deleteShader(s));
      const setter = {
        [gl.FLOAT]: (l, v) => gl.uniform1f(l, v), [gl.INT]: (l, v) => gl.uniform1i(l, v),
        [gl.FLOAT_VEC2]: (l, v) => gl.uniform2fv(l, v), [gl.FLOAT_VEC3]: (l, v) => gl.uniform3fv(l, v),
        [gl.FLOAT_VEC4]: (l, v) => gl.uniform4fv(l, v), [gl.FLOAT_MAT3]: (l, v) => gl.uniformMatrix3fv(l, false, v)
      };
      this.uniforms = {}; let unit = 0;
      for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
        const u = gl.getActiveUniform(p, i), loc = gl.getUniformLocation(p, u.name);
        const target = { [gl.SAMPLER_2D]: gl.TEXTURE_2D, [gl.SAMPLER_CUBE]: gl.TEXTURE_CUBE_MAP }[u.type];
        const slot = target ? unit++ : 0;
        this.uniforms[u.name] = target
          ? tex => { gl.activeTexture(gl.TEXTURE0 + slot); gl.bindTexture(target, tex); gl.uniform1i(loc, slot); }
          : v => setter[u.type](loc, v);
      }
    }
    draw(target, values) {
      const { gl } = this;
      gl.useProgram(this.p);
      gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
      gl.viewport(0, 0, target ? target.w : gl.drawingBufferWidth, target ? target.h : gl.drawingBufferHeight);
      for (const k in values) if (this.uniforms[k]) this.uniforms[k](values[k]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
  }

  /* ---------- Renderer ---------- */

  class Renderer {
    constructor(canvas) {
      const gl = this.gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance' });
      if (!gl) throw new Error('WebGL2 is not available');
      this.canvas = canvas;
      let name = gl.getParameter(gl.RENDERER);
      if (/^WebKit/.test(name)) { const info = gl.getExtension('WEBGL_debug_renderer_info'); if (info) name = gl.getParameter(info.UNMASKED_RENDERER_WEBGL); }
      this.software = /swiftshader|llvmpipe|softpipe|basic render/i.test(name);     // no GPU: the CPU draws every pixel
      this.setup();
    }

    setup() {
      const { gl } = this;
      gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float');
      this.parallel = gl.getExtension('KHR_parallel_shader_compile');
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);   // one triangle that covers the screen
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      this.targets = null; this.ready = false; this.frame = 0; this.fences = [];
      if (!this.canRender(gl.RGBA16F, gl.HALF_FLOAT)) throw new Error('this GPU cannot render to half-float textures');
      this.programs = { skyBake: new Program(gl, 'skyBake', SKY_BAKE), discBake: new Program(gl, 'discBake', DISC_BAKE), trace: new Program(gl, 'trace', TRACE),
        resolve: new Program(gl, 'resolve', RESOLVE), pick: new Program(gl, 'bloomPick', BLOOM_PICK), down: new Program(gl, 'bloomDown', BLOOM_DOWN),
        up: new Program(gl, 'bloomUp', BLOOM_UP), composite: new Program(gl, 'composite', COMPOSITE)
      };
    }

    canRender(format, type) {
      const { gl } = this, t = this.target(4, 4, format, type);
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
      const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      this.free(t); return ok;
    }

    /* Shaders compile in the background where the browser supports it; poll this once per frame. */
    poll() {
      if (this.ready) return true;
      const { gl } = this, all = Object.values(this.programs);
      if (this.parallel && !all.every(p => gl.getProgramParameter(p.p, this.parallel.COMPLETION_STATUS_KHR))) return false;
      all.forEach(p => p.finish());
      this.bake();
      return (this.ready = true);
    }

    bake() {
      const { gl } = this, size = this.software ? 256 : 512, tex = this.skyMap = gl.createTexture(), fbo = gl.createFramebuffer();
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, tex);
      gl.texStorage2D(gl.TEXTURE_CUBE_MAP, Math.log2(size) + 1, gl.RGBA8, size, size);
      gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      for (let face = 0; face < 6; face++) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, tex, 0);
        this.programs.skyBake.draw({ fbo, w: size, h: size }, { uFace: face, uSize: size, 'uGalaxies[0]': galaxies() });
      }
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, tex);
      gl.generateMipmap(gl.TEXTURE_CUBE_MAP);

      const w = 1024, h = 512, disc = this.discMap = gl.createTexture(), aniso = gl.getExtension('EXT_texture_filter_anisotropic');
      gl.bindTexture(gl.TEXTURE_2D, disc);
      gl.texStorage2D(gl.TEXTURE_2D, 11, gl.RGBA8, w, h);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, disc, 0);
      this.programs.discBake.draw({ fbo, w, h }, { uSize: [w, h] });
      gl.bindTexture(gl.TEXTURE_2D, disc);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
      gl.deleteFramebuffer(fbo);
    }

    target(w, h, format, type) {
      const { gl } = this, tex = gl.createTexture(), fbo = gl.createFramebuffer();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, format, w, h, 0, gl.RGBA, type, null);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      return { tex, fbo, w, h };
    }
    free(t) { this.gl.deleteFramebuffer(t.fbo); this.gl.deleteTexture(t.tex); }

    resize(w, h) {
      if (this.targets && this.targets.w === w && this.targets.h === h) return;
      const { gl } = this, make = (w, h) => this.target(w, h, gl.RGBA16F, gl.HALF_FLOAT);
      const old = this.targets;
      this.canvas.width = w; this.canvas.height = h;
      // The bloom pyramid has a fixed size, so the glow looks the same at every resolution scale.
      const sizes = [360, 180, 90, 45, 23].map(y => [Math.max(4, Math.round(y * w / h)), y]);
      this.targets = { w, h, scene: make(w, h), history: [make(w, h), make(w, h)], down: sizes.map(s => make(...s)), up: sizes.slice(0, -1).map(s => make(...s)) };
      if (!old) { this.frame = 0; return; }
      if (this.frame) {                 // carry the accumulated image over, so a change of resolution is not visible
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, old.history[(this.frame - 1) % 2 ? 0 : 1].fbo);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.targets.history[(this.frame - 1) % 2 ? 0 : 1].fbo);
        gl.blitFramebuffer(0, 0, old.w, old.h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.LINEAR);
      }
      [old.scene, ...old.history, ...old.down, ...old.up].forEach(t => this.free(t));
    }

    /* view: { time, az, el, dist, tanX, tanY, shiftY, pixel, low, test, blend, clamp, still, stretch }
       blend: weight of this frame against the previous ones (1 = no temporal anti-aliasing); clamp: see RESOLVE */
    render(view) {
      const { programs, targets } = this, { w, h } = targets, n = this.frame++;
      const ce = Math.cos(view.el), se = Math.sin(view.el), ca = Math.cos(view.az), sa = Math.sin(view.az);
      const cam = [view.dist * ce * sa, view.dist * se, view.dist * ce * ca];
      const basis = [ca, 0, -sa, -se * sa, ce, -se * ca, -ce * sa, -se, -ce * ca];   // right, up, forward
      const mode = view.test ? 1 : 0, blend = n ? view.blend : 1;
      const k = view.still ? n : n % 64, jitter = view.blend === 1 ? [0, 0] : [halton(k + 1, 2) - 0.5, halton(k + 1, 3) - 0.5];

      programs.trace.draw(targets.scene, {
        uRes: [w, h], uJitter: jitter, uCam: cam, uBasis: basis,
        uLens: [view.tanX, view.tanY, 0, view.shiftY], uPixel: view.pixel,
        uStep: view.low ? PHYS.LOW_STEP : PHYS.STEP, uSteps: view.low ? PHYS.LOW_MAX_STEPS : PHYS.MAX_STEPS,
        uTime: view.time * LOOK.GAS_SPEED + 400, uDetail: view.low ? 0 : 1,
        uMode: mode, uSky: this.skyMap, uDisc: this.discMap
      });
      const [now, before] = n % 2 ? targets.history : [targets.history[1], targets.history[0]];
      const shadow = Math.asin(Math.sqrt(27 * (1 - 2 / view.dist)) / view.dist);                   // its angular radius
      programs.resolve.draw(now, { uScene: targets.scene.tex, uHistory: n ? before.tex : targets.scene.tex, uBlend: blend, uClamp: view.clamp || 0,
        uRing: [w / 2, h / 2 * (1 + view.shiftY), Math.tan(shadow) / view.tanY * h / 2] });

      const { down, up } = targets, texel = t => [1 / t.w, 1 / t.h];
      if (!mode) {
        programs.pick.draw(down[0], { uTex: now.tex, uTexel: texel(down[0]) });
        for (let i = 1; i < down.length; i++) programs.down.draw(down[i], { uTex: down[i - 1].tex, uTexel: texel(down[i]) });
        for (let i = up.length - 1; i >= 0; i--) {
          const from = i === up.length - 1 ? down[i + 1] : up[i + 1];
          programs.up.draw(up[i], { uTex: from.tex, uFine: down[i].tex, uTexel: texel(up[i]), uFrom: texel(from), uWide: 0.9 });
        }
      }
      programs.composite.draw(null, { uScene: now.tex, uBloom: up[0].tex, uRes: [w, h], uMode: mode, uFrame: view.still ? 1 : n & 1023, uStretch: view.stretch || 0 });
      this.fences.push(this.gl.fenceSync(this.gl.SYNC_GPU_COMMANDS_COMPLETE, 0)); this.gl.flush();
    }

    /* True while two frames are still queued on the GPU: rendering more would only add lag. */
    busy() {
      const { gl, fences } = this;
      while (fences.length && gl.getSyncParameter(fences[0], gl.SYNC_STATUS) === gl.SIGNALED) gl.deleteSync(fences.shift());
      return fences.length > 1;
    }
  }

  const halton = (i, base) => { let r = 0, k = 1; while (i) { k /= base; r += k * (i % base); i = Math.floor(i / base); } return r; };

  /* ---------- Adaptive resolution ----------
   * Feed it the time between rendered frames; it answers with a resolution scale. Pure logic, no WebGL.
   * Too slow: step down at once. A steady trickle of late frames: down by one. Smooth for a while: up by one.
   * A scale that proved too slow is tried again after 20 s, then 40 s, 80 s ... so it settles instead of oscillating. */
  class AdaptiveScale {
    constructor(start) {
      this.scale = start;
      this.low = false;                 // lowest tier: fewer steps, less noise detail
      this.stuck = false;               // hopeless (software rendering): show a still frame instead
      this.budget = 1000 / 60;          // ms per frame we aim for
      this.miss = 0;                    // share of time lost in late frames, averaged over about 4 s
      this.since = 0;                   // when the current scale was chosen
      this.times = []; this.total = 0; this.clock = 0;
      this.calm = 0; this.ceiling = AdaptiveScale.MAX; this.retry = 0; this.wait = 20000; this.bad = 0;
      this.proven = 0;                  // the last scale that ran smoothly for a while
    }

    /* Returns true when scale or tier changed. */
    feed(ms) {
      this.clock += ms; this.total += ms; this.times.push(ms);
      this.miss += ((ms > 1.4 * this.budget ? 1 : 0) - this.miss) * Math.min(1, ms / 4000);
      while (this.times.length > 8 && this.total - this.times[0] > 700) this.total -= this.times.shift();
      const n = this.times.length;
      if (!(n >= 8 && this.total >= 650) && !(n >= 3 && this.total >= 1200)) return false;   // window not full yet

      const kept = [...this.times].sort((a, b) => a - b).slice(0, Math.max(2, Math.floor(n * 0.92)));  // ignore the odd hiccup
      const load = kept.reduce((a, b) => a + b) / kept.length / this.budget;
      if (load > 1.2 || this.miss > 0.1) return this.slower(load);
      this.bad = 0;
      if (load < 1.08 && this.miss < 0.05) return this.faster(ms);
      this.calm = 0; return false;
    }

    slower(load) {
      const { STEP, MIN } = AdaptiveScale, old = this.scale;
      if (this.clock - this.since > 15000) this.wait = 20000;    // it ran fine until now, so something else got in the way: retry soon
      this.reset(); this.since = this.clock;
      if (old > MIN) {                  // cost grows with the pixel count, so aim for scale / sqrt(load), in steps of 0.05
        const steps = Math.min(4, Math.max(1, Math.round((old - old / Math.sqrt(load)) / STEP)));
        const retried = this.proven && this.proven < old;     // a step up that failed: go back to where it was fine
        this.scale = retried ? this.proven : Math.max(MIN, round(old - steps * STEP));
        this.proven = 0;
        this.ceiling = round(Math.max(MIN, old - STEP)); this.hold();
        return true;
      }
      if (!this.low) { this.low = true; this.hold(); return true; }
      if (load > 3 && ++this.bad >= 2) return (this.stuck = true);      // under 20 fps even now
      return false;
    }

    faster(ms) {
      this.calm += ms;
      if (this.calm < (this.wait > 20000 ? 2000 : 400)) return false;      // climb quickly until something proves too slow
      this.proven = this.scale;
      if (this.low) {
        if (this.clock < this.retry) return false;
        this.low = false; this.reset(); this.since = this.clock; return true;
      }
      if (this.scale >= this.ceiling) {
        if (this.ceiling >= AdaptiveScale.MAX || this.clock < this.retry) return false;
        this.ceiling = round(this.ceiling + AdaptiveScale.STEP);
      }
      this.scale = round(this.scale + AdaptiveScale.STEP); this.reset(); this.since = this.clock;
      return true;
    }

    hold() { this.retry = this.clock + this.wait; this.wait = Math.min(this.wait * 2, 320000); }
    reset() { this.times = []; this.total = 0; this.calm = 0; this.miss = 0; }
  }
  AdaptiveScale.MIN = 0.3; AdaptiveScale.MAX = 1; AdaptiveScale.STEP = 0.05;
  const round = x => Math.round(x * 100) / 100;

  const api = { PHYS, LOOK, VIEW, tanHalfHeight, idlePath, AdaptiveScale, Renderer };
  root.BlackHole = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

})(typeof window !== 'undefined' ? window : globalThis);
