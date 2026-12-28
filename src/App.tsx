import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Activity,
  AlertCircle,
  ArrowUp,
  Bell,
  BellOff,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Folder,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  GitBranch,
  GitPullRequest,
  Inbox,
  ListTodo,
  Loader2,
  MessageSquare,
  MessagesSquare,
  Plus,
  Radio,
  RotateCcw,
  Search,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  browseFolders,
  cancelRun,
  completeTask,
  createAgent,
  createProject,
  createTask,
  deleteProject,
  deleteTask,
  getHealth,
  listAgents,
  listApprovals,
  listMemories,
  listMessages,
  listProjects,
  listRuns,
  listTasks,
  pickFolder,
  resetTaskSession,
  subscribeEvents,
  type Agent,
  type Approval,
  type BrowseFolderEntry,
  type Health,
  type Memory,
  type Message,
  type Project,
  type Run,
  type SseEvent,
  type Task,
} from './api';
import { Agents } from './Agents';
import { AGENT_TEMPLATES } from './agentTemplates';
import { Board } from './Board';
import { ICON_SIZE, ICON_STROKE, OwlMark } from './icons';
import { InboxView } from './Inbox';
import { MemoryView } from './Memory';
import { Runs } from './Runs';

type MainMode = 'task' | 'agents' | 'memory';
type TaskTabKey = 'chat' | 'agent-chat' | 'inbox' | 'runs';

const ACTIVE_PROJECT_STORAGE_KEY = 'owlery.activeProjectId';
const NOTIFICATIONS_STORAGE_KEY = 'owlery.notificationsEnabled';

function readInitialNotificationsEnabled(): boolean {
  try {
    return (
      localStorage.getItem(NOTIFICATIONS_STORAGE_KEY) === 'true' &&
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted'
    );
  } catch {
    return false;
  }
}

function folderBasename(folderPath: string): string {
  const cleaned = folderPath.replace(/\/+$/, '');
  if (!cleaned) return '';
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY);
    } catch {
      return null;
    }
  });

  const [mainMode, setMainMode] = useState<MainMode>('task');
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [taskTab, setTaskTab] = useState<TaskTabKey>('chat');
  const [showCompletedTasks, setShowCompletedTasks] = useState(false);

  const [agents, setAgents] = useState<Agent[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [memories, setMemories] = useState<Memory[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [runActivityByRunId, setRunActivityByRunId] = useState<Record<string, string>>({});

  const [health, setHealth] = useState<Health | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [notificationsEnabled, setNotificationsEnabled] = useState<boolean>(
    readInitialNotificationsEnabled
  );
  const [loadingProjects, setLoadingProjects] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Add Project modal state
  const [showAddProject, setShowAddProject] = useState(false);
  const [projName, setProjName] = useState('');
  const [projPath, setProjPath] = useState('');
  const [projDesc, setProjDesc] = useState('');
  const [includeStarterTeam, setIncludeStarterTeam] = useState(true);
  const [creatingProject, setCreatingProject] = useState(false);

  const [pickingFolder, setPickingFolder] = useState(false);
  const [showFolderFinder, setShowFolderFinder] = useState(false);
  const [finderPath, setFinderPath] = useState('');
  const [finderParent, setFinderParent] = useState<string | null>(null);
  const [finderQuery, setFinderQuery] = useState('');
  const [finderDirs, setFinderDirs] = useState<BrowseFolderEntry[]>([]);
  const [finderLoading, setFinderLoading] = useState(false);
  const [finderError, setFinderError] = useState<string | null>(null);

  // New Task modal state
  const [showNewTaskModal, setShowNewTaskModal] = useState(false);
  const [taskTitle, setTaskTitle] = useState('');
  const [taskDesc, setTaskDesc] = useState('');
  const [taskCreateWorktree, setTaskCreateWorktree] = useState(false);
  const [creatingTask, setCreatingTask] = useState(false);

  // Inline Task Offboard panel state
  const [showOffboardPanel, setShowOffboardPanel] = useState(false);
  const [offboardSummary, setOffboardSummary] = useState('');
  const [saveSummaryToMemory, setSaveSummaryToMemory] = useState(true);
  const [completingTask, setCompletingTask] = useState(false);
  const [deletingTask, setDeletingTask] = useState(false);
  const [resettingSessionKey, setResettingSessionKey] = useState<string | null>(null);

  const browseReqIdRef = useRef(0);
  const finderQueryDirtyRef = useRef(false);
  const prevSseConnectedRef = useRef(false);
  const activeProjectIdRef = useRef<string | null>(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const notificationsEnabledRef = useRef(notificationsEnabled);
  notificationsEnabledRef.current = notificationsEnabled;
  const agentsRef = useRef(agents);
  agentsRef.current = agents;

  const reportError = useCallback((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    setError(msg);
  }, []);

  const refreshHealth = useCallback(async () => {
    try {
      const h = await getHealth();
      setHealth(h);
    } catch (err) {
      setHealth({ ok: false, bobAvailable: false });
      reportError(err);
    }
  }, [reportError]);

  const refreshProjects = useCallback(async (): Promise<Project[]> => {
    try {
      const list = await listProjects();
      setProjects(list);
      setActiveProjectId((prev) => {
        if (prev && list.some((p) => p.id === prev)) {
          return prev;
        }
        const next = list[0]?.id ?? null;
        try {
          if (next) {
            localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, next);
          } else {
            localStorage.removeItem(ACTIVE_PROJECT_STORAGE_KEY);
          }
        } catch {
          // ignore storage errors
        }
        return next;
      });
      return list;
    } catch (err) {
      reportError(err);
      return [];
    } finally {
      setLoadingProjects(false);
    }
  }, [reportError]);

  const refreshAgents = useCallback(
    async (projectId: string) => {
      try {
        const list = await listAgents(projectId);
        if (activeProjectIdRef.current === projectId) {
          setAgents(list);
        }
      } catch (err) {
        reportError(err);
      }
    },
    [reportError]
  );

  const refreshTasks = useCallback(
    async (projectId: string) => {
      try {
        const list = await listTasks(projectId);
        if (activeProjectIdRef.current === projectId) {
          setTasks(list);
          setActiveTaskId((prev) => {
            if (prev && list.some((t) => t.id === prev)) {
              return prev;
            }
            const firstOpen = list.find((t) => t.status === 'open');
            return firstOpen?.id ?? list[0]?.id ?? null;
          });
        }
      } catch (err) {
        reportError(err);
      }
    },
    [reportError]
  );

  const refreshApprovals = useCallback(
    async (projectId: string) => {
      try {
        const list = await listApprovals(projectId);
        if (activeProjectIdRef.current === projectId) {
          setApprovals(list);
        }
      } catch (err) {
        reportError(err);
      }
    },
    [reportError]
  );

  const refreshMessages = useCallback(
    async (projectId: string) => {
      try {
        const list = await listMessages(projectId);
        if (activeProjectIdRef.current === projectId) {
          setMessages(list);
        }
      } catch (err) {
        reportError(err);
      }
    },
    [reportError]
  );

  const refreshMemories = useCallback(
    async (projectId: string) => {
      try {
        const list = await listMemories(projectId);
        if (activeProjectIdRef.current === projectId) {
          setMemories(list);
        }
      } catch (err) {
        reportError(err);
      }
    },
    [reportError]
  );

  const refreshRuns = useCallback(
    async (projectId: string) => {
      try {
        const list = await listRuns(projectId);
        if (activeProjectIdRef.current === projectId) {
          setRuns(list);
        }
      } catch (err) {
        reportError(err);
      }
    },
    [reportError]
  );

  const refreshActiveProjectData = useCallback(
    async (projectId: string) => {
      await Promise.all([
        refreshAgents(projectId),
        refreshTasks(projectId),
        refreshApprovals(projectId),
        refreshMessages(projectId),
        refreshMemories(projectId),
        refreshRuns(projectId),
      ]);
    },
    [refreshAgents, refreshTasks, refreshApprovals, refreshMessages, refreshMemories, refreshRuns]
  );

  useEffect(() => {
    void refreshHealth();
    void refreshProjects();
  }, [refreshHealth, refreshProjects]);

  // Hard isolation: immediately clear all project-scoped state whenever activeProjectId changes.
  useEffect(() => {
    try {
      if (activeProjectId) {
        localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, activeProjectId);
      } else {
        localStorage.removeItem(ACTIVE_PROJECT_STORAGE_KEY);
      }
    } catch {
      // ignore storage errors
    }

    setAgents([]);
    setTasks([]);
    setActiveTaskId(null);
    setApprovals([]);
    setMessages([]);
    setMemories([]);
    setRuns([]);
    setRunActivityByRunId({});
    setShowOffboardPanel(false);
    setOffboardSummary('');
    setMainMode('task');
    setTaskTab('chat');

    if (activeProjectId) {
      void refreshActiveProjectData(activeProjectId);
    }
  }, [activeProjectId, refreshActiveProjectData]);

  // Clear offboard panel when switching task rooms.
  useEffect(() => {
    setShowOffboardPanel(false);
    setOffboardSummary('');
  }, [activeTaskId]);

  // Subscribe to SSE updates and coalesce rapid bursts.
  useEffect(() => {
    const pending = new Set<
      'projects' | 'agents' | 'tasks' | 'approvals' | 'messages' | 'memories' | 'runs' | 'health'
    >();
    let timer: number | null = null;

    const flush = () => {
      timer = null;
      const pid = activeProjectIdRef.current;
      const items = new Set(pending);
      pending.clear();

      if (items.has('health')) {
        void refreshHealth();
      }
      if (items.has('projects')) {
        void refreshProjects();
      }
      if (pid) {
        if (items.has('agents')) void refreshAgents(pid);
        if (items.has('tasks')) void refreshTasks(pid);
        if (items.has('approvals')) void refreshApprovals(pid);
        if (items.has('messages')) void refreshMessages(pid);
        if (items.has('memories')) void refreshMemories(pid);
        if (items.has('runs')) void refreshRuns(pid);
      }
    };

    const schedule = () => {
      if (timer === null) {
        timer = window.setTimeout(flush, 60);
      }
    };

    const isMessageForProject = (payload: unknown, projectId: string): payload is Message => {
      if (!payload || typeof payload !== 'object') return false;
      const candidate = payload as Partial<Message>;
      return (
        typeof candidate.id === 'string' &&
        typeof candidate.project_id === 'string' &&
        candidate.project_id === projectId &&
        typeof candidate.body === 'string' &&
        typeof candidate.created_at === 'string'
      );
    };

    const unsubscribe = subscribeEvents(
      (ev: SseEvent) => {
        const type = ev.type.toLowerCase();
        const pid = activeProjectIdRef.current;

        // Live tool/turn activity stream: update in place without HTTP refetch.
        if (type === 'run.activity') {
          if (pid && ev.projectId === pid && ev.payload && typeof ev.payload === 'object') {
            const p = ev.payload as { runId?: unknown; activity?: unknown };
            if (typeof p.runId === 'string' && typeof p.activity === 'string') {
              const { runId, activity } = p;
              setRunActivityByRunId((prev) =>
                prev[runId] === activity ? prev : { ...prev, [runId]: activity }
              );
            }
          }
          return;
        }

        // Clear live activity entry when a run finishes.
        if (type === 'run.updated' && ev.payload && typeof ev.payload === 'object') {
          const p = ev.payload as {
            id?: unknown;
            status?: unknown;
            agent_id?: unknown;
            error?: unknown;
            project_id?: unknown;
            task_id?: unknown;
          };
          if (
            typeof p.id === 'string' &&
            (p.status === 'completed' || p.status === 'failed' || p.status === 'cancelled')
          ) {
            const finishedId = p.id;
            setRunActivityByRunId((prev) => {
              if (!(finishedId in prev)) return prev;
              const next = { ...prev };
              delete next[finishedId];
              return next;
            });
          }

          if (
            (p.status === 'completed' || p.status === 'failed') &&
            notificationsEnabledRef.current &&
            typeof Notification !== 'undefined' &&
            Notification.permission === 'granted' &&
            document.hidden
          ) {
            const agentName =
              typeof p.agent_id === 'string'
                ? agentsRef.current.find((a) => a.id === p.agent_id)?.name ?? 'Agent'
                : 'Agent';
            const bodyText =
              p.status === 'failed'
                ? `@${agentName}: ${typeof p.error === 'string' && p.error ? p.error : 'Run failed'}`
                : `@${agentName} finished its run.`;
            try {
              const n = new Notification(`Owlery · Run ${p.status}`, { body: bodyText });
              n.onclick = () => {
                window.focus();
                if (typeof p.project_id === 'string' && p.project_id !== activeProjectIdRef.current) {
                  setActiveProjectId(p.project_id);
                }
                if (typeof p.task_id === 'string') {
                  setActiveTaskId(p.task_id);
                  setMainMode('task');
                  setTaskTab('runs');
                }
                n.close();
              };
            } catch {
              // Ignore notification failures in restricted contexts.
            }
          }
        }

        // Native notification for Needs You approvals when tab is hidden.
        if (
          type === 'approval.created' &&
          notificationsEnabledRef.current &&
          typeof Notification !== 'undefined' &&
          Notification.permission === 'granted' &&
          document.hidden &&
          ev.payload &&
          typeof ev.payload === 'object'
        ) {
          const p = ev.payload as {
            title?: unknown;
            project_id?: unknown;
            task_id?: unknown;
          };
          const titleText = typeof p.title === 'string' ? p.title : 'Approval requested';
          try {
            const n = new Notification('Owlery · Needs You', { body: titleText });
            n.onclick = () => {
              window.focus();
              if (typeof p.project_id === 'string' && p.project_id !== activeProjectIdRef.current) {
                setActiveProjectId(p.project_id);
              }
              if (typeof p.task_id === 'string') {
                setActiveTaskId(p.task_id);
                setMainMode('task');
                setTaskTab('inbox');
              }
              n.close();
            };
          } catch {
            // Ignore notification failures in restricted contexts.
          }
        }

        if (
          type === 'message.created' &&
          pid &&
          ev.projectId === pid &&
          isMessageForProject(ev.payload, pid)
        ) {
          const incoming = ev.payload;
          setMessages((prev) => {
            if (prev.some((m) => m.id === incoming.id)) {
              return prev;
            }
            const next = [...prev, incoming];
            next.sort((a, b) => {
              const ta = new Date(a.created_at).getTime();
              const tb = new Date(b.created_at).getTime();
              if (Number.isNaN(ta) || Number.isNaN(tb)) return a.created_at.localeCompare(b.created_at);
              return ta - tb;
            });
            return next;
          });
        }

        if (type.includes('project')) {
          pending.add('projects');
        }
        if (type.includes('health')) {
          pending.add('health');
        }

        const matchesProject = !ev.projectId || ev.projectId === pid;
        if (matchesProject && pid) {
          let matched = false;
          if (type.includes('agent')) {
            pending.add('agents');
            pending.add('tasks');
            matched = true;
          }
          if (type.includes('task')) {
            pending.add('tasks');
            matched = true;
          }
          if (type.includes('approval')) {
            pending.add('approvals');
            matched = true;
          }
          if (type.includes('message') || type.includes('board')) {
            pending.add('messages');
            matched = true;
          }
          if (type.includes('memor')) {
            pending.add('memories');
            matched = true;
          }
          if (type.includes('run')) {
            pending.add('runs');
            pending.add('agents');
            pending.add('tasks');
            matched = true;
          }
          if (!matched && !type.includes('project') && !type.includes('health')) {
            pending.add('agents');
            pending.add('tasks');
            pending.add('approvals');
            pending.add('messages');
            pending.add('memories');
            pending.add('runs');
          }
        }

        if (pending.size > 0) {
          schedule();
        }
      },
      (connected) => {
        const wasConnected = prevSseConnectedRef.current;
        prevSseConnectedRef.current = connected;
        setSseConnected(connected);
        if (connected && !wasConnected && activeProjectIdRef.current) {
          void refreshActiveProjectData(activeProjectIdRef.current);
        }
      }
    );

    return () => {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      unsubscribe();
    };
  }, [
    refreshActiveProjectData,
    refreshAgents,
    refreshTasks,
    refreshApprovals,
    refreshHealth,
    refreshMemories,
    refreshMessages,
    refreshProjects,
    refreshRuns,
  ]);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId]
  );

  const openTasks = useMemo(
    () => tasks.filter((t) => t.status === 'open' && (!activeProject || t.project_id === activeProject.id)),
    [tasks, activeProject]
  );

  const completedTasks = useMemo(
    () => tasks.filter((t) => t.status === 'done' && (!activeProject || t.project_id === activeProject.id)),
    [tasks, activeProject]
  );

  const activeTask = useMemo(
    () =>
      activeTaskId && activeProject
        ? tasks.find((t) => t.id === activeTaskId && t.project_id === activeProject.id) ?? null
        : null,
    [tasks, activeTaskId, activeProject]
  );

  const agentMap = useMemo(() => {
    const map = new Map<string, Agent>();
    for (const agent of agents) {
      map.set(agent.id, agent);
    }
    return map;
  }, [agents]);

  const activeRunsByTaskId = useMemo(() => {
    const set = new Set<string>();
    if (!activeProject) return set;
    for (const r of runs) {
      if (
        r.project_id === activeProject.id &&
        r.task_id &&
        (r.status === 'running' || r.status === 'queued')
      ) {
        set.add(r.task_id);
      }
    }
    return set;
  }, [runs, activeProject]);

  const pendingApprovalsByTaskId = useMemo(() => {
    const map = new Map<string, number>();
    if (!activeProject) return map;
    for (const a of approvals) {
      if (a.project_id === activeProject.id && a.task_id && a.status === 'pending') {
        map.set(a.task_id, (map.get(a.task_id) ?? 0) + 1);
      }
    }
    return map;
  }, [approvals, activeProject]);

  // Strictly scoped slices for the active Task Room
  const taskMessages = useMemo(() => {
    if (!activeProject || !activeTask) return [];
    return messages.filter(
      (m) => m.project_id === activeProject.id && m.task_id === activeTask.id
    );
  }, [messages, activeProject, activeTask]);

  const taskChatMessages = useMemo(
    () => taskMessages.filter((m) => (m.channel ?? 'user') === 'user'),
    [taskMessages]
  );

  const taskAgentMessages = useMemo(
    () => taskMessages.filter((m) => m.channel === 'agents'),
    [taskMessages]
  );

  const taskApprovals = useMemo(() => {
    if (!activeProject || !activeTask) return [];
    return approvals.filter(
      (a) => a.project_id === activeProject.id && a.task_id === activeTask.id
    );
  }, [approvals, activeProject, activeTask]);

  const taskPendingApprovalsCount = useMemo(
    () => taskApprovals.filter((a) => a.status === 'pending').length,
    [taskApprovals]
  );

  const taskRuns = useMemo(() => {
    if (!activeProject || !activeTask) return [];
    return runs.filter(
      (r) => r.project_id === activeProject.id && r.task_id === activeTask.id
    );
  }, [runs, activeProject, activeTask]);

  const taskHasActiveRun = useMemo(
    () => taskRuns.some((r) => r.status === 'running' || r.status === 'queued'),
    [taskRuns]
  );

  const activeTaskCostUsd = useMemo(
    () => taskRuns.reduce((sum, r) => sum + (Number.isFinite(r.cost_usd) ? r.cost_usd : 0), 0),
    [taskRuns]
  );

  const handleCancelRun = useCallback(
    async (runId: string) => {
      const pid = activeProjectIdRef.current;
      try {
        await cancelRun(runId);
        if (pid && activeProjectIdRef.current === pid) {
          void refreshRuns(pid);
          void refreshAgents(pid);
        }
      } catch (err) {
        reportError(err);
      }
    },
    [refreshRuns, refreshAgents, reportError]
  );

  const runningAgentsCount = useMemo(
    () => agents.filter((a) => a.status === 'running').length,
    [agents]
  );

  // Lightweight fallback polling while agents are running or SSE is disconnected.
  useEffect(() => {
    if (!activeProjectId || (runningAgentsCount === 0 && sseConnected)) {
      return;
    }
    const intervalId = window.setInterval(() => {
      if (activeProjectIdRef.current !== activeProjectId) return;
      void refreshMessages(activeProjectId);
      void refreshRuns(activeProjectId);
      void refreshAgents(activeProjectId);
      void refreshTasks(activeProjectId);
      void refreshApprovals(activeProjectId);
    }, 2500);
    return () => window.clearInterval(intervalId);
  }, [
    activeProjectId,
    runningAgentsCount,
    sseConnected,
    refreshMessages,
    refreshRuns,
    refreshAgents,
    refreshTasks,
    refreshApprovals,
  ]);

  // Folder Finder helpers (for Add Project modal)
  const resetFolderFinder = useCallback(() => {
    browseReqIdRef.current += 1;
    finderQueryDirtyRef.current = false;
    setShowFolderFinder(false);
    setPickingFolder(false);
    setFinderPath('');
    setFinderParent(null);
    setFinderQuery('');
    setFinderDirs([]);
    setFinderLoading(false);
    setFinderError(null);
  }, []);

  const closeAddProjectModal = useCallback(() => {
    setShowAddProject(false);
    resetFolderFinder();
  }, [resetFolderFinder]);

  const applyPickedFolder = useCallback((selectedPath: string) => {
    setProjPath(selectedPath);
    setProjName((prev) => (prev.trim() ? prev : folderBasename(selectedPath)));
  }, []);

  const loadFolderBrowse = useCallback(async (targetPath?: string, query?: string) => {
    const reqId = ++browseReqIdRef.current;
    setFinderLoading(true);
    setFinderError(null);
    try {
      const result = await browseFolders(targetPath, query);
      if (browseReqIdRef.current !== reqId) return;
      setFinderPath(result.path);
      setFinderParent(result.parent);
      setFinderDirs(result.dirs);
    } catch (err) {
      if (browseReqIdRef.current !== reqId) return;
      const msg = err instanceof Error ? err.message : String(err);
      setFinderError(msg);
    } finally {
      if (browseReqIdRef.current === reqId) {
        setFinderLoading(false);
      }
    }
  }, []);

  const handleToggleFolderFinder = () => {
    if (showFolderFinder) {
      setShowFolderFinder(false);
      return;
    }
    finderQueryDirtyRef.current = false;
    setShowFolderFinder(true);
    setFinderQuery('');
    void loadFolderBrowse(projPath.trim() || undefined, '');
  };

  const handlePickNativeFolder = async () => {
    if (pickingFolder) return;
    setPickingFolder(true);
    setFinderError(null);
    try {
      const result = await pickFolder();
      if (!result.cancelled && result.path) {
        applyPickedFolder(result.path);
        setShowFolderFinder(false);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (showFolderFinder) {
        setFinderError(msg);
      } else {
        reportError(err);
      }
    } finally {
      setPickingFolder(false);
    }
  };

  const handleFinderQueryChange = (value: string) => {
    finderQueryDirtyRef.current = true;
    setFinderQuery(value);
  };

  useEffect(() => {
    if (!showFolderFinder || !finderPath || !finderQueryDirtyRef.current) return;
    const id = window.setTimeout(() => {
      void loadFolderBrowse(finderPath, finderQuery);
    }, 150);
    return () => window.clearTimeout(id);
  }, [showFolderFinder, finderPath, finderQuery, loadFolderBrowse]);

  const handleToggleNotifications = useCallback(async () => {
    if (typeof Notification === 'undefined') {
      reportError('Browser notifications are not supported in this environment.');
      return;
    }

    if (notificationsEnabled) {
      setNotificationsEnabled(false);
      try {
        localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, 'false');
      } catch {
        // ignore storage errors
      }
      return;
    }

    let permission = Notification.permission;
    if (permission === 'default') {
      try {
        permission = await Notification.requestPermission();
      } catch {
        permission = 'denied';
      }
    }

    if (permission === 'granted') {
      setNotificationsEnabled(true);
      try {
        localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, 'true');
      } catch {
        // ignore storage errors
      }
    } else {
      setNotificationsEnabled(false);
      try {
        localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, 'false');
      } catch {
        // ignore storage errors
      }
      reportError('Notification permission was denied. Enable notifications in browser settings.');
    }
  }, [notificationsEnabled, reportError]);

  // Project actions
  const handleCreateProject = async (e: FormEvent) => {
    e.preventDefault();
    const name = projName.trim();
    const path = projPath.trim();
    if (!name || !path) return;

    const shouldCreateStarters = includeStarterTeam;
    setCreatingProject(true);
    try {
      const created = await createProject({
        name,
        path,
        description: projDesc.trim() || undefined,
      });
      setProjects((prev) => [...prev, created]);
      setActiveProjectId(created.id);
      setMainMode('task');
      setTaskTab('chat');
      setProjName('');
      setProjPath('');
      setProjDesc('');
      setIncludeStarterTeam(true);
      closeAddProjectModal();

      if (shouldCreateStarters) {
        try {
          for (const tpl of AGENT_TEMPLATES) {
            await createAgent(created.id, {
              name: tpl.name,
              role_prompt: tpl.role_prompt,
              subscriptions: [...tpl.subscriptions],
              max_turns: tpl.max_turns,
              max_cost_usd: tpl.max_cost_usd,
            });
          }
          void refreshAgents(created.id);
        } catch (starterErr) {
          void refreshAgents(created.id);
          reportError(starterErr);
        }
      }
    } catch (err) {
      reportError(err);
    } finally {
      setCreatingProject(false);
    }
  };

  const handleDeleteProject = async (project: Project) => {
    const confirmed = window.confirm(
      `Delete project "${project.name}"? This removes all its tasks, agents, messages, memories, and runs.`
    );
    if (!confirmed) return;

    try {
      await deleteProject(project.id);
      await refreshProjects();
    } catch (err) {
      reportError(err);
    }
  };

  // Task actions
  const openNewTaskModal = () => {
    setTaskTitle('');
    setTaskDesc('');
    setTaskCreateWorktree(false);
    setShowNewTaskModal(true);
  };

  const closeNewTaskModal = useCallback(() => {
    setShowNewTaskModal(false);
    setTaskTitle('');
    setTaskDesc('');
    setTaskCreateWorktree(false);
  }, []);

  useEffect(() => {
    if (!showAddProject && !showNewTaskModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (showAddProject && !creatingProject) {
        closeAddProjectModal();
      } else if (showNewTaskModal && !creatingTask) {
        closeNewTaskModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    showAddProject,
    creatingProject,
    closeAddProjectModal,
    showNewTaskModal,
    creatingTask,
    closeNewTaskModal,
  ]);

  const handleCreateTask = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeProject) return;
    const title = taskTitle.trim();
    if (!title || creatingTask) return;

    setCreatingTask(true);
    try {
      const created = await createTask(activeProject.id, {
        title,
        description: taskDesc.trim() || undefined,
        createWorktree: taskCreateWorktree,
      });
      setTasks((prev) => [created, ...prev.filter((t) => t.id !== created.id)]);
      setActiveTaskId(created.id);
      setMainMode('task');
      setTaskTab('chat');
      closeNewTaskModal();
    } catch (err) {
      reportError(err);
    } finally {
      setCreatingTask(false);
    }
  };

  const handleCompleteActiveTask = async () => {
    if (!activeProject || !activeTask || completingTask) return;
    setCompletingTask(true);
    try {
      await completeTask(activeTask.id, {
        summary: offboardSummary.trim() || undefined,
        saveToMemory: saveSummaryToMemory,
      });
      setShowOffboardPanel(false);
      setOffboardSummary('');
      setSaveSummaryToMemory(true);
      void refreshTasks(activeProject.id);
      void refreshMemories(activeProject.id);
      void refreshMessages(activeProject.id);
    } catch (err) {
      reportError(err);
    } finally {
      setCompletingTask(false);
    }
  };

  const handleDeleteActiveTask = async () => {
    if (!activeProject || !activeTask || deletingTask) return;
    const confirmed = window.confirm(
      `Delete task "${activeTask.title}"? Its messages, approvals, and local worktree will be removed.`
    );
    if (!confirmed) return;

    setDeletingTask(true);
    try {
      await deleteTask(activeTask.id);
      await refreshTasks(activeProject.id);
      void refreshMessages(activeProject.id);
      void refreshApprovals(activeProject.id);
      void refreshRuns(activeProject.id);
    } catch (err) {
      reportError(err);
    } finally {
      setDeletingTask(false);
    }
  };

  const handleResetTaskSession = async (taskId: string, agentId: string) => {
    if (!activeProject) return;
    const key = `${taskId}:${agentId}`;
    setResettingSessionKey(key);
    try {
      await resetTaskSession(taskId, agentId);
      void refreshTasks(activeProject.id);
    } catch (err) {
      reportError(err);
    } finally {
      setResettingSessionKey(null);
    }
  };

  const selectTaskRoom = (taskId: string) => {
    setActiveTaskId(taskId);
    setMainMode('task');
  };

  const activeTaskPrUrl =
    activeTask?.pr_url && isSafeHttpUrl(activeTask.pr_url) ? activeTask.pr_url : null;
  const activeTaskSessions = activeTask?.sessions ?? [];

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-header">
          <div className="brand-mark">
            <span className="brand-icon" aria-hidden="true">
              <OwlMark size={18} />
            </span>
            <div>
              <div className="brand-title">Owlery</div>
              <div className="brand-subtitle">Multi-agent control room</div>
            </div>
          </div>
        </div>

        <div className="sidebar-scroll">
          {/* Projects section */}
          <div className="sidebar-section">
            <div className="sidebar-section-header">
              <span className="sidebar-label">Projects</span>
              <button
                type="button"
                className={`btn btn-sm${projects.length === 0 ? ' btn-primary' : ''}`}
                onClick={() => setShowAddProject(true)}
              >
                <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                Add
              </button>
            </div>

            <div className="project-list">
              {loadingProjects ? (
                <div className="sidebar-empty">Loading projects...</div>
              ) : projects.length === 0 ? (
                <div className="sidebar-empty">No projects yet. Add a local repo to begin.</div>
              ) : (
                projects.map((project) => {
                  const isActive = project.id === activeProjectId;
                  return (
                    <div
                      key={project.id}
                      className={`project-item${isActive ? ' active' : ''}`}
                    >
                      <button
                        type="button"
                        className="project-item-main"
                        onClick={() => setActiveProjectId(project.id)}
                      >
                        <Folder
                          size={ICON_SIZE.sm}
                          strokeWidth={ICON_STROKE}
                          className="project-item-icon"
                        />
                        <div className="project-item-text">
                          <div className="project-item-name">{project.name}</div>
                          <div className="project-item-path" title={project.path}>
                            {project.path}
                          </div>
                        </div>
                      </button>
                      <button
                        type="button"
                        className="btn-icon danger project-delete-btn"
                        title={`Delete ${project.name}`}
                        aria-label={`Delete ${project.name}`}
                        onClick={() => void handleDeleteProject(project)}
                      >
                        <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {activeProject && (
            <>
              {/* Task Rooms section */}
              <div className="sidebar-section">
                <div className="sidebar-section-header">
                  <span className="sidebar-label">Task Rooms</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={openNewTaskModal}
                  >
                    <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    New Task
                  </button>
                </div>

                <div className="sidebar-task-list">
                  {openTasks.length === 0 ? (
                    <div className="sidebar-empty">No open tasks.</div>
                  ) : (
                    openTasks.map((task) => {
                      const isSelected = mainMode === 'task' && activeTaskId === task.id;
                      const isRunning = activeRunsByTaskId.has(task.id);
                      const pendingCount = pendingApprovalsByTaskId.get(task.id) ?? 0;
                      return (
                        <button
                          key={task.id}
                          type="button"
                          className={`sidebar-task-item${isSelected ? ' active' : ''}`}
                          onClick={() => selectTaskRoom(task.id)}
                          title={task.title}
                        >
                          {isRunning ? (
                            <Loader2
                              size={ICON_SIZE.sm}
                              strokeWidth={ICON_STROKE}
                              className="spin sidebar-task-spinner"
                            />
                          ) : (
                            <ListTodo
                              size={ICON_SIZE.sm}
                              strokeWidth={ICON_STROKE}
                              className="sidebar-task-icon"
                            />
                          )}
                          <span className="sidebar-task-title">{task.title}</span>
                          {pendingCount > 0 && (
                            <span
                              className="tab-count alert sidebar-task-badge"
                              title={`${pendingCount} pending approval${pendingCount > 1 ? 's' : ''}`}
                            >
                              {pendingCount}
                            </span>
                          )}
                        </button>
                      );
                    })
                  )}

                  {completedTasks.length > 0 && (
                    <div className="sidebar-completed-group">
                      <button
                        type="button"
                        className="sidebar-completed-toggle"
                        onClick={() => setShowCompletedTasks((v) => !v)}
                        aria-expanded={showCompletedTasks}
                      >
                        {showCompletedTasks ? (
                          <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        ) : (
                          <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        )}
                        <span>Completed ({completedTasks.length})</span>
                      </button>
                      {showCompletedTasks && (
                        <div className="sidebar-completed-list">
                          {completedTasks.map((task) => {
                            const isSelected = mainMode === 'task' && activeTaskId === task.id;
                            return (
                              <button
                                key={task.id}
                                type="button"
                                className={`sidebar-task-item done${isSelected ? ' active' : ''}`}
                                onClick={() => selectTaskRoom(task.id)}
                                title={task.title}
                              >
                                <CheckCircle2
                                  size={ICON_SIZE.xs}
                                  strokeWidth={ICON_STROKE}
                                  className="sidebar-task-icon"
                                />
                                <span className="sidebar-task-title">{task.title}</span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Workspace resources section */}
              <div className="sidebar-section">
                <div className="sidebar-section-header">
                  <span className="sidebar-label">Workspace</span>
                </div>
                <div className="sidebar-nav-list">
                  <button
                    type="button"
                    className={`sidebar-nav-item${mainMode === 'agents' ? ' active' : ''}`}
                    onClick={() => setMainMode('agents')}
                  >
                    <Bot size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    <span>Agents</span>
                    <span className="tab-count push-right">{agents.length}</span>
                    {runningAgentsCount > 0 && <span className="tab-live-dot" title="Agent running" />}
                  </button>
                  <button
                    type="button"
                    className={`sidebar-nav-item${mainMode === 'memory' ? ' active' : ''}`}
                    onClick={() => setMainMode('memory')}
                  >
                    <Brain size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    <span>Memory</span>
                    <span className="tab-count push-right">{memories.length}</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </div>

        <div className="sidebar-footer">
          <div className="status-row">
            <span className="status-row-label">
              <Radio size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              SSE Stream
            </span>
            <span className={`status-indicator ${sseConnected ? 'ok' : 'bad'}`}>
              <span className={`dot${sseConnected ? ' pulse' : ''}`} />
              {sseConnected ? 'Live' : 'Disconnected'}
            </span>
          </div>

          <button
            type="button"
            className="status-row status-row-btn"
            onClick={() => void refreshHealth()}
            title="Click to re-check Bob CLI availability"
          >
            <span className="status-row-label">
              <Terminal size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              Bob CLI
            </span>
            <span
              className={`status-indicator ${
                health === null ? 'warn' : health.bobAvailable ? 'ok' : 'bad'
              }`}
            >
              <span className="dot" />
              {health === null ? 'Checking...' : health.bobAvailable ? 'Available' : 'Missing'}
            </span>
          </button>

          <button
            type="button"
            className="status-row status-row-btn"
            onClick={() => void handleToggleNotifications()}
            title={
              typeof Notification === 'undefined'
                ? 'Browser notifications unsupported'
                : notificationsEnabled
                ? 'Disable background OS notifications'
                : 'Enable background OS notifications for Needs You & finished runs'
            }
          >
            <span className="status-row-label">
              {notificationsEnabled ? (
                <Bell size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              ) : (
                <BellOff size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              )}
              Alerts
            </span>
            <span
              className={`status-indicator ${
                typeof Notification === 'undefined'
                  ? 'warn'
                  : notificationsEnabled
                  ? 'ok'
                  : 'muted'
              }`}
            >
              <span className="dot" />
              {typeof Notification === 'undefined'
                ? 'N/A'
                : notificationsEnabled
                ? 'On'
                : 'Off'}
            </span>
          </button>
        </div>
      </aside>

      <main className="main-pane">
        {error && (
          <div className="error-banner" role="alert">
            <div className="error-banner-text">
              <AlertCircle size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
              <span>{error}</span>
            </div>
            <button
              type="button"
              className="btn-icon"
              aria-label="Dismiss error"
              onClick={() => setError(null)}
            >
              <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
            </button>
          </div>
        )}

        {!activeProject ? (
          <div className="empty-state">
            <div className="empty-state-icon">
              <FolderPlus size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
            </div>
            <h2>Welcome to Owlery</h2>
            <p>
              Create a project pointing at a local repository to organize work into isolated Task
              Rooms with persistent agents and memory.
            </p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setShowAddProject(true)}
            >
              <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              Add your first project
            </button>
          </div>
        ) : mainMode === 'agents' ? (
          <>
            <header className="project-header">
              <div className="project-header-top">
                <div>
                  <div className="header-breadcrumb">{activeProject.name}</div>
                  <div className="project-title-row">
                    <h1 className="project-title">Agents</h1>
                    <span className="project-path" title={activeProject.path}>
                      {activeProject.path}
                    </span>
                  </div>
                  <p className="project-desc">
                    Configure persistent agents shared across all task rooms in this project.
                  </p>
                </div>
              </div>
            </header>
            <div className="view-container">
              <Agents
                projectId={activeProject.id}
                agents={agents}
                onRefresh={() => {
                  void refreshAgents(activeProject.id);
                  void refreshRuns(activeProject.id);
                }}
                onError={reportError}
              />
            </div>
          </>
        ) : mainMode === 'memory' ? (
          <>
            <header className="project-header">
              <div className="project-header-top">
                <div>
                  <div className="header-breadcrumb">{activeProject.name}</div>
                  <div className="project-title-row">
                    <h1 className="project-title">Memory</h1>
                    <span className="project-path" title={activeProject.path}>
                      {activeProject.path}
                    </span>
                  </div>
                  <p className="project-desc">
                    Durable shared project facts and private per-agent notes injected into prompts.
                  </p>
                </div>
              </div>
            </header>
            <div className="view-container">
              <MemoryView
                projectId={activeProject.id}
                memories={memories}
                agents={agents}
                onRefresh={() => void refreshMemories(activeProject.id)}
                onError={reportError}
              />
            </div>
          </>
        ) : !activeTask ? (
          <div className="empty-state">
            <div className="empty-state-icon">
              <ListTodo size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
            </div>
            <h2>Start a New Task</h2>
            <p>
              Every task in <strong>{activeProject.name}</strong> gets its own isolated Chat, Agent
              Chat, Needs You approvals, Runs log, and per-agent Bob sessions.
            </p>
            <button type="button" className="btn btn-primary" onClick={openNewTaskModal}>
              <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              New Task
            </button>
          </div>
        ) : (
          <>
            <header className="project-header task-room-header has-tabs">
              <div className="task-room-header-top">
                <div className="task-room-heading">
                  <div className="project-title-row">
                    <h1 className="project-title">{activeTask.title}</h1>
                    <span
                      className={`badge badge-status ${
                        activeTask.status === 'done' ? 'badge-completed' : 'badge-info'
                      }`}
                    >
                      <span className="dot" />
                      {activeTask.status}
                    </span>
                    {activeTask.branch_name && (
                      <span className="task-pill" title={`Git branch: ${activeTask.branch_name}`}>
                        <GitBranch size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        {activeTask.branch_name}
                      </span>
                    )}
                    {activeTask.worktree_path && (
                      <span className="task-pill worktree" title={activeTask.worktree_path}>
                        <FolderGit2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        <span className="task-pill-truncate">{activeTask.worktree_path}</span>
                      </span>
                    )}
                    {activeTaskPrUrl && (
                      <a
                        className="task-pill pr-link"
                        href={activeTaskPrUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={activeTaskPrUrl}
                      >
                        <GitPullRequest size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        Draft PR
                        <ExternalLink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      </a>
                    )}
                    {activeTaskCostUsd > 0 && (
                      <span
                        className="task-pill cost"
                        title="Total spend across runs in this task"
                      >
                        ${activeTaskCostUsd.toFixed(2)}
                      </span>
                    )}
                  </div>
                  {activeTask.description && (
                    <p className="project-desc">{activeTask.description}</p>
                  )}
                </div>

                <div className="task-room-actions">
                  {activeTask.status === 'open' && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setShowOffboardPanel((v) => !v)}
                      disabled={completingTask || deletingTask}
                    >
                      <CheckCircle2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                      Complete & Offboard
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-icon danger"
                    title="Delete task"
                    aria-label="Delete task"
                    onClick={() => void handleDeleteActiveTask()}
                    disabled={deletingTask}
                  >
                    <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  </button>
                </div>
              </div>

              {activeTaskSessions.length > 0 && (
                <div className="task-sessions">
                  <span className="task-sessions-label">Attached Sessions:</span>
                  {activeTaskSessions.map((session) => {
                    const agent = agentMap.get(session.agent_id);
                    const sKey = `${activeTask.id}:${session.agent_id}`;
                    const resetting = resettingSessionKey === sKey;
                    return (
                      <span
                        key={sKey}
                        className="task-session-pill"
                        title={session.bob_session_id}
                      >
                        @{agent?.name ?? session.agent_id.slice(0, 8)}
                        <button
                          type="button"
                          className="task-session-reset"
                          title="Reset this agent's Bob session on this task"
                          aria-label={`Reset session for @${agent?.name ?? session.agent_id}`}
                          disabled={resetting}
                          onClick={() => void handleResetTaskSession(activeTask.id, session.agent_id)}
                        >
                          {resetting ? (
                            <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                          ) : (
                            <RotateCcw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          )}
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}

              {showOffboardPanel && activeTask.status === 'open' && (
                <div className="offboard-panel header-offboard">
                  <div className="offboard-note">
                    Completing this task retires all attached Bob sessions and removes the local git
                    worktree while keeping the branch and Draft PR intact.
                  </div>
                  <textarea
                    className="textarea offboard-textarea"
                    placeholder="Optional closing summary..."
                    aria-label="Closing summary"
                    value={offboardSummary}
                    onChange={(e) => setOffboardSummary(e.target.value)}
                    autoFocus
                  />
                  <div className="offboard-footer">
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={saveSummaryToMemory}
                        onChange={(e) => setSaveSummaryToMemory(e.target.checked)}
                      />
                      <span>Save summary to Project Memory</span>
                    </label>
                    <div className="form-actions">
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => {
                          setShowOffboardPanel(false);
                          setOffboardSummary('');
                        }}
                        disabled={completingTask}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={() => void handleCompleteActiveTask()}
                        disabled={completingTask}
                      >
                        {completingTask ? (
                          <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                        ) : (
                          <CheckCircle2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        )}
                        {completingTask ? 'Completing...' : 'Confirm Complete'}
                      </button>
                    </div>
                  </div>
                </div>
              )}

              <nav className="tabs-bar" aria-label="Task room sections">
                <button
                  type="button"
                  className={`tab-btn${taskTab === 'chat' ? ' active' : ''}`}
                  onClick={() => setTaskTab('chat')}
                >
                  <MessageSquare size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  Chat
                  <span className="tab-count">{taskChatMessages.length}</span>
                </button>
                <button
                  type="button"
                  className={`tab-btn${taskTab === 'agent-chat' ? ' active' : ''}`}
                  onClick={() => setTaskTab('agent-chat')}
                >
                  <MessagesSquare size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  Agent Chat
                  <span className="tab-count">{taskAgentMessages.length}</span>
                </button>
                <button
                  type="button"
                  className={`tab-btn${taskTab === 'inbox' ? ' active' : ''}`}
                  onClick={() => setTaskTab('inbox')}
                >
                  <Inbox size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  Needs You
                  <span className={`tab-count${taskPendingApprovalsCount > 0 ? ' alert' : ''}`}>
                    {taskPendingApprovalsCount}
                  </span>
                </button>
                <button
                  type="button"
                  className={`tab-btn${taskTab === 'runs' ? ' active' : ''}`}
                  onClick={() => setTaskTab('runs')}
                >
                  <Activity size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  Runs
                  <span className="tab-count">{taskRuns.length}</span>
                  {taskHasActiveRun && <span className="tab-live-dot" title="Active run" />}
                </button>
              </nav>
            </header>

            <div className="view-container">
              {taskTab === 'chat' && (
                <Board
                  projectId={activeProject.id}
                  task={activeTask}
                  channel="user"
                  messages={taskChatMessages}
                  agents={agents}
                  taskRuns={taskRuns}
                  runActivityByRunId={runActivityByRunId}
                  onCancelRun={handleCancelRun}
                  onRefresh={() => void refreshMessages(activeProject.id)}
                  onError={reportError}
                />
              )}
              {taskTab === 'agent-chat' && (
                <Board
                  projectId={activeProject.id}
                  task={activeTask}
                  channel="agents"
                  messages={taskAgentMessages}
                  agents={agents}
                  taskRuns={taskRuns}
                  runActivityByRunId={runActivityByRunId}
                  onCancelRun={handleCancelRun}
                  onRefresh={() => void refreshMessages(activeProject.id)}
                  onError={reportError}
                />
              )}
              {taskTab === 'inbox' && (
                <InboxView
                  approvals={taskApprovals}
                  tasks={tasks}
                  agents={agents}
                  onOpenTaskBoard={(taskId) => {
                    setActiveTaskId(taskId);
                    setMainMode('task');
                    setTaskTab('chat');
                  }}
                  onRefresh={() => {
                    void refreshApprovals(activeProject.id);
                    void refreshMessages(activeProject.id);
                    void refreshAgents(activeProject.id);
                    void refreshRuns(activeProject.id);
                  }}
                  onError={reportError}
                />
              )}
              {taskTab === 'runs' && (
                <Runs
                  runs={taskRuns}
                  agents={agents}
                  onRefresh={() => {
                    void refreshRuns(activeProject.id);
                    void refreshAgents(activeProject.id);
                  }}
                  onError={reportError}
                />
              )}
            </div>
          </>
        )}
      </main>

      {/* Add Project Modal */}
      {showAddProject && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="add-project-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !creatingProject) {
              closeAddProjectModal();
            }
          }}
        >
          <form
            className={`modal-card${showFolderFinder ? ' wide' : ''}`}
            onSubmit={(e) => void handleCreateProject(e)}
          >
            <div className="modal-header">
              <h2 className="modal-title" id="add-project-title">
                Add Project
              </h2>
              <button
                type="button"
                className="btn-icon"
                aria-label="Close modal"
                onClick={closeAddProjectModal}
              >
                <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
              </button>
            </div>
            <div className="modal-body">
              <div className="field">
                <label className="field-label" htmlFor="project-name">
                  Project Name
                </label>
                <input
                  id="project-name"
                  className="input"
                  placeholder="e.g. Acme API"
                  value={projName}
                  onChange={(e) => setProjName(e.target.value)}
                  required
                  autoFocus
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="project-path">
                  Local Folder Path
                </label>
                <div className="path-input-row">
                  <input
                    id="project-path"
                    className="input input-mono"
                    placeholder="/Users/you/projects/acme-api"
                    value={projPath}
                    onChange={(e) => setProjPath(e.target.value)}
                    required
                  />
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handlePickNativeFolder()}
                    disabled={pickingFolder || creatingProject}
                    title="Choose folder with native Finder dialog"
                  >
                    {pickingFolder ? (
                      <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                    ) : (
                      <FolderOpen size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    )}
                    Finder
                  </button>
                  <button
                    type="button"
                    className={`btn${showFolderFinder ? ' btn-active-toggle' : ''}`}
                    onClick={handleToggleFolderFinder}
                    disabled={creatingProject}
                    aria-expanded={showFolderFinder}
                    title="Browse local folders inline"
                  >
                    <FolderSearch size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    Browse
                  </button>
                </div>

                {showFolderFinder && (
                  <div className="folder-finder">
                    <div className="folder-finder-bar">
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={finderParent === null || finderLoading}
                        onClick={() => {
                          if (finderParent !== null) {
                            finderQueryDirtyRef.current = false;
                            setFinderQuery('');
                            void loadFolderBrowse(finderParent, '');
                          }
                        }}
                        title="Go to parent directory"
                      >
                        <ArrowUp size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        Up
                      </button>
                      <span className="folder-finder-path" title={finderPath}>
                        {finderPath || 'Loading...'}
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={!finderPath || finderLoading}
                        onClick={() => {
                          applyPickedFolder(finderPath);
                          setShowFolderFinder(false);
                        }}
                      >
                        <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        Use this folder
                      </button>
                    </div>

                    <div className="folder-finder-filter">
                      <Search
                        size={ICON_SIZE.sm}
                        strokeWidth={ICON_STROKE}
                        className="folder-finder-filter-icon"
                      />
                      <input
                        type="text"
                        className="input input-mono folder-finder-filter-input"
                        placeholder="Filter subfolders..."
                        aria-label="Filter subfolders"
                        value={finderQuery}
                        onChange={(e) => handleFinderQueryChange(e.target.value)}
                      />
                    </div>

                    {finderError && (
                      <div className="folder-finder-error" role="alert">
                        <AlertCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        <span>{finderError}</span>
                      </div>
                    )}

                    <div className="folder-finder-list">
                      {finderLoading && finderDirs.length === 0 ? (
                        <div className="folder-finder-empty">
                          <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                          Loading folders...
                        </div>
                      ) : finderDirs.length === 0 ? (
                        <div className="folder-finder-empty">
                          {finderQuery.trim()
                            ? 'No matching subfolders.'
                            : 'No subfolders in this directory.'}
                        </div>
                      ) : (
                        finderDirs.map((dir) => (
                          <div key={dir.path} className="folder-row">
                            <button
                              type="button"
                              className="folder-row-nav"
                              onClick={() => {
                                finderQueryDirtyRef.current = false;
                                setFinderQuery('');
                                void loadFolderBrowse(dir.path, '');
                              }}
                              title={`Open ${dir.path}`}
                            >
                              <Folder
                                size={ICON_SIZE.sm}
                                strokeWidth={ICON_STROKE}
                                className="folder-row-icon"
                              />
                              <span className="folder-row-name">{dir.name}</span>
                              {dir.isGitRepo && <span className="folder-git-badge">git</span>}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm folder-select-btn"
                              onClick={(e) => {
                                e.stopPropagation();
                                applyPickedFolder(dir.path);
                                setShowFolderFinder(false);
                              }}
                            >
                              Select
                            </button>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}

                <span className="field-hint">Absolute path passed to Bob CLI as --workspace.</span>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="project-desc">
                  Description <span className="field-hint">(optional)</span>
                </label>
                <textarea
                  id="project-desc"
                  className="textarea"
                  placeholder="Short summary of the repository and goals"
                  value={projDesc}
                  onChange={(e) => setProjDesc(e.target.value)}
                />
              </div>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={includeStarterTeam}
                  onChange={(e) => setIncludeStarterTeam(e.target.checked)}
                />
                <span>Include starter team (Researcher, Architect, Builder, Reviewer, Lead)</span>
              </label>
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={closeAddProjectModal}
                disabled={creatingProject}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={creatingProject || !projName.trim() || !projPath.trim()}
              >
                <FolderPlus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                {creatingProject ? 'Creating...' : 'Create Project'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* New Task Modal */}
      {showNewTaskModal && activeProject && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="new-task-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !creatingTask) {
              closeNewTaskModal();
            }
          }}
        >
          <form className="modal-card" onSubmit={(e) => void handleCreateTask(e)}>
            <div className="modal-header">
              <h2 className="modal-title" id="new-task-title">
                New Task Room
              </h2>
              <button
                type="button"
                className="btn-icon"
                aria-label="Close modal"
                onClick={closeNewTaskModal}
              >
                <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
              </button>
            </div>
            <div className="modal-body">
              <div className="field">
                <label className="field-label" htmlFor="new-task-name">
                  Title
                </label>
                <input
                  id="new-task-name"
                  className="input"
                  placeholder="e.g. Add webhook retry backoff"
                  value={taskTitle}
                  onChange={(e) => setTaskTitle(e.target.value)}
                  required
                  autoFocus
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="new-task-desc">
                  Description <span className="field-hint">(optional)</span>
                </label>
                <textarea
                  id="new-task-desc"
                  className="textarea"
                  placeholder="Acceptance criteria, context, or links..."
                  value={taskDesc}
                  onChange={(e) => setTaskDesc(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={taskCreateWorktree}
                    onChange={(e) => setTaskCreateWorktree(e.target.checked)}
                  />
                  <span>Create isolated git worktree</span>
                </label>
                <span className="field-hint">
                  Builder lazily creates a worktree when coding.
                </span>
              </div>
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={closeNewTaskModal}
                disabled={creatingTask}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={creatingTask || !taskTitle.trim()}
              >
                {creatingTask ? (
                  <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                ) : (
                  <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                )}
                {creatingTask ? 'Creating...' : 'Create Task'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
