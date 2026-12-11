import { randomInt } from 'node:crypto';
import sharp from 'sharp';

export interface RenderedSliderPuzzle {
  width: number;
  height: number;
  pieceWidth: number;
  pieceHeight: number;
  targetX: number;
  targetY: number;
  backgroundImageDataUrl: string;
  pieceImageDataUrl: string;
}

export interface PuzzleRenderOptions {
  width?: number;
  height?: number;
  pieceSize?: number;
}

const DEFAULT_WIDTH = 320;
const DEFAULT_HEIGHT = 160;
const PIECE_BOX = 60;
const BODY_OFFSET = 10;
const BODY_SIZE = 40;
const SCALE = 2;

interface ScenePalette {
  name: string;
  skyTop: string;
  skyMid: string;
  skyBottom: string;
  glow: string;
  ridgeFar: string;
  ridgeMid: string;
  ridgeNear: string;
  accentA: string;
  accentB: string;
}

const SCENE_PALETTES: readonly ScenePalette[] = [
  {
    name: 'nordic-dusk',
    skyTop: '#0f172a',
    skyMid: '#1e3a8a',
    skyBottom: '#38bdf8',
    glow: '#bae6fd',
    ridgeFar: '#1e293b',
    ridgeMid: '#1d4ed8',
    ridgeNear: '#0f172a',
    accentA: '#60a5fa',
    accentB: '#f8fafc'
  },
  {
    name: 'terracotta-horizon',
    skyTop: '#2e1065',
    skyMid: '#9d174d',
    skyBottom: '#fb923c',
    glow: '#fde68a',
    ridgeFar: '#581c87',
    ridgeMid: '#9a3412',
    ridgeNear: '#431407',
    accentA: '#fdba74',
    accentB: '#fef3c7'
  },
  {
    name: 'emerald-aurora',
    skyTop: '#042f2e',
    skyMid: '#0f766e',
    skyBottom: '#34d399',
    glow: '#a7f3d0',
    ridgeFar: '#115e59',
    ridgeMid: '#065f46',
    ridgeNear: '#022c22',
    accentA: '#5eead4',
    accentB: '#ecfdf5'
  },
  {
    name: 'cobalt-architecture',
    skyTop: '#172554',
    skyMid: '#2563eb',
    skyBottom: '#93c5fd',
    glow: '#e0f2fe',
    ridgeFar: '#1e40af',
    ridgeMid: '#1e3a8a',
    ridgeNear: '#0f172a',
    accentA: '#38bdf8',
    accentB: '#ffffff'
  },
  {
    name: 'amber-canyon',
    skyTop: '#1c1917',
    skyMid: '#78350f',
    skyBottom: '#f59e0b',
    glow: '#fef08a',
    ridgeFar: '#451a03',
    ridgeMid: '#92400e',
    ridgeNear: '#292524',
    accentA: '#fbbf24',
    accentB: '#fffbeb'
  },
  {
    name: 'indigo-waves',
    skyTop: '#1e1b4b',
    skyMid: '#4338ca',
    skyBottom: '#818cf8',
    glow: '#e0e7ff',
    ridgeFar: '#312e81',
    ridgeMid: '#3730a3',
    ridgeNear: '#1e1b4b',
    accentA: '#a5b4fc',
    accentB: '#eef2ff'
  }
];

function randFloat(min: number, max: number): number {
  return min + (randomInt(0, 10_000) / 10_000) * (max - min);
}

function fmt(value: number): string {
  return value.toFixed(1);
}

export interface JigsawTabs {
  top: -1 | 0 | 1;
  right: -1 | 0 | 1;
  bottom: -1 | 0 | 1;
  left: -1 | 0 | 1;
}

export function pickRandomJigsawTabs(): JigsawTabs {
  const top: -1 | 1 = randomInt(0, 2) === 0 ? 1 : -1;
  const right: -1 | 1 = randomInt(0, 2) === 0 ? 1 : -1;
  const bottom: -1 | 0 = randomInt(0, 2) === 0 ? 0 : -1;
  const left: -1 | 0 = bottom === 0 ? (randomInt(0, 2) === 0 ? -1 : 0) : 0;
  // Guarantee at least one outward tab so the piece is unmistakably a jigsaw tile.
  if (top === -1 && right === -1) {
    return { top: 1, right: -1, bottom, left };
  }
  return { top, right, bottom, left };
}

/**
 * Builds a clockwise jigsaw puzzle path inside a 60x60 local box (body 10..50).
 * Translated cleanly by (originX, originY).
 */
export function buildJigsawPath(originX: number, originY: number, tabs: JigsawTabs): string {
  const x0 = originX + BODY_OFFSET;
  const y0 = originY + BODY_OFFSET;
  const x1 = x0 + BODY_SIZE;
  const y1 = y0 + BODY_SIZE;

  const edge = (
    sx: number,
    sy: number,
    ex: number,
    ey: number,
    dir: -1 | 0 | 1
  ): string => {
    if (dir === 0) return `L${fmt(ex)} ${fmt(ey)}`;
    const dx = ex - sx;
    const dy = ey - sy;
    const len = Math.hypot(dx, dy);
    const tx = dx / len;
    const ty = dy / len;
    // Outward normal for clockwise traversal in SVG coordinates.
    const nx = ty * dir;
    const ny = -tx * dir;
    const pt = (along: number, out: number) =>
      `${fmt(sx + tx * along + nx * out)} ${fmt(sy + ty * along + ny * out)}`;

    return [
      `L${pt(14, 0)}`,
      `C${pt(15.4, 0)} ${pt(13.2, 2.8)} ${pt(13.8, 5.4)}`,
      `C${pt(14.5, 8.1)} ${pt(17.4, 8.4)} ${pt(20, 8.4)}`,
      `C${pt(22.6, 8.4)} ${pt(25.5, 8.1)} ${pt(26.2, 5.4)}`,
      `C${pt(26.8, 2.8)} ${pt(24.6, 0)} ${pt(26, 0)}`,
      `L${fmt(ex)} ${fmt(ey)}`
    ].join(' ');
  };

  return [
    `M${fmt(x0)} ${fmt(y0)}`,
    edge(x0, y0, x1, y0, tabs.top),
    edge(x1, y0, x1, y1, tabs.right),
    edge(x1, y1, x0, y1, tabs.bottom),
    edge(x0, y1, x0, y0, tabs.left),
    'Z'
  ].join(' ');
}

function buildProceduralSceneSvg(width: number, height: number): string {
  const palette = SCENE_PALETTES[randomInt(0, SCENE_PALETTES.length)];
  const sunX = randFloat(width * 0.16, width * 0.84);
  const sunY = randFloat(height * 0.16, height * 0.48);
  const sunR = randFloat(22, 36);
  const gradAngle = randomInt(0, 2) === 0 ? 'x1="0" y1="0" x2="0.25" y2="1"' : 'x1="0.85" y1="0" x2="0.15" y2="1"';

  const parts: string[] = [
    `<defs>`,
    `<linearGradient id="sky" ${gradAngle}>`,
    `<stop offset="0%" stop-color="${palette.skyTop}"/>`,
    `<stop offset="56%" stop-color="${palette.skyMid}"/>`,
    `<stop offset="100%" stop-color="${palette.skyBottom}"/>`,
    `</linearGradient>`,
    `<radialGradient id="sunGlow" cx="50%" cy="50%" r="50%">`,
    `<stop offset="0%" stop-color="${palette.glow}" stop-opacity="0.92"/>`,
    `<stop offset="45%" stop-color="${palette.accentA}" stop-opacity="0.32"/>`,
    `<stop offset="100%" stop-color="${palette.accentA}" stop-opacity="0"/>`,
    `</radialGradient>`,
    `</defs>`,
    `<rect width="${width}" height="${height}" fill="url(#sky)"/>`,
    `<circle cx="${fmt(sunX)}" cy="${fmt(sunY)}" r="${fmt(sunR * 2.4)}" fill="url(#sunGlow)"/>`,
    `<circle cx="${fmt(sunX)}" cy="${fmt(sunY)}" r="${fmt(sunR * 0.52)}" fill="${palette.accentB}" fill-opacity="0.86"/>`
  ];

  // Subtle architectural / orbital arcs in the sky for high-contrast landmark cues.
  for (let index = 0; index < 3; index += 1) {
    const cx = randFloat(width * 0.1, width * 0.9);
    const cy = randFloat(height * 0.1, height * 0.75);
    const r = randFloat(34, 96);
    parts.push(
      `<circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(r)}" fill="none" `
        + `stroke="${palette.accentB}" stroke-opacity="${fmt(randFloat(0.1, 0.22))}" `
        + `stroke-width="${fmt(randFloat(1, 2.2))}"/>`
    );
  }

  // Layered procedural mountain/wave ridges with crisp distinct silhouettes.
  const ridge = (baseY: number, amp: number, color: string, opacity: number) => {
    const steps = 6;
    const stepW = width / steps;
    let d = `M0 ${height} L0 ${fmt(baseY + randFloat(-amp * 0.5, amp * 0.5))}`;
    for (let step = 0; step < steps; step += 1) {
      const cx = step * stepW + stepW * 0.5;
      const cy = baseY + randFloat(-amp, amp);
      const ex = (step + 1) * stepW;
      const ey = baseY + randFloat(-amp * 0.6, amp * 0.6);
      d += ` Q${fmt(cx)} ${fmt(cy)} ${fmt(ex)} ${fmt(ey)}`;
    }
    d += ` L${width} ${height} Z`;
    return `<path d="${d}" fill="${color}" fill-opacity="${fmt(opacity)}"/>`;
  };

  parts.push(
    ridge(height * 0.56, 22, palette.ridgeFar, 0.72),
    ridge(height * 0.70, 20, palette.ridgeMid, 0.85),
    ridge(height * 0.84, 16, palette.ridgeNear, 0.95)
  );

  // Geometric light facets / bokeh accents so every horizontal slice has rich visual detail.
  for (let index = 0; index < 8; index += 1) {
    const px = randFloat(12, width - 12);
    const py = randFloat(12, height - 16);
    const size = randFloat(10, 24);
    const angle = randFloat(-35, 35);
    const fill = index % 2 === 0 ? palette.accentA : palette.accentB;
    parts.push(
      `<rect x="${fmt(px)}" y="${fmt(py)}" width="${fmt(size)}" height="${fmt(size * 0.58)}" `
        + `rx="3" transform="rotate(${fmt(angle)} ${fmt(px + size / 2)} ${fmt(py + size * 0.29)})" `
        + `fill="${fill}" fill-opacity="${fmt(randFloat(0.14, 0.28))}"/>`
    );
  }

  for (let index = 0; index < 22; index += 1) {
    const cx = randFloat(6, width - 6);
    const cy = randFloat(6, height - 6);
    const r = randFloat(0.9, 2.8);
    parts.push(
      `<circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(r)}" `
        + `fill="${palette.accentB}" fill-opacity="${fmt(randFloat(0.22, 0.65))}"/>`
    );
  }

  // Light sweeping horizon ribbon.
  const ribbonY1 = randFloat(height * 0.25, height * 0.72);
  const ribbonY2 = randFloat(height * 0.25, height * 0.72);
  parts.push(
    `<path d="M-8 ${fmt(ribbonY1)} C${fmt(width * 0.35)} ${fmt(randFloat(14, height - 14))} `
      + `${fmt(width * 0.65)} ${fmt(randFloat(14, height - 14))} ${width + 8} ${fmt(ribbonY2)}" `
      + `fill="none" stroke="${palette.glow}" stroke-opacity="0.45" stroke-width="2.2"/>`
  );

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width * SCALE}" height="${height * SCALE}" `
    + `viewBox="0 0 ${width} ${height}">${parts.join('')}</svg>`;
}

export async function renderSliderPuzzle(
  options: PuzzleRenderOptions = {}
): Promise<RenderedSliderPuzzle> {
  const width = options.width ?? DEFAULT_WIDTH;
  const height = options.height ?? DEFAULT_HEIGHT;
  const pieceWidth = PIECE_BOX;
  const pieceHeight = PIECE_BOX;

  const minTargetX = Math.max(96, pieceWidth + 32);
  const maxTargetX = Math.max(minTargetX + 8, width - pieceWidth - 16);
  const minTargetY = 14;
  const maxTargetY = Math.max(minTargetY + 4, height - pieceHeight - 14);

  const targetX = randomInt(minTargetX, maxTargetX + 1);
  const targetY = randomInt(minTargetY, maxTargetY + 1);
  const tabs = pickRandomJigsawTabs();

  const sceneSvg = buildProceduralSceneSvg(width, height);
  const sceneBuffer = await sharp(Buffer.from(sceneSvg))
    .png()
    .toBuffer();

  const localPath = buildJigsawPath(0, 0, tabs);
  const maskSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pieceWidth * SCALE}" height="${pieceHeight * SCALE}" `
    + `viewBox="0 0 ${pieceWidth} ${pieceHeight}"><path d="${localPath}" fill="#ffffff"/></svg>`;
  const pieceRimSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pieceWidth * SCALE}" height="${pieceHeight * SCALE}" `
    + `viewBox="0 0 ${pieceWidth} ${pieceHeight}">`
    + `<path d="${localPath}" fill="none" stroke="rgba(15,23,42,0.52)" stroke-width="2.4"/>`
    + `<path d="${localPath}" fill="none" stroke="rgba(255,255,255,0.92)" stroke-width="1.35"/>`
    + `</svg>`;

  const holePath = buildJigsawPath(targetX, targetY, tabs);
  const holeOverlaySvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * SCALE}" height="${height * SCALE}" `
    + `viewBox="0 0 ${width} ${height}">`
    + `<path d="${holePath}" fill="rgba(7,11,22,0.58)" stroke="rgba(255,255,255,0.78)" stroke-width="1.4"/>`
    + `<path d="${holePath}" fill="none" stroke="rgba(0,0,0,0.45)" stroke-width="2.6" stroke-opacity="0.35"/>`
    + `</svg>`;

  const [maskBuffer, pieceRimBuffer, holeOverlayBuffer] = await Promise.all([
    sharp(Buffer.from(maskSvg)).png().toBuffer(),
    sharp(Buffer.from(pieceRimSvg)).png().toBuffer(),
    sharp(Buffer.from(holeOverlaySvg)).png().toBuffer()
  ]);

  const [piecePng, backgroundPng] = await Promise.all([
    sharp(sceneBuffer)
      .extract({
        left: targetX * SCALE,
        top: targetY * SCALE,
        width: pieceWidth * SCALE,
        height: pieceHeight * SCALE
      })
      .ensureAlpha()
      .composite([
        { input: maskBuffer, blend: 'dest-in' },
        { input: pieceRimBuffer, blend: 'over' }
      ])
      .png({ compressionLevel: 6 })
      .toBuffer(),
    sharp(sceneBuffer)
      .composite([{ input: holeOverlayBuffer, blend: 'over' }])
      .png({ compressionLevel: 6 })
      .toBuffer()
  ]);

  return {
    width,
    height,
    pieceWidth,
    pieceHeight,
    targetX,
    targetY,
    backgroundImageDataUrl: `data:image/png;base64,${backgroundPng.toString('base64')}`,
    pieceImageDataUrl: `data:image/png;base64,${piecePng.toString('base64')}`
  };
}
