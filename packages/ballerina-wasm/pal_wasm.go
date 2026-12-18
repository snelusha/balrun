package main

import (
	"io"
	"net/http"
	"time"

	"github.com/ballerina-nutcracker/ballerina/platform/pal"
)

var processStart = time.Now()

func newPal(cwd string, fsys *bridgeFS, stdout, stderr io.Writer, signals pal.SignalSource, platform platformOptions) pal.Platform {
	palOS := newPalOS(platform.os)

	return pal.Platform{
		IO: pal.IO{
			Stdout: stdout.Write,
			Stderr: stderr.Write,
		},
		FS:  newPalFS(cwd, fsys, palOS.GetEnv),
		OS:  palOS,
		Net: newPalNet(platform.net),
		HTTP: pal.HTTP{
			NewClient: func(cfg pal.ClientConfig) (pal.HTTPClient, error) {
				return &fetchHTTPClient{cfg: cfg}, nil
			},
			Listen: func(cfg pal.ServerConfig, handler http.Handler) (pal.ServerHandle, error) {
				return listen(platform.httpListenerTransport, cfg, handler)
			},
		},
		Time: pal.Time{
			Now:          time.Now,
			MonotonicNow: func() time.Duration { return time.Since(processStart) },
			AfterFunc:    func(d time.Duration, f func()) pal.Timer { return time.AfterFunc(d, f) },
		},
		Signals: signals,
	}
}
