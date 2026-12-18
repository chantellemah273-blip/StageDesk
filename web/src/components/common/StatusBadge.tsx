import type { JobStatus } from '../../types/domain';
import { JOB_STATUS_LABELS } from '../../config/presets';

export function StatusBadge({ status }: { status: JobStatus }) {
  return (
    <span className={`status-badge status-badge--${status}`}>
      {JOB_STATUS_LABELS[status] ?? status}
    </span>
  );
}
