import { IS_MAC } from './platform';
import { KEYBOARD_SHORTCUTS, type KeyboardAction } from './shortcuts';
import { prefersReducedMotion } from './font';
import type { AppContext, Side } from './types/app';
import type { editor } from 'monaco-editor';

export class NavigationMethods {
  declare currentWidget: AppContext['currentWidget'];
  declare isStacked: boolean;
  declare isInline: boolean;
  declare currentFileIndex: number;
  declare files: AppContext['files'];
  declare fileHunks: AppContext['fileHunks'];
  declare currentHunkIndex: AppContext['currentHunkIndex'];
  declare editor: AppContext['editor'];
  declare currentFocusedLine: AppContext['currentFocusedLine'];
  declare focusedHunkDecorationsNew: AppContext['focusedHunkDecorationsNew'];
  declare focusedHunkDecorationsOld: AppContext['focusedHunkDecorationsOld'];
  declare focusedLineDecorationsNew: AppContext['focusedLineDecorationsNew'];
  declare focusedLineDecorationsOld: AppContext['focusedLineDecorationsOld'];
  declare loadFile: (index: number) => Promise<void>;
  declare updateStackedDiffStyle: () => void;
  declare isAddedFile: AppContext['isAddedFile'];
  declare showKeyboardHelp: () => void;
  declare openStackedSearch: () => boolean;
  declare showCommentDialog: AppContext['showCommentDialog'];
  declare nextCommit: () => void;
  declare previousCommit: () => void;

  private getCurrentFile() {
    return this.files[this.currentFileIndex]!;
  }

  setupKeyboardShortcuts() {
    document.addEventListener('keydown', (e: KeyboardEvent) => {
      // Modal-specific key handlers take precedence while a modal is open.
      if (document.querySelector('.submit-modal-overlay')) {
        return;
      }

      // The composed path reaches text fields inside shadow DOM, such as stacked Find.
      const target = e.composedPath()[0];
      if (
        target instanceof HTMLElement &&
        (target.matches('input, textarea') || target.isContentEditable)
      ) {
        return;
      }

      // If a comment widget is open, disable all global shortcuts
      if (this.currentWidget !== null) {
        return;
      }

      // Match key event to shortcut
      const action = this.matchKeyboardShortcut(e);
      if (action === 'findStackedDiff') {
        if (!e.defaultPrevented && this.openStackedSearch()) {
          e.preventDefault();
        }
        return;
      }
      if (!action || !this.canRunShortcut(action)) {
        return;
      }
      if (action === 'submitLgtm' && (e.defaultPrevented || e.repeat)) {
        return;
      }

      e.preventDefault();

      // Execute action
      switch (action) {
        case 'nextFile':
          this.nextFile();
          break;
        case 'previousFile':
          this.previousFile();
          break;
        case 'toggleView':
          this.toggleView();
          break;
        case 'lineDown':
          this.moveLine(1);
          break;
        case 'lineUp':
          this.moveLine(-1);
          break;
        case 'nextHunk':
          this.nextHunk();
          break;
        case 'previousHunk':
          this.previousHunk();
          break;
        case 'openComment':
          this.openCommentOnCurrentFocus();
          break;
        case 'submitReview':
          // Goes through the button so that, with several destinations, the menu opens.
          document.getElementById('submit-review')?.click();
          break;
        case 'submitLgtm':
          document.getElementById('submit-lgtm')?.click();
          break;
        case 'showHelp':
          this.showKeyboardHelp();
          break;
        case 'clearFocus':
          this.clearFocusedHunk();
          break;
        case 'nextCommit':
          this.nextCommit();
          break;
        case 'previousCommit':
          this.previousCommit();
          break;
      }
    });
  }

  // Editor-only shortcuts do nothing in the stacked view, where the Monaco editor is
  // hidden or absent. Leave their keys to the browser (e.g. scrolling) there.
  private canRunShortcut(action: KeyboardAction) {
    const needsEditor =
      action === 'lineDown' ||
      action === 'lineUp' ||
      action === 'openComment' ||
      action === 'clearFocus';
    return !needsEditor || (!this.isStacked && !!this.editor);
  }

  toggleView() {
    this.isInline = !this.isInline;
    this.updateViewToggleLabel();
    if (this.isStacked) {
      this.updateStackedDiffStyle();
    } else {
      this.loadFile(this.currentFileIndex);
    }
  }

  updateViewToggleLabel() {
    const btn = document.getElementById('toggle-view');
    if (!btn) {
      return;
    }
    const label = this.isInline
      ? 'Inline diff; switch to side-by-side'
      : 'Side-by-side diff; switch to inline';
    btn.setAttribute('aria-label', label);
    btn.title = label;
    btn.innerHTML = this.isInline
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M6 8h12M6 12h8M6 16h10"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M12 3v18M5 8h5M5 12h4M14 8h5M14 12h4"/></svg>';
    btn.setAttribute('aria-pressed', String(this.isInline));
  }

  matchKeyboardShortcut(e: KeyboardEvent): KeyboardAction | null {
    const modKey = IS_MAC ? e.metaKey : e.ctrlKey;

    for (const shortcut of KEYBOARD_SHORTCUTS) {
      for (const keyCombo of shortcut.keys) {
        if (this.matchesKeyCombo(e, keyCombo, modKey)) {
          return shortcut.action;
        }
      }
    }
    return null;
  }

  matchesKeyCombo(e: KeyboardEvent, combo: string, modKey: boolean): boolean {
    const parts = combo.split('+');
    let needsMod = false;
    let needsShift = false;
    let needsAlt = false;
    let key = '';

    for (const part of parts) {
      if (part === 'Mod') {
        needsMod = true;
      } else if (part === 'Shift') {
        needsShift = true;
      } else if (part === 'Alt') {
        needsAlt = true;
      } else {
        key = part;
      }
    }

    // Check Mod key
    if (needsMod !== modKey) {
      return false;
    }

    // Check Alt key
    if (needsAlt !== e.altKey) {
      return false;
    }

    // Special handling for characters that naturally require Shift (like ?)
    // These should match regardless of Shift state
    const specialChars = ['?', '!', '@', '#', '$', '%', '^', '&', '*', '(', ')'];
    const isSpecialChar = specialChars.includes(key);

    // Check Shift key (but ignore for special chars)
    if (!isSpecialChar && needsShift !== e.shiftKey) {
      return false;
    }

    // Letter shortcuts use physical key positions.
    const isLetter = key.length === 1 && /[a-z]/i.test(key);
    if (isLetter) {
      const code = 'Key' + key.toUpperCase();
      return e.code === code;
    }
    // Use the character produced by the active layout for punctuation.
    return e.key === key;
  }

  nextFile() {
    if (this.currentFileIndex < this.files.length - 1) {
      this.loadFile(this.currentFileIndex + 1);
    }
  }

  previousFile() {
    if (this.currentFileIndex > 0) {
      this.loadFile(this.currentFileIndex - 1);
    }
  }

  nextHunk() {
    const file = this.getCurrentFile();
    const hunks = this.fileHunks[file.path];
    if (!hunks || hunks.length === 0) {
      this.nextFile();
      return;
    }

    const currentIdx = this.currentHunkIndex[file.path] ?? 0;
    if (currentIdx >= hunks.length - 1) {
      this.nextFile();
    } else {
      const nextIdx = currentIdx + 1;
      this.currentHunkIndex[file.path] = nextIdx;
      this.jumpToHunk(nextIdx);
    }
  }

  previousHunk() {
    const file = this.getCurrentFile();
    const hunks = this.fileHunks[file.path];
    if (!hunks || hunks.length === 0) {
      this.previousFile();
      return;
    }

    const currentIdx = this.currentHunkIndex[file.path] ?? 0;
    if (currentIdx <= 0) {
      this.previousFile();
    } else {
      const prevIdx = currentIdx - 1;
      this.currentHunkIndex[file.path] = prevIdx;
      this.jumpToHunk(prevIdx);
    }
  }

  jumpToHunk(hunkIndex: number) {
    if (!this.editor) {
      return;
    }

    const file = this.getCurrentFile();
    const hunks = this.fileHunks[file.path];
    if (!hunks || hunkIndex >= hunks.length) {
      return;
    }

    const hunkRange = hunks[hunkIndex]!;
    const reduceMotion = prefersReducedMotion();
    const smooth = monaco.editor.ScrollType.Smooth;

    if (hunkRange.side === 'old') {
      const originalEditor = this.editor.getOriginalEditor();
      originalEditor.revealLineInCenter(
        hunkRange.start,
        reduceMotion ? monaco.editor.ScrollType.Immediate : smooth,
      );
      this.highlightFocusedHunk(hunkRange.start, hunkRange.end, 'old');
      this.setFocusedLine('old', hunkRange.start, false);
    } else {
      const modifiedEditor = this.editor.getModifiedEditor();
      modifiedEditor.revealLineInCenter(
        hunkRange.start,
        reduceMotion ? monaco.editor.ScrollType.Immediate : smooth,
      );
      this.highlightFocusedHunk(hunkRange.start, hunkRange.end, 'new');
      this.setFocusedLine('new', hunkRange.start, false);
    }
  }

  highlightFocusedHunk(startLine: number, endLine: number, side: Side = 'new') {
    if (!this.editor) {
      return;
    }

    const modifiedEditor = this.editor.getModifiedEditor();
    const originalEditor = this.editor.getOriginalEditor();

    const decorations: editor.IModelDeltaDecoration[] = [];
    for (let line = startLine; line <= endLine; line++) {
      decorations.push({
        range: new monaco.Range(line, 1, line, 1),
        options: { isWholeLine: true, className: 'focused-hunk-line' },
      });
    }

    // Clear both sides, then apply to the chosen side
    this.focusedHunkDecorationsNew = modifiedEditor.deltaDecorations(
      this.focusedHunkDecorationsNew,
      [],
    );
    this.focusedHunkDecorationsOld = originalEditor.deltaDecorations(
      this.focusedHunkDecorationsOld,
      [],
    );
    if (side === 'old') {
      this.focusedHunkDecorationsOld = originalEditor.deltaDecorations([], decorations);
    } else {
      this.focusedHunkDecorationsNew = modifiedEditor.deltaDecorations([], decorations);
    }
  }

  setFocusedLine(side: Side, monacoLine: number, reveal = true) {
    if (!this.editor) {
      return;
    }
    this.currentFocusedLine = { side, line: monacoLine };
    const modifiedEditor = this.editor.getModifiedEditor();
    const originalEditor = this.editor.getOriginalEditor();
    const reduceMotion = prefersReducedMotion();
    const scrollType = reduceMotion
      ? monaco.editor.ScrollType.Immediate
      : monaco.editor.ScrollType.Smooth;

    // Clear existing
    this.focusedLineDecorationsNew = modifiedEditor.deltaDecorations(
      this.focusedLineDecorationsNew,
      [],
    );
    this.focusedLineDecorationsOld = originalEditor.deltaDecorations(
      this.focusedLineDecorationsOld,
      [],
    );

    const dec = [
      {
        range: new monaco.Range(monacoLine, 1, monacoLine, 1),
        options: { isWholeLine: true, className: 'focused-line' },
      },
    ];
    if (side === 'old') {
      this.focusedLineDecorationsOld = originalEditor.deltaDecorations([], dec);
      if (reveal) {
        originalEditor.revealLineInCenterIfOutsideViewport(monacoLine, scrollType);
      }
    } else {
      this.focusedLineDecorationsNew = modifiedEditor.deltaDecorations([], dec);
      if (reveal) {
        modifiedEditor.revealLineInCenterIfOutsideViewport(monacoLine, scrollType);
      }
    }
  }

  moveLine(delta: number) {
    if (!this.editor) {
      return;
    }
    const file = this.getCurrentFile();
    const hunks = this.fileHunks[file.path];
    if (!hunks || hunks.length === 0) {
      return;
    }
    // Initialize focus if needed: start of current hunk
    let idx = this.currentHunkIndex[file.path] ?? 0;
    const hr = hunks[idx]!;
    if (!this.currentFocusedLine) {
      const side = hr.side === 'old' ? 'old' : 'new';
      this.setFocusedLine(side, hr.start, true);
      return;
    }

    let { side, line } = this.currentFocusedLine;
    // Verify current focus lies within current hunk; adjust if not
    if (side !== hr.side || line < hr.start || line > hr.end) {
      side = hr.side === 'old' ? 'old' : 'new';
      line = hr.start;
    }

    // Step within hunk
    let nextLine = line + delta;
    if (nextLine >= hr.start && nextLine <= hr.end) {
      this.setFocusedLine(side, nextLine, true);
      return;
    }

    // Move to neighbor hunk
    if (delta > 0 && idx < hunks.length - 1) {
      idx += 1;
      this.currentHunkIndex[file.path] = idx;
      const nhr = hunks[idx]!;
      const ns = nhr.side === 'old' ? 'old' : 'new';
      this.jumpToHunk(idx);
      this.setFocusedLine(ns, nhr.start, true);
    } else if (delta < 0 && idx > 0) {
      idx -= 1;
      this.currentHunkIndex[file.path] = idx;
      const phr = hunks[idx]!;
      const ps = phr.side === 'old' ? 'old' : 'new';
      this.jumpToHunk(idx);
      this.setFocusedLine(ps, phr.end, true);
    }
  }

  clearFocusedHunk() {
    if (!this.editor) {
      return;
    }
    const modifiedEditor = this.editor.getModifiedEditor();
    const originalEditor = this.editor.getOriginalEditor();
    this.focusedHunkDecorationsNew = modifiedEditor.deltaDecorations(
      this.focusedHunkDecorationsNew,
      [],
    );
    this.focusedHunkDecorationsOld = originalEditor.deltaDecorations(
      this.focusedHunkDecorationsOld,
      [],
    );
  }

  openCommentOnCurrentFocus() {
    if (!this.editor) {
      return;
    }

    const file = this.getCurrentFile();
    const hunks = this.fileHunks[file.path];
    if (!hunks || hunks.length === 0) {
      return;
    }

    if (this.currentFocusedLine) {
      const { side, line } = this.currentFocusedLine;
      this.showCommentDialog(file.path, line, line, side);
      return;
    }

    // Fallback to current hunk start if no line is focused
    const currentIdx = this.currentHunkIndex[file.path] ?? 0;
    const hunkRange = hunks[currentIdx]!;
    const side = hunkRange.side === 'old' ? 'old' : 'new';
    this.showCommentDialog(file.path, hunkRange.start, hunkRange.start, side);
  }
}
