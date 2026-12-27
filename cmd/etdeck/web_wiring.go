package main

import (
	"net/http"

	"wgq-easytier/internal/app"
	"wgq-easytier/internal/web"
)

func newWebHandler(a *app.App) http.Handler {
	return web.NewServer(a)
}
