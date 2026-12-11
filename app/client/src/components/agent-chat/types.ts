// Wire types for /api/agent-chat (obj 719987) live in `@operationkit/shared`
// (app/shared/types-agent-chat.ts) so server and client share one contract (F26).
// Re-exported here for callers across components/agent-chat/, alongside UI-only
// presentation maps (labels and Tailwind colour classes).
import type { AgentColour, ProviderId } from '@operationkit/shared'

export type {
  AgentColour,
  ProviderId,
  ChatProviderId,
  AgentSource,
  AgentLoadProblem,
  ChatAgentInfo,
  BotAccessMode,
  BotWorkspaceGrant,
  BotWorkspaceAccessInfo,
  BotWorkspaceAccessResponse,
  AboutFieldSource,
  BotAbout,
  BotFileDefaults,
  BotConfigInfo,
  BotConfigPatch,
  AgentsResponse,
  HighAgencyInfo,
  HighAgencyResponse,
  HighAgencyPatch,
  ChatImage,
  ChatMessageMeta,
  ChatMessage,
  EmailDraftPayload,
  EventDraftPayload,
  ChatDraft,
  ChatCard,
  FollowupStatus,
  ChatFollowup,
  ThreadResponse,
  ReplyThreadSummary,
  ReplyThreadActivity,
  ReplyThreadOpenResponse,
  LaneTurn,
  LaneTurnJob,
  ChatThread,
  ThreadsResponse,
  SidebarSection,
  SidebarLastMessage,
  SidebarBot,
  SidebarState,
  BotMessageKind,
  BotMessageStatus,
  BotConversation,
  BotConversationEntry,
  BotConversationsResponse,
  BotConversationResponse,
} from '@operationkit/shared'

export {
  ACCEPTED_IMAGE_TYPES,
  ACCEPTED_ATTACHMENT_TYPES,
  ALLOWED_DOCUMENT_TYPES,
  ALLOWED_DOCUMENT_EXTENSIONS,
  ALLOWED_ATTACHMENT_TYPES,
  ATTACHMENT_FILE_ACCEPT,
  MAX_IMAGES_PER_MESSAGE,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  MAX_DOCUMENT_BYTES,
  isImageMediaType,
  isDocumentMediaType,
  documentBadgeLabel,
} from '@operationkit/shared'

// The tool catalogue's shape comes from the shared list (obj 900966).
export type { ToolGroup, ToolCatalogEntry } from '../../../../shared/bot-tools'

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  claude: 'Claude',
  anthropic: 'Anthropic API',
  openai: 'OpenAI',
  xai: 'Grok (xAI)',
  gemini: 'Gemini (Google AI)',
  'openai-compatible': 'Custom endpoint',
  demo: 'Demo (no AI account)',
}

/** Agent colour names → the agent-* design tokens (literal class strings so Tailwind keeps them). */
export const COLOUR_CLASSES: Record<AgentColour, { tile: string; ring: string }> = {
  blue: { tile: 'bg-agent-cto/10 text-agent-cto border-agent-cto/35', ring: 'ring-agent-cto/40' },
  pink: { tile: 'bg-agent-cmo/10 text-agent-cmo border-agent-cmo/35', ring: 'ring-agent-cmo/40' },
  green: { tile: 'bg-agent-coo/10 text-agent-coo border-agent-coo/35', ring: 'ring-agent-coo/40' },
  amber: { tile: 'bg-agent-cfo/10 text-agent-cfo border-agent-cfo/35', ring: 'ring-agent-cfo/40' },
  grey: { tile: 'bg-agent-general/10 text-agent-general border-agent-general/35', ring: 'ring-agent-general/40' },
}
