export function environment(
  extra: Readonly<Record<string, string>> | undefined,
  isolated: boolean,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(process.env)) {
    if (
      !isolated &&
      /^(HOME|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_CONFIG_HOME|XDG_DATA_HOME|CODEX_HOME|CLAUDE_CONFIG_DIR)$/i.test(
        key,
      )
    )
      continue;
    if (!/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|LANG|LC_ALL)$/i.test(key))
      env[key] = undefined;
  }
  return { ...env, ...extra };
}
