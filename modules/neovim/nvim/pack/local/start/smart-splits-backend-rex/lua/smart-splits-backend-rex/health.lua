local M = {}

-- Section body only: smart-splits emits the header for backends.
function M.report()
  local backend = require('smart-splits-backend-rex')

  if backend.config.enable == false then
    vim.health.warn('disabled with `enable = false`')
  end

  if vim.env.REX_BLOCK then
    vim.health.ok('running in Rex pane ' .. vim.env.REX_BLOCK)
  else
    vim.health.info('$REX_BLOCK is not set; not running inside Rex')
    return
  end

  local script = backend.script()
  local f = io.open(script, 'rb')
  if not f then
    vim.health.error('Rex script missing: ' .. script, { 'install it with the Rex config, or set `script`' })
  else
    f:close()
    vim.health.ok('Rex script: ' .. script)
  end

  if backend.detect() then
    vim.health.ok('rex CLI found')
  else
    vim.health.error('rex CLI not found; set `rex_bin` or $REX_BIN_DIR')
  end

  if backend.is_claimed() then
    vim.health.ok('keys claimed: Rex passes ctrl/alt+hjkl to this Neovim')
  else
    vim.health.warn('keys not claimed: Rex handles ctrl/alt+hjkl itself')
  end
  vim.health.info('the Rex config must load smart_splits.lua and call setup()')
end

-- `:checkhealth smart-splits-backend-rex`
function M.check()
  vim.health.start('smart-splits-backend-rex')
  M.report()
end

return M
