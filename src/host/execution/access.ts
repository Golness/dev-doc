/** Omitted switches inherit the caller's existing permissions. True never forces a grant. */
export interface TaskAccess {
  readonly nativeTools?: boolean;
  readonly shell?: boolean;
  readonly reads?: boolean;
  readonly edits?: boolean;
  readonly webSearch?: boolean;
  readonly images?: boolean;
  readonly skills?: boolean;
  readonly mcp?: boolean;
  readonly plugins?: boolean;
  readonly hooks?: boolean;
  readonly memory?: boolean;
  readonly multiAgent?: boolean;
  readonly projectInstructions?: boolean;
  readonly approvals?: boolean;
  readonly sharedSkillPaths?: boolean;
  readonly denyTools?: readonly string[];
}

/** Explicit opt-in for evidence-only workflows and unattended connection probes. */
export const isolatedAccess = Object.freeze({
  nativeTools: false,
  shell: false,
  reads: false,
  edits: false,
  webSearch: false,
  images: false,
  skills: false,
  mcp: false,
  plugins: false,
  hooks: false,
  memory: false,
  multiAgent: false,
  projectInstructions: false,
  approvals: false,
  sharedSkillPaths: false,
});

export function nativeDenied(access: TaskAccess, name: string) {
  if (access.denyTools?.includes(name)) return true;
  if (
    access.reads === false &&
    ['read', 'glob', 'grep', 'str_replace_editor', 'read_image'].includes(name)
  )
    return true;
  if (
    access.shell === false &&
    ['bash', 'pwsh', 'shell', 'exec_command', 'write_stdin'].includes(name)
  )
    return true;
  if (
    access.edits === false &&
    ['edit', 'write', 'str_replace_editor', 'apply_patch', 'edit_file', 'write_file'].includes(name)
  )
    return true;
  if (access.skills === false && name === 'skill') return true;
  if (access.mcp === false && /^mcp[_.:]/.test(name)) return true;
  if (
    access.multiAgent === false &&
    /^(spawn_agent|delegate|delegate_agent|subagent|send_message|interrupt_agent|wait_agent|list_agents|list_subagent_models)$/.test(
      name,
    )
  )
    return true;
  if (access.images === false && /^(read_image|view_image|image_gen|image_generation)$/.test(name))
    return true;
  return access.webSearch === false && /^(web|web_search|web_fetch)$/.test(name);
}
