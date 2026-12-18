-- Language servers. nvim-lspconfig provides each server's base config (its
-- lsp/<name>.lua); overrides live in after/lsp/<name>.lua so they win
-- regardless of load order. Every server binary comes from PATH: nixd and
-- tailwindcss-language-server from nvim's wrapper, clangd from Xcode CLT, the
-- rest from the system or project.
vim.pack.add({ "https://github.com/neovim/nvim-lspconfig" })

vim.lsp.enable({
	"clangd",
	"eslint",
	"gopls",
	"nixd",
	"oxlint",
	"tailwindcss",
	"vtsls",
	"zls",
})
