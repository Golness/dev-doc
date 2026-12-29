import { cssText as deliveryCssText } from './delivery.module.css';
import { cssText as reviewCssText } from './codeReview.module.css';
import { cssText as codingCssText } from './coding.module.css';
import { cssText as taskPlanCssText } from './task-plan.module.css';
import { cssText as solutionCssText } from './solution.module.css';
import { cssText as tabsCssText } from './tabs.module.css';
import { cssText as rulesCssText } from './rules.module.css';
import { cssText as guideCssText } from './guide.module.css';
import { cssText as agentStatusCssText } from './agent-status.module.css';
import { cssText as skillSettingsCssText } from './skillSettings.module.css';
import { cssText as settingsCssText } from './settings.module.css';
import { cssText as files } from './files.module.css';
import { cssText as diff } from './diff.module.css';
import { cssText as layout } from './ui.module.css';
import { cssText as select } from './select.module.css';
import { cssText as controls } from './controls.module.css';
import { cssText as modal } from './modal.module.css';
import { cssText as actionBar } from './action-bar.module.css';
import { cssText as viewer } from './assetViewer.module.css';

// The standalone browser suite mounts exactly the style set delivered to the Host.
export const clientStyles = [
  layout,
  select,
  controls,
  modal,
  actionBar,
  files,
  agentStatusCssText,
  diff,
  settingsCssText,
  skillSettingsCssText,
  rulesCssText,
  solutionCssText,
  taskPlanCssText,
  codingCssText,
  deliveryCssText,
  reviewCssText,
  guideCssText,
  tabsCssText,
  viewer,
].join('\n');
