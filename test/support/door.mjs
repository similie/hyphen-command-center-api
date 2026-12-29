// Stands between a service and Redis, and can be shut like Redis that stopped.
import { createServer as listenHttp } from "node:http";
import { connect, createServer } from "node:net";

export const door = async (target) => {
  const open = new Set();
  const server = createServer((from) => {
    const to = connect(Number(target), "127.0.0.1");
    for (const [one, other] of [[from, to], [to, from]]) {
      open.add(one);
      one.pipe(other);
      one.on("error", () => {});
      one.on("close", () => (open.delete(one), other.destroy()));
    }
  });
  const listen = (port) =>
    new Promise((done) => server.listen(port, "127.0.0.1", () => done(server.address().port)));
  const port = await listen(0);
  const control = listenHttp(async (req, res) => {
    if (req.url === "/shut") {
      const shut = new Promise((done) => server.close(done));
      for (const one of open) one.destroy();
      await shut;
    } else if (!server.listening) await listen(port);
    res.end();
  });
  await new Promise((done) => control.listen(0, "127.0.0.1", done));
  return {
    port,
    control: `http://127.0.0.1:${control.address().port}`,
    stop: () => {
      control.close();
      server.close();
      for (const one of open) one.destroy();
    },
  };
};
