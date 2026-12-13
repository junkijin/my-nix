-- Colorscheme. Its options are read when `:colorscheme` runs.
vim.g.gruvbox_material_foreground = "original"
vim.g.gruvbox_material_background = "medium"
vim.g.gruvbox_material_enable_bold = 1
vim.g.gruvbox_material_enable_italic = 1

vim.pack.add({ "https://github.com/sainnhe/gruvbox-material" })

vim.cmd.colorscheme("gruvbox-material")
