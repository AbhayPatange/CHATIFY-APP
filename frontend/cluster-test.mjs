import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { io } from "socket.io-client";
import { createEncryptionIdentity, decryptText, encryptText } from "./src/lib/crypto.js";

// Run inside the private Compose network. Both replicas use real middleware and MongoDB.
const a = "http://api1:3000/api", b = "http://api2:3000/api";
const sockets = [];
const recovery = process.env.TEST_PUBLISHER_RECOVERY === "1";
async function account(base) {
  const password = randomUUID();
  const { identity, payload } = await createEncryptionIdentity(password);
  const res = await fetch(base+"/auth/signup", { method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({
    fullName:"Cluster Fixture", email:randomUUID()+"@example.invalid", password, ...payload
  }) });
  assert.equal(res.status,201);
  return { base, identity, user:await res.json(), cookie:res.headers.getSetCookie()[0].split(";")[0] };
}
async function api(account, path, body) {
  const res = await fetch(account.base+path, {method:body?"POST":"GET",headers:{cookie:account.cookie,"content-type":"application/json"},body:body && JSON.stringify(body)});
  assert.ok(res.ok, path+" "+res.status);
  return res.json();
}
function event(socket, name) {
  return once(socket,name,{signal:AbortSignal.timeout(recovery ? 90000 : 30000)}).then(([value])=>value);
}
async function connect(account) {
  const socket=io(new URL(account.base).origin,{autoConnect:false,transports:["websocket"],extraHeaders:{cookie:account.cookie}});
  sockets.push(socket);
  const ready=event(socket,"connect"); socket.connect(); await ready; return socket;
}
try {
  const sender=await account(a), recipient=await account(b);
  const {code}=await api(recipient,"/connections");
  await api(sender,"/connections/request",{code});
  const {incoming}=await api(recipient,"/connections");
  await api(recipient,"/connections/"+incoming[0].connectionId+"/accept",{});
  const left=await connect(sender), right=await connect(recipient);
  const payload=await encryptText("cross-replica fixture",recipient.user.encryptionPublicKey,sender.identity);
  const deliveries = [];
  right.on("newMessage", message => deliveries.push(message._id));
  const incomingMessage=event(right,"newMessage");
  const body={encrypted:payload,clientMessageId:randomUUID()};
  const sent=await api(sender,"/messages/send/"+recipient.user._id,body);
  const retried=await api(sender,"/messages/send/"+recipient.user._id,body);
  assert.equal(retried._id,sent._id);
  assert.equal(sent.status,"sent");
  if (recovery) {
    assert.equal(sent.sequence, 1);
    assert.deepEqual((await api(sender,"/messages/"+recipient.user._id)).map(row => row._id), [sent._id]);
    await delay(500);
    assert.deepEqual(deliveries, []);
    console.log("MESSAGE_COMMITTED_WITH_PUBLISHER_STOPPED");
  }
  const received=await incomingMessage;
  assert.equal(received._id, sent._id);
  assert.equal(await decryptText(received,recipient.user._id,recipient.identity),"cross-replica fixture");
  const ack=event(left,"messagesDelivered");
  right.emit("message:received",{sender:sender.user._id,ids:[sent._id]});
  assert.deepEqual((await ack).ids,[sent._id]);
  const history = await api(sender,"/messages/"+recipient.user._id);
  assert.equal(history.length, 1);
  assert.equal(history[0].status,"delivered");
  console.log("Cross-replica encrypted delivery, durable history and explicit receipt passed.");
} finally { sockets.forEach(s=>s.disconnect()); }
