import { RuleRuns, ruleKey } from '../src/client/ruleRuns';
import { designFor, requirementFor } from '../src/shared/documentNames';
import { parseClientDefaults } from '../src/shared/defaults';
import { defaultOpenViking } from '../src/shared/openviking';
import { runtimePresentation } from '../src/client/openvikingPresentation';
import { NavigationLockContext, useNavigationLock } from '../src/client/NavigationLockContext';
import { NavigationLocks, type NavigationLock } from '../src/client/navigationLocks';
import * as React from 'react';
import { useAnchoredSurface } from '../src/client/useAnchoredSurface';
import { act } from 'react';
import { JSDOM } from 'jsdom';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Api } from '../src/client/api';
import { DocumentDrafts } from '../src/client/drafts';
import { probeProps } from './probeProps';
import { dictionaries, type Translate } from '../src/client/locale';
import type { Snapshot, CreationContext, CreationInput } from '../src/shared/workspace';
const unusedActions: Pick<
  Api,
  | 'context'
  | 'create'
  | 'files'
  | 'file'
  | 'writeFile'
  | 'settings'
  | 'testSubagent'
  | 'testDelegation'
  | 'delegationProviders'
  | 'agentModels'
  | 'saveSettings'
  | 'putImage'
  | 'readImage'
> = {
  putImage: async () => {
    throw new Error('Unexpected image write');
  },
  readImage: async () => {
    throw new Error('Unexpected image read');
  },
  settings: async () => ({ requestTimeoutMs: 15000, startupTimeoutMs: 10000 }),
  delegationProviders: async () => [],
  testDelegation: async function* () {
    throw new Error('Unexpected delegation test');
  },
  testSubagent: async function* () {
    throw new Error('Unexpected model test');
  },
  agentModels: async () => ({
    default: { provider: 'demo', model: 'm' },
    models: [],
    partial: false,
  }),
  saveSettings: async (value) => value,
  writeFile: async () => {
    throw new Error('Unexpected write');
  },
  files: async () => ({ kind: 'files', files: [] }),
  file: async () => ({ kind: 'file', text: '' }),
  context: async () => {
    throw new Error('Unexpected context request');
  },
  create: async () => {
    throw new Error('Unexpected creation request');
  },
};

function creationContext(overrides: Partial<CreationContext> = {}): CreationContext {
  return {
    kind: 'context',
    snapshot: snapshot(),
    repository: true,
    branch: 'develop',
    head: 'a'.repeat(40),
    developer: 'alice',
    canCreateBranch: true,
    identity: null,
    existingDirectory: null,
    ambiguous: false,
    ...overrides,
  };
}
async function setInput(
  env: Awaited<ReturnType<typeof environment>>,
  input: HTMLInputElement,
  value: string,
) {
  const setter = Object.getOwnPropertyDescriptor(
    env.dom.window.HTMLInputElement.prototype,
    'value',
  )?.set;
  assert.ok(setter);
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
  });
}

test('Locate restores the active session workspace and selects the branch directory', async () => {
  const env = await environment();
  const { Panel } = await import('../src/client/Panel');
  const directory = 'alice/2026-12-14-topic';
  const value = snapshot('docs', directory);
  const requested: string[] = [];
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'b' }),
    inspect: async () => value,
    save: async () => value,
    open: async () => {},
    context: async (id) => {
      requested.push(id);
      return creationContext({
        snapshot: value,
        branch: 'feature/alice/2026-12-14-topic',
        existingDirectory: directory,
      });
    },
  };
  try {
    await act(async () => env.root.render(<Panel sessionId="session-b" api={api} t={t} />));
    await flush();
    await choose(env, 0, 'a');
    await flush();
    const locate = env.element.querySelector<HTMLButtonElement>('button[aria-label="定位"]');
    assert.ok(locate);
    await act(async () => locate.click());
    await flush();
    assert.equal(requested.at(-1), 'b');
    assert.equal(selector(env, 0)?.dataset.value, 'b');
    assert.equal(selector(env, 1)?.dataset.value, directory);
    assert.match(
      env.dom.window.document.querySelector('[data-notification-tone]')?.textContent ?? '',
      /已定位/,
    );
    assert.equal(env.element.querySelector('form'), null);
  } finally {
    await env.close();
  }
});

test('closing a background file rechecks the running task when confirming discard', async () => {
  const env = await environment();
  const { FilesView } = await import('../src/client/FilesView');
  const { WritingContext } = await import('../src/client/writingDrafts');
  const drafts = new DocumentDrafts();
  const key = JSON.stringify(['a', 'C:/a', 'docs', 'guide', 'draft.md']);
  const source = { saved: 'before', text: 'after', mode: 'edit' as const };
  drafts.set(key, source);
  const memory = { active: 'note.txt', retained: ['draft.md', 'note.txt'] };
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    save: async () => snapshot(),
    open: async () => {},
    inspect: async () => snapshot(),
    files: async () => ({
      kind: 'files',
      files: memory.retained.map((path) => ({ path, size: 3, modified: null })),
    }),
    file: async () => ({ kind: 'file', text: 'old' }),
  };
  const show = (locked: boolean) =>
    act(async () =>
      env.root.render(
        <WritingContext.Provider
          value={{
            useWriting: (select) =>
              select(
                locked
                  ? new Map([
                      [
                        key,
                        {
                          phase: 'running',
                          source,
                          run: { startedAt: 1 },
                          instruction: 'update',
                          target: {
                            workspacePath: 'C:/a',
                            workspaceId: 'a',
                            projectPath: 'docs',
                            directory: 'guide',
                            path: 'draft.md',
                            docType: 'requirement',
                          },
                        },
                      ],
                    ])
                  : new Map(),
              ),
          }}
        >
          <FilesView
            api={api}
            workspaceId="a"
            workspacePath="C:/a"
            projectPath="docs"
            directory="guide"
            drafts={drafts}
            t={t}
            memory={memory}
            onClose={() => {}}
          />
        </WritingContext.Provider>,
      ),
    );
  const confirm = () => {
    const button = Array.from(document.querySelectorAll('dialog button')).find(
      (item) => item.textContent === t('discardChanges'),
    );
    assert.ok(button instanceof env.dom.window.HTMLButtonElement);
    return button;
  };
  try {
    await show(false);
    const close = Array.from(env.element.querySelectorAll('button')).find(
      (item) => item.getAttribute('aria-label') === t('deskClose') + ' draft.md',
    );
    assert.ok(close);
    await act(async () => close.click());
    assert.equal(confirm().disabled, false);
    await show(true);
    assert.equal(confirm().disabled, true);
    await act(async () => confirm().click());
    assert.equal(drafts.get(key)?.text, 'after');
    await show(false);
    await act(async () => confirm().click());
    assert.ok(!drafts.dirty);
  } finally {
    await env.close();
  }
});

test('directory browsing rejects parent escapes and ignores results after cancellation', async () => {
  const { directoryBrowser } = await import('../src/client/directoryBrowser');
  const controller = new AbortController();
  const path = 'C:/work';
  const list = (name: string, child: string) =>
    directoryBrowser({
      listDirectory: async () => ({ path, entries: [{ name, path: child }], truncated: false }),
    })(path, controller.signal);
  assert.equal((await list('docs', 'C:\\work\\docs')).children[0].name, 'docs');
  await assert.rejects(list('docs', 'C:/other/docs'));
  await assert.rejects(list('..', 'C:/work/..'));
  await assert.rejects(list('a/../b', 'C:/work/a/../b'));
  const pending = list('docs', 'C:/work/docs');
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('Locate checks the session, Git head and candidate membership again before switching', async () => {
  const { locateSession, locationOptions } = await import('../src/client/locate');
  const signal = new AbortController().signal;
  const initial = creationContext({ ambiguous: true, candidates: ['guide'] });
  const previous = { workspace: workspaces[0], context: initial };
  const run = (next: CreationContext, switched = false) => {
    let scans = 0;
    let catalogs = 0;
    return locateSession(
      {
        ...unusedActions,
        catalog: async () => ({
          workspaces,
          currentWorkspaceId: switched && catalogs++ ? 'b' : 'a',
        }),
        context: async () => (scans++ ? next : initial),
        inspect: async () => snapshot(),
        save: async () => snapshot(),
        open: async () => {},
      },
      'session',
      signal,
      previous,
      { directory: 'guide' },
    );
  };
  assert.equal((await run(initial)).workspace.id, 'a');
  await assert.rejects(run({ ...initial, head: 'b'.repeat(40) }));
  await assert.rejects(run({ ...initial, candidates: ['other'] }));
  await assert.rejects(run({ ...initial, candidates: ['guide', 'other'] }));
  await assert.rejects(run({ ...initial, snapshot: snapshot('docs', 'other') }));
  await assert.rejects(run(initial, true));
  assert.deepEqual(
    locationOptions(
      creationContext({
        snapshot: {
          ...snapshot(),
          directories: [
            { name: 'a', path: 'a' },
            { name: 'b', path: 'b' },
          ],
        },
      }),
      'b',
    ),
    ['b', 'a'],
  );
});

test('Automatic delivery includes project sources and renews consent when changing stages', async () => {
  const env = await environment();
  const { PlanningScope } = await import('../src/client/PlanningScope');
  const starts: unknown[] = [];
  try {
    await act(async () =>
      env.root.render(
        <PlanningScope
          page={{
            backend: 'codex',
            baseline: {
              kind: 'solutionBaseline',
              branch: 'main',
              version: 'a'.repeat(64),
              head: 'b'.repeat(40),
              exists: true,
              matched: true,
              roots: ['./'],
            },
          }}
          workspace="demo"
          t={t}
          target={{
            workspaceId: 'a',
            directory: 'guide',
            expectedProjectPath: 'docs',
            path: 'Example-需求文档.md',
          }}
          busy={false}
          error=""
          close={() => {}}
          start={(through) => starts.push(through)}
        />,
      ),
    );
    await flush();
    const doc = env.dom.window.document;
    const [consent] = doc.querySelectorAll<HTMLInputElement>('dialog input[type="checkbox"]');
    const authorize = Array.from(doc.querySelectorAll<HTMLButtonElement>('dialog button')).find(
      (el) => el.textContent?.includes(t('chainAuthorize')),
    );
    const choose = doc.querySelector<HTMLButtonElement>(
      'button[aria-label="' + t('chainThrough') + '"]',
    );
    assert.ok(authorize && choose);
    assert.equal(choose.dataset.devdocTip, t('chainLimit_draft'));
    assert.equal(doc.querySelectorAll('dialog input[type="checkbox"]').length, 1);
    assert.ok(doc.body.textContent?.includes(t('projectSources')));
    assert.equal(authorize.disabled, true);
    await act(async () => consent.click());
    assert.equal(authorize.disabled, false);
    await act(async () => choose.click());
    const repair = Array.from(doc.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
      (el) => el.dataset.devdocTip === t('chainLimit_repair'),
    );
    assert.ok(repair);
    await act(async () => repair.click());
    assert.equal(authorize.disabled, true);
    assert.equal(consent.checked, false);
    assert.ok(doc.body.textContent?.includes(t('chainRepairHint')));
    await act(async () => consent.click());
    await act(async () => authorize.click());
    assert.deepEqual(starts, ['repair']);
  } finally {
    await env.close();
  }
});

test('Hotfix Trace requires an explicit environment, resets approval on change and reopens the report', async () => {
  const env = await environment();
  const { Panel } = await import('../src/client/Panel');
  const calls: string[] = [];
  const directory = 'trace:' + 'b'.repeat(64);
  let completeRead = () => {};
  const waiting = new Promise<void>((resolve) => {
    completeRead = resolve;
  });
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    inspect: async () => snapshot(),
    save: async () => snapshot(),
    context: async () => creationContext(),
    open: async () => {},
    request: async (cmd) => {
      if (cmd.operation === 'traceCase') {
        assert.equal(cmd.directory, directory);
        return {
          kind: 'traceCase',
          directory,
          head: '1'.repeat(40),
          branch: 'main',
          environment: 'test',
          destination: 'hotfix/author/2026-12-24-trace-test-123456789abc',
          path: null,
          eligible: true,
        };
      }
      if (cmd.operation !== 'startDiagnosis') throw new Error('No other operations');
      calls.push(cmd.traceId);
      assert.equal(cmd.environment, 'test');
      assert.equal(cmd.mode, 'report');
      return {
        id: 'job',
        attempt: 1,
        status: 'succeeded',
        terminal: true,
        revision: 1,
        phase: 'done',
        accepted: 1,
        total: 1,
        retryable: false,
        events: [],
        result: JSON.stringify({ directory, path: null }),
        error: null,
      };
    },
    file: async (_w, folder, path) => {
      assert.equal(folder, directory);
      assert.equal(path, 'diagnosis.md');
      await waiting;
      return { kind: 'file', text: '# ROOT' };
    },
  };
  try {
    await act(async () => env.root.render(<Panel sessionId="session-a" api={api} t={t} />));
    await flush();
    const doc = env.dom.window.document;
    const press = async (button: HTMLButtonElement | null | undefined) => {
      assert.ok(button);
      await act(async () => button.click());
      await flush();
    };
    const button = (value: string) =>
      Array.from(doc.querySelectorAll<HTMLButtonElement>('dialog button')).find((item) =>
        item.textContent?.includes(value),
      );
    await press(doc.querySelector<HTMLButtonElement>('button[aria-label="新建"]'));
    await press(
      [...doc.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
        (item) => item.textContent === t('bugFix'),
      ),
    );
    assert.equal(button('hotfix')?.getAttribute('aria-pressed'), 'true');
    await press(button(t('traceAction')));
    const trace = doc.querySelector<HTMLInputElement>('dialog input[autocomplete="off"]');
    assert.ok(trace);
    await setInput(env, trace, 'demo-id');
    assert.ok(doc.querySelector(`[role="group"][aria-label="${t('traceEnvironment')}"]`));
    for (const option of ['DEV', 'TEST', 'PRE', 'PROD'])
      assert.equal(button(option)?.getAttribute('aria-pressed'), 'false');
    const checks = doc.querySelectorAll<HTMLInputElement>('dialog input[type="checkbox"]');
    assert.equal(checks[1].disabled, true);
    assert.equal(button(t('traceStart'))?.disabled, true);
    await press(button('DEV'));
    await act(async () => checks[1].click());
    assert.equal(button(t('traceStart'))?.disabled, false);
    await press(button('TEST'));
    assert.equal(checks[1].checked, false);
    assert.equal(button(t('traceStart'))?.disabled, true);
    assert.deepEqual(calls, []);
    await act(async () => {
      checks[0].click();
      checks[1].click();
    });
    await press(button(t('traceStart')));
    assert.deepEqual(calls, ['demo-id']);
    assert.equal(doc.querySelectorAll('dialog').length, 1);
    assert.ok(doc.querySelector('dialog [data-skeleton="document"]'));
    assert.equal(doc.querySelector('dialog form'), null);
    await act(async () => completeRead());
    await flush();
    assert.equal(doc.querySelector('dialog [data-skeleton]'), null);
    assert.equal(doc.querySelector<HTMLTextAreaElement>('dialog textarea')?.value, '# ROOT');
    assert.equal(button(t('traceOpen')), undefined);
    assert.ok(button(t('tracePromote')));
    assert.match(doc.querySelector('dialog')?.textContent ?? '', /hotfix\/author\//);
  } finally {
    await env.close();
  }
});

async function chooseNewLocal(doc: Document) {
  const menu = doc.querySelector('[role="menu"]');
  assert.ok(menu);
  const options = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  assert.deepEqual(
    options.map((item) => item.textContent),
    ['本地需求', '云效需求', 'Bug 修复'],
  );
  await act(async () => options[0].click());
  await flush();
}

for (const kind of ['feature', 'hotfix'] as const) {
  test(`New ${kind} previews, confirms and selects the result`, async (context) => {
    context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-14T12:00:00+08:00') });
    const env = await environment();
    const { Panel } = await import('../src/client/Panel');
    const requests: CreationInput[] = [];
    const directory = 'alice/2026-12-14-新文档';
    let created = false;
    let failFirstRefresh = kind === 'hotfix';
    const api: Api = {
      ...unusedActions,
      catalog: async () => ({
        workspaces,
        currentWorkspaceId: 'a',
        defaults: parseClientDefaults({
          documents: { branchKind: kind === 'feature' ? 'hotfix' : 'feature' },
          ui: { selectSearchThreshold: 2, selectMinWidthPx: 285, selectMaxHeightPx: 265 },
        }),
      }),
      inspect: async () => {
        if (created && failFirstRefresh) {
          failFirstRefresh = false;
          throw new Error('Listing unavailable after commit');
        }
        return snapshot('docs', created ? directory : 'guide');
      },
      context: async () => creationContext(),
      create: async (_id, input) => {
        requests.push(input);
        created = true;
        return {
          kind: 'created',
          directory,
          branch: `${kind}/alice/2026-12-14-新文档`,
          branchCreated: true,
        };
      },
      save: async () => snapshot(),
      open: async () => {},
    };
    try {
      await act(async () => env.root.render(<Panel sessionId="session-a" api={api} t={t} />));
      await flush();
      const button =
        env.dom.window.document.querySelector<HTMLButtonElement>('button[aria-label="新建"]');
      assert.ok(button);
      await act(async () => button.click());
      await flush();
      await chooseNewLocal(env.dom.window.document);
      const title = env.dom.window.document.querySelector<HTMLInputElement>(
        'input[placeholder="例如：新增报表导出功能"]',
      );
      assert.ok(title);
      const date =
        env.dom.window.document.querySelector<HTMLButtonElement>('button[aria-label="日期"]');
      assert.ok(date);
      await act(async () => date.click());
      const day = env.dom.window.document.querySelector<HTMLButtonElement>(
        '[role="gridcell"][aria-label="2026-12-14"]',
      );
      assert.ok(day);
      await act(async () => day.click());
      await setInput(env, title, '新文档');
      const group = env.dom.window.document.querySelector('[aria-label="开发类型"]');
      const option = Array.from(group?.querySelectorAll('button') ?? []).find((item) =>
        item.textContent?.includes(kind),
      );
      assert.ok(option);
      assert.equal(option.getAttribute('aria-pressed'), 'false');
      await act(async () => option.click());
      const branch = env.dom.window.document.querySelector<HTMLButtonElement>(
        '[aria-label="分支策略"] button:last-child',
      );
      assert.ok(branch);
      await act(async () => branch.click());
      assert.match(
        env.dom.window.document.body.textContent ?? '',
        /docs\/alice\/2026-12-14-新文档/,
      );
      assert.ok(
        env.dom.window.document.body.textContent?.includes(`${kind}/alice/2026-12-14-新文档`),
      );
      const form = env.dom.window.document.querySelector('form');
      assert.ok(form);
      await act(async () =>
        form.dispatchEvent(new env.dom.window.Event('submit', { bubbles: true, cancelable: true })),
      );
      assert.equal(requests.length, 0);
      const confirm = Array.from(
        env.dom.window.document.querySelectorAll<HTMLButtonElement>('dialog button'),
      ).find((item) => item.textContent === '确认创建');
      assert.ok(confirm);
      await act(async () => confirm.click());
      await flush();
      assert.equal(requests.length, 1);
      assert.equal(requests[0].createBranch, true);
      assert.equal(requests[0].branchKind, kind);
      assert.equal(requests[0].expectedHead, 'a'.repeat(40));
      if (kind === 'hotfix') {
        const retry = env.element.querySelector<HTMLButtonElement>('[role="alert"] button');
        assert.ok(retry);
        assert.equal(retry.textContent, t('refresh'));
        assert.notEqual(selector(env, 1)?.dataset.value, directory);
        await act(async () => retry.click());
        await flush();
        assert.equal(requests.length, 1);
      }
      assert.equal(selector(env, 1)?.dataset.value, directory);
      assert.equal(env.dom.window.document.querySelector('form'), null);
      assert.match(
        env.dom.window.document.querySelector('[data-notification-tone]')?.textContent ?? '',
        /已创建并选中/,
      );
    } finally {
      await env.close();
    }
  });
}

for (const ambiguous of [false, true]) {
  test(`New opens a fresh draft instead of locating (ambiguous=${ambiguous})`, async () => {
    const env = await environment();
    const { Panel } = await import('../src/client/Panel');
    const directory = 'alice/2026-12-01-old';
    const context = creationContext({
      branch: 'hotfix/alice/2026-12-01-old',
      identity: { branchKind: 'hotfix', developer: 'alice', date: '2026-12-01', title: 'old' },
      existingDirectory: ambiguous ? null : directory,
      ambiguous,
    });
    const api: Api = {
      ...unusedActions,
      catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
      inspect: async () => snapshot('docs', directory),
      context: async () => context,
      save: async () => snapshot(),
      open: async () => {},
    };
    try {
      await act(async () => env.root.render(<Panel sessionId="session-a" api={api} t={t} />));
      await flush();
      const button =
        env.dom.window.document.querySelector<HTMLButtonElement>('button[aria-label="新建"]');
      assert.ok(button);
      await act(async () => button.click());
      await flush();
      await chooseNewLocal(env.dom.window.document);
      const title = env.dom.window.document.querySelector<HTMLInputElement>(
        'input[placeholder="例如：新增报表导出功能"]',
      );
      assert.ok(title);
      assert.equal(title.value, '');
      assert.doesNotMatch(env.dom.window.document.body.textContent ?? '', /填写文档信息后创建目录/);
      assert.doesNotMatch(
        env.dom.window.document.body.textContent ?? '',
        /已定位到|尚不存在，请确认后创建/,
      );
      assert.match(
        env.dom.window.document.querySelector('[aria-label="开发类型"]')?.textContent ?? '',
        /feature/,
      );
      const checkbox = env.dom.window.document.querySelector<HTMLButtonElement>(
        '[aria-label="分支策略"] button:last-child',
      );
      assert.ok(checkbox);
      assert.equal(checkbox.getAttribute('aria-pressed'), 'true');
      await setInput(env, title, 'next');
      const refresh = [...env.dom.window.document.querySelectorAll('button')].find(
        (item) => item.getAttribute('aria-label') === t('refreshGit'),
      );
      assert.ok(refresh);
      await act(async () => refresh.click());
      await flush();
      assert.equal(title.value, 'next');
      assert.ok(env.dom.window.document.querySelector('form'));
      assert.equal(
        env.dom.window.document.querySelector<HTMLButtonElement>(
          '[aria-label="分支策略"] button:first-child',
        )?.disabled,
        true,
      );
      assert.equal(
        env.dom.window.document.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled,
        false,
      );
    } finally {
      await env.close();
    }
  });
}

test('Locate pre-fills a missing branch directory and does not create until submitted', async () => {
  const env = await environment();
  const { Panel } = await import('../src/client/Panel');
  let creates = 0;
  let branch = 'hotfix/alice/2026-12-14-missing';
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    inspect: async () => snapshot(),
    context: async () =>
      creationContext({
        branch,
        identity: {
          branchKind: 'hotfix',
          developer: 'alice',
          date: '2026-12-14',
          title: 'missing',
        },
      }),
    create: async () => {
      creates++;
      throw new Error('must wait for submission');
    },
    save: async () => snapshot(),
    open: async () => {},
  };
  try {
    await act(async () => env.root.render(<Panel sessionId="session-a" api={api} t={t} />));
    await flush();
    const button =
      env.dom.window.document.querySelector<HTMLButtonElement>('button[aria-label="定位"]');
    assert.ok(button);
    await act(async () => button.click());
    await flush();
    assert.equal(
      env.dom.window.document.querySelector<HTMLInputElement>('input[aria-label="日期"]')?.value,
      '2026-12-14',
    );
    assert.equal(
      env.dom.window.document.querySelector<HTMLInputElement>(
        'input[placeholder="例如：新增报表导出功能"]',
      )?.value,
      'missing',
    );
    assert.equal(
      env.dom.window.document
        .querySelector<HTMLButtonElement>('[aria-label="分支策略"] button:last-child')
        ?.getAttribute('aria-pressed'),
      'false',
    );
    assert.match(
      env.dom.window.document.querySelector('[aria-label="开发类型"]')?.textContent ?? '',
      /hotfix/,
    );
    assert.equal(creates, 0);
    assert.match(env.dom.window.document.body.textContent ?? '', /尚不存在，请确认后创建/);
    branch = 'develop';
    const dialog = env.dom.window.document.querySelector('dialog');
    const refresh = dialog?.querySelector<HTMLButtonElement>(
      'button[aria-label="' + t('refreshGit') + '"]',
    );
    assert.ok(refresh);
    await act(async () => refresh.click());
    await flush();
    assert.ok(dialog?.textContent?.includes(t('branchTargetChanged')));
    assert.ok(dialog?.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled);
    assert.equal(creates, 0);
  } finally {
    await env.close();
  }
});

const t: Translate = (key, values) => {
  const text = dictionaries.zh[key as keyof typeof dictionaries.zh] ?? key;
  return text.replace(/\{(\w+)\}/g, (_, field: string) => String(values?.[field] ?? ''));
};
async function environment() {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
    url: 'http://localhost',
  });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    innerWidth: 1280,
    innerHeight: 800,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  // Native modality is exercised in browser checks; jsdom only supplies the open/close boundary.
  Object.assign(dom.window.HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    },
    close(this: HTMLDialogElement) {
      this.removeAttribute('open');
    },
  });
  // jsdom does not implement the legacy focus event probe used by React 18.
  Object.assign(dom.window.HTMLElement.prototype, { attachEvent() {}, detachEvent() {} });
  Object.assign(dom.window, { matchMedia: () => ({ matches: true }) });
  const element = dom.window.document.getElementById('app');
  assert.ok(element);
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(element);
  return {
    dom,
    element,
    root,
    async close() {
      await act(async () => root.unmount());
      dom.window.close();
    },
  };
}
function snapshot(projectPath = 'docs', path = 'guide'): Snapshot {
  return { kind: 'snapshot', projectPath, exists: true, directories: [{ name: path, path }] };
}
const workspaces = [
  { id: 'a', title: 'A', path: 'C:/a' },
  { id: 'b', title: 'B', path: 'C:/b' },
];
const flush = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

test('workbench tooltips ignore touch and release descriptions on Escape and removal', async (context) => {
  const env = await environment();
  const { Button } = await import('../src/client/Controls');
  const { TooltipScope } = await import('../src/client/TooltipScope');
  const doc = env.dom.window.document;
  context.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const render = (visible: boolean) =>
      act(async () => {
        env.root.render(
          <TooltipScope className="test">
            <span id="existing">Scope</span>
            {visible && (
              <Button aria-describedby="existing" tooltip="docs/guide" disabled>
                Read
              </Button>
            )}
          </TooltipScope>,
        );
      });
    await render(true);
    const button = doc.querySelector('button');
    assert.ok(button);
    assert.equal(button.getAttribute('aria-description'), 'docs/guide');
    assert.equal(button.hasAttribute('title'), false);
    // jsdom has no geometry. Browser tests exercise the actual anchor and viewport.
    Object.assign(button, { getClientRects: () => [button.getBoundingClientRect()] });
    const enter = (pointerType: string) =>
      act(async () => {
        const event = new env.dom.window.MouseEvent('pointerover', { bubbles: true });
        button.dispatchEvent(Object.assign(event, { pointerType }));
        context.mock.timers.tick(400);
      });
    const tooltip = () => doc.querySelector('[role="tooltip"]');
    await enter('touch');
    assert.equal(tooltip(), null);
    await enter('mouse');
    assert.equal(tooltip()?.textContent, 'docs/guide');
    await act(async () => {
      doc.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
    });
    assert.equal(tooltip(), null);
    assert.equal(button.getAttribute('aria-describedby'), 'existing');
    await enter('mouse');
    assert.ok(tooltip());
    await render(false);
    assert.equal(tooltip(), null);
  } finally {
    await env.close();
  }
});

test('Git status keeps both directories and a warning for a mismatch', async () => {
  const env = await environment();
  const { WorkspaceHeader } = await import('../src/client/WorkspaceHeader');
  const ignore = () => {};
  try {
    await act(async () =>
      env.root.render(
        <WorkspaceHeader
          branchState={{
            branch: creationContext({ existingDirectory: 'guide' }),
            matched: 'guide',
            branchError: '',
            refreshBranch: ignore,
          }}
          t={t}
          workspace={workspaces[0]}
          snapshot={snapshot()}
          opened={[]}
          controls={null}
          pickerOpen={false}
          selected="other"
          locked={false}
          disabled={false}
          onCreate={ignore}
          onManageTabs={ignore}
          onOpen={ignore}
          onSelect={ignore}
        />,
      ),
    );
    const button = env.element.querySelector<HTMLButtonElement>('button[aria-label="Git 状态"]');
    assert.ok(button);
    await act(async () => button.click());
    const dialog = env.dom.window.document.querySelector('dialog');
    assert.ok(dialog);
    assert.deepEqual(
      Array.from(dialog.querySelectorAll('dd'), (el) => el.textContent),
      ['A', 'develop', 'guide', 'other'],
    );
    assert.equal(dialog.querySelector('[role="status"]')?.textContent, t('deskBranchWrong'));
    assert.ok(
      button.dataset.devdocTip?.includes('guide') && button.dataset.devdocTip?.includes('other'),
    );
  } finally {
    await env.close();
  }
});

test('editor status counts Unicode characters and mixed line endings and reports saving first', async () => {
  const env = await environment();
  const { EditorStatus, EditorStatusTarget } = await import('../src/client/EditorStatus');
  const status = env.dom.window.document.createElement('footer');
  const render = (busy: boolean) =>
    act(async () =>
      env.root.render(
        <EditorStatusTarget.Provider value={status}>
          <EditorStatus
            t={t}
            text={'文🚀\r\nA\rB'}
            path="draft.md"
            busy={busy}
            dirty
            storedAt={1234}
          />
        </EditorStatusTarget.Provider>,
      ),
    );
  try {
    await render(false);
    assert.match(status.textContent ?? '', /本地草稿/);
    assert.match(status.textContent ?? '', /7 字符/);
    assert.match(status.textContent ?? '', /4 字 · 3 行 · 约 1 分钟/);
    await render(true);
    assert.match(status.textContent ?? '', /正在保存/);
    assert.doesNotMatch(status.textContent ?? '', /本地草稿/);
  } finally {
    await env.close();
  }
});

test('standalone agent status keeps details open across idle warnings and resumes on new activity', async () => {
  const env = await environment();
  const { AgentRunStatus } = await import('../src/client/AgentRunStatus');
  const startedAt = Date.now() - 130000;
  const render = (lastActivityAt: number) =>
    act(async () =>
      env.root.render(
        <AgentRunStatus
          t={t}
          labels={{
            preparing: '准备',
            generating: '正在输出结果',
            idle: '等待活动',
            idleHelp: '请稍候',
            stop: '中止',
          }}
          stop={() => {}}
          run={{
            startedAt,
            lastActivityAt,
            activity: { phase: 'generating', output: 24, reasoning: 11 },
          }}
        />,
      ),
    );
  try {
    await render(startedAt);
    assert.equal(env.element.querySelectorAll('button[aria-expanded]').length, 1);
    assert.match(env.element.querySelector('[role="status"]')?.textContent ?? '', /等待活动/);
    const toggle = env.element.querySelector<HTMLButtonElement>('button[aria-expanded]');
    assert.ok(toggle);
    await act(async () => toggle.click());
    await render(Date.now());
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.match(env.element.querySelector('[role="status"]')?.textContent ?? '', /正在输出结果/);
    assert.match(env.element.querySelector('[role="timer"]')?.textContent ?? '', /已用时 2 分/);
    assert.match(env.element.querySelector('dl')?.textContent ?? '', /输出 24 字符，推理 11 字符/);
  } finally {
    await env.close();
  }
});

test('standalone comparison is read-only, treats markup as text and can hide context', async () => {
  const env = await environment();
  const { TextDiff } = await import('../src/client/TextDiff');
  const { compareText } = await import('../src/client/textReview');
  const original = '<script>bad()</script>\n';
  const buttons = () => Array.from(env.element.querySelectorAll('button'));
  let returned = false;
  try {
    await act(async () =>
      env.root.render(
        <TextDiff
          comparison={compareText('same\n' + original, 'same\nsafe\n')}
          beforeLabel="v1"
          afterLabel="v2"
          fileName="file.md"
          onBack={() => {
            returned = true;
          }}
          t={t}
        />,
      ),
    );
    assert.equal(env.element.querySelector('script'), null);
    assert.deepEqual(
      buttons().map((button) => button.textContent),
      ['返回', '上一处', '下一处', '仅看变更'],
    );
    assert.equal(env.element.querySelectorAll('pre').length, 4);
    await act(async () => buttons()[3].click());
    assert.deepEqual(
      Array.from(env.element.querySelectorAll('pre'), (cell) => cell.textContent),
      [original, 'safe\n'],
    );
    await act(async () => buttons()[0].click());
    assert.equal(returned, true);
  } finally {
    await env.close();
  }
});

test('Panel selects the active session workspace, saves its path, selects and opens its document directory', async () => {
  const env = await environment();
  const { Panel } = await import('../src/client/Panel');
  const opened: string[][] = [];
  const saved: string[][] = [];
  const api: Api = {
    ...unusedActions,
    catalog: async (session) => ({
      workspaces,
      currentWorkspaceId: session === 'session-b' ? 'b' : 'a',
    }),
    inspect: async (id) => snapshot(id === 'b' ? 'manuals' : 'docs'),
    save: async (id, path) => {
      saved.push([id, path]);
      return snapshot(path, 'new-guide');
    },
    open: async (id, path) => {
      opened.push([id, path]);
    },
  };
  try {
    await act(async () => env.root.render(<Panel sessionId="session-b" api={api} t={t} />));
    await flush();
    const workspace = selector(env, 0);
    assert.equal(workspace?.dataset.value, 'b');
    assert.match(env.element.textContent ?? '', /manuals/);
    await act(async () => selector(env, 0).click());
    const edit = env.dom.window.document.querySelector<HTMLButtonElement>(
      'button[data-devdoc-tip="修改项目路径"]',
    );
    assert.ok(edit);
    await act(async () => edit.click());
    const input = env.dom.window.document.querySelector<HTMLInputElement>('dialog input');
    assert.ok(input);
    assert.equal(input.value, 'manuals');
    // Native setter plus input event exercises React's controlled input event path.
    const setter = Object.getOwnPropertyDescriptor(
      env.dom.window.HTMLInputElement.prototype,
      'value',
    )?.set;
    assert.ok(setter);
    await act(async () => {
      setter.call(input, 'specs');
      input.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    });
    const form = env.dom.window.document.querySelector('dialog form');
    assert.ok(form);
    await act(async () =>
      form.dispatchEvent(new env.dom.window.Event('submit', { bubbles: true, cancelable: true })),
    );
    await flush();
    assert.deepEqual(saved, []);
    const apply = [...env.dom.window.document.querySelectorAll('dialog button')].find(
      (item) => item.textContent === '确认修改',
    );
    assert.ok(apply instanceof env.dom.window.HTMLButtonElement);
    await act(async () => apply.click());
    await flush();
    assert.deepEqual(saved, [['b', 'specs']]);
    await choose(env, 1, 'new-guide');
    const open = env.element.querySelector<HTMLButtonElement>(
      'button[data-devdoc-tip="打开文档目录"]',
    );
    assert.ok(open);
    assert.equal(open.disabled, false);
    await act(async () => open.click());
    assert.deepEqual(opened, [['b', 'new-guide']]);
    await choose(env, 0, 'a');
    await flush();
    assert.match(env.element.textContent ?? '', /docs/);
    assert.equal(selector(env, 1)?.dataset.value, '');
  } finally {
    await env.close();
  }
});

test('path modal preserves failed drafts, blocks dismissal during save and cancels without saving', async () => {
  const env = await environment();
  const { Panel } = await import('../src/client/Panel');
  const requests: string[] = [];
  let rejectSave: ((cause: Error) => void) | undefined;
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    inspect: async () => snapshot(),
    save: (_id, path) => {
      requests.push(path);
      return new Promise((_resolve, reject) => {
        rejectSave = reject;
      });
    },
    open: async () => {},
  };
  try {
    await act(async () => env.root.render(<Panel sessionId="session-a" api={api} t={t} />));
    await flush();
    await act(async () => selector(env, 0).click());
    const edit = env.dom.window.document.querySelector<HTMLButtonElement>(
      'button[data-devdoc-tip="修改项目路径"]',
    );
    assert.ok(edit);
    await act(async () => edit.click());
    const dialog = env.dom.window.document.querySelector('dialog');
    const input = dialog?.querySelector('input');
    const form = dialog?.querySelector('form');
    assert.ok(dialog && input && form);
    await setInput(env, input, 'specs');
    await act(async () =>
      form.dispatchEvent(
        new env.dom.window.Event('submit', {
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    assert.deepEqual(requests, []);
    assert.equal(dialog.isConnected, false);
    assert.equal(env.dom.window.document.querySelectorAll('dialog').length, 1);
    const apply = [...env.dom.window.document.querySelectorAll('dialog button')].find(
      (item) => item.textContent === '确认修改',
    );
    assert.ok(apply instanceof env.dom.window.HTMLButtonElement);
    await act(async () => apply.click());
    await flush();
    const saving = env.dom.window.document.querySelector('dialog');
    const savingInput = saving?.querySelector('input');
    assert.ok(saving && savingInput);
    assert.equal(env.dom.window.document.querySelectorAll('dialog').length, 1);
    assert.equal(savingInput.value, 'specs');
    assert.equal(savingInput.disabled, true);
    assert.equal(saving.getAttribute('aria-busy'), 'true');
    await act(async () =>
      saving.dispatchEvent(
        new env.dom.window.Event('cancel', {
          cancelable: true,
        }),
      ),
    );
    assert.equal(saving.isConnected, true);
    await act(async () => rejectSave?.(new Error('save failed')));
    assert.equal(savingInput.value, 'specs');
    assert.equal(savingInput.disabled, false);
    const pathError = saving.querySelector('[role="alert"]');
    assert.ok(pathError?.id);
    assert.ok(savingInput.getAttribute('aria-describedby')?.split(' ').includes(pathError.id));
    assert.equal(savingInput.getAttribute('aria-invalid'), 'true');
    const cancel = [...saving.querySelectorAll('button')].find(
      (item) => item.textContent === '取消',
    );
    assert.ok(cancel);
    await act(async () => cancel.click());
    assert.equal(env.dom.window.document.querySelector('dialog'), null);
    assert.equal(env.element.querySelector('[role="alert"]'), null);
    await act(async () => selector(env, 0).click());
    const reopen = env.dom.window.document.querySelector<HTMLButtonElement>(
      'button[data-devdoc-tip="修改项目路径"]',
    );
    assert.ok(reopen);
    await act(async () => reopen.click());
    assert.equal(
      env.dom.window.document.querySelector<HTMLInputElement>('dialog input')?.value,
      'docs',
    );
    assert.deepEqual(requests, ['specs']);
  } finally {
    await env.close();
  }
});

test('calendar crosses year boundaries and Today uses controlled time', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2027-02-15T12:00:00+08:00') });
  const env = await environment();
  const { DatePicker } = await import('../src/client/DatePicker');
  const selected: string[] = [];
  const Calendar = () => {
    const [value, setValue] = React.useState('2026-12-31');
    return (
      <DatePicker
        id="calendar"
        value={value}
        t={t}
        onChange={(next) => {
          selected.push(next);
          setValue(next);
        }}
      />
    );
  };
  try {
    await act(async () => env.root.render(<Calendar />));
    const trigger = env.element.querySelector('button');
    assert.ok(trigger);
    await act(async () => trigger.click());
    const date = env.dom.window.document.querySelector(
      '[role="gridcell"][aria-label="2026-12-31"]',
    );
    assert.ok(date);
    await act(async () =>
      date.dispatchEvent(
        new env.dom.window.KeyboardEvent('keydown', {
          key: 'ArrowRight',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    const next = env.dom.window.document.querySelector<HTMLButtonElement>(
      '[role="gridcell"][aria-label="2027-01-01"]',
    );
    assert.ok(next);
    for (const [key, expected] of [
      ['Home', '2026-12-28'],
      ['End', '2027-01-03'],
      ['ArrowLeft', '2027-01-02'],
      ['ArrowLeft', '2027-01-01'],
    ]) {
      await act(async () =>
        env.dom.window.document.activeElement?.dispatchEvent(
          new env.dom.window.KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      assert.equal(env.dom.window.document.activeElement?.getAttribute('aria-label'), expected);
    }
    const focused = env.dom.window.document.activeElement;
    assert.ok(focused instanceof env.dom.window.HTMLButtonElement);
    await act(async () => focused.click());
    assert.deepEqual(selected, ['2027-01-01']);
    await act(async () => trigger.click());
    const today = [
      ...env.dom.window.document.querySelectorAll<HTMLButtonElement>('[role="group"] button'),
    ].find((button) => button.textContent === t('calendarToday'));
    assert.ok(today);
    await act(async () => today.click());
    assert.deepEqual(selected, ['2027-01-01', '2027-02-15']);
  } finally {
    await env.close();
  }
});

test('late workspace response cannot overwrite a newly selected workspace', async () => {
  const env = await environment();
  const { Panel } = await import('../src/client/Panel');
  let resolveOld: ((value: Snapshot) => void) | undefined;
  let oldSignal: AbortSignal | undefined;
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    inspect: (id, signal) =>
      id === 'a'
        ? new Promise((resolve) => {
            resolveOld = resolve;
            oldSignal = signal;
          })
        : Promise.resolve(snapshot('b-docs')),
    save: async () => snapshot(),
    open: async () => {},
  };
  try {
    await act(async () => env.root.render(<Panel sessionId="session-a" api={api} t={t} />));
    await flush();
    await choose(env, 0, 'b');
    await flush();
    assert.equal(oldSignal?.aborted, true);
    await act(async () => resolveOld?.(snapshot('stale-a')));
    assert.match(env.element.textContent ?? '', /b-docs/);
    assert.doesNotMatch(env.element.textContent ?? '', /stale-a/);
  } finally {
    await env.close();
  }
});

test('footer hover shows every workspace count and click opens the plugin', async () => {
  const env = await environment();
  const { Trigger } = await import('../src/client/Trigger');
  let opens = 0;
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    inspect: async (id) => ({
      ...snapshot(),
      directories: id === 'a' ? snapshot().directories : [],
    }),
    save: async () => snapshot(),
    open: async () => {},
  };
  try {
    await act(async () =>
      env.root.render(
        <Trigger
          useSurface={useAnchoredSurface}
          wide
          t={t}
          api={api}
          open={() => {
            opens++;
          }}
          useMounted={(select) => select('session-a')}
        />,
      ),
    );
    const button = env.element.querySelector('button');
    assert.ok(button);
    await act(async () => button.focus());
    await flush();
    const tooltip = env.dom.window.document.querySelector('[role="tooltip"]');
    assert.ok(tooltip);
    assert.match(tooltip.textContent ?? '', /1 个文档目录/);
    assert.match(tooltip.textContent ?? '', /0 个文档目录/);
    await act(async () => button.click());
    assert.equal(opens, 1);
  } finally {
    await env.close();
  }
});

function selector(env: Awaited<ReturnType<typeof environment>>, index: number) {
  return env.element.querySelectorAll<HTMLButtonElement>(
    'button[aria-haspopup="listbox"],button[aria-haspopup="dialog"][data-value]',
  )[index];
}

test('Select keeps keyboard focus, skips disabled options and closes without stealing outside focus', async () => {
  const env = await environment();
  const { Select } = await import('../src/client/Select');
  const changes: string[] = [];
  try {
    await act(async () =>
      env.root.render(
        <Select
          id="pick"
          label="Pick"
          value="b"
          placeholder="Choose"
          options={[
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
            { value: 'disabled', label: 'Disabled', disabled: true },
          ]}
          onChange={(value) => changes.push(value)}
          t={t}
        />,
      ),
    );
    const trigger = selector(env, 0);
    await act(async () => trigger.click());
    assert.equal(env.dom.window.document.activeElement?.textContent?.trim(), 'B✓');
    const key = async (value: string) =>
      act(async () => {
        env.dom.window.document.activeElement?.dispatchEvent(
          new env.dom.window.KeyboardEvent('keydown', {
            key: value,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    await key('ArrowDown');
    assert.equal(env.dom.window.document.activeElement?.textContent?.trim(), 'A');
    assert.deepEqual(changes, []);
    await key('Escape');
    assert.equal(env.dom.window.document.querySelector('[role="listbox"]'), null);
    assert.equal(env.dom.window.document.activeElement, trigger);
    await act(async () => trigger.click());
    await key('Tab');
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    await act(async () => trigger.click());
    const outside = env.dom.window.document.createElement('button');
    env.dom.window.document.body.append(outside);
    await act(async () => outside.focus());
    assert.equal(env.dom.window.document.activeElement, outside);
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  } finally {
    await env.close();
  }
});

test('Select filters long lists, guards IME confirmation and discards a stale menu', async () => {
  const env = await environment();
  const { Select } = await import('../src/client/Select');
  const changes: string[] = [];
  const options = Array.from({ length: 12 }, (_, index) => ({
    value: String(index),
    label: `Directory ${index}`,
  }));
  const render = (disabled = false) =>
    env.root.render(
      <Select
        id="pick"
        label="Pick"
        value=""
        placeholder="Choose"
        options={options}
        disabled={disabled}
        onChange={(value) => changes.push(value)}
        t={t}
      />,
    );
  try {
    await act(async () => render());
    await act(async () => selector(env, 0).click());
    const input = env.dom.window.document.querySelector('input');
    assert.ok(input);
    assert.equal(env.dom.window.document.activeElement, input);
    await setInput(env, input, 'not found');
    assert.equal(env.dom.window.document.querySelectorAll('[role="option"]').length, 0);
    assert.match(
      env.dom.window.document.querySelector('[role="status"]')?.textContent ?? '',
      /没有匹配/,
    );
    await setInput(env, input, 'Directory 11');
    await act(async () =>
      input.dispatchEvent(
        new env.dom.window.KeyboardEvent('keydown', {
          key: 'Enter',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    assert.deepEqual(changes, []);
    await act(async () =>
      input.dispatchEvent(
        new env.dom.window.KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    assert.deepEqual(changes, ['11']);
    await act(async () => selector(env, 0).click());
    await act(async () => render(true));
    assert.equal(env.dom.window.document.querySelector('[role="listbox"]'), null);
  } finally {
    await env.close();
  }
});
async function choose(env: Awaited<ReturnType<typeof environment>>, index: number, value: string) {
  const button = selector(env, index);
  assert.ok(button);
  await act(async () => button.click());
  const option = [
    ...env.dom.window.document.querySelectorAll<HTMLButtonElement>('[data-option-value]'),
  ].find((row) => row.dataset.optionValue === value);
  assert.ok(option);
  await act(async () => option.click());
}

test('file viewer filters files, rejects late reads and closes the current file', async () => {
  const env = await environment();
  const { FilesView } = await import('../src/client/FilesView');
  let resolveOld: ((value: { kind: 'file'; text: string }) => void) | undefined;
  let oldSignal: AbortSignal | undefined;
  let closed = false;
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    inspect: async () => snapshot(),
    save: async () => snapshot(),
    open: async () => {},
    files: async () => ({
      kind: 'files',
      files: [
        { path: 'a.txt', size: 5, modified: null },
        { path: 'nested/b.txt', size: 6, modified: 1000 },
      ],
    }),
    file: (_id, _directory, path, signal) =>
      path === 'a.txt'
        ? new Promise((resolve) => {
            resolveOld = resolve;
            oldSignal = signal;
          })
        : Promise.resolve({ kind: 'file', text: 'current text' }),
  };
  try {
    await act(async () =>
      env.root.render(
        <FilesView
          workspaceId="a"
          directory="guide"
          api={api}
          t={t}
          onClose={() => {
            closed = true;
          }}
        />,
      ),
    );
    await flush();
    const a = env.element.querySelector<HTMLButtonElement>('button[data-devdoc-tip="a.txt"]');
    const b = env.element.querySelector<HTMLButtonElement>(
      'button[data-devdoc-tip="nested/b.txt"]',
    );
    assert.ok(a && b);
    await act(async () => a.click());
    await act(async () => b.click());
    await flush();
    assert.equal(oldSignal?.aborted, true);
    await act(async () => resolveOld?.({ kind: 'file', text: 'stale text' }));
    assert.match(env.element.querySelector('pre')?.textContent ?? '', /current text/);
    assert.doesNotMatch(env.element.textContent ?? '', /stale text/);
    const search = env.element.querySelector<HTMLInputElement>('input');
    assert.ok(search);
    await setInput(env, search, 'not-found');
    assert.equal(env.element.querySelector('button[data-devdoc-tip="a.txt"]'), null);
    assert.match(env.element.textContent ?? '', /没有匹配的文件/);
    const close = [...env.element.querySelectorAll('button')].find(
      (item) => item.textContent === '关闭',
    );
    assert.ok(close);
    await act(async () => close.click());
    assert.equal(env.element.querySelector('pre'), null);
    assert.equal(closed, false);
    await act(async () => close.click());
    assert.equal(closed, true);
  } finally {
    await env.close();
  }
});

test('artifact previews retain Markdown and isolate active HTML and navigation', async () => {
  const env = await environment();
  const { previewDocument } = await import('../src/client/HtmlPreview');
  try {
    const markdown = previewDocument('# Title\n\n| A | B |\n| - | - |\n| 1 | 2 |', true, true);
    assert.match(markdown, /<h1>Title<\/h1>/);
    assert.match(markdown, /<table>/);
    const html = previewDocument(
      '<script>parent.alert(1)</script><a href="https://example.com" target="_top">Click</a>',
      false,
      false,
    );
    assert.doesNotMatch(html, /<script>|href="https:|target="_top"/);
    assert.match(html, /default-src 'none'/);
  } finally {
    await env.close();
  }
});

test('document save conflicts retain drafts and file navigation requires discard confirmation', async () => {
  const env = await environment();
  const { FilesView } = await import('../src/client/FilesView');
  const { AppError } = await import('../src/shared/workspace');
  let expected: string | null = '';
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    inspect: async () => snapshot(),
    save: async () => snapshot(),
    open: async () => {},
    files: async () => ({
      kind: 'files',
      files: [
        { path: 'a.txt', size: 8, modified: null },
        { path: 'b.txt', size: 8, modified: null },
      ],
    }),
    file: async () => ({ kind: 'file', text: expected ? 'changed by another user' : 'original' }),
    writeFile: async (_id, _dir, _path, _text, original) => {
      expected = original;
      throw new AppError('FILE_CHANGED', 409);
    },
  };
  const click = async (label: string) => {
    const button = [...env.dom.window.document.querySelectorAll('button')].find(
      (el) => el.textContent === label,
    );
    assert.ok(button, label);
    await act(async () => button.click());
  };
  try {
    await act(async () =>
      env.root.render(
        <FilesView workspaceId="a" directory="guide" api={api} t={t} onClose={() => {}} />,
      ),
    );
    await flush();
    await act(async () =>
      env.element.querySelector<HTMLButtonElement>('button[data-devdoc-tip="a.txt"]')?.click(),
    );
    await flush();
    await click('编辑');
    const input = env.element.querySelector('textarea');
    assert.ok(input);
    const setter = Object.getOwnPropertyDescriptor(
      env.dom.window.HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    await act(async () => {
      setter?.call(input, 'draft');
      input.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    });
    await click('保存');
    await flush();
    assert.equal(expected, 'original');
    assert.equal(input.value, 'draft');
    assert.match(env.element.querySelector('[role="alert"]')?.textContent ?? '', /外部修改/);
    assert.equal(env.element.querySelectorAll('[role="alert"]').length, 1);
    assert.ok(env.element.textContent?.includes(t('compareDraft')));
    await click(t('keepDraft'));
    assert.equal(input.value, 'draft');
    await act(async () =>
      env.element.querySelector<HTMLButtonElement>('button[data-devdoc-tip="b.txt"]')?.click(),
    );
    assert.ok(env.dom.window.document.querySelector('dialog'));
    await click('取消');
    assert.equal(input.value, 'draft');
  } finally {
    await env.close();
  }
});

test('session switches and panel remounts retain drafts, while successful saves clear them', async () => {
  const env = await environment();
  const { Panel } = await import('../src/client/Panel');
  const drafts = new DocumentDrafts();
  let disk = 'original';
  let treeInitialPx = 250;
  const writes: (string | null)[][] = [];
  const api: Api = {
    ...unusedActions,
    catalog: async (session) => ({
      defaults: parseClientDefaults({ editor: { treeInitialPx } }),
      workspaces,
      currentWorkspaceId: session === 'session-b' ? 'b' : 'a',
    }),
    inspect: async () => snapshot(),
    save: async () => snapshot(),
    open: async () => {},
    files: async () => ({ kind: 'files', files: [{ path: 'a.txt', size: 8, modified: null }] }),
    file: async () => ({ kind: 'file', text: disk }),
    writeFile: async (_id, _dir, _path, text, expected, _signal, projectPath) => {
      writes.push([expected, projectPath]);
      disk = text;
      return { kind: 'file', text };
    },
  };
  const render = async (sessionId: string) => {
    await act(async () =>
      env.root.render(<Panel sessionId={sessionId} api={api} t={t} drafts={drafts} />),
    );
    await flush();
  };
  const openFile = async () => {
    await choose(env, 1, 'guide');
    await flush();
    await act(async () =>
      env.element.querySelector<HTMLButtonElement>('button[data-devdoc-tip="a.txt"]')?.click(),
    );
    await flush();
  };
  const click = async (label: string) => {
    const button = [...env.element.querySelectorAll('button')].find(
      (item) => item.textContent === label,
    );
    assert.ok(button, label);
    await act(async () => button.click());
  };
  try {
    await render('session-a');
    await openFile();
    await click('编辑');
    const input = env.element.querySelector('textarea');
    assert.ok(input);
    const setter = Object.getOwnPropertyDescriptor(
      env.dom.window.HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    assert.ok(setter);
    await act(async () => {
      setter.call(input, 'unsaved draft');
      input.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    });
    assert.equal(selector(env, 0).disabled, false);
    const width = () =>
      env.element.querySelector('[role="separator"]')?.getAttribute('aria-valuenow');
    assert.equal(width(), '250');
    treeInitialPx = 310;
    await act(async () => {
      env.dom.window.dispatchEvent(new env.dom.window.Event('focus'));
    });
    assert.equal(width(), '310');
    assert.equal(env.element.querySelector('textarea')?.value, 'unsaved draft');
    await render('session-b');
    assert.equal(selector(env, 0).dataset.value, 'a');
    assert.equal(env.element.querySelector('textarea')?.value, 'unsaved draft');
    await choose(env, 0, 'b');
    await flush();
    await openFile();
    assert.equal(env.element.querySelector('pre')?.textContent, 'original');
    await render('session-a');
    assert.equal(selector(env, 0).dataset.value, 'b');
    const tab = env.element.querySelector<HTMLButtonElement>(
      '[aria-label="已打开的需求"] button[data-devdoc-tip="C:/a/docs/guide"]',
    );
    assert.ok(tab);
    const group = tab.closest('[role=group]');
    assert.ok(group);
    const order = () =>
      Array.from(group.querySelectorAll('button[data-devdoc-tip^="C:/"]'), (el) =>
        el.getAttribute('data-devdoc-tip'),
      );
    const forward = new env.dom.window.KeyboardEvent('keydown', {
      key: 'ArrowRight',
      altKey: true,
      bubbles: true,
    });
    await act(async () => {
      tab.dispatchEvent(forward);
    });
    assert.deepEqual(order(), ['C:/b/docs/guide', 'C:/a/docs/guide']);
    const pin = tab.parentElement?.querySelector<HTMLButtonElement>('button[aria-pressed]');
    assert.ok(pin);
    await act(async () => pin.click());
    assert.equal(pin.getAttribute('aria-pressed'), 'true');
    assert.deepEqual(order(), ['C:/a/docs/guide', 'C:/b/docs/guide']);
    await act(async () => {
      tab.dispatchEvent(new env.dom.window.MouseEvent('auxclick', { button: 1, bubbles: true }));
    });
    const blocked = env.dom.window.document.querySelector('dialog');
    assert.match(blocked?.textContent ?? '', /a\.txt/);
    const cancel = blocked?.querySelector<HTMLButtonElement>('button[data-initial-focus]');
    assert.ok(cancel);
    await act(async () => cancel.click());
    assert.equal(order().length, 2);
    await act(async () => tab.click());
    await flush();
    assert.equal(env.element.querySelector('textarea')?.value, 'unsaved draft');
    // The injected owner also outlives a complete Slot/Panel unmount.
    await act(async () => env.root.render(null));
    await render('session-a');
    await openFile();
    assert.equal(env.element.querySelector('textarea')?.value, 'unsaved draft');
    await click('保存');
    await flush();
    assert.deepEqual(writes, [['original', 'docs']]);
    await act(async () => env.root.render(null));
    await render('session-a');
    await openFile();
    await click('编辑');
    assert.equal(env.element.querySelector('textarea')?.value, 'unsaved draft');
    const save = [...env.element.querySelectorAll('button')].find(
      (item) => item.textContent === '保存',
    );
    assert.equal(save?.disabled, true);
  } finally {
    await env.close();
  }
});

test('drafts stay in their project path, retain conflict baselines and disappear after discard', async () => {
  const env = await environment();
  const { FilesView } = await import('../src/client/FilesView');
  const { AppError } = await import('../src/shared/workspace');
  const drafts = new DocumentDrafts();
  let disk = 'original';
  const writes: (string | null)[][] = [];
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    inspect: async () => snapshot(),
    save: async () => snapshot(),
    open: async () => {},
    files: async () => ({
      kind: 'files',
      files: ['a.txt', 'b.txt'].map((path) => ({ path, size: 8, modified: null })),
    }),
    file: async () => ({ kind: 'file', text: disk }),
    writeFile: async (_id, _dir, _path, _text, expected, _signal, projectPath) => {
      writes.push([expected, projectPath]);
      throw new AppError('FILE_CHANGED', 409);
    },
  };
  const mount = async (projectPath: string) => {
    await act(async () => env.root.render(null));
    await act(async () =>
      env.root.render(
        <FilesView
          workspaceId="a"
          workspacePath="C:/a"
          directory="guide"
          projectPath={projectPath}
          drafts={drafts}
          api={api}
          t={t}
          onClose={() => {}}
        />,
      ),
    );
    await flush();
    await act(async () =>
      env.element.querySelector<HTMLButtonElement>('button[data-devdoc-tip="a.txt"]')?.click(),
    );
    await flush();
  };
  const click = async (label: string) => {
    const button = [...env.dom.window.document.querySelectorAll('button')].find(
      (item) => item.textContent === label,
    );
    assert.ok(button, label);
    await act(async () => button.click());
  };
  try {
    await mount('docs');
    await click('编辑');
    const input = env.element.querySelector('textarea');
    assert.ok(input);
    const setter = Object.getOwnPropertyDescriptor(
      env.dom.window.HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    assert.ok(setter);
    await act(async () => {
      setter.call(input, 'draft for docs');
      input.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    });
    await mount('manuals');
    assert.equal(env.element.querySelector('pre')?.textContent, 'original');
    disk = 'external change';
    await mount('docs');
    assert.equal(env.element.querySelector('textarea')?.value, 'draft for docs');
    await click('保存');
    await flush();
    assert.deepEqual(writes, [['original', 'docs']]);
    assert.equal(env.element.querySelector('textarea')?.value, 'draft for docs');
    await act(async () =>
      env.element.querySelector<HTMLButtonElement>('button[data-devdoc-tip="b.txt"]')?.click(),
    );
    const discard = [
      ...env.dom.window.document.querySelectorAll<HTMLButtonElement>('dialog button'),
    ].find((item) => item.textContent === '放弃修改');
    assert.ok(discard);
    await act(async () => discard.click());
    await flush();
    await mount('docs');
    await click('编辑');
    assert.equal(env.element.querySelector('textarea')?.value, 'external change');
  } finally {
    await env.close();
  }
});

test('task notification text opens the source and dismissal never navigates', async () => {
  const env = await environment();
  const { TaskUpdates } = await import('../src/client/TaskUpdates');
  let jumps = 0;
  const shared = {
    id: 'notice',
    feature: 'design',
    location: 'docs',
    current: true,
    title: 'orders',
    label: 'failed',
    jump: () => {
      jumps++;
    },
  };
  const show = async (phase: 'active' | 'failed') => {
    const task: import('../src/client/AgentTaskTray').AgentTask =
      phase === 'active'
        ? { ...shared, phase, stop: () => {}, stopLabel: 'stop' }
        : { ...shared, phase, dismiss: () => {} };
    await act(async () =>
      env.root.render(<TaskUpdates tasks={[task]} open={false} show={() => {}} t={t} />),
    );
    await flush();
  };
  try {
    await show('active');
    await show('failed');
    const close = [...env.element.querySelectorAll('button')].find(
      (el) => el.textContent === t('taskDismissNotice'),
    );
    assert.ok(close);
    await act(async () => close.click());
    assert.equal(jumps, 0);
    assert.equal(env.element.querySelector('[role="status"]'), null);
    await show('active');
    await show('failed');
    const title = env.element.querySelector('strong');
    assert.ok(title);
    await act(async () => title.click());
    assert.equal(jumps, 1);
    assert.equal(env.element.querySelector('[role="status"]'), null);
  } finally {
    await env.close();
  }
});

test('row click forwards once, respects selections, disabled actions and independent controls', async () => {
  const env = await environment();
  const { activateRow } = await import('../src/client/Controls');
  let opens = 0;
  let stops = 0;
  try {
    await act(async () =>
      env.root.render(
        <article onClick={activateRow}>
          <span>item</span>
          <button data-row-action onClick={() => opens++}>
            open
          </button>
          <button onClick={() => stops++}>stop</button>
          <label>
            <input type="checkbox" />
            select
          </label>
        </article>,
      ),
    );
    const label = env.element.querySelector('span');
    const [open, stop] = env.element.querySelectorAll('button');
    const checkbox = env.element.querySelector('input');
    assert.ok(label && open && stop && checkbox);
    label.click();
    assert.equal(env.dom.window.document.activeElement, open);
    stop.click();
    checkbox.click();
    assert.equal(stops, 1);
    assert.ok(checkbox.checked);
    const selection = env.dom.window.getSelection();
    assert.ok(selection);
    selection.selectAllChildren(label);
    label.click();
    selection.removeAllRanges();
    open.disabled = true;
    label.click();
    assert.equal(opens, 1);
  } finally {
    await env.close();
  }
});

test('file refresh reloads tree and selected contents and protects unsaved drafts', async () => {
  const env = await environment();
  const { FilesView } = await import('../src/client/FilesView');
  let lists = 0;
  let reads = 0;
  let version = 1;
  let failReload = false;
  let resume = () => {};
  const pending = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    inspect: async () => snapshot(),
    save: async () => snapshot(),
    open: async () => {},
    files: async () => {
      lists++;
      if (lists === 2) await pending;
      return {
        kind: 'files',
        files: [
          { path: 'a.txt', size: 8, modified: null },
          ...(version > 1 ? [{ path: 'new.txt', size: 8, modified: null }] : []),
        ],
      };
    },
    file: async () => {
      reads++;
      if (reads === 2) await pending;
      if (failReload) throw new Error('read failed');
      return { kind: 'file', text: `version ${version}` };
    },
  };
  const click = async (label: string) => {
    const scope = env.dom.window.document.querySelector('dialog') ?? env.dom.window.document;
    const button = [...scope.querySelectorAll('button')].find(
      (el) => el.getAttribute('aria-label') === label || el.textContent === label,
    );
    assert.ok(button, label);
    await act(async () => button.click());
    await flush();
  };
  try {
    await act(async () =>
      env.root.render(
        <FilesView workspaceId="a" directory="guide" api={api} t={t} onClose={() => {}} />,
      ),
    );
    await flush();
    await act(async () =>
      env.element.querySelector<HTMLButtonElement>('button[data-devdoc-tip="a.txt"]')?.click(),
    );
    await flush();
    const first = env.element.querySelector('button[data-devdoc-tip="a.txt"]');
    const content = env.element.querySelector('pre');
    assert.ok(first && content);
    version = 2;
    await click('刷新文件');
    assert.equal(env.element.querySelector('button[data-devdoc-tip="a.txt"]'), first);
    assert.equal(env.element.querySelector('pre'), content);
    assert.equal(env.element.querySelector('[data-skeleton]'), null);
    await act(async () => resume());
    await flush();
    assert.equal(lists, 2);
    assert.equal(reads, 2);
    assert.match(env.element.querySelector('pre')?.textContent ?? '', /version 2/);
    assert.ok(env.element.querySelector('button[data-devdoc-tip="new.txt"]'));
    await click('编辑');
    const input = env.element.querySelector('textarea');
    assert.ok(input);
    const setter = Object.getOwnPropertyDescriptor(
      env.dom.window.HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    await act(async () => {
      setter?.call(input, 'draft');
      input.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    });
    version = 3;
    await click('刷新文件');
    assert.equal(lists, 3);
    assert.equal(reads, 3);
    assert.equal(env.element.querySelector('textarea'), input);
    assert.equal(env.element.querySelector('textarea')?.value, 'draft');
    await click('保留草稿');
    assert.equal(env.element.querySelector('textarea')?.value, 'draft');
    await click('重新加载磁盘版本');
    const reload = [
      ...env.dom.window.document.querySelectorAll<HTMLButtonElement>('dialog button'),
    ].find((item) => item.textContent === '重新加载磁盘版本');
    assert.ok(reload);
    failReload = true;
    await act(async () => reload.click());
    await flush();
    assert.equal(env.element.querySelector('textarea')?.value, 'draft');
    failReload = false;
    version = 4;
    await click(t('reloadDisk'));
    await click(t('reloadDisk'));
    assert.equal(env.element.querySelector('textarea')?.value, 'draft');
    await click(t('reloadDisk'));
    await click(t('reloadDisk'));
    assert.equal(reads, 6);
    assert.match(env.element.querySelector('pre')?.textContent ?? '', /version 4/);
    const latest = env.element.querySelector('pre');
    failReload = true;
    await click('刷新文件');
    assert.equal(env.element.querySelector('pre'), latest);
    assert.ok(env.element.querySelector('[role="alert"]'));
    failReload = false;
    await click('重试');
    assert.equal(env.element.querySelector('[role="alert"]'), null);
  } finally {
    await env.close();
  }
});

test('footer without a session opens a standalone workspace panel and restores focus', async () => {
  const env = await environment();
  const { Trigger } = await import('../src/client/Trigger');
  let opens = 0;
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: null }),
    inspect: async () => snapshot(),
    save: async () => snapshot(),
    open: async () => {},
  };
  try {
    await act(async () =>
      env.root.render(
        <Trigger
          useSurface={useAnchoredSurface}
          wide
          t={t}
          api={api}
          open={() => {
            opens++;
          }}
          useMounted={(select) => select(undefined)}
        />,
      ),
    );
    const button = env.element.querySelector('button');
    assert.ok(button);
    await act(async () =>
      button.dispatchEvent(new env.dom.window.MouseEvent('mouseover', { bubbles: true })),
    );
    assert.equal(env.dom.window.document.querySelector('[role="tooltip"]'), null);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 410));
    });
    await flush();
    const tooltip = env.dom.window.document.querySelector('[role="tooltip"]');
    assert.ok(tooltip);
    assert.match(tooltip.textContent ?? '', /个文档目录/);
    assert.doesNotMatch(tooltip.textContent ?? '', /请选择一个会话/);
    assert.equal(env.dom.window.document.querySelector('[data-notification-tone]'), null);
    assert.equal(button.hasAttribute('title'), false);
    await act(async () => button.click());
    assert.equal(opens, 0);
    assert.equal(env.dom.window.document.querySelector('[role="tooltip"]'), null);
    const panel = env.dom.window.document.querySelector('aside[aria-label="DevDoc"]');
    assert.ok(panel);
    assert.match(panel.textContent ?? '', /工作区/);
    const close = panel.querySelector('header button');
    assert.ok(close instanceof env.dom.window.HTMLButtonElement);
    await act(async () => close.click());
    assert.equal(panel.isConnected, false);
    assert.equal(env.dom.window.document.activeElement, button);
  } finally {
    await env.close();
  }
});

test('model test survives panel unmount, hides results across workspaces and replays once', async () => {
  const env = await environment();
  const { AgentProbe } = await import('../src/client/AgentProbe');
  const { ProbeContext } = await import('../src/client/probes');
  const props = probeProps();
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let calls = 0;
  let active: AbortSignal | undefined;
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: null }),
    inspect: async () => snapshot(),
    save: async () => snapshot(),
    open: async () => {},
    testSubagent: async function* (_input, signal) {
      active = signal;
      calls++;
      yield { phase: 'executing', elapsedMs: 10 };
      await pending;
      yield { phase: 'completed', elapsedMs: 100, reply: 'DEV_DOC_OK' };
    },
  };
  const render = (workspaceId: string) =>
    act(async () =>
      env.root.render(
        <ProbeContext.Provider value={props}>
          <AgentProbe
            api={api}
            t={t}
            disabled={false}
            input={{ workspaceId, selection: { provider: 'test', model: 'm' } }}
          />
        </ProbeContext.Provider>,
      ),
    );
  try {
    await render('a');
    await act(async () =>
      env.element.querySelector<HTMLButtonElement>('button:not([aria-label])')?.click(),
    );
    assert.equal(calls, 1);
    await act(async () => env.root.render(null));
    assert.equal(active?.aborted, false);
    await render('a');
    assert.match(env.element.textContent ?? '', /正在等待模型回复/);
    await render('b');
    await act(async () => finish());
    assert.doesNotMatch(env.element.textContent ?? '', /DEV_DOC_OK/);
    await render('a');
    assert.match(env.element.textContent ?? '', /DEV_DOC_OK/);
    assert.equal(calls, 1);
  } finally {
    finish();
    await env.close();
  }
});

test('Basic settings save by scope, retain failed drafts and cancel by rereading', async () => {
  const env = await environment();
  const { Panel } = await import('../src/client/Panel');
  const { AppError } = await import('../src/shared/workspace');
  let config = { requestTimeoutMs: 15000, startupTimeoutMs: 10000 };
  const paths = new Map([
    ['a', 'docs'],
    ['b', 'notes'],
  ]);
  let failPath = true;
  let configWrites = 0;
  const probes: Parameters<Api['testSubagent']>[0][] = [];
  const external: Parameters<Api['testDelegation']>[0][] = [];
  let discoveryFailed = false;
  let registered = true;
  let finishProbe!: () => void;
  const pendingProbe = new Promise<void>((resolve) => {
    finishProbe = resolve;
  });
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    inspect: async (workspace) => snapshot(paths.get(workspace) ?? 'docs'),
    settings: async () => ({ ...config }),
    delegationProviders: async () => {
      if (discoveryFailed) throw new Error('Service detached');
      return [
        {
          provider: 'codex',
          label: 'Codex',
          capabilities: registered ? ['agentOptions'] : [],
          status: registered ? 'available' : 'missing',
        },
        { provider: 'claude-code', label: 'Claude Code', capabilities: [], status: 'available' },
        { provider: 'acp', label: 'ACP', capabilities: [], status: 'missing' },
      ];
    },
    testDelegation: async function* (input, signal) {
      external.push(input);
      yield { phase: 'executing', elapsedMs: 20 };
      if (external.length === 1) {
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        return;
      }
      if (external.length === 2) yield { phase: 'completed', elapsedMs: 432, reply: 'EXTERNAL_OK' };
      else yield { phase: 'failed', elapsedMs: 100, code: 'AGENT_UNAVAILABLE' };
    },
    testSubagent: async function* (input, signal) {
      probes.push(input);
      yield { phase: 'executing', elapsedMs: 10 };
      if (probes.length === 1) await pendingProbe;
      else if (probes.length === 2) {
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        return;
      } else {
        if (probes.length === 3)
          yield { phase: 'failed', elapsedMs: 120000, code: 'EXECUTION_TIMEOUT' };
        else
          yield {
            phase: 'failed',
            elapsedMs: 590,
            code: 'MODEL_FAILED',
            detail: 'PI_AI_ERROR\napi API error (404): <b>bad_response_status_code</b>',
          };
        return;
      }
      yield { phase: 'completed', elapsedMs: 1234, reply: 'DEV_DOC_OK' };
    },
    agentModels: async () => ({
      default: { provider: 'a', model: 'm' },
      partial: false,
      models: [
        { provider: 'a', providerName: 'A', model: 'm', name: 'Same', efforts: [] },
        {
          provider: 'b',
          providerName: 'B',
          model: 'm',
          name: 'Same',
          efforts: [
            { id: 'deep', name: 'Deep' },
            { id: 'low', name: 'Low' },
          ],
          defaultEffort: 'low',
        },
      ],
    }),
    saveSettings: async (candidate, expected) => {
      assert.deepEqual(expected, config);
      configWrites++;
      config = { ...candidate };
      return { ...config };
    },
    save: async (workspace, path) => {
      if (failPath) throw new AppError('INVALID_PATH');
      paths.set(workspace, path);
      return snapshot(path);
    },
    open: async () => {},
  };
  const button = (name: string) => {
    const value = [...env.element.querySelectorAll<HTMLButtonElement>('button')].find(
      (el) => el.getAttribute('aria-label') === name || el.textContent === name,
    );
    assert.ok(value, name);
    return value;
  };
  const inputs = () => [...env.element.querySelectorAll<HTMLInputElement>('form input')];
  const submit = async () => {
    await act(async () =>
      env.element
        .querySelector('form')
        ?.dispatchEvent(new env.dom.window.Event('submit', { bubbles: true, cancelable: true })),
    );
    await flush();
  };
  try {
    await act(async () =>
      env.root.render(<Panel {...probeProps()} sessionId="a" api={api} t={t} />),
    );
    await flush();
    await act(async () => button('设置').click());
    await flush();
    assert.equal(env.element.querySelector('[role="tab"]')?.textContent, '基础');
    assert.deepEqual(
      inputs().map((input) => input.value),
      ['docs', '', '15000', '10000'],
    );
    assert.equal(button('保存').disabled, true);
    await setInput(env, inputs()[0], 'guides');
    await setInput(env, inputs()[2], '5000');
    await setInput(env, inputs()[1], 'alice');
    assert.equal(button('文件').disabled, true);
    assert.equal(selector(env, 0)?.disabled, false);
    await choose(env, 0, 'b');
    await flush();
    const switchPrompt = env.dom.window.document.querySelector('dialog');
    assert.match(switchPrompt?.textContent ?? '', /将切换到/);
    const back = switchPrompt?.querySelector<HTMLButtonElement>('[data-initial-focus]');
    assert.ok(back);
    await act(async () => back.click());
    assert.equal(inputs()[0].value, 'guides');
    const confirmPath = async () => {
      const apply = [
        ...env.dom.window.document.querySelectorAll<HTMLButtonElement>('dialog button'),
      ].find((el) => el.textContent === '确认修改');
      assert.ok(apply);
      await act(async () => apply.click());
      await flush();
    };
    await submit();
    assert.equal(configWrites, 0);
    await confirmPath();
    assert.equal(configWrites, 1);
    assert.equal(paths.get('a'), 'docs');
    assert.equal(inputs()[0].value, 'guides', 'Failed path draft is preserved');
    assert.match(env.element.querySelector('[role="alert"]')?.textContent ?? '', /有效/);
    assert.equal(env.dom.window.document.querySelector('[data-notification-tone="success"]'), null);
    failPath = false;
    await submit();
    await confirmPath();
    assert.equal(configWrites, 1, 'Successful global configuration is not replayed');
    assert.equal(paths.get('a'), 'guides');
    assert.equal(button('保存').disabled, true);
    assert.equal(button('文件').disabled, false);
    await setInput(env, inputs()[3], '25000');
    await act(async () => button('取消').click());
    await flush();
    assert.equal(inputs()[3].value, '10000');
    await choose(env, 0, 'b');
    await flush();
    assert.deepEqual(
      inputs().map((input) => input.value),
      ['notes', 'alice', '5000', '10000'],
    );
    assert.equal(paths.get('a'), 'guides');
    const pick = async (label: string, value: string) => {
      await act(async () => button(label).click());
      const row = [
        ...env.dom.window.document.querySelectorAll<HTMLButtonElement>('[role="option"]'),
      ].find((option) => option.textContent?.startsWith(value));
      assert.ok(row, value);
      await act(async () => row.click());
    };
    assert.equal(button('推理强度').disabled, true);
    await pick('Subagent 模型', 'Same · B');
    assert.equal(button('推理强度').dataset.value, 'low');
    await pick('推理强度', 'Deep');
    const runProbe = async () => {
      await act(async () => button('测试').click());
      await flush();
    };
    await runProbe();
    assert.deepEqual(probes, [
      {
        workspaceId: 'b',
        selection: { provider: 'b', model: 'm', reasoningEffort: 'deep' },
      },
    ]);
    assert.match(env.element.textContent ?? '', /正在等待模型回复/);
    assert.equal(button('推理强度').disabled, false);
    assert.equal(button('保存').disabled, false);
    await act(async () => finishProbe());
    await flush();
    assert.match(env.element.textContent ?? '', /耗时 1\.23 秒/);
    assert.match(env.element.textContent ?? '', /DEV_DOC_OK/);
    await pick('推理强度', 'Low');
    assert.doesNotMatch(env.element.textContent ?? '', /DEV_DOC_OK/);
    await runProbe();
    await act(async () => button('停止测试').click());
    await flush();
    assert.match(env.element.textContent ?? '', /已停止等待/);
    await runProbe();
    assert.match(env.element.textContent ?? '', /测试超时/);
    await runProbe();
    const errorText = env.element.querySelector('[role="alert"] pre');
    assert.equal(
      errorText?.textContent,
      'PI_AI_ERROR\napi API error (404): <b>bad_response_status_code</b>',
    );
    assert.equal(errorText?.children.length, 0);
    assert.match(env.element.textContent ?? '', /耗时 0\.59 秒/);
    assert.equal(configWrites, 1, 'Testing never writes plugin settings');
    await pick('推理强度', 'Deep');
    assert.doesNotMatch(env.element.textContent ?? '', /PI_AI_ERROR/);
    await submit();
    assert.deepEqual(Reflect.get(config, 'subagentModel'), {
      provider: 'b',
      model: 'm',
      reasoningEffort: 'deep',
    });
    await pick('Subagent 模型', 'Same · A');
    assert.equal(button('推理强度').disabled, true);
    await act(async () => button('取消').click());
    await flush();
    assert.equal(button('推理强度').dataset.value, 'deep');
    await pick('Subagent 模型', '跟随 DSH 默认模型');
    await submit();
    assert.equal(Reflect.get(config, 'subagentModel'), undefined);
    assert.equal(external.length, 0);
    assert.equal(button('测试后端').disabled, true);
    const beforeTest = configWrites;
    await pick('委托后端', 'Claude Code');
    await act(async () => button('测试后端').click());
    assert.deepEqual(external, [{ workspaceId: 'b', provider: 'claude-code' }]);
    assert.match(env.element.textContent ?? '', /正在等待后端回复/);
    assert.equal(button('测试').disabled, true);
    await pick('委托后端', '未选择');
    await act(async () => button('停止测试').click());
    await flush();
    assert.equal(button('保存').disabled, true);
    await pick('委托后端', 'Codex');
    await act(async () => button('测试后端').click());
    assert.equal(configWrites, beforeTest);
    assert.match(env.element.textContent ?? '', /EXTERNAL_OK/);
    assert.match(env.element.textContent ?? '', /回复与预期的 DEV_DOC_OK 不符/);
    assert.match(env.element.textContent ?? '', /按自身权限访问当前工作区/);
    assert.match(env.element.textContent ?? '', /本次不传入.*agentOptions/);
    assert.match(env.element.textContent ?? '', /耗时 0\.43 秒/);
    registered = false;
    await act(async () => button('刷新后端').click());
    assert.equal(button('测试后端').disabled, true);
    assert.doesNotMatch(env.element.textContent ?? '', /EXTERNAL_OK/);
    registered = true;
    await act(async () => button('刷新后端').click());
    await submit();
    assert.equal(Reflect.get(config, 'delegationProvider'), 'codex');
    assert.equal(external.length, 2, 'Saving does not run a test');
    await pick('委托后端', 'Claude Code');
    assert.doesNotMatch(env.element.textContent ?? '', /EXTERNAL_OK/);
    await act(async () => button('取消').click());
    await flush();
    assert.equal(button('委托后端').dataset.value, 'codex');
    await act(async () => button('测试后端').click());
    assert.match(env.element.textContent ?? '', /委托后端不可用/);
    discoveryFailed = true;
    await act(async () => button('刷新后端').click());
    assert.match(env.element.textContent ?? '', /无法读取委托后端/);
    assert.equal(button('测试后端').disabled, true);
    await pick('委托后端', '未选择');
    await submit();
    assert.equal(Reflect.get(config, 'delegationProvider'), undefined);
    discoveryFailed = false;
    await act(async () => button('刷新后端').click());
    assert.equal(button('委托后端').disabled, false);
    assert.equal(external.length, 3);
  } finally {
    await env.close();
  }
});

test('navigation lock owners preserve concurrent edits and independent release', () => {
  const locks = new NavigationLocks();
  const left = Symbol('viewer'),
    right = Symbol('other-entry');
  const file: NavigationLock = {
    workspace: { id: 'a', title: 'Workspace A' },
    feature: 'File viewer',
    resource: { kind: 'file', path: 'docs/plan.md' },
    state: 'dirty',
  };
  const other: NavigationLock = {
    ...file,
    feature: 'Another editor',
    resource: { kind: 'file', path: 'docs/design.md' },
  };
  let notifications = 0;
  const unsubscribe = locks.subscribe(() => notifications++);
  const empty = locks.getSnapshot();
  locks.report(left, file);
  const first = locks.getSnapshot();
  locks.report(right, other);
  assert.equal(empty.length, 0);
  assert.equal(first.length, 1);
  assert.equal(locks.getSnapshot().length, 2);
  locks.report(left, { ...file, state: 'saving' });
  assert.equal(locks.getSnapshot()[0].state, 'saving');
  locks.report(left, file);
  assert.equal(locks.getSnapshot()[0].state, 'dirty', 'Failed save retains its lock');
  locks.report(left, null);
  assert.equal(locks.isLocked(), true, 'Releasing one entry cannot unlock another entry');
  assert.deepEqual(locks.getSnapshot(), [other]);
  locks.report(left, null);
  assert.equal(locks.isLocked(), true);
  locks.report(right, null);
  assert.equal(locks.isLocked(), false);
  assert.equal(new NavigationLocks().isLocked(), false);
  unsubscribe();
  locks.report(left, file);
  assert.equal(notifications, 6);
});

test('editing entries clean up their own locks and ignore late reports after unmount', async () => {
  const env = await environment();
  const locks = new NavigationLocks();
  const reporters = new Map<string, (entry: NavigationLock | null) => void>();
  const entry: NavigationLock = {
    workspace: { id: 'a', title: 'Workspace A' },
    feature: 'Editor',
    resource: { kind: 'file', path: 'docs/plan.md' },
    state: 'dirty',
  };
  function Owner({ name }: { name: string }) {
    const report = useNavigationLock();
    React.useLayoutEffect(() => {
      reporters.set(name, report);
      report({ ...entry, feature: name });
    }, [name, report]);
    return null;
  }
  async function render(left: boolean) {
    await act(async () =>
      env.root.render(
        <React.StrictMode>
          <NavigationLockContext.Provider value={locks}>
            {left && <Owner key="left" name="left" />}
            <Owner key="right" name="right" />
          </NavigationLockContext.Provider>
        </React.StrictMode>,
      ),
    );
  }
  try {
    await render(true);
    assert.equal(locks.getSnapshot().length, 2);
    const late = reporters.get('left');
    assert.ok(late);
    await render(false);
    assert.equal(locks.getSnapshot().length, 1);
    assert.equal(locks.getSnapshot()[0].feature, 'right');
    late(entry);
    assert.equal(locks.getSnapshot().length, 1, 'Unmounted entry cannot recreate its lock');
  } finally {
    await env.close();
  }
  assert.equal(locks.isLocked(), false);
});

test('runtime presentation preserves readiness and failure priority', () => {
  const runtime = {
    running: false,
    starting: false,
    version: null,
    pythonPath: 'python',
    rootDir: '',
    error: null,
  };
  const cases = [
    {
      ready: true,
      operation: 'start',
      runtime: { ...runtime, error: 'OV_NOT_INSTALLED' },
      configured: true,
      state: 'ovServiceReady',
      tone: 'success',
    },
    {
      ready: false,
      operation: 'start',
      runtime,
      configured: false,
      state: 'ovRuntimeStarting',
      tone: 'warning',
    },
    {
      ready: false,
      operation: '',
      runtime: { ...runtime, error: 'OV_NOT_INSTALLED' },
      configured: true,
      state: 'ovNotInstalled',
      tone: 'error',
    },
    {
      ready: false,
      operation: '',
      runtime,
      configured: false,
      state: 'ovConfigurationRequired',
      tone: undefined,
    },
    {
      ready: false,
      operation: '',
      runtime: { ...runtime, running: true },
      configured: true,
      state: 'ovNotReady',
      tone: 'warning',
    },
    {
      ready: false,
      operation: '',
      runtime: { ...runtime, version: '1.0' },
      configured: true,
      state: 'ovRuntimeStopped',
      tone: undefined,
    },
  ];
  for (const item of cases)
    assert.deepEqual(
      runtimePresentation(
        'managed',
        item.ready,
        item.operation,
        item.runtime,
        item.configured,
        undefined,
      ),
      { state: item.state, statusTone: item.tone },
    );
  assert.equal(
    runtimePresentation('remote', false, '', undefined, true, undefined).state,
    'ovRuntimeUnknown',
  );
});

test('Writing and the design stage share the editor, restore separate drafts and save branch filenames', async () => {
  const env = await environment();
  const { WritingDocument } = await import('../src/client/WritingDocument');
  const { OpenVikingContext } = await import('../src/client/OpenVikingContext');
  const { openVikingApi } = await import('../src/client/openvikingApi');
  const disk = new Map<string, string>();
  const writes: unknown[][] = [];
  const drafts = new DocumentDrafts();
  let closed = 0;
  const branch = 'hotfix/alice/2026-12-17-topic';
  let matchedDirectory = 'guide';
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    inspect: async () => snapshot(),
    save: async () => snapshot(),
    open: async () => {},
    context: async () =>
      creationContext({
        branch,
        existingDirectory: matchedDirectory,
        identity: { branchKind: 'hotfix', developer: 'alice', date: '2026-12-17', title: 'topic' },
      }),
    files: async () => ({
      kind: 'files',
      files: [...disk.keys()].map((path) => ({ path, size: 0, modified: null })),
    }),
    file: async (_id, _dir, path) => ({ kind: 'file', text: disk.get(path) ?? '' }),
    writeFile: async (id, dir, path, text, expected, _signal, project, expectedBranch) => {
      writes.push([id, dir, path, text, expected, project, expectedBranch]);
      assert.equal(expected, disk.get(path) ?? null);
      disk.set(path, text);
      return { kind: 'file', text };
    },
  };
  const click = async (text: string) => {
    const button = [...env.dom.window.document.querySelectorAll('button')].find(
      (item) => item.textContent === text,
    );
    assert.ok(button, text);
    await act(async () => button.click());
    await flush();
  };
  const change = async (text: string) => {
    const input = env.element.querySelector('textarea');
    assert.ok(input);
    const setter = Object.getOwnPropertyDescriptor(
      env.dom.window.HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    assert.ok(setter);
    await act(async () => {
      setter.call(input, text);
      input.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    });
  };
  const render = async (docType: 'requirement' | 'design') => {
    await act(async () =>
      env.root.render(
        <OpenVikingContext.Provider
          value={{
            ...openVikingApi,
            settings: async () => ({
              configured: false,
              hasApiKey: false,
              revision: 'test',
              settings: defaultOpenViking,
            }),
          }}
        >
          <WritingDocument
            docType={docType}
            sourcePath={docType === 'design' ? designFor('topic-需求文档.md') : undefined}
            workspaceId="a"
            workspacePath="C:/a"
            workspaceTitle="A"
            projectPath="docs"
            directory="guide"
            drafts={drafts}
            api={api}
            t={t}
            onClose={() => {
              closed++;
            }}
            onSaved={() => {}}
            onConfigureOpenViking={() => {}}
          />
        </OpenVikingContext.Provider>,
      ),
    );
    await flush();
  };
  try {
    disk.set('topic-需求文档.md', '# Original');
    await render('requirement');
    assert.equal(env.element.querySelector('[aria-label="文档类型"]'), null);
    assert.match(env.element.textContent ?? '', /topic-需求文档.md/);
    await click('源码');
    await change('# Requirement draft');
    matchedDirectory = 'another-project';
    await render('design');
    assert.match(env.element.textContent ?? '', /topic-技术方案.md/);
    await click('源码');
    assert.ok(env.element.textContent?.includes(t('writingOffBranch')));
    const dirty = () => env.element.querySelector('nav [role="img"][aria-label="有未保存的修改"]');
    assert.equal(dirty(), null);
    await change('# Design draft');
    assert.ok(dirty());
    assert.equal(disk.has('topic-技术方案.md'), false);
    matchedDirectory = 'guide';
    await render('requirement');
    assert.equal(env.element.querySelector('textarea')?.value, '# Requirement draft');
    await render('design');
    assert.equal(env.element.querySelector('textarea')?.value, '# Design draft');
    matchedDirectory = 'another-project';
    await click('保存');
    assert.equal(writes.length, 0);
    assert.ok(dirty());
    assert.equal(env.element.querySelector('textarea')?.value, '# Design draft');
    matchedDirectory = 'guide';
    await click('保存');
    assert.deepEqual(writes[0], [
      'a',
      'guide',
      'topic-技术方案.md',
      '# Design draft',
      null,
      'docs',
      branch,
    ]);
    assert.equal(dirty(), null);
    await change('# Updated design');
    await click('保存');
    assert.equal(writes[1]?.[4], '# Design draft');
    await render('requirement');
    assert.equal(env.element.querySelector('textarea')?.value, '# Requirement draft');
    await click('取消');
    assert.ok(env.dom.window.document.querySelector('dialog'));
    assert.equal(closed, 0);
    const discard =
      env.dom.window.document.querySelector<HTMLButtonElement>(
        'dialog button[data-tone="danger"]',
      ) ??
      [...env.dom.window.document.querySelectorAll<HTMLButtonElement>('dialog button')].find(
        (item) => item.textContent === '放弃修改',
      );
    assert.ok(discard);
    await act(async () => discard.click());
    assert.equal(closed, 1);
  } finally {
    await env.close();
  }
});

test('Writing reports an unsupported branch without inventing a filename or creating a file', async () => {
  const env = await environment();
  const { WritingDocument } = await import('../src/client/WritingDocument');
  let fileCalls = 0;
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    inspect: async () => snapshot(),
    save: async () => snapshot(),
    open: async () => {},
    context: async () => creationContext(),
    files: async () => {
      fileCalls++;
      return { kind: 'files', files: [] };
    },
  };
  try {
    await act(async () =>
      env.root.render(
        <WritingDocument
          docType="requirement"
          workspaceId="a"
          workspacePath="C:/a"
          workspaceTitle="A"
          projectPath="docs"
          directory="guide"
          drafts={new DocumentDrafts()}
          api={api}
          t={t}
          onClose={() => {}}
          onSaved={() => {}}
          onConfigureOpenViking={() => {}}
        />,
      ),
    );
    await flush();
    assert.match(env.element.querySelector('[role="alert"]')?.textContent ?? '', /分支/);
    assert.equal(fileCalls, 1, 'check for an existing file before refusing an unsupported branch');
    assert.equal(env.element.querySelector('textarea'), null);
    assert.equal(
      [...env.element.querySelectorAll('button')].some((button) => button.textContent === '保存'),
      false,
    );
  } finally {
    await env.close();
  }
});

test('sidebar gates document features by directory, toggles and replaces one active feature', async () => {
  const env = await environment();
  const { Panel } = await import('../src/client/Panel');
  let fileCalls = 0;
  let contextCalls = 0;
  const api: Api = {
    ...unusedActions,
    catalog: async (session) => ({ workspaces, currentWorkspaceId: session === 'b' ? 'b' : 'a' }),
    inspect: async () => snapshot(),
    save: async () => snapshot(),
    open: async () => {},
    context: async () => {
      contextCalls++;
      return creationContext({ existingDirectory: 'guide' });
    },
    files: async () => {
      fileCalls++;
      return { kind: 'files', files: [] };
    },
  };
  const button = (label: string) => {
    const target = env.element.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    assert.ok(target);
    return target;
  };
  const click = async (label: string) => {
    await act(async () => button(label).click());
    await flush();
  };
  const pressed = () =>
    [...env.element.querySelectorAll('nav[aria-label="文档操作"] button[aria-pressed="true"]')].map(
      (item) => item.getAttribute('aria-label'),
    );
  try {
    await act(async () => env.root.render(<Panel sessionId="a" api={api} t={t} />));
    await flush();
    const rail = env.element.querySelector('nav[aria-label="文档操作"]');
    assert.ok(rail);
    assert.deepEqual(
      [...rail.querySelectorAll('button')].map((item) => item.getAttribute('aria-label')),
      ['总览', '需求', '文件', '新建', '规范库', '设置'],
    );
    assert.equal(env.element.querySelector('button[aria-label="写作"]'), null);
    assert.equal(button('文件').getAttribute('aria-disabled'), 'true');
    await click('文件');
    assert.match(
      env.dom.window.document.querySelector('[data-notification-tone="warning"]')?.textContent ??
        '',
      /请先选择文档目录/,
    );
    assert.deepEqual(pressed(), []);
    assert.equal(fileCalls, 0);
    assert.equal(contextCalls, 1);
    await choose(env, 1, 'guide');
    await flush();
    assert.equal(button('文件').getAttribute('aria-disabled'), 'false');
    assert.equal(button('写作').getAttribute('aria-disabled'), 'false');
    assert.deepEqual(pressed(), ['文件']);
    await click('文件');
    assert.deepEqual(pressed(), []);
    assert.equal(env.element.querySelector('section[aria-label="文件预览"]'), null);
    await click('文件');
    assert.deepEqual(pressed(), ['文件']);
    assert.ok(!rail.contains(button('写作')));
    await click('写作');
    assert.equal(button('写作').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(pressed(), ['需求']);
    assert.equal(env.element.querySelector('section[aria-label="文件预览"]'), null);
    assert.ok(env.element.querySelector('section[aria-label="写作"]'));
    await click('写作');
    assert.deepEqual(pressed(), []);
    assert.equal(env.element.querySelector('section[aria-label="写作"]'), null);
    await click('设置');
    assert.deepEqual(pressed(), ['设置']);
    await click('设置');
    assert.deepEqual(pressed(), []);
    await click('新建');
    assert.deepEqual(pressed(), []);
    await chooseNewLocal(env.dom.window.document);
    assert.ok(env.dom.window.document.querySelector('dialog'));
    const beforeClose = contextCalls;
    await click('新建');
    await chooseNewLocal(env.dom.window.document);
    assert.deepEqual(pressed(), []);
    assert.equal(contextCalls, beforeClose);
    await click('定位');
    assert.deepEqual(pressed(), ['需求']);
    await click('定位');
    assert.deepEqual(pressed(), ['需求']);
    await click('设置');
    await click('文件');
    assert.deepEqual(pressed(), ['文件']);
    assert.equal(env.element.querySelector('[role="tablist"]'), null);
    await act(async () => env.root.render(<Panel sessionId="b" api={api} t={t} />));
    await flush();
    assert.equal(button('文件').getAttribute('aria-disabled'), 'false');
    assert.equal(button('写作').getAttribute('aria-disabled'), 'false');
  } finally {
    await env.close();
  }
});

test('rule runs coalesce repeated saves and survive panel subscriptions without retaining a page', async () => {
  assert.equal(designFor('a-需求文档.md'), 'a-技术方案.md');
  assert.equal(designFor('需求文档.md'), '技术方案.md');
  assert.equal(requirementFor('a-技术方案.md'), 'a-需求文档.md');
  assert.equal(requirementFor('a-需求文档.md'), 'a-需求文档.md');
  assert.equal(requirementFor('技术方案.md'), '需求文档.md');
  assert.equal(requirementFor('sub/技术方案.md'), undefined);
  assert.equal(requirementFor('a-适用规范.md'), undefined);
  const target = {
    workspaceId: 'w',
    directory: 'guide',
    path: 'a-需求文档.md',
    expectedProjectPath: 'docs',
  };
  const key = ruleKey('a', target);
  const records: { signal: AbortSignal; finish: () => void }[] = [];
  const runs = new RuleRuns(async (_command, signal, report) => {
    report({ phase: 'thinking', output: 0, reasoning: 12 });
    await new Promise<void>((finish) => records.push({ signal, finish }));
    return { selected: [], added: [], snapshot: null, warning: 'noScope', evidence: [] };
  });
  const unsubscribe = runs.subscribe(() => {});
  const first = runs.start('a', target, 'parse');
  unsubscribe();
  assert.equal(records[0].signal.aborted, false);
  assert.equal(runs.pending('a', target), first);
  assert.equal(runs.pending('a', target), first);
  const second = runs.start('a', target, 'parse');
  const third = runs.start('a', target, 'parse');
  assert.equal(await second, undefined);
  assert.equal(records[0].signal.aborted, true);
  assert.equal(runs.getSnapshot().get(key)?.phase, 'queued');
  records[0].finish();
  assert.equal(await first, undefined);
  assert.equal(records.length, 2);
  const active = runs.getSnapshot().get(key);
  assert.equal(active?.phase === 'running' && active.run.activity?.reasoning, 12);
  const other = runs.start('b', target, 'parse');
  assert.equal(records.length, 3);
  records[1].finish();
  await third;
  const done = runs.getSnapshot().get(key);
  assert.equal(done?.phase, 'done');
  assert.ok(done && !('snapshot' in done));
  assert.equal(runs.pending('a', target), undefined);
  runs.close();
  assert.equal(records[2].signal.aborted, true);
  records[2].finish();
  assert.equal(await other, undefined);
  assert.equal(runs.getSnapshot().size, 0);
});
test('a failed standards analysis remains observable and does not block retry', async () => {
  const target = {
    workspaceId: 'w',
    directory: 'guide',
    path: 'a-需求文档.md',
    expectedProjectPath: 'docs',
  };
  let count = 0;
  const runs = new RuleRuns(async () => {
    if (!count++) throw Error('unavailable');
    return { selected: [], added: [], snapshot: null, warning: 'noDocument', evidence: [] };
  });
  await assert.rejects(runs.start('a', target, 'parse'), /unavailable/);
  assert.equal(runs.getSnapshot().get(ruleKey('a', target))?.phase, 'failed');
  await runs.start('a', target, 'parse');
  assert.equal(runs.getSnapshot().get(ruleKey('a', target))?.phase, 'done');
  runs.close();
});

test('calendar accepts caller bounds, disables Today outside them and prevents crossing an edge', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2027-02-15T12:00:00+08:00') });
  const env = await environment();
  const { DatePicker } = await import('../src/client/DatePicker');
  const picked: string[] = [];
  try {
    await act(async () =>
      env.root.render(
        <DatePicker
          id="archive"
          minYear={1965}
          maxYear={1965}
          value="1965-01-01"
          t={t}
          onChange={(value) => picked.push(value)}
        />,
      ),
    );
    const trigger = env.element.querySelector('button');
    assert.ok(trigger);
    await act(async () => trigger.click());
    const dialog = env.dom.window.document
      .querySelector('[role="grid"]')
      ?.closest('[role="group"]');
    assert.ok(dialog);
    assert.equal(
      [...dialog.querySelectorAll('button')].find((el) => el.textContent === t('calendarToday'))
        ?.disabled,
      true,
    );
    assert.equal(
      dialog.querySelector<HTMLButtonElement>('[aria-label="' + t('calendarPrevious') + '"]')
        ?.disabled,
      true,
    );
    const first = dialog.querySelector<HTMLButtonElement>('[aria-label="1965-01-01"]');
    assert.ok(first);
    await act(async () => {
      first.dispatchEvent(
        new env.dom.window.KeyboardEvent('keydown', {
          key: 'ArrowLeft',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    assert.equal(first.tabIndex, 0);
    await act(async () => first.click());
    assert.deepEqual(picked, ['1965-01-01']);
  } finally {
    await env.close();
  }
});

test('tree reveal and collapse stay within the owning tree and preserve selection', async () => {
  const env = await environment();
  const { FileTree, tree } = await import('../src/client/FileTree');
  const handle = React.createRef<import('../src/client/FileTree').FileTreeHandle>();
  const items = [{ path: 'folder/inner/a.md' }, { path: 'other/b.md' }];
  try {
    await act(async () =>
      env.root.render(
        <>
          <details open>
            <summary>Info</summary>
          </details>
          <FileTree
            treeRef={handle}
            node={tree(items)}
            active={items[0].path}
            onSelect={() => assert.fail('selection must not change')}
            renderRow={(item) => item.path}
          />
        </>,
      ),
    );
    assert.equal(env.element.querySelectorAll('ul details[open]').length, 0);
    await act(async () => handle.current?.expandAll());
    assert.equal(env.element.querySelectorAll('ul details[open]').length, 3);
    await act(async () => handle.current?.collapseAll());
    await act(async () => handle.current?.revealActive());
    assert.equal(env.element.querySelectorAll('ul details[open]').length, 2);
    assert.equal(
      env.element
        .querySelector('summary[data-devdoc-tip="other"]')
        ?.parentElement?.hasAttribute('open'),
      false,
    );
    await act(async () => handle.current?.collapseAll());
    assert.equal(env.element.querySelectorAll('ul details[open]').length, 0);
    assert.ok(env.element.querySelector('details[open] > summary')?.textContent === 'Info');
    assert.equal(
      env.element.querySelector('[aria-pressed="true"]')?.getAttribute('data-file-path'),
      items[0].path,
    );
  } finally {
    await env.close();
  }
});

test('skill settings isolate environment drafts, clear replacement secrets and send only the active scope', async () => {
  const env = await environment();
  const { SkillSettings } = await import('../src/client/SkillSettings');
  const { default: schema } = await import('../data/skills/trace-diagnose/devdoc.json');
  let wrongReply = false;
  const sent: string[] = [];
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    inspect: async () => snapshot(),
    save: async () => snapshot(),
    open: async () => {},
    request: async (command) => {
      assert.equal(command.operation, 'skillSettings');
      if (command.operation !== 'skillSettings') throw new Error();
      const r = command.request;
      if (r.action === 'list')
        return [
          { name: 'trace-diagnose', source: 'bundled', available: ['bundled'], healthy: true },
        ];
      const target = r.action === 'read' ? r : r.edit;
      if (r.action === 'save') sent.push(JSON.stringify(r.edit));
      return {
        name: target.name,
        source: target.source,
        selected: target.source,
        path: 'fixture',
        version: '1',
        latest: null,
        reusable: {},
        digest: 'a'.repeat(64),
        binding: 'b'.repeat(64),
        schema,
        mode: 'managed',
        environment: wrongReply ? 'PROD' : target.environment || 'DEV',
        revision: sent.length,
        values:
          r.action === 'read'
            ? target.environment === 'PRE'
              ? { AI_PRE_ES_URL: 'https://pre.invalid' }
              : {}
            : r.edit.values,
        configured: target.environment === 'PRE' ? ['ES_AUTH'] : [],
        files: ['SKILL.md'],
        content: 'instructions',
        project: '',
        connection: '',
        mismatch: false,
        checked: false,
      };
    },
  };
  try {
    await act(async () =>
      env.root.render(
        <SkillSettings
          workspace={workspaces[0]}
          t={t}
          api={api}
          onChange={() => {}}
          onClose={() => {}}
        />,
      ),
    );
    const click = async (label: string) => {
      const btn = Array.from(env.element.querySelectorAll('button')).find(
        (x) => x.textContent?.trim() === label,
      );
      assert.ok(btn, label);
      await act(async () => btn.click());
    };
    const url = () => {
      const input = env.element.querySelector<HTMLInputElement>('input[aria-label^="ES 地址"]');
      assert.ok(input);
      return input;
    };
    await setInput(env, url(), 'https://dev.invalid');
    await click('TEST');
    assert.equal(url().value, '');
    await click(t('skillChange'));
    const secret = env.element.querySelector<HTMLInputElement>('input[type="password"]');
    assert.ok(secret);
    await setInput(env, secret, 'unused-secret');
    await setInput(env, url(), 'https://test.invalid');
    assert.equal(env.element.querySelector('input[type="password"]'), null);
    await click(t('save'));
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0], /unused-secret|dev.invalid/);
    await click('DEV');
    assert.equal(url().value, 'https://dev.invalid');
    await click('PRE');
    const saveButton = () =>
      Array.from(env.element.querySelectorAll('button')).find(
        (x) => x.textContent?.trim() === t('save'),
      );
    await setInput(env, url(), 'https://pre.invalid/');
    assert.equal(saveButton()?.disabled, false);
    await setInput(env, url(), 'https://other.invalid');
    assert.equal(saveButton()?.disabled, true);
    assert.ok(env.element.textContent?.includes(t('skillMismatch')));
    await click(t('cancel'));
    await click('DEV');
    await click('TEST');
    wrongReply = true;
    await click('DEV');
    assert.equal(env.element.querySelector('input[aria-label^="ES 地址"]'), null);
    assert.ok(env.element.textContent?.includes(t('skillUnavailableHint')));
    await click(t('cancel'));
    assert.ok(!env.element.textContent?.includes('trace-diagnose DEV'));
    assert.equal(sent.length, 1);
  } finally {
    await env.close();
  }
});

test('settings navigation applies the same lock to clicks and keyboard shortcuts', async () => {
  const env = await environment();
  const { SettingsTabs } = await import('../src/client/SettingsTabs');
  const changes: string[] = [];
  const render = async (locked: boolean) =>
    act(async () =>
      env.root.render(
        <SettingsTabs
          id="settings"
          t={t}
          active="basic"
          dirty={locked}
          busy={false}
          onClose={() => {}}
          onChange={(tab) => changes.push(tab)}
        />,
      ),
    );
  try {
    await render(true);
    const tabs = env.element.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    const next = () =>
      tabs[0].dispatchEvent(
        new env.dom.window.KeyboardEvent('keydown', {
          key: 'ArrowRight',
          bubbles: true,
          cancelable: true,
        }),
      );
    await act(async () => {
      tabs[1].click();
      next();
    });
    assert.deepEqual(changes, []);
    await render(false);
    await act(async () => {
      tabs[1].click();
      next();
    });
    assert.deepEqual(changes, ['openViking', 'openViking']);
  } finally {
    await env.close();
  }
});

test('anchored surfaces open below until the measured height no longer fits', async () => {
  const env = await environment();
  const { verticalPlacement } = await import('../src/client/surfaceEvents');
  const { document, innerHeight } = env.dom.window;
  try {
    const place = (top: number, height: number, limit = 320) =>
      verticalPlacement({ top, bottom: top + 32 }, height, limit, 8, 6);
    // Both sides fit until the last available pixel below the trigger is used.
    const y = innerHeight - 8 - 6 - 32 - 180;
    assert.deepEqual(place(y, 180), { top: y + 38, maxHeight: 180 });
    assert.deepEqual(place(y, 181), { top: y - 187, maxHeight: 320 });
    assert.deepEqual(place(y, 400, 160), { top: y + 38, maxHeight: 160 });
    assert.deepEqual(place(innerHeight - 40, 90), { top: innerHeight - 136, maxHeight: 320 });
    // If neither fits, use the larger side without covering the frame or the anchor.
    const middle = Math.floor(innerHeight / 2);
    assert.deepEqual(place(middle, innerHeight, innerHeight), { top: 8, maxHeight: middle - 14 });
    document.documentElement.style.setProperty('--dsh-frame-overlay-top', '64px');
    assert.deepEqual(place(middle, innerHeight, innerHeight), {
      top: middle + 38,
      maxHeight: innerHeight - middle - 46,
    });
  } finally {
    await env.close();
  }
});

test('dropdown layout avoids the host frame and releases listeners after dismissal', async () => {
  const env = await environment();
  const { observeDropdown } = await import('../src/client/dropdownPosition');
  const { document } = env.dom.window;
  try {
    const anchor = document.createElement('button'),
      menu = document.createElement('div');
    env.element.append(anchor, menu);
    document.documentElement.style.setProperty('--dsh-frame-overlay-top', '64px');
    let detached = 0;
    const stop = observeDropdown(
      anchor,
      menu,
      () => {
        detached++;
      },
      { minWidth: 200 },
    );
    assert.equal(menu.style.getPropertyValue('--select-top'), '64px');
    assert.equal(menu.style.getPropertyValue('--select-width'), '200px');
    anchor.remove();
    await flush();
    assert.ok(detached > 0);
    stop();
    const count = detached;
    env.dom.window.dispatchEvent(new env.dom.window.Event('resize'));
    env.element.append(document.createElement('span'));
    await flush();
    assert.equal(detached, count);
  } finally {
    await env.close();
  }
});

test('standards failures show the cause without inventing progress or hiding real reviews', async () => {
  const env = await environment();
  const { RuleLanding } = await import('../src/client/RuleLanding');
  const base = {
    title: 'Requirement',
    loading: false,
    busy: false,
    error: '',
    onParse() {},
    onDocument() {},
    onSettings() {},
  };
  const page: import('../src/shared/applicableRules').RulePage = {
    warning: 'fallback',
    selected: [],
    added: [],
    evidence: [],
    snapshot: null,
    verification: 'missing',
    diagnostics: { confirmed: 0, unchecked: 26, issues: [{ code: 'EXECUTION_TIMEOUT' }] },
  };
  try {
    for (const locale of Object.values(dictionaries)) {
      const words: Record<string, string> = locale;
      const translate: Translate = (key, values) =>
        words[key].replace(/\{(\w+)\}/g, (_, field: string) => String(values?.[field]));
      const render = async (result: typeof page) => {
        await act(async () =>
          env.root.render(<RuleLanding {...base} page={result} t={translate} />),
        );
        return env.element.querySelector('h2')?.textContent;
      };
      assert.equal(await render(page), locale.ruleProgressFailed);
      const alert = env.element.querySelector('[role="alert"] p')?.textContent;
      assert.ok(alert && alert.startsWith(locale.EXECUTION_TIMEOUT + ' (EXECUTION_TIMEOUT)'));
      assert.equal(alert.includes(translate('basisActivity', { step: '' })), false);
      assert.equal(env.element.querySelector('button')?.textContent, locale.rulesParse);
      const review = {
        model: ['DEV-001'],
        revision: 'a'.repeat(64),
        libraryRevision: 'b'.repeat(64),
      };
      assert.equal(await render({ ...page, review }), locale.rulesStatusfallback);
      assert.equal(env.element.querySelector('[role="alert"]'), null);
      assert.equal(
        await render({ ...page, warning: 'limited', diagnostics: undefined }),
        locale.rulesStatuslimited,
      );
      assert.equal(
        await render({ ...page, warning: null, diagnostics: undefined }),
        locale.ruleNone,
      );
    }
  } finally {
    await env.close();
  }
});

test('required filters use linked IDs and actual directories without modifying the selection', async () => {
  const { ApplicableRules } = await import('../src/client/ApplicableRules');
  const env = await environment();
  const calls: string[] = [];
  const paths = ['projects/supply-demo/api.md', 'stacks/dms/api.md', 'java/api.md'];
  const selected = ['SAMPLE-001', 'SAMPLE-002', 'SAMPLE-003'];
  const render = async (missing: boolean) => {
    await act(async () =>
      env.root.render(
        <ApplicableRules
          key={String(missing)}
          workspaceId={workspaces[0].id}
          directory="guide"
          path="a-需求文档.md"
          expectedProjectPath="docs"
          t={t}
          renderLibrary={() => <div />}
          onDocument={() => {}}
          onSettings={() => {}}
          send={async (cmd) => {
            if (cmd.operation !== 'applicableRules') throw Error();
            calls.push(cmd.action);
            return {
              selected,
              required: selected,
              added: [],
              evidence: [],
              warning: null,
              snapshot: {
                revision: 'a'.repeat(64),
                catalog: { known: selected, active: selected, invalid: [], complete: true },
                files: paths.slice(0, missing ? 2 : 3).map((path, i) => ({
                  path,
                  text: '## ' + selected[i] + ' Example\n\nText',
                })),
              },
            };
          }}
        />,
      ),
    );
  };
  const rows = () =>
    Array.from(env.element.querySelectorAll('aside details code'), (el) => el.textContent);
  const click = async (label: string) => {
    const target = env.element.querySelector<HTMLButtonElement>(
      'aside button[aria-label="' + label + '"]',
    );
    assert.ok(target, label);
    await act(async () => target.click());
  };
  try {
    await render(false);
    assert.deepEqual(rows(), []);
    assert.match(env.element.textContent ?? '', /当前显示 0 \/ 3 条/);
    await click('移除筛选 隐藏 supply-demo 必读');
    assert.deepEqual(rows(), ['SAMPLE-001']);
    await click('移除筛选 隐藏 DMS 必读');
    assert.deepEqual(rows(), selected.slice(0, 2));
    await click('清空筛选');
    assert.deepEqual(rows(), selected);
    await render(true);
    assert.deepEqual(rows(), ['SAMPLE-003']);
    assert.deepEqual(calls, ['view', 'view']);
  } finally {
    await env.close();
  }
});

test('rule recovery actions target the current problem without clearing existing rules', async () => {
  const { ApplicableRules } = await import('../src/client/ApplicableRules');
  const { AppError } = await import('../src/shared/errors');
  const env = await environment();
  const selected = ['DEV-001'];
  const revision = 'a'.repeat(64);
  const actions: string[] = [];
  const button = (label: string) => {
    const matches = Array.from(env.element.querySelectorAll('button')).filter(
      (b) => b.textContent === label,
    );
    assert.equal(matches.length, 1, label);
    return matches[0];
  };
  const render = async (mode: 'expired' | 'overlap' | 'unavailable' | 'invalid' | 'noScope') => {
    await act(async () =>
      env.root.render(
        <ApplicableRules
          key={mode}
          workspaceId={workspaces[0].id}
          directory="guide"
          path="a-需求文档.md"
          expectedProjectPath="docs"
          t={t}
          renderLibrary={() => <div />}
          onDocument={() => {}}
          onSettings={() => actions.push('settings')}
          onOpenDirectory={() => actions.push('folder')}
          send={async (cmd) => {
            if (cmd.operation !== 'applicableRules') throw Error();
            if (mode === 'invalid') throw new AppError('INVALID_RULE_FILE');
            if (cmd.action !== 'view') actions.push(cmd.action);
            return {
              selected,
              added: [],
              evidence: [],
              verification: 'pending',
              snapshot:
                mode === 'unavailable'
                  ? null
                  : {
                      revision,
                      files: [{ path: 'RULES.md', text: '# Rules' }],
                      catalog: { known: selected, active: selected, invalid: [], complete: true },
                    },
              warning: mode === 'overlap' ? null : mode,
              ...(mode === 'noScope' && {
                basis: {
                  revision,
                  entries: [],
                  origin: null,
                  project: null,
                  problem: 'unsupported',
                  run: false,
                  rows: [],
                },
              }),
              ...(mode === 'overlap' && {
                review: { token: revision, revision, libraryRevision: revision, model: selected },
              }),
            };
          }}
        />,
      ),
    );
  };
  try {
    await render('expired');
    assert.ok(
      button(t('rulesParse')).parentElement?.textContent?.includes(t('rulesStatusexpired')),
    );
    await act(async () => button(t('rulesParse')).click());
    await render('overlap');
    await act(async () => button(t('ruleKeepSelection')).click());
    await render('unavailable');
    await act(async () => button(t('openOvSettings')).click());
    await render('invalid');
    await act(async () => button(t('deskOpen')).click());
    await render('noScope');
    await act(async () => button(t('basisTitle')).click());
    assert.ok(env.element.textContent?.includes('schema 2'));
    await act(async () => button(t('openOvSettings')).click());
    assert.deepEqual(actions, ['parse', 'keep', 'settings', 'folder', 'settings']);
  } finally {
    await env.close();
  }
});

test('first solution request exposes a rules rejection and links back to review', async () => {
  const { SolutionView } = await import('../src/client/SolutionView');
  const { AppError } = await import('../src/shared/errors');
  const env = await environment();
  let opened = false;
  const button = (label: string) => {
    const match = Array.from(env.element.querySelectorAll('button')).find(
      (b) => b.textContent === label,
    );
    assert.ok(match, label);
    return match;
  };
  try {
    await act(async () =>
      env.root.render(
        <SolutionView
          target={{
            workspaceId: workspaces[0].id,
            directory: 'guide',
            path: 'a-需求文档.md',
            expectedProjectPath: 'docs',
          }}
          workspace={workspaces[0].path}
          t={t}
          drafts={new DocumentDrafts()}
          readImage={async () => {
            throw Error();
          }}
          onSaved={() => {}}
          onBack={() => {}}
          onRules={() => {
            opened = true;
          }}
          send={async (cmd) => {
            if (cmd.operation !== 'solution') throw Error();
            if (cmd.action === 'generate') throw new AppError('SOLUTION_RULES');
            return {
              job: null,
              design: '',
              candidate: null,
              requirement: 'example',
              backend: 'demo',
              available: true,
              baseline: {
                kind: 'solutionBaseline',
                version: '1'.repeat(64),
                head: 'a'.repeat(40),
                branch: 'feature/demo',
                matched: true,
                exists: false,
                roots: ['src'],
              },
            };
          }}
        />,
      ),
    );
    await act(async () => button(t('solutionGenerate')).click());
    assert.ok(
      env.element.querySelector('[role="alert"]')?.textContent?.includes(t('SOLUTION_RULES')),
    );
    await act(async () => button(t('next_rules')).click());
    assert.equal(opened, true);
  } finally {
    await env.close();
  }
});

test('delivery recovery rechecks the branch and limits retries to supported stages', async () => {
  const { DeliveryBar } = await import('../src/client/DeliveryBar');
  const { BranchDelivery } = await import('../src/client/BranchDelivery');
  const env = await environment();
  const calls: string[] = [];
  const drafts = new DocumentDrafts();
  const target = {
    workspaceId: workspaces[0].id,
    directory: 'guide',
    path: 'a-需求文档.md',
    expectedProjectPath: 'docs',
  };
  const onStage = (stage: string) => calls.push(stage);
  const render = async (scenario: 'branch' | 'rules' | 'initial' | 'later') => {
    const initial = scenario === 'initial';
    const branch = scenario === 'branch';
    const send: typeof import('../src/client/api').request = async (cmd) => {
      if (cmd.operation !== 'delivery') throw Error();
      calls.push(cmd.action);
      return {
        baseline: {
          kind: 'solutionBaseline',
          version: '1'.repeat(64),
          head: 'a'.repeat(40),
          branch: 'feature/demo',
          matched: !branch,
          exists: !initial,
          roots: ['src'],
        },
        stamp: 'a'.repeat(64),
        backend: 'demo',
        ready: true,
        pending: false,
        hasDemand: true,
        hasDesign: !initial,
        compatible: !initial,
        granted: !branch,
        failed: branch ? null : scenario === 'rules' ? 'SOLUTION_RULES' : 'EXECUTION_TIMEOUT',
        state: {
          revision: 0,
          paused: false,
          automatic: !branch,
          next: branch ? 'requirement' : initial ? 'solutionDecision' : 'confirm',
          stage: initial ? 'solution' : 'taskPlan',
          reason: 'failed',
          plan: initial ? 0 : 1,
          approved: false,
          confirmed: false,
          current: false,
          drafts: [],
          impact: [],
          runs: [],
          ready: true,
          writer: null,
          events: [],
          release: null,
        },
      };
    };
    await act(async () =>
      env.root.render(
        <DeliveryBar
          key={scenario}
          t={t}
          target={target}
          workspace={workspaces[0].path}
          drafts={drafts}
          locked={false}
          send={send}
          onStage={onStage}
          consumed={() => {}}
          stage="delivery"
        >
          {branch && <BranchDelivery t={t} locked={false} onStage={onStage} />}
        </DeliveryBar>,
      ),
    );
  };
  const find = (key: string) =>
    [...env.element.querySelectorAll('button')].find((b) => b.textContent === t(key));
  const click = async (key: string) => {
    const item = find(key);
    assert.ok(item, key);
    await act(async () => item.click());
  };
  try {
    await render('branch');
    await click('chainRetry');
    assert.deepEqual(calls, ['inspect', 'inspect']);
    await render('rules');
    assert.ok(!find('chainGrant'));
    await click('next_rules');
    assert.equal(calls.at(-1), 'rules');
    await render('initial');
    assert.ok(find('chainGrant'));
    await render('later');
    assert.ok(!find('chainGrant'));
    await click('chainManual');
    assert.deepEqual(
      calls.filter((c) => c !== 'inspect'),
      ['rules', 'step'],
    );
  } finally {
    await env.close();
  }
});

test('task split links to rules on rejection and settings for an unavailable backend', async () => {
  const { TaskPlanView } = await import('../src/client/TaskPlanView');
  const { AppError } = await import('../src/shared/errors');
  const env = await environment();
  const actions: string[] = [];
  const render = async (available: boolean) =>
    act(async () =>
      env.root.render(
        <TaskPlanView
          key={String(available)}
          target={{
            workspaceId: workspaces[0].id,
            directory: 'guide',
            path: 'a-需求文档.md',
            expectedProjectPath: 'docs',
          }}
          workspace={workspaces[0].path}
          t={t}
          drafts={new DocumentDrafts()}
          onPlan={() => {}}
          onCoding={() => {}}
          coding={false}
          onSettings={() => actions.push('settings')}
          onRules={() => actions.push('rules')}
          send={async (cmd) => {
            if (cmd.operation !== 'taskPlan') throw Error();
            if (cmd.action === 'generate') throw new AppError('SOLUTION_RULES');
            return {
              baseline: {
                kind: 'solutionBaseline',
                version: '1'.repeat(64),
                head: 'a'.repeat(40),
                branch: 'feature/demo',
                matched: true,
                exists: true,
                roots: ['src'],
              },
              requirement: 'test',
              design: 'design',
              rulesRevision: 'a'.repeat(64),
              backend: 'demo',
              available,
              compatible: true,
              state: {
                job: null,
                candidate: null,
                approved: true,
                record: null,
                revision: 0,
                confirmed: null,
                history: [],
              },
            };
          }}
        />,
      ),
    );
  const click = async (key: string) => {
    const button = [...env.element.querySelectorAll('button')].find(
      (b) => b.textContent === t(key),
    );
    assert.ok(button, key);
    await act(async () => button.click());
  };
  try {
    await render(true);
    await click('planSplit');
    await click('next_rules');
    await render(false);
    await click('settings');
    assert.deepEqual(actions, ['rules', 'settings']);
  } finally {
    await env.close();
  }
});

test('a pending rule review only suppresses the notification on its own rules page', async () => {
  const { RuleContext } = await import('../src/client/ruleRuns');
  const { useTaskList } = await import('../src/client/taskModel');
  const { TaskUpdates } = await import('../src/client/TaskUpdates');
  const env = await environment();
  const workspace = workspaces[0];
  const target = {
    workspaceId: workspace.id,
    directory: 'guide',
    path: 'a-需求文档.md',
    expectedProjectPath: 'docs',
  };
  const runs = new RuleRuns(async () => ({
    selected: [],
    added: [],
    snapshot: null,
    warning: 'limited',
    evidence: [],
  }));
  function Updates({ path, viewingRules }: { path: string; viewingRules: boolean }) {
    const tasks = useTaskList({
      workspaces,
      workspaceId: workspace.id,
      projectPath: 'docs',
      directory: 'guide',
      requirementPath: path,
      viewingRules,
      t,
    });
    return <TaskUpdates tasks={tasks} open={false} show={() => {}} t={t} />;
  }
  const render = async (path: string, viewingRules: boolean) => {
    const snapshot = runs.getSnapshot();
    await act(async () =>
      env.root.render(
        <RuleContext.Provider
          value={{ workspace: workspace.path, rules: runs, useRules: (select) => select(snapshot) }}
        >
          <Updates path={path} viewingRules={viewingRules} />
        </RuleContext.Provider>,
      ),
    );
  };
  try {
    for (const [path, viewingRules] of [
      [target.path, false],
      ['b-需求文档.md', true],
      [target.path, true],
    ] as const) {
      const pending = runs.start(workspace.path, target, 'parse');
      await render(path, viewingRules);
      await pending;
      await render(path, viewingRules);
      assert.equal(
        !!env.element.querySelector('[role="status"]'),
        !viewingRules || path !== target.path,
      );
      await render(target.path, true);
      assert.equal(env.element.querySelector('[role="status"]'), null);
      assert.equal(runs.getSnapshot().get(ruleKey(workspace.path, target))?.phase, 'done');
    }
  } finally {
    runs.close();
    await env.close();
  }
});

test('dismissing a fallback is local to the exact completed run, including reads without activity', async () => {
  const target = {
    workspaceId: 'w',
    directory: 'guide',
    path: 'a-需求文档.md',
    expectedProjectPath: 'docs',
  };
  const runs = new RuleRuns(async () => ({
    selected: ['DEV-001'],
    added: [],
    snapshot: null,
    warning: 'fallback',
    evidence: [],
    diagnostics: {
      confirmed: 0,
      suggested: 1,
      issues: [{ batch: 1, attempt: 1, code: 'AGENT_UNAVAILABLE' }],
    },
  }));
  try {
    const key = ruleKey('a', target),
      other = ruleKey('b', target);
    const result = await runs.start('a', target, 'parse');
    const previous = runs.getSnapshot().get(key);
    assert.ok(previous?.phase === 'done' && previous.warning === 'fallback');
    assert.ok(previous.diagnostics && 'issues' in previous.diagnostics);
    assert.equal(previous.diagnostics.issues[0].code, 'AGENT_UNAVAILABLE');
    await runs.start('b', target, 'parse');
    await runs.start('a', target, 'parse');
    runs.dismiss(key, previous);
    const current = runs.getSnapshot().get(key);
    assert.ok(current?.phase === 'done' && current !== previous);
    runs.dismiss(key, current);
    assert.equal(runs.getSnapshot().has(key), false);
    assert.equal(runs.getSnapshot().get(other)?.phase, 'done');
    assert.deepEqual(result?.selected, ['DEV-001']);
    await runs.start('a', target, 'parse');
    assert.equal(runs.getSnapshot().get(key)?.phase, 'done');
  } finally {
    runs.close();
  }
});

test('overview preserves blockers, targets a file inside one tab and excludes browse-only tabs', async () => {
  const { aggregate, currentFlow, nextTodo, matches, workspaceKey } =
    await import('../src/client/overviewModel');
  const { useWorkTabs } = await import('../src/client/workTabs');
  const { needsRuleReview } = await import('../src/shared/applicableRules');
  const env = await environment();
  const drafts = new DocumentDrafts();
  const model = React.createRef<ReturnType<typeof useWorkTabs>>();
  function Tabs() {
    const tabs = useWorkTabs(drafts, workspaces);
    React.useImperativeHandle(model, () => tabs);
    return null;
  }
  const workspace = workspaces[0],
    directory = 'same',
    path = 'A-需求文档.md',
    project = 'docs';
  const second = 'B-需求文档.md';
  const summary = {
    directory,
    path,
    stage: 'coding',
    reason: 'blocker',
    job: null,
    version: 2,
    updated: 1,
    done: 2,
    total: 2,
  } as const;
  const other = {
    ...summary,
    path: second,
    stage: 'rules',
    reason: 'matched',
    updated: 2,
  } as const;
  const task = {
    id: 'rule',
    feature: 'rules',
    title: path,
    location: directory,
    label: 'running',
    current: false,
    destination: { workspace, directory, path, project, stage: 'rules' },
    phase: 'active',
    stop: () => {},
    stopLabel: 'stop',
  } as const;
  try {
    await act(async () => env.root.render(<Tabs />));
    await act(async () => {
      model.current?.open(
        workspace,
        project,
        'browse',
        'rules',
        undefined,
        'files',
        'read-需求文档.md',
      );
      model.current?.open(workspace, project, directory, 'coding', undefined, 'files', path);
    });
    const tabs = model.current;
    assert.ok(tabs);
    for (const rows of [
      [summary, other],
      [other, summary, other],
    ]) {
      const result = aggregate(
        workspaces,
        new Map([[workspaceKey(workspace), { project, rows }]]),
        tabs,
        [task, task],
      );
      assert.deepEqual(
        result.map((row) => row.path),
        [path, second],
      );
      assert.equal(result[0].tabId, result[1].tabId);
      assert.equal(result[0].parallel, 'rules');
      assert.equal(result[0].reason, 'blocker');
      assert.equal(result[0].stage, 'coding');
      assert.equal(result.filter((row) => matches(row, 'todo')).length, 2);
      assert.equal(result.filter((row) => matches(row, 'running')).length, 1);
      assert.equal(nextTodo(result, currentFlow(result, tabs))?.path, second);
    }
    assert.ok(
      needsRuleReview({ difference: { token: 'a'.repeat(64), add: ['DEV-001'], remove: [] } }),
    );
  } finally {
    await env.close();
  }
});
test('recovered tabs close in MRU order across roots and keep task paths local to a type', async () => {
  const env = await environment();
  const { useWorkTabs } = await import('../src/client/workTabs');
  const { decodeRecovery } = await import('../src/client/recovery');
  const drafts = new DocumentDrafts();
  const model = React.createRef<ReturnType<typeof useWorkTabs>>();
  function Tabs() {
    const tabs = useWorkTabs(drafts, workspaces);
    React.useImperativeHandle(model, () => tabs);
    return null;
  }
  const desk = () => {
    const current = model.current;
    assert.ok(current);
    return current;
  };
  try {
    await act(async () => env.root.render(<Tabs />));
    const [a, b] = workspaces;
    await act(async () => {
      desk().open(a, 'docs', 'first', 'writing', 'design', 'files', 'first-技术方案.md');
    });
    const first = desk().current;
    await act(async () => {
      desk().open(a, 'docs', 'second', 'rules', undefined, 'files', 'second-需求文档.md');
    });
    const second = desk().current;
    await act(async () => {
      desk().open(b, 'docs', 'first', 'files');
    });
    const third = desk().current;
    await act(async () => {
      desk().open(a, 'docs', 'first');
    });
    assert.equal(desk().active?.requirementPath, 'first-需求文档.md');
    assert.equal(desk().active?.page, 'solution');
    assert.equal(desk().active?.editingDesign, true);
    const saved = {
      schema: 1,
      tabs: desk().tabs,
      current: first,
      recent: [...desk().recent, third],
      drafts: new Map(),
    };
    const restored = decodeRecovery(saved, workspaces);
    assert.deepEqual(restored.recent, [first, third, second]);
    assert.equal(decodeRecovery({ ...saved, current: third }, [a]).current, first);
    await act(async () => env.root.render(<Tabs key="restored" />));
    await act(async () => desk().restore(restored));
    assert.equal(desk().active?.editingDesign, true);
    await act(async () => desk().changePage('writing'));
    assert.equal(desk().active?.editingDesign, false);
    assert.equal(desk().active?.writingPath, undefined);
    await act(async () => {
      desk().close(first);
    });
    assert.equal(desk().current, third);
    await act(async () => {
      desk().close(third);
    });
    assert.equal(desk().current, second);
    assert.equal(desk().active?.requirementPath, 'second-需求文档.md');
  } finally {
    await env.close();
  }
});

test('welcome and directory search share one unique match without collapsing same-title folders', async () => {
  const env = await environment();
  const { Panel } = await import('../src/client/Panel');
  const filename = '2026-12-12-topic';
  const match = 'bob/' + filename;
  const folders = {
    ...snapshot(),
    directories: [
      { name: filename, path: 'alice/' + filename },
      { name: filename, path: match },
      { name: 'legacy', path: 'other/legacy' },
    ],
  };
  let ambiguous = true;
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    open: async () => {},
    inspect: async () => folders,
    save: async () => folders,
    context: async () =>
      creationContext({ snapshot: folders, ambiguous, existingDirectory: match }),
  };
  try {
    await act(async () => env.root.render(<Panel sessionId="a" api={api} t={t} />));
    await flush();
    assert.ok(!env.element.textContent?.includes(t('welcomeMatch')));
    ambiguous = false;
    await act(async () => {
      env.dom.window.dispatchEvent(new env.dom.window.Event('focus'));
    });
    await flush();
    assert.ok(env.element.textContent?.includes(t('welcomeMatch')));
    const open = [...env.element.querySelectorAll('button')].find(
      (item) => item.textContent?.trim() === t('deskOpen'),
    );
    assert.ok(open);
    await act(async () => open.click());
    const doc = env.dom.window.document;
    const values = () =>
      [...doc.querySelectorAll<HTMLButtonElement>('dialog [data-option-value]')].map(
        (button) => button.dataset.optionValue,
      );
    assert.deepEqual(values(), [match, 'alice/' + filename, 'other/legacy']);
    const input = doc.querySelector<HTMLInputElement>('dialog input');
    assert.ok(input);
    await setInput(env, input, 'alice/');
    assert.deepEqual(values(), ['alice/' + filename]);
    await setInput(env, input, 'other/');
    assert.deepEqual(values(), ['other/legacy']);
  } finally {
    await env.close();
  }
});

test('recovery verifies workspace roots, restores the selected document type and rejects invalid paths', async () => {
  const { decodeRecovery } = await import('../src/client/recovery');
  const scope = ['a', 'C:/a', 'docs', 'guide'];
  const tab = {
    workspaceId: 'a',
    root: 'C:/a',
    project: 'docs',
    directory: 'guide',
    files: { collapsed: true, treeScroll: { all: 102, filtered: -1 } },
    page: 'writing',
    writingType: 'design',
    writingPath: 'topic-技术方案.md',
    requirementPath: '../old-需求文档.md',
  };
  const key = JSON.stringify([...scope, 'note.md']);
  const draft = { mode: 'edit', text: 'draft', saved: 'before' };
  const snapshot = {
    schema: 1,
    tabs: [tab, tab, { ...tab, root: 'C:/old' }],
    current: JSON.stringify(scope),
    recent: ['missing', JSON.stringify(scope)],
    drafts: new Map([
      [key, draft],
      [JSON.stringify(['a', 'C:/old', 'docs', 'guide', 'note.md']), draft],
    ]),
  };
  const restored = decodeRecovery(snapshot, workspaces);
  assert.equal(restored.tabs[0].files?.collapsed, true);
  assert.deepEqual(restored.tabs[0].files?.treeScroll, { all: 102, filtered: 0 });
  assert.equal(restored.current, snapshot.current);
  assert.deepEqual(restored.recent, [snapshot.current]);
  assert.equal(restored.tabs.length, 1);
  assert.equal(restored.tabs[0].page, 'solution');
  assert.equal(restored.tabs[0].editingDesign, true);
  assert.equal(restored.tabs[0].writingPath, undefined);
  assert.equal(restored.tabs[0].requirementPath, 'topic-需求文档.md');
  const invalid = decodeRecovery(
    { ...snapshot, tabs: [{ ...tab, writingPath: '../other-技术方案.md' }] },
    workspaces,
  );
  assert.equal(invalid.tabs[0].requirementPath, undefined);
  assert.equal(restored.drafts.size, 1);
  assert.equal(restored.drafts.get(key)?.saved, 'before');
  assert.equal(decodeRecovery(snapshot, [workspaces[1]]).drafts.size, 0);
  assert.throws(() =>
    decodeRecovery(
      { ...snapshot, drafts: new Map([[JSON.stringify([...scope, '../other.md']), draft]]) },
      workspaces,
    ),
  );
  assert.throws(() =>
    decodeRecovery(
      { ...snapshot, drafts: new Map([[key, { ...draft, images: { wrong: 'data' } }]]) },
      workspaces,
    ),
  );
});

test('document save rejects stale baselines before publishing staged images and deduplicates references', async () => {
  const { saveDocument } = await import('../src/client/saveDocument');
  const { stageImage } = await import('../src/client/draftImages');
  const signal = new AbortController().signal;
  const bytes = 'iVBORw0KGgo=';
  const ref = await stageImage(bytes, signal);
  const asset = 'assets/images/' + 'a'.repeat(64) + '.png';
  const draft = {
    mode: 'preview' as const,
    saved: 'baseline',
    text: '![](' + ref + ') ![](' + ref + ')',
    images: { [ref]: bytes },
  };
  const doc = {
    workspaceId: 'a',
    expectedProjectPath: 'docs',
    directory: 'guide',
    path: 'notes.md',
  };
  let disk = 'changed';
  let uploads = 0;
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    open: async () => {},
    inspect: async () => snapshot(),
    save: async () => snapshot(),
    file: async () => ({ kind: 'file', text: disk }),
    putImage: async () => {
      uploads++;
      return { source: asset };
    },
    writeFile: async (_id, _dir, _path, text, expected) => {
      assert.equal(expected, 'baseline');
      return { kind: 'file', text };
    },
    context: async () => creationContext(),
  };
  await assert.rejects(saveDocument(api, doc, draft, signal), { code: 'FILE_CHANGED' });
  await assert.rejects(saveDocument(api, { ...doc, path: 'guide-需求文档.md' }, draft, signal), {
    code: 'GIT_CHANGED',
  });
  assert.equal(uploads, 0);
  disk = 'baseline';
  const result = await saveDocument(api, doc, draft, signal);
  assert.equal(result.text, '![](' + asset + ') ![](' + asset + ')');
  assert.equal(uploads, 1);
});

test('standards search spans decorated text but not toolbar controls or different paragraphs', async () => {
  const env = await environment();
  const { ranges } = await import('../src/client/TextMatches');
  try {
    const block = env.dom.window.document.createElement('article');
    block.innerHTML =
      '<h2><span>RUST-001</span> <strong>取消</strong></h2><p>示例</p><button>RUST-001 取消</button>';
    const hits = ranges(block, 'rust-001 取消');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].toString(), 'RUST-001 取消');
    assert.equal(ranges(block, '取消示例').length, 0);
    block.innerHTML = '<p>İX<strong>a</strong>.*</p>';
    assert.equal(ranges(block, 'xa.*')[0].toString(), 'Xa.*');
  } finally {
    await env.close();
  }
});

test('existing writing documents are read from the selected directory across branches', async () => {
  const env = await environment();
  const { WritingDocument } = await import('../src/client/WritingDocument');
  const reads: string[] = [];
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    inspect: async () => snapshot(),
    save: async () => snapshot(),
    open: async () => {},
    context: async () =>
      creationContext({
        branch: 'feature/alice/2026-12-17-other',
        existingDirectory: 'other',
        identity: { branchKind: 'feature', developer: 'alice', date: '2026-12-17', title: 'other' },
      }),
    files: async () => ({
      kind: 'files',
      files: [{ path: 'actual-需求文档.md', size: 1, modified: null }],
    }),
    file: async (_id, folder, path) => {
      reads.push(folder + '/' + path);
      return { kind: 'file', text: 'Saved text' };
    },
  };
  try {
    await act(async () =>
      env.root.render(
        <WritingDocument
          docType="requirement"
          workspaceId="a"
          workspacePath="C:/a"
          workspaceTitle="A"
          projectPath="docs"
          directory="guide"
          drafts={new DocumentDrafts()}
          api={api}
          t={t}
          onClose={() => {}}
          onSaved={() => {}}
          onConfigureOpenViking={() => {}}
        />,
      ),
    );
    await flush();
    assert.deepEqual(reads, ['guide/actual-需求文档.md']);
    assert.match(env.element.textContent ?? '', /切回对应分支/);
  } finally {
    await env.close();
  }
});

test('writing task links address the exact source, even when the current branch names another file', async () => {
  const env = await environment();
  const { WritingDocument } = await import('../src/client/WritingDocument');
  const reads: string[] = [];
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    inspect: async () => snapshot(),
    save: async () => snapshot(),
    open: async () => {},
    context: async () =>
      creationContext({
        branch: 'feature/alice/2026-12-17-other',
        existingDirectory: 'guide',
        identity: { branchKind: 'feature', developer: 'alice', date: '2026-12-17', title: 'other' },
      }),
    files: async () => ({
      kind: 'files',
      files: [
        'actual-需求文档.md',
        'other-需求文档.md',
        'actual-技术方案.md',
        'other-技术方案.md',
      ].map((path) => ({
        path,
        size: 1,
        modified: null,
      })),
    }),
    file: async (_id, folder, path) => {
      reads.push(folder + '/' + path);
      return { kind: 'file', text: 'Saved text' };
    },
  };
  try {
    const render = async (
      sourcePath: string,
      docType: 'requirement' | 'design' = 'requirement',
    ) => {
      await act(async () =>
        env.root.render(
          <WritingDocument
            sourcePath={sourcePath}
            docType={docType}
            workspaceId="a"
            workspacePath="C:/a"
            workspaceTitle="A"
            projectPath="docs"
            directory="guide"
            drafts={new DocumentDrafts()}
            api={api}
            t={t}
            onClose={() => {}}
            onSaved={() => {}}
            onConfigureOpenViking={() => {}}
          />,
        ),
      );
      await flush();
    };
    await render('actual-需求文档.md');
    assert.deepEqual(reads, ['guide/actual-需求文档.md']);
    assert.match(env.element.textContent ?? '', /切回对应分支/);
    await render('gone-需求文档.md');
    assert.match(env.element.textContent ?? '', /gone-需求文档/);
    assert.deepEqual(reads, ['guide/actual-需求文档.md']);
    await render(designFor('actual-需求文档.md'), 'design');
    assert.equal(reads.at(-1), 'guide/actual-技术方案.md');
    assert.match(env.element.textContent ?? '', /切回对应分支/);
    await render('gone-技术方案.md', 'design');
    assert.match(env.element.textContent ?? '', /gone-技术方案/);
    assert.equal(reads.length, 2);
  } finally {
    await env.close();
  }
});

test('requirement synchronization checks every sidecar, ownership and running document', async () => {
  const { ensureSyncAvailable } = await import('../src/client/requirementTarget');
  const { sidecars } = await import('../src/shared/yunxiao');
  const drafts = new DocumentDrafts();
  const current = workspaces[0];
  const dest = { projectPath: 'docs', directory: 'guide', path: 'topic-需求文档.md' };
  const check = (locked = '') =>
    ensureSyncAvailable(drafts, current, dest, (key) => key === locked);
  for (const path of [dest.path, ...sidecars]) {
    const key = JSON.stringify([current.id, current.path, 'docs', 'guide', path]);
    assert.throws(() => check(key));
    drafts.set(key, { saved: 'old', text: 'new', mode: 'preview' });
    assert.throws(() => check());
    assert.doesNotThrow(() => ensureSyncAvailable(drafts, workspaces[1], dest, () => false));
    drafts.discard(key);
  }
  check();
});

test('visible Markdown positions omit targets, formatting, escapes and fence languages', async () => {
  const { matchOffsets, projectText } = await import('../src/client/markdownText');
  const source =
    '# [订单](https://example.org/审批)**审批**\n\n\\*literal\\*\n\n```ts\nconst code = 3;\n```';
  const text = projectText(source).text;
  assert.ok(text.includes('订单审批'));
  assert.ok(text.includes('*literal*'));
  assert.ok(!text.includes('https://'));
  assert.ok(!text.includes('ts'));
  const [[from, to]] = matchOffsets(source, '订单审批');
  assert.equal(source.slice(from, to), '订单](https://example.org/审批)**审批');
  assert.equal(matchOffsets(source, '审批').length, 1);
  assert.deepEqual(matchOffsets('İx**A**. (a)', 'xa'), [[1, 5]]);
  assert.deepEqual(matchOffsets('İx**A**. (a)', '(a)'), [[9, 12]]);
  assert.deepEqual(matchOffsets('A.* + a.*', 'a.*'), [
    [0, 3],
    [6, 9],
  ]);
});

test('retry reads the current draft, rejects stale files and does not cross workspace roots', async () => {
  const { readRetrySource, verifyRetryTarget } = await import('../src/client/retrySource');
  const target = {
    workspaceId: 'a',
    path: 'topic-需求文档.md',
    directory: 'guide',
    projectPath: 'docs',
  };
  const drafts = new DocumentDrafts();
  const signal = new AbortController().signal;
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    save: async () => snapshot(),
    open: async () => {},
    inspect: async () => snapshot(),
    files: async () => ({ kind: 'files', files: [{ path: target.path, size: 3, modified: null }] }),
    file: async () => ({ kind: 'file', text: 'old' }),
  };
  const key = JSON.stringify(['a', 'C:/a', 'docs', 'guide', target.path]);
  const read = () => readRetrySource(api, drafts, workspaces[0], target, signal);
  assert.equal((await read()).text, 'old');
  await assert.rejects(
    verifyRetryTarget(api, workspaces[0], { ...target, path: 'missing.md' }, signal),
    /FILE_NOT_FOUND/,
  );
  await assert.rejects(verifyRetryTarget(api, workspaces[0], target, AbortSignal.abort()), {
    name: 'AbortError',
  });
  drafts.set(key, { saved: 'old', text: 'unsaved', mode: 'preview' });
  assert.equal((await read()).text, 'unsaved');
  drafts.set(key, { saved: 'different', text: 'unsaved', mode: 'preview' });
  await assert.rejects(read(), /FILE_CHANGED/);
  await assert.rejects(
    readRetrySource(api, drafts, { ...workspaces[0], path: 'C:/moved' }, target, signal),
  );
});

test('partial tab saves preserve pending files, protect running drafts and retry just the remainder', async () => {
  const env = await environment();
  const { RequirementTabs } = await import('../src/client/RequirementTabs');
  const { useWorkTabs } = await import('../src/client/workTabs');
  const { WritingContext } = await import('../src/client/writingDrafts');
  const drafts = new DocumentDrafts();
  const scope = ['a', 'C:/a', 'docs', 'guide'];
  const key = (path: string) => JSON.stringify([...scope, path]);
  const paths = ['a.md', 'b.md', 'c.md'];
  for (const path of paths) drafts.set(key(path), { text: path, saved: 'old', mode: 'edit' });
  const writes: string[] = [];
  const api: Api = {
    ...unusedActions,
    catalog: async () => ({ workspaces, currentWorkspaceId: 'a' }),
    save: async () => snapshot(),
    open: async () => {},
    inspect: async () => snapshot(),
    writeFile: async (_ws, _dir, path, text) => {
      writes.push(path);
      if (writes.length === 2) throw new Error('disk');
      return { kind: 'file', text };
    },
  };
  function Desk({ locked }: { locked: boolean }) {
    const model = useWorkTabs(drafts, workspaces);
    React.useEffect(() => {
      model.open(workspaces[0], 'docs', 'guide');
    }, []);
    return (
      <WritingContext.Provider
        value={{
          useWriting: (select) =>
            select(
              locked
                ? new Map([
                    [
                      key('c.md'),
                      {
                        phase: 'running',
                        run: { startedAt: 1 },
                        source: { text: 'c.md', saved: 'old', mode: 'edit' },
                        instruction: 'update',
                        target: {
                          directory: 'guide',
                          projectPath: 'docs',
                          workspacePath: 'C:/a',
                          workspaceId: 'a',
                          path: 'c.md',
                          docType: 'requirement',
                        },
                      },
                    ],
                  ])
                : new Map(),
            ),
        }}
      >
        <RequirementTabs
          managing={false}
          dismiss={() => {}}
          api={api}
          drafts={drafts}
          model={model}
          workspaces={workspaces}
          locked={false}
          onActivate={() => {}}
          t={t}
        />
      </WritingContext.Provider>
    );
  }
  const click = async (label: string) => {
    const button = Array.from(document.querySelectorAll('button')).find(
      (btn) => btn.textContent === label || btn.getAttribute('aria-label') === label,
    );
    assert.ok(button, label);
    await act(async () => button.click());
  };
  try {
    await act(async () => env.root.render(<Desk locked />));
    await click(t('deskClose') + ' guide');
    await click(t('saveAll'));
    assert.deepEqual(writes, ['a.md', 'b.md']);
    assert.deepEqual(drafts.paths(scope), ['b.md', 'c.md']);
    const rows = Array.from(document.querySelectorAll('dialog li'), (li) => li.textContent);
    assert.deepEqual(rows, [
      'a.md ' + t('documentSaved'),
      'b.md ' + t('batchFailed'),
      'c.md ' + t('batchPending'),
    ]);
    await click(t('discardAll'));
    await click(t('discardAll'));
    assert.deepEqual(drafts.paths(scope), ['b.md', 'c.md']);
    assert.ok(
      document.querySelector('dialog [role=alert]')?.textContent?.includes(t('writingLocked')),
    );
    await click(t('cancel'));
    await act(async () => env.root.render(<Desk locked={false} />));
    await click(t('retryRemaining'));
    assert.deepEqual(writes, ['a.md', 'b.md', 'b.md', 'c.md']);
    assert.ok(!drafts.dirty);
    assert.equal(document.querySelector('dialog'), null);
  } finally {
    await env.close();
  }
});

test('creation segments and ordinary tree operations enforce their distinct filesystem limits', async () => {
  const { creationFieldError } = await import('../src/client/creationFields');
  const { protectedEntry } = await import('../src/client/entryPolicy');
  for (const name of ['CON.log', 'prn', 'a/b', 'a\\b', 'title.', '.git', 'a?b', 'a\u0000b']) {
    assert.equal(creationFieldError(name), 'invalidCreationPart', name);
  }
  assert.equal(creationFieldError('文'.repeat(57), '20261225-'), undefined);
  assert.equal(creationFieldError('文'.repeat(58), '20261225-'), 'deskTitleLong');
  for (const path of [
    'log/conin$.txt',
    'com¹.md',
    'draft/评审~.md',
    'docs/评论.md',
    'child/assets/x.md',
    'x/适用规范.md',
    '20261225-需求文档.md',
    '文'.repeat(81),
  ]) {
    assert.equal(protectedEntry(path), true, path);
  }
  assert.equal(protectedEntry('计划/评审意见.md'), false);
});
test('tree filters and symbols use the same leaf classification', async () => {
  const { documentType, fileSymbol } = await import('../src/client/filePresentation');
  for (const path of ['需求/技术评审.md', 'CR.md', '子目录/Review.md']) {
    assert.equal(documentType(path), 'reviewDoc');
    assert.equal(fileSymbol(path), 'standards');
  }
  assert.equal(documentType('评审/设计.md'), 'designDoc');
  assert.equal(fileSymbol('评审.png'), 'image');
});

test('coding keeps write approval scoped while read-only review starts directly', async () => {
  const env = await environment(),
    doc = env.dom.window.document;
  const { CodingAction } = await import('../src/client/CodingAction');
  const a = 'a'.repeat(64),
    b = 'b'.repeat(64);
  const plan = {
    reference: 'tag',
    version: a,
    head: 'a'.repeat(40),
    branch: 'feature/demo-library',
    backend: 'DSH',
    roots: ['src'],
    tokens: null,
    codes: [],
    rulesRevision: a,
    library: a,
    batch: [],
    suspects: [],
    supplemental: [],
    base: 0,
    points: [],
    sections: [],
    evidence: [{ path: 'src/Example.java', start: 1, end: 1 }],
    tasks: [a, b].map((id, i) => ({
      id,
      title: 'Item ' + i,
      goal: 'test',
      scope: 'src',
      acceptance: 'test',
      coordination: '',
      points: [1],
      sections: [1],
      sources: [1],
      codes: [],
      dependsOn: i ? [a] : [],
    })),
  };
  const button = (key: string) => {
    const el = [...doc.querySelectorAll('button')].find((v) => v.textContent === t(key));
    assert.ok(el, key);
    return el;
  };
  const inputs = () => doc.querySelectorAll<HTMLInputElement>('section input, dialog input');
  try {
    await act(async () =>
      env.root.render(
        <CodingAction
          onBack={() => assert.fail('unexpected back')}
          plan={plan}
          revision={3}
          t={t}
          blocked=""
          workspace="C:/sandbox/demo-library"
          target={{
            workspaceId: 'demo-library',
            expectedProjectPath: 'docs',
            directory: 'test',
            path: 'Example.md',
          }}
          send={async (cmd) => {
            assert.equal(cmd.operation, 'coding');
            if (cmd.action === 'inspect') return { job: null, data: null };
            assert.equal(cmd.action, 'preview');
            assert.deepEqual(cmd.selected, [b]);
            assert.deepEqual(cmd.paths, ['src/Example.java']);
            return {
              ticket: a,
              skill: null,
              order: [a, b],
              completed: 0,
              files: { 'src/Example.java': a },
              backend: 'DSH',
            };
          }}
        />,
      ),
    );
    assert.equal(doc.querySelector('dialog'), null);
    const [first, second] = inputs();
    assert.ok(first.checked && second.checked);
    assert.ok(!button('codingPreview').disabled);
    await act(async () => second.click());
    await act(async () => first.click());
    assert.ok(button('codingPreview').disabled);
    await act(async () => second.click());
    assert.ok(first.checked && first.disabled);
    await act(async () => second.click());
    assert.ok(!first.checked && !first.disabled);
    await act(async () => second.click());
    await act(async () => button('codingPreview').click());
    assert.ok(button('codingStart').disabled);
    await act(async () => inputs()[0].click());
    assert.ok(button('codingStart').disabled);
    await act(async () => inputs()[1].click());
    assert.ok(!button('codingStart').disabled);
    await act(async () => button('back').click());
    await act(async () => button('codingPreview').click());
    assert.ok(button('codingStart').disabled);

    const { CodeReview } = await import('../src/client/CodeReview');
    const calls: string[] = [];
    const job = {
      id: 'coding',
      attempt: 1,
      status: 'succeeded' as const,
      terminal: true,
      revision: 1,
      phase: 'done',
      accepted: 1,
      total: 1,
      retryable: false,
      events: [],
      result: null,
      error: null,
    };
    const files = [{ path: 'src/Example.java', before: 'class Old {}', after: 'class Example {}' }];
    await act(async () =>
      env.root.render(
        <CodeReview
          plan={plan}
          t={t}
          blocked={false}
          workspace="demo"
          onClose={() => {}}
          target={{
            workspaceId: 'demo',
            expectedProjectPath: 'docs',
            directory: 'test',
            path: 'Example.md',
          }}
          source={{
            job,
            data: {
              order: [a],
              steps: [],
              files,
              started: 1,
              updated: 1,
              spec: {
                revision: 3,
                version: a,
                policy: b,
                backend: 'DSH',
                selected: [a],
                files: { 'src/Example.java': a },
                resume: null,
              },
            },
          }}
          send={async (cmd) => {
            assert.equal(cmd.operation, 'coding');
            assert.equal(cmd.action, 'review');
            const req = cmd.request;
            calls.push(req.action);
            if (req.action === 'view')
              return {
                job: null,
                data: {
                  version: 1,
                  latest: 1,
                  stamp: a,
                  rounds: 0,
                  issue: null,
                  coverage: { total: 0, blocked: [], excluded: [] },
                  page: { files, groups: [], threads: [], repair: null, report: null },
                },
              };
            if (req.action === 'preview') return { backend: 'DSH', ticket: b, skill: null };
            assert.equal(req.action, 'start');
            assert.equal(req.issue, 0);
            assert.equal(req.ticket, b);
            return { ...job, id: 'review', status: 'running', terminal: false };
          }}
        />,
      ),
    );
    await act(async () => button('crStart').click());
    assert.deepEqual(calls, ['view', 'preview', 'start', 'view']);
    assert.ok(!doc.body.textContent?.includes(t('crApprove')));
  } finally {
    await env.close();
  }
});
