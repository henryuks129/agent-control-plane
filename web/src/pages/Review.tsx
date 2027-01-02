// The review queue and one change: deterministic evidence apart from the
// agent's own words, the files and the diff, then approve or reject.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, subscribe, type FullDiff, type Review } from '../api';
import { Page, Top } from '../components/Shell';
import { AgentMark, Banner, Empty, Skeleton, STATUS_LABEL, timeAgo } from '../components/ui';
import { Icon } from '../icons';
import { Link } from '../router';
import { useApp } from '../state';

export function ReviewQueuePage({ tab }: { tab: string }) {
  const { overview, threads } = useApp();
  const current = tab === 'decided' ? 'decided' : 'waiting';
  const withChanges = threads?.filter(thread => thread.changedFiles > 0) ?? [];
  const waiting = withChanges.filter(thread => !thread.decided);
  const decided = withChanges.filter(thread => thread.decided);
  const list = current === 'waiting' ? waiting : decided;
  return (
    <Page crumb={overview?.project.name} title="Review">
      <div className="page-head"><div><h2>Review</h2><p>Nothing reaches your project until you approve it.</p></div></div>
      <div className="tabs" role="tablist">
        <Link role="tab" className={`tab ${current === 'waiting' ? 'on' : ''}`} to="/review" style={{ textDecoration: 'none' }}>Waiting{waiting.length ? <span className="count">{waiting.length}</span> : null}</Link>
        <Link role="tab" className={`tab ${current === 'decided' ? 'on' : ''}`} to="/review/decided" style={{ textDecoration: 'none' }}>Decided</Link>
      </div>
      {threads === null && <Skeleton />}
      {threads && list.length === 0 && (current === 'waiting'
        ? <Empty icon="review" title="Nothing to review">A thread whose agent changed files shows up here.</Empty>
        : <Empty icon="review" title="No decisions yet">Changes you approve or reject are kept here.</Empty>)}
      {list.length > 0 && (
        <div className="list">
          {list.map(thread => (
            <Link key={thread.id} className="item" to={`/review/${thread.id}`} style={{ textDecoration: 'none', color: 'inherit' }}>
              <AgentMark agent={thread.agent} name={thread.agentName} />
              <span className="grow"><strong>{thread.name}</strong><span className="sub">{thread.changedFiles} {thread.changedFiles === 1 ? 'file' : 'files'} · {thread.agentName} · {timeAgo(thread.updatedAt)}</span></span>
              {thread.decided ? <span className={`pill ${thread.decided === 'approved' ? 'ok' : ''}`}>{thread.decided === 'approved' ? 'Applied' : 'Rejected'}</span>
                : thread.status === 'working' ? <span className="pill">Working</span>
                : thread.status === 'done' ? <span className="pill ok">Ready</span>
                : <span className="pill warn">{STATUS_LABEL[thread.status]}</span>}
              <Icon name="chev" className="muted" />
            </Link>
          ))}
        </div>
      )}
      <p className="notice">Counts come from each thread's last checkpoint; open one to read its changes from Git.</p>
    </Page>
  );
}

function Diff({ text }: { text: string }) {
  const lines = text.split('\n');
  return (
    <pre className="diff" aria-label="Diff">
      {lines.map((line, i) => {
        const cls = line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ') ? 'h'
          : line.startsWith('@@') ? 'h' : line.startsWith('+') ? 'a' : line.startsWith('-') ? 'd' : '';
        return <span key={i} className={cls}>{line || ' '}</span>;
      })}
    </pre>
  );
}

const DOT = { passed: '', failed: 'bad', 'not-run': 'off', unknown: 'wait' } as const;

export function ReviewDetailPage({ id }: { id: string }) {
  const { overview, threads, reloadThreads, noteOffline } = useApp();
  const [full, setFull] = useState<FullDiff | null>(null);
  const [fullError, setFullError] = useState<string | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const [goal, setGoal] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<number | null>(null);

  const load = useCallback(async () => {
    try { const [next, detail] = await Promise.all([api.review(id), api.thread(id)]); setReview(next); setGoal(detail.turnsList[0]?.request ?? null); setError(null); } catch (failure) { noteOffline(failure); setError(failure instanceof ApiError ? failure : new ApiError(0, String(failure))); }
  }, [id, noteOffline]);
  useEffect(() => { setReview(null); void load(); }, [load]);
  // The shared thread list refreshes on a timer; when this thread's state
  // changes (the agent finished, say), read the review again.
  const listed = threads?.find(thread => thread.id === id);
  const seen = useRef<string | null>(null);
  useEffect(() => {
    const key = listed ? `${listed.status}|${listed.updatedAt}|${listed.decided}` : null;
    if (seen.current !== null && key !== seen.current) void load();
    seen.current = key;
  }, [listed, load]);
  // Queueing a message changes neither the changes nor the thread's state, and
  // the person must see what a decision leaves unsent before they make it.
  useEffect(() => {
    setWaiting(null);
    return subscribe(id, message => { if (message.type === 'thread') setWaiting(message.queue.messages.length); }, () => {});
  }, [id]);
  useEffect(() => { if (review) document.title = `acp · Review ${review.thread.name}`; }, [review]);

  const back = <Link className="nav-item" to="/review" style={{ width: 'auto', border: '1px solid var(--line)', fontSize: 12 }}><Icon name="back" />Queue</Link>;
  if (error) return <Page crumb="Review" title="Review"><Empty icon="alert" title={error.status === 404 ? 'No thread with this id' : 'Could not read the changes'}>{error.message}</Empty></Page>;
  if (!review) return <><Top crumb="Review" title="Loading…" actions={back} /><div className="body"><section className="main scroll"><div className="page"><Skeleton rows={4} /></div></section></div></>;

  const { thread, changes, evidence, decision } = review;
  const queued = waiting ?? review.queued;
  const decide = async (verdict: 'approved' | 'rejected') => {
    if (!changes.revision) return;
    setBusy(true); setActionError(null);
    try {
      setReview(await api.decide(id, { verdict, revision: changes.revision, ...(note.trim() ? { note: note.trim() } : {}) }));
      setRejecting(false);
      void reloadThreads();
    } catch (failure) {
      noteOffline(failure);
      setActionError(failure instanceof Error ? failure.message : String(failure));
      // The changes may have moved on; show what is there now.
      if (failure instanceof ApiError && failure.status === 409) void load();
    } finally {
      setBusy(false);
    }
  };
  const failed = evidence.checks.filter(check => check.state === 'failed');
  // A diff cut for display must be read in full, for this revision, before it can be approved.
  const unread = changes.truncated && full?.revision !== changes.revision;
  const loadFull = async () => {
    if (!changes.revision) return;
    setFullError(null);
    try { setFull(await api.fullDiff(id, changes.revision)); } catch (failure) { setFullError(failure instanceof Error ? failure.message : String(failure)); if (failure instanceof ApiError && failure.status === 409) void load(); }
  };

  return (
    <>
      <Top crumb={<Link to={`/threads/${thread.id}`} style={{ color: 'inherit' }}>{overview?.project.name} · {thread.name}</Link>} title={`Review · ${thread.name}`} actions={back} />
      <div className="body"><section className="main scroll"><div className="page">
        {decision && (
          <Banner tone={decision.verdict === 'approved' ? 'ok' : 'warn'} icon={decision.verdict === 'approved' ? 'check' : 'close'}>
            {decision.verdict === 'approved' ? `Approved ${timeAgo(decision.at)}: ${decision.applied.length} ${decision.applied.length === 1 ? 'file was' : 'files were'} written to your project, not committed.` : `Rejected ${timeAgo(decision.at)}${decision.note ? `: ${decision.note}` : ''}. Nothing was applied.`}
          </Banner>
        )}
        {!decision && evidence.blockedBy && <Banner tone={failed.length ? 'bad' : 'warn'} icon="alert">{evidence.blockedBy}. Approval is off until that changes.</Banner>}
        {!decision && evidence.unscanned.length > 0 && <Banner tone="warn" icon="alert">{`The secret scan could not read ${evidence.unscanned.length === 1 ? 'this file' : `these ${evidence.unscanned.length} files`} as text, so it has not checked ${evidence.unscanned.length === 1 ? 'it' : 'them'}: ${evidence.unscanned.join(', ')}. Look at ${evidence.unscanned.length === 1 ? 'it' : 'them'} yourself before you approve.`}</Banner>}
        {queued > 0 && <Banner tone="warn" icon="alert">{`${queued} queued ${queued === 1 ? 'message' : 'messages'} ${decision ? `${queued === 1 ? 'was' : 'were'} not sent` : 'will not be sent if you approve or reject'}. The text stays in the thread.`}</Banner>}
        {actionError && <Banner tone="bad" icon="alert">{actionError}</Banner>}
        <div className="page-head">
          <div className="row"><AgentMark agent={thread.agent} name={thread.agentName} size="lg" /><div><h2>{thread.name}</h2>
            <p>{changes.files.length} {changes.files.length === 1 ? 'file' : 'files'} · +{changes.added} −{changes.removed}{changes.revision && <> · rev <span className="mono">{changes.revision}</span></>}</p></div></div>
          {!decision && (
            <div className="actions">
              <button className="quiet" onClick={() => setRejecting(open => !open)} disabled={busy || !changes.revision}>Reject</button>
              <button className="primary" onClick={() => void decide('approved')} disabled={busy || Boolean(evidence.blockedBy) || unread} title={evidence.blockedBy ?? (unread ? 'Read the whole diff first' : 'Writes these changes into your project files. Nothing is committed.')}><Icon name="check" />Approve &amp; apply</button>
            </div>
          )}
        </div>
        {rejecting && !decision && (
          <div className="card" style={{ marginBottom: 18 }}>
            <label className="xs muted" htmlFor="note">Why (optional, kept with the decision)</label>
            <textarea id="note" rows={2} value={note} onChange={event => setNote(event.target.value)} style={{ width: '100%', marginTop: 6 }} />
            <div className="row" style={{ marginTop: 8, justifyContent: 'flex-end' }}><button className="quiet" onClick={() => setRejecting(false)}>Cancel</button><button onClick={() => void decide('rejected')} disabled={busy}>Reject change</button></div>
          </div>
        )}
        <div className="grid g2" style={{ marginBottom: 22 }}>
          <div className="card"><div className="xs muted">Request</div><div className="sm" style={{ marginTop: 3, whiteSpace: 'pre-wrap' }}>{goal ?? review.thread.name}</div></div>
          <div className="card"><div className="xs muted">Scope</div><div className="sm" style={{ marginTop: 3 }}>Worktree branch <span className="mono">{changes.branch}</span>, from <span className="mono">{changes.base.slice(0, 7)}</span></div></div>
        </div>
        <div className="grid g2">
          <div><div className="section-title"><Icon name="check" />Checks · evidence</div>
            <div className="list">{evidence.checks.map(check => (
              <div className="item" key={check.name}><span className={`dot ${DOT[check.state]}`} /><span className="grow">{check.name}<span className="sub">{check.detail}</span></span><span className="xs muted">{check.state.replace('-', ' ')}</span></div>
            ))}</div></div>
          <div><div className="section-title"><Icon name="agents" />Agent's view · model judgment</div>
            <div className="card sm secondary" style={{ lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>{evidence.agentSays ?? 'The agent said nothing at the end of its turn.'}<div className="xs muted" style={{ marginTop: 8 }}>{thread.agentName} · not a check</div></div></div>
        </div>
        <div className="section-title">Files</div>
        {changes.files.length === 0 ? <Empty icon="file" title={changes.available ? 'No changes' : 'The worktree is gone'}>{changes.available ? 'The agent has not changed any file.' : 'Its files can no longer be read.'}</Empty> : (
          <div className="tw"><table className="table"><tbody>{changes.files.map(file => (
            <tr key={file.path}><td className="mono">{file.path}<span className="xs muted"> · {file.previousPath ? `renamed from ${file.previousPath}` : file.status}</span></td>
              <td className="num mono" style={{ textAlign: 'right', width: 110 }}>{file.binary ? <span className="muted">binary</span> : <><span className="diff-add">+{file.added}</span> <span className="diff-del">−{file.removed}</span></>}</td></tr>
          ))}</tbody></table></div>
        )}
        {changes.diff && <>
          <div className="section-title">Diff{unread && <><span className="pill warn">Only the start is shown</span><button className="link" onClick={() => void loadFull()}>Show all to approve</button></>}</div>
          {fullError && <Banner tone="bad" icon="alert">{fullError}</Banner>}
          <Diff text={full?.revision === changes.revision ? full.diff : changes.diff} />
        </>}
      </div></section></div>
    </>
  );
}
