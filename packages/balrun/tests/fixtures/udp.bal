import ballerina/io;
import ballerina/udp;

public function main() returns error? {
    udp:Client socket = check new ({localHost: "127.0.0.1", timeout: 2});
    check socket->sendDatagram({remoteHost: "127.0.0.1", remotePort: 12345, data: "hello".toBytes()});
    readonly & udp:Datagram reply = check socket->receiveDatagram();
    io:println('string:fromBytes(reply.data));
    check socket->close();

    udp:ConnectClient connected = check new ("127.0.0.1", 12345, {timeout: 2});
    check connected->writeBytes("world".toBytes());
    readonly & byte[] response = check connected->readBytes();
    io:println('string:fromBytes(response));
    check connected->close();
}
