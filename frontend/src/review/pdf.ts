/**
 * The only module that talks to PDF.js, loaded on demand so the library (and its
 * worker) is not part of the main bundle. Tests replace this module.
 */

export type PdfPage = {
  /** Page size in points at 0° rotation. */
  width: number
  height: number
  /** Draws the page and resolves with the size in CSS pixels. Reject with `{name: 'RenderingCancelledException'}` when cancelled. */
  render(canvas: HTMLCanvasElement, zoom: number, rotation: number): { promise: Promise<void>; cancel(): void }
}

export type PdfDocument = {
  numPages: number
  getPage(pageNumber: number): Promise<PdfPage>
  destroy(): void
}

export async function openPdf(url: string): Promise<PdfDocument> {
  const pdfjs = await import('pdfjs-dist')
  const worker = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default
  pdfjs.GlobalWorkerOptions.workerSrc = worker
  const task = pdfjs.getDocument({ url })
  const doc = await task.promise
  return {
    numPages: doc.numPages,
    destroy: () => void task.destroy(),
    async getPage(pageNumber) {
      const page = await doc.getPage(pageNumber)
      const own = page.rotate
      const unrotated = page.getViewport({ scale: 1, rotation: own })
      return {
        width: unrotated.width,
        height: unrotated.height,
        render(canvas, zoom, rotation) {
          const viewport = page.getViewport({ scale: zoom, rotation: (own + rotation) % 360 })
          const ratio = window.devicePixelRatio || 1
          canvas.width = Math.floor(viewport.width * ratio)
          canvas.height = Math.floor(viewport.height * ratio)
          canvas.style.width = `${Math.floor(viewport.width)}px`
          canvas.style.height = `${Math.floor(viewport.height)}px`
          const task = page.render({
            canvas,
            viewport,
            transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
          })
          return { promise: task.promise, cancel: () => task.cancel() }
        },
      }
    },
  }
}
