import { RIPPLES, WATER } from '../config'
import { checkedShader } from '../platform/shader'

/** Ripple cells along one side of the bed: one per 2x2 block of bed cells. */
export const rippleResolution = (resolution: number) => Math.max(1, Math.floor(resolution / 2))

// Ripple cell = (surface height, vertical velocity, last displacing height,
// water depth). Each ripple cell covers a 2x2 block of bed cells. The stored
// depth lets neighbors find the pool's walls from the previous substep without
// rereading the bed.
export const rippleShader = `
struct Params { grid: vec4f, physics: vec4f, tool: vec4f, material: vec4f }
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> bed: array<vec4f>;
@group(0) @binding(2) var<storage, read> moisture: array<f32>;
@group(0) @binding(3) var<storage, read> contactField: array<vec4f>;
@group(0) @binding(4) var<storage, read> rippleSource: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> rippleDestination: array<vec4f>;

fn rippleResolution() -> u32 {
  return max(1u, u32(params.grid.x) / 2u);
}
fn rippleAddress(cell: vec2i) -> u32 {
  return u32(cell.y) * rippleResolution() + u32(cell.x);
}
@compute @workgroup_size(8, 8)
fn ripple(@builtin(global_invocation_id) invocation: vec3u) {
  if (any(invocation.xy >= vec2u(rippleResolution()))) { return; }
  let cell = vec2i(invocation.xy);
  let index = rippleAddress(cell);
  let sandResolution = u32(params.grid.x);
  var height = 0.0;
  var film = 0.0;
  var stir = 0.0;
  for (var row = 0u; row < 2u; row++) {
    for (var column = 0u; column < 2u; column++) {
      let sand = (invocation.y * 2u + row) * sandResolution + invocation.x * 2u + column;
      height += bed[sand].x;
      film += max(0.0, moisture[sand] - 1.0);
      if (params.tool.x > 0.0) {
        let contact = contactField[sand];
        stir += contact.x * min(1.0, length(contact.zw) / 0.15);
      }
    }
  }
  height *= 0.25;
  film *= 0.25 * ${WATER.filmThickness};
  stir *= 0.25;
  // Groundwater stands at the table in anything dug below it; elsewhere water
  // is the film runoff leaves on the sand.
  var level = height + film;
  let pool = height < ${WATER.waterTable.toFixed(6)};
  if (pool) { level = max(level, ${WATER.waterTable.toFixed(6)}); }
  let depth = level - height;
  // Sand or water arriving under the surface displaces it. Groundwater holds a
  // pool's level, so there only the sand counts.
  let displacing = select(height + film, height, pool);
  let previous = rippleSource[index];
  if (depth < ${RIPPLES.minDepth}) {
    rippleDestination[index] = vec4f(0.0, 0.0, displacing, 0.0);
    return;
  }
  // Shallow-water waves. A dry neighbor is a wall: the surface meets it level,
  // so waves reflect from the pool's edge.
  var laplacian = 0.0;
  let offsets = array<vec2i, 4>(vec2i(1, 0), vec2i(-1, 0), vec2i(0, 1), vec2i(0, -1));
  for (var axis = 0u; axis < 4u; axis++) {
    let neighbor = cell + offsets[axis];
    if (any(neighbor < vec2i(0)) || any(neighbor >= vec2i(i32(rippleResolution())))) { continue; }
    let other = rippleSource[rippleAddress(neighbor)];
    if (other.w >= ${RIPPLES.minDepth}) { laplacian += other.x - previous.x; }
  }
  let step = params.grid.w;
  // A film on the sand is far too thin for its own shallow-water speed to
  // carry a ring anywhere visible, so waves see at least a puddle's depth.
  let speedSquared = min(9.81 * max(depth, ${RIPPLES.minWaveDepth}), ${RIPPLES.maxSpeed ** 2});
  let rippleSpacing = params.grid.y * 2.0;
  var velocity = previous.y + step * speedSquared * laplacian / (rippleSpacing * rippleSpacing);
  velocity *= exp(-step / mix(${RIPPLES.filmDamping}, ${RIPPLES.damping}, smoothstep(0.0005, 0.004, depth)));
  // Sand or water arriving under the surface lifts it by the volume it brings,
  // and a tool moving through presses it down; the wave equation then carries
  // the bump away. Sudden changes make waves: flooded sand creeping down a
  // pool's sides moves too slowly to, and would otherwise lift the surface
  // steadily. A cleared field has no displacing height yet: it starts at rest.
  var push = -stir * ${RIPPLES.contactPush} * step;
  if (previous.z > 0.0) {
    let change = displacing - previous.z;
    push += clamp(sign(change) * max(abs(change) - ${RIPPLES.creep}, 0.0), -${RIPPLES.maxPush}, ${RIPPLES.maxPush}) * ${RIPPLES.coupling};
  }
  // Settling returns any net push to the rest level. Only the surface's slope
  // and curvature are ever drawn, so an offset lingering after digging is unseen.
  let surface = clamp((previous.x + step * velocity + push) * exp(-step / ${RIPPLES.settle.toFixed(1)}), -${RIPPLES.maxHeight}, ${RIPPLES.maxHeight});
  rippleDestination[index] = vec4f(surface, velocity, displacing, depth);
}
`

/**
 * Waves on standing water. The field follows the sand state's ping-pong: each
 * substep reads [current] and writes [1 - current] after moisture transport.
 */
export class WaterRipples {
  readonly buffers: GPUBuffer[]
  private readonly resolution: number
  private pipeline!: GPUComputePipeline
  private groups: GPUBindGroup[][] = []

  private readonly device: GPUDevice
  constructor(device: GPUDevice, bedResolution: number) {
    this.device = device
    this.resolution = rippleResolution(bedResolution)
    this.buffers = [0, 1].map((index) => device.createBuffer({ label: `Water ripples ${index}`, size: this.resolution * this.resolution * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST }))
  }

  async initialize(states: GPUBuffer[], moisture: GPUBuffer[], uniforms: GPUBuffer[], contact: GPUBuffer) {
    const module = await checkedShader(this.device, 'Water ripples WGSL', rippleShader)
    this.pipeline = await this.device.createComputePipelineAsync({ label: 'Water ripples', layout: 'auto', compute: { module, entryPoint: 'ripple' } })
    // Reads the bed and moisture this substep wrote.
    this.groups = uniforms.map((uniform) => [0, 1].map((current) => this.device.createBindGroup({ layout: this.pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: uniform } },
      { binding: 1, resource: { buffer: states[1 - current] } },
      { binding: 2, resource: { buffer: moisture[1 - current] } },
      { binding: 3, resource: { buffer: contact } },
      { binding: 4, resource: { buffer: this.buffers[current] } },
      { binding: 5, resource: { buffer: this.buffers[1 - current] } },
    ] })))
  }

  encode(pass: GPUComputePassEncoder, slot: number, current: number) {
    pass.setPipeline(this.pipeline)
    pass.setBindGroup(0, this.groups[slot][current])
    pass.dispatchWorkgroups(Math.ceil(this.resolution / 8), Math.ceil(this.resolution / 8))
  }

  /** Still water: the next substep starts the field at rest. */
  clear(encoder: GPUCommandEncoder) {
    for (const buffer of this.buffers) encoder.clearBuffer(buffer)
  }

  dispose() { this.buffers.forEach((buffer) => buffer.destroy()) }
}
