import * as React from 'react';

export interface PreviewPalette {
  text?: string;
  background?: string;
  muted?: string;
  border?: string;
  code?: string;
  link?: string;
}

export function usePreviewTheme() {
  const root = React.useRef<HTMLDivElement>(null);
  const [dark, setDark] = React.useState(false);
  const [palette, setPalette] = React.useState<PreviewPalette>({});
  React.useEffect(() => {
    const update = () => {
      if (root.current) {
        const styles = window.getComputedStyle(root.current);
        const next: PreviewPalette = {
          text: styles.getPropertyValue('--dsw-alias-label-primary'),
          background: styles.getPropertyValue('--dsw-alias-bg-base'),
          muted: styles.getPropertyValue('--dsw-alias-label-secondary'),
          border: styles.getPropertyValue('--dsw-alias-border-l3'),
          code: styles.getPropertyValue('--dsw-alias-bg-layer-1'),
          link: styles.getPropertyValue('--dsw-alias-state-business-primary'),
        };
        setPalette((previous) =>
          JSON.stringify(previous) === JSON.stringify(next) ? previous : next,
        );
      }
      const channels =
        root.current && window.getComputedStyle(root.current).backgroundColor.match(/\d+/g);
      if (channels && channels.length >= 3) {
        setDark(
          Number(channels[0]) * 0.299 + Number(channels[1]) * 0.587 + Number(channels[2]) * 0.114 <
            128,
        );
      }
    };
    update();
    const observer = new window.MutationObserver(update);
    for (
      let ancestor: HTMLElement | null = root.current;
      ancestor;
      ancestor = ancestor.parentElement
    ) {
      observer.observe(ancestor, {
        attributes: true,
        attributeFilter: ['class', 'data-ds-dark-theme', 'style'],
      });
    }
    return () => observer.disconnect();
  }, []);
  return { root, dark, palette };
}
