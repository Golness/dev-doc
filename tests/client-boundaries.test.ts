import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

test('reusable controls and previews stay independent of workspace actions', async () => {
  const { metafile } = await build({
    entryPoints: ['src/client/index.cts'],
    write: false,
    metafile: true,
    bundle: true,
    packages: 'external',
    platform: 'browser',
    external: ['*.css', '*.svg', '*.ts?sandbox'],
    loader: { '.jsonc': 'text' },
  });
  // Shared validators must not pull the command dispatcher back into their own import chain.
  const checked = new Set<string>();
  function checkDependencies(path: string, chain: string[]) {
    if (checked.has(path)) return;
    assert.ok(!chain.includes(path), [...chain, path].join(' -> '));
    for (const dep of metafile.inputs[path].imports) {
      if (!dep.external) checkDependencies(dep.path, [...chain, path]);
    }
    checked.add(path);
  }
  checkDependencies('src/client/index.cts', []);

  // Follow actual browser imports, including indirect imports through other controls.
  // Shared contracts and type-only imports are not Client actions.
  const actions = new Set([
    'DeliveryBar',
    'DeliveryOverview',
    'DeliveryHistory',
    'useOverview',
    'CodingAction',
    'CodeReview',
    'BatchTools',
    'TaskPlanView',
    'SolutionView',
    'SolutionReview',
    'SolutionRule',
    'useTaskPlan',
    'solutionTasks',
    'saveDocument',
    'useRequirementUpdate',
    'api',
    'useWorkspaceBranch',
    'useRuleSession',
    'useRequirementSync',
    'useFileSnapshots',
    'documentActivity',
    'openvikingApi',
    'OpenVikingImportAction',
    'ruleRuns',
    'RuleActionButton',
    'writingDrafts',
    'WorkspaceDocument',
    'DocumentPage',
    'WritingEditor',
    'ruleDiagnostics',
    'RequirementSync',
    'WorkspaceTasks',
    'taskModel',
    'SettingsWorkspace',
    'Panel',
    'WorkspaceView',

    'EntryDialog',
    'FileIndexDialog',
    'FilesView',
    'CreateForm',
    'WritingDocument',
    'StandardsView',
    'SettingsPanel',
    'RequirementView',
    'ApplicableRules',
    'PromptSettings',
    'YunxiaoSettings',
    'OpenVikingSettings',
    'RequirementTabs',
  ]);
  function check(root: string, forbidden: Set<string>) {
    const visited = new Set<string>();
    function walk(path: string, chain: string[]) {
      if (visited.has(path)) return;
      visited.add(path);
      const source = metafile.inputs[path];
      assert.ok(source, path);
      for (const dep of source.imports) {
        if (dep.external) continue;
        const name = dep.path.match(/^src\/client\/(.+)\.tsx?$/)?.[1];
        if (!name) continue;
        assert.ok(!forbidden.has(name), [...chain, name].join(' -> '));
        walk(dep.path, [...chain, name]);
      }
    }
    walk('src/client/' + root + '.tsx', [root]);
  }
  for (const name of [
    'StageNavigation',
    'StageSurface',
    'TaskDetail',
    'TaskEditor',
    'TaskReview',
    'PlanningScope',
    'SolutionEvidence',
    'DirectoryChooser',
    'ReaderSearch',
    'DocumentTabs',
    'DraftConflict',
    'DoctorResults',
    'PathChange',
    'SettingsFailure',
    'RuleDialogs',
    'RulePicker',
    'RulePreview',
    'RuleDetail',
    'RuleSourceTags',
    'ResolutionBasis',
    'CreationPreview',
    'WorkspaceHeader',
    'DocumentEditor',
    'RequirementUpdateDialog',
    'StatusPath',
    'Popover',
    'SearchField',
    'FileFilters',
    'TreeFilters',
    'RuleFilters',
    'TreeToolbar',
    'FileEntryActions',
    'SecretFieldInput',
    'ReadingPanels',
    'SkillPreview',
    'TimeoutField',
    'CopyButton',
    'EditorStatus',
    'PaneDivider',
    'TabStrip',
    'TabManager',
    'Segments',
    'Controls',
    'TooltipScope',
    'Icon',
    'Picker',
    'Notification',
    'ActionBar',
    'DatePicker',
    'Modal',
    'Select',
    'SplitButton',
    'ContextMenu',
    'StateGuide',
    'FileTree',
    'FileSidebar',
    'DocumentPreview',
    'MarkdownEditor',
    'AgentTaskTray',
    'TaskUpdates',
    'TextDiff',
    'TextMatches',
    'AssetViewer',
    'CodeEditor',
    'DocumentOutline',
    'SettingsTabs',
  ])
    check(name, actions);
  check('RuleDetail', new Set(['ResolutionBasis', 'RuleDialogs', 'RulePicker']));
  check('TreeFilters', new Set(['FileFilters', 'RuleFilters']));
  check('RulePicker', new Set(['RuleDialogs', 'ApplicableRules']));
  // Features meet at the workbench. Shared document handling must never bring another page along.
  const pages = new Set(['RequirementView', 'StandardsView', 'FilesView', 'SettingsWorkspace']);
  for (const page of pages) check(page, pages);
  // Both ordinary creation and sync use the same dialog.
  check('CreateForm', pages);
  check('TraceForm', pages);
  check('TraceContinuation', pages);
  check('WritingDocument', pages);
  check('WritingEditor', pages);
  check('DocumentPage', new Set([...pages, 'WritingEditor', 'WorkspaceDocument']));
  assert.ok(
    !metafile.inputs['src/client/DatePicker.tsx'].imports.some(
      (dep) => dep.path === 'src/shared/branch.ts',
    ),
  );
});
