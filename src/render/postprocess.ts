import { SAND } from '../config'
import type { SandCamera } from './camera'
import type { Daylight } from './daylight'
import type { WaveResetState } from '../reset/effect'
import { WAVE_RESET } from '../reset/effect'
import { WATER_CAUSTIC_FORMAT, WATER_FIELD_FORMAT, WATER_FIELD_RESOLUTION, waterCausticShader, waterFieldShader, waterOverlayShader } from './water-reset'

// Depth of field: a thin lens focused on the middle of the bed. Each pixel's
// distance comes from the camera ray meeting the bed plane, which every
// sculpture stays close to, so no depth buffer is needed. Blur radius is
// circle-of-confusion scale × |1 - focus distance / distance|, in pixels.
const legacyEncodeShader = `
@group(0) @binding(0) var sourceTexture: texture_2d<f32>;
struct Lens { eye: vec4f, forward: vec4f, right: vec4f, up: vec4f, focus: vec4f }
@group(0) @binding(1) var<uniform> lens: Lens;
@group(0) @binding(2) var lensSampler: sampler;
struct VertexOutput { @builtin(position) clip: vec4f }
@vertex fn vertex(@builtin(vertex_index) index: u32) -> VertexOutput {
  let positions = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var output: VertexOutput;
  output.clip = vec4f(positions[index], 0.0, 1.0);
  return output;
}
fn toneMap(color: vec3f) -> vec3f {
  return clamp((color * (2.51 * color + 0.03)) / (color * (2.43 * color + 0.59) + 0.14), vec3f(0.0), vec3f(1.0));
}
fn toSrgb(color: vec3f) -> vec3f {
  return select(color * 12.92, 1.055 * pow(max(color, vec3f(0.0)), vec3f(1.0 / 2.4)) - 0.055, color > vec3f(0.0031308));
}
fn blurRadius(pixel: vec2f) -> f32 {
  let size = lens.focus.zw;
  let ndc = vec2f(2.0 * pixel.x / size.x - 1.0, 1.0 - 2.0 * pixel.y / size.y);
  let ray = lens.forward.xyz + ndc.x * lens.eye.w * lens.forward.w * lens.right.xyz + ndc.y * lens.eye.w * lens.up.xyz;
  let distance = length(ray) * (lens.right.w - lens.eye.y) / min(ray.y, -1e-4);
  return lens.focus.y * abs(1.0 - lens.focus.x / distance);
}
@fragment fn fragment(input: VertexOutput) -> @location(0) vec4f {
  let pixel = vec2i(input.clip.xy);
  var radiance = textureLoad(sourceTexture, pixel, 0).rgb;
  let radius = blurRadius(input.clip.xy);
  // Gathered in linear light, so bright highlights open into soft discs.
  if (radius > 0.4) {
    let texel = 1.0 / lens.focus.zw;
    var sum = radiance;
    for (var tap = 1u; tap <= 12u; tap++) {
      let angle = f32(tap) * 2.39996323;
      let offset = vec2f(cos(angle), sin(angle)) * (radius * sqrt(f32(tap) / 12.0));
      sum += textureSampleLevel(sourceTexture, lensSampler, (input.clip.xy + offset) * texel, 0.0).rgb;
    }
    radiance = sum / 13.0;
  }
  // The blur radius rides along in alpha (in units of 8 px) for the glints.
  return vec4f(toSrgb(toneMap(radiance)), min(radius / 8.0, 1.0));
}
`

const postShader = `
// texel = (1/width, 1/height, width, height); light.x = how much night it is.
struct PostView { texel: vec4f, light: vec4f }
@group(0) @binding(0) var postSampler: sampler;
@group(0) @binding(1) var sourceTexture: texture_2d<f32>;
@group(0) @binding(2) var<uniform> postView: PostView;
@group(0) @binding(3) var glintTexture: texture_2d<f32>;
struct VertexOutput { @builtin(position) clip: vec4f, @location(0) uv: vec2f }
@vertex fn vertex(@builtin(vertex_index) index: u32) -> VertexOutput {
  let positions = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  let clip = positions[index];
  var output: VertexOutput;
  output.clip = vec4f(clip, 0.0, 1.0);
  output.uv = clip * vec2f(0.5, -0.5) + vec2f(0.5);
  return output;
}
fn luminance(color: vec3f) -> f32 {
  return dot(color, vec3f(0.2126, 0.7152, 0.0722));
}
fn bright(color: vec3f) -> vec3f {
  let threshold = 0.925;
  let knee = 0.035;
  let luma = luminance(color);
  let weight = smoothstep(threshold - knee, threshold + knee, luma);
  return color * max((luma - threshold) / max(luma, 0.0001), 0.0) * weight;
}
fn filmicGrade(color: vec3f, uv: vec2f) -> vec3f {
  let sourceLuma = max(luminance(color), 0.0001);
  let contrastCurve = sourceLuma * sourceLuma * (3.0 - 2.0 * sourceLuma);
  let gradedLuma = mix(sourceLuma, contrastCurve, 0.24);
  var graded = color * (gradedLuma / sourceLuma);

  let gradedGray = vec3f(luminance(graded));
  graded = mix(gradedGray, graded, 0.95);

  let mood = smoothstep(0.12, 0.86, gradedLuma);
  let shadowTone = vec3f(0.965, 0.985, 1.025);
  let highlightTone = vec3f(1.035, 1.005, 0.955);
  graded *= mix(shadowTone, highlightTone, mood);

  let centered = uv * 2.0 - 1.0;
  let vignette = 1.0 - smoothstep(0.36, 1.18, dot(centered, centered)) * 0.10;
  graded *= vignette;
  return clamp(graded, vec3f(0.0), vec3f(1.0));
}
@fragment fn fragment(input: VertexOutput) -> @location(0) vec4f {
  let texel = postView.texel.xy;
  let viewport = max(postView.texel.zw, vec2f(1.0));
  let portraitTame = 1.0 - smoothstep(0.70, 1.10, viewport.x / viewport.y);
  let source = textureSample(sourceTexture, postSampler, input.uv);
  let base = source.rgb;
  // Out of focus, a sparkle spreads into a dimmer disc of the lens's blur.
  let defocus = 1.0 + source.a * 4.0;
  let glintTexel = texel * mix(1.0, 0.58, portraitTame) * defocus;
  let glintGain = mix(1.0, 0.62, portraitTame) / (defocus * defocus);
  let offsets = array<vec2f, 16>(
    vec2f(1.3, 0.0), vec2f(-1.3, 0.0), vec2f(0.0, 1.3), vec2f(0.0, -1.3),
    vec2f(1.0, 1.0), vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(-1.0, -1.0),
    vec2f(3.1, 0.0), vec2f(-3.1, 0.0), vec2f(0.0, 3.1), vec2f(0.0, -3.1),
    vec2f(5.4, 0.0), vec2f(-5.4, 0.0), vec2f(0.0, 5.4), vec2f(0.0, -5.4)
  );
  let weights = array<f32, 16>(0.13, 0.13, 0.13, 0.13, 0.105, 0.105, 0.105, 0.105, 0.065, 0.065, 0.065, 0.065, 0.028, 0.028, 0.028, 0.028);
  var bloom = vec3f(0.0);
  for (var index = 0u; index < 16u; index++) {
    bloom += bright(textureSample(sourceTexture, postSampler, input.uv + offsets[index] * texel).rgb) * weights[index];
  }
  let bloomed = clamp(base + bloom * 2.15, vec3f(0.0), vec3f(1.0));
  var color = filmicGrade(bloomed, input.uv);
  // Moonlight reads blue to night-adapted eyes and colors fade: sand and its
  // shadows cool toward a lifted blue-grey. Saturated light (glowing plankton)
  // keeps its own color.
  let night = postView.light.x;
  if (night > 0.0) {
    let luma = luminance(color);
    let chroma = length(color - vec3f(luma));
    let moonlit = clamp(vec3f(luma) * vec3f(0.74, 0.9, 1.22) * 1.1 + vec3f(0.004, 0.009, 0.02), vec3f(0.0), vec3f(1.0));
    color = mix(color, moonlit, night * 0.75 * (1.0 - smoothstep(0.08, 0.22, chroma)));
  }

  let glintCenter = textureSample(glintTexture, postSampler, input.uv).r * glintGain;

  let hx1p = textureSample(glintTexture, postSampler, input.uv + vec2f(glintTexel.x, 0.0)).r * glintGain;
  let hx1m = textureSample(glintTexture, postSampler, input.uv - vec2f(glintTexel.x, 0.0)).r * glintGain;
  let hy1p = textureSample(glintTexture, postSampler, input.uv + vec2f(0.0, glintTexel.y)).r * glintGain;
  let hy1m = textureSample(glintTexture, postSampler, input.uv - vec2f(0.0, glintTexel.y)).r * glintGain;
  let hx2p = textureSample(glintTexture, postSampler, input.uv + vec2f(glintTexel.x * 2.0, 0.0)).r * glintGain;
  let hx2m = textureSample(glintTexture, postSampler, input.uv - vec2f(glintTexel.x * 2.0, 0.0)).r * glintGain;
  let hy2p = textureSample(glintTexture, postSampler, input.uv + vec2f(0.0, glintTexel.y * 2.0)).r * glintGain;
  let hy2m = textureSample(glintTexture, postSampler, input.uv - vec2f(0.0, glintTexel.y * 2.0)).r * glintGain;
  let hx3p = textureSample(glintTexture, postSampler, input.uv + vec2f(glintTexel.x * 3.0, 0.0)).r * glintGain;
  let hx3m = textureSample(glintTexture, postSampler, input.uv - vec2f(glintTexel.x * 3.0, 0.0)).r * glintGain;
  let hy3p = textureSample(glintTexture, postSampler, input.uv + vec2f(0.0, glintTexel.y * 3.0)).r * glintGain;
  let hy3m = textureSample(glintTexture, postSampler, input.uv - vec2f(0.0, glintTexel.y * 3.0)).r * glintGain;
  let hx4p = textureSample(glintTexture, postSampler, input.uv + vec2f(glintTexel.x * 4.5, 0.0)).r * glintGain;
  let hx4m = textureSample(glintTexture, postSampler, input.uv - vec2f(glintTexel.x * 4.5, 0.0)).r * glintGain;
  let hy4p = textureSample(glintTexture, postSampler, input.uv + vec2f(0.0, glintTexel.y * 4.5)).r * glintGain;
  let hy4m = textureSample(glintTexture, postSampler, input.uv - vec2f(0.0, glintTexel.y * 4.5)).r * glintGain;

  let d11 = textureSample(glintTexture, postSampler, input.uv + glintTexel).r * glintGain;
  let d12 = textureSample(glintTexture, postSampler, input.uv + vec2f(-glintTexel.x, glintTexel.y)).r * glintGain;
  let d13 = textureSample(glintTexture, postSampler, input.uv + vec2f(glintTexel.x, -glintTexel.y)).r * glintGain;
  let d14 = textureSample(glintTexture, postSampler, input.uv - glintTexel).r * glintGain;
  let d21 = textureSample(glintTexture, postSampler, input.uv + glintTexel * 2.0).r * glintGain;
  let d22 = textureSample(glintTexture, postSampler, input.uv + vec2f(-glintTexel.x * 2.0, glintTexel.y * 2.0)).r * glintGain;
  let d23 = textureSample(glintTexture, postSampler, input.uv + vec2f(glintTexel.x * 2.0, -glintTexel.y * 2.0)).r * glintGain;
  let d24 = textureSample(glintTexture, postSampler, input.uv - glintTexel * 2.0).r * glintGain;
  let d31 = textureSample(glintTexture, postSampler, input.uv + glintTexel * 3.0).r * glintGain;
  let d32 = textureSample(glintTexture, postSampler, input.uv + vec2f(-glintTexel.x * 3.0, glintTexel.y * 3.0)).r * glintGain;
  let d33 = textureSample(glintTexture, postSampler, input.uv + vec2f(glintTexel.x * 3.0, -glintTexel.y * 3.0)).r * glintGain;
  let d34 = textureSample(glintTexture, postSampler, input.uv - glintTexel * 3.0).r * glintGain;

  let crossTight = (hx1p + hx1m + hy1p + hy1m) * 0.20
    + (hx2p + hx2m + hy2p + hy2m) * 0.14
    + (hx3p + hx3m + hy3p + hy3m) * 0.09;
  let crossSoft = (hx1p + hx1m + hy1p + hy1m) * 0.18
    + (hx2p + hx2m + hy2p + hy2m) * 0.17
    + (hx3p + hx3m + hy3p + hy3m) * 0.13
    + (hx4p + hx4m + hy4p + hy4m) * 0.08;
  let diagonal = (d11 + d12 + d13 + d14) * 0.14
    + (d21 + d22 + d23 + d24) * 0.11
    + (d31 + d32 + d33 + d34) * 0.08;
  let star = crossTight + diagonal * 0.55;
  let smear = crossSoft * 0.56 + diagonal * 0.48;

  let coreMask = smoothstep(0.010, 0.038, glintCenter);
  let streakMask = smoothstep(0.010, 0.080, star + glintCenter * 0.18);
  let smearMask = smoothstep(0.008, 0.070, smear + glintCenter * 0.22);
  let warmWhite = vec3f(1.0, 0.998, 0.988);
  let solarTint = vec3f(1.0, 0.992, 0.95);
  var composite = color + solarTint * smear * mix(0.16, 0.08, portraitTame);
  composite += warmWhite * star * mix(0.10, 0.05, portraitTame);
  composite = mix(composite, warmWhite, coreMask * mix(0.82, 0.50, portraitTame));
  composite += solarTint * streakMask * mix(0.07, 0.035, portraitTame);
  composite += vec3f(1.0, 0.99, 0.94) * smearMask * mix(0.06, 0.03, portraitTame);
  return vec4f(clamp(composite, vec3f(0.0), vec3f(1.0)), 1.0);
}
`

// Aperture of the virtual camera: f/8 keeps the middle of the tray crisp and
// softens its near and far edges as a close-up photograph would.
const LENS = { fNumber: 8 } as const

export const HDR_SCENE_FORMAT: GPUTextureFormat = 'rgba16float'
export const GLINT_FORMAT: GPUTextureFormat = 'r16float'

export class SandPostProcess {
  private readonly uniform: GPUBuffer
  private readonly lensUniform: GPUBuffer
  private readonly overlayUniform: GPUBuffer
  private readonly sampler: GPUSampler
  private readonly legacyEncodeModule: GPUShaderModule
  private readonly postModule: GPUShaderModule
  private readonly waterFieldModule: GPUShaderModule
  private readonly waterCausticModule: GPUShaderModule
  private readonly overlayModule: GPUShaderModule
  private legacyEncodePipeline!: GPURenderPipeline
  private postPipeline!: GPURenderPipeline
  private waterFieldPipeline!: GPURenderPipeline
  private waterCausticPipeline!: GPURenderPipeline
  private overlayPipeline!: GPURenderPipeline
  private legacyEncodeGroup!: GPUBindGroup
  private postGroup!: GPUBindGroup
  private waterFieldGroup!: GPUBindGroup
  private waterCausticGroup!: GPUBindGroup
  private overlayGroup!: GPUBindGroup
  private hdrScene?: GPUTexture
  private hdrSceneView?: GPUTextureView
  private glintScene?: GPUTexture
  private glintSceneView?: GPUTextureView
  private legacyScene?: GPUTexture
  private legacySceneView?: GPUTextureView
  private compositeScene?: GPUTexture
  private compositeSceneView?: GPUTextureView
  private readonly waterSurfaceField: GPUTexture
  private readonly waterSurfaceFieldView: GPUTextureView
  private readonly waterMotionField: GPUTexture
  private readonly waterMotionFieldView: GPUTextureView
  private readonly waterCausticField: GPUTexture
  private readonly waterCausticFieldView: GPUTextureView
  private waveActive = false
  private width = 0
  private height = 0

  private readonly device: GPUDevice
  private readonly legacyFormat: GPUTextureFormat
  private readonly targetFormat: GPUTextureFormat

  constructor(device: GPUDevice, legacyFormat: GPUTextureFormat, targetFormat: GPUTextureFormat) {
    this.device = device
    this.legacyFormat = legacyFormat
    this.targetFormat = targetFormat
    this.uniform = device.createBuffer({ label: 'Filmic post uniform', size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    this.lensUniform = device.createBuffer({ label: 'Depth of field lens', size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    this.overlayUniform = device.createBuffer({ label: 'Wave overlay uniform', size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    this.sampler = device.createSampler({ label: 'Filmic post sampler', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' })
    this.waterSurfaceField = device.createTexture({
      label: 'Reset water surface field', size: [WATER_FIELD_RESOLUTION, WATER_FIELD_RESOLUTION], format: WATER_FIELD_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    })
    this.waterSurfaceFieldView = this.waterSurfaceField.createView()
    this.waterMotionField = device.createTexture({
      label: 'Reset water motion field', size: [WATER_FIELD_RESOLUTION, WATER_FIELD_RESOLUTION], format: WATER_FIELD_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    })
    this.waterMotionFieldView = this.waterMotionField.createView()
    this.waterCausticField = device.createTexture({
      label: 'Reset water caustic field', size: [WATER_FIELD_RESOLUTION, WATER_FIELD_RESOLUTION], format: WATER_CAUSTIC_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    })
    this.waterCausticFieldView = this.waterCausticField.createView()
    this.legacyEncodeModule = device.createShaderModule({ label: 'Legacy display encode WGSL', code: legacyEncodeShader })
    this.postModule = device.createShaderModule({ label: 'Filmic post WGSL', code: postShader })
    this.waterFieldModule = device.createShaderModule({ label: 'Reset water field WGSL', code: waterFieldShader })
    this.waterCausticModule = device.createShaderModule({ label: 'Reset water caustic WGSL', code: waterCausticShader })
    this.overlayModule = device.createShaderModule({ label: 'Wave overlay WGSL', code: waterOverlayShader })
  }

  async initialize() {
    [this.legacyEncodePipeline, this.postPipeline, this.waterFieldPipeline, this.waterCausticPipeline, this.overlayPipeline] = await Promise.all([
      this.device.createRenderPipelineAsync({ label: 'Legacy display encode', layout: 'auto',
        vertex: { module: this.legacyEncodeModule, entryPoint: 'vertex' },
        fragment: { module: this.legacyEncodeModule, entryPoint: 'fragment', targets: [{ format: this.legacyFormat }] },
        primitive: { topology: 'triangle-list' },
      }),
      this.device.createRenderPipelineAsync({ label: 'Filmic post process', layout: 'auto',
        vertex: { module: this.postModule, entryPoint: 'vertex' },
        fragment: { module: this.postModule, entryPoint: 'fragment', targets: [{ format: this.targetFormat }] },
        primitive: { topology: 'triangle-list' },
      }),
      this.device.createRenderPipelineAsync({ label: 'Reset water field', layout: 'auto',
        vertex: { module: this.waterFieldModule, entryPoint: 'vertex' },
        fragment: { module: this.waterFieldModule, entryPoint: 'fragment', targets: [{ format: WATER_FIELD_FORMAT }, { format: WATER_FIELD_FORMAT }] },
        primitive: { topology: 'triangle-list' },
      }),
      this.device.createRenderPipelineAsync({ label: 'Reset water caustics', layout: 'auto',
        vertex: { module: this.waterCausticModule, entryPoint: 'vertex' },
        fragment: { module: this.waterCausticModule, entryPoint: 'fragment', targets: [{ format: WATER_CAUSTIC_FORMAT }] },
        primitive: { topology: 'triangle-list' },
      }),
      this.device.createRenderPipelineAsync({ label: 'Wave overlay composite', layout: 'auto',
        vertex: { module: this.overlayModule, entryPoint: 'vertex' },
        fragment: { module: this.overlayModule, entryPoint: 'fragment', targets: [{ format: this.targetFormat }] },
        primitive: { topology: 'triangle-list' },
      }),
    ])
    this.waterFieldGroup = this.device.createBindGroup({ layout: this.waterFieldPipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: this.overlayUniform } },
    ] })
    this.waterCausticGroup = this.device.createBindGroup({ layout: this.waterCausticPipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: this.overlayUniform } },
      { binding: 1, resource: this.sampler },
      { binding: 2, resource: this.waterSurfaceFieldView },
      { binding: 3, resource: this.waterMotionFieldView },
    ] })
  }

  resize(width: number, height: number) {
    if (width === this.width && height === this.height) return
    this.hdrScene?.destroy()
    this.glintScene?.destroy()
    this.legacyScene?.destroy()
    this.compositeScene?.destroy()
    this.width = width
    this.height = height
    this.hdrScene = this.device.createTexture({ label: 'Linear HDR scene color', size: [width, height], format: HDR_SCENE_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    this.hdrSceneView = this.hdrScene.createView()
    this.glintScene = this.device.createTexture({ label: 'Reflective mineral HDR glints', size: [width, height], format: GLINT_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    this.glintSceneView = this.glintScene.createView()
    this.legacyScene = this.device.createTexture({ label: 'Legacy display scene color', size: [width, height], format: this.legacyFormat, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    this.legacySceneView = this.legacyScene.createView()
    this.compositeScene = this.device.createTexture({ label: 'Filmic composite scene color', size: [width, height], format: this.targetFormat, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    this.compositeSceneView = this.compositeScene.createView()
    this.legacyEncodeGroup = this.device.createBindGroup({ layout: this.legacyEncodePipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: this.hdrSceneView },
      { binding: 1, resource: { buffer: this.lensUniform } },
      { binding: 2, resource: this.sampler },
    ] })
    this.postGroup = this.device.createBindGroup({ layout: this.postPipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: this.sampler },
      { binding: 1, resource: this.legacySceneView },
      { binding: 2, resource: { buffer: this.uniform } },
      { binding: 3, resource: this.glintSceneView },
    ] })
    this.overlayGroup = this.device.createBindGroup({ layout: this.overlayPipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: this.overlayUniform } },
      { binding: 1, resource: this.sampler },
      { binding: 2, resource: this.compositeSceneView },
      { binding: 3, resource: this.waterSurfaceFieldView },
      { binding: 4, resource: this.waterCausticFieldView },
    ] })
    this.device.queue.writeBuffer(this.uniform, 0, new Float32Array([1 / width, 1 / height, width, height]))
  }

  setWaveState(waveState: WaveResetState, camera: SandCamera, daylight: Daylight) {
    this.setLens(camera)
    this.device.queue.writeBuffer(this.uniform, 16, new Float32Array([daylight.night, 0, 0, 0]))
    this.waveActive = waveState.active
    const data = new Float32Array([
      ...camera.eye, camera.tanHalfFov,
      ...camera.forward, camera.aspect,
      ...camera.right, 0,
      ...camera.up, 0,
      waveState.active ? 1 : 0, waveState.currentBaseFront, waveState.time, SAND.extent * 0.5,
      WAVE_RESET.shorelineFeather, WAVE_RESET.foamWidth, WAVE_RESET.foamTrail, WAVE_RESET.waterOpacity,
      WAVE_RESET.waterTintStrength, WAVE_RESET.washGloss, WAVE_RESET.rippleScale, WAVE_RESET.rippleDrift,
      ...daylight.direction, daylight.night,
      ...daylight.sun, 0,
      ...daylight.sky, 0,
    ])
    this.device.queue.writeBuffer(this.overlayUniform, 0, data)
  }

  private setLens(camera: SandCamera) {
    // A 35 mm-format camera with the view's field of view, stopped down to
    // LENS.fNumber: blur diameter on the sensor over sensor height, as a radius in pixels.
    const sensor = 0.024
    const focal = sensor / 2 / camera.tanHalfFov
    const scale = focal / LENS.fNumber * focal / (camera.distance - focal) / sensor * this.height / 2
    this.device.queue.writeBuffer(this.lensUniform, 0, new Float32Array([
      ...camera.eye, camera.tanHalfFov,
      ...camera.forward, camera.aspect,
      ...camera.right, SAND.depth,
      ...camera.up, 0,
      camera.distance, scale, this.width, this.height,
    ]))
  }

  get target() {
    if (!this.hdrSceneView) throw new Error('Post process textures are not initialized.')
    return this.hdrSceneView
  }

  get glintTarget() {
    if (!this.glintSceneView) throw new Error('Post process textures are not initialized.')
    return this.glintSceneView
  }

  encode(encoder: GPUCommandEncoder, target: GPUTextureView) {
    if (!this.legacySceneView || !this.compositeSceneView) throw new Error('Post process textures are not initialized.')
    const encodePass = encoder.beginRenderPass({ label: 'Legacy display encode', colorAttachments: [{ view: this.legacySceneView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0.55, g: 0.44, b: 0.29, a: 1 } }] })
    encodePass.setPipeline(this.legacyEncodePipeline)
    encodePass.setBindGroup(0, this.legacyEncodeGroup)
    encodePass.draw(3)
    encodePass.end()

    if (this.waveActive) {
      const fieldPass = encoder.beginRenderPass({ label: 'Reset water fields', colorAttachments: [
        { view: this.waterSurfaceFieldView, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
        { view: this.waterMotionFieldView, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
      ] })
      fieldPass.setPipeline(this.waterFieldPipeline)
      fieldPass.setBindGroup(0, this.waterFieldGroup)
      fieldPass.draw(3)
      fieldPass.end()

      const causticPass = encoder.beginRenderPass({ label: 'Reset water caustics', colorAttachments: [
        { view: this.waterCausticFieldView, clearValue: { r: 1, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
      ] })
      causticPass.setPipeline(this.waterCausticPipeline)
      causticPass.setBindGroup(0, this.waterCausticGroup)
      causticPass.draw(3)
      causticPass.end()
    }

    const postTarget = this.waveActive ? this.compositeSceneView : target
    const postPass = encoder.beginRenderPass({ label: 'Filmic composite', colorAttachments: [{ view: postTarget, clearValue: { r: 0.55, g: 0.44, b: 0.29, a: 1 }, loadOp: 'clear', storeOp: 'store' }] })
    postPass.setPipeline(this.postPipeline)
    postPass.setBindGroup(0, this.postGroup)
    postPass.draw(3)
    postPass.end()

    if (this.waveActive) {
      const overlayPass = encoder.beginRenderPass({ label: 'Wave overlay composite', colorAttachments: [{ view: target, clearValue: { r: 0.55, g: 0.44, b: 0.29, a: 1 }, loadOp: 'clear', storeOp: 'store' }] })
      overlayPass.setPipeline(this.overlayPipeline)
      overlayPass.setBindGroup(0, this.overlayGroup)
      overlayPass.draw(3)
      overlayPass.end()
    }
  }

  dispose() {
    this.hdrScene?.destroy()
    this.glintScene?.destroy()
    this.legacyScene?.destroy()
    this.compositeScene?.destroy()
    this.waterSurfaceField.destroy()
    this.waterMotionField.destroy()
    this.waterCausticField.destroy()
    this.uniform.destroy()
    this.lensUniform.destroy()
    this.overlayUniform.destroy()
  }
}
