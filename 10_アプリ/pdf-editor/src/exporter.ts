import { StaticCanvas } from 'fabric';
import { PDFDocument, degrees } from 'pdf-lib';

export interface PageAnnotations {
  /** 0始まりページ番号 */
  index: number;
  /** fabric の toJSON() 結果（座標は PDF ポイント単位、ズーム1基準） */
  json: { objects?: unknown[] } & Record<string, unknown>;
  /** 表示上（回転適用後）のページ幅・高さ [pt] */
  width: number;
  height: number;
}

/** 編集レイヤーの出力解像度（1pt あたりのピクセル数）。4 ≒ 288dpi */
const EXPORT_SCALE = 4;
/**
 * 1ページあたりの最大ピクセル数。Safari（Mac/iPad）のキャンバス上限に合わせる。
 * A4・A3 は 288dpi のまま、それより大きい図面等は自動的に解像度を下げる。
 */
const MAX_PIXELS = 16_000_000;

async function renderLayerPng(a: PageAnnotations): Promise<Uint8Array> {
  let scale = EXPORT_SCALE;
  const px = a.width * a.height * scale * scale;
  if (px > MAX_PIXELS) scale = Math.sqrt(MAX_PIXELS / (a.width * a.height));

  const el = document.createElement('canvas');
  const sc = new StaticCanvas(el, {
    width: Math.round(a.width * scale),
    height: Math.round(a.height * scale),
    enableRetinaScaling: false,
    renderOnAddRemove: false,
  });
  await sc.loadFromJSON(a.json);
  sc.backgroundColor = '';
  sc.setZoom(scale);
  sc.renderAll();
  const blob: Blob = await new Promise((resolve, reject) =>
    sc.getElement().toBlob((b) => (b ? resolve(b) : reject(new Error('PNG生成に失敗しました'))), 'image/png'),
  );
  const bytes = new Uint8Array(await blob.arrayBuffer());
  sc.dispose();
  return bytes;
}

/**
 * 元PDFの各ページに、編集レイヤー（透過PNG）を重ねて新しいPDFを作る。
 * テキストは画像として焼き込むため、フォント未埋め込みによる文字化けが起きない。
 */
export async function exportPdf(
  original: Uint8Array,
  pages: PageAnnotations[],
  onProgress?: (done: number, total: number) => void,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(original, { ignoreEncryption: true, updateMetadata: false });
  const targets = pages.filter((p) => (p.json.objects?.length ?? 0) > 0);
  let done = 0;
  for (const a of targets) {
    const page = doc.getPage(a.index);
    const png = await doc.embedPng(await renderLayerPng(a));
    const box = page.getCropBox();
    const rot = ((page.getRotation().angle % 360) + 360) % 360;
    // 表示（回転後）サイズ W×H の画像を、回転前のページ座標に逆回転して配置する
    const W = a.width;
    const H = a.height;
    if (rot === 90) {
      page.drawImage(png, { x: box.x + box.width, y: box.y, width: W, height: H, rotate: degrees(90) });
    } else if (rot === 180) {
      page.drawImage(png, { x: box.x + box.width, y: box.y + box.height, width: W, height: H, rotate: degrees(180) });
    } else if (rot === 270) {
      page.drawImage(png, { x: box.x, y: box.y + box.height, width: W, height: H, rotate: degrees(270) });
    } else {
      page.drawImage(png, { x: box.x, y: box.y, width: W, height: H });
    }
    done++;
    onProgress?.(done, targets.length);
  }
  return doc.save();
}

/** 複数のPDFを、与えた順番どおりに1つへ結合する */
export async function mergePdfs(list: Uint8Array[]): Promise<Uint8Array> {
  const out = await PDFDocument.create();
  for (const bytes of list) {
    const src = await PDFDocument.load(bytes, { updateMetadata: false });
    const pages = await out.copyPages(src, src.getPageIndices());
    pages.forEach((p) => out.addPage(p));
  }
  return out.save();
}
