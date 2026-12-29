export type PushCard = {
  id: string
  root: string
  remote: string
  url: string
  branch: string
  commit: string
  expires: number
  status: 'review' | 'approved' | 'pushed' | 'closed'
  note?: string
}

export type NkLane = {
  lane: string
  task_ref: string | null
  links?: Record<string, string[]> | null
  blocked: string | null
  continues: string | null
  verify_command: string | null
  redelivered: boolean
  claimed_at: string | null
  delivery: 'none' | 'pending' | 'delivered' | 'recheck'
  /** settled: a wrap-up card whose items were all settled while it waited. */
  outcome: 'open' | 'verified' | 'acknowledged' | 'withdrawn' | 'settled'
  delivered_at: string | null
  outcome_at: string | null
  session: string | null
  cwd: string | null
  last_seen: string | null
  busy: boolean
  recheck_failures?: number
  recheck_retries?: number | null
  recheck_at?: string | null
  recheck_failed_at?: string | null
}
export type NkRequest = {
  id: string
  kind: 'action' | 'decision' | 'approval' | 'checkin' | 'refusal'
  title: string
  ask: string
  blocked: string | null
  continues: string | null
  defer_consequence: string | null
  verify_command: string | null
  self_check?: string | null
  domain?: string | null
  ask_type?: 'go-ahead' | 'choice' | 'hands-on' | 'check-in' | null
  source?: 'agent' | 'turn-end' | 'wrap-up' | 'refusal' | null
  scope: string | null
  options: string[] | null
  origin_lane: string
  state: 'awaiting_human' | 'human_responded' | 'awaiting_verification' | 'rechecking' | 'resolved' | 'deferred' | 'superseded' | 'withdrawn'
  rev: number
  /** An end-of-turn question asked before one that has since been answered or closed. */
  aside?: boolean
  note: string | null
  response: string | null
  response_text: string | null
  responded_at: string | null
  created_at: string
  updated_at: string
  lanes: NkLane[]
  attrs?: { stage?: string; impact?: string; reversible?: boolean; work_type?: string; recommendation?: string; confidence?: string } | null
  brief?: {
    situation?: string
    /** A call Auto mode refused after a card reply (hooks/refusal.ts). */
    refusal?: { reply_to: string; action: string; effect: string | null; says: string | null; copy: 'approval' | 'review'; text: string; subagent?: boolean; question?: string }
  } | null
  marker?: string | null
  /** 1 when raised while its session was paused: never sent to the broker or the ledger. */
  local?: number | null
  remote?: string | null
}
export type NkOverlay = {
  ok: boolean
  path: string
  active: boolean
  error?: string
  profile?: {
    name: string
    context?: string
    preferences: string[]
    reminders: { title: string; when: string; prompt: string; source?: string }[]
    auto_cards?: boolean
    /** true: this build's sink; a string: a sink by name (sinks/index.mjs). */
    ledger?: boolean | string
    status_band?: boolean
    quiet_poll?: boolean
    broker?: string
  } | null
}
/** items: this lane's open items (profile open_items). */
export type NkSnapshot = { now: string; requests: NkRequest[]; overlay?: NkOverlay; items?: number }

declare module 'claude-code' {
  interface PluginState {
    'needs-attention': {
      snapshot: Shaped<NkSnapshot | null>
      replyTo: string | null
      paneCursor: string | null
      flash: string | null
      /** Why the queue could not be read at the last try; null once it can. */
      queueFault: string | null
      ownerToken: string | null
      processStarted: number | null
      laneIdentity: string | null
      /** This conversation's lane and session, kept with the conversation so a copy finds them. */
      keptLane: { lane: string; session: string } | null
      paneView: 'lane' | 'all' | 'insights' | null
      /** The Insights view: local report (store/insights.mjs), broker figures, replies still being judged. */
      insights: { days: number; report: any; broker: any; judging: number; at: number } | null
      paneRepo: string | null
      showHelp: boolean | null
      /** Cards waiting on the person's Dismiss press (attention_propose_dismiss, /needs-attention dismiss). */
      pushCard: PushCard | null
      pendingDismiss: { ids: string[]; reason: string | null; by: 'you' | 'agent'; goneOnly?: boolean } | null
    }
  }
}
