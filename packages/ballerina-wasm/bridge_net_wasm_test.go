package main

import (
	"errors"
	"net"
	"os"
	"syscall/js"
	"testing"
	"time"
)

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
