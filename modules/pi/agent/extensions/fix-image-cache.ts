import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Image } from "@earendil-works/pi-tui";

// Kitty graphics take only PNG. Pi keeps the last 32 images it converted, and draws the whole chat anew
// on /tree and /fork: with more than 32 in it, each one is converted again, every time.
interface Converted {
  base64Data: string;
  pngData?: string;
  render: Image["render"];
}

// A fork or reload loads this file again, and still shows the same images.
const KEPT = Symbol.for("fix-image-cache");
const store = globalThis as { [KEPT]?: Map<string, string> };

export default function (pi: ExtensionAPI) {
  const pngs = (store[KEPT] ??= new Map());
  const prototype = Image.prototype as unknown as Converted;
  const { render } = prototype;
  prototype.render = function (width) {
    const known = (this.pngData ??= pngs.get(this.base64Data));
    const lines = render.call(this, width);
    if (!known && this.pngData) pngs.set(this.base64Data, this.pngData);
    return lines;
  };
  pi.on("session_shutdown", ({ reason }) => {
    prototype.render = render;
    if (reason !== "fork" && reason !== "reload") delete store[KEPT];
  });
}
