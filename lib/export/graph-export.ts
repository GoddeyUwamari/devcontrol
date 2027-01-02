import { toPng } from 'html-to-image';
import { logError } from '@/lib/safe-log';

const BACKGROUND = '#ffffff';
/** Browsers refuse, or silently blank, a larger canvas: a bigger graph is scaled down, never cut off. */
const MAX_SIDE = 8192;
const MAX_AREA = 16_000_000;

export interface GraphPicture {
  dataUrl: string;
  /** The graph's own size; the picture has `ratio` times as many pixels. */
  width: number;
  height: number;
  ratio: number;
  /** What the picture shows, as the page names it. */
  caption: string;
}

/**
 * A picture of everything the open graph draws, whatever part of it is on
 * screen and at whatever zoom. `graphElement` is the page's graph area
 * (components/dependencies DependencyGraph and FocusGraph), which states the
 * drawing's size and caption. Only the drawing is captured, from a copy: the
 * page isn't touched, and its buttons are never in the picture.
 */
export async function captureGraph(graphElement: HTMLElement): Promise<GraphPicture> {
  const drawing = graphElement.querySelector<HTMLElement>('.react-flow__viewport, [data-graph-drawing]');
  const [width, height] = (graphElement.dataset.graphSize ?? '').split(' ').map(Number);
  if (!drawing || !(width > 0) || !(height > 0)) {
    throw new Error('Graph is empty. Add dependencies to export the graph.');
  }
  const ratio = Math.min(2, MAX_SIDE / width, MAX_SIDE / height, Math.sqrt(MAX_AREA / (width * height)));
  const dataUrl = await toPng(drawing, {
    cacheBust: true,
    width,
    height,
    pixelRatio: ratio,
    backgroundColor: BACKGROUND,
    // The copy starts at the drawing's corner at full size, not at the zoom on screen.
    style: { transform: 'none', width: `${width}px`, height: `${height}px` },
  });
  return { dataUrl, width, height, ratio, caption: graphElement.dataset.graphCaption ?? '' };
}

/** Downloads the open graph as a PNG with its caption above it. */
export async function exportGraphToPNG(graphElement: HTMLElement): Promise<void> {
  try {
    const picture = await withCaption(await captureGraph(graphElement));
    const timestamp = new Date().toISOString().slice(0, 16).replace('T', '-').replace(':', '');
    const link = document.createElement('a');
    link.download = `devcontrol-dependency-graph-${timestamp}.png`;
    link.href = picture;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } catch (error) {
    logError('PNG export failed', error);
    throw new Error(
      `Failed to export graph as PNG: ${error instanceof Error ? error.message : 'Unknown error'}`
    );
  }
}

const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

/** The caption above the graph, and where and when the picture was made below it. */
async function withCaption({ dataUrl, caption }: GraphPicture): Promise<string> {
  const image = new Image();
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error('Failed to load the graph picture'));
    image.src = dataUrl;
  });
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Your browser does not support Canvas API. Please use a modern browser.');

  // Readable on a picture of any size.
  const text = Math.max(24, Math.round(image.width / 90));
  const [pad, band] = [text, text * 2.5];
  ctx.font = `600 ${text}px ${FONT}`;
  canvas.width = Math.ceil(Math.max(image.width, Math.min(ctx.measureText(caption).width, MAX_SIDE)) + pad * 2);
  canvas.height = image.height + band * 2;
  ctx.fillStyle = BACKGROUND;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.textBaseline = 'middle';
  // Setting the canvas size reset the font.
  ctx.font = `600 ${text}px ${FONT}`;
  ctx.fillStyle = '#0f172a';
  ctx.fillText(caption, pad, band / 2, canvas.width - pad * 2);
  ctx.drawImage(image, pad, band);
  ctx.font = `${Math.round(text * 0.8)}px ${FONT}`;
  ctx.fillStyle = '#475569';
  ctx.textAlign = 'right';
  const made = new Date().toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  ctx.fillText(`DevControl - ${made}`, canvas.width - pad, canvas.height - band / 2);
  return canvas.toDataURL('image/png');
}
