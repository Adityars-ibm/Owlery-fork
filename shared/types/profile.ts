export interface PublicUserProfile {
  handle: string | null
  display_name: string
  relay_url: string | null
  has_relay_token: boolean
  token_preview: string | null
  registered_at: string | null
  updated_at: string | null
  configured: boolean
  env_locked: boolean
}

export interface SuggestedIdentity {
  handle: string
  display_name: string
}

export interface UserProfileResponse {
  profile: PublicUserProfile
  suggested: SuggestedIdentity
}

export interface VerifyRelayResult {
  ok: boolean
  connected: boolean
  handle: string | null
  display_name: string | null
  relay_url: string | null
  error: string | null
}
