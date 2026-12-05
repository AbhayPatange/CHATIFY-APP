import { attachRedis, onlineContacts, refreshLease, removeLease } from "./cluster.js";
import { isObjectId } from "./validators.js";
import { Server } from "socket.io";
import { ENV } from "./env.js";
import { socketAuthMiddleware } from "../middleware/socket.auth.middleware.js";
import Message, { MESSAGE_STATUS } from "../models/Message.js";
import User from "../models/User.js";
import Connection from "../models/Connection.js";

let io = null;

async function allowedContacts(userId) {
  const rows = await Connection.find({ status: "accepted", $or: [{ requester: userId }, { recipient: userId }] }).select("requester recipient").lean();
  const ids = rows.map(row => String(row.requester) === userId ? row.recipient : row.requester);
  const me = await User.findById(userId).select("blockedUsers").lean();
  if (!me) return [];
  return (await User.find({ _id: { $in: ids, $nin: me.blockedUsers }, blockedUsers: { $ne: userId } }).select("_id").lean()).map(user => String(user._id));
}

export async function initSocket(httpServer) {
  io = new Server(httpServer, {
    cors: { origin: ENV.CLIENT_ORIGINS, credentials: true },
    maxHttpBufferSize: 1e5, // clients only receive big payloads, they never send them
  });

  await attachRedis(io);
  io.use(socketAuthMiddleware);

  io.on("connection", (socket) => {
    const { userId } = socket;

    // every socket of a user joins a room named after the user id, so we can reach all their devices
    socket.join(userId);
    let refreshing = false;
    let lastRefresh = 0;
    async function refresh() {
      if (refreshing || Date.now() - lastRefresh < 2000) return;
      refreshing = true;
      lastRefresh = Date.now();
      try {
        await refreshLease(userId, socket.id);
        const ids = await allowedContacts(userId);
        socket.emit("getOnlineUsers", await onlineContacts(ids, io.sockets.adapter.rooms));
      } catch {
        socket.emit("getOnlineUsers", []);
      } finally { refreshing = false; }
    }
    refresh();
    const timer = setInterval(refresh, 20000);
    socket.on("presence:refresh", refresh);
    socket.on("message:received", async ({ sender, ids } = {}) => {
      if (!isObjectId(sender) || !Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(isObjectId)) return;
      try {
        const filter = { _id: { $in: ids }, senderId: sender, receiverId: userId };
        await Message.updateMany({ ...filter, status: MESSAGE_STATUS.SENT }, { $set: { status: MESSAGE_STATUS.DELIVERED, deliveredAt: new Date() } });
        const confirmed = await Message.find({ ...filter, status: MESSAGE_STATUS.DELIVERED }).select("_id").lean();
        if (confirmed.length) emitToUser(sender, "messagesDelivered", { by: userId, ids: confirmed.map(m => String(m._id)) });
      } catch { /* A subsequent history sync can acknowledge again. */ }
    });

    // WebRTC media stays peer-to-peer; Socket.IO only relays authenticated
    // signaling messages and never persists audio/video.
    for (const event of ["call:offer", "call:answer", "call:ice", "call:reject", "call:end"]) {
      socket.on(event, async ({ to, ...payload } = {}) => {
        if (!isObjectId(to) || to === userId) return;
        if (await User.exists({ $or: [{ _id: userId, blockedUsers: to }, { _id: to, blockedUsers: userId }] })) return;
        const connected = await Connection.exists({ status: "accepted", $or: [{ requester: userId, recipient: to }, { requester: to, recipient: userId }] });
        if (!connected) return;
        io.to(to).emit(event, { from: userId, ...payload });
      });
    }

    socket.on("disconnect", () => {
      clearInterval(timer);
      removeLease(userId, socket.id).catch(() => {});
    });
  });

  return io;
}

export const emitToUser = (userId, event, payload) => {
  io?.to(String(userId)).emit(event, payload);
};

// Complete once at least one of the recipient's devices has committed the encrypted photo.
export async function deliverAttachment(receiverId, attachment, event) {
  const devices = await io.in(String(receiverId)).fetchSockets();
  try {
    await Promise.any(devices.map(async (socket) => {
      const [saved] = await io.to(socket.id).timeout(10000).emitWithAck(event, attachment);
      if (saved !== true) throw new Error("Photo was not saved");
    }));
    return true;
  } catch {
    return false;
  }
}

export const closeSocket = () =>
  new Promise((resolve) => {
    if (!io) return resolve();
    io.close(() => resolve());
  });
