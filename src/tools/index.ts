// Tool windows. These signatures are the contract the shell calls.
//   openBatchRename(entries, onChanged) — batch rename window for `entries` (all in one folder).
//   openDuplicates(root, onChanged)     — duplicate finder over `root` (recursive).
//   openDiskUsage(root, navigate)       — disk usage treemap; `navigate(path)` opens a folder and closes.
//   openZipViewer(entry)                — read-only zip contents viewer.
//   openAskAi(root, selected)           — builds a context prompt about the selection for any question.
export { openBatchRename } from "./batchRename";
export { openDuplicates } from "./duplicates";
export { openDiskUsage } from "./diskUsage";
export { openZipViewer } from "./zipView";
export { openAskAi } from "./askAi";
