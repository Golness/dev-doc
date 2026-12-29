import * as React from 'react';
import { marked } from 'marked';
import type { PreviewPalette } from './usePreviewTheme';

/** Only normalized color values can enter srcdoc's plugin-owned stylesheet. */
function previewColor(value: string | undefined, fallback: string): string {
  return value && /^(?:#[a-f0-9]{3,8}|rgba?\([\d\s.,%/]+\))$/i.test(value.trim())
    ? value.trim()
    : fallback;
}

/**
 * Build a restricted preview document with a CSP that blocks scripts, forms and network loads.
 * The caller must use iframe srcdoc with sandbox="" to enforce an opaque origin; this output
 * is not a sanitizer for insertion into the host DOM.
 */
export function previewDocument(
  text: string,
  markdown: boolean,
  dark: boolean,
  palette: PreviewPalette = {},
): string {
  const html = markdown ? marked.parse(text, { async: false, gfm: true }) : text;
  const parsed = new window.DOMParser().parseFromString(html, 'text/html');
  parsed
    .querySelectorAll('script, base, meta[http-equiv], iframe, object, embed, form')
    .forEach((element) => element.remove());
  parsed.querySelectorAll('a, area').forEach((element) => {
    if (!element.getAttribute('href')?.startsWith('#')) {
      element.removeAttribute('href');
    }
    element.removeAttribute('target');
    element.removeAttribute('ping');
  });
  const body = parsed.head.innerHTML + parsed.body.innerHTML;
  const policy =
    "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; " +
    "img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";
  return `<!doctype html><html><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="${policy}">
    <meta name="color-scheme" content="${dark ? 'dark' : 'light'}">
    <style>html{color-scheme:${dark ? 'dark' : 'light'}}body{margin:0;padding:24px;
    font:14px/1.7 system-ui,sans-serif;overflow-wrap:anywhere;color:${previewColor(palette.text, 'CanvasText')};background:${previewColor(palette.background, 'Canvas')}}
    pre{overflow:auto;padding:12px;background:${previewColor(palette.code, 'color-mix(in srgb,CanvasText 6%,Canvas)')};border-radius:8px}
    pre,code{font-family:ui-monospace,Consolas,"Microsoft YaHei",monospace}table{border-collapse:collapse;max-width:100%}
    th,td{border:0.5px solid ${previewColor(palette.border, 'color-mix(in srgb,CanvasText 20%,Canvas)')};padding:6px 10px}img{max-width:100%}
    blockquote{margin-inline:0;padding-inline-start:16px;border-inline-start:3px solid ${previewColor(palette.muted, 'GrayText')}}
    a{color:${previewColor(palette.link, 'LinkText')}}h1,h2,h3{line-height:1.4}</style></head>
    <body>${body}</body></html>`;
}

/** Mount srcdoc after the iframe is connected, rather than during detached host rendering. */
export function HtmlPreview({ path, source }: { path: string; source: string }) {
  const ref = React.useRef<HTMLIFrameElement>(null);
  React.useLayoutEffect(() => {
    if (ref.current) {
      ref.current.srcdoc = source;
    }
  }, [source]);
  return <iframe ref={ref} title={path} sandbox="" referrerPolicy="no-referrer" />;
}
