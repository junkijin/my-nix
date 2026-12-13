-- Settings that belong to no plugin. Each plugin is installed and configured by
-- its own file in plugin/, sourced after this one.

vim.loader.enable()

-- Must precede every `<leader>` mapping, including the ones plugins define.
vim.g.mapleader = " "

-- Options

vim.o.clipboard = "unnamedplus"
vim.o.scrolloff = 3
vim.o.visualbell = true
vim.o.splitright = true

-- Files
vim.o.swapfile = false
vim.o.writebackup = false
vim.o.updatetime = 256

-- Indentation
vim.o.tabstop = 4
vim.o.shiftwidth = 4

-- Search
vim.o.ignorecase = true
vim.o.smartcase = true
vim.o.grepprg = "rg --vimgrep"
vim.o.grepformat = "%f:%l:%c:%m"

-- Completion (Neovim's default plus "fuzzy")
vim.opt.completeopt = { "menu", "popup", "fuzzy" }

-- Folding (treesitter sets 'foldexpr'); start with every fold open.
vim.o.foldlevel = 99
vim.o.foldlevelstart = 99

-- Appearance
vim.o.termguicolors = true
vim.o.background = "dark"
vim.o.number = true
vim.o.signcolumn = "number"
vim.o.colorcolumn = "+0"
vim.o.pumheight = 10

-- Statusline, tabline, title
vim.o.laststatus = 3
vim.o.showtabline = 0
vim.o.title = true
vim.o.titlestring = [[%t%( %M%)%( (%{expand("%:~:.:h")})%)]]

-- Diagnostics and LSP

vim.diagnostic.config({ signs = false })

-- Neovim enables semantic tokens by default.
vim.lsp.semantic_tokens.enable(false)

-- Keymaps

vim.keymap.set("n", "<Esc>", "<Cmd>noh<CR>")

vim.keymap.set("n", "]t", "<Cmd>tabn<CR>")
vim.keymap.set("n", "[t", "<Cmd>tabp<CR>")

-- Capitalized :w/:q variants.
for _, key in ipairs({ "W", "Q", "Wq", "wQ", "WQ", "Wa", "wA", "WA", "Qa", "qA", "QA" }) do
	vim.keymap.set("ca", key, key:lower())
end
