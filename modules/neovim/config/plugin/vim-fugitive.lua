-- Git. fugitive reads this while its own plugin/ scripts are sourced, so it
-- must be set before vim.pack.add() loads it.
vim.g.fugitive_legacy_commands = 0

vim.pack.add({ "https://github.com/tpope/vim-fugitive" })
