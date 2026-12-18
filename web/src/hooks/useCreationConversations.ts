import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useBackend } from '../context/BackendContext';
import type { CreationConversation, Job } from '../types/domain';

export const isCanvasJob = (job: Job) => job.request_snapshot?.source_surface === 'canvas' || job.input.source_surface === 'canvas';

export function useCreationConversations(jobs: Job[]) {
  const adapter = useBackend();
  const [params, setParams] = useSearchParams();
  const [conversations, setConversations] = useState<CreationConversation[]>([]);
  const [error, setError] = useState('');
  const sequence = useRef(0);
  const supported = !!adapter.listCreationConversations;
  const refresh = useCallback(async () => {
    if (!adapter.listCreationConversations) return;
    const request = ++sequence.current;
    try { const rows = await adapter.listCreationConversations(); if (request === sequence.current) { setConversations(rows); setError(''); } }
    catch (e) { if (request === sequence.current) setError(e instanceof Error ? e.message : '项目加载失败'); }
  }, [adapter]);
  const bindingKey = jobs.map(j => `${j.job_id}:${j.conversation_id || ''}`).join('|');
  useEffect(() => { void refresh(); return () => { ++sequence.current; }; }, [refresh, bindingKey]);
  const current = conversations.find(c => c.conversation_id === params.get('conversation')) ?? null;
  const select = useCallback((id: string) => setParams(previous => {
    const next = new URLSearchParams(previous);
    if (previous.has('conversation')) { next.delete('asset'); next.delete('job'); next.delete('mode'); }
    next.set('conversation', id); return next;
  }), [setParams]);
  const goHome = useCallback(() => setParams(new URLSearchParams()), [setParams]);
  const ensureConversation = useCallback(async () => {
    if (!supported) return undefined;
    if (!current) throw new Error('请先创建或选择创作项目');
    return current.conversation_id;
  }, [supported, current]);
  const create = useCallback(async (title: string) => {
    if (!title.trim() || !adapter.createCreationConversation) throw new Error('请输入项目名称');
    ++sequence.current; // A slow initial list must not replace the newly created project.
    const created = await adapter.createCreationConversation(title.trim());
    setConversations(previous => [{ ...created, job_ids: created.job_ids ?? [] }, ...previous.filter(c => c.conversation_id !== created.conversation_id)]);
    select(created.conversation_id);
  }, [adapter, select]);
  const rename = useCallback(async (id: string, title: string) => { await adapter.renameCreationConversation?.(id, title); await refresh(); }, [adapter, refresh]);
  const remove = useCallback(async (id: string) => {
    await adapter.deleteCreationConversation?.(id);
    if (current?.conversation_id === id) goHome();
    await refresh();
  }, [adapter, current, goHome, refresh]);
  const chatJobs = jobs.filter(j => !isCanvasJob(j));
  return { conversations, current, supported, error, refresh, select, goHome, ensureConversation, create, rename, remove,
    isDraft: false, composerKey: current?.conversation_id ?? 'hub',
    jobs: !supported ? chatJobs : !current ? [] : chatJobs.filter(j => j.conversation_id === current.conversation_id || (current.job_ids ?? []).includes(j.job_id)),
  };
}
