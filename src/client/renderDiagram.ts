import rendererSource from './mermaidSandbox.ts?sandbox';

import { defaults } from '../shared/defaults';

/** Dispose the opaque renderer on success, failure, deadline or owner cancellation. */
export function renderDiagram(
  container: HTMLElement,
  id: string,
  source: string,
  dark: boolean,
  signal: AbortSignal,
  timeoutMs = defaults.editor.diagramTimeoutMs,
): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.sandbox.add('allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText = 'width:100%;height:600px;border:0';
    const nonce = crypto.getRandomValues(new Uint32Array(4)).join('-');
    const policy = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'`;
    const finish = (svg?: string) => {
      clearTimeout(timer);
      window.removeEventListener('message', receive);
      signal.removeEventListener('abort', cancel);
      frame.onload = null;
      frame.remove();
      if (svg !== undefined) resolve(svg);
      else reject(new Error('Diagram layout failed or was cancelled'));
    };
    const cancel = () => finish();
    const receive = (event: MessageEvent<unknown>) => {
      if (event.source !== frame.contentWindow || !event.data || typeof event.data !== 'object')
        return;
      const data = event.data as Record<string, unknown>;
      if (data.id !== id) return;
      finish(typeof data.svg === 'string' ? data.svg : undefined);
    };
    const timer = setTimeout(cancel, timeoutMs);
    window.addEventListener('message', receive);
    signal.addEventListener('abort', cancel, { once: true });
    frame.onload = () => frame.contentWindow?.postMessage({ id, source, dark }, '*');
    frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><body><script nonce="${nonce}">${rendererSource.replace(/<\/script/gi, '<\\/script')}</script>`;
    container.append(frame);
  });
}
