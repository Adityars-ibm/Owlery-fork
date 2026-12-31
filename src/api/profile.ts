import type { AppNotification, NotificationKind } from '../../shared/types/domain.ts';
import type {
  PublicUserProfile,
  UserProfileResponse,
  VerifyRelayResult,
} from '../../shared/types/profile.ts';
import { apiFetch } from './client.ts';

export interface UpdateUserProfileInput {
  display_name?: string;
  handle?: string;
}

export interface RegisterUserProfileInput {
  relay_url: string;
  handle: string;
  display_name?: string;
}

export interface ConnectRelayProfileInput {
  relay_url: string;
  relay_token: string;
  display_name?: string;
}

export interface NotificationListResponse {
  notifications: AppNotification[];
  unreadCount: number;
}

export function fetchNotifications(opts?: {
  projectId?: string;
  unreadOnly?: boolean;
  limit?: number;
}): Promise<NotificationListResponse> {
  const params = new URLSearchParams();
  if (opts?.projectId) params.set('projectId', opts.projectId);
  if (opts?.unreadOnly) params.set('unreadOnly', 'true');
  if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
  const qs = params.toString();
  return apiFetch<NotificationListResponse>(
    qs ? `/api/notifications?${qs}` : '/api/notifications'
  );
}

export function markNotificationRead(id: string, read = true): Promise<AppNotification> {
  return apiFetch<AppNotification>(`/api/notifications/${encodeURIComponent(id)}/read`, {
    method: 'POST',
    body: JSON.stringify({ read }),
  });
}

export function markAllNotificationsRead(
  projectId?: string,
  kinds?: NotificationKind[]
): Promise<{ updated: number }> {
  const body: { projectId?: string; kinds?: NotificationKind[] } = {};
  if (projectId) body.projectId = projectId;
  if (kinds && kinds.length > 0) body.kinds = kinds;
  return apiFetch<{ updated: number }>('/api/notifications/read-all', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function dismissNotification(id: string): Promise<{ ok: boolean; id: string }> {
  return apiFetch<{ ok: boolean; id: string }>(
    `/api/notifications/${encodeURIComponent(id)}/dismiss`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  );
}

export function clearNotifications(
  projectId?: string,
  kinds?: NotificationKind[]
): Promise<{ cleared: number }> {
  const body: { projectId?: string; kinds?: NotificationKind[] } = {};
  if (projectId) body.projectId = projectId;
  if (kinds && kinds.length > 0) body.kinds = kinds;
  return apiFetch<{ cleared: number }>('/api/notifications/clear', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function getUserProfile(): Promise<UserProfileResponse> {
  return apiFetch<UserProfileResponse>('/api/profile');
}

export function updateUserProfile(
  input: UpdateUserProfileInput
): Promise<{ profile: PublicUserProfile }> {
  return apiFetch<{ profile: PublicUserProfile }>('/api/profile', {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function registerUserProfile(
  input: RegisterUserProfileInput
): Promise<{ profile: PublicUserProfile }> {
  return apiFetch<{ profile: PublicUserProfile }>('/api/profile/register', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function connectRelayProfile(
  input: ConnectRelayProfileInput
): Promise<{ profile: PublicUserProfile }> {
  return apiFetch<{ profile: PublicUserProfile }>('/api/profile/connect', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function verifyRelayProfile(): Promise<VerifyRelayResult> {
  return apiFetch<VerifyRelayResult>('/api/profile/verify', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function disconnectRelayProfile(): Promise<{ profile: PublicUserProfile }> {
  return apiFetch<{ profile: PublicUserProfile }>('/api/profile/relay', {
    method: 'DELETE',
  });
}
