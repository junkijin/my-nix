-- File explorer.
vim.pack.add({
	"https://github.com/nvim-tree/nvim-web-devicons",
	"https://github.com/stevearc/oil.nvim",
})

require("oil").setup({
	keymaps = {
		-- Leave these to smart-splits (<C-h>, <C-l>) and Vim (`, ~).
		["<C-h>"] = false,
		["<C-l>"] = false,
		["`"] = false,
		["~"] = false,
	},
})

vim.keymap.set("n", "-", "<Cmd>Oil<CR>")
