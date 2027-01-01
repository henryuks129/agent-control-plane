// The last model the person picked for each agent, kept in this browser.
const key = (agent: string) => `acp-model:${agent}`;

export const keptModel = (agent: string): string | null => localStorage.getItem(key(agent));
export const keepModel = (agent: string, model: string | null): void => { if (model) localStorage.setItem(key(agent), model); else localStorage.removeItem(key(agent)); };
