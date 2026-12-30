import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Bell,
  BellOff,
  BookOpen,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Folder,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  GitBranch,
  GitCompare,
  GitPullRequest,
  Inbox,
  Layers,
  LayoutGrid,
  ListTodo,
  Loader2,
  Menu,
  MessageSquare,
  MessagesSquare,
  Monitor,
  Moon,
  Pencil,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Sun,
  Terminal,
  Trash2,
  User,
  Workflow as WorkflowIcon,
  X,
} from 'lucide-react';
import {
  attachTaskWorkflow,
  browseFolders,
  cancelRun,
  clearNotifications,
  completeTask,
  createAgent,
  createProject,
  createTask,
  createWorkflow,
  decideApproval,
  deleteProject,
  deleteTask,
  dismissNotification,
  fetchNotifications,
  getGitHubQueue,
  getHealth,
  getTaskArtifacts,
  getTaskGitStatus,
  getTaskPrStatus,
  getUserProfile,
  listAgents,
  listApprovals,
  listMemories,
  listMessages,
  listProjectPrStatuses,
  listProjects,
  listRuns,
  listTaskMemories,
  listTaskWorkflows,
  listTasks,
  listWorkflows,
  markAllNotificationsRead,
  markNotificationRead,
  markTaskPrCommentsSeen,
  pickFolder,
  postMessage,
  refreshGitHubQueue,
  refreshTaskPrStatus,
  resetOrchestratorSession,
  resetTaskSession,
  retryRun,
  subscribeEvents,
  updateTask,
  wakeAgent,
  type Agent,
  type AppNotification,
  type Approval,
  type BrowseFolderEntry,
  type GitHubQueueSnapshot,
  type Health,
  type Memory,
  type Message,
  type NotificationKind,
  type PrStatusSnapshot,
  type Project,
  type PublicUserProfile,
  type Run,
  type SseEvent,
  type SuggestedIdentity,
  type Task,
  type TaskArtifactSummary,
  type TaskGitStatus,
  type TaskMemory,
  type TaskWorkflow,
  type TaskWorkflowStatus,
  type Workflow,
  type WorkflowStepGate,
} from './api';
import { AGENT_TEMPLATES } from './agentTemplates';
import { Board } from './Board';
import { ConfirmDialog } from './ConfirmDialog';
import { BobcoinIcon, ICON_SIZE, ICON_STROKE, OwlMark } from './icons';
import { InboxView } from './Inbox';
import { NotificationCenter, type NotificationTargetTab } from './NotificationCenter';
import { PrStatusBar } from './PrStatusBar';
import { ProjectBoard } from './ProjectBoard';
import { Runs, type RunsScope } from './Runs';
import { SelectDropdown } from './SelectDropdown';
import { TaskArtifactsTab } from './TaskArtifactsTab';
import { TaskMemoryPanel } from './TaskMemoryPanel';
import { TaskWorkflowsTab } from './TaskWorkflowsTab';
import { useModalFocusTrap } from './useModalFocusTrap';
import { WorkflowStepper } from './WorkflowStepper';
import { WORKFLOW_TEMPLATES, findMissingWorkflowAgents } from './workflowTemplates';
import './task-header.css';

const Agents = lazy(() => import('./Agents').then((m) => ({ default: m.Agents })));
const GitHubImportModal = lazy(() =>
  import('./GitHubImportModal').then((m) => ({ default: m.GitHubImportModal }))
);
const MemoryView = lazy(() => import('./Memory').then((m) => ({ default: m.MemoryView })));
const ProjectSettings = lazy(() =>
  import('./ProjectSettings').then((m) => ({ default: m.ProjectSettings }))
);
const UserProfileModal = lazy(() =>
  import('./UserProfileModal').then((m) => ({ default: m.UserProfileModal }))
);
const Workflows = lazy(() => import('./Workflows').then((m) => ({ default: m.Workflows })));

type ThemeMode = 'system' | 'dark' | 'light';
const THEME_STORAGE_KEY = 'owlery.theme';
const TASK_TAB_ORDER: readonly TaskTabKey[] = [
  'chat',
  'agent-chat',
  'task-memory',
  'workflows',
  'artifacts',
  'inbox',
  'runs',
];

function readInitialTheme(): ThemeMode {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'dark' || raw === 'light' || raw === 'system') {
      return raw;
    }
  } catch {
    // Ignore storage errors.
  }
  return 'system';
}

function ViewLoadingFallback() {
  return (
    <div className="view-loading" role="status" aria-live="polite">
      <Loader2 size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className="spin" />
      <span>Loading view…</span>
    </div>
  );
}

type MainMode = 'board' | 'task' | 'agents' | 'memory' | 'workflows' | 'settings';
type TaskTabKey =
  | 'chat'
  | 'agent-chat'
  | 'task-memory'
  | 'workflows'
  | 'artifacts'
  | 'inbox'
  | 'runs';
type NewTaskWorkflowMode = 'none' | 'saved' | 'custom';

interface DraftWorkflowStep {
  id: string;
  agent: string;
  instruction: string;
  gate: WorkflowStepGate;
}

const ACTIVE_PROJECT_STORAGE_KEY = 'owlery.activeProjectId';
const NOTIFICATIONS_STORAGE_KEY = 'owlery.notificationsEnabled';
const ACTIVITY_LOG_LIMIT = 30;

let draftStepCounter = 0;
function makeDraftStep(
  agent = '',
  gate: WorkflowStepGate = 'auto',
  instruction = ''
): DraftWorkflowStep {
  draftStepCounter += 1;
  return { id: `draft-step-${draftStepCounter}`, agent, gate, instruction };
}

function mergeTaskUpdate(existing: Task | undefined, incoming: Task): Task {
  if (!existing) return incoming;
  let merged = incoming;
  if (existing.sessions !== undefined && merged.sessions === undefined) {
    merged = { ...merged, sessions: existing.sessions };
  }
  if (existing.workflow !== undefined && merged.workflow === undefined) {
    merged = { ...merged, workflow: existing.workflow };
  }
  return merged;
}

function workflowDotColor(status: TaskWorkflowStatus): string | null {
  switch (status) {
    case 'running':
      return 'var(--info)';
    case 'waiting_approval':
    case 'waiting_orchestrator':
      return 'var(--accent)';
    case 'paused':
      return 'var(--warning)';
    case 'failed':
      return 'var(--danger)';
    case 'queued':
      return 'var(--info)';
    case 'idle':
      return 'var(--text-muted)';
    case 'completed':
    case 'cancelled':
    default:
      return null;
  }
}

function workflowStatusLabel(status: TaskWorkflowStatus): string {
  return status.replace(/_/g, ' ');
}

function cleanTaskDescription(raw: string): string {
  return raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map((line) => line.replace(/^\s*#{1,6}\s+/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'true');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function upsertById<T extends { id: string }>(list: T[], item: T, prepend = false): T[] {
  const idx = list.findIndex((entry) => entry.id === item.id);
  if (idx >= 0) {
    const next = list.slice();
    next[idx] = item;
    return next;
  }
  return prepend ? [item, ...list] : [...list, item];
}

function sortMessagesByCreatedAt(list: Message[]): Message[] {
  return [...list].sort((a, b) => {
    const ta = new Date(a.created_at).getTime();
    const tb = new Date(b.created_at).getTime();
    if (Number.isNaN(ta) || Number.isNaN(tb)) return a.created_at.localeCompare(b.created_at);
    return ta - tb;
  });
}

function sortRunsByStartedAtDesc(list: Run[]): Run[] {
  return [...list].sort((a, b) => {
    const ta = new Date(a.started_at).getTime();
    const tb = new Date(b.started_at).getTime();
    if (Number.isNaN(ta) || Number.isNaN(tb)) return b.started_at.localeCompare(a.started_at);
    return tb - ta;
  });
}

function extractDeletedId(payload: unknown, altKey?: string): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.id === 'string' && p.id) return p.id;
  if (altKey && typeof p[altKey] === 'string' && p[altKey]) return p[altKey] as string;
  return null;
}

function gitStatusClass(status: string): string {
  const s = status.trim();
  if (s === '??' || s.includes('A')) return 'added';
  if (s.includes('D')) return 'deleted';
  if (s.includes('M') || s.includes('R') || s.includes('C')) return 'modified';
  return 'other';
}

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

function formatSourceIssueLabel(url: string): string {
  const issueMatch = url.match(/\/issues\/(\d+)(?:[/?#]|$)/i);
  if (issueMatch) return `Issue #${issueMatch[1]}`;
  const prMatch = url.match(/\/pull\/(\d+)(?:[/?#]|$)/i);
  if (prMatch) return `PR #${prMatch[1]}`;
  return 'Source';
}

const ACTIVE_WORKFLOW_STATUSES = new Set<TaskWorkflowStatus>([
  'idle',
  'running',
  'paused',
  'waiting_approval',
  'waiting_orchestrator',
]);

export function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY);
    } catch {
      return null;
    }
  });

  const [mainMode, setMainMode] = useState<MainMode>('board');
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [taskTab, setTaskTab] = useState<TaskTabKey>('chat');
  const [showCompletedTasks, setShowCompletedTasks] = useState(false);
  const [runsScope, setRunsScope] = useState<RunsScope>('task');
  const [focusComposerToken, setFocusComposerToken] = useState(0);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [themeMode, setThemeMode] = useState<ThemeMode>(readInitialTheme);
  const [pendingDeleteProject, setPendingDeleteProject] = useState<Project | null>(null);
  const [deletingProject, setDeletingProject] = useState(false);
  const [pendingDeleteTask, setPendingDeleteTask] = useState<Task | null>(null);
  const tabButtonRefs = useRef<Partial<Record<TaskTabKey, HTMLButtonElement | null>>>({});

  useEffect(() => {
    const root = document.documentElement;
    if (themeMode === 'system') {
      root.removeAttribute('data-theme');
    } else {
      root.setAttribute('data-theme', themeMode);
    }
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, themeMode);
    } catch {
      // Ignore storage errors.
    }
  }, [themeMode]);

  const cycleThemeMode = () => {
    setThemeMode((prev) => (prev === 'system' ? 'dark' : prev === 'dark' ? 'light' : 'system'));
  };

  const [agents, setAgents] = useState<Agent[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [memories, setMemories] = useState<Memory[]>([]);
  const [taskMemories, setTaskMemories] = useState<TaskMemory[]>([]);
  const [taskArtifacts, setTaskArtifacts] = useState<TaskArtifactSummary[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [runActivityByRunId, setRunActivityByRunId] = useState<Record<string, string>>({});
  const [activityLogByRunId, setActivityLogByRunId] = useState<Record<string, string[]>>({});
  const [streamingTextByRunId, setStreamingTextByRunId] = useState<Record<string, string>>({});

  const [health, setHealth] = useState<Health | null>(null);
  const [userProfile, setUserProfile] = useState<PublicUserProfile | null>(null);
  const [suggestedIdentity, setSuggestedIdentity] = useState<SuggestedIdentity | null>(null);
  const [showProfileModal, setShowProfileModal] = useState(false);
  const [sseConnected, setSseConnected] = useState(false);
  const [notificationsEnabled, setNotificationsEnabled] = useState<boolean>(
    readInitialNotificationsEnabled
  );
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [showNotificationCenter, setShowNotificationCenter] = useState(false);
  const [completingNotificationId, setCompletingNotificationId] = useState<string | null>(null);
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
  const [showGitHubImport, setShowGitHubImport] = useState(false);
  const [showNewTaskModal, setShowNewTaskModal] = useState(false);
  const [taskTitle, setTaskTitle] = useState('');
  const [taskDesc, setTaskDesc] = useState('');
  const [showTaskScope, setShowTaskScope] = useState(false);
  const [taskScope, setTaskScope] = useState('');
  const [taskInitialPrompt, setTaskInitialPrompt] = useState('');
  const [taskCreateWorktree, setTaskCreateWorktree] = useState(false);
  const [taskWorkflowMode, setTaskWorkflowMode] = useState<NewTaskWorkflowMode>('none');
  const [taskAutoStartWorkflow, setTaskAutoStartWorkflow] = useState(false);
  const [selectedWorkflowId, setSelectedWorkflowId] = useState('');
  const [customWfSteps, setCustomWfSteps] = useState<DraftWorkflowStep[]>([]);
  const [customWfFinalReview, setCustomWfFinalReview] = useState(false);
  const [customWfMaxLoops, setCustomWfMaxLoops] = useState('2');
  const [customWfMaxCost, setCustomWfMaxCost] = useState('');
  const [customWfSaveAsTemplate, setCustomWfSaveAsTemplate] = useState(false);
  const [customWfName, setCustomWfName] = useState('');
  const [creatingTask, setCreatingTask] = useState(false);

  // Task header rename / reopen / worktree / git changes state
  const [editingTaskTitle, setEditingTaskTitle] = useState(false);
  const [draftTaskTitle, setDraftTaskTitle] = useState('');
  const [savingTaskTitle, setSavingTaskTitle] = useState(false);
  const [reopeningTask, setReopeningTask] = useState(false);
  const [copiedWorktreePath, setCopiedWorktreePath] = useState(false);
  const [showGitChanges, setShowGitChanges] = useState(false);
  const [gitStatus, setGitStatus] = useState<TaskGitStatus | null>(null);
  const [gitStatusLoading, setGitStatusLoading] = useState(false);
  const [gitStatusError, setGitStatusError] = useState<string | null>(null);
  const [showSessionsPopover, setShowSessionsPopover] = useState(false);
  const [showScopePopover, setShowScopePopover] = useState(false);
  const [draftScope, setDraftScope] = useState('');
  const [savingScope, setSavingScope] = useState(false);
  const [showBudgetPopover, setShowBudgetPopover] = useState(false);
  const [draftBudgetMax, setDraftBudgetMax] = useState('20');
  const [draftBudgetUnlimited, setDraftBudgetUnlimited] = useState(false);
  const [savingBudget, setSavingBudget] = useState(false);
  const [showAttachWorkflowPanel, setShowAttachWorkflowPanel] = useState(false);
  const [workflowAttachRequestSeq, setWorkflowAttachRequestSeq] = useState(0);
  const [showHeaderDetails, setShowHeaderDetails] = useState(false);
  const [workflowHistory, setWorkflowHistory] = useState<TaskWorkflow[]>([]);
  const [prStatusByTaskId, setPrStatusByTaskId] = useState<Record<string, PrStatusSnapshot | null>>({});
  const [prStatusLoadingTaskId, setPrStatusLoadingTaskId] = useState<string | null>(null);
  const [githubQueue, setGithubQueue] = useState<GitHubQueueSnapshot | null>(null);
  const [githubQueueLoading, setGithubQueueLoading] = useState(false);

  // Quick Switcher modal state
  const [showQuickSwitcher, setShowQuickSwitcher] = useState(false);
  const [quickSwitcherQuery, setQuickSwitcherQuery] = useState('');
  const [quickSwitcherIndex, setQuickSwitcherIndex] = useState(0);

  // Inline Task Offboard panel state
  const [showOffboardPanel, setShowOffboardPanel] = useState(false);
  const [offboardSummary, setOffboardSummary] = useState('');
  const [saveSummaryToMemory, setSaveSummaryToMemory] = useState(false);
  const [completingTask, setCompletingTask] = useState(false);
  const [deletingTask, setDeletingTask] = useState(false);
  const [resettingSessionKey, setResettingSessionKey] = useState<string | null>(null);
  const [resettingOrchestratorSession, setResettingOrchestratorSession] = useState(false);

  const browseReqIdRef = useRef(0);
  const gitStatusReqIdRef = useRef(0);
  const copiedWorktreeTimerRef = useRef<number | null>(null);
  const gitChangesRef = useRef<HTMLDivElement | null>(null);
  const sessionsPopoverRef = useRef<HTMLDivElement | null>(null);
  const scopePopoverRef = useRef<HTMLDivElement | null>(null);
  const budgetPopoverRef = useRef<HTMLDivElement | null>(null);
  const quickSwitcherInputRef = useRef<HTMLInputElement | null>(null);
  const taskTitleInputRef = useRef<HTMLInputElement | null>(null);
  const finderQueryDirtyRef = useRef(false);
  const prevSseConnectedRef = useRef(false);
  const hasSseConnectedOnceRef = useRef(false);
  const hasSeenSseConnectedFrameRef = useRef(false);
  const lastSseResyncAtRef = useRef(0);
  const sseReconnectRef = useRef<(() => void) | null>(null);
  const activeProjectIdRef = useRef<string | null>(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const activeTaskIdRef = useRef<string | null>(activeTaskId);
  activeTaskIdRef.current = activeTaskId;
  const notificationsEnabledRef = useRef(notificationsEnabled);
  notificationsEnabledRef.current = notificationsEnabled;
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;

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

  const refreshProfile = useCallback(async () => {
    try {
      const res = await getUserProfile();
      setUserProfile(res.profile);
      setSuggestedIdentity(res.suggested);
    } catch {
      // Non-blocking: profile load failures must not break app startup.
    }
  }, []);

  const refreshNotifications = useCallback(async () => {
    try {
      const res = await fetchNotifications({ limit: 100 });
      setNotifications(res.notifications);
    } catch {
      // Non-blocking: notification load failures must not break app startup.
    }
  }, []);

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
        const list = await listRuns(projectId, { summary: true });
        if (activeProjectIdRef.current === projectId) {
          setRuns(list);
          const runningIds = new Set(
            list.filter((r) => r.status === 'running').map((r) => r.id)
          );
          setRunActivityByRunId((prev) => {
            let changed = false;
            const next: Record<string, string> = {};
            for (const [id, val] of Object.entries(prev)) {
              if (runningIds.has(id)) {
                next[id] = val;
              } else {
                changed = true;
              }
            }
            return changed ? next : prev;
          });
          setActivityLogByRunId((prev) => {
            let changed = false;
            const next: Record<string, string[]> = {};
            for (const [id, val] of Object.entries(prev)) {
              if (runningIds.has(id)) {
                next[id] = val;
              } else {
                changed = true;
              }
            }
            return changed ? next : prev;
          });
          setStreamingTextByRunId((prev) => {
            let changed = false;
            const next: Record<string, string> = {};
            for (const [id, val] of Object.entries(prev)) {
              if (runningIds.has(id)) {
                next[id] = val;
              } else {
                changed = true;
              }
            }
            return changed ? next : prev;
          });
        }
      } catch (err) {
        reportError(err);
      }
    },
    [reportError]
  );

  const refreshWorkflows = useCallback(
    async (projectId: string) => {
      try {
        const list = await listWorkflows(projectId);
        if (activeProjectIdRef.current === projectId) {
          setWorkflows(list);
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
        refreshWorkflows(projectId),
        refreshApprovals(projectId),
        refreshMessages(projectId),
        refreshMemories(projectId),
        refreshRuns(projectId),
      ]);
    },
    [
      refreshAgents,
      refreshTasks,
      refreshWorkflows,
      refreshApprovals,
      refreshMessages,
      refreshMemories,
      refreshRuns,
    ]
  );

  useEffect(() => {
    void refreshHealth();
    void refreshProfile();
    void refreshProjects();
    void refreshNotifications();
  }, [refreshHealth, refreshProfile, refreshProjects, refreshNotifications]);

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
    setWorkflows([]);
    setActiveTaskId(null);
    setApprovals([]);
    setMessages([]);
    setMemories([]);
    setTaskMemories([]);
    setTaskArtifacts([]);
    setRuns([]);
    setRunActivityByRunId({});
    setActivityLogByRunId({});
    setStreamingTextByRunId({});
    setShowOffboardPanel(false);
    setOffboardSummary('');
    setEditingTaskTitle(false);
    setDraftTaskTitle('');
    setShowGitChanges(false);
    setGitStatus(null);
    setGitStatusError(null);
    setCopiedWorktreePath(false);
    setShowSessionsPopover(false);
    setShowScopePopover(false);
    setDraftScope('');
    setSavingScope(false);
    setShowBudgetPopover(false);
    setSavingBudget(false);
    setShowAttachWorkflowPanel(false);
    setWorkflowAttachRequestSeq(0);
    setShowHeaderDetails(false);
    setWorkflowHistory([]);
    setPrStatusByTaskId({});
    setPrStatusLoadingTaskId(null);
    setGithubQueue(null);
    setGithubQueueLoading(false);
    setShowGitHubImport(false);
    setMainMode('board');
    setTaskTab('chat');

    if (activeProjectId) {
      void refreshActiveProjectData(activeProjectId);
    }
  }, [activeProjectId, refreshActiveProjectData]);

  // Clear task-local UI state when switching task rooms.
  useEffect(() => {
    gitStatusReqIdRef.current += 1;
    setShowOffboardPanel(false);
    setOffboardSummary('');
    setEditingTaskTitle(false);
    setDraftTaskTitle('');
    setShowGitChanges(false);
    setGitStatus(null);
    setGitStatusLoading(false);
    setGitStatusError(null);
    setCopiedWorktreePath(false);
    setShowSessionsPopover(false);
    setShowScopePopover(false);
    setDraftScope('');
    setSavingScope(false);
    setShowBudgetPopover(false);
    setSavingBudget(false);
    setShowAttachWorkflowPanel(false);
    setWorkflowAttachRequestSeq(0);
    setShowHeaderDetails(false);
    setWorkflowHistory([]);
    setTaskMemories([]);
    setTaskArtifacts([]);
  }, [activeTaskId]);

  const refreshTaskMemories = useCallback(async (taskId: string) => {
    try {
      const list = await listTaskMemories(taskId);
      if (activeTaskIdRef.current === taskId) {
        setTaskMemories(list);
      }
    } catch {
      // Ignore task memory fetch errors so main UI stays responsive.
    }
  }, []);

  useEffect(() => {
    if (!activeTaskId) {
      setTaskMemories([]);
      return;
    }
    void refreshTaskMemories(activeTaskId);
  }, [activeTaskId, refreshTaskMemories]);

  const refreshTaskArtifacts = useCallback(async (taskId: string) => {
    try {
      const list = await getTaskArtifacts(taskId);
      if (activeTaskIdRef.current === taskId) {
        setTaskArtifacts(list);
      }
    } catch {
      // Ignore task artifacts fetch errors so main UI stays responsive.
    }
  }, []);

  useEffect(() => {
    if (!activeTaskId) {
      setTaskArtifacts([]);
      return;
    }
    void refreshTaskArtifacts(activeTaskId);
  }, [activeTaskId, refreshTaskArtifacts]);

  const refreshTaskWorkflowHistory = useCallback(async (taskId: string) => {
    try {
      const list = await listTaskWorkflows(taskId);
      if (activeTaskIdRef.current === taskId) {
        setWorkflowHistory(list);
      }
    } catch {
      // Ignore history fetch errors so main UI stays responsive.
    }
  }, []);

  useEffect(() => {
    if (!activeTaskId) {
      setWorkflowHistory([]);
      return;
    }
    void refreshTaskWorkflowHistory(activeTaskId);
  }, [activeTaskId, refreshTaskWorkflowHistory]);

  useEffect(() => {
    return () => {
      if (copiedWorktreeTimerRef.current !== null) {
        window.clearTimeout(copiedWorktreeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!showGitChanges) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (gitChangesRef.current && !gitChangesRef.current.contains(e.target as Node)) {
        setShowGitChanges(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [showGitChanges]);

  useEffect(() => {
    if (!showSessionsPopover) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (sessionsPopoverRef.current && !sessionsPopoverRef.current.contains(e.target as Node)) {
        setShowSessionsPopover(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [showSessionsPopover]);

  useEffect(() => {
    if (!showScopePopover) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (scopePopoverRef.current && !scopePopoverRef.current.contains(e.target as Node)) {
        setShowScopePopover(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [showScopePopover]);

  useEffect(() => {
    if (!showBudgetPopover) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (budgetPopoverRef.current && !budgetPopoverRef.current.contains(e.target as Node)) {
        setShowBudgetPopover(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [showBudgetPopover]);

  // Subscribe to SSE updates, patch state directly from payloads, and coalesce fallback refetches.
  useEffect(() => {
    const pending = new Set<
      | 'projects'
      | 'agents'
      | 'tasks'
      | 'workflows'
      | 'approvals'
      | 'messages'
      | 'memories'
      | 'runs'
      | 'health'
      | 'profile'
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
      if (items.has('profile')) {
        void refreshProfile();
      }
      if (items.has('projects')) {
        void refreshProjects();
      }
      if (pid) {
        if (items.has('agents')) void refreshAgents(pid);
        if (items.has('tasks')) void refreshTasks(pid);
        if (items.has('workflows')) void refreshWorkflows(pid);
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

    const isRunForProject = (payload: unknown, projectId: string): payload is Run => {
      if (!payload || typeof payload !== 'object') return false;
      const candidate = payload as Partial<Run>;
      return (
        typeof candidate.id === 'string' &&
        typeof candidate.project_id === 'string' &&
        candidate.project_id === projectId &&
        (candidate.agent_id === null || typeof candidate.agent_id === 'string') &&
        typeof candidate.status === 'string' &&
        typeof candidate.started_at === 'string'
      );
    };

    const isTaskMemoryForProject = (
      payload: unknown,
      projectId: string
    ): payload is TaskMemory => {
      if (!payload || typeof payload !== 'object') return false;
      const candidate = payload as Partial<TaskMemory>;
      return (
        typeof candidate.id === 'string' &&
        typeof candidate.task_id === 'string' &&
        typeof candidate.key === 'string' &&
        typeof candidate.content === 'string' &&
        (candidate.project_id === undefined || candidate.project_id === projectId)
      );
    };

    const isTaskArtifactSummary = (
      candidate: unknown,
      projectId: string
    ): candidate is TaskArtifactSummary => {
      if (!candidate || typeof candidate !== 'object') return false;
      const c = candidate as Partial<TaskArtifactSummary>;
      return (
        typeof c.id === 'string' &&
        typeof c.task_id === 'string' &&
        typeof c.title === 'string' &&
        typeof c.media_type === 'string' &&
        (c.project_id === undefined || c.project_id === projectId)
      );
    };

    const isTaskForProject = (payload: unknown, projectId: string): payload is Task => {
      if (!payload || typeof payload !== 'object') return false;
      const candidate = payload as Partial<Task>;
      return (
        typeof candidate.id === 'string' &&
        typeof candidate.project_id === 'string' &&
        candidate.project_id === projectId &&
        typeof candidate.title === 'string' &&
        typeof candidate.status === 'string'
      );
    };

    const isAgentForProject = (payload: unknown, projectId: string): payload is Agent => {
      if (!payload || typeof payload !== 'object') return false;
      const candidate = payload as Partial<Agent>;
      return (
        typeof candidate.id === 'string' &&
        typeof candidate.project_id === 'string' &&
        candidate.project_id === projectId &&
        typeof candidate.name === 'string' &&
        typeof candidate.status === 'string'
      );
    };

    const isApprovalForProject = (payload: unknown, projectId: string): payload is Approval => {
      if (!payload || typeof payload !== 'object') return false;
      const candidate = payload as Partial<Approval>;
      return (
        typeof candidate.id === 'string' &&
        typeof candidate.project_id === 'string' &&
        candidate.project_id === projectId &&
        typeof candidate.title === 'string' &&
        typeof candidate.status === 'string'
      );
    };

    const isWorkflowForProject = (payload: unknown, projectId: string): payload is Workflow => {
      if (!payload || typeof payload !== 'object') return false;
      const candidate = payload as Partial<Workflow>;
      return (
        typeof candidate.id === 'string' &&
        typeof candidate.project_id === 'string' &&
        candidate.project_id === projectId &&
        typeof candidate.name === 'string' &&
        Array.isArray(candidate.steps)
      );
    };

    const isTaskWorkflowObject = (payload: unknown, projectId: string): payload is TaskWorkflow => {
      if (!payload || typeof payload !== 'object') return false;
      const candidate = payload as Partial<TaskWorkflow>;
      return (
        typeof candidate.id === 'string' &&
        typeof candidate.task_id === 'string' &&
        (candidate.project_id === undefined || candidate.project_id === projectId) &&
        Array.isArray(candidate.steps) &&
        typeof candidate.status === 'string'
      );
    };

    const clearRunStreamingState = (runId: string) => {
      setRunActivityByRunId((prev) => {
        if (!(runId in prev)) return prev;
        const next = { ...prev };
        delete next[runId];
        return next;
      });
      setActivityLogByRunId((prev) => {
        if (!(runId in prev)) return prev;
        const next = { ...prev };
        delete next[runId];
        return next;
      });
      setStreamingTextByRunId((prev) => {
        if (!(runId in prev)) return prev;
        const next = { ...prev };
        delete next[runId];
        return next;
      });
    };

    const resyncOnReconnect = () => {
      const now = Date.now();
      if (now - lastSseResyncAtRef.current < 250) {
        return;
      }
      lastSseResyncAtRef.current = now;
      void refreshHealth();
      void refreshProfile();
      void refreshNotifications();
      const pid = activeProjectIdRef.current;
      if (!pid) {
        void refreshProjects();
        return;
      }
      // refreshActiveProjectData calls refreshRuns which prunes stale streaming/activity maps.
      void refreshActiveProjectData(pid);
      const tid = activeTaskIdRef.current;
      if (tid) {
        void refreshTaskMemories(tid);
        void refreshTaskArtifacts(tid);
        void refreshTaskWorkflowHistory(tid);
      }
    };

    const subscription = subscribeEvents(
      (ev: SseEvent) => {
        const type = ev.type.toLowerCase();
        const pid = activeProjectIdRef.current;

        // Live assistant text stream: update in place without HTTP refetch.
        if (type === 'run.delta') {
          if (pid && ev.projectId === pid && ev.payload && typeof ev.payload === 'object') {
            const p = ev.payload as {
              runId?: unknown;
              text?: unknown;
              delta?: unknown;
              reset?: unknown;
            };
            if (typeof p.runId === 'string') {
              const runId = p.runId;
              const isReset = p.reset === true;
              if (typeof p.delta === 'string') {
                const chunk = p.delta;
                setStreamingTextByRunId((prev) => {
                  if (isReset) {
                    const nextVal = typeof p.text === 'string' ? p.text : chunk;
                    return prev[runId] === nextVal ? prev : { ...prev, [runId]: nextVal };
                  }
                  if (!(runId in prev) && typeof p.text === 'string') {
                    return { ...prev, [runId]: p.text };
                  }
                  if (chunk.length === 0) {
                    return prev;
                  }
                  return {
                    ...prev,
                    [runId]: (prev[runId] ?? '') + chunk,
                  };
                });
              } else if (isReset) {
                const nextVal = typeof p.text === 'string' ? p.text : '';
                setStreamingTextByRunId((prev) =>
                  prev[runId] === nextVal ? prev : { ...prev, [runId]: nextVal }
                );
              } else if (typeof p.text === 'string') {
                const text = p.text;
                setStreamingTextByRunId((prev) =>
                  prev[runId] === text ? prev : { ...prev, [runId]: text }
                );
              }
            }
          }
          return;
        }

        // Live tool/turn activity stream: update in place and append to bounded log.
        if (type === 'run.activity') {
          if (pid && ev.projectId === pid && ev.payload && typeof ev.payload === 'object') {
            const p = ev.payload as { runId?: unknown; activity?: unknown };
            if (typeof p.runId === 'string' && typeof p.activity === 'string') {
              const { runId, activity } = p;
              setRunActivityByRunId((prev) =>
                prev[runId] === activity ? prev : { ...prev, [runId]: activity }
              );
              setActivityLogByRunId((prev) => {
                const existing = prev[runId];
                if (existing && existing[existing.length - 1] === activity) {
                  return prev;
                }
                const nextEntries = existing ? [...existing, activity] : [activity];
                const capped =
                  nextEntries.length > ACTIVITY_LOG_LIMIT
                    ? nextEntries.slice(-ACTIVITY_LOG_LIMIT)
                    : nextEntries;
                return { ...prev, [runId]: capped };
              });
            }
          }
          return;
        }

        // Clear live activity & streaming text when a run finishes + OS notification.
        if (type === 'run.updated' && ev.payload && typeof ev.payload === 'object') {
          const p = ev.payload as {
            id?: unknown;
            status?: unknown;
            agent_id?: unknown;
            actor_type?: unknown;
            actor_name?: unknown;
            error?: unknown;
            project_id?: unknown;
            task_id?: unknown;
          };
          if (
            typeof p.id === 'string' &&
            (p.status === 'completed' || p.status === 'failed' || p.status === 'cancelled')
          ) {
            clearRunStreamingState(p.id);
            if (
              (!ev.projectId || ev.projectId === pid) &&
              pid &&
              agentsRef.current.some((a) => a.status === 'running')
            ) {
              pending.add('agents');
              schedule();
            }
          }

          if (
            (p.status === 'completed' || p.status === 'failed') &&
            notificationsEnabledRef.current &&
            typeof Notification !== 'undefined' &&
            Notification.permission === 'granted' &&
            document.hidden
          ) {
            const isOrchestrator = p.actor_type === 'orchestrator' || (!p.actor_type && p.agent_id === null);
            const actorLabel = isOrchestrator
              ? typeof p.actor_name === 'string' && p.actor_name
                ? p.actor_name
                : 'orchestrator'
              : typeof p.agent_id === 'string'
                ? `@${agentsRef.current.find((a) => a.id === p.agent_id)?.name ?? 'Agent'}`
                : typeof p.actor_name === 'string' && p.actor_name
                  ? `@${p.actor_name}`
                  : 'Agent';
            const bodyText =
              p.status === 'failed'
                ? `${actorLabel}: ${typeof p.error === 'string' && p.error ? p.error : 'Run failed'}`
                : `${actorLabel} finished its run.`;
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

        if (type === 'notification.created' && ev.payload && typeof ev.payload === 'object') {
          const incoming = ev.payload as AppNotification;
          if (typeof incoming.id === 'string' && incoming.id) {
            setNotifications((prev) => {
              const filtered = prev.filter((n) => n.id !== incoming.id);
              return [incoming, ...filtered]
                .sort((a, b) => (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0))
                .slice(0, 200);
            });
            if (
              incoming.kind === 'pr_merged' &&
              notificationsEnabledRef.current &&
              typeof Notification !== 'undefined' &&
              Notification.permission === 'granted' &&
              document.hidden
            ) {
              try {
                const n = new Notification(`Owlery · ${incoming.title}`, {
                  body: incoming.body,
                });
                n.onclick = () => {
                  window.focus();
                  if (incoming.project_id !== activeProjectIdRef.current) {
                    setActiveProjectId(incoming.project_id);
                  }
                  if (incoming.task_id) {
                    setActiveTaskId(incoming.task_id);
                    setMainMode('task');
                    setTaskTab('chat');
                  }
                  n.close();
                };
              } catch {
                // Ignore notification failures in restricted contexts.
              }
            }
          }
          return;
        }
        if (type === 'notification.updated' && ev.payload && typeof ev.payload === 'object') {
          const incoming = ev.payload as AppNotification;
          if (typeof incoming.id === 'string' && incoming.id) {
            setNotifications((prev) =>
              prev.map((n) => (n.id === incoming.id ? incoming : n))
            );
          }
          return;
        }
        if (type === 'notification.dismissed' && ev.payload && typeof ev.payload === 'object') {
          const p = ev.payload as { id?: unknown };
          if (typeof p.id === 'string' && p.id) {
            setNotifications((prev) => prev.filter((n) => n.id !== p.id));
          }
          return;
        }
        if (type === 'notification.bulk_updated') {
          void refreshNotifications();
          return;
        }

        if (type === 'project.reset') {
          void refreshNotifications();
          if (pid && ev.projectId === pid) {
            setActiveTaskId(null);
            setTaskMemories([]);
            setTaskArtifacts([]);
            setWorkflowHistory([]);
            setRunActivityByRunId({});
            setActivityLogByRunId({});
            setStreamingTextByRunId({});
            setPrStatusByTaskId({});
            void refreshActiveProjectData(pid);
          }
          return;
        }
        if (type === 'project.updated' && ev.payload && typeof ev.payload === 'object') {
          const incoming = ev.payload as Project;
          if (typeof incoming.id === 'string' && incoming.id) {
            setProjects((prev) => upsertById(prev, incoming));
            return;
          }
        }
        if (type.includes('project')) {
          pending.add('projects');
          schedule();
          return;
        }
        if (type.includes('health')) {
          pending.add('health');
          schedule();
          return;
        }
        if (type === 'profile_updated') {
          pending.add('profile');
          schedule();
          return;
        }

        const matchesProject = !ev.projectId || ev.projectId === pid;
        if (!matchesProject || !pid) {
          return;
        }

        // Direct in-memory patches for known events to avoid refetching all 6 endpoints.
        if (type === 'message.created') {
          if (ev.projectId === pid && isMessageForProject(ev.payload, pid)) {
            const incoming = ev.payload;
            setMessages((prev) => {
              if (prev.some((m) => m.id === incoming.id)) {
                return prev;
              }
              return sortMessagesByCreatedAt([...prev, incoming]);
            });
            return;
          }
          pending.add('messages');
          schedule();
          return;
        }

        if (type === 'run.created' || type === 'run.updated') {
          if (ev.projectId === pid && isRunForProject(ev.payload, pid)) {
            const incoming = ev.payload;
            setRuns((prev) => sortRunsByStartedAtDesc(upsertById(prev, incoming, true)));
            return;
          }
          pending.add('runs');
          schedule();
          return;
        }

        if (type === 'task.created' || type === 'task.updated') {
          if (ev.projectId === pid && isTaskForProject(ev.payload, pid)) {
            const incoming = ev.payload;
            setTasks((prev) => {
              const existing = prev.find((t) => t.id === incoming.id);
              return upsertById(prev, mergeTaskUpdate(existing, incoming), type === 'task.created');
            });
            if (type === 'task.created') {
              setActiveTaskId((prev) => prev ?? incoming.id);
            }
            return;
          }
          pending.add('tasks');
          schedule();
          return;
        }

        if (type === 'task_memory.updated') {
          if (isTaskMemoryForProject(ev.payload, pid)) {
            const incoming = ev.payload;
            if (activeTaskIdRef.current === incoming.task_id) {
              setTaskMemories((prev) => {
                const idx = prev.findIndex((m) => m.id === incoming.id || m.key === incoming.key);
                if (idx >= 0) {
                  const next = prev.slice();
                  next[idx] = incoming;
                  return next;
                }
                return [incoming, ...prev];
              });
            }
          } else if (activeTaskIdRef.current) {
            void refreshTaskMemories(activeTaskIdRef.current);
          }
          return;
        }

        if (type === 'task_memory.deleted') {
          if (ev.payload && typeof ev.payload === 'object') {
            const p = ev.payload as { task_id?: unknown; key?: unknown };
            if (typeof p.task_id === 'string' && typeof p.key === 'string') {
              if (activeTaskIdRef.current === p.task_id) {
                const deletedKey = p.key;
                setTaskMemories((prev) => prev.filter((m) => m.key !== deletedKey));
              }
            } else if (activeTaskIdRef.current) {
              void refreshTaskMemories(activeTaskIdRef.current);
            }
          }
          return;
        }

        if (type === 'task_artifact_created' || type === 'task_artifact.created') {
          const rawEv = ev as Record<string, unknown>;
          const rawPayload =
            ev.payload && typeof ev.payload === 'object'
              ? (ev.payload as Record<string, unknown>)
              : null;
          const candidateArtifact =
            rawEv.artifact ?? rawPayload?.artifact ?? (isTaskArtifactSummary(rawPayload, pid) ? rawPayload : null);
          const targetTaskId =
            (typeof rawEv.taskId === 'string' && rawEv.taskId) ||
            (typeof rawPayload?.taskId === 'string' && rawPayload.taskId) ||
            (typeof rawPayload?.task_id === 'string' && rawPayload.task_id) ||
            (isTaskArtifactSummary(candidateArtifact, pid) ? candidateArtifact.task_id : null);

          if (targetTaskId && activeTaskIdRef.current === targetTaskId) {
            if (isTaskArtifactSummary(candidateArtifact, pid)) {
              setTaskArtifacts((prev) => upsertById(prev, candidateArtifact, true));
            } else {
              void refreshTaskArtifacts(targetTaskId);
            }
          } else if (!targetTaskId && activeTaskIdRef.current) {
            void refreshTaskArtifacts(activeTaskIdRef.current);
          }
          return;
        }

        if (type === 'task_artifact_deleted' || type === 'task_artifact.deleted') {
          const rawEv = ev as Record<string, unknown>;
          const rawPayload =
            ev.payload && typeof ev.payload === 'object'
              ? (ev.payload as Record<string, unknown>)
              : null;
          const targetTaskId =
            (typeof rawEv.taskId === 'string' && rawEv.taskId) ||
            (typeof rawPayload?.taskId === 'string' && rawPayload.taskId) ||
            (typeof rawPayload?.task_id === 'string' && rawPayload.task_id) ||
            null;
          const deletedId =
            (typeof rawEv.artifactId === 'string' && rawEv.artifactId) ||
            (typeof rawPayload?.artifactId === 'string' && rawPayload.artifactId) ||
            (typeof rawPayload?.artifact_id === 'string' && rawPayload.artifact_id) ||
            (typeof rawPayload?.id === 'string' && rawPayload.id) ||
            null;

          if (targetTaskId && activeTaskIdRef.current === targetTaskId) {
            if (deletedId) {
              setTaskArtifacts((prev) => prev.filter((a) => a.id !== deletedId));
            } else {
              void refreshTaskArtifacts(targetTaskId);
            }
          } else if (!targetTaskId && activeTaskIdRef.current) {
            if (deletedId) {
              setTaskArtifacts((prev) => prev.filter((a) => a.id !== deletedId));
            } else {
              void refreshTaskArtifacts(activeTaskIdRef.current);
            }
          }
          return;
        }

        if (type === 'task.pr_status') {
          if (ev.payload && typeof ev.payload === 'object') {
            const p = ev.payload as { task_id?: unknown; status?: unknown };
            if (typeof p.task_id === 'string') {
              const targetTaskId = p.task_id;
              const snapshot = (p.status ?? null) as PrStatusSnapshot | null;
              setPrStatusByTaskId((prev) => ({ ...prev, [targetTaskId]: snapshot }));
            }
          }
          return;
        }

        if (type === 'github.queue_updated') {
          if (ev.payload && typeof ev.payload === 'object') {
            const snap = ev.payload as GitHubQueueSnapshot;
            if (
              (ev.projectId === pid || snap.projectId === pid) &&
              Array.isArray(snap.issues) &&
              Array.isArray(snap.prs)
            ) {
              setGithubQueue(snap);
            }
          }
          return;
        }

        if (type === 'task_workflow.updated') {
          if (ev.payload && typeof ev.payload === 'object') {
            if (isTaskWorkflowObject(ev.payload, pid)) {
              const incomingWf = ev.payload;
              setTasks((prev) =>
                prev.map((t) => (t.id === incomingWf.task_id ? { ...t, workflow: incomingWf } : t))
              );
              if (activeTaskIdRef.current === incomingWf.task_id) {
                void refreshTaskWorkflowHistory(incomingWf.task_id);
              }
              return;
            }
            const candidate = ev.payload as { task_id?: unknown; workflow?: unknown };
            if (typeof candidate.task_id === 'string') {
              if (candidate.workflow === null) {
                const targetTaskId = candidate.task_id;
                setTasks((prev) =>
                  prev.map((t) => (t.id === targetTaskId ? { ...t, workflow: null } : t))
                );
                if (activeTaskIdRef.current === targetTaskId) {
                  void refreshTaskWorkflowHistory(targetTaskId);
                }
                return;
              }
              if (isTaskWorkflowObject(candidate.workflow, pid)) {
                const incomingWf = candidate.workflow;
                const targetTaskId = candidate.task_id;
                setTasks((prev) =>
                  prev.map((t) => (t.id === targetTaskId ? { ...t, workflow: incomingWf } : t))
                );
                if (activeTaskIdRef.current === targetTaskId) {
                  void refreshTaskWorkflowHistory(targetTaskId);
                }
                return;
              }
            }
          }
          pending.add('tasks');
          schedule();
          return;
        }

        if (type === 'workflow.created' || type === 'workflow.updated') {
          if (ev.projectId === pid && isWorkflowForProject(ev.payload, pid)) {
            const incoming = ev.payload;
            setWorkflows((prev) => upsertById(prev, incoming));
            return;
          }
          pending.add('workflows');
          schedule();
          return;
        }

        if (type === 'workflow.deleted') {
          const deletedId = extractDeletedId(ev.payload, 'workflowId');
          if (deletedId) {
            setWorkflows((prev) => prev.filter((w) => w.id !== deletedId));
            return;
          }
          pending.add('workflows');
          schedule();
          return;
        }

        if (type === 'task.deleted') {
          const deletedId = extractDeletedId(ev.payload, 'taskId');
          if (deletedId) {
            const nextTasks = tasksRef.current.filter((t) => t.id !== deletedId);
            setTasks((prev) => prev.filter((t) => t.id !== deletedId));
            setActiveTaskId((current) => {
              if (current !== deletedId) return current;
              const firstOpen = nextTasks.find((t) => t.status === 'open');
              return firstOpen?.id ?? nextTasks[0]?.id ?? null;
            });
            return;
          }
          pending.add('tasks');
          schedule();
          return;
        }

        if (type === 'agent.created' || type === 'agent.updated') {
          if (ev.projectId === pid && isAgentForProject(ev.payload, pid)) {
            const incoming = ev.payload;
            setAgents((prev) => upsertById(prev, incoming));
            return;
          }
          pending.add('agents');
          schedule();
          return;
        }

        if (type === 'agent.deleted') {
          const deletedId = extractDeletedId(ev.payload, 'agentId');
          if (deletedId) {
            setAgents((prev) => prev.filter((a) => a.id !== deletedId));
            return;
          }
          pending.add('agents');
          schedule();
          return;
        }

        if (type === 'approval.created' || type === 'approval.updated') {
          if (ev.projectId === pid && isApprovalForProject(ev.payload, pid)) {
            const incoming = ev.payload;
            setApprovals((prev) => upsertById(prev, incoming, type === 'approval.created'));
            return;
          }
          pending.add('approvals');
          schedule();
          return;
        }

        // Fallback coalesced refetch for other events (e.g. memory.* or unknown types).
        let matched = false;
        if (type.includes('agent')) {
          pending.add('agents');
          matched = true;
        }
        if (type.includes('workflow')) {
          pending.add('workflows');
          if (type.includes('task_workflow')) {
            pending.add('tasks');
          }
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
          matched = true;
        }
        if (!matched) {
          pending.add('agents');
          pending.add('tasks');
          pending.add('workflows');
          pending.add('approvals');
          pending.add('messages');
          pending.add('memories');
          pending.add('runs');
        }

        if (pending.size > 0) {
          schedule();
        }
      },
      (connected) => {
        const wasConnected = prevSseConnectedRef.current;
        prevSseConnectedRef.current = connected;
        setSseConnected(connected);
        if (connected) {
          if (!wasConnected && hasSseConnectedOnceRef.current) {
            resyncOnReconnect();
          }
          hasSseConnectedOnceRef.current = true;
        }
      },
      () => {
        if (hasSeenSseConnectedFrameRef.current) {
          resyncOnReconnect();
        } else {
          hasSeenSseConnectedFrameRef.current = true;
        }
      }
    );

    sseReconnectRef.current = () => {
      subscription.reconnect();
    };

    return () => {
      sseReconnectRef.current = null;
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      subscription.close();
    };
  }, [
    refreshActiveProjectData,
    refreshAgents,
    refreshTasks,
    refreshWorkflows,
    refreshApprovals,
    refreshHealth,
    refreshMemories,
    refreshMessages,
    refreshNotifications,
    refreshProfile,
    refreshProjects,
    refreshRuns,
    refreshTaskMemories,
    refreshTaskArtifacts,
    refreshTaskWorkflowHistory,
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

  const taskPendingApprovals = useMemo(
    () => taskApprovals.filter((a) => a.status === 'pending'),
    [taskApprovals]
  );

  const taskPendingApprovalsCount = taskPendingApprovals.length;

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

  const handleForceSseReconnect = useCallback(() => {
    sseReconnectRef.current?.();
    void refreshHealth();
    const pid = activeProjectIdRef.current;
    if (!pid) {
      void refreshProjects();
      return;
    }
    void refreshActiveProjectData(pid);
    const tid = activeTaskIdRef.current;
    if (tid) {
      void refreshTaskMemories(tid);
      void refreshTaskArtifacts(tid);
      void refreshTaskWorkflowHistory(tid);
    }
  }, [
    refreshHealth,
    refreshProjects,
    refreshActiveProjectData,
    refreshTaskMemories,
    refreshTaskArtifacts,
    refreshTaskWorkflowHistory,
  ]);

  const handleCancelRun = useCallback(
    async (runId: string) => {
      const pid = activeProjectIdRef.current;
      try {
        const updated = await cancelRun(runId);
        if (pid && activeProjectIdRef.current === pid) {
          await Promise.all([refreshRuns(pid), refreshAgents(pid)]);
        }
        if (updated.status === 'running' || updated.status === 'queued') {
          reportError(
            new Error(
              `Run ${runId.slice(0, 8)} could not be cancelled (status: ${updated.status}).`
            )
          );
        }
      } catch (err) {
        reportError(err);
      }
    },
    [refreshRuns, refreshAgents, reportError]
  );

  const handleRetryRun = useCallback(
    async (runId: string) => {
      const pid = activeProjectIdRef.current;
      try {
        const retried = await retryRun(runId);
        if (pid && activeProjectIdRef.current === pid) {
          setRuns((prev) => sortRunsByStartedAtDesc(upsertById(prev, retried, true)));
        }
      } catch (err) {
        reportError(err);
      }
    },
    [reportError]
  );

  const handleDecideApprovalInline = useCallback(
    async (
      approvalId: string,
      decision: 'approved' | 'rejected',
      note?: string,
      opts?: { new_max_cost_usd?: number; unlimited?: boolean },
      action?: 'skip' | 'dismiss'
    ) => {
      const pid = activeProjectIdRef.current;
      try {
        const result = await decideApproval(approvalId, {
          decision,
          note: note?.trim() || undefined,
          ...(action ? { action } : {}),
          ...(opts?.unlimited !== undefined ? { unlimited: opts.unlimited } : {}),
          ...(opts?.new_max_cost_usd !== undefined
            ? { new_max_cost_usd: opts.new_max_cost_usd }
            : {}),
        });
        if (pid && activeProjectIdRef.current === pid) {
          setApprovals((prev) => upsertById(prev, result.approval));
          setMessages((prev) =>
            prev.some((m) => m.id === result.message.id)
              ? prev
              : sortMessagesByCreatedAt([...prev, result.message])
          );
          void refreshAgents(pid);
          void refreshRuns(pid);
          void refreshTasks(pid);
        }
      } catch (err) {
        reportError(err);
      }
    },
    [refreshAgents, refreshRuns, refreshTasks, reportError]
  );

  const runningAgentsCount = useMemo(
    () => agents.filter((a) => a.status === 'running').length,
    [agents]
  );

  // Fallback polling strictly when SSE is disconnected.
  useEffect(() => {
    if (!activeProjectId || sseConnected) {
      return;
    }
    const intervalId = window.setInterval(() => {
      if (activeProjectIdRef.current !== activeProjectId) return;
      void refreshMessages(activeProjectId);
      void refreshRuns(activeProjectId);
      void refreshAgents(activeProjectId);
      void refreshTasks(activeProjectId);
      void refreshWorkflows(activeProjectId);
      void refreshApprovals(activeProjectId);
    }, 2500);
    return () => window.clearInterval(intervalId);
  }, [
    activeProjectId,
    sseConnected,
    refreshMessages,
    refreshRuns,
    refreshAgents,
    refreshTasks,
    refreshWorkflows,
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
              allow_mcp: tpl.allow_mcp,
            });
          }
          void refreshAgents(created.id);
        } catch (starterErr) {
          void refreshAgents(created.id);
          reportError(starterErr);
        }
        try {
          for (const wfTpl of WORKFLOW_TEMPLATES) {
            await createWorkflow(created.id, {
              name: wfTpl.name,
              description: wfTpl.description,
              final_orchestrator_review: wfTpl.final_orchestrator_review,
              max_loops: wfTpl.max_loops,
              max_cost_usd: wfTpl.max_cost_usd,
              steps: wfTpl.steps.map((s) => ({ ...s })),
            });
          }
          void refreshWorkflows(created.id);
        } catch (wfStarterErr) {
          void refreshWorkflows(created.id);
          reportError(wfStarterErr);
        }
      }
    } catch (err) {
      reportError(err);
    } finally {
      setCreatingProject(false);
    }
  };

  const handleConfirmDeleteProject = async () => {
    if (!pendingDeleteProject) return;
    const project = pendingDeleteProject;
    setDeletingProject(true);
    try {
      await deleteProject(project.id);
      setPendingDeleteProject(null);
      await refreshProjects();
    } catch (err) {
      reportError(err);
    } finally {
      setDeletingProject(false);
    }
  };

  // Task actions
  const resetNewTaskWorkflowFields = useCallback(() => {
    setShowTaskScope(false);
    setTaskScope('');
    setTaskWorkflowMode('none');
    setTaskAutoStartWorkflow(false);
    setSelectedWorkflowId('');
    setCustomWfSteps([]);
    setCustomWfFinalReview(false);
    setCustomWfMaxLoops('2');
    setCustomWfMaxCost('');
    setCustomWfSaveAsTemplate(false);
    setCustomWfName('');
  }, []);

  const openNewTaskModal = () => {
    setTaskTitle('');
    setTaskDesc('');
    setTaskInitialPrompt('');
    setTaskCreateWorktree(false);
    resetNewTaskWorkflowFields();
    setShowNewTaskModal(true);
  };

  const closeNewTaskModal = useCallback(() => {
    setShowNewTaskModal(false);
    setTaskTitle('');
    setTaskDesc('');
    setTaskInitialPrompt('');
    setTaskCreateWorktree(false);
    resetNewTaskWorkflowFields();
  }, [resetNewTaskWorkflowFields]);

  const handleTaskWorkflowModeChange = (mode: NewTaskWorkflowMode) => {
    setTaskWorkflowMode(mode);
    if (mode === 'saved' && !selectedWorkflowId && workflows.length > 0) {
      setSelectedWorkflowId(workflows[0].id);
    }
    if (mode === 'custom' && customWfSteps.length === 0) {
      const defaultAgent = agents[0]?.name ?? '';
      setCustomWfSteps([makeDraftStep(defaultAgent, 'auto', '')]);
    }
  };

  const handleAddCustomStep = () => {
    const defaultAgent = agents[0]?.name ?? '';
    setCustomWfSteps((prev) => [...prev, makeDraftStep(defaultAgent, 'auto', '')]);
  };

  const handleRemoveCustomStep = (stepId: string) => {
    setCustomWfSteps((prev) => prev.filter((s) => s.id !== stepId));
  };

  const handleMoveCustomStep = (idx: number, dir: -1 | 1) => {
    setCustomWfSteps((prev) => {
      const target = idx + dir;
      if (target < 0 || target >= prev.length) return prev;
      const next = prev.slice();
      const [item] = next.splice(idx, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  const handleUpdateCustomStep = (
    stepId: string,
    patch: Partial<Pick<DraftWorkflowStep, 'agent' | 'gate' | 'instruction'>>
  ) => {
    setCustomWfSteps((prev) =>
      prev.map((s) => (s.id === stepId ? { ...s, ...patch } : s))
    );
  };

  const handleTaskUpdated = useCallback((updated: Task) => {
    setTasks((prev) => {
      const existing = prev.find((t) => t.id === updated.id);
      return upsertById(prev, mergeTaskUpdate(existing, updated));
    });
  }, []);

  const handleWorkflowUpdated = useCallback(
    (taskId: string, wf: TaskWorkflow | null) => {
      const targetTaskId = wf ? wf.task_id : taskId;
      setTasks((prev) =>
        prev.map((t) => (t.id === targetTaskId ? { ...t, workflow: wf } : t))
      );
      if (activeTaskIdRef.current === targetTaskId) {
        void refreshTaskWorkflowHistory(targetTaskId);
      }
    },
    [refreshTaskWorkflowHistory]
  );

  const addProjectModalRef = useModalFocusTrap<HTMLFormElement>({
    active: showAddProject,
    onClose: () => {
      if (!creatingProject) closeAddProjectModal();
    },
    closeOnEscape: !creatingProject,
  });

  const newTaskModalRef = useModalFocusTrap<HTMLFormElement>({
    active: showNewTaskModal,
    onClose: () => {
      if (!creatingTask) closeNewTaskModal();
    },
    closeOnEscape: !creatingTask,
  });

  const handleCreateTask = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeProject) return;
    const title = taskTitle.trim();
    if (!title || creatingTask) return;

    const wfMode = taskWorkflowMode;
    const chosenWorkflowId = selectedWorkflowId;
    const trimmedPrompt = taskInitialPrompt.trim();
    const trimmedScope = taskScope.trim();
    const validCustomSteps = customWfSteps
      .map((s) => ({
        agent: s.agent.trim(),
        gate: s.gate,
        instruction: s.instruction.trim() || undefined,
      }))
      .filter((s) => s.agent.length > 0);
    const parsedMaxLoops = Number.parseInt(customWfMaxLoops, 10);
    const maxLoops = Number.isFinite(parsedMaxLoops) && parsedMaxLoops >= 0 ? parsedMaxLoops : 2;
    const trimmedMaxCost = customWfMaxCost.trim();
    const parsedMaxCost = trimmedMaxCost ? Number.parseFloat(trimmedMaxCost) : NaN;
    const maxCostUsd =
      trimmedMaxCost && Number.isFinite(parsedMaxCost) && parsedMaxCost > 0
        ? parsedMaxCost
        : null;
    const saveAsTemplate = customWfSaveAsTemplate;
    const wfName = customWfName.trim() || `${title} workflow`;
    const wfFinalReview = customWfFinalReview;

    if (wfMode === 'saved' && !chosenWorkflowId) {
      reportError('Please select a saved workflow or switch to None / Custom.');
      return;
    }
    if (wfMode === 'custom') {
      if (validCustomSteps.length === 0) {
        reportError('Add at least one workflow step with an agent.');
        return;
      }
      if (saveAsTemplate && !customWfName.trim()) {
        reportError('Enter a name to save this workflow as a shared project workflow.');
        return;
      }
    }

    const projectId = activeProject.id;

    setCreatingTask(true);
    try {
      const created = await createTask(projectId, {
        title,
        description: taskDesc.trim() || undefined,
        scope: trimmedScope,
        createWorktree: taskCreateWorktree,
      });
      setTasks((prev) => [created, ...prev.filter((t) => t.id !== created.id)]);
      setActiveTaskId(created.id);
      setMainMode('task');
      setTaskTab('chat');
      closeNewTaskModal();

      if (wfMode === 'saved') {
        try {
          const wf = await attachTaskWorkflow(created.id, {
            workflow_id: chosenWorkflowId,
            auto_start: taskAutoStartWorkflow,
            initial_prompt: taskAutoStartWorkflow && trimmedPrompt ? trimmedPrompt : undefined,
          });
          if (activeProjectIdRef.current === projectId) {
            setTasks((prev) =>
              prev.map((t) => (t.id === created.id ? { ...t, workflow: wf } : t))
            );
          }
        } catch (wfErr) {
          reportError(wfErr);
        }
      } else if (wfMode === 'custom') {
        try {
          const wf = await attachTaskWorkflow(created.id, {
            name: wfName,
            final_orchestrator_review: wfFinalReview,
            max_loops: maxLoops,
            max_cost_usd: maxCostUsd,
            steps: validCustomSteps,
            save_as_template: saveAsTemplate,
            auto_start: taskAutoStartWorkflow,
            initial_prompt: taskAutoStartWorkflow && trimmedPrompt ? trimmedPrompt : undefined,
          });
          if (activeProjectIdRef.current === projectId) {
            setTasks((prev) =>
              prev.map((t) => (t.id === created.id ? { ...t, workflow: wf } : t))
            );
            if (saveAsTemplate) {
              void refreshWorkflows(projectId);
            }
          }
        } catch (wfErr) {
          reportError(wfErr);
        }
      } else if (trimmedPrompt) {
        try {
          const posted = await postMessage(projectId, {
            task_id: created.id,
            channel: 'user',
            body: trimmedPrompt,
          });
          if (activeProjectIdRef.current === projectId) {
            setMessages((prev) =>
              prev.some((m) => m.id === posted.id)
                ? prev
                : sortMessagesByCreatedAt([...prev, posted])
            );
          }
        } catch (promptErr) {
          reportError(promptErr);
        }
      }
    } catch (err) {
      reportError(err);
    } finally {
      setCreatingTask(false);
    }
  };

  const handleStartRenameTask = () => {
    if (!activeTask) return;
    setDraftTaskTitle(activeTask.title);
    setEditingTaskTitle(true);
    window.setTimeout(() => {
      taskTitleInputRef.current?.focus();
      taskTitleInputRef.current?.select();
    }, 0);
  };

  const handleCancelRenameTask = () => {
    setEditingTaskTitle(false);
    setDraftTaskTitle('');
  };

  const handleSaveRenameTask = async () => {
    if (!activeTask || savingTaskTitle) return;
    const nextTitle = draftTaskTitle.trim();
    if (!nextTitle || nextTitle === activeTask.title) {
      handleCancelRenameTask();
      return;
    }

    setSavingTaskTitle(true);
    try {
      const updated = await updateTask(activeTask.id, { title: nextTitle });
      setTasks((prev) => {
        const existing = prev.find((t) => t.id === updated.id);
        return upsertById(prev, mergeTaskUpdate(existing, updated));
      });
      setEditingTaskTitle(false);
      setDraftTaskTitle('');
    } catch (err) {
      reportError(err);
    } finally {
      setSavingTaskTitle(false);
    }
  };

  const handleReopenActiveTask = async () => {
    if (!activeTask || activeTask.status !== 'done' || reopeningTask) return;
    setReopeningTask(true);
    try {
      const updated = await updateTask(activeTask.id, { status: 'open' });
      setTasks((prev) => {
        const existing = prev.find((t) => t.id === updated.id);
        return upsertById(prev, mergeTaskUpdate(existing, updated));
      });
    } catch (err) {
      reportError(err);
    } finally {
      setReopeningTask(false);
    }
  };

  const handleToggleOffboardPanel = () => {
    if (showOffboardPanel) {
      setShowOffboardPanel(false);
      setOffboardSummary('');
      return;
    }
    setOffboardSummary('');
    setShowOffboardPanel(true);
    if (activeTask?.worktree_path) {
      void loadGitStatus(activeTask.id);
    }
  };

  const handleCopyWorktreePath = async (worktreePath: string) => {
    const ok = await copyTextToClipboard(worktreePath);
    if (!ok) {
      reportError('Could not copy worktree path to clipboard.');
      return;
    }
    setCopiedWorktreePath(true);
    if (copiedWorktreeTimerRef.current !== null) {
      window.clearTimeout(copiedWorktreeTimerRef.current);
    }
    copiedWorktreeTimerRef.current = window.setTimeout(() => {
      setCopiedWorktreePath(false);
      copiedWorktreeTimerRef.current = null;
    }, 1500);
  };

  const loadGitStatus = useCallback(async (taskId: string) => {
    const reqId = ++gitStatusReqIdRef.current;
    setGitStatusLoading(true);
    setGitStatusError(null);
    try {
      const status = await getTaskGitStatus(taskId);
      if (gitStatusReqIdRef.current !== reqId) return;
      setGitStatus(status);
    } catch (err) {
      if (gitStatusReqIdRef.current !== reqId) return;
      setGitStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      if (gitStatusReqIdRef.current === reqId) {
        setGitStatusLoading(false);
      }
    }
  }, []);

  const handleToggleGitChanges = () => {
    if (!activeTask) return;
    if (showGitChanges) {
      setShowGitChanges(false);
      return;
    }
    setShowSessionsPopover(false);
    setShowScopePopover(false);
    setShowBudgetPopover(false);
    setShowGitChanges(true);
    void loadGitStatus(activeTask.id);
  };

  const handleToggleSessionsPopover = () => {
    if (showSessionsPopover) {
      setShowSessionsPopover(false);
      return;
    }
    setShowGitChanges(false);
    setShowScopePopover(false);
    setShowBudgetPopover(false);
    setShowSessionsPopover(true);
  };

  const handleToggleScopePopover = () => {
    if (!activeTask) return;
    if (showScopePopover) {
      setShowScopePopover(false);
      return;
    }
    setShowGitChanges(false);
    setShowSessionsPopover(false);
    setShowBudgetPopover(false);
    setDraftScope(activeTask.scope ?? '');
    setShowScopePopover(true);
  };

  const handleToggleBudgetPopover = () => {
    if (!activeTask) return;
    if (showBudgetPopover) {
      setShowBudgetPopover(false);
      return;
    }
    setShowGitChanges(false);
    setShowSessionsPopover(false);
    setShowScopePopover(false);
    const currentMax = activeTask.max_cost_usd === undefined ? 20 : activeTask.max_cost_usd;
    setDraftBudgetUnlimited(currentMax === null);
    setDraftBudgetMax(currentMax === null ? '20' : String(currentMax));
    setShowBudgetPopover(true);
  };

  const handleSaveBudget = async () => {
    if (!activeTask || activeTask.status === 'done' || savingBudget) return;
    let nextMaxCost: number | null = null;
    if (!draftBudgetUnlimited) {
      const parsed = Number.parseFloat(draftBudgetMax.trim());
      if (!Number.isFinite(parsed) || parsed <= 0) {
        reportError('Enter a positive Bobcoin cost ceiling or enable Unlimited.');
        return;
      }
      nextMaxCost = parsed;
    }
    setSavingBudget(true);
    try {
      const updated = await updateTask(activeTask.id, { max_cost_usd: nextMaxCost });
      handleTaskUpdated(updated);
      setShowBudgetPopover(false);
    } catch (err) {
      reportError(err);
    } finally {
      setSavingBudget(false);
    }
  };

  const handleSaveScope = async () => {
    if (!activeTask || activeTask.status === 'done' || savingScope) return;
    setSavingScope(true);
    try {
      const updated = await updateTask(activeTask.id, { scope: draftScope.trim() });
      handleTaskUpdated(updated);
      setShowScopePopover(false);
    } catch (err) {
      reportError(err);
    } finally {
      setSavingScope(false);
    }
  };

  // Quick Switcher items (all projects + current project's task rooms)
  const quickSwitcherItems = useMemo(() => {
    const q = quickSwitcherQuery.trim().toLowerCase();
    const items: Array<
      | { kind: 'project'; id: string; label: string; subtitle: string; active: boolean }
      | {
          kind: 'task';
          id: string;
          label: string;
          subtitle: string;
          status: Task['status'];
          active: boolean;
        }
    > = [];

    for (const p of projects) {
      if (!q || p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q)) {
        items.push({
          kind: 'project',
          id: p.id,
          label: p.name,
          subtitle: p.path,
          active: p.id === activeProjectId,
        });
      }
    }

    if (activeProject) {
      for (const t of tasks) {
        if (
          !q ||
          t.title.toLowerCase().includes(q) ||
          (t.branch_name && t.branch_name.toLowerCase().includes(q))
        ) {
          items.push({
            kind: 'task',
            id: t.id,
            label: t.title,
            subtitle: `${activeProject.name} · ${t.branch_name ?? t.status}`,
            status: t.status,
            active: mainMode === 'task' && t.id === activeTaskId,
          });
        }
      }
    }

    return items;
  }, [quickSwitcherQuery, projects, activeProject, activeProjectId, tasks, mainMode, activeTaskId]);

  useEffect(() => {
    setQuickSwitcherIndex(0);
  }, [quickSwitcherQuery, showQuickSwitcher]);

  const unreadNotificationCount = useMemo(
    () => notifications.filter((n) => !n.read_at && !n.dismissed_at).length,
    [notifications]
  );

  const tasksById = useMemo(() => {
    const map: Record<string, Task> = {};
    for (const t of tasks) {
      map[t.id] = t;
    }
    return map;
  }, [tasks]);

  const handleMarkNotificationRead = useCallback(
    async (id: string, read: boolean) => {
      try {
        const updated = await markNotificationRead(id, read);
        setNotifications((prev) => prev.map((n) => (n.id === id ? updated : n)));
      } catch (err) {
        reportError(err);
      }
    },
    [reportError]
  );

  const handleMarkAllNotificationsRead = useCallback(
    async (projectId?: string, kinds?: NotificationKind[]) => {
      try {
        await markAllNotificationsRead(projectId, kinds);
        const nowIso = new Date().toISOString();
        const kindSet = kinds && kinds.length > 0 ? new Set(kinds) : null;
        setNotifications((prev) =>
          prev.map((n) =>
            !n.read_at &&
            (!projectId || n.project_id === projectId) &&
            (!kindSet || kindSet.has(n.kind))
              ? { ...n, read_at: nowIso }
              : n
          )
        );
      } catch (err) {
        reportError(err);
      }
    },
    [reportError]
  );

  const handleDismissNotification = useCallback(
    async (id: string) => {
      try {
        await dismissNotification(id);
        setNotifications((prev) => prev.filter((n) => n.id !== id));
      } catch (err) {
        reportError(err);
      }
    },
    [reportError]
  );

  const handleClearNotifications = useCallback(
    async (projectId?: string, kinds?: NotificationKind[]) => {
      try {
        await clearNotifications(projectId, kinds);
        const kindSet = kinds && kinds.length > 0 ? new Set(kinds) : null;
        setNotifications((prev) =>
          prev.filter((n) => {
            const matchesProject = !projectId || n.project_id === projectId;
            const matchesKind = !kindSet || kindSet.has(n.kind);
            return !(matchesProject && matchesKind);
          })
        );
      } catch (err) {
        reportError(err);
      }
    },
    [reportError]
  );

  const handleOpenNotificationTask = useCallback(
    (notif: AppNotification, tab: NotificationTargetTab) => {
      if (!notif.read_at) {
        void markNotificationRead(notif.id, true)
          .then((updated) => {
            setNotifications((prev) => prev.map((n) => (n.id === notif.id ? updated : n)));
          })
          .catch(() => {
            // Non-blocking
          });
      }
      if (notif.project_id !== activeProjectIdRef.current) {
        setActiveProjectId(notif.project_id);
      }
      if (notif.task_id) {
        setActiveTaskId(notif.task_id);
        setMainMode('task');
        setTaskTab(tab);
      }
      setShowNotificationCenter(false);
    },
    []
  );

  const handleCompleteFromNotification = useCallback(
    async (notif: AppNotification) => {
      if (!notif.task_id || completingNotificationId) return;
      setCompletingNotificationId(notif.id);
      try {
        await completeTask(notif.task_id, { saveToMemory: false });
        if (!notif.read_at) {
          const updated = await markNotificationRead(notif.id, true);
          setNotifications((prev) => prev.map((n) => (n.id === notif.id ? updated : n)));
        }
        if (notif.project_id === activeProjectIdRef.current) {
          void refreshTasks(notif.project_id);
          void refreshMemories(notif.project_id);
          void refreshMessages(notif.project_id);
        }
      } catch (err) {
        reportError(err);
      } finally {
        setCompletingNotificationId(null);
      }
    },
    [completingNotificationId, refreshTasks, refreshMemories, refreshMessages, reportError]
  );

  const openQuickSwitcher = useCallback(() => {
    setQuickSwitcherQuery('');
    setQuickSwitcherIndex(0);
    setShowQuickSwitcher(true);
    window.setTimeout(() => quickSwitcherInputRef.current?.focus(), 0);
  }, []);

  const closeQuickSwitcher = useCallback(() => {
    setShowQuickSwitcher(false);
    setQuickSwitcherQuery('');
    setQuickSwitcherIndex(0);
  }, []);

  const quickSwitcherModalRef = useModalFocusTrap<HTMLDivElement>({
    active: showQuickSwitcher,
    onClose: closeQuickSwitcher,
  });

  const selectQuickSwitcherItem = useCallback(
    (item: (typeof quickSwitcherItems)[number]) => {
      if (item.kind === 'project') {
        setActiveProjectId(item.id);
      } else {
        setActiveTaskId(item.id);
        setMainMode('task');
      }
      closeQuickSwitcher();
    },
    [closeQuickSwitcher]
  );

  // Global keyboard shortcuts: Cmd/Ctrl+K opens Quick Switcher, Escape closes modals/popovers.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (showQuickSwitcher) {
          closeQuickSwitcher();
        } else {
          openQuickSwitcher();
        }
        return;
      }

      if (e.key === 'Escape') {
        if (showNotificationCenter) {
          e.preventDefault();
          setShowNotificationCenter(false);
        } else if (showQuickSwitcher) {
          e.preventDefault();
          closeQuickSwitcher();
        } else if (showNewTaskModal && !creatingTask) {
          e.preventDefault();
          closeNewTaskModal();
        } else if (showAddProject && !creatingProject) {
          e.preventDefault();
          closeAddProjectModal();
        } else if (showBudgetPopover && !savingBudget) {
          e.preventDefault();
          setShowBudgetPopover(false);
        } else if (showScopePopover && !savingScope) {
          e.preventDefault();
          setShowScopePopover(false);
        } else if (showSessionsPopover) {
          e.preventDefault();
          setShowSessionsPopover(false);
        } else if (showGitChanges) {
          e.preventDefault();
          setShowGitChanges(false);
        } else if (showHeaderDetails) {
          e.preventDefault();
          setShowHeaderDetails(false);
        } else if (mobileSidebarOpen) {
          e.preventDefault();
          setMobileSidebarOpen(false);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    showNotificationCenter,
    showQuickSwitcher,
    showNewTaskModal,
    creatingTask,
    showAddProject,
    creatingProject,
    showBudgetPopover,
    savingBudget,
    showScopePopover,
    savingScope,
    showSessionsPopover,
    showGitChanges,
    showHeaderDetails,
    mobileSidebarOpen,
    openQuickSwitcher,
    closeQuickSwitcher,
    closeNewTaskModal,
    closeAddProjectModal,
  ]);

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
      setSaveSummaryToMemory(false);
      void refreshTasks(activeProject.id);
      void refreshMemories(activeProject.id);
      void refreshMessages(activeProject.id);
    } catch (err) {
      reportError(err);
    } finally {
      setCompletingTask(false);
    }
  };

  const handleConfirmDeleteTask = async () => {
    if (!activeProject || !pendingDeleteTask || deletingTask) return;
    const targetTask = pendingDeleteTask;

    setDeletingTask(true);
    try {
      await deleteTask(targetTask.id);
      setPendingDeleteTask(null);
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
      if (
        activeTask &&
        activeTask.id === taskId &&
        (activeTask.sessions?.length ?? 0) <= 1 &&
        !activeTask.orchestrator_session_id
      ) {
        setShowSessionsPopover(false);
      }
      void refreshTasks(activeProject.id);
    } catch (err) {
      reportError(err);
    } finally {
      setResettingSessionKey(null);
    }
  };

  const handleResetOrchestratorSession = async (taskId: string) => {
    if (!activeProject || resettingOrchestratorSession) return;
    setResettingOrchestratorSession(true);
    try {
      const result = await resetOrchestratorSession(taskId);
      handleTaskUpdated(result.task);
      void refreshRuns(activeProject.id);
    } catch (err) {
      reportError(err);
    } finally {
      setResettingOrchestratorSession(false);
    }
  };

  const refreshGitHubQueueData = useCallback(
    async (projectId: string, forceRefresh = false) => {
      setGithubQueueLoading(true);
      try {
        const snap = forceRefresh
          ? await refreshGitHubQueue(projectId)
          : await getGitHubQueue(projectId);
        if (activeProjectIdRef.current === projectId) {
          setGithubQueue(snap);
        }
      } catch {
        // Silently ignore background queue fetch errors so Board stays responsive.
      } finally {
        if (activeProjectIdRef.current === projectId) {
          setGithubQueueLoading(false);
        }
      }
    },
    []
  );

  const refreshProjectPrStatusesData = useCallback(async (projectId: string) => {
    try {
      const map = await listProjectPrStatuses(projectId);
      if (activeProjectIdRef.current === projectId && map && typeof map === 'object') {
        setPrStatusByTaskId((prev) => ({ ...prev, ...map }));
      }
    } catch {
      // Silently ignore background PR status batch fetch errors.
    }
  }, []);

  // Fetch GitHub queue and project PR statuses whenever landing on the Project Board
  useEffect(() => {
    if (!activeProjectId || mainMode !== 'board') return;
    void refreshGitHubQueueData(activeProjectId, false);
    void refreshProjectPrStatusesData(activeProjectId);
  }, [activeProjectId, mainMode, refreshGitHubQueueData, refreshProjectPrStatusesData]);

  // Refresh board data silently when returning to the browser tab while on the Project Board
  useEffect(() => {
    if (!activeProjectId || mainMode !== 'board') return;
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && activeProjectIdRef.current === activeProjectId) {
        void refreshGitHubQueueData(activeProjectId, false);
        void refreshProjectPrStatusesData(activeProjectId);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [activeProjectId, mainMode, refreshGitHubQueueData, refreshProjectPrStatusesData]);

  const handleDismissPrComments = useCallback(
    async (taskId: string) => {
      try {
        const res = await markTaskPrCommentsSeen(taskId);
        setTasks((prev) =>
          prev.map((t) =>
            t.id === taskId ? { ...t, pr_comments_seen_at: res.pr_comments_seen_at } : t
          )
        );
        setPrStatusByTaskId((prev) => {
          const existing = prev[taskId];
          if (!existing) return prev;
          return {
            ...prev,
            [taskId]: {
              ...existing,
              unaddressedCommentCount: 0,
              unaddressedComments: [],
              latestUnaddressedComment: null,
            },
          };
        });
      } catch (err) {
        reportError(err);
      }
    },
    [reportError]
  );

  const handleAddressPrComments = useCallback(
    async (task: Task, prStatus: PrStatusSnapshot) => {
      if (!activeProject) return;
      const latest =
        prStatus.latestUnaddressedComment ??
        (prStatus.unaddressedComments && prStatus.unaddressedComments.length > 0
          ? prStatus.unaddressedComments[prStatus.unaddressedComments.length - 1]
          : null);
      const count = prStatus.unaddressedCommentCount ?? 1;
      const prUrl = prStatus.url || task.pr_url || '';
      const latestSnippet = latest
        ? `Latest comment by @${latest.author}: "${latest.body.replace(/\s+/g, ' ').trim().slice(0, 240)}"`
        : prStatus.latestFeedback
          ? `Latest feedback: "${prStatus.latestFeedback.replace(/\s+/g, ' ').trim().slice(0, 240)}"`
          : '';
      const promptLines = [
        `Please address the ${count} new PR comment${count === 1 ? '' : 's'} on ${prUrl || `PR #${prStatus.number}`}.`,
        latestSnippet,
      ].filter(Boolean);

      await handleDismissPrComments(task.id);
      setActiveTaskId(task.id);
      setMainMode('task');
      setTaskTab('chat');
      setMobileSidebarOpen(false);

      try {
        const posted = await postMessage(activeProject.id, {
          task_id: task.id,
          channel: 'user',
          body: promptLines.join('\n\n'),
        });
        if (activeProjectIdRef.current === activeProject.id) {
          setMessages((prev) =>
            prev.some((m) => m.id === posted.id)
              ? prev
              : sortMessagesByCreatedAt([...prev, posted])
          );
        }
      } catch (err) {
        reportError(err);
      }
    },
    [activeProject, handleDismissPrComments, reportError]
  );

  const handleReopenTaskFromBoard = useCallback(
    async (task: Task) => {
      try {
        const updated = await updateTask(task.id, { status: 'open' });
        setTasks((prev) => {
          const existing = prev.find((t) => t.id === updated.id);
          return upsertById(prev, mergeTaskUpdate(existing, updated));
        });
        setActiveTaskId(updated.id);
        setMainMode('task');
        setTaskTab('chat');
      } catch (err) {
        reportError(err);
      }
    },
    [reportError]
  );

  const selectTaskRoom = (taskId: string) => {
    setActiveTaskId(taskId);
    setMainMode('task');
    setMobileSidebarOpen(false);
    if ((prStatusByTaskId[taskId]?.unaddressedCommentCount ?? 0) > 0) {
      void handleDismissPrComments(taskId);
    }
  };

  const handleTaskTabKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, current: TaskTabKey) => {
    const idx = TASK_TAB_ORDER.indexOf(current);
    if (idx === -1) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight') {
      nextIdx = (idx + 1) % TASK_TAB_ORDER.length;
    } else if (e.key === 'ArrowLeft') {
      nextIdx = (idx - 1 + TASK_TAB_ORDER.length) % TASK_TAB_ORDER.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = TASK_TAB_ORDER.length - 1;
    }
    if (nextIdx >= 0) {
      e.preventDefault();
      const nextKey = TASK_TAB_ORDER[nextIdx];
      setTaskTab(nextKey);
      tabButtonRefs.current[nextKey]?.focus();
    }
  };

  const activeTaskPrUrl =
    activeTask?.pr_url && isSafeHttpUrl(activeTask.pr_url) ? activeTask.pr_url : null;
  const activeTaskSourceUrl =
    activeTask?.source_url &&
    isSafeHttpUrl(activeTask.source_url) &&
    activeTask.source_url !== activeTask.pr_url
      ? activeTask.source_url
      : null;
  const activeTaskHasActiveWorkflow = Boolean(
    activeTask?.workflow && ACTIVE_WORKFLOW_STATUSES.has(activeTask.workflow.status)
  );
  const activeTaskSessions = activeTask?.sessions ?? [];
  const cleanedTaskDescription = useMemo(
    () => (activeTask?.description ? cleanTaskDescription(activeTask.description) : ''),
    [activeTask?.description]
  );

  const handleRefreshPrStatus = useCallback(async (taskId: string) => {
    setPrStatusLoadingTaskId(taskId);
    try {
      const snap = await refreshTaskPrStatus(taskId);
      setPrStatusByTaskId((prev) => ({ ...prev, [taskId]: snap }));
    } catch (err) {
      reportError(err);
    } finally {
      setPrStatusLoadingTaskId((cur) => (cur === taskId ? null : cur));
    }
  }, [reportError]);

  // Fetch cached PR status whenever switching to a task with a PR URL
  useEffect(() => {
    if (!activeTask?.id || !activeTaskPrUrl) return;
    const targetId = activeTask.id;
    let cancelled = false;
    void (async () => {
      try {
        const cached = await getTaskPrStatus(targetId);
        if (cancelled) return;
        if (cached) {
          setPrStatusByTaskId((prev) => ({ ...prev, [targetId]: cached }));
        } else {
          setPrStatusLoadingTaskId(targetId);
          const fresh = await refreshTaskPrStatus(targetId);
          if (!cancelled) {
            setPrStatusByTaskId((prev) => ({ ...prev, [targetId]: fresh }));
          }
        }
      } catch {
        // Silently ignore background PR status fetch errors
      } finally {
        if (!cancelled) {
          setPrStatusLoadingTaskId((cur) => (cur === targetId ? null : cur));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeTask?.id, activeTaskPrUrl]);

  const handleWakeBuilderForPr = useCallback(
    async (prompt: string) => {
      if (!activeProject || !activeTask) return;
      const builder = agents.find((a) => a.name.toLowerCase() === 'builder');
      if (!builder) {
        reportError('No @builder agent found in this project.');
        return;
      }
      try {
        await wakeAgent(builder.id, prompt, activeTask.id);
        void refreshRuns(activeProject.id);
        void refreshAgents(activeProject.id);
      } catch (err) {
        void refreshApprovals(activeProject.id);
        reportError(err);
      }
    },
    [activeProject, activeTask, agents, refreshRuns, refreshAgents, refreshApprovals, reportError]
  );

  const handleStartPrReviewWorkflow = useCallback(async () => {
    if (!activeProject || !activeTask) return;
    const prWf =
      workflows.find((w) => /address\s*pr\s*comments/i.test(w.name)) ??
      workflows.find((w) => /pr\s*review\s*(&|and)\s*fix/i.test(w.name));
    if (!prWf) {
      reportError('No "Address PR Comments" workflow found in this project.');
      return;
    }
    try {
      const wf = await attachTaskWorkflow(activeTask.id, {
        workflow_id: prWf.id,
        auto_start: true,
        initial_prompt: activeTask.pr_url
          ? `Address review comments and CI failures on PR ${activeTask.pr_url}`
          : undefined,
      });
      handleWorkflowUpdated(activeTask.id, wf);
    } catch (err) {
      reportError(err);
    }
  }, [activeProject, activeTask, workflows, handleWorkflowUpdated, reportError]);

  const selectedSavedWorkflow = useMemo(
    () => workflows.find((w) => w.id === selectedWorkflowId) ?? null,
    [workflows, selectedWorkflowId]
  );

  const selectedSavedWorkflowMissingAgents = useMemo(() => {
    if (!selectedSavedWorkflow) return [];
    return findMissingWorkflowAgents(selectedSavedWorkflow.steps, agents);
  }, [selectedSavedWorkflow, agents]);

  const customWorkflowValidStepCount = useMemo(
    () => customWfSteps.filter((s) => s.agent.trim().length > 0).length,
    [customWfSteps]
  );

  const canSubmitNewTask =
    Boolean(taskTitle.trim()) &&
    !creatingTask &&
    (taskWorkflowMode === 'none' ||
      (taskWorkflowMode === 'saved' && Boolean(selectedSavedWorkflow)) ||
      (taskWorkflowMode === 'custom' &&
        customWorkflowValidStepCount > 0 &&
        (!customWfSaveAsTemplate || Boolean(customWfName.trim()))));

  return (
    <div className={`app-shell${mobileSidebarOpen ? ' mobile-sidebar-open' : ''}`}>
      {mobileSidebarOpen && (
        <div
          className="mobile-sidebar-backdrop"
          aria-hidden="true"
          onClick={() => setMobileSidebarOpen(false)}
        />
      )}
      <aside className={`sidebar${mobileSidebarOpen ? ' is-open' : ''}`}>
        <div className="brand-header">
          <div className="brand-mark">
            <span className="brand-icon" aria-hidden="true">
              <OwlMark size={ICON_SIZE.lg} />
            </span>
            <div>
              <div className="brand-title">Owlery</div>
              <div className="brand-subtitle">Multi-agent control room</div>
            </div>
          </div>
          <div className="brand-header-actions">
            <button
              type="button"
              className={`notif-bell-btn${unreadNotificationCount > 0 ? ' has-unread' : ''}`}
              onClick={() => setShowNotificationCenter((prev) => !prev)}
              title="Notifications"
              aria-label={
                unreadNotificationCount > 0
                  ? `Notifications (${unreadNotificationCount} unread)`
                  : 'Notifications'
              }
              aria-expanded={showNotificationCenter}
            >
              <Bell size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              {unreadNotificationCount > 0 && (
                <span className="notif-bell-badge" aria-hidden="true">
                  {unreadNotificationCount > 99 ? '99+' : unreadNotificationCount}
                </span>
              )}
            </button>
            <button
              type="button"
              className="sidebar-quick-open-btn"
              onClick={openQuickSwitcher}
              title="Quick switcher (Cmd/Ctrl+K)"
              aria-label="Open quick switcher"
            >
              <Search size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              <span>⌘K</span>
            </button>
            <button
              type="button"
              className="btn-icon mobile-sidebar-close-btn"
              aria-label="Close navigation menu"
              onClick={() => setMobileSidebarOpen(false)}
            >
              <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
            </button>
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
                        onClick={() => {
                          setActiveProjectId(project.id);
                          setMobileSidebarOpen(false);
                        }}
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
                        onClick={() => setPendingDeleteProject(project)}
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
              {/* Pinned Project Board button */}
              <div className="sidebar-section">
                <div className="sidebar-nav-list">
                  <button
                    type="button"
                    className={`sidebar-nav-item${mainMode === 'board' ? ' active' : ''}`}
                    onClick={() => {
                      setMainMode('board');
                      setMobileSidebarOpen(false);
                    }}
                  >
                    <LayoutGrid size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    <span>Project Board</span>
                    <span className="tab-count push-right">{openTasks.length}</span>
                  </button>
                </div>
              </div>

              {/* Task Rooms section */}
              <div className="sidebar-section">
                <div className="sidebar-section-header">
                  <span className="sidebar-label">Task Rooms</span>
                  <div className="sidebar-section-actions">
                    <button
                      type="button"
                      className="btn btn-sm"
                      title="Import GitHub Issue or Pull Request"
                      onClick={() => setShowGitHubImport(true)}
                    >
                      <Download size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      GitHub
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={openNewTaskModal}
                    >
                      <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      New Task
                    </button>
                  </div>
                </div>

                <div className="sidebar-task-list">
                  {openTasks.length === 0 ? (
                    <div className="sidebar-empty">No open tasks.</div>
                  ) : (
                    openTasks.map((task) => {
                      const isSelected = mainMode === 'task' && activeTaskId === task.id;
                      const isRunning = activeRunsByTaskId.has(task.id);
                      const pendingCount = pendingApprovalsByTaskId.get(task.id) ?? 0;
                      const wfDot = task.workflow ? workflowDotColor(task.workflow.status) : null;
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
                          {wfDot && task.workflow && (
                            <span
                              className="sidebar-task-wf-dot"
                              title={`Workflow: ${task.workflow.name} (${workflowStatusLabel(
                                task.workflow.status
                              )})`}
                              aria-label={`Workflow ${workflowStatusLabel(task.workflow.status)}`}
                              style={{ background: wfDot }}
                            />
                          )}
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
                    onClick={() => {
                      setMainMode('agents');
                      setMobileSidebarOpen(false);
                    }}
                  >
                    <Bot size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    <span>Agents</span>
                    <span className="tab-count push-right">{agents.length}</span>
                    {runningAgentsCount > 0 && <span className="tab-live-dot" title="Agent running" />}
                  </button>
                  <button
                    type="button"
                    className={`sidebar-nav-item${mainMode === 'workflows' ? ' active' : ''}`}
                    onClick={() => {
                      setMainMode('workflows');
                      setMobileSidebarOpen(false);
                    }}
                  >
                    <WorkflowIcon size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    <span>Workflows</span>
                    <span className="tab-count push-right">{workflows.length}</span>
                  </button>
                  <button
                    type="button"
                    className={`sidebar-nav-item${mainMode === 'memory' ? ' active' : ''}`}
                    onClick={() => {
                      setMainMode('memory');
                      setMobileSidebarOpen(false);
                    }}
                  >
                    <Brain size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    <span>Memory</span>
                    <span className="tab-count push-right">{memories.length}</span>
                  </button>
                  <button
                    type="button"
                    className={`sidebar-nav-item${mainMode === 'settings' ? ' active' : ''}`}
                    onClick={() => {
                      setMainMode('settings');
                      setMobileSidebarOpen(false);
                    }}
                  >
                    <Settings size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    <span>Settings</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </div>

        <div className="sidebar-footer">
          <button
            type="button"
            className="status-row status-row-btn"
            onClick={() => setShowProfileModal(true)}
            title={
              userProfile?.configured && userProfile.handle
                ? `Signed in as @${userProfile.handle}`
                : 'Set up your profile and relay connection'
            }
          >
            <span className="status-row-label">
              <User size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              Profile
            </span>
            <span className="status-row-trailing">
              <span
                className={`status-indicator status-row-profile-indicator ${
                  userProfile?.configured && userProfile.handle ? 'ok' : 'muted'
                }`}
              >
                <span className="dot" />
                <span className="status-row-profile-handle">
                  {userProfile?.configured && userProfile.handle
                    ? `@${userProfile.handle}`
                    : 'Set up'}
                </span>
              </span>
              <ChevronRight
                size={ICON_SIZE.xs}
                strokeWidth={ICON_STROKE}
                className="status-row-chevron"
                aria-hidden="true"
              />
            </span>
          </button>

          <button
            type="button"
            className="status-row status-row-btn"
            onClick={handleForceSseReconnect}
            title="Click to reconnect SSE stream and refresh active data"
          >
            <span className="status-row-label">
              <Radio size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              SSE Stream
            </span>
            <span className="status-row-trailing">
              <span className={`status-indicator ${sseConnected ? 'ok' : 'bad'}`}>
                <span className={`dot${sseConnected ? ' pulse' : ''}`} />
                {sseConnected ? 'Live' : 'Disconnected'}
              </span>
              <ChevronRight
                size={ICON_SIZE.xs}
                strokeWidth={ICON_STROKE}
                className="status-row-chevron"
                aria-hidden="true"
              />
            </span>
          </button>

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
            <span className="status-row-trailing">
              <span
                className={`status-indicator ${
                  health === null ? 'warn' : health.bobAvailable ? 'ok' : 'bad'
                }`}
              >
                <span className="dot" />
                {health === null ? 'Checking...' : health.bobAvailable ? 'Available' : 'Missing'}
              </span>
              <ChevronRight
                size={ICON_SIZE.xs}
                strokeWidth={ICON_STROKE}
                className="status-row-chevron"
                aria-hidden="true"
              />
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
            <span className="status-row-trailing">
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
              <ChevronRight
                size={ICON_SIZE.xs}
                strokeWidth={ICON_STROKE}
                className="status-row-chevron"
                aria-hidden="true"
              />
            </span>
          </button>

          <button
            type="button"
            className="status-row status-row-btn"
            onClick={cycleThemeMode}
            title={`Theme: ${themeMode} (click to cycle System / Dark / Light)`}
            aria-label={`Theme: ${themeMode}. Click to switch theme`}
          >
            <span className="status-row-label">
              {themeMode === 'dark' ? (
                <Moon size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              ) : themeMode === 'light' ? (
                <Sun size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              ) : (
                <Monitor size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              )}
              Theme
            </span>
            <span className="status-row-trailing">
              <span className="status-indicator muted theme-indicator">
                {themeMode === 'system' ? 'System' : themeMode === 'dark' ? 'Dark' : 'Light'}
              </span>
              <ChevronRight
                size={ICON_SIZE.xs}
                strokeWidth={ICON_STROKE}
                className="status-row-chevron"
                aria-hidden="true"
              />
            </span>
          </button>
        </div>
      </aside>

      <main className="main-pane">
        <div className="mobile-top-bar">
          <button
            type="button"
            className="btn-icon mobile-menu-btn"
            aria-label="Open navigation menu"
            aria-expanded={mobileSidebarOpen}
            onClick={() => setMobileSidebarOpen(true)}
          >
            <Menu size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
          </button>
          <span className="mobile-top-title">
            {mainMode === 'board' && activeProject
              ? `${activeProject.name} · Board`
              : activeTask && mainMode === 'task'
                ? activeTask.title
                : activeProject
                  ? activeProject.name
                  : 'Owlery'}
          </span>
          <button
            type="button"
            className={`notif-bell-btn${unreadNotificationCount > 0 ? ' has-unread' : ''}`}
            onClick={() => setShowNotificationCenter((prev) => !prev)}
            title="Notifications"
            aria-label={
              unreadNotificationCount > 0
                ? `Notifications (${unreadNotificationCount} unread)`
                : 'Notifications'
            }
            aria-expanded={showNotificationCenter}
          >
            <Bell size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            {unreadNotificationCount > 0 && (
              <span className="notif-bell-badge" aria-hidden="true">
                {unreadNotificationCount > 99 ? '99+' : unreadNotificationCount}
              </span>
            )}
          </button>
        </div>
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
        ) : mainMode === 'board' ? (
          <ProjectBoard
            project={activeProject}
            tasks={tasks}
            agents={agents}
            workflows={workflows}
            approvals={approvals}
            runs={runs}
            runActivityByRunId={runActivityByRunId}
            prStatusByTaskId={prStatusByTaskId}
            queue={githubQueue}
            queueLoading={githubQueueLoading}
            onRefreshQueue={() => void refreshGitHubQueueData(activeProject.id, true)}
            onOpenTask={selectTaskRoom}
            onTaskCreated={(task, wf) => {
              setTasks((prev) => [task, ...prev.filter((t) => t.id !== task.id)]);
              setActiveTaskId(task.id);
              setMainMode('task');
              setTaskTab('chat');
              if (wf) {
                void refreshTaskWorkflowHistory(task.id);
              }
            }}
            onReopenTask={handleReopenTaskFromBoard}
            onDismissPrComments={handleDismissPrComments}
            onAddressPrComments={handleAddressPrComments}
            onOpenNewTaskModal={openNewTaskModal}
            onError={reportError}
          />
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
              <Suspense fallback={<ViewLoadingFallback />}>
                <Agents
                  projectId={activeProject.id}
                  agents={agents}
                  tasks={tasks}
                  activeTaskId={activeTaskId}
                  onRefresh={() => {
                    void refreshAgents(activeProject.id);
                    void refreshRuns(activeProject.id);
                    void refreshApprovals(activeProject.id);
                  }}
                  onError={reportError}
                />
              </Suspense>
            </div>
          </>
        ) : mainMode === 'workflows' ? (
          <>
            <header className="project-header">
              <div className="project-header-top">
                <div>
                  <div className="header-breadcrumb">{activeProject.name}</div>
                  <div className="project-title-row">
                    <h1 className="project-title">Workflows</h1>
                    <span className="project-path" title={activeProject.path}>
                      {activeProject.path}
                    </span>
                  </div>
                  <p className="project-desc">
                    Reusable multi-agent pipelines shared across task rooms in this project.
                  </p>
                </div>
              </div>
            </header>
            <div className="view-container">
              <Suspense fallback={<ViewLoadingFallback />}>
                <Workflows
                  projectId={activeProject.id}
                  workflows={workflows}
                  agents={agents}
                  onRefresh={() => void refreshWorkflows(activeProject.id)}
                  onError={reportError}
                />
              </Suspense>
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
              <Suspense fallback={<ViewLoadingFallback />}>
                <MemoryView
                  projectId={activeProject.id}
                  memories={memories}
                  agents={agents}
                  onRefresh={() => void refreshMemories(activeProject.id)}
                  onError={reportError}
                />
              </Suspense>
            </div>
          </>
        ) : mainMode === 'settings' ? (
          <>
            <header className="project-header">
              <div className="project-header-top">
                <div>
                  <div className="header-breadcrumb">{activeProject.name}</div>
                  <div className="project-title-row">
                    <h1 className="project-title">Settings</h1>
                    <span className="project-path" title={activeProject.path}>
                      {activeProject.path}
                    </span>
                  </div>
                  <p className="project-desc">
                    Configure project details and GitHub issue import settings.
                  </p>
                </div>
              </div>
            </header>
            <div className="view-container">
              <Suspense fallback={<ViewLoadingFallback />}>
                <ProjectSettings
                  project={activeProject}
                  onProjectUpdated={(updated) => {
                    setProjects((prev) => upsertById(prev, updated));
                  }}
                  onProjectReset={() => {
                    setActiveTaskId(null);
                    setTaskMemories([]);
                    setWorkflowHistory([]);
                    setRunActivityByRunId({});
                    setActivityLogByRunId({});
                    setStreamingTextByRunId({});
                    setPrStatusByTaskId({});
                    void refreshActiveProjectData(activeProject.id);
                  }}
                  onProjectDeleted={() => {
                    void refreshProjects();
                  }}
                  onError={reportError}
                />
              </Suspense>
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
                    {editingTaskTitle ? (
                      <form
                        className="task-title-edit-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleSaveRenameTask();
                        }}
                      >
                        <input
                          ref={taskTitleInputRef}
                          type="text"
                          className="input task-title-input"
                          aria-label="Rename task"
                          value={draftTaskTitle}
                          disabled={savingTaskTitle}
                          onChange={(e) => setDraftTaskTitle(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.preventDefault();
                              e.stopPropagation();
                              handleCancelRenameTask();
                            }
                          }}
                        />
                        <button
                          type="submit"
                          className="btn-icon"
                          title="Save title"
                          aria-label="Save title"
                          disabled={savingTaskTitle || !draftTaskTitle.trim()}
                        >
                          {savingTaskTitle ? (
                            <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                          ) : (
                            <Check size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                          )}
                        </button>
                        <button
                          type="button"
                          className="btn-icon"
                          title="Cancel rename"
                          aria-label="Cancel rename"
                          disabled={savingTaskTitle}
                          onClick={handleCancelRenameTask}
                        >
                          <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        </button>
                      </form>
                    ) : (
                      <div className="task-title-display">
                        <h1
                          className="project-title task-title-clickable"
                          title="Click to rename task"
                          onClick={handleStartRenameTask}
                        >
                          {activeTask.title}
                        </h1>
                        <button
                          type="button"
                          className="btn-icon task-title-edit-btn"
                          title="Rename task"
                          aria-label="Rename task"
                          onClick={handleStartRenameTask}
                        >
                          <Pencil size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        </button>
                      </div>
                    )}
                    <button
                      type="button"
                      className={`task-header-details-btn${showHeaderDetails ? ' is-open' : ''}`}
                      aria-expanded={showHeaderDetails}
                      aria-controls="task-header-drawer"
                      title={showHeaderDetails ? 'Hide task details' : 'Show task details'}
                      onClick={() => setShowHeaderDetails((prev) => !prev)}
                    >
                      <span>Details</span>
                      <ChevronDown
                        size={ICON_SIZE.sm}
                        strokeWidth={ICON_STROKE}
                        className="task-header-details-chevron"
                      />
                    </button>
                  </div>
                </div>

                <div className="task-room-actions">
                  {activeTask.status === 'open' ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={handleToggleOffboardPanel}
                      disabled={completingTask || deletingTask}
                    >
                      <CheckCircle2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                      Complete & Offboard
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handleReopenActiveTask()}
                      disabled={reopeningTask || deletingTask}
                    >
                      {reopeningTask ? (
                        <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                      ) : (
                        <RotateCcw size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                      )}
                      {reopeningTask ? 'Reopening...' : 'Reopen'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-icon danger"
                    title="Delete task"
                    aria-label="Delete task"
                    onClick={() => setPendingDeleteTask(activeTask)}
                    disabled={deletingTask}
                  >
                    <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  </button>
                </div>
              </div>

              <div className="task-header-summary-row">
                <span
                  className={`badge badge-status ${
                    activeTask.status === 'done' ? 'badge-completed' : 'badge-info'
                  }`}
                >
                  <span className="dot" />
                  {activeTask.status}
                </span>
                {activeTaskPrUrl && (
                  <PrStatusBar
                    task={activeTask}
                    status={prStatusByTaskId[activeTask.id] ?? null}
                    loading={prStatusLoadingTaskId === activeTask.id}
                    agents={agents}
                    workflows={workflows}
                    hasActiveWorkflow={activeTaskHasActiveWorkflow}
                    onRefresh={() => void handleRefreshPrStatus(activeTask.id)}
                    onWakeBuilder={handleWakeBuilderForPr}
                    onStartPrReviewWorkflow={handleStartPrReviewWorkflow}
                  />
                )}
                {(() => {
                  const taskMaxCost =
                    activeTask.max_cost_usd === undefined ? 20 : activeTask.max_cost_usd;
                  const isUnlimited = taskMaxCost === null;
                  const isAtLimit = !isUnlimited && activeTaskCostUsd >= taskMaxCost;
                  return (
                    <div className="git-changes-wrap" ref={budgetPopoverRef}>
                      <button
                        type="button"
                        className={`task-pill cost task-budget-btn${showBudgetPopover ? ' active' : ''}${isUnlimited ? ' unlimited' : ''}${isAtLimit ? ' at-limit' : ''}`}
                        aria-expanded={showBudgetPopover}
                        title={
                          isUnlimited
                            ? 'Task budget is unlimited (click to configure ceiling)'
                            : `Task spend ${activeTaskCostUsd.toFixed(2)} of ${taskMaxCost.toFixed(2)} Bobcoins ceiling (click to configure)`
                        }
                        onClick={handleToggleBudgetPopover}
                      >
                        <BobcoinIcon size={ICON_SIZE.xs} />
                        {activeTaskCostUsd.toFixed(2)} /{' '}
                        {isUnlimited ? '∞' : taskMaxCost.toFixed(2)}
                      </button>
                      {showBudgetPopover && (
                        <div
                          className="git-changes-popover budget-popover"
                          role="dialog"
                          aria-label="Task budget ceiling"
                        >
                          <div className="git-changes-header">
                            <span className="git-changes-title">Task Budget Ceiling</span>
                            <button
                              type="button"
                              className="btn-icon"
                              title="Close"
                              aria-label="Close task budget ceiling"
                              disabled={savingBudget}
                              onClick={() => setShowBudgetPopover(false)}
                            >
                              <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                            </button>
                          </div>
                          <div className="git-changes-body budget-popover-body">
                            <div className="budget-popover-stats">
                              <span>
                                Spent:{' '}
                                <strong className="bobcoin-amount">
                                  <BobcoinIcon size={ICON_SIZE.xs} />
                                  {activeTaskCostUsd.toFixed(2)}
                                </strong>
                              </span>
                              <span>
                                Wakes:{' '}
                                <strong>
                                  {activeTask.consecutive_wakes ?? 0} /{' '}
                                  {activeTask.max_consecutive_wakes ?? 12}
                                </strong>
                              </span>
                            </div>
                            {activeTask.status === 'done' ? (
                              <div className="field-hint">
                                Ceiling:{' '}
                                {isUnlimited ? (
                                  'Unlimited'
                                ) : (
                                  <span className="bobcoin-amount">
                                    <BobcoinIcon size={ICON_SIZE.xs} />
                                    {taskMaxCost.toFixed(2)}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <>
                                <label className="checkbox-row budget-unlimited-toggle">
                                  <input
                                    type="checkbox"
                                    checked={draftBudgetUnlimited}
                                    disabled={savingBudget}
                                    onChange={(e) => setDraftBudgetUnlimited(e.target.checked)}
                                  />
                                  <span>Unlimited budget</span>
                                </label>
                                {!draftBudgetUnlimited && (
                                  <div className="field">
                                    <label
                                      className="field-label"
                                      htmlFor="task-budget-ceiling-input"
                                    >
                                      Max cost (Bobcoins)
                                    </label>
                                    <input
                                      id="task-budget-ceiling-input"
                                      type="number"
                                      min="0.01"
                                      step="1"
                                      className="input input-mono"
                                      value={draftBudgetMax}
                                      disabled={savingBudget}
                                      onChange={(e) => setDraftBudgetMax(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter') {
                                          e.preventDefault();
                                          void handleSaveBudget();
                                        }
                                      }}
                                    />
                                  </div>
                                )}
                                <div className="scope-popover-footer">
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-ghost"
                                    disabled={savingBudget}
                                    onClick={() => setShowBudgetPopover(false)}
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-primary"
                                    disabled={savingBudget}
                                    onClick={() => void handleSaveBudget()}
                                  >
                                    {savingBudget ? (
                                      <Loader2
                                        size={ICON_SIZE.xs}
                                        strokeWidth={ICON_STROKE}
                                        className="spin"
                                      />
                                    ) : (
                                      <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                                    )}
                                    {savingBudget ? 'Saving...' : 'Save'}
                                  </button>
                                </div>
                              </>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}
                {activeTask.workflow &&
                  (() => {
                    const wf = activeTask.workflow;
                    const wfDot = workflowDotColor(wf.status);
                    const totalSteps = wf.steps.length;
                    const currentStepNum =
                      wf.status === 'completed' || wf.status === 'cancelled'
                        ? totalSteps
                        : Math.min(wf.current_step_index + 1, totalSteps);
                    const stepSuffix = totalSteps > 0 ? ` · ${currentStepNum}/${totalSteps}` : '';
                    return (
                      <button
                        type="button"
                        className={`task-pill task-header-wf-pill status-${wf.status}${taskTab === 'workflows' ? ' active' : ''}`}
                        aria-pressed={taskTab === 'workflows'}
                        title={`Workflow: ${wf.name} (${workflowStatusLabel(wf.status)}${stepSuffix}) — click to open Workflows tab`}
                        onClick={() => setTaskTab('workflows')}
                      >
                        {wf.status === 'running' ? (
                          <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                        ) : (
                          <WorkflowIcon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        )}
                        {wfDot && wf.status !== 'running' && (
                          <span
                            className="task-header-wf-dot"
                            style={{ background: wfDot }}
                            aria-hidden="true"
                          />
                        )}
                        <span className="task-header-wf-name">{wf.name}</span>
                        <span className="task-header-wf-meta">
                          {workflowStatusLabel(wf.status)}
                          {stepSuffix}
                        </span>
                      </button>
                    );
                  })()}
              </div>

              {showHeaderDetails && (
                <div id="task-header-drawer" className="task-header-drawer">
                  <div className="task-room-meta-row">
                    {activeTask.branch_name && (
                      <span className="task-pill" title={`Git branch: ${activeTask.branch_name}`}>
                        <GitBranch size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        {activeTask.branch_name}
                      </span>
                    )}
                    {activeTask.worktree_path && (
                      <button
                        type="button"
                        className={`task-pill worktree copyable${copiedWorktreePath ? ' copied' : ''}`}
                        title={
                          copiedWorktreePath
                            ? 'Copied worktree path!'
                            : `Click to copy worktree path: ${activeTask.worktree_path}`
                        }
                        onClick={() => void handleCopyWorktreePath(activeTask.worktree_path!)}
                      >
                        <FolderGit2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        <span className="task-pill-truncate">
                          {copiedWorktreePath ? 'Copied path' : activeTask.worktree_path}
                        </span>
                        {copiedWorktreePath ? (
                          <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        ) : (
                          <Copy size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        )}
                      </button>
                    )}
                    <div className="git-changes-wrap" ref={gitChangesRef}>
                      <button
                        type="button"
                        className={`task-pill git-changes-btn${showGitChanges ? ' active' : ''}`}
                        aria-expanded={showGitChanges}
                        title="View git changes for this task"
                        onClick={handleToggleGitChanges}
                      >
                        <GitCompare size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        Changes
                      </button>
                      {showGitChanges && (
                        <div className="git-changes-popover" role="dialog" aria-label="Git changes">
                          <div className="git-changes-header">
                            <span className="git-changes-title">
                              <GitBranch size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                              {gitStatus?.branch ?? activeTask.branch_name ?? 'Git changes'}
                            </span>
                            <div className="git-changes-header-actions">
                              <button
                                type="button"
                                className="btn-icon"
                                title="Refresh git status"
                                aria-label="Refresh git status"
                                disabled={gitStatusLoading}
                                onClick={() => void loadGitStatus(activeTask.id)}
                              >
                                <RefreshCw
                                  size={ICON_SIZE.xs}
                                  strokeWidth={ICON_STROKE}
                                  className={gitStatusLoading ? 'spin' : ''}
                                />
                              </button>
                              <button
                                type="button"
                                className="btn-icon"
                                title="Close"
                                aria-label="Close git changes"
                                onClick={() => setShowGitChanges(false)}
                              >
                                <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                              </button>
                            </div>
                          </div>
                          <div className="git-changes-body">
                            {gitStatusLoading && !gitStatus ? (
                              <div className="git-changes-empty">
                                <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                                Loading git status...
                              </div>
                            ) : gitStatusError ? (
                              <div className="git-changes-error" role="alert">
                                <AlertCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                                <span>{gitStatusError}</span>
                              </div>
                            ) : !gitStatus || !gitStatus.isGitRepo ? (
                              <div className="git-changes-empty">Not a git repository.</div>
                            ) : gitStatus.changedFiles.length === 0 &&
                              !gitStatus.diffStat.trim() ? (
                              <div className="git-changes-empty">
                                Working tree clean — no uncommitted changes.
                              </div>
                            ) : (
                              <>
                                {gitStatus.changedFiles.length > 0 && (
                                  <ul className="git-changes-list">
                                    {gitStatus.changedFiles.map((file, idx) => (
                                      <li
                                        key={`${file.status}:${file.path}:${idx}`}
                                        className="git-changes-file"
                                      >
                                        <span
                                          className={`git-file-status ${gitStatusClass(file.status)}`}
                                        >
                                          {file.status}
                                        </span>
                                        <span className="git-file-path" title={file.path}>
                                          {file.path}
                                        </span>
                                      </li>
                                    ))}
                                  </ul>
                                )}
                                {gitStatus.diffStat.trim() && (
                                  <pre className="git-changes-stat">{gitStatus.diffStat}</pre>
                                )}
                              </>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                    {(activeTaskSessions.length > 0 ||
                      Boolean(activeTask.orchestrator_session_id)) && (
                      <div className="git-changes-wrap" ref={sessionsPopoverRef}>
                        <button
                          type="button"
                          className={`task-pill git-changes-btn${showSessionsPopover ? ' active' : ''}`}
                          aria-expanded={showSessionsPopover}
                          title="View or reset attached Bob sessions"
                          onClick={handleToggleSessionsPopover}
                        >
                          <Radio size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          Sessions (
                          {activeTaskSessions.length +
                            (activeTask.orchestrator_session_id ? 1 : 0)}
                          )
                          <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        </button>
                        {showSessionsPopover && (
                          <div
                            className="git-changes-popover sessions-popover"
                            role="dialog"
                            aria-label="Attached sessions"
                          >
                            <div className="git-changes-header">
                              <span className="git-changes-title">
                                <Radio size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                                Attached Sessions (
                                {activeTaskSessions.length +
                                  (activeTask.orchestrator_session_id ? 1 : 0)}
                                )
                              </span>
                              <button
                                type="button"
                                className="btn-icon"
                                title="Close"
                                aria-label="Close attached sessions"
                                onClick={() => setShowSessionsPopover(false)}
                              >
                                <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                              </button>
                            </div>
                            <div className="git-changes-body">
                              <div className="sessions-popover-list">
                                {activeTask.orchestrator_session_id && (
                                  <span
                                    className="task-session-pill task-session-orchestrator"
                                    title={activeTask.orchestrator_session_id}
                                  >
                                    orchestrator
                                    <button
                                      type="button"
                                      className="task-session-reset"
                                      title="Reset the Task Orchestrator session on this task"
                                      aria-label="Reset session for orchestrator"
                                      disabled={resettingOrchestratorSession}
                                      onClick={() =>
                                        void handleResetOrchestratorSession(activeTask.id)
                                      }
                                    >
                                      {resettingOrchestratorSession ? (
                                        <Loader2
                                          size={ICON_SIZE.xs}
                                          strokeWidth={ICON_STROKE}
                                          className="spin"
                                        />
                                      ) : (
                                        <RotateCcw
                                          size={ICON_SIZE.xs}
                                          strokeWidth={ICON_STROKE}
                                        />
                                      )}
                                    </button>
                                  </span>
                                )}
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
                                        onClick={() =>
                                          void handleResetTaskSession(
                                            activeTask.id,
                                            session.agent_id
                                          )
                                        }
                                      >
                                        {resetting ? (
                                          <Loader2
                                            size={ICON_SIZE.xs}
                                            strokeWidth={ICON_STROKE}
                                            className="spin"
                                          />
                                        ) : (
                                          <RotateCcw
                                            size={ICON_SIZE.xs}
                                            strokeWidth={ICON_STROKE}
                                          />
                                        )}
                                      </button>
                                    </span>
                                  );
                                })}
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                    <div className="git-changes-wrap" ref={scopePopoverRef}>
                      <button
                        type="button"
                        className={`task-pill git-changes-btn${showScopePopover ? ' active' : ''}`}
                        aria-expanded={showScopePopover}
                        title={
                          activeTask.scope?.trim()
                            ? 'View or edit task scope'
                            : 'Add task scope'
                        }
                        onClick={handleToggleScopePopover}
                      >
                        <FileText size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        Scope
                        {activeTask.scope?.trim() && (
                          <span className="scope-dot" aria-label="Scope defined" />
                        )}
                      </button>
                      {showScopePopover && (
                        <div
                          className="git-changes-popover scope-popover"
                          role="dialog"
                          aria-label="Task scope"
                        >
                          <div className="git-changes-header">
                            <span className="git-changes-title">
                              <FileText size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                              Task Scope
                            </span>
                            <button
                              type="button"
                              className="btn-icon"
                              title="Close"
                              aria-label="Close task scope"
                              disabled={savingScope}
                              onClick={() => setShowScopePopover(false)}
                            >
                              <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                            </button>
                          </div>
                          <div className="git-changes-body">
                            {activeTask.status === 'done' ? (
                              activeTask.scope?.trim() ? (
                                <pre className="scope-popover-readonly">{activeTask.scope}</pre>
                              ) : (
                                <div className="git-changes-empty">No scope set for this task.</div>
                              )
                            ) : (
                              <>
                                <textarea
                                  className="textarea scope-popover-textarea"
                                  aria-label="Task scope"
                                  placeholder="Goals, constraints, files in scope, or acceptance criteria (Markdown)..."
                                  value={draftScope}
                                  disabled={savingScope}
                                  onChange={(e) => setDraftScope(e.target.value)}
                                  onKeyDown={(e) => {
                                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                                      e.preventDefault();
                                      void handleSaveScope();
                                    }
                                  }}
                                  autoFocus
                                />
                                <div className="scope-popover-footer">
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-ghost"
                                    disabled={savingScope}
                                    onClick={() => setShowScopePopover(false)}
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-primary"
                                    disabled={savingScope}
                                    onClick={() => void handleSaveScope()}
                                  >
                                    {savingScope ? (
                                      <Loader2
                                        size={ICON_SIZE.xs}
                                        strokeWidth={ICON_STROKE}
                                        className="spin"
                                      />
                                    ) : (
                                      <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                                    )}
                                    {savingScope ? 'Saving...' : 'Save'}
                                  </button>
                                </div>
                              </>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                    {activeTask.status === 'open' && !activeTask.workflow && (
                      <button
                        type="button"
                        className="task-pill git-changes-btn"
                        title="Open Workflows tab to attach a workflow"
                        onClick={() => {
                          setTaskTab('workflows');
                          setWorkflowAttachRequestSeq((n) => n + 1);
                        }}
                      >
                        <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        Workflow
                      </button>
                    )}
                    {activeTaskSourceUrl && (
                      <a
                        className="task-pill source-link"
                        href={activeTaskSourceUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={activeTaskSourceUrl}
                      >
                        <CircleDot size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        {formatSourceIssueLabel(activeTaskSourceUrl)}
                        <ExternalLink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      </a>
                    )}
                  </div>
                  {cleanedTaskDescription && (
                    <p className="project-desc task-header-description">{cleanedTaskDescription}</p>
                  )}
                  <WorkflowStepper
                    task={activeTask}
                    agents={agents}
                    workflows={workflows}
                    workflowHistory={workflowHistory}
                    showAttachPanel={showAttachWorkflowPanel}
                    onOpenAttachPanel={() => {
                      setShowHeaderDetails(true);
                      setShowAttachWorkflowPanel(true);
                    }}
                    onCloseAttachPanel={() => setShowAttachWorkflowPanel(false)}
                    onTaskUpdated={handleTaskUpdated}
                    onWorkflowUpdated={(wf) => handleWorkflowUpdated(activeTask.id, wf)}
                    onRefresh={() => {
                      void refreshTasks(activeProject.id);
                      void refreshWorkflows(activeProject.id);
                      void refreshApprovals(activeProject.id);
                      void refreshRuns(activeProject.id);
                      void refreshTaskWorkflowHistory(activeTask.id);
                    }}
                    onError={reportError}
                  />
                </div>
              )}

              {showOffboardPanel && activeTask.status === 'open' && (
                <div className="offboard-panel header-offboard">
                  <div className="offboard-note">
                    Completing this task retires all attached Bob sessions and removes the local git
                    worktree while keeping the branch and Draft PR intact.
                  </div>
                  {activeTask.worktree_path &&
                    gitStatus &&
                    ((gitStatus.changedFiles?.length ?? 0) > 0 ||
                      (gitStatus.unpushedCommits ?? 0) > 0) && (
                      <div className="gh-import-notice" role="alert">
                        <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        <span>
                          <strong>Warning:</strong>{' '}
                          {[
                            (gitStatus.changedFiles?.length ?? 0) > 0
                              ? `${gitStatus.changedFiles.length} uncommitted file${
                                  gitStatus.changedFiles.length === 1 ? '' : 's'
                                }`
                              : '',
                            (gitStatus.unpushedCommits ?? 0) > 0
                              ? `${gitStatus.unpushedCommits} unpushed commit${
                                  gitStatus.unpushedCommits === 1 ? '' : 's'
                                }`
                              : '',
                          ]
                            .filter(Boolean)
                            .join(' and ')}{' '}
                          will be removed with the local worktree.
                        </span>
                      </div>
                    )}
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

              <div className="tabs-bar" role="tablist" aria-label="Task room sections">
                <button
                  ref={(el) => {
                    tabButtonRefs.current.chat = el;
                  }}
                  id="task-tab-chat"
                  type="button"
                  role="tab"
                  aria-selected={taskTab === 'chat'}
                  aria-controls="task-tabpanel"
                  tabIndex={taskTab === 'chat' ? 0 : -1}
                  className={`tab-btn${taskTab === 'chat' ? ' active' : ''}`}
                  onClick={() => setTaskTab('chat')}
                  onKeyDown={(e) => handleTaskTabKeyDown(e, 'chat')}
                >
                  <MessageSquare size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  Chat
                  <span className="tab-count">{taskChatMessages.length}</span>
                </button>
                <button
                  ref={(el) => {
                    tabButtonRefs.current['agent-chat'] = el;
                  }}
                  id="task-tab-agent-chat"
                  type="button"
                  role="tab"
                  aria-selected={taskTab === 'agent-chat'}
                  aria-controls="task-tabpanel"
                  tabIndex={taskTab === 'agent-chat' ? 0 : -1}
                  className={`tab-btn${taskTab === 'agent-chat' ? ' active' : ''}`}
                  onClick={() => setTaskTab('agent-chat')}
                  onKeyDown={(e) => handleTaskTabKeyDown(e, 'agent-chat')}
                >
                  <MessagesSquare size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  Agent Chat
                  <span className="tab-count">{taskAgentMessages.length}</span>
                </button>
                <button
                  ref={(el) => {
                    tabButtonRefs.current['task-memory'] = el;
                  }}
                  id="task-tab-task-memory"
                  type="button"
                  role="tab"
                  aria-selected={taskTab === 'task-memory'}
                  aria-controls="task-tabpanel"
                  tabIndex={taskTab === 'task-memory' ? 0 : -1}
                  className={`tab-btn${taskTab === 'task-memory' ? ' active' : ''}`}
                  onClick={() => setTaskTab('task-memory')}
                  onKeyDown={(e) => handleTaskTabKeyDown(e, 'task-memory')}
                >
                  <BookOpen size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  Task Memory
                  <span className="tab-count">{taskMemories.length}</span>
                </button>
                <button
                  ref={(el) => {
                    tabButtonRefs.current.workflows = el;
                  }}
                  id="task-tab-workflows"
                  type="button"
                  role="tab"
                  aria-selected={taskTab === 'workflows'}
                  aria-controls="task-tabpanel"
                  tabIndex={taskTab === 'workflows' ? 0 : -1}
                  className={`tab-btn${taskTab === 'workflows' ? ' active' : ''}`}
                  onClick={() => setTaskTab('workflows')}
                  onKeyDown={(e) => handleTaskTabKeyDown(e, 'workflows')}
                >
                  <WorkflowIcon size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  Workflows
                  <span className="tab-count">
                    {workflowHistory.length || (activeTask.workflow ? 1 : 0)}
                  </span>
                  {activeTaskHasActiveWorkflow && (
                    <span className="tab-live-dot" title="Active workflow" />
                  )}
                </button>
                <button
                  ref={(el) => {
                    tabButtonRefs.current.artifacts = el;
                  }}
                  id="task-tab-artifacts"
                  type="button"
                  role="tab"
                  aria-selected={taskTab === 'artifacts'}
                  aria-controls="task-tabpanel"
                  tabIndex={taskTab === 'artifacts' ? 0 : -1}
                  className={`tab-btn${taskTab === 'artifacts' ? ' active' : ''}`}
                  onClick={() => setTaskTab('artifacts')}
                  onKeyDown={(e) => handleTaskTabKeyDown(e, 'artifacts')}
                >
                  <Layers size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  Artifacts
                  <span className="tab-count">{taskArtifacts.length}</span>
                </button>
                <button
                  ref={(el) => {
                    tabButtonRefs.current.inbox = el;
                  }}
                  id="task-tab-inbox"
                  type="button"
                  role="tab"
                  aria-selected={taskTab === 'inbox'}
                  aria-controls="task-tabpanel"
                  tabIndex={taskTab === 'inbox' ? 0 : -1}
                  className={`tab-btn${taskTab === 'inbox' ? ' active' : ''}`}
                  onClick={() => setTaskTab('inbox')}
                  onKeyDown={(e) => handleTaskTabKeyDown(e, 'inbox')}
                >
                  <Inbox size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  Needs You
                  <span className={`tab-count${taskPendingApprovalsCount > 0 ? ' alert' : ''}`}>
                    {taskPendingApprovalsCount}
                  </span>
                </button>
                <button
                  ref={(el) => {
                    tabButtonRefs.current.runs = el;
                  }}
                  id="task-tab-runs"
                  type="button"
                  role="tab"
                  aria-selected={taskTab === 'runs'}
                  aria-controls="task-tabpanel"
                  tabIndex={taskTab === 'runs' ? 0 : -1}
                  className={`tab-btn${taskTab === 'runs' ? ' active' : ''}`}
                  onClick={() => setTaskTab('runs')}
                  onKeyDown={(e) => handleTaskTabKeyDown(e, 'runs')}
                >
                  <Activity size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  Runs
                  <span className="tab-count">{taskRuns.length}</span>
                  {taskHasActiveRun && <span className="tab-live-dot" title="Active run" />}
                </button>
              </div>
            </header>

            <div
              id="task-tabpanel"
              className="view-container"
              role="tabpanel"
              aria-labelledby={`task-tab-${taskTab}`}
            >
              {taskTab === 'chat' && (
                <Board
                  projectId={activeProject.id}
                  projectPath={activeProject.path}
                  task={activeTask}
                  taskCostUsd={activeTaskCostUsd}
                  channel="user"
                  messages={taskChatMessages}
                  agents={agents}
                  taskRuns={taskRuns}
                  pendingApprovals={taskPendingApprovals}
                  runActivityByRunId={runActivityByRunId}
                  activityLogByRunId={activityLogByRunId}
                  streamingTextByRunId={streamingTextByRunId}
                  focusComposerToken={focusComposerToken}
                  reopeningTask={reopeningTask}
                  onReopenTask={() => void handleReopenActiveTask()}
                  onCancelRun={handleCancelRun}
                  onRetryRun={handleRetryRun}
                  onDecideApproval={handleDecideApprovalInline}
                  onOpenRuns={() => setTaskTab('runs')}
                  onRefresh={() => void refreshMessages(activeProject.id)}
                  onError={reportError}
                />
              )}
              {taskTab === 'agent-chat' && (
                <Board
                  projectId={activeProject.id}
                  projectPath={activeProject.path}
                  task={activeTask}
                  taskCostUsd={activeTaskCostUsd}
                  channel="agents"
                  messages={taskAgentMessages}
                  agents={agents}
                  taskRuns={taskRuns}
                  pendingApprovals={taskPendingApprovals}
                  runActivityByRunId={runActivityByRunId}
                  activityLogByRunId={activityLogByRunId}
                  streamingTextByRunId={streamingTextByRunId}
                  reopeningTask={reopeningTask}
                  onReopenTask={() => void handleReopenActiveTask()}
                  onSwitchToUserChat={() => {
                    setTaskTab('chat');
                    setFocusComposerToken((n) => n + 1);
                  }}
                  onCancelRun={handleCancelRun}
                  onRetryRun={handleRetryRun}
                  onDecideApproval={handleDecideApprovalInline}
                  onOpenRuns={() => setTaskTab('runs')}
                  onRefresh={() => void refreshMessages(activeProject.id)}
                  onError={reportError}
                />
              )}
              {taskTab === 'task-memory' && (
                <TaskMemoryPanel
                  taskId={activeTask.id}
                  memories={taskMemories}
                  onRefresh={() => void refreshTaskMemories(activeTask.id)}
                  onError={reportError}
                />
              )}
              {taskTab === 'workflows' && (
                <TaskWorkflowsTab
                  task={activeTask}
                  agents={agents}
                  workflows={workflows}
                  workflowHistory={workflowHistory}
                  openAttachRequestSeq={workflowAttachRequestSeq}
                  onWorkflowUpdated={(wf) => handleWorkflowUpdated(activeTask.id, wf)}
                  onOpenRuns={() => setTaskTab('runs')}
                  onRefresh={() => {
                    void refreshTasks(activeProject.id);
                    void refreshWorkflows(activeProject.id);
                    void refreshApprovals(activeProject.id);
                    void refreshRuns(activeProject.id);
                    void refreshTaskWorkflowHistory(activeTask.id);
                  }}
                  onError={reportError}
                />
              )}
              {taskTab === 'artifacts' && (
                <TaskArtifactsTab
                  taskId={activeTask.id}
                  projectPath={activeProject.path}
                  artifacts={taskArtifacts}
                  onRefresh={() => void refreshTaskArtifacts(activeTask.id)}
                  onDeleted={(artifactId) =>
                    setTaskArtifacts((prev) => prev.filter((item) => item.id !== artifactId))
                  }
                  onError={reportError}
                />
              )}
              {taskTab === 'inbox' && (
                <InboxView
                  approvals={taskApprovals}
                  tasks={tasks}
                  agents={agents}
                  activeTaskId={activeTask.id}
                  taskCostUsd={activeTaskCostUsd}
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
                    void refreshTasks(activeProject.id);
                  }}
                  onError={reportError}
                />
              )}
              {taskTab === 'runs' && (
                <Runs
                  runs={runsScope === 'all' ? runs : taskRuns}
                  agents={agents}
                  tasks={tasks}
                  scope={runsScope}
                  onScopeChange={setRunsScope}
                  onRetryRun={handleRetryRun}
                  onRefresh={async () => {
                    await Promise.all([
                      refreshRuns(activeProject.id),
                      refreshAgents(activeProject.id),
                    ]);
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
            ref={addProjectModalRef}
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
                disabled={creatingProject}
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
                  {health?.native_folder_picker !== false && (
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
                  )}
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
                <span>Include starter team (Researcher, Architect, Builder, Reviewer)</span>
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
                {creatingProject ? (
                  <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                ) : (
                  <FolderPlus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                )}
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
          <form
            ref={newTaskModalRef}
            className={`modal-card${taskWorkflowMode === 'custom' ? ' wide' : ''}`}
            onSubmit={(e) => void handleCreateTask(e)}
          >
            <div className="modal-header">
              <h2 className="modal-title" id="new-task-title">
                New Task Room
              </h2>
              <button
                type="button"
                className="btn-icon"
                aria-label="Close modal"
                disabled={creatingTask}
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

              {/* Collapsible Task Scope */}
              <div className="field">
                <button
                  type="button"
                  className="btn btn-sm btn-ghost new-task-scope-toggle"
                  aria-expanded={showTaskScope}
                  onClick={() => setShowTaskScope((v) => !v)}
                >
                  {showTaskScope ? (
                    <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  ) : (
                    <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  )}
                  Task Scope (optional)
                  {taskScope.trim() && !showTaskScope && (
                    <span className="badge badge-info new-task-scope-badge">
                      Set
                    </span>
                  )}
                </button>
                {showTaskScope && (
                  <>
                    <textarea
                      id="new-task-scope"
                      className="textarea"
                      placeholder="Boundaries, target files, non-goals, or acceptance constraints injected into every agent prompt..."
                      value={taskScope}
                      onChange={(e) => setTaskScope(e.target.value)}
                    />
                    <span className="field-hint">
                      Injected into agent prompts under &ldquo;Task Scope&rdquo; for this room.
                    </span>
                  </>
                )}
              </div>

              {/* Workflow Selector */}
              <div className="field">
                <span className="field-label">
                  Workflow <span className="field-hint">(optional)</span>
                </span>
                <div className="new-task-wf-modes">
                  {(
                    [
                      ['none', 'None (Free-form)'],
                      ['saved', 'Saved Workflow'],
                      ['custom', 'Custom Row'],
                    ] as const
                  ).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      className={`btn btn-sm${taskWorkflowMode === mode ? ' btn-active-toggle' : ''}`}
                      onClick={() => handleTaskWorkflowModeChange(mode)}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {taskWorkflowMode === 'saved' && (
                  <div className="new-task-wf-saved">
                    {workflows.length === 0 ? (
                      <div className="field-hint">
                        No saved workflows yet. Create one in the Workflows view or pick Custom Row.
                      </div>
                    ) : (
                      <>
                        <SelectDropdown
                          ariaLabel="Select saved workflow"
                          value={selectedWorkflowId}
                          options={workflows.map((wf) => ({
                            value: wf.id,
                            label: wf.name,
                            hint: `${wf.steps.length} ${wf.steps.length === 1 ? 'step' : 'steps'}`,
                          }))}
                          onChange={(nextId) => setSelectedWorkflowId(nextId)}
                        />
                        {selectedSavedWorkflow && (
                          <div className="new-task-wf-preview">
                            <div className="new-task-wf-preview-steps">
                              {selectedSavedWorkflow.steps.map((step, idx) => (
                                <span
                                  key={`${step.agent}-${idx}`}
                                  className="new-task-wf-preview-step"
                                >
                                  <span className="mention-chip">
                                    @{step.agent}
                                    {step.gate !== 'auto'
                                      ? ` · ${step.gate === 'approval' ? 'Needs You' : 'Orchestrator'}`
                                      : ''}
                                  </span>
                                  {idx < selectedSavedWorkflow.steps.length - 1 && (
                                    <ArrowRight
                                      size={ICON_SIZE.xs}
                                      strokeWidth={ICON_STROKE}
                                      className="new-task-wf-arrow"
                                    />
                                  )}
                                </span>
                              ))}
                            </div>
                            <div className="field-hint">
                              {selectedSavedWorkflow.final_orchestrator_review
                                ? 'Final Orchestrator review'
                                : 'No final review'}
                              {` · Max loops: ${selectedSavedWorkflow.max_loops}`}
                              {selectedSavedWorkflow.max_cost_usd !== null ? (
                                <>
                                  {' · Budget: '}
                                  <span className="bobcoin-amount">
                                    <BobcoinIcon size={ICON_SIZE.xs} />
                                    {selectedSavedWorkflow.max_cost_usd.toFixed(2)}
                                  </span>
                                </>
                              ) : null}
                            </div>
                            {selectedSavedWorkflowMissingAgents.length > 0 && (
                              <div className="new-task-wf-warning">
                                <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                                <span>
                                  Missing agents:{' '}
                                  {selectedSavedWorkflowMissingAgents.map((n) => `@${n}`).join(', ')}
                                </span>
                              </div>
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}

                {taskWorkflowMode === 'custom' && (
                  <div className="new-task-wf-custom">
                    <div className="new-task-wf-steps">
                      {customWfSteps.map((step, idx) => (
                        <div key={step.id} className="new-task-wf-step-row">
                          <span className="badge badge-mono new-task-wf-step-num">
                            {idx + 1}
                          </span>
                          <SelectDropdown
                            ariaLabel={`Step ${idx + 1} agent`}
                            value={step.agent}
                            placeholder="Select agent…"
                            options={[
                              { value: '', label: 'Select agent…' },
                              ...agents.map((a) => ({ value: a.name, label: `@${a.name}` })),
                            ]}
                            onChange={(nextAgent) =>
                              handleUpdateCustomStep(step.id, { agent: nextAgent })
                            }
                          />
                          <SelectDropdown
                            ariaLabel={`Step ${idx + 1} gate`}
                            value={step.gate}
                            options={[
                              { value: 'auto', label: 'Auto' },
                              { value: 'approval', label: 'Needs You' },
                              { value: 'orchestrator', label: 'Orchestrator' },
                            ]}
                            onChange={(nextGate) =>
                              handleUpdateCustomStep(step.id, {
                                gate: nextGate as WorkflowStepGate,
                              })
                            }
                          />
                          <div className="new-task-wf-step-actions">
                            <button
                              type="button"
                              className="btn-icon"
                              title="Move step up"
                              aria-label={`Move step ${idx + 1} up`}
                              disabled={idx === 0}
                              onClick={() => handleMoveCustomStep(idx, -1)}
                            >
                              <ArrowUp size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                            </button>
                            <button
                              type="button"
                              className="btn-icon"
                              title="Move step down"
                              aria-label={`Move step ${idx + 1} down`}
                              disabled={idx === customWfSteps.length - 1}
                              onClick={() => handleMoveCustomStep(idx, 1)}
                            >
                              <ArrowDown size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                            </button>
                            <button
                              type="button"
                              className="btn-icon danger"
                              title="Remove step"
                              aria-label={`Remove step ${idx + 1}`}
                              disabled={customWfSteps.length <= 1}
                              onClick={() => handleRemoveCustomStep(step.id)}
                            >
                              <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                            </button>
                          </div>
                          <input
                            type="text"
                            className="input new-task-wf-step-instruction"
                            placeholder="Optional step instruction..."
                            aria-label={`Step ${idx + 1} instruction`}
                            value={step.instruction}
                            onChange={(e) =>
                              handleUpdateCustomStep(step.id, { instruction: e.target.value })
                            }
                          />
                        </div>
                      ))}
                    </div>

                    <div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={handleAddCustomStep}
                      >
                        <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        Add step
                      </button>
                    </div>

                    <div className="new-task-wf-custom-footer">
                      <label className="checkbox-row" htmlFor="custom-wf-final-review">
                        <input
                          id="custom-wf-final-review"
                          type="checkbox"
                          checked={customWfFinalReview}
                          onChange={(e) => setCustomWfFinalReview(e.target.checked)}
                        />
                        <span>Final Orchestrator review</span>
                      </label>
                      <div className="field">
                        <label className="field-label" htmlFor="custom-wf-loops">
                          Max loops
                        </label>
                        <input
                          id="custom-wf-loops"
                          type="number"
                          min={0}
                          step={1}
                          className="input"
                          value={customWfMaxLoops}
                          onChange={(e) => setCustomWfMaxLoops(e.target.value)}
                        />
                      </div>
                      <div className="field">
                        <label className="field-label" htmlFor="custom-wf-cost">
                          Max cost (Bobcoins)
                        </label>
                        <input
                          id="custom-wf-cost"
                          type="number"
                          min={0}
                          step="0.01"
                          placeholder="None"
                          className="input"
                          value={customWfMaxCost}
                          onChange={(e) => setCustomWfMaxCost(e.target.value)}
                        />
                      </div>
                    </div>

                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={customWfSaveAsTemplate}
                        onChange={(e) => setCustomWfSaveAsTemplate(e.target.checked)}
                      />
                      <span>Save as shared project workflow</span>
                    </label>
                    {customWfSaveAsTemplate && (
                      <input
                        type="text"
                        className="input"
                        placeholder="Shared workflow name (e.g. Docs Review Pipeline)"
                        aria-label="Shared workflow name"
                        value={customWfName}
                        onChange={(e) => setCustomWfName(e.target.value)}
                        required
                      />
                    )}
                  </div>
                )}
              </div>

              <div className="field">
                <label className="field-label" htmlFor="new-task-prompt">
                  Initial prompt <span className="field-hint">(optional)</span>
                </label>
                <textarea
                  id="new-task-prompt"
                  className="textarea new-task-prompt-textarea"
                  placeholder={
                    taskWorkflowMode === 'none'
                      ? 'e.g. Implement retry backoff with tests...'
                      : 'Optional kickoff prompt passed directly to the workflow start...'
                  }
                  value={taskInitialPrompt}
                  onChange={(e) => setTaskInitialPrompt(e.target.value)}
                />
                <span className="field-hint">
                  {taskWorkflowMode === 'none'
                    ? "Posted straight to the new task's Chat after creation."
                    : taskAutoStartWorkflow
                      ? 'Passed directly into the workflow start.'
                      : 'Saved as a kickoff note only when "Start workflow immediately" is checked.'}
                </span>
              </div>
              {taskWorkflowMode !== 'none' && (
                <div className="field">
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={taskAutoStartWorkflow}
                      onChange={(e) => setTaskAutoStartWorkflow(e.target.checked)}
                    />
                    <span>Start workflow immediately</span>
                  </label>
                  {!taskAutoStartWorkflow && (
                    <span className="field-hint">
                      Workflow attaches in idle state so you can add details or scope in the Task Room, then click Start when ready.
                    </span>
                  )}
                  {taskAutoStartWorkflow &&
                    !taskDesc.trim() &&
                    !taskScope.trim() &&
                    !taskInitialPrompt.trim() && (
                      <div className="wf-missing-warning">
                        No description, scope, or kickoff prompt provided — the first agent will only see the task title.
                      </div>
                    )}
                </div>
              )}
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
                disabled={!canSubmitNewTask}
              >
                {creatingTask ? (
                  <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                ) : (
                  <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                )}
                {creatingTask
                  ? 'Creating...'
                  : taskWorkflowMode !== 'none' && taskAutoStartWorkflow
                    ? 'Create & Start'
                    : 'Create Task'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* User Profile & Relay Modal */}
      {showProfileModal && (
        <Suspense
          fallback={
            <div className="modal-backdrop" role="status" aria-live="polite">
              <div className="modal-card modal-loading-card">
                <Loader2 size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className="spin" />
                <span>Loading profile…</span>
              </div>
            </div>
          }
        >
          <UserProfileModal
            profile={userProfile}
            suggested={suggestedIdentity}
            onClose={() => setShowProfileModal(false)}
            onProfileChange={(nextProfile, nextSuggested) => {
              setUserProfile(nextProfile);
              if (nextSuggested) {
                setSuggestedIdentity(nextSuggested);
              }
            }}
          />
        </Suspense>
      )}

      {/* GitHub Import Modal */}
      {showGitHubImport && activeProject && (
        <Suspense
          fallback={
            <div className="modal-backdrop" role="status" aria-live="polite">
              <div className="modal-card modal-loading-card">
                <Loader2 size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className="spin" />
                <span>Loading GitHub import…</span>
              </div>
            </div>
          }
        >
          <GitHubImportModal
            projectId={activeProject.id}
            projectName={activeProject.name}
            githubIssuesRepo={activeProject.github_issues_repo ?? null}
            workflows={workflows}
            agents={agents}
            onClose={() => setShowGitHubImport(false)}
            onImported={(task, wf) => {
              setTasks((prev) => [task, ...prev.filter((t) => t.id !== task.id)]);
              setActiveTaskId(task.id);
              setMainMode('task');
              setTaskTab('chat');
              if (wf) {
                void refreshTaskWorkflowHistory(task.id);
              }
            }}
            onError={reportError}
          />
        </Suspense>
      )}

      {/* Quick Switcher Modal (Cmd/Ctrl+K) */}
      {showQuickSwitcher && (
        <div
          className="modal-backdrop quick-switcher-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Quick switcher"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              closeQuickSwitcher();
            }
          }}
        >
          <div ref={quickSwitcherModalRef} className="modal-card quick-switcher-card">
            <div className="quick-switcher-input-wrap">
              <Search size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className="quick-switcher-search-icon" />
              <input
                ref={quickSwitcherInputRef}
                type="text"
                className="quick-switcher-input"
                placeholder="Jump to a project or task room..."
                aria-label="Search projects and task rooms"
                value={quickSwitcherQuery}
                onChange={(e) => setQuickSwitcherQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setQuickSwitcherIndex((idx) =>
                      quickSwitcherItems.length === 0 ? 0 : (idx + 1) % quickSwitcherItems.length
                    );
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setQuickSwitcherIndex((idx) =>
                      quickSwitcherItems.length === 0
                        ? 0
                        : (idx - 1 + quickSwitcherItems.length) % quickSwitcherItems.length
                    );
                  } else if (e.key === 'Enter') {
                    const target = quickSwitcherItems[quickSwitcherIndex];
                    if (target) {
                      e.preventDefault();
                      selectQuickSwitcherItem(target);
                    }
                  }
                }}
              />
              <button
                type="button"
                className="btn-icon"
                aria-label="Close quick switcher"
                onClick={closeQuickSwitcher}
              >
                <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
              </button>
            </div>
            <div className="quick-switcher-list" role="listbox">
              {quickSwitcherItems.length === 0 ? (
                <div className="quick-switcher-empty">No matching projects or task rooms.</div>
              ) : (
                quickSwitcherItems.map((item, idx) => (
                  <button
                    key={`${item.kind}:${item.id}`}
                    type="button"
                    role="option"
                    aria-selected={idx === quickSwitcherIndex}
                    className={`quick-switcher-item${idx === quickSwitcherIndex ? ' highlighted' : ''}${
                      item.active ? ' current' : ''
                    }`}
                    onMouseEnter={() => setQuickSwitcherIndex(idx)}
                    onClick={() => selectQuickSwitcherItem(item)}
                  >
                    <span className="quick-switcher-item-icon">
                      {item.kind === 'project' ? (
                        <Folder size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                      ) : item.status === 'done' ? (
                        <CheckCircle2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                      ) : (
                        <ListTodo size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                      )}
                    </span>
                    <span className="quick-switcher-item-text">
                      <span className="quick-switcher-item-label">{item.label}</span>
                      <span className="quick-switcher-item-subtitle">{item.subtitle}</span>
                    </span>
                    <span className="quick-switcher-item-kind">
                      {item.kind === 'project' ? 'Project' : item.status === 'done' ? 'Done' : 'Task'}
                    </span>
                  </button>
                ))
              )}
            </div>
            <div className="quick-switcher-footer">
              <span>↑↓ Navigate</span>
              <span>↵ Open</span>
              <span>Esc Close</span>
            </div>
          </div>
        </div>
      )}

      <NotificationCenter
        open={showNotificationCenter}
        onClose={() => setShowNotificationCenter(false)}
        notifications={notifications}
        unreadCount={unreadNotificationCount}
        projects={projects}
        tasksById={tasksById}
        activeProjectId={activeProjectId}
        onOpenTask={handleOpenNotificationTask}
        onCompleteTask={(notif) => void handleCompleteFromNotification(notif)}
        onMarkRead={(id, read) => void handleMarkNotificationRead(id, read)}
        onMarkAllRead={(projectId, kinds) => void handleMarkAllNotificationsRead(projectId, kinds)}
        onDismiss={(id) => void handleDismissNotification(id)}
        onClearAll={(projectId, kinds) => void handleClearNotifications(projectId, kinds)}
        completingNotificationId={completingNotificationId}
      />

      <ConfirmDialog
        open={pendingDeleteProject !== null}
        title={pendingDeleteProject ? `Delete "${pendingDeleteProject.name}"?` : 'Delete project?'}
        description={
          pendingDeleteProject
            ? `Delete project "${pendingDeleteProject.name}"? This removes all its tasks, agents, messages, memories, and runs.`
            : ''
        }
        confirmLabel="Delete Project"
        variant="danger"
        busy={deletingProject}
        onConfirm={() => void handleConfirmDeleteProject()}
        onCancel={() => {
          if (!deletingProject) setPendingDeleteProject(null);
        }}
      />

      <ConfirmDialog
        open={pendingDeleteTask !== null}
        title={pendingDeleteTask ? `Delete "${pendingDeleteTask.title}"?` : 'Delete task?'}
        description={
          pendingDeleteTask
            ? `Delete task "${pendingDeleteTask.title}"? Its messages, approvals, and local worktree will be removed.`
            : ''
        }
        confirmLabel="Delete Task"
        variant="danger"
        busy={deletingTask}
        onConfirm={() => void handleConfirmDeleteTask()}
        onCancel={() => {
          if (!deletingTask) setPendingDeleteTask(null);
        }}
      />
    </div>
  );
}
