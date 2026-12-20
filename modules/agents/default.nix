# Skills shared by coding agents that read ~/.agents/skills (pi among them).
# Each skill is linked on its own, so ~/.agents/skills stays a real directory
# that holds skills installed outside Nix as well.
{ lib, ... }:
{
  home.file = lib.mapAttrs' (
    name: _:
    lib.nameValuePair ".agents/skills/${name}" {
      source = ./skills + "/${name}";
      recursive = true;
    }
  ) (lib.filterAttrs (_: type: type == "directory") (builtins.readDir ./skills));
}
