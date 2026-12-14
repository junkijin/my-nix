-- Rex half of smart-splits.nvim's Rex integration. Installed as
-- ~/.config/rex/smart_splits.lua; the Neovim half is the
-- smart-splits-backend-rex plugin.
--
-- * Rex config: `dofile()` this file and call `setup()`. It binds the
--   navigation/resize keys as Lua functions that return false (letting the
--   key reach the terminal) when Neovim has claimed the focused pane, or when
--   there is no pane to move to / resize. This mirrors Ghostty's
--   `performable:` bindings plus the `nvim/` key table.
-- * Neovim: the backend runs `rex do <this file> --args '{"op": ...}'` when
--   smart-splits reaches an editor edge.
--
-- Rex runs Lua 5.1, so no goto, no integer division, no `table.unpack`.

local M = {}

local TERMINAL = 'com.superlogical.terminal'
local SHELL = 'com.superlogical.terminal.shell'

local AXIS = { left = 'horizontal', right = 'horizontal', up = 'vertical', down = 'vertical' }
local SIDE = { left = 'before', up = 'before', right = 'after', down = 'after' }
-- Moving a divider left/up shrinks the `before` side.
local SIGN = { left = -1, up = -1, right = 1, down = 1 }

M.config = {
  -- Must match the Neovim backend's `claims_dir`.
  claims_dir = (os.getenv('HOME') or '') .. '/.local/state/smart-splits-backend-rex/claims',
  -- Cells to resize by outside Neovim (smart-splits' `resize.amount` default).
  resize_amount = 3,
  keys = {
    move = { left = 'ctrl+h', down = 'ctrl+j', up = 'ctrl+k', right = 'ctrl+l' },
    resize = { left = 'alt+h', down = 'alt+j', up = 'alt+k', right = 'alt+l' },
  },
}

---------------------------------------------------------------------------
-- Layout helpers
---------------------------------------------------------------------------

local function active_window(view)
  for _, w in ipairs(view.windows or {}) do
    if w.window_id == view.active_window_id then
      return w
    end
  end
end

local function focused_block(view)
  local w = active_window(view)
  return w and w.focused_block_id
end

-- Returns the block's layout node and the list of ancestor splits from the
-- root down, each as { node = <split node>, side = 'before'|'after' }.
local function locate(view, block_id)
  for _, w in ipairs(view.windows or {}) do
    for _, layer in ipairs(w.layers or {}) do
      local path = {}
      local function walk(node)
        if node.block_id == block_id then
          return node
        end
        if node.split then
          for _, side in ipairs({ 'before', 'after' }) do
            path[#path + 1] = { node = node, side = side }
            local found = walk(node.split[side])
            if found then
              return found
            end
            path[#path] = nil
          end
        end
      end
      local found = layer.layout and walk(layer.layout)
      if found then
        return found, path
      end
    end
  end
end

local function any_block(node)
  if node.block_id then
    return node.block_id
  end
  return any_block(node.split.before)
end

local function view(session_id)
  local v, err = rex.session.view({ session_id = session_id })
  if not v then
    error('session.view: ' .. tostring(err), 0)
  end
  return v
end

---------------------------------------------------------------------------
-- Operations. Each returns true when it did something.
---------------------------------------------------------------------------

-- Focus the pane next to `block_id`. Never wraps around Rex's own edges.
function M.move(session_id, block_id, direction)
  if not AXIS[direction] then
    return false
  end
  -- focus_direction starts from the focused block of the active window.
  if focused_block(view(session_id)) ~= block_id then
    return false
  end
  local _, err = rex.session.focus_direction({
    session_id = session_id,
    direction = direction,
    wrap = false,
  })
  if err then
    return false
  end
  -- focus_direction succeeds even when nothing lies that way.
  return focused_block(view(session_id)) ~= block_id
end

-- Create and focus a new shell pane beside `block_id`.
function M.split(session_id, block_id, direction, cwd)
  if not AXIS[direction] then
    return false
  end
  local options = nil
  if type(cwd) == 'string' and cwd ~= '' then
    options = { cwd = cwd }
  end
  local _, err = rex.session.new_split({
    session_id = session_id,
    anchor_id = block_id,
    direction = AXIS[direction],
    side = SIDE[direction],
    layout = rex.layout.block({ flavor = SHELL, options = options }),
    focus = true,
  })
  return err == nil
end

-- Move the nearest divider on `direction`'s axis by `cells` cells, like
-- Ghostty's `resize_split`: `left` moves it left, `right` moves it right.
function M.resize(session_id, block_id, direction, cells)
  local axis = AXIS[direction]
  if not axis then
    return false
  end
  cells = tonumber(cells) or M.config.resize_amount

  local node, path = locate(view(session_id), block_id)
  if not node then
    return false
  end

  local parent
  for i = #path, 1, -1 do
    if path[i].node.split.direction == axis then
      parent = path[i].node
      break
    end
  end
  if not parent then
    return false
  end

  -- Rects are fractions of the window. Turn the block's size in cells into
  -- the split's size in cells to translate `cells` into a ratio.
  local dim = axis == 'horizontal' and 3 or 4
  local size = rex.block.call(TERMINAL, 'size', { session_id = session_id, block_id = block_id })
  local block_cells = size and (axis == 'horizontal' and size.columns or size.rows)
  local span = (block_cells and node.rect[dim] > 0) and block_cells / node.rect[dim] * parent.rect[dim] or nil
  local delta = span and cells / span or 0.05

  local split = parent.split
  local min = span and math.min(2 / span, 0.5) or 0.05
  local ratio = math.max(min, math.min(1 - min, split.ratio + SIGN[direction] * delta))

  local _, err = rex.session.resize_pane({
    session_id = session_id,
    direction = axis,
    before_block_id = any_block(split.before),
    after_block_id = any_block(split.after),
    ratio = ratio,
  })
  return err == nil
end

---------------------------------------------------------------------------
-- Neovim claims. The backend writes `claims_dir/<block id>`, one line per
-- Neovim instance: "<pid> <ppid>". The claim only counts while one of those
-- processes is the terminal's foreground process, so a crashed Neovim, a
-- `:!command`, or a suspended Neovim never swallows the keys.
---------------------------------------------------------------------------

function M.claimed(session_id, block_id)
  local f = io.open(M.config.claims_dir .. '/' .. block_id, 'r')
  if not f then
    return false
  end
  local pids = {}
  for pid in f:read('*a'):gmatch('%d+') do
    pids[tonumber(pid)] = true
  end
  f:close()

  local proc = rex.block.call(TERMINAL, 'process', { session_id = session_id, block_id = block_id })
  local fg = proc and proc.foreground
  return fg ~= nil and pids[tonumber(fg.pid)] == true
end

---------------------------------------------------------------------------
-- Rex config entry point
---------------------------------------------------------------------------

local function bind(key, handler)
  rex.bind(key, function(ctx)
    if not ctx.session_id or not ctx.block_id then
      return false
    end
    -- Neovim handles its own key; it calls back into Rex at an editor edge.
    if M.claimed(ctx.session_id, ctx.block_id) then
      return false
    end
    -- Like Ghostty's `performable:`, an unperformed action passes the key on.
    local ok, handled = pcall(handler, ctx)
    return ok and handled == true
  end)
end

function M.setup(opts)
  opts = opts or {}
  for k, v in pairs(opts) do
    if k == 'keys' then
      for group, map in pairs(v) do
        M.config.keys[group] = map
      end
    else
      M.config[k] = v
    end
  end

  for direction, key in pairs(M.config.keys.move or {}) do
    bind(key, function(ctx)
      return M.move(ctx.session_id, ctx.block_id, direction)
    end)
  end
  for direction, key in pairs(M.config.keys.resize or {}) do
    bind(key, function(ctx)
      return M.resize(ctx.session_id, ctx.block_id, direction, M.config.resize_amount)
    end)
  end
  return M
end

---------------------------------------------------------------------------
-- `rex do` entry point (from Neovim). `rex.args` is nil in the config file.
---------------------------------------------------------------------------

local function run_script(a)
  local session_id, block_id = rex.session_id, rex.block_id
  if not session_id or not block_id then
    return false
  end
  if a.op == 'move' then
    if M.move(session_id, block_id, a.direction) then
      return true
    end
    if a.at_edge == 'split' then
      return M.split(session_id, block_id, a.direction, a.cwd)
    end
    return false
  elseif a.op == 'resize' then
    return M.resize(session_id, block_id, a.direction, a.amount)
  elseif a.op == 'ping' then
    return true
  end
  error('unknown op: ' .. tostring(a.op), 0)
end

if rex.args ~= nil and rex.args.op ~= nil then
  -- A bare `true` prints nothing, so always answer with an object.
  return { ok = run_script(rex.args) == true }
end

return M
