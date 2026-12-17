import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, FabricImage, FabricObject, IText, Rect, type TPointerEvent, type TPointerEventInfo } from 'fabric';
import { openPdf, type PDFDocumentProxy, type RenderTask } from './pdf';
import { exportPdf, mergePdfs, type PageAnnotations } from './exporter';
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
/**
 * 1枚のキャンバスの最大ピクセル数。Safari（Mac/iPad）はChromeよりキャンバスの上限が小さく、
 * 超えると真っ白になるため、Retina画面での高倍率表示ではこの範囲に解像度を抑える。
 */
const CANVAS_PIXEL_LIMIT = 16_000_000;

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

/** 開いている1つのPDF（タブ1つ分）の状態 */
interface DocRec {
  id: number;
  name: string;
  /** 元のPDFバイト列（保存時の土台） */
  bytes: Uint8Array;
  pdf: PDFDocumentProxy;
  /** ページ番号 → 編集履歴 */
  hist: Map<number, PageHistory>;
  pageIndex: number;
  zoom: number;
  thumbs: string[];
  dirty: boolean;
}

/** マイ印（よく使う印の登録） */
interface StampFav {
  id: string;
  opts: StampProps;
  /** データ印の日付を押した日の日付にする */
  dateToday: boolean;
}

const FAV_KEY = 'pdf-editor.stampFavs.v1';
const FAV_LIMIT = 9;
const DEFAULT_FAVS: StampFav[] = [
  { text: '山田', shape: 'round' as StampShape },
  { text: '承認', shape: 'round' as StampShape },
  { text: '確認', shape: 'round' as StampShape },
  { text: '済', shape: 'round' as StampShape },
  { text: '', shape: 'date' as StampShape },
].map((f, i) => ({
  id: `default-${i}`,
  dateToday: f.shape === 'date',
  opts: {
    shape: f.shape,
    text: f.text,
    top: '承認',
    bottom: '山田',
    date: todayIso(),
    dateFormat: 'ymd',
    sizeMm: f.shape === 'date' ? 18 : 13,
    color: '#dc2f2f',
  },
}));

function loadFavs(): StampFav[] {
  try {
    const raw = localStorage.getItem(FAV_KEY);
    if (raw) {
      const v = JSON.parse(raw);
      if (Array.isArray(v)) return v as StampFav[];
    }
  } catch {
    /* 保存領域が使えない環境では既定値を使う */
  }
  return DEFAULT_FAVS;
}

function saveFavs(favs: StampFav[]) {
  try {
    localStorage.setItem(FAV_KEY, JSON.stringify(favs));
  } catch {
    /* 保存できなくても動作は継続 */
  }
}

function favLabel(f: StampFav): string {
  if (f.opts.shape === 'date') return `日付印（${f.opts.top}/${f.opts.bottom}）`;
  return `${f.opts.shape === 'square' ? '角印' : '丸印'}「${f.opts.text}」`;
}

function renderStampUrl(o: StampProps): string {
  return renderStamp({
    shape: o.shape,
    text: o.text,
    top: o.top,
    bottom: o.bottom,
    date: formatStampDate(o.date, o.dateFormat),
    color: o.color,
  }).toDataURL('image/png');
}

function isPdfFile(f: File) {
  return /\.pdf$/i.test(f.name) || f.type === 'application/pdf';
}

function errMessage(e: unknown): string {
  const m = (e as Error)?.message ?? String(e);
  if (/encrypt/i.test(m)) return 'このPDFは保護（暗号化）されているため処理できません';
  return m;
}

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
  const [docs, setDocs] = useState<DocRec[]>([]);
  const [activeId, setActiveId] = useState<number | null>(null);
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
    text: '山田',
    top: '承認',
    bottom: '山田',
    date: todayIso(),
    dateFormat: 'ymd',
    sizeMm: 15,
    color: STAMP_COLORS[0].value,
  });
  const [selKind, setSelKind] = useState<SelKind>('none');
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [editedPages, setEditedPages] = useState<Set<number>>(new Set());
  const [favs, setFavs] = useState<StampFav[]>(loadFavs);

  // ---------- UI状態 ----------
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; error?: boolean } | null>(null);
  const [, forceRender] = useState(0);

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
  const ghostRef = useRef<HTMLImageElement>(null);
  const docsRef = useRef<DocRec[]>([]);
  const activeRef = useRef<DocRec | null>(null);
  const nextIdRef = useRef(1);
  const dragTabRef = useRef<number | null>(null);
  const settingsRef = useRef({ tool, textProps, hl, stamp, showThumbs, zoom });
  settingsRef.current = { tool, textProps, hl, stamp, showThumbs, zoom };
  pageIdxRef.current = pageIndex;
  docsRef.current = docs;
  activeRef.current = docs.find((d) => d.id === activeId) ?? null;
  const active = activeRef.current;
  const anyDirty = docs.some((d) => d.dirty);

  /** 現在のタブを「未保存の編集あり」にする */
  const markDirty = useCallback(() => {
    const rec = activeRef.current;
    if (rec && !rec.dirty) {
      rec.dirty = true;
      forceRender((n) => n + 1);
    }
  }, []);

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
    markDirty();
    syncHistState();
  }, [getHist, snapshot, syncHistState, markDirty]);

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
    markDirty();
    void loadSnapshot(h.stack[h.stack.length - 1]);
  }, [getHist, loadSnapshot, markDirty]);

  const redo = useCallback(() => {
    const fc = fcRef.current;
    if (!fc) return;
    const h = getHist(pageIdxRef.current);
    const s = h.redo.pop();
    if (!s) return;
    h.stack.push(s);
    markDirty();
    void loadSnapshot(s);
  }, [getHist, loadSnapshot, markDirty]);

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
    async (x: number, y: number, keepTool = false) => {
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
      if (!keepTool) setTool('select');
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
    fc.on('mouse:up', (opt) => {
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
        // Shift を押しながらクリックすると、続けて同じ印を押せる
        void placeStamp(pend.x, pend.y, (opt.e as MouseEvent).shiftKey);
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

  /** タブを切り替える（現在のタブの状態を保存してから、指定タブを表示） */
  const activate = useCallback(
    (rec: DocRec | null) => {
      const cur = activeRef.current;
      if (cur && cur !== rec) {
        commitCurrent();
        cur.pageIndex = pageIdxRef.current;
        cur.zoom = settingsRef.current.zoom;
      }
      loadChainRef.current = Promise.resolve();
      thumbRefs.current = [];
      setTool('select');
      setSelKind('none');
      if (!rec) {
        suspendRef.current = true;
        fcRef.current?.clear();
        suspendRef.current = false;
        histRef.current = new Map();
        bytesRef.current = null;
        activeRef.current = null;
        setActiveId(null);
        setDoc(null);
        setThumbs([]);
        setEditedPages(new Set());
        setCanUndo(false);
        setCanRedo(false);
        return;
      }
      histRef.current = rec.hist;
      bytesRef.current = rec.bytes;
      activeRef.current = rec;
      setThumbs(rec.thumbs);
      setPageIndex(rec.pageIndex);
      setPageInput(String(rec.pageIndex + 1));
      setZoom(rec.zoom);
      setActiveId(rec.id);
      setDoc(rec.pdf);
    },
    [commitCurrent],
  );

  /** PDFバイト列から新しいタブを作る */
  const createRec = useCallback(
    async (name: string, bytes: Uint8Array, dirty: boolean): Promise<DocRec> => {
      const pdf = await openPdf(bytes);
      const p1 = await pdf.getPage(1);
      const vp = p1.getViewport({ scale: 1 });
      return {
        id: nextIdRef.current++,
        name,
        bytes,
        pdf,
        hist: new Map(),
        pageIndex: 0,
        zoom: Math.min(1.5, fitZoom(vp.width, vp.height, 'width')),
        thumbs: [],
        dirty,
      };
    },
    [fitZoom],
  );

  const openFiles = useCallback(
    async (files: File[]) => {
      const pdfs = files.filter(isPdfFile);
      if (pdfs.length === 0) {
        notify('PDFファイルを選択してください', true);
        return;
      }
      const added: DocRec[] = [];
      const failed: string[] = [];
      for (const [i, file] of pdfs.entries()) {
        setBusy(`読み込み中… ${i + 1}/${pdfs.length}`);
        try {
          added.push(await createRec(file.name, new Uint8Array(await file.arrayBuffer()), false));
        } catch (e) {
          const name = (e as { name?: string })?.name;
          failed.push(`${file.name}（${name === 'PasswordException' ? 'パスワード付き' : errMessage(e)}）`);
        }
      }
      setBusy(null);
      if (added.length) {
        const list = [...docsRef.current, ...added];
        docsRef.current = list;
        setDocs(list);
        activate(added[0]);
        if (added.length > 1) notify(`${added.length}件のPDFを開きました（上のタブで切り替え）`);
      }
      if (failed.length) notify(`開けなかったファイル: ${failed.join('、')}`, true);
      if (files.length > pdfs.length) notify('PDF以外のファイルは無視しました');
    },
    [activate, createRec, notify],
  );

  const closeDoc = useCallback(
    (rec: DocRec) => {
      if (rec.dirty && !window.confirm(`「${rec.name}」には保存していない編集があります。閉じますか？`)) return;
      const list = docsRef.current;
      const idx = list.indexOf(rec);
      const rest = list.filter((d) => d !== rec);
      if (activeRef.current === rec) {
        // 閉じるタブの編集は破棄するため、現在状態の保存は行わない
        activeRef.current = null;
        activate(rest[Math.min(idx, rest.length - 1)] ?? null);
      }
      docsRef.current = rest;
      setDocs(rest);
      void rec.pdf.destroy();
    },
    [activate],
  );

  const moveTab = useCallback((fromId: number, toId: number) => {
    const list = [...docsRef.current];
    const from = list.findIndex((d) => d.id === fromId);
    const to = list.findIndex((d) => d.id === toId);
    if (from < 0 || to < 0 || from === to) return;
    const [m] = list.splice(from, 1);
    list.splice(to, 0, m);
    docsRef.current = list;
    setDocs(list);
  }, []);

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
      const dpr = window.devicePixelRatio || 1;
      const cssPixels = vp1.width * zoom * vp1.height * zoom;
      if (fc) {
        // Retina で上限を超える倍率のときは、編集レイヤーの高精細化を止めて Safari の描画失敗を防ぐ
        fc.enableRetinaScaling = cssPixels * dpr * dpr <= CANVAS_PIXEL_LIMIT;
        fc.setDimensions({ width: vp1.width * zoom, height: vp1.height * zoom });
        fc.setZoom(zoom);
        fc.calcOffset();
        fc.requestRenderAll();
      }
      const maxScale = Math.sqrt(CANVAS_PIXEL_LIMIT / (vp1.width * vp1.height));
      const vp = page.getViewport({ scale: Math.min(zoom * dpr, maxScale) });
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
    const rec = docsRef.current.find((d) => d.pdf === doc);
    if (rec && rec.thumbs.length >= doc.numPages) return;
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
      if (rec) rec.thumbs = out;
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
  /** タブの内容（編集を焼き込んだPDF）を作る。編集がなければ元のバイト列をそのまま返す */
  const buildPdf = useCallback(
    async (rec: DocRec, label: string): Promise<Uint8Array> => {
      if (rec === activeRef.current) commitCurrent();
      const pages: PageAnnotations[] = [];
      for (const [index, h] of rec.hist) {
        if (h.count === 0) continue;
        const p = await rec.pdf.getPage(index + 1);
        const vp = p.getViewport({ scale: 1 });
        pages.push({ index, json: JSON.parse(h.stack[h.stack.length - 1]), width: vp.width, height: vp.height });
      }
      if (pages.length === 0) return rec.bytes;
      pages.sort((a, b) => a.index - b.index);
      return exportPdf(rec.bytes, pages, (d, t) => setBusy(`${label} ${d}/${t}ページ`));
    },
    [commitCurrent],
  );

  /** 保存名は元のファイル名のまま（「_編集済み」等は付けない） */
  const outName = (name: string) => (/\.pdf$/i.test(name) ? name : `${name}.pdf`);

  const saveDoc = useCallback(
    async (rec: DocRec | null) => {
      if (!rec) return;
      setBusy('保存用PDFを作成中…');
      try {
        const out = await buildPdf(rec, '保存用PDFを作成中…');
        downloadBytes(out, outName(rec.name));
        rec.dirty = false;
        forceRender((n) => n + 1);
        notify(`「${outName(rec.name)}」を保存しました`);
      } catch (e) {
        notify(`保存に失敗しました: ${errMessage(e)}`, true);
      } finally {
        setBusy(null);
      }
    },
    [buildPdf, notify],
  );

  const save = useCallback(() => saveDoc(activeRef.current), [saveDoc]);

  const saveAll = useCallback(async () => {
    const targets = docsRef.current.filter((d) => d.dirty);
    if (targets.length === 0) return notify('未保存の編集があるファイルはありません');
    let ok = 0;
    for (const [i, rec] of targets.entries()) {
      setBusy(`保存中… ${i + 1}/${targets.length}「${rec.name}」`);
      try {
        downloadBytes(await buildPdf(rec, `保存中… ${i + 1}/${targets.length}`), outName(rec.name));
        rec.dirty = false;
        ok++;
        // ブラウザが連続ダウンロードを取りこぼさないよう少し間を空ける
        await new Promise((r) => setTimeout(r, 400));
      } catch (e) {
        notify(`「${rec.name}」の保存に失敗しました: ${errMessage(e)}`, true);
      }
    }
    setBusy(null);
    forceRender((n) => n + 1);
    if (ok) notify(`${ok}件のPDFを保存しました`);
  }, [buildPdf, notify]);

  /** 開いている全タブを並び順に1つのPDFへ結合し、新しいタブで開く */
  const mergeAll = useCallback(async () => {
    const list = docsRef.current;
    if (list.length < 2) return;
    const base = list[0].name.replace(/\.pdf$/i, '');
    const name = window.prompt(
      `${list.length}件のPDFを、タブの並び順で1つに結合します。\n` +
        '（各ファイルの編集内容は結合時に確定され、元のタブはそのまま残ります）\n\n結合後のファイル名：',
      `${base}_結合`,
    );
    if (name === null) return;
    try {
      const parts: Uint8Array[] = [];
      for (const [i, rec] of list.entries()) {
        setBusy(`結合の準備中… ${i + 1}/${list.length}「${rec.name}」`);
        parts.push(await buildPdf(rec, `結合の準備中… ${i + 1}/${list.length}`));
      }
      setBusy('結合中…');
      const merged = await mergePdfs(parts);
      const rec = await createRec(outName(name.trim() || `${base}_結合`), merged, true);
      const next = [...docsRef.current, rec];
      docsRef.current = next;
      setDocs(next);
      activate(rec);
      notify(`結合しました（${rec.pdf.numPages}ページ）。「保存」でダウンロードできます`);
    } catch (e) {
      notify(`結合に失敗しました: ${errMessage(e)}`, true);
    } finally {
      setBusy(null);
    }
  }, [activate, buildPdf, createRec, notify]);

  // ======================================================
  // マイ印
  // ======================================================
  /** マイ印を選ぶ → 印がマウスに付いてくる状態になり、クリックした位置に押せる */
  const armFav = useCallback(
    (f: StampFav) => {
      if (!activeRef.current) return;
      setStamp({ ...f.opts, date: f.dateToday ? todayIso() : f.opts.date });
      setTool('stamp');
    },
    [],
  );

  const addFav = () => {
    if (favs.length >= FAV_LIMIT) return notify(`マイ印は${FAV_LIMIT}個までです。不要なものを削除してください`, true);
    const f: StampFav = {
      id: `fav-${Date.now()}`,
      opts: { ...stamp },
      dateToday: stamp.shape === 'date' && stamp.date === todayIso(),
    };
    const next = [...favs, f];
    setFavs(next);
    saveFavs(next);
    notify(`マイ印に登録しました（キー ${next.length}）`);
  };

  const resetFavs = () => {
    if (!window.confirm('マイ印を初期設定（1:山田 2:承認 3:確認 4:済 5:日付印（山田））に戻しますか？')) return;
    setFavs(DEFAULT_FAVS);
    saveFavs(DEFAULT_FAVS);
  };

  const removeFav = (id: string) => {
    const next = favs.filter((f) => f.id !== id);
    setFavs(next);
    saveFavs(next);
  };

  const favUrls = useMemo(
    () => favs.map((f) => renderStampUrl({ ...f.opts, date: f.dateToday ? todayIso() : f.opts.date })),
    [favs],
  );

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

  const stampPreview = useMemo(() => renderStampUrl(stamp), [stamp]);

  /** 印鑑ツール中、印の影をマウス位置に表示する */
  const onPageMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const g = ghostRef.current;
    if (!g) return;
    if (tool !== 'stamp') {
      g.style.display = 'none';
      return;
    }
    const r = e.currentTarget.getBoundingClientRect();
    const size = stamp.sizeMm * MM_TO_PT * zoom;
    g.style.display = 'block';
    g.style.width = `${size}px`;
    g.style.height = `${size}px`;
    g.style.left = `${e.clientX - r.left - size / 2}px`;
    g.style.top = `${e.clientY - r.top - size / 2}px`;
  };
  const hideGhost = () => {
    if (ghostRef.current) ghostRef.current.style.display = 'none';
  };
  useEffect(() => {
    if (tool !== 'stamp') hideGhost();
  }, [tool]);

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
      } else if (!mod && doc && /^[1-9]$/.test(e.key)) {
        const f = favs[Number(e.key) - 1];
        if (f) armFav(f);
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
      void openFiles(Array.from(e.dataTransfer?.files ?? []));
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
  }, [openFiles]);

  useEffect(() => {
    const h = (e: BeforeUnloadEvent) => {
      if (!anyDirty) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [anyDirty]);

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
          <button
            className="tb-btn primary"
            onClick={() => void save()}
            disabled={!doc}
            title={`保存 (${modKey}S)：「${active?.name ?? ''}」の名前でダウンロード`}
          >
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
        <div className="tb-sep" />
        <div className="tb-group quick-stamps" aria-label="マイ印">
          <span className="muted">マイ印</span>
          {favs.map((f, i) => (
            <button
              key={f.id}
              className={`quick-stamp ${tool === 'stamp' && JSON.stringify({ ...f.opts, date: '' }) === JSON.stringify({ ...stamp, date: '' }) ? 'on' : ''}`}
              disabled={!doc}
              onClick={() => armFav(f)}
              title={`${favLabel(f)}（キー ${i + 1}）：押した後、ページ上の押したい位置をクリック`}
            >
              <img src={favUrls[i]} alt={favLabel(f)} />
              <span className="key">{i + 1}</span>
            </button>
          ))}
        </div>
        <div className="tb-spacer" />
      </header>

      {/* ===== タブ（開いているPDF） ===== */}
      {docs.length > 0 && (
        <div className="tabbar">
          <div className="tabs">
            {docs.map((d) => (
              <div
                key={d.id}
                className={`tab ${d.id === activeId ? 'active' : ''}`}
                draggable
                onDragStart={(e) => {
                  dragTabRef.current = d.id;
                  e.dataTransfer.effectAllowed = 'move';
                }}
                onDragOver={(e) => {
                  if (dragTabRef.current !== null) e.preventDefault();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragTabRef.current !== null) moveTab(dragTabRef.current, d.id);
                  dragTabRef.current = null;
                }}
                onDragEnd={() => (dragTabRef.current = null)}
                onClick={() => d.id !== activeId && activate(d)}
                title={`${d.name}（ドラッグで並べ替え）`}
              >
                <span className="tab-name">{d.name}</span>
                {d.dirty && <span className="dirty-dot" title="未保存の編集があります" />}
                <button
                  className="tab-close"
                  title="閉じる"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeDoc(d);
                  }}
                >
                  ×
                </button>
              </div>
            ))}
            <button className="tab-add" title="PDFを追加で開く" onClick={() => fileInputRef.current?.click()}>
              ＋
            </button>
          </div>
          <div className="tab-actions">
            <button onClick={() => void mergeAll()} disabled={docs.length < 2} title="全タブを並び順に1つのPDFへ結合">
              結合
            </button>
            <button onClick={() => void saveAll()} disabled={!anyDirty} title="未保存のPDFをすべてダウンロード">
              すべて保存
            </button>
          </div>
        </div>
      )}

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
              <strong>PDFをここにドラッグ＆ドロップ（複数可）</strong>
              <span>またはクリックしてファイルを選択</span>
              <small>ファイルはこのブラウザ内だけで処理され、外部には一切送信されません</small>
            </button>
          )}
          <div className="page-wrap" style={{ display: doc ? 'block' : 'none' }}>
            <div
              className="page"
              style={{ width: pageSize.w * zoom, height: pageSize.h * zoom }}
              onMouseMove={onPageMouseMove}
              onMouseLeave={hideGhost}
            >
              <canvas ref={pdfCanvasRef} className="pdf-layer" />
              <div ref={hostRef} className="edit-layer" />
              <img ref={ghostRef} className="stamp-ghost" src={stampPreview} alt="" />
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
                  <b>マイ印</b>：上部の印（または数字キー）を押してから、ページの押したい位置をクリック。Shift+クリックで続けて押せます
                </li>
                <li>
                  <b>複数PDF</b>：まとめて開くとタブで切替。「結合」で1つのPDFに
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
              <p className="hint">
                ページ上の押したい位置をクリックしてください（Shift+クリックで続けて押せます／Escで終了）。
              </p>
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
              <button className="fav-add" onClick={addFav}>
                ＋ この印をマイ印に登録
              </button>
              {favs.length > 0 && (
                <div className="fav-list">
                  <span className="muted">登録済みのマイ印（上部バー・数字キーで呼び出し）</span>
                  {favs.map((f, i) => (
                    <div key={f.id} className="fav-item">
                      <span className="key">{i + 1}</span>
                      <img src={favUrls[i]} alt="" />
                      <span className="fav-name">{favLabel(f)}</span>
                      <button title="マイ印から削除" onClick={() => removeFav(f.id)}>
                        ×
                      </button>
                    </div>
                  ))}
                  <button className="fav-reset" onClick={resetFavs}>
                    初期設定に戻す
                  </button>
                </div>
              )}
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
        multiple
        hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (files.length) void openFiles(files);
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
