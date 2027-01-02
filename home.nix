{ pkgs, ... }:

{
  imports = [
    ./modules/agents
    ./modules/direnv.nix
    ./modules/fish.nix
    ./modules/fonts.nix
    ./modules/gh.nix
    ./modules/ghostty.nix
    ./modules/git.nix
    ./modules/neovim
    ./modules/pi
    ./modules/rex
  ];

  home.packages = [
    pkgs.git
    pkgs.fzf
    pkgs.ripgrep

    pkgs.nodejs
    pkgs.zig

    pkgs.nixd
    pkgs.zls
    pkgs.vtsls
    pkgs.tailwindcss-language-server

    pkgs.stylua
    pkgs.nixfmt
    pkgs.oxfmt
    pkgs.prettier

    pkgs.mole-cleaner
  ];

  # This value determines the Home Manager release that your configuration is
  # compatible with. This helps avoid breakage when a new Home Manager release
  # introduces backwards incompatible changes.
  #
  # You should not change this value, even if you update Home Manager. If you do
  # want to update the value, then make sure to first check the Home Manager
  # release notes.
  home.stateVersion = "26.11"; # Please read the comment before changing.

  # Home Manager is pretty good at managing dotfiles. The primary way to manage
  # plain files is through 'home.file'.
  home.file = {
    # # Building this configuration will create a copy of 'dotfiles/screenrc' in
    # # the Nix store. Activating the configuration will then make '~/.screenrc' a
    # # symlink to the Nix store copy.
    # ".screenrc".source = dotfiles/screenrc;

    # # You can also set the file content immediately.
    # ".gradle/gradle.properties".text = ''
    #   org.gradle.console=verbose
    #   org.gradle.daemon.idletimeout=3600000
    # '';
  };

  # User-installed CLIs (e.g. ego-browser from ego lite onboarding).
  home.sessionPath = [ "$HOME/.local/bin" ];

  # Let Home Manager install and manage itself.
  programs.home-manager.enable = true;
}
