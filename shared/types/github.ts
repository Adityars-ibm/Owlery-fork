export interface GitHubIssue {
  number: number
  title: string
  body: string
  url: string
  state: string
  author: string
  labels: string[]
  updatedAt: string
}

export type CiSummary = 'passing' | 'failing' | 'pending' | 'none'

export interface GitHubPullRequest {
  number: number
  title: string
  body: string
  url: string
  state: string
  isDraft: boolean
  headRefName: string
  baseRefName: string
  author: string
  reviewDecision: string | null
  updatedAt: string
  ciSummary?: CiSummary
  failedCheckCount?: number
  pendingCheckCount?: number
  mergeable?: string | null
}

export interface GitHubListResult<T> {
  available: boolean
  items: T[]
  repo?: string | null
  error?: string
}

export interface PrCheck {
  name: string
  status: string
  conclusion: string | null
  detailsUrl: string | null
  description?: string | null
}

export interface PrReview {
  id: string
  author: string
  state: string
  body: string
  submittedAt: string
}

export interface PrComment {
  id: string
  author: string
  body: string
  createdAt: string
  url: string | null
}

export type PrCommentKind = 'comment' | 'review' | 'inline'

export interface PrCommentSummary {
  id: string
  author: string
  body: string
  createdAt: string
  url: string | null
  kind: PrCommentKind
  path?: string | null
  line?: number | null
}

export interface PrCiAutoFixState {
  enabled: boolean
  attempts: number
  maxAttempts: number
  lastHeadSha: string | null
  exhausted: boolean
}

export interface PrStatusSnapshot {
  url: string
  number: number
  title: string
  state: string
  isDraft: boolean
  mergeable: string | null
  reviewDecision: string | null
  headRefName: string
  baseRefName: string
  headRefOid?: string | null
  author?: string
  isOwnPr?: boolean | null
  requestedReviewers?: string[]
  reviewRequestedFromMe?: boolean
  reReviewRequested?: boolean
  ciSummary: CiSummary
  checks: PrCheck[]
  failedChecks: PrCheck[]
  pendingChecks: PrCheck[]
  reviews: PrReview[]
  comments: PrCommentSummary[]
  unaddressedCommentCount: number
  unaddressedComments: PrCommentSummary[]
  latestUnaddressedComment: PrCommentSummary | null
  latestFeedback: string | null
  fetchedAt: string
  error?: string | null
  ciAutoFix?: PrCiAutoFixState
}

export interface GitHubQueueSnapshot {
  projectId: string
  available: boolean
  issues: GitHubIssue[]
  prs: GitHubPullRequest[]
  myPrs: GitHubPullRequest[]
  syncedAt: string | null
  error: string | null
  repo: string | null
}
