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
      "rex/init.lua".text = ''
        -- Reuse vim.pack's checkout. If Rex starts before the first Neovim
        -- launch, run `rex config reload` after the plugin is installed.
        local data = os.getenv('XDG_DATA_HOME') or os.getenv('HOME') .. '/.local/share'
        local path = data .. '/nvim/site/pack/core/opt/smart-splits-backend-rex/rex/lua/smart-splits-rex/init.lua'
        local file = io.open(path, 'r')
        if file then
          file:close()
          dofile(path).setup({ resize_amount = 3 })

          for key, direction in pairs({ h = 'left', j = 'down', k = 'up', l = 'right' }) do
            rex.bind('ctrl+' .. key, 'smart_splits_focus', { direction = direction, key = 'ctrl+' .. key })
            rex.bind('alt+' .. key, 'smart_splits_resize', { direction = direction, key = 'alt+' .. key })
          end
        end
      '';
      "rex/init.lua".onChange = ''
        rex="$HOME/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex"
        if [ -x "$rex" ]; then
          run "$rex" config reload || true
        fi
      '';
    };
}
