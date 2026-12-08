import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, FabricImage, FabricObject, IText, Rect, type TPointerEvent, type TPointerEventInfo } from 'fabric';
import { openPdf, type PDFDocumentProxy, type RenderTask } from './pdf';
import { exportPdf, type PageAnnotations } from './exporter';
import { formatStampDate, renderStamp, todayIso, type DateFormat, type StampShape } from './stamp';
import { Icon } from './icons';

type Tool = 'select' | 'text' | 'highlight' | 'stamp';

const FONTS = {
  gothic: {
    label: 'ゴシック',
    family:
      '"Hiragino Kaku Gothic ProN","Hiragino Sans","Yu Gothic","YuGothic","Meiryo","Noto Sans JP","Noto Sans CJK JP",sans-serif',
  },
  mincho: {
    label: '明朝',
    family: '"Hiragino Mincho ProN","Yu Mincho","YuMincho","MS PMincho","Noto Serif JP","Noto Serif CJK JP",serif',
  },
} as const;
type FontKey = keyof typeof FONTS;

const TEXT_COLORS = ['#000000', '#d0021b', '#1450c8', '#0a7d32', '#7a7a7a', '#ffffff'];
const HL_COLORS = [
  { name: '黄', value: '#ffe600' },
  { name: 'ピンク', value: '#ff5fa8' },
  { name: '水色', value: '#3fd0ff' },
  { name: '黄緑', value: '#7cfc3c' },
  { name: 'オレンジ', value: '#ff9a1f' },
];
const STAMP_COLORS = [
  { name: '朱', value: '#dc2f2f' },
  { name: '赤', value: '#c0101b' },
];
const STAMP_PRESETS = ['承認', '確認', '済', '検印', '受領', '至急'];
const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const MM_TO_PT = 72 / 25.4;
const HISTORY_LIMIT = 80;

interface PageHistory {
  stack: string[];
  redo: string[];
  count: number;
}

interface TextProps {
  font: FontKey;
  size: number;
  color: string;
  bold: boolean;
}

interface StampProps {
  shape: StampShape;
  text: string;
  top: string;
  bottom: string;
  date: string;
  dateFormat: DateFormat;
  sizeMm: number;
  color: string;
}

type SelKind = 'none' | 'text' | 'highlight' | 'stamp' | 'multi';

function fontKeyOf(family: string | undefined): FontKey {
  return family === FONTS.mincho.family ? 'mincho' : 'gothic';
}

function downloadBytes(bytes: Uint8Array, name: string) {
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export default function App() {
  // ---------- 文書状態 ----------
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [fileName, setFileName] = useState('');
  const [pageIndex, setPageIndex] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [pageSize, setPageSize] = useState({ w: 0, h: 0 });
  const [thumbs, setThumbs] = useState<string[]>([]);
  const [showThumbs, setShowThumbs] = useState(true);
  const [pageInput, setPageInput] = useState('1');

  // ---------- 編集状態 ----------
  const [tool, setTool] = useState<Tool>('select');
  const [textProps, setTextProps] = useState<TextProps>({ font: 'gothic', size: 14, color: '#000000', bold: false });
  const [hl, setHl] = useState({ color: HL_COLORS[0].value, opacity: 0.4 });
  const [stamp, setStamp] = useState<StampProps>({
    shape: 'round',
    text: '承認',
    top: '承認',
    bottom: '佐藤',
    date: todayIso(),
    dateFormat: 'ymd',
    sizeMm: 15,
    color: STAMP_COLORS[0].value,
  });
  const [selKind, setSelKind] = useState<SelKind>('none');
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [editedPages, setEditedPages] = useState<Set<number>>(new Set());
  const [dirty, setDirty] = useState(false);

  // ---------- UI状態 ----------
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; error?: boolean } | null>(null);

  // ---------- refs（fabric のイベントハンドラから最新値を参照するため） ----------
  const hostRef = useRef<HTMLDivElement>(null);
  const pdfCanvasRef = useRef<HTMLCanvasElement>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const thumbRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const fcRef = useRef<Canvas | null>(null);
  const bytesRef = useRef<Uint8Array | null>(null);
  const histRef = useRef<Map<number, PageHistory>>(new Map());
  const emptySnapRef = useRef('');
  const suspendRef = useRef(false);
  const drawRef = useRef<{ rect: Rect; x: number; y: number } | null>(null);
  const pendingRef = useRef<{ x: number; y: number; target: FabricObject | undefined } | null>(null);
  const pageIdxRef = useRef(0);
  const loadChainRef = useRef<Promise<void>>(Promise.resolve());
  const renderTaskRef = useRef<RenderTask | null>(null);
  const settingsRef = useRef({ tool, textProps, hl, stamp, showThumbs });
  settingsRef.current = { tool, textProps, hl, stamp, showThumbs };
  pageIdxRef.current = pageIndex;

  const notify = useCallback((msg: string, error = false) => {
    setToast({ msg, error });
    window.setTimeout(() => setToast((t) => (t?.msg === msg ? null : t)), error ? 6000 : 2500);
  }, []);

  // ======================================================
  // 履歴（Undo / Redo）— ページごとに fabric の JSON スナップショットを積む
  // ======================================================
  const getHist = useCallback((i: number): PageHistory => {
    let h = histRef.current.get(i);
    if (!h) {
      h = { stack: [emptySnapRef.current], redo: [], count: 0 };
      histRef.current.set(i, h);
    }
    return h;
  }, []);

  const syncHistState = useCallback(() => {
    const h = getHist(pageIdxRef.current);
    setCanUndo(h.stack.length > 1);
    setCanRedo(h.redo.length > 0);
    const edited = new Set<number>();
    histRef.current.forEach((v, k) => v.count > 0 && edited.add(k));
    setEditedPages(edited);
  }, [getHist]);

  const snapshot = useCallback(() => JSON.stringify(fcRef.current!.toObject()), []);

  const pushHistory = useCallback(() => {
    const fc = fcRef.current;
    if (!fc || suspendRef.current) return;
    const s = snapshot();
    const h = getHist(pageIdxRef.current);
    if (h.stack[h.stack.length - 1] === s) return;
    h.stack.push(s);
    if (h.stack.length > HISTORY_LIMIT) h.stack.shift();
    h.redo = [];
    h.count = fc.getObjects().length;
    setDirty(true);
    syncHistState();
  }, [getHist, snapshot, syncHistState]);

  const loadSnapshot = useCallback(
    (s: string) => {
      loadChainRef.current = loadChainRef.current.then(async () => {
        const fc = fcRef.current;
        if (!fc) return;
        suspendRef.current = true;
        try {
          fc.discardActiveObject();
          await fc.loadFromJSON(s);
          fc.requestRenderAll();
        } finally {
          suspendRef.current = false;
        }
        getHist(pageIdxRef.current).count = fc.getObjects().length;
        setSelKind('none');
        syncHistState();
      });
      return loadChainRef.current;
    },
    [getHist, syncHistState],
  );

  /** 編集中テキストを確定し、現在ページの状態を履歴へ反映する */
  const commitCurrent = useCallback(() => {
    const fc = fcRef.current;
    if (!fc) return;
    const a = fc.getActiveObject();
    if (a instanceof IText && a.isEditing) a.exitEditing();
    fc.discardActiveObject();
    fc.requestRenderAll();
    pushHistory();
  }, [pushHistory]);

  const undo = useCallback(() => {
    const fc = fcRef.current;
    if (!fc) return;
    const a = fc.getActiveObject();
    if (a instanceof IText && a.isEditing) a.exitEditing();
    const h = getHist(pageIdxRef.current);
    if (h.stack.length <= 1) return;
    h.redo.push(h.stack.pop()!);
    setDirty(true);
    void loadSnapshot(h.stack[h.stack.length - 1]);
  }, [getHist, loadSnapshot]);

  const redo = useCallback(() => {
    const fc = fcRef.current;
    if (!fc) return;
    const h = getHist(pageIdxRef.current);
    const s = h.redo.pop();
    if (!s) return;
    h.stack.push(s);
    setDirty(true);
    void loadSnapshot(s);
  }, [getHist, loadSnapshot]);

  // ======================================================
  // 選択中オブジェクトの判定と、パネル値の同期
  // ======================================================
  const refreshSelection = useCallback(() => {
    const fc = fcRef.current;
    if (!fc) return;
    const objs = fc.getActiveObjects();
    if (objs.length === 0) return setSelKind('none');
    if (objs.length > 1) return setSelKind('multi');
    const o = objs[0];
    if (o instanceof IText) {
      setSelKind('text');
      setTextProps({
        font: fontKeyOf(o.fontFamily),
        size: Math.round((o.fontSize ?? 14) * 10) / 10,
        color: typeof o.fill === 'string' ? o.fill : '#000000',
        bold: o.fontWeight === 'bold' || o.fontWeight === 700,
      });
    } else if (o instanceof FabricImage) {
      setSelKind('stamp');
    } else if (o instanceof Rect) {
      setSelKind('highlight');
      setHl({ color: typeof o.fill === 'string' ? o.fill : HL_COLORS[0].value, opacity: o.opacity ?? 0.4 });
    } else setSelKind('none');
  }, []);

  // ======================================================
  // オブジェクト生成
  // ======================================================
  const placeText = useCallback((x: number, y: number) => {
    const fc = fcRef.current!;
    const { textProps: tp } = settingsRef.current;
    const t = new IText('', {
      left: x,
      top: y - tp.size * 0.6,
      fontFamily: FONTS[tp.font].family,
      fontSize: tp.size,
      fill: tp.color,
      fontWeight: tp.bold ? 'bold' : 'normal',
      editingBorderColor: '#1473e6',
      cursorColor: '#1473e6',
    });
    suspendRef.current = true; // 入力確定時に履歴へ積む
    fc.add(t);
    suspendRef.current = false;
    fc.setActiveObject(t);
    t.enterEditing();
    t.hiddenTextarea?.focus();
    fc.requestRenderAll();
    setTool('select');
  }, []);

  const placeStamp = useCallback(
    async (x: number, y: number) => {
      const fc = fcRef.current!;
      const sp = settingsRef.current.stamp;
      const src = renderStamp({
        shape: sp.shape,
        text: sp.text,
        top: sp.top,
        bottom: sp.bottom,
        date: formatStampDate(sp.date, sp.dateFormat),
        color: sp.color,
      }).toDataURL('image/png');
      const img = await FabricImage.fromURL(src);
      const size = sp.sizeMm * MM_TO_PT;
      img.scaleToWidth(size);
      img.set({ left: x - size / 2, top: y - size / 2, opacity: 0.92 });
      fc.add(img); // object:added で履歴に積まれる
      fc.setActiveObject(img);
      fc.requestRenderAll();
      refreshSelection();
      setTool('select');
    },
    [refreshSelection],
  );

  const deleteSelected = useCallback(() => {
    const fc = fcRef.current;
    if (!fc) return;
    const objs = fc.getActiveObjects();
    if (objs.length === 0) return;
    suspendRef.current = true;
    fc.discardActiveObject();
    objs.forEach((o) => fc.remove(o));
    suspendRef.current = false;
    fc.requestRenderAll();
    pushHistory();
    setSelKind('none');
  }, [pushHistory]);

  const arrange = useCallback(
    (front: boolean) => {
      const fc = fcRef.current;
      const o = fc?.getActiveObject();
      if (!fc || !o) return;
      if (front) fc.bringObjectToFront(o);
      else fc.sendObjectToBack(o);
      fc.requestRenderAll();
      pushHistory();
    },
    [pushHistory],
  );

  // ======================================================
  // fabric キャンバス初期化（1回だけ）
  // ======================================================
  useEffect(() => {
    const host = hostRef.current!;
    const el = document.createElement('canvas');
    host.appendChild(el);
    const fc = new Canvas(el, {
      preserveObjectStacking: true,
      selectionColor: 'rgba(20,115,230,0.12)',
      selectionBorderColor: '#1473e6',
      selectionLineWidth: 1,
      stopContextMenu: true,
      fireRightClick: false,
    });
    fcRef.current = fc;
    emptySnapRef.current = JSON.stringify(fc.toObject());

    fc.on('object:added', ({ target: o }) => {
      o.set({
        transparentCorners: false,
        cornerColor: '#ffffff',
        cornerStrokeColor: '#1473e6',
        borderColor: '#1473e6',
        cornerSize: 9,
        borderScaleFactor: 1.5,
        padding: o instanceof IText ? 3 : 0,
      });
      if (o instanceof IText || o instanceof FabricImage) {
        // 縦横比が崩れないよう辺の中央ハンドルは隠す
        o.setControlsVisibility({ mt: false, mb: false, ml: false, mr: false });
      }
      if (!drawRef.current) pushHistory();
    });
    fc.on('object:removed', () => pushHistory());
    fc.on('object:modified', ({ target: o }) => {
      // テキストの拡大縮小はフォントサイズへ換算（パネルの数値と一致させる）
      if (o instanceof IText && (o.scaleX !== 1 || o.scaleY !== 1)) {
        const s = o.scaleY ?? 1;
        o.set({ fontSize: Math.round((o.fontSize ?? 14) * s * 10) / 10, scaleX: 1, scaleY: 1 });
        o.setCoords();
        fc.requestRenderAll();
      }
      pushHistory();
      refreshSelection();
    });
    fc.on('text:editing:exited', ({ target: t }) => {
      if (!t.text || t.text.trim() === '') {
        suspendRef.current = true;
        fc.remove(t);
        suspendRef.current = false;
        fc.requestRenderAll();
        setSelKind('none');
      }
      pushHistory();
    });
    fc.on('selection:created', refreshSelection);
    fc.on('selection:updated', refreshSelection);
    fc.on('selection:cleared', () => setSelKind('none'));

    fc.on('mouse:down', (opt: TPointerEventInfo<TPointerEvent>) => {
      const { tool: t, hl: h } = settingsRef.current;
      const p = opt.scenePoint;
      if (t === 'highlight') {
        const rect = new Rect({
          left: p.x,
          top: p.y,
          width: 0,
          height: 0,
          fill: h.color,
          opacity: h.opacity,
          strokeWidth: 0,
        });
        drawRef.current = { rect, x: p.x, y: p.y };
        fc.add(rect);
      } else if (t === 'text' || t === 'stamp') {
        pendingRef.current = { x: p.x, y: p.y, target: opt.target };
      }
    });
    fc.on('mouse:move', (opt) => {
      const d = drawRef.current;
      if (!d) return;
      const p = opt.scenePoint;
      d.rect.set({
        left: Math.min(d.x, p.x),
        top: Math.min(d.y, p.y),
        width: Math.abs(p.x - d.x),
        height: Math.abs(p.y - d.y),
      });
      fc.requestRenderAll();
    });
    fc.on('mouse:up', () => {
      const d = drawRef.current;
      if (d) {
        drawRef.current = null;
        if ((d.rect.width ?? 0) < 2 || (d.rect.height ?? 0) < 2) {
          suspendRef.current = true;
          fc.remove(d.rect);
          suspendRef.current = false;
        } else {
          d.rect.setCoords();
          pushHistory();
        }
        fc.requestRenderAll();
        return;
      }
      const pend = pendingRef.current;
      pendingRef.current = null;
      if (!pend) return;
      const t = settingsRef.current.tool;
      if (t === 'text') {
        if (pend.target instanceof IText) {
          // 既存テキストをクリック → そのまま編集
          fc.setActiveObject(pend.target);
          pend.target.enterEditing();
          setTool('select');
        } else placeText(pend.x, pend.y);
      } else if (t === 'stamp') {
        void placeStamp(pend.x, pend.y);
      }
    });

    return () => {
      fcRef.current = null;
      void fc.dispose();
      host.innerHTML = '';
    };
    // 初期化は1回だけ（ハンドラは ref 経由で最新値を参照する）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ツール切替に応じた fabric の挙動
  useEffect(() => {
    const fc = fcRef.current;
    if (!fc) return;
    const isSelect = tool === 'select';
    fc.selection = isSelect;
    fc.skipTargetFind = tool === 'highlight' || tool === 'stamp';
    fc.defaultCursor = tool === 'text' ? 'text' : isSelect ? 'default' : 'crosshair';
    fc.hoverCursor = isSelect ? 'move' : tool === 'text' ? 'text' : 'crosshair';
    if (!isSelect) {
      const a = fc.getActiveObject();
      if (!(a instanceof IText && a.isEditing)) {
        fc.discardActiveObject();
        fc.requestRenderAll();
      }
    }
  }, [tool]);

  // ======================================================
  // PDF 読み込み
  // ======================================================
  const fitZoom = useCallback((w: number, h: number, mode: 'width' | 'page') => {
    const v = viewerRef.current;
    if (!v || !w) return 1;
    // 初回読み込み時はまだサムネイル欄が表示されていないため、その幅を差し引いて計算する
    const reserve = !v.parentElement?.querySelector('.thumbs') && settingsRef.current.showThumbs ? 168 : 0;
    const zw = (v.clientWidth - reserve - 64) / w;
    const zh = (v.clientHeight - 64) / h;
    const z = mode === 'width' ? zw : Math.min(zw, zh);
    return Math.max(0.1, Math.min(4, Math.floor(z * 100) / 100));
  }, []);

  const openFile = useCallback(
    async (file: File) => {
      if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
        notify('PDFファイルを選択してください', true);
        return;
      }
      if (dirty && !window.confirm('保存していない編集内容があります。破棄して別のPDFを開きますか？')) return;
      setBusy('読み込み中…');
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const d = await openPdf(bytes);
        const p1 = await d.getPage(1);
        const vp = p1.getViewport({ scale: 1 });
        await doc?.destroy();
        bytesRef.current = bytes;
        histRef.current = new Map();
        loadChainRef.current = Promise.resolve();
        suspendRef.current = true;
        fcRef.current?.clear();
        suspendRef.current = false;
        thumbRefs.current = [];
        setThumbs([]);
        setFileName(file.name);
        setPageIndex(0);
        setPageInput('1');
        setZoom(Math.min(1.5, fitZoom(vp.width, vp.height, 'width')));
        setDirty(false);
        setEditedPages(new Set());
        setTool('select');
        setDoc(d);
      } catch (e) {
        const name = (e as { name?: string })?.name;
        notify(
          name === 'PasswordException'
            ? 'パスワード付きPDFは開けません'
            : `PDFを開けませんでした: ${(e as Error)?.message ?? e}`,
          true,
        );
      } finally {
        setBusy(null);
      }
    },
    [dirty, doc, fitZoom, notify],
  );

  // ======================================================
  // ページ描画
  // ======================================================
  useEffect(() => {
    if (!doc) return;
    let cancelled = false;
    (async () => {
      const page = await doc.getPage(pageIndex + 1);
      if (cancelled) return;
      const vp1 = page.getViewport({ scale: 1 });
      setPageSize({ w: vp1.width, h: vp1.height });
      const fc = fcRef.current;
      if (fc) {
        fc.setDimensions({ width: vp1.width * zoom, height: vp1.height * zoom });
        fc.setZoom(zoom);
        fc.calcOffset();
        fc.requestRenderAll();
      }
      const dpr = window.devicePixelRatio || 1;
      const vp = page.getViewport({ scale: zoom * dpr });
      // オフスクリーンに描いてから転写（ズーム時のちらつき防止）
      const off = document.createElement('canvas');
      off.width = Math.floor(vp.width);
      off.height = Math.floor(vp.height);
      renderTaskRef.current?.cancel();
      const task = page.render({ canvasContext: off.getContext('2d')!, viewport: vp });
      renderTaskRef.current = task;
      try {
        await task.promise;
      } catch (e) {
        if ((e as { name?: string })?.name === 'RenderingCancelledException') return;
        throw e;
      }
      if (cancelled) return;
      const c = pdfCanvasRef.current!;
      c.width = off.width;
      c.height = off.height;
      c.style.width = `${vp1.width * zoom}px`;
      c.style.height = `${vp1.height * zoom}px`;
      c.getContext('2d')!.drawImage(off, 0, 0);
    })().catch((e) => notify(`ページの描画に失敗しました: ${(e as Error)?.message ?? e}`, true));
    return () => {
      cancelled = true;
    };
  }, [doc, pageIndex, zoom, notify]);

  // ページ切替時：そのページの編集レイヤーを読み込む
  useEffect(() => {
    if (!doc) return;
    const h = getHist(pageIndex);
    void loadSnapshot(h.stack[h.stack.length - 1]);
    setPageInput(String(pageIndex + 1));
    thumbRefs.current[pageIndex]?.scrollIntoView({ block: 'nearest' });
  }, [doc, pageIndex, getHist, loadSnapshot]);

  // サムネイル生成（順番に低解像度で描画）
  useEffect(() => {
    if (!doc) return;
    let cancelled = false;
    (async () => {
      const out: string[] = [];
      for (let i = 0; i < doc.numPages; i++) {
        if (cancelled) return;
        const p = await doc.getPage(i + 1);
        const v0 = p.getViewport({ scale: 1 });
        const vp = p.getViewport({ scale: (120 / v0.width) * 2 });
        const c = document.createElement('canvas');
        c.width = Math.floor(vp.width);
        c.height = Math.floor(vp.height);
        await p.render({ canvasContext: c.getContext('2d')!, viewport: vp }).promise;
        out[i] = c.toDataURL('image/jpeg', 0.75);
        if (i % 4 === 3 || i === doc.numPages - 1) setThumbs([...out]);
      }
    })().catch(() => {
      /* サムネイル失敗は本体の動作に影響しないため無視 */
    });
    return () => {
      cancelled = true;
    };
  }, [doc]);

  const goToPage = useCallback(
    (n: number) => {
      if (!doc) return;
      const i = Math.max(0, Math.min(doc.numPages - 1, n));
      if (i === pageIdxRef.current) return;
      commitCurrent();
      setPageIndex(i);
    },
    [doc, commitCurrent],
  );

  const stepZoom = useCallback((dir: 1 | -1) => {
    setZoom((z) => {
      if (dir > 0) return ZOOM_STEPS.find((s) => s > z + 0.001) ?? z;
      return [...ZOOM_STEPS].reverse().find((s) => s < z - 0.001) ?? z;
    });
  }, []);

  // ======================================================
  // 保存
  // ======================================================
  const save = useCallback(async () => {
    if (!doc || !bytesRef.current) return;
    commitCurrent();
    setBusy('保存用PDFを作成中…');
    try {
      const pages: PageAnnotations[] = [];
      for (const [index, h] of histRef.current) {
        if (h.count === 0) continue;
        const p = await doc.getPage(index + 1);
        const vp = p.getViewport({ scale: 1 });
        pages.push({ index, json: JSON.parse(h.stack[h.stack.length - 1]), width: vp.width, height: vp.height });
      }
      pages.sort((a, b) => a.index - b.index);
      const out = await exportPdf(bytesRef.current, pages, (d, t) => setBusy(`保存用PDFを作成中… ${d}/${t}ページ`));
      const base = fileName.replace(/\.pdf$/i, '');
      downloadBytes(out, `${base}_編集済み.pdf`);
      setDirty(false);
      notify(pages.length ? `保存しました（編集 ${pages.length} ページ）` : '編集がないため元のまま保存しました');
    } catch (e) {
      const name = (e as { name?: string; constructor?: { name?: string } })?.constructor?.name;
      notify(
        name === 'EncryptedPDFError'
          ? 'このPDFは保護（暗号化）されているため保存できません'
          : `保存に失敗しました: ${(e as Error)?.message ?? e}`,
        true,
      );
    } finally {
      setBusy(null);
    }
  }, [doc, fileName, commitCurrent, notify]);

  // ======================================================
  // パネル操作 → 選択中オブジェクトへ反映
  // ======================================================
  const applyText = (patch: Partial<TextProps>) => {
    const next = { ...textProps, ...patch };
    setTextProps(next);
    const o = fcRef.current?.getActiveObject();
    if (o instanceof IText) {
      o.set({
        fontFamily: FONTS[next.font].family,
        fontSize: next.size,
        fill: next.color,
        fontWeight: next.bold ? 'bold' : 'normal',
      });
      o.initDimensions();
      o.setCoords();
      fcRef.current!.requestRenderAll();
      if (!o.isEditing) pushHistory();
    }
  };

  const applyHl = (patch: Partial<{ color: string; opacity: number }>, commit = true) => {
    const next = { ...hl, ...patch };
    setHl(next);
    const o = fcRef.current?.getActiveObject();
    if (o instanceof Rect) {
      o.set({ fill: next.color, opacity: next.opacity });
      fcRef.current!.requestRenderAll();
      if (commit) pushHistory();
    }
  };

  const stampPreview = useMemo(
    () =>
      renderStamp({
        shape: stamp.shape,
        text: stamp.text,
        top: stamp.top,
        bottom: stamp.bottom,
        date: formatStampDate(stamp.date, stamp.dateFormat),
        color: stamp.color,
      }).toDataURL('image/png'),
    [stamp],
  );

  // ======================================================
  // キーボード・ドラッグ＆ドロップ・離脱警告
  // ======================================================
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const fc = fcRef.current;
      const active = fc?.getActiveObject();
      const editingText = active instanceof IText && active.isEditing;
      const el = e.target as HTMLElement;
      const inField =
        !editingText && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT');
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();

      if (mod && k === 's') {
        e.preventDefault();
        void save();
        return;
      }
      if (mod && k === 'o') {
        e.preventDefault();
        fileInputRef.current?.click();
        return;
      }
      if (inField || editingText) {
        if (editingText && e.key === 'Escape') {
          active.exitEditing();
          fc!.requestRenderAll();
        }
        return;
      }
      if (mod && k === 'z' && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if (mod && ((k === 'z' && e.shiftKey) || k === 'y')) {
        e.preventDefault();
        redo();
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (active) {
          e.preventDefault();
          deleteSelected();
        }
      } else if (mod && (k === '=' || k === '+' || k === ';')) {
        e.preventDefault();
        stepZoom(1);
      } else if (mod && k === '-') {
        e.preventDefault();
        stepZoom(-1);
      } else if (e.key === 'Escape') {
        setTool('select');
        fc?.discardActiveObject();
        fc?.requestRenderAll();
      } else if (!active && (e.key === 'PageDown' || e.key === 'ArrowRight')) {
        goToPage(pageIdxRef.current + 1);
      } else if (!active && (e.key === 'PageUp' || e.key === 'ArrowLeft')) {
        goToPage(pageIdxRef.current - 1);
      } else if (!mod && doc) {
        if (k === 'v') setTool('select');
        else if (k === 't') setTool('text');
        else if (k === 'h') setTool('highlight');
        else if (k === 's') setTool('stamp');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      setDragOver(true);
    };
    const over = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragOver(false);
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragOver(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      const pdf = files.find((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
      if (!pdf) return notify('PDFファイルをドロップしてください', true);
      if (files.length > 1) notify(`複数ファイルのうち「${pdf.name}」を開きます`);
      void openFile(pdf);
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, [openFile, notify]);

  useEffect(() => {
    const h = (e: BeforeUnloadEvent) => {
      if (!dirty) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty]);

  // Ctrl / ⌘ + ホイールでズーム
  useEffect(() => {
    const v = viewerRef.current;
    if (!v) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey) || !doc) return;
      e.preventDefault();
      setZoom((z) => Math.max(0.1, Math.min(4, Math.round(z * (e.deltaY < 0 ? 1.1 : 1 / 1.1) * 100) / 100)));
    };
    v.addEventListener('wheel', onWheel, { passive: false });
    return () => v.removeEventListener('wheel', onWheel);
  }, [doc]);

  // ======================================================
  // 描画
  // ======================================================
  const numPages = doc?.numPages ?? 0;
  const showTextPanel = tool === 'text' || selKind === 'text';
  const showHlPanel = tool === 'highlight' || selKind === 'highlight';
  const showStampPanel = tool === 'stamp';
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const modKey = isMac ? '⌘' : 'Ctrl+';

  return (
    <div className="app">
      {/* ===== 上部ツールバー ===== */}
      <header className="topbar">
        <div className="brand">
          <Icon.Logo />
          <span>PDF編集ツール</span>
        </div>
        <div className="tb-group">
          <button className="tb-btn" onClick={() => fileInputRef.current?.click()} title={`開く (${modKey}O)`}>
            <Icon.Open />
            <span>開く</span>
          </button>
          <button className="tb-btn primary" onClick={() => void save()} disabled={!doc} title={`保存 (${modKey}S)`}>
            <Icon.Save />
            <span>保存</span>
          </button>
        </div>
        <div className="tb-sep" />
        <div className="tb-group">
          <button className="icon-btn" onClick={undo} disabled={!canUndo} title={`元に戻す (${modKey}Z)`}>
            <Icon.Undo />
          </button>
          <button className="icon-btn" onClick={redo} disabled={!canRedo} title={`やり直し (${modKey}Shift+Z)`}>
            <Icon.Redo />
          </button>
        </div>
        <div className="tb-sep" />
        <div className="tb-group">
          <button className="icon-btn" onClick={() => goToPage(pageIndex - 1)} disabled={!doc || pageIndex === 0} title="前のページ">
            <Icon.ChevronUp />
          </button>
          <button
            className="icon-btn"
            onClick={() => goToPage(pageIndex + 1)}
            disabled={!doc || pageIndex >= numPages - 1}
            title="次のページ"
          >
            <Icon.ChevronDown />
          </button>
          <input
            className="page-input"
            value={pageInput}
            disabled={!doc}
            onChange={(e) => setPageInput(e.target.value.replace(/[^0-9]/g, ''))}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                goToPage(Number(pageInput) - 1);
                (e.target as HTMLInputElement).blur();
              }
            }}
            onBlur={() => setPageInput(String(pageIndex + 1))}
          />
          <span className="muted">/ {numPages || '-'}</span>
        </div>
        <div className="tb-sep" />
        <div className="tb-group">
          <button className="icon-btn" onClick={() => stepZoom(-1)} disabled={!doc} title={`縮小 (${modKey}-)`}>
            <Icon.ZoomOut />
          </button>
          <select
            className="zoom-select"
            disabled={!doc}
            value={ZOOM_STEPS.includes(zoom) ? String(zoom) : 'custom'}
            onChange={(e) => {
              const v = e.target.value;
              if (v === 'width') setZoom(fitZoom(pageSize.w, pageSize.h, 'width'));
              else if (v === 'page') setZoom(fitZoom(pageSize.w, pageSize.h, 'page'));
              else if (v !== 'custom') setZoom(Number(v));
            }}
          >
            {!ZOOM_STEPS.includes(zoom) && <option value="custom">{Math.round(zoom * 100)}%</option>}
            {ZOOM_STEPS.map((z) => (
              <option key={z} value={String(z)}>
                {Math.round(z * 100)}%
              </option>
            ))}
            <option value="width">幅に合わせる</option>
            <option value="page">ページ全体</option>
          </select>
          <button className="icon-btn" onClick={() => stepZoom(1)} disabled={!doc} title={`拡大 (${modKey}+)`}>
            <Icon.ZoomIn />
          </button>
        </div>
        <div className="tb-spacer" />
        <div className="file-name" title={fileName}>
          {fileName}
          {dirty && <span className="dirty-dot" title="未保存の編集があります" />}
        </div>
      </header>

      <div className="main">
        {/* ===== 左：ツール ===== */}
        <nav className="toolrail">
          <ToolBtn label="選択 (V)" active={tool === 'select'} onClick={() => setTool('select')} disabled={!doc}>
            <Icon.Pointer />
          </ToolBtn>
          <ToolBtn label="テキスト (T)" active={tool === 'text'} onClick={() => setTool('text')} disabled={!doc}>
            <Icon.Text />
          </ToolBtn>
          <ToolBtn label="網掛け (H)" active={tool === 'highlight'} onClick={() => setTool('highlight')} disabled={!doc}>
            <Icon.Highlight />
          </ToolBtn>
          <ToolBtn label="印鑑 (S)" active={tool === 'stamp'} onClick={() => setTool('stamp')} disabled={!doc}>
            <Icon.Stamp />
          </ToolBtn>
          <div className="rail-sep" />
          <ToolBtn label="削除 (Delete)" onClick={deleteSelected} disabled={selKind === 'none'}>
            <Icon.Trash />
          </ToolBtn>
          <div className="rail-spacer" />
          <ToolBtn label="サムネイル表示切替" active={showThumbs} onClick={() => setShowThumbs((s) => !s)} disabled={!doc}>
            <Icon.Pages />
          </ToolBtn>
        </nav>

        {/* ===== サムネイル ===== */}
        {doc && showThumbs && (
          <aside className="thumbs">
            {Array.from({ length: numPages }, (_, i) => (
              <button
                key={i}
                ref={(el) => {
                  thumbRefs.current[i] = el;
                }}
                className={`thumb ${i === pageIndex ? 'active' : ''}`}
                onClick={() => goToPage(i)}
              >
                <div className="thumb-img">
                  {thumbs[i] ? <img src={thumbs[i]} alt="" /> : <div className="thumb-ph" />}
                  {editedPages.has(i) && <span className="thumb-badge" title="編集あり" />}
                </div>
                <span>{i + 1}</span>
              </button>
            ))}
          </aside>
        )}

        {/* ===== 中央：ビューア ===== */}
        <section className={`viewer ${dragOver ? 'drag' : ''}`} ref={viewerRef}>
          {!doc && (
            <button className="dropzone" onClick={() => fileInputRef.current?.click()}>
              <Icon.FilePdf />
              <strong>PDFをここにドラッグ＆ドロップ</strong>
              <span>またはクリックしてファイルを選択</span>
              <small>ファイルはこのブラウザ内だけで処理され、外部には一切送信されません</small>
            </button>
          )}
          <div className="page-wrap" style={{ display: doc ? 'block' : 'none' }}>
            <div className="page" style={{ width: pageSize.w * zoom, height: pageSize.h * zoom }}>
              <canvas ref={pdfCanvasRef} className="pdf-layer" />
              <div ref={hostRef} className="edit-layer" />
            </div>
          </div>
          {dragOver && <div className="drop-overlay">ドロップしてPDFを開く</div>}
        </section>

        {/* ===== 右：プロパティ ===== */}
        <aside className="props">
          {!doc && <p className="hint">PDFを開くと編集ツールが使えます。</p>}

          {doc && tool === 'select' && selKind === 'none' && (
            <div className="panel">
              <h3>使い方</h3>
              <ul className="howto">
                <li>
                  <b>テキスト</b>：ページをクリックして入力
                </li>
                <li>
                  <b>網掛け</b>：ドラッグで範囲を囲む
                </li>
                <li>
                  <b>印鑑</b>：文字を設定してページをクリック
                </li>
                <li>配置したものはクリックで選択し、移動・拡大縮小・回転できます</li>
                <li>
                  {modKey}Z で元に戻す／Delete で削除
                </li>
              </ul>
            </div>
          )}

          {doc && showTextPanel && (
            <div className="panel">
              <h3>テキスト</h3>
              {tool === 'text' && <p className="hint">ページ上の入力したい位置をクリックしてください。</p>}
              <label className="field">
                <span>フォント</span>
                <div className="seg">
                  {(Object.keys(FONTS) as FontKey[]).map((k) => (
                    <button key={k} className={textProps.font === k ? 'on' : ''} onClick={() => applyText({ font: k })}>
                      {FONTS[k].label}
                    </button>
                  ))}
                  <button className={textProps.bold ? 'on' : ''} onClick={() => applyText({ bold: !textProps.bold })}>
                    <b>B</b>
                  </button>
                </div>
              </label>
              <label className="field">
                <span>サイズ (pt)</span>
                <div className="row">
                  <input
                    type="number"
                    min={4}
                    max={200}
                    step={0.5}
                    value={textProps.size}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (v >= 1 && v <= 400) applyText({ size: v });
                    }}
                  />
                  <select value="" onChange={(e) => e.target.value && applyText({ size: Number(e.target.value) })}>
                    <option value="">選択</option>
                    {[8, 9, 10, 10.5, 11, 12, 14, 16, 18, 20, 24, 28, 32, 40, 48, 64].map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>
              </label>
              <label className="field">
                <span>文字色</span>
                <div className="swatches">
                  {TEXT_COLORS.map((c) => (
                    <button
                      key={c}
                      className={`swatch ${textProps.color.toLowerCase() === c ? 'on' : ''}`}
                      style={{ background: c }}
                      onClick={() => applyText({ color: c })}
                      title={c}
                    />
                  ))}
                  <input type="color" value={textProps.color} onChange={(e) => applyText({ color: e.target.value })} />
                </div>
              </label>
            </div>
          )}

          {doc && showHlPanel && (
            <div className="panel">
              <h3>網掛け</h3>
              {tool === 'highlight' && <p className="hint">ページ上をドラッグして範囲を指定してください。</p>}
              <label className="field">
                <span>色</span>
                <div className="swatches">
                  {HL_COLORS.map((c) => (
                    <button
                      key={c.value}
                      className={`swatch ${hl.color.toLowerCase() === c.value ? 'on' : ''}`}
                      style={{ background: c.value }}
                      onClick={() => applyHl({ color: c.value })}
                      title={c.name}
                    />
                  ))}
                  <input type="color" value={hl.color} onChange={(e) => applyHl({ color: e.target.value })} />
                </div>
              </label>
              <label className="field">
                <span>濃さ {Math.round(hl.opacity * 100)}%</span>
                <input
                  type="range"
                  min={0.1}
                  max={0.9}
                  step={0.05}
                  value={hl.opacity}
                  onChange={(e) => applyHl({ opacity: Number(e.target.value) }, false)}
                  onPointerUp={pushHistory}
                  onKeyUp={pushHistory}
                />
              </label>
            </div>
          )}

          {doc && showStampPanel && (
            <div className="panel">
              <h3>印鑑スタンプ</h3>
              <p className="hint">設定後、ページ上の押したい位置をクリックしてください。</p>
              <div className="seg full">
                {(
                  [
                    ['round', '丸印'],
                    ['square', '角印'],
                    ['date', 'データ印'],
                  ] as [StampShape, string][]
                ).map(([k, l]) => (
                  <button key={k} className={stamp.shape === k ? 'on' : ''} onClick={() => setStamp({ ...stamp, shape: k })}>
                    {l}
                  </button>
                ))}
              </div>
              <div className="stamp-preview">
                <img src={stampPreview} alt="印影プレビュー" />
              </div>
              {stamp.shape !== 'date' ? (
                <>
                  <label className="field">
                    <span>印字する文字</span>
                    <input
                      type="text"
                      value={stamp.text}
                      maxLength={20}
                      onChange={(e) => setStamp({ ...stamp, text: e.target.value })}
                    />
                  </label>
                  <div className="chips">
                    {STAMP_PRESETS.map((p) => (
                      <button key={p} onClick={() => setStamp({ ...stamp, text: p })}>
                        {p}
                      </button>
                    ))}
                  </div>
                </>
              ) : (
                <>
                  <label className="field">
                    <span>上段（部署名・用途など）</span>
                    <input type="text" value={stamp.top} onChange={(e) => setStamp({ ...stamp, top: e.target.value })} />
                  </label>
                  <label className="field">
                    <span>日付</span>
                    <div className="row">
                      <input
                        type="date"
                        value={stamp.date}
                        onChange={(e) => setStamp({ ...stamp, date: e.target.value })}
                      />
                      <button className="small" onClick={() => setStamp({ ...stamp, date: todayIso() })}>
                        今日
                      </button>
                    </div>
                  </label>
                  <label className="field">
                    <span>日付の書式</span>
                    <select
                      value={stamp.dateFormat}
                      onChange={(e) => setStamp({ ...stamp, dateFormat: e.target.value as DateFormat })}
                    >
                      <option value="ymd">{formatStampDate(stamp.date, 'ymd')}（西暦）</option>
                      <option value="yy">{formatStampDate(stamp.date, 'yy')}（西暦下2桁）</option>
                      <option value="wareki">{formatStampDate(stamp.date, 'wareki')}（令和）</option>
                    </select>
                  </label>
                  <label className="field">
                    <span>下段（氏名）</span>
                    <input
                      type="text"
                      value={stamp.bottom}
                      onChange={(e) => setStamp({ ...stamp, bottom: e.target.value })}
                    />
                  </label>
                </>
              )}
              <label className="field">
                <span>大きさ {stamp.sizeMm} mm</span>
                <input
                  type="range"
                  min={8}
                  max={40}
                  step={1}
                  value={stamp.sizeMm}
                  onChange={(e) => setStamp({ ...stamp, sizeMm: Number(e.target.value) })}
                />
              </label>
              <label className="field">
                <span>朱肉の色</span>
                <div className="seg">
                  {STAMP_COLORS.map((c) => (
                    <button
                      key={c.value}
                      className={stamp.color === c.value ? 'on' : ''}
                      onClick={() => setStamp({ ...stamp, color: c.value })}
                    >
                      <i className="dot" style={{ background: c.value }} />
                      {c.name}
                    </button>
                  ))}
                </div>
              </label>
            </div>
          )}

          {doc && selKind !== 'none' && (
            <div className="panel">
              <h3>選択中のオブジェクト</h3>
              <div className="btn-col">
                {selKind !== 'multi' && (
                  <div className="row">
                    <button onClick={() => arrange(true)}>最前面へ</button>
                    <button onClick={() => arrange(false)}>最背面へ</button>
                  </div>
                )}
                <button className="danger" onClick={deleteSelected}>
                  <Icon.Trash /> 削除
                </button>
              </div>
            </div>
          )}
        </aside>
      </div>

      <footer className="statusbar">
        <span>{doc ? `ページ ${pageIndex + 1} / ${numPages}` : 'ファイル未選択'}</span>
        {doc && <span>{Math.round(zoom * 100)}%</span>}
        <span className="tb-spacer" />
        <span className="secure">
          <Icon.Lock /> ローカル処理のみ・外部送信なし
        </span>
      </footer>

      <input
        ref={fileInputRef}
        type="file"
        accept="application/pdf,.pdf"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) void openFile(f);
        }}
      />

      {busy && (
        <div className="busy">
          <div className="spinner" />
          <span>{busy}</span>
        </div>
      )}
      {toast && <div className={`toast ${toast.error ? 'error' : ''}`}>{toast.msg}</div>}
    </div>
  );
}

function ToolBtn(props: {
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      className={`tool-btn ${props.active ? 'active' : ''}`}
      onClick={props.onClick}
      disabled={props.disabled}
      title={props.label}
      aria-label={props.label}
    >
      {props.children}
    </button>
  );
}
