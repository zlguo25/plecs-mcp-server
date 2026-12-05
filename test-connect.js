import { XmlRpcClient } from "@foxglove/xmlrpc";

const HOST = process.env.PLECS_HOST || "localhost";
const PORT = parseInt(process.env.PLECS_PORT || "1080", 10);
const client = new XmlRpcClient(`http://${HOST}:${PORT}/RPC2`);

async function call(method, params = []) {
  return await client.methodCall(method, params);
}

try {
  const stats = await call("plecs.statistics", []);
  console.log("=== plecs.statistics ===");
  console.log(JSON.stringify(stats, null, 2));
} catch (e) {
  console.error("statistics FAILED:", e && e.message ? e.message : String(e));
}

try {
  const methods = await call("system.listMethods", []);
  console.log("=== system.listMethods ===");
  console.log(JSON.stringify(methods, null, 2));
} catch (e) {
  console.error("listMethods FAILED:", e && e.message ? e.message : String(e));
}
