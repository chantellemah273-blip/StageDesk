import { loadLastUsedConfig, updateLastUsedConfig } from '../../utils/creationPrefs';
import { WorkbenchPortal } from '../work/WorkbenchPortal';
import { NewCreationProjectDialog } from '../work/NewCreationProjectDialog';
import { useCreationConversations } from '../../hooks/useCreationConversations';
import { useSearchParams } from 'react-router-dom';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Asset, Job, CreationConversation } from '../../types/domain';
import { useBackend } from '../../context/BackendContext';
import { useCreationSession } from '../../context/CreationSessionContext';
import { useJobs } from '../../hooks/useJobs';
import { useToast } from '../../context/ToastContext';
import { saveImage } from '../../utils/download';
import { useDeletedAssetIds } from '../../utils/assetChanges';
import { Lightbox } from '../common/Lightbox';
import { ConfirmDialog } from '../common/ConfirmDialog';
import { DesktopHistoryRail } from './DesktopHistoryRail';
import { DesktopSidebar, type DesktopNavId } from './DesktopSidebar';
import { DesktopHeader } from './DesktopHeader';
import { DesktopStream } from './DesktopStream';
import { DesktopComposer, type ReEditDraft } from './DesktopComposer';
import { jobToReEditDraft } from '../../utils/reEditDraft';
import { DesktopDetailsModal } from './DesktopDetailsModal';
import { DesktopPresetsModal } from './DesktopPresetsModal';
import { DesktopTasksModal } from './DesktopTasksModal';
import type { WorkbenchViewMode } from '../../utils/viewMode';
import type { CreationMode } from '../../config/creationModels';

export function DesktopWorkbench({
  viewMode,
  onSwitchViewMode,
}: {
  viewMode: WorkbenchViewMode;
  onSwitchViewMode: (mode: WorkbenchViewMode) => void;
}) {
  const adapter = useBackend();
  const [routeParams] = useSearchParams();
  const handoffAssetId = routeParams.get('asset');
  const handoffJobId = routeParams.get('job');
  const handoffMode = routeParams.get('mode');
  const draftVersion = useRef(0);
  const session = useCreationSession();
  const toast = useToast();
  const { jobs: allJobs, error: jobsError, refresh: refreshJobs, cancel: cancelJob, retry: retryJob, hideRecord } = useJobs();

  const [activeNav, setActiveNav] = useState<DesktopNavId>('create');
  const [imageService, setImageService] = useState<'checking' | 'online' | 'offline'>('checking');
  const [recentAssets, setRecentAssets] = useState<Asset[]>([]);

  // Sidebar collapse (desktop) & slide-over drawer (narrow/mobile)
  const [isNarrow, setIsNarrow] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 900 : false,
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return typeof localStorage !== 'undefined' && localStorage.getItem('stagedesk_workbench_sidebar_collapsed') === '1';
    } catch {
      return false;
    }
  });
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleResize = () => {
      const narrow = window.innerWidth <= 900;
      setIsNarrow(narrow);
      if (!narrow) setMobileDrawerOpen(false);
    };
    window.addEventListener('resize', handleResize, { passive: true });
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  useEffect(() => {
    if (!isNarrow || !mobileDrawerOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileDrawerOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isNarrow, mobileDrawerOpen]);

  const sidebarOpen = isNarrow ? mobileDrawerOpen : !sidebarCollapsed;
  const handleToggleSidebar = useCallback(() => {
    if (isNarrow) {
      setMobileDrawerOpen((open) => !open);
      return;
    }
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('stagedesk_workbench_sidebar_collapsed', next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, [isNarrow]);
  const closeDrawerIfNarrow = useCallback(() => {
    if (isNarrow) setMobileDrawerOpen(false);
  }, [isNarrow]);

  // Modals & Sheets
  const [expandedAsset, setExpandedAsset] = useState<Asset | null>(null);
  const deletedAssets = useDeletedAssetIds();
  const [detailsJob, setDetailsJob] = useState<{ job: Job; asset: Asset | null } | null>(null);
  const [presetsTab, setPresetsTab] = useState<'image' | 'video'>('image');
  const [presetsModalOpen, setPresetsModalOpen] = useState(false);
  const [presetsVersion, setPresetsVersion] = useState(0);
  const [tasksModalOpen, setTasksModalOpen] = useState(false);
  const [savingMedia, setSavingMedia] = useState(false);

  // Composer Handoff State
  const [handoff, setHandoff] = useState<{ conversationId?: string; draft?: ReEditDraft; asset?: Asset; mode?: CreationMode } | null>(null);

  const viewportRef = useRef<HTMLDivElement>(null);
  const conversations = useCreationConversations(allJobs);
  const currentConversationId = conversations.current?.conversation_id;
  const currentHandoff = handoff?.conversationId === currentConversationId ? handoff : null;
  const reEditDraft = currentHandoff?.draft ?? null;
  const externalTargetAsset = currentHandoff?.asset ?? null;
  const externalTargetMode = currentHandoff?.mode ?? null;
  const setReEditDraft = (draft: ReEditDraft | null) => setHandoff(draft ? { conversationId: currentConversationId, draft } : null);
  const jobs = conversations.jobs;
  const [creatingConversation, setCreatingConversation] = useState(false);
  const [conversationBusy, setConversationBusy] = useState(false);
  const [conversationDelete, setConversationDelete] = useState<CreationConversation | null>(null);
  const [conversationRename, setConversationRename] = useState<CreationConversation | null>(null);
  const [conversationTitle, setConversationTitle] = useState('');
  const runConversationAction = async (action: () => Promise<void>) => {
    if (conversationBusy) return;
    setConversationBusy(true);
    try { await action(); } catch (e) { toast.show(e instanceof Error ? e.message : '对话操作失败', 'error'); }
    finally { setConversationBusy(false); }
  };
  useEffect(() => {
    ++draftVersion.current;
    setHandoff(null);
    session.setComposerReferences([]);
    if (viewportRef.current) viewportRef.current.scrollTop = 0;
  }, [conversations.current?.conversation_id, conversations.isDraft]);
  const refreshCreation = async () => {
    await refreshJobs();
    await conversations.refresh();
    requestAnimationFrame(() => {
      if (viewportRef.current && typeof viewportRef.current.scrollTo === 'function') {
        viewportRef.current.scrollTo({ top: 0, behavior: 'smooth' });
      }
    });
  };

  // Service Health Check
  const checkService = useCallback(async () => {
    setImageService('checking');
    try {
      const res = await fetch('/health', { signal: AbortSignal.timeout(10000) });
      const data = (await res.json()) as { comfyui?: string };
      setImageService(res.ok && data.comfyui === 'healthy' ? 'online' : 'offline');
    } catch {
      setImageService('offline');
    }
  }, []);

  useEffect(() => {
    void checkService();
  }, [checkService]);

  // Load Recent Assets
  const loadAssets = useCallback(async () => {
    try {
      const items = await adapter.listAssets({ recent: true, kind: 'all' });
      setRecentAssets(items.slice(0, 60));
    } catch {
      // ignore
    }
  }, [adapter]);

  useEffect(() => {
    void loadAssets();
    const unsub = adapter.subscribe('*', (payload) => {
      if (payload.type === 'asset.created') void loadAssets();
    });
    return () => unsub();
  }, [adapter, loadAssets]);

  // GPU Busy state
  const gpuBusy = useMemo(
    () => allJobs.some((j) => j.status === 'running' || j.status === 'queued'),
    [allJobs],
  );

  // Re-edit: restores historical turn parameters into composer
  const handleReEdit = useCallback((job: Job, _asset: Asset | null) => {
    const version = ++draftVersion.current;
    void jobToReEditDraft(job, id => adapter.getAsset(id), () => adapter.listKreaLoras()).then(draft => {
      if (version !== draftVersion.current) return;
      setHandoff({ conversationId: currentConversationId, draft });
      toast.show(job.request_snapshot ? '已载入历史生成参数' : '旧记录缺少完整快照，已回填可用字段；请核对默认参数', job.request_snapshot ? 'success' : 'error');
    }).catch(error => { if (version === draftVersion.current) toast.show(error instanceof Error ? error.message : '历史任务恢复失败', 'error'); });
  }, [adapter, toast, currentConversationId]);

  useEffect(() => {
    if (conversations.supported && !conversations.current) return;
    let alive = true;
    if (handoffJobId) {
      void adapter.getJob(handoffJobId).then(job => {
        if (!alive) return;
        if (!job) throw new Error('这条创作记录已不可用，请从资产库重新选择素材。');
        handleReEdit(job, null);
      }).catch(error => { if (alive) toast.show(error instanceof Error ? error.message : '历史任务恢复失败', 'error'); });
    } else if (handoffAssetId) {
      void adapter.getAsset(handoffAssetId).then(asset => {
        if (!alive) return;
        if (!asset || asset.kind !== 'image') throw new Error('参考图片已不可用，请从资产库重新选择图片。');
        if (handoffMode === 'edit' || handoffMode === 'video') {
          setHandoff({ conversationId: currentConversationId, asset, mode: handoffMode });
        } else session.useAsComposerReference(asset);
      }).catch(error => { if (alive) toast.show(error instanceof Error ? error.message : '素材载入失败，请重新选择。', 'error'); });
    }
    return () => { alive = false; };
  }, [adapter, handoffAssetId, handoffJobId, handoffMode, conversations.current?.conversation_id, conversations.supported, handleReEdit, session.useAsComposerReference, toast]);

  // Regenerate: Brand new Job with new seed & GPU run, never overwrites
  const handleRegenerate = useCallback(async (job: Job) => {
    try {
      if (job.type === 'generate_video') {
        // Video regenerate submits a fresh job
        await adapter.submitJob('generate_video', {
          conversation_id: conversations.current?.conversation_id,
          prompt: ('prompt' in job.input ? job.input.prompt : '') || '',
          quality: ('quality' in job.input ? job.input.quality : 'hd') || 'hd',
          aspect_ratio: ('aspect_ratio' in job.input ? job.input.aspect_ratio : '16:9') || '16:9',
          source_asset_id: ('source_asset_id' in job.input ? job.input.source_asset_id : '') || '',
          model_id: ('model_id' in job.input ? job.input.model_id : undefined),
          resolution: ('resolution' in job.input ? (job.input as any).resolution : undefined),
          duration_sec: ('duration_sec' in job.input ? (job.input as any).duration_sec : undefined),
          frames: ('frames' in job.input ? (job.input as any).frames : undefined),
        });
      } else {
        await adapter.regenerateJob(job.job_id, conversations.current?.conversation_id);
      }
      await refreshJobs();
      toast.show('已开始再次生成', 'success');
    } catch (err) {
      toast.show(err instanceof Error ? err.message : '再次生成失败', 'error');
    }
  }, [adapter, refreshJobs, toast, conversations.current?.conversation_id]);

  // Make Video from image
  const handleMakeVideo = useCallback((asset: Asset) => {
    setHandoff({ conversationId: currentConversationId, asset, mode: 'video' });
    toast.show('已设为视频首帧', 'success');
  }, [toast, currentConversationId]);

  // Edit Image
  const handleEditImage = useCallback((asset: Asset) => {
    setHandoff({ conversationId: currentConversationId, asset, mode: 'image' });
    toast.show('已载入图片', 'success');
  }, [toast, currentConversationId]);

  // Use as reference
  const handleUseAsReference = useCallback((asset: Asset) => {
    if (asset.kind !== 'image') { toast.show('只有图片可用作参考图', 'error'); return; }
    session.useAsComposerReference(asset);
    session.addRecentAsset(asset.asset_id);
    toast.show('已加入参考', 'success');
  }, [session, toast]);

  // Upscale image or video
  const handleUpscale = useCallback(async (assetId: string, scale: 2 | 4 = 2, kind?: 'image' | 'video') => {
    try {
      await adapter.submitJob('upscale', { source_asset_id: assetId, scale, kind, conversation_id: conversations.current?.conversation_id });
      await refreshJobs();
      toast.show('超分任务已提交', 'success');
    } catch (err) {
      toast.show(err instanceof Error ? err.message : '超分提交失败', 'error');
    }
  }, [adapter, refreshJobs, toast, conversations.current?.conversation_id]);

  // Save image or video
  const handleSaveMedia = useCallback(async (asset: Asset) => {
    setSavingMedia(true);
    try {
      const outcome = await saveImage(asset);
      if (outcome === 'downloaded') toast.show('已发起原文件下载', 'success');
      else if (outcome === 'shared') toast.show('已打开系统分享', 'success');
    } catch {
      toast.show('保存失败', 'error');
    } finally {
      setSavingMedia(false);
    }
  }, [toast]);

  const deletingRecords = useRef(new Set<string>());
  const deleteRecord = useCallback(async (job: Job) => {
    if (deletingRecords.current.has(job.job_id) || ['running', 'queued'].includes(job.status)) return;
    deletingRecords.current.add(job.job_id);
    try {
      const outputs = (job.output_asset_ids || []).filter(id => !job.retired_output_asset_ids?.includes(id));
      if (outputs.length && !adapter.changeAssetLibrary) throw new Error('当前后端不支持删除作品');
      for (const id of outputs) await adapter.changeAssetLibrary!(id, 'retire', { jobId: job.job_id });
      await hideRecord(job.job_id);
      toast.show('已删除作品', 'success');
    } catch (err) {
      toast.show(err instanceof Error ? err.message : '删除失败', 'error');
    } finally { deletingRecords.current.delete(job.job_id); }
  }, [adapter, hideRecord, toast]);

  // Cancel in-flight job
  const handleCancelJob = useCallback(async (jobId: string) => {
    try {
      const cancelled = await cancelJob(jobId);
      if (cancelled?.status === 'cancelled') {
        toast.show('已停止任务', 'success');
        // The shared job list also powers the audit views. Only hide creation history when the adapter can preserve those records.
        if (adapter.capabilities?.hide_creation_record_only) void hideRecord(jobId).catch(() => {});
      } else {
        toast.show('任务已结束，未执行取消', 'error');
      }
    } catch {
      toast.show('停止失败', 'error');
    }
  }, [adapter, cancelJob, hideRecord, toast]);

  // Retry failed job
  const handleRetryJob = useCallback(async (job: Job) => {
    try {
      const created = await retryJob(job.job_id);
      if (!created) {
        toast.show('当前后端不支持重试', 'error');
        return;
      }
      toast.show('正在重试任务…', 'success');
    } catch {
      toast.show('重试失败', 'error');
    }
  }, [retryJob, toast]);

  return (
    <div
      className={[
        'desktop-workbench',
        conversations.supported && !conversations.current ? 'has-portal' : '',
        jobs.some(job => job.status !== 'cancelled') ? 'has-works' : 'is-empty',
        !isNarrow && sidebarCollapsed ? 'is-sidebar-collapsed' : '',
        isNarrow ? 'is-narrow-layout' : '',
        isNarrow && mobileDrawerOpen ? 'is-drawer-open' : '',
      ].filter(Boolean).join(' ')}
      data-testid="desktop-workbench"
    >
      {isNarrow && mobileDrawerOpen && (
        <div
          className="desktop-sidebar-backdrop"
          data-testid="sidebar-backdrop"
          aria-hidden="true"
          onClick={() => setMobileDrawerOpen(false)}
        />
      )}
      {/* 1. Narrow Left Navigation */}
      <DesktopSidebar
        activeNav={activeNav}
        onNavChange={setActiveNav}
        onHome={conversations.goHome}
        onNewCreation={conversations.supported ? () => { setCreatingConversation(true); setActiveNav('create'); } : undefined}
        onOpenPresets={() => setPresetsModalOpen(true)}
        gpuBusy={gpuBusy}
        collapsed={!isNarrow && sidebarCollapsed}
        isDrawer={isNarrow}
        drawerOpen={mobileDrawerOpen}
        onCloseDrawer={() => setMobileDrawerOpen(false)}
        onToggleCollapse={handleToggleSidebar}
        onOpenTasks={() => setTasksModalOpen(true)}
      >
        <DesktopHistoryRail conversations={conversations.conversations} jobs={allJobs} assets={recentAssets}
          selectedId={conversations.isDraft ? null : (conversations.current?.conversation_id ?? null)}
          onSelect={(id) => { conversations.select(id); closeDrawerIfNarrow(); }}
          busy={conversationBusy} error={conversations.error}
          onCreate={conversations.supported ? () => { setCreatingConversation(true); setActiveNav('create'); closeDrawerIfNarrow(); } : undefined}
          onDelete={setConversationDelete}
          onRename={item => {setConversationRename(item);setConversationTitle(item.title);}} />
      </DesktopSidebar>

      {/* 2. Main Content Area */}
      <div className="desktop-workbench__main">
        {/* Top Header */}
        <DesktopHeader
          workspaceId={session.workspaceId}
          imageService={imageService}
          onCheckService={() => void checkService()}
          viewMode={viewMode}
          onSwitchViewMode={onSwitchViewMode}
          sidebarOpen={sidebarOpen}
          onToggleSidebar={handleToggleSidebar}
          onHome={conversations.goHome}
          conversationTitle={conversations.isDraft ? '新创作' : conversations.current?.title}
          isNarrow={isNarrow}
          jobs={allJobs}
          onOpenTasks={() => setTasksModalOpen(true)}
        />

        {/* Center Continuous Creation Feed */}
        <div ref={viewportRef} className="desktop-workbench__viewport" data-testid="desktop-workbench-viewport">
          <div className="desktop-workbench__content">
            {jobsError && <p role="alert">任务加载失败：{jobsError}<button className="desktop-btn" onClick={() => void refreshJobs()}>重新加载</button></p>}
            {conversations.supported && !conversations.current ? <WorkbenchPortal showEntryCards={false} onCreate={() => setCreatingConversation(true)} /> : <DesktopStream
              jobs={jobs}
              recentAssets={recentAssets}
              onExpandMedia={setExpandedAsset}
              onReEdit={handleReEdit}
              onRegenerate={handleRegenerate}
              onMakeVideo={handleMakeVideo}
              onEditImage={handleEditImage}
              onUseAsReference={handleUseAsReference}
              onUpscale={handleUpscale}
              onSaveMedia={handleSaveMedia}
              onViewDetails={(job, asset) => setDetailsJob({ job, asset })}
              onDeleteRecord={job => { void deleteRecord(job); }}
              onCancelJob={handleCancelJob}
              onRetryJob={adapter.capabilities?.retry_job === false ? undefined : handleRetryJob}
              onSelectInspiration={(insp) => {
                setReEditDraft({
                  prompt: insp,
                  mode: 'image',
                  modelId: 'qwen21_stock_t2i',
                  aspectRatio: '16:9',
                  quality: 'hd',
                  count: 1,
                  sourceTurnId: '',
                  isInspiration: true,
                  summary: insp,
                });
              }}
            />}
          </div>
        </div>

        {/* 3. Fixed Bottom Operation Center (Composer) */}
        {(!conversations.supported || conversations.current) && <DesktopComposer
          key={conversations.composerKey}
          conversationId={conversations.current?.conversation_id}
          conversationReady={!conversations.supported || !!conversations.current}
          resolveConversationId={conversations.supported ? conversations.ensureConversation : undefined}
          presetsVersion={presetsVersion}
          onSubmitted={refreshCreation}
          workspaceId={session.workspaceId}
          reEditDraft={reEditDraft}
          onExitReEdit={() => setReEditDraft(null)}
          onOpenManagePresets={(tab) => { setPresetsTab(tab); setPresetsModalOpen(true); }}
          gpuBusy={gpuBusy}
          externalTargetAsset={externalTargetAsset}
          externalTargetMode={externalTargetMode}
        />}
      </div>

      {creatingConversation && <NewCreationProjectDialog onClose={() => setCreatingConversation(false)} onCreate={conversations.create} />}
      {/* Modals & Dialogs */}
      <Lightbox
        asset={expandedAsset && !deletedAssets.has(expandedAsset.asset_id) ? expandedAsset : null}
        onClose={() => setExpandedAsset(null)}
        onSave={(asset) => void handleSaveMedia(asset)}
        saving={savingMedia}
        saveLabel="保存原图"
      />

      <DesktopDetailsModal
        open={detailsJob !== null}
        job={detailsJob?.job ?? null}
        asset={detailsJob?.asset ?? null}
        onClose={() => setDetailsJob(null)}
      />

      <DesktopPresetsModal
        initialTab={presetsTab}
        open={presetsModalOpen}
        onClose={() => setPresetsModalOpen(false)}
        onDirectiveChange={(group, id, enabled) => {
          if (reEditDraft) return;
          const workspaceId = session.workspaceId;
          if (!enabled && loadLastUsedConfig(workspaceId)[group].directiveId !== id) return;
          updateLastUsedConfig(workspaceId, { [group]: { directiveId: enabled ? id : null } }, adapter);
        }}
        onPresetsChanged={() => setPresetsVersion((v) => v + 1)}
      />

      <DesktopTasksModal
        isOpen={tasksModalOpen}
        onClose={() => { setTasksModalOpen(false); setActiveNav('create'); }}
        jobs={allJobs}
        onCancelJob={handleCancelJob}
        onRetryJob={adapter.capabilities?.retry_job === false ? undefined : handleRetryJob}
        onViewResult={(job) => setDetailsJob({ job, asset: null })}
      />

      {conversationRename && <div className="desktop-conversation-dialog-backdrop">
        <form className="desktop-conversation-dialog" role="dialog" aria-modal="true" aria-label="重命名对话" onSubmit={event => {
          event.preventDefault(); void runConversationAction(async () => { await conversations.rename(conversationRename.conversation_id, conversationTitle); setConversationRename(null); });
        }}>
          <h2>重命名对话</h2>
          <input autoFocus aria-label="对话标题" maxLength={80} value={conversationTitle} onChange={event=>setConversationTitle(event.target.value)} />
          <div><button type="button" disabled={conversationBusy} onClick={()=>setConversationRename(null)}>取消</button><button type="submit" disabled={conversationBusy || !conversationTitle.trim()}>保存</button></div>
        </form>
      </div>}
      <ConfirmDialog open={!!conversationDelete} title="删除对话"
        body={`确定删除「${conversationDelete?.title ?? ''}」吗？`}
        confirmLabel="删除" busy={conversationBusy} onCancel={()=>setConversationDelete(null)}
        onConfirm={()=>void runConversationAction(async()=>{await conversations.remove(conversationDelete!.conversation_id);setConversationDelete(null);})}
        testId="desktop-conversation-delete" />


    </div>
  );
}
