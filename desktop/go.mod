module huahuo-harness/desktop

go 1.26.0

require (
	github.com/wailsapp/wails/v3 v3.0.0
	huahuo.dev/harness/runner v0.0.0
)

replace huahuo.dev/harness/runner => ../runner-go

require (
	github.com/adrg/xdg v0.5.3 // indirect
	github.com/mattn/go-isatty v0.0.20 // indirect
	golang.org/x/sys v0.48.0 // indirect
)
