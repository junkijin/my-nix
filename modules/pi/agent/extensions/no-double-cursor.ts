import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, type TUI, TuiMainScreen } from "@earendil-works/pi-tui";

const REVERSE_VIDEO = "\x1b[7m";
const SOFTWARE_CURSOR = `${CURSOR_MARKER}${REVERSE_VIDEO}`;

// 두 렌더러가 공유하는 TuiBase는 export되지 않는다.
const tuiBase = Object.getPrototypeOf(TuiMainScreen.prototype) as {
  extractCursorPosition(this: TUI, lines: string[], height: number): unknown;
};

export default function (pi: ExtensionAPI) {
  const original = tuiBase.extractCursorPosition;

  pi.on("session_start", () => {
    tuiBase.extractCursorPosition = function (lines, height) {
      if (this.getShowHardwareCursor()) {
        for (
          let row = Math.max(0, lines.length - height);
          row < lines.length;
          row++
        ) {
          lines[row] = lines[row].replaceAll(SOFTWARE_CURSOR, CURSOR_MARKER);
        }
      }

      return original.call(this, lines, height);
    };
  });

  // reload와 세션 교체는 shutdown → factory → session_start 순서로 진행된다.
  pi.on("session_shutdown", () => {
    tuiBase.extractCursorPosition = original;
  });
}
