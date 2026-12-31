import type { RefObject } from 'react';
import {
  Bell,
  BellOff,
  Layers,
  Monitor,
  Moon,
  Radio,
  Sun,
  Terminal,
  User,
} from 'lucide-react';
import { ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import type { ThemeMode, UiVersion } from '../../utils/appHelpers';
import type { SystemStatusProps } from './SidebarV2';

export interface StatusFooterBarProps {
  containerRef: RefObject<HTMLDivElement | null>;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  systemStatus: SystemStatusProps;
  themeMode: ThemeMode;
  onCycleTheme: () => void;
  onToggleUiVersion: () => void;
  uiVersion?: UiVersion;
}

export function StatusFooterBar({
  containerRef,
  open,
  onToggle,
  onClose,
  systemStatus,
  themeMode,
  onCycleTheme,
  onToggleUiVersion,
  uiVersion = 'v2',
}: StatusFooterBarProps) {
  const {
    sseConnected,
    onReconnectSse,
    health,
    onRefreshHealth,
    notificationsEnabled,
    onToggleNotifications,
    userProfile,
    onOpenProfile,
  } = systemStatus;

  const notificationsSupported = typeof Notification !== 'undefined';
  const isHealthy = sseConnected && (health === null || health.bobAvailable);
  const healthLabel = !sseConnected
    ? 'Offline'
    : health !== null && !health.bobAvailable
      ? 'No CLI'
      : 'Live';
  const healthTone = !sseConnected
    ? 'bad'
    : health !== null && !health.bobAvailable
      ? 'warn'
      : 'ok';
  const profileLabel =
    userProfile?.configured && userProfile.handle ? `@${userProfile.handle}` : 'Set up';
  const profileInitial =
    userProfile?.configured && userProfile.handle
      ? userProfile.handle.charAt(0).toUpperCase()
      : null;

  return (
    <div className="v2-footer-bar" ref={containerRef}>
      {open && (
        <div className="v2-popover v2-status-popover" role="menu" aria-label="System status">
          <div className="v2-status-popover-head">
            <span>System Status</span>
            <span className={`v2-tone-${healthTone}`}>
              {isHealthy ? 'Operational' : 'Attention'}
            </span>
          </div>

          <div className="v2-status-popover-list">
            <button
              type="button"
              className="v2-status-row"
              onClick={() => {
                onReconnectSse();
              }}
            >
              <span className="v2-status-row-left">
                <Radio size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                <span>SSE Stream</span>
              </span>
              <span className={`v2-status-pill ${sseConnected ? 'ok' : 'bad'}`}>
                <span className="dot" />
                {sseConnected ? 'Live' : 'Disconnected'}
              </span>
            </button>

            <button
              type="button"
              className="v2-status-row"
              onClick={() => {
                onRefreshHealth();
              }}
            >
              <span className="v2-status-row-left">
                <Terminal size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                <span>Bob CLI</span>
              </span>
              <span
                className={`v2-status-pill ${
                  health === null ? 'warn' : health.bobAvailable ? 'ok' : 'bad'
                }`}
              >
                <span className="dot" />
                {health === null ? 'Checking…' : health.bobAvailable ? 'Available' : 'Missing'}
              </span>
            </button>

            <button
              type="button"
              className="v2-status-row"
              onClick={onToggleNotifications}
            >
              <span className="v2-status-row-left">
                {notificationsEnabled ? (
                  <Bell size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                ) : (
                  <BellOff size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                )}
                <span>Desktop Alerts</span>
              </span>
              <span
                className={`v2-status-pill ${
                  !notificationsSupported ? 'warn' : notificationsEnabled ? 'ok' : 'muted'
                }`}
              >
                <span className="dot" />
                {!notificationsSupported ? 'N/A' : notificationsEnabled ? 'On' : 'Off'}
              </span>
            </button>
          </div>

          <div className="v2-popover-footer">
            <button
              type="button"
              className="v2-status-row v2-version-switch"
              onClick={() => {
                onClose();
                onToggleUiVersion();
              }}
            >
              <span className="v2-status-row-left">
                <Layers size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                <span>UI Version</span>
              </span>
              <span className="v2-version-chip">
                {uiVersion === 'v1' ? 'v1 · Try v2' : 'v2 · Switch to v1'}
              </span>
            </button>
          </div>
        </div>
      )}

      <button
        type="button"
        className="v2-profile-chip"
        onClick={onOpenProfile}
        title={
          userProfile?.configured && userProfile.handle
            ? `Signed in as @${userProfile.handle}`
            : 'Set up your profile and relay connection'
        }
      >
        <span className="v2-profile-avatar" aria-hidden="true">
          {profileInitial ?? <User size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
        </span>
        <span className="v2-profile-text">
          <span className="v2-profile-name">Profile</span>
          <span className="v2-profile-sub">{profileLabel}</span>
        </span>
      </button>

      <div className="v2-footer-actions">
        <button
          type="button"
          className={`v2-health-pill ${healthTone}${open ? ' is-open' : ''}`}
          aria-expanded={open}
          aria-haspopup="menu"
          title="System health, alerts & UI version"
          onClick={onToggle}
        >
          <span className="dot" />
          <span>{healthLabel}</span>
        </button>

        <button
          type="button"
          className="v2-footer-icon-btn"
          onClick={onCycleTheme}
          title={`Theme: ${themeMode} (click to cycle System / Dark / Light)`}
          aria-label={`Theme: ${themeMode}. Click to switch theme`}
        >
          {themeMode === 'dark' ? (
            <Moon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          ) : themeMode === 'light' ? (
            <Sun size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          ) : (
            <Monitor size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          )}
        </button>
      </div>
    </div>
  );
}
