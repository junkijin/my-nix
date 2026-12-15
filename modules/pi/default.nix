# Pi coding agent from its flake, configured by plain files in ./agent
# (~/.pi/agent). Pi discovers the extensions and themes there by itself;
# nothing in ./agent refers to Nix.
{ inputs, pkgs, ... }:
{
  # Claude Code CLI, for `claude auth login` used by the claude-agent-sdk extension.
  # Unfree; allowed in configuration.nix.
  home.packages = [ pkgs.claude-code ];

  programs.pi-coding-agent = {
    enable = true;

    # Pi from its stable branch (the `pi` flake input) instead of Nixpkgs.
    package = inputs.pi.packages.${pkgs.stdenv.hostPlatform.system}.pi;

    # Node.js (with npm) on pi's PATH only, not in the user profile.
    extraPackages = [ pkgs.nodejs ];
  };

  home.file = {
    # Each file is linked into the Nix store individually, so ~/.pi/agent stays
    # a real, writable directory: pi keeps its sessions, auth and memories there.
    ".pi/agent" = {
      source = ./config;
      recursive = true;
    };
  };
}
