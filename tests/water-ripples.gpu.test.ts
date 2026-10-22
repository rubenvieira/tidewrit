import { afterAll, beforeAll, expect, test } from 'vitest'
import { create, globals } from 'webgpu'
import { RIPPLES, SAND, WATER } from '../src/config'
import { WaterRipples, rippleResolution } from '../src/simulation/ripples'

let device: GPUDevice
let gpu: GPU
const errors: string[] = []
beforeAll(async () => {
  Object.assign(globalThis, globals)
  gpu = create([])
  const adapter = await gpu.requestAdapter()
  if (!adapter) throw new Error('GPU tests require hardware WebGPU access; run outside the filesystem sandbox.')
  device = await adapter.requestDevice()
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message))
})
afterAll(() => { device?.destroy() })

const resolution = SAND.resolution
const spacing = SAND.extent / resolution
const ripples = rippleResolution(resolution)
const rippleSpacing = SAND.extent / ripples
const original = SAND.depth
// A round pool dug 3 cm deep, reaching 1 cm below the water table.
const poolRadius = 0.06
const poolFloor = WATER.waterTable - 0.01
const position = (cell: number) => (cell + 0.5) * spacing - SAND.extent / 2

/** A bed and its moisture, with the pool's groundwater standing in it. */
function pond(raise: (x: number, y: number) => number = () => 0) {
  const bed = new Float32Array(resolution * resolution * 4)
  const moisture = new Float32Array(resolution * resolution)
  for (let row = 0; row < resolution; row++) {
    for (let column = 0; column < resolution; column++) {
      const x = position(column), y = position(row)
      const index = row * resolution + column
      const inside = Math.hypot(x, y) < poolRadius
      bed[index * 4] = (inside ? poolFloor : original) + raise(x, y)
      moisture[index] = inside ? WATER.maxMoisture : 0.1
    }
  }
  return { bed, moisture }
}

async function rippleBench() {
  const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  const states = [0, 1].map(() => device.createBuffer({ size: resolution * resolution * 16, usage }))
  const moisture = [0, 1].map(() => device.createBuffer({ size: resolution * resolution * 4, usage }))
  const contact = device.createBuffer({ size: resolution * resolution * 16, usage })
  const uniform = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  // grid = (resolution, spacing, extent, step); no tool contacts.
  device.queue.writeBuffer(uniform, 0, new Float32Array([resolution, spacing, SAND.extent, SAND.step, SAND.depth, SAND.floor, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))
  const field = new WaterRipples(device, resolution)
  await field.initialize(states, moisture, [uniform], contact)
  let current = 0
  return {
    setBed({ bed, moisture: wetness }: ReturnType<typeof pond>) {
      for (const buffer of states) device.queue.writeBuffer(buffer, 0, bed)
      for (const buffer of moisture) device.queue.writeBuffer(buffer, 0, wetness)
    },
    step(count: number) {
      const encoder = device.createCommandEncoder()
      const pass = encoder.beginComputePass()
      for (let index = 0; index < count; index++) {
        field.encode(pass, 0, current)
        current = 1 - current
      }
      pass.end()
      device.queue.submit([encoder.finish()])
    },
    async read() {
      const source = field.buffers[current]!
      const staging = device.createBuffer({ size: source.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      const encoder = device.createCommandEncoder()
      encoder.copyBufferToBuffer(source, 0, staging, 0, source.size)
      device.queue.submit([encoder.finish()])
      await staging.mapAsync(GPUMapMode.READ)
      const values = new Float32Array(staging.getMappedRange()).slice()
      staging.unmap(); staging.destroy()
      return values
    },
    dispose() { field.dispose(); [...states, ...moisture, contact, uniform].forEach((buffer) => buffer.destroy()) },
  }
}

/** Sum of squared surface heights: the waves' potential energy, up to a constant. */
const energy = (field: Float32Array) => field.reduce((sum, value, index) => index % 4 === 0 ? sum + value * value : sum, 0)
/** Largest |surface height| and the distance from the pool's center where it occurs. */
function crest(field: Float32Array) {
  let height = 0, at = 0
  for (let row = 0; row < ripples; row++) {
    for (let column = 0; column < ripples; column++) {
      const value = Math.abs(field[(row * ripples + column) * 4]!)
      if (value > height) {
        height = value
        at = Math.hypot((column + 0.5) * rippleSpacing - SAND.extent / 2, (row + 0.5) * rippleSpacing - SAND.extent / 2)
      }
    }
  }
  return { height, at }
}
const steps = (seconds: number) => Math.round(seconds / SAND.step)

test('still water stays still and dry sand carries no waves', async () => {
  const bench = await rippleBench()
  try {
    bench.setBed(pond())
    bench.step(steps(2))
    const field = await bench.read()
    expect(crest(field).height).toBe(0)
    // The pool records its depth; the beach around it is dry.
    const center = (ripples / 2 * ripples + ripples / 2) * 4
    expect(field[center + 3]).toBeCloseTo(WATER.waterTable - poolFloor, 4)
    expect(field[3]).toBe(0)
    expect(errors).toEqual([])
  } finally { bench.dispose() }
})

test('sand slumping slowly into a pool makes no waves', async () => {
  const bench = await rippleBench()
  try {
    bench.setBed(pond())
    bench.step(2)
    // The floor creeps up at half the deadband's rate, for a second.
    for (let index = 1; index <= steps(1); index++) {
      bench.setBed(pond((x, y) => Math.hypot(x, y) < 0.03 ? index * RIPPLES.creep * 0.5 : 0))
      bench.step(1)
    }
    expect(crest(await bench.read()).height).toBe(0)
  } finally { bench.dispose() }
})

test('a sudden push spreads as a ring at the wave speed, stays in the pool, and dies away', async () => {
  const bench = await rippleBench()
  try {
    bench.setBed(pond())
    bench.step(2)
    // Sand dropped into the middle of the pool raises its floor 1 mm at once.
    bench.setBed(pond((x, y) => Math.hypot(x, y) < 0.006 ? 0.001 : 0))
    bench.step(1)
    const start = crest(await bench.read())
    expect(start.height).toBeGreaterThan(0)
    expect(start.height).toBeLessThanOrEqual(RIPPLES.maxHeight)

    const elapsed = 0.15
    bench.step(steps(elapsed) - 1)
    const spreading = await bench.read()
    const ring = crest(spreading)
    // 1 cm deep water carries waves at the capped speed.
    const speed = Math.min(Math.sqrt(9.81 * (WATER.waterTable - poolFloor)), RIPPLES.maxSpeed)
    expect(ring.at).toBeGreaterThan(speed * elapsed * 0.6)
    expect(ring.at).toBeLessThan(speed * elapsed * 1.4)

    bench.step(steps(1))
    const reflected = await bench.read()
    // Waves never leave the pool, and the field stays bounded.
    for (let index = 0; index < reflected.length; index += 4) {
      if (reflected[index + 3] === 0) expect(reflected[index]).toBe(0)
      expect(Math.abs(reflected[index]!)).toBeLessThanOrEqual(RIPPLES.maxHeight)
    }
    // The round wall refocuses the ring, so judge the energy, not the peak.
    bench.step(steps(4))
    expect(energy(await bench.read())).toBeLessThan(energy(spreading) * 0.05)
    expect(errors).toEqual([])
  } finally { bench.dispose() }
})
