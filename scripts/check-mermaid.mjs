import { build } from 'esbuild';
import { chromium } from 'playwright';
import { mkdir, readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { css } from './css.mjs';

const editorValue = (locator) => locator.evaluate((el) => window.previewEditor(el));
const fillEditor = (locator, value) =>
  locator.evaluate((el, text) => window.previewEditor(el, text), value);
const result = await build({
  entryPoints: ['tests/ui-preview.tsx'],
  bundle: true,
  write: false,
  format: 'iife',
  plugins: [css],
  loader: { '.svg': 'text', '.jsonc': 'text' },
});
const themeRoot = process.env.DSH_THEME_ROOT ?? 'tests/fixtures/dsh-theme';
const theme = (
  await Promise.all(
    ['base.css', 'design-platform.css', 'gradient-shadow-text.css', 'corner-shape.css'].map(
      (name) => readFile(resolve(themeRoot, name), 'utf8'),
    ),
  )
).join('\n');
await mkdir('.cache/ui', { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  for (const dark of [false, true]) {
    for (const width of [1024, 360]) {
      const page = await browser.newPage({ viewport: { width, height: 760 } });
      const errors = [];
      const requests = [];
      const escaped = [];
      const blocked = new Set();
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('requestfailed', (request) => {
        if (request.failure()?.errorText === 'csp') blocked.add(request.url());
      });
      page.on('request', (request) => {
        if (/^https?:/.test(request.url())) requests.push(request.url());
      });
      await page.route(/audit\.invalid|127\.0\.0\.1/, (route) => {
        escaped.push(route.request().url());
        return route.abort();
      });
      await page.route('https://preview.test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body:
            `<style>${theme}html,body,#app{margin:0;height:100%;font:18px/28px serif}</style>` +
            `<body ${dark ? 'data-ds-dark-theme' : ''}><div id="app"></div></body>`,
        }),
      );
      await page.goto('https://preview.test/?state=diagrams');
      requests.length = 0;
      await page.addScriptTag({ content: result.outputFiles[0].text });
      await page.getByRole('button', { name: '文档目录', exact: true }).click();
      await page.getByRole('button', { name: 'technical-solutions', exact: true }).click();
      await page.evaluate(() => {
        const decode = HTMLImageElement.prototype.decode;
        const pending = Promise.withResolvers();
        window.resumeDiagrams = pending.resolve;
        HTMLImageElement.prototype.decode = async function () {
          if (this.dataset.asset === 'diagram') await pending.promise;
          return decode.call(this);
        };
      });
      await page.locator('[data-devdoc-tip="requirement.md"]').click();
      const diagrams = page.locator('.ProseMirror img[src^="data:image/svg+xml"]');
      const control = page.getByRole('button', { name: '图表源码', exact: true }).first();
      await control.waitFor();
      const position = () =>
        control.evaluate((el) => [el.offsetTop, el.offsetLeft, el.offsetHeight]);
      const pendingPosition = await position();
      assert.ok(pendingPosition[0] >= 144);
      await page.evaluate(() => window.resumeDiagrams());
      await page.waitForFunction(() => {
        const images = [...document.querySelectorAll('.ProseMirror img')];
        return images.length === 2 && images.every((image) => image.naturalWidth > 0);
      });
      assert.equal(await diagrams.count(), 2);
      assert.deepEqual(await position(), pendingPosition);
      await diagrams.first().press('Enter');
      const zoom = page.getByRole('dialog', { name: '放大查看' });
      await zoom.getByRole('button', { name: '放大', exact: true }).click();
      await zoom.getByText('125%').waitFor();
      await zoom.getByRole('button', { name: '下一张' }).click();
      await zoom.getByText('2 / 2').waitFor();
      await page.keyboard.press('Escape');
      await zoom.waitFor({ state: 'hidden' });
      const firstSvg = await diagrams.first().getAttribute('src');
      assert.match(
        decodeURIComponent(firstSvg)
          .replace(/<[^>]*>/g, '')
          .replace(/\s+/g, ''),
        /FlowIdentityRequestResolver/,
      );
      assert.doesNotMatch(decodeURIComponent(firstSvg), /foreignObject/);
      assert.equal(await page.locator('code.language-ts').textContent(), 'const value = 42;');
      const source = page.getByRole('button', { name: '图表源码', exact: true }).first();
      assert.equal(await source.getAttribute('aria-expanded'), 'false');
      await source.click();
      assert.equal(await source.getAttribute('aria-expanded'), 'true');
      const code = page.locator('code.language-mermaid').first();
      await code.click();
      await page.keyboard.press('Home');
      await page.keyboard.type('%% edited\n');
      await page.waitForFunction((old) => {
        const image = document.querySelector('.ProseMirror img');
        return image?.getAttribute('src') !== old && image?.naturalWidth > 0;
      }, firstSvg);
      await page.getByRole('button', { name: '保存', exact: true }).click();
      const saved = await page.evaluate(() => window.lastSavedCode.text);
      assert.match(saved, /```mermaid/);
      assert.match(saved, /%% edited/);
      assert.doesNotMatch(saved, /data:image|<svg/);
      await page.getByRole('button', { name: '源码', exact: true }).click();
      const raw = page.getByRole('textbox', { name: '文档内容', exact: true });
      await fillEditor(raw, saved + '\n\n```mermaid\nflowchart TD\nA[unfinished\n```');
      await page.getByRole('button', { name: '富文本', exact: true }).click();
      await page.getByText('图表渲染失败，请检查 Mermaid 语法。', { exact: true }).waitFor();
      const failedHeight = await page
        .getByText('图表渲染失败，请检查 Mermaid 语法。', { exact: true })
        .evaluate((element) => element.offsetHeight);
      assert.equal(
        failedHeight,
        await diagrams.first().evaluate((element) => element.parentElement.offsetHeight),
      );
      assert.equal(
        await page
          .getByRole('button', { name: '图表源码', exact: true })
          .last()
          .getAttribute('aria-expanded'),
        'true',
      );
      assert.match(await page.locator('code.language-mermaid').last().textContent(), /unfinished/);
      await page.getByRole('button', { name: '源码', exact: true }).click();
      await fillEditor(raw, saved);
      await page.getByRole('button', { name: '富文本', exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll('.ProseMirror img').length === 2);
      const beforeTheme = await diagrams.first().getAttribute('src');
      await page.evaluate(() => document.body.toggleAttribute('data-ds-dark-theme'));
      await page.waitForFunction(
        (before) => document.querySelector('.ProseMirror img')?.getAttribute('src') !== before,
        beforeTheme,
      );
      await page.waitForFunction(() =>
        [...document.querySelectorAll('.ProseMirror img')].every((image) => image.naturalWidth > 0),
      );
      await page.screenshot({ path: `.cache/ui/mermaid-${dark ? 'light' : 'dark'}-${width}.png` });
      await page.getByRole('button', { name: '源码', exact: true }).click();
      assert.equal(await editorValue(raw), saved, 'Theme changes must not modify the document');
      await page.getByRole('button', { name: '富文本', exact: true }).click();
      // Observe the actual layout path, including image nodes created before the final SVG.
      await page.getByRole('button', { name: '源码', exact: true }).click();
      await fillEditor(
        raw,
        [
          '```mermaid',
          'flowchart TD',
          ' A@{ img: "https://audit.invalid/mermaid-image.png", label: "Remote", w: 60, h: 60 }',
          '```',
          '```mermaid',
          'flowchart TD',
          ' A@{ img: "http://127.0.0.1:1933/private", label: "Local", w: 60, h: 60 }',
          '```',
          '```mermaid',
          '%%{init: {"securityLevel":"loose", "themeCSS":"@import url(https://audit.invalid/style.css);"}}%%',
          'flowchart TD',
          ' A["<img src=x onerror=parent.__diagramExecuted=true>"]',
          ' click A "javascript:parent.__diagramExecuted=true"',
          '```',
        ].join('\n'),
      );
      await page.getByRole('button', { name: '富文本', exact: true }).click();
      await page.waitForFunction(
        () => document.querySelectorAll('.ProseMirror code.language-mermaid').length === 3,
      );
      // Both success and rejection settle by removing the isolated rendering frames.
      await page.waitForFunction(
        () => document.querySelectorAll('iframe[sandbox="allow-scripts"]').length === 0,
        {},
        { timeout: 25000 },
      );
      assert.equal(await page.evaluate(() => window.__diagramExecuted), undefined);
      assert.deepEqual(escaped, [], 'No external or loopback load may reach the network');
      assert.ok(
        requests.every((url) => blocked.has(url)),
        'Every resource attempt is denied by CSP',
      );
      requests.length = 0;
      // Destroy while a fresh render is queued: no frame or listener may outlive its view.
      await page.getByRole('button', { name: '源码', exact: true }).click();
      await fillEditor(raw, saved);
      await page.getByRole('button', { name: '富文本', exact: true }).click();
      await page.evaluate(() => window.unmountPreview());
      await page.waitForFunction(() => document.querySelector('#app').childElementCount === 0);
      assert.equal(await page.locator('[id^="devdoc-diagram-"]').count(), 0);
      assert.deepEqual(requests, [], 'Rendering must not load CDN scripts or remote resources');
      assert.deepEqual(errors, []);
      await page.close();
      console.log(
        `Mermaid ${dark ? 'dark' : 'light'} ${width}px: render, edit, fallback, theme, cleanup passed`,
      );
    }
  }
} finally {
  await browser.close();
}
