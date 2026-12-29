import type { NodeViewConstructor } from '@milkdown/prose/view';
import type { Translate } from './locale';
import { editorAction, copyText } from './editorAction';
import controls from './controls.module.css';
import css from './files.module.css';
import { renderDiagram } from './renderDiagram';

import type { ClientDefaults } from '../shared/defaults';

/** Keep editable source in contentDOM; diagram rendering never rewrites the document. */
export function markdownCodeBlockView(
  current: () => { dark: boolean; t: Translate; editor: ClientDefaults['editor'] },
  renderers: Set<() => void>,
): NodeViewConstructor {
  return (initial) => {
    let node = initial;
    const language = typeof node.attrs.language === 'string' ? node.attrs.language : '';
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    pre.dataset.language = language;
    if (language) code.className = `language-${language}`;
    pre.append(code);
    if (language.toLowerCase() !== 'mermaid') {
      const block = document.createElement('div');
      block.className = css.codeBlock;
      const tools = document.createElement('div');
      tools.className = css.contentTools;
      tools.contentEditable = 'false';
      const badge = document.createElement('span');
      badge.textContent = language;
      const lines = document.createElement('span');
      lines.className = css.lineNumbers;
      lines.contentEditable = 'false';
      lines.setAttribute('aria-hidden', 'true');
      lines.hidden = true;
      const updateLines = () => {
        if (!lines.hidden)
          lines.textContent = Array.from(
            { length: node.textContent.split('\n').length },
            (_, i) => i + 1,
          ).join('\n');
      };
      const t = current().t;
      const numbers = editorAction(t('deskNumbers'), (button) => {
        lines.hidden = !lines.hidden;
        button.setAttribute('aria-pressed', String(!lines.hidden));
        updateLines();
      });
      numbers.setAttribute('aria-pressed', 'false');
      const wrap = editorAction(t('deskWrap'), (button) => {
        const enabled = pre.dataset.wrap !== 'true';
        pre.dataset.wrap = String(enabled);
        button.setAttribute('aria-pressed', String(enabled));
        if (enabled) {
          lines.hidden = true;
          numbers.setAttribute('aria-pressed', 'false');
        }
        numbers.disabled = enabled;
      });
      wrap.setAttribute('aria-pressed', 'false');
      tools.append(
        badge,
        numbers,
        wrap,
        editorAction(t('deskCopy'), (button) => void copyText(button, node.textContent, t)),
      );
      pre.prepend(lines);
      block.append(tools, pre);
      return {
        dom: block,
        contentDOM: code,
        update(next) {
          if (next.type !== node.type || next.attrs.language !== node.attrs.language) return false;
          node = next;
          updateLines();
          return true;
        },
        stopEvent: (event) => event.target instanceof Node && tools.contains(event.target),
        ignoreMutation: (mutation) =>
          mutation.type !== 'selection' && !code.contains(mutation.target),
      };
    }

    const dom = document.createElement('div');
    dom.className = css.diagram;
    const preview = document.createElement('div');
    preview.className = css.diagramPreview;
    preview.contentEditable = 'false';
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.contentEditable = 'false';
    trigger.className = controls.disclosure;
    const content = document.createElement('div');
    const id = crypto.getRandomValues(new Uint32Array(4)).join('-');
    let rendering = 0;
    content.id = `devdoc-diagram-source-${id}`;
    trigger.setAttribute('aria-controls', content.id);
    const setOpen = (open: boolean) => {
      content.hidden = !open;
      trigger.setAttribute('aria-expanded', String(open));
    };
    setOpen(false);
    trigger.onclick = () => setOpen(!!content.hidden);
    content.append(pre);
    dom.append(preview, trigger, content);
    let destroyed = false;
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let pending = false;
    const lifetime = new AbortController();

    // Mermaid cannot abort a layout. Keep one active layout and coalesce edits until it settles.
    const render = async () => {
      if (running || destroyed) return;
      clearTimeout(timer);
      running = true;
      pending = false;
      const version = revision;
      const source = node.textContent;
      const { dark, t } = current();
      trigger.textContent = t('diagramSource');
      preview.setAttribute('aria-busy', 'true');
      if (!preview.querySelector('img')) preview.textContent = t('diagramLoading');
      const container = document.createElement('div');
      container.className = css.diagramMeasure;
      dom.append(container);
      try {
        const svg = await renderDiagram(
          container,
          `devdoc-diagram-${id}-${++rendering}`,
          source,
          dark,
          lifetime.signal,
          current().editor.diagramTimeoutMs,
        );
        if (destroyed || version !== revision) return;
        const image = document.createElement('img');
        image.alt = source;
        image.dataset.asset = 'diagram';
        image.tabIndex = 0;
        image.dataset.devdocTip = t('viewAsset');
        image.setAttribute('role', 'button');
        image.setAttribute('aria-label', t('viewAsset'));
        image.onkeydown = (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            image.click();
          }
        };
        // SVG is displayed in an image context, never inserted into the editable host DOM.
        image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
        await image.decode();
        if (destroyed || version !== revision) return;
        const restoreFocus = preview.contains(document.activeElement);
        preview.replaceChildren(image);
        if (restoreFocus) image.focus({ preventScroll: true });
      } catch {
        if (!destroyed && version === revision) {
          preview.textContent = t('diagramFailed');
          setOpen(true);
        }
      } finally {
        if (version === revision) preview.removeAttribute('aria-busy');
        container.remove();
        running = false;
        if (pending && !destroyed) void render();
      }
    };
    const refresh = () => {
      revision++;
      pending = true;
      clearTimeout(timer);
      timer = setTimeout(() => void render(), current().editor.diagramDebounceMs);
    };
    renderers.add(refresh);
    void render();
    return {
      dom,
      contentDOM: code,
      update(next) {
        if (next.type !== node.type || next.attrs.language !== node.attrs.language) return false;
        const changed = next.textContent !== node.textContent;
        node = next;
        if (changed) refresh();
        return true;
      },
      stopEvent(event) {
        return (
          event.target instanceof globalThis.Node &&
          (trigger.contains(event.target) || preview.contains(event.target))
        );
      },
      ignoreMutation(mutation) {
        if (mutation.type === 'selection') return false;
        return !code.contains(mutation.target);
      },
      destroy() {
        destroyed = true;
        lifetime.abort();
        revision++;
        clearTimeout(timer);
        renderers.delete(refresh);
        trigger.onclick = null;
      },
    };
  };
}
