{
  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixpkgs-unstable";
    nixvim.url = "github:nix-community/nixvim";

    # Pi coding agent, from its stable branch (modules/pi).
    pi = {
      url = "github:earendil-works/pi/stable";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    # Neovim plugin sources added to nixvim's Nixpkgs via `nixpkgs.overlays`
    # (modules/neovim/windows.nix).
    smart-splits = {
      url = "github:smart-splits-nvim/smart-splits.nvim";
      flake = false;
    };
    smart-splits-backend-ghostty = {
      url = "github:smart-splits-nvim/backend-ghostty";
      flake = false;
    };

    nix-darwin = {
      url = "github:nix-darwin/nix-darwin";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    home-manager = {
      url = "github:nix-community/home-manager";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    # Homebrew installation (modules/homebrew.nix), with taps pinned here.
    nix-homebrew.url = "github:zhaofengli/nix-homebrew";
    homebrew-core = {
      url = "github:homebrew/homebrew-core";
      flake = false;
    };
    homebrew-cask = {
      url = "github:homebrew/homebrew-cask";
      flake = false;
    };
  };

  outputs =
    inputs@{
      nix-darwin,
      home-manager,
      nix-homebrew,
      nixvim,
      ...
    }:
    {
      # Build darwin flake using:
      # $ darwin-rebuild build --flake .#Junkis-MacBook-Pro
      darwinConfigurations."Junkis-MacBook-Pro" = nix-darwin.lib.darwinSystem {
        modules = [
          ./configuration.nix
          nix-homebrew.darwinModules.nix-homebrew
          ./modules/homebrew.nix
          home-manager.darwinModules.home-manager
          {
            home-manager.useGlobalPkgs = true;
            home-manager.useUserPackages = true;
            home-manager.extraSpecialArgs = { inherit inputs; };
            home-manager.sharedModules = [
              nixvim.homeModules.nixvim
            ];
            home-manager.users."junkijin" = ./home.nix;
          }
        ];
        specialArgs = { inherit inputs; };
      };
    };
}
