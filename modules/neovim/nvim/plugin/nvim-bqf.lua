-- Quickfix window with preview.
vim.pack.add({ "https://github.com/kevinhwang91/nvim-bqf" })

require("bqf").setup({})

-- Hide the preview border, now and after every colorscheme change.
local function hide_preview_border()
	vim.api.nvim_set_hl(0, "BqfPreviewBorder", { link = "Ignore" })
end

hide_preview_border()

vim.api.nvim_create_autocmd("ColorScheme", {
	group = vim.api.nvim_create_augroup("MyBqfHighlights", { clear = true }),
	callback = hide_preview_border,
})
