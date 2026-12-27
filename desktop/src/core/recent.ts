// The projects opened most recently, newest first.

const MOST = 8;

export function rememberProject(list: readonly string[], project: string): string[] {
  return [project, ...list.filter(item => item !== project)].slice(0, MOST);
}
