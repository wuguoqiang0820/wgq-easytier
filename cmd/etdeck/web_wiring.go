package main

import (
	"net/http"

	"wgq-easytier/internal/app"
	"wgq-easytier/internal/web"
)

func newWebHandler(a *app.App, allowRemote bool) http.Handler {
	return web.NewServerWithOptions(a, allowRemote)
}
