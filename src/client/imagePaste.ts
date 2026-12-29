import { workspaceErrors } from '../shared/errors/workspace';
import { Fragment, Slice, type Node } from '@milkdown/prose/model';
import { Plugin, PluginKey } from '@milkdown/prose/state';
import { AppError } from '../shared/errors';
import { clipboardImages, storeImages, type DocumentImages } from './markdownImages';

interface Pending {
  from: number;
  to: number;
  original: Slice;
  removed: boolean;
}

function replaceImages(fragment: Fragment, source: string): Fragment {
  const nodes: Node[] = [];
  fragment.forEach((node) =>
    nodes.push(
      node.type.name === 'image'
        ? node.type.create({ ...node.attrs, src: source }, null, node.marks)
        : node.isLeaf
          ? node
          : node.copy(replaceImages(node.content, source)),
    ),
  );
  return Fragment.fromArray(nodes);
}

/** Keep the insertion range mapped while typing, and release the owned upload on editor teardown. */
export function imagePaste(getContext: () => DocumentImages) {
  const key = new PluginKey<Pending | null>('devdoc-image-paste');
  let running: AbortController | undefined;
  return new Plugin<Pending | null>({
    key,
    state: {
      init: () => null,
      apply(tr, pending) {
        const next: Pending | null | undefined = tr.getMeta(key);
        if (next !== undefined) return next;
        if (!pending || !tr.docChanged) return pending;
        const start = tr.mapping.mapResult(pending.from, pending.from === pending.to ? -1 : 1);
        const end = tr.mapping.mapResult(pending.to, -1);
        return {
          ...pending,
          from: start.pos,
          to: Math.max(start.pos, end.pos),
          removed: pending.removed || start.deletedAcross || end.deletedAcross,
        };
      },
    },
    view: () => ({
      destroy() {
        running?.abort();
        running = undefined;
      },
    }),
    props: {
      handlePaste(view, event, originalSlice) {
        if (
          !view.editable ||
          !event.clipboardData ||
          view.state.selection.$from.parent.type.spec.code
        )
          return false;
        const files = clipboardImages(event.clipboardData);
        if (!files.length) return false;
        const context = getContext();
        if (running) {
          context.onError(new AppError(workspaceErrors.imagePending));
          return true;
        }
        const controller = new AbortController();
        running = controller;
        const { from, to } = view.state.selection;
        const scope = context.scope;
        view.dispatch(
          view.state.tr.setMeta(key, {
            from,
            to,
            original: view.state.doc.slice(from, to),
            removed: false,
          }),
        );
        context.onBusy(true);
        void (async () => {
          try {
            const sources = await storeImages(files, context, controller.signal);
            if (controller.signal.aborted || view.isDestroyed || scope !== getContext().scope)
              return;
            const pending = key.getState(view.state);
            if (
              !view.editable ||
              !pending ||
              pending.removed ||
              !view.state.doc.slice(pending.from, pending.to).eq(pending.original)
            )
              throw new AppError(workspaceErrors.imagePasteChanged);
            let count = 0;
            originalSlice.content.descendants((node) => {
              if (node.type.name === 'image') count++;
            });
            const slice =
              sources.length === 1 && count === 1
                ? new Slice(
                    replaceImages(originalSlice.content, sources[0]),
                    originalSlice.openStart,
                    originalSlice.openEnd,
                  )
                : new Slice(
                    Fragment.fromArray(
                      sources.map((src) => view.state.schema.nodes.image.create({ src, alt: '' })),
                    ),
                    0,
                    0,
                  );
            view.dispatch(
              view.state.tr
                .replaceRange(pending.from, pending.to, slice)
                .setMeta('paste', true)
                .setMeta('uiEvent', 'paste'),
            );
          } catch (error) {
            if (!controller.signal.aborted) getContext().onError(error);
          } finally {
            if (running === controller) {
              running = undefined;
              if (!view.isDestroyed) {
                view.dispatch(view.state.tr.setMeta(key, null));
                getContext().onBusy(false);
              }
            }
          }
        })();
        return true;
      },
    },
  });
}
