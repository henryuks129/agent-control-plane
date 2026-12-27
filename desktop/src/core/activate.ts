/**
 * What the app does when it is asked to show itself (the Dock icon, or a
 * second launch) and no window is open. With no project open yet there is
 * nothing to show, so it asks for one: cancelling the first folder dialog
 * must not leave the app open with no way back but the menu.
 */
export function onActivate(state: { hasWindow: boolean; hasServer: boolean }): 'nothing' | 'open-window' | 'choose-project' {
  if (state.hasWindow) return 'nothing';
  return state.hasServer ? 'open-window' : 'choose-project';
}
