import type { Translate } from './locale';
import controls from './controls.module.css';

/** ProseMirror node views use DOM controls without creating another React root. */
export function editorAction(label: string, action: (button: HTMLButtonElement) => void) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = [controls.button, controls.sm, controls.ghost].join(' ');
  button.textContent = label;
  button.onclick = () => action(button);
  return button;
}

export async function copyText(button: HTMLButtonElement, value: string, t: Translate) {
  if (button.disabled) return;
  button.disabled = true;
  try {
    await navigator.clipboard.writeText(value);
    button.textContent = t('deskCopied');
  } catch {
    button.textContent = t('copyFailed');
  } finally {
    button.disabled = false;
  }
}
