-- Completion from Neovim's built-in LSP client (vim.lsp.completion), set up to
-- behave like blink.cmp's defaults: the menu opens as you type a keyword, the
-- first item is preselected without being inserted, and no documentation
-- window is shown.

-- "noinsert" preselects the first item; "popup" is left out (no docs window).
vim.opt.completeopt = { "menu", "menuone", "noinsert", "fuzzy" }
vim.o.completeitemalign = "kind,abbr,menu"

-- blink.cmp's default kind icons.
local icons = {
	Text = "󰉿",
	Method = "󰊕",
	Function = "󰊕",
	Constructor = "󰒓",
	Field = "󰜢",
	Variable = "󰆦",
	Property = "󰖷",
	Class = "󱡠",
	Interface = "󱡠",
	Struct = "󱡠",
	Module = "󰅩",
	Unit = "󰪚",
	Value = "󰦨",
	Enum = "󰦨",
	EnumMember = "󰦨",
	Keyword = "󰻾",
	Constant = "󰏿",
	Snippet = "󱄽",
	Color = "󰏘",
	File = "󰈔",
	Reference = "󰬲",
	Folder = "󰉋",
	Event = "󱐋",
	Operator = "󰪚",
	TypeParameter = "󰬛",
}

-- Trigger characters that would open the menu almost everywhere (blink's
-- show_on_blocked_trigger_characters).
local blocked = { [" "] = true, ["\n"] = true, ["\t"] = true }

local function pum()
	return vim.fn.pumvisible() == 1
end

-- Menu row: kind icon, label, labelDetails.description.
local function convert(item)
	local kind = vim.lsp.protocol.CompletionItemKind[item.kind] or "Text"
	local ret = {
		abbr = item.label,
		menu = vim.tbl_get(item, "labelDetails", "description") or "",
	}
	-- Icons take PmenuKind/PmenuKindSel. A per-kind kind_hlgroup would also
	-- color the selected row's icon, which blink.cmp draws in PmenuSel's colors.
	-- Color items keep Neovim's swatch, colored with the item's own color.
	if kind ~= "Color" then
		ret.kind = icons[kind] or ""
	end
	return ret
end

vim.api.nvim_create_autocmd("LspAttach", {
	group = vim.api.nvim_create_augroup("native-completion", {}),
	callback = function(ev)
		local client = assert(vim.lsp.get_client_by_id(ev.data.client_id))
		local provider = client.server_capabilities and client.server_capabilities.completionProvider
		if not provider then
			return
		end
		-- Must precede enable(), which reads the trigger characters.
		provider.triggerCharacters = vim.tbl_filter(function(c)
			return not blocked[c]
		end, provider.triggerCharacters or {})

		vim.lsp.completion.enable(true, client.id, ev.buf, { autotrigger = true, convert = convert })

		-- Open the menu on keyword characters too, as an "Invoked" request
		-- (servers may ignore letters sent as trigger characters). While the
		-- menu is open, Neovim filters it and re-requests incomplete lists.
		if vim.b[ev.buf].native_completion then
			return
		end
		vim.b[ev.buf].native_completion = true
		vim.api.nvim_create_autocmd("InsertCharPre", {
			group = vim.api.nvim_create_augroup("native-completion-" .. ev.buf, {}),
			buffer = ev.buf,
			callback = function()
				if not pum() and vim.v.char:match("[%w_]") then
					vim.schedule(vim.lsp.completion.get)
				end
			end,
		})
	end,
})

-- Reapplied on every colorscheme change, since loading one clears these.
local function set_hl()
	-- Matched characters in green bold (blink's BlinkCmpLabelMatch).
	vim.api.nvim_set_hl(0, "PmenuMatch", { link = "CmpItemAbbrMatch" })

	-- Like blink.cmp, whose selected row is drawn entirely in PmenuSel's colors:
	-- matched characters take PmenuSel's colors too, keeping only PmenuMatch's
	-- bold (merged in by Neovim).
	local sel = vim.api.nvim_get_hl(0, { name = "PmenuSel", link = false })
	vim.api.nvim_set_hl(0, "PmenuMatchSel", { fg = sel.fg, bg = sel.bg, ctermfg = sel.ctermfg, ctermbg = sel.ctermbg })
end
set_hl()
vim.api.nvim_create_autocmd("ColorScheme", { group = vim.api.nvim_create_augroup("native-completion-hl", {}), callback = set_hl })

-- Keymaps, after blink.cmp's "default" preset. <C-e>, <Up> and <Down> already
-- behave the same natively; Neovim's default <Tab>/<S-Tab> jump in snippets.

vim.keymap.set("i", "<C-Space>", function()
	if not pum() then
		vim.lsp.completion.get()
	end
end, { desc = "Show completion" })

-- Move without inserting the item; do nothing when the menu is closed.
vim.keymap.set("i", "<C-n>", function()
	return pum() and "<Down>" or ""
end, { expr = true, desc = "Select next completion" })
vim.keymap.set("i", "<C-p>", function()
	return pum() and "<Up>" or ""
end, { expr = true, desc = "Select previous completion" })

-- Accept the selected item, or the first one if none is selected.
vim.keymap.set("i", "<C-y>", function()
	if pum() and vim.fn.complete_info({ "selected" }).selected == -1 then
		return "<C-n><C-y>"
	end
	return "<C-y>"
end, { expr = true, desc = "Accept completion" })

vim.keymap.set({ "i", "s" }, "<Esc>", function()
	vim.snippet.stop()
	return "<Esc>"
end, { expr = true, desc = "Stop snippet and leave" })

-- <CR> closes the menu and inserts a newline (via nvim-autopairs) instead of
-- accepting the preselected item.
vim.keymap.set("i", "<CR>", function()
	local cr = require("nvim-autopairs").autopairs_cr()
	return pum() and vim.keycode("<C-e>") .. cr or cr
end, { expr = true, replace_keycodes = false, desc = "Newline (closes completion menu)" })
