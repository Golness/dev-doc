import assert from 'node:assert/strict';

const design = [
  '# 访问权限校验',
  '## 1. 提交前校验',
  '检查操作人和当前版本。',
  '| 字段 | 用途 |\n| --- | --- |\n| version | 并发校验 |',
  '```ts\nconst version = 1;\n```',
  '![流程](assets/images/' + 'a'.repeat(64) + '.png)',
  '![远程图片](https://image.invalid/blocked.png)',
  '## 2. 异常处理',
  ...Array(22).fill('保存失败时保留草稿，重新加载前核对远端版本。'),
].join('\n\n');

export async function checkSolutionReader(browser, theme, bundle) {
  for (const dark of [false, true]) {
    for (const lang of ['zh', 'en']) {
      const page = await browser.newPage({ viewport: { width: 1200, height: 760 } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const label = (zh, en) => (lang === 'zh' ? zh : en);
      const button = (zh, en = zh) =>
        page.getByRole('button', { name: label(zh, en), exact: true });
      const shot = async (name) =>
        page.screenshot({
          path: '.cache/ui/design-' + name + '-' + lang + '-' + (dark ? 'dark' : 'light') + '.png',
        });
      page.setDefaultTimeout(6000);
      try {
        await page.route('**/*', async (route) => {
          const url = new URL(route.request().url());
          if (url.origin !== 'http://devdoc.test') {
            errors.push(url.origin);
            return route.abort();
          }
          if (url.pathname === '/')
            return route.fulfill({
              contentType: 'text/html',
              body:
                '<style>' +
                theme +
                'html,body,#app{margin:0;height:100%}</style><body ' +
                (dark ? 'data-ds-dark-theme' : '') +
                '><div id="app"></div></body>',
            });
          const cmd = route.request().postDataJSON();
          if (
            cmd.operation === 'solution' &&
            cmd.action === 'inspect' &&
            cmd.path === 'docs-需求文档.md'
          )
            return route.fulfill({
              json: {
                baseline: {
                  kind: 'solutionBaseline',
                  head: 'a'.repeat(40),
                  version: 'b'.repeat(64),
                  branch: 'feature/alice/2026-12-14-docs',
                  matched: true,
                  exists: true,
                  roots: ['./'],
                },
                requirement: '# Demand',
                design,
                backend: 'preview',
                available: true,
                job: null,
                candidate: null,
              },
            });
          if (cmd.operation === 'listPromptSkills') return route.fulfill({ json: [] });
          errors.push(cmd.operation);
          return route.abort();
        });
        await page.goto('http://devdoc.test/?state=writing&lang=' + lang);
        await page.addScriptTag({ content: bundle });
        await page.evaluate((text) => {
          window.imageControls.saved.set('docs-需求文档.md', '# Demand');
          window.imageControls.saved.set('docs-技术方案.md', text);
          window.imageControls.holdRead = true;
        }, design);
        await button('文档目录', 'Document directory').click();
        await button('technical-solutions').click();
        await button('需求', 'Requirements').click();
        await button('技术方案', 'Technical design').click();
        const reader = page.locator('.ProseMirror[contenteditable=false]');
        await reader.locator('h1').waitFor();
        assert.equal(await reader.locator('h2').count(), 2);
        await reader.locator('table td').first().waitFor();
        await reader.locator('pre').first().waitFor();
        const slot = reader.locator('[data-image-state]');
        await reader.locator('[data-image-state="pending"]').waitFor();
        const size = () =>
          slot.evaluate((node) => [node.offsetWidth, node.offsetHeight, node.offsetTop]);
        const reserved = await size();
        assert.ok(reserved[0] > 0 && reserved[1] >= 128);
        await page.evaluate(() => {
          window.imageControls.corrupt = true;
          window.imageControls.holdRead = false;
          window.imageControls.release();
        });
        const retry = reader.getByRole('button', { name: label('重试', 'Retry') });
        await retry.waitFor();
        assert.deepEqual(await size(), reserved);
        await page.evaluate(() => {
          window.imageControls.corrupt = false;
        });
        await retry.press('Enter');
        const image = reader.locator('img[alt="流程"]');
        await image.waitFor();
        assert.match(await image.getAttribute('src'), /^blob:/);
        assert.deepEqual(await size(), reserved);
        await image.press('Enter');
        await page.getByRole('dialog').waitFor();
        const zoom = button('放大', 'Zoom in');
        const download = button('下载 PNG', 'Download PNG');
        const initialBox = await download.boundingBox();
        await zoom.click();
        await zoom.click();
        assert.deepEqual(await download.boundingBox(), initialBox);
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'hidden' });
        await page
          .getByRole('navigation', { name: label('大纲', 'Contents'), exact: true })
          .waitFor();
        const outline = page.getByRole('navigation', {
          name: label('大纲', 'Contents'),
          exact: true,
        });
        await outline.getByText('1. 提交前校验', { exact: true }).waitFor();
        assert.ok((await outline.boundingBox()).x < (await reader.boundingBox()).x);
        await outline.getByRole('button', { name: label('收起大纲', 'Hide contents') }).click();
        const full = (await reader.boundingBox()).width;
        assert.ok(full > 800, String(full));
        await button('标准宽度', 'Reading width').click();
        const normal = (await reader.boundingBox()).width;
        assert.ok(Math.abs(normal - 800) < 2, String(normal));
        await button('全宽阅读', 'Full width').click();
        assert.equal((await reader.boundingBox()).width, full);
        const edit = button('编辑方案', 'Edit design');
        const checkFit = async (controls) => {
          for (const control of controls) {
            const bounds = await control.boundingBox();
            const { width, height } = page.viewportSize();
            assert.ok(
              bounds &&
                bounds.x >= -1 &&
                bounds.x + bounds.width <= width + 1 &&
                bounds.y >= -1 &&
                bounds.y + bounds.height <= height + 1,
              JSON.stringify({ lang, dark, control: String(control), bounds, width, height }),
            );
          }
        };
        for (const width of [1024, 960, 959, 600, 599, 360]) {
          await page.setViewportSize({ width, height: 760 });
          await checkFit([reader.locator('h1'), edit, button('标准宽度', 'Reading width')]);
          if (width === 1024 || width === 360) await shot('saved-' + width);
        }
        await page.setViewportSize({ width: 1024, height: 760 });
        const scroll = page.locator('[data-document-scroll]').first();
        await scroll.evaluate(
          (el) =>
            new Promise((resolve) => {
              el.addEventListener('scroll', () => resolve(), { once: true });
              el.scrollTop = 192;
            }),
        );
        await edit.press('Enter');
        const editor = page.locator('.ProseMirror[contenteditable=true]');
        await editor.locator('h1').waitFor();
        await page.waitForFunction(
          () => document.querySelector('[data-document-scroll]').scrollTop >= 190,
        );
        const notes = page.getByRole('textbox', { name: label('优化要点', 'Refinement notes') });
        const optimize = button('优化', 'Optimize');
        const save = button('保存并解析规范', 'Save and analyze standards');
        await notes.fill('核对权限');
        await notes.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true });
        await page.keyboard.press('Tab');
        assert.ok(await optimize.evaluate((el) => el === document.activeElement));
        for (const width of [1024, 960, 959, 600, 599, 360]) {
          await page.setViewportSize({ width, height: 760 });
          await checkFit([notes, optimize, save]);
          if (width === 1024 || width === 360) await shot('edit-' + width);
        }
        await page.setViewportSize({ width: 1260, height: 480 });
        await page.locator('#app').evaluate((el) => (el.style.width = '360px'));
        await checkFit([notes, optimize, save]);
        await page.setViewportSize({ width: 1280, height: 1000 });
        await page.locator('#app').evaluate((el) => {
          el.style.width = '';
          el.style.zoom = '2';
        });
        await checkFit([notes, optimize, save]);
        await page.locator('#app').evaluate((el) => (el.style.zoom = ''));
        assert.equal(await notes.inputValue(), '核对权限');
        assert.deepEqual(errors, []);
      } catch (error) {
        await shot('failure');
        console.error({
          lang,
          dark,
          errors,
          text: (await page.locator('body').innerText()).slice(0, 300),
        });
        throw error;
      } finally {
        await page.close();
      }
    }
  }
}
