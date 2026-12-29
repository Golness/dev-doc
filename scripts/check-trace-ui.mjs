/** Exercise the production workbench and authorization controls with offline data. */
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { css } from './css.mjs';

const result = await build({
  entryPoints: ['tests/ui-preview.tsx'],
  bundle: true,
  write: false,
  plugins: [css],
  loader: { '.svg': 'text', '.jsonc': 'text' },
  format: 'iife',
});
const root = process.env.DSH_THEME_ROOT ?? 'tests/fixtures/dsh-theme';
const theme = (
  await Promise.all(
    ['base.css', 'design-platform.css', 'gradient-shadow-text.css', 'corner-shape.css'].map(
      (name) => readFile(resolve(root, name), 'utf8'),
    ),
  )
).join('\n');
await mkdir('.cache/ui', { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  for (const width of [360, 600, 1024])
    for (const dark of [false, true]) {
      const page = await browser.newPage({ viewport: { width, height: 720 } });
      const errors = [];
      page.on('pageerror', (error) => errors.push(String(error)));
      page.setDefaultTimeout(4000);
      await page.route('**/*', (route) =>
        route.request().url() === 'http://devdoc.test/?state=create'
          ? route.fulfill({
              contentType: 'text/html',
              body:
                '<style>' +
                theme +
                'html,body,#app{margin:0;height:100%}</style><body ' +
                (dark ? 'data-ds-dark-theme' : '') +
                '><div id="app"></div></body>',
            })
          : route.abort(),
      );
      await page.goto('http://devdoc.test/?state=create');
      await page.addScriptTag({ content: result.outputFiles[0].text });
      const button = (name) => page.getByRole('button', { name, exact: true });
      await button('新建').click();
      await page.getByRole('menuitem', { name: 'Bug 修复', exact: true }).click();
      await button('从 Trace ID 诊断').click();
      const dialog = page.getByRole('dialog');
      const start = button('开始诊断');
      const trace = dialog.locator('input[autocomplete="off"]').first();
      const environment = dialog.getByRole('group', { name: /日志环境/ });
      const position = await environment.evaluate((group) => {
        const title = group.previousElementSibling.getBoundingClientRect();
        const control = group.getBoundingClientRect();
        return { offset: control.x - title.x, gap: control.y - title.bottom, width: control.width };
      });
      assert.ok(Math.abs(position.offset) <= 1 && position.gap >= 4 && position.gap <= 8);
      assert.ok(position.width <= 320);
      const workspaceGap = await dialog
        .getByText('工作区', { exact: true })
        .evaluate(
          (label) =>
            label.nextElementSibling.getBoundingClientRect().left -
            label.getBoundingClientRect().right,
        );
      assert.ok(workspaceGap >= 4 && workspaceGap <= 12);
      await trace.fill('x'.repeat(36));
      assert(await start.isDisabled());
      await button('DEV').focus();
      await page.keyboard.press('Space');
      const checks = dialog.getByRole('checkbox');
      await checks.last().check();
      assert(await start.isEnabled());
      await button('PROD').click();
      assert(!(await checks.last().isChecked()));
      assert(await start.isDisabled());
      await button('TEST').click();
      await checks.last().check();
      assert(await start.isEnabled());
      await dialog.getByText(/hotfix\/alice\//).waitFor();
      await page.screenshot({
        path: '.cache/ui/trace-' + width + '-' + (dark ? 'dark' : 'light') + '.png',
      });
      assert(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth + 1));
      const box = await start.boundingBox();
      assert(box && box.y + box.height <= 720 && box.x >= 0 && box.x + box.width <= width);
      await button('刷新状态').click();
      assert(!(await checks.last().isChecked()));
      assert.equal(await trace.inputValue(), 'x'.repeat(36));
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS hotfix intake', width, dark ? 'dark' : 'light');
    }
} finally {
  await browser.close();
}
