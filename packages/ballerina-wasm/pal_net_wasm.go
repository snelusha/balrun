package main

import (
	"context"
	"fmt"
	"net"
	"strconv"
	"syscall/js"

	"github.com/ballerina-nutcracker/ballerina/platform/pal"
)

func newPalNet(proxy js.Value) pal.Net {
	return pal.Net{
		Dial: func(ctx context.Context, network, address, local string, cfg *pal.TLSConfig) (net.Conn, error) {
			return dialSocket(ctx, proxy, "dial", "tcp", network, address, local, clientTLS(cfg))
		},
		DialPacket: func(ctx context.Context, network, address, local string) (net.Conn, error) {
			return dialSocket(ctx, proxy, "dialPacket", "udp", network, address, local, js.Undefined())
		},
		Listen: func(network, address string, cfg *pal.ServerTLSConfig) (net.Listener, error) {
			v, err := netCall(proxy, "listen", "tcp", network, address, serverTLS(cfg))
			if err != nil {
				return nil, err
			}
			return &bridgeListener{v, socketAddr(v.Get("local"), "tcp")}, nil
		},
		ListenPacket: func(network, address string) (net.PacketConn, error) {
			v, err := netCall(proxy, "listenPacket", "udp", network, address)
			if err != nil {
				return nil, err
			}
			return newBridgeConn(v, "udp"), nil
		},
		ResolvePacketAddr: func(network, address string) (net.Addr, error) {
			v, err := netCall(proxy, "resolvePacketAddr", "udp", network, address)
			if err != nil {
				return nil, err
			}
			return socketAddr(v, "udp"), nil
		},
	}
}

func endpoint(address string) (map[string]any, error) {
	if address == "" {
		address = ":0"
	}
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	p, err := strconv.ParseUint(port, 10, 16)
	if err != nil {
		return nil, &net.AddrError{Err: "invalid port", Addr: address}
	}
	return map[string]any{"host": host, "port": int(p)}, nil
}

func netCall(proxy js.Value, method, proto, network, address string, args ...any) (js.Value, error) {
	if proxy.IsUndefined() || proxy.IsNull() {
		return js.Undefined(), fmt.Errorf("%s: raw sockets are not supported on this platform", method)
	}
	options, err := endpoint(address)
	if err != nil {
		return js.Undefined(), err
	}
	switch network {
	case proto:
		options["family"] = 0
	case proto + "4":
		options["family"] = 4
	case proto + "6":
		options["family"] = 6
	default:
		return js.Undefined(), net.UnknownNetworkError(network)
	}
	v, err := callMethod(proxy, method, append([]any{options}, args...)...)
	return v, socketError(err)
}

func dialSocket(ctx context.Context, proxy js.Value, method, proto, network, address, local string, tls js.Value) (net.Conn, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	bind := js.Undefined()
	if local != "" {
		addr, err := endpoint(local)
		if err != nil {
			return nil, err
		}
		bind = js.ValueOf(addr)
	}
	controller := js.Global().Get("AbortController").New()
	stop := context.AfterFunc(ctx, func() { controller.Call("abort") })
	defer stop()
	v, err := netCall(proxy, method, proto, network, address, controller.Get("signal"), bind, tls)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}
	return newBridgeConn(v, proto), nil
}

func tlsOptions(cert, key, ca []byte, min, max uint16, ciphers []string, disableTickets bool) map[string]any {
	names := make([]any, len(ciphers))
	for i, name := range ciphers {
		names[i] = name
	}
	options := map[string]any{
		"minVersion":            min,
		"maxVersion":            max,
		"ciphers":               names,
		"disableSessionTickets": disableTickets,
	}
	for name, data := range map[string][]byte{"cert": cert, "key": key, "ca": ca} {
		if len(data) > 0 {
			options[name] = bytesToJS(data)
		}
	}
	return options
}

func clientTLS(cfg *pal.TLSConfig) js.Value {
	if cfg == nil {
		return js.Undefined()
	}
	options := tlsOptions(
		cfg.ClientCertPEM, cfg.ClientKeyPEM, cfg.CACertPEM,
		cfg.MinVersion, cfg.MaxVersion, cfg.CipherSuiteNames, cfg.DisableSessionTickets,
	)
	options["serverName"] = cfg.ServerName
	options["insecureSkipVerify"] = cfg.InsecureSkipVerify
	options["skipHostnameVerification"] = cfg.SkipHostnameVerification
	timeout := cfg.HandshakeTimeout.Milliseconds()
	if cfg.HandshakeTimeout > 0 && timeout == 0 {
		timeout = 1
	}
	options["handshakeTimeout"] = timeout
	return js.ValueOf(options)
}

func serverTLS(cfg *pal.ServerTLSConfig) js.Value {
	if cfg == nil {
		return js.Undefined()
	}
	return js.ValueOf(tlsOptions(
		cfg.CertPEM, cfg.KeyPEM, cfg.ClientCACertPEM,
		cfg.MinVersion, cfg.MaxVersion, cfg.CipherSuiteNames, cfg.DisableSessionTickets,
	))
}
