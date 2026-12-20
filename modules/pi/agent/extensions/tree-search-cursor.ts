import * as Pi from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, renderFakeCursor } from "@earendil-works/pi-tui";

// /tree의 SearchLine만 renderFakeCursor() 없이 반전으로 가짜 커서를 그린다.
const RAW = `${CURSOR_MARKER}\x1b[7m \x1b[27m`;
const FAKE = `${CURSOR_MARKER}${renderFakeCursor(" ")}`;
const { prototype } = Pi.TreeSelectorComponent;
export default function (pi: Pi.ExtensionAPI) {
  const { render } = prototype;
  prototype.render = function (width) {
    return render.call(this, width).map((l) => l.replace(RAW, FAKE));
  };
  pi.on("session_shutdown", () => void (prototype.render = render));
}
