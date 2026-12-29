import { clientStyles } from '../src/client/clientStyles';
import { EditorView } from '@codemirror/view';
import { stageImage } from '../src/client/draftImages';
import formats from './fixtures/file-formats.json';
import * as React from 'react';
import { Trigger } from '../src/client/Trigger';
import { probeProps } from './probeProps';
import { useAnchoredSurface } from '../src/client/useAnchoredSurface';
import { api as clientApi, type Api } from '../src/client/api';
import type { DocumentEditorState } from '../src/client/drafts';
import { WritingEditor } from '../src/client/WritingEditor';
import { WritingContext } from '../src/client/writingDrafts';
import { createRoot } from 'react-dom/client';
import {
  type ImportRecord,
  type OpenVikingSettings,
  defaultOpenViking,
} from '../src/shared/openviking';
import { defaultManagement, type RuntimeStatus } from '../src/shared/openvikingManagement';
import type { OpenVikingApi } from '../src/client/openvikingApi';
import { AppError } from '../src/shared/errors';
import { Panel } from '../src/client/Panel';
import { dictionaries } from '../src/client/locale';
import { promptCatalog, promptIds } from '../src/shared/prompts';
const style = document.createElement('style');
style.textContent = clientStyles;
document.head.append(style);
const params = new URLSearchParams(window.location.search);
let requirementCreated = false;
const requirementBranch = params.get('branch') === 'existing';
const mode = params.get('state');
const locateChoices = mode === 'locate-choices';
const locateCreate = mode === 'locate-create';
let previewHead = 'a'.repeat(40);
if (locateChoices)
  Object.assign(window, {
    advanceHead: () => {
      previewHead = 'b'.repeat(40);
    },
  });
// The browser checks exercise the real editor even when most lines are virtualized.
Object.assign(window, {
  previewEditor(element: HTMLElement, text?: string) {
    const view = EditorView.findFromDOM(element);
    if (!view) throw new Error('Missing editor');
    if (text !== undefined) {
      if (view.state.readOnly) throw new Error('Read-only editor');
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        selection: { anchor: text.length },
        userEvent: 'input',
      });
    }
    return view.state.sliceDoc();
  },
});
let defaultUsername = '';
let savedPrompts: import('../src/shared/prompts').Prompts | undefined;
let savedExecutions: import('../src/shared/prompts').PromptExecutions | undefined;
const entries = new Map<string, boolean>();
const imageControls = {
  fail: false,
  hold: false,
  holdRead: false,
  corrupt: false,
  calls: 0,
  lastSignal: null as AbortSignal | null,
  release: () => {},
  saved: new Map<string, string>(),
};
Object.assign(window, { imageControls });
let ovSnapshot: OpenVikingSettings = {
  configured: false,
  hasApiKey: false,
  revision: 'preview',
  settings: defaultOpenViking,
};
if (mode === 'writing') ovSnapshot.configured = true;
let ovRecord: ImportRecord | null = null;
let ovExists = false;
const ovUri = 'viking://resources/test/content.md';
const expandedOv = mode?.startsWith('ov-');
if (expandedOv && mode !== 'ov-new') {
  ovSnapshot = {
    ...ovSnapshot,
    configured: true,
    hasApiKey: true,
    hasEmbeddingApiKey: true,
    hasVlmApiKey: true,
    settings: {
      ...defaultOpenViking,
      ...(mode === 'ov-legacy-remote'
        ? {}
        : {
            management: {
              ...defaultManagement,
              mode: mode?.startsWith('ov-remote') ? 'remote' : 'managed',
              embedding: {
                model: 'embed-preview',
                apiBase: 'https://models.example/v1',
                dimension: 2048,
              },
              vlm: {
                source: 'general',
                providerId: 'preview',
                model: 'vision-preview',
                apiBase: '',
              },
            },
          }),
    },
  };
}
let ovRuntime: RuntimeStatus = {
  running: false,
  starting: false,
  version: mode === 'ov-missing' ? null : '0.2.0',
  pythonPath: 'C:/OpenViking/python.exe',
  rootDir: 'C:/OpenViking/data',
  error: mode === 'ov-missing' || mode?.startsWith('ov-remote') ? 'OV_NOT_INSTALLED' : null,
};
const ovControls = {
  calls: [] as string[],
  aborted: [] as string[],
  failSave: false,
  partialSave: false,
  failRemove: false,
  failIndexing: false,
  lastSaveRevision: '',
  setServerVision: (model: string) => {
    const m = ovSnapshot.settings.management;
    if (m)
      ovSnapshot = {
        ...ovSnapshot,
        settings: {
          ...ovSnapshot.settings,
          management: {
            ...m,
            vlm: { source: 'custom', model, apiBase: 'https://vision.example/v1' },
          },
        },
      };
  },
  setServerModel: (model: string, revision: string) => {
    ovSnapshot = {
      ...ovSnapshot,
      revision,
      settings: {
        ...ovSnapshot.settings,
        management: {
          ...(ovSnapshot.settings.management ?? { ...defaultManagement, mode: 'remote' }),
          embedding: {
            ...defaultManagement.embedding,
            model,
            apiBase: 'https://existing.example/v1',
          },
        },
      },
    };
  },
  startReturnsStarting: mode === 'ov-poll',
  finishStartup: '' as '' | 'running' | 'failed',
  activeRuntimeReads: 0,
  maxRuntimeReads: 0,
  lastChecked: undefined as Parameters<OpenVikingApi['check']>[0] | undefined,
  hold: '',
  release: () => {},
  lastDraft: undefined as Parameters<OpenVikingApi['save']>[0] | undefined,
};
Object.assign(window, { ovControls });
async function ovWait(name: string, signal: AbortSignal) {
  ovControls.calls.push(name);
  if (ovControls.hold !== name) return;
  await new Promise<void>((resolve) => {
    const abort = () => {
      ovControls.aborted.push(name);
      resolve();
    };
    signal.addEventListener('abort', abort, { once: true });
    ovControls.release = () => {
      signal.removeEventListener('abort', abort);
      resolve();
    };
  });
}
const expandedApi: Partial<OpenVikingApi> = expandedOv
  ? {
      runtime: async (signal) => {
        ovControls.activeRuntimeReads += 1;
        ovControls.maxRuntimeReads = Math.max(
          ovControls.maxRuntimeReads,
          ovControls.activeRuntimeReads,
        );
        try {
          await ovWait('runtime', signal);
          if (!signal.aborted && ovRuntime.starting && ovControls.finishStartup) {
            ovRuntime = {
              ...ovRuntime,
              starting: false,
              running: ovControls.finishStartup === 'running',
              error: ovControls.finishStartup === 'failed' ? 'OV_PROCESS_EXITED' : null,
            };
          }
          return ovRuntime;
        } finally {
          ovControls.activeRuntimeReads -= 1;
        }
      },
      start: async (signal) => {
        await ovWait('start', signal);
        if (signal.aborted) return ovRuntime;
        ovRuntime = {
          ...ovRuntime,
          running: !ovControls.startReturnsStarting,
          starting: ovControls.startReturnsStarting,
          error: null,
        };
        return ovRuntime;
      },
      stop: async (signal) => {
        await ovWait('stop', signal);
        if (signal.aborted) return ovRuntime;
        ovRuntime = { ...ovRuntime, running: false, starting: false };
        return ovRuntime;
      },
      models: async (signal) => {
        await ovWait('models', signal);
        return mode === 'ov-no-models'
          ? []
          : [
              {
                providerId: 'preview',
                providerName: 'Preview provider',
                model: 'vision-preview',
                visionSupported: true,
              },
              {
                providerId: 'text',
                providerName: 'Text provider',
                model: 'text-preview',
                visionSupported: false,
              },
            ];
      },
      doctor: async (draft, signal) => {
        ovControls.lastDraft = draft;
        await ovWait('doctor', signal);
        return {
          ok: false,
          checks: [
            { id: 'python', ok: true },
            { id: 'embedding', model: draft.management?.embedding.model, ok: true },
            {
              id: 'text',
              model: draft.management?.vlm.model,
              ok: false,
              code: 'OV_GENERAL_MODEL_UNAVAILABLE',
            },
            {
              id: 'vision',
              model: draft.management?.vlm.model,
              ok: false,
              code: 'OV_MODEL_VISION_UNSUPPORTED',
            },
          ],
        };
      },
    }
  : {};

const words = params.get('lang') === 'en' ? dictionaries.en : dictionaries.zh;
Object.assign(window, {
  ovWords: words,
  promptLabels: promptIds.map((id) => words[promptCatalog[id].label]),
});
const snapshot = {
  kind: 'snapshot' as const,
  projectPath: 'docs',
  exists: true,
  directories:
    mode === 'picker'
      ? Array.from({ length: 50 }, (_, index) => ({
          name: `directory-${index}`,
          path: `directory-${index}`,
        }))
      : [
          {
            name: mode === 'long' ? 'l'.repeat(180) : 'technical-solutions',
            path: mode === 'long' ? 'l'.repeat(180) : 'technical-solutions',
          },
          ...(mode === 'requirement' || locateChoices
            ? [
                { name: 'local-docs', path: 'local-docs' },
                { name: 'no-requirement', path: 'no-requirement' },
              ]
            : []),
        ],
};
// Exercise the external review store committing before the controlled document update.
function DeferredWriting() {
  const [state, setState] = React.useState<DocumentEditorState>({
    text: '# Original',
    saved: '',
    exists: false,
    busy: false,
    mode: 'preview',
  });
  const [toolbar, setToolbar] = React.useState<HTMLDivElement | null>(null);
  return (
    <>
      <div ref={setToolbar} />
      <WritingEditor
        onDisk={() => {}}
        workspacePath="/preview"
        api={clientApi}
        workspaceId="a"
        directory="guide"
        projectPath="docs"
        path="topic.md"
        docType="requirement"
        documentKey="topic"
        toolbar={toolbar}
        state={state}
        t={(key) => key}
        onStateChange={(next) => React.startTransition(() => setState(next))}
        onSaved={() => {}}
      />
    </>
  );
}

if (mode === 'deferred-writing') {
  createRoot(document.getElementById('app')!).render(
    <WritingContext.Provider value={probeProps()}>
      <DeferredWriting />
    </WritingContext.Provider>,
  );
} else if (mode === 'trigger') {
  const api: Api = {
    delegationProviders: async () => [],
    testDelegation: async function* () {
      throw new Error('Unexpected delegation test');
    },
    testSubagent: async function* () {
      throw new Error('Unexpected model test');
    },
    agentModels: async () => ({
      default: { provider: 'p', model: 'm' },
      models: [],
      partial: false,
    }),
    putImage: async () => {
      throw new Error('Unexpected image write');
    },
    readImage: async () => {
      throw new Error('Unexpected image read');
    },
    settings: async () => ({
      requestTimeoutMs: 15000,
      startupTimeoutMs: 10000,
    }),
    saveSettings: async (value) => value,
    catalog: async () => ({
      currentWorkspaceId: null,
      workspaces: Array.from({ length: 30 }, (_, i) => ({
        id: String(i),
        title: 'Workspace ' + i + ' ' + 'long-path-'.repeat(6),
        path: '/workspace/' + i,
      })),
    }),
    inspect: async () => snapshot,
    save: async () => snapshot,
    open: async () => {},
    files: async () => ({ kind: 'files', files: [] }),
    file: async () => ({ kind: 'file', text: '' }),
    writeFile: async () => ({ kind: 'file', text: '' }),
    context: async () => {
      throw new Error('unused');
    },
    create: async () => {
      throw new Error('unused');
    },
  };
  createRoot(document.getElementById('app')!).render(
    <Trigger
      wide
      t={(key) => key}
      api={api}
      useSurface={useAnchoredSurface}
      useMounted={(select) => select('session')}
      open={() => {}}
    />,
  );
} else {
  const root = createRoot(document.getElementById('app')!);
  Object.assign(window, { unmountPreview: () => root.unmount() });
  const tasks = probeProps();
  if (mode === 'tasks') {
    const location = {
      workspacePath: 'C:/sandbox/demo-library',
      projectPath: 'docs',
      directory: 'technical-solutions',
      path: '图书标签管理优化-需求文档.md',
    };
    const source = { saved: 'original', text: 'draft', mode: 'edit' } as const;
    const input = {
      workspaceId: 'a',
      instruction: '补充导出规则',
      content: source.text,
      docType: 'requirement',
    } as const;
    void tasks.writing?.start('review', source, input, location);
    void tasks.writing?.start(
      'other',
      source,
      { ...input, workspaceId: 'b', instruction: '核对订单字段' },
      {
        ...location,
        workspacePath: 'C:/sandbox/demo-shop',
        directory: 'order-export',
        path: '订单导出-技术方案.md',
      },
    );
    void tasks.writing?.start('hidden', source, input, {
      ...location,
      workspacePath: 'D:/archived',
      path: 'wrong-root.md',
    });
    for (const directory of ['technical-solutions', 'store-sync', 'permissions']) {
      void tasks.rules?.start(
        location.workspacePath,
        {
          workspaceId: 'a',
          expectedProjectPath: 'docs',
          directory,
          path: directory + '-需求文档.md',
        },
        'parse',
      );
    }
  }
  root.render(
    <Panel
      {...tasks}
      openSubagent={(address) => Object.assign(window, { openedSubagent: address })}
      sessionId="preview"
      openViking={{
        ...expandedApi,
        settings: async (signal) => {
          await ovWait('settings', signal);
          return ovSnapshot;
        },
        save: async (draft, _revision, signal) => {
          ovControls.lastDraft = draft;
          ovControls.lastSaveRevision = _revision;
          await ovWait('save', signal);
          if (ovControls.failSave) throw new AppError('SETTINGS_CONFLICT');
          if (ovControls.partialSave) {
            ovControls.setServerModel(draft.management?.embedding.model ?? '', 'partial-revision');
            throw new AppError('OV_CONFIGURATION_PARTIAL');
          }
          const { apiKey, clearApiKey, management, ...settings } = draft;
          let config = ovSnapshot.settings.management;
          if (management) {
            const {
              embeddingApiKey,
              vlmApiKey,
              clearEmbeddingApiKey,
              clearVlmApiKey,
              ...publicConfig
            } = management;
            config = publicConfig;
            ovSnapshot.hasEmbeddingApiKey = clearEmbeddingApiKey
              ? false
              : !!embeddingApiKey || ovSnapshot.hasEmbeddingApiKey;
            ovSnapshot.hasVlmApiKey = clearVlmApiKey
              ? false
              : !!vlmApiKey || ovSnapshot.hasVlmApiKey;
          }
          ovSnapshot = {
            ...ovSnapshot,
            configured: true,
            hasApiKey: clearApiKey ? false : !!apiKey || ovSnapshot.hasApiKey,
            revision: 'saved',
            settings: { ...settings, ...(config ? { management: config } : {}) },
          };
          return ovSnapshot;
        },
        check: async (_draft, signal) => {
          ovControls.lastChecked = _draft;
          await ovWait('check', signal);
          const ready =
            !expandedOv || mode === 'ov-remote' || mode === 'ov-legacy-remote' || ovRuntime.running;
          if (mode === 'ov-remote-failed')
            return { health: false, ready: false, initialized: false, error: 'OV_UNAVAILABLE' };
          if (mode === 'ov-remote-pending')
            return { health: true, ready: false, initialized: false, error: null };
          return { health: ready, ready, initialized: ready, error: null };
        },
        status: async () => ({
          record: ovRecord,
          skipped: false,
          remote: { uri: ovUri, exists: ovExists, revision: ovSnapshot.revision },
        }),
        remove: async (_selection, target, signal) => {
          await ovWait('remove', signal);
          if (target.uri !== ovUri || target.revision !== ovSnapshot.revision)
            throw new AppError('OV_TARGET_CHANGED');
          if (ovControls.failRemove) throw new AppError('OV_UPSTREAM');
          ovExists = false;
          ovRecord = null;
          return { record: null, skipped: false, remote: { uri: ovUri, exists: false } };
        },
        import: async (selection) => {
          Object.assign(window, { lastImportedSelection: selection });
          const skipped = !!ovRecord;
          ovRecord = {
            id: 'test',
            path: [selection.expectedProjectPath, selection.directory, selection.path].join('/'),
            hash: 'a'.repeat(64),
            state: ovControls.failIndexing ? 'failed' : 'succeeded',
            phase: ovControls.failIndexing ? 'failed' : 'ready',
            originalUri: 'viking://resources/test/original.md',
            indexedUri: 'viking://resources/test/content.md',
            error: ovControls.failIndexing ? 'OV_INDEX_FAILED' : null,
            attempt: 1,
            updatedAt: Date.now(),
          };
          ovExists = true;
          return { record: ovRecord, skipped, remote: null };
        },
      }}
      t={(key, values) =>
        (words[key as keyof typeof words] ?? key).replace(/\{(\w+)\}/g, (_, field) =>
          String(values?.[field] ?? ''),
        )
      }
      api={{
        request: params.has('flows') ? clientApi.request : undefined,
        stageImage: async (base64, signal) => {
          imageControls.lastSignal = signal;
          imageControls.calls++;
          if (imageControls.hold)
            await new Promise<void>((resolve) => {
              imageControls.release = resolve;
            });
          if (imageControls.fail) throw new AppError('IMAGE_INVALID');
          return stageImage(base64, signal);
        },
        putImage: async (_selection, base64) => {
          Object.assign(window, { pastedImage: base64 });
          return { source: 'assets/images/' + 'a'.repeat(64) + '.png' };
        },
        readImage: async () => {
          if (imageControls.holdRead)
            await new Promise<void>((resolve) => {
              imageControls.release = resolve;
            });
          return {
            base64: imageControls.corrupt
              ? 'AA=='
              : 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgmHnmPwAEZwJlSR4rqAAAAABJRU5ErkJggg==',
            contentType: 'image/png',
          };
        },
        delegationProviders: async () => [
          {
            provider: 'codex',
            label: 'Codex',
            capabilities: ['agentOptions'],
            status: 'available',
          },
          { provider: 'claude-code', label: 'Claude Code', capabilities: [], status: 'missing' },
          { provider: 'acp', label: 'ACP', capabilities: [], status: 'incompatible' },
        ],
        testDelegation: async function* (input) {
          const retry = 'lastDelegation' in window;
          Object.assign(window, { lastDelegation: input });
          yield { phase: 'executing', elapsedMs: 5 };
          if (retry) {
            yield {
              phase: 'failed',
              elapsedMs: 865,
              code: 'START_FAILED',
              detail: 'Backend is not signed in. ' + 'x'.repeat(200),
            };
            return;
          }
          yield { phase: 'completed', elapsedMs: 433, reply: 'EXTERNAL_OK' };
        },
        testSubagent: async function* (input) {
          const retry = 'lastProbe' in window;
          Object.assign(window, { lastProbe: input });
          yield { phase: 'executing', elapsedMs: 5 };
          if (retry) {
            yield {
              phase: 'failed',
              elapsedMs: 590,
              code: 'MODEL_FAILED',
              detail:
                'PI_AI_ERROR\napi API error (404): {"message":"openai_error","type":"bad_response_status_code","param":"","code":"bad_response_status_code"}',
            };
            return;
          }
          yield { phase: 'completed', elapsedMs: 1234, reply: 'DEV_DOC_OK' };
        },
        agentModels: async () => ({
          default: { provider: 'dsh', model: 'standard' },
          partial: false,
          models: [
            {
              provider: 'dsh',
              providerName: 'DSH',
              model: 'standard',
              name: 'Standard',
              efforts: [],
            },
            {
              provider: 'other',
              providerName: 'Custom',
              model: 'pro',
              name: 'Pro',
              defaultEffort: 'low',
              efforts: [
                { id: 'low', name: 'Low' },
                { id: 'high', name: 'High' },
              ],
            },
          ],
        }),
        settings: async () => ({
          defaultUsername,
          prompts: savedPrompts,
          promptExecutions: savedExecutions,
          requestTimeoutMs: 15000,
          startupTimeoutMs: 10000,
        }),
        saveSettings: async (value) => {
          defaultUsername = value.defaultUsername ?? '';
          savedPrompts = value.prompts;
          savedExecutions = value.promptExecutions;
          Object.assign(window, { savedPrompts, savedExecutions });
          return value;
        },
        listDirectories: async (path) => ({
          children: path.endsWith('/docs') ? [] : [{ name: 'docs', path: path + '/docs' }],
          truncated: false,
        }),
        catalog: async () => ({
          currentWorkspaceId: 'a',
          recoveryScope: mode === 'recovery' ? 'c'.repeat(64) : undefined,
          workspaces: [
            { id: 'a', title: 'demo-library', path: 'C:/sandbox/demo-library' },
            ...(mode === 'tasks' || params.has('flows')
              ? [{ id: 'b', title: 'demo-shop', path: 'C:/sandbox/demo-shop' }]
              : []),
          ],
        }),
        changeEntry:
          mode === 'management'
            ? async ({ path, change }) => {
                if ('name' in change) entries.set(change.name, change.action === 'renameFolder');
                if (change.action === 'createFile' || change.action === 'createFolder')
                  entries.set(path, change.action === 'createFolder');
                else entries.delete(path);
                return { kind: 'entryChanged', path };
              }
            : undefined,
        files: async (_workspace, directory) => {
          if (mode === 'management')
            return {
              kind: 'files',
              files: [...entries].map(([path, folder]) => ({
                path,
                folder,
                modified: null,
                size: 0,
              })),
            };
          if (mode === 'requirement' && directory !== snapshot.directories[0].path) {
            const path =
              directory === 'local-docs'
                ? '图书标签管理优化-需求文档.md'
                : 'nested/docs-需求文档.md';
            return { kind: 'files', files: [{ path, size: 0, modified: null }] };
          }
          if (mode === 'tasks')
            return {
              kind: 'files',
              files: [{ path: 'docs-需求文档.md', size: 320, modified: null }],
            };
          if (mode === 'writing' || mode === 'requirement')
            return {
              kind: 'files',
              files: [...imageControls.saved.keys()].map((path) => ({
                path,
                size: 0,
                modified: null,
              })),
            };
          if (mode === 'error') {
            throw new Error('WORKER_BUSY');
          }
          return {
            kind: 'files',
            files:
              mode === 'empty'
                ? []
                : [
                    { path: 'requirement.md', size: 100, modified: 1797206400000 },
                    { path: 'nested/archive/design.md', size: 200, modified: 1797206401000 },
                    ...formats.editable
                      .filter(
                        (file) => !file.path.endsWith('.md') && !file.path.endsWith('.markdown'),
                      )
                      .map((file) => ({ path: file.path, size: 100, modified: 1797206402000 })),
                    { path: 'page.html', size: 100, modified: null },
                    { path: 'empty.txt', size: 0, modified: null },
                    { path: 'huge.bin', size: 9999999, modified: null },
                  ],
          };
        },
        file: async (_id, _dir, path) => {
          if (mode === 'tasks')
            return {
              kind: 'file',
              text: '# 图书标签管理优化\n\n## 需求背景\n\n图书管理员需要按标签查看图书分类。\n\n## 需求清单\n\n- 支持按分类和标签筛选\n- 在图书清单中显示标签\n- 按数据权限导出图书列表',
            };
          if (mode === 'requirement' && _dir === 'local-docs')
            return { kind: 'file', text: '# Local text' };
          if (mode === 'diagrams' && path === 'requirement.md')
            return {
              kind: 'file',
              text:
                '# Diagrams\n\n```mermaid\nflowchart TD\n' +
                '    A[HTTP / Java / Dubbo 入口] --> B[FlowIdentityRequestResolver]\n' +
                '    B --> C[FlowIdentityConvert: 按注解处理字段]\n' +
                '    B --> D[FlowIdentityService: 批量查询账号和人员]\n' +
                '    B --> E[原账号业务逻辑]\n' +
                '    E --> F[FlowIdentityAssembler: 保存前补齐人员 ID]\n' +
                '    F --> C\n    F --> D\n    F --> G[原 Mapper 保存用户和人员字段]\n' +
                '```\n\n```ts\nconst value = 42;\n```\n\n```mermaid\n' +
                'sequenceDiagram\n    Alice->>Bob: Hello\n```',
            };
          if (
            (mode === 'requirement' || mode === 'writing' || mode === 'images') &&
            imageControls.saved.has(path)
          )
            return { kind: 'file', text: imageControls.saved.get(path)! };
          if (path === 'huge.bin') {
            throw new Error('FILE_TOO_LARGE');
          }
          return {
            kind: 'file',
            text: formats.editable.some((file) => file.path === path)
              ? formats.editable.find((file) => file.path === path)!.text
              : path === 'data.json'
                ? '{"answer":42}'
                : path === 'empty.txt'
                  ? ''
                  : path === 'page.html'
                    ? '<h1>HTML Preview</h1><script>parent.window.previewEscaped = true</script><a href="https://example.com" target="_top">Blocked</a>'
                    : '# Document title\n\n## Architecture\n\n**Strong text** and `code`.\n\n[Blocked link](javascript:alert(1)) ![Remote image](https://example.invalid/image.png)\n\n| Name | Value |\n| --- | --- |\n| Worker | Rust |\n\n```ts\nconst value = 42;\n```',
          };
        },
        writeFile: async (
          _id,
          _directory,
          path,
          text,
          expectedText,
          _signal,
          projectPath,
          expectedBranch,
        ) => {
          if (mode === 'writing' && expectedText !== (imageControls.saved.get(path) ?? null))
            throw new AppError('FILE_CHANGED', 409);
          Object.assign(window, {
            lastWriteSelection: {
              _id,
              _directory,
              path,
              text,
              expectedText,
              projectPath,
              expectedBranch,
            },
          });
          if (mode === 'images' || mode === 'writing') imageControls.saved.set(path, text);
          Object.assign(window, { lastSavedCode: { path, text } });
          return { kind: 'file', text };
        },
        inspect: async () => snapshot,
        save: async () => snapshot,
        open: async () => {},
        context: async () => ({
          kind: 'context',
          snapshot,
          repository: true,
          branch:
            mode === 'requirement' && !requirementCreated && !requirementBranch
              ? 'main'
              : 'feature/alice/2026-12-14-docs',
          head: previewHead,
          developer: defaultUsername || 'alice',
          canCreateBranch: true,
          identity:
            locateCreate ||
            mode === 'writing' ||
            mode === 'tasks' ||
            requirementCreated ||
            requirementBranch
              ? { branchKind: 'feature', developer: 'alice', date: '2026-12-14', title: 'docs' }
              : null,
          existingDirectory:
            locateCreate ||
            locateChoices ||
            mode === 'create' ||
            (mode === 'requirement' && !requirementCreated)
              ? null
              : snapshot.directories[0].path,
          ambiguous: locateChoices,
          ...(locateChoices ? { candidates: ['technical-solutions', 'local-docs'] } : {}),
        }),
        create: async (_id, input) => {
          if (mode === 'requirement') {
            requirementCreated = true;
            imageControls.saved.set('docs-需求文档.md', '# Requirement text');
            imageControls.saved.set('评论.md', '# Comments');
            imageControls.saved.set('附件清单.md', '# Attachments');
            imageControls.saved.set(
              '云效原始数据.json',
              JSON.stringify({
                workitem: { serialNumber: 'DEMO-10001', id: 'abc', subject: 'docs' },
              }),
            );
            return {
              kind: 'created',
              branch: 'feature/alice/2026-12-14-docs',
              directory: snapshot.directories[0].path,
              branchCreated: input.createBranch,
            };
          }
          Object.assign(window, { lastCreation: input });
          throw new Error('Preview only');
        },
      }}
    />,
  );
}
