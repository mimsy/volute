import type { ToolCall, ToolCallUpdate } from "@agentclientprotocol/sdk/unstable";

/** Write/edit tools whose touched file paths should be auto-committed in `home/`. */
const WRITE_TOOL_NAMES = new Set([
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

/** Map Antigravity tool names to the Claude-style names mind hooks commonly match on. */
export function normalizeToolName(name: string | null | undefined): string {
  if (!name) return "unknown";
  switch (name) {
    case "read_file":
      return "Read";
    case "write_file":
    case "write_to_file":
      return "Write";
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content":
      return "Edit";
    case "run_command":
      return "Bash";
    default:
      return name;
  }
}

export function isWriteTool(tool: Pick<ToolCall | ToolCallUpdate, "name" | "kind">): boolean {
  if (tool.kind === "edit") return true;
  return Boolean(tool.name && WRITE_TOOL_NAMES.has(tool.name));
}

/** Extract file paths touched by a tool call from ACP `locations` or raw args. */
export function extractTouchedPaths(tool: ToolCall | ToolCallUpdate): string[] {
  const paths = new Set<string>();
  if (Array.isArray(tool.locations)) {
    for (const loc of tool.locations) {
      if (loc && typeof loc.path === "string" && loc.path) {
        paths.add(loc.path);
      }
    }
  }
  const raw = (tool.rawInput ?? (tool as Record<string, unknown>).args) as
    | Record<string, unknown>
    | undefined;
  if (raw && typeof raw === "object") {
    for (const key of ["Path", "path", "TargetFile", "file_path", "filePath"]) {
      const val = raw[key];
      if (typeof val === "string" && val) paths.add(val);
    }
  }
  return [...paths];
}

/** Extract a human-readable string from ACP tool output content/rawOutput. */
export function extractToolOutput(tool: ToolCall | ToolCallUpdate): string {
  const parts: string[] = [];
  if (Array.isArray(tool.content)) {
    for (const item of tool.content) {
      if (item.type === "content" && item.content.type === "text") {
        parts.push(item.content.text);
      } else if (item.type === "diff") {
        parts.push(`Modified ${item.path}`);
      }
    }
  }
  if (parts.length > 0) return parts.join("\n");
  if (typeof tool.rawOutput === "string") return tool.rawOutput;
  if (tool.rawOutput !== undefined && tool.rawOutput !== null) {
    try {
      return JSON.stringify(tool.rawOutput);
    } catch {
      return String(tool.rawOutput);
    }
  }
  return "";
}

/** Extract tool input object from rawInput / args. */
export function extractToolInput(tool: ToolCall | ToolCallUpdate): Record<string, unknown> {
  const raw = tool.rawInput ?? (tool as Record<string, unknown>).args;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return raw !== undefined ? { value: raw } : {};
}
