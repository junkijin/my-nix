{ config, inputs, ... }:

{
  # Homebrew itself, pinned and installed by nix-homebrew.
  nix-homebrew = {
    enable = true;
    user = config.system.primaryUser;

    # Taps are pinned as flake inputs; `brew tap`/`brew untap` are disabled.
    taps = {
      "homebrew/homebrew-core" = inputs.homebrew-core;
      "homebrew/homebrew-cask" = inputs.homebrew-cask;
    };
    mutableTaps = false;
  };

  # Apps installed through Homebrew, applied by `darwin-rebuild switch`.
  homebrew = {
    enable = true;

    onActivation = {
      # Remove anything installed by brew that isn't listed here, including
      # its app data.
      cleanup = "zap";
      # Update only when running `brew update` / `brew upgrade` manually.
      autoUpdate = false;
      upgrade = false;
    };

    taps = builtins.attrNames config.nix-homebrew.taps;

    casks = [
      "ego-lite"
      "ghostty"
      "gureumkim"
      "iina"
      "karabiner-elements"
      "keka"
      "rex-app"
      "transmission"
      "zed"
    ];

    # Mac App Store apps (requires being signed in to the App Store).
    masApps = {
      "Amphetamine" = 937984704;
      "iA Writer" = 775737590;
      "KakaoTalk" = 869223134;
      "Telegram Lite" = 946399090;
      "uBlock Origin Lite" = 6745342698;
      "Xcode" = 497799835;
    };
  };
}
