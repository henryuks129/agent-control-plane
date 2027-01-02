// The sidebar's project switcher, and adding a project: a local Git folder
// picked from this computer's folders, or a clone of a Git address.
import { useEffect, useRef, useState } from 'react';
import { api, type FolderListing } from '../api';
import { Icon } from '../icons';
import { useApp } from '../state';
import { Banner } from './ui';

function AddProject({ onClose }: { onClose: () => void }) {
  const { overview, reloadProjects, switchProject } = useApp();
  const [tab, setTab] = useState<'folder' | 'clone'>('folder');
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [typed, setTyped] = useState('');
  const [url, setUrl] = useState('');
  const [parent, setParent] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const open = async (path: string) => {
    setError(null);
    try { const next = await api.browse(path); setListing(next); setTyped(next.path); } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  };
  // Start next to the current project: other projects usually live beside it.
  useEffect(() => {
    const start = overview?.project.root ? overview.project.root.replace(/\/[^/]+$/, '') : '~';
    setParent(start);
    void open(start);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // A native modal dialog moves focus in, keeps Tab inside and makes the page behind it inert.
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    return () => opener?.focus();
  }, []);

  const finish = async (work: () => Promise<{ id: string }>) => {
    setBusy(true); setError(null);
    try {
      const entry = await work();
      await reloadProjects();
      switchProject(entry.id);
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    // Escape cancels the dialog; a press on the backdrop lands on the dialog itself.
    <dialog ref={dialog} className="modal" aria-labelledby="add-project-title" onCancel={event => { event.preventDefault(); onClose(); }}
      onMouseDown={event => { if (event.target === event.currentTarget) { const box = event.currentTarget.getBoundingClientRect(); if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) onClose(); } }}>
        <div className="row"><h2 id="add-project-title" className="grow">Add project</h2><button className="quiet icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button></div>
        <div className="seg" role="tablist">
          <button role="tab" className={tab === 'folder' ? 'on' : ''} onClick={() => setTab('folder')}>Folder</button>
          <button role="tab" className={tab === 'clone' ? 'on' : ''} onClick={() => setTab('clone')}>Clone</button>
        </div>
        {error && <Banner tone="bad" icon="alert">{error}</Banner>}
        {tab === 'folder' ? (
          <>
            <form className="row" onSubmit={event => { event.preventDefault(); void open(typed); }}>
              <input className="mono grow" value={typed} onChange={event => setTyped(event.target.value)} aria-label="Folder path" placeholder="~/code" />
              <button type="submit" className="quiet">Go</button>
            </form>
            <div className="list folder-list">
              {listing?.parent && <button className="item" onClick={() => void open(listing.parent!)}><Icon name="back" className="muted" /><span className="grow">..</span></button>}
              {listing?.entries.length === 0 && <div className="item"><span className="muted sm">No folders here</span></div>}
              {listing?.entries.map(entry => (
                <button className="item" key={entry.path} onClick={() => void open(entry.path)} onDoubleClick={() => entry.isGit && void finish(() => api.addProject(entry.path))}>
                  <Icon name={entry.isGit ? 'branch' : 'folder'} className="muted" /><span className="grow">{entry.name}</span>{entry.isGit && <span className="pill ok">Git</span>}
                </button>
              ))}
            </div>
            <div className="row"><span className="xs muted grow" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{listing?.path}</span>
              <button className="primary" disabled={busy || !listing} onClick={() => listing && void finish(() => api.addProject(listing.path))}>{busy ? 'Adding…' : 'Add this folder'}</button></div>
          </>
        ) : (
          <form onSubmit={event => { event.preventDefault(); void finish(() => api.cloneProject(url.trim(), parent.trim())); }} style={{ display: 'grid', gap: 10 }}>
            <label className="xs muted">Git address<input className="mono" value={url} onChange={event => setUrl(event.target.value)} placeholder="https://github.com/owner/repo.git" style={{ width: '100%', marginTop: 4 }} required /></label>
            <label className="xs muted">Into folder<input className="mono" value={parent} onChange={event => setParent(event.target.value)} style={{ width: '100%', marginTop: 4 }} required /></label>
            <div className="row"><span className="xs muted grow">Private repositories use your own Git sign-in.</span><button type="submit" className="primary" disabled={busy || !url.trim()}>{busy ? 'Cloning…' : 'Clone'}</button></div>
          </form>
        )}
    </dialog>
  );
}

export function ProjectSwitcher({ onNavigate }: { onNavigate: () => void }) {
  const { overview, projects, project, switchProject } = useApp();
  const [menu, setMenu] = useState(false);
  const [adding, setAdding] = useState(false);
  const active = projects?.find(entry => (project ? entry.id === project : entry.current));
  return (
    <div style={{ position: 'relative' }}>
      <button className="project" onClick={() => setMenu(open => !open)} aria-haspopup="menu" aria-expanded={menu} title={overview?.project.root ?? ''}>
        <Icon name="folder" /><span className="grow" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'left' }}>{active?.name ?? overview?.project.name ?? '…'}</span><span className="chev"><Icon name="down" /></span>
      </button>
      {menu && (
        <div className="popover" role="menu" style={{ top: '100%', bottom: 'auto', marginTop: 4, width: '100%', minWidth: 220 }} onMouseLeave={() => setMenu(false)}>
          {projects?.map(entry => (
            <button key={entry.id} role="menuitemradio" aria-checked={entry === active} disabled={!entry.exists} onClick={() => { setMenu(false); onNavigate(); switchProject(entry.id); }} title={entry.root}>
              <Icon name={entry === active ? 'check' : 'folder'} /><span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{entry.name}</span><span className="k">{entry.exists ? (entry.threads || '') : 'missing'}</span>
            </button>
          ))}
          <button role="menuitem" onClick={() => { setMenu(false); setAdding(true); }}><Icon name="plus" />Add project</button>
        </div>
      )}
      {adding && <AddProject onClose={() => setAdding(false)} />}
    </div>
  );
}
