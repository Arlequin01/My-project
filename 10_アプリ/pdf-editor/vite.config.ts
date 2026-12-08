import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * pdfjs が日本語PDF（非埋め込みフォント）を表示するのに必要な CMap と標準フォントを
 * base64 で単一HTMLに埋め込むための仮想モジュール。
 * file:// で開くと fetch が使えないため、外部ファイル参照ではなく同梱する。
 */
function pdfjsAssets(): Plugin {
  const VIRTUAL = 'virtual:pdfjs-assets';
  const RESOLVED = '\0' + VIRTUAL;
  const base = resolve(__dirname, 'node_modules/pdfjs-dist');
  const pack = (dir: string, filter: (f: string) => boolean) => {
    const out: Record<string, string> = {};
    for (const f of readdirSync(resolve(base, dir)).filter(filter)) {
      out[f] = readFileSync(resolve(base, dir, f)).toString('base64');
    }
    return out;
  };
  return {
    name: 'pdfjs-assets',
    resolveId(id) {
      if (id === VIRTUAL) return RESOLVED;
    },
    load(id) {
      if (id !== RESOLVED) return;
      const cmaps = pack('cmaps', (f) => f.endsWith('.bcmap'));
      const fonts = pack('standard_fonts', (f) => /\.(pfb|ttf)$/.test(f));
      return `export const cmaps = ${JSON.stringify(cmaps)};\nexport const standardFonts = ${JSON.stringify(fonts)};`;
    },
  };
}

/** 本番ビルドにのみ CSP を付与し、外部への通信をブラウザレベルで禁止する */
function cspForBuild(): Plugin {
  const csp = [
    "default-src 'none'",
    "script-src 'unsafe-inline' blob:",
    'worker-src blob:',
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    'font-src data:',
    'connect-src blob: data:',
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  return {
    name: 'csp-for-build',
    apply: 'build',
    transformIndexHtml(html) {
      return html.replace(
        '<meta charset="UTF-8" />',
        `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${csp}" />`,
      );
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [react(), pdfjsAssets(), cspForBuild(), viteSingleFile()],
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 20000,
    assetsInlineLimit: 100_000_000,
  },
});
