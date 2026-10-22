import { WATER, WATER_OPTICS } from '../config'

// The rounded waterline: water within `height` (m) of its edge curves down to
// meet wet sand at `contactAngle` (rad).
const MENISCUS = { height: 0.0008, contactAngle: 0.7 }

const vector = (values: readonly number[]) => `vec3f(${values.map((value) => value.toFixed(4)).join(', ')})`

// Light wind ripples on open water: wavelength (m), heading (rad) and
// amplitude (m). They travel at half the capillary-gravity phase speed, which
// keeps their shimmer readable at display frame rates.
const BREEZE = [
  { length: 0.036, heading: 0.6, amplitude: 0.0005 },
  { length: 0.023, heading: 1.05, amplitude: 0.0003 },
  { length: 0.016, heading: 0.1, amplitude: 0.00018 },
  { length: 0.0115, heading: 1.5, amplitude: 0.0001 },
  { length: 0.0085, heading: 0.35, amplitude: 0.00007 },
]
const breezeWaves = BREEZE.map(({ length, heading, amplitude }, index) => {
  const k = 2 * Math.PI / length
  const omega = 0.5 * Math.sqrt(9.81 * k + 7.28e-5 * k ** 3)
  return `vec4f(${Math.cos(heading).toFixed(5)}, ${Math.sin(heading).toFixed(5)}, ${k.toFixed(3)}, ${omega.toFixed(4)}), vec4f(${amplitude}, ${(index * 2.39).toFixed(3)}, 0.0, 0.0)`
}).join(',\n    ')

// Standing water drawn as its own optical layer over the sand. The bed's
// fragment is where the eye ray meets the sand; when that point is under the
// water the ray first crossed the water surface, so the surface is shaded
// there and the sand is shaded where the refracted ray lands. Requires the
// surface shader's bed, moisture, lighting and view bindings.
export const waterSurfaceWgsl = `
const waterIor = ${WATER_OPTICS.ior};
const waterAbsorption = ${vector(WATER_OPTICS.absorption)};
const waterSilt = ${vector(WATER_OPTICS.silt)};
// (level, depth) of a bed cell's water surface: groundwater stands at the table
// in anything dug below it, and a film lies on the sand above it.
fn waterCell(cell: vec2i) -> vec2f {
  let height = cellAt(cell).x;
  var level = height + max(0.0, moistureCell(cell) - 1.0) * ${WATER.filmThickness};
  if (height < ${WATER.waterTable.toFixed(6)}) { level = max(level, ${WATER.waterTable.toFixed(6)}); }
  return vec2f(level, level - height);
}
fn waterAt(position: vec2f) -> vec2f {
  let coordinate = (position / view.grid.y + 0.5) * view.grid.x - 0.5;
  let cell = vec2i(floor(coordinate));
  let blend = fract(coordinate);
  return mix(mix(waterCell(cell), waterCell(cell + vec2i(1, 0)), blend.x),
    mix(waterCell(cell + vec2i(0, 1)), waterCell(cell + vec2i(1, 1)), blend.x), blend.y);
}
// Ripples run on a grid of half the bed's resolution.
fn rippleResolution() -> f32 {
  return max(1.0, floor(view.grid.x / 2.0));
}
fn rippleCell(cell: vec2i) -> f32 {
  let side = i32(rippleResolution());
  let bounded = clamp(cell, vec2i(0), vec2i(side - 1));
  return rippleField[u32(bounded.y * side + bounded.x)].x;
}
fn rippleAt(position: vec2f) -> f32 {
  let coordinate = (position / view.grid.y + 0.5) * rippleResolution() - 0.5;
  let cell = vec2i(floor(coordinate));
  let blend = fract(coordinate);
  return mix(mix(rippleCell(cell), rippleCell(cell + vec2i(1, 0)), blend.x),
    mix(rippleCell(cell + vec2i(0, 1)), rippleCell(cell + vec2i(1, 1)), blend.x), blend.y);
}
// Wind ripples: height, gradient (x, z) and Laplacian, all analytic.
fn breeze(position: vec2f, time: f32) -> vec4f {
  let waves = array<vec4f, ${BREEZE.length * 2}>(
    ${breezeWaves});
  var result = vec4f(0.0);
  for (var wave = 0u; wave < ${BREEZE.length}u; wave++) {
    let shape = waves[wave * 2u];
    let amplitude = waves[wave * 2u + 1u];
    let phase = dot(shape.xy, position) * shape.z - shape.w * time + amplitude.y;
    let crest = amplitude.x * sin(phase);
    result += vec4f(crest, shape.xy * (amplitude.x * shape.z * cos(phase)), -crest * shape.z * shape.z);
  }
  return result;
}
struct WaterSurface {
  /** 0 on dry or damp sand, 1 under water; blends the waterline. */
  amount: f32,
  /** Where the eye ray crosses the water surface. */
  surface: vec3f,
  normal: vec3f,
  /** Where the refracted ray meets the sand. */
  floor: vec3f,
  /** Path lengths through the water toward the eye and toward the sun. */
  viewPath: f32,
  sunPath: f32,
  /** Sunlight on the sand focused or spread by the surface's curvature. */
  caustic: f32,
}
fn waterSurfaceFor(world: vec3f, time: f32) -> WaterSurface {
  var water = WaterSurface(0.0, world, vec3f(0.0, 1.0, 0.0), world, 0.0, 0.0, 1.0);
  // Standing water always lifts moisture past saturation (groundwater floods
  // anything below the table), so dry and damp sand stop after four reads.
  let coordinate = (world.xz / view.grid.y + 0.5) * view.grid.x - 0.5;
  let cell = vec2i(floor(coordinate));
  let wettest = max(max(moistureCell(cell), moistureCell(cell + vec2i(1, 0))),
    max(moistureCell(cell + vec2i(0, 1)), moistureCell(cell + vec2i(1, 1))));
  if (wettest <= 1.0) { return water; }
  let here = waterAt(world.xz);
  let depth = here.x - world.y;
  if (depth <= 0.0 || here.y <= 0.0) { return water; }
  water.amount = smoothstep(0.00002, 0.00016, depth);
  let towardSand = normalize(world - view.eye.xyz);
  let surface = view.eye.xyz + towardSand * ((here.x - view.eye.y) / towardSand.y);
  water.surface = surface;
  // Surface slope: the water level (a film follows the sand under it), the
  // simulated waves, and wind ripples where the water is deep enough for them.
  let spacing = view.grid.y / view.grid.x;
  let east = waterAt(surface.xz + vec2f(spacing, 0.0));
  let west = waterAt(surface.xz - vec2f(spacing, 0.0));
  let south = waterAt(surface.xz + vec2f(0.0, spacing));
  let north = waterAt(surface.xz - vec2f(0.0, spacing));
  let levelSlope = vec2f(east.x - west.x, south.x - north.x) / (2.0 * spacing);
  // Surface tension rounds the waterline: where the water thins out toward its
  // edge the surface curves down to meet the sand at its contact angle, and
  // that rim catches the low sky and the sun. Elsewhere the level is flat.
  let shoaling = vec2f(east.y - west.y, south.y - north.y) / (2.0 * spacing);
  let rim = (1.0 - smoothstep(0.0, ${MENISCUS.height}, depth)) * smoothstep(0.04, 0.16, length(shoaling));
  let outward = -shoaling / max(length(shoaling), 1e-6);
  let rippleSpacing = view.grid.y / rippleResolution();
  let rippleGradient = vec2f(rippleAt(surface.xz + vec2f(rippleSpacing, 0.0)) - rippleAt(surface.xz - vec2f(rippleSpacing, 0.0)),
    rippleAt(surface.xz + vec2f(0.0, rippleSpacing)) - rippleAt(surface.xz - vec2f(0.0, rippleSpacing))) / (2.0 * rippleSpacing);
  // Real ripples break before they steepen much; so does the drawn surface
  // where a scoop churns the water.
  let rippleSlope = rippleGradient * min(1.0, 0.35 / max(length(rippleGradient), 1e-6));
  let openWater = smoothstep(0.0015, 0.012, here.y);
  let wind = breeze(surface.xz, time) * openWater;
  // The level's slope is steep only across the waterline's single cell.
  let slope = clamp(levelSlope, vec2f(-0.2), vec2f(0.2)) * (1.0 - rim) + outward * (${Math.tan(MENISCUS.contactAngle).toFixed(4)} * rim) + rippleSlope + wind.yz;
  water.normal = normalize(vec3f(-slope.x, 1.0, -slope.y));
  // Refract into the water and find the sand, refining once against the bed.
  let refracted = refract(towardSand, water.normal, 1.0 / waterIor);
  let descent = max(-refracted.y, 0.2);
  var bottom = surface + refracted * ((surface.y - world.y) / descent);
  bottom.y = stateAt(bottom.xz).x;
  bottom = surface + refracted * (max(surface.y - bottom.y, 0.0) / descent);
  bottom.y = min(stateAt(bottom.xz).x, surface.y);
  water.floor = bottom;
  water.viewPath = length(surface - bottom);
  // Sunlight reaching the sand entered the surface up-sun of it; the surface's
  // curvature there focuses it (a crest is a converging lens) or spreads it.
  let light = normalize(view.light.xyz);
  let sunInWater = refract(-light, vec3f(0.0, 1.0, 0.0), 1.0 / waterIor);
  let column = surface.y - bottom.y;
  water.sunPath = column / max(-sunInWater.y, 0.1);
  let entry = bottom.xz - sunInWater.xz * water.sunPath;
  let rippleCurvature = (rippleAt(entry + vec2f(rippleSpacing, 0.0)) + rippleAt(entry - vec2f(rippleSpacing, 0.0))
    + rippleAt(entry + vec2f(0.0, rippleSpacing)) + rippleAt(entry - vec2f(0.0, rippleSpacing)) - 4.0 * rippleAt(entry)) / (rippleSpacing * rippleSpacing);
  let curvature = rippleCurvature + breeze(entry, time).w * openWater;
  water.caustic = 1.0 / max(1.0 + column * (1.0 - 1.0 / waterIor) * curvature, 0.22);
  return water;
}
// Sky seen in the water, or the pool's own wall where the mirror ray hits it.
fn waterReflection(surface: vec3f, direction: vec3f) -> vec3f {
  let limit = view.grid.y * 0.5;
  for (var probe = 1u; probe <= 6u; probe++) {
    let distance = 0.0018 * f32(probe * probe);
    let point = surface + direction * distance;
    if (any(abs(point.xz) > vec2f(limit))) { break; }
    if (stateAt(point.xz).x > point.y) {
      let lit = illuminationAt(point.xz);
      let wall = mix(vec3f(0.59, 0.435, 0.25), view.tint.rgb * 0.45, view.material.x) * vec3f(0.52, 0.49, 0.45);
      return wall * (view.sun.rgb * lit.x * 0.35 + environment(vec3f(0.0, 1.0, 0.0)) * lit.y * 0.4);
    }
  }
  return environment(direction);
}
`
