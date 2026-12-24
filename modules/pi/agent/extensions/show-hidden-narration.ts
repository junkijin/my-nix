import * as Pi from "@earendil-works/pi-coding-agent";

// Keeps Claude's progress notes between tool calls from being hidden with its thinking. They come as
// thinking blocks of a kind of their own, narration, and are shown here as text. Only what is drawn
// changes: the message stays as it came, for the session and for the model.

// How the head of a signature names the block's kind: a protobuf field, with its tag and length. Not
// documented (Claude Opus 5.5 and 5.6). Without it, narration is hidden as any other thinking.
const NARRATION = "B\tnarration";
const HEAD_LENGTH = 64; // In base64. The kind comes within the first 24 bytes.

const isNarration = (signature = "") =>
  Buffer.from(signature.slice(0, HEAD_LENGTH), "base64").includes(NARRATION);

const { prototype } = Pi.AssistantMessageComponent;
export default function (pi: Pi.ExtensionAPI) {
  const { updateContent } = prototype;
  prototype.updateContent = function (message, isStreaming) {
    const content = message.content.map((block) =>
      block.type === "thinking" && isNarration(block.thinkingSignature)
        ? { type: "text" as const, text: `${block.thinking.trimEnd()} (narration)` }
        : block,
    );
    updateContent.call(this, { ...message, content }, isStreaming);
  };
  pi.on("session_shutdown", () => void (prototype.updateContent = updateContent));
}
