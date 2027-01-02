import { toPng } from 'html-to-image';
import { logError } from '@/lib/safe-log';

const BACKGROUND = '#ffffff';
/** Browsers refuse, or silently blank, a larger canvas: a bigger graph is scaled down, never cut off. */
const MAX_SIDE = 16_000;
const MAX_AREA = 15_000_000;

/**
 * The styles the drawing uses (GraphParts.tsx, and React Flow's own layers).
 * By default the library copies every one of the browser's ~350 for every
 * element, which takes over a minute for a large graph.
 */
const DRAWN_STYLES = [
  'align-items', 'background-color', 'border-bottom-color', 'border-bottom-left-radius', 'border-bottom-right-radius', 'border-bottom-style', 'border-bottom-width',
  'border-left-color', 'border-left-style', 'border-left-width', 'border-right-color', 'border-right-style', 'border-right-width', 'border-top-color', 'border-top-left-radius',
  'border-top-right-radius', 'border-top-style', 'border-top-width', 'box-sizing', 'color', 'display', 'fill', 'flex-direction', 'font-family', 'font-size', 'font-weight', 'height',
  'justify-content', 'left', 'letter-spacing', 'line-height', 'margin-bottom', 'margin-left', 'margin-right', 'margin-top', 'min-height', 'min-width', 'overflow-x', 'overflow-y',
  'padding-bottom', 'padding-left', 'padding-right', 'padding-top', 'position', 'stroke', 'stroke-width', 'text-align', 'text-overflow', 'top', 'transform', 'transform-origin',
  'visibility', 'white-space', 'width', 'z-index',
];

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
    includeStyleProperties: DRAWN_STYLES,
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

/** `caption` in lines no wider than `room`: broken at spaces, and inside a word only when the word alone is wider. */
export function captionLines(caption: string, room: number, measure: (text: string) => number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of caption.split(' ')) {
    const longer = line ? `${line} ${word}` : word;
    if (measure(longer) <= room) {
      line = longer;
      continue;
    }
    if (line) lines.push(line);
    line = '';
    for (const character of word) {
      if (line && measure(line + character) > room) {
        lines.push(line);
        line = '';
      }
      line += character;
    }
  }
  return [...lines, line];
}

/** A short caption may be wider than a small graph; a longer one wraps. In letters' heights. */
const CAPTION_ROOM = 40;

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
  const measure = (words: string) => ctx.measureText(words).width;
  const lines = captionLines(caption, Math.max(image.width, text * CAPTION_ROOM), measure);
  const lineHeight = text * 1.3;
  const top = band + (lines.length - 1) * lineHeight;
  canvas.width = Math.ceil(Math.max(image.width, ...lines.map(measure)) + pad * 2);
  canvas.height = image.height + top + band;
  ctx.fillStyle = BACKGROUND;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.textBaseline = 'middle';
  // Setting the canvas size reset the font.
  ctx.font = `600 ${text}px ${FONT}`;
  ctx.fillStyle = '#0f172a';
  lines.forEach((words, i) => ctx.fillText(words, pad, band / 2 + i * lineHeight));
  ctx.drawImage(image, pad, top);
  ctx.font = `${Math.round(text * 0.8)}px ${FONT}`;
  ctx.fillStyle = '#475569';
  ctx.textAlign = 'right';
  const made = new Date().toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  ctx.fillText(`DevControl - ${made}`, canvas.width - pad, canvas.height - band / 2);
  return canvas.toDataURL('image/png');
}
