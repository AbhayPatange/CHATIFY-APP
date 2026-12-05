import { createClient } from "redis";
import { createAdapter } from "@socket.io/redis-adapter";

let publisher;
let subscriber;
export const redisReady = () => !publisher || (publisher.isReady && subscriber?.isReady);

export async function attachRedis(io) {
  if (!process.env.REDIS_URL) return;
  publisher = createClient({ url: process.env.REDIS_URL, disableOfflineQueue: true });
  subscriber = publisher.duplicate();
  for (const client of [publisher, subscriber]) client.on("error", () => console.error("Redis connection interrupted"));
  await Promise.all([publisher.connect(), subscriber.connect()]);
  if (process.env.KAFKA_BROKERS) await subscriber.subscribe("pinglet:delivery:v1", raw => {
    const message = JSON.parse(raw);
    io.local.to(String(message.receiverId)).emit("newMessage", message);
  });
  io.adapter(createAdapter(publisher, subscriber, { requestsTimeout: 5000, publishOnSpecificResponseChannel: true }));
}

// Expiring socket leases also recover from process death without a disconnect callback.
export async function refreshLease(userId, socketId) {
  if (!publisher) return;
  const key = "pinglet:presence:" + userId;
  const now = Date.now();
  await publisher.multi().zRemRangeByScore(key, 0, now).zAdd(key, { score: now + 65000, value: socketId })
    .expire(key, 70).exec();
}

export async function removeLease(userId, socketId) {
  if (publisher) await publisher.zRem("pinglet:presence:" + userId, socketId);
}

export async function onlineContacts(ids, localRooms) {
  if (!publisher) return ids.filter(id => localRooms.has(id));
  const now = Date.now();
  const counts = await Promise.all(ids.map(id => publisher.zCount("pinglet:presence:" + id, now, "+inf")));
  return ids.filter((_, i) => counts[i] > 0);
}

export function closeRedis() {
  for (const client of [subscriber, publisher]) if (client?.isOpen) client.destroy();
}
const reserveScript = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count >= tonumber(ARGV[1]) then return 0 end
redis.call('INCR', KEYS[1])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1
`;

// A fixed time bucket makes a late refund independent of the following window.
export async function reserveRequest(scope, subject, windowMs, maximum) {
  if (!publisher) return null;
  const now = Date.now();
  const remaining = windowMs - now % windowMs;
  const key = "pinglet:limit:" + scope + ":" + subject + ":" + Math.floor(now / windowMs);
  const ok = await publisher.eval(reserveScript, { keys:[key], arguments:[String(maximum),String(remaining + 1000)] });
  return { ok: ok === 1, remaining, refund: () => publisher.eval(
    "if tonumber(redis.call('GET',KEYS[1]) or '0') > 0 then return redis.call('DECR',KEYS[1]) end return 0",
    { keys:[key], arguments:[] }
  ) };
}
