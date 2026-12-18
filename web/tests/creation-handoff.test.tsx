import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import App from '../src/App';
import { MockBackendAdapter } from '../src/adapters/mock/MockBackendAdapter';
import { useJobs } from '../src/hooks/useJobs';
import { setSavedViewMode } from '../src/utils/viewMode';
import { renderWithBackend } from './utils';
import type { BackendAdapter, CreationConversation, Job } from '../src/types/domain';
import { DesktopHistoryRail } from '../src/components/desktop/DesktopHistoryRail';

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
const backend = () => new MockBackendAdapter({ seedJobs:false, enableStorage:false, useNetworkLatency:false, jobStepMs:20 });

it('conversation preview uses a video frame and does not refetch an already loaded asset', async () => {
  const adapter = backend();
  const uploaded = await adapter.uploadAsset(new File(['fixture'], 'preview.mp4', {type:'video/mp4'}), 'video');
  const asset = { ...uploaded, kind: 'video' as const, thumb_url: uploaded.url };
  const stamp = new Date().toISOString();
  const job = { job_id:'video-job', created_at:stamp, status:'completed', output_asset_ids:[asset.asset_id] } as Job;
  const row: CreationConversation = {conversation_id:'video-conversation', title:'视频创作', is_default:1,
    job_ids:[job.job_id],created_at:stamp,updated_at:stamp};
  const getAsset = vi.spyOn(adapter, 'getAsset');
  renderWithBackend(<DesktopHistoryRail conversations={[row]} jobs={[job]} assets={[asset]}
    selectedId={row.conversation_id} busy={false} onSelect={()=>{}} onDelete={()=>{}} onRename={()=>{}} />, {adapter});
  expect(screen.getByTestId('asset-thumb-video')).toHaveAttribute('src', asset.url);
  expect(getAsset).not.toHaveBeenCalled();
  adapter.dispose();
});

it.each(['image', 'edit', 'video'] as const)('Desktop accepts the asset-library %s handoff and submits the same asset', async mode => {
  const user = userEvent.setup(); const adapter = backend();
  const asset = await adapter.uploadAsset(new File(['fixture'], 'handoff.png', {type:'image/png'}), 'image');
  const submit = vi.spyOn(adapter, 'submitJob');
  setSavedViewMode('desktop');
  renderWithBackend(<App />, {route:`/work?mode=${mode}&asset=${asset.asset_id}`, adapter});
  expect((await screen.findByTestId('composer-refs-strip')).querySelector('img')).toHaveAttribute('src', asset.url);
  await user.type(screen.getByTestId('desktop-composer-input'), '交接后的创作');
  await user.click(screen.getByTestId('desktop-composer-submit'));
  await waitFor(() => expect(submit).toHaveBeenCalledWith(mode === 'video' ? 'generate_video' : 'edit_image', expect.objectContaining({ source_asset_id: asset.asset_id })));
  adapter.dispose();
});

it.each(['desktop', 'mobile'] as const)('%s restores the original request through the shared historical-draft resolver', async view => {
  const adapter = backend(); const job = await adapter.submitJob('generate_image', {prompt:'原始历史提示', model_id:'qwen21_stock_t2i', quality:'fast', aspect_ratio:'16:9', count:1});
  setSavedViewMode(view);
  renderWithBackend(<App />, {route:`/work?job=${job.job_id}`,adapter});
  await waitFor(() => expect(screen.getByTestId(view === 'desktop' ? 'desktop-composer-input' : 'composer-input')).toHaveValue('原始历史提示'));
  adapter.dispose();
});

it.each(['desktop', 'mobile'] as const)('%s never mounts the previous historical draft in a new conversation', async view => {
  const user = userEvent.setup(); const adapter = backend();
  const job = await adapter.submitJob('generate_image', {prompt:'属于旧会话的提示', model_id:'qwen21_stock_t2i', quality:'fast', aspect_ratio:'3:4',count:1});
  const row: CreationConversation = {conversation_id:'old-conversation',title:'旧会话',is_default:1,job_ids:[job.job_id],created_at:job.created_at,updated_at:job.updated_at};
  const rows = [row];
  Object.assign(adapter, {
    listCreationConversations: vi.fn(async()=>[...rows]),
    createCreationConversation: vi.fn(async()=>{const next={...row,conversation_id:'new-conversation',title:'新会话',is_default:0,job_ids:[]};rows.push(next);return next;}),
  } satisfies Pick<BackendAdapter,'listCreationConversations'|'createCreationConversation'>);
  setSavedViewMode(view);
  renderWithBackend(<App />, {route:`/work?conversation=${row.conversation_id}&job=${job.job_id}`,adapter});
  const input = view === 'desktop' ? 'desktop-composer-input' : 'composer-input';
  await waitFor(()=>expect(screen.getByTestId(input)).toHaveValue('属于旧会话的提示'));
  if (view === 'desktop') await user.click(screen.getByRole('button',{name:'新建创作',exact:true}));
  else { await user.click(screen.getByRole('button',{name:'切换会话'})); await user.click(screen.getByRole('button',{name:'＋ 开始新的创作'})); }
  await user.type(screen.getByLabelText('项目名称'), '新的项目');
  await user.click(screen.getByRole('button', { name: '创建项目', exact: true }));
  await waitFor(()=>expect(screen.getByTestId(input)).toHaveValue(''));
  expect(screen.queryByTestId('composer-refs-strip')).toBeNull(); adapter.dispose();
});

function JobProbe({name}: {name:string}) {
  const {jobs,error,refresh} = useJobs();
  return <section data-testid={name}>{jobs.map(job=>job.job_id).join(',')}<span>{error}</span><button onClick={()=>void refresh()}>刷新 {name}</button></section>;
}

it('multiple job consumers share one subscription and catch an event received during an outstanding request', async () => {
  const adapter = backend(); let event!:()=>void; let finish!:(jobs:Job[])=>void;
  const stop = vi.fn();
  vi.spyOn(adapter,'subscribe').mockImplementation((_type,callback)=> { event=()=>callback({type:'job.updated'} as never); return stop; });
  const list = vi.spyOn(adapter,'listJobs').mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;})).mockResolvedValue([{job_id:'fresh',status:'completed'} as Job]);
  const view = renderWithBackend(<><JobProbe name="a"/><JobProbe name="b"/></>,{adapter});
  expect(list).toHaveBeenCalledTimes(1);
  await act(async()=> { event(); finish([]); });
  expect(list).toHaveBeenCalledTimes(2);
  expect(screen.getByTestId('a')).toHaveTextContent('fresh');
  expect(screen.getByTestId('b')).toHaveTextContent('fresh');
  view.unmount(); expect(stop).toHaveBeenCalledTimes(1); adapter.dispose();
});

it('job read failures remain visible and the shared list recovers on refresh', async () => {
  const adapter = backend();
  vi.spyOn(adapter,'listJobs').mockRejectedValueOnce(new Error('本地服务暂时离线')).mockResolvedValue([]);
  renderWithBackend(<JobProbe name="error"/>,{adapter});
  expect(await screen.findByText('本地服务暂时离线')).toBeVisible();
  await userEvent.click(screen.getByRole('button',{name:'刷新 error'}));
  await waitFor(()=>expect(screen.queryByText('本地服务暂时离线')).toBeNull()); adapter.dispose();
});
