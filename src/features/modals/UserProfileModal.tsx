import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
  ShieldCheck,
  Unplug,
  UserPlus,
  Wifi,
  X,
} from 'lucide-react';
import {
  connectRelayProfile,
  disconnectRelayProfile,
  getUserProfile,
  registerUserProfile,
  updateUserProfile,
  verifyRelayProfile,
  type PublicUserProfile,
  type SuggestedIdentity,
  type VerifyRelayResult,
} from '../../api';
import { ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { useModalFocusTrap } from '../../hooks/useModalFocusTrap';
import './user-profile.css';

interface UserProfileModalProps {
  profile: PublicUserProfile | null;
  suggested: SuggestedIdentity | null;
  onClose: () => void;
  onProfileChange: (profile: PublicUserProfile, suggested?: SuggestedIdentity) => void;
}

type SetupMode = 'create' | 'token';

const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

function formatRegisteredAt(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

function getAvatarInitial(profile: PublicUserProfile): string {
  const source = profile.display_name.trim() || profile.handle?.trim() || 'U';
  return source.charAt(0).toUpperCase();
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim()) {
    return err.message;
  }
  return String(err);
}

export function UserProfileModal({
  profile: initialProfile,
  suggested: initialSuggested,
  onClose,
  onProfileChange,
}: UserProfileModalProps) {
  const [profile, setProfile] = useState<PublicUserProfile | null>(initialProfile);
  const [suggested, setSuggested] = useState<SuggestedIdentity | null>(initialSuggested);
  const [loading, setLoading] = useState(!initialProfile);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Connected view state
  const [editDisplayName, setEditDisplayName] = useState(initialProfile?.display_name ?? '');
  const [savingName, setSavingName] = useState(false);
  const [nameSaved, setNameSaved] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState<VerifyRelayResult | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  // Unregistered setup state
  const [setupMode, setSetupMode] = useState<SetupMode>('create');
  const [relayUrl, setRelayUrl] = useState(initialProfile?.relay_url ?? '');
  const [handle, setHandle] = useState(initialSuggested?.handle ?? '');
  const [displayName, setDisplayName] = useState(
    initialProfile?.display_name || initialSuggested?.display_name || ''
  );
  const [relayToken, setRelayToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const prefilledRef = useRef(Boolean(initialProfile && initialSuggested));
  const profileRef = useRef<PublicUserProfile | null>(initialProfile);
  profileRef.current = profile;
  const savedTimerRef = useRef<number | null>(null);

  const busy = savingName || verifying || disconnecting || submitting;

  const modalRef = useModalFocusTrap<HTMLDivElement>({
    active: true,
    onClose: () => {
      if (!busy) onClose();
    },
    closeOnEscape: !busy,
  });

  // Sync from parent props when SSE updates or initial parent load arrives.
  useEffect(() => {
    if (initialProfile) {
      const prevProfile = profileRef.current;
      setLoading(false);
      setLoadError(null);
      setProfile(initialProfile);
      setEditDisplayName((prevName) => {
        if (!prevProfile || prevName === prevProfile.display_name) {
          return initialProfile.display_name;
        }
        return prevName;
      });
      if (!prefilledRef.current) {
        setRelayUrl((prev) => prev || initialProfile.relay_url || '');
        setDisplayName((prev) => prev || initialProfile.display_name || '');
      }
    }
    if (initialSuggested) {
      setSuggested(initialSuggested);
      if (!prefilledRef.current) {
        setHandle((prev) => prev || initialSuggested.handle || '');
        setDisplayName((prev) => prev || initialSuggested.display_name || '');
        prefilledRef.current = true;
      }
    }
  }, [initialProfile, initialSuggested]);

  // Fetch profile on mount if parent hasn't loaded it yet.
  useEffect(() => {
    if (initialProfile) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    getUserProfile()
      .then((res) => {
        if (cancelled) return;
        setProfile(res.profile);
        setSuggested(res.suggested);
        setEditDisplayName(res.profile.display_name);
        if (!prefilledRef.current) {
          setRelayUrl((prev) => prev || res.profile.relay_url || '');
          setHandle((prev) => prev || res.suggested.handle || '');
          setDisplayName(
            (prev) => prev || res.profile.display_name || res.suggested.display_name || ''
          );
          prefilledRef.current = true;
        }
        onProfileChange(res.profile, res.suggested);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  const handleRetryLoad = () => {
    setLoading(true);
    setLoadError(null);
    getUserProfile()
      .then((res) => {
        setProfile(res.profile);
        setSuggested(res.suggested);
        setEditDisplayName(res.profile.display_name);
        setRelayUrl((prev) => prev || res.profile.relay_url || '');
        setHandle((prev) => prev || res.suggested.handle || '');
        setDisplayName(
          (prev) => prev || res.profile.display_name || res.suggested.display_name || ''
        );
        prefilledRef.current = true;
        onProfileChange(res.profile, res.suggested);
      })
      .catch((err) => {
        setLoadError(errorMessage(err));
      })
      .finally(() => {
        setLoading(false);
      });
  };

  const applyUpdatedProfile = (next: PublicUserProfile) => {
    setProfile(next);
    setEditDisplayName(next.display_name);
    if (next.relay_url) {
      setRelayUrl(next.relay_url);
    }
    onProfileChange(next, suggested ?? undefined);
  };

  const normalizedHandle = handle.trim().toLowerCase();
  const handleIsInvalid = normalizedHandle.length > 0 && !HANDLE_RE.test(normalizedHandle);

  const handleSaveDisplayName = async (e: FormEvent) => {
    e.preventDefault();
    if (!profile || savingName) return;
    const trimmed = editDisplayName.trim();
    if (trimmed === profile.display_name) return;

    setSavingName(true);
    setFormError(null);
    setNameSaved(false);
    try {
      const res = await updateUserProfile({ display_name: trimmed });
      applyUpdatedProfile(res.profile);
      setNameSaved(true);
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
      }
      savedTimerRef.current = window.setTimeout(() => {
        setNameSaved(false);
        savedTimerRef.current = null;
      }, 2000);
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setSavingName(false);
    }
  };

  const handleTestConnection = async () => {
    if (verifying) return;
    setVerifying(true);
    setFormError(null);
    try {
      const result = await verifyRelayProfile();
      setVerifyResult(result);
    } catch (err) {
      setVerifyResult({
        ok: false,
        connected: false,
        handle: profile?.handle ?? null,
        display_name: profile?.display_name ?? null,
        relay_url: profile?.relay_url ?? null,
        error: errorMessage(err),
      });
    } finally {
      setVerifying(false);
    }
  };

  const handleConfirmDisconnect = async () => {
    if (disconnecting || profile?.env_locked) return;
    setDisconnecting(true);
    setFormError(null);
    try {
      const res = await disconnectRelayProfile();
      setVerifyResult(null);
      setConfirmDisconnect(false);
      setNameSaved(false);
      setRelayUrl(res.profile.relay_url ?? '');
      setDisplayName(res.profile.display_name || suggested?.display_name || '');
      if (!handle.trim() && suggested?.handle) {
        setHandle(suggested.handle);
      }
      applyUpdatedProfile(res.profile);
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setDisconnecting(false);
    }
  };

  const handleRegisterSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setFormError(null);

    const trimmedUrl = relayUrl.trim();
    const trimmedHandle = handle.trim().toLowerCase();
    const trimmedName = displayName.trim();

    if (!trimmedUrl) {
      setFormError('Enter a Relay Server URL (for example, https://relay.example.com).');
      return;
    }
    if (!HANDLE_RE.test(trimmedHandle)) {
      setFormError(
        'Handle must be 2–32 characters using lowercase letters, numbers, hyphens, or underscores, starting with a letter or number.'
      );
      return;
    }

    setSubmitting(true);
    try {
      const res = await registerUserProfile({
        relay_url: trimmedUrl,
        handle: trimmedHandle,
        display_name: trimmedName || undefined,
      });
      setVerifyResult(null);
      setConfirmDisconnect(false);
      applyUpdatedProfile(res.profile);
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleConnectTokenSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setFormError(null);

    const trimmedUrl = relayUrl.trim();
    const trimmedToken = relayToken.trim();
    const trimmedName = displayName.trim();

    if (!trimmedUrl) {
      setFormError('Enter a Relay Server URL (for example, https://relay.example.com).');
      return;
    }
    if (!trimmedToken) {
      setFormError('Enter your existing relay bearer token.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await connectRelayProfile({
        relay_url: trimmedUrl,
        relay_token: trimmedToken,
        display_name: trimmedName || undefined,
      });
      setRelayToken('');
      setShowToken(false);
      setVerifyResult(null);
      setConfirmDisconnect(false);
      applyUpdatedProfile(res.profile);
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const isConfigured = Boolean(profile?.configured);
  const displayNameChanged =
    profile !== null && editDisplayName.trim() !== profile.display_name;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="user-profile-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onClose();
        }
      }}
    >
      <div ref={modalRef} className="modal-card user-profile-modal">
        <div className="modal-header">
          <div className="user-profile-header-title">
            <h2 className="modal-title" id="user-profile-modal-title">
              User Profile &amp; Relay
            </h2>
            <span className="field-hint">
              {isConfigured
                ? 'Connected relay identity for this machine'
                : 'Register a handle or connect an existing relay token'}
            </span>
          </div>
          <button
            type="button"
            className="btn-icon"
            aria-label="Close modal"
            disabled={busy}
            onClick={onClose}
          >
            <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
          </button>
        </div>

        <div className="modal-body user-profile-body">
          {loading ? (
            <div className="user-profile-loading" role="status">
              <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
              Loading profile...
            </div>
          ) : loadError ? (
            <div className="user-profile-alert" role="alert">
              <AlertCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
              <div className="user-profile-alert-body">
                <div>Could not load user profile: {loadError}</div>
                <button
                  type="button"
                  className="btn btn-sm user-profile-retry-btn"
                  onClick={handleRetryLoad}
                >
                  Retry
                </button>
              </div>
            </div>
          ) : profile && isConfigured ? (
            <>
              {formError && (
                <div className="user-profile-alert" role="alert">
                  <AlertCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  <span>{formError}</span>
                </div>
              )}

              {profile.env_locked && (
                <div className="user-profile-env-notice">
                  <Lock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  <span>
                    Configured via <code>OWLERY_RELAY_URL</code> / <code>OWLERY_RELAY_TOKEN</code>{' '}
                    environment variables
                  </span>
                </div>
              )}

              {/* Profile Header Card */}
              <div className="user-profile-card">
                <div className="user-profile-card-head">
                  <div className="user-profile-avatar" aria-hidden="true">
                    {getAvatarInitial(profile)}
                  </div>
                  <div className="user-profile-identity">
                    <div className="user-profile-name">
                      {profile.display_name || (profile.handle ? `@${profile.handle}` : 'User')}
                    </div>
                    {profile.handle && (
                      <div className="user-profile-handle">@{profile.handle}</div>
                    )}
                  </div>
                  {verifyResult ? (
                    <span
                      className={`badge ${
                        verifyResult.connected ? 'badge-success' : 'badge-danger'
                      }`}
                    >
                      <span className="dot" />
                      {verifyResult.connected ? 'Connected' : 'Disconnected'}
                    </span>
                  ) : (
                    <span className="badge badge-success">
                      <span className="dot" />
                      Configured
                    </span>
                  )}
                </div>

                <dl className="user-profile-meta">
                  <dt>Relay URL</dt>
                  <dd>{profile.relay_url || '—'}</dd>
                  <dt>Relay Token</dt>
                  <dd>{profile.token_preview || (profile.has_relay_token ? '••••' : 'None')}</dd>
                  <dt>Registered</dt>
                  <dd>{formatRegisteredAt(profile.registered_at)}</dd>
                </dl>
              </div>

              {/* Inline Display Name edit */}
              <form className="user-profile-section" onSubmit={(e) => void handleSaveDisplayName(e)}>
                <label className="field-label" htmlFor="profile-edit-display-name">
                  Display Name
                </label>
                <div className="user-profile-inline-row">
                  <input
                    id="profile-edit-display-name"
                    type="text"
                    className="input"
                    maxLength={80}
                    placeholder="Your display name"
                    value={editDisplayName}
                    onChange={(e) => {
                      setEditDisplayName(e.target.value);
                      if (nameSaved) setNameSaved(false);
                    }}
                    disabled={savingName}
                  />
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={!displayNameChanged || savingName}
                  >
                    {savingName ? (
                      <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                    ) : nameSaved ? (
                      <Check size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    ) : null}
                    {savingName ? 'Saving...' : nameSaved ? 'Saved' : 'Save'}
                  </button>
                </div>
                {nameSaved && (
                  <span className="user-profile-saved-hint" role="status">
                    <CheckCircle2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    Display name updated
                  </span>
                )}
              </form>

              {/* Test Connection */}
              <div className="user-profile-section">
                <span className="field-label">Relay Connection</span>
                <div className="user-profile-verify-row">
                  <button
                    type="button"
                    className="btn"
                    disabled={verifying}
                    onClick={() => void handleTestConnection()}
                  >
                    {verifying ? (
                      <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                    ) : (
                      <Wifi size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    )}
                    {verifying ? 'Testing...' : 'Test Connection'}
                  </button>

                  {verifyResult && (
                    <span
                      className={`user-profile-verify-pill ${verifyResult.connected ? 'ok' : 'bad'}`}
                      role="status"
                    >
                      {verifyResult.connected ? (
                        <CheckCircle2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      ) : (
                        <AlertCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      )}
                      {verifyResult.connected
                        ? `Connected as @${verifyResult.handle || profile.handle || 'user'}`
                        : verifyResult.error || 'Could not reach relay server'}
                    </span>
                  )}
                </div>
              </div>

              {/* Disconnect Relay */}
              <div className="user-profile-disconnect">
                {!confirmDisconnect ? (
                  <div className="user-profile-disconnect-bar">
                    <span className="user-profile-disconnect-copy">
                      {profile.env_locked
                        ? 'Unset environment variables to disconnect this relay.'
                        : 'Remove saved relay credentials from this machine.'}
                    </span>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={profile.env_locked || disconnecting}
                      onClick={() => {
                        setFormError(null);
                        setConfirmDisconnect(true);
                      }}
                    >
                      <Unplug size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                      Disconnect Relay
                    </button>
                  </div>
                ) : (
                  <div className="user-profile-confirm-box" role="alert">
                    <p className="user-profile-confirm-text">
                      Disconnect from <strong>{profile.relay_url || 'this relay'}</strong>? Your
                      saved relay token will be removed from this machine, while your display name
                      is kept.
                    </p>
                    <div className="user-profile-confirm-actions">
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={disconnecting}
                        onClick={() => setConfirmDisconnect(false)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={disconnecting}
                        onClick={() => void handleConfirmDisconnect()}
                      >
                        {disconnecting ? (
                          <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                        ) : (
                          <Unplug size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                        )}
                        {disconnecting ? 'Disconnecting...' : 'Confirm Disconnect'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              {formError && (
                <div className="user-profile-alert" role="alert">
                  <AlertCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  <span>{formError}</span>
                </div>
              )}

              {profile?.env_locked && (
                <div className="user-profile-env-notice">
                  <Lock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  <span>
                    Configured via <code>OWLERY_RELAY_URL</code> / <code>OWLERY_RELAY_TOKEN</code>{' '}
                    environment variables
                  </span>
                </div>
              )}

              {/* Setup mode tabs */}
              <div className="user-profile-tabs" role="tablist" aria-label="Relay setup method">
                <button
                  type="button"
                  role="tab"
                  aria-selected={setupMode === 'create'}
                  className={`user-profile-tab${setupMode === 'create' ? ' active' : ''}`}
                  onClick={() => {
                    setSetupMode('create');
                    setFormError(null);
                  }}
                >
                  <UserPlus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  Create Profile
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={setupMode === 'token'}
                  className={`user-profile-tab${setupMode === 'token' ? ' active' : ''}`}
                  onClick={() => {
                    setSetupMode('token');
                    setFormError(null);
                  }}
                >
                  <KeyRound size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  Use Existing Token
                </button>
              </div>

              {setupMode === 'create' ? (
                <form
                  id="user-profile-register-form"
                  className="form-grid"
                  onSubmit={(e) => void handleRegisterSubmit(e)}
                >
                  <div className="field">
                    <label className="field-label" htmlFor="profile-register-relay-url">
                      Relay Server URL
                    </label>
                    <input
                      id="profile-register-relay-url"
                      type="url"
                      className="input"
                      placeholder="https://relay.example.com"
                      value={relayUrl}
                      onChange={(e) => setRelayUrl(e.target.value)}
                      disabled={submitting}
                      autoComplete="url"
                      required
                    />
                    <span className="field-hint">
                      For a local relay, use e.g. <code>http://127.0.0.1:8789</code>.
                    </span>
                  </div>

                  <div className="field">
                    <label className="field-label" htmlFor="profile-register-handle">
                      Handle
                    </label>
                    <div
                      className={`user-profile-handle-input-wrap${
                        handleIsInvalid ? ' invalid' : ''
                      }`}
                    >
                      <span className="user-profile-handle-prefix" aria-hidden="true">
                        @
                      </span>
                      <input
                        id="profile-register-handle"
                        type="text"
                        className="user-profile-handle-input"
                        placeholder="your-handle"
                        value={handle}
                        onChange={(e) => setHandle(e.target.value)}
                        disabled={submitting}
                        autoComplete="username"
                        spellCheck={false}
                        maxLength={32}
                        required
                      />
                    </div>
                    {handleIsInvalid ? (
                      <span className="user-profile-field-error">
                        Use 2–32 lowercase letters, digits, hyphens, or underscores (start with a
                        letter or digit).
                      </span>
                    ) : (
                      <span className="field-hint">
                        Lowercase letters, numbers, <code>-</code>, or <code>_</code> (automatically
                        lowercased on submit).
                      </span>
                    )}
                  </div>

                  <div className="field">
                    <label className="field-label" htmlFor="profile-register-display-name">
                      Display Name
                    </label>
                    <input
                      id="profile-register-display-name"
                      type="text"
                      className="input"
                      placeholder="Your name"
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      disabled={submitting}
                      maxLength={80}
                    />
                  </div>

                  <div className="user-profile-local-note">
                    <ShieldCheck size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    <span>
                      Your Bob CLI authentication stays local on this machine — no Bob API key is
                      required or shared.
                    </span>
                  </div>
                </form>
              ) : (
                <form
                  id="user-profile-connect-form"
                  className="form-grid"
                  onSubmit={(e) => void handleConnectTokenSubmit(e)}
                >
                  <div className="field">
                    <label className="field-label" htmlFor="profile-connect-relay-url">
                      Relay Server URL
                    </label>
                    <input
                      id="profile-connect-relay-url"
                      type="url"
                      className="input"
                      placeholder="https://relay.example.com"
                      value={relayUrl}
                      onChange={(e) => setRelayUrl(e.target.value)}
                      disabled={submitting}
                      autoComplete="url"
                      required
                    />
                    <span className="field-hint">
                      For a local relay, use e.g. <code>http://127.0.0.1:8789</code>.
                    </span>
                  </div>

                  <div className="field">
                    <label className="field-label" htmlFor="profile-connect-token">
                      Relay Token
                    </label>
                    <div className="user-profile-token-wrap">
                      <input
                        id="profile-connect-token"
                        type={showToken ? 'text' : 'password'}
                        className="input"
                        placeholder="Paste your relay bearer token"
                        value={relayToken}
                        onChange={(e) => setRelayToken(e.target.value)}
                        disabled={submitting}
                        autoComplete="off"
                        spellCheck={false}
                        maxLength={512}
                        required
                      />
                      <button
                        type="button"
                        className="btn-icon user-profile-token-toggle"
                        aria-label={showToken ? 'Hide relay token' : 'Show relay token'}
                        aria-pressed={showToken}
                        onClick={() => setShowToken((prev) => !prev)}
                      >
                        {showToken ? (
                          <EyeOff size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        ) : (
                          <Eye size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        )}
                      </button>
                    </div>
                    <span className="field-hint">
                      Stored privately in <code>~/.owlery/profile.json</code> and never exposed
                      back to the UI.
                    </span>
                  </div>

                  <div className="field">
                    <label className="field-label" htmlFor="profile-connect-display-name">
                      Display Name <span className="field-hint">(optional)</span>
                    </label>
                    <input
                      id="profile-connect-display-name"
                      type="text"
                      className="input"
                      placeholder="Leave blank to use the relay profile name"
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      disabled={submitting}
                      maxLength={80}
                    />
                  </div>
                </form>
              )}
            </>
          )}
        </div>

        <div className="modal-footer">
          {profile && isConfigured ? (
            <button type="button" className="btn" onClick={onClose} disabled={busy}>
              Done
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={onClose}
                disabled={busy}
              >
                Cancel
              </button>
              {!loading && !loadError && (
                <button
                  type="submit"
                  form={
                    setupMode === 'create'
                      ? 'user-profile-register-form'
                      : 'user-profile-connect-form'
                  }
                  className="btn btn-primary"
                  disabled={
                    submitting ||
                    Boolean(profile?.env_locked) ||
                    (setupMode === 'create' && handleIsInvalid)
                  }
                >
                  {submitting ? (
                    <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                  ) : setupMode === 'create' ? (
                    <UserPlus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  ) : (
                    <KeyRound size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  )}
                  {submitting
                    ? setupMode === 'create'
                      ? 'Registering...'
                      : 'Verifying...'
                    : setupMode === 'create'
                      ? 'Register & Connect'
                      : 'Verify & Connect'}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
