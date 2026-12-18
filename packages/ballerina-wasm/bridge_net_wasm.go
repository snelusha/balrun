package main

import (
	"errors"
	"io"
	"net"
	"os"
	"strings"
	"sync"
	"syscall/js"
	"time"
)

func socketAddr(v js.Value, proto string) net.Addr {
	if v.IsUndefined() {
		return nil
	}
	host, zone, _ := strings.Cut(v.Get("host").String(), "%")
	ip, port := net.ParseIP(host), v.Get("port").Int()
	if proto == "udp" {
		return &net.UDPAddr{IP: ip, Port: port, Zone: zone}
	}
	return &net.TCPAddr{IP: ip, Port: port, Zone: zone}
}

func socketError(err error) error {
	var e js.Error
	if !errors.As(err, &e) {
		return err
	}
	if e.Type() != js.TypeObject && e.Type() != js.TypeFunction {
		return errors.New("JavaScript error: " + e.Value.String())
	}
	if e.Get("code").String() == "ERR_SOCKET_CLOSED" {
		return net.ErrClosed
	}
	return err
}

type bridgeListener struct {
	proxy js.Value
	addr  net.Addr
}

func (l *bridgeListener) Addr() net.Addr { return l.addr }

func (l *bridgeListener) Close() error {
	_, err := tryCall(l.proxy, "close")
	return socketError(err)
}

func (l *bridgeListener) Accept() (net.Conn, error) {
	v, err := callMethod(l.proxy, "accept")
	if err != nil {
		return nil, socketError(err)
	}
	return newBridgeConn(v, "tcp"), nil
}

type bridgeConn struct {
	proxy         js.Value
	local, remote net.Addr
	read, write   socketOperation
}

func newBridgeConn(v js.Value, proto string) *bridgeConn {
	return &bridgeConn{
		proxy:  v,
		local:  socketAddr(v.Get("local"), proto),
		remote: socketAddr(v.Get("remote"), proto),
	}
}

func (c *bridgeConn) LocalAddr() net.Addr  { return c.local }
func (c *bridgeConn) RemoteAddr() net.Addr { return c.remote }

func (c *bridgeConn) Close() error {
	_, err := tryCall(c.proxy, "close")
	return socketError(err)
}

func (c *bridgeConn) SetDeadline(t time.Time) error {
	c.read.setDeadline(t)
	c.write.setDeadline(t)
	return nil
}

func (c *bridgeConn) SetReadDeadline(t time.Time) error {
	c.read.setDeadline(t)
	return nil
}

func (c *bridgeConn) SetWriteDeadline(t time.Time) error {
	c.write.setDeadline(t)
	return nil
}

func (c *bridgeConn) Read(p []byte) (int, error) {
	n, _, err := c.ReadFrom(p)
	return n, err
}

func (c *bridgeConn) ReadFrom(p []byte) (int, net.Addr, error) {
	if len(p) == 0 {
		return 0, nil, nil
	}
	v, _, err := c.read.call(c.proxy, "read", len(p))
	if err != nil {
		return 0, nil, err
	}
	if v.IsNull() {
		return 0, nil, io.EOF
	}
	return js.CopyBytesToGo(p, v.Get("data")), socketAddr(v.Get("peer"), "udp"), nil
}

func (c *bridgeConn) Write(p []byte) (int, error) { return c.WriteTo(p, nil) }

func (c *bridgeConn) WriteTo(p []byte, addr net.Addr) (int, error) {
	peer := js.Undefined()
	if addr != nil {
		options, err := endpoint(addr.String())
		if err != nil {
			return 0, err
		}
		peer = js.ValueOf(options)
	}
	_, written, err := c.write.call(c.proxy, "write", bytesToJS(p), peer)
	if err != nil {
		if written < 0 || written > len(p) {
			return 0, io.ErrShortWrite
		}
		return written, err
	}
	return len(p), nil
}

type socketOperation struct {
	serial     sync.Mutex
	mu         sync.Mutex
	deadline   time.Time
	timer      *time.Timer
	controller js.Value
}

func (op *socketOperation) setDeadline(t time.Time) {
	op.mu.Lock()
	defer op.mu.Unlock()
	op.deadline = t
	op.arm()
}

func (op *socketOperation) arm() {
	if op.timer != nil {
		op.timer.Stop()
		op.timer = nil
	}
	if op.deadline.IsZero() || op.controller.IsUndefined() {
		return
	}
	var timer *time.Timer
	timer = time.AfterFunc(time.Until(op.deadline), func() {
		op.mu.Lock()
		defer op.mu.Unlock()
		if op.timer == timer {
			op.controller.Call("abort")
		}
	})
	op.timer = timer
}

func (op *socketOperation) call(proxy js.Value, method string, arg any, extra ...any) (js.Value, int, error) {
	op.serial.Lock()
	defer op.serial.Unlock()
	op.mu.Lock()
	if !op.deadline.IsZero() && !time.Now().Before(op.deadline) {
		op.mu.Unlock()
		return js.Undefined(), 0, os.ErrDeadlineExceeded
	}
	op.controller = js.Global().Get("AbortController").New()
	signal := op.controller.Get("signal")
	op.arm()
	op.mu.Unlock()

	v, err := callMethod(proxy, method, append([]any{arg, signal}, extra...)...)

	op.mu.Lock()
	op.controller = js.Undefined()
	op.arm()
	op.mu.Unlock()
	if err == nil {
		return v, 0, nil
	}
	var written int
	var e js.Error
	if method == "write" && errors.As(err, &e) && e.Type() == js.TypeObject {
		if count := e.Get("bytesWritten"); count.Type() == js.TypeNumber {
			written = count.Int()
		}
	}
	if signal.Get("aborted").Bool() {
		return v, written, os.ErrDeadlineExceeded
	}
	return v, written, socketError(err)
}
