import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Input, isFocusable, SettingsList } from "@earendil-works/pi-tui";

type Host = { focused?: boolean; searchInput?: Input };

const prototype = SettingsList.prototype as unknown as Host;

// docs/tui.md의 "Container Components with Embedded Inputs" 패턴
const focusSearchInput: PropertyDescriptor & ThisType<Host> = {
  configurable: true,
  get() {
    return this.searchInput?.focused ?? false;
  },
  set(value: boolean) {
    if (this.searchInput) this.searchInput.focused = value;
  },
};

export default function (pi: ExtensionAPI) {
  pi.on("session_start", () => {
    if (!isFocusable(SettingsList.prototype))
      Object.defineProperty(prototype, "focused", focusSearchInput);
  });

  // reload와 세션 교체는 shutdown → factory → session_start 순서로 진행된다.
  pi.on("session_shutdown", () => {
    const own = Object.getOwnPropertyDescriptor(prototype, "focused");
    if (own?.get === focusSearchInput.get) delete prototype.focused;
  });
}
