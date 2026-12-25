# Neovim from Nixpkgs, configured by plain Lua in ./config (~/.config/nvim).
# Plugins are managed by Neovim itself (vim.pack); nothing in ./config refers
# to Nix.
{ pkgs, ... }:

{
  programs.neovim = {
    enable = true;

    # Sets EDITOR and VISUAL to nvim.
    defaultEditor = true;
    viAlias = true;
    vimAlias = true;
    vimdiffAlias = true;

    # Added to the PATH of nvim's wrapper only (and so to :terminal and :!),
    # not to the shell's.
    extraPackages = with pkgs; [
      # vim.pack and fugitive
      git
      # fzf-lua, grep
      fzf
      ripgrep
      # nvim-treesitter builds parsers with it (and Xcode CLT's cc)
      tree-sitter
      # LSP
      # nixd 2.9.4 doesn't build with LLVM 23. Drop the override once
      # nixpkgs-unstable has https://github.com/NixOS/nixpkgs/pull/606829.
      (nixd.override { llvmPackages = llvmPackages_21; })
      tailwindcss-language-server
      # conform
      stylua
      nixfmt
      oxfmt
      prettier
    ];
  };

  # Each file is linked into the Nix store individually, so ~/.config/nvim
  # stays a real, writable directory: vim.pack writes its untracked
  # nvim-pack-lock.json there.
  xdg.configFile."nvim" = {
    source = ./nvim;
    recursive = true;
  };
}
