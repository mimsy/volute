import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import type { VoluteContentPart } from "./types.js";

/** Extract concatenated text from VoluteContentPart[] for logging, hooks, and tail logs. */
export function extractText(content: VoluteContentPart[]): string {
  return content
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

/** Convert VoluteContentPart[] (plus optional leading text prefixes) to ACP prompt ContentBlock[]. */
export function toAcpPrompt(content: VoluteContentPart[], prefixes: string[] = []): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  const lead = prefixes.filter((p) => p.trim().length > 0).join("\n\n");

  let prepended = false;
  for (const part of content) {
    if (part.type === "text") {
      const text = !prepended && lead ? `${lead}\n\n${part.text}` : part.text;
      prepended = true;
      blocks.push({ type: "text", text });
    } else if (part.type === "image") {
      blocks.push({
        type: "image",
        data: part.data,
        mimeType: part.media_type,
      });
    }
  }

  if (!prepended && lead) {
    blocks.unshift({ type: "text", text: lead });
  }

  return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
}
