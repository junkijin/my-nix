import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isFocusable, SettingsList } from "@earendil-works/pi-tui";

// docs/tui.md: Input을 감싼 컴포넌트는 focused를 그 Input에 넘겨야 한다.
export default function (pi: ExtensionAPI) {
  const prototype = SettingsList.prototype as { focused?: boolean };
  if (isFocusable(SettingsList.prototype)) return; // 이전 패치는 shutdown이 지웠다.
  Object.defineProperty(prototype, "focused", {
    configurable: true,
    set(value) {
      if (this.searchInput) this.searchInput.focused = value;
    },
  });
  pi.on("session_shutdown", () => void delete prototype.focused);
}
