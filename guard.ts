/**
 * The entry pi-subagents loads into every local child of a session that runs
 * pi-permissions (required.ts). A file of its own, so a child can tell it from
 * index.ts: an agent that lists the extension itself keeps the limits it has
 * there, and in a background child, which loads index.ts too, only one copy acts.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import permissionExtension from "./index.ts";

export default (pi: ExtensionAPI) => permissionExtension(pi, { required: true });
