import ballerina/udp;

service class Echo {
    *udp:Service;

    remote function onBytes(readonly & byte[] data) returns byte[] {
        return data;
    }
}

listener udp:Listener receiver = new (12345);

function init() returns error? {
    check receiver.attach(new Echo());
}
