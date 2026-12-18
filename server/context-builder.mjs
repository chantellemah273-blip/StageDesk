
const SCHEMA_VERSION = '1.0';

const PATH_LIKE = /[A-Za-z]:[\\/][^\s"'`)]+/g;

function redactText(value) {
  if (typeof value !== 'string') return value;
  return value.replace(PATH_LIKE, '<redacted-path>');
}

function redact(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(v => redact(v, seen));
  if (typeof value === 'object') {
    if (seen.has(value)) return value;
    seen.add(value);
    const out = {};
    for (const [key, v] of Object.entries(value)) {
      if (key === 'path' || key === 'path_key' || key === 'mtime') continue;
      out[key] = redact(v, seen);
    }
    return out;
  }
  return value;
}

function safeAssetSummary(entry) {
  const asset = entry?.asset;
  if (!asset) return { asset_id: entry?.asset_id ?? asset?.asset_id ?? null, available: false };
  return {
    asset_id: asset.asset_id,
    name: asset.name,
    type: asset.type,
    width: asset.width,
    height: asset.height,
    duration: asset.duration,
    workflow: asset.workflow,
    created_at: asset.created_at,
    available: true
  };
}

function compactMessages(messages, maxChars = 240) {
  return messages.map(m => ({
    message_id: m.message_id,
    role: m.role,
    type: m.message_type,
    provider: m.provider,
    asset_id: m.asset_id,
    content: typeof m.content === 'string' ? m.content.slice(0, maxChars) : redact(m.content),
    created_at: m.created_at
  }));
}

export async function buildProviderContext({
  store,
  workspaceId,
  conversationId,
  providerId,
  userIntent = '',
  maxMessages = 20,
  assetIndex = null
}) {
  const workspace = store.getWorkspace(workspaceId);
  let resolvedConversationId = conversationId || null;
  if (!resolvedConversationId) {
    const latest = store.listConversations(workspaceId, { limit: 1 });
    resolvedConversationId = latest.conversations[0]?.conversation_id || null;
  }
  const conversation = resolvedConversationId ? store.getConversation(resolvedConversationId) : null;
  const recentMessages = resolvedConversationId ? store.listRecentMessages(resolvedConversationId, maxMessages) : [];

  const activeJobs = [];
  for (const item of workspace.active_jobs || []) {
    let job = null;
    try {
      if (assetIndex?.getJob) job = assetIndex.getJob(item.job_id);
    } catch (_) {}
    activeJobs.push({
      job_id: item.job_id,
      tool: job?.tool || null,
      state: job?.state || null,
      status: job?.status || null,
      created_at: job?.created_at || item.added_at || null
    });
  }

  const context = {
    schema_version: SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    target_provider: providerId,
    workspace: {
      workspace_id: workspace.workspace_id,
      name: workspace.name,
      active_provider: workspace.active_provider,
      last_provider: workspace.last_provider,
      metadata: workspace.metadata || {}
    },
    conversation: conversation ? {
      conversation_id: conversation.conversation_id,
      title: conversation.title,
      summary: conversation.summary,
      message_count: conversation.message_count
    } : null,
    selected_assets: (workspace.selected_assets || []).map(safeAssetSummary),
    recent_assets: (workspace.recent_assets || []).map(safeAssetSummary),
    active_jobs: activeJobs,
    recent_messages: compactMessages(recentMessages),
    user_current_intent: typeof userIntent === 'string' ? userIntent.slice(0, 12000) : '',
    handoff: {
      from_provider: workspace.active_provider === providerId
        ? (workspace.last_provider || workspace.active_provider)
        : workspace.active_provider,
      to_provider: providerId,
      reason: workspace.active_provider === providerId ? 'same_provider_continuation' : 'provider_switch'
    }
  };

  // Provider-neutral: no physical paths or internal session identifiers.
  return redact(context);
}

export function contextToPrompt(context) {
  const lines = [];
  lines.push('[AgentGateway shared workspace context]');
  lines.push(`workspace: ${context.workspace?.workspace_id} (${context.workspace?.name || 'untitled'})`);
  lines.push(`conversation: ${context.conversation?.conversation_id}`);
  if (context.conversation?.summary) lines.push(`summary: ${context.conversation.summary}`);
  if (context.handoff) {
    lines.push(`provider handoff: ${context.handoff.from_provider || 'none'} -> ${context.handoff.to_provider} (${context.handoff.reason})`);
  }
  if (context.selected_assets?.length) {
    lines.push('selected_asset_ids: ' + context.selected_assets.map(a => a.asset_id).join(', '));
  }
  if (context.recent_assets?.length) {
    lines.push('recent_asset_ids: ' + context.recent_assets.map(a => a.asset_id).join(', '));
  }
  if (context.active_jobs?.length) {
    lines.push('active_jobs: ' + context.active_jobs.map(j => `${j.job_id}:${j.status || j.state || 'unknown'}`).join(', '));
  }
  if (context.user_current_intent) lines.push(`user_current_intent: ${context.user_current_intent}`);
  if (context.recent_messages?.length) {
    lines.push('recent_messages:');
    for (const m of context.recent_messages) {
      const textContent = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      lines.push(`- [${m.role}/${m.type}/${m.provider || 'none'}] ${textContent.replace(/\s+/g, ' ').slice(0, 300)}`);
    }
  }
  return lines.join('\n');
}
