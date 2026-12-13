-- Motion.
vim.pack.add({ "https://codeberg.org/andyg/leap.nvim" })

require("leap.user").set_repeat_keys("<enter>", "<backspace>")

vim.keymap.set({ "n", "x", "o" }, "s", "<Plug>(leap)")
vim.keymap.set("n", "S", "<Plug>(leap-from-window)")
