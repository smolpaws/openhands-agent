import { metricsSnapshot } from '../llm/metrics.js';
import { endRootSpan, type RootSpan } from '../observability/index.js';
import type { WorkspaceCompletionRegistration } from '../workspace/completion-callback.js';
import type { ConversationState } from './state.js';

export abstract class ConversationLifecycle {
  abstract readonly state: ConversationState;
  protected abstract readonly workspace: WorkspaceCompletionRegistration | undefined;
  protected abstract readonly rootSpan: RootSpan | null;
  private cleanupState: 'open' | 'closing' | 'closed' = 'open';

  get cleanupInitiated(): boolean { return this.cleanupState !== 'open'; }
  get cleanupComplete(): boolean { return this.cleanupState === 'closed'; }

  close(): void {
    if (this.cleanupInitiated) return;
    this.cleanupState = 'closing';
    try {
      this.workspace?.registerCost(metricsSnapshot(this.state.stats).accumulated_cost);
    } catch { /* Cost reporting is best effort, using only the local state. */ }
    endRootSpan(this.rootSpan);
    this.cleanupState = 'closed';
  }
}
