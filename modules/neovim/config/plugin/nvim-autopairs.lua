vim.pack.add({ "https://github.com/windwp/nvim-autopairs" })

-- <CR> is mapped in completion.lua, which closes the completion menu first.
require("nvim-autopairs").setup({ map_cr = false })
