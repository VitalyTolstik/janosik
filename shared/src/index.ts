/**
 * Public surface of `@janosik/shared` — the domain model, the board reducer
 * and its inverse, the export/import envelope, storage keys and the API
 * contract shared with the future backend. No build step: consumers import
 * these TypeScript sources directly through their bundler/alias.
 */

export * from "./types/kanban";
export * from "./types/account";
export * from "./workflow";
export * from "./store/board-reducer";
export * from "./store/card-links";
export * from "./store/invert";
export * from "./store/migrate";
export * from "./store/validate";
export * from "./store/seed-data";
export * from "./board-starter";
export * from "./board-templates";
export * from "./board-template-plan";
export * from "./utils/docs-base-url";
export * from "./utils/text";
export * from "./utils/column-limits";
export * from "./card-keys";
export * from "./epics";
export * from "./utils/board-serialization";
export * from "./utils/storage-keys";
export * from "./api";
export * from "./quota";
export * from "./share";
export * from "./admin";
export * from "./announcements";
export * from "./mentions";
export * from "./private-links";
export * from "./log-journal";
export * from "./journal-routes";
export * from "./journal-facts";
