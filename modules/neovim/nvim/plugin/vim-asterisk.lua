-- `*` and friends that keep the cursor in place.
vim.pack.add({ "https://github.com/haya14busa/vim-asterisk" })

vim.keymap.set("n", "*", "<Plug>(asterisk-z*)")
vim.keymap.set("n", "#", "<Plug>(asterisk-z#)")
vim.keymap.set("n", "g*", "<Plug>(asterisk-gz*)")
vim.keymap.set("n", "g#", "<Plug>(asterisk-gz#)")
