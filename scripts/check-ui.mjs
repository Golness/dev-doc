import { build } from 'esbuild';
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { css } from './css.mjs';
import { checkSolutionReader } from './check-solution-ui.mjs';

async function checkHostFont(locator, code = false) {
  const [actual, expected] = await locator.evaluate((el, code) => {
    const sample = document.createElement('span');
    sample.style.fontFamily = code
      ? 'var(--ds-font-family-code, ui-monospace, monospace)'
      : 'var(--dsw-font-family, system-ui, sans-serif)';
    document.body.append(sample);
    try {
      return [getComputedStyle(el).fontFamily, getComputedStyle(sample).fontFamily];
    } finally {
      sample.remove();
    }
  }, code);
  assert.equal(actual, expected, 'Unexpected font on ' + locator);
}

async function checkFieldPosition(input) {
  const metrics = await input.evaluate((el) => {
    const panel = el.closest('[role="tabpanel"]');
    const label = el.labels[0].getBoundingClientRect();
    const box = el.parentElement.getBoundingClientRect();
    return {
      inset: label.x - panel.getBoundingClientRect().x,
      offset: box.x - label.x,
      gap: box.y - label.bottom,
      stacked: panel.clientWidth - parseFloat(getComputedStyle(panel).paddingLeft) * 2 < 600,
    };
  });
  assert.ok(metrics.inset >= 0 && metrics.inset <= 32, JSON.stringify(metrics));
  if (metrics.stacked) {
    assert.ok(
      Math.abs(metrics.offset) <= 1 && metrics.gap >= 4 && metrics.gap <= 14,
      JSON.stringify(metrics),
    );
  } else {
    assert.ok(metrics.offset > 0 && metrics.offset <= 180, JSON.stringify(metrics));
  }
}

async function checkDisclosure(summary, open) {
  await checkHostFont(summary);
  const state = await summary.evaluate((el) => {
    const arrow = el.querySelector(':scope > svg:first-child');
    return {
      marker: getComputedStyle(el).listStyleType,
      open: el.parentElement.open,
      arrow: arrow?.getAttribute('aria-hidden'),
      rotated: arrow && getComputedStyle(arrow).transform !== 'none',
    };
  });
  assert.deepEqual(state, { marker: 'none', open, arrow: 'true', rotated: open });
}

async function checkTooltipContrast(tooltip) {
  const helpStyle = await tooltip.evaluate((el) => {
    const style = getComputedStyle(el);
    const luminance = (color) =>
      color
        .match(/[\d.]+/g)
        .slice(0, 3)
        .map((value) => Number(value) / 255)
        .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
        .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
    const foreground = luminance(style.color),
      background = luminance(style.backgroundColor);
    return {
      contrast:
        (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05),
    };
  });
  assert.ok(helpStyle.contrast >= 4.5, 'Tooltip text has readable theme contrast');
}

async function reviewShot(page, name) {
  const { width } = page.viewportSize();
  const dark = await page.locator('body').evaluate((el) => el.hasAttribute('data-ds-dark-theme'));
  await page.screenshot({
    path: `.cache/ui/review-${name}-${dark ? 'dark' : 'light'}-${width}.png`,
    scale: 'css',
  });
}

const deliveryFixture = JSON.parse(await readFile('tests/fixtures/delivery-contract.json', 'utf8'));

function deliveryPage(intent = JSON.parse(deliveryFixture.response.data)) {
  return {
    state: intent,
    baseline: {
      kind: 'solutionBaseline',
      version: 'a'.repeat(64),
      branch: 'feature',
      head: 'a'.repeat(40),
      matched: true,
      exists: false,
      roots: ['./'],
    },
    stamp: 'a'.repeat(64),
    pending: false,
    backend: 'codex',
    ready: true,
    hasDemand: true,
    hasDesign: false,
    compatible: false,
    granted: false,
    failed: null,
  };
}

async function checkOverview(browser, theme, script) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(6000);
  const button = (name) => page.getByRole('button', { name, exact: true });
  let offline = false;
  const initialRead = Promise.withResolvers();
  let watched = 0;
  let finished = false;
  const intent = JSON.parse(deliveryFixture.response.data);
  let writes = 0;
  await page.route('http://devdoc.test/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<style>${theme}html,body,#app{margin:0;height:100%}</style><body data-ds-dark-theme><div id="app"></div></body>`,
    }),
  );
  await page.route('http://devdoc.test/dev-doc/api', async (route) => {
    const input = route.request().postDataJSON();
    if (input.operation === 'delivery') {
      if (input.action !== 'inspect') {
        writes++;
        assert.equal(input.revision, intent.revision++);
        intent.paused = input.action === 'pause';
        intent.next = intent.paused ? 'paused' : 'solution';
      }
      return route.fulfill({
        json: deliveryPage(intent),
      });
    }
    if (input.operation === 'getAgentJob' && input.id === 'background-design') {
      watched++;
      return route.fulfill({
        json: {
          id: input.id,
          attempt: 1,
          revision: 0,
          phase: 'design',
          status: finished ? 'succeeded' : 'running',
          accepted: finished ? 1 : 0,
          total: 1,
          terminal: finished,
          events: [],
          retryable: false,
          result: null,
          error: null,
        },
      });
    }
    if (input.operation !== 'deliveryOverview')
      return route.fulfill({ status: 409, json: { error: 'FILE_CHANGED' } });
    await initialRead.promise;
    if (offline && input.workspaceId === 'b')
      return route.fulfill({ status: 503, json: { error: 'WORKER_BUSY' } });
    const rows = (
      input.workspaceId === 'a'
        ? [
            ['local-docs', '图书标签管理优化', 'coding', 'blocker'],
            ['technical-solutions', 'docs', 'taskPlan', 'confirm'],
            ['campaign', '活动预览', 'solution', 'running'],
          ]
        : [
            ['technical-solutions', '订单导出', 'solution', 'candidate'],
            ['rules', '交期调整', 'rules', 'running'],
            ['pricing', '价格核对', 'taskPlan', 'interrupted'],
          ]
    ).map(([directory, name, stage, reason]) => ({
      job: offline && directory === 'campaign' ? 'background-design' : null,
      directory,
      path: name + '-需求文档.md',
      stage,
      reason: finished && directory === 'campaign' ? 'candidate' : reason,
      total: stage === 'coding' ? 3 : 0,
      done: stage === 'coding' ? 3 : 0,
      version: stage === 'coding' ? 2 : 0,
      updated: 0,
    }));
    return route.fulfill({
      json: { project: 'docs', summary: { kind: 'overview', rows, next: 0 } },
    });
  });
  await page.goto('http://devdoc.test/?state=requirement&flows=yes');
  await page.addScriptTag({ content: script });
  await page.evaluate(() => window.imageControls.saved.set('docs-需求文档.md', '# Requirement'));
  await button('总览').click();
  const placeholder = page.locator('[data-skeleton="rows"]');
  await placeholder.waitFor();
  assert.equal(await placeholder.locator('button, input, [tabindex]').count(), 0);
  assert.equal(await placeholder.getAttribute('aria-busy'), 'true');
  const firstBox = await placeholder.locator('[data-placeholder-row]').first().boundingBox();
  await page.setViewportSize({ width: 360, height: 760 });
  assert.ok(await placeholder.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await page.setViewportSize({ width: 1280, height: 800 });
  initialRead.resolve();
  await button('待我处理 3').waitFor();
  const list = page.getByRole('region', { name: '需求总览' }).getByRole('listitem');
  assert.equal(await list.count(), 6);
  assert.equal(await placeholder.count(), 0);
  const realBox = await list.first().boundingBox();
  assert.ok(firstBox && realBox);
  assert.ok(Math.abs(firstBox.y - realBox.y) < 2 && Math.abs(firstBox.width - realBox.width) < 2);
  assert.ok(
    await list.evaluateAll((rows) =>
      rows.every((row) => parseFloat(getComputedStyle(row).borderInlineStartWidth) === 0),
    ),
  );
  await reviewShot(page, 'overview');
  await button('工作区').click();
  await page.getByRole('option', { name: 'demo-shop' }).click();
  assert.equal(await list.count(), 3);
  await button('清除筛选').click();
  await button('待我处理 3').click();
  assert.equal(await list.count(), 3);
  await button('进行中 6').click();
  await button('需求总览 · 待我处理 3').click();
  assert.equal(await list.count(), 3);
  const search = page.getByPlaceholder('搜索需求、工作区或目录');
  await search.fill('图书');
  const overviewRow = list.filter({ hasText: '图书标签管理优化' });
  await overviewRow.click({ position: { x: 5, y: 5 } });
  await button('分支交付').click();
  await button('检查已有成果').click();
  await page.getByRole('dialog').getByText('可沿用').first().waitFor();
  assert.equal(writes, 0);
  await reviewShot(page, 'takeover');
  await page.keyboard.press('Escape');
  await button('暂停').click();
  await button('继续推进').click();
  await button('推进方式').click();
  await page.getByRole('option', { name: '自动推进' }).click();
  assert.ok(await button('授权并推进').isDisabled());
  await page.keyboard.press('Escape');
  await button('查看推进记录').click();
  await page.getByText('还没有开始编码').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(writes, 2);
  assert.ok(await button('下一待办').isDisabled());
  await reviewShot(page, 'switcher');
  await button('切换需求').click();
  await page.getByRole('option', { name: /docs · demo-library/ }).click();
  await button('分支交付').click();
  await button('总览').click();
  assert.equal(await search.inputValue(), '图书');
  await button('清除筛选').click();
  await button('图书标签管理优化').press('Enter');
  await page.getByRole('heading', { name: '等待可交付的候选' }).waitFor();
  await button('下一待办').click();
  await page.getByRole('button', { name: '编码任务', pressed: true }).waitFor();
  await button('总览').click();
  for (const width of [1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await reviewShot(page, 'overview');
    const overflow = await page.evaluate(() =>
      [document.body, ...document.querySelectorAll('ol,li')]
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => [el.className, el.clientWidth, el.scrollWidth]),
    );
    assert.deepEqual(overflow, [], String(width) + 'px ' + JSON.stringify(overflow));
  }
  offline = true;
  await button('刷新').click();
  await page.getByText(/工作区状态待核对/).waitFor();
  assert.equal(await list.count(), 3);
  await page
    .getByRole('button', { name: /正在生成技术方案/ })
    .first()
    .waitFor();
  await button('图书标签管理优化').click();
  finished = true;
  await page
    .getByRole('button', { name: /待审阅/ })
    .first()
    .waitFor();
  assert.ok(watched >= 2);
  await page.setViewportSize({ width: 1280, height: 800 });
  await button('总览').click();
  await button('待我处理 3').waitFor();
  await page.close();
}

async function checkActionMenu(page, action, dark) {
  const menu = page.getByRole('menu');
  const rows = menu.getByRole('menuitem');
  const item = rows.first();
  await item.waitFor();
  const bounds = await menu.boundingBox();
  const row = await item.boundingBox();
  assert.ok(bounds && row);
  assert.equal(row.height, 32);
  assert.equal(bounds.height, row.height * (await rows.count()) + 8);
  assert.equal(bounds.width, row.width + 8);
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= page.viewportSize().width);
  let top = bounds.y;
  if (action !== 'copy') {
    const geometry = await menu.evaluate((panel) => {
      const [main, arrow] = panel.parentElement.querySelectorAll(':scope > button');
      const first = main.getBoundingClientRect();
      const last = arrow.getBoundingClientRect();
      const start = getComputedStyle(main);
      const end = getComputedStyle(arrow);
      return {
        left: first.left,
        right: last.right,
        top: first.top,
        bottom: last.bottom,
        joined: first.right === last.left && first.height === last.height && first.top === last.top,
        radii: [
          start.borderTopLeftRadius,
          start.borderTopRightRadius,
          end.borderTopLeftRadius,
          end.borderTopRightRadius,
        ],
        fill: start.backgroundColor === end.backgroundColor,
      };
    });
    assert.ok(geometry.joined && geometry.fill, JSON.stringify(geometry));
    const [left, insideLeft, insideRight, right] = geometry.radii;
    assert.equal(left, right);
    assert.equal(insideLeft, '0px');
    assert.equal(insideRight, '0px');
    assert.ok(Math.abs(bounds.x - geometry.left) < 1);
    assert.ok(Math.abs(bounds.x + bounds.width - geometry.right) < 1);
    assert.ok(Math.abs(bounds.y - geometry.bottom - 4) < 1);
    top = geometry.top;
  }
  await page.screenshot({
    path: '.cache/ui/menu-' + action + '-' + dark + '.png',
    clip: {
      x: bounds.x - 12,
      y: top - 10,
      width: bounds.width + 24,
      height: bounds.y + bounds.height - top + 22,
    },
  });
}
const editorValue = (locator) => locator.evaluate((el) => window.previewEditor(el));
const fillEditor = (locator, value) =>
  locator.evaluate((el, text) => window.previewEditor(el, text), value);
const pasteImage = async (page, selector, base64) =>
  page.evaluate(
    ({ base64, selector }) => {
      const data = new DataTransfer();
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      data.items.add(new File([bytes], 'screenshot.png', { type: 'image/png' }));
      document.querySelector(selector).dispatchEvent(
        new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: data,
        }),
      );
    },
    { base64, selector },
  );
const result = await build({
  entryPoints: ['tests/ui-preview.tsx'],
  bundle: true,
  write: false,
  format: 'iife',
  plugins: [css],
  loader: { '.svg': 'text', '.jsonc': 'text' },
});
const root = process.env.DSH_THEME_ROOT ?? 'tests/fixtures/dsh-theme';
await mkdir('.cache/ui', { recursive: true });
const theme = (
  await Promise.all(
    ['base.css', 'design-platform.css', 'gradient-shadow-text.css', 'corner-shape.css'].map(
      (name) => readFile(resolve(root, name), 'utf8'),
    ),
  )
).join('\n');
const browser = await chromium.launch({ headless: true });
try {
  await checkSolutionReader(browser, theme, result.outputFiles[0].text);
  await checkOverview(browser, theme, result.outputFiles[0].text);
  for (const dark of [false, true]) {
    const page = await browser.newPage({ viewport: { width: dark ? 600 : 1024, height: 760 } });
    page.setDefaultTimeout(6500);
    await page.route('http://devdoc.test/**', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: `<style>${theme}html,body,#app{margin:0;height:100%}</style><body ${dark ? 'data-ds-dark-theme' : ''}><div id="app"></div></body>`,
      }),
    );
    let standardReads = 0;
    let releaseLanding;
    const landingRead = new Promise((resolve) => {
      releaseLanding = resolve;
    });
    let solutionState = 'empty';
    let splitRevision = 0,
      splitTasks = [],
      frozen = null,
      proposal = false;
    let localWarning = null;
    let localReads = 0;
    const calls = [];
    let parseCount = 0;
    let failedPull = false,
      failedUpdate = false;
    let compare = false;
    const decisionToken = 'c'.repeat(64);
    let allowFirst;
    const firstParse = new Promise((resolve) => {
      allowFirst = resolve;
    });
    let applicable = ['RUST-001', 'RUST-002', 'DEV-001'];
    await page.route('http://devdoc.test/dev-doc/api', async (route) => {
      const input = route.request().postDataJSON();
      if (input.operation === 'deliveryOverview')
        return route.fulfill({
          json: { project: 'docs', summary: { kind: 'overview', rows: [], next: 0 } },
        });
      if (input.operation === 'delivery' && input.action === 'inspect')
        return route.fulfill({ json: deliveryPage() });
      if (input.operation === 'coding' && input.action === 'inspect')
        return route.fulfill({ json: { job: null, data: null } });
      if (input.operation === 'solution' || input.operation === 'taskPlan') {
        const head = 'a'.repeat(40),
          version = 'b'.repeat(64),
          backend = 'DSH / review',
          roots = ['./'];
        const job = {
          id: 'job',
          status: 'succeeded',
          attempt: 1,
          terminal: true,
          phase: 'done',
          accepted: 1,
          total: 1,
          retryable: false,
          revision: 1,
          events: [],
          result: 'ok',
          error: null,
        };
        if (input.action === 'evidence') {
          assert.equal(input.source, 1);
          return route.fulfill({ json: ' 20  class BookForm {}' });
        }
        if (input.operation === 'taskPlan') {
          if (input.action === 'generate') {
            assert.equal(input.approved, true);
            assert.deepEqual(input.roots, roots);
            if (splitRevision) {
              proposal = true;
              return route.fulfill({ json: job });
            }
            splitRevision = 1;
            splitTasks = ['记录图书标签', '详情展示标签'].map((title, i) => ({
              id: String(i + 1).repeat(64),
              title,
              goal: '允许选择多个标签',
              scope: '图书编辑和详情页面',
              acceptance: '多选可回显，留空可提交',
              coordination: '',
              points: [1],
              sections: [1],
              sources: [1],
              codes: ['DEV-001'],
              dependsOn: i ? ['1'.repeat(64)] : [],
            }));
            return route.fulfill({ json: job });
          }
          if (input.action !== 'inspect') {
            assert.equal(input.revision, splitRevision);
            if (input.action === 'keep') {
              proposal = false;
              return route.fulfill({ json: { saved: true } });
            }
            if (input.action === 'save')
              splitTasks = input.tasks.map((task) =>
                task.id.startsWith('new-') ? { ...task, id: 'c'.repeat(64) } : task,
              );
            else if (input.action === 'confirm')
              frozen = { tasks: splitTasks, revision: splitRevision + 1 };
            else assert.equal(input.action, 'revise');
            splitRevision++;
            return route.fulfill({ json: { saved: true, revision: splitRevision } });
          }
          const revision = input.history ?? splitRevision;
          const branch = 'feature/author/example';
          const record = !revision
            ? null
            : {
                reference: 'job',
                head,
                version,
                branch,
                backend,
                roots,
                tokens: 1300,
                base: 0,
                codes: ['DEV-001'],
                batch: [],
                suspects: [],
                supplemental: [],
                rulesRevision: version,
                library: version,
                points: [{ title: '标签支持多选', lines: [1] }],
                sections: [{ title: '编辑表单与详情显示', line: 1 }],
                evidence: [{ path: 'src/BookForm.java', start: 20, end: 32 }],
                tasks: input.history ? frozen.tasks : splitTasks,
              };
          return route.fulfill({
            json: {
              baseline: {
                kind: 'solutionBaseline',
                head,
                version,
                branch,
                exists: true,
                matched: true,
                roots,
              },
              requirement: '标签支持多选',
              design: '修改后的建议',
              backend,
              available: true,
              compatible: true,
              rulesRevision: version,
              state: {
                approved: true,
                revision,
                job: revision ? job : null,
                confirmed: revision === frozen?.revision ? Date.now() : null,
                history: frozen ? [frozen.revision] : [],
                candidate: proposal
                  ? {
                      ...record,
                      base: revision,
                      tasks: record.tasks.map((task) => ({ ...task, acceptance: '复核标签信息' })),
                    }
                  : null,
                record,
              },
            },
          });
        }
        if (input.action === 'generate') {
          assert.ok(input.approved);
          assert.deepEqual(input.roots, roots);
          solutionState = 'review';
          return route.fulfill({ json: job });
        }
        if (input.action === 'adopt') {
          assert.deepEqual(input.answers, ['保留编辑历史']);
          assert.equal(
            input.document,
            '## 编辑表单与详情显示\n\n修改后的建议\n\n## 验证步骤\n\n保留原有内容',
          );
          solutionState = 'saved';
          await page.evaluate(
            (body) => window.imageControls.saved.set('docs-技术方案.md', body),
            input.document,
          );
          return route.fulfill({ json: { saved: true } });
        }
        return route.fulfill({
          json: {
            baseline: {
              kind: 'solutionBaseline',
              head,
              version,
              branch: 'feature/author/example',
              exists: solutionState === 'saved' || (dark && solutionState === 'review'),
              matched: true,
              roots,
            },
            requirement: '标签支持多选',
            design:
              solutionState === 'saved'
                ? '修改后的建议'
                : dark && solutionState === 'review'
                  ? '## 已有方案'
                  : '',
            backend,
            available: true,
            job: solutionState === 'empty' ? null : job,
            candidate:
              solutionState !== 'review'
                ? null
                : {
                    reference: 'job',
                    version,
                    backend,
                    roots,
                    head,
                    tokens: null,
                    codes: ['DEV-001', 'RUST-001', 'DEV-002', 'DEMO-PROJECT-LONG-REFERENCE-123'],
                    sections: [
                      {
                        title: '编辑表单与详情显示',
                        body:
                          '### 数据模型\n\n在编辑表单中支持**多选标签**。详情页按选择顺序展示标签，历史记录仍可查看。\n\n' +
                          '| 字段 | 用途 |\n| --- | --- |\n| `tags` | 已选标签列表 |\n| `updatedAt` | 最后编辑时间 |\n| `version` | 提交时校验记录版本 |\n\n' +
                          '### 编辑与保存\n\n1. 打开表单，回填当前已选标签。\n2. 按名称筛选，保留其他分组中的选择。\n3. 保存成功后更新详情页并追加一条历史记录。\n\n' +
                          '### 异常处理\n\n如果提交时版本已变化，保留输入，提示用户核对最新内容。\n\n' +
                          '### 兼容历史数据\n\n对于只保存一个标签的旧记录，读取时转换为单元素列表。保存时按新格式写入。\n\n',
                        lines: [1],
                        sources: [1],
                      },
                      {
                        title: '验证步骤',
                        body: '保留原有内容',
                        lines: [1],
                        sources: [1],
                      },
                    ],
                    evidence: [{ path: 'src/BookForm.java', start: 20, end: 32 }],
                    questions: ['如何处理历史记录？'],
                  },
          },
        });
      }
      if (input.operation === 'applicableRules') {
        if (input.action === 'clean' || input.action === 'remove')
          applicable = applicable.filter((id) => !input.codes.includes(id));
        if (input.action === 'add') applicable.push(...input.codes);
        if (input.action === 'keep' || input.action === 'adopt') {
          assert.equal(input.token, decisionToken);
          assert.equal(input.codes, undefined);
          if (input.action === 'adopt') {
            assert.deepEqual(input.accepted.toSorted(), ['DEV-001', 'DEV-003']);
            applicable = applicable.filter((id) => !input.accepted.includes(id));
            applicable.push('DEV-003');
          } else assert.equal(input.accepted, undefined);
        }
        const active = ['RUST-001', 'DEV-001', 'DEV-002'];
        if (compare) active.push('DEV-003');
        if (input.action === 'parse' || input.action === 'auto') {
          parseCount++;
          if (parseCount === 1) await firstParse;
        }
        const proposal = {
          ...(compare && input.action === 'parse'
            ? {
                difference: {
                  token: decisionToken,
                  add: ['DEV-003'],
                  remove: ['DEV-001', 'DEV-002'],
                },
              }
            : {}),
          selected: applicable,
          added: [],
          evidence: [
            {
              id: 'RUST-001',
              quote: '取消任务后释放资源。',
              reason: '需求明确了任务取消后的清理行为。',
            },
          ],
          warning: null,
          snapshot: {
            revision: 'b'.repeat(64),
            catalog: {
              known: [...active, 'RUST-002'],
              active,
              invalid: ['RUST-002'],
              complete: true,
            },
            files: [
              {
                path: 'rust/async.md',
                text: '# 异步任务\n\n## RUST-001 取消任务\n\n关闭时等待清理。\n\n## RUST-002 旧规则\n\n状态：superseded。',
              },
              {
                path: 'projects/devdoc/architecture.md',
                text:
                  '# 分层\n\n## DEV-001 分层与归属\n\n职责。\n\n## DEV-002 交付验证\n\n安装包。' +
                  (compare ? '\n\n## DEV-003 接口校验\n\n校验输入。' : ''),
              },
            ],
          },
        };
        if (compare && input.action === 'parse') {
          // Simulate a compact response after the analysis view has been re-opened.
          proposal.snapshot.files = proposal.snapshot.files.slice(0, 1);
        }
        if (input.directory !== 'local-docs' && applicable.includes('RUST-002')) {
          proposal.required = ['DEV-001', 'RUST-001'].filter((id) => applicable.includes(id));
        }
        if (input.directory === 'local-docs') {
          if (input.action === 'view') {
            localReads++;
            proposal.verification = 'missing';
            await landingRead;
          }
          proposal.selected = input.action === 'add' ? input.codes : [];
          proposal.warning = localWarning;
          if (localWarning === 'expired') {
            proposal.verification = 'pending';
            proposal.selected = ['DEV-002'];
          }
          if (localWarning === 'unavailable') proposal.snapshot = null;
          if (input.action === 'add') proposal.added = input.codes;
          if (localWarning === 'unavailable') proposal.diagnostics = { libraryError: 'OV_AUTH' };
          if (localWarning === 'fallback')
            proposal.diagnostics = {
              confirmed: 1,
              issues: [
                { code: 'JSON_INVALID', line: 4, column: 87 },
                { code: 'EVIDENCE_ID', rule: 'RUST-001' },
              ],
            };
          if (['fallback', 'timeout', 'linkedTimeout', 'complete'].includes(localWarning)) {
            proposal.basis = {
              revision: 'a'.repeat(64),
              entries: ['rust', 'projects/devdoc'],
              origin: 'declared',
              project: 'devdoc',
              problem: null,
              run: true,
              stats: {
                facts: 3,
                scenes: 1,
                documents: 1,
                read: 2,
                searches: 1,
                topics: 3,
                searchMs: 14,
                discoveryMs: 1000,
                judgmentMs: 4000,
                activity: 'submitted',
                agentMs: 5034,
                totalMs: 6480,
                calls: 3,
                tokens: 8675,
                duplicates: 1,
              },
              rows: [
                {
                  id: 'RUST-001',
                  sources: ['scene', 'requirement', 'semantic', 'read'],
                  when: '取消异步任务',
                  decision: 'confirmed',
                },
                { id: 'DEV-003', sources: ['required'], decision: 'required' },
                { id: 'DEV-004', sources: ['read'], decision: 'confirmed' },
                {
                  id: 'RUST-005',
                  sources: ['semantic'],
                  decision: 'negative',
                  category: 'unmet',
                  manuallyExcluded: true,
                },
              ],
            };
            proposal.review = {
              model: ['DEV-003', 'DEV-004'],
              revision: 'a'.repeat(64),
              libraryRevision: 'b'.repeat(64),
            };
            proposal.snapshot.files[1].text +=
              '\n\n## DEV-003 输入校验\n\n完整检查输入。\n\n## DEV-004 数据存储\n\n按需存储。';
            proposal.snapshot.catalog.active = [...active, 'DEV-003', 'DEV-004'];
            proposal.snapshot.catalog.known.push('DEV-003', 'DEV-004');
            if (localWarning === 'complete') {
              proposal.warning = null;
              delete proposal.review;
              proposal.selected = active;
              proposal.snapshot.files[0].text = proposal.snapshot.files[0].text.replace(
                '取消任务\n',
                '取消异步任务后等待执行结束并释放占用的资源\n',
              );
            } else if (localWarning !== 'fallback') {
              proposal.warning = 'fallback';
              proposal.verification = 'missing';
              proposal.diagnostics = {
                confirmed: 0,
                unchecked: 26,
                issues: [{ code: 'EXECUTION_TIMEOUT' }],
              };
              proposal.review.model = [];
              proposal.basis.stats.activity = 'read';
              proposal.basis.rows = [];
              proposal.evidence = [];
              if (localWarning === 'linkedTimeout') {
                proposal.selected = ['DEV-002'];
                proposal.added = ['DEV-002'];
              }
            }
          }
          if (localWarning === 'fallback' || localWarning === 'limited') {
            proposal.selected = active;
            proposal.added = ['DEV-002'];
            if (input.action === 'confirm') {
              assert.equal(input.revision, 'a'.repeat(64));
              assert.equal(input.libraryRevision, 'b'.repeat(64));
              assert.deepEqual(input.codes, ['DEV-003', 'DEV-004']);
              proposal.selected = [...active, ...input.codes];
              proposal.added.push(...input.codes);
              proposal.warning = null;
              delete proposal.review;
              delete proposal.diagnostics;
            }
            proposal.evidence = [{ id: 'RUST-001', quote: '取消任务后释放资源。', reason: '' }];
          }
        }
        if (route.request().headers().accept === 'application/x-ndjson') {
          return route.fulfill({
            contentType: 'application/x-ndjson',
            body: JSON.stringify({ phase: 'completed', proposal }) + '\n',
          });
        }
        return route.fulfill({ json: proposal });
      }
      if (input.operation === 'readStandards') {
        const revision = ++standardReads;
        if (revision === 5 || revision === 6)
          return route.fulfill({
            json: { revision: 'b'.repeat(64), files: [{ path: 'README.md', text: '# 新版目录' }] },
          });
        if (revision === 3) return route.fulfill({ status: 409, json: { error: 'OV_CONFLICT' } });
        return route.fulfill({
          json: {
            revision: 'a'.repeat(64),
            files: [
              { path: 'README.md', text: '# 规范首页\n\n[阅读条款](rust/async.md#rust-001)' },
              {
                path: 'rust/async.md',
                text:
                  '# 异步任务\n\n<a id="rust-001"></a>\n\n## RUST-001 取消任务\n\n版本 ' +
                  revision +
                  '\n\n[禁止外跳](https://invalid.example)',
              },
            ],
          },
        });
      }
      calls.push(input.operation);
      if (dark && input.operation === 'pullRequirement' && !failedPull) {
        failedPull = true;
        return route.fulfill({ status: 409, json: { error: 'FILE_CHANGED' } });
      }
      if (input.operation === 'prepareRequirementUpdate')
        return route.fulfill({ json: { subject: 'docs', expectedRevision: 'a'.repeat(64) } });
      if (input.operation === 'updateRequirement') {
        if (!failedUpdate) {
          failedUpdate = true;
          return route.fulfill({ status: 409, json: { error: 'FILE_CHANGED' } });
        }
        assert.equal(input.serial, 'DEMO-10001');
        assert.equal(input.expectedRevision, 'a'.repeat(64));
        await page.evaluate(() => window.imageControls.saved.set('docs-需求文档.md', '# New text'));
        return route.fulfill({ json: { path: 'docs-需求文档.md' } });
      }
      return route.fulfill({
        json:
          input.operation === 'lookupRequirement'
            ? { itemId: 'abc', subject: '【docs】' }
            : input.operation === 'pullRequirement'
              ? { path: 'docs-需求文档.md' }
              : {
                  org: '',
                  configured: input.operation === 'saveYunxiao',
                  revision: 'a'.repeat(64),
                },
      });
    });
    const existingBranch = dark;
    await page.goto(
      `http://devdoc.test/?state=requirement&flows=yes&branch=${existingBranch ? 'existing' : 'main'}`,
    );
    await page.addScriptTag({ content: result.outputFiles[0].text });
    const click = async (name) => {
      const stage = page.getByRole('button', { name: '当前阶段', exact: true });
      if (
        ['需求文档', '适用规范', '技术方案', '编码任务', '代码与评审', '分支交付'].includes(name) &&
        (await stage.isVisible())
      ) {
        await stage.click();
        await page.getByRole('option', { name: new RegExp(name + '$') }).click();
      } else await page.getByRole('button', { name, exact: true }).click();
    };
    const checkFullWidth = async () => {
      const widths = await page.locator('.ProseMirror').evaluate((body) => {
        const scroller = body.closest('[data-document-scroll]');
        const style = getComputedStyle(scroller);
        return {
          body: body.offsetWidth,
          available:
            scroller.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        };
      });
      assert.ok(Math.abs(widths.body - widths.available) < 2, JSON.stringify(widths));
    };
    await click('规范库');
    await page.getByRole('link', { name: '阅读条款' }).click();
    const rule = page.locator('.ProseMirror h2').filter({ hasText: 'RUST-001' });
    await rule.waitFor();
    await checkFullWidth();
    await rule.press('Shift+F10');
    await page.getByRole('menuitem', { name: '复制条款编号' }).waitFor();
    await reviewShot(page, 'clause-actions');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.ProseMirror').getAttribute('contenteditable'), 'false');
    assert.equal(
      await page.locator('[data-file-path="rust/async.md"]').getAttribute('aria-pressed'),
      'true',
    );
    await page.getByRole('link', { name: '禁止外跳' }).click();
    await page.getByText('找不到对应的规范文件或条款。').waitFor();
    await click('返回');
    await page.getByRole('link', { name: '阅读条款' }).waitFor();
    await reviewShot(page, 'library-back');
    await page.getByPlaceholder('文件、编号或正文').fill('rust-001 取消');
    await page.locator('[data-file-path="rust/async.md"]').click();
    await rule.waitFor();
    await click('原文');
    assert.match(await page.locator('pre code').innerText(), /<a id="rust-001">/);
    await reviewShot(page, 'library-raw');
    const librarySize = page.viewportSize();
    await page.setViewportSize({ width: 360, height: 760 });
    await click('展开文件列表');
    await page.locator('[data-file-path="rust/async.md"]').waitFor();
    assert.equal(await page.locator('[data-file-path="rust/async.md"] small').count(), 0);
    await reviewShot(page, 'library-drawer');
    await page.locator('[data-file-path="rust/async.md"]').click();
    await page.locator('[data-file-path="rust/async.md"]').waitFor({ state: 'hidden' });
    await reviewShot(page, 'library-narrow');
    await page.setViewportSize(librarySize);
    await click('预览');
    await click('刷新规范');
    await page.locator('.ProseMirror').getByText('版本 2').waitFor();
    await click('刷新规范');
    await page.getByText('规范或连接已变化，请刷新后重试。').waitFor();
    await reviewShot(page, 'library-retry');
    await page.locator('.ProseMirror').getByText('版本 2').waitFor();
    await click('刷新规范');
    await page.locator('.ProseMirror').getByText('版本 4').waitFor();
    const headerClose = await page.getByRole('button', { name: '关闭', exact: true }).boundingBox();
    assert.ok(headerClose && headerClose.x + headerClose.width <= page.viewportSize().width);
    await click('全部折叠');
    assert.equal(await page.locator('[data-file-path="rust/async.md"]').isVisible(), false);
    await click('全部展开');
    await page.locator('[data-file-path="rust/async.md"]').waitFor();
    await page.screenshot({ path: '.cache/ui/standards-' + dark + '.png' });
    await click('刷新规范');
    await page.getByText(/当前文件已不在最新版本/).waitFor();
    await page.locator('.ProseMirror').getByText('版本 4').waitFor();
    await reviewShot(page, 'library-stale');
    await click('打开最新目录');
    await page.locator('.ProseMirror h1').filter({ hasText: '新版目录' }).waitFor();
    await click('设置');
    await page.getByRole('tab', { name: '云效' }).click();
    const token = page.getByLabel('个人访问令牌', { exact: true });
    const org = page.getByLabel('组织 ID（可选）', { exact: true });
    await org.fill('team');
    await checkFieldPosition(org);
    assert.equal(await page.getByRole('button', { name: '保存', exact: true }).isDisabled(), true);
    await org.fill('');
    await token.fill('example');
    await click('保存');
    await page.getByText('云效设置已保存。').waitFor();
    assert.equal(await token.inputValue(), '');
    if (dark) {
      await click('新建');
      await page.getByRole('menuitem', { name: '云效需求', exact: true }).click();
    } else await click('需求');
    await page.getByRole('heading', { name: '从云效拉取需求' }).waitFor();
    await page.screenshot({ path: '.cache/ui/requirement-guide-' + dark + '.png' });
    const serial = page.getByPlaceholder('DEMO-10001');
    const headingBox = await page.getByRole('heading', { name: '从云效拉取需求' }).boundingBox();
    const entryBox = await serial.evaluate(
      (input) => input.parentElement.getBoundingClientRect().x,
    );
    assert.ok(headingBox && headingBox.x <= 96 && Math.abs(headingBox.x - entryBox) <= 1);
    const pull = page.getByRole('button', { name: '拉取并解析规范', exact: true });
    const update = page.getByRole('button', { name: '更新并解析规范', exact: true });
    assert.equal(await update.count(), 0);
    assert.ok(await pull.isDisabled());
    await serial.fill('demo-10001');
    await click('更多拉取选项');
    await checkActionMenu(page, 'pull', dark);
    await page.keyboard.press('Escape');
    await serial.press('Enter');
    const prompt = page.getByRole('dialog', {
      name: existingBranch ? '拉取前需新建文档目录' : '拉取前需新建分支和文档目录',
      exact: true,
    });
    await prompt.waitFor();
    assert.match(await prompt.innerText(), /DEMO-10001 · 【docs】/);
    await reviewShot(page, 'linked-create');
    assert.match(
      await prompt.innerText(),
      existingBranch
        ? /feature\/alice\/2026-12-14-docs」还没有对应的文档目录/
        : /无法从当前分支「main」识别/,
    );
    const steps = await prompt.locator('li').allTextContents();
    assert.equal(steps.length, 3);
    assert.match(steps[0], /预填的文档简述/);
    assert.match(steps[1], existingBranch ? /保留当前分支/ : /确认创建/);
    assert.match(steps[2], /自动返回「需求」页/);
    if (existingBranch) await page.keyboard.press('Escape');
    else await click('取消');
    await prompt.waitFor({ state: 'hidden' });
    assert.equal(await page.getByPlaceholder('DEMO-10001').inputValue(), 'DEMO-10001');
    assert.deepEqual(calls, ['readYunxiao', 'saveYunxiao', 'lookupRequirement']);
    if (dark) {
      await click('更多拉取选项');
      await page.getByRole('menuitem', { name: '拉取', exact: true }).click();
    } else await pull.click();
    await click('前往新建');
    const summary = page.getByLabel('文档简述', { exact: true });
    await summary.waitFor();
    assert.equal(await summary.inputValue(), 'docs');
    await reviewShot(page, 'cloud-prefill');
    assert.equal(await page.getByText(/当前分支已关联文档目录/).count(), 0);
    await click('创建目录');
    if (!existingBranch) await click('确认创建');
    if (dark) {
      await page.getByRole('button', { name: '重试拉取' }).waitFor();
      await reviewShot(page, 'cloud-retry');
      await click('重试拉取');
    }
    if (dark) {
      await page.locator('.ProseMirror h1').waitFor();
      assert.ok((await page.locator('.ProseMirror').innerText()).includes('Requirement text'));
    } else await page.getByRole('button', { name: '适用规范', pressed: true }).waitFor();
    assert.deepEqual(calls, [
      'readYunxiao',
      'saveYunxiao',
      'lookupRequirement',
      'lookupRequirement',
      'pullRequirement',
      ...(dark ? ['pullRequirement'] : []),
    ]);
    if (!dark) await page.getByRole('button', { name: /规范解析中/ }).waitFor();
    if (dark) await click('适用规范');
    if (dark) {
      await page.getByText('一键移除失效规范').waitFor();
      assert.equal(parseCount, 0);
      await click('重新解析');
      await page.getByRole('button', { name: /规范解析中/ }).waitFor();
    }
    await page.getByText('一键移除失效规范').waitFor();
    assert.equal(parseCount, 1);
    assert.equal(
      await page.getByRole('button', { name: '补充规范', exact: true }).isEnabled(),
      true,
    );
    allowFirst();
    await page.getByRole('button', { name: /规范解析完成/ }).waitFor();
    await page.getByText('一键移除失效规范').waitFor();
    const ruleSearch = page.getByPlaceholder('搜索编号、标题或正文');
    const directory = page.locator('aside').filter({ has: ruleSearch });
    const filterRules = directory.getByRole('button', { name: '筛选', exact: true });
    const rulePopup = page.getByRole('group', { name: '筛选', exact: true });
    await directory.getByText('当前显示 1 / 3 条').waitFor();
    await directory.getByRole('button', { name: /移除筛选 隐藏 Rust 必读/ }).click();
    await directory.getByText('当前显示 2 / 3 条').waitFor();
    await filterRules.click();
    await rulePopup.getByRole('button', { name: '仅看' }).click();
    await directory.getByRole('button', { name: /DEV-001/ }).waitFor();
    assert.equal(await directory.getByRole('button', { name: /RUST-/ }).count(), 0);
    await rulePopup.getByRole('checkbox', { name: /Rust/ }).check();
    await directory.getByText('当前显示 2 / 3 条').waitFor();
    await rulePopup.getByRole('button', { name: '恢复默认' }).click();
    await rulePopup.getByText('已隐藏 2 条必读').waitFor();
    assert.ok(await rulePopup.evaluate((el) => el.scrollWidth <= el.clientWidth));
    await reviewShot(page, 'required-filters');
    await page.keyboard.press('Escape');
    await rulePopup.waitFor({ state: 'hidden' });
    assert.ok(await filterRules.evaluate((el) => el.matches(':focus')));
    await ruleSearch.fill('RUST-001');
    await directory.getByText('当前显示 0 / 3 条').waitFor();
    await directory.getByRole('button', { name: '清空筛选', exact: true }).first().click();
    assert.equal(await ruleSearch.inputValue(), '');
    await directory.getByText('当前显示 3 / 3 条').waitFor();
    await directory.getByRole('button', { name: '全部折叠' }).click();
    assert.equal(await directory.locator('details[open]').count(), 0);
    await directory.getByRole('button', { name: '全部展开' }).click();
    assert.equal(await directory.locator('details[open]').count(), 2);
    assert.equal(parseCount, 1);
    await ruleSearch.fill('关闭时等待清理');
    await reviewShot(page, 'rule-filter');
    await click('一键移除失效规范');
    await page.getByText('一键移除失效规范').waitFor({ state: 'hidden' });
    assert.deepEqual(applicable, ['RUST-001', 'DEV-001']);
    await ruleSearch.fill('');
    await page.getByRole('button', { name: /RUST-001/ }).click();
    await page.locator('.ProseMirror').getByText('关闭时等待清理。').waitFor();
    assert.equal(await page.locator('.ProseMirror').getAttribute('contenteditable'), 'false');
    assert.equal(
      await page.getByRole('button', { name: '返回列表', exact: true }).isVisible(),
      dark,
    );
    if (!dark) {
      const left = await page.getByRole('button', { name: /RUST-001/ }).boundingBox();
      const right = await page.getByRole('heading', { name: '取消任务' }).boundingBox();
      assert.ok(right.x >= left.x + left.width);
    }
    await page.screenshot({ path: '.cache/ui/applicable-' + dark + '.png' });
    await click('移除规范');
    await click('确认移除');
    await click('重新解析');
    await click('补充规范');
    const picker = page.getByRole('dialog', { name: '补充规范' });
    await picker.getByText('预览条文', { exact: true }).first().click();
    await picker.locator('details[open] pre').first().waitFor();
    await picker.getByRole('checkbox', { name: /RUST-001/ }).check();
    await picker.getByPlaceholder('搜索编号、标题或正文').fill('安装包');
    const manual = picker.getByRole('checkbox', { name: /DEV-002/ });
    await manual.check();
    await page.setViewportSize({ width: 360, height: 660 });
    await picker.getByPlaceholder('搜索编号、标题或正文').fill('no-such-rule');
    await picker.getByRole('heading', { name: '没有匹配的条款' }).waitFor();
    const clear = picker.getByRole('button', { name: '清空筛选' });
    const clearBox = await clear.boundingBox();
    const footerBox = await picker.locator('footer').boundingBox();
    assert.ok(clearBox && footerBox && clearBox.y + clearBox.height <= footerBox.y);
    await page.screenshot({ path: '.cache/ui/picker-empty-small-' + dark + '.png' });
    await clear.click();
    assert.ok(await manual.isChecked());
    await page.setViewportSize({ width: 1100, height: 900 });
    await reviewShot(page, 'rule-selection');
    await click('确认补充');
    await click('预览编号清单');
    await page.evaluate(() =>
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (value) => {
            document.body.dataset.copiedIds = value;
          },
        },
      }),
    );
    await page.getByRole('button', { name: '复制编号', exact: true }).click();
    await reviewShot(page, 'rule-export');
    assert.equal(
      await page.locator('body').getAttribute('data-copied-ids'),
      'DEV-001\nRUST-001\nDEV-002',
    );
    assert.equal(
      await page.locator('dialog pre').textContent(),
      '- DEV-001\n- RUST-001\n- DEV-002\n',
    );
    await page.keyboard.press('Escape');
    compare = true;
    for (const mixed of [false, true]) {
      await click('重新解析');
      const diff = page.getByText('新增 1 条 · 移出 2 条', { exact: true });
      await diff.waitFor();
      await reviewShot(page, 'rule-review-entry');
      await click(mixed ? '规范待复核' : '待复核 3 条 · 去复核');
      const changes = page.getByRole('dialog', { name: '核对解析差异' });
      const choose = (id, name) =>
        changes
          .getByRole('group', { name: id, exact: true })
          .getByRole('button', { name, exact: true });
      await changes.getByText('DEV-001', { exact: true }).waitFor();
      await changes.getByText('新增 · 1', { exact: true }).waitFor();
      await changes.getByText('移出 · 2', { exact: true }).waitFor();
      await changes.getByRole('button', { name: '全部采用' }).click();
      await changes.getByText('将新增 1 条 · 移出 2 条').waitFor();
      await changes.getByRole('button', { name: '全部保留' }).click();
      await changes.getByText('将新增 0 条 · 移出 0 条').waitFor();
      if (mixed) {
        await choose('DEV-002', '移出').click();
        await changes.getByRole('button', { name: '取消', exact: true }).click();
        await click('待复核 3 条 · 去复核');
        await changes.getByText('将新增 0 条 · 移出 0 条').waitFor();
        await choose('DEV-001', '移出').click();
        await choose('DEV-003', '加入').click();
        await changes.getByText('将新增 1 条 · 移出 1 条').waitFor();
        assert.equal(await choose('DEV-002', '保留').getAttribute('aria-pressed'), 'true');
        const size = page.viewportSize();
        await page.setViewportSize({ width: 360, height: 720 });
        await reviewShot(page, 'rule-compare');
        assert.ok(await changes.evaluate((el) => el.scrollWidth <= el.clientWidth));
        assert.equal(
          (await choose('DEV-003', '不加入').boundingBox()).height,
          (await choose('DEV-001', '移出').boundingBox()).height,
        );
        await page.setViewportSize(size);
      }
      await changes.locator('details details summary').nth(1).click();
      const clause = changes.getByText('职责。', { exact: true });
      await clause.waitFor();
      await checkHostFont(clause);
      await reviewShot(page, 'rule-compare');
      assert.ok(applicable.includes('DEV-001'));
      assert.ok(!applicable.includes('DEV-003'));
      await changes.getByRole('button', { name: '确认复核' }).click();
      await diff.waitFor({ state: 'hidden' });
      assert.equal(applicable.includes('DEV-001'), !mixed);
      assert.equal(applicable.includes('DEV-003'), mixed);
      assert.ok(applicable.includes('DEV-002'));
    }
    compare = false;
    await page.setViewportSize({ width: 1280, height: 900 });
    await click('并排阅读');
    const alongside = page.locator('.ProseMirror[contenteditable=true] h1');
    await alongside.waitFor();
    const ruleActions = page.getByRole('button', { name: '重新解析', exact: true });
    await ruleActions.waitFor();
    assert.ok((await alongside.boundingBox()).x < (await ruleActions.boundingBox()).x);
    await page.screenshot({ path: '.cache/ui/rules-pinned-' + dark + '.png' });
    await page.setViewportSize({ width: 700, height: 900 });
    await alongside.waitFor({ state: 'hidden' });
    await ruleActions.waitFor();
    await page.setViewportSize({ width: 1280, height: 900 });
    await click('取消并排');
    await page.setViewportSize({ width: 1100, height: 900 });
    await click('需求文档');
    await page.locator('.ProseMirror h1').waitFor();
    const sync = page.getByRole('dialog', { name: '从云效更新需求' });
    const openSync = async () => {
      await click('云效需求');
      await sync.waitFor();
      assert.equal(await sync.getByLabel('需求编号', { exact: true }).isEditable(), false);
      await page.waitForFunction(
        () => document.querySelector('dialog input')?.value === 'DEMO-10001',
      );
    };
    const count = calls.length;
    await click('需求');
    await click('需求');
    await page.locator('.ProseMirror h1').filter({ hasText: 'Requirement text' }).waitFor();
    assert.equal(await page.getByLabel('需求编号', { exact: true }).count(), 0);
    assert.equal(calls.length, count);
    await page.screenshot({ path: `.cache/ui/requirement-${dark}.png` });
    await openSync();
    await page.screenshot({ path: `.cache/ui/requirement-sync-${dark}.png` });
    await page.keyboard.press('Escape');
    await sync.waitFor({ state: 'hidden' });
    assert.equal(calls.length, count);
    await openSync();
    assert.equal(await pull.count(), 0);
    assert.ok(await update.isEnabled());
    const updateDialog = page.getByRole('dialog', { name: '确认覆盖本地需求' });
    await sync.getByLabel('需求编号', { exact: true }).press('Enter');
    await updateDialog.getByText(/已保存的本地修改/).waitFor();
    assert.deepEqual(calls.slice(count), ['prepareRequirementUpdate']);
    assert.equal(await page.locator('dialog[open]').count(), 1);
    await reviewShot(page, 'sync-warning');
    await updateDialog.getByRole('button', { name: '取消', exact: true }).click();
    await click('更多更新选项');
    await checkActionMenu(page, 'update', dark);
    await page.screenshot({ path: '.cache/ui/rule-update-' + dark + '.png' });
    await page.getByRole('menuitem', { name: '更新', exact: true }).click();
    await updateDialog.getByText(/已保存的本地修改/).waitFor();
    assert.match(await updateDialog.innerText(), /docs-需求文档.md/);
    await updateDialog.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal(calls.includes('updateRequirement'), false);
    if (dark) {
      await sync.getByRole('button', { name: '关闭' }).click();
      await click('需求');
      await click('需求');
      await openSync();
    }
    const beforeUpdate = parseCount;
    if (dark) {
      await click('更多更新选项');
      await page.getByRole('menuitem', { name: '更新', exact: true }).click();
    } else await click('更新并解析规范');
    await click('确认更新');
    await updateDialog.getByRole('button', { name: '重新核对' }).waitFor();
    assert.equal(await page.locator('dialog[open]').count(), 1);
    assert.match(await updateDialog.innerText(), /docs-需求文档.md/);
    await reviewShot(page, 'sync-conflict');
    await updateDialog.getByRole('button', { name: '重新核对' }).click();
    await updateDialog.getByRole('button', { name: '确认更新' }).waitFor();
    assert.deepEqual(calls.slice(-3), [
      'prepareRequirementUpdate',
      'updateRequirement',
      'prepareRequirementUpdate',
    ]);
    await click('确认更新');
    if (!dark) {
      await page.getByRole('button', { name: '适用规范', pressed: true }).waitFor();
      await click('需求文档');
    }
    await page.locator('.ProseMirror h1').filter({ hasText: 'New text' }).waitFor();
    assert.deepEqual(calls.slice(-2), ['prepareRequirementUpdate', 'updateRequirement']);
    await page.getByRole('button', { name: '保存并解析规范' }).waitFor();
    assert.equal(parseCount, beforeUpdate + Number(!dark));
    await click('技术方案');
    await click('生成技术方案');
    const access = page.getByRole('dialog', { name: '核对读取范围' });
    assert.equal(await access.count(), 0);
    const adopt = page.getByRole('button', { name: '采纳并解析规范' });
    const resolveQuestions = page.getByRole('button', { name: /处理待确认问题/ });
    await resolveQuestions.waitFor();
    assert.equal(await adopt.count(), 0);
    if (dark) {
      await click('对照原稿');
      await page
        .locator('.ProseMirror[contenteditable=false] h2')
        .filter({ hasText: '已有方案' })
        .waitFor();
      await click('返回审阅');
    }
    const review = page.locator('.ProseMirror[contenteditable=true]');
    const fields = review.locator('table td code');
    await fields.first().waitFor();
    assert.deepEqual(await fields.allTextContents(), ['tags', 'updatedAt', 'version']);
    await checkHostFont(fields.first(), true);
    assert.equal(await review.locator('h2').count(), 2);
    assert.equal(await review.locator('h3').first().innerText(), '数据模型');
    assert.equal(await review.locator('strong').innerText(), '多选标签');
    await click('生成依据');
    await page
      .getByText(/需求原文 · L1/)
      .first()
      .click();
    await page.getByText('1　标签支持多选').first().waitFor();
    await page
      .getByText(/代码依据 · 1/)
      .first()
      .click();
    const basis = page.getByRole('button', { name: /BookForm.java/ });
    await basis.click();
    await page.getByText(/class BookForm/).waitFor();
    await checkHostFont(page.getByText(/class BookForm/), true);
    await checkHostFont(page.getByText('src/BookForm.java', { exact: true }).first());
    await basis.click();
    await page.keyboard.press('Escape');
    const chapters = page.getByRole('navigation', { name: '大纲' });
    const jump = chapters.getByRole('button', { name: '验证步骤', exact: true });
    await jump.waitFor();
    const chapterRect = await chapters.boundingBox();
    assert.ok(chapterRect && chapterRect.width >= 200 && chapterRect.width <= 250);
    assert.ok(chapterRect.x < (await review.boundingBox()).x);
    assert.doesNotMatch(await chapters.locator('ul').first().innerText(), /待确认问题|DEV-001/);
    const refs = chapters.getByRole('region', { name: '查阅的规范' });
    const codeLink = refs.getByRole('button', { name: 'RUST-001', exact: true });
    const rulesToggle = refs.getByRole('button', { name: /查阅的规范/ });
    const arrow = rulesToggle.locator('svg');
    const family = (el) => getComputedStyle(el).fontFamily;
    assert.equal(await codeLink.locator('span').evaluate(family), await jump.evaluate(family));
    assert.equal(await rulesToggle.getAttribute('aria-expanded'), 'true');
    assert.notEqual(await arrow.evaluate((el) => getComputedStyle(el).transform), 'none');
    const expandedHeight = (await chapters.locator('ul').first().boundingBox()).height;
    await rulesToggle.press('Space');
    await codeLink.waitFor({ state: 'hidden' });
    assert.equal(await rulesToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await arrow.evaluate((el) => getComputedStyle(el).transform), 'none');
    assert.ok((await chapters.locator('ul').first().boundingBox()).height > expandedHeight);
    await page.screenshot({ path: '.cache/ui/solution-folded-' + dark + '.png' });
    await rulesToggle.press('Enter');
    await codeLink.waitFor();
    assert.ok((await codeLink.boundingBox()).y > (await jump.boundingBox()).y);
    assert.equal(await codeLink.innerText(), 'RUST-001');
    await refs.getByRole('button', { name: 'DEMO-PROJECT-LONG-REFERENCE-123' }).click();
    const missingRule = page.getByRole('dialog', { name: 'DEMO-PROJECT-LONG-REFERENCE-123' });
    await missingRule.getByText('规范库中已没有这个编号。').waitFor();
    await missingRule.getByRole('button', { name: '刷新' }).click();
    await missingRule.getByText('规范库中已没有这个编号。').waitFor();
    await page.keyboard.press('Escape');
    await codeLink.press('Enter');
    const clause = page.getByRole('dialog', { name: 'RUST-001' });
    await clause.getByText('取消任务', { exact: true }).waitFor();
    await clause.getByText('关闭时等待清理。').waitFor();
    await page.screenshot({ path: '.cache/ui/solution-rule-' + dark + '.png' });
    await page.keyboard.press('Escape');
    assert.ok(await codeLink.evaluate((el) => el.matches(':focus')));
    await refs.getByRole('button', { name: 'DEV-001', exact: true }).click();
    await page.getByRole('dialog', { name: 'DEV-001' }).getByText('职责。').waitFor();
    await page.keyboard.press('Escape');
    await page.mouse.move(0, 0);
    await page.getByText('需求已更新。', { exact: true }).waitFor({ state: 'hidden' });
    await review.locator('h2').first().click();
    await page.screenshot({ path: '.cache/ui/solution-' + dark + '.png' });
    const oldSize = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 780 });
    await jump.waitFor({ state: 'hidden' });
    await page.screenshot({ path: '.cache/ui/solution-narrow-' + dark + '.png' });
    await chapters.getByRole('button', { name: '展开大纲' }).click();
    await codeLink.click();
    await clause.getByText('关闭时等待清理。').waitFor();
    await page.keyboard.press('Escape');
    await page.screenshot({ path: '.cache/ui/solution-drawer-' + dark + '.png' });
    await jump.click();
    await jump.waitFor({ state: 'hidden' });
    const revisionScroll = page.locator('[data-document-scroll]').first();
    const y = await revisionScroll.evaluate((el) => el.scrollTop);
    assert.ok(y > 0);
    await resolveQuestions.click();
    const answer = page.getByRole('textbox', { name: '如何处理历史记录？' });
    await answer.fill('保留编辑历史');
    await page.keyboard.press('Escape');
    await adopt.waitFor();
    assert.equal(await revisionScroll.evaluate((el) => el.scrollTop), y);
    await page.setViewportSize(oldSize);
    await jump.waitFor();
    await page.getByRole('button', { name: /查看已确认事项/ }).click();
    assert.equal(await answer.inputValue(), '保留编辑历史');
    await click('返回审阅');
    await click('源码');
    const sourceReview = page.locator('.cm-content');
    await codeLink.waitFor();
    await jump.click();
    assert.ok(await sourceReview.evaluate((el) => el.matches(':focus')));
    await sourceReview.click();
    await page.keyboard.press('Control+a');
    await page.keyboard.insertText(
      '## 编辑表单与详情显示\n\n修改后的建议\n\n## 验证步骤\n\n保留原有内容',
    );
    await click('富文本');
    await review.getByText('修改后的建议').waitFor();
    if (dark) {
      await click('更多保存选项');
      await page.getByRole('menuitem', { name: '采纳并保存' }).click();
    } else await adopt.click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: dark ? '保存' : '保存并解析规范', exact: true })
      .click();
    await click('编辑方案');
    await page.locator('.ProseMirror').filter({ hasText: '修改后的建议' }).waitFor();
    await page.getByRole('textbox', { name: '优化要点' }).waitFor();
    await click('取消');
    await page.getByRole('button', { name: '编辑方案' }).waitFor();
    await click('编码任务');
    await click('拆分编码任务');
    assert.equal(await access.count(), 0);
    await page.getByRole('heading', { name: '记录图书标签' }).waitFor();
    const taskSection = page.locator('summary:visible').filter({ hasText: /^R1/ }).first();
    await checkDisclosure(taskSection, false);
    await taskSection.press('Enter');
    await checkDisclosure(taskSection, true);
    await taskSection.press('Space');
    await checkDisclosure(taskSection, false);
    await basis.click();
    await page.getByText(/class BookForm/).waitFor();
    await page.screenshot({ path: '.cache/ui/task-plan-' + dark + '.png' });
    await page.setViewportSize({ width: 520, height: 720 });
    await page.screenshot({ path: '.cache/ui/task-plan-narrow-' + dark + '.png' });
    await page.setViewportSize(oldSize);
    const taskFilter = page.getByRole('textbox', { name: '搜索任务、编号或需求点' });
    await taskFilter.fill('unmatched');
    await page.getByRole('heading', { name: '记录图书标签' }).waitFor();
    await taskFilter.press('Tab');
    await page.keyboard.press('Enter');
    assert.equal(await taskFilter.inputValue(), '');
    assert.ok(await taskFilter.evaluate((el) => el.matches(':focus')));
    await click('查看需求覆盖 · 1/1');
    const taskDialog = page.getByRole('dialog');
    await taskDialog.getByRole('button', { name: /T02/ }).click();
    await page.getByRole('heading', { name: '详情展示标签' }).waitFor();
    await click('查看依赖关系');
    const dependency = taskDialog.getByRole('button', { name: /T01/ });
    await dependency.locator('../..').locator('strong').click();
    await taskDialog.waitFor({ state: 'hidden' });
    await page.getByRole('heading', { name: '记录图书标签' }).waitFor();
    await click('编辑任务');
    await taskDialog.getByRole('textbox', { name: '验收条件' }).fill('空值提交成功');
    await taskDialog.getByRole('checkbox', { name: /T02/ }).check();
    await page.screenshot({ path: '.cache/ui/task-editor-' + dark + '.png' });
    for (const [width, height] of [
      [390, 780],
      [600, 460],
      [1280, 880],
    ]) {
      await page.setViewportSize({ width, height });
      const state = await taskDialog.evaluate((el) => {
        const body = el.children[1],
          footer = el.querySelector('footer');
        const bottom = footer.getBoundingClientRect().bottom;
        body.scrollTop = body.scrollHeight;
        return {
          x: body.scrollWidth - body.clientWidth,
          y: body.scrollHeight - body.clientHeight,
          scroll: body.scrollTop,
          overflow: getComputedStyle(body).overflowY,
          fixed:
            footer.getBoundingClientRect().bottom === bottom &&
            bottom <= innerHeight &&
            el.getBoundingClientRect().top >= 0,
          actions: [...footer.querySelectorAll('button')].map((button) => {
            const style = getComputedStyle(button);
            return [style.height, style.fontSize, style.fontWeight, style.borderRadius];
          }),
        };
      });
      assert.equal(state.overflow, 'auto');
      assert.ok(
        state.fixed && state.x <= 1 && Math.abs(state.y - state.scroll) <= 1,
        JSON.stringify(state),
      );
      assert.deepEqual(state.actions, Array(2).fill(['36px', '14px', '500', '8px']));
      if (width === 390)
        await page.screenshot({ path: '.cache/ui/task-editor-narrow-' + dark + '.png' });
    }
    await page.setViewportSize(oldSize);
    await page.keyboard.press('Escape');
    const abandon = page.getByRole('dialog', { name: '放弃任务修改？' });
    const safe = abandon.getByRole('button', { name: '取消' });
    await safe.waitFor();
    assert.equal(await page.locator('dialog[open]').count(), 1);
    assert.ok(await safe.evaluate((el) => el.matches(':focus')));
    await page.keyboard.press('Escape');
    await abandon.waitFor({ state: 'hidden' });
    assert.equal(
      await taskDialog.getByRole('textbox', { name: '验收条件' }).inputValue(),
      '空值提交成功',
    );
    assert.ok(await taskDialog.getByRole('checkbox', { name: /T02/ }).isChecked());
    await click('保存任务');
    await page.getByRole('button', { name: /循环依赖/ }).waitFor();
    assert.ok(await page.getByRole('button', { name: '确认清单' }).isDisabled());
    await click('编辑任务');
    await taskDialog.getByRole('checkbox', { name: /T02/ }).uncheck();
    await click('保存任务');
    await click('确认清单');
    await taskDialog.getByRole('button', { name: '确认后选批' }).click();
    await page.getByRole('button', { name: '查看交接单' }).waitFor();
    await click('清空选择');
    const selections = page.getByRole('navigation', { name: '编码任务' }).getByRole('checkbox');
    await selections.nth(1).check();
    assert.ok(await selections.first().isChecked());
    assert.ok(await selections.first().isDisabled());
    await reviewShot(page, 'confirmed-batch');
    assert.equal(await page.getByRole('button', { name: '编辑任务' }).count(), 0);
    await click('代码与评审');
    await page.getByRole('heading', { name: '选择编码任务' }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0);
    await reviewShot(page, 'inline-coding');
    await click('分支交付');
    await page.getByRole('heading', { name: '等待可交付的候选' }).waitFor();
    await click('编码任务');
    await click('创建修订');
    await page.getByRole('button', { name: '编辑任务' }).waitFor();
    await click('查看确认记录');
    await taskDialog.getByRole('button', { name: 'v4' }).click();
    await click('返回当前清单');
    await click('新增任务');
    await click('保存任务');
    const firstInvalid = taskDialog.getByRole('textbox', { name: '任务名称' });
    assert.ok(
      await firstInvalid.evaluate(
        (el) =>
          el.matches(':focus[aria-invalid="true"]') &&
          el.ownerDocument.getElementById(el.getAttribute('aria-describedby'))?.textContent ===
            '请填写此项。',
      ),
    );
    await firstInvalid.fill('字'.repeat(129));
    await click('保存任务');
    await taskDialog.getByText('内容过长，请缩短后再保存。').waitFor();
    const fillTask = async (name, value) => taskDialog.getByRole('textbox', { name }).fill(value);
    await fillTask('任务名称', '补充回归测试');
    await fillTask('目标', '核对存量单据');
    await fillTask('改动范围', '测试用例');
    await fillTask('验收条件', '旧数据能正常回显');
    for (const name of [/R1/, /编辑表单与详情显示/, /BookForm.java/])
      await taskDialog.getByRole('checkbox', { name }).check();
    await click('保存任务');
    await page.getByRole('heading', { name: '补充回归测试' }).waitFor();
    await click('重新拆分');
    assert.equal(await access.count(), 0);
    await click('比较新旧清单');
    await taskDialog.getByText('复核标签信息').first().waitFor();
    await click('保留原清单');
    await page.getByRole('heading', { name: '补充回归测试' }).waitFor();
    await click('移除任务');
    assert.ok(
      await taskDialog.getByRole('button', { name: '取消' }).evaluate((el) => el.matches(':focus')),
    );
    const removeTask = taskDialog.getByRole('button', { name: '移除任务' });
    assert.equal(await removeTask.getAttribute('data-tone'), 'danger');
    await removeTask.click();
    await page.getByRole('heading', { name: '记录图书标签' }).waitFor();
    assert.equal(parseCount, beforeUpdate + 2 * Number(!dark));
    await click('需求文档');
    await page.locator('.ProseMirror h1').filter({ hasText: 'New text' }).waitFor();
    const afterUpdate = calls.length;
    const selectDirectory = async (directory) => {
      await click('文档目录');
      await click(directory);
    };
    await selectDirectory('local-docs');
    await page.locator('.ProseMirror h1').filter({ hasText: 'Local text' }).waitFor();
    const originalViewport = page.viewportSize();
    await page.setViewportSize({ width: 1100, height: 900 });
    await click('适用规范');
    const finding = page.getByRole('heading', { name: '正在读取关联规范' });
    await finding.waitFor();
    // The plain update leaves no task after the previous proposal was accepted.
    await page
      .getByRole('button', { name: /任务记录/ })
      .waitFor({ state: dark ? 'hidden' : 'visible' });
    assert.equal(await page.getByText(/0 条有效规范/).count(), 0);
    assert.equal(await ruleSearch.count(), 0);
    assert.equal(await page.getByRole('button', { name: '预览编号清单' }).count(), 0);
    await page.getByText('图书标签管理优化', { exact: true }).waitFor();
    await page.screenshot({ path: '.cache/ui/rule-loading-' + dark + '.png' });
    await click('返回需求文档');
    await page.locator('.ProseMirror h1').waitFor();
    await click('适用规范');
    await finding.waitFor();
    await page.setViewportSize({ width: 360, height: 660 });
    await page.screenshot({ path: '.cache/ui/rule-loading-small-' + dark + '.png' });
    releaseLanding();
    await page.getByRole('heading', { name: '尚未关联规范' }).waitFor();
    assert.equal(localReads, 2);
    await page.screenshot({ path: '.cache/ui/rule-empty-small-' + dark + '.png' });
    await page.setViewportSize({ width: 1100, height: 900 });
    await page.screenshot({ path: '.cache/ui/rule-empty-' + dark + '.png' });
    localWarning = 'timeout';
    await click('解析规范');
    const failure = page.getByRole('alert').filter({ hasText: '规范解析失败' });
    await failure.getByRole('heading', { name: '规范解析失败', exact: true }).waitFor();
    const timeoutText = await failure.innerText();
    const contrast = await failure.evaluate((el) => {
      const context = document.createElement('canvas').getContext('2d');
      const luminance = (color) => {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3))
          .map((x) => x / 255)
          .map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4))
          .reduce((sum, x, i) => sum + x * [0.2126, 0.7152, 0.0722][i], 0);
      };
      let surface = el;
      while (
        surface.parentElement &&
        getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)'
      )
        surface = surface.parentElement;
      const bg = luminance(getComputedStyle(surface).backgroundColor);
      return ['h2', 'p'].map((selector) => {
        const fg = luminance(getComputedStyle(el.querySelector(selector)).color);
        return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
      });
    });
    assert.ok(
      contrast.every((ratio) => ratio >= 4.5),
      JSON.stringify(contrast),
    );
    assert.match(timeoutText, /任务执行超时 \(EXECUTION_TIMEOUT\).*最后进度 · 已读原文，尚未提交/s);
    assert.match(timeoutText, /未写入任何编号.*模型确认 0 条.*尚未核对 26 条/s);
    assert.doesNotMatch(await page.locator('body').innerText(), /rulesStatuspartial|规范待复核/);
    const duplicate = page
      .getByRole('status')
      .filter({ hasText: /规范解析失败.*local-docs/s })
      .getByRole('button', { name: '关闭任务提醒' });
    assert.equal(await duplicate.count(), 0);
    const failedTasks = page
      .getByRole('button', { name: '规范解析失败', exact: true })
      .and(page.locator('[aria-expanded]'));
    await failedTasks.click();
    const failedRow = page
      .locator('article[data-phase="failed"]')
      .filter({ hasText: 'local-docs' });
    await failedRow.getByText(/任务执行超时.*EXECUTION_TIMEOUT/).waitFor();
    await failedTasks.press('Escape');
    await failedRow.waitFor({ state: 'hidden' });
    for (const width of [1100, 390]) {
      await page.setViewportSize({ width, height: 780 });
      await reviewShot(page, 'rule-timeout');
      assert.ok(await failure.evaluate((el) => el.scrollWidth <= el.clientWidth));
      const retry = await page.getByRole('button', { name: '重新解析', exact: true }).boundingBox();
      assert.ok(
        retry && retry.x >= 0 && retry.x + retry.width <= width && retry.y + retry.height <= 780,
        JSON.stringify({ width, retry }),
      );
    }
    await page.setViewportSize({ width: 1100, height: 900 });
    localWarning = 'unavailable';
    const beforeRetry = parseCount;
    await failedTasks.click();
    await failedRow.getByRole('button', { name: '重试' }).click();
    await page.getByRole('heading', { name: '暂时无法读取规范库' }).waitFor();
    assert.equal(parseCount, beforeRetry + 1);
    await page.getByText(/OpenViking 认证失败.*OV_AUTH/).waitFor();
    await page.getByRole('button', { name: '打开 OpenViking 设置', exact: true }).waitFor();
    await page.screenshot({ path: '.cache/ui/rule-offline-' + dark + '.png' });
    localWarning = 'noDocument';
    await click('重新解析');
    await page.getByRole('heading', { name: '需求文档还没有内容' }).waitFor();
    await click('返回需求文档');
    await page.locator('.ProseMirror h1').waitFor();
    localWarning = null;
    await click('适用规范');
    await click('补充规范');
    await picker.getByRole('checkbox', { name: /DEV-002/ }).check();
    await click('确认补充');
    await page.getByRole('button', { name: /DEV-002/ }).waitFor();
    await page.getByText('手动添加', { exact: true }).waitFor();
    localWarning = 'expired';
    await click('重新解析');
    const expired = page.getByText('规范复核已过期', { exact: true });
    await expired.waitFor();
    for (const width of [390, 1100]) {
      await page.setViewportSize({ width, height: 780 });
      const retry = await ruleActions.boundingBox();
      const label = await expired.boundingBox();
      assert.ok(
        retry && label && retry.x >= label.x + label.width && retry.x + retry.width <= width,
      );
      assert.ok(retry.y <= label.y + label.height && retry.y + retry.height >= label.y);
    }
    await page.setViewportSize({ width: 1100, height: 900 });
    localWarning = 'linkedTimeout';
    await click('重新解析');
    await page
      .locator('header')
      .getByText(/任务执行超时.*EXECUTION_TIMEOUT/)
      .waitFor();
    await page.getByText('已关联 1 条', { exact: true }).waitFor();
    await reviewShot(page, 'rule-linked-timeout');
    localWarning = 'fallback';
    await click('重新解析');
    const check = page.getByText('解析不完整 · 待复核', { exact: true });
    await check.waitFor();
    await page.getByText('已关联 3 条').waitFor();
    const basisToggle = page.getByRole('button', { name: '解析依据', exact: true });
    assert.equal(await basisToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.getByText('项目规范', { exact: true }).isVisible(), false);
    await basisToggle.press('Enter');
    assert.equal(await basisToggle.getAttribute('aria-expanded'), 'true');
    await page.getByText('项目规范', { exact: true }).waitFor();
    await page.getByText('变更事实 3 组 · 命中场景 1 个').waitFor();
    await page.getByText('解析用时 6.5 秒').waitFor();
    await page.getByText(/模型 3 次.*8675 Token/).waitFor();
    await page.screenshot({ path: '.cache/ui/basis-' + dark + '.png' });
    await page.getByText('AGENTS.md 中的项目标识').waitFor();
    await page.getByText('projects/devdoc/REQUIRED.md').waitFor();
    await click('查看召回明细');
    await page.getByRole('dialog').getByText('命中场景 · 取消异步任务').waitFor();
    await reviewShot(page, 'basis-detail');
    const trace = page.getByRole('dialog');
    await trace.getByText('已手动移除', { exact: true }).waitFor();
    await trace.getByText('未满足规范前提', { exact: true }).waitFor();
    await trace.getByRole('searchbox').fill('RUST-005');
    assert.equal(await trace.locator('code').count(), 1);
    await trace.getByRole('button', { name: '关闭', exact: true }).click();
    await page.setViewportSize({ width: 360, height: 720 });
    await page.screenshot({ path: '.cache/ui/basis-small-' + dark + '.png' });
    await basisToggle.click();
    await page.setViewportSize({ width: 1100, height: 900 });
    await click('待复核 2 条 · 去复核');
    await page
      .getByText(/模型确认 · projects/)
      .first()
      .waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /RUST-001/ }).click();
    await page.getByRole('heading', { name: '文档摘录' }).waitFor();
    const reviewNotice = page.getByRole('status').filter({ hasText: /规范待复核.*local-docs/s });
    assert.equal(await reviewNotice.count(), 0);
    const help = page.locator('header').getByText(/保留原有关联/);
    const dismiss = page.getByRole('button', { name: '忽略本次', exact: true });
    assert.equal(await help.isVisible(), false);
    assert.equal(await page.getByText(/基于已保存的需求|关键词初筛/).count(), 0);
    await page.screenshot({ path: '.cache/ui/rules-review-' + dark + '.png' });
    await check.click();
    await help.waitFor();
    const trigger = page.getByRole('button', { name: '规范待复核', exact: true });
    await trigger.press('Enter');
    const reviewDialog = page.getByRole('dialog', { name: '待复核候选' });
    await reviewDialog.waitFor();
    await page.keyboard.press('Escape');
    await reviewDialog.waitFor({ state: 'hidden' });
    const taskToggle = page.getByRole('button', { name: '后台任务', exact: true });
    await taskToggle.click();
    const taskPanel = page.getByRole('region', { name: '后台任务' });
    await taskPanel.getByText(/JSON_INVALID.*EVIDENCE_ID/s).waitFor();
    await taskToggle.click();

    assert.match(await help.innerText(), /第 4 行第 87 列.*JSON_INVALID/);
    assert.match(await help.innerText(), /RUST-001.*EVIDENCE_ID/);
    await page.screenshot({ path: '.cache/ui/rules-diagnostics-' + dark + '.png' });

    await page.setViewportSize({ width: 360, height: 720 });
    for (const control of [
      check,
      dismiss,
      page.getByRole('button', { name: '补充规范' }),
      page.getByRole('button', { name: '重新解析' }),
    ]) {
      const box = await control.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= 360);
    }
    await page.screenshot({ path: '.cache/ui/rules-review-small-' + dark + '.png' });
    await check.click();
    await help.waitFor({ state: 'hidden' });
    const beforeDismiss = parseCount;
    await dismiss.click();
    await check.waitFor({ state: 'hidden' });
    await page.getByText('已关联 3 条').waitFor();
    assert.equal(parseCount, beforeDismiss);
    assert.equal(await page.getByRole('button', { name: /规范待复核/ }).count(), 0);
    await click('重新解析');
    await check.waitFor();
    assert.equal(parseCount, beforeDismiss + 1);
    await click('需求文档');
    await page.locator('.ProseMirror h1').filter({ hasText: 'Local text' }).waitFor();
    await trigger.click();
    const candidateDialog = page.getByRole('dialog');
    await candidateDialog.getByText('DEV-003', { exact: true }).click();
    await candidateDialog.getByText('DEV-004', { exact: true }).click();
    await click('确认加入清单');
    await page.getByText('已关联 5 条').waitFor();
    assert.equal(await page.getByRole('button', { name: /去复核/ }).count(), 0);
    assert.equal(parseCount, beforeDismiss + 1);
    await page.setViewportSize({ width: 1280, height: 880 });
    localWarning = 'complete';
    await click('重新解析');
    await page.getByText('已关联 3 条').waitFor();
    const ruleRow = page.getByRole('button', { name: /RUST-001/ });
    await ruleRow.click();
    const reason = page.getByRole('heading', { name: '适用原因' });
    const original = page.locator('.ProseMirror').getByText('关闭时等待清理。');
    await reason.waitFor();
    await original.waitFor();
    await checkFullWidth();
    const divider = page.getByRole('separator', { name: '调整规范列表宽度' });
    assert.equal(await divider.getAttribute('aria-valuenow'), '240');
    await divider.press('ArrowRight');
    assert.equal(await divider.getAttribute('aria-valuenow'), '250');
    await divider.press('ArrowLeft');
    assert.equal(await basisToggle.getAttribute('aria-expanded'), 'false');
    const detail = reason.locator('xpath=ancestor::section[2]');
    const code = detail.getByText('RUST-001', { exact: true });
    const title = detail.getByRole('heading', { name: /取消异步任务后等待执行结束/ });
    const tags = ['场景命中', '需求文档引用', '语义召回', '已读原文'].map((name) =>
      detail.getByText(name, { exact: true }),
    );
    const scene = detail.getByText('命中场景 · 取消异步任务', { exact: true });
    const explanation = detail.getByText('需求明确了任务取消后的清理行为。', { exact: true });
    const quote = detail.locator('blockquote').filter({ hasText: '取消任务后释放资源。' });
    const source = detail.getByRole('heading', { name: '规范原文' });
    const sourcePath = detail.getByText('rust/async.md', { exact: true });
    await title.click();
    await page.getByRole('heading', { name: '图书标签管理优化', exact: true }).waitFor();
    await page.getByText('有效规范 3 条', { exact: true }).waitFor();
    for (const badge of [code, ruleRow.locator('code')]) {
      assert.equal(
        await badge.evaluate((el) => getComputedStyle(el).fontFamily),
        await ruleRow.evaluate((el) => getComputedStyle(el).fontFamily),
      );
      assert.ok(
        await badge.evaluate((el) => {
          const style = getComputedStyle(el);
          return (
            parseFloat(style.borderRadius) > 0 &&
            parseFloat(style.paddingLeft) > 0 &&
            style.backgroundColor !== 'rgba(0, 0, 0, 0)'
          );
        }),
      );
    }
    assert.ok(await quote.evaluate((el) => parseFloat(getComputedStyle(el).borderLeftWidth) > 0));
    for (const [width, height] of [
      [1280, 880],
      [1094, 1264],
      [1024, 640],
      [390, 780],
    ]) {
      await page.setViewportSize({ width, height });
      let bottom = 0;
      for (const row of [
        [code],
        [title],
        tags,
        [scene],
        [reason],
        [explanation],
        [quote],
        [source],
        [sourcePath],
        [original],
      ]) {
        const boxes = await Promise.all(row.map((field) => field.boundingBox()));
        for (const box of boxes) {
          assert.ok(box && box.y >= bottom - 1, 'Missing or misplaced rule detail: ' + row);
        }
        bottom = Math.max(...boxes.map((box) => box.y + box.height));
      }
      assert.ok(bottom <= height - 28, JSON.stringify({ width, height, bottom }));
      assert.equal(await divider.isVisible(), width > 760);
      assert.equal(await ruleRow.isVisible(), width > 760);
      await reviewShot(page, 'rule-reading');
    }
    await click('返回列表');
    assert.equal(await ruleRow.getAttribute('aria-pressed'), 'true');
    await ruleRow.click();
    await reason.waitFor();
    localWarning = 'limited';
    await click('重新解析');
    await page.locator('header').getByText('文档超出解析上限').waitFor();
    await page.getByRole('contentinfo').getByRole('button', { name: '文档超出解析上限' }).waitFor();
    assert.equal(await trigger.count(), 0);
    assert.equal(await dismiss.count(), 0);
    localWarning = null;
    await click('需求文档');
    await page.setViewportSize(originalViewport);
    await page.locator('.ProseMirror h1').waitFor();
    await click('云效需求');
    await page
      .getByRole('dialog', { name: '云效需求' })
      .getByText(/当前分支未对应/)
      .waitFor();
    await page.keyboard.press('Escape');
    await selectDirectory('no-requirement');
    await page.getByLabel('需求编号', { exact: true }).waitFor();
    assert.equal(await page.locator('.ProseMirror').count(), 0);
    await page.evaluate(() => window.imageControls.saved.set('云效原始数据.json', 'invalid'));
    await selectDirectory('technical-solutions');
    await page.locator('.ProseMirror h1').filter({ hasText: 'New text' }).waitFor();
    await page.setViewportSize({ width: 360, height: 760 });
    const syncButton = await page.getByRole('button', { name: '云效需求' }).boundingBox();
    const previewButton = await page
      .getByRole('button', { name: '富文本', exact: true })
      .boundingBox();
    assert.ok(syncButton && previewButton && syncButton.x + syncButton.width <= 360);
    assert.ok(syncButton.y + syncButton.height <= previewButton.y);
    await click('更多文档操作');
    const importButton = await page
      .getByRole('button', { name: '导入 OpenViking', exact: true })
      .boundingBox();
    assert.ok(importButton && importButton.x + importButton.width <= 360);
    await page.keyboard.press('Escape');
    await page.screenshot({ path: `.cache/ui/requirement-narrow-${dark}.png` });
    await click('云效需求');
    const recovery = page.getByRole('dialog', { name: '从云效拉取需求' });
    await recovery.getByText(/请输入云效需求编号/).waitFor();
    assert.equal(await update.count(), 0);
    assert.ok(await pull.isDisabled());
    await page.screenshot({ path: `.cache/ui/requirement-small-${dark}.png` });
    assert.equal(await recovery.getByLabel('需求编号', { exact: true }).inputValue(), '');
    assert.equal(calls.length, afterUpdate);
    await page.close();
    console.log('Yunxiao settings, creation, local discovery, selection and update passed');
  }
  for (const dark of [true, false]) {
    const page = await browser.newPage({ viewport: { width: 1100, height: 960 } });
    page.setDefaultTimeout(6000);
    await page.route('http://devdoc.test/**', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body:
          '<style>' +
          theme +
          'html,body,#app{margin:0;height:100%}</style><body ' +
          (dark ? 'data-ds-dark-theme' : '') +
          '><div id="app"></div></body>',
      }),
    );
    await page.goto('http://devdoc.test/?state=tasks');
    await page.evaluate(() => {
      // Mirror DSH observeSidebarFocus before the plugin registers its outside-dismiss listener.
      const pane = document.getElementById('app');
      pane.tabIndex = -1;
      document.addEventListener(
        'pointerdown',
        (event) => {
          if (!pane.contains(event.target)) return;
          const control = event.target.closest(
            'button, input, textarea, select, a, [contenteditable], [tabindex], iframe',
          );
          if (!control || control === pane) pane.focus({ preventScroll: true });
        },
        true,
      );
      window.taskStops = [];
      window.taskCalls = [];
      window.taskSessions = {};
      let sessionNumber = 0;
      window.fetch = async (_, init) => {
        const cmd = JSON.parse(init.body);
        const name = cmd.directory ?? cmd.instruction;
        window.taskCalls.push(name);
        return new Response(
          new ReadableStream({
            start(controller) {
              const send = (value) =>
                controller.enqueue(new TextEncoder().encode(JSON.stringify(value) + '\n'));
              const writing = cmd.operation === 'optimizeWriting';
              const publish = (reasoning = 87) => {
                const subagent = {
                  parentSessionId: 'dev-doc-' + cmd.workspaceId.repeat(64),
                  childSessionId:
                    '00000000-0000-4000-8000-' + String(++sessionNumber).padStart(12, '0'),
                  mode: 'continuable',
                };
                window.taskSessions[name] = subagent;
                send({
                  phase: writing ? 'generating' : 'thinking',
                  output: writing ? 256 : 0,
                  reasoning,
                  subagent,
                });
                return subagent;
              };
              publish();
              if (name === 'store-sync') {
                window.changeSubagent = publish;
                window.failTask = () => controller.error(new Error('offline'));
              }
              init.signal.addEventListener('abort', () => {
                window.taskStops.push(name);
                controller.error(init.signal.reason);
              });
            },
          }),
          { headers: { 'Content-Type': 'application/x-ndjson' } },
        );
      };
    });
    await page.addScriptTag({ content: result.outputFiles[0].text });
    const button = (name) => page.getByRole('button', { name, exact: true });
    const trigger = button('后台任务 · 5');
    const panel = page.getByRole('region', { name: '后台任务' });
    await button('文档目录').click();
    await button('technical-solutions').click();
    await page.getByRole('button', { name: '写作', exact: true }).click();
    await page.locator('.ProseMirror').waitFor();
    await trigger.click();
    await panel.getByText('运行中 4').waitFor();
    await panel.getByText('排队中 1').waitFor();
    assert.equal(await panel.getByRole('article').count(), 5);
    await button('展开为底部面板').click();
    const grip = panel.getByRole('separator', { name: '调整任务面板高度' });
    await grip.press('ArrowUp');
    assert.equal(await grip.getAttribute('aria-valuenow'), '320');
    await button('恢复浮层').click();
    assert.doesNotMatch(await panel.innerText(), /wrong-root/);
    await page.screenshot({ path: '.cache/ui/tasks-' + dark + '.png' });
    await page.setViewportSize({ width: 360, height: 740 });
    assert.ok(await panel.evaluate((el) => el.scrollWidth === el.clientWidth));
    await page.screenshot({ path: '.cache/ui/tasks-small-' + dark + '.png' });
    await page.keyboard.press('Escape');
    assert.equal(await trigger.evaluate((el) => el === document.activeElement), true);
    await trigger.click();
    const task = (name) => panel.getByRole('article', { name });
    const details = (name) => task(name).getByRole('button', { name: '子代理详情' });
    assert.equal(await details(/permissions/).count(), 0);
    for (const [row, name] of [
      [/demo-shop/, '核对订单字段'],
      [/store-sync/, 'store-sync'],
    ]) {
      await details(row).press('Enter');
      await panel.waitFor({ state: 'hidden' });
      assert.deepEqual(
        await page.evaluate(() => window.openedSubagent),
        await page.evaluate((key) => window.taskSessions[key], name),
      );
      await trigger.click();
    }
    const nextSession = await page.evaluate(() => window.changeSubagent(123));
    await task(/store-sync/)
      .getByText('123 字符', { exact: true })
      .waitFor();
    await details(/store-sync/).click();
    await panel.waitFor({ state: 'hidden' });
    assert.deepEqual(await page.evaluate(() => window.openedSubagent), nextSession);
    assert.deepEqual(await page.evaluate(() => window.taskStops), []);
    await trigger.click();
    await task(/permissions/)
      .getByRole('button', { name: '停止解析' })
      .click();
    await button('后台任务 · 4').waitFor();
    assert.equal(await page.evaluate(() => window.taskCalls.includes('permissions')), false);
    const history = panel.getByText('任务记录 · 1', { exact: true });
    const record = task(/permissions/);
    await history.click();
    await record.waitFor();
    const status = record.getByText('规范解析已停止', { exact: true });
    await status.waitFor();
    await panel.locator('header strong').click();
    assert.ok(await panel.isVisible());
    await history.click();
    await record.waitFor({ state: 'hidden' });
    assert.ok(await panel.isVisible());
    await history.press('Enter');
    await record.waitFor();
    await status.click();
    await panel.waitFor({ state: 'hidden' });
    await button('后台任务 · 4').click();
    await history.waitFor();
    assert.equal(await record.isVisible(), false);
    await task(/demo-shop/)
      .getByRole('button', { name: '停止优化' })
      .click();
    await button('后台任务 · 3').waitFor();
    assert.deepEqual(await page.evaluate(() => window.taskStops), ['核对订单字段']);
    await task(/文档优化.*demo-library/)
      .getByRole('button', { name: '优化要点' })
      .click();
    await panel.getByText('补充导出规则', { exact: true }).waitFor();
    await page.mouse.click(3, 3);
    await panel.waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page
      .locator('[aria-label="已打开的需求"] button[data-devdoc-tip$="/technical-solutions"]')
      .click();
    await button('文件').click();
    await page.locator('aside button[data-devdoc-tip="docs-需求文档.md"]').first().click();
    await page.locator('.ProseMirror h1').waitFor();
    await page.evaluate(() => window.failTask());
    const notice = button('关闭任务提醒').locator('xpath=ancestor::*[@role="status"]');
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: width === 390 ? 520 : 760 });
      const bar = await page.locator('footer[aria-label="工作区状态"]').boundingBox();
      const box = await notice.boundingBox();
      assert.ok(Math.abs(bar.y - box.y - box.height - 12) <= 1, JSON.stringify({ bar, box }));
      assert.ok(box.x >= 8 && box.x + box.width <= width - 8);
      if (width === 1280) {
        await button('刷新文件').hover();
        await page.getByRole('tooltip', { name: '刷新文件' }).waitFor();
        assert.equal(await page.locator('[title]:not(iframe)').count(), 0);
      }
      await reviewShot(page, 'task-notice');
    }
    await button('关闭任务提醒').click();
    await page.close();
  }
  if (!process.argv.includes('--writing-only') && !process.argv.includes('--focus-only')) {
    for (const dark of [true, false]) {
      for (const width of [1024, 600, 360]) {
        const page = await browser.newPage({
          viewport: { width, height: 760 },
          deviceScaleFactor: 2,
        });
        const failures = [];
        page.on('pageerror', (error) => failures.push(error.message));
        await page.setContent(
          `<style>${theme}html,body,#app{margin:0;height:100%;font:18px/28px serif}body{background:var(--dsw-alias-bg-base)}</style><body ${dark ? 'data-ds-dark-theme' : ''}><div id="app"></div></body>`,
        );
        await page.addScriptTag({ content: result.outputFiles[0].text });
        await page.getByRole('button', { name: '文档目录', exact: true }).click();
        await page.getByRole('button', { name: 'technical-solutions', exact: true }).click();
        {
          const gitTrigger = page.getByRole('button', { name: 'Git 状态', exact: true });
          await gitTrigger.click();
          const git = page.getByRole('dialog', { name: 'Git 状态' });
          await git.getByText('分支对应目录').waitFor();
          const matchedRow = git.locator('dd').filter({ hasText: 'technical-solutions' });
          assert.equal(await matchedRow.count(), 1);
          assert.match(await matchedRow.innerText(), /当前已选/);
          assert.equal(
            (await gitTrigger.getAttribute('data-devdoc-tip')).split('technical-solutions').length,
            2,
          );
          const details = await git.locator('dl').evaluate((list) => {
            const labels = [...list.querySelectorAll('dt')].map((label) =>
              label.getBoundingClientRect(),
            );
            const values = [...list.querySelectorAll('dd')].map((value) =>
              value.getBoundingClientRect(),
            );
            return (
              labels.length === 3 &&
              labels.every(
                ({ top }, i) =>
                  top === values[i].top &&
                  (!i || top >= values[i - 1].bottom) &&
                  values[i].left === values[0].left,
              ) &&
              list.scrollWidth <= list.clientWidth + 1
            );
          });
          assert.ok(details, 'Matched branch and directory share one aligned row');
          const status = await git.boundingBox();
          const trigger = await gitTrigger.boundingBox();
          assert.ok(
            status.y >= trigger.y + trigger.height && status.y <= trigger.y + trigger.height + 8,
          );
          assert.ok(status.x >= 0 && status.x + status.width <= width);
          await reviewShot(page, 'git-status');
          await git.getByRole('button', { name: '刷新状态' }).click();
          await git.getByText('feature/alice/2026-12-14-docs').waitFor();
          await page.keyboard.press('Escape');
          await git.waitFor({ state: 'hidden' });
          assert.ok(await gitTrigger.evaluate((el) => el === document.activeElement));
        }
        const folder = page.locator('summary[data-devdoc-tip="nested"]');
        const inner = page.locator('summary[data-devdoc-tip="archive"]');
        const leaf = page.locator('[data-devdoc-tip="nested/archive/design.md"]');
        await folder.waitFor();
        {
          const refresh = page.getByRole('button', { name: '刷新文件', exact: true });
          assert.equal(await refresh.getAttribute('title'), null);
          await refresh.hover();
          const hint = page.getByRole('tooltip', { name: '刷新文件', exact: true });
          await hint.waitFor();
          const bounds = await hint.boundingBox();
          const anchor = await refresh.boundingBox();
          assert.ok(bounds.width < 110 && bounds.x >= 8 && bounds.x + bounds.width <= width - 8);
          assert.ok(bounds.y >= anchor.y + anchor.height);
          await checkTooltipContrast(hint);
          await reviewShot(page, 'refresh-tooltip');
          await page.mouse.move(0, 0);
          await hint.waitFor({ state: 'detached' });
          await refresh.focus();
          await page.keyboard.press('Shift+Tab');
          await page.keyboard.press('Tab');
          await hint.waitFor();
          await page.keyboard.press('Escape');
          await hint.waitFor({ state: 'detached' });
          assert.ok(await refresh.evaluate((el) => el === document.activeElement));
        }
        await page.getByRole('heading', { name: '选择文件' }).waitFor();
        await page
          .locator('section[aria-label="文件预览"] [aria-hidden="true"] svg[viewBox="0 0 240 144"]')
          .waitFor();
        assert.equal(await inner.isVisible(), false);
        await page.screenshot({ path: '.cache/ui/file-guide-' + dark + '-' + width + '.png' });
        if (width === 1024) {
          await checkDisclosure(folder, false);
          await folder.click();
          await checkDisclosure(folder, true);
          assert.equal(
            await folder
              .locator('svg')
              .nth(1)
              .evaluate((el) => getComputedStyle(el).transform),
            'none',
          );
          assert.equal(await leaf.isVisible(), false);
          await inner.click();
          await leaf.waitFor();
          await reviewShot(page, 'folder-expanded');
          await folder.click();
          await folder.click();
          await inner.waitFor();
          assert.equal(await leaf.isVisible(), false);
          await inner.click();
          await leaf.waitFor();
          await page.getByLabel('收起文件列表', { exact: true }).click();
          await page.getByLabel('展开文件列表', { exact: true }).click();
          assert.equal(await inner.isVisible(), false);
          const filter = page.getByRole('button', { name: '筛选', exact: true });
          const before = await folder.boundingBox();
          await filter.click();
          const popover = page.getByRole('group', { name: '筛选', exact: true });
          await popover.waitFor();
          assert.deepEqual(await folder.boundingBox(), before);
          await popover.getByRole('button', { name: '类型', exact: true }).click();
          await page.getByRole('listbox', { name: '类型' }).waitFor();
          await page.keyboard.press('Escape');
          assert.ok(await popover.isVisible());
          await page.keyboard.press('Escape');
          assert.ok(await filter.evaluate((el) => el === document.activeElement));
          const query = page.getByRole('textbox', { name: '搜索文件路径…' });
          await query.fill('design.md');
          await leaf.waitFor();
          await query.fill('no-such-file');
          await page.getByRole('button', { name: '清空筛选' }).click();
          await folder.waitFor();
          assert.equal(await inner.isVisible(), false);
        }
        const dividerRules = await page.evaluate(() => {
          const found = [];
          function visit(rules, hover = false) {
            for (const rule of rules) {
              if (rule.cssRules)
                visit(rule.cssRules, hover || rule.conditionText === '(hover: hover)');
              if (rule.selectorText?.includes('treeDivider')) {
                found.push({ selector: rule.selectorText, hover });
              }
            }
          }
          for (const sheet of document.styleSheets) visit(sheet.cssRules);
          return found;
        });
        const hover = dividerRules.filter((rule) => rule.selector.includes(':hover'));
        assert.ok(hover.length && hover.every((rule) => rule.hover));
        for (const state of [':active', ':focus-visible']) {
          assert.ok(dividerRules.some((rule) => !rule.hover && rule.selector.includes(state)));
        }
        const metrics = await page.evaluate(() => {
          const sidebar = document.querySelector('aside[aria-label="文件"]');
          const header = document.querySelector('section[aria-label="文件预览"] > header');
          const workspace = document.querySelector('button[aria-label="工作区"]');
          const close = [...header.querySelectorAll('button')].find(
            (el) => el.textContent === '关闭',
          );
          const rail = document.querySelector('nav[aria-label="文档操作"]');
          return {
            sidebar: sidebar.getBoundingClientRect().width,
            header: header.getBoundingClientRect().height,
            picker: workspace.getBoundingClientRect().height,
            closeBorder: getComputedStyle(close).borderTopWidth,
            rail: rail.getBoundingClientRect().width,
          };
        });
        assert.equal(await page.locator('button[aria-label="新建需求"]').count(), 0);
        const create = page
          .getByRole('navigation', { name: '文档操作' })
          .getByRole('button', { name: '新建', exact: true });
        await create.click();
        const creationMenu = page.getByRole('menu', { name: '新建需求' });
        const options = creationMenu.getByRole('menuitem');
        await options.first().waitFor();
        assert.deepEqual(await options.allTextContents(), ['本地需求', '云效需求', 'Bug 修复']);
        assert.equal(await create.getAttribute('aria-expanded'), 'true');
        await page.keyboard.press('End');
        assert.ok(await options.last().evaluate((el) => el === document.activeElement));
        await page.keyboard.press('Escape');
        assert.ok(await create.evaluate((el) => el === document.activeElement));
        await create.click();
        await reviewShot(page, 'new-requirement-menu');
        await options.last().click();
        await page.getByRole('button', { name: '从 Trace ID 诊断' }).waitFor();
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'hidden' });
        const locateIcon = page.getByRole('button', { name: '定位', exact: true }).locator('svg');
        assert.equal(await locateIcon.getAttribute('width'), '16');
        assert.equal(await locateIcon.getAttribute('viewBox'), '0 0 16 16');
        for (const name of ['定位', '新建']) {
          const button = page.getByRole('button', { name, exact: true });
          const icon = await button.locator('svg').boundingBox();
          const bounds = await button.boundingBox();
          const size = name === '定位' ? 16 : 20;
          assert.equal(icon.width, size, `${name}: rendered icon width`);
          assert.equal(icon.height, size, `${name}: rendered icon height`);
          assert.ok(icon.y >= bounds.y && icon.y + icon.height <= bounds.y + bounds.height);
        }
        for (const name of ['刷新文件', '打开文档目录']) {
          const button = page.getByRole('button', { name, exact: true });
          const bounds = await button.boundingBox();
          const icon = await button.locator('svg').boundingBox();
          assert.equal(bounds.width, 28);
          assert.equal(bounds.height, 28);
          assert.equal(icon.width, 16);
          assert.equal(icon.height, 16);
          assert.ok(Math.abs(icon.x + 8 - bounds.x - 14) < 1);
          assert.ok(Math.abs(icon.y + 8 - bounds.y - 14) < 1);
        }
        assert.equal(await page.getByRole('button', { name: '刷新', exact: true }).count(), 0);
        const filterBounds = await page
          .getByRole('button', { name: '筛选', exact: true })
          .boundingBox();
        const refreshBounds = await page
          .getByRole('button', { name: '刷新文件', exact: true })
          .boundingBox();
        assert.ok(
          Math.abs(
            filterBounds.y + filterBounds.height / 2 - refreshBounds.y - refreshBounds.height / 2,
          ) < 1,
        );
        await page.getByRole('button', { name: '刷新文件', exact: true }).click();
        assert.equal(metrics.rail, width < 600 ? 44 : 64);
        assert.equal(metrics.header, 48);
        const toolbarButtons = await Promise.all(
          ['工作区', '文档目录', '打开文档目录', 'Git 状态', '定位', '已打开的需求'].map((name) =>
            page.getByRole('button', { name, exact: true }).boundingBox(),
          ),
        );
        assert.ok(
          toolbarButtons.every(
            (box, i) =>
              box &&
              Math.abs(box.y - toolbarButtons[0].y) < 1 &&
              box.x >= 0 &&
              box.x + box.width <= width &&
              (!i || box.x >= toolbarButtons[i - 1].x + toolbarButtons[i - 1].width - 1),
          ),
          JSON.stringify(toolbarButtons),
        );
        assert.equal(metrics.picker, 28);
        assert.notEqual(metrics.closeBorder, '0px');
        if (width >= 600) {
          assert.equal(metrics.sidebar, 240);
        }
        const headerBefore = await page
          .locator('section[aria-label="文件预览"] > header')
          .boundingBox();
        await page.getByRole('button', { name: '定位', exact: true }).click();
        const notice = page.getByRole('status').filter({ hasText: '已定位到当前会话' });
        await notice.waitFor();
        // Pause the dismiss timer before taking a potentially slow screenshot.
        await notice.hover();
        await reviewShot(page, 'located');
        const toastStyle = await notice.evaluate((el) => {
          const style = getComputedStyle(el),
            box = el.getBoundingClientRect();
          return {
            position: style.position,
            font: style.fontSize,
            pointer: style.pointerEvents,
            center: box.x + box.width / 2,
            top: box.y,
          };
        });
        assert.equal(toastStyle.position, 'fixed');
        assert.equal(toastStyle.font, '13px');
        assert.equal(toastStyle.pointer, 'auto');
        assert.ok(await notice.isVisible());
        await page.mouse.move(0, 0);
        assert.ok(Math.abs(toastStyle.center - width / 2) < 1);
        assert.equal(toastStyle.top, 24);
        const headerAfter = await page
          .locator('section[aria-label="文件预览"] > header')
          .boundingBox();
        assert.equal(headerBefore.y, headerAfter.y, 'Success notice must not move content');
        assert.equal(await notice.locator('button').count(), 0);
        await page.getByRole('button', { name: '筛选', exact: true }).click();
        const fields = await page.locator('label').evaluateAll((labels) =>
          labels
            .filter((label) => ['类型:', '文档:'].includes(label.textContent))
            .map((label) => {
              const control = document.getElementById(label.htmlFor);
              const a = label.getBoundingClientRect(),
                b = control.getBoundingClientRect();
              return Math.abs(a.y + a.height / 2 - b.y - b.height / 2);
            }),
        );
        const typography = await page.evaluate(() => {
          const filter = document.querySelector('button[aria-controls][aria-expanded]');
          const select = document.querySelector('button[aria-haspopup="listbox"]');
          const title = document.querySelector('section[aria-label="文件预览"] > header strong');
          return [filter, select, title].map((el) => {
            const style = getComputedStyle(el);
            return { size: style.fontSize, line: style.lineHeight, family: style.fontFamily };
          });
        });
        for (const style of typography) {
          assert.equal(style.size, '13px');
          assert.equal(style.line, '20px');
          assert.notEqual(style.family, 'serif');
        }
        assert.equal(fields.length, 2);
        assert.ok(fields.every((delta) => delta < 1));
        const sort = page.getByRole('group', { name: '排序' });
        await sort.getByRole('button', { name: '最新', exact: true }).click();
        assert.equal(
          await sort
            .getByRole('button', { name: '最新', exact: true })
            .getAttribute('aria-pressed'),
          'true',
        );
        await page.screenshot({
          path: `.cache/ui/filters-${dark ? 'dark' : 'light'}-${width}.png`,
        });
        await page.getByRole('button', { name: '筛选', exact: true }).click();
        await page.evaluate(() =>
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
              writeText: async (value) => {
                window.copied = value;
              },
            },
          }),
        );
        const row = page.locator('[data-devdoc-tip="requirement.md"]');
        await row.click({ button: 'right' });
        await page.getByRole('menuitem', { name: '复制路径' }).click();
        assert.equal(
          await page.evaluate(() => window.copied),
          'C:/sandbox/demo-library/docs/technical-solutions/requirement.md',
        );
        // Context surfaces must retain their own material/font despite the outer serif page.
        await row.click({ button: 'right' });
        const menu = page.getByRole('menu');
        if (width === 1024) await checkActionMenu(page, 'copy', dark);
        const material = await menu.evaluate((el) => {
          const style = getComputedStyle(el);
          return {
            size: style.fontSize,
            border: style.borderTopWidth,
            family: style.fontFamily,
            filter: style.backdropFilter,
          };
        });
        assert.equal(material.size, '13px');
        assert.equal(material.border, '0px');
        assert.notEqual(material.family, 'serif');
        assert.notEqual(material.filter, 'none');
        await page.keyboard.press('Escape');
        assert.equal(await row.evaluate((el) => el === document.activeElement), true);
        await row.focus();
        await page.keyboard.press('Tab');
        const expectedForward = await page.evaluate(() => {
          window.expectedTab = document.activeElement;
          return document.activeElement.tagName;
        });
        await row.click({ button: 'right' });
        await page.keyboard.press('Tab');
        assert.equal(
          await page.evaluate(() => document.activeElement === window.expectedTab),
          true,
          expectedForward,
        );
        await row.focus();
        await page.keyboard.press('Shift+Tab');
        await page.evaluate(() => (window.expectedTab = document.activeElement));
        await row.click({ button: 'right' });
        await page.keyboard.press('Shift+Tab');
        assert.equal(
          await page.evaluate(() => document.activeElement === window.expectedTab),
          true,
        );
        await page.evaluate(() =>
          document.documentElement.style.setProperty('--dsh-frame-overlay-top', '60px'),
        );
        await row.dispatchEvent('contextmenu', { clientX: 1, clientY: 1 });
        assert.ok((await menu.boundingBox()).y >= 60);
        await page.keyboard.press('Escape');
        await page.evaluate(() =>
          document.documentElement.style.removeProperty('--dsh-frame-overlay-top'),
        );
        // A failed copy retains the full path for manual copying beyond the success timer.
        await page.evaluate(() =>
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
              writeText: async () => {
                throw new Error('denied');
              },
            },
          }),
        );
        await row.click({ button: 'right' });
        await page.getByRole('menuitem', { name: '复制路径' }).click();
        const manual = page.getByRole('textbox', { name: '复制路径', exact: true });
        await manual.waitFor();
        assert.match(await manual.inputValue(), /requirement.md$/);
        if (width === 1024) await page.waitForTimeout(4200);
        assert.equal(await manual.isVisible(), true);
        await page
          .getByRole('alert')
          .filter({ has: manual })
          .getByRole('button', { name: '关闭', exact: true })
          .click();
        await row.click();
        const frame = page.frameLocator('iframe');
        await page.getByRole('heading', { name: 'Document title' }).waitFor();
        const backIcon = page.getByRole('button', { name: '返回', exact: true }).locator('svg');
        assert.equal(await backIcon.getAttribute('width'), '16');
        assert.equal(await backIcon.getAttribute('viewBox'), '0 0 16 16');

        assert.equal(await page.locator('.milkdown table').count(), 1);
        assert.equal(await page.locator('.milkdown img[src]').count(), 0);
        assert.equal(await page.locator('.milkdown a').first().getAttribute('href'), null);
        const tableColor = await page
          .locator('.milkdown td')
          .first()
          .evaluate((el) => getComputedStyle(el).color);
        assert.equal(Number(tableColor.match(/\d+/)[0]) > 128, dark, tableColor);
        const background = await page
          .locator('.milkdown')
          .evaluate((el) => getComputedStyle(el).color);
        const channels = background.match(/\d+/g).map(Number);
        assert.equal(channels[0] > 128, dark, background);
        const viewer = page.getByRole('region', { name: '文件预览' });
        const bounds = await viewer.boundingBox();
        assert.ok(
          bounds && bounds.width > 250 && bounds.x + bounds.width <= width + 1,
          JSON.stringify(bounds),
        );
        await page.screenshot({
          path: `.cache/ui/content-${dark ? 'dark' : 'light'}-${width}.png`,
        });
        assert.equal(await page.getByRole('button', { name: '源码', exact: true }).count(), 1);
        const editor = page.locator('.ProseMirror[contenteditable="true"]');
        await editor.waitFor();
        const toc = page.getByRole('navigation', { name: '大纲', exact: true });
        await toc.waitFor();
        if (await toc.getByLabel('展开大纲').count()) await toc.getByLabel('展开大纲').click();
        await toc.getByLabel('展开章节 Document title').waitFor();
        if (width === 360) {
          await page.getByRole('button', { name: '展开文件列表', exact: true }).click();
          await toc.getByLabel('展开大纲', { exact: true }).waitFor();
          await page.getByRole('button', { name: '收起文件列表', exact: true }).click();
          await toc.getByLabel('展开大纲', { exact: true }).click();
        }
        assert.equal(await toc.getByRole('button', { name: 'Architecture' }).count(), 0);
        await toc.getByLabel('展开章节 Document title').click();
        await toc.getByLabel('折叠章节 Document title').click();
        assert.equal(await toc.getByRole('button', { name: 'Architecture' }).count(), 0);
        await toc.getByLabel('展开章节 Document title').click();
        await reviewShot(page, 'outline');
        await toc.getByRole('button', { name: 'Architecture' }).click();
        await toc.getByLabel('收起大纲').click();
        await editor.getByRole('button', { name: '放大表格' }).click();
        await page.getByRole('dialog', { name: '放大表格' }).getByText('Worker').waitFor();
        await reviewShot(page, 'wide-table');
        await page.keyboard.press('Escape');
        for (const name of ['自动换行', '行号']) {
          const action = editor.getByRole('button', { name, exact: true });
          const previous = await action.getAttribute('aria-pressed');
          await action.click();
          assert.notEqual(await action.getAttribute('aria-pressed'), previous);
          await action.click();
        }
        await editor.locator('h1').click();
        assert.equal(await editor.evaluate((el) => getComputedStyle(el).outlineStyle), 'none');
        await page.keyboard.press('Control+End');
        await page.keyboard.type(' edited');
        const statusIcon = page.getByRole('button', { name: '修改状态说明' });
        await statusIcon.hover();
        const statusTip = page.getByRole('tooltip');
        await statusTip.waitFor();
        assert.match(await statusTip.textContent(), /文件查看/);
        assert.match(await statusTip.textContent(), /docs\/technical-solutions\/requirement.md/);
        assert.equal(await statusTip.locator('dl dt').count(), 3);
        await page.keyboard.press('Escape');

        await page.getByRole('button', { name: '保存', exact: true }).click();
        await page.getByText('文档已保存', { exact: true }).waitFor();
        if (dark && width === 1024) {
          await page
            .getByText('文档已保存', { exact: true })
            .waitFor({ state: 'hidden', timeout: 6000 });
        }
        const headerButtons = await page
          .locator('section[aria-label="文件预览"] > header button')
          .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().top));
        if (width >= 1024) assert.equal(new Set(headerButtons).size, 1);
        else assert.ok(headerButtons.every((top) => top >= 0 && top < 760));
        await page.getByRole('navigation', { name: '文档路径' }).waitFor();
        await page.getByRole('button', { name: '源码', exact: true }).click();
        const raw = page.getByRole('textbox', { name: '文档内容', exact: true });
        assert.match(await editorValue(raw), /# Document title/);
        assert.match(await editorValue(raw), /edited/);
        assert.doesNotMatch(await editorValue(raw), /复制 TSV|放大表格|行号|自动换行/);
        await fillEditor(raw, (await editorValue(raw)) + '\n\n## Edited heading');
        await page.getByRole('button', { name: '富文本', exact: true }).click();
        await page.getByRole('heading', { name: 'Edited heading', exact: true }).waitFor();
        if (width === 1024 && dark) {
          await page.locator('.ProseMirror').focus();
          const addedHeading = page.getByRole('heading', { name: 'Edited heading', exact: true });
          await page.keyboard.press('Control+z');
          await addedHeading.waitFor({ state: 'hidden' });
          await page.keyboard.press('Control+y');
          await addedHeading.waitFor();
          await page.keyboard.press('Control+h');
          const search = page
            .locator('aside')
            .filter({ has: page.getByRole('textbox', { name: '查找', exact: true }) });
          await search.getByRole('textbox', { name: '查找', exact: true }).fill('Edited heading');
          await search
            .getByRole('textbox', { name: '替换', exact: true })
            .fill('Temporarily replaced');
          await search.getByRole('button', { name: '替换', exact: true }).click();
          await page.getByRole('heading', { name: 'Temporarily replaced' }).waitFor();
          await page.keyboard.press('Escape');
          await search.waitFor({ state: 'hidden', timeout: 2000 });
          assert.equal(
            await page.locator('.ProseMirror').evaluate((el) => el === document.activeElement),
            true,
          );
          await page.keyboard.press('Control+z');
          await page.getByRole('heading', { name: 'Edited heading', exact: true }).waitFor();
        }
        await page.getByRole('button', { name: '源码', exact: true }).click();
        if (width === 1024) {
          await raw.focus();
          await page.keyboard.press('Control+End');
          await page.keyboard.type(' suffix');
          await page.getByRole('button', { name: '富文本', exact: true }).click();
          await page.getByRole('heading', { name: 'Edited heading suffix', exact: true }).waitFor();
          await page.getByRole('button', { name: '源码', exact: true }).click();
          await raw.focus();
          await page.keyboard.press('Control+z');
          assert.doesNotMatch(await editorValue(raw), /heading suffix/);
        }
        assert.match(await editorValue(raw), /## Edited heading/);
        await page.getByRole('button', { name: '保存', exact: true }).click();
        await page.getByRole('button', { name: '富文本', exact: true }).click();
        await page.getByRole('heading', { name: 'Edited heading', exact: true }).waitFor();
        const reopen = async () => {
          if (width === 360) await page.getByRole('button', { name: '展开文件列表' }).click();
        };
        await reopen();
        await page.locator('[data-devdoc-tip="data.json"]').click();
        assert.match(await page.locator('.cm-content').textContent(), /"answer": 42/);
        await reopen();
        await page.locator('[data-devdoc-tip="empty.txt"]').click();
        await page.getByText('空文件', { exact: true }).waitFor();

        if (width === 1024) {
          for (const path of [
            'config.yaml',
            'config.yml',
            'config.toml',
            'config.ini',
            'data.xml',
          ]) {
            await page.locator('[data-devdoc-tip=' + JSON.stringify(path) + ']').click();
            const content = page.locator('.cm-content');
            await content.waitFor();
            assert.equal(await content.getAttribute('aria-readonly'), 'true');
            assert.ok((await content.locator('span').count()) > 0, path + ' should be highlighted');
          }
        }
        await reopen();
        await page.locator('[data-devdoc-tip="query.sql"]').click();
        const code = page.locator('.cm-content');
        await code.waitFor();
        await checkHostFont(code, true);
        assert.equal(await code.getAttribute('aria-readonly'), 'true');
        assert.ok((await code.locator('span').count()) > 0);
        await code.click();
        await page.keyboard.press('Control+f');
        const searchPanel = page.locator('.cm-search');
        await searchPanel.getByRole('textbox', { name: '查找', exact: true }).fill('SELECT');
        const searchStyle = await searchPanel
          .locator('.cm-textfield')
          .first()
          .evaluate((el) => getComputedStyle(el).borderTopWidth);
        const border = await searchPanel
          .locator('.cm-textfield')
          .first()
          .evaluate((el) => {
            const rules = [...document.styleSheets]
              .flatMap((sheet) => [...sheet.cssRules])
              .filter(
                (rule) =>
                  rule.selectorText?.includes('.cm-textfield') && el.matches(rule.selectorText),
              );
            const reference = document.createElement('div');
            reference.style.border = '0.5px solid black';
            document.body.append(reference);
            const computed = getComputedStyle(reference).borderTopWidth;
            reference.remove();
            return { declared: rules.at(-1).style.border, computed };
          });
        assert.match(border.declared, /^0\.5px solid var\(--dsw-alias-border-l3\)/);
        // Chromium may snap subpixel borders; compare against the same browser's half-pixel rule.
        assert.equal(searchStyle, border.computed);
        await searchPanel.getByRole('button', { name: '关闭', exact: true }).click();
        await page.getByRole('button', { name: '编辑', exact: true }).click();
        assert.equal(await code.getAttribute('aria-readonly'), 'false');
        await code.click();
        await page.keyboard.press('Control+End');
        await page.keyboard.type('-- added');
        await page.keyboard.press('Control+z');
        assert.doesNotMatch(await code.textContent(), /-- added/);
        await page.keyboard.press('Control+y');
        assert.match(await code.textContent(), /-- added/);
        await page.getByRole('button', { name: '预览', exact: true }).click();
        assert.equal(await code.getAttribute('aria-readonly'), 'true');
        assert.match(await code.textContent(), /-- added/, 'Switching modes preserves draft');
        assert.equal(
          await page.locator('button[aria-label="工作区"][aria-haspopup]').isDisabled(),
          false,
        );
        await page.getByRole('button', { name: '编辑', exact: true }).click();
        await code.click();
        await page.keyboard.press('Control+s');
        await page.waitForFunction(() => window.lastSavedCode?.path === 'query.sql');
        assert.deepEqual(await page.evaluate(() => window.lastSavedCode), {
          path: 'query.sql',
          text: 'SELECT id FROM users WHERE enabled = true;\r\n-- added',
        });
        assert.equal(
          await page.locator('button[aria-label="工作区"][aria-haspopup]').isDisabled(),
          false,
        );
        await page.screenshot({
          path: '.cache/ui/code-' + (dark ? 'dark' : 'light') + '-' + width + '.png',
        });
        await reopen();
        await page.locator('[data-devdoc-tip="page.html"]').click();
        await frame.getByRole('heading', { name: 'HTML Preview' }).waitFor();
        await frame.getByText('Blocked').click();
        assert.equal(await page.evaluate(() => window.previewEscaped), undefined);
        assert.equal(await frame.locator('a').getAttribute('href'), null);
        await reopen();
        await page.locator('[data-devdoc-tip="huge.bin"]').click();
        await page.getByRole('alert').waitFor();
        const divider = page.getByRole('separator', { name: '调整文件列表宽度' });
        const tree = page.locator('aside[aria-label="文件"]');
        if (width === 360) {
          assert.equal(await divider.count(), 0);
        } else {
          const box = await divider.boundingBox();
          await page.mouse.move(box.x + 2, box.y + 40);
          await page.mouse.down();
          await page.mouse.move(box.x + 82, box.y + 40);
          await page.mouse.up();
          assert.equal((await tree.boundingBox()).width, 320);
          await divider.press('Home');
          assert.equal((await tree.boundingBox()).width, 180);
          await divider.press('End');
          assert.equal((await tree.boundingBox()).width, 400);
          await divider.press('ArrowLeft');
        }
        await reopen();
        for (const name of ['收起文件列表', '展开文件列表']) {
          const toggle = page.getByRole('button', { name });
          await page.mouse.move(1, 1);
          await page.waitForFunction(
            (el) => getComputedStyle(el).backgroundColor === 'rgba(0, 0, 0, 0)',
            await toggle.elementHandle(),
            { timeout: 2000 },
          );
          await toggle.hover();
          await page.waitForFunction(
            (el) => getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)',
            await toggle.elementHandle(),
            { timeout: 2000 },
          );
          await toggle.click();
        }
        await page.getByRole('button', { name: '筛选', exact: true }).click();
        if (width !== 360) assert.equal((await tree.boundingBox()).width, 390);
        await page.getByRole('textbox', { name: '搜索文件路径…' }).fill('no-such-file');
        await page.getByText('没有匹配的文件。', { exact: true }).waitFor();
        await reviewShot(page, 'file-empty');
        await page.getByRole('button', { name: '工作区', exact: true }).click();
        await page.getByRole('dialog').waitFor();
        await page.locator('[data-devdoc-tip="修改项目路径"]').click();
        const dialog = page.getByRole('dialog');
        await dialog.getByRole('textbox').fill('draft-directory');
        await dialog.getByRole('button', { name: '选择项目目录' }).click();
        const chooser = page.getByRole('dialog', { name: '选择项目目录', exact: true });
        await chooser.getByRole('button', { name: 'docs', exact: true }).waitFor();
        assert.equal(await page.locator('dialog[open]').count(), 1);
        await page.keyboard.press('Escape');
        await dialog.getByRole('textbox').waitFor();
        assert.equal(await dialog.getByRole('textbox').inputValue(), 'draft-directory');
        assert.equal(await page.locator('dialog[open]').count(), 1);
        const footer = dialog.locator('[data-action-bar="modal"]');
        const save = footer.getByRole('button', { name: '保存', exact: true });
        assert.equal(await dialog.locator('header button').count(), 0);
        assert.equal(await dialog.getByRole('button', { name: '关闭', exact: true }).count(), 0);
        await page.screenshot({ path: `.cache/ui/path-${dark ? 'dark' : 'light'}-${width}.png` });
        assert.equal(await save.evaluate((el) => el.form?.tagName), 'FORM');
        assert.deepEqual(await footer.locator('button').allTextContents(), ['取消', '保存']);
        const geometry = await dialog.evaluate((el) => {
          const body = el.querySelector('form').parentElement;
          body.append(Object.assign(document.createElement('div'), { style: 'height:1800px' }));
          body.scrollTop = body.scrollHeight;
          const footer = el.querySelector('footer').getBoundingClientRect();
          return {
            scroll: body.scrollTop,
            bottom: footer.bottom,
            dialogBottom:
              el.getBoundingClientRect().bottom -
              parseFloat(getComputedStyle(el).borderBottomWidth),
          };
        });
        assert.ok(geometry.scroll > 0);
        assert.ok(Math.abs(geometry.bottom - geometry.dialogBottom) < 1);
        await footer.getByRole('button', { name: '取消', exact: true }).click();
        await page.getByRole('button', { name: '新建', exact: true }).click();
        await page.getByRole('menuitem', { name: '本地需求', exact: true }).click();
        await page.locator('form').waitFor();
        assert.equal(await page.getByText('填写文档信息后创建目录。', { exact: true }).count(), 0);
        assert.equal(await page.getByPlaceholder('例如：新增报表导出功能').inputValue(), '');
        assert.equal(await page.getByRole('status').filter({ hasText: '已定位' }).count(), 0);
        assert.equal(
          await page.getByRole('button', { name: '新建并切换分支' }).getAttribute('aria-pressed'),
          'true',
        );
        await page.screenshot({
          path: `.cache/ui/new-from-existing-${dark ? 'dark' : 'light'}-${width}.png`,
        });
        await page.keyboard.press('Escape');
        await create.click();
        await creationMenu.getByRole('menuitem', { name: '云效需求' }).click();
        await page.getByRole('heading', { name: '从云效拉取需求' }).waitFor();
        assert.equal(await page.getByPlaceholder('DEMO-10001').inputValue(), '');
        if (width >= 600) {
          await page
            .getByRole('group', { name: '已打开的需求' })
            .getByText('technical-solutions')
            .click();
          await page.getByRole('region', { name: '文件预览' }).waitFor();
        }
        assert.deepEqual(failures, []);
        console.log(
          `${dark ? 'dark' : 'light'} ${width}px: reference geometry, controls, filters, preview and sandbox passed`,
        );
        await page.close();
      }
    }
    for (const width of [1024, 360]) {
      const page = await browser.newPage({ viewport: { width, height: 500 } });
      await page.route('http://devdoc.test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<style>${theme}html,body,#app{margin:0;height:100%;font:18px/28px serif}</style><body data-ds-dark-theme><div id="app"></div></body>`,
        }),
      );
      await page.goto('http://devdoc.test/?state=create');
      await page.addScriptTag({ content: result.outputFiles[0].text });
      const developer = page.locator('input[id$="-developer"]');
      await page.getByRole('button', { name: '新建', exact: true }).click();
      await page.getByRole('menuitem', { name: '本地需求', exact: true }).click();
      assert.equal(await developer.inputValue(), 'alice');
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: '设置', exact: true }).click();
      await page.getByLabel('默认用户', { exact: true }).fill('  bob  ');
      await page.getByRole('button', { name: '保存', exact: true }).click();
      await page.getByText('配置已保存', { exact: true }).waitFor();
      await page.getByRole('button', { name: '定位', exact: true }).click();
      await page
        .getByRole('dialog', { name: '手动选择已有目录' })
        .getByRole('button', { name: '新建', exact: true })
        .click();
      assert.equal(await developer.inputValue(), 'bob', 'Locate can open the same creation form');
      await developer.fill('custom');
      await page.getByRole('button', { name: '恢复预填开发者' }).click();
      assert.equal(await developer.inputValue(), 'bob');
      await developer.fill('manual');
      await page.getByRole('button', { name: '刷新状态', exact: true }).click();
      assert.equal(await developer.inputValue(), 'manual');
      const previousForm = await developer.getAttribute('id');
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: '新建', exact: true }).click();
      await page.getByRole('menuitem', { name: '本地需求', exact: true }).click();
      await page.waitForFunction((id) => !document.getElementById(id), previousForm);
      assert.equal(await developer.inputValue(), 'bob');
      assert.equal(await page.locator('input[type="date"], select').count(), 0);
      await page.getByRole('button', { name: '关闭新建窗口' }).waitFor();
      await page.locator('input[id$="-title"]:focus').waitFor({ timeout: 3000 });
      await page.getByRole('button', { name: '关闭新建窗口' }).click();
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: '定位', exact: true }).click();
      const manualPicker = page.getByRole('dialog', { name: '手动选择已有目录' });
      await manualPicker.waitFor();
      await reviewShot(page, 'manual-locate');
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: '新建', exact: true }).click();
      await page.getByRole('menuitem', { name: '本地需求', exact: true }).click();
      await page.locator('input[id$="-title"]:focus').waitFor({ timeout: 3000 });
      const dateButton = page.getByRole('button', { name: '日期', exact: true });
      const workspaceGap = await page
        .locator('dialog label[for$="-workspace"]')
        .evaluate(
          (label) =>
            label.control.getBoundingClientRect().left - label.getBoundingClientRect().right,
        );
      assert.ok(workspaceGap >= 4 && workspaceGap <= 12);
      await dateButton.click();
      const calendar = page.getByRole('group', { name: '日期', exact: true });
      await calendar.getByRole('grid').waitFor();
      if (width === 1024) {
        await page.setViewportSize({ width, height: 1080 });
        await page.waitForFunction(() => {
          const button = document.querySelector('dialog button[aria-label="日期"]');
          const grid = document.querySelector('dialog [role="grid"]');
          return (
            grid &&
            button &&
            grid.getBoundingClientRect().top > button.getBoundingClientRect().bottom
          );
        });
        await page.setViewportSize({ width, height: 500 });
      }
      assert.equal(await page.locator('dialog[open]').count(), 1);
      await page.keyboard.press('Escape');
      assert.equal(await calendar.count(), 0);
      assert.ok(await dateButton.evaluate((el) => el.matches(':focus')));
      const dateInput = page.getByRole('textbox', { name: '日期', exact: true });
      await dateInput.press('Alt+ArrowDown');
      await calendar.getByRole('grid').waitFor();
      await page.keyboard.press('Escape');
      assert.ok(await dateInput.evaluate((el) => el === document.activeElement));
      assert.equal(await page.locator('dialog[open]').count(), 1);
      await dateButton.click();
      await calendar.getByRole('grid').waitFor();
      const selectedDate = await calendar.getByRole('gridcell', { selected: true }).boundingBox();
      assert.ok(selectedDate && selectedDate.width >= 32 && selectedDate.height >= 24);
      await reviewShot(page, 'calendar');
      await calendar.getByRole('gridcell', { selected: true }).focus();
      const initial = await page.evaluate(() => document.activeElement.getAttribute('aria-label'));
      await page.keyboard.press('ArrowRight');
      assert.notEqual(
        await page.evaluate(() => document.activeElement.getAttribute('aria-label')),
        initial,
      );
      await page.keyboard.press('Enter');
      assert.equal(await calendar.count(), 0);
      assert.equal(await dateButton.evaluate((el) => document.activeElement === el), true);
      const createBranch = page.getByRole('button', { name: '新建并切换分支' });
      assert.equal(await createBranch.getAttribute('aria-pressed'), 'false');
      const footer = page.locator('dialog [data-action-bar="modal"]');
      await footer.waitFor();
      const before = await footer.boundingBox();
      const form = page.locator('dialog form');
      await form.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      const after = await footer.boundingBox();
      assert.equal(before.y, after.y);
      assert.ok(after.y + after.height <= 500);
      assert.equal(
        await footer.locator('button[type="submit"]').evaluate((el) => el.form?.tagName),
        'FORM',
      );
      assert.deepEqual(await footer.locator('button').allTextContents(), ['取消', '创建目录']);
      await page.screenshot({ path: `.cache/ui/create-dark-${width}.png` });
      const title = page.locator('input[id$="-title"]');
      const paste = (value) =>
        title.evaluate((input, text) => {
          const clipboardData = new DataTransfer();
          clipboardData.setData('text/plain', text);
          input.dispatchEvent(
            new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
          );
        }, value);
      await title.fill('原 文：选区尾');
      await title.evaluate((el) => el.setSelectionRange(4, 6));
      await paste('  【需求】 (中 文)，。：； / x_y—Z－A-1!\t\n');
      assert.equal(await title.inputValue(), '原 文：需求中文xyZA-1尾');
      await reviewShot(page, 'paste');
      await page.getByRole('button', { name: '撤销整理' }).click();
      assert.equal(await title.inputValue(), '原 文：选区尾');
      assert.deepEqual(await title.evaluate((el) => [el.selectionStart, el.selectionEnd]), [4, 6]);
      await paste('【需求】 中 文 x_y Z A-1');
      assert.equal(await title.evaluate((el) => el.selectionStart), '原 文：需求中文xyZA-1'.length);
      await title.fill('');
      await paste(' '.repeat(200) + 'a'.repeat(179) + '𠮷');
      assert.equal(await title.inputValue(), 'a'.repeat(179));
      await title.fill('');
      await paste(' \t　，。…（）【】！？');
      assert.equal(await title.inputValue(), '');
      assert.equal(await title.evaluate((input) => input.form.noValidate), true);
      await developer.fill('   ');
      await footer.locator('button[type="submit"]').click();
      assert.equal(await developer.evaluate((el) => el === document.activeElement), true);
      assert.equal(await form.getByRole('alert').count(), 2);
      const fieldLabel = await form.locator('label[for$="-developer"]').boundingBox();
      const header = await page.locator('dialog header').boundingBox();
      assert.ok(
        fieldLabel.y >= header.y + header.height,
        'First invalid field must include its label',
      );
      await reviewShot(page, 'invalid-create');
      await developer.fill('bob');
      await developer.press('Enter');
      assert.equal(await title.evaluate((el) => el === document.activeElement), true);
      assert.equal(await form.getByRole('alert').textContent(), '请填写文档简述');
      assert.equal(await title.getAttribute('aria-invalid'), 'true');
      assert.equal(await page.getByRole('dialog').count(), 1);
      await paste('【需求】 订单 (接口)：A-01， 修复。');
      assert.equal(await form.getByRole('alert').count(), 0);
      assert.equal(await title.getAttribute('aria-invalid'), null);
      assert.equal(await title.inputValue(), '需求订单接口A-01修复');
      await createBranch.click();
      await form.getByRole('button', { name: '复制分支名' }).waitFor();
      await checkHostFont(form.locator('code').first());
      await checkHostFont(form.locator('dd code').last());
      await reviewShot(page, 'create-preview');
      await form.getByRole('button', { name: '复制路径' }).waitFor();
      assert.match(
        await form.textContent(),
        /feature\/bob\/\d{4}-\d{2}-\d{2}-需求订单接口A-01修复/,
      );
      await footer.locator('button[type="submit"]').click();
      const warning = await form.locator('[role="status"][tabindex="-1"]').boundingBox();
      assert.ok(
        warning.y >= header.y + header.height && warning.y + warning.height <= after.y + 1,
        'Branch confirmation must not be clipped by the fixed actions',
      );
      await reviewShot(page, 'create-confirm');
      await page.getByRole('button', { name: '确认创建', exact: true }).click();
      const submitted = await page.evaluate(() => window.lastCreation);
      assert.equal(submitted.title, '需求订单接口A-01修复');
      assert.equal(submitted.developer, 'bob');
      await page.close();
      console.log(`create ${width}px: default user, paste, preview, footer and submission passed`);
    }
    for (const width of [1024, 360]) {
      const page = await browser.newPage({ viewport: { width, height: 760 } });
      await page.route('http://devdoc.test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<style>${theme}html,body,#app{margin:0;height:100%;font:18px/28px serif}</style><body data-ds-dark-theme><div id="app"></div></body>`,
        }),
      );
      await page.goto('http://devdoc.test/?state=picker');
      await page.addScriptTag({ content: result.outputFiles[0].text });
      await page.getByRole('button', { name: '工作区', exact: true }).click();
      const dialog = page.getByRole('dialog');
      const workspaceHeight = (await dialog.boundingBox()).height;
      assert.ok(workspaceHeight <= 560 && workspaceHeight <= 760 * 0.65 + 1);
      const selected = dialog.locator('[aria-pressed="true"]');
      assert.equal(await selected.count(), 1);
      assert.ok(!(await selected.textContent()).includes('✓'));
      assert.equal(await dialog.locator('header button').count(), 0);
      await dialog.locator('footer').getByRole('button', { name: '关闭' }).click();
      await page.getByRole('button', { name: '文档目录', exact: true }).click();
      assert.equal((await dialog.boundingBox()).height, workspaceHeight);
      const searchBefore = await dialog.getByRole('textbox').boundingBox();
      const closeBefore = await dialog.locator('footer button').boundingBox();
      const list = dialog.getByRole('group', { name: '文档目录' });
      assert.ok(await list.evaluate((el) => el.scrollHeight > el.clientHeight));
      await list.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      assert.equal((await dialog.getByRole('textbox').boundingBox()).y, searchBefore.y);
      assert.equal((await dialog.locator('footer button').boundingBox()).y, closeBefore.y);
      await page.screenshot({ path: `.cache/ui/picker-dark-${width}.png` });
      await dialog.getByRole('textbox').fill('directory-49');
      await dialog.getByRole('button', { name: 'directory-49', exact: true }).click();
      await page.getByRole('button', { name: '文档目录', exact: true }).click();
      assert.equal(
        await dialog
          .locator('[data-option-value][aria-pressed="true"]')
          .getAttribute('data-option-value'),
        'directory-49',
      );
      await page.close();
      console.log(`picker ${width}px: shared height, scrolling, footer and selection passed`);
    }
    for (const dark of [true, false]) {
      for (const width of [1024, 360]) {
        const page = await browser.newPage({ viewport: { width, height: 760 } });
        const failures = [];
        page.on('pageerror', (error) => failures.push(error.message));
        await page.setContent(
          `<style>${theme}html,body,#app{margin:0;height:100%;font:700 22px/34px serif}</style><body ${dark ? 'data-ds-dark-theme' : ''}><div id="app"></div></body>`,
        );
        await page.addScriptTag({ content: result.outputFiles[0].text });
        await page.getByRole('button', { name: '设置', exact: true }).click();
        const form = page.getByRole('form', { name: '设置' });
        const path = page.getByLabel('项目路径', { exact: true });
        await path.waitFor();
        await checkFieldPosition(path);
        if (width === 1024) {
          for (const viewport of [1600, 680, 640, 1024]) {
            await page.setViewportSize({ width: viewport, height: 760 });
            await checkFieldPosition(path);
          }
        }
        const workspaceName = form.getByText('demo-library', { exact: true });
        assert.equal(
          await workspaceName.evaluate((el) => getComputedStyle(el).backgroundColor),
          'rgba(0, 0, 0, 0)',
        );
        assert.equal(
          await form.getByRole('tab', { name: '基础' }).getAttribute('aria-selected'),
          'true',
        );
        assert.equal(await form.locator('input').count(), 4);
        for (const input of await form.locator('input:not([type="checkbox"])').all()) {
          const style = await input.evaluate((el) => ({
            font: getComputedStyle(el).fontSize,
            width: el.getBoundingClientRect().width,
            right: el.getBoundingClientRect().right,
          }));
          assert.equal(style.font, '13px');
          assert.ok(style.width > 0 && style.right <= width);
        }
        const settingsButton = page.getByRole('button', { name: '设置', exact: true });
        const railBox = await settingsButton.boundingBox();
        const statusBar = page.getByRole('contentinfo', { name: '工作区状态' });
        const statusBox = await statusBar.boundingBox();
        assert.equal(statusBox.x, 0);
        assert.ok(await statusBar.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
        assert.equal(statusBox.width, width);
        assert.equal(statusBox.y + statusBox.height, 760);
        assert.equal(
          railBox.y + railBox.height,
          statusBox.y,
          'Settings stays above the status bar',
        );
        assert.match(await statusBar.textContent(), /C:\/sandbox\/demo-library/);
        assert.match(await statusBar.textContent(), /1 个文档目录/);
        assert.equal(await page.getByRole('button', { name: '文档目录', exact: true }).count(), 1);
        assert.deepEqual(await form.locator('footer button').allTextContents(), ['保存']);
        if (width === 1024) {
          const geometry = await form.locator('input').evaluateAll((inputs) =>
            inputs.map((input) => {
              const control = input.parentElement.getBoundingClientRect();
              const label = document
                .querySelector(`label[for="${input.id}"]`)
                .getBoundingClientRect();
              return {
                width: control.width,
                x: control.x,
                delta: Math.abs(label.y + label.height / 2 - control.y - control.height / 2),
              };
            }),
          );
          assert.deepEqual(
            geometry.map((item) => item.width),
            [320, 320, 120, 120],
          );
          assert.ok(geometry.every((item) => item.x === geometry[0].x && item.delta < 1));
        }
        await form.getByRole('button', { name: '选择项目目录' }).click();
        const browserDialog = page.getByRole('dialog', { name: '选择项目目录', exact: true });
        await browserDialog.getByRole('button', { name: 'docs', exact: true }).click();
        await browserDialog.getByText('没有子目录').waitFor();
        await browserDialog.getByRole('button', { name: '使用此目录' }).click();
        assert.equal(await path.inputValue(), 'docs');
        const help = page.getByRole('button', { name: '项目路径说明', exact: true });
        await help.focus();
        const tooltip = page.getByRole('tooltip');
        await tooltip.waitFor();
        assert.match(await tooltip.textContent(), /仅当前工作区/);
        assert.equal(await tooltip.evaluate((el) => el.parentElement === document.body), true);
        await checkTooltipContrast(tooltip);
        const tipBounds = await tooltip.boundingBox();
        const inputBounds = await path.boundingBox();
        assert.ok(tipBounds.y >= inputBounds.y + inputBounds.height, 'Help opens below the field');
        await page.screenshot({
          path: `.cache/ui/settings-help-${dark ? 'dark' : 'light'}-${width}.png`,
        });
        await page.keyboard.press('Escape');
        await tooltip.waitFor({ state: 'detached' });
        await form.getByRole('tab', { name: '基础' }).focus();
        await page.screenshot({
          path: `.cache/ui/settings-${dark ? 'dark' : 'light'}-${width}.png`,
        });
        const footer = form.locator('footer');
        const initial = await footer.boundingBox();
        await form.getByRole('tabpanel').evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        assert.deepEqual(await footer.boundingBox(), initial, 'Save footer stays outside scroll');
        assert.ok(initial.y + initial.height <= 760);
        const agentModel = form.getByRole('button', { name: 'Subagent 模型', exact: true });
        const effort = form.getByRole('button', { name: '推理强度', exact: true });
        assert.ok(await effort.isDisabled());
        await agentModel.click();
        await page.getByRole('option', { name: /Pro · Custom/ }).click();
        assert.equal(await effort.getAttribute('data-value'), 'low');
        await effort.focus();
        await page.keyboard.press('ArrowDown');
        await page.getByRole('option', { name: /High/ }).waitFor();
        await page.keyboard.press('End');
        await page.keyboard.press('Enter');
        assert.equal(await effort.getAttribute('data-value'), 'high');
        const probeButton = form.getByRole('button', { name: '测试', exact: true });
        const controlStart = await agentModel.evaluate((el) => el.getBoundingClientRect().left);
        const probeStart = () => probeButton.evaluate((el) => el.getBoundingClientRect().left);
        assert.ok(Math.abs((await probeStart()) - controlStart) < 1);
        await probeButton.click();
        const reply = form.getByText('DEV_DOC_OK', { exact: true });
        await reply.waitFor();
        await form.getByText(/上次测试通过/).waitFor();
        await form.getByText('耗时 1.23 秒', { exact: true }).waitFor();
        assert.ok(Math.abs((await probeStart()) - controlStart) < 1);
        assert.deepEqual(await page.evaluate(() => window.lastProbe), {
          workspaceId: 'a',
          selection: { provider: 'other', model: 'pro', reasoningEffort: 'high' },
        });
        await reply.scrollIntoViewIfNeeded();
        await page.screenshot({
          path: `.cache/ui/settings-test-${dark ? 'dark' : 'light'}-${width}.png`,
        });
        await form.getByRole('button', { name: '测试', exact: true }).click();
        const diagnostic = form.getByRole('alert').locator('pre');
        const diagnosticToggle = form.getByRole('alert').locator('summary');
        await checkDisclosure(diagnosticToggle, false);
        await diagnosticToggle.click();
        await checkDisclosure(diagnosticToggle, true);
        await diagnostic.waitFor();
        assert.match(
          await diagnostic.innerText(),
          /PI_AI_ERROR\s+api API error \(404\).*bad_response_status_code/,
        );
        assert.equal(await reply.count(), 0);
        await diagnostic.scrollIntoViewIfNeeded();
        assert.ok(await diagnostic.evaluate((el) => el.scrollWidth <= el.clientWidth));
        await page.screenshot({
          path: `.cache/ui/settings-error-${dark ? 'dark' : 'light'}-${width}.png`,
        });
        await agentModel.click();
        await page.getByRole('option', { name: /Standard · DSH/ }).click();
        assert.equal(await diagnostic.count(), 0);
        assert.equal(await reply.count(), 0);
        assert.ok(await effort.isDisabled());
        assert.equal(await effort.getAttribute('data-value'), '');
        const backend = form.getByRole('button', { name: '委托后端', exact: true });
        const runBackend = form.getByRole('button', { name: '测试后端', exact: true });
        assert.ok(await runBackend.isDisabled());
        await backend.focus();
        await page.keyboard.press('ArrowDown');
        assert.ok(await page.getByRole('option', { name: /Claude Code · 未注册/ }).isDisabled());
        assert.ok(await page.getByRole('option', { name: /ACP · 不兼容/ }).isDisabled());
        await page.keyboard.press('End');
        await page.keyboard.press('Enter');
        assert.equal(await backend.getAttribute('data-value'), 'codex');
        assert.equal(await page.evaluate(() => 'lastDelegation' in window), false);
        await runBackend.click();
        await form.getByText('EXTERNAL_OK', { exact: true }).waitFor();
        await form.getByText(/上次调用成功，但回复与预期/).waitFor();
        await form.getByText(/本次不传入.*agentOptions/).waitFor();
        assert.deepEqual(await page.evaluate(() => window.lastDelegation), {
          workspaceId: 'a',
          provider: 'codex',
        });
        assert.ok(
          await form.getByRole('tabpanel').evaluate((el) => el.scrollWidth <= el.clientWidth),
        );
        await page.screenshot({
          path: `.cache/ui/settings-delegation-${dark ? 'dark' : 'light'}-${width}.png`,
        });
        await runBackend.click();
        const backendError = form.getByRole('alert');
        await backendError.getByText(/后端启动失败/).waitFor();
        assert.equal(await form.getByText('EXTERNAL_OK', { exact: true }).count(), 0);
        await backendError.locator('summary').click();
        const details = backendError.locator('pre');
        await details.waitFor();
        assert.match(await details.innerText(), /Backend is not signed in/);
        assert.ok(await details.evaluate((el) => el.scrollWidth <= el.clientWidth));
        await backendError.getByRole('button', { name: '复制测试结果' }).waitFor();
        await path.fill('documentation');
        assert.equal(
          await page.getByRole('button', { name: '文件', exact: true }).isDisabled(),
          true,
        );
        await form.getByRole('button', { name: '关闭', exact: true }).click();
        const confirmation = page.getByRole('dialog', { name: '放弃设置修改' });
        await confirmation.waitFor();
        await confirmation.getByRole('button', { name: '取消', exact: true }).click();
        assert.equal(await path.inputValue(), 'documentation');
        await form.getByRole('button', { name: '保存', exact: true }).click();
        const pathConfirmation = page.getByRole('dialog', { name: '确认修改项目路径' });
        await pathConfirmation.getByText('docs → documentation').waitFor();
        await pathConfirmation.getByRole('button', { name: '确认修改' }).click();
        await form.getByRole('button', { name: '保存', exact: true }).waitFor();
        await page.setViewportSize({ width, height: 320 });
        const startupHelp = page.getByRole('button', { name: '启动超时（毫秒）说明', exact: true });
        await startupHelp.focus();
        await tooltip.waitFor();
        await page.waitForFunction(() => {
          const tip = document.querySelector('[role="tooltip"]');
          const input = document.querySelector('input[max="30000"]');
          if (!tip || !input) return false;
          const a = tip.getBoundingClientRect(),
            b = input.getBoundingClientRect();
          return a.bottom <= b.top || a.top >= b.bottom;
        });
        const smallTip = await tooltip.boundingBox();
        const startupBounds = await page
          .getByLabel('启动超时（毫秒）', { exact: true })
          .boundingBox();
        assert.ok(smallTip.y >= 8 && smallTip.y + smallTip.height <= 312);
        assert.ok(
          smallTip.y + smallTip.height <= startupBounds.y ||
            smallTip.y >= startupBounds.y + startupBounds.height,
        );
        const smallStatus = await statusBar.boundingBox();
        const smallFooter = await footer.boundingBox();
        assert.equal(smallStatus.y + smallStatus.height, 320);
        assert.ok(smallFooter.y + smallFooter.height <= smallStatus.y);
        await page.keyboard.press('Escape');
        await page.setViewportSize({ width, height: 760 });
        await form.getByRole('button', { name: '关闭', exact: true }).click();
        await form.waitFor({ state: 'detached' });
        assert.deepEqual(
          await statusBar.boundingBox(),
          statusBox,
          'Closing settings preserves status',
        );
        assert.deepEqual(failures, []);
        await page.close();
        console.log(
          `settings ${dark ? 'dark' : 'light'} ${width}: controls, scope locks and footer passed`,
        );
      }
    }
    for (const environment of ['normal', 'large', 'fallback']) {
      const page = await browser.newPage({ viewport: { width: 1024, height: 760 } });
      await page.setContent(`<style>${theme}
      html,body,#app{margin:0;height:100%;font:${environment === 'normal' ? '13px/20px system-ui' : '700 22px/34px serif'}}
      ${environment === 'fallback' ? ':root,body,#app{--dsw-font-family:initial}' : ''}
      </style><body><div id="app"></div></body>`);
      await page.addScriptTag({ content: result.outputFiles[0].text });
      const checkFont = async (locator, size = '13px', weight = '400') => {
        const style = await locator.evaluate((el) => {
          const s = getComputedStyle(el);
          return {
            size: s.fontSize,
            line: s.lineHeight,
            weight: s.fontWeight,
            family: s.fontFamily,
          };
        });
        assert.equal(style.size, size, `${environment}: font size`);
        assert.equal(style.line, size === '16px' ? '24px' : '20px');
        assert.equal(style.weight, weight);
        assert.notEqual(style.family, 'serif');
      };
      await page.getByRole('button', { name: '文档目录', exact: true }).click();
      let dialog = page.getByRole('dialog');
      await checkFont(dialog.getByRole('textbox'));
      await checkFont(dialog.getByRole('heading'), '16px', '600');
      const firstRow = dialog.locator('[data-option-value]').first();
      await checkFont(
        firstRow,
        '13px',
        (await firstRow.getAttribute('aria-pressed')) === 'true' ? '600' : '500',
      );
      await checkFont(dialog.locator('footer button'), '14px', '500');
      await dialog.locator('[data-option-value]').first().click();
      await page.getByRole('button', { name: '筛选', exact: true }).click();
      await checkFont(page.getByRole('button', { name: '筛选', exact: true }), '12px', '500');
      const trigger = page.locator('button[aria-haspopup="listbox"]').first();
      await checkFont(trigger);
      await trigger.click();
      const firstChoice = page.getByRole('option').first();
      await checkFont(
        firstChoice,
        '13px',
        (await firstChoice.getAttribute('aria-selected')) === 'true' ? '600' : '400',
      );
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: '工作区', exact: true }).click();
      await page.locator('[data-devdoc-tip="修改项目路径"]').click();
      dialog = page.getByRole('dialog');
      await checkFont(dialog.getByRole('textbox'));
      await checkFont(dialog.locator('footer button').last(), '14px', '500');
      await page.close();
      console.log(`typography ${environment}: panel, controls and Portal computed styles passed`);
    }
    for (const state of ['empty', 'error', 'long', 'english']) {
      const page = await browser.newPage({ viewport: { width: 1024, height: 760 } });
      await page.route('http://devdoc.test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<style>${theme}html,body,#app{margin:0;height:100%;font:18px/28px serif}</style><body data-ds-dark-theme><div id="app"></div></body>`,
        }),
      );
      await page.goto(
        `http://devdoc.test/?state=${state}&lang=${state === 'english' ? 'en' : 'zh'}`,
      );
      await page.addScriptTag({ content: result.outputFiles[0].text });
      await page
        .getByRole('button', {
          name: state === 'english' ? 'Document directory' : '文档目录',
          exact: true,
        })
        .click();
      await page.locator('[data-option-value]').first().click();
      if (state === 'english') {
        const filters = page.getByRole('button', { name: 'Filters', exact: true });
        await filters.click();
        const sort = page.getByRole('group', { name: 'Sort' });
        const filterBox = await filters.boundingBox();
        const popup = await page
          .locator('[id="' + (await filters.getAttribute('aria-controls')) + '"]')
          .boundingBox();
        assert.ok(popup && popup.y >= filterBox.y + filterBox.height);
        const boxes = await sort
          .locator('button')
          .evaluateAll((elements) => elements.map((el) => el.getBoundingClientRect().right));
        const sidebar = await page.getByRole('complementary', { name: 'Files' }).boundingBox();
        assert.ok(boxes.every((right) => right <= sidebar.x + sidebar.width));
      }
      if (state === 'error') {
        await page.getByRole('alert').waitFor();
      }
      if (state === 'empty') {
        const title = page.getByRole('heading', { name: '暂无文件' });
        await title.waitFor();
        const titleBox = await title.boundingBox();
        const bodyBox = await page.getByRole('region', { name: '文件预览' }).boundingBox();
        assert.ok(Math.abs(titleBox.x + titleBox.width / 2 - bodyBox.x - bodyBox.width / 2) < 1);
      }
      if (state === 'long') {
        const picker = page.getByRole('button', { name: '文档目录', exact: true });
        const box = await picker.boundingBox();
        assert.ok(box.width <= 280);
        assert.equal((await picker.getAttribute('data-devdoc-tip')).length, 180);
      }
      await page.screenshot({ path: `.cache/ui/${state}-dark-1024.png` });
      await page.close();
      console.log(`${state}: reference state passed`);
    }
    for (const environment of ['normal', 'large', 'fallback']) {
      const page = await browser.newPage({ viewport: { width: 600, height: 760 } });
      const failures = [];
      page.on('pageerror', (error) => failures.push(error.message));
      await page.route('http://devdoc.test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<style>${theme}html,body{margin:0;font:${environment === 'normal' ? '13px/20px system-ui' : '700 22px/34px serif'}}
        :root{--dsh-frame-overlay-top:36px}${environment === 'fallback' ? ':root,body{--dsw-font-family:initial}' : ''}
        #app{position:absolute;left:10px;top:500px}</style><body><div id="app"></div></body>`,
        }),
      );
      await page.goto('http://devdoc.test/?state=trigger');
      await page.addScriptTag({ content: result.outputFiles[0].text });
      const trigger = page.getByRole('button', { name: 'DevDoc' });
      await trigger.focus();
      const tooltip = page.getByRole('tooltip');
      await tooltip.locator('dl > div').last().waitFor();
      const assertBounds = async () => {
        await page.waitForFunction(() => {
          const panel = document.querySelector('[role="tooltip"]');
          if (!panel) return false;
          const box = panel.getBoundingClientRect();
          return (
            box.left >= 8 &&
            box.top >= 36 &&
            box.right <= innerWidth - 8 &&
            box.bottom <= innerHeight - 8
          );
        });
      };
      await assertBounds();
      const typography = await tooltip.evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          family: style.fontFamily,
          weight: style.fontWeight,
          size: style.fontSize,
          line: style.lineHeight,
        };
      });
      assert.notEqual(typography.family, 'serif');
      assert.equal(typography.weight, '400');
      assert.equal(typography.size, '12px');
      assert.equal(typography.line, '18px');
      assert.ok((await tooltip.boundingBox()).width <= 320);
      assert.equal(await tooltip.evaluate((el) => getComputedStyle(el).borderRadius), '6px');
      await page.setViewportSize({ width: 360, height: 240 });
      await assertBounds();
      await page.setViewportSize({ width: 600, height: 760 });
      await page.waitForFunction(() => {
        const tip = document.querySelector('[role="tooltip"]');
        return (
          tip.style.maxHeight === '314px' &&
          tip.getBoundingClientRect().bottom <=
            document.getElementById('app').getBoundingClientRect().top
        );
      });
      // Move the anchor where both sides can fit the full height.
      await page.evaluate(() => {
        document.getElementById('app').style.top = '360px';
        window.dispatchEvent(new Event('scroll'));
      });
      await page.waitForFunction(
        () =>
          document.querySelector('[role="tooltip"]').getBoundingClientRect().top >=
          document.getElementById('app').getBoundingClientRect().bottom,
      );
      await assertBounds();
      await page.keyboard.press('Escape');
      assert.equal(await tooltip.count(), 0);
      assert.deepEqual(failures, []);
      await page.close();
      console.log(`sidebar ${environment}: Portal typography, resize, frame and scroll passed`);
    }

    async function ovPage(state, width = 1024, dark = true, lang = 'zh') {
      const page = await browser.newPage({ viewport: { width, height: 760 } });
      const failures = [];
      page.on('pageerror', (error) => failures.push(error.message));
      await page.route('http://devdoc.test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body:
            '<style>' +
            theme +
            'html,body,#app{margin:0;height:100%;font:700 22px/34px serif}</style><body ' +
            (dark ? 'data-ds-dark-theme' : '') +
            '><div id="app"></div></body>',
        }),
      );
      await page.goto('http://devdoc.test/?state=' + state + '&lang=' + lang);
      await page.addScriptTag({ content: result.outputFiles[0].text });
      const words = await page.evaluate(() => window.ovWords);
      await page.getByRole('button', { name: words.settings, exact: true }).click();
      await page.getByRole('tab', { name: 'OpenViking', exact: true }).click();
      const form = page.getByRole('form', { name: words.ovSettings, exact: true });
      const settled = () =>
        page.waitForFunction(() => document.querySelector('form[aria-busy="false"]'));
      await settled();
      const button = (key) => form.getByRole('button', { name: words[key], exact: true });
      const label = (key) =>
        form.locator('input').and(form.getByLabel(words[key], { exact: true }));
      return {
        page,
        failures,
        form,
        words,
        settled,
        button,
        label,
        footer: form.locator('[data-action-bar="page"]'),
      };
    }

    // Keep optional APIs and the existing connection/import workflow covered.
    for (const dark of [true, false]) {
      for (const width of [1024, 360]) {
        const { page, failures, form, words, button, label, settled } = await ovPage(
          'normal',
          width,
          dark,
        );
        assert.equal(await button('ovDoctor').isDisabled(), true);
        await button('ovManagement').click();
        await page.getByRole('option', { name: words.ovRemote, exact: true }).click();
        await label('ovBaseUrl').fill('http://127.0.0.1:1934');
        assert.equal(
          await form.getByRole('tab', { name: words.basic, exact: true }).isDisabled(),
          false,
        );
        await button('ovSaveConfig').click();
        await settled();
        await button('close').click();
        await page.getByRole('button', { name: words.directory, exact: true }).click();
        await page.getByRole('button', { name: 'technical-solutions', exact: true }).click();
        await page.locator('[data-devdoc-tip="requirement.md"]').click();
        await page.getByRole('button', { name: '更多文档操作' }).click();
        await page.getByRole('button', { name: words.ovImport, exact: true }).click();
        await page
          .getByRole('dialog')
          .getByRole('button', { name: words.ovImport, exact: true })
          .click();
        await page
          .getByRole('dialog')
          .getByText(words.ovState_succeeded, { exact: true })
          .waitFor();
        await page.getByRole('button', { name: words.ovReimport, exact: true }).waitFor();
        await page.getByRole('button', { name: words.ovImportDetails, exact: true }).focus();
        const tooltip = page.getByRole('tooltip');
        await tooltip.waitFor();
        assert.match(await tooltip.textContent(), /viking:\/\/resources\/test\/original.md/);
        await page.keyboard.press('Escape');
        const remoteRemove = page.getByRole('button', { name: words.ovRemove, exact: true });
        await remoteRemove.click();
        let confirm = page.getByRole('dialog', { name: words.ovRemoveTitle, exact: true });
        await confirm.waitFor();
        assert.equal(await page.locator('dialog[open]').count(), 1);
        assert.ok((await confirm.textContent()).includes('requirement.md'));
        assert.ok((await confirm.textContent()).includes('viking://resources/test/content.md'));
        await confirm.getByRole('button', { name: words.cancel, exact: true }).click();
        assert.ok(!(await page.evaluate(() => window.ovControls.calls)).includes('remove'));
        await remoteRemove.click();
        await page.evaluate(() => {
          window.ovControls.setServerModel('alternate', 'another-service');
        });
        await confirm.getByRole('button', { name: words.ovRemove, exact: true }).click();
        await confirm.getByRole('alert').waitFor();
        assert.equal(await confirm.getByRole('alert').textContent(), words.OV_TARGET_CHANGED);
        await confirm.getByRole('button', { name: words.cancel, exact: true }).click();
        await page.evaluate(() => {
          window.ovControls.setServerModel('original', 'saved');
        });
        await remoteRemove.click();
        await page.evaluate(() => {
          window.ovControls.failRemove = true;
        });
        await confirm.getByRole('button', { name: words.ovRemove, exact: true }).click();
        await confirm.getByRole('alert').waitFor();
        assert.equal(await confirm.isVisible(), true);
        await page.screenshot({
          path: `.cache/ui/ov-remove-${width}-${dark ? 'dark' : 'light'}.png`,
        });
        const bounds = await confirm.boundingBox();
        assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
        await page.evaluate(() => {
          window.ovControls.failRemove = false;
          window.ovControls.hold = 'remove';
        });
        await confirm.getByRole('button', { name: words.ovRemove, exact: true }).click();
        assert.equal(
          await confirm.getByRole('button', { name: words.cancel, exact: true }).isDisabled(),
          true,
        );
        await page.evaluate(() => {
          window.ovControls.hold = '';
          window.ovControls.release();
        });
        await confirm.waitFor({ state: 'detached' });
        await page.getByRole('button', { name: words.ovImport, exact: true }).waitFor();
        assert.equal(await remoteRemove.count(), 0);
        await page.evaluate(() => {
          window.ovControls.failIndexing = true;
        });
        await page.getByRole('button', { name: words.ovImport, exact: true }).click();
        await page.getByRole('button', { name: words.ovRetry, exact: true }).waitFor();
        await remoteRemove.click();
        confirm = page.getByRole('dialog', { name: words.ovRemoveTitle, exact: true });
        await confirm.getByRole('button', { name: words.ovRemove, exact: true }).click();
        await confirm.waitFor({ state: 'detached' });
        await page.getByRole('button', { name: words.ovImport, exact: true }).waitFor();
        assert.deepEqual(failures, []);
        await page.close();
        console.log(
          'OpenViking legacy ' +
            width +
            'px: optional APIs, checks, navigation locks and imports passed',
        );
      }
    }

    // Reference: req-hub OpenVikingConnectionCenter + SettingsForm/OpenViking CSS.
    // The main form has only reference fields. DevDoc-only configuration is collapsed.
    for (const [dark, width, lang] of [
      [true, 1024, 'zh'],
      [false, 1024, 'zh'],
      [true, 360, 'zh'],
      [false, 360, 'zh'],
      [false, 600, 'en'],
    ]) {
      const { page, failures, form, words, button, label, settled, footer } = await ovPage(
        'ov-managed',
        width,
        dark,
        lang,
      );
      assert.equal(await form.locator('details, [data-action-bar="section"]').count(), 0);
      assert.equal(await form.getByRole('checkbox').count(), 0);
      assert.equal(await label('ovBaseUrl').getAttribute('readonly'), '');
      await checkFieldPosition(label('ovBaseUrl'));
      const baseControlWidth = await label('ovBaseUrl').evaluate(
        (el) => el.parentElement.getBoundingClientRect().width,
      );
      const modelControlWidth = await label('ovEmbeddingModel').evaluate(
        (el) => el.parentElement.getBoundingClientRect().width,
      );
      assert.equal(
        await button('ovManagement').evaluate((el) => el.getBoundingClientRect().width),
        baseControlWidth,
        'Management selector fills the same column as the service input',
      );
      assert.equal(
        await button('ovVlmSource').evaluate((el) => el.getBoundingClientRect().width),
        modelControlWidth,
        'Model source selector fills the same column as the model input',
      );

      assert.equal(await label('ovStudioAccount').inputValue(), 'java');
      assert.equal(await label('ovStudioUser').inputValue(), 'java-user');
      await label('ovStudioAccount').fill('team-java');
      await label('ovStudioUser').fill('team-user');
      assert.equal(
        await form
          .locator('output')
          .filter({ hasText: /^vision-preview · Preview provider$/ })
          .count(),
        1,
      );
      assert.equal(
        await form.getByRole('button', { name: /卸载|^安装|Uninstall|^Install/ }).count(),
        0,
      );
      assert.deepEqual(await footer.getByRole('button').allTextContents(), [
        words.ovStart,
        words.ovOpenStudio,
        words.ovDoctor,
        words.ovRefresh,
        words.ovSaveConfig,
      ]);
      assert.equal(
        await footer.locator('span[data-tone]').count(),
        0,
        'Footer state is plain text',
      );
      const header = form
        .getByRole('region', { name: words.ovServiceTitle })
        .locator('h3')
        .locator('..');
      const badge = header.getByRole('status');
      assert.equal(await badge.count(), 1);
      assert.equal(await badge.locator('span').count(), 2);
      assert.ok(
        await badge
          .locator('span')
          .first()
          .evaluate((el) => getComputedStyle(el).backgroundColor === 'rgba(0, 0, 0, 0)'),
      );
      assert.equal(
        await header.locator('h3').evaluate((el) => getComputedStyle(el).fontSize),
        '14px',
      );
      if (width === 1024) {
        const heading = await header.locator('h3').boundingBox();
        const badges = await badge.boundingBox();
        assert.ok(Math.abs(heading.y - badges.y) < 6, 'Version and status share the title row');
        const numberWidth = await label('ovPort').evaluate(
          (el) => el.parentElement.getBoundingClientRect().width,
        );
        assert.equal(numberWidth, 120);
        const inputWidth = await label('ovEmbeddingModel').evaluate(
          (el) => el.parentElement.getBoundingClientRect().width,
        );
        const rowRight = await label('ovEmbeddingModel').evaluate(
          (el) => el.closest('div').parentElement.parentElement.getBoundingClientRect().right,
        );
        assert.ok(inputWidth > 320, 'Text input fills the reference right column');
        assert.ok(rowRight <= width);
      }
      await label('ovPort').fill('1940');
      assert.equal(await label('ovBaseUrl').inputValue(), 'http://127.0.0.1:1940');
      assert.equal(await button('ovStart').isDisabled(), true);
      await label('ovEmbeddingModel').fill('embedding-draft');
      const keyAction = (word) =>
        form.getByRole('button', {
          name: words[word].replace('{field}', words.ovEmbeddingKey),
          exact: true,
        });
      await keyAction('ovClearKey').click();
      assert.equal(await label('ovEmbeddingKey').isDisabled(), true);
      assert.equal(await label('ovEmbeddingKey').getAttribute('placeholder'), words.ovPendingClear);
      await reviewShot(page, 'clear-key');
      await keyAction('ovRestoreKey').click();
      await label('ovEmbeddingKey').fill('preview-new-secret');
      assert.equal(await keyAction('ovClearKey').isDisabled(), true);
      const reads = await page.evaluate(
        () => window.ovControls.calls.filter((x) => x === 'settings').length,
      );
      await page.evaluate(() =>
        window.ovControls.setServerModel('external-change', 'external-revision'),
      );
      await button('ovRefresh').click();
      const discardRefresh = page.getByRole('dialog', { name: words.discardSettings, exact: true });
      await discardRefresh.getByRole('button', { name: words.cancel, exact: true }).click();
      await settled();
      assert.equal(await label('ovEmbeddingModel').inputValue(), 'embedding-draft');
      assert.equal(await label('ovEmbeddingKey').inputValue(), 'preview-new-secret');
      assert.equal(
        await page.evaluate(() => window.ovControls.calls.filter((x) => x === 'settings').length),
        reads,
      );
      await button('ovRefresh').click();
      await discardRefresh.getByRole('button', { name: words.discardChanges, exact: true }).click();
      await settled();
      assert.equal(await label('ovEmbeddingModel').inputValue(), 'external-change');
      assert.equal(await label('ovEmbeddingKey').inputValue(), '');
      assert.equal(
        await page.evaluate(() => window.ovControls.calls.filter((x) => x === 'settings').length),
        reads + 1,
      );
      assert.equal(
        await page.evaluate(() => window.ovControls.lastChecked.management.embedding.model),
        'external-change',
      );
      await label('ovEmbeddingModel').fill('embedding-draft');
      await label('ovEmbeddingKey').fill('preview-new-secret');
      await button('ovVlmSource').click();
      await page.getByRole('option', { name: words.ovVlmCustom, exact: true }).click();
      await label('ovVlmModel').fill('custom-vision');
      await label('ovVlmBase').fill('https://vision.example/v1');
      await label('ovVlmKey').fill('preview-vlm-secret');
      await button('ovDoctor').click();
      const dialog = page.getByRole('dialog', { name: words.ovDoctorResults, exact: true });
      await dialog.waitFor();
      await reviewShot(page, 'health');
      assert.match(await dialog.textContent(), /external-change/);
      assert.ok((await dialog.textContent()).includes(words.savedConfigScope));
      assert.ok(!(await dialog.textContent()).includes('custom-vision'));
      await dialog.getByRole('button', { name: words.retryChecks }).first().click();
      await page.waitForFunction(
        () => window.ovControls.calls.filter((name) => name === 'doctor').length >= 2,
      );
      await dialog.waitFor();
      assert.ok((await dialog.textContent()).includes(words.OV_GENERAL_MODEL_UNAVAILABLE));
      await page.keyboard.press('Escape');
      await page.evaluate(() => {
        window.ovControls.failSave = true;
      });
      await button('ovSaveConfig').click();
      await form.getByRole('alert').waitFor();
      await button('configKeep').click();
      assert.equal(await button('ovSaveConfig').isDisabled(), true);
      assert.equal(await label('ovEmbeddingModel').inputValue(), 'embedding-draft');
      await button('configReload').click();
      await page
        .getByRole('dialog')
        .getByRole('button', { name: words.configReload, exact: true })
        .click();
      await settled();
      assert.equal(await label('ovEmbeddingKey').inputValue(), '');
      assert.equal(await label('ovEmbeddingModel').inputValue(), 'external-change');
      assert.equal(await label('ovVlmKey').count(), 0);
      await label('ovEmbeddingModel').fill('partial-model');
      await label('ovEmbeddingKey').fill('preview-new-secret');
      await page.evaluate(() => {
        window.ovControls.failSave = false;
        window.ovControls.partialSave = true;
      });
      await button('ovSaveConfig').click();
      await form.getByRole('alert').filter({ hasText: words.OV_CONFIGURATION_PARTIAL }).waitFor();
      assert.equal(await form.getByText(words.ovServiceReady, { exact: true }).count(), 0);
      assert.equal(await label('ovEmbeddingModel').inputValue(), 'partial-model');
      assert.equal(await label('ovEmbeddingKey').inputValue(), '');
      await label('ovStudioAccount').fill('team-java');
      await label('ovStudioUser').fill('team-user');
      await label('ovPort').fill('1940');
      await label('ovEmbeddingKey').fill('preview-new-secret');
      await button('ovVlmSource').click();
      await page.getByRole('option', { name: words.ovVlmCustom, exact: true }).click();
      await label('ovVlmModel').fill('custom-vision');
      await label('ovVlmBase').fill('https://vision.example/v1');
      await label('ovVlmKey').fill('preview-vlm-secret');
      await page.evaluate(() => (window.ovControls.partialSave = false));
      await button('ovSaveConfig').click();
      await settled();
      assert.equal(
        await page.evaluate(() => window.ovControls.lastSaveRevision),
        'partial-revision',
      );
      assert.equal(await label('ovEmbeddingKey').inputValue(), '');
      const saved = await page.evaluate(() => window.ovControls.lastDraft);
      assert.equal(saved.account, 'team-java');
      assert.equal(saved.user, 'team-user');
      assert.equal(saved.management.port, 1940);
      assert.equal(saved.management.embeddingApiKey, 'preview-new-secret');
      assert.equal(saved.management.vlmApiKey, 'preview-vlm-secret');
      // Clean refresh reads the new snapshot and probes exactly that saved config.
      await page.evaluate(() =>
        window.ovControls.setServerModel('fresh-existing-model', 'fresh-revision'),
      );
      await page.evaluate(() => window.ovControls.setServerVision('fresh-vision'));
      assert.equal(await button('ovRefresh').textContent(), lang === 'zh' ? '刷新' : 'Refresh');
      await button('ovRefresh').click();
      await settled();
      assert.equal(await label('ovEmbeddingModel').inputValue(), 'fresh-existing-model');
      assert.equal(await label('ovVlmModel').inputValue(), 'fresh-vision');
      assert.equal(await label('ovDimension').inputValue(), '');
      assert.equal(
        await page.evaluate(() => window.ovControls.lastChecked.management.embedding.model),
        'fresh-existing-model',
      );
      assert.equal(await button('ovSaveConfig').isDisabled(), true);
      await keyAction('ovClearKey').click();
      await label('ovStudioUser').fill('changed-user');
      await button('ovSaveConfig').click();
      await settled();
      assert.equal(await page.evaluate(() => window.ovControls.lastSaveRevision), 'fresh-revision');
      assert.equal(
        await page.evaluate(() => window.ovControls.lastDraft.management.clearEmbeddingApiKey),
        true,
      );
      assert.equal(await keyAction('ovClearKey').count(), 0);
      await page.evaluate(() => {
        window.ovControls.hold = 'start';
      });
      await button('ovStart').evaluate((el) => {
        el.click();
        el.click();
      });
      await page.waitForFunction(() => window.ovControls.calls.includes('start'));
      assert.equal(
        await page.evaluate(() => window.ovControls.calls.filter((x) => x === 'start').length),
        1,
      );
      await button('ovStop').click();
      await settled();
      assert.equal(await page.evaluate(() => window.ovControls.aborted.includes('start')), true);
      await page.evaluate(() => {
        window.ovControls.hold = '';
        window.open = (...args) => {
          window.studioOpen = args;
          return null;
        };
      });
      await button('ovStart').click();
      await settled();
      await footer.getByText(words.ovServiceReady, { exact: true }).waitFor();
      await button('ovOpenStudio').click();
      assert.deepEqual(await page.evaluate(() => window.studioOpen), [
        'http://127.0.0.1:1940/studio/',
        '_blank',
        'noopener,noreferrer',
      ]);
      await button('ovStop').click();
      await settled();
      await button('ovVlmSource').click();
      await page.getByRole('option', { name: words.ovVlmGeneral, exact: true }).click();
      assert.equal(await button('ovSaveConfig').isDisabled(), true);
      await button('ovCurrentGeneralModel').click();
      await page
        .getByRole('option', { name: 'vision-preview · Preview provider', exact: true })
        .click();
      await button('ovSaveConfig').click();
      await settled();
      assert.equal(
        await page.evaluate(() => window.ovControls.lastDraft.management.vlm.providerId),
        'preview',
      );
      const savedNotice = page.locator('[data-notification-tone="success"]');
      const savedBox = await savedNotice.boundingBox();
      const actionsBox = await footer.boundingBox();
      assert.ok(savedBox && actionsBox && savedBox.y + savedBox.height <= actionsBox.y);
      assert.equal(savedBox.y, 24);
      assert.ok(Math.abs(savedBox.x + savedBox.width / 2 - width / 2) <= 1);
      for (const input of await form.locator('input:not([type="checkbox"]):visible').all()) {
        const box = await input.boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= width);
        assert.equal(await input.evaluate((el) => getComputedStyle(el).fontSize), '13px');
      }
      await page.setViewportSize({ width, height: 340 });
      const footerBox = await footer.boundingBox();
      const statusBox = await page
        .locator('footer[aria-label="' + words.workspaceStatus + '"]')
        .boundingBox();
      assert.ok(footerBox.y >= 0 && footerBox.y + footerBox.height <= statusBox.y + 1);
      assert.ok(statusBox.y + statusBox.height <= 340);
      await page.setViewportSize({ width, height: 760 });
      await page.screenshot({
        path: '.cache/ui/openviking-reference-models-' + lang + '-' + dark + '-' + width + '.png',
      });
      await form.getByRole('tabpanel').evaluate((el) => {
        el.scrollTop = 0;
      });
      await page.screenshot({
        path: '.cache/ui/openviking-reference-top-' + lang + '-' + dark + '-' + width + '.png',
      });
      await page.evaluate(() => {
        window.ovControls.hold = 'doctor';
      });
      await button('ovDoctor').click();
      await page.waitForFunction(() => window.ovControls.calls.at(-1) === 'doctor');
      if (lang === 'zh') {
        await page.evaluate(() => {
          window.ovControls.setServerModel('changed-during-check', 'drift');
          window.ovControls.release();
        });
        await form.getByRole('alert').filter({ hasText: words.checkStale }).waitFor();
        assert.equal(await dialog.count(), 0);
        await button('configReload').click();
        await settled();
        await button('ovDoctor').click();
        await page.waitForFunction(() => window.ovControls.calls.at(-1) === 'doctor');
      }
      await page.evaluate(() => window.unmountPreview());
      assert.equal(await page.evaluate(() => window.ovControls.aborted.includes('doctor')), true);
      assert.equal(await page.getByRole('dialog').count(), 0);
      assert.deepEqual(failures, []);
      await page.close();
      console.log(
        'OpenViking reference ' +
          lang +
          ' ' +
          width +
          'px: fields, widths, header/footer, secrets, refresh and runtime passed',
      );
    }

    for (const state of [
      'ov-new',
      'ov-remote',
      'ov-legacy-remote',
      'ov-no-models',
      'ov-missing',
      'ov-remote-failed',
      'ov-remote-pending',
    ]) {
      const { page, form, words, button, label, footer } = await ovPage(state, 600);
      if (state === 'ov-new') {
        assert.equal(await label('ovDimension').inputValue(), '');
        assert.equal(await label('ovEmbeddingModel').inputValue(), '');
        assert.equal(await button('ovVlmSource').getAttribute('data-value'), '');
        assert.equal(
          await form
            .locator('output')
            .filter({ hasText: /vision-preview/ })
            .count(),
          0,
        );
        assert.equal(await label('ovPort').inputValue(), '1933');
        assert.equal(await page.evaluate(() => window.ovControls.calls.includes('check')), false);
        assert.equal(await button('ovStart').isDisabled(), true);
      } else if (state.startsWith('ov-remote') || state === 'ov-legacy-remote') {
        assert.equal(await label('ovBaseUrl').isEditable(), true);
        assert.equal(await button('ovStart').count(), 0);
        assert.equal(await form.getByRole('region', { name: words.ovEmbeddingTitle }).count(), 1);
        assert.equal(await form.getByRole('region', { name: words.ovVlmTitle }).count(), 1);
        const status =
          state === 'ov-remote-failed'
            ? words.ovRuntimeFailed
            : state === 'ov-remote-pending'
              ? words.ovNotReady
              : words.ovServiceReady;
        await footer.getByText(status, { exact: true }).waitFor();
        assert.equal(await form.getByText(words.ovNotInstalled, { exact: true }).count(), 0);
        assert.equal(
          await button('ovOpenStudio').isEnabled(),
          state === 'ov-remote' || state === 'ov-legacy-remote',
        );
        if (state === 'ov-remote') {
          assert.equal(await label('ovEmbeddingModel').inputValue(), 'embed-preview');
          assert.equal(
            await page.evaluate(() => window.ovControls.calls.includes('doctor')),
            false,
          );
          assert.equal(await button('ovSaveConfig').isDisabled(), true);
          await label('ovEmbeddingModel').fill('remote-embed-preview');
          assert.equal(await button('ovSaveConfig').isEnabled(), true);
          await button('ovSaveConfig').click();
          await page.waitForFunction(() => document.querySelector('form[aria-busy="false"]'));
          assert.equal(
            await page.evaluate(() => window.ovControls.lastDraft.management.mode),
            'remote',
          );
        }
      } else if (state === 'ov-no-models') {
        await form.getByText('vision-preview · preview', { exact: true }).waitFor();
        await form.getByText(words.ovModelMissing, { exact: true }).waitFor();
        assert.equal(await button('ovSaveConfig').isDisabled(), true);
        await label('ovEmbeddingModel').fill('updated-embed-preview');
        await button('ovSaveConfig').click();
        assert.equal(
          await page.evaluate(() => window.ovControls.lastDraft.management.vlm.model),
          'vision-preview',
        );
      } else {
        await footer.getByText(words.ovNotInstalled, { exact: true }).waitFor();
        assert.equal(await form.getByText(/^已安装 OpenViking /).count(), 0);
      }
      await page.close();
      console.log('OpenViking ' + state + ': existing models and status isolation passed');
    }

    for (const outcome of ['running', 'failed', 'unmount-timer', 'unmount-request']) {
      const { page, failures, form, words, button, label, footer } = await ovPage('ov-poll', 600);
      await page.clock.install();
      await page.clock.pauseAt(new Date(Date.now() + 1000));
      await button('ovStart').click();
      await page.waitForFunction(() => document.querySelector('form[aria-busy="false"]'));
      await footer.getByText(words.ovRuntimeStarting, { exact: true }).waitFor();
      assert.equal(
        await form.getByRole('tab', { name: words.basic, exact: true }).isEnabled(),
        true,
      );
      assert.equal(await button('ovStop').isEnabled(), true);
      const initialReads = await page.evaluate(
        () => window.ovControls.calls.filter((x) => x === 'runtime').length,
      );
      if (outcome === 'unmount-timer') {
        await page.evaluate(() => window.unmountPreview());
        await page.clock.runFor(5000);
        assert.equal(
          await page.evaluate(() => window.ovControls.calls.filter((x) => x === 'runtime').length),
          initialReads,
        );
      } else {
        await page.evaluate(() => {
          window.ovControls.hold = 'runtime';
        });
        await page.clock.runFor(1000);
        await page.waitForFunction(() => window.ovControls.activeRuntimeReads === 1);
        await page.clock.runFor(5000);
        assert.equal(
          await page.evaluate(() => window.ovControls.calls.filter((x) => x === 'runtime').length),
          initialReads + 1,
        );
        if (outcome === 'unmount-request') {
          await page.evaluate(() => window.unmountPreview());
          assert.equal(
            await page.evaluate(() => window.ovControls.aborted.includes('runtime')),
            true,
          );
          await page.evaluate(() => window.ovControls.release());
          await page.clock.runFor(5000);
          assert.equal(
            await page.evaluate(
              () => window.ovControls.calls.filter((x) => x === 'runtime').length,
            ),
            initialReads + 1,
          );
          assert.equal(await form.count(), 0);
        } else {
          await label('ovEmbeddingModel').fill('unsaved-during-start');
          await page.evaluate((value) => {
            window.ovControls.finishStartup = value;
            window.ovControls.hold = '';
            window.ovControls.release();
          }, outcome);
          await footer
            .getByText(outcome === 'running' ? words.ovServiceReady : words.ovRuntimeFailed, {
              exact: true,
            })
            .waitFor();
          const header = form
            .getByRole('region', { name: words.ovServiceTitle })
            .locator('h3')
            .locator('..');
          const state = header.locator(
            'span[data-tone="' + (outcome === 'running' ? 'success' : 'error') + '"]',
          );
          assert.equal(await state.count(), 1);
          assert.equal(
            await state.evaluate(
              (el) => getComputedStyle(el).backgroundColor === 'rgba(0, 0, 0, 0)',
            ),
            outcome === 'running',
          );
          assert.equal(await label('ovEmbeddingModel').inputValue(), 'unsaved-during-start');
          assert.equal(await form.getAttribute('aria-busy'), 'false');
          assert.equal(
            await page.evaluate(() => window.ovControls.lastChecked.management.embedding.model),
            'embed-preview',
          );
          const finalReads = await page.evaluate(
            () => window.ovControls.calls.filter((x) => x === 'runtime').length,
          );
          await page.clock.runFor(5000);
          assert.equal(
            await page.evaluate(
              () => window.ovControls.calls.filter((x) => x === 'runtime').length,
            ),
            finalReads,
          );
        }
      }
      assert.equal(await page.evaluate(() => window.ovControls.maxRuntimeReads), 1);
      assert.deepEqual(failures, []);
      await page.close();
      console.log(
        'OpenViking startup poll ' +
          outcome +
          ': serial queries, saved checks, drafts and cleanup passed',
      );
    }
    const imageSample = JSON.parse(
      await readFile('tests/fixtures/files-contract.json', 'utf8'),
    ).image;
    for (const dark of [true, false]) {
      for (const width of [1024, 360]) {
        const page = await browser.newPage({ viewport: { width, height: 760 } });
        const failures = [];
        page.on('pageerror', (error) => failures.push(error.message));
        await page.route('http://devdoc.test/**', (route) =>
          route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' }),
        );
        await page.goto('http://devdoc.test/?state=images');
        await page.setContent(
          `<style>${theme}html,body,#app{margin:0;height:100%}</style><body ${dark ? 'data-ds-dark-theme' : ''}><div id="app"></div></body>`,
        );
        await page.evaluate(() => {
          window.liveImageUrls = new Set();
          const create = URL.createObjectURL.bind(URL),
            revoke = URL.revokeObjectURL.bind(URL);
          URL.createObjectURL = (value) => {
            const url = create(value);
            window.liveImageUrls.add(url);
            return url;
          };
          URL.revokeObjectURL = (url) => {
            window.liveImageUrls.delete(url);
            revoke(url);
          };
        });
        await page.addScriptTag({ content: result.outputFiles[0].text });
        await page.getByRole('button', { name: '文档目录', exact: true }).click();
        await page.getByRole('button', { name: 'technical-solutions', exact: true }).click();
        await page.locator('[data-devdoc-tip="requirement.md"]').click();
        const editor = page.locator('.ProseMirror');
        await editor.waitFor();
        await editor.locator('p').first().click();
        await page.keyboard.press('End');
        const paste = (selector) => pasteImage(page, selector, imageSample.base64);
        await page.evaluate(() => {
          window.imageControls.hold = true;
        });
        await paste('.ProseMirror');
        await page.getByRole('button', { name: '正在导入图片…', exact: true }).waitFor();
        assert.equal(
          await page.getByRole('button', { name: '源码', exact: true }).isDisabled(),
          true,
        );
        // Typing elsewhere must not relocate the insertion to the latest selection.
        await page.keyboard.press('Control+Home');
        await page.keyboard.type('before-image ');
        await page.evaluate(() => {
          window.imageControls.hold = false;
          window.imageControls.release();
        });
        await page.waitForFunction(
          () => document.querySelector('.ProseMirror img')?.naturalWidth === 1,
        );
        assert.equal(await page.evaluate(() => window.pastedImage), undefined);
        const saveImage = page.getByRole('button', { name: '保存', exact: true });
        await page.waitForFunction(() =>
          [...document.querySelectorAll('button')].some(
            (button) => button.textContent.trim() === '保存' && !button.disabled,
          ),
        );
        // Save a new edit before the delayed Markdown listener has published it.
        await editor.press('Control+Home');
        await page.keyboard.insertText('last-edit ');
        await saveImage.click();
        await page.waitForFunction(() => !!window.lastSavedCode);
        const saved = await page.evaluate(() => window.lastSavedCode.text);
        assert.ok(saved.includes('last-edit'));
        assert.ok(saved.includes('before-image'));
        assert.match(saved, /!\[\]\(assets\/images\/[a-f0-9]{64}\.png\)/);
        assert.ok(!saved.includes('data:image'));
        await page.getByRole('button', { name: '源码', exact: true }).click();
        const sourceEditor = page.getByRole('textbox', { name: '文档内容', exact: true });
        await sourceEditor.click();
        await page.keyboard.press('Control+End');
        await paste('.cm-content');
        await page.waitForFunction(() =>
          window.previewEditor(document.querySelector('.cm-content')).includes('devdoc-draft/'),
        );
        await page.getByRole('button', { name: '保存', exact: true }).click();
        await page.waitForFunction(
          () => window.lastSavedCode.text.match(/assets\/images\//g)?.length === 2,
        );
        const sourceSaved = await page.evaluate(() => window.lastSavedCode.text);
        await page.evaluate(() => {
          window.imageControls.fail = true;
        });
        await paste('.cm-content');
        await page.getByRole('alert').filter({ hasText: '请粘贴 PNG' }).waitFor();
        await reviewShot(page, 'paste-error');
        assert.equal(await editorValue(sourceEditor), sourceSaved);
        await page.evaluate(() => {
          window.imageControls.fail = false;
        });
        await page.getByRole('button', { name: '富文本', exact: true }).click();
        await page.waitForFunction(
          () =>
            [...document.querySelectorAll('.ProseMirror img')].filter(
              (img) => img.naturalWidth === 1,
            ).length === 2,
        );
        await page.screenshot({
          path: `.cache/ui/markdown-images-${width}-${dark ? 'dark' : 'light'}.png`,
        });
        await editor.locator('p').first().click();
        await page.evaluate(() => {
          window.imageControls.hold = true;
        });
        await paste('.ProseMirror');
        await page.getByRole('button', { name: '正在导入图片…', exact: true }).waitFor();
        await page.evaluate(() => window.unmountPreview());
        assert.equal(await page.evaluate(() => window.imageControls.lastSignal.aborted), true);
        assert.equal(await page.evaluate(() => window.liveImageUrls.size), 0);
        await page.evaluate(() => window.imageControls.release());
        assert.deepEqual(failures, []);
        await page.close();
        console.log(
          `Markdown images ${width}px ${dark ? 'dark' : 'light'}: paste position, source, render, save and failure passed`,
        );
      }
    }
  }
  if (!process.argv.includes('--focus-only')) {
    {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      const writes = [];
      await page.route('http://devdoc.test/**', (route) => {
        if (route.request().method() === 'GET')
          return route.fulfill({ contentType: 'text/html', body: '<div id="app"></div>' });
        const command = route.request().postDataJSON();
        if (command.operation === 'optimizeWriting')
          return route.fulfill({
            contentType: 'application/x-ndjson',
            body:
              JSON.stringify({
                phase: 'completed',
                proposal: {
                  content: writes.length ? '# Accepted again' : '# Accepted',
                  missingSkill: null,
                },
              }) + '\n',
          });
        if (command.operation === 'writeFile') {
          writes.push(command.text);
          return route.fulfill({
            json: { kind: 'file', text: writes.length === 1 ? '# Original' : command.text },
          });
        }
        return route.fulfill({ status: 503, json: { error: 'WORKER_UNAVAILABLE' } });
      });
      await page.goto('http://devdoc.test/?state=deferred-writing');
      await page.addScriptTag({ content: result.outputFiles[0].text });
      const click = (name) => page.getByRole('button', { name, exact: true }).click();
      await page.locator('.ProseMirror h1').waitFor();
      await click('optimize');
      await click('diffAcceptAll');
      await click('reviewFinish');
      await page.locator('.ProseMirror h1').waitFor();
      assert.equal(await page.locator('.ProseMirror h1').textContent(), 'Accepted');
      await click('save');
      await page.getByRole('alert').filter({ hasText: 'FILE_SAVE_UNCONFIRMED' }).waitFor();
      assert.deepEqual(writes, ['# Accepted']);
      assert.equal(await page.locator('.ProseMirror h1').textContent(), 'Accepted');
      await click('save');
      await page.getByRole('button', { name: 'save', exact: true, disabled: true }).waitFor();
      assert.deepEqual(writes, ['# Accepted', '# Accepted']);
      assert.equal(await page.locator('.ProseMirror h1').textContent(), 'Accepted');
      await click('deskCode');
      await fillEditor(page.locator('.cm-content[aria-label="documentContent"]'), '# Original');
      await click('optimize');
      await click('diffAccept');
      await click('reviewFinish');
      const source = page.locator('.cm-content[aria-label="documentContent"]');
      assert.equal(await editorValue(source), '# Accepted again');
      await click('save');
      await page.getByRole('button', { name: 'save', exact: true, disabled: true }).waitFor();
      assert.equal(writes.at(-1), '# Accepted again');
      assert.equal(await editorValue(source), '# Accepted again');
      await page.close();
    }
    for (const dark of [true, false]) {
      const page = await browser.newPage({ viewport: { width: 1024, height: 760 } });
      const failures = [];
      page.on('pageerror', (error) => failures.push(error.message));
      await page.route('http://devdoc.test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<style>${theme}html,body,#app{margin:0;height:100%;font:18px/28px serif}</style><body ${dark ? 'data-ds-dark-theme' : ''}><div id="app"></div></body>`,
        }),
      );
      page.setDefaultTimeout(7000);
      const analyses = [];
      let resumeAnalysis;
      const hold = new Promise((resolve) => {
        resumeAnalysis = resolve;
      });
      let optimizations = 0;
      let paused;
      await page.route('http://devdoc.test/dev-doc/api', async (route) => {
        const cmd = route.request().postDataJSON();
        if (cmd.operation === 'solution') {
          assert.equal(cmd.action, 'inspect');
          assert.equal(cmd.path, 'docs-需求文档.md');
          const design = await page.evaluate(() =>
            window.imageControls.saved.get('docs-技术方案.md'),
          );
          return route.fulfill({
            json: {
              baseline: { ...deliveryPage().baseline, exists: design !== undefined },
              requirement: '# Writing title',
              design: design ?? '',
              backend: 'preview',
              available: dark,
              job: null,
              candidate: null,
            },
          });
        }
        if (cmd.operation === 'listPromptSkills')
          return route.fulfill({ json: ['asd-ste100', 'copy-editor'] });
        if (cmd.operation === 'previewPromptSkill')
          return route.fulfill({ json: { content: '# Skill ' + cmd.name } });
        if (cmd.operation === 'applicableRules') {
          analyses.push(cmd);
          assert.equal(cmd.action, 'auto');
          assert.equal(cmd.path, 'docs-需求文档.md');
          if (analyses.length === 1) await hold;
          return route.fulfill({
            contentType: 'application/x-ndjson',
            body:
              JSON.stringify({
                phase: 'completed',
                proposal: {
                  selected: [],
                  added: [],
                  evidence: [],
                  snapshot: null,
                  warning: 'unavailable',
                },
              }) + '\n',
          });
        }
        assert.equal(cmd.operation, 'optimizeWriting');
        assert.equal(route.request().headers().accept, 'application/x-ndjson');
        const complete = (content) =>
          route.fulfill({
            contentType: 'application/x-ndjson',
            body:
              JSON.stringify({ phase: 'completed', proposal: { content, missingSkill: null } }) +
              '\n',
          });
        if (cmd.instruction === 'stop') {
          paused = route;
          return;
        }
        if (cmd.docType === 'design') {
          assert.equal(cmd.instruction, '明确实现方式');
          assert.equal(cmd.content, '# Design draft');
          return complete('# Saved design');
        }
        assert.equal(cmd.docType, 'requirement');
        if (cmd.instruction === '预览保存') {
          return complete(cmd.content.replace('文件过大时提示。', '文件过大时禁止导出。'));
        }
        if (cmd.instruction === '分页') {
          return complete(cmd.content.replaceAll('原句', '改写'));
        }
        assert.equal(cmd.instruction, '明确边界');
        assert.equal(cmd.workspaceId, 'a');
        assert.match(cmd.content, /每次都要检查权限/);
        optimizations++;
        return complete(
          optimizations === 1
            ? cmd.content
            : cmd.content
                .replace('每次都要检查权限。', '每次导出前，系统都要校验用户的数据权限。')
                .replace('文件过大时提示。', '文件超过 10 MB 时，提示用户缩小导出范围。'),
        );
      });
      await page.goto('http://devdoc.test/?state=writing');
      await page.evaluate(() => {
        const original = window.fetch;
        window.fetch = async (url, init) => {
          const response = original(url, init);
          if (!init?.body || JSON.parse(init.body).operation !== 'applicableRules') return response;
          return new Response(
            new ReadableStream({
              async start(controller) {
                const frame =
                  JSON.stringify({ phase: 'thinking', reasoning: 87, output: 0 }) + '\n';
                controller.enqueue(new TextEncoder().encode(frame));
                controller.enqueue(new Uint8Array(await (await response).arrayBuffer()));
                controller.close();
              },
            }),
          );
        };
      });
      await page.addScriptTag({ content: result.outputFiles[0].text });
      await page.getByRole('button', { name: '文档目录', exact: true }).click();
      await page.getByRole('button', { name: 'technical-solutions', exact: true }).click();
      const button = (name) => page.getByRole('button', { name, exact: true });
      if (dark) {
        await button('需求').click();
        await button('技术方案').click();
        await button('源码').click();
        await fillEditor(page.getByRole('textbox', { name: '文档内容' }), '# Early draft');
      }
      await button('写作').click();
      await page.locator('.ProseMirror').waitFor();
      assert.equal(
        await page.getByRole('button', { name: '导入 OpenViking', exact: true }).count(),
        0,
      );
      await page.getByRole('button', { name: '源码', exact: true }).click();
      await fillEditor(
        page.getByRole('textbox', { name: '文档内容' }),
        '# Writing title\n\n## Writing section\n\nBody',
      );
      await page.getByRole('button', { name: '富文本', exact: true }).click();
      await page.locator('.ProseMirror h2').waitFor();
      await page.getByRole('navigation', { name: '大纲', exact: true }).waitFor();
      const outline = page.getByRole('navigation', { name: '大纲', exact: true });
      await outline.getByRole('button', { name: '展开大纲', exact: true }).click();
      await outline.getByRole('button', { name: '收起大纲', exact: true }).click();
      await page.getByRole('button', { name: '保存并解析规范', exact: true }).click();
      await page.getByRole('button', { name: '更多文档操作' }).click();
      await page.getByRole('button', { name: '导入 OpenViking', exact: true }).waitFor();
      await page.keyboard.press('Escape');
      const progressButton = page.getByRole('button', { name: /规范解析中/ });
      assert.equal(await progressButton.getAttribute('aria-expanded'), 'false');
      await progressButton.click();
      await page.getByRole('button', { name: '停止解析' }).waitFor();
      await page.getByText('正在分析文档…', { exact: true }).waitFor();
      const tray = page.getByRole('region', { name: '后台任务' });
      await tray.getByRole('button', { name: '查看详情' }).click();
      await tray.getByText('输出 0 字符，推理 87 字符').waitFor();
      await page.screenshot({ path: '.cache/ui/rule-progress-' + dark + '.png' });
      await page.getByRole('button', { name: '收起', exact: true }).click();
      const saved = await page.evaluate(() => window.lastWriteSelection);
      assert.equal(saved.path, 'docs-需求文档.md');
      assert.equal(saved._directory, 'technical-solutions');
      assert.equal(saved.expectedText, null);
      assert.equal(saved.expectedBranch, 'feature/alice/2026-12-14-docs');
      await page.getByRole('button', { name: '更多文档操作' }).click();
      await page.getByRole('button', { name: '导入 OpenViking', exact: true }).click();
      const indexDialog = page.getByRole('dialog');
      await indexDialog.getByRole('button', { name: '导入 OpenViking', exact: true }).click();
      await indexDialog.getByText('已导入，索引就绪', { exact: true }).waitFor();
      await indexDialog.getByRole('button', { name: '关闭', exact: true }).click();
      assert.equal((await page.evaluate(() => window.lastImportedSelection)).path, saved.path);
      const openSolution = async () => {
        assert.equal(await page.locator('[aria-label="文档类型"]').count(), 0);
        await button('需求').click();
        await button('技术方案').click();
      };
      await openSolution();
      assert.ok(await button('生成技术方案').isDisabled());
      await button(dark ? '继续编辑方案' : '手动编写').click();
      if (dark) {
        assert.equal(
          await editorValue(page.getByRole('textbox', { name: '文档内容' })),
          '# Early draft',
        );
      } else {
        await page.locator('.ProseMirror').waitFor();
        await button('源码').click();
      }
      assert.equal(analyses.length, 1);
      resumeAnalysis();
      const failedAnalysis = page
        .getByRole('button', { name: /规范解析失败/ })
        .and(page.locator('[aria-expanded]'));
      await failedAnalysis.waitFor();
      const designText = page.getByRole('textbox', { name: '文档内容' });
      await fillEditor(designText, '# Design draft');
      const marker = page
        .getByRole('navigation', { name: '文档路径' })
        .getByRole('img', { name: '有未保存的修改' });
      await marker.waitFor();
      await page.getByRole('textbox', { name: '优化要点' }).fill('明确实现方式');
      await button('优化').click();
      await button('全部采用').waitFor();
      await button('返回').click();
      await button('写作').click();
      await page.locator('.ProseMirror h1').filter({ hasText: 'Writing title' }).waitFor();
      await page.getByRole('button', { name: /待审阅 · 1/ }).click();
      await page
        .getByRole('article', { name: /docs-技术方案.md/ })
        .getByRole('button', { name: '审阅' })
        .click();
      await button('全部采用').click();
      await button('完成审阅').click();
      assert.equal(await editorValue(designText), '# Saved design');
      assert.deepEqual(await page.evaluate(() => window.lastWriteSelection), saved);
      await page.setViewportSize({ width: 360, height: 760 });
      for (const control of [button('优化'), button('保存并解析规范'), button('当前阶段')]) {
        const bounds = await control.boundingBox();
        assert.ok(
          bounds &&
            bounds.x >= 0 &&
            bounds.x + bounds.width <= 360 &&
            bounds.y + bounds.height <= 760,
          JSON.stringify(bounds),
        );
      }
      await page.screenshot({ path: '.cache/ui/solution-edit-narrow-' + dark + '.png' });
      await page.setViewportSize({ width: 1024, height: 760 });
      await page.getByRole('button', { name: '保存并解析规范' }).click();
      await failedAnalysis.waitFor();
      assert.equal(analyses.length, 2);
      const notice = button('关闭任务提醒').locator('xpath=ancestor::*[@role="status"]');
      const noticeBox = await notice.boundingBox();
      const composer = await page.getByRole('textbox', { name: '优化要点' }).boundingBox();
      assert.ok(
        noticeBox.y + noticeBox.height <= composer.y,
        'The task notice clears the composer',
      );
      await button('关闭任务提醒').click();
      await failedAnalysis.waitFor();
      await fillEditor(page.getByRole('textbox', { name: '文档内容' }), '# Plain save');
      await page.getByText('文档已保存', { exact: true }).waitFor({ state: 'hidden' });
      const moreSave = page.getByRole('button', { name: '更多保存选项' });
      await moreSave.click();
      await checkActionMenu(page, 'save', dark);
      await page.screenshot({ path: '.cache/ui/rule-save-' + dark + '.png' });
      await page.keyboard.press('Escape');
      assert.equal(await moreSave.evaluate((el) => el === document.activeElement), true);
      await moreSave.press('ArrowDown');
      await page.getByRole('menuitem', { name: '保存', exact: true }).click();
      await page.waitForFunction(() => window.lastWriteSelection.text === '# Plain save');
      const lastDesign = await page.evaluate(() => window.lastWriteSelection);
      assert.equal(lastDesign.path, 'docs-技术方案.md');
      await marker.waitFor({ state: 'detached' });
      assert.equal(analyses.length, 2);
      await fillEditor(page.getByRole('textbox', { name: '文档内容' }), '# Unsaved design');
      await page.getByRole('button', { name: '取消', exact: true }).click();
      await page.getByRole('dialog').waitFor();
      await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click();
      assert.equal(
        await editorValue(page.getByRole('textbox', { name: '文档内容' })),
        '# Unsaved design',
      );
      await page.getByRole('button', { name: '取消', exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: '放弃修改', exact: true }).click();
      await page
        .locator('.ProseMirror[contenteditable=false] h1')
        .filter({ hasText: 'Plain save' })
        .waitFor();
      await button('编辑方案').click();
      await page.locator('.ProseMirror[contenteditable=true] h1').waitFor();
      assert.equal(await page.locator('.ProseMirror h1').textContent(), 'Plain save');
      await button('写作').click();
      await page.locator('.ProseMirror h1').filter({ hasText: 'Writing title' }).waitFor();
      assert.equal(await page.locator('.ProseMirror h1').textContent(), 'Writing title');
      assert.equal(
        await page.getByRole('button', { name: '保存并解析规范', exact: true }).isDisabled(),
        true,
      );
      await page.screenshot({ path: `.cache/ui/writing-${dark ? 'dark' : 'light'}.png` });
      const input = page.getByRole('textbox', { name: '优化要点' });
      const checkWritingWidth = async () => {
        const body = await page.locator('.ProseMirror').boundingBox();
        const box = await input.evaluate((el) => el.parentElement.getBoundingClientRect().toJSON());
        assert.ok(
          Math.abs(body.x - box.x) < 2 && Math.abs(body.width - box.width) < 2,
          JSON.stringify({ body, box }),
        );
      };
      const writingSize = page.viewportSize();
      await page.setViewportSize({ width: 1440, height: 800 });
      await checkWritingWidth();
      assert.ok((await page.locator('.ProseMirror').boundingBox()).width > 800);
      await button('更多文档操作').click();
      await button('标准宽度').click();
      await checkWritingWidth();
      assert.equal((await page.locator('.ProseMirror').boundingBox()).width, 800);
      await button('更多文档操作').click();
      await button('全宽阅读').click();
      await checkWritingWidth();
      await outline.getByRole('button', { name: '展开大纲', exact: true }).click();
      await button('固定大纲').click();
      await checkWritingWidth();
      await button('固定大纲').click();
      await outline.getByRole('button', { name: '收起大纲', exact: true }).click();
      await page.setViewportSize(writingSize);
      await button('源码').click();
      const draft = '# 数据导出\n\n每次都要检查权限。\n\n## 文件大小限制\n\n文件过大时提示。';
      await fillEditor(page.getByRole('textbox', { name: '文档内容' }), draft);
      await input.fill('stop');
      const stopping = page.waitForRequest((req) => req.url().endsWith('/dev-doc/api'));
      await button('优化').click();
      await stopping;
      const writingTask = button('文档优化中');
      assert.equal(await writingTask.getAttribute('aria-expanded'), 'false');
      await button('停止优化').waitFor();
      assert.equal(await input.getAttribute('readonly'), '');
      await writingTask.click();
      await tray.getByRole('button', { name: '停止优化' }).click();
      await input.waitFor();
      assert.equal(await input.inputValue(), 'stop');
      await paused.abort().catch(() => {});
      await page.evaluate(() => {
        const original = window.fetch;
        window.fetch = (url, init) => {
          if (!init?.body || JSON.parse(init.body).instruction !== '补充导出规则')
            return original(url, init);
          window.fetch = original;
          const body = new ReadableStream({
            start(controller) {
              window.sendActivity = (activity) =>
                controller.enqueue(new TextEncoder().encode(JSON.stringify(activity) + '\n'));
            },
          });
          return Promise.resolve(
            new Response(body, { headers: { 'Content-Type': 'application/x-ndjson' } }),
          );
        };
      });
      const send = (event) => page.evaluate((value) => window.sendActivity(value), event);
      await input.fill('补充导出规则');
      await button('优化').click();
      await writingTask.waitFor();
      await page.screenshot({ path: '.cache/ui/writing-collapsed-' + dark + '.png' });
      await writingTask.click();
      await send({ phase: 'waiting', output: 0, reasoning: 0 });
      await tray.getByText('等待模型响应…').waitFor();
      await button('查看详情').click();
      await button('优化要点').click();
      await tray.getByText('补充导出规则', { exact: true }).waitFor();
      await send({ phase: 'thinking', reasoning: 235, output: 0 });
      await tray.getByText('正在分析文档…').waitFor();
      await tray.getByText('输出 0 字符，推理 235 字符').waitFor();
      await send({ phase: 'generating', reasoning: 235, output: 128 });
      await tray.getByText('正在修改文稿…').waitFor();
      await page.getByText('输出 128 字符，推理 235 字符').waitFor();
      await tray
        .getByRole('timer')
        .filter({ hasText: /^00:0[1-9]$/ })
        .waitFor();
      await page.locator('[data-notification-tone="success"]').first().waitFor({ state: 'hidden' });
      for (const width of [1024, 360]) {
        await page.setViewportSize({ width, height: 760 });
        const bar = tray;
        assert.ok(await bar.evaluate((el) => el.scrollWidth === el.clientWidth));
        await bar.screenshot({ path: `.cache/ui/writing-progress-${width}-${dark}.png` });
      }
      await page.setViewportSize({ width: 1024, height: 760 });
      await send({ phase: 'cleaning', reasoning: 235, output: 128 });
      await tray.getByText('正在结束会话…').waitFor();
      await send({ phase: 'failed', error: dark ? 'MODEL_FAILED' : 'REASONING_LOOP' });
      await page
        .getByRole('alert')
        .filter({ hasText: dark ? 'MODEL_FAILED' : '模型连续重复推理' })
        .waitFor();
      await reviewShot(page, 'optimize-failure');
      assert.equal(await page.getByRole('timer').count(), 0);
      assert.equal(await editorValue(page.getByRole('textbox', { name: '文档内容' })), draft);
      await input.fill('明确边界');
      await button('优化').click();
      const text = page.getByRole('textbox', { name: '文档内容' });
      const reviewPage = page.getByRole('region', { name: '差异审阅' });
      const change = (index) => reviewPage.getByRole('region', { name: '变更 ' + index });
      const first = change(1).getByRole('button', { name: '采用此项' });
      const within = async (loc) => {
        const box = await loc.boundingBox();
        assert.ok(
          box && box.x >= 0 && box.x + box.width <= 360 && box.y + box.height <= 760,
          JSON.stringify(box),
        );
      };
      await page.getByText('两个版本相同').waitFor();
      assert.equal(await button('全部采用').count(), 0);
      await button('查看文档内容').click();
      assert.equal(await reviewPage.locator('pre').textContent(), draft);
      await button('返回').click();
      const abandonSuggestion = button('放弃本次建议');
      assert.equal(await abandonSuggestion.getAttribute('data-tone'), 'danger');
      await abandonSuggestion.click();
      const discardReview = page.getByRole('dialog', { name: '放弃本次建议' });
      await discardReview.waitFor();
      assert.ok(
        await discardReview
          .getByRole('button', { name: '取消' })
          .evaluate((el) => el.matches(':focus')),
      );
      assert.ok((await discardReview.boundingBox()).width <= 400);
      await page.getByRole('dialog').getByRole('button', { name: '放弃本次建议' }).click();
      await button('优化').click();
      await button('返回').click();
      await fillEditor(text, draft + '!');
      await button('继续审阅差异').click();
      await reviewPage.getByRole('alert').filter({ hasText: '草稿或原文已变化' }).waitFor();
      await reviewShot(page, 'review-stale');
      assert.equal(await button('全部采用').isDisabled(), true);
      await button('返回').click();
      await button('放弃本次建议').click();
      await page.getByRole('dialog').getByRole('button', { name: '放弃本次建议' }).click();
      assert.equal(await editorValue(text), draft + '!');
      await fillEditor(text, draft);
      await button('优化').click();
      await button('全部保留原文').click();
      await button('完成审阅').click();
      assert.equal(await editorValue(text), draft);
      await button('优化').click();
      await button('全部采用').click();
      await button('完成审阅').click();
      assert.equal(
        await editorValue(text),
        draft
          .replace('每次都要检查权限。', '每次导出前，系统都要校验用户的数据权限。')
          .replace('文件过大时提示。', '文件超过 10 MB 时，提示用户缩小导出范围。'),
      );
      assert.deepEqual(await page.evaluate(() => window.lastWriteSelection), lastDesign);
      await fillEditor(text, draft);
      await page.setViewportSize({ width: 1024, height: 760 });
      await button('优化').click();
      await reviewPage.getByText('2 项待处理 · 共 2 项').waitFor();
      assert.equal(await button('返回').evaluate((el) => el === document.activeElement), true);
      assert.deepEqual(await change(1).locator('pre').allTextContents(), [
        '每次都要检查权限。\n',
        '每次导出前，系统都要校验用户的数据权限。\n',
      ]);
      const boxes = () =>
        change(1)
          .locator('pre')
          .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()));
      const [left, right] = await boxes();
      assert.equal(left.y, right.y);
      assert.ok(left.right <= right.left);
      await first.click();
      await reviewPage.getByText('1 项待处理 · 共 2 项').waitFor();
      await page.locator('[data-notification-tone="success"]').first().waitFor({ state: 'hidden' });
      await page.screenshot({ path: `.cache/ui/writing-diff-wide-${dark}.png` });
      await button('仅看变更').click();
      assert.equal(await reviewPage.locator('pre').count(), 4);
      await page.keyboard.press('Escape');
      await button('继续审阅差异').waitFor();
      await reviewShot(page, 'review-back');
      assert.equal(await input.inputValue(), '明确边界');
      assert.equal(await editorValue(text), draft);
      assert.equal(await button('优化').isDisabled(), true);
      await openSolution();
      await button('编辑方案').click();
      await page.locator('.ProseMirror h1').filter({ hasText: 'Plain save' }).waitFor();
      assert.equal(await button('继续审阅差异').count(), 0);
      await button('写作').click();
      await button('继续审阅差异').click();
      await reviewPage.getByText('1 项待处理 · 共 2 项').waitFor();
      assert.equal(await first.getAttribute('aria-pressed'), 'true');
      assert.equal(optimizations, 5);
      await page.setViewportSize({ width: 360, height: 760 });
      await button('仅看变更').click();
      const [top, bottom] = await boxes();
      assert.equal(top.x, bottom.x);
      assert.ok(top.bottom <= bottom.top && bottom.right <= 360);
      assert.ok(await reviewPage.evaluate((el) => el.scrollWidth === el.clientWidth));
      await within(button('全部采用'));
      await within(button('全部保留原文'));
      await within(button('返回'));
      await page.screenshot({ path: `.cache/ui/writing-diff-${dark}.png` });
      assert.ok(await button('完成审阅').isDisabled());
      await button('下一待处理').click();
      await change(2).getByRole('button', { name: '保留原文' }).click();
      await reviewPage.getByText('0 项待处理 · 共 2 项').waitFor();
      await reviewShot(page, 'review-complete');
      await button('完成审阅').click();
      const merged = draft.replace(
        '每次都要检查权限。',
        '每次导出前，系统都要校验用户的数据权限。',
      );
      assert.equal(await editorValue(text), merged);
      assert.deepEqual(await page.evaluate(() => window.lastWriteSelection), lastDesign);
      await fillEditor(text, merged + '\n');
      await page.evaluate(
        (path) => window.imageControls.saved.set(path, 'external change'),
        saved.path,
      );
      const beforeConflict = analyses.length;
      await button('保存并解析规范').click();
      await page.getByRole('alert').filter({ hasText: '文件已被外部修改' }).waitFor();
      assert.equal(analyses.length, beforeConflict);
      assert.deepEqual(await page.evaluate(() => window.lastWriteSelection), lastDesign);
      await page.evaluate(({ path, text }) => window.imageControls.saved.set(path, text), saved);
      await button('保存并解析规范').click();
      await page.waitForFunction(
        (text) => window.lastWriteSelection.expectedText === text,
        saved.text,
      );
      const reviewed = await page.evaluate(() => window.lastWriteSelection);
      assert.deepEqual(reviewed, {
        ...saved,
        expectedText: saved.text,
        text: merged + '\n',
      });
      const long = Array.from({ length: 101 }, (_, i) => '原句' + i + '\n段落' + i).join('\n');
      await fillEditor(text, long);
      await input.fill('分页');
      await button('优化').click();
      await button('下一页').click();
      await change(101).getByRole('button', { name: '采用此项' }).click();
      await button('上一页').click();
      await reviewPage.getByText('100 项待处理 · 共 101 项').waitFor();
      await reviewShot(page, 'review-paging');
      await button('全部保留原文').click();
      await button('完成审阅').click();
      assert.equal(await editorValue(text), long);
      await fillEditor(text, reviewed.text);
      await button('富文本').click();
      await page.locator('.ProseMirror h1').waitFor();
      await input.fill('预览保存');
      await button('优化').click();
      await button('全部采用').click();
      await button('完成审阅').click();
      await page.locator('.ProseMirror h1').waitFor();
      const revision = reviewed.text.replace('文件过大时提示。', '文件过大时禁止导出。');
      const beforeSave = await page.locator('.ProseMirror').innerText();
      await button('保存并解析规范').click();
      await page.waitForFunction(
        () =>
          document.querySelector('.ProseMirror h1') &&
          [...document.querySelectorAll('button')].some(
            (b) => b.textContent === '保存并解析规范' && b.disabled,
          ),
      );
      const afterSave = await page.locator('.ProseMirror').innerText();
      const written = await page.evaluate(() => window.lastWriteSelection);
      assert.deepEqual(written, { ...reviewed, text: revision, expectedText: reviewed.text });
      assert.match(beforeSave, /文件过大时禁止导出/);
      assert.match(afterSave, /文件过大时禁止导出/);
      await button('取消').click();
      await button('写作').click();
      await page.locator('.ProseMirror h1').waitFor();
      assert.match(await page.locator('.ProseMirror').innerText(), /文件过大时禁止导出/);
      await button('设置').click();
      // A failed background run remains visible until dismissed, including across pages.
      await button('关闭任务提醒').click();
      assert.ok(await failedAnalysis.isVisible());
      const tab = (name) => page.getByRole('tab', { name, exact: true });
      await tab('Prompt').click();
      const prompt = page.getByRole('textbox', { name: '文档优化' });
      await checkHostFont(prompt);
      const selector = page.getByRole('group', { name: '选择模板' });
      const checkTemplate = async (selected, state) => {
        const labels = await page.evaluate(() => window.promptLabels);
        assert.deepEqual(await selector.getByRole('button').allTextContents(), labels);
        assert.equal(await selector.getByRole('button', { pressed: true }).textContent(), selected);
        assert.equal(
          await selector.getByRole('button', { pressed: false }).count(),
          labels.length - 1,
        );
        const badge = page.getByText(state, { exact: true });
        await badge.waitFor();
        assert.equal(await selector.getByText(state, { exact: true }).count(), 0);
        const switchBox = await selector.boundingBox(),
          badgeBox = await badge.boundingBox(),
          resetBox = await button('恢复默认').boundingBox();
        assert.ok(switchBox && badgeBox && resetBox);
        assert.ok(
          switchBox.x + switchBox.width <= badgeBox.x ||
            switchBox.y + switchBox.height <= badgeBox.y,
        );
        assert.ok(
          badgeBox.x + badgeBox.width <= resetBox.x &&
            resetBox.x + resetBox.width <= page.viewportSize().width,
        );
        assert.ok(await selector.evaluate((el) => el.scrollWidth === el.clientWidth));
      };
      const promptViewport = page.viewportSize();
      await page.setViewportSize({ width: 1024, height: 740 });
      await checkTemplate('文档优化', '默认模板');
      const mode = button('执行方式');
      const backend = button('委托后端');
      assert.equal(await mode.textContent(), '子代理');
      assert.equal(await backend.count(), 0);
      await mode.click();
      await page.getByRole('option', { name: '委托', exact: true }).click();
      assert.equal(await button('保存').isDisabled(), true);
      await backend.click();
      assert.equal(await page.getByRole('option', { name: /Claude Code/ }).isDisabled(), true);
      await page.getByRole('option', { name: 'Codex', exact: true }).press('Enter');
      await page.getByText(/此后端仅支持文本/).waitFor();
      await button('刷新后端').click();
      await page.setViewportSize({ width: 360, height: 590 });
      await within(button('保存'));
      await backend.scrollIntoViewIfNeeded();
      const bounds = await backend.boundingBox();
      assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 360);
      await page.screenshot({ path: '.cache/ui/prompt-execution-narrow-' + dark + '.png' });
      await page.setViewportSize({ width: 1024, height: 740 });
      await selector.getByRole('button', { name: '技术方案' }).click();
      assert.equal(await mode.textContent(), '子代理');
      assert.equal(await backend.count(), 0);
      await checkTemplate('技术方案', '默认模板');
      const template = await editorValue(page.getByRole('textbox', { name: '技术方案' }));
      for (const token of ['{documents}', '{head}', '{index}', '{roots}'])
        assert.ok(template.includes(token));
      await selector.getByRole('button', { name: '编码任务' }).click();
      await checkTemplate('编码任务', '默认模板');
      await selector.getByRole('button', { name: '文档优化' }).click();
      assert.equal(await backend.textContent(), 'Codex');
      await page.screenshot({ path: '.cache/ui/template-switch-' + dark + '.png' });
      await page.setViewportSize(promptViewport);
      const original = await editorValue(prompt);
      assert.match(original, /\{path\}/);
      assert.doesNotMatch(original, /\{content\}/);
      await fillEditor(prompt, original + '\nCustom instructions');
      await button('全屏编辑').click();
      await page.getByRole('dialog', { name: '文档优化' }).waitFor();
      await reviewShot(page, 'prompt-expanded');
      assert.match(await editorValue(prompt), /Custom instructions/);
      await page.keyboard.press('Escape');
      await prompt.waitFor();
      await button('Skill').click();
      await page.getByRole('option', { name: 'copy-editor' }).click();
      await button('Skill').click();
      await page.getByRole('option', { name: '不绑定', exact: true }).click();
      await button('撤销绑定变更').click();
      assert.equal(await button('Skill').textContent(), 'copy-editor');
      await button('预览 Skill').click();
      await page.getByText('# Skill copy-editor').waitFor();
      await button('全屏预览').click();
      await reviewShot(page, 'skill-full');
      await button('还原预览').click();
      await reviewShot(page, 'skill-normal');
      await page.keyboard.press('Escape');
      await tab('基础').click();
      await tab('Prompt').click();
      assert.match(await editorValue(prompt), /Custom instructions/);
      assert.equal(await button('Skill').textContent(), 'copy-editor');

      await checkTemplate('文档优化', '自定义模板');
      await button('规范解析 · 发现候选').press('Enter');
      await checkTemplate('规范解析 · 发现候选', '默认模板');
      const rulePrompt = page.getByRole('textbox', { name: '规范解析 · 发现候选' });
      const rulesDefault = await editorValue(rulePrompt);
      assert.match(rulesDefault, /\{entries\}/);
      assert.match(rulesDefault, /\{documents\}/);
      assert.match(rulesDefault, /\{references\}/);
      assert.equal(await button('Skill').textContent(), '不绑定');
      await page.getByText('变量与输出 · JSON', { exact: true }).click();
      await page
        .getByText(/facts.*matches.*queries/)
        .last()
        .waitFor();
      await page.screenshot({ path: '.cache/ui/prompt-rules-' + dark + '.png' });
      await fillEditor(rulePrompt, 'Review {entries} {documents} ');
      await page.getByText('缺少变量 {references}', { exact: true }).waitFor();
      await button('{references}').click();
      const customRule = 'Review {entries} {documents} {references}';
      assert.equal(await editorValue(rulePrompt), customRule);
      await checkTemplate('规范解析 · 发现候选', '自定义模板');
      await button('Skill').click();
      await page.getByRole('option', { name: 'asd-ste100' }).click();
      await button('文档优化').click();
      assert.match(await editorValue(prompt), /Custom instructions/);
      assert.equal(await button('Skill').textContent(), 'copy-editor');
      await button('保存').click();
      await page.waitForFunction(() => window.savedPrompts?.writing.skill === 'copy-editor');
      assert.deepEqual(await page.evaluate(() => window.savedExecutions), {
        writing: { mode: 'delegation', provider: 'codex' },
      });
      assert.equal(await page.evaluate(() => 'lastDelegation' in window), false);
      await tab('基础').click();
      await tab('Prompt').click();
      assert.equal(await backend.textContent(), 'Codex');
      assert.deepEqual(await page.evaluate(() => window.savedPrompts.applicableRules), {
        template: customRule,
        skill: 'asd-ste100',
      });

      assert.equal(
        await page.evaluate(() => window.savedPrompts.writing.template),
        original + '\nCustom instructions',
      );
      await button('恢复默认').click();
      assert.equal(await mode.textContent(), '子代理');
      await button('撤销重置').click();
      assert.equal(await backend.textContent(), 'Codex');
      await button('恢复默认').click();
      assert.equal(await editorValue(prompt), original);
      assert.equal(await button('Skill').textContent(), '不绑定');
      await within(button('保存'));
      await button('保存').click();
      await page.waitForFunction(() => window.savedPrompts?.writing.skill === null);
      assert.equal(await page.evaluate(() => window.savedExecutions), undefined);
      assert.equal(await page.evaluate(() => window.savedPrompts.writing.template), '');
      assert.deepEqual(await page.evaluate(() => window.savedPrompts.applicableRules), {
        template: customRule,
        skill: 'asd-ste100',
      });
      await tab('基础').click();
      await tab('Prompt').click();
      await button('规范解析 · 发现候选').click();
      assert.equal(await editorValue(rulePrompt), customRule);
      assert.equal(await button('Skill').textContent(), 'asd-ste100');
      await button('恢复默认').click();
      assert.equal(await editorValue(rulePrompt), rulesDefault);
      assert.equal(await button('Skill').textContent(), '不绑定');
      await button('文档优化').click();
      assert.equal(await editorValue(prompt), original);
      await button('保存').click();
      await page.waitForFunction(() => window.savedPrompts.applicableRules?.skill === null);
      assert.equal(await page.evaluate(() => window.savedPrompts.applicableRules.template), '');
      await page.locator('[data-notification-tone="success"]').first().waitFor();
      await page.screenshot({ path: `.cache/ui/prompts-${dark}.png` });
      assert.deepEqual(failures, []);
      await page.close();
      console.log(
        `Writing ${dark ? 'dark' : 'light'}: shared editor, outline, save, import and cancel passed`,
      );
    }
  }
  for (const dark of [true, false]) {
    for (const width of [1024, 360]) {
      for (const entry of ['files', 'writing']) {
        const page = await browser.newPage({ viewport: { width, height: 760 } });
        const failures = [];
        page.on('pageerror', (error) => failures.push(error.message));
        await page.route('http://devdoc.test/**', (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: `<style>${theme}html,body,#app{margin:0;height:100%;font:18px/28px serif}</style><body ${dark ? 'data-ds-dark-theme' : ''}><div id="app"></div></body>`,
          }),
        );
        await page.goto(`http://devdoc.test/?state=${entry}`);
        await page.addScriptTag({ content: result.outputFiles[0].text });
        // A late host rule must not restore a full canvas ring, or lose ordinary control focus.
        await page.addStyleTag({
          content: `:where(button,textarea,[contenteditable]):focus-visible {
          outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:-2px; }`,
        });
        assert.equal(await page.getByRole('button', { name: '写作', exact: true }).count(), 0);
        {
          const blocked = page.getByRole('button', { name: '文件', exact: true });
          assert.equal(await blocked.getAttribute('aria-disabled'), 'true');
          assert.equal(await blocked.evaluate((el) => getComputedStyle(el).opacity), '0.45');
          await blocked.click({ force: true });
          await page.getByText('请先选择文档目录', { exact: true }).waitFor();
          assert.equal(
            await page.locator('section[aria-label="文件预览"],section[aria-label="写作"]').count(),
            0,
          );
        }
        await page.getByRole('button', { name: '文档目录', exact: true }).click();
        await page.getByRole('button', { name: 'technical-solutions', exact: true }).click();
        const assertFocus = async (target) => {
          for (const input of ['pointer', 'keyboard']) {
            if (input === 'pointer') {
              const heading = target.locator('h1,p').first();
              await ((await heading.count()) ? heading : target).click();
            } else {
              await page.keyboard.press('Tab');
              await target.focus();
            }
            const result = await target.evaluate((element) => {
              const reference = document.createElement('span');
              reference.style.color = 'var(--dsw-alias-border-l3)';
              element.parentElement.append(reference);
              const boundary = getComputedStyle(reference).color;
              reference.style.color = 'var(--dsw-alias-label-primary)';
              const caret = getComputedStyle(reference).color;
              reference.remove();
              const styles = [];
              for (
                let node = element;
                node && node.tagName !== 'SECTION';
                node = node.parentElement
              ) {
                const style = getComputedStyle(node);
                styles.push({ outline: style.outlineStyle, shadow: style.boxShadow });
              }
              return {
                focused: document.activeElement === element,
                visible: element.matches(':focus-visible'),
                caret: element.matches('.cm-content')
                  ? getComputedStyle(element.closest('.cm-editor').querySelector('.cm-cursor'))
                      .borderLeftColor
                  : getComputedStyle(element).caretColor,
                expectedCaret: caret,
                boundary,
                styles,
              };
            });
            assert.equal(result.focused, true, `${entry} ${input}: active editor`);
            if (input === 'keyboard') assert.equal(result.visible, true);
            assert.equal(result.caret, result.expectedCaret);
            for (const style of result.styles) {
              assert.equal(style.outline, 'none', `${entry} ${input}: no canvas ring`);
              if (style.shadow !== 'none') {
                assert.ok(
                  style.shadow.includes(result.boundary) && style.shadow.includes('inset'),
                  JSON.stringify(style),
                );
              }
            }
            assert.ok(
              result.styles.some((style) => style.shadow !== 'none'),
              'visible neutral boundary',
            );
          }
        };
        if (entry === 'writing')
          await page.getByRole('button', { name: '写作', exact: true }).click();
        else await page.locator('[data-devdoc-tip="requirement.md"]').click();
        await page.locator('.ProseMirror').waitFor();
        await assertFocus(page.locator('.ProseMirror'));
        await page.getByRole('button', { name: '源码', exact: true }).click();
        const raw = page.getByRole('textbox', { name: '文档内容', exact: true });
        await assertFocus(raw);
        await page.screenshot({
          path: `.cache/ui/focus-${entry}-${width}-${dark ? 'dark' : 'light'}.png`,
        });
        const edit = page.getByRole('button', { name: '源码', exact: true });
        await page.keyboard.press('Tab');
        await edit.focus();
        assert.equal(
          await edit.evaluate(
            (el) => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle === 'solid',
          ),
          true,
          'toolbar keeps keyboard focus ring',
        );
        if (entry === 'files') {
          if (width === 360) await page.getByRole('button', { name: '展开文件列表' }).click();
          await page.locator('[data-devdoc-tip="empty.txt"]').click();
          await page.getByRole('button', { name: '编辑', exact: true }).click();
          await assertFocus(raw);
          for (const file of ['query.sql', 'config.yaml', 'data.json']) {
            if (width === 360) await page.getByRole('button', { name: '展开文件列表' }).click();
            await page.locator('[data-devdoc-tip=' + JSON.stringify(file) + ']').click();
            await page.locator('.cm-content').waitFor();
            await page.getByRole('button', { name: '编辑', exact: true }).click();
            await assertFocus(page.locator('.cm-content'));
          }
        }
        // Finish on an empty workbench, then verify one entry owns the content at a time.
        const current = page.getByRole('button', {
          name: entry === 'writing' ? '写作' : '文件',
          exact: true,
        });
        await current.click();
        assert.equal(await current.getAttribute('aria-pressed'), 'false');
        for (const label of ['文件', '写作', '设置']) {
          const target = page.getByRole('button', { name: label, exact: true });
          await target.click();
          assert.equal(await target.getAttribute('aria-pressed'), 'true');
          assert.equal(
            await page.locator('nav[aria-label="文档操作"] button[aria-pressed="true"]').count(),
            1,
          );
        }
        await page.getByRole('button', { name: '设置', exact: true }).click();
        assert.equal(
          await page.locator('nav[aria-label="文档操作"] button[aria-pressed="true"]').count(),
          0,
        );
        assert.deepEqual(failures, []);
        await page.close();
        console.log(
          `Canvas focus ${entry} ${width}px ${dark ? 'dark' : 'light'}: pointer, keyboard, host override and controls passed`,
        );
      }
    }
  }
  for (const state of [
    'locate-choices',
    'locate-create',
    'recovery',
    'management',
    'settings-drafts',
  ]) {
    const page = await browser.newPage({ viewport: { width: 1024, height: 760 } });
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('http://devdoc.test/**', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body:
          '<style>' +
          theme +
          'html,body,#app{margin:0;height:100%}</style><body data-ds-dark-theme><div id="app"></div></body>',
      }),
    );
    await page.goto('http://devdoc.test/?state=' + state);
    await page.addScriptTag({ content: result.outputFiles[0].text });
    const btn = (name) => page.getByRole('button', { name, exact: true }),
      click = (name) => btn(name).click(),
      snap = async (name) => {
        await page.screenshot({ path: '.cache/ui/desk-' + name + '.png' });
      };
    if (state === 'locate-choices') {
      await btn('文档目录').waitFor();
      await click('定位');
      const picker = page.getByRole('dialog', { name: '选择分支对应的目录' });
      await picker.waitFor();
      assert.equal(await picker.locator('[data-option-value]').count(), 2);
      await snap('locate-choices');
      await page.evaluate(() => window.advanceHead());
      await picker.locator('[data-option-value]').first().click();
      await btn('重新定位').waitFor();
      await snap('locate-changed');
      await click('重新定位');
      await picker.waitFor();
      await picker.getByRole('textbox').press('Enter');
      await picker.waitFor({ state: 'hidden' });
      await page.getByRole('group', { name: '已打开的需求' }).waitFor();
    }
    if (state === 'locate-create') {
      await btn('文档目录').waitFor();
      await click('定位');
      await page.getByRole('dialog').waitFor();
      assert.equal(await page.locator('input[id$="-developer"]').inputValue(), 'alice');
      assert.equal(await page.locator('input[id$="-title"]').inputValue(), 'docs');
      await snap('locate-create');
      await page.keyboard.press('Escape');
      assert.equal(await page.getByRole('group', { name: '已打开的需求' }).count(), 0);
    }
    if (state === 'recovery') {
      await click('文档目录');
      await click('technical-solutions');
      await page.locator('[data-devdoc-tip="requirement.md"]').click();
      await page.locator('.ProseMirror').waitFor();
      await click('源码');
      const raw = page.getByRole('textbox', { name: '文档内容', exact: true });
      await fillEditor(raw, '# 我的草稿\n\n待补充');
      const png = JSON.parse(await readFile('tests/fixtures/files-contract.json', 'utf8')).image
        .base64;
      await pasteImage(page, '.cm-content', png);
      await page.waitForFunction(() =>
        window.previewEditor(document.querySelector('.cm-content')).includes('devdoc-draft/'),
      );
      const staged = await editorValue(raw);
      assert.ok(staged.startsWith('# 我的草稿\n\n待补充'));
      await page.getByText(/本地草稿 /).waitFor();
      assert.equal(await page.evaluate(() => window.pastedImage), undefined);
      await page.reload();
      await page.addScriptTag({ content: result.outputFiles[0].text });
      await raw.waitFor();
      assert.equal(await editorValue(raw), staged);
      await reviewShot(page, 'recovered');
      await click('富文本');
      await page.waitForFunction(
        () => document.querySelector('.ProseMirror img[data-asset]')?.naturalWidth === 1,
      );
      await page.locator('.ProseMirror img[data-asset]').evaluate((image) => image.click());
      await page.getByRole('dialog', { name: '放大查看' }).waitFor();
      await reviewShot(page, 'zoom-image');
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => window.pastedImage), undefined);
      await click('源码');
      assert.equal(await editorValue(raw), staged);
      await page
        .getByRole('group', { name: '已打开的需求' })
        .getByRole('button', { name: /关闭标签/ })
        .click();
      await snap('dirty');
      await click('全部保存');
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
      assert.equal(await page.evaluate(() => window.pastedImage), png);
      assert.equal(
        await page.evaluate(() => window.lastSavedCode.text),
        staged.replace(
          /devdoc-draft\/[a-f0-9]{32}\.png/,
          'assets/images/' + 'a'.repeat(64) + '.png',
        ),
      );
    }
    if (state === 'management') {
      await click('文档目录');
      await click('technical-solutions');
      const dialog = page.getByRole('dialog');
      const enterName = async (name, action) => {
        await dialog.getByLabel('名称', { exact: true }).fill(name);
        await dialog.getByRole('button', { name: action, exact: true }).click();
        await dialog.waitFor({ state: 'hidden' });
      };
      await click('新建文件夹');
      await enterName('附录', '新建文件夹');
      await page.getByText('附录', { exact: true }).first().waitFor();
      await click('新建文件');
      await enterName('chapter.md', '新建文件');
      await snap('files-new');
      await page.setViewportSize({ width: 390, height: 760 });
      assert.equal(await page.getByRole('group', { name: '已打开的需求' }).count(), 0);
      await click('已打开的需求');
      await dialog.getByRole('textbox').fill('technical');
      await dialog.getByRole('button', { name: /固定.*technical/ }).click();
      await reviewShot(page, 'pinned');
      await page.keyboard.press('Escape');
      await page.setViewportSize({ width: 1024, height: 760 });
      await page
        .getByRole('group', { name: '已打开的需求' })
        .getByRole('button', { name: /取消固定/ })
        .waitFor();
      const menu = async (name, action) => {
        await page
          .locator('[data-devdoc-tip=' + JSON.stringify(name) + ']')
          .first()
          .click({ button: 'right' });
        await page.getByRole('menuitem', { name: action, exact: true }).click();
      };
      await menu('chapter.md', 'OpenViking');
      await dialog.getByText('docs/technical-solutions/chapter.md').waitFor();
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();
      await menu('chapter.md', '重命名');
      await enterName('notes.md', '重命名');
      await menu('notes.md', '删除');
      const danger = dialog.getByRole('button', { name: '删除', exact: true });
      await page.mouse.move(0, 0);
      assert.ok(
        await danger.evaluate((el) => {
          const style = getComputedStyle(el);
          const sample = document.createElement('span');
          sample.style.color = 'var(--dsw-alias-state-error-primary)';
          sample.style.borderColor = 'color-mix(in srgb, currentColor 42%, transparent)';
          el.append(sample);
          try {
            const expected = getComputedStyle(sample);
            return (
              el.dataset.tone === 'danger' &&
              style.color === expected.color &&
              style.borderTopColor === expected.borderTopColor &&
              style.borderTopStyle === 'solid' &&
              parseFloat(style.borderTopWidth) > 0
            );
          } finally {
            sample.remove();
          }
        }),
        'Delete confirmation must use the outlined danger action',
      );
      assert.ok(
        await dialog
          .getByRole('button', { name: '取消', exact: true })
          .evaluate((el) => el.matches(':focus')),
      );
      await reviewShot(page, 'delete-entry');
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await menu('notes.md', '删除');
      await dialog.getByRole('button', { name: '删除', exact: true }).click();
      await page.locator('[data-devdoc-tip="notes.md"]').first().waitFor({ state: 'detached' });
    }
    if (state === 'settings-drafts') {
      await page.route('**/*', (route) =>
        route.request().method() === 'POST'
          ? route.fulfill({
              json: {
                configured: route.request().postDataJSON().operation !== 'clearYunxiao',
                org: 'test',
                project: 'doc',
                revision: 'a'.repeat(64),
              },
            })
          : route.continue(),
      );
      await click('设置');
      const tab = (name) => page.getByRole('tab', { name, exact: true }).click();
      const user = page.getByLabel('默认用户', { exact: true });
      await user.fill('dev');
      await tab('云效');
      await click('测试连接');
      await page.getByText('连接测试通过，未写入配置。').waitFor();
      await click('删除令牌');
      await reviewShot(page, 'clear-token');
      await click('撤销删除');
      await click('删除令牌');
      await tab('基础');
      assert.equal(await user.inputValue(), 'dev');
      await click('关闭');
      const confirm = page.getByRole('dialog', { name: '放弃设置修改' });
      await confirm.waitFor();
      await confirm.getByRole('button', { name: '基础', exact: true }).waitFor();
      await snap('settings-dirty');
      await confirm.getByRole('button', { name: '云效', exact: true }).click();
      await click('保存');
      await page.getByText('云效设置已保存。').waitFor();
      assert.equal(await btn('删除令牌').count(), 0);
      await tab('基础');
      assert.equal(await user.inputValue(), 'dev');
    }
    assert.deepEqual(errors, []);
    await page.close();
    console.log(state + ' passed');
  }
} finally {
  await browser.close();
}
