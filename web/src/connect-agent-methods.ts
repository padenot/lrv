import { $ } from './dom';
import { fetchAgentModels, launchAgent } from './api';
import type { AgentModels, AgentState, AppContext, LaunchRequest } from './types/app';

const storageKey = 'lrv.connect-agent';

export class ConnectAgentMethods {
  setAgentState(this: AppContext, state: AgentState): void {
    this.agentState = state;
    this.agentAttached = state.attached;
    document.body.classList.toggle('agent-attached', state.attached);
    const available = this.context?.launch_available === true;
    const active = state.attached || state.launch === 'running';
    const split = $<HTMLElement>('#connect-agent-split')!;
    const badge = $<HTMLElement>('#agent-status')!;
    $<HTMLElement>('#agent-slot')!.hidden = !available;
    split.hidden = active;
    badge.hidden = !active;
    const busy = state.busy || (!state.attached && state.launch === 'running');
    badge.classList.toggle('busy', busy);
    badge.title = busy ? 'The agent is working' : 'The agent is waiting for discussion comments';
    if (active) {
      $<HTMLElement>('#connect-agent-popover')!.hidden = true;
      $<HTMLButtonElement>('#connect-agent-options')!.setAttribute('aria-expanded', 'false');
    }
    this.updateCommitBarVisibility();
  }

  setupConnectAgent(this: AppContext): void {
    const button = $<HTMLButtonElement>('#connect-agent')!;
    const options = $<HTMLButtonElement>('#connect-agent-options')!;
    const popover = $<HTMLElement>('#connect-agent-popover')!;
    const form = $<HTMLFormElement>('#connect-agent-form')!;
    const provider = $<HTMLSelectElement>('#agent-provider')!;
    const model = $<HTMLSelectElement>('#agent-model')!;
    const customModel = $<HTMLInputElement>('#agent-model-custom')!;
    const effort = $<HTMLSelectElement>('#agent-effort')!;
    const customEffort = $<HTMLInputElement>('#agent-effort-custom')!;
    let catalogs: AgentModels = { claude: null, codex: null };
    let catalogRequest: Promise<void> | undefined;
    const error = $<HTMLElement>('#agent-launch-error')!;
    const submit = $<HTMLButtonElement>('#agent-launch-submit')!;
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || 'null') as LaunchRequest | null;
      if (saved) {
        provider.value = saved.provider === 'codex' ? 'codex' : 'claude';
        customModel.value = typeof saved.model === 'string' ? saved.model : '';
        customEffort.value = typeof saved.effort === 'string' ? saved.effort : '';
      }
    } catch {
      /* Storage may be unavailable. */
    }
    const values = (): LaunchRequest => ({
      provider: provider.value as LaunchRequest['provider'],
      model: (model.value === '__custom__' ? customModel.value : model.value).trim(),
      effort: (effort.hidden ? customEffort.value : effort.value).trim(),
    });
    const fillEfforts = (selected: string) => {
      const catalog = catalogs[provider.value as LaunchRequest['provider']];
      effort.hidden = catalog === null;
      customEffort.hidden = catalog !== null;
      customEffort.disabled = catalog !== null;
      if (!catalog) {
        customEffort.value = selected;
        return;
      }
      const chosen = catalog.models.find((entry) => entry.id === model.value);
      const efforts = chosen?.efforts ?? [
        ...new Set(catalog.models.flatMap((entry) => entry.efforts)),
      ];
      effort.replaceChildren(new Option('default', ''));
      for (const value of efforts) {
        effort.add(
          new Option(value + (value === chosen?.default_effort ? ' (default)' : ''), value),
        );
      }
      effort.value = efforts.includes(selected) ? selected : '';
    };
    const fillModels = (selected: string, selectedEffort: string) => {
      const catalog = catalogs[provider.value as LaunchRequest['provider']];
      model.replaceChildren(...(catalog ? [new Option('default', '')] : []));
      for (const entry of catalog?.models ?? []) {
        model.add(new Option(entry.label, entry.id));
      }
      model.add(new Option('Custom…', '__custom__'));
      const known = catalog?.models.some((entry) => entry.id === selected);
      model.value = !catalog || (selected && !known) ? '__custom__' : selected;
      customModel.value = known ? '' : selected;
      customModel.hidden = model.value !== '__custom__';
      customModel.disabled = customModel.hidden;
      fillEfforts(selectedEffort);
    };
    // Keep saved values usable by the direct Connect button before fetching.
    fillModels(customModel.value, customEffort.value);
    const save = () => {
      try {
        localStorage.setItem(storageKey, JSON.stringify(values()));
      } catch {
        /* Storage may be unavailable. */
      }
    };
    provider.addEventListener('change', () => {
      const previous = values();
      fillModels(previous.model, previous.effort);
    });
    model.addEventListener('change', () => {
      customModel.hidden = model.value !== '__custom__';
      customModel.disabled = customModel.hidden;
      fillEfforts(values().effort);
    });
    form.addEventListener('input', (event) => {
      if (event.target !== model && event.target !== provider) {
        save();
      }
    });
    form.addEventListener('change', save);
    const open = (message: string) => {
      popover.hidden = false;
      options.setAttribute('aria-expanded', 'true');
      error.textContent = message;
      provider.focus();
      catalogRequest ??= fetchAgentModels()
        .then((result) => {
          const current = values();
          catalogs = result;
          fillModels(current.model, current.effort);
          save();
        })
        .catch(() => {
          // Retain free-text controls when discovery is unavailable.
        });
    };
    const close = () => {
      popover.hidden = true;
      options.setAttribute('aria-expanded', 'false');
    };
    const launch = () => {
      save();
      button.disabled = true;
      submit.disabled = true;
      error.textContent = '';
      const previousState = this.agentState;
      void launchAgent(values())
        .then(() => {
          // SSE can report a fast failure before the HTTP response arrives.
          if (this.agentState === previousState) {
            this.setAgentState({
              attached: this.agentAttached,
              busy: true,
              launch: 'running',
            });
          }
          close();
        })
        .catch((reason: unknown) => {
          // Surface the failure in the options popover so it can be corrected.
          open(reason instanceof Error ? reason.message : String(reason));
        })
        .finally(() => {
          button.disabled = false;
          submit.disabled = false;
        });
    };
    button.addEventListener('click', () => {
      close();
      launch();
    });
    options.addEventListener('click', () => {
      if (popover.hidden) {
        open(this.agentState.error || '');
      } else {
        close();
      }
    });
    document.addEventListener('click', (event) => {
      if (!(event.target instanceof Node) || !button.parentElement?.contains(event.target)) {
        close();
      }
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !popover.hidden) {
        event.stopPropagation();
        close();
        options.focus();
      }
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      launch();
    });
    this.setAgentState(this.agentState);
  }
}
