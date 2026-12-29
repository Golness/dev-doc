import { randomBytes } from 'node:crypto';
import { parseProject, projectNames, type Lookup } from '../shared/ruleProject';

import { explicit, scopeInfo, explain, ruleFingerprint } from './rulePlan';
import { isLibraryError } from '../shared/ruleDiagnostics';
import { AppError } from '../shared/errors';
import { ovErrors } from '../shared/errors/ov';
import { transportErrors } from '../shared/errors/transport';
import { workspaceErrors } from '../shared/errors/workspace';
import {
  parseRuleDisplay,
  parseSelection,
  type RuleDisplay,
  type RulePage,
} from '../shared/applicableRules';
import { record, type RuleCommand } from '../shared/workspace';
import { resolveRules, type QueryStandards } from './ruleResolver';
import { ruleIndex } from '../shared/ruleCatalog';
import { parseStandards, type StandardsSnapshot } from '../shared/openviking';
import { JSON_RESPONSE_BYTES } from '../shared/protocol';
import type { PromptContext } from './execution/prompt';

interface Resolver extends PromptContext {
  request: (command: unknown, signal: AbortSignal) => Promise<unknown>;
  queryStandards: QueryStandards;
  check: () => void;
}

/** Keep private document inputs and catalog authority on the Host side of the owner API. */
export async function applicableRules(ctx: Resolver, command: RuleCommand): Promise<RulePage> {
  const { directory, path, expectedProjectPath, action } = command;
  const { workspace, signal } = ctx;
  const request = async (change: {
    action: string;
    catalog?: StandardsSnapshot['catalog'];
    codes?: string[];
    revision?: string;
    fingerprint?: string | null;
    pending?: ReturnType<typeof parseSelection>['pending'];
    display?: RuleDisplay;
    library?: string;
  }) => {
    signal.throwIfAborted();
    if (change.action !== 'read') ctx.check();
    return ctx.request(
      {
        operation: 'applicableRules',
        id: workspace.id,
        workspace: workspace.path,
        directory,
        path,
        expectedProjectPath,
        change,
      },
      signal,
    );
  };
  const invoke = async (change: Parameters<typeof request>[0]) =>
    parseSelection(await request(change));
  const started = performance.now();
  let state = await invoke({ action: 'read' });
  let basis = scopeInfo(state);
  const tooLarge =
    Buffer.byteLength(state.requirement) + Buffer.byteLength(state.design) > 512 * 1024;
  const deciding = action === 'adopt' || action === 'keep';
  const proposal = state.verification === 'pending' ? state.pending : null;
  if (deciding && (!proposal || proposal.token !== command.token))
    throw new AppError(ovErrors.conflict, 409);
  let difference: RulePage['difference'];
  let fingerprint = '';
  let reused = false;
  const parsing = action === 'auto' || action === 'parse';
  const deadlineMs = Date.now() + ctx.executionMs;
  const projects = projectNames(state.identity);
  const references = [
    ...new Set([
      ...state.selected,
      ...(proposal?.add ?? []),
      ...(proposal?.remove ?? []),
      ...(proposal?.review ?? []),
      ...('codes' in command ? command.codes : []),
    ]),
  ];
  const load = async (paths: string[], toolSignal?: AbortSignal) => {
    const { project, ...data } = record(
      await ctx.queryStandards(
        {
          operation: 'standardTopics',
          stage: 'coding',
          projects,
          resolve:
            (parsing || action === 'unmatch' || !!proposal) &&
            !tooLarge &&
            !!state.requirement.trim(),
          paths: [...new Set(paths)],
          codes: references,
        },
        toolSignal,
      ),
    );
    const lookup = parseProject(project);
    if (lookup.status === 'ready' && !projects.includes(lookup.id))
      throw new AppError(ovErrors.invalidResponse, 502);
    return { lookup, snapshot: parseStandards(data) };
  };
  let lookup: Lookup;
  const scopedInput = (project: Extract<Lookup, { status: 'ready' }>) => ({
    ...state,
    entries: project.scopes,
    required: project.required,
    scenes: project.scenes,
    eligible: project.eligible,
    readAlso: project.readAlso,
  });
  let snapshot: StandardsSnapshot;
  let resolved: Awaited<ReturnType<typeof resolveRules>> | undefined;
  let warning: RulePage['warning'] = null;
  try {
    ({ lookup, snapshot } = await load([]));
    basis = scopeInfo(state, lookup);
    if (lookup.status === 'ready') {
      fingerprint = ruleFingerprint(state.documentRevision, lookup);
    }
    if (!snapshot.catalog?.complete) warning = 'incomplete';
    else if (!state.requirement.trim()) warning = 'noDocument';
    else if (lookup.status !== 'ready') warning = 'noScope';
    else if (action === 'auto' && proposal) {
      if (proposal.library !== snapshot.revision || proposal.fingerprint !== fingerprint)
        warning = 'expired';
    } else if (
      action === 'auto' &&
      state.verification === 'verified' &&
      state.fingerprint === fingerprint
    )
      reused = true;
    else if (parsing) {
      if (tooLarge) {
        warning = 'limited';
      } else {
        const project = lookup;
        resolved = await resolveRules(
          ctx,
          scopedInput(project),
          snapshot,
          deadlineMs,
          [expectedProjectPath, directory, path].filter(Boolean).join('/').replaceAll('\\', '/'),
          async (paths, signal) => {
            const { snapshot: next, lookup: verified } = await load(paths, signal);
            if (
              next.revision !== snapshot.revision ||
              verified.status !== 'ready' ||
              verified.id !== project.id
            )
              throw new AppError(ovErrors.conflict, 409);
            return next;
          },
        );
        snapshot = resolved.snapshot;
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if (
      (!parsing && action !== 'view' && action !== 'read') ||
      !(error instanceof AppError) ||
      !isLibraryError(error.code)
    )
      throw error;
    return {
      verification: state.verification,
      selected: state.selected,
      added: state.added,
      basis,
      snapshot: null,
      evidence: [],
      warning: 'unavailable',
      diagnostics: { libraryError: error.code },
    };
  }
  const catalog = snapshot.catalog;
  let hits: RulePage['evidence'] = [];
  let diagnostics: RulePage['diagnostics'];
  let review: RulePage['review'];
  const checkPublication = async () => {
    if ((await ctx.queryStandards({ operation: 'standardsRevision' })) !== snapshot.revision)
      throw new AppError(ovErrors.conflict, 409);
    ctx.check();
    signal.throwIfAborted();
  };
  if (parsing && !warning && catalog && resolved && lookup.status === 'ready') {
    const input = scopedInput(lookup);
    const { ranked, result, plan, stats } = resolved;
    const checked = new Set(ranked.map((r) => r.rule.id));
    if (input.required.some((id) => !checked.has(id)))
      throw new AppError(ovErrors.invalidResponse, 502);
    const eligible = ranked.filter((item) => !state.excluded.includes(item.rule.id));
    const required = eligible
      .filter((item) => item.sources.includes('required'))
      .map((item) => item.rule.id);
    basis = explain(basis, input, snapshot, plan, ranked, result);
    basis.stats = stats;
    hits = [...result.hits, ...result.proposals];
    warning = result.warning;
    diagnostics = result.diagnostics;
    if (warning || result.proposals.length) {
      const fresh = (warning ? hits : result.proposals).filter(
        (hit) =>
          !(warning ? state.selected : state.added).includes(hit.id) &&
          !state.excluded.includes(hit.id),
      );
      review = {
        revision: state.documentRevision,
        libraryRevision: snapshot.revision,
        model: fresh.map((h) => h.id),
      };
    }
    await checkPublication();
    if (warning) {
      const latest = await invoke({ action: 'read' });
      if (latest.revision !== state.revision) throw new AppError(ovErrors.conflict, 409);
      state = latest;
    } else if (!ranked.length && state.selected.length) {
      warning = 'incomplete';
    } else {
      // Parse replaces verified automatic codes. Keep the prior verified set on a partial run.
      // Rust retains deferred/retired codes and owns manual additions and exclusions.
      const active = new Set(catalog.active);
      const manual = new Set(state.added);
      const automatic = result.hits.map((h) => h.id);
      const codes = [...new Set([...required, ...automatic])].filter(
        (id) => !manual.has(id) && !state.excluded.includes(id),
      );
      const old = state.selected.filter((id) => active.has(id) && !manual.has(id));
      const add = codes.filter((id) => !state.selected.includes(id));
      const remove = old.filter((id) => !codes.includes(id));
      if (
        !warning &&
        (state.fingerprint === fingerprint ||
          !!review?.model.length ||
          (state.initialized && state.fingerprint === null && old.length > 0)) &&
        (add.length || remove.length)
      ) {
        difference = { add, remove, token: randomBytes(32).toString('hex') };
      }
      // Reject a response that cannot carry the complete decision before writing it.
      stats.totalMs = Math.round(performance.now() - started);
      const display = { library: snapshot.revision, rows: basis.rows, stats, evidence: hits };
      parseRuleDisplay({ kind: 'ruleDisplay', display }, basis, snapshot.revision);
      const upperBound = {
        basis,
        difference,
        snapshot,
        selected: [...state.selected, ...codes],
        review,
        added: state.added,
        evidence: hits,
        diagnostics,
        warning,
      };
      if (Buffer.byteLength(JSON.stringify(upperBound)) + 1024 > JSON_RESPONSE_BYTES)
        throw new AppError(transportErrors.responseTooLarge, 413);
      state = await invoke({
        action: 'parse',
        display,
        fingerprint: warning ? null : fingerprint,
        pending:
          !warning && (difference || review?.model.length)
            ? {
                token: difference?.token ?? randomBytes(32).toString('hex'),
                library: snapshot.revision,
                document: state.documentRevision,
                fingerprint,
                add: difference?.add ?? [],
                remove: difference?.remove ?? [],
                review: review?.model ?? [],
              }
            : null,
        codes,
        revision: state.revision,
        catalog,
      });
    }
  } else if (action === 'unmatch') {
    if (
      !catalog ||
      warning ||
      proposal ||
      lookup.status !== 'ready' ||
      state.verification !== 'verified' ||
      command.revision !== state.revision ||
      command.libraryRevision !== snapshot.revision ||
      state.fingerprint !== fingerprint
    )
      throw new AppError(ovErrors.conflict, 409);
    const protectedIds = new Set([
      ...lookup.required,
      ...state.added,
      ...explicit(state.requirement),
      ...explicit(state.design),
    ]);
    const remove = new Set(command.codes);
    if (command.codes.some((id) => protectedIds.has(id) || !state.selected.includes(id)))
      throw new AppError(ovErrors.conflict, 409);
    await checkPublication();
    state = await invoke({
      action: 'parse',
      codes: state.selected.filter((id) => !state.added.includes(id) && !remove.has(id)),
      pending: null,
      revision: state.revision,
      catalog,
      fingerprint,
    });
  } else if (deciding) {
    if (
      !proposal ||
      !catalog ||
      warning ||
      proposal.library !== snapshot.revision ||
      proposal.fingerprint !== fingerprint
    )
      throw new AppError(ovErrors.conflict, 409);
    // Only the persisted proposal determines whether an accepted ID is added or removed.
    const offered = new Set([...proposal.add, ...proposal.remove]);
    const accepted = action === 'keep' ? new Set<string>() : new Set(command.accepted ?? offered);
    for (const id of accepted) if (!offered.has(id)) throw new AppError(ovErrors.conflict, 409);
    await checkPublication();
    const keep = state.selected.filter(
      (id) => catalog.active.includes(id) && !state.added.includes(id),
    );
    state = await invoke({
      action: 'parse',
      codes: [
        ...keep.filter((id) => !accepted.has(id)),
        ...proposal.add.filter((id) => accepted.has(id)),
      ],
      pending:
        proposal.review.length && (proposal.add.length || proposal.remove.length)
          ? { ...proposal, token: randomBytes(32).toString('hex'), add: [], remove: [] }
          : null,
      revision: state.revision,
      catalog,
      fingerprint,
    });
  } else if (action === 'auto') {
    if (reused || proposal) {
      await checkPublication();
      const latest = await invoke({ action: 'read' });
      if (latest.revision !== state.revision) throw new AppError(ovErrors.conflict, 409);
    }
  } else if (action !== 'inspect' && action !== 'view' && action !== 'parse' && action !== 'read') {
    if (!catalog) throw new AppError(ovErrors.invalidResponse, 502);
    if (
      action === 'confirm' &&
      (warning ||
        proposal?.add.length ||
        proposal?.remove.length ||
        (proposal &&
          (proposal.library !== snapshot.revision ||
            command.codes.some((id) => !proposal.review.includes(id)))) ||
        command.revision !== state.documentRevision ||
        command.libraryRevision !== snapshot.revision)
    )
      throw new AppError(ovErrors.conflict, 409);
    await checkPublication();
    state = await invoke(
      action === 'confirm'
        ? { action, codes: command.codes, revision: state.revision, catalog }
        : 'codes' in command
          ? { action, codes: command.codes, revision: state.revision, catalog }
          : { action, catalog },
    );
  }
  if (state.verification === 'pending' && state.pending && !warning) {
    const p = state.pending;
    if (p.library !== snapshot.revision || p.fingerprint !== fingerprint) warning = 'expired';
    else {
      if (p.add.length || p.remove.length)
        difference = { token: p.token, add: p.add, remove: p.remove };
      if (p.review.length)
        review = {
          token: p.token,
          revision: state.documentRevision,
          libraryRevision: p.library,
          model: p.review,
        };
    }
  }
  ctx.check();
  let displayUnavailable = false;
  if (
    !basis.run &&
    !warning &&
    state.initialized &&
    (state.verification === 'pending' ? state.pending?.fingerprint : state.fingerprint) ===
      fingerprint &&
    (state.verification === 'verified' || state.verification === 'pending') &&
    !parsing &&
    action !== 'read' &&
    action !== 'inspect'
  ) {
    let restored;
    try {
      restored = parseRuleDisplay(
        await request({ action: 'display', revision: state.revision, library: snapshot.revision }),
        basis,
        snapshot.revision,
      );
    } catch (error) {
      signal.throwIfAborted();
      if (
        !(error instanceof AppError) ||
        (error.code !== workspaceErrors.unsupportedFile &&
          error.code !== workspaceErrors.workspaceOperationFailed &&
          error.code !== transportErrors.invalidInput &&
          error.code !== transportErrors.invalidResponse)
      )
        throw error;
      // A corrupt projection must not hide the authoritative list or block delivery.
      displayUnavailable = true;
    }
    ctx.check();
    if (restored) {
      basis = restored.basis;
      hits = restored.evidence;
      // Restore controls reflect the current manual choices, even after a restart.
      const excluded = new Set(state.excluded);
      for (const row of basis.rows) {
        if (row.sources.includes('required')) {
          if (excluded.has(row.id)) row.decision = 'excluded';
          else if (row.decision === 'excluded') row.decision = 'required';
        } else if (excluded.has(row.id)) row.manuallyExcluded = true;
        else delete row.manuallyExcluded;
      }
    }
  }
  if (!basis.run && lookup.status === 'ready') {
    basis.rows = lookup.required
      .filter((id) => state.excluded.includes(id))
      .map((id) => ({ id, sources: ['required'], decision: 'excluded' }));
  }
  basis.revision = state.revision;
  if (basis.stats && warning) basis.stats.totalMs = Math.round(performance.now() - started);
  const selected = new Set(state.selected);
  const evidence = hits.filter((h) => selected.has(h.id) || !!review || !!difference);
  const shown = new Set([
    ...state.selected,
    ...(action === 'inspect' ? command.codes : []),
    ...(review?.model ?? []),
    ...(difference?.add ?? []),
  ]);
  const paths = new Set(
    [...ruleIndex(snapshot.files).values()]
      .filter((rule) => shown.has(rule.id))
      .map((rule) => rule.path),
  );
  const files = snapshot.files.filter((file) => paths.has(file.path) || file.path === 'RULES.md');
  const { locations: _locations, ...publicSnapshot } = snapshot;
  const page = {
    ...(displayUnavailable && { displayUnavailable: true as const }),
    ...(lookup.status === 'ready' && {
      required: lookup.required.filter((id) => selected.has(id)),
    }),
    verification: state.verification,
    basis,
    ...(reused ? { reused } : {}),
    ...(difference ? { difference } : {}),
    selected: state.selected,
    added: state.added,
    snapshot: { ...publicSnapshot, files },
    evidence,
    warning,
    ...(diagnostics ? { diagnostics } : {}),
    ...(review ? { review } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(page)) > JSON_RESPONSE_BYTES)
    throw new AppError(transportErrors.responseTooLarge, 413);
  return page;
}
