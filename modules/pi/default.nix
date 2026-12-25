# Pi coding agent from its flake, configured by plain files in ./agent
# (~/.pi/agent). Pi discovers the extensions and themes there by itself;
# nothing in ./agent refers to Nix.
{ inputs, pkgs, ... }:
let
  # The claude-agent-sdk extension imports npm packages. Its node_modules is
  # not in the repository, and one installed in ~/.pi/agent would not be found:
  # Node resolves imports from the real path of a source file, which is in the
  # Nix store. So the packages are built from the extension's package-lock.json
  # (its integrity hashes; no hash to maintain here) and placed next to its
  # sources in the store.
  claudeAgentSdk = "extensions/claude-agent-sdk";
  claudeAgentSdkModules = pkgs.importNpmLock.buildNodeModules {
    npmRoot = ./agent + "/${claudeAgentSdk}";
    inherit (pkgs) nodejs;
    derivationArgs.npmFlags = [ "--omit=dev" ];
  };
  agent = pkgs.runCommand "pi-agent" { } ''
    cp -r ${./agent} $out
    chmod u+w $out/${claudeAgentSdk}
    ln -s ${claudeAgentSdkModules}/node_modules $out/${claudeAgentSdk}/node_modules
  '';
in
{
  # Claude Code CLI, for `claude setup-token`, which makes the token that the
  # claude-agent-sdk extension needs.
  # Unfree; allowed in configuration.nix.
  home.packages = [ pkgs.claude-code ];

  programs.pi-coding-agent = {
    enable = true;

    # Pi from its stable branch (the `pi` flake input) instead of Nixpkgs.
    package = inputs.pi.packages.${pkgs.stdenv.hostPlatform.system}.pi;

    # Node.js (with npm) on pi's PATH, even without it in the user profile.
    extraPackages = [ pkgs.nodejs ];
  };

  home.file = {
    # Each file is linked into the Nix store individually, so ~/.pi/agent stays
    # a real, writable directory: pi keeps its sessions and auth there.
    ".pi/agent" = {
      source = agent;
      recursive = true;
    };
  };
}
