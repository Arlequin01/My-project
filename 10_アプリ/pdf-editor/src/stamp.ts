/** 印影（透過PNG）を Canvas で生成する */

export type StampShape = 'round' | 'square' | 'date';

export interface StampOptions {
  shape: StampShape;
  /** 丸印・角印の文字 */
  text: string;
  /** データ印 上段 */
  top: string;
  /** データ印 中段（日付文字列、整形済み） */
  date: string;
  /** データ印 下段 */
  bottom: string;
  color: string;
}

const STAMP_FONT =
  // 印影は明朝体。Mac=ヒラギノ明朝、Windows=游明朝（無ければMS明朝）を使う
  '"Hiragino Mincho ProN","Hiragino Mincho Pro","Yu Mincho","YuMincho","游明朝","游明朝体","MS PMincho","MS Mincho","ＭＳ 明朝","IPAexMincho","IPAMincho","Noto Serif JP","Noto Serif CJK JP",serif';

const PX = 600; // 生成解像度（一辺のピクセル数）

/** 縦書き時に90度回転させる文字（長音・ダッシュ等） */
const ROTATE_IN_VERTICAL = new Set(['ー', '－', '—', '―', '‐', '-', '～', '〜', '…']);

function font(size: number) {
  return `bold ${size}px ${STAMP_FONT}`;
}

/** 1文字をセル(cx,cy,w,h)いっぱいに描く。横幅は縦横比を変えてフィットさせる（はんこ風） */
function drawCharInCell(
  ctx: CanvasRenderingContext2D,
  ch: string,
  cx: number,
  cy: number,
  w: number,
  h: number,
  vertical: boolean,
) {
  const size = h * 0.92;
  ctx.save();
  ctx.translate(cx, cy);
  if (vertical && ROTATE_IN_VERTICAL.has(ch)) ctx.rotate(Math.PI / 2);
  ctx.font = font(size);
  const m = ctx.measureText(ch);
  const mw = m.width || size;
  const sx = Math.min(1.6, Math.max(0.5, (w * 0.94) / mw));
  ctx.scale(sx, 1);
  ctx.fillText(ch, 0, 0);
  ctx.restore();
}

/** 横一行を最大幅 maxW に収まるよう縮小して描く */
function drawFitLine(
  ctx: CanvasRenderingContext2D,
  text: string,
  cx: number,
  cy: number,
  maxW: number,
  size: number,
) {
  if (!text) return;
  ctx.save();
  ctx.font = font(size);
  const w = ctx.measureText(text).width;
  ctx.translate(cx, cy);
  if (w > maxW) ctx.scale(maxW / w, 1);
  ctx.fillText(text, 0, 0);
  ctx.restore();
}

export function renderStamp(opt: StampOptions): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = PX;
  c.height = PX;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = opt.color;
  ctx.strokeStyle = opt.color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const mid = PX / 2;
  const chars = Array.from(opt.text.trim());

  if (opt.shape === 'square') {
    const lw = PX * 0.055;
    ctx.lineWidth = lw;
    const pad = lw / 2 + PX * 0.01;
    ctx.strokeRect(pad, pad, PX - pad * 2, PX - pad * 2);
    const inner = PX - (pad + lw / 2) * 2 - PX * 0.07;
    const x0 = mid - inner / 2;
    const y0 = mid - inner / 2;
    const n = chars.length;
    if (n === 0) return c;
    if (n > 16) {
      drawFitLine(ctx, chars.join(''), mid, mid, inner, inner * 0.3);
      return c;
    }
    const rows = n <= 3 ? n : Math.ceil(Math.sqrt(n));
    const cols = Math.ceil(n / rows);
    const cw = inner / cols;
    const ch = inner / rows;
    chars.forEach((s, i) => {
      const col = Math.floor(i / rows); // 右の列から
      const row = i % rows;
      const cx = x0 + inner - cw * (col + 0.5);
      const cy = y0 + ch * (row + 0.5);
      drawCharInCell(ctx, s, cx, cy, cw, ch, true);
    });
    return c;
  }

  // 丸印・データ印 共通の外周
  const lw = PX * (opt.shape === 'date' ? 0.04 : 0.05);
  const R = PX / 2 - lw / 2 - PX * 0.01;
  ctx.lineWidth = lw;
  ctx.beginPath();
  ctx.arc(mid, mid, R, 0, Math.PI * 2);
  ctx.stroke();
  const r = R - lw / 2; // 内側半径
  const D = r * 2;

  if (opt.shape === 'date') {
    const lineOff = D * 0.17;
    const half = (d: number) => Math.sqrt(Math.max(0, r * r - d * d));
    ctx.lineWidth = PX * 0.025;
    for (const sgn of [-1, 1]) {
      const y = mid + sgn * lineOff;
      const hw = half(lineOff);
      ctx.beginPath();
      ctx.moveTo(mid - hw, y);
      ctx.lineTo(mid + hw, y);
      ctx.stroke();
    }
    drawFitLine(ctx, opt.top.trim(), mid, mid - D * 0.3, 2 * half(D * 0.38) * 0.92, D * 0.2);
    drawFitLine(ctx, opt.date.trim(), mid, mid, 2 * half(D * 0.1) * 0.86, D * 0.17);
    drawFitLine(ctx, opt.bottom.trim(), mid, mid + D * 0.3, 2 * half(D * 0.38) * 0.92, D * 0.2);
    return c;
  }

  // 丸印
  const n = chars.length;
  if (n === 0) return c;
  if (n <= 3) {
    // 縦書き
    const ch = Math.min((D * 0.74) / n, D * 0.58);
    const cw = n === 1 ? D * 0.58 : n === 2 ? D * 0.5 : D * 0.4;
    chars.forEach((s, i) => {
      const cy = mid + (i - (n - 1) / 2) * ch;
      drawCharInCell(ctx, s, mid, cy, cw, ch, true);
    });
  } else if (n === 4) {
    // 2×2（右列→左列）
    const cell = D * 0.34;
    chars.forEach((s, i) => {
      const col = Math.floor(i / 2);
      const row = i % 2;
      const cx = mid + (col === 0 ? 0.5 : -0.5) * cell;
      const cy = mid + (row === 0 ? -0.5 : 0.5) * cell;
      drawCharInCell(ctx, s, cx, cy, cell, cell, true);
    });
  } else {
    drawFitLine(ctx, chars.join(''), mid, mid, D * 0.84, D * 0.3);
  }
  return c;
}

/** 日付の書式 */
export type DateFormat = 'ymd' | 'yy' | 'wareki';

export function formatStampDate(iso: string, fmt: DateFormat): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return iso;
  const [, y, mo, d] = m;
  const yy = Number(y);
  if (fmt === 'yy') return `${y.slice(2)}.${mo}.${d}`;
  if (fmt === 'wareki') {
    // 令和は 2019-05-01 から。それより前の日付は西暦で表記する
    if (iso >= '2019-05-01') return `R${yy - 2018}.${mo}.${d}`;
    return `${y}.${mo}.${d}`;
  }
  return `${y}.${mo}.${d}`;
}

export function todayIso(): string {
  const t = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}
