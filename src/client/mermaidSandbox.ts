import mermaid from 'mermaid';

// This entry runs only inside an opaque sandbox. CSP blocks network access during layout,
// including Image.decode and CSS resources, before any SVG is returned to the editor.
mermaid.initialize({
  startOnLoad: false,
  securityLevel: 'strict',
  suppressErrorRendering: true,
  htmlLabels: false,
  flowchart: { htmlLabels: false },
  secure: [
    'secure',
    'securityLevel',
    'startOnLoad',
    'maxTextSize',
    'suppressErrorRendering',
    'htmlLabels',
    'flowchart',
    'themeCSS',
    'dompurifyConfig',
  ],
});
window.removeEventListener('load', mermaid.contentLoaded);
let accepted = false;
window.addEventListener('message', async (event: MessageEvent<unknown>) => {
  if (event.source !== parent || accepted || !event.data || typeof event.data !== 'object') return;
  const value = event.data as Record<string, unknown>;
  if (
    typeof value.source !== 'string' ||
    typeof value.id !== 'string' ||
    typeof value.dark !== 'boolean'
  )
    return;
  accepted = true;
  try {
    const themed = `%%{init: {"theme":"${value.dark ? 'dark' : 'default'}"}}%%\n${value.source}`;
    const { svg } = await mermaid.render(value.id, themed, document.body);
    parent.postMessage({ id: value.id, svg }, '*');
  } catch {
    parent.postMessage({ id: value.id, failed: true }, '*');
  }
});
