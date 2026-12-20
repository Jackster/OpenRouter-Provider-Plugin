// Canonical implementation lives in gui/shared/ (the Desktop plugin folder
// cannot import outside itself); this shim keeps server/TUI imports stable.
export * from "../gui/shared/model.ts"
