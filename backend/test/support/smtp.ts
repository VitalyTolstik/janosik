import { createServer, type AddressInfo } from "node:net";

/** An SMTP endpoint that can reject RCPT, then accept the retried message. */
export function smtpEndpoint() {
  const accepted: Array<{ to: string; data: string }> = [];
  const rejecting = new Map<string, number>();
  const server = createServer((socket) => {
    socket.setEncoding("utf8");
    socket.write("220 localhost ready\r\n");
    let buffer = "";
    let data: string | undefined;
    let to = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf("\r\n")) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data !== undefined) {
          if (line === ".") {
            accepted.push({ to, data });
            data = undefined;
            socket.write("250 queued\r\n");
          } else {
            data += line + "\r\n";
          }
        } else if (/^(EHLO|HELO) /i.test(line)) {
          socket.write("250 localhost\r\n");
        } else if (/^RCPT TO:/i.test(line)) {
          to = /<([^>]+)>/.exec(line)?.[1] ?? "";
          const rejection = rejecting.get(to);
          socket.write(
            rejection
              ? `${rejection} mailbox unavailable\r\n`
              : "250 recipient accepted\r\n",
          );
        } else if (line === "DATA") {
          data = "";
          socket.write("354 send data\r\n");
        } else if (line === "QUIT") {
          socket.end("221 bye\r\n");
        } else {
          socket.write("250 ok\r\n");
        }
      }
    });
  });
  return {
    accepted,
    rejecting,
    async open() {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      return (server.address() as AddressInfo).port;
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      ),
  };
}
