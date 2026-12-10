// Demo images: a synthetic panoramic radiograph (drawn, not a real patient) and the design system's
// occlusal photo. Used by demo.mjs only.
import sharp from 'sharp';
import { readFile } from 'node:fs/promises';

/** A panoramic-looking picture: bone, 32 teeth with roots, a filling on 16, a root canal on 46. */
export async function syntheticPanoramic() {
  const W = 2400, H = 1100, cx = W / 2;
  const teeth = [];
  const order = [8, 7, 6, 5, 4, 3, 2, 1, 1, 2, 3, 4, 5, 6, 7, 8];
  order.forEach((n, i) => {
    const side = i < 8 ? 'R' : 'L';
    const x = cx + (i - 7.5) * 112;
    const curve = ((i - 7.5) / 7.5) ** 2;
    const width = n >= 6 ? 96 : n >= 4 ? 74 : 62;
    for (const jaw of ['U', 'L']) {
      const crownY = jaw === 'U' ? 470 - curve * 70 : 610 + curve * 70;
      const rootLen = n === 3 ? 230 : n >= 6 ? 170 : 190;
      const dir = jaw === 'U' ? -1 : 1;
      const quadrant = jaw === 'U' ? (side === 'R' ? 1 : 2) : (side === 'R' ? 4 : 3);
      teeth.push({ x, crownY, width, rootLen, dir, fdi: quadrant * 10 + n, molar: n >= 6 });
    }
  });
  const g = (v) => `rgb(${v},${v},${v})`;
  const parts = teeth.map((t) => {
    const crownH = 120, top = t.dir < 0 ? t.crownY - crownH : t.crownY;
    const rootStart = t.dir < 0 ? top : top + crownH;
    const roots = (t.molar ? [-0.28, 0.28] : [0]).map((o) => {
      const rx = t.x + o * t.width, tip = rootStart + t.dir * t.rootLen;
      return `<path d="M${rx - 16} ${rootStart} Q${rx} ${tip + t.dir * 20} ${rx + 16} ${rootStart} Z" fill="${g(150)}"/>`;
    }).join('');
    let extra = '';
    if (t.fdi === 16) extra = `<rect x="${t.x - 26}" y="${top + 10}" width="52" height="40" rx="12" fill="${g(250)}"/>`;
    if (t.fdi === 46) extra = `<rect x="${t.x - 34}" y="${top + 14}" width="68" height="48" rx="14" fill="${g(245)}"/>` +
      [-0.28, 0.28].map((o) => `<path d="M${t.x + o * t.width} ${rootStart} L${t.x + o * t.width} ${rootStart + t.dir * (t.rootLen - 12)}" stroke="${g(250)}" stroke-width="9"/>`).join('');
    return `${roots}<rect x="${t.x - t.width / 2}" y="${top}" width="${t.width}" height="${crownH}" rx="30" fill="${g(205)}"/>
      <rect x="${t.x - t.width / 2 + 12}" y="${top + 26}" width="${t.width - 24}" height="${crownH - 52}" rx="18" fill="${g(120)}"/>${extra}`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
    <defs>
      <radialGradient id="bg" cx="50%" cy="50%" r="70%"><stop offset="0" stop-color="${g(70)}"/><stop offset="1" stop-color="${g(8)}"/></radialGradient>
      <filter id="soft"><feGaussianBlur stdDeviation="3"/></filter>
      <filter id="grain"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="7"/><feColorMatrix type="saturate" values="0"/>
        <feComponentTransfer><feFuncA type="table" tableValues="0 0.18"/></feComponentTransfer></filter>
    </defs>
    <rect width="${W}" height="${H}" fill="url(#bg)"/>
    <path d="M220 300 Q${cx} 120 ${W - 220} 300 L${W - 260} 520 Q${cx} 380 260 520 Z" fill="${g(95)}" filter="url(#soft)"/>
    <path d="M200 580 Q${cx} 760 ${W - 200} 580 L${W - 120} 860 Q${cx} 1080 120 860 Z" fill="${g(105)}" filter="url(#soft)"/>
    <g filter="url(#soft)">${parts}</g>
    <rect width="${W}" height="${H}" filter="url(#grain)"/>
  </svg>`;
  return sharp(Buffer.from(svg)).toColourspace('b-w').png().toBuffer();
}

export async function occlusalPhoto() {
  return readFile(new URL('../../../packages/design-system/assets/Odontogram/jaw-occlusal.jpg', import.meta.url));
}
