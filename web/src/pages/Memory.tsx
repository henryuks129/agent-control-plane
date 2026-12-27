// The shared memory, read from its real files: the layers, the project
// knowledge, the path rules, proposed rules, and what a task on one file
// would receive. Reading only; changes go through the files and Git.
import { useEffect, useState } from 'react';
import { api, type MemoryResponse, type ResolvedMemory } from '../api';
import { Page } from '../components/Shell';
import { Banner, Empty, Skeleton } from '../components/ui';
import { Link } from '../router';
import { useApp } from '../state';
import { StepButton } from '../components/StepButton';
import { hints, isDesktop } from '../hints';

const TABS: Array<[string, string]> = [['layers', 'Layers'], ['knowledge', 'Knowledge'], ['rules', 'Rules'], ['proposed', 'Proposed'], ['receives', 'What a file gets']];

function Receives() {
  const [file, setFile] = useState('');
  const [result, setResult] = useState<ResolvedMemory | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    // The previous path's answer never shows under a new path.
    setResult(null);
    setError(null);
    if (!file.trim()) return;
    // An answer for a path the person has since changed must not show.
    let active = true;
    const timer = setTimeout(() => {
      api.resolve(file.trim()).then(next => { if (active) { setResult(next); setError(null); } }, failure => { if (active) setError(String(failure.message ?? failure)); });
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [file]);
  return (
    <>
      <div className="row" style={{ marginBottom: 14 }}><input className="mono" value={file} onChange={event => setFile(event.target.value)} placeholder="src/memory/store.ts" aria-label="File path" style={{ width: 320 }} /></div>
      {error && <Banner tone="bad" icon="alert">{error}</Banner>}
      {!result && !error && <p className="sm muted">Type a path from this project to see which layers a task on it would receive.</p>}
      {result && (
        <>
          <div className="list">{result.sections.length === 0 ? <div className="item"><span className="grow muted">Nothing: no memory applies to this file yet.</span></div> : result.sections.map((section, i) => (
            <div className="item" key={`${section.layer}-${section.title}`}><span className="layer" style={{ padding: 0, border: 0 }}><span className="n">{i + 1}</span></span><span className="grow">{section.title}</span><span className="xs muted num">{section.layer} · {section.bytes} B</span></div>
          ))}</div>
          {result.omittedRules.length > 0 && <p className="notice">Left out to stay within the rule budget: {result.omittedRules.join(', ')}. An agent can ask for them by name.</p>}
          <p className="notice">The task's own checkpoint is added when the task runs.</p>
        </>
      )}
    </>
  );
}

export function MemoryPage({ tab }: { tab: string }) {
  const { overview, noteOffline } = useApp();
  const [memory, setMemory] = useState<MemoryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = TABS.some(([key]) => key === tab) ? tab : 'layers';
  useEffect(() => { api.memory().then(setMemory, failure => { noteOffline(failure); setError(failure instanceof Error ? failure.message : String(failure)); }); }, [noteOffline]);
  // "No memory yet" is about the layers; proposals and lookups have their own empty states.
  // Every layer must be empty, the task layer's local files included.
  const desktop = isDesktop();
  const setUp = hints.memoryEmpty(desktop);
  const empty = memory && !memory.knowledge && memory.rules.length === 0 && memory.layers.every(layer => layer.bytes === null) && current !== 'proposed';
  return (
    <Page crumb={overview?.project.name} title="Memory">
      <div className="page-head"><div><h2>Memory</h2><p>One memory every agent reads. Plain files; the narrower layer wins.</p></div></div>
      <div className="tabs" role="tablist">
        {TABS.map(([key, label]) => (
          <Link key={key} role="tab" className={`tab ${current === key ? 'on' : ''}`} to={key === 'layers' ? '/memory' : `/memory/${key}`} style={{ textDecoration: 'none' }}>
            {label}{key === 'rules' && memory?.rules.length ? <span className="count">{memory.rules.length}</span> : null}{key === 'proposed' && memory?.proposals.length ? <span className="count">{memory.proposals.length}</span> : null}
          </Link>
        ))}
      </div>
      {error && <Banner tone="bad" icon="alert">Could not read memory: {error}</Banner>}
      {!memory && !error && <Skeleton rows={4} />}
      {empty && current !== 'receives' && <Empty icon="memory" title="No memory yet" action={setUp.command ? <code className="cmd">{setUp.command}</code> : <StepButton primary action="init-memory" work={async () => setMemory(await api.initMemory())} />}>{setUp.text}</Empty>}
      {memory && !empty && current === 'layers' && (
        <div className="tw"><table className="table"><thead><tr><th>Layer</th><th>Where</th><th className="hide-sm">In Git</th><th>Now</th></tr></thead><tbody>
          {memory.layers.map((layer, i) => (
            <tr key={layer.layer}><td><span className="row"><span className="layer" style={{ padding: 0, border: 0 }}><span className="n">{i + 1}</span></span>{layer.title}</span></td>
              <td className="mono" style={{ wordBreak: 'break-all' }}>{layer.where}</td><td className="hide-sm">{layer.inGit ? 'Yes' : 'No'}</td><td className="num">{layer.summary}</td></tr>
          ))}
        </tbody></table></div>
      )}
      {memory && !empty && current === 'knowledge' && (memory.knowledge
        ? <><div className="card" style={{ padding: 0 }}><pre className="textblock">{memory.knowledge}</pre></div><p className="notice mono">.acp/knowledge.md · in Git · edit the file and commit it</p></>
        : <Empty icon="file" title="No project knowledge yet">Write goals, rules and decisions in <span className="mono">.acp/knowledge.md</span>.</Empty>)}
      {memory && !empty && current === 'rules' && (memory.rules.length
        ? <div className="tw"><table className="table"><thead><tr><th>Rule</th><th>Applies to</th><th className="hide-sm">Check</th><th className="hide-sm">From</th></tr></thead><tbody>
            {memory.rules.map(rule => <tr key={rule.name} title={rule.body}><td className="mono">{rule.name}</td><td className="mono secondary">{rule.paths.join(', ') || (rule.keywords.length ? `words: ${rule.keywords.join(', ')}` : 'nothing yet')}</td><td className="hide-sm mono">{rule.check ?? '—'}</td><td className="hide-sm">{rule.learnedFrom ?? 'You'}</td></tr>)}
          </tbody></table></div>
        : <Empty icon="file" title="No rules yet">Rules live in <span className="mono">.acp/rules/</span>, one file each.</Empty>)}
      {memory && !empty && current === 'proposed' && (memory.proposals.length
        ? <div className="grid">{memory.proposals.map(proposal => (
            <div className="card" key={proposal.name}><div className="row"><span className="mono grow">{proposal.name}</span><span className="xs muted mono">{proposal.paths.join(', ')}</span></div>
              <div className="sm" style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>{proposal.body}</div>
              {(hint => <p className="notice">{hint.text} {hint.command ? <code className="cmd">{hint.command}</code> : <StepButton small action="accept" work={async () => setMemory(await api.acceptProposal(proposal.name))} />}</p>)(hints.acceptProposal(desktop, proposal.name))}</div>
          ))}</div>
        : <Empty icon="memory" title="Nothing proposed">Rules agents propose wait here for you.</Empty>)}
      {memory && current === 'receives' && <Receives />}
    </Page>
  );
}
