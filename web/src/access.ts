// Kept in memory only. The token never enters a query, browser storage, or an agent request.
let token = '';
export const accessHeaders = (): Record<string, string> => token ? {Authorization: 'Bearer ' + token} : {};

export async function requestAccess(): Promise<void> {
  const hash = new URLSearchParams(location.hash.slice(1));
  const offered = hash.get('acp-token');
  if (offered) history.replaceState(null, '', location.pathname + location.search);
  const host = document.getElementById('root')!;
  async function check(value: string): Promise<boolean> {
    token = value.trim();
    try { return (await fetch('/api/access', {headers:accessHeaders(), cache:'no-store'})).ok; }
    catch { return false; }
  }
  // Desktop authenticates its own requests in the main process; no token enters page storage.
  if ('acpDesktop' in window && await check('')) return;
  if (offered && await check(offered)) return;
  token = '';
  return new Promise(resolve => {
    const form = document.createElement('form');
    form.style.cssText = 'max-width:420px;margin:15vh auto;padding:24px;display:grid;gap:16px;font-family:system-ui';
    const title = document.createElement('h1'); title.textContent = 'Connect to acp';
    const label = document.createElement('label'); label.textContent = 'Instance access token';
    const input = document.createElement('input'); input.type='password'; input.autocomplete='off'; input.required=true; input.id='access-token'; label.htmlFor=input.id;
    const note = document.createElement('p'); note.textContent = 'Use the access token from the ACP data folder (api-token), or ask the person running this instance.';
    const button = document.createElement('button'); button.type='submit'; button.textContent='Connect';
    const error = document.createElement('p'); error.setAttribute('role','alert');
    form.append(title,note,label,input,button,error); host.replaceChildren(form);
    form.onsubmit = async event => {
      event.preventDefault(); button.disabled=true;
      const value=input.value; input.value='';
      if (await check(value)) {host.replaceChildren();resolve();return;}
      token=''; error.textContent='Unable to connect. Check the instance and its access token.'; button.disabled=false; input.focus();
    };
  });
}
