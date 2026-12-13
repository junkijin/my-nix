-- Formatting. Formatters come from PATH (nvim's wrapper adds stylua, nixfmt,
-- oxfmt, prettier); clang-format is Apple's, through xcrun.
vim.pack.add({ "https://github.com/stevearc/conform.nvim" })

local root_file = require("conform.util").root_file

local js = { "oxfmt", "prettier", stop_after_first = true }

require("conform").setup({
	formatters_by_ft = {
		c = { "clang_format" },
		lua = { "stylua" },
		nix = { "nixfmt" },
		javascript = js,
		javascriptreact = js,
		typescript = js,
		typescriptreact = js,
	},
	formatters = {
		clang_format = {
			command = "xcrun",
			prepend_args = { "clang-format" },
			condition = root_file({ ".clang-format", "_clang-format" }),
		},
		oxfmt = {
			condition = root_file({ ".oxfmtrc.json", ".oxfmtrc.jsonc", "oxfmt.config.ts", "oxfmt.config.mts" }),
		},
		prettier = {
			condition = root_file({
				".prettierrc",
				".prettierrc.json",
				".prettierrc.yml",
				".prettierrc.yaml",
				".prettierrc.toml",
				".prettierrc.json5",
				".prettierrc.js",
				".prettierrc.ts",
				".prettierrc.mjs",
				".prettierrc.mts",
				".prettierrc.cjs",
				".prettierrc.cts",
				"prettier.config.js",
				"prettier.config.ts",
				"prettier.config.mjs",
				"prettier.config.mts",
				"prettier.config.cjs",
				"prettier.config.cts",
			}),
		},
	},
	-- Same as `require("conform").format({ bufnr = buf })` on BufWritePre.
	format_on_save = { timeout_ms = 1000 },
	notify_no_formatters = false,
})

vim.o.formatexpr = "v:lua.require'conform'.formatexpr()"
