// API keys for model services and the models each one offers, on the
// Settings page. A key is typed here and sent once; the server keeps it in
// the system keychain (or a Git-ignored .env) and never sends it back, so
// this page only ever shows where a key is kept and its last characters.
import { useEffect, useState } from 'react';
import { api, type ApiModelsResponse, type KeyInfo } from '../api';
import { Banner, Skeleton, timeAgo } from '../components/ui';
import { Icon } from '../icons';

const WHERE: Record<NonNullable<KeyInfo['source']>, string> = {
  keychain: 'in the system keychain',
  '.env': 'in the project’s .env file',
  environment: 'from your shell’s environment',
};

function status(provider: KeyInfo): [string, string] {
  if (provider.source) return ['ok', 'Key saved'];
  if (!provider.keyRequired) return provider.models !== null ? ['ok', 'Reached'] : ['', 'No key needed'];
  return ['', 'No key'];
}

function Provider({ provider, onChange }: { provider: KeyInfo; onChange: () => void }) {
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState('');
  const [extra, setExtra] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'warn' | 'bad'; text: string } | null>(null);
  const [pill, label] = status(provider);

  const act = async (work: () => Promise<{ ok: boolean; models: string[]; error: string | null; note: string | null } | unknown>) => {
    setBusy(true); setResult(null);
    try {
      const answer = await work() as { ok?: boolean; models?: string[]; error?: string | null; note?: string | null };
      if (answer.ok === false) setResult({ tone: 'bad', text: answer.error ?? 'The test failed.' });
      else if (answer.note) setResult({ tone: 'warn', text: answer.note });
      else if (answer.ok) setResult({ tone: 'ok', text: `Works: ${answer.models?.length ?? 0} model${answer.models?.length === 1 ? '' : 's'}.` });
      else setResult(null);
      // The key leaves this page's memory as soon as it has been sent.
      setKey('');
      if (answer.ok !== false) setOpen(false);
      onChange();
    } catch (failure) {
      setResult({ tone: 'bad', text: failure instanceof Error ? failure.message : String(failure) });
    } finally {
      setBusy(false);
    }
  };

  const save = () => act(() => api.saveKey(provider.id, { key: key.trim(), extra }));
  const canSave = (key.trim() || !provider.keyRequired) && provider.extra.every(setting => extra[setting.env]?.trim());

  return (
    <div className="item" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <span className="grow">
          <strong>{provider.name}</strong>
          <span className="sub">
            {provider.source ? <>Key {WHERE[provider.source]}{provider.masked && <> · <span className="mono">{provider.masked}</span></>}</> : provider.local ? 'Runs on this computer' : 'No key saved'}
            {provider.models !== null && <> · {provider.models} model{provider.models === 1 ? '' : 's'}, listed {timeAgo(provider.checkedAt)}</>}
          </span>
        </span>
        <span className={`pill ${pill}`}>{label}</span>
        {(provider.source || !provider.keyRequired) && <button className="quiet" style={{ fontSize: 12 }} disabled={busy} onClick={() => void act(() => api.testKey(provider.id))}>Test</button>}
        {provider.source && provider.source !== 'environment' && <button className="quiet" style={{ fontSize: 12 }} disabled={busy} onClick={() => void act(() => api.removeKey(provider.id))}>Remove</button>}
        <button className="quiet" style={{ fontSize: 12 }} aria-expanded={open} onClick={() => setOpen(value => !value)}>{provider.source ? 'Replace' : provider.keyRequired ? 'Add key' : 'Set up'}</button>
      </div>
      {open && (
        <form className="row" style={{ flexWrap: 'wrap', marginTop: 10 }} onSubmit={event => { event.preventDefault(); if (canSave && !busy) void save(); }}>
          <input
            type="password" className="grow mono" autoComplete="off" spellCheck={false} aria-label={`${provider.name} API key`}
            placeholder={provider.keyRequired ? 'Paste the API key' : 'API key (optional)'} value={key} onChange={event => setKey(event.target.value)}
          />
          {provider.extra.map(setting => (
            <input key={setting.env} className="mono" autoComplete="off" spellCheck={false} aria-label={setting.label} placeholder={setting.label}
              value={extra[setting.env] ?? ''} onChange={event => setExtra(current => ({ ...current, [setting.env]: event.target.value }))} />
          ))}
          <button className="primary" type="submit" disabled={!canSave || busy}>{busy ? 'Testing…' : 'Save and test'}</button>
        </form>
      )}
      {result && <div style={{ marginTop: 10 }}><Banner tone={result.tone} icon={result.tone === 'ok' ? 'check' : 'alert'}>{result.text}</Banner></div>}
      {open && provider.notInDocs.length > 0 && <p className="xs muted" style={{ margin: '8px 0 0' }}>Not in {provider.name}’s docs, so not guaranteed: {provider.notInDocs.join('; ')}.</p>}
    </div>
  );
}

function Models({ models, onRefresh, busy }: { models: ApiModelsResponse; onRefresh: () => void; busy: boolean }) {
  const [filter, setFilter] = useState('');
  const shown = models.models.filter(model => model.name.toLowerCase().includes(filter.trim().toLowerCase()));
  return (
    <>
      <div className="section-title">Models from your keys <button className="link" disabled={busy} onClick={onRefresh}>{busy ? 'Asking…' : 'Refresh'}</button></div>
      {models.errors.map(error => <Banner key={error.provider} tone="bad" icon="alert">{error.provider}: {error.error}</Banner>)}
      {models.models.length === 0 && models.errors.length === 0 && <p className="xs muted">Add a key above and its models appear here.</p>}
      {models.models.length > 0 && (
        <div className="card">
          <input aria-label="Filter models" placeholder={`Filter ${models.models.length} models`} value={filter} onChange={event => setFilter(event.target.value)} style={{ width: '100%' }} />
          <div style={{ marginTop: 10, display: 'flex', gap: 6, flexWrap: 'wrap', maxHeight: 220, overflow: 'auto' }}>
            {shown.slice(0, 200).map(model => <span className="pill mono" key={model.name} title={`In an OpenCode thread: ${model.opencode}`}>{model.name}</span>)}
            {shown.length > 200 && <span className="pill">+{shown.length - 200} more; filter to see them</span>}
          </div>
          <p className="xs muted" style={{ margin: '10px 0 0' }}>
            Ask a question: <code className="cmd">acp run api --model {shown[0]?.name ?? 'service/model'} "…"</code>. To let one change files, start an OpenCode thread with the model <span className="mono">{shown[0]?.opencode ?? 'acp-service/model'}</span>, or add <span className="mono">--edit</span>. The key reaches OpenCode only through its environment.
          </p>
        </div>
      )}
    </>
  );
}

export function KeysSection() {
  const [providers, setProviders] = useState<KeyInfo[] | null>(null);
  const [models, setModels] = useState<ApiModelsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modelsBusy, setModelsBusy] = useState(false);

  const loadModels = async (refresh = false) => {
    setModelsBusy(true);
    try { setModels(await api.apiModels(refresh)); } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); } finally { setModelsBusy(false); }
  };
  const load = async () => {
    try { setProviders((await api.keys()).providers); setError(null); } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    void loadModels();
  };
  useEffect(() => { void load(); }, []);

  return (
    <>
      <div className="section-title">Model API keys</div>
      <p className="xs muted" style={{ margin: '0 0 10px' }}>
        <Icon name="lock" /> Keys go to your system keychain, or to a .env file Git ignores. They are never sent back to this page, written to logs or put in a prompt. The same keys work with <span className="mono">acp keys</span> in a terminal.
      </p>
      {error && <Banner tone="bad" icon="alert">{error}</Banner>}
      {!providers && !error && <Skeleton rows={4} />}
      {providers && <div className="list">{providers.map(provider => <Provider key={provider.id} provider={provider} onChange={() => void load()} />)}</div>}
      {models && <Models models={models} busy={modelsBusy} onRefresh={() => void loadModels(true)} />}
    </>
  );
}
