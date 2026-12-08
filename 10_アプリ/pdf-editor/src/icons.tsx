/** 簡易SVGアイコン（外部アイコンフォントを使わない） */
type P = { size?: number };
const svg = (d: React.ReactNode, vb = '0 0 24 24') =>
  function SvgIcon({ size = 18 }: P) {
    return (
      <svg width={size} height={size} viewBox={vb} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        {d}
      </svg>
    );
  };

export const Icon = {
  Logo: svg(
    <>
      <path d="M6 2h9l5 5v15H6z" fill="#e5322d" stroke="#e5322d" />
      <path d="M15 2v5h5" stroke="#fff" />
      <path d="M9 16c2-1 4-5 4-8 0 3 2 6 4 7" stroke="#fff" strokeWidth={1.4} />
    </>,
  ),
  Open: svg(<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />),
  Save: svg(
    <>
      <path d="M12 3v12" />
      <path d="m7 10 5 5 5-5" />
      <path d="M4 19h16" />
    </>,
  ),
  Undo: svg(
    <>
      <path d="M9 14 4 9l5-5" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
    </>,
  ),
  Redo: svg(
    <>
      <path d="m15 14 5-5-5-5" />
      <path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />
    </>,
  ),
  ChevronUp: svg(<path d="m6 15 6-6 6 6" />),
  ChevronDown: svg(<path d="m6 9 6 6 6-6" />),
  ZoomIn: svg(
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-4-4M11 8v6M8 11h6" />
    </>,
  ),
  ZoomOut: svg(
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-4-4M8 11h6" />
    </>,
  ),
  Pointer: svg(<path d="M5 3l14 7-6 2-2 6z" />),
  Text: svg(
    <>
      <path d="M5 6V4h14v2" />
      <path d="M12 4v16" />
      <path d="M9 20h6" />
    </>,
  ),
  Highlight: svg(
    <>
      <rect x="3" y="14" width="18" height="6" rx="1" fill="currentColor" opacity={0.35} stroke="none" />
      <path d="m9 15 9-9 3 3-9 9H9z" />
      <path d="m15 9 3 3" />
    </>,
  ),
  Stamp: svg(
    <>
      <path d="M9 3h6v5l-1 3h5a1 1 0 0 1 1 1v3H4v-3a1 1 0 0 1 1-1h5L9 8z" />
      <path d="M5 19h14" />
    </>,
  ),
  Trash: svg(
    <>
      <path d="M4 7h16" />
      <path d="M10 11v6M14 11v6" />
      <path d="M6 7l1 13h10l1-13" />
      <path d="M9 7V4h6v3" />
    </>,
  ),
  Pages: svg(
    <>
      <rect x="4" y="3" width="7" height="8" rx="1" />
      <rect x="13" y="3" width="7" height="8" rx="1" />
      <rect x="4" y="13" width="7" height="8" rx="1" />
      <rect x="13" y="13" width="7" height="8" rx="1" />
    </>,
  ),
  FilePdf: ({ size = 64 }: P) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M6 2h9l5 5v15H6z" fill="#e5322d" />
      <path d="M15 2v5h5" fill="#ff8a85" />
      <text x="13" y="18" textAnchor="middle" fontSize="5" fontWeight="700" fill="#fff" fontFamily="sans-serif">
        PDF
      </text>
    </svg>
  ),
  Lock: svg(
    <>
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </>,
  ),
};
