import type { NodeViewConstructor } from '@milkdown/prose/view';
import type { Translate } from './locale';
import type { DocumentImages } from './markdownImages';
import css from './files.module.css';

/** Only the document reader resolves attachments. Never assign raw Markdown URLs to an image. */
export function markdownImageView(
  current: () => { t: Translate; readImage?: DocumentImages['read'] },
): NodeViewConstructor {
  return (node) => {
    const dom = document.createElement('span');
    const alt = typeof node.attrs.alt === 'string' ? node.attrs.alt : '';
    const source = node.attrs.src;
    const controller = new AbortController();
    const { signal } = controller;
    let url: string | undefined;
    function release() {
      if (url) URL.revokeObjectURL(url);
      url = undefined;
    }
    async function load() {
      if (signal.aborted || dom.dataset.imageState === 'pending') return;
      const { t, readImage } = current();
      const restoreFocus = dom.contains(document.activeElement);
      dom.className = css.attachment;
      dom.dataset.imageState = 'pending';
      dom.setAttribute('aria-busy', 'true');
      dom.textContent = t('loading');
      try {
        const pending = typeof source === 'string' && readImage?.(source, signal);
        if (!pending) {
          dom.removeAttribute('class');
          delete dom.dataset.imageState;
          dom.textContent = alt || t('imageUnavailable');
          return;
        }
        const blob = await pending;
        if (signal.aborted) return;
        const image = document.createElement('img');
        url = URL.createObjectURL(blob);
        image.src = url;
        await image.decode();
        if (signal.aborted) return;
        image.alt = alt;
        image.dataset.asset = 'image';
        image.tabIndex = 0;
        image.dataset.devdocTip = t('viewAsset');
        image.setAttribute('role', 'button');
        image.setAttribute('aria-label', [t('viewAsset'), alt].filter(Boolean).join(' · '));
        image.onkeydown = (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            image.click();
          }
        };
        dom.dataset.imageState = 'ready';
        dom.replaceChildren(image);
        if (restoreFocus && document.activeElement === document.body)
          image.focus({ preventScroll: true });
      } catch {
        release();
        if (signal.aborted) return;
        dom.dataset.imageState = 'error';
        const message = document.createElement('span');
        message.setAttribute('role', 'status');
        message.textContent = [alt, t('imageUnavailable')].filter(Boolean).join(' · ');
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.textContent = t('taskRetry');
        retry.onclick = () => void load();
        dom.replaceChildren(message, retry);
        if (restoreFocus && document.activeElement === document.body)
          retry.focus({ preventScroll: true });
      } finally {
        dom.removeAttribute('aria-busy');
      }
    }
    void load();
    return {
      dom,
      ignoreMutation: (mutation) => mutation.type !== 'selection',
      stopEvent: (event) => event.target instanceof Element && !!event.target.closest('button,img'),
      destroy() {
        controller.abort();
        release();
      },
    };
  };
}
