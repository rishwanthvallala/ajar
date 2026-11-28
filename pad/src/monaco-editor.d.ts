declare module "monaco-editor/esm/vs/editor/editor.api" {
  export * from "monaco-editor";
}
declare module "monaco-editor/esm/vs/basic-languages/*";
declare module "monaco-editor/esm/vs/base/common/errors.js" {
  export const errorHandler: { unexpectedErrorHandler: (e: unknown) => void };
}
declare module "monaco-editor/esm/vs/base/browser/markdownRenderer.js" {
  export function renderMarkdown(markdown: { value: string; supportHtml?: boolean; isTrusted?: boolean }): { element: HTMLElement; dispose(): void };
}
