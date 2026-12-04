import { DiscussionError } from './discussions';
import { el } from './dom';
import { MOD_KEY_LABEL } from './platform';

export type CommentFormAction = {
  label: string;
  // Extra classes, e.g. `discuss-btn` so CSS can hide it without an agent.
  className?: string;
  variant?: 'primary' | 'secondary' | 'danger';
  // Run with the trimmed text. Throwing shows the error under the textarea.
  run: (text: string) => void | Promise<void>;
  // Actions such as Delete or Summarize don't need any text.
  needsText?: boolean;
  // Shown, with the button disabled, while `run` is pending.
  busyLabel?: string;
  // Start busy, for a request that outlives a re-render of the form.
  busy?: boolean | undefined;
  // Message for failures other than a missing agent; defaults to the error's own.
  failure?: string;
  // Mod+Alt+Enter runs this action while `enabled` allows it.
  altShortcut?: { hint: string; enabled: () => boolean };
};

export type CommentFormOptions = {
  className: string;
  title?: string | undefined;
  placeholder?: string | undefined;
  value?: string | undefined;
  error?: string | undefined;
  submit: CommentFormAction;
  // Set apart after Save and Cancel: Discuss, Delete, Summarize.
  alternatives?: CommentFormAction[];
  onCancel: () => void;
  // Called whenever the form's height changes, so the host can relayout.
  onLayout?: () => void;
  onInput?: (text: string) => void;
  // Grow the textarea with its content instead of letting it be resized.
  autoGrow?: boolean;
};

export type CommentForm = {
  root: HTMLElement;
  textarea: HTMLTextAreaElement;
  setValue: (text: string) => void;
  resize: () => void;
};

// The message a form shows when an action fails.
export const errorText = (err: unknown, failure?: string) => {
  if (err instanceof DiscussionError && err.status === 409) {
    return 'No agent is listening any more';
  }
  if (failure) {
    return failure;
  }
  return err instanceof Error && err.message ? err.message : 'Something went wrong. Try again.';
};

// The comment form shared by new comments, comment edits, note replies, note
// edits and discussion follow-ups, in both the Monaco and stacked views. The
// caller places `root` and removes it; actions decide when the form is done.
export function buildCommentForm(options: CommentFormOptions): CommentForm {
  const root = el('div', { className: `comment-form ${options.className}` });
  const title = options.title ? el('h3', { text: options.title }) : null;
  const textarea = el('textarea', {
    className: `comment-form-text${options.autoGrow ? ' comment-form-autogrow' : ''}`,
    attrs: { placeholder: options.placeholder },
  });
  textarea.value = options.value ?? '';
  const error = el('div', { className: 'comment-error' });
  error.textContent = options.error ?? '';
  error.hidden = !options.error;
  const layout = () => options.onLayout?.();
  const resize = () => {
    if (options.autoGrow) {
      textarea.style.height = 'auto';
      textarea.style.height = `${textarea.scrollHeight}px`;
    }
    layout();
  };

  const button = (action: CommentFormAction, extra: string) => {
    const node = el('button', {
      className: `btn-${action.variant ?? 'secondary'} ${extra} ${action.className ?? ''}`.trim(),
      text: action.busy ? (action.busyLabel ?? action.label) : action.label,
      attrs: { disabled: action.busy },
    });
    const run = async () => {
      const text = textarea.value.trim();
      if ((action.needsText ?? true) && !text) {
        textarea.focus();
        return;
      }
      if (node.disabled) {
        return;
      }
      node.disabled = true;
      if (action.busyLabel) {
        node.textContent = action.busyLabel;
      }
      error.hidden = true;
      try {
        await action.run(text);
      } catch (err) {
        error.textContent = errorText(err, action.failure);
        error.hidden = false;
      } finally {
        node.disabled = false;
        node.textContent = action.label;
        layout();
      }
    };
    node.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void run();
    });
    return { node, run };
  };

  const submit = button({ variant: 'primary', ...options.submit }, 'save-btn');
  const cancel = el('button', {
    className: 'btn-secondary cancel-btn',
    text: 'Cancel',
  });
  cancel.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    options.onCancel();
  });
  const alternatives = (options.alternatives ?? []).map((action) => ({
    action,
    ...button(action, ''),
  }));
  const altShortcut = alternatives.find(({ action }) => action.altShortcut);
  const hints = alternatives.flatMap(({ action }) =>
    action.altShortcut
      ? [el('span', { className: 'shortcut-hint discuss-hint', text: action.altShortcut.hint })]
      : [],
  );

  textarea.addEventListener('input', () => {
    options.onInput?.(textarea.value);
    if (options.autoGrow) {
      resize();
    }
  });
  textarea.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      options.onCancel();
    } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.altKey) {
        void submit.run();
      } else if (altShortcut?.action.altShortcut?.enabled()) {
        void altShortcut.run();
      }
    }
  });

  const alt = alternatives.length
    ? el('div', { className: 'comment-actions-alt' }, [
        ...alternatives.map(({ node }) => node),
        ...hints,
      ])
    : null;
  root.append(
    ...(title ? [title] : []),
    textarea,
    error,
    el('div', { className: 'comment-form-actions' }, [
      submit.node,
      cancel,
      alt,
      el('span', {
        className: 'shortcut-hint save-hint',
        text: `${MOD_KEY_LABEL}+Enter to ${options.submit.label.toLowerCase()}`,
      }),
    ]),
  );
  return {
    root,
    textarea,
    resize,
    setValue: (text) => {
      textarea.value = text;
      options.onInput?.(text);
      resize();
    },
  };
}

// A comment form appended to `container`, removed again on Cancel, Escape or
// a successful submit. A second open on the same container is ignored.
export function openInlineReplyForm(
  container: HTMLElement,
  options: {
    submitLabel: string;
    placeholder?: string | undefined;
    value?: string | undefined;
    onSubmit: (text: string) => void | Promise<void>;
    onLayout: () => void;
    onClose?: () => void;
  },
) {
  if (container.querySelector(':scope > .inline-reply')) {
    return;
  }
  const close = () => {
    form.root.remove();
    options.onLayout();
    options.onClose?.();
  };
  const form = buildCommentForm({
    className: 'inline-reply',
    placeholder: options.placeholder,
    value: options.value,
    submit: {
      label: options.submitLabel,
      run: async (text) => {
        await options.onSubmit(text);
        close();
      },
    },
    onCancel: close,
    onLayout: options.onLayout,
  });
  container.appendChild(form.root);
  options.onLayout();
  form.textarea.focus();
}
