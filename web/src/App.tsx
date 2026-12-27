import { useEffect, useState } from 'react';
import { Shell } from './components/Shell';
import { AgentsPage } from './pages/Agents';
import { ChatPage, ChatsPage } from './pages/Chats';
import { MemoryPage } from './pages/Memory';
import { NewThreadPage } from './pages/NewThread';
import { FullPage, NotBuiltPage, SettingsPage } from './pages/Other';
import { ReviewDetailPage, ReviewQueuePage } from './pages/Review';
import { ThreadPage } from './pages/Thread';
import { segments, usePath } from './router';
import { noProjectPage } from './no-project';
import { hints, isDesktop } from './hints';
import { StepButton } from './components/StepButton';
import { api } from './api';
import { useApp } from './state';

function Route({ path }: { path: string }) {
  const [page, id] = segments(path);
  if (page === 'threads' && id) return <ThreadPage key={id} id={id} />;
  if (page === 'review') return id && id !== 'decided' ? <ReviewDetailPage key={id} id={id} /> : <ReviewQueuePage tab={id ?? 'waiting'} />;
  if (page === 'agents') return <AgentsPage />;
  if (page === 'chats') return id ? <ChatPage key={id} id={id} /> : <ChatsPage />;
  if (page === 'memory') return <MemoryPage tab={id ?? 'layers'} />;
  if (page === 'library') return <NotBuiltPage title="Library" what="Design references that become skills, and the shared skills and plugins." />;
  if (page === 'saved') return <NotBuiltPage title="Saved" what="Replies and excerpts you kept, with a link to where they came from." />;
  if (page === 'settings') return <SettingsPage />;
  return <NewThreadPage />;
}

export function App() {
  const { overview, loadError, reload } = useApp();
  const path = usePath();
  const [retrying, setRetrying] = useState(false);
  const retry = () => { setRetrying(true); void reload().finally(() => setRetrying(false)); };
  useEffect(() => { document.getElementById('root')?.querySelector('.scroll')?.scrollTo?.(0, 0); }, [path]);

  if (loadError && !overview) {
    const offline = hints.offline(isDesktop());
    return <FullPage title="Can’t reach acp" text={loadError.offline ? offline.text : loadError.message} command={loadError.offline ? offline.command : undefined} onRetry={retry} busy={retrying} />;
  }
  if (overview && !overview.project.root) {
    const page = noProjectPage(overview.project.problem, isDesktop(), (window as { acpDesktop?: { platform?: string } }).acpDesktop?.platform);
    const work = page.action === 'git-init' ? () => api.gitInit().then(reload) : page.action === 'install-git' ? () => api.installGit() : undefined;
    return <FullPage title={page.title} text={page.text} command={page.command} onRetry={retry} busy={retrying} step={page.action && work ? <StepButton primary action={page.action} work={work} /> : undefined} />;
  }
  if (!overview) return <div className="center" style={{ height: '100%' }}><span className="skel" style={{ width: 120, height: 14 }} aria-label="Loading" /></div>;
  return <Shell><Route path={path} /></Shell>;
}
