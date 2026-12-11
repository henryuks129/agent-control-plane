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
    return <FullPage title="Can’t reach acp" text={loadError.offline ? 'acp’s local server is not running, or this page lost it. Start it from your project folder, then try again.' : loadError.message} command={loadError.offline ? 'acp ui' : undefined} onRetry={retry} busy={retrying} />;
  }
  if (overview && !overview.project.root) {
    return <FullPage title="That folder isn’t a Git project" text="acp keeps each thread in its own Git worktree, so it needs Git. Start acp ui from a project folder, or make this folder a repository." command="git init" onRetry={retry} busy={retrying} />;
  }
  if (!overview) return <div className="center" style={{ height: '100%' }}><span className="skel" style={{ width: 120, height: 14 }} aria-label="Loading" /></div>;
  return <Shell><Route path={path} /></Shell>;
}
