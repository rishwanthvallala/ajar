/**
 * Undo in a file other people are in too.
 *
 * Monaco keeps the places of what was typed as numbers, and somebody else's
 * change put into the model moves the text under them without its undo
 * knowing: ctrl-z then took out whatever stood where the typing had been — a
 * piece of a teammate's line, or of what a `sed` had just written — and sent
 * that to everyone as typing (23 December 2026). So while a shared document
 * is bound to a model, undo is the document's: Yjs knows each character by
 * who put it in, and takes back this page's own, wherever they are by now.
 *
 * Both clients bind a Yjs text to a Monaco model, and each has its own copy
 * of Yjs, so what this needs of it is handed in.
 */
import type * as monaco from "monaco-editor";

/** What this uses of a `Y.UndoManager`, which has to track the model as an origin and be made with `captureTimeout: Infinity`. */
export interface UndoSteps {
  undo(): unknown;
  redo(): unknown;
  canUndo(): boolean;
  canRedo(): boolean;
  stopCapturing(): void;
  lastChange: number;
  readonly currStackItem: Step | null;
  on(name: "stack-item-added" | "stack-item-popped", heard: (event: { stackItem: Step; type: "undo" | "redo" }) => void): void;
  off(name: "stack-item-added" | "stack-item-popped", heard: (event: { stackItem: Step; type: "undo" | "redo" }) => void): void;
}

/** What this asks of an editor: each client has its own Monaco's word for the whole of one. */
type Editor = Pick<monaco.editor.ICodeEditor, "getModel" | "getSelection" | "setSelection" | "hasTextFocus" | "onDidChangeCursorSelection" | "revealPositionInCenterIfOutsideViewport">;

interface Step {
  meta: Map<unknown, unknown>;
}

/** A place in the shared text that keeps its place as the text changes, and where that is now. */
export interface Places {
  mark(offset: number): unknown;
  find(mark: unknown): number | null;
}

/**
 * A change that is not this person's typing, into a model. Not a step of
 * Monaco's own undo, and the steps it holds are measured from text that has
 * just moved, so they go: an undo that does nothing, rather than one that
 * takes out the wrong characters.
 */
export function editFromOutside(model: monaco.editor.ITextModel, edits: monaco.editor.IIdentifiedSingleEditOperation[]): void {
  model.applyEdits(edits);
  // Monaco empties the stack itself on `setValue`, which also sends every
  // view to the first line, and has no public way to do only this.
  (model as unknown as { _commandManager?: { clear(): void } })._commandManager?.clear();
}

/** A model's undo and redo, handed to its shared document for as long as the two are bound. */
export class SharedUndo {
  private readonly editors = new Map<Editor, { start: number; end: number }>();
  private readonly before = Symbol("selection before");
  private last: Editor | null = null;
  private pending: { start: unknown; end: unknown } | null = null;
  /** Where the last change from outside the editor ended, in the text as it left it. */
  private ended = 0;

  constructor(
    private readonly model: monaco.editor.ITextModel,
    private readonly steps: UndoSteps,
    private readonly places: Places,
  ) {
    // The keys, the menus, `editor.trigger` and a phone's key row all end in
    // these methods of the model, so they are what is replaced, on this one.
    const { pushStackElement, popStackElement } = model;
    Object.assign(model, {
      undo: () => void steps.undo(),
      redo: () => void steps.redo(),
      canUndo: () => steps.canUndo(),
      canRedo: () => steps.canRedo(),
      // Where Monaco ends one step and begins the next — a word, a line, a
      // paste, a format — so typing is taken back in the pieces it always was.
      pushStackElement: () => {
        steps.stopCapturing();
        pushStackElement.call(model);
      },
      popStackElement: () => {
        if (steps.canUndo()) steps.lastChange = Date.now();
        popStackElement.call(model);
      },
    });
    steps.on("stack-item-added", this.added);
    steps.on("stack-item-popped", this.popped);
  }

  /** An editor showing the model, whose selection an undo puts back. */
  show(editor: Editor): () => void {
    this.editors.set(editor, { start: 0, end: 0 });
    this.measure(editor);
    const moved = editor.onDidChangeCursorSelection(() => {
      this.measure(editor);
      if (editor.hasTextFocus()) this.last = editor;
    });
    return () => {
      moved.dispose();
      this.editors.delete(editor);
      if (this.last === editor) this.last = null;
    };
  }

  /**
   * The model has changed and the document is about to: the selection, still
   * as it was — an editor says it has moved only after its text has — kept
   * for the undo step this begins, if it begins one.
   */
  typing(): void {
    const front = this.steps.lastChange === 0 || !this.steps.canUndo() ? this.front() : null;
    const selection = front && this.editors.get(front);
    this.pending = selection ? { start: this.places.mark(selection.start), end: this.places.mark(selection.end) } : null;
  }

  /** A change from the document has gone into the model, the last of it ending at `ended`. */
  changed(ended: number): void {
    this.ended = ended;
    // Text before a selection moved it without its line and column changing,
    // which the editor tells nobody.
    for (const editor of this.editors.keys()) this.measure(editor);
  }

  dispose(): void {
    this.steps.off("stack-item-added", this.added);
    this.steps.off("stack-item-popped", this.popped);
    // Monaco's own again, from the prototype.
    for (const name of ["undo", "redo", "canUndo", "canRedo", "pushStackElement", "popStackElement"]) delete (this.model as unknown as Record<string, unknown>)[name];
  }

  private measure(editor: Editor): void {
    const selection = editor.getModel() === this.model ? editor.getSelection() : null;
    if (selection) this.editors.set(editor, { start: this.model.getOffsetAt(selection.getStartPosition()), end: this.model.getOffsetAt(selection.getEndPosition()) });
  }

  /** The editor being typed in, or the last that was. */
  private front(): Editor | null {
    for (const editor of this.editors.keys()) if (editor.hasTextFocus()) return editor;
    return this.last ?? this.editors.keys().next().value ?? null;
  }

  private readonly added = ({ stackItem }: { stackItem: Step }): void => {
    // Undone or redone, a step takes along what it remembers.
    const from = this.steps.currStackItem;
    stackItem.meta.set(this.before, from ? from.meta.get(this.before) : this.pending);
    this.pending = null;
  };

  private readonly popped = ({ stackItem, type }: { stackItem: Step; type: "undo" | "redo" }): void => {
    const editor = this.front();
    if (!editor || editor.getModel() !== this.model) return;
    const before = type === "undo" ? (stackItem.meta.get(this.before) as { start: unknown; end: unknown } | null | undefined) : null;
    const start = (before && this.places.find(before.start)) ?? this.ended;
    const end = (before && this.places.find(before.end)) ?? this.ended;
    const from = this.model.getPositionAt(start);
    const to = this.model.getPositionAt(end);
    editor.setSelection({ startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column });
    editor.revealPositionInCenterIfOutsideViewport(to);
  };
}
