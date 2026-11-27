import { DiscussionError } from './discussions';
import { el } from './dom';

export type InlineReplyOptions = {
  submitLabel: string;
  placeholder?: string;
  value?: string;
  // Throwing keeps the form open and shows the error under the textarea.
  onSubmit: (text: string) => void | Promise<void>;
  // Called whenever the form's height changes, so view zones can relayout.
  onLayout: () => void;
  // Called after the form is removed, by Cancel, Escape or a successful submit.
  onClose?: () => void;
};

const errorMessage = (err: unknown) =>
  err instanceof DiscussionError && err.status === 409
    ? 'No agent is listening any more'
    : 'Failed to send. Try again.';

// The small textarea form shared by note replies, note edits and discussion
// follow-ups. It is appended to `container`; a second open is ignored.
export function openInlineReplyForm(container: HTMLElement, options: InlineReplyOptions) {
  if (container.querySelector(':scope > .inline-reply')) {
    return;
  }
  const form = el('div', { className: 'inline-reply' });
  const textarea = el('textarea', {
    className: 'inline-reply-text',
    attrs: { placeholder: options.placeholder },
  });
  textarea.value = options.value ?? '';
  const error = el('div', { className: 'comment-error' });
  error.hidden = true;
  const submit = el('button', {
    className: 'btn-primary review-note-btn',
    text: options.submitLabel,
  });
  const cancel = el('button', { className: 'btn-secondary review-note-btn', text: 'Cancel' });
  const controls = el('div', { className: 'inline-reply-actions' }, [submit, cancel]);

  const close = () => {
    form.remove();
    options.onLayout();
    options.onClose?.();
  };
  const send = async () => {
    const text = textarea.value.trim();
    if (!text || submit.disabled) {
      textarea.focus();
      return;
    }
    submit.disabled = true;
    error.hidden = true;
    try {
      await options.onSubmit(text);
      close();
    } catch (err) {
      error.textContent = errorMessage(err);
      error.hidden = false;
      submit.disabled = false;
      options.onLayout();
    }
  };

  submit.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    void send();
  });
  cancel.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    close();
  });
  textarea.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.stopPropagation();
      void send();
    }
  });

  form.append(textarea, error, controls);
  container.appendChild(form);
  options.onLayout();
  textarea.focus();
}
