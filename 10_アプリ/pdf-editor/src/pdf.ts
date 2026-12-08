import * as pdfjs from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import workerSource from 'pdfjs-dist/build/pdf.worker.min.mjs?raw';
import { cmaps, standardFonts } from 'virtual:pdfjs-assets';

/**
 * pdfjs のワーカーは単一HTML内に文字列として同梱し、Blob URL から起動する。
 * file:// で開いた場合、Blob からの「モジュール」ワーカーは Chrome 等で起動できないため、
 * 末尾の export 文を除去して「クラシック」ワーカーとして起動する（ワーカー本体は自動で初期化される）。
 */
const classicWorkerSource = workerSource.replace(/export\s*\{[^}]*\};?\s*$/, '');
const workerUrl = URL.createObjectURL(new Blob([classicWorkerSource], { type: 'text/javascript' }));
pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
try {
  pdfjs.GlobalWorkerOptions.workerPort = new Worker(workerUrl);
} catch {
  // Worker が使えない環境では pdfjs がメインスレッド処理にフォールバックする
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 同梱 CMap（日本語等の非埋め込みフォント表示に必要） */
class BundledCMapReaderFactory {
  async fetch({ name }: { name: string }) {
    const b64 = cmaps[`${name}.bcmap`];
    if (!b64) throw new Error(`CMap が見つかりません: ${name}`);
    return { cMapData: b64ToBytes(b64), isCompressed: true };
  }
}

/** 同梱 標準フォント（Helvetica 等が埋め込まれていないPDF用） */
class BundledStandardFontDataFactory {
  async fetch({ filename }: { filename: string }) {
    const b64 = standardFonts[filename];
    if (!b64) throw new Error(`標準フォントが見つかりません: ${filename}`);
    return b64ToBytes(b64);
  }
}

export async function openPdf(bytes: Uint8Array): Promise<PDFDocumentProxy> {
  const task = pdfjs.getDocument({
    // pdfjs はバッファをワーカーへ移譲（デタッチ）するため、保存用の元データとは別のコピーを渡す
    data: bytes.slice(),
    CMapReaderFactory: BundledCMapReaderFactory as never,
    StandardFontDataFactory: BundledStandardFontDataFactory as never,
    useWorkerFetch: false,
    isEvalSupported: false,
    enableXfa: false,
  });
  return task.promise;
}

export type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';
