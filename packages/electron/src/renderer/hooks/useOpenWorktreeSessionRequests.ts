import { useEffect } from 'react';
import { store } from '@nimbalyst/runtime/store';
import { errorNotificationService } from '../services/ErrorNotificationService';
import { openWorktreeSessionActionAtom, SessionRefusedError } from '../store/actions/sessionHistoryActions';

/**
 * #1959: the Git panel's branch switcher asks to open the worktree session
 * that already has a branch checked out, instead of switching to it. Its menu
 * closes as it asks, so a failure can only be shown from here.
 */
export function useOpenWorktreeSessionRequests(setActiveMode: (mode: 'agent') => void): void {
  useEffect(() => {
    const handleOpenWorktreeSession = async (event: CustomEvent<{ worktreeId?: string }>) => {
      const worktreeId = event.detail?.worktreeId;
      if (!worktreeId) return;
      try {
        const sessionId = await store.set(openWorktreeSessionActionAtom, worktreeId);
        if (sessionId) setActiveMode('agent');
      } catch (error) {
        console.error('[App] Failed to open worktree session:', error);
        errorNotificationService.showError(
          'Could not open a session for this branch',
          error instanceof SessionRefusedError ? error.message : 'The session could not be opened. Check the logs for details.',
        );
      }
    };
    window.addEventListener('nimbalyst:open-worktree-session', handleOpenWorktreeSession as unknown as EventListener);
    return () => window.removeEventListener('nimbalyst:open-worktree-session', handleOpenWorktreeSession as unknown as EventListener);
  }, [setActiveMode]);
}
