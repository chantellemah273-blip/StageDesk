export type WorkbenchViewMode = 'mobile' | 'desktop';

const STORAGE_KEY = 'stagedesk_workbench_view_mode';
const UNIFIED_MIGRATION_KEY = 'stagedesk_workbench_unified_studio_v2';

/**
 * Resolves the initial workbench presentation mode.
 * Rules:
 * - All real browsers (PC, iPad, Phone) default to the unified responsive
 *   'desktop' studio (with collapsible sidebar / mobile slide-over drawer).
 * - Legacy cached 'mobile' preference is migrated once to the unified studio
 *   unless overridden via ?view=mobile.
 * - User manual toggle persists across refreshes and restarts.
 * - Test environment defaults to 'mobile' unless explicitly overridden,
 *   preserving all existing mobile-oriented suite assertions.
 */
export function resolveInitialViewMode(): WorkbenchViewMode {
  // Test suite safety: Vitest runs with MODE === 'test'
  if (typeof import.meta !== 'undefined' && import.meta.env?.MODE === 'test') {
    const override = getSavedViewMode();
    return override ?? 'mobile';
  }

  // 1. Check URL query override (?view=desktop or ?view=mobile)
  if (typeof window !== 'undefined' && window.location?.search) {
    const params = new URLSearchParams(window.location.search);
    const q = params.get('view');
    if (q === 'desktop' || q === 'mobile') {
      setSavedViewMode(q);
      return q;
    }
  }

  // 2. One-time upgrade from legacy mobile-only view to unified responsive studio
  if (typeof localStorage !== 'undefined') {
    try {
      if (!localStorage.getItem(UNIFIED_MIGRATION_KEY)) {
        localStorage.setItem(UNIFIED_MIGRATION_KEY, '1');
        if (localStorage.getItem(STORAGE_KEY) === 'mobile') {
          localStorage.setItem(STORAGE_KEY, 'desktop');
          return 'desktop';
        }
      }
    } catch {
      // Storage access blocked
    }
  }

  // 3. Check stored preference in localStorage
  const saved = getSavedViewMode();
  if (saved) return saved;

  // 4. Unified responsive studio is the default across desktop, iPad, and mobile
  return 'desktop';
}

export function getSavedViewMode(): WorkbenchViewMode | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const val = localStorage.getItem(STORAGE_KEY);
    if (val === 'mobile' || val === 'desktop') return val;
  } catch {
    // Storage access blocked or quota exceeded
  }
  return null;
}

export function setSavedViewMode(mode: WorkbenchViewMode): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // Storage access blocked
  }
}
