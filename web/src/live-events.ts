import { fetchJSON } from './api';
import type { ReviewNote } from './review-notes';
import type { AgentState, AppContext } from './types/app';

export function startLiveEvents(
  app: Pick<AppContext, 'reviewNoteManager' | 'setAgentState' | 'agentState'>,
): void {
  let source: EventSource;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelay = 1000;
  let pending: ReviewNote[] | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let fetching = false;
  let refreshAgain = false;

  const merge = () => {
    timer = null;
    if (!pending) {
      return;
    }
    if (document.querySelector('.inline-reply')) {
      timer = setTimeout(merge, 500);
      return;
    }
    app.reviewNoteManager.mergeNotes(pending);
    pending = null;
  };

  const refresh = async () => {
    if (fetching) {
      refreshAgain = true;
      return;
    }
    fetching = true;
    try {
      do {
        refreshAgain = false;
        pending = await fetchJSON<ReviewNote[]>('/api/review-notes');
        if (timer === null) {
          merge();
        }
      } while (refreshAgain);
    } catch (error) {
      console.warn('Failed to load live review notes', error);
    } finally {
      fetching = false;
    }
  };

  const connect = () => {
    retryTimer = null;
    source = new EventSource('/api/events');
    source.addEventListener('open', () => {
      retryDelay = 1000;
    });
    // On connect the server sends the current agent state and notes version.
    source.addEventListener('agent', (e) => app.setAgentState(JSON.parse(e.data) as AgentState));
    source.addEventListener('error', () => {
      app.setAgentState({
        ...app.agentState,
        attached: false,
        busy: app.agentState.launch === 'running',
      });
      // Firefox gives up for good when a stream is interrupted mid-response
      // instead of reconnecting, so open a new one.
      if (source.readyState === EventSource.CLOSED && retryTimer === null) {
        retryTimer = setTimeout(connect, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30000);
      }
    });
    source.addEventListener('notes', () => void refresh());
  };
  connect();
  window.addEventListener('pagehide', () => {
    source.close();
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  });
  // A page restored from the back/forward cache comes back with a closed stream.
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      retryDelay = 1000;
      connect();
    }
  });
}
