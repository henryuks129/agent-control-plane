// What every page shares: the project, its threads, the agents, and whether
// acp can be reached. Threads refresh on a timer so the sidebar's states stay
// current; the open thread follows its own live stream.
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, type AgentsResponse, type Overview, type ThreadSummary } from './api';

interface AppState {
  overview: Overview | null;
  /** Set when the first load failed; the app shows a full-page error. */
  loadError: ApiError | null;
  threads: ThreadSummary[] | null;
  agents: AgentsResponse | null;
  agentsError: string | null;
  agentsLoading: boolean;
  /** False after a request could not reach acp; true again once one does. */
  online: boolean;
  reload: () => Promise<void>;
  reloadThreads: () => Promise<void>;
  reloadAgents: (refresh?: boolean) => Promise<void>;
  setAgents: (agents: AgentsResponse) => void;
  noteOffline: (error: unknown) => void;
}

const Context = createContext<AppState | null>(null);

const THREADS_EVERY_MS = 4000;

export function AppStateProvider({ children }: { children: ReactNode }) {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [loadError, setLoadError] = useState<ApiError | null>(null);
  const [threads, setThreads] = useState<ThreadSummary[] | null>(null);
  const [agents, setAgents] = useState<AgentsResponse | null>(null);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [online, setOnline] = useState(true);
  const agentsAsked = useRef(false);

  const noteOffline = useCallback((error: unknown) => { if (error instanceof ApiError && error.offline) setOnline(false); }, []);

  const reloadThreads = useCallback(async () => {
    try {
      const list = await api.threads();
      setThreads(list.threads);
      setOnline(true);
    } catch (error) {
      noteOffline(error);
    }
  }, [noteOffline]);

  const reload = useCallback(async () => {
    try {
      const next = await api.overview();
      setOverview(next);
      setLoadError(null);
      setOnline(true);
      if (next.project.root) await reloadThreads();
    } catch (error) {
      setLoadError(error instanceof ApiError ? error : new ApiError(0, String(error), true));
    }
  }, [reloadThreads]);

  const reloadAgents = useCallback(async (refresh = false) => {
    agentsAsked.current = true;
    setAgentsLoading(true);
    try {
      setAgents(await api.agents(refresh));
      setAgentsError(null);
    } catch (error) {
      noteOffline(error);
      setAgentsError(error instanceof Error ? error.message : String(error));
    } finally {
      setAgentsLoading(false);
    }
  }, [noteOffline]);

  useEffect(() => { void reload(); }, [reload]);
  // Checking agents starts every agent tool on the computer, so it runs once
  // the project is known, and again only when the person asks.
  useEffect(() => { if (overview?.project.root && !agentsAsked.current) void reloadAgents(); }, [overview, reloadAgents]);
  useEffect(() => {
    if (!overview?.project.root) return;
    const timer = setInterval(() => { void reloadThreads(); }, THREADS_EVERY_MS);
    return () => clearInterval(timer);
  }, [overview, reloadThreads]);

  return (
    <Context.Provider value={{ overview, loadError, threads, agents, agentsError, agentsLoading, online, reload, reloadThreads, reloadAgents, setAgents, noteOffline }}>
      {children}
    </Context.Provider>
  );
}

export function useApp(): AppState {
  const value = useContext(Context);
  if (!value) throw new Error('useApp outside AppStateProvider');
  return value;
}
