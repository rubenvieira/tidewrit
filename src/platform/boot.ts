import type { InterfaceElements } from '../ui/interface'

export class BootMonitor {
  private currentStage = 'Starting'
  private failure: Error | undefined
  private stop: (() => void) | undefined
  private adapter = 'unavailable'
  private readonly ui: InterfaceElements

  constructor(ui: InterfaceElements) { this.ui = ui }
  stage(stage: string) { this.assertHealthy(); this.currentStage = stage; this.ui.status.textContent = `${stage}…` }
  setAdapter(description: string) { this.adapter = description }
  setStop(stop: () => void) { this.stop = stop }
  assertHealthy() { if (this.failure) throw this.failure }

  async run(start: () => Promise<void>) {
    try {
      await start()
      this.assertHealthy()
      this.currentStage = 'Running'
      this.ui.overlay.classList.add('ready')
      this.ui.overlay.setAttribute('aria-hidden', 'true')
    } catch (error) { this.fail(error) }
  }

  fail(reason: unknown) {
    if (this.failure) return
    const error = reason instanceof Error ? reason : new Error(String(reason))
    this.failure = error
    this.stop?.()
    this.ui.overlay.classList.remove('ready')
    this.ui.overlay.classList.add('failed')
    this.ui.overlay.removeAttribute('aria-hidden')
    this.ui.title.textContent = 'Watch the tide.'
    this.ui.status.textContent = 'The interactive sand needs hardware-accelerated WebGPU. You can play the short film here or try again with graphics acceleration enabled.'
    // Leave the film completely unloaded during successful boots.
    this.ui.film.poster = 'https://cdn.rubenv.net/tide-writ/cover-poster-1792178664.jpg'
    this.ui.film.src = 'https://cdn.rubenv.net/tide-writ/cover-loop-1792178664.mp4'
    this.ui.preview.hidden = false
    for (const child of this.ui.root.children) {
      if (child instanceof HTMLElement && child !== this.ui.overlay) child.inert = true
    }
    this.ui.film.focus()
    this.ui.diagnostics.textContent = [
      `Stage: ${this.currentStage}`, `Error: ${error.message}`,
      `Viewport: ${window.innerWidth} × ${window.innerHeight}; device DPR: ${window.devicePixelRatio}`,
      `Drawing buffer: ${this.ui.canvas.width} × ${this.ui.canvas.height}`,
      `Adapter: ${this.adapter}`, `Platform: ${navigator.userAgent}`,
    ].join('\n')
    console.error(`[Tidewrit: ${this.currentStage}]`, error)
  }
}
