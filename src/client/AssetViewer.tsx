import * as React from 'react';
import type { Translate } from './locale';
import { Modal } from './Modal';
import { Button } from './Controls';
import css from './assetViewer.module.css';

export interface Gallery {
  items: { url: string; alt: string; diagram: boolean }[];
  index: number;
}
const fit = { x: 0, y: 0, scale: 1 };
async function png(image: HTMLImageElement) {
  const width = image.naturalWidth,
    height = image.naturalHeight;
  if (!width || !height || width * height > 16000000 || Math.max(width, height) > 16384)
    throw new Error('Image size');
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.drawImage(image, 0, 0);
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Export failed'))),
      'image/png',
    ),
  );
}

export function AssetViewer({
  gallery,
  t,
  close,
}: {
  gallery: Gallery;
  t: Translate;
  close: () => void;
}) {
  const [index, select] = React.useState(gallery.index);
  const item = gallery.items[index];
  const [view, setView] = React.useState(fit);
  const [message, setMessage] = React.useState('');
  const [failed, setFailed] = React.useState(false);
  const image = React.useRef<HTMLImageElement>(null);
  const stage = React.useRef<HTMLDivElement>(null);
  const drag = React.useRef<{ x: number; y: number }>(undefined);
  const [busy, setBusy] = React.useState(false);
  const zoom = React.useCallback(
    (ratio: number) =>
      setView((v) => ({ ...v, scale: Math.min(12, Math.max(0.25, v.scale * ratio)) })),
    [],
  );
  React.useEffect(() => {
    const surface = stage.current;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      zoom(e.deltaY > 0 ? 0.85 : 1 / 0.85);
    };
    surface?.addEventListener('wheel', wheel, { passive: false });
    return () => surface?.removeEventListener('wheel', wheel);
  }, [zoom]);
  const go = (offset: number) => {
    if (busy) return;
    setFailed(false);
    select((index + offset + gallery.items.length) % gallery.items.length);
    setView(fit);
    setMessage('');
  };
  const exportImage = async (copy: boolean) => {
    const node = image.current;
    if (!node || busy) return;
    setBusy(true);
    setMessage('');
    try {
      if (copy && item.diagram) await navigator.clipboard.writeText(item.alt);
      else {
        const blob = await png(node);
        if (image.current !== node) return;
        if (copy) await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        else {
          const link = document.createElement('a');
          const url = URL.createObjectURL(blob);
          try {
            link.href = url;
            link.download = item.diagram ? 'diagram.png' : 'image.png';
            link.click();
          } finally {
            URL.revokeObjectURL(url);
          }
        }
      }
      if (copy) setMessage(t('deskCopied'));
    } catch {
      setMessage(t(copy ? 'copyFailed' : 'viewFail'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={t('viewAsset')} size="widePicker" t={t} onClose={close}>
      <div
        className={css.viewer}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight') go(1);
          if (e.key === 'ArrowLeft') go(-1);
        }}
      >
        <div className={css.actions}>
          {gallery.items.length > 1 && (
            <>
              <Button size="sm" disabled={busy} onClick={() => go(-1)}>
                {t('viewPrev')}
              </Button>
              <span style={{ minWidth: 2 * String(gallery.items.length).length + 3 + 'ch' }}>
                {index + 1} / {gallery.items.length}
              </span>
              <Button size="sm" disabled={busy} onClick={() => go(1)}>
                {t('viewNext')}
              </Button>
            </>
          )}
          <Button size="sm" aria-label={t('viewSmaller')} onClick={() => zoom(0.8)}>
            −
          </Button>
          <span className={css.scale}>{Math.round(view.scale * 100)}%</span>
          <Button size="sm" aria-label={t('viewBigger')} onClick={() => zoom(1.25)}>
            +
          </Button>
          <Button size="sm" onClick={() => setView(fit)}>
            {t('viewFit')}
          </Button>
          <Button
            className={css.copy}
            size="sm"
            disabled={busy || failed}
            onClick={() => void exportImage(true)}
          >
            {t(item.diagram ? 'deskCopy' : 'viewCopy')}
          </Button>
          <Button size="sm" disabled={busy || failed} onClick={() => void exportImage(false)}>
            {t('viewSave')}
          </Button>
        </div>
        <div
          className={css.stage}
          ref={stage}
          data-initial-focus
          tabIndex={0}
          onClick={(e) => {
            if (e.target === e.currentTarget) close();
          }}
          onDoubleClick={() => setView(fit)}
          onPointerDown={(e) => {
            if (e.target !== image.current) return;
            image.current?.setPointerCapture(e.pointerId);
            drag.current = { x: e.clientX - view.x, y: e.clientY - view.y };
          }}
          onPointerMove={(e) => {
            const origin = drag.current;
            if (origin) setView({ ...view, x: e.clientX - origin.x, y: e.clientY - origin.y });
          }}
          onLostPointerCapture={() => {
            drag.current = undefined;
          }}
        >
          {message && (
            <span className={css.feedback} role="status">
              {message}
            </span>
          )}
          {failed ? (
            <span role="alert">{t('imageUnavailable')}</span>
          ) : (
            <img
              key={item.url}
              onError={() => setFailed(true)}
              ref={image}
              src={item.url}
              alt={item.alt}
              draggable={false}
              style={{
                transform: 'translate(' + view.x + 'px,' + view.y + 'px) scale(' + view.scale + ')',
              }}
            />
          )}
        </div>
      </div>
    </Modal>
  );
}
