import { clientStyles } from './clientStyles';
import { RuleRuns } from './ruleRuns';
import * as React from 'react';
import type { ComponentType } from 'react';
import { api } from './api';
import { directoryBrowser, type WorkspaceBrowser } from './directoryBrowser';
import { dictionaries, type Translate } from './locale';
import { Panel } from './Panel';
import { ProbeStore } from './probes';
import { requestWriting } from './agentRequests';
import { WritingDrafts } from './writingDrafts';
import { DocumentDrafts } from './drafts';
import { Trigger } from './Trigger';
import type { SessionId } from '../shared/dsh-identity';
import type { SubagentAddress } from '../shared/agentRun';
import { useAnchoredSurface } from './useAnchoredSurface';
import { BrandIcon } from './BrandIcon';
import css from './ui.module.css';

type Dispose = () => void;
interface Context {
  effect(setup: () => Dispose, label?: string): Dispose;
  slots: {
    inject(owner: string, setup: () => Dispose): Dispose;
    register<P>(
      options: {
        name: string;
        id?: string;
        key?: string;
        order?: number;
        locale?: string;
        inject?: () => object;
      },
      component: ComponentType<P>,
    ): Dispose;
  };
  locale: {
    register(namespace: string, dictionaries: Record<string, Record<string, string>>): Dispose;
    bind(namespace: string): Translate;
  };
  uiWorkspace: WorkspaceBrowser & { openSession(address: SubagentAddress): void };
  sidebarRightTabs: {
    register(entry: {
      id: string;
      kind: string;
      multiple: boolean;
      priority: 'user';
      title: () => string;
    }): Dispose;
  };
  sidebarRight: {
    mounted: { getSnapshot(): SessionId | undefined; subscribe(listener: () => void): Dispose };
    openTab(kind: string): void;
  };
}

/** DSH supplies React, locale props, session props and selector hooks at each Slot. */
export = {
  inject: ['slots', 'sidebarRightTabs', 'sidebarRight', 'locale', 'uiWorkspace'],
  apply(ctx: Context): Dispose {
    const disposers: Dispose[] = [];
    let disposed = false;
    const close = () => {
      if (disposed) {
        return;
      }
      disposed = true;
      const failures: unknown[] = [];
      for (const dispose of [...disposers].reverse()) {
        try {
          dispose();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length) {
        throw new AggregateError(failures, 'DevDoc cleanup failed');
      }
    };
    ctx.effect(() => close, 'dev-doc: client lifetime');
    try {
      disposers.push(ctx.locale.register('dev-doc', dictionaries));
      const t = ctx.locale.bind('dev-doc');
      const clientApi = { ...api, listDirectories: directoryBrowser(ctx.uiWorkspace) };
      const openSubagent = (address: SubagentAddress) => ctx.uiWorkspace.openSession(address);
      const drafts = new DocumentDrafts();
      const probes = new ProbeStore();
      const ruleRuns = new RuleRuns();
      const rules = {
        pending: ruleRuns.pending,
        start: ruleRuns.start,
        stop: ruleRuns.stop,
        dismiss: ruleRuns.dismiss,
      };
      disposers.push(() => ruleRuns.close());
      const writing = new WritingDrafts(requestWriting);
      const writingActions = {
        start: writing.start,
        stop: writing.stop,
        edit: writing.edit,
        review: writing.review,
      };
      disposers.push(() => writing.close());
      const probeActions = { start: probes.start.bind(probes), stop: probes.stop.bind(probes) };
      disposers.push(() => probes.close());
      disposers.push(() => drafts.clear());
      disposers.push(
        ctx.effect(() => {
          const element = document.createElement('style');
          element.dataset.devDoc = 'styles';
          element.textContent = clientStyles;
          document.head.append(element);
          return () => element.remove();
        }, 'dev-doc: styles'),
      );
      disposers.push(
        ctx.sidebarRightTabs.register({
          id: 'dev-doc',
          kind: 'dev-doc',
          multiple: false,
          priority: 'user',
          title: () => 'DevDoc',
        }),
      );
      const open = () => ctx.sidebarRight.openTab('dev-doc');
      disposers.push(
        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register(
            {
              name: 'sidebar.footer.action',
              id: 'dev-doc-trigger',
              order: 10,
              locale: 'dev-doc',
              inject: () => ({
                api: clientApi,
                openSubagent,
                open,
                useSurface: useAnchoredSurface,
                drafts,
                probes: probeActions,
                writing: writingActions,
                rules,
                hooks: {
                  mounted: ctx.sidebarRight.mounted,
                  probe: probes,
                  writing,
                  rules: ruleRuns,
                },
              }),
            },
            Trigger,
          ),
        ),
      );
      disposers.push(
        ctx.slots.inject('sidebar.right.pane.tab', () =>
          ctx.slots.register(
            {
              name: 'sidebar.right.pane.tab',
              key: 'dev-doc',
              locale: 'dev-doc',
              inject: () => ({
                api: clientApi,
                openSubagent,
                drafts,
                probes: probeActions,
                writing: writingActions,
                rules,
                hooks: { probe: probes, writing, rules: ruleRuns },
              }),
            },
            Panel,
          ),
        ),
      );
      disposers.push(
        ctx.slots.inject('sidebar.right.pane.tab.title', () =>
          ctx.slots.register(
            {
              name: 'sidebar.right.pane.tab.title',
              key: 'dev-doc',
              locale: 'dev-doc',
            },
            () =>
              React.createElement(
                'span',
                { className: css.brandTitle },
                React.createElement(BrandIcon),
                t('brand'),
              ),
          ),
        ),
      );
      return close;
    } catch (error) {
      close();
      throw error;
    }
  },
};
