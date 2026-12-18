import { useState } from 'react';
import type { Asset, Job, CreationConversation } from '../../types/domain';
import { DesktopDropdown } from './DesktopDropdown';
import { AssetThumb } from '../common/AssetThumb';

export function DesktopHistoryRail({
  conversations,
  jobs,
  assets,
  selectedId,
  onSelect,
  onDelete,
  onRename,
  error,
}: {
  conversations: CreationConversation[];
  jobs: Job[];
  assets: Asset[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onDelete: (item: CreationConversation) => void;
  onRename: (item: CreationConversation) => void;
  onCreate?: () => void;
  busy?: boolean;
  error?: string;
}) {
  const [menuId, setMenuId] = useState<string | null>(null);

  return (
    <section className="desktop-history-rail desktop-history-rail--integrated" aria-label="对话与创作记录">
      <div className="desktop-history-rail__heading">最近</div>
      <div className="desktop-history-rail__list">
        {conversations.map((conversation) => {
          const jobIds = Array.isArray(conversation.job_ids) ? conversation.job_ids : [];
          const related = jobs.filter((j) => jobIds.includes(j.job_id));
          const title = conversation.title;
          const asset = assets.find((a) => related.some((j) => j.output_asset_ids?.includes(a.asset_id)));
          const active = related.find((j) => j.status === 'running' || j.status === 'queued');
          const isCurrent = selectedId === conversation.conversation_id;

          return (
            <div
              key={conversation.conversation_id}
              className={`desktop-history-item ${isCurrent ? 'is-current' : ''}`}
            >
              <button
                type="button"
                className="desktop-history-item__select"
                aria-current={isCurrent ? 'true' : undefined}
                title={title}
                onClick={() => onSelect(conversation.conversation_id)}
              >
                {asset && (
                  <span className="desktop-history-item__thumb">
                    <AssetThumb assetId={asset.asset_id} asset={asset} size="small" />
                  </span>
                )}
                {active && <span className="desktop-history-item__dot is-running" aria-hidden="true" />}
                <span className="desktop-history-item__title">{title}</span>
              </button>
              <DesktopDropdown
                isOpen={menuId === conversation.conversation_id}
                onClose={() => setMenuId(null)}
                preferredPlacement="bottom"
                align="left"
                minWidth={168}
                trigger={
                  <button
                    type="button"
                    className="desktop-history-item__more"
                    title="更多"
                    aria-label={`更多操作：${title}`}
                    aria-expanded={menuId === conversation.conversation_id}
                    onClick={() =>
                      setMenuId(menuId === conversation.conversation_id ? null : conversation.conversation_id)
                    }
                  >
                    <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true">
                      <circle cx="5" cy="12" r="1.6" />
                      <circle cx="12" cy="12" r="1.6" />
                      <circle cx="19" cy="12" r="1.6" />
                    </svg>
                  </button>
                }
              >
                <button
                  type="button"
                  className="desktop-dropdown__item"
                  onClick={() => {
                    setMenuId(null);
                    onRename(conversation);
                  }}
                >
                  重命名
                </button>
                <button
                  type="button"
                  className="desktop-dropdown__item desktop-dropdown__item--danger"
                  onClick={() => {
                    setMenuId(null);
                    onDelete(conversation);
                  }}
                >
                  删除对话
                </button>
              </DesktopDropdown>
            </div>
          );
        })}
        {!conversations.length && (
          <p className="desktop-history-rail__empty">暂无创作记录</p>
        )}
      </div>
      {error && (
        <p className="desktop-history-rail__note" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
