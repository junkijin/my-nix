-- Picker. fzf and ripgrep come from PATH.
vim.pack.add({
	"https://github.com/nvim-tree/nvim-web-devicons",
	"https://github.com/ibhagwan/fzf-lua",
})

require("fzf-lua").setup({
	winopts = {
		border = "thicc",
		backdrop = 100,
		preview = { hidden = "hidden" },
	},
	grep = {
		winopts = {
			preview = {
				layout = "vertical",
				hidden = false,
				vertical = "down:70%",
			},
		},
	},
	keymap = {
		fzf = {
			false, -- don't inherit fzf-lua's defaults
			["ctrl-q"] = "select-all+accept",
			["ctrl-w"] = "accept",
		},
	},
})

vim.keymap.set("n", "<leader>f", function()
	require("fzf-lua").files()
end)
vim.keymap.set("n", "<leader>g", function()
	require("fzf-lua").live_grep()
end)
