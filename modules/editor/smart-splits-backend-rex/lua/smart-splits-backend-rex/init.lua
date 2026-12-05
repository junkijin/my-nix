-- smart-splits.nvim backend (protocol 3.x) for the Rex terminal.
--
-- Mirrors backend-ghostty: smart-splits handles Neovim windows first and
-- calls `move`/`resize` at an editor edge. Instead of a Ghostty key table,
-- the backend "claims" its Rex pane by writing a claim file that the Rex
-- config (rex/smart_splits.lua) checks before handling a key itself.

---@class SmartSplitsRexBackend: SmartSplitsBackend
local M = {
  name = 'rex',
  protocol_version = '^3.0.0',
}

local defaults = {
  -- Set false to make detect() fail without uninstalling the plugin.
  enable = true,
  -- Path to the rex CLI. nil: $REX_BIN_DIR/rex, then `rex` on PATH.
  rex_bin = nil,
  -- Must match `claims_dir` in the Rex config.
  claims_dir = vim.fs.joinpath(vim.env.HOME or '', '.local/state/smart-splits-backend-rex/claims'),
  -- Milliseconds to wait for each `rex do` call.
  timeout = 500,
  -- Lua source run by `rex do`. nil: the plugin's rex/smart_splits.lua.
  -- Point it elsewhere if the plugin is byte-compiled (e.g. nixvim's
  -- performance.byteCompileLua): Rex's Lua 5.1 can't load LuaJIT bytecode.
  script = nil,
}

M.config = vim.deepcopy(defaults)

-- Inert, idempotent configuration (see smart-splits PROTOCOL.md).
function M.setup(opts)
  M.config = vim.tbl_deep_extend('force', M.config, opts or {})
end

local root = vim.fs.dirname(vim.fs.dirname(vim.fs.dirname(debug.getinfo(1, 'S').source:sub(2))))
M.bundled_script = vim.fs.joinpath(root, 'rex', 'smart_splits.lua')

function M.script()
  return M.config.script or M.bundled_script
end

local function rex_bin()
  if M.config.rex_bin then
    return M.config.rex_bin
  end
  if vim.env.REX_BIN_DIR then
    local bin = vim.fs.joinpath(vim.env.REX_BIN_DIR, 'rex')
    if vim.fn.executable(bin) == 1 then
      return bin
    end
  end
  return 'rex'
end

---------------------------------------------------------------------------
-- Claim
---------------------------------------------------------------------------

local function claim_path()
  return vim.env.REX_BLOCK and vim.fs.joinpath(M.config.claims_dir, vim.env.REX_BLOCK)
end

-- The TUI is the terminal's foreground process; since Neovim 0.10 it is the
-- parent of the server process this code runs in. Record both.
local function claim_line()
  return ('%d %d'):format(vim.fn.getpid(), vim.uv.os_getppid())
end

local function read_lines(path)
  local f = io.open(path, 'r')
  if not f then
    return {}
  end
  local lines = {}
  for line in f:lines() do
    if line ~= '' then
      lines[#lines + 1] = line
    end
  end
  f:close()
  return lines
end

local function write_lines(path, lines)
  if #lines == 0 then
    os.remove(path)
    return true
  end
  local tmp = ('%s.%d.tmp'):format(path, vim.fn.getpid())
  local f = io.open(tmp, 'w')
  if not f then
    return false
  end
  f:write(table.concat(lines, '\n'), '\n')
  f:close()
  return os.rename(tmp, path) ~= nil
end

-- Make the Rex config pass ctrl/alt+hjkl through to this Neovim.
function M.claim_keys()
  local path = claim_path()
  if not path then
    return false
  end
  vim.fn.mkdir(M.config.claims_dir, 'p')
  local mine = claim_line()
  local lines = read_lines(path)
  if vim.tbl_contains(lines, mine) then
    return true
  end
  lines[#lines + 1] = mine
  return write_lines(path, lines)
end

function M.release_keys()
  local path = claim_path()
  if not path then
    return false
  end
  local mine = claim_line()
  local lines = vim.tbl_filter(function(line)
    return line ~= mine
  end, read_lines(path))
  return write_lines(path, lines)
end

function M.is_claimed()
  local path = claim_path()
  return path ~= nil and vim.tbl_contains(read_lines(path), claim_line())
end

---------------------------------------------------------------------------
-- Protocol
---------------------------------------------------------------------------

function M.detect()
  return M.config.enable ~= false and vim.env.REX_BLOCK ~= nil and vim.fn.executable(rex_bin()) == 1
end

local function call(args)
  if not vim.env.REX_BLOCK then
    return false
  end
  local ok, result = pcall(function()
    return vim
      .system(
        { rex_bin(), 'do', '-b', vim.env.REX_BLOCK, M.script(), '--args', vim.json.encode(args) },
        { text = true, timeout = M.config.timeout }
      )
      :wait()
  end)
  if not ok or result.code ~= 0 then
    require('smart-splits.log').debug(
      'backend-rex: %s failed: %s',
      args.op,
      ok and vim.trim(result.stderr or '') or tostring(result)
    )
    return false
  end
  local decoded_ok, decoded = pcall(vim.json.decode, result.stdout or '')
  return decoded_ok and type(decoded) == 'table' and decoded.ok == true
end

function M.move(direction, opts)
  opts = opts or {}
  return call({
    op = 'move',
    direction = direction,
    -- 'split' creates a Rex pane; 'wrap' and 'stop' never wrap Rex panes,
    -- so smart-splits wraps its own windows instead (same as Ghostty).
    at_edge = type(opts.at_edge) == 'string' and opts.at_edge or nil,
    cwd = vim.fn.getcwd(),
  })
end

function M.resize(direction, opts)
  opts = opts or {}
  return call({ op = 'resize', direction = direction, amount = opts.amount })
end

function M.activate()
  local group = vim.api.nvim_create_augroup('smart-splits-backend-rex', { clear = true })
  -- smart-splits may be lazy loaded, so claim now as well as on resume.
  M.claim_keys()
  vim.api.nvim_create_autocmd({ 'VimEnter', 'VimResume' }, {
    group = group,
    callback = function()
      M.claim_keys()
    end,
  })
  vim.api.nvim_create_autocmd({ 'VimSuspend', 'VimLeavePre' }, {
    group = group,
    callback = function()
      M.release_keys()
    end,
  })
end

function M.health()
  require('smart-splits-backend-rex.health').report()
end

return M
