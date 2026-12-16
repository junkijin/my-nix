-- Splits, and moving between them and Rex/Ghostty panes.
-- The Rex config (modules/rex) also loads its actions from this vim.pack checkout.
vim.pack.add({
	"https://github.com/smart-splits-nvim/smart-splits.nvim",
	"https://github.com/smart-splits-nvim/backend-ghostty",
	"https://github.com/rawnly/smart-splits-backend-rex",
})

require("smart-splits").setup({
	-- First backend whose detect() passes wins: Rex sets $REX_BLOCK.
	mux = {
		backend = {
			"smart-splits-backend-rex",
			"smart-splits-backend-ghostty",
		},
	},
	move = { at_edge = "stop" },
})

local smart_splits = require("smart-splits")

for key, fn in pairs({
	["<A-h>"] = "resize_left",
	["<A-j>"] = "resize_down",
	["<A-k>"] = "resize_up",
	["<A-l>"] = "resize_right",
	["<C-h>"] = "move_cursor_left",
	["<C-j>"] = "move_cursor_down",
	["<C-k>"] = "move_cursor_up",
	["<C-l>"] = "move_cursor_right",
	["<leader><leader>h"] = "swap_buf_left",
	["<leader><leader>j"] = "swap_buf_down",
	["<leader><leader>k"] = "swap_buf_up",
	["<leader><leader>l"] = "swap_buf_right",
}) do
	vim.keymap.set("n", key, smart_splits[fn])
end
