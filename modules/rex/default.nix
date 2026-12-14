{
  config,
  lib,
  ...
}:

let
  ghosttyThemes = "${config.programs.ghostty.package}/Applications/Ghostty.app/Contents/Resources/ghostty/themes";

  # Rex reads Ghostty-format themes; reuse the ones Ghostty ships.
  rexThemes = [
    "Gruvbox Dark"
    "Gruvbox Light"
  ];
in
{
  # Rex. The server reads ~/.config/rex but doesn't watch it, so reload on change.
  xdg.configFile =
    lib.genAttrs' rexThemes (
      name: lib.nameValuePair "rex/themes/${name}" { source = "${ghosttyThemes}/${name}"; }
    )
    // {
      # Also run by Neovim's smart-splits-backend-rex via `rex do`.
      "rex/smart_splits.lua".source = ./smart_splits.lua;

      "rex/init.lua".text = ''
        -- smart-splits.nvim (Neovim half: smart-splits-backend-rex in modules/neovim)
        -- ctrl+hjkl moves focus and alt+hjkl resizes panes. In a pane where
        -- Neovim has claimed the keys, and when no pane lies that way, the key
        -- goes to the terminal instead.
        dofile("${./smart_splits.lua}").setup({
          resize_amount = 3,
        })
      '';
      "rex/init.lua".onChange = ''
        rex="$HOME/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex"
        if [ -x "$rex" ]; then
          run "$rex" config reload || true
        fi
      '';
    };
}
