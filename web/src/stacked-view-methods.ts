import type { FileDiff } from '../../node_modules/@pierre/diffs/dist/components/FileDiff.js';
import type {
  CodeView,
  CodeViewLineSelection,
  CodeViewOptions,
} from '../../node_modules/@pierre/diffs/dist/components/CodeView.js';
import type { OnDiffLineClickProps } from '../../node_modules/@pierre/diffs/dist/managers/InteractionManager.js';
import type {
  AnnotationSide,
  CodeViewDiffItem,
  CodeViewItem,
  DiffLineAnnotation,
  FileDiffMetadata,
  FileContents,
  SelectedLineRange,
} from '../../node_modules/@pierre/diffs/dist/types.js';
import { DiscussionError, type Discussion } from './discussions';
import { el, clearEl } from './dom';
import { buildCommentForm, type CommentFormAction } from './comment-form';
import { MOD_KEY_LABEL } from './platform';
import {
  commentDisplayText,
  commentEndLine,
  type CommentLine,
  type ReviewComment,
} from './comments';
import { fetchJSON } from './api';
import type { ReviewNote } from './review-notes';
import type { AppConfig, AppContext, DiffFile, DiffLine, Side } from './types/app';

type StackedAnnotation =
  | { kind: 'comment'; comment: ReviewComment; index: number }
  | { kind: 'review-note'; thread: ReviewNote[] }
  | { kind: 'discussion'; discussion: Discussion }
  | { kind: 'draft'; draft: StackedDraft };

// With `discussion`, saving converts that thread into the comment.
type StackedDraft = {
  file: string;
  line: CommentLine;
  side: Side;
  discussion?: Discussion;
  body?: string;
  summarizing?: boolean;
  error?: string;
  textarea?: HTMLTextAreaElement;
};

const STACKED_EXPANSION_LINES = 30;

// Update recycled controls after every render, before Firefox starts its hover timer.
function updateExpandTooltips(container: HTMLElement) {
  container.shadowRoot?.querySelectorAll<HTMLElement>('[data-expand-button]').forEach((button) => {
    const wrapper = button.closest('[data-separator-wrapper]');
    const countText = wrapper?.querySelector('[data-unmodified-lines]')?.textContent ?? '';
    const count = Number(countText.match(/\d+/)?.[0]);
    if (!Number.isFinite(count) || count < 1) {
      button.removeAttribute('title');
      return;
    }
    const lines = button.hasAttribute('data-expand-all-button')
      ? count
      : Math.min(count, STACKED_EXPANSION_LINES);
    button.title = `Expand ${lines} ${lines === 1 ? 'line' : 'lines'}`;
  });
}

const DIFFS_THEME = { dark: 'pierre-dark', light: 'pierre-light' } as const;

function themeTypeFor(themeName: string): 'light' | 'dark' {
  const base = window.UI_THEME_DEFS?.[themeName]?.base ?? themeName;
  return base === 'vs' || base === 'hc-light' ? 'light' : 'dark';
}

type ParsePatchFiles =
  typeof import('../../node_modules/@pierre/diffs/dist/utils/parsePatchFiles.js').parsePatchFiles;
type ParseDiffFromFile =
  typeof import('../../node_modules/@pierre/diffs/dist/utils/parseDiffFromFile.js').parseDiffFromFile;
type DiffsRuntime = {
  CodeView: typeof import('../../node_modules/@pierre/diffs/dist/components/CodeView.js').CodeView;
  parsePatchFiles: ParsePatchFiles;
  parseDiffFromFile: ParseDiffFromFile;
  getOrCreateWorkerPoolSingleton: typeof import('../../node_modules/@pierre/diffs/dist/worker/getOrCreateWorkerPoolSingleton.js').getOrCreateWorkerPoolSingleton;
};

let diffsRuntimePromise: Promise<DiffsRuntime> | null = null;

function loadDiffsRuntime(): Promise<DiffsRuntime> {
  diffsRuntimePromise ??= Promise.all([
    import('../../node_modules/@pierre/diffs/dist/components/CodeView.js'),
    import('../../node_modules/@pierre/diffs/dist/utils/parsePatchFiles.js'),
    import('../../node_modules/@pierre/diffs/dist/utils/parseDiffFromFile.js'),
    import('../../node_modules/@pierre/diffs/dist/worker/getOrCreateWorkerPoolSingleton.js'),
  ]).then(([codeView, patchParser, fileParser, workerPool]) => ({
    CodeView: codeView.CodeView,
    parsePatchFiles: patchParser.parsePatchFiles,
    parseDiffFromFile: fileParser.parseDiffFromFile,
    getOrCreateWorkerPoolSingleton: workerPool.getOrCreateWorkerPoolSingleton,
  }));
  return diffsRuntimePromise;
}

function createDiffsWorker() {
  return new Worker('/assets/app/diffs-worker.js', { type: 'module' });
}

export class StackedViewMethods {
  declare files: AppContext['files'];
  declare commentManager: AppContext['commentManager'];
  declare discussionManager: AppContext['discussionManager'];
  declare agentAttached: boolean;
  declare reviewNoteManager: AppContext['reviewNoteManager'];
  declare isStacked: boolean;
  declare isInline: boolean;
  declare currentCommitIdx: AppContext['currentCommitIdx'];
  declare commitLoadGeneration: AppContext['commitLoadGeneration'];
  declare seriesInfo: AppContext['seriesInfo'];
  declare config: AppContext['config'];
  declare diff: AppContext['diff'];
  declare renderReviewNotes: () => void;
  declare renderFileList: () => void;
  declare currentFileIndex: number;
  declare currentFileIsCommit: boolean;
  declare buildDiscussionNode: (discussion: Discussion) => HTMLElement;
  declare deleteDiscussion: AppContext['deleteDiscussion'];
  declare summarizeDiscussion: AppContext['summarizeDiscussion'];
  declare buildReviewNoteThreadNode: (thread: ReviewNote[]) => HTMLElement;
  declare editor: AppContext['editor'];
  declare _commitViewEl: HTMLElement | null;
  declare loadFile: AppContext['loadFile'];
  declare fetchFilePair: AppContext['fetchFilePair'];
  declare fileCacheKey: AppContext['fileCacheKey'];
  declare resetFileView: AppContext['resetFileView'];

  private stackedCodeView: CodeView<StackedAnnotation> | null;
  // CodeView.setOptions replaces every option, so keep the full set to change one.
  private stackedViewOptions: CodeViewOptions<StackedAnnotation, undefined> | null;
  private stackedItems: Map<string, CodeViewDiffItem<StackedAnnotation>>;
  private stackedFileMetadata: Map<string, FileDiffMetadata>;
  private stackedDraft: StackedDraft | null;
  private stackedItemVersion: number;
  private stackedScrollUnsubscribe: (() => void) | null;
  private stackedRenderToken: number;
  private stackedHydrations: Map<string, Promise<void>>;
  private stackedInstances: Map<string, FileDiff<StackedAnnotation>>;
  private revealedStackedAnnotations: Map<string, Set<string>>;
  private stackedLastRangeSelection: CodeViewLineSelection | null;
  private stackedFileScrollOffsets?: Map<string, number>;

  showStackedView() {
    this.resetFileView();
    this.isStacked = true;
    const editor = document.getElementById('editor-container');
    const stacked = document.getElementById('stacked-container');
    if (editor) {
      editor.style.display = 'none';
    }
    if (stacked) {
      stacked.style.display = '';
      this.renderStackedView();
    }
    this.updateStackedToggleLabel();
    this.persistStackedPref(true);
  }

  hideStackedView() {
    this.isStacked = false;
    this.clearStackedView();
    const editor = document.getElementById('editor-container');
    const stacked = document.getElementById('stacked-container');
    if (editor) {
      editor.style.display = '';
    }
    if (stacked) {
      stacked.style.display = 'none';
    }
    this.updateStackedToggleLabel();
    this.persistStackedPref(false);
    if (!this.currentFileIsCommit && this.files.length > 0) {
      void this.loadFile(this.currentFileIndex);
    }
  }

  private updateStackedToggleLabel() {
    const toggle = document.getElementById('toggle-stacked');
    if (!toggle) {
      return;
    }
    toggle.classList.toggle('active', this.isStacked);
    const label = this.isStacked
      ? 'Stacked files; switch to file by file'
      : 'File by file; switch to stacked files';
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
    toggle.innerHTML = this.isStacked
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="3" width="16" height="7" rx="1"/><rect x="4" y="14" width="16" height="7" rx="1"/><path d="M7 6.5h8M7 17.5h8"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="1"/><path d="M7 8h10M7 12h8M7 16h10"/></svg>';
    toggle.setAttribute('aria-pressed', String(this.isStacked));
  }

  private persistStackedPref(value: boolean) {
    this.config.stacked_view = value;
    fetchJSON<AppConfig>('/api/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(this.config),
    }).catch(() => {
      /* best effort */
    });
  }

  toggleStackedView() {
    if (this.isStacked) {
      this.hideStackedView();
    } else {
      this.showStackedView();
    }
  }

  openStackedSearch(): boolean {
    if (!this.isStacked || this.currentFileIsCommit || !this.stackedCodeView) {
      return false;
    }
    this.stackedCodeView.openSearch({ mode: 'find', scope: 'all' });
    return true;
  }

  private stackedTopForFile(file: DiffFile) {
    if (file.is_binary) {
      return document.getElementById(this.stackedSectionId(file.path))?.offsetTop ?? null;
    }
    return this.stackedCodeView?.getTopForItem(this.stackedItemId(file.path)) ?? null;
  }

  async scrollToFileInStacked(index: number) {
    if (!this.isStacked) {
      return;
    }
    const file = this.files[index];
    if (!file) {
      return;
    }
    const previousFile = this.files[this.currentFileIndex];
    const view = this.stackedCodeView;
    if (view && previousFile && !this.currentFileIsCommit) {
      const previousTop = view.getTopForItem(this.stackedItemId(previousFile.path));
      if (previousTop !== undefined) {
        const offset = Math.max(0, view.getScrollTop() - previousTop);
        (this.stackedFileScrollOffsets ??= new Map()).set(
          this.fileCacheKey(previousFile.path),
          offset,
        );
      }
    }
    this.currentFileIndex = index;
    this.currentFileIsCommit = false;
    if (this._commitViewEl) {
      this._commitViewEl.style.display = 'none';
    }
    const stackedContainer = document.getElementById('stacked-container');
    if (stackedContainer) {
      stackedContainer.style.display = '';
    }
    this.renderFileList();
    // Switching commits from the commit-message view skips rendering the
    // stacked view, so build it on first use.
    if (!this.stackedCodeView && stackedContainer && !stackedContainer.hasChildNodes()) {
      const generation = this.commitLoadGeneration;
      await this.renderStackedView();
      if (
        !this.isStacked ||
        this.currentFileIsCommit ||
        this.currentFileIndex !== index ||
        generation !== this.commitLoadGeneration
      ) {
        return;
      }
    }
    const anchor = document.getElementById(this.stackedSectionId(file.path));
    if (file.is_binary) {
      anchor?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (this.stackedCodeView) {
      this.stackedCodeView.scrollTo({
        type: 'item',
        id: this.stackedItemId(file.path),
        align: 'start',
        offset: -(this.stackedFileScrollOffsets?.get(this.fileCacheKey(file.path)) ?? 0),
        behavior: 'instant',
      });
      return;
    }
    anchor?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async revealLineInStacked(index: number, side: Side, line: number) {
    await this.scrollToFileInStacked(index);
    const file = this.files[index];
    if (!file || !this.isStacked || this.currentFileIsCommit || this.currentFileIndex !== index) {
      return;
    }
    const view = this.stackedCodeView;
    const { parseDiffFromFile } = await loadDiffsRuntime();
    await this.hydrateStackedFile(file, parseDiffFromFile);
    if (
      view !== this.stackedCodeView ||
      !this.isStacked ||
      this.currentFileIsCommit ||
      this.currentFileIndex !== index
    ) {
      return;
    }
    view?.render(true);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (
      view !== this.stackedCodeView ||
      this.currentFileIsCommit ||
      this.currentFileIndex !== index
    ) {
      return;
    }
    const instance = this.stackedInstances.get(file.path);
    if (instance) {
      this.revealStackedLine(instance, line, this.toAnnotationSide(side));
    }
    view?.scrollTo({
      type: 'line',
      id: this.stackedItemId(file.path),
      lineNumber: line,
      side: this.toAnnotationSide(side),
      align: 'center',
      behavior: 'instant',
    });
  }

  // revealLine expands expansionLineCount lines past the target; keep that to a few lines.
  private revealStackedLine(
    instance: FileDiff<StackedAnnotation>,
    line: number,
    side: AnnotationSide,
  ) {
    const options = instance.options;
    instance.options = { ...options, expansionLineCount: 3 };
    try {
      instance.revealLine(line, side);
    } finally {
      instance.options = options;
    }
  }

  clearStackedView() {
    this.stackedItemVersion ??= 0;
    this.stackedScrollUnsubscribe?.();
    this.stackedScrollUnsubscribe = null;
    this.stackedCodeView?.cleanUp();
    this.stackedCodeView = null;
    this.stackedViewOptions = null;
    this.stackedItems = new Map();
    this.stackedFileMetadata = new Map();
    this.stackedHydrations = new Map();
    this.stackedInstances = new Map();
    this.revealedStackedAnnotations = new Map();
    this.stackedLastRangeSelection = null;
    this.stackedDraft = null;
    this.stackedRenderToken = (this.stackedRenderToken ?? 0) + 1;
    const container = document.getElementById('stacked-container');
    if (container) {
      clearEl(container);
    }
  }

  async renderStackedView() {
    const container = document.getElementById('stacked-container');
    if (!container) {
      return;
    }
    this.clearStackedView();
    const renderToken = this.stackedRenderToken;
    const generation = this.commitLoadGeneration;

    if (!this.files.length) {
      container.appendChild(el('div', { className: 'stacked-empty', text: 'No files changed.' }));
      return;
    }

    const { CodeView, parsePatchFiles, parseDiffFromFile, getOrCreateWorkerPoolSingleton } =
      await loadDiffsRuntime();
    if (
      !this.isStacked ||
      !container.isConnected ||
      renderToken !== this.stackedRenderToken ||
      generation !== this.commitLoadGeneration
    ) {
      return;
    }

    const codeViewRoot = el('div', { className: 'stacked-code-view' });
    container.appendChild(codeViewRoot);
    const binaryFiles = this.files.filter((file) => file.is_binary);

    const items = this.files
      .map((file) => this.buildCodeViewItem(file, parsePatchFiles))
      .filter((item): item is CodeViewDiffItem<StackedAnnotation> => !!item);
    if (!items.length) {
      if (binaryFiles.length) {
        codeViewRoot.appendChild(
          el('div', {
            className: 'stacked-empty',
            text: 'This review contains only binary files.',
          }),
        );
        binaryFiles.forEach((file) => codeViewRoot.appendChild(this.renderBinaryFileNotice(file)));
      } else {
        codeViewRoot.appendChild(
          el('div', { className: 'stacked-empty', text: 'No renderable text changes.' }),
        );
      }
      return;
    }

    const workerPool = getOrCreateWorkerPoolSingleton({
      poolOptions: {
        workerFactory: createDiffsWorker,
        poolSize: Math.min(Math.max(navigator.hardwareConcurrency ?? 4, 2), 6),
        totalASTLRUCacheSize: 64,
      },
      highlighterOptions: {
        theme: DIFFS_THEME,
        lineDiffType: 'word-alt',
        maxLineDiffLength: 1000,
        tokenizeMaxLineLength: 1000,
      },
    });
    const options: CodeViewOptions<StackedAnnotation, undefined> = {
      diffStyle: this.stackedDiffStyle(),
      overflow: this.config.word_wrap ? 'wrap' : 'scroll',
      theme: DIFFS_THEME,
      themeType: themeTypeFor(this.config.color_scheme),
      lineHoverHighlight: 'both',
      hunkSeparators: 'line-info-basic',
      itemMetrics: { hunkSeparatorHeight: 24, diffHeaderHeight: 36 },
      collapsedContextThreshold: 1,
      expansionLineCount: STACKED_EXPANSION_LINES,
      stickyHeaders: true,
      enableLineSelection: true,
      renderHeaderMetadata: (fileDiff) => this.buildHeaderMetadata(this.fileForPath(fileDiff.name)),
      onLineNumberClick: (props, context) =>
        this.showStackedDraft(this.pathFromCodeViewContext(context), props),
      onSelectedLinesChange: (selection) => this.rememberStackedSelection(selection),
      onLineSelected: (range, context) =>
        this.showStackedDraftFromSelection(this.pathFromCodeViewContext(context), range),
      renderAnnotation: (annotation) =>
        this.renderStackedAnnotation(annotation as DiffLineAnnotation<StackedAnnotation>),
      // Expanding unmodified lines needs the full file contents, so load
      // them for every file the virtualizer renders.
      onPostRender: (node, instance, phase, context) => {
        const path = this.pathFromCodeViewContext(context);
        if (phase === 'unmount') {
          this.stackedInstances.delete(path);
          return;
        }
        updateExpandTooltips(node);
        if (!('revealLine' in instance)) {
          return;
        }
        this.stackedInstances.set(path, instance);
        // Defer expansion until the current render has finished committing.
        queueMicrotask(() => {
          if (this.stackedInstances.get(path) !== instance) {
            return;
          }
          if (this.stackedFileMetadata.get(path)?.isPartial) {
            return;
          }
          let revealed = this.revealedStackedAnnotations.get(path);
          if (!revealed) {
            revealed = new Set();
            this.revealedStackedAnnotations.set(path, revealed);
          }
          for (const annotation of this.stackedAnnotationsForFile(path)) {
            const metadata = annotation.metadata!;
            const id =
              metadata.kind === 'comment'
                ? `comment:${metadata.index}`
                : metadata.kind === 'review-note'
                  ? `note:${metadata.thread[0]!.id ?? metadata.thread[0]!.body}`
                  : metadata.kind === 'discussion'
                    ? `discussion:${metadata.discussion.id}`
                    : 'draft';
            const key = JSON.stringify([id, annotation.side, annotation.lineNumber]);
            if (revealed.has(key)) {
              continue;
            }
            revealed.add(key);
            this.revealStackedLine(instance, annotation.lineNumber, annotation.side);
          }
        });
        void this.hydrateStackedFile(
          this.files.find((file) => file.path === path),
          parseDiffFromFile,
        );
      },
      unsafeCSS: this.stackedDiffsCss(),
    };
    const view = new CodeView<StackedAnnotation>(options, workerPool);
    // Render ahead so syntax highlighting starts before lines enter the viewport.
    view.config.overscrollSize = 1200;
    this.stackedCodeView = view;
    this.stackedViewOptions = options;
    view.setup(codeViewRoot);
    view.setItems(items);
    view.render(true);
    if (binaryFiles.length) {
      binaryFiles.forEach((file) => container.appendChild(this.renderBinaryFileNotice(file)));
    }
    this.stackedScrollUnsubscribe = view.subscribeToScroll((scrollTop) => {
      this.syncCurrentFileFromStackedScroll(scrollTop);
    });
  }

  previewStackedTheme(theme: string) {
    if (!this.stackedCodeView || !this.stackedViewOptions) {
      return;
    }
    this.stackedViewOptions = { ...this.stackedViewOptions, themeType: themeTypeFor(theme) };
    this.stackedCodeView.setOptions(this.stackedViewOptions);
  }

  updateStackedDiffStyle() {
    if (!this.stackedCodeView || !this.stackedViewOptions) {
      return;
    }
    this.revealedStackedAnnotations.clear();
    this.stackedViewOptions = { ...this.stackedViewOptions, diffStyle: this.stackedDiffStyle() };
    this.stackedCodeView.setOptions(this.stackedViewOptions);
  }

  private stackedDiffStyle() {
    return this.isInline ? 'unified' : 'split';
  }

  private buildCodeViewItem(
    file: DiffFile,
    parsePatchFiles: ParsePatchFiles,
  ): CodeViewDiffItem<StackedAnnotation> | null {
    if (file.is_binary) {
      return null;
    }
    const metadata = this.toPatchDiffsMetadata(file, parsePatchFiles);
    if (!metadata) {
      return null;
    }

    this.stackedFileMetadata.set(file.path, metadata);
    const item: CodeViewDiffItem<StackedAnnotation> = {
      id: this.stackedItemId(file.path),
      type: 'diff',
      fileDiff: metadata,
      annotations: this.stackedAnnotationsForFile(file.path),
      version: ++this.stackedItemVersion,
    };
    this.stackedItems.set(file.path, item);
    return item;
  }

  private async hydrateStackedFile(
    file: DiffFile | undefined,
    parseDiffFromFile: ParseDiffFromFile,
  ) {
    if (!file || file.is_binary) {
      return;
    }
    const pending = this.stackedHydrations.get(file.path);
    if (pending) {
      return pending;
    }
    const hydration = this.hydrateStackedFileContents(file, parseDiffFromFile);
    this.stackedHydrations.set(file.path, hydration);
    return hydration;
  }

  private async hydrateStackedFileContents(file: DiffFile, parseDiffFromFile: ParseDiffFromFile) {
    const renderToken = this.stackedRenderToken;
    const generation = this.commitLoadGeneration;
    const view = this.stackedCodeView;
    const metadata = await this.toFullFileDiffsMetadata(file, parseDiffFromFile);
    if (
      !metadata ||
      !this.isStacked ||
      renderToken !== this.stackedRenderToken ||
      generation !== this.commitLoadGeneration ||
      view !== this.stackedCodeView
    ) {
      return;
    }

    const existing = this.stackedItems.get(file.path);
    if (!existing) {
      return;
    }
    const nextItem: CodeViewDiffItem<StackedAnnotation> = {
      ...existing,
      fileDiff: metadata,
      annotations: this.stackedAnnotationsForFile(file.path),
      version: ++this.stackedItemVersion,
    };
    this.revealedStackedAnnotations.delete(file.path);
    this.stackedFileMetadata.set(file.path, metadata);
    this.stackedItems.set(file.path, nextItem);
    if (this.stackedCodeView?.updateItem(nextItem)) {
      this.stackedCodeView.render(true);
    }
  }

  private async toFullFileDiffsMetadata(
    file: DiffFile,
    parseDiffFromFile: ParseDiffFromFile,
  ): Promise<FileDiffMetadata | null> {
    const cacheKey = this.fileCacheKey(file.path);
    let pair;
    try {
      pair = await this.fetchFilePair(file.path);
    } catch {
      return null;
    }

    if (!pair.old && !pair.new) {
      return null;
    }

    // @pierre/diffs splitWithNewlines skips the last line when it lacks a
    // trailing newline, causing an out-of-bounds lineIndex in the renderer.
    // Normalise both sides so the content always ends with \n.
    const normalise = (s: string) => (s && !s.endsWith('\n') ? s + '\n' : s);
    const oldFile: FileContents = {
      name: file.old_path ?? file.path,
      contents: normalise(pair.old),
      cacheKey: `${cacheKey}:old`,
    };
    const newFile: FileContents = {
      name: file.path,
      contents: normalise(pair.new),
      cacheKey: `${cacheKey}:new`,
    };

    try {
      return parseDiffFromFile(oldFile, newFile);
    } catch {
      return null;
    }
  }

  private toPatchDiffsMetadata(
    file: DiffFile,
    parsePatchFiles: ParsePatchFiles,
  ): FileDiffMetadata | null {
    if (!file.hunks.length) {
      return null;
    }
    const parsed = parsePatchFiles(this.toUnifiedPatch(file), {
      cacheKeyPrefix: `lrv:${this.fileCacheKey(file.path)}@${this.commitLoadGeneration}`,
    })[0]?.files[0];
    return parsed ?? null;
  }

  private buildHeaderMetadata(file: DiffFile): HTMLElement {
    const { additions, deletions } = this.fileDelta(file);
    const meta = el('span', { className: 'stacked-file-meta' });
    if (additions > 0) {
      meta.appendChild(el('span', { className: 'delta-add', text: `+${additions}` }));
    }
    if (deletions > 0) {
      meta.appendChild(el('span', { className: 'delta-del', text: `-${deletions}` }));
    }
    if (file.status !== 'modified') {
      meta.appendChild(
        el('span', {
          className: `stacked-file-status status-${file.status}`,
          text: file.status[0]?.toUpperCase() ?? '?',
          attrs: { title: file.status },
        }),
      );
    }
    return meta;
  }

  private renderBinaryFileNotice(file: DiffFile): HTMLElement {
    return el(
      'div',
      { className: 'stacked-binary-file', attrs: { id: this.stackedSectionId(file.path) } },
      [
        el('div', { className: 'stacked-binary-title', text: file.path }),
        el('div', {
          className: 'stacked-binary-body',
          text: `${file.status[0]?.toUpperCase() ?? '?'}${file.status.slice(1)} binary file. Text diff is unavailable.`,
        }),
      ],
    );
  }

  private showStackedDraft(file: string, props: OnDiffLineClickProps) {
    if (!file) {
      return;
    }
    const side = this.fromAnnotationSide(props.annotationSide);
    this.stackedDraft = {
      file,
      line: this.stackedSelectedLine(file, props.lineNumber, side),
      side,
    };
    this.renderStackedComments();
  }

  showStackedDiscussionDraft(discussion: Discussion) {
    this.stackedDraft = {
      file: discussion.file,
      line: discussion.line,
      side: discussion.side,
      discussion,
    };
    this.renderStackedComments();
  }

  discardStackedDiscussionDraft(discussionId: string) {
    if (this.stackedDraft?.discussion?.id === discussionId) {
      this.stackedDraft = null;
      this.stackedLastRangeSelection = null;
      this.stackedCodeView?.clearSelectedLines({ notify: false });
    }
  }

  private showStackedDraftFromSelection(file: string, range: SelectedLineRange | null) {
    if (!file || !range) {
      return;
    }
    const startSide = range.side ? this.fromAnnotationSide(range.side) : null;
    const endSide = range.endSide ? this.fromAnnotationSide(range.endSide) : startSide;
    if (!startSide || startSide !== endSide) {
      return;
    }
    const start = Math.min(range.start, range.end);
    const end = Math.max(range.start, range.end);
    this.stackedDraft = {
      file,
      line: start === end ? start : [start, end],
      side: startSide,
    };
    this.renderStackedComments();
  }

  private stackedSelectedLine(file: string, clickedLine: number, side: Side): CommentLine {
    const current = this.commentLineFromStackedSelection(
      this.stackedCodeView?.getSelectedLines(),
      file,
      clickedLine,
      side,
    );
    if (Array.isArray(current)) {
      return current;
    }
    return (
      this.commentLineFromStackedSelection(
        this.stackedLastRangeSelection,
        file,
        clickedLine,
        side,
      ) ??
      current ??
      clickedLine
    );
  }

  private rememberStackedSelection(selection: CodeViewLineSelection | null) {
    if (this.isStackedRangeSelection(selection)) {
      this.stackedLastRangeSelection = selection;
    }
  }

  private commentLineFromStackedSelection(
    selected: CodeViewLineSelection | null | undefined,
    file: string,
    clickedLine: number,
    side: Side,
  ): CommentLine | null {
    const startSide = selected?.range.side ? this.fromAnnotationSide(selected.range.side) : null;
    const endSide = selected?.range.endSide
      ? this.fromAnnotationSide(selected.range.endSide)
      : startSide;
    if (
      !selected ||
      selected.id !== this.stackedItemId(file) ||
      startSide !== side ||
      endSide !== side
    ) {
      return clickedLine;
    }

    const start = Math.min(selected.range.start, selected.range.end);
    const end = Math.max(selected.range.start, selected.range.end);
    if (clickedLine < start || clickedLine > end) {
      return null;
    }
    return start === end ? start : [start, end];
  }

  private isStackedRangeSelection(
    selection: CodeViewLineSelection | null,
  ): selection is CodeViewLineSelection {
    return !!selection && selection.range.start !== selection.range.end;
  }

  renderStackedComments() {
    if (!this.isStacked) {
      return;
    }
    const draft = this.stackedDraft;
    const previousTextarea = draft?.textarea;
    const wasFocused = previousTextarea && document.activeElement === previousTextarea;
    for (const [path, item] of this.stackedItems) {
      const nextItem = {
        ...item,
        annotations: this.stackedAnnotationsForFile(path),
        version: ++this.stackedItemVersion,
      };
      this.stackedItems.set(path, nextItem);
      if (!this.stackedCodeView?.updateItem(nextItem)) {
        continue;
      }
    }
    this.stackedCodeView?.render(true);
    const textarea = draft?.textarea;
    // Agent updates can replace an annotation while the user is typing in it.
    if (wasFocused && textarea?.isConnected && textarea !== previousTextarea) {
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(
        previousTextarea.selectionStart,
        previousTextarea.selectionEnd,
        previousTextarea.selectionDirection,
      );
    }
  }

  private renderStackedAnnotation(annotation: DiffLineAnnotation<StackedAnnotation>) {
    const metadata = annotation.metadata;
    if (!metadata) {
      return undefined;
    }
    if (metadata.kind === 'draft') {
      return this.buildDraftAnnotation(metadata.draft);
    }
    if (metadata.kind === 'discussion') {
      const wrap = el('div', { className: 'stacked-annotation' });
      wrap.appendChild(this.buildDiscussionNode(metadata.discussion));
      return wrap;
    }
    if (metadata.kind === 'review-note') {
      const wrap = el('div', {
        className: `stacked-annotation stacked-review-note-${metadata.thread[0]!.side}`,
      });
      wrap.appendChild(this.buildReviewNoteThreadNode(metadata.thread));
      return wrap;
    }
    return this.buildCommentAnnotation(metadata.comment, metadata.index);
  }
  private buildDraftAnnotation(draft: StackedDraft) {
    const { discussion } = draft;
    const reset = () => {
      if (this.stackedDraft !== draft) {
        return;
      }
      this.stackedDraft = null;
      this.stackedLastRangeSelection = null;
      this.stackedCodeView?.clearSelectedLines({ notify: false });
      this.renderStackedComments();
    };
    const doSave = async (body: string) => {
      const commitIdx = this.seriesInfo?.is_series ? this.currentCommitIdx : undefined;
      if (discussion) {
        await this.deleteDiscussion(discussion);
      }
      const comment: ReviewComment = {
        file: draft.file,
        line: draft.line,
        side: draft.side,
        body,
      };
      this.commentManager.addComment(
        commitIdx === undefined ? comment : { ...comment, commit_idx: commitIdx },
      );
      reset();
    };
    const summarize: CommentFormAction = {
      label: 'Summarize',
      className: 'summarize-btn',
      busyLabel: 'Summarizing…',
      busy: draft.summarizing,
      needsText: false,
      run: async () => {
        draft.summarizing = true;
        delete draft.error;
        try {
          draft.body = await this.summarizeDiscussion(discussion!);
        } catch (err) {
          draft.error =
            err instanceof DiscussionError && err.status === 409
              ? 'No agent is listening any more'
              : 'Failed to request a summary. Try again.';
        } finally {
          delete draft.summarizing;
        }
        // Sending the request re-rendered the draft, so render it again with the result.
        if (this.stackedDraft === draft) {
          this.renderStackedComments();
        }
      },
    };
    const discuss: CommentFormAction = {
      label: 'Discuss',
      className: 'discuss-btn',
      failure: 'Failed to send discussion. Try again.',
      altShortcut: {
        hint: `${MOD_KEY_LABEL}+Alt+Enter to discuss`,
        enabled: () => this.agentAttached,
      },
      run: async (body) => {
        await this.discussionManager.send({
          file: draft.file,
          line: draft.line,
          side: draft.side,
          body,
        });
        reset();
      },
    };
    const form = buildCommentForm({
      className: 'stacked-comment-form',
      placeholder: 'Add a comment...',
      // Keep the text in the draft so a re-render doesn't lose it.
      value: draft.body,
      error: draft.error,
      submit: { label: 'Save', run: doSave },
      alternatives: [discussion ? summarize : discuss],
      onCancel: reset,
      onInput: (text) => {
        draft.body = text;
      },
    });
    const firstRender = !draft.textarea;
    draft.textarea = form.textarea;
    // Only opening the draft should scroll it into view.
    if (firstRender) {
      queueMicrotask(() => {
        if (this.stackedDraft === draft && form.textarea.isConnected) {
          form.textarea.focus();
        }
      });
    }
    return form.root;
  }

  private buildCommentAnnotation(comment: ReviewComment, index: number) {
    const reply = comment.in_reply_to;
    const box = el('div', {
      className: reply ? 'stacked-comment-box stacked-comment-reply' : 'stacked-comment-box',
    });
    const meta = reply
      ? el('div', {
          className: 'stacked-comment-meta',
          text: `Reply${reply.author ? ` to ${reply.author}` : ''}`,
        })
      : null;
    const body = el('div', {
      className: 'stacked-comment-body',
      text: commentDisplayText(comment),
    });
    const actions = el('div', { className: 'stacked-comment-actions-row' });
    const edit = el('button', { className: 'stacked-comment-edit btn-secondary', text: 'Edit' });
    const del = el('button', { className: 'stacked-comment-del btn-danger', text: 'Delete' });

    edit.addEventListener('click', () => {
      const form = buildCommentForm({
        className: 'stacked-comment-form',
        value: comment.body,
        submit: {
          label: 'Save',
          run: (newBody) => this.commentManager.updateComment(index, newBody),
        },
        alternatives: [
          {
            label: 'Delete',
            variant: 'danger',
            className: 'delete-btn',
            needsText: false,
            run: () => this.commentManager.removeComment(index),
          },
        ],
        onCancel: () => this.renderStackedComments(),
      });
      box.replaceChildren(...(meta ? [meta] : []), form.root);
      form.textarea.focus();
    });
    del.addEventListener('click', () => this.commentManager.removeComment(index));

    actions.append(edit, del);
    box.append(...(meta ? [meta] : []), body, actions);
    return box;
  }

  private stackedAnnotationsForFile(path: string): DiffLineAnnotation<StackedAnnotation>[] {
    const annotations: DiffLineAnnotation<StackedAnnotation>[] = [];
    const pushComment = ({ comment, index }: { comment: ReviewComment; index: number }) => {
      annotations.push({
        side: this.toAnnotationSide(comment.side),
        lineNumber: commentEndLine(comment),
        metadata: { kind: 'comment', comment, index },
      });
    };
    // Each thread is followed by the replies to its notes, then come the other comments.
    const comments = this.commentManager.getCommentsForFileIndexed(path);
    const replies = new Map<string, typeof comments>();
    const others: typeof comments = [];
    comments.forEach((entry) => {
      const id = entry.comment.in_reply_to?.id;
      if (id) {
        replies.set(id, [...(replies.get(id) ?? []), entry]);
      } else {
        others.push(entry);
      }
    });
    this.reviewNoteManager.getThreadsForFile(path).forEach((thread) => {
      const root = thread[0]!;
      annotations.push({
        side: this.toAnnotationSide(root.side),
        lineNumber: commentEndLine(root),
        metadata: { kind: 'review-note', thread },
      });
      for (const note of thread) {
        if (note.id) {
          replies.get(note.id)?.forEach(pushComment);
          replies.delete(note.id);
        }
      }
    });
    // Replies whose note is gone still show, as ordinary comments.
    [...others, ...[...replies.values()].flat()].forEach(pushComment);
    this.discussionManager.getForFile(path).forEach((discussion) => {
      annotations.push({
        side: this.toAnnotationSide(discussion.side),
        lineNumber: commentEndLine(discussion),
        metadata: { kind: 'discussion', discussion },
      });
    });
    if (this.stackedDraft?.file === path) {
      annotations.push({
        side: this.toAnnotationSide(this.stackedDraft.side),
        lineNumber: Array.isArray(this.stackedDraft.line)
          ? this.stackedDraft.line[1]
          : this.stackedDraft.line,
        metadata: { kind: 'draft', draft: this.stackedDraft },
      });
    }
    return annotations;
  }

  private syncCurrentFileFromStackedScroll(scrollTop: number) {
    if (!this.files.length) {
      return;
    }
    let bestIdx = this.currentFileIndex;
    let bestTop = Number.NEGATIVE_INFINITY;
    this.files.forEach((file, index) => {
      const top = this.stackedTopForFile(file);
      if (top == null || top > scrollTop + 32 || top < bestTop) {
        return;
      }
      bestTop = top;
      bestIdx = index;
    });
    if (bestIdx !== this.currentFileIndex) {
      this.currentFileIndex = bestIdx;
      this.currentFileIsCommit = false;
      this.renderFileList();
    }
  }

  private toUnifiedPatch(file: DiffFile): string {
    const oldPath = file.old_path ?? file.path;
    const oldHeader = file.status === 'added' ? '/dev/null' : `a/${oldPath}`;
    const newHeader = file.status === 'deleted' ? '/dev/null' : `b/${file.path}`;
    const lines = [`diff --git a/${oldPath} b/${file.path}`];
    if (file.status === 'added') {
      lines.push('new file mode 100644');
    } else if (file.status === 'deleted') {
      lines.push('deleted file mode 100644');
    } else if (file.status === 'renamed' && file.old_path) {
      lines.push(`rename from ${file.old_path}`, `rename to ${file.path}`);
    } else if (file.status === 'copied' && file.old_path) {
      lines.push(`copy from ${file.old_path}`, `copy to ${file.path}`);
    }
    lines.push(`--- ${oldHeader}`, `+++ ${newHeader}`);
    for (const hunk of file.hunks) {
      const oldCount = hunk.lines.filter((line) => line.type !== 'add').length;
      const newCount = hunk.lines.filter((line) => line.type !== 'delete').length;
      lines.push(`@@ -${hunk.old_start ?? 0},${oldCount} +${hunk.new_start ?? 0},${newCount} @@`);
      for (const line of hunk.lines) {
        lines.push(`${this.diffLinePrefix(line)}${line.content ?? ''}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }

  private diffLinePrefix(line: DiffLine) {
    if (line.type === 'add') {
      return '+';
    }
    if (line.type === 'delete') {
      return '-';
    }
    return ' ';
  }

  private fileDelta(file: DiffFile) {
    let additions = 0;
    let deletions = 0;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.type === 'add') {
          additions += 1;
        } else if (line.type === 'delete') {
          deletions += 1;
        }
      }
    }
    return { additions, deletions };
  }

  private toAnnotationSide(side: Side): AnnotationSide {
    return side === 'new' ? 'additions' : 'deletions';
  }

  private fromAnnotationSide(side: AnnotationSide): Side {
    return side === 'additions' ? 'new' : 'old';
  }

  private stackedSectionId(path: string) {
    return `stacked-file-${path.replace(/[^a-zA-Z0-9_-]+/g, '-')}`;
  }

  private stackedItemId(path: string) {
    return `file:${path}`;
  }

  private pathFromCodeViewContext(context: unknown): string {
    const id = (context as { item?: { id?: string } } | undefined)?.item?.id ?? '';
    return id.startsWith('file:') ? id.slice('file:'.length) : id;
  }

  private fileForPath(path: string): DiffFile {
    return this.files.find((file) => file.path === path) ?? this.files[0]!;
  }

  private stackedDiffsCss() {
    return `
      :host {
        --diffs-font-family: var(--font-mono);
        --diffs-font-features: ${this.config.ligatures ? 'normal' : '"liga" 0, "calt" 0'};
        --diffs-light-bg: var(--bg-primary);
        --diffs-dark-bg: var(--bg-primary);
        --diffs-light: var(--text-primary);
        --diffs-dark: var(--text-primary);
        --diffs-fg-number-override: var(--text-secondary);
        --diffs-bg-context-override: color-mix(in srgb, var(--bg-primary) 88%, var(--text-primary));
        --diffs-bg-context-gutter-override: color-mix(in srgb, var(--bg-primary) 84%, var(--text-primary));
        --diffs-bg-separator-override: color-mix(in srgb, var(--bg-primary) 78%, var(--text-primary));
        --diffs-bg-buffer-override: color-mix(in srgb, var(--bg-primary) 92%, var(--text-primary));
        --diffs-bg-selection-override: var(--accent-color);
        --diffs-bg-selection-number-override: var(--accent-color);
      }
      [data-diffs-header="default"] {
        min-height: calc(1lh + (var(--diffs-gap-block, var(--diffs-gap-fallback)) * 2));
        box-shadow: inset 0 -1px var(--border-color), 0 2px 4px color-mix(in srgb, var(--text-primary) 12%, transparent);
      }
      [data-separator="line-info-basic"] { height: 24px; }
      [data-separator="line-info-basic"] [data-expand-button] svg { width: 12px; height: 12px; }
      [data-line-annotation] { padding: 8px 12px; }
      [data-interactive-line-numbers] { cursor: pointer; }
    `;
  }
}
