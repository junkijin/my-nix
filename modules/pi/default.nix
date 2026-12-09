# Pi coding agent: installation, the model and what it receives, and the TUI.
{ pkgs, ... }:
let
  # Claude models through Claude Code and a Claude subscription: the extension's
  # source with node_modules built from its package-lock.json (dev deps omitted).
  claudeAgentSdkExtension =
    let
      src = ./extensions/claude-agent-sdk;
      nodeModules = pkgs.importNpmLock.buildNodeModules {
        npmRoot = src;
        inherit (pkgs) nodejs;
        derivationArgs.npmInstallFlags = [ "--omit=dev" ];
      };
    in
    pkgs.runCommand "pi-claude-agent-sdk" { } ''
      mkdir $out
      cp -r ${src}/package.json ${src}/src $out/
      ln -s ${nodeModules}/node_modules $out/node_modules
    '';
in
{
  # Claude Code CLI, for `claude auth login` used by the claude-agent-sdk extension.
  # Unfree; allowed in configuration.nix.
  home.packages = [ pkgs.claude-code ];

  programs.pi-coding-agent = {
    enable = true;

    # Node.js (with npm) on pi's PATH only, not in the user profile.
    extraPackages = [ pkgs.nodejs ];

    settings = {
      # Pi itself
      enableInstallTelemetry = false;

      # Model
      defaultProvider = "anthropic";
      defaultModel = "claude-opus-5-5";
      defaultThinkingLevel = "medium";
      enabledModels = [
        "anthropic/claude-fable-5-2:high"
        "anthropic/claude-opus-5-5:medium"
        "xai/grok-4.7:high"
      ];

      # Tools: drop read; bash reads text and view_image (below) takes over images.
      defaultTools = [ "-read" ];

      # TUI
      theme = "gruvbox-dark-medium";
      quietStartup = "header";
      collapseChangelog = true;
      hideThinkingBlock = true;
      showHardwareCursor = true;

      themes = [ ./themes/gruvbox-dark-medium.json ];

      extensions = [
        # For leaving Pi to work unattended: keep the Mac awake while the agent
        # runs, and send a terminal notification (OSC 777) when it finishes.
        ./extensions/no-idle-sleep.ts
        ./extensions/notification.ts

        # Provider: Claude models through Claude Code (claude-agent-sdk/...).
        # Log in with `claude auth login`.
        "${claudeAgentSdkExtension}"

        # Instructions: the system prompt's environment section (OS and shells).
        ./extensions/whereami.ts

        # Tools: web_search and web_fetch (Exa), and view_image.
        ./extensions/exa.ts
        ./extensions/view-image.ts

        # TUI: the footer, and a chat notice while /new, /resume, /fork or
        # /reload waits for the old session to shut down (e.g. MCP servers).
        ./extensions/footer.ts
        ./extensions/cleaning-indicator.ts

        # Fixes for `showHardwareCursor`: hide the drawn cursor next to the
        # terminal cursor, and give the settings search input a cursor.
        ./extensions/no-double-cursor.ts
        ./extensions/settings-search-cursor.ts
      ];
    };

    # Instructions appended to the system prompt.
    appendSystem = ./APPEND_SYSTEM.md;

    keybindings = {
      "tui.select.up" = [
        "up"
        "ctrl+p"
      ];
      "tui.select.down" = [
        "down"
        "ctrl+n"
      ];
      # Both default to ctrl+p, which tui.select.up now takes.
      "app.model.cycleForward" = [
        "ctrl+alt+p"
      ];
      "app.models.toggleProvider" = [
        "ctrl+shift+p"
      ];
    };
  };
}
