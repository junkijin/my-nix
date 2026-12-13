-- Treesitter: parsers are installed on demand, the first time a buffer of
-- their filetype opens. Building them needs the tree-sitter CLI (from nvim's
-- wrapper) and a C compiler (Xcode CLT).

-- Keep parsers in step with the plugin's queries. Registered before
-- vim.pack.add() so it also sees this plugin's own updates.
vim.api.nvim_create_autocmd("PackChanged", {
	group = vim.api.nvim_create_augroup("MyTreesitterUpdate", { clear = true }),
	callback = function(event)
		if event.data.spec.name == "nvim-treesitter" and event.data.kind == "update" then
			vim.schedule(function()
				vim.cmd("TSUpdate")
			end)
		end
	end,
})

vim.pack.add({ { src = "https://github.com/nvim-treesitter/nvim-treesitter", version = "main" } })

local ts = require("nvim-treesitter")

-- Only ever injected into other languages, so no filetype triggers them.
ts.install({ "jsdoc", "luadoc", "regex" })

local available = {}
for _, lang in ipairs(ts.get_available()) do
	available[lang] = true
end

local installed = {}
for _, lang in ipairs(ts.get_installed()) do
	installed[lang] = true
end

-- Languages whose install failed this session; not retried until restart.
local failed = {}

local function has_query(lang, name)
	return vim.treesitter.query.get(lang, name) ~= nil
end

local function attach(buf, lang)
	if not vim.api.nvim_buf_is_valid(buf) then
		return
	end

	if has_query(lang, "highlights") then
		vim.treesitter.start(buf, lang)
	end

	if has_query(lang, "indents") then
		vim.bo[buf].indentexpr = "v:lua.require'nvim-treesitter'.indentexpr()"
	end

	if has_query(lang, "folds") then
		for _, win in ipairs(vim.fn.win_findbuf(buf)) do
			vim.wo[win][0].foldexpr = "v:lua.vim.treesitter.foldexpr()"
			vim.wo[win][0].foldmethod = "expr"
		end
	end
end

vim.api.nvim_create_autocmd("FileType", {
	group = vim.api.nvim_create_augroup("MyTreesitter", { clear = true }),
	callback = function(event)
		local buf = event.buf
		if vim.bo[buf].buftype ~= "" then
			return
		end

		local lang = vim.treesitter.language.get_lang(event.match)
		if not lang or not available[lang] or failed[lang] then
			return
		end

		if installed[lang] then
			attach(buf, lang)
			return
		end

		ts.install(lang):await(function(err, ok)
			vim.schedule(function()
				if err or not ok then
					failed[lang] = true
					return
				end
				installed[lang] = true
				-- The buffer may have changed filetype while the parser was building.
				if vim.api.nvim_buf_is_valid(buf) and vim.bo[buf].filetype == event.match then
					attach(buf, lang)
				end
			end)
		end)
	end,
})
