package main

import (
	"errors"
	"net"
	"os"
	"syscall/js"
	"testing"
	"time"
)

func TestSocketRejection(t *testing.T) {
	for _, reason := range []js.Value{js.Null(), js.Undefined(), js.ValueOf("offline")} {
		t.Run(reason.String(), func(t *testing.T) {
			proxy := js.Global().Get("Object").New()
			reject := js.FuncOf(func(js.Value, []js.Value) any {
				return js.Global().Get("Promise").Call("reject", reason)
			})
			defer reject.Release()
			proxy.Set("accept", reject)
			_, err := (&bridgeListener{proxy: proxy}).Accept()
			if err == nil || err.Error() != "JavaScript error: "+reason.String() {
				t.Fatalf("unexpected rejection: %v", err)
			}
		})
	}
}

func TestPartialWrite(t *testing.T) {
	for _, tc := range []struct {
		name string
		want error
	}{
		{"closed", net.ErrClosed},
		{"deadline", os.ErrDeadlineExceeded},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conn := &bridgeConn{proxy: js.Global().Get("Object").New()}
			write := js.FuncOf(func(_ js.Value, args []js.Value) any {
				signal := args[1]
				failure := js.Global().Get("Error").New("write interrupted")
				failure.Set("bytesWritten", 2)
				if tc.want == net.ErrClosed {
					failure.Set("code", "ERR_SOCKET_CLOSED")
					return js.Global().Get("Promise").Call("reject", failure)
				}
				return newPromise(func(_, reject js.Value) {
					signal.Call("addEventListener", "abort", reject.Call("bind", js.Undefined(), failure))
					conn.SetWriteDeadline(time.Now())
				})
			})
			defer write.Release()
			conn.proxy.Set("write", write)
			n, err := conn.Write([]byte("data"))
			if n != 2 || !errors.Is(err, tc.want) {
				t.Fatalf("Write = (%d, %v), want (2, %v)", n, err, tc.want)
			}
		})
	}
}
