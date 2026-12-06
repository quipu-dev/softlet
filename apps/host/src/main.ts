import { createHostServer, DEFAULT_PORT } from "./server.js";

const port = Number(process.env.PORT ?? DEFAULT_PORT);
const instanceId = process.env.SOFTLET_INSTANCE ?? "instance-default";

const server = createHostServer({ instanceId });
server.listen(port, "127.0.0.1", () => {
  console.log(`softlet host listening on http://127.0.0.1:${port} (instance: ${instanceId})`);
});
