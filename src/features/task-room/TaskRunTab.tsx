import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import {
  AlertCircle,
  ArrowDownToLine,
  Check,
  Clock,
  Copy,
  Download,
  Eraser,
  ExternalLink,
  FileText,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Send,
  Server,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  deleteTaskProcess,
  getTaskProcessLogDownloadUrl,
  getTaskProcessLogs,
  listProjectRunConfigs,
  restartTaskProcess,
  startTaskProcess,
  stopTaskProcess,
  subscribeProcessLogs,
  type Agent,
  type ProcessLogEntry,
  type ProcessLogStreamFrame,
  type ResolvedRunConfig,
  type RunConfigKind,
  type RunConfigSource,
  type TaskProcess,
} from '../../api';
import { selectPrimaryTaskAgent } from '../../../shared/routing';
import { ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { copyTextToClipboard } from './boardUtils';
import {
  buildSendLogsMessage,
  filterLogEntries,
  formatLogDuration,
  isSafeHttpUrl,
  parseAnsiSegments,
  stripAnsi,
} from './ansiUtils';
import './task-run-tab.css';

const MAX_LOG_ENTRIES = 5000;
const HISTORICAL_TAIL_LINES = 500;
const CHIP_LAYOUT_THRESHOLD = 6;
const PORT_NAME_RE = /^[A-Z_][A-Z0-9_]*$/i;

export interface TaskRunTabProps {
  projectId: string;
  taskId: string;
  isTaskDone: boolean;
  agents: Agent[];
  processes: TaskProcess[];
  onProcessesChange: (processes: TaskProcess[]) => void;
  onSendLogsToAgent: (content: string, options: { interrupt: boolean }) => Promise<boolean>;
  onError: (err: unknown) => void;
}

const SOURCE_LABELS: Record<RunConfigSource, string> = {
  project: 'Project',
  owlery_json: '.owlery',
  pycharm: 'PyCharm',
  package_json: 'npm',
};

function isActiveStatus(status: TaskProcess['status']): boolean {
  return status === 'starting' || status === 'running';
}

function upsertProcess(list: TaskProcess[], next: TaskProcess): TaskProcess[] {
  const idx = list.findIndex((item) => item.id === next.id);
  if (idx < 0) return [next, ...list];
  const updated = list.slice();
  updated[idx] = next;
  return updated;
}

function removeProcessById(list: TaskProcess[], procId: string): TaskProcess[] {
  return list.filter((item) => item.id !== procId);
}

function sortProcesses(list: TaskProcess[]): TaskProcess[] {
  return [...list].sort((a, b) => {
    const aActive = isActiveStatus(a.status) ? 0 : 1;
    const bActive = isActiveStatus(b.status) ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    const aMs = Date.parse(a.started_at) || 0;
    const bMs = Date.parse(b.started_at) || 0;
    return bMs - aMs;
  });
}

function matchRunningProcessForConfig(
  cfg: ResolvedRunConfig,
  processes: TaskProcess[],
): TaskProcess | null {
  const targetName = cfg.name.trim().toLowerCase();
  if (cfg.id) {
    const byId = processes.find((p) => isActiveStatus(p.status) && p.config_id === cfg.id);
    if (byId) return byId;
  }
  return (
    processes.find(
      (p) => isActiveStatus(p.status) && p.name.trim().toLowerCase() === targetName,
    ) ?? null
  );
}

function formatCompactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const pathPart = parsed.pathname === '/' ? '' : parsed.pathname;
    return `${parsed.host}${pathPart}`;
  } catch {
    return url;
  }
}

function formatLogTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso.slice(0, 8);
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function formatStarterLabel(startedBy: string): string {
  const trimmed = startedBy.trim();
  if (!trimmed || trimmed.toLowerCase() === 'user') return 'user';
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

function formatProcessTiming(proc: TaskProcess, nowMs: number): { text: string; isFailed: boolean } {
  if (isActiveStatus(proc.status)) {
    const duration = formatLogDuration(proc.started_at, null, nowMs);
    return { text: duration || proc.status, isFailed: false };
  }
  const duration = formatLogDuration(proc.started_at, proc.ended_at, nowMs);
  if (proc.status === 'failed') {
    const code =
      proc.exit_code !== null
        ? `exit ${proc.exit_code}`
        : proc.signal
          ? proc.signal
          : 'failed';
    return { text: duration ? `${code} · ${duration}` : code, isFailed: true };
  }
  if (proc.status === 'stopped') {
    const detail = proc.signal ? `stopped (${proc.signal})` : 'stopped';
    return { text: duration ? `${detail} · ${duration}` : detail, isFailed: false };
  }
  const code = proc.exit_code !== null ? `exit ${proc.exit_code}` : 'exited';
  return { text: duration ? `${code} · ${duration}` : code, isFailed: false };
}

function parsePortNamesInput(raw: string): { ports: string[]; error: string | null } {
  const tokens = raw
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const ports: string[] = [];
  for (const token of tokens) {
    if (!PORT_NAME_RE.test(token)) {
      return {
        ports: [],
        error: `Invalid port name "${token}". Use letters, numbers, and underscores starting with a letter or _.`,
      };
    }
    const key = token.toUpperCase();
    if (!seen.has(key)) {
      seen.add(key);
      ports.push(token);
    }
  }
  if (ports.length > 8) {
    return { ports: [], error: 'Specify at most 8 port names.' };
  }
  return { ports, error: null };
}

function renderAnsiText(text: string): ReactNode {
  const segments = parseAnsiSegments(text);
  if (segments.length === 0) return ' ';
  return segments.map((seg, idx) => {
    const classes: string[] = [];
    if (seg.fg) classes.push(`tr-ansi-fg-${seg.fg}`);
    if (seg.bold) classes.push('tr-ansi-bold');
    if (seg.dim) classes.push('tr-ansi-dim');
    if (classes.length === 0) {
      return <span key={idx}>{seg.text}</span>;
    }
    return (
      <span key={idx} className={classes.join(' ')}>
        {seg.text}
      </span>
    );
  });
}

function capEntries(entries: ProcessLogEntry[]): {
  entries: ProcessLogEntry[];
  capped: boolean;
} {
  if (entries.length <= MAX_LOG_ENTRIES) {
    return { entries, capped: false };
  }
  return { entries: entries.slice(-MAX_LOG_ENTRIES), capped: true };
}

function getConfigKey(cfg: ResolvedRunConfig): string {
  return cfg.id ? `id:${cfg.id}` : `name:${cfg.source}:${cfg.name.toLowerCase()}`;
}

export function TaskRunTab({
  projectId,
  taskId,
  isTaskDone,
  agents,
  processes,
  onProcessesChange,
  onSendLogsToAgent,
  onError,
}: TaskRunTabProps) {
  const [configs, setConfigs] = useState<ResolvedRunConfig[]>([]);
  const [configsLoading, setConfigsLoading] = useState(false);
  const [configsError, setConfigsError] = useState<string | null>(null);
  const [selectedConfigKey, setSelectedConfigKey] = useState('');

  const [showCustomForm, setShowCustomForm] = useState(false);
  const [customName, setCustomName] = useState('');
  const [customCommand, setCustomCommand] = useState('');
  const [customKind, setCustomKind] = useState<RunConfigKind>('service');
  const [customCwdRel, setCustomCwdRel] = useState('');
  const [customPortNames, setCustomPortNames] = useState('');
  const [customSaveAsConfig, setCustomSaveAsConfig] = useState(false);
  const [customError, setCustomError] = useState<string | null>(null);
  const [customSubmitting, setCustomSubmitting] = useState(false);

  const [pendingActions, setPendingActions] = useState<Record<string, boolean>>({});
  const [selectedProcId, setSelectedProcId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Log console state
  const [logEntries, setLogEntries] = useState<ProcessLogEntry[]>([]);
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);
  const [truncatedInView, setTruncatedInView] = useState(false);
  const [serverTruncated, setServerTruncated] = useState(false);
  const [viewCleared, setViewCleared] = useState(false);
  const [logReloadToken, setLogReloadToken] = useState(0);

  // Console toolbar state
  const [searchQuery, setSearchQuery] = useState('');
  const [streamFilter, setStreamFilter] = useState<'all' | 'stdout' | 'stderr'>('all');
  const [showTimestamps, setShowTimestamps] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const [isScrolledUp, setIsScrolledUp] = useState(false);
  const [copiedKey, setCopiedKey] = useState<'logs' | 'path' | 'sent' | null>(null);

  // Send-to-agent inline bar state
  const [showSendBar, setShowSendBar] = useState(false);
  const [sendNote, setSendNote] = useState('');
  const [sendInterrupt, setSendInterrupt] = useState(false);
  const [sendingToAgent, setSendingToAgent] = useState(false);

  const processesRef = useRef(processes);
  processesRef.current = processes;
  const onProcessesChangeRef = useRef(onProcessesChange);
  onProcessesChangeRef.current = onProcessesChange;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const configReqIdRef = useRef(0);
  const lastSeqRef = useRef(0);
  const activeStreamProcIdRef = useRef<string | null>(null);
  const lastLoadedProcIdRef = useRef<string | null>(null);
  const lastReloadTokenRef = useRef(0);
  const logViewportRef = useRef<HTMLDivElement | null>(null);
  const autoScrollRef = useRef(autoScroll);
  autoScrollRef.current = autoScroll;
  const copiedTimerRef = useRef<number | null>(null);

  const commitProcesses = useCallback((next: TaskProcess[]) => {
    processesRef.current = next;
    onProcessesChangeRef.current(next);
  }, []);

  const flashCopied = useCallback((key: 'logs' | 'path' | 'sent') => {
    setCopiedKey(key);
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = window.setTimeout(() => {
      setCopiedKey(null);
      copiedTimerRef.current = null;
    }, 1800);
  }, []);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const loadConfigs = useCallback(async () => {
    const reqId = configReqIdRef.current + 1;
    configReqIdRef.current = reqId;
    setConfigsLoading(true);
    setConfigsError(null);
    try {
      const res = await listProjectRunConfigs(projectId, taskId);
      if (configReqIdRef.current !== reqId) return;
      setConfigs(res.resolved);
      setSelectedConfigKey((prev) => {
        if (prev && res.resolved.some((cfg) => getConfigKey(cfg) === prev)) {
          return prev;
        }
        return res.resolved.length > 0 ? getConfigKey(res.resolved[0]) : '';
      });
    } catch (err) {
      if (configReqIdRef.current !== reqId) return;
      setConfigsError(err instanceof Error ? err.message : 'Failed to load run configurations.');
    } finally {
      if (configReqIdRef.current === reqId) {
        setConfigsLoading(false);
      }
    }
  }, [projectId, taskId]);

  useEffect(() => {
    void loadConfigs();
  }, [loadConfigs]);

  const sortedProcesses = useMemo(() => sortProcesses(processes), [processes]);
  const hasActiveProcess = useMemo(
    () => processes.some((p) => isActiveStatus(p.status)),
    [processes],
  );

  // Tick live uptime only while at least one process is starting or running.
  useEffect(() => {
    if (!hasActiveProcess) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasActiveProcess]);

  // Auto-select first running process (or newest process) when selection is empty or deleted.
  useEffect(() => {
    if (sortedProcesses.length === 0) {
      if (selectedProcId !== null) setSelectedProcId(null);
      return;
    }
    if (!selectedProcId || !sortedProcesses.some((p) => p.id === selectedProcId)) {
      setSelectedProcId(sortedProcesses[0].id);
    }
  }, [sortedProcesses, selectedProcId]);

  const selectedProc = useMemo(
    () => sortedProcesses.find((p) => p.id === selectedProcId) ?? null,
    [sortedProcesses, selectedProcId],
  );
  const selectedIsActive = selectedProc ? isActiveStatus(selectedProc.status) : false;

  // Subscribe to SSE logs for active processes, or fetch tail for terminal processes.
  useEffect(() => {
    const procId = selectedProcId;
    if (!procId) {
      activeStreamProcIdRef.current = null;
      lastLoadedProcIdRef.current = null;
      lastSeqRef.current = 0;
      setLogEntries([]);
      setLogLoading(false);
      setLogError(null);
      setTruncatedInView(false);
      setServerTruncated(false);
      setViewCleared(false);
      return;
    }

    const isSameProc = lastLoadedProcIdRef.current === procId;
    const isManualReload = logReloadToken !== lastReloadTokenRef.current;
    lastReloadTokenRef.current = logReloadToken;
    // If the process we were live-streaming just transitioned to a terminal state,
    // keep the already-streamed buffer instead of overwriting it with a shorter tail fetch.
    if (!selectedIsActive && isSameProc && activeStreamProcIdRef.current === procId && !isManualReload) {
      activeStreamProcIdRef.current = null;
      return;
    }

    lastLoadedProcIdRef.current = procId;
    lastSeqRef.current = 0;
    setLogEntries([]);
    setLogError(null);
    setTruncatedInView(false);
    setServerTruncated(false);
    setViewCleared(false);
    setIsScrolledUp(false);

    let cancelled = false;

    if (selectedIsActive) {
      activeStreamProcIdRef.current = procId;
      setLogLoading(true);
      const sub = subscribeProcessLogs(taskId, procId, {
        onFrame: (frame: ProcessLogStreamFrame) => {
          if (cancelled) return;
          if (frame.type === 'snapshot') {
            lastSeqRef.current = frame.last_seq;
            const capped = capEntries(frame.entries);
            setLogEntries(capped.entries);
            setTruncatedInView(capped.capped);
            setServerTruncated(frame.truncated);
            setLogLoading(false);
            setLogError(null);
          } else if (frame.type === 'log') {
            lastSeqRef.current = Math.max(lastSeqRef.current, frame.last_seq);
            if (frame.truncated) setServerTruncated(true);
            if (frame.entries.length > 0) {
              setViewCleared(false);
              setLogEntries((prev) => {
                const seen = new Set(prev.map((e) => e.seq));
                const additions = frame.entries.filter((e) => !seen.has(e.seq));
                if (additions.length === 0) return prev;
                const combined = capEntries([...prev, ...additions]);
                if (combined.capped) setTruncatedInView(true);
                return combined.entries;
              });
            }
          } else if (frame.type === 'status') {
            commitProcesses(upsertProcess(processesRef.current, frame.process));
            if (frame.process.log_truncated) {
              setServerTruncated(true);
            }
          }
        },
        onError: () => {
          if (cancelled) return;
          setLogLoading(false);
          setLogError('Live log stream disconnected. Retry or inspect the saved log file.');
        },
      });

      return () => {
        cancelled = true;
        sub.close();
      };
    }

    activeStreamProcIdRef.current = null;
    setLogLoading(true);
    void getTaskProcessLogs(taskId, procId, { tail: HISTORICAL_TAIL_LINES })
      .then((res) => {
        if (cancelled) return;
        lastSeqRef.current = res.last_seq;
        const capped = capEntries(res.entries);
        setLogEntries(capped.entries);
        setTruncatedInView(capped.capped);
        setServerTruncated(res.truncated || res.process.log_truncated);
        setLogError(null);
        commitProcesses(upsertProcess(processesRef.current, res.process));
      })
      .catch((err) => {
        if (cancelled) return;
        setLogError(err instanceof Error ? err.message : 'Failed to load process logs.');
      })
      .finally(() => {
        if (!cancelled) setLogLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [taskId, selectedProcId, selectedIsActive, logReloadToken, commitProcesses]);

  // Reset send bar when switching task or process.
  useEffect(() => {
    setShowSendBar(false);
  }, [taskId, selectedProcId]);

  const filteredEntries = useMemo(
    () => filterLogEntries(logEntries, { query: searchQuery, stream: streamFilter }),
    [logEntries, searchQuery, streamFilter],
  );

  // Auto-scroll when following the log tail.
  useEffect(() => {
    if (!autoScrollRef.current) return;
    const el = logViewportRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [filteredEntries.length, selectedProcId]);

  const handleViewportScroll = useCallback(() => {
    const el = logViewportRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= 36;
    if (nearBottom) {
      setIsScrolledUp(false);
    } else {
      setIsScrolledUp(true);
      if (autoScrollRef.current) {
        setAutoScroll(false);
      }
    }
  }, []);

  const jumpToBottom = useCallback(() => {
    const el = logViewportRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
    setAutoScroll(true);
    setIsScrolledUp(false);
  }, []);

  const setPending = useCallback((key: string, value: boolean) => {
    setPendingActions((prev) => {
      if (value) return { ...prev, [key]: true };
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const handleStartConfig = useCallback(
    async (cfg: ResolvedRunConfig) => {
      if (isTaskDone) return;
      const key = `cfg:${getConfigKey(cfg)}`;
      setPending(key, true);
      try {
        const started = await startTaskProcess(
          taskId,
          cfg.id
            ? { config_id: cfg.id, started_by: 'user' }
            : { config_name: cfg.name, started_by: 'user' },
        );
        commitProcesses(upsertProcess(processesRef.current, started));
        setSelectedProcId(started.id);
      } catch (err) {
        onErrorRef.current(err);
      } finally {
        setPending(key, false);
      }
    },
    [isTaskDone, taskId, commitProcesses, setPending],
  );

  const handleStopProcess = useCallback(
    async (proc: TaskProcess) => {
      const key = `stop:${proc.id}`;
      setPending(key, true);
      try {
        const updated = await stopTaskProcess(taskId, proc.id);
        commitProcesses(upsertProcess(processesRef.current, updated));
      } catch (err) {
        onErrorRef.current(err);
      } finally {
        setPending(key, false);
      }
    },
    [taskId, commitProcesses, setPending],
  );

  const handleRestartProcess = useCallback(
    async (proc: TaskProcess) => {
      if (isTaskDone) return;
      const key = `restart:${proc.id}`;
      setPending(key, true);
      try {
        const restarted = await restartTaskProcess(taskId, proc.id);
        commitProcesses(upsertProcess(processesRef.current, restarted));
        setSelectedProcId(restarted.id);
        if (restarted.id === proc.id) {
          setLogReloadToken((n) => n + 1);
        }
      } catch (err) {
        onErrorRef.current(err);
      } finally {
        setPending(key, false);
      }
    },
    [isTaskDone, taskId, commitProcesses, setPending],
  );

  const handleDeleteProcess = useCallback(
    async (proc: TaskProcess) => {
      const key = `delete:${proc.id}`;
      setPending(key, true);
      try {
        await deleteTaskProcess(taskId, proc.id);
        const remaining = removeProcessById(processesRef.current, proc.id);
        commitProcesses(remaining);
      } catch (err) {
        onErrorRef.current(err);
      } finally {
        setPending(key, false);
      }
    },
    [taskId, commitProcesses, setPending],
  );

  const handleCustomSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (isTaskDone || customSubmitting) return;

    const trimmedName = customName.trim();
    const trimmedCommand = customCommand.trim();
    if (!trimmedName) {
      setCustomError('Name is required.');
      return;
    }
    if (!trimmedCommand) {
      setCustomError('Command is required.');
      return;
    }
    const { ports, error: portError } = parsePortNamesInput(customPortNames);
    if (portError) {
      setCustomError(portError);
      return;
    }

    setCustomError(null);
    setCustomSubmitting(true);
    try {
      const started = await startTaskProcess(taskId, {
        name: trimmedName,
        command: trimmedCommand,
        kind: customKind,
        cwd_rel: customCwdRel.trim() || undefined,
        port_names: ports.length > 0 ? ports : undefined,
        started_by: 'user',
        save_as_config: customSaveAsConfig || undefined,
      });
      commitProcesses(upsertProcess(processesRef.current, started));
      setSelectedProcId(started.id);
      setCustomName('');
      setCustomCommand('');
      setCustomCwdRel('');
      setCustomPortNames('');
      setCustomSaveAsConfig(false);
      setShowCustomForm(false);
      if (customSaveAsConfig) {
        void loadConfigs();
      }
    } catch (err) {
      setCustomError(err instanceof Error ? err.message : 'Failed to start command.');
    } finally {
      setCustomSubmitting(false);
    }
  };

  const handleCopyLogs = async () => {
    const text = filteredEntries.map((entry) => stripAnsi(entry.text)).join('\n');
    const ok = await copyTextToClipboard(text);
    if (ok) flashCopied('logs');
  };

  const handleCopyLogPath = async () => {
    if (!selectedProc?.log_path) return;
    const ok = await copyTextToClipboard(selectedProc.log_path);
    if (ok) flashCopied('path');
  };

  const handleClearView = () => {
    setLogEntries([]);
    setTruncatedInView(false);
    setServerTruncated(false);
    setViewCleared(true);
  };

  const primaryAgent = useMemo(
    () => selectPrimaryTaskAgent(agents, { fallbackToPaused: true }),
    [agents],
  );

  const handleSendLogs = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedProc || sendingToAgent) return;
    setSendingToAgent(true);
    try {
      const message = buildSendLogsMessage(selectedProc, filteredEntries, sendNote, 80);
      const sent = await onSendLogsToAgent(message, { interrupt: sendInterrupt });
      if (sent) {
        setShowSendBar(false);
        setSendNote('');
        setSendInterrupt(false);
        flashCopied('sent');
      }
    } catch (err) {
      onErrorRef.current(err);
    } finally {
      setSendingToAgent(false);
    }
  };

  const useDropdown = configs.length > CHIP_LAYOUT_THRESHOLD;
  const dropdownConfig = useDropdown
    ? configs.find((c) => getConfigKey(c) === selectedConfigKey) ?? configs[0] ?? null
    : null;
  const dropdownActiveProc = dropdownConfig
    ? matchRunningProcessForConfig(dropdownConfig, sortedProcesses)
    : null;

  const hasFilters = searchQuery.trim() !== '' || streamFilter !== 'all';

  return (
    <div className="tr-root">
      {/* Run Config Launcher Bar */}
      <div className="tr-launcher">
        <div className="tr-launcher-row">
          <div className="tr-launcher-configs">
            {configsLoading && configs.length === 0 ? (
              <span className="tr-launcher-empty">
                <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" /> Loading
                run configs…
              </span>
            ) : configs.length === 0 ? (
              <span className="tr-launcher-empty">
                {configsError
                  ? configsError
                  : 'No run configs yet. Add them in Project Settings or use + Custom.'}
              </span>
            ) : useDropdown && dropdownConfig ? (
              <div className="tr-config-select-group">
                <select
                  className="select tr-config-select"
                  aria-label="Run configuration"
                  value={getConfigKey(dropdownConfig)}
                  onChange={(e) => setSelectedConfigKey(e.target.value)}
                >
                  {configs.map((cfg) => (
                    <option key={getConfigKey(cfg)} value={getConfigKey(cfg)}>
                      {cfg.name} ({SOURCE_LABELS[cfg.source]} · {cfg.kind})
                    </option>
                  ))}
                </select>
                <span className={`tr-source-badge is-${dropdownConfig.source}`}>
                  {SOURCE_LABELS[dropdownConfig.source]}
                </span>
                {dropdownActiveProc ? (
                  <>
                    <span
                      className={`tr-status-dot is-${dropdownActiveProc.status}`}
                      title={dropdownActiveProc.status}
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={isTaskDone || Boolean(pendingActions[`restart:${dropdownActiveProc.id}`])}
                      onClick={() => void handleRestartProcess(dropdownActiveProc)}
                      title={`Restart ${dropdownConfig.name}`}
                    >
                      <RotateCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      Restart
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      disabled={Boolean(pendingActions[`stop:${dropdownActiveProc.id}`])}
                      onClick={() => void handleStopProcess(dropdownActiveProc)}
                      title={`Stop ${dropdownConfig.name}`}
                    >
                      <Square size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      Stop
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={isTaskDone || Boolean(pendingActions[`cfg:${getConfigKey(dropdownConfig)}`])}
                    onClick={() => void handleStartConfig(dropdownConfig)}
                    title={`Run ${dropdownConfig.name}`}
                  >
                    <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    Run
                  </button>
                )}
              </div>
            ) : (
              configs.map((cfg) => {
                const cfgKey = getConfigKey(cfg);
                const activeProc = matchRunningProcessForConfig(cfg, sortedProcesses);
                const startBusy = Boolean(pendingActions[`cfg:${cfgKey}`]);
                const stopBusy = activeProc ? Boolean(pendingActions[`stop:${activeProc.id}`]) : false;
                const restartBusy = activeProc
                  ? Boolean(pendingActions[`restart:${activeProc.id}`])
                  : false;
                return (
                  <div
                    key={cfgKey}
                    className={`tr-config-chip${activeProc ? ` is-${activeProc.status}` : ''}`}
                    title={cfg.command}
                  >
                    <span className="tr-config-chip-icon">
                      {cfg.kind === 'service' ? (
                        <Server size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      ) : (
                        <Terminal size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      )}
                    </span>
                    <span className="tr-config-chip-name">{cfg.name}</span>
                    <span className={`tr-source-badge is-${cfg.source}`}>
                      {SOURCE_LABELS[cfg.source]}
                    </span>
                    <span className="tr-chip-btns">
                      {activeProc ? (
                        <>
                          <button
                            type="button"
                            className="tr-mini-btn"
                            disabled={isTaskDone || restartBusy}
                            onClick={() => void handleRestartProcess(activeProc)}
                            aria-label={`Restart ${cfg.name}`}
                            title={isTaskDone ? 'Task is done' : `Restart ${cfg.name}`}
                          >
                            {restartBusy ? (
                              <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                            ) : (
                              <RotateCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                            )}
                          </button>
                          <button
                            type="button"
                            className="tr-mini-btn is-stop"
                            disabled={stopBusy}
                            onClick={() => void handleStopProcess(activeProc)}
                            aria-label={`Stop ${cfg.name}`}
                            title={`Stop ${cfg.name}`}
                          >
                            {stopBusy ? (
                              <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                            ) : (
                              <Square size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                            )}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="tr-mini-btn is-play"
                          disabled={isTaskDone || startBusy}
                          onClick={() => void handleStartConfig(cfg)}
                          aria-label={`Run ${cfg.name}`}
                          title={isTaskDone ? 'Task is done' : `Run ${cfg.name}`}
                        >
                          {startBusy ? (
                            <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                          ) : (
                            <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                          )}
                        </button>
                      )}
                    </span>
                  </div>
                );
              })
            )}
          </div>

          <div className="tr-launcher-actions">
            {isTaskDone && <span className="tr-readonly-note">Read-only (done)</span>}
            <button
              type="button"
              className="btn btn-icon btn-xs"
              onClick={() => void loadConfigs()}
              disabled={configsLoading}
              aria-label="Refresh run configs"
              title="Refresh run configs"
            >
              <RefreshCw
                size={ICON_SIZE.xs}
                strokeWidth={ICON_STROKE}
                className={configsLoading ? 'spin' : undefined}
              />
            </button>
            <button
              type="button"
              className={`btn btn-xs${showCustomForm ? ' btn-active-toggle' : ' btn-ghost'}`}
              disabled={isTaskDone}
              onClick={() => {
                setCustomError(null);
                setShowCustomForm((prev) => !prev);
              }}
            >
              <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              Custom
            </button>
          </div>
        </div>

        {/* Collapsible Custom Command Form */}
        {showCustomForm && !isTaskDone && (
          <form className="tr-custom-form" onSubmit={(e) => void handleCustomSubmit(e)}>
            <div className="tr-custom-grid">
              <div className="tr-custom-field">
                <label className="tr-custom-label" htmlFor="tr-custom-name">
                  Name
                </label>
                <input
                  id="tr-custom-name"
                  type="text"
                  className="input input-sm"
                  placeholder="api-server"
                  value={customName}
                  onChange={(e) => {
                    setCustomName(e.target.value);
                    setCustomError(null);
                  }}
                  required
                />
              </div>

              <div className="tr-custom-field">
                <label className="tr-custom-label" htmlFor="tr-custom-kind">
                  Kind
                </label>
                <select
                  id="tr-custom-kind"
                  className="select input-sm"
                  value={customKind}
                  onChange={(e) => setCustomKind(e.target.value as RunConfigKind)}
                >
                  <option value="service">service</option>
                  <option value="script">script</option>
                </select>
              </div>

              <div className="tr-custom-field is-wide">
                <label className="tr-custom-label" htmlFor="tr-custom-cmd">
                  Command
                </label>
                <input
                  id="tr-custom-cmd"
                  type="text"
                  className="input input-sm input-mono"
                  placeholder="uvicorn app.main:app --host 127.0.0.1 --port {{PORT}}"
                  value={customCommand}
                  onChange={(e) => {
                    setCustomCommand(e.target.value);
                    setCustomError(null);
                  }}
                  required
                />
              </div>

              <div className="tr-custom-field">
                <label className="tr-custom-label" htmlFor="tr-custom-cwd">
                  Working Subdir <span style={{ color: 'var(--text-muted)' }}>(optional)</span>
                </label>
                <input
                  id="tr-custom-cwd"
                  type="text"
                  className="input input-sm input-mono"
                  placeholder="backend"
                  value={customCwdRel}
                  onChange={(e) => setCustomCwdRel(e.target.value)}
                />
              </div>

              <div className="tr-custom-field">
                <label className="tr-custom-label" htmlFor="tr-custom-ports">
                  Port Names <span style={{ color: 'var(--text-muted)' }}>(comma-separated)</span>
                </label>
                <input
                  id="tr-custom-ports"
                  type="text"
                  className="input input-sm input-mono"
                  placeholder="API_PORT, WEB_PORT"
                  value={customPortNames}
                  onChange={(e) => {
                    setCustomPortNames(e.target.value);
                    setCustomError(null);
                  }}
                />
              </div>
            </div>

            {customError && (
              <p className="tr-inline-error" role="alert">
                {customError}
              </p>
            )}

            <div className="tr-custom-footer">
              <label className="tr-checkbox">
                <input
                  type="checkbox"
                  checked={customSaveAsConfig}
                  onChange={(e) => setCustomSaveAsConfig(e.target.checked)}
                />
                <span>Save to Project Run Configs</span>
              </label>
              <div className="tr-custom-btns">
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  disabled={customSubmitting}
                  onClick={() => setShowCustomForm(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-xs btn-primary"
                  disabled={customSubmitting}
                >
                  {customSubmitting ? (
                    <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                  ) : (
                    <Play size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  )}
                  Run Command
                </button>
              </div>
            </div>
          </form>
        )}
      </div>

      {/* Process Strip */}
      {sortedProcesses.length > 0 && (
        <div className="tr-proc-strip" role="tablist" aria-label="Task processes">
          {sortedProcesses.map((proc) => {
            const isSelected = proc.id === selectedProcId;
            const active = isActiveStatus(proc.status);
            const timing = formatProcessTiming(proc, nowMs);
            const portEntries = Object.entries(proc.ports);
            const safeUrls = proc.urls.filter(isSafeHttpUrl);
            const stopBusy = Boolean(pendingActions[`stop:${proc.id}`]);
            const restartBusy = Boolean(pendingActions[`restart:${proc.id}`]);
            const deleteBusy = Boolean(pendingActions[`delete:${proc.id}`]);

            return (
              <div
                key={proc.id}
                className={`tr-proc-card${isSelected ? ' is-selected' : ''}`}
              >
                <div className="tr-proc-card-top">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className="tr-proc-select-btn"
                    onClick={() => setSelectedProcId(proc.id)}
                    title={proc.command}
                  >
                    <span
                      className={`tr-status-dot is-${proc.status}`}
                      aria-label={proc.status}
                    />
                    <span className="tr-proc-name">{proc.name}</span>
                  </button>
                  <div className="tr-proc-actions">
                    {active && (
                      <button
                        type="button"
                        className="tr-mini-btn is-stop"
                        disabled={stopBusy}
                        onClick={() => void handleStopProcess(proc)}
                        aria-label={`Stop ${proc.name}`}
                        title="Stop process"
                      >
                        {stopBusy ? (
                          <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                        ) : (
                          <Square size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        )}
                      </button>
                    )}
                    <button
                      type="button"
                      className="tr-mini-btn"
                      disabled={isTaskDone || restartBusy}
                      onClick={() => void handleRestartProcess(proc)}
                      aria-label={`Restart ${proc.name}`}
                      title={isTaskDone ? 'Task is done' : 'Restart process'}
                    >
                      {restartBusy ? (
                        <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                      ) : (
                        <RotateCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      )}
                    </button>
                    {!active && (
                      <button
                        type="button"
                        className="tr-mini-btn is-stop"
                        disabled={deleteBusy}
                        onClick={() => void handleDeleteProcess(proc)}
                        aria-label={`Delete ${proc.name}`}
                        title="Remove process record"
                      >
                        {deleteBusy ? (
                          <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                        ) : (
                          <Trash2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        )}
                      </button>
                    )}
                  </div>
                </div>

                <div className="tr-proc-meta">
                  <span className="tr-proc-starter">{formatStarterLabel(proc.started_by)}</span>
                  <span className={`tr-proc-timing${timing.isFailed ? ' is-failed' : ''}`}>
                    {timing.text}
                  </span>
                </div>

                {(portEntries.length > 0 || safeUrls.length > 0) && (
                  <div className="tr-proc-ports-urls">
                    {portEntries.map(([name, port]) => (
                      <span key={name} className="tr-port-badge">
                        {name}:{port}
                      </span>
                    ))}
                    {safeUrls.map((url) => (
                      <a
                        key={url}
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="tr-url-link"
                        onClick={(e) => e.stopPropagation()}
                        title={`Open ${url}`}
                      >
                        <span>{formatCompactUrl(url)}</span>
                        <ExternalLink size={10} strokeWidth={ICON_STROKE} />
                      </a>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Console Log Viewer */}
      {!selectedProc ? (
        <div className="tr-state">
          <div className="tr-state-icon">
            <Terminal size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />
          </div>
          <h3 className="tr-state-title">No processes running</h3>
          <p className="tr-state-desc">
            Launch a run configuration above or run a custom command in this task&apos;s worktree
            to stream live logs here.
          </p>
        </div>
      ) : (
        <div className="tr-console-pane">
          {/* Toolbar */}
          <div className="tr-toolbar">
            <div className="tr-search-wrap">
              <Search size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="tr-search-icon" />
              <input
                type="text"
                className="tr-search-input"
                placeholder="Filter logs…"
                aria-label="Filter log output"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="tr-search-clear"
                  onClick={() => setSearchQuery('')}
                  aria-label="Clear search"
                >
                  <X size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                </button>
              )}
            </div>

            <div className="tr-segmented" role="group" aria-label="Stream filter">
              {(['all', 'stdout', 'stderr'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`tr-seg-btn${streamFilter === mode ? ' is-active' : ''}`}
                  onClick={() => setStreamFilter(mode)}
                >
                  {mode === 'all' ? 'All' : mode}
                </button>
              ))}
            </div>

            <div className="tr-toolbar-actions">
              <button
                type="button"
                className={`tr-tool-btn${showTimestamps ? ' is-active' : ''}`}
                onClick={() => setShowTimestamps((prev) => !prev)}
                title="Toggle timestamps"
                aria-pressed={showTimestamps}
              >
                <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              </button>
              <button
                type="button"
                className={`tr-tool-btn${autoScroll ? ' is-active' : ''}`}
                onClick={() => {
                  const next = !autoScroll;
                  setAutoScroll(next);
                  if (next) jumpToBottom();
                }}
                title={autoScroll ? 'Following tail (auto-scroll on)' : 'Auto-scroll paused'}
                aria-pressed={autoScroll}
              >
                <ArrowDownToLine size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                Follow
              </button>
              <button
                type="button"
                className={`tr-tool-btn${copiedKey === 'logs' ? ' is-success' : ''}`}
                onClick={() => void handleCopyLogs()}
                disabled={filteredEntries.length === 0}
                title="Copy visible logs (ANSI-stripped)"
              >
                {copiedKey === 'logs' ? (
                  <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                ) : (
                  <Copy size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                )}
                Logs
              </button>
              <button
                type="button"
                className={`tr-tool-btn${copiedKey === 'path' ? ' is-success' : ''}`}
                onClick={() => void handleCopyLogPath()}
                title={`Copy log file path: ${selectedProc.log_path}`}
              >
                {copiedKey === 'path' ? (
                  <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                ) : (
                  <FileText size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                )}
                Path
              </button>
              <a
                className="tr-tool-btn"
                href={getTaskProcessLogDownloadUrl(taskId, selectedProc.id)}
                download
                rel="noopener noreferrer"
                title="Download full .log file"
              >
                <Download size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                .log
              </a>
              <button
                type="button"
                className="tr-tool-btn"
                onClick={handleClearView}
                disabled={logEntries.length === 0}
                title="Clear console view (does not delete log file)"
              >
                <Eraser size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              </button>
              <button
                type="button"
                className={`tr-tool-btn${
                  copiedKey === 'sent' ? ' is-success' : showSendBar ? ' is-active' : ' is-primary'
                }`}
                disabled={!primaryAgent}
                onClick={() => setShowSendBar((prev) => !prev)}
                title={
                  primaryAgent
                    ? `Send tail logs to @${primaryAgent.name}`
                    : 'No agent available in this project'
                }
              >
                {copiedKey === 'sent' ? (
                  <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                ) : (
                  <Send size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                )}
                {primaryAgent ? `Send to @${primaryAgent.name}` : 'Send logs'}
              </button>
            </div>
          </div>

          {/* Inline Send-to-Agent bar */}
          {showSendBar && primaryAgent && (
            <form className="tr-send-bar" onSubmit={(e) => void handleSendLogs(e)}>
              <div className="tr-send-bar-row">
                <input
                  type="text"
                  className="input input-sm tr-send-note"
                  placeholder={`Optional note for @${primaryAgent.name} (e.g. "Why is /api/health returning 500?")`}
                  value={sendNote}
                  onChange={(e) => setSendNote(e.target.value)}
                  autoFocus
                />
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  disabled={sendingToAgent}
                  onClick={() => setShowSendBar(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-xs btn-primary"
                  disabled={sendingToAgent}
                >
                  {sendingToAgent ? (
                    <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                  ) : (
                    <Send size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  )}
                  Send
                </button>
              </div>
              <div className="tr-send-bar-row" style={{ justifyContent: 'space-between' }}>
                <label className="tr-checkbox">
                  <input
                    type="checkbox"
                    checked={sendInterrupt}
                    onChange={(e) => setSendInterrupt(e.target.checked)}
                  />
                  <span>Interrupt active run</span>
                </label>
                <span className="tr-send-meta">
                  Sends last {Math.min(filteredEntries.length, 80)} of {filteredEntries.length}{' '}
                  visible line{filteredEntries.length === 1 ? '' : 's'} (ANSI stripped)
                </span>
              </div>
            </form>
          )}

          {/* Status / truncation notices */}
          {logError && (
            <div className="tr-notice is-error" role="alert">
              <span>
                <AlertCircle
                  size={ICON_SIZE.xs}
                  strokeWidth={ICON_STROKE}
                  style={{ verticalAlign: '-2px', marginRight: 6 }}
                />
                {logError}
              </span>
              <button
                type="button"
                className="tr-notice-link"
                onClick={() => setLogReloadToken((n) => n + 1)}
              >
                Retry
              </button>
            </div>
          )}

          {(truncatedInView || serverTruncated) && (
            <div className="tr-notice is-warning">
              <span>
                {truncatedInView
                  ? `Showing the latest ${MAX_LOG_ENTRIES.toLocaleString()} lines in view.`
                  : 'Older log output was truncated.'}
              </span>
              <a
                className="tr-notice-link"
                href={getTaskProcessLogDownloadUrl(taskId, selectedProc.id)}
                download
                rel="noopener noreferrer"
              >
                Download full .log
              </a>
            </div>
          )}

          {viewCleared && (
            <div className="tr-notice">
              <span>Console view cleared. New output will appear automatically.</span>
              <button
                type="button"
                className="tr-notice-link"
                onClick={() => setLogReloadToken((n) => n + 1)}
              >
                Reload logs
              </button>
            </div>
          )}

          {/* Viewport */}
          <div
            ref={logViewportRef}
            className="tr-log-viewport"
            onScroll={handleViewportScroll}
            role="log"
            aria-live={selectedIsActive ? 'polite' : 'off'}
          >
            {logLoading && logEntries.length === 0 ? (
              <div className="tr-state">
                <Loader2 size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className="spin" />
                <p className="tr-state-desc">Loading logs…</p>
              </div>
            ) : filteredEntries.length === 0 ? (
              <div className="tr-state">
                <p className="tr-state-desc">
                  {hasFilters
                    ? 'No log lines match your current filter.'
                    : selectedIsActive
                      ? 'Waiting for process output…'
                      : 'No log output recorded for this process.'}
                </p>
                {hasFilters && (
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    onClick={() => {
                      setSearchQuery('');
                      setStreamFilter('all');
                    }}
                  >
                    Clear filters
                  </button>
                )}
              </div>
            ) : (
              filteredEntries.map((entry) => (
                <div
                  key={entry.seq}
                  className={`tr-log-line${
                    entry.stream === 'stderr'
                      ? ' is-stderr'
                      : entry.stream === 'system'
                        ? ' is-system'
                        : ''
                  }`}
                >
                  <span className="tr-log-gutter">{entry.seq}</span>
                  {showTimestamps && (
                    <span className="tr-log-ts">{formatLogTimestamp(entry.ts)}</span>
                  )}
                  <span className="tr-log-text">{renderAnsiText(entry.text)}</span>
                </div>
              ))
            )}
          </div>

          {isScrolledUp && filteredEntries.length > 0 && (
            <button type="button" className="tr-jump-bottom" onClick={jumpToBottom}>
              <ArrowDownToLine size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              Jump to bottom
            </button>
          )}
        </div>
      )}
    </div>
  );
}
