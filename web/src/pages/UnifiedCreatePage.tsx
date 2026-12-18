import { WorkbenchPortal } from '../components/work/WorkbenchPortal';
import { NewCreationProjectDialog } from '../components/work/NewCreationProjectDialog';
import { CanvasProjectsAccess } from '../modules/canvas/CanvasProjectsAccess';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { Asset, Job } from '../types/domain';
import type { CreationMode } from '../config/creationModels';
import type { ReEditDraft } from '../components/desktop/DesktopComposer';
import { jobToReEditDraft } from '../utils/reEditDraft';
import { useBackend } from '../context/BackendContext';
import { useToast } from '../context/ToastContext';
import { CreationSessionProvider, useCreationSession } from '../context/CreationSessionContext';
import { BottomSheet } from '../components/common/BottomSheet';
import { ConfirmDialog } from '../components/common/ConfirmDialog';
import { DesktopBrandMark } from '../components/desktop/DesktopBrand';
import { useJobs } from '../hooks/useJobs';
import { useCreationConversations } from '../hooks/useCreationConversations';

import { CreationFeed } from '../components/work/CreationFeed';
import { UnifiedComposer } from '../components/work/UnifiedComposer';
import { GenerationStatus } from '../components/work/GenerationStatus';
import { DesktopWorkbench } from '../components/desktop/DesktopWorkbench';
import {
  resolveInitialViewMode,
  setSavedViewMode,
  type WorkbenchViewMode,
} from '../utils/viewMode';

function CreatorWorkspace({
  viewMode,
  onSwitchViewMode,
}: {
  viewMode: WorkbenchViewMode;
  onSwitchViewMode: (mode: WorkbenchViewMode) => void;
}) {
  const [params] = useSearchParams();
  const { jobs, refresh: refreshJobs } = useJobs();
  const conversations = useCreationConversations(jobs);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [creatingConversation, setCreatingConversation] = useState(false);
  const [conversationBusy, setConversationBusy] = useState(false);
  const [imageService, setImageService] = useState<'checking' | 'online' | 'offline'>('checking');
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [historicalDraft, setHistoricalDraft] = useState<{ conversationId?: string; draft: ReEditDraft } | null>(null);
  const currentConversationId = conversations.current?.conversation_id;
  const reEditDraft = historicalDraft?.conversationId === currentConversationId ? historicalDraft?.draft ?? null : null;
  const setReEditDraft = (draft: ReEditDraft | null) => setHistoricalDraft(draft ? { conversationId: currentConversationId, draft } : null);
  const draftVersion = useRef(0);
  const [managedConversation, setManagedConversation] = useState<import('../types/domain').CreationConversation | null>(null);
  const [conversationTitle, setConversationTitle] = useState('');
  const [deleteConversation, setDeleteConversation] = useState(false);
  const [conversationError, setConversationError] = useState('');

  const handleSubmitted = useCallback(async () => {
    await Promise.all([
      refreshJobs(),
      conversations.refresh(),
    ]);
  }, [refreshJobs, conversations]);


  const session = useCreationSession();
  const adapter = useBackend();
  const toast = useToast();
  const assetId = params.get('asset') ?? undefined;
  const jobId = params.get('job') ?? undefined;
  const modeParam = params.get('mode');
  const initialMode: CreationMode | undefined =
    modeParam === 'image' || modeParam === 'edit' || modeParam === 'video' ? modeParam : undefined;

  const handleReEdit = useCallback((job: Job, _asset: Asset | null) => {
    const version = ++draftVersion.current;
    void jobToReEditDraft(job, id => adapter.getAsset(id), () => adapter.listKreaLoras()).then(draft => {
      if (version !== draftVersion.current) return;
      setHistoricalDraft({ conversationId: currentConversationId, draft });
      if (!draft.hasSnapshot) toast.show('旧记录缺少完整参数，已恢复可用内容；请核对模型与参数后生成。', 'info');
      requestAnimationFrame(() => document.querySelector('[data-testid="unified-composer"]')?.scrollIntoView({ block: 'end' }));
    }).catch(error => { if (version === draftVersion.current) toast.show(error instanceof Error ? error.message : '历史任务恢复失败', 'error'); });
  }, [adapter, toast, currentConversationId]);

  useEffect(() => {
    ++draftVersion.current;
    setReEditDraft(null);
    session.setComposerReferences([]);
  }, [conversations.current?.conversation_id, conversations.isDraft, session.setComposerReferences]);

  useEffect(() => {
    if (!jobId || (conversations.supported && !conversations.current)) return;
    let alive = true;
    void adapter.getJob(jobId).then(job => {
      if (!alive) return;
      if (!job) throw new Error('这条创作记录已不可用，请重新选择。');
      handleReEdit(job, null);
    }).catch(error => { if (alive) toast.show(error instanceof Error ? error.message : '历史任务恢复失败', 'error'); });
    return () => { alive = false; };
  }, [adapter, jobId, conversations.current?.conversation_id, conversations.supported, handleReEdit, toast]);

  async function checkImageService() {
    setImageService('checking');
    try {
      const response = await fetch('/health', { signal: AbortSignal.timeout(10000) });
      const health = (await response.json()) as { comfyui?: string };
      setImageService(response.ok && health.comfyui === 'healthy' ? 'online' : 'offline');
    } catch {
      setImageService('offline');
    }
  }

  useEffect(() => {
    void checkImageService();
  }, []);

  useEffect(() => {
    document.body.classList.add('mobile-studio-active');
    return () => document.body.classList.remove('mobile-studio-active');
  }, []);

  function newConversation() {
    setCreatingConversation(true);
    setReEditDraft(null);
    session.setComposerReferences([]);
    setSessionsOpen(false);
  }

  return (
    <main className="creator-page mobile-studio" data-testid="creator-page">
      <header className="mobile-studio-header" data-testid="creator-header">
        <Link to="/work" onClick={conversations.goHome} className="mobile-brand" aria-label="StageDesk · 工作台"><DesktopBrandMark className="mobile-brand__mark" /><div><h1>StageDesk</h1><span>CREATIVE STUDIO</span></div></Link>
        <div className="mobile-header-actions">
          <CanvasProjectsAccess />
          <button type="button" className="mobile-icon" aria-label="切换会话" onClick={() => setSessionsOpen(true)}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M4 5h16v12H9l-5 3V5Z"/><path d="M8 9h8M8 13h5"/></svg></button>
          <button type="button" className="mobile-icon" aria-label="更多操作" data-testid="mobile-header-more-btn" onClick={() => setMoreMenuOpen(true)}><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg></button>
        </div>
      </header>
      <div className="mobile-context"><button type="button" onClick={() => setSessionsOpen(true)}><span className="mobile-context__title">{conversations.isDraft ? '新创作' : (conversations.current?.title ?? '创作空间')}</span><svg className="mobile-context__chevron" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 8 4 4 4-4"/></svg></button><span className="mobile-context__count">{conversations.jobs.length ? `${conversations.jobs.length} 次创作` : '让想象发生'}</span></div>
      {conversations.supported && !conversations.current ? <WorkbenchPortal onCreate={() => setCreatingConversation(true)} /> : <><div className="creator-stream" data-testid="creator-stream">
        <GenerationStatus busy={jobs.some(job => job.status === 'running' || job.status === 'queued')} />
        <CreationFeed
          onReEdit={handleReEdit}
          onSelectInspiration={(insp) =>
            setReEditDraft({
              prompt: insp,
              mode: 'image',
              modelId: 'qwen21_stock_t2i',
              aspectRatio: '3:4',
              quality: 'hd',
              count: 1,
              sourceTurnId: '',
              isInspiration: true,
              summary: insp,
            })
          }
          visibleJobIds={conversations.supported ? conversations.jobs.map(job => job.job_id) : undefined}
        />
      </div>
      <div className="composer-dock">
        <UnifiedComposer
          key={`${conversations.composerKey}-${assetId ?? 'a'}-${jobId ?? 'j'}-${initialMode ?? 'm'}`}
          initialAssetId={jobId ? undefined : assetId} initialMode={initialMode}
          conversationId={conversations.current?.conversation_id}
          conversationReady={!conversations.supported || !!conversations.current}
          resolveConversationId={conversations.supported ? conversations.ensureConversation : undefined}
          onSubmitted={handleSubmitted}
          workspaceId={session.workspaceId} onSelectionChange={session.setSelectedAssets}
          reEditDraft={reEditDraft} onExitReEdit={() => setReEditDraft(null)}
        />
      </div>
      </>}
      {creatingConversation && <NewCreationProjectDialog onClose={() => setCreatingConversation(false)} onCreate={conversations.create} />}
      <BottomSheet open={sessionsOpen} title="创作会话" onClose={() => setSessionsOpen(false)} className="mobile-studio-sheet">
        <button className="mobile-new-session" disabled={conversationBusy || !conversations.supported} onClick={() => newConversation()}>＋ 开始新的创作</button>
        {conversations.error && <p role="alert">{conversations.error}</p>}
        <div className="mobile-session-list">{conversations.conversations.map(item => <div key={item.conversation_id} className="mobile-session-row"><button type="button" className={item.conversation_id === conversations.current?.conversation_id ? 'is-active' : ''} onClick={() => { conversations.select(item.conversation_id); setReEditDraft(null); session.setComposerReferences([]); setSessionsOpen(false); }}><span>{item.title}<small>{(item.job_ids ?? []).length} 次创作</small></span><span className="mobile-session-row__badge">{item.conversation_id === conversations.current?.conversation_id ? '当前' : '↗'}</span></button><button type="button" className="mobile-icon mobile-session-row__more" aria-label={`管理会话 ${item.title}`} onClick={() => { setManagedConversation(item); setConversationTitle(item.title); setConversationError(''); }}><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg></button></div>)}</div>
      </BottomSheet>
      <BottomSheet open={managedConversation !== null && !deleteConversation} title="会话管理" onClose={() => setManagedConversation(null)} className="mobile-studio-sheet">
        <form onSubmit={event => { event.preventDefault(); if (!managedConversation || conversationBusy || !conversationTitle.trim()) return; setConversationBusy(true); void conversations.rename(managedConversation.conversation_id, conversationTitle.trim()).then(() => setManagedConversation(null)).catch(error => setConversationError(error instanceof Error ? error.message : '重命名失败')).finally(() => setConversationBusy(false)); }}>
          <label>会话名称<input aria-label="会话名称" value={conversationTitle} maxLength={80} onChange={event => setConversationTitle(event.target.value)} /></label>
          {conversationError && <p role="alert">{conversationError}</p>}
          <button className="btn" disabled={conversationBusy || !conversationTitle.trim()}>保存名称</button>
          <button type="button" className="btn btn--ghost" disabled={conversationBusy} onClick={() => setDeleteConversation(true)}>删除会话</button>
        </form>
      </BottomSheet>
      <ConfirmDialog open={deleteConversation} title="删除对话" body={`确定删除「${managedConversation?.title ?? ''}」吗？`} confirmLabel="删除" busy={conversationBusy} error={conversationError} onCancel={() => setDeleteConversation(false)} onConfirm={() => { if (!managedConversation || conversationBusy) return; setConversationBusy(true); void conversations.remove(managedConversation.conversation_id).then(() => { setDeleteConversation(false); setManagedConversation(null); session.setComposerReferences([]); setReEditDraft(null); }).catch(error => setConversationError(error instanceof Error ? error.message : '删除会话失败')).finally(() => setConversationBusy(false)); }} />
      <BottomSheet open={moreMenuOpen} title="StageDesk" onClose={() => setMoreMenuOpen(false)} className="mobile-studio-sheet">
        <nav className="mobile-navigation" data-testid="mobile-more-menu">
          <Link to="/work/assets" data-testid="assets-entry">素材库 <span>浏览与管理作品 ↗</span></Link>
          <Link to="/work/tasks" data-testid="tasks-entry">任务 <span>查看生成进度 ↗</span></Link>
          <button data-testid="switch-desktop-mode" onClick={() => onSwitchViewMode(viewMode === 'mobile' ? 'desktop' : 'mobile')}>桌面模式 <span>切换工作台视图 ↗</span></button>
        </nav>
        <p className="mobile-service-state">{imageService === 'online' ? '● 本地创作服务已连接' : imageService === 'checking' ? '正在连接本地服务…' : '本地创作服务离线'}</p>
      </BottomSheet>
    </main>
  );
}

function UnifiedPageShell() {
  const adapter = useBackend();
  const session = useCreationSession();
  const [preferencesReady, setPreferencesReady] = useState(!adapter.capabilities?.real_jobs);
  const [startupError, setStartupError] = useState('');
  const [startupAttempt, setStartupAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    setStartupError('');
    void adapter.getWorkspace().then(workspace => {
      if (alive) { session.setWorkspaceId(workspace.workspace_id); setPreferencesReady(true); }
    }).catch(error => { if (alive) setStartupError(error instanceof Error ? error.message : '工作台连接失败，请检查服务后重试。'); });
    return () => { alive = false; };
  }, [adapter, startupAttempt, session.setWorkspaceId]);
  const [viewMode, setViewModeState] = useState<WorkbenchViewMode>(resolveInitialViewMode);

  const handleSwitchMode = (next: WorkbenchViewMode) => {
    setViewModeState(next);
    setSavedViewMode(next);
  };

  return (
    <>
      {!preferencesReady ? <main className="page" role="status">{startupError ? <><p role="alert">{startupError}</p><button className="btn" onClick={() => setStartupAttempt(value => value + 1)}>重新连接工作台</button></> : '正在恢复创作配置…'}</main> : viewMode === 'desktop' ? (
        <DesktopWorkbench viewMode={viewMode} onSwitchViewMode={handleSwitchMode} />
      ) : (
        <div className="app-shell">
          <CreatorWorkspace viewMode={viewMode} onSwitchViewMode={handleSwitchMode} />
        </div>
      )}
    </>
  );
}

export function UnifiedCreatePage() {
  return (
    <CreationSessionProvider>
      <UnifiedPageShell />
    </CreationSessionProvider>
  );
}
